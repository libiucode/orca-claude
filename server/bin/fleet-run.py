#!/usr/bin/env python3
"""Native stream parser and bounded attempt runner. The only production
entry point for launching tasks is the locked fleet gateway. No cross-node retry."""
import argparse
import datetime
import errno
import fcntl
import json
import os
import pathlib
import secrets
import re
import signal
import string
import subprocess
import sys
import tempfile
import threading
import time
from urllib.parse import parse_qsl, unquote, urlsplit

STATE_DIR = pathlib.Path(os.environ.get("FLEET_STATE_DIR") or "/opt/orca-fleet/state")
LOCKS_DIR = STATE_DIR / "locks"
RUNS_DIR = STATE_DIR / "runs"
QUOTA_FILE = STATE_DIR / "quota.json"
QUOTA_LOCK = STATE_DIR / "quota.lock"
BIN_DIR = pathlib.Path(os.environ.get("FLEET_BIN_DIR") or "/opt/orca-fleet/bin")

SAFE_REPO_RE = re.compile(r"^[A-Za-z0-9._-]+$")
PID_MARKER = "__FLEET_PID__="

_REDACT_RULES = [
    # URLs with embedded user:pass@host
    (re.compile(r"\b((?:https?|socks5h?|socks4a?|ftp|ssh|wss?)://)[^\s/@:\"'`]+:[^\s/@\"'`]+@", re.I), r"\1<REDACTED>@"),
    # Sensitive HTTP headers & Bearer tokens
    (re.compile(r"\b((?:Authorization\s*[:=]\s*(?:Bearer\s+|Basic\s+)?|(?:X-Refresh-Secret|X-Usage-Token)\s*[:=]\s*))[^\s\"',;\}]+", re.I), r"\1<REDACTED>"),
    (re.compile(r"\b(Bearer\s+)[^\s\"',;\}]+", re.I), r"\1<REDACTED>"),
    # Provider / OAuth / JWT tokens
    (re.compile(r"\b(?:sk-ant-[A-Za-z0-9_-]{8,}|sk-proj-[A-Za-z0-9_-]{8,}|sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16}|ya29\.[A-Za-z0-9._-]+|AIza[0-9A-Za-z_-]{20,}|xox[abp]-[A-Za-z0-9-]+|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})\b"), "<REDACTED>"),
    # Key-value secrets
    (re.compile(r"\b((?:access_token|refresh_token|oauth_token|api[_-]?key|refresh_secret|password|passwd|EGRESS_PROXY_URL)\s*[:=]\s*[\"']?)[^\s\"',;\}]+", re.I), r"\1<REDACTED>"),
]


_SENSITIVE_AUTH_HOSTS = frozenset({
    "claude.ai",
    "claude.com",
    "console.anthropic.com",
    "platform.claude.com",
})
_SENSITIVE_AUTH_PATHS = (
    "/magic-link",
    "/cai/magic-link",
    "/api/challenge_redirect",
    "/oauth",
    "/login",
    "/authorize",
    "/auth",
    "/api/auth",
    "/api/oauth",
    "/api/login",
    "/sso",
    "/callback",
)
_SENSITIVE_QUERY_KEYS = frozenset({
    "code", "state", "token", "key", "secret", "ticket", "session", "session_key",
    "access_token", "refresh_token", "id_token", "api_key", "nonce", "verifier",
    "code_verifier", "code_challenge", "sig", "signature", "auth", "password",
})
_LOCALHOST_HOSTS = frozenset({"localhost", "127.0.0.1", "::1"})
_SENSITIVE_URL_RE = re.compile(
    r"(?:https?://(?:\[[0-9a-fA-F:]+\]|[^\s\"'<>)\]]+)|about:(?:neterror|certerror)\b)[^\s\"'<>)\]]*",
    re.I,
)


def _is_auth_host(host):
    h = str(host or "").lower().rstrip(".")
    return h in _SENSITIVE_AUTH_HOSTS or any(h.endswith("." + base) for base in _SENSITIVE_AUTH_HOSTS)


def _path_matches_auth(path):
    p = str(path or "/").lower()
    for pfx in _SENSITIVE_AUTH_PATHS:
        if p == pfx or p.startswith(pfx + "/"):
            return True
    return "/cai/magic-link" in p or "/api/challenge_redirect" in p


def _query_has_sensitive_key(qs):
    if not qs:
        return False
    for k, _ in parse_qsl(qs, keep_blank_values=True):
        if str(k or "").strip().lower() in _SENSITIVE_QUERY_KEYS:
            return True
    return False


def is_sensitive_auth_url(url_str, _depth=0):
    """Return True if url_str is a sensitive auth/OAuth/challenge/local-callback URL
    (including Firefox about:neterror / about:certerror wrappers carrying an encoded `u=` URL)."""
    if not url_str or _depth > 2:
        return False
    s = str(url_str).strip()
    low = s.lower()

    if low.startswith(("about:neterror", "about:certerror")):
        q_idx = s.find("?")
        f_idx = s.find("#")
        if q_idx < 0 and f_idx < 0:
            return False
        query_part = s[q_idx + 1:(f_idx if f_idx > q_idx else len(s))] if q_idx >= 0 else ""
        frag_part = s[f_idx + 1:] if f_idx >= 0 else ""
        for raw_qs in (query_part, frag_part):
            if not raw_qs:
                continue
            for k, v in parse_qsl(raw_qs, keep_blank_values=True):
                kl = str(k or "").strip().lower()
                if kl in _SENSITIVE_QUERY_KEYS:
                    return True
                if kl == "u" or v.lower().startswith(("http://", "https://", "http%3a", "https%3a")):
                    cand = v
                    for _ in range(2):
                        if is_sensitive_auth_url(cand, _depth=_depth + 1):
                            return True
                        decoded = unquote(cand)
                        if decoded == cand:
                            break
                        cand = decoded
        return False

    try:
        u = urlsplit(s)
    except ValueError:
        return False
    if u.scheme.lower() not in ("http", "https"):
        return False
    if not (u.query or u.fragment):
        return False
    host = (u.hostname or "").lower().rstrip(".")
    path = u.path or "/"
    if host in _LOCALHOST_HOSTS:
        return True
    if _path_matches_auth(path) and (_is_auth_host(host) or "/cai/magic-link" in path.lower() or "/api/challenge_redirect" in path.lower()):
        return True
    if _is_auth_host(host) and (_query_has_sensitive_key(u.query) or _query_has_sensitive_key(u.fragment)):
        return True
    return False


def _redact_one_url(raw_url):
    tail = ""
    core = raw_url
    while core and core[-1] in ".,;:!":
        tail = core[-1] + tail
        core = core[:-1]
    if not is_sensitive_auth_url(core):
        return raw_url
    q_idx = core.find("?")
    f_idx = core.find("#")
    if q_idx >= 0 and (f_idx < 0 or q_idx < f_idx):
        return core[:q_idx] + "?<REDACTED>" + tail
    if f_idx >= 0:
        return core[:f_idx] + "#<REDACTED>" + tail
    return raw_url


def redact_sensitive_urls(text):
    """Truncate/mask query and fragment parameters on sensitive auth, magic-link,
    challenge_redirect, local OAuth callback, and wrapped about:neterror/certerror URLs."""
    if text is None:
        return ""
    return _SENSITIVE_URL_RE.sub(lambda m: _redact_one_url(m.group(0)), str(text))


def redact_secrets(text, max_len=0):
    """Strip credentials, tokens, headers, sensitive auth/challenge URLs, and URL userinfo from logs/errors/records."""
    if text is None:
        return ""
    s = str(text)
    s = re.sub(r"-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----.*?(?:-----END (?:[A-Z0-9 ]+ )?PRIVATE KEY-----|$)",
               "<REDACTED>",s,flags=re.S)
    s = re.sub(r'(?i)(["\x27](?:access_token|refresh_token|token|api[_-]?key|password|client_secret)["\x27]\s*:\s*["\x27])[^"\x27\n]+',r'\1<REDACTED>',s)
    s = re.sub(r"[\x00-\x08\x0b-\x1f\x7f-\x9f]", "",s)
    s = redact_sensitive_urls(s)
    for rx, repl in _REDACT_RULES:
        s = rx.sub(repl, s)
    return s[:max_len] if max_len and len(s) > max_len else s


class InterruptedBySignal(BaseException):
    """Raised on SIGTERM/SIGHUP/SIGINT so try/finally cleanup always kills child PIDs before unlocking."""

    def __init__(self, signum):
        self.signum = int(signum)
        try:
            self.sig_name = signal.Signals(self.signum).name
        except Exception:
            self.sig_name = "SIG{}".format(self.signum)
        super().__init__(self.sig_name)

RATE_LIMIT_PATTERNS = [
    r"5[- ]hour\s+limit",
    r"7[- ]day\s+limit",
    r"weekly\s+limit",
    r"usage\s+limit\s+reached",
    r"you['’]?ve\s+hit\s+your\s+limit",
    r"hit\s+your\s+(?:session|usage|5[- ]hour|weekly)\s+limit",
    r"reached\s+your\s+(?:claude|usage|5[- ]hour|weekly).*limit",
    r"rate_limit_error",
    r"rate\s+limit\s+exceeded",
    r"too\s+many\s+requests",
    r"overage.*rejected",
    r"out\s+of\s+extra\s+usage",
]
_RATE_LIMIT_RE = re.compile("|".join("(?:{})".format(p) for p in RATE_LIMIT_PATTERNS), re.IGNORECASE)

# v2.5 non-retryable fast circuit-breaker patterns (never retry blindly on the same account).
# Policy note: never spoof or override undocumented internal env vars such as CLAUDE_CODE_ENTRYPOINT.
ACCOUNT_RESTRICTED_PATTERNS = [
    r"account\s+is\s+on\s+hold",
    r"claude\.ai/restricted",
    r"your\s+account\s+(?:has\s+been\s+|is\s+)restricted",
    r"account\s+restricted",
]
_ACCOUNT_RESTRICTED_RE = re.compile("|".join("(?:{})".format(p) for p in ACCOUNT_RESTRICTED_PATTERNS), re.IGNORECASE)

SIGN_IN_NOT_PERMITTED_PATTERNS = [
    r"sign_in_not_permitted",
    r"sign[- ]?in\s+not\s+permitted",
]
_SIGN_IN_NOT_PERMITTED_RE = re.compile("|".join("(?:{})".format(p) for p in SIGN_IN_NOT_PERMITTED_PATTERNS), re.IGNORECASE)

BILLING_EXHAUSTED_PATTERNS = [
    r"credit\s+balance(?:\s+is)?\s+(?:too\s+low|exhausted|zero|depleted|insufficient)",
    r"\bcredit\s+balance\b",
    r"insufficient_quota",
    r"billing[_\s-]+(?:hard[_\s-]+limit|exhausted|disabled|error|required|not[_\s-]+active|limit)",
    r"\bbilling\b.*(?:exhausted|limit|insufficient|failed|required|disabled)",
    r"out\s+of\s+credits",
    r"exceeded\s+your\s+current\s+quota.*billing",
    r"please\s+(?:add|purchase|upgrade).*?(?:credit|billing)",
]
_BILLING_EXHAUSTED_RE = re.compile("|".join("(?:{})".format(p) for p in BILLING_EXHAUSTED_PATTERNS), re.IGNORECASE)


class Progress:
    """
    Zero-latency progress channel on stderr.
      text   : "[fleet-run +12.3s] <stage> k=v ..."   (human, default)
      ndjson : {"ev":"stage","stage":..,"t":12.345,"run_id":..,...} one per line (Orca/machine)
    Assistant messages are redacted as a unit before printing, including across token boundaries.
    --quiet suppresses stages/heartbeats but NOT an explicitly requested --stream.
    """

    def __init__(self, quiet=False, fmt="text", stream=False, run_id="", t0=None, out=None, on_pipe_broken=None):
        self.quiet = quiet
        self.fmt = fmt
        self.stream = stream
        self.run_id = run_id
        self.t0 = t0 if t0 is not None else time.time()
        self.out = out or sys.stderr
        self.on_pipe_broken = on_pipe_broken
        self.pipe_broken = False
        self._lock = threading.Lock()
        self._mid_line = False
        self._chunks = []

    def elapsed(self):
        return time.time() - self.t0

    def _write(self, s):
        broken_cb = None
        with self._lock:
            if self.pipe_broken:
                return
            try:
                self.out.write(s)
                self.out.flush()
            except BrokenPipeError:
                self.pipe_broken = True
                broken_cb = self.on_pipe_broken
            except OSError as e:
                if getattr(e, "errno", None) == errno.EPIPE:
                    self.pipe_broken = True
                    broken_cb = self.on_pipe_broken
            except Exception:
                pass
        if broken_cb:
            try:
                broken_cb()
            except Exception:
                pass

    def stage(self, name, msg="", **kv):
        if self.quiet:
            return
        safe_msg = redact_secrets(msg) if msg else ""
        safe_kv = {
            k: (redact_secrets(v) if isinstance(v, str) else v)
            for k, v in kv.items()
            if v is not None
        }
        if self.fmt == "ndjson":
            rec = {"ev": "stage", "stage": name, "t": round(self.elapsed(), 3), "run_id": self.run_id}
            if safe_msg:
                rec["msg"] = safe_msg
            rec.update(safe_kv)
            self._write(json.dumps(rec, ensure_ascii=False) + "\n")
            return
        extras = " ".join("{}={}".format(k, v) for k, v in safe_kv.items() if v != "")
        line = "[fleet-run +{:.1f}s] {}{}{}\n".format(
            self.elapsed(), name, (" " + safe_msg) if safe_msg else "", (" " + extras) if extras else ""
        )
        prefix = "\n" if self._mid_line else ""
        self._mid_line = False
        self._write(prefix + line)

    def text(self, s):
        if self.stream and s:
            self._chunks.append(s)

    def end_text(self):
        if not self.stream or not self._chunks:
            return
        msg=redact_secrets("".join(self._chunks))
        self._chunks.clear()
        if self.fmt=="ndjson":
            self._write(json.dumps({"ev":"text","t":round(self.elapsed(),3),"text":msg},ensure_ascii=False)+"\n")
        else:
            self._write(msg+("" if msg.endswith("\n") else "\n"))
        self._mid_line=False


def _ms(sec):
    return int(round(sec * 1000))


def norm_inst(s):
    s = str(s or "").strip()
    for pfx in ("orca-", "us-"):
        if s.startswith(pfx):
            s = s[len(pfx):]
    return s


def utc_iso(ts):
    return datetime.datetime.fromtimestamp(int(ts), tz=datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def make_run_id():
    ts = datetime.datetime.now(datetime.timezone.utc).strftime("%Y%m%d-%H%M%S")
    rnd = secrets.token_hex(12)
    return "run-{}-{}".format(ts, rnd)


EXEC_ENV_SCRUB = ("EGRESS_PROXY_URL=", "DISABLE_AUTOUPDATER=1")


def scrub_exec_argv(cmd):
    """Insert `-e EGRESS_PROXY_URL=` and `-e DISABLE_AUTOUPDATER=1` right after `docker exec` (idempotent)."""
    cmd = list(cmd)
    if len(cmd) >= 2 and cmd[0] == "docker" and cmd[1] == "exec":
        extra = []
        for kv in EXEC_ENV_SCRUB:
            if kv not in cmd:
                extra += ["-e", kv]
        cmd = cmd[:2] + extra + cmd[2:]
    return cmd


def atomic_write_text(path, text, mode=0o600, uid=None, gid=None):
    """Symlink-safe atomic write via mkstemp (O_CREAT|O_EXCL) + fd-level fchmod/fchown + fsync + replace."""
    path = pathlib.Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(prefix=".{}.".format(path.name), suffix=".tmp", dir=str(path.parent))
    try:
        os.fchmod(fd, mode)
        if uid is not None or gid is not None:
            try:
                os.fchown(fd, -1 if uid is None else uid, -1 if gid is None else gid)
            except (PermissionError, OSError):
                pass  # non-root offline tests; production runs as root
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            fd = -1
            f.write(text)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, str(path))
        tmp = None
    finally:
        if fd >= 0:
            try:
                os.close(fd)
            except OSError:
                pass
        if tmp:
            try:
                os.unlink(tmp)
            except OSError:
                pass


def run_cmd(cmd, input_text=None, timeout=60, env=None):
    cmd = scrub_exec_argv(cmd)
    kw = dict(stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=timeout, env=env)
    if input_text is None:
        kw["stdin"] = subprocess.DEVNULL
    else:
        kw["input"] = input_text
    return subprocess.run(cmd, **kw)


def log_err(msg, quiet=False):
    if not quiet:
        try:
            sys.stderr.write("[fleet-run] {}\n".format(redact_secrets(msg)))
            sys.stderr.flush()
        except (BrokenPipeError, OSError):
            pass


def update_quota_state(inst, rate_limit_info=None, touch_last_used=False):
    STATE_DIR.mkdir(parents=True, exist_ok=True)
    now = int(time.time())
    lfd = os.open(str(QUOTA_LOCK), os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600)
    try:
        try:
            os.fchmod(lfd, 0o600)
        except OSError:
            pass
        fcntl.flock(lfd, fcntl.LOCK_EX)
        try:
            data = json.loads(QUOTA_FILE.read_text()) if QUOTA_FILE.exists() else {}
        except Exception as e:
            raise ValueError("quota_unavailable") from e
        entry = data.get(inst, {})
        if touch_last_used:
            entry["last_used_at"] = now
        if isinstance(rate_limit_info, dict):
            uw = rate_limit_info.get("unifiedWindows") or {}
            fh = uw.get("five_hour") if isinstance(uw, dict) else None
            sd = uw.get("seven_day") if isinstance(uw, dict) else None
            if isinstance(fh, dict):
                if fh.get("utilization") is not None:
                    entry["five_hour_pct"] = round(float(fh["utilization"]) * 100.0, 1)
                if fh.get("resetsAt"):
                    entry["five_hour_resets_at"] = int(fh["resetsAt"])
                if fh.get("status"):
                    entry["five_hour_status"] = str(fh["status"])
            elif rate_limit_info.get("rateLimitType") == "five_hour":
                if rate_limit_info.get("resetsAt"):
                    entry["five_hour_resets_at"] = int(rate_limit_info["resetsAt"])
                if rate_limit_info.get("status"):
                    entry["five_hour_status"] = str(rate_limit_info["status"])
            if isinstance(sd, dict):
                if sd.get("utilization") is not None:
                    entry["seven_day_pct"] = round(float(sd["utilization"]) * 100.0, 1)
                if sd.get("resetsAt"):
                    entry["seven_day_resets_at"] = int(sd["resetsAt"])
                if sd.get("status"):
                    entry["seven_day_status"] = str(sd["status"])
            elif rate_limit_info.get("rateLimitType") == "seven_day":
                if rate_limit_info.get("resetsAt"):
                    entry["seven_day_resets_at"] = int(rate_limit_info["resetsAt"])
                if rate_limit_info.get("status"):
                    entry["seven_day_status"] = str(rate_limit_info["status"])
            entry["updated_at"] = now
        data[inst] = entry
        atomic_write_text(
            QUOTA_FILE,
            json.dumps(data, indent=2, ensure_ascii=False) + "\n",
            mode=0o600,
            uid=0,
            gid=0,
        )
        return entry
    finally:
        try:
            fcntl.flock(lfd, fcntl.LOCK_UN)
        except OSError:
            pass
        os.close(lfd)


def parse_reset_timestamp(text, container_tz, now):
    """Best-effort parser for Claude rate-limit reset messages using Python 3.8 + GNU date."""
    if not text:
        return None
    s = str(text)

    # 1. Explicit retry-after seconds
    m = re.search(r"retry[- ]after\s*[:=]\s*(\d+)", s, re.IGNORECASE)
    if m:
        sec = int(m.group(1))
        if 30 <= sec <= 86400 * 7:
            return now + sec + 60

    # 2. Relative duration: "resets in 2 hours 15 minutes" / "try again in 45m" / "in 1h 20m"
    m = re.search(
        r"(?:resets?|try again|available|wait)\s+in\s+"
        r"(?:(\d+)\s*d(?:ay)?s?)?\s*"
        r"(?:(\d+)\s*h(?:our|r)?s?)?\s*"
        r"(?:(\d+)\s*m(?:in(?:ute)?)?s?)?",
        s,
        re.IGNORECASE,
    )
    if m and (m.group(1) or m.group(2) or m.group(3)):
        days = int(m.group(1) or 0)
        hrs = int(m.group(2) or 0)
        mins = int(m.group(3) or 0)
        total_sec = days * 86400 + hrs * 3600 + mins * 60
        if total_sec > 0:
            return now + total_sec + 300

    # 3. ISO-8601 timestamp
    m = re.search(r"\b(20\d{2}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?(?:Z|[+-]\d{2}:?\d{2}))\b", s)
    if m:
        p = run_cmd(["date", "-u", "-d", m.group(1), "+%s"], timeout=5)
        if p.returncode == 0 and p.stdout.strip().isdigit():
            ts = int(p.stdout.strip())
            if ts > now:
                return ts + 180

    # 4. Wall-clock reset: "resets 5pm (America/Los_Angeles)" / "resets Dec 16, 3:30pm (UTC)"
    m = re.search(
        r"resets?\s+(?:at\s+)?([A-Za-z]{3,9}\s+\d{1,2}(?:,\s*\d{4})?(?:,?\s+at)?\s+)?(\d{1,2}(?::\d{2})?\s*(?:am|pm))\s*(?:\(([^)]+)\))?",
        s,
        re.IGNORECASE,
    )
    if m:
        date_part = (m.group(1) or "").replace(" at", "").strip().rstrip(",")
        time_part = m.group(2).strip()
        tz_name = (m.group(3) or container_tz or "UTC").strip()
        env = dict(os.environ)
        env["TZ"] = tz_name
        expr = "{} {}".format(date_part, time_part).strip() if date_part else time_part
        p = run_cmd(["date", "-d", expr, "+%s"], timeout=5, env=env)
        if p.returncode == 0 and p.stdout.strip().isdigit():
            ts = int(p.stdout.strip())
            if not date_part and ts <= now + 60:
                p2 = run_cmd(["date", "-d", "tomorrow {}".format(time_part), "+%s"], timeout=5, env=env)
                if p2.returncode == 0 and p2.stdout.strip().isdigit():
                    ts = int(p2.stdout.strip())
            if ts > now:
                return ts + 180

    return None


def classify_outcome(returncode, result_ev, rate_ev, stderr_text, timed_out, container_tz, now):
    """
    Returns dict:
      status: success | rate_limit_5h | rate_limit_7d | rate_limit_generic | overloaded_transient | auth_or_ban | timeout | task_or_cli_error
      failover: bool
      cooldown_until: int (unix ts, or 0)
      cooldown_reason: str
      detail: str
    """
    is_error = False
    api_status = None
    result_text = ""
    subtype = ""
    if isinstance(result_ev, dict):
        is_error = bool(result_ev.get("is_error"))
        api_status = result_ev.get("api_error_status")
        if isinstance(api_status, str) and api_status.isdigit():
            api_status = int(api_status)
        result_text = str(result_ev.get("result") or "")
        subtype = str(result_ev.get("subtype") or "")

    combined = "\n".join([result_text, stderr_text or ""]).strip()
    low = combined.lower()

    # Check structured rate_limit_event rejection first
    rl_rejected = False
    rl_resets_at = 0
    rl_type = ""
    if isinstance(rate_ev, dict):
        rli = rate_ev.get("rate_limit_info") or {}
        if rli.get("status") == "rejected":
            rl_rejected = True
            rl_resets_at = int(rli.get("resetsAt") or 0)
            rl_type = str(rli.get("rateLimitType") or "")
        uw = rli.get("unifiedWindows") or {}
        if isinstance(uw, dict):
            fh = uw.get("five_hour") or {}
            sd = uw.get("seven_day") or {}
            if fh.get("status") == "rejected":
                rl_rejected = True
                rl_type = "five_hour"
                rl_resets_at = max(rl_resets_at, int(fh.get("resetsAt") or 0))
            if sd.get("status") == "rejected":
                rl_rejected = True
                if not rl_type:
                    rl_type = "seven_day"
                rl_resets_at = max(rl_resets_at, int(sd.get("resetsAt") or 0))

    # Clean success
    if not timed_out and returncode == 0 and not is_error and isinstance(result_ev, dict) and not rl_rejected and api_status not in (401, 403, 429) and subtype == "success":
        return {
            "status": "success",
            "failover": False,
            "cooldown_until": 0,
            "cooldown_reason": "",
            "detail": "ok",
        }

    # Restrictions require human review, separately from any quota window.
    if _ACCOUNT_RESTRICTED_RE.search(low):
        return {
            "status": "account_restricted",
            "failover": False,
            "retryable": False,
            "cooldown_until": now + 24 * 3600,
            "cooldown_reason": "account_restricted_manual_review",
            "detail": (redact_secrets(combined, 300) or "account_restricted"),
        }

    # Explicit login rejection (`sign_in_not_permitted`, 12h quarantine)
    if _SIGN_IN_NOT_PERMITTED_RE.search(low):
        return {
            "status": "auth_sign_in_not_permitted",
            "failover": False,
            "retryable": False,
            "cooldown_until": now + 12 * 3600,
            "cooldown_reason": "auth_sign_in_not_permitted",
            "detail": (redact_secrets(combined, 300) or "auth_sign_in_not_permitted"),
        }

    # 0c. Billing / credit balance exhaustion (including 429 billing errors — never retry blindly)
    if _BILLING_EXHAUSTED_RE.search(low):
        return {
            "status": "billing_exhausted",
            "failover": False,
            "retryable": False,
            "cooldown_until": now + 6 * 3600,
            "cooldown_reason": "billing_exhausted_check_credits",
            "detail": (redact_secrets(combined, 300) or "billing_exhausted"),
        }

    # A structured authentication error outranks incidental quota text.
    auth_patterns = [
        r"authentication_error",
        r"please\s+run\s+/login",
        r"not\s+logged\s+in",
        r"oauth\s+token.*(?:expired|invalid|revoked)",
        r"invalid\s+bearer\s+token",
        r"account\s+has\s+been\s+(?:disabled|suspended|banned)",
        r"organization\s+has\s+been\s+disabled",
    ]
    if (api_status in (401, 403)) or any(re.search(p, low) for p in auth_patterns):
        return {
            "status": "auth_or_ban",
            "failover": False,
            "cooldown_until": now + 12 * 3600,
            "cooldown_reason": "auth_error_check_account",
            "detail": (redact_secrets(combined, 300) or "auth_or_ban"),
        }

    if timed_out and not rl_rejected and api_status != 429:
        return {
            "status": "timeout",
            "failover": False,
            "cooldown_until": 0,
            "cooldown_reason": "",
            "detail": "Execution timed out",
        }

    # Usage limits never authorize replay on another account.
    rate_limit_patterns = RATE_LIMIT_PATTERNS
    is_rate_limit = rl_rejected or (api_status == 429) or any(re.search(p, low) for p in rate_limit_patterns)
    if is_rate_limit:
        is_weekly = (rl_type == "seven_day") or bool(re.search(r"7[- ]day|weekly\s+limit", low))
        is_5h = (rl_type == "five_hour") or bool(re.search(r"5[- ]hour|usage\s+limit|hit\s+your\s+limit|reached\s+your", low))
        parsed_ts = rl_resets_at + 120 if rl_resets_at > now else parse_reset_timestamp(combined, container_tz, now)
        if parsed_ts and parsed_ts > now:
            until_ts = max(now + 60, parsed_ts)
        else:
            if is_weekly:
                until_ts = now + 7 * 86400
            elif is_5h:
                until_ts = now + 300 * 60
            else:
                until_ts = now + 15 * 60
        st = "rate_limit_7d" if is_weekly else ("rate_limit_5h" if is_5h else "rate_limit_generic")
        return {
            "status": st,
            "failover": False,
            "cooldown_until": until_ts,
            "cooldown_reason": st,
            "detail": (redact_secrets(combined, 300) or st),
        }

    # 2. Upstream overload / transient network/proxy blip
    overload_patterns = [
        r"overloaded_error",
        r"\boverloaded\b",
        r"\b529\b",
        r"bad\s+gateway",
        r"service\s+unavailable",
        r"gateway\s+timeout",
        r"socket\s+hang\s+up",
        r"econnreset",
        r"etimedout",
        r"econnrefused",
        r"fetch\s+failed",
        r"network\s+error",
        r"tls.*handshake",
    ]
    if (api_status in (502, 503, 504, 529)) or any(re.search(p, low) for p in overload_patterns):
        return {
            "status": "overloaded_transient",
            "failover": False,
            "cooldown_until": now + 5 * 60,
            "cooldown_reason": "overloaded_transient",
            "detail": (redact_secrets(combined, 300) or "overloaded_transient"),
        }

    # 4. Non-retryable CLI / task error
    return {
        "status": "task_or_cli_error",
        "failover": False,
        "cooldown_until": 0,
        "cooldown_reason": "",
        "detail": (redact_secrets(combined, 400) or "exit_code={}".format(returncode)),
    }


def rate_info_rejected(rli):
    """True when a rate_limit_info says the account is hard-rejected (and not continuing on overage)."""
    if not isinstance(rli, dict):
        return False
    rejected = rli.get("status") == "rejected"
    uw = rli.get("unifiedWindows") or {}
    if isinstance(uw, dict):
        for k in ("five_hour", "seven_day"):
            w = uw.get(k)
            if isinstance(w, dict) and w.get("status") == "rejected":
                rejected = True
    if not rejected:
        return False
    ov = str(rli.get("overageStatus") or "")
    if ov in ("allowed", "allowed_warning") or rli.get("isUsingOverage") is True:
        return False
    return True


def fmt_quota(entry):
    if not isinstance(entry, dict):
        return {}
    out = {}
    if entry.get("five_hour_pct") is not None:
        out["5h"] = "{}%".format(entry["five_hour_pct"])
    if entry.get("seven_day_pct") is not None:
        out["7d"] = "{}%".format(entry["seven_day_pct"])
    if entry.get("five_hour_status"):
        out["5h_status"] = entry["five_hour_status"]
    return out


def describe_tool(blk):
    tname = str(blk.get("name") or "")
    inp = blk.get("input") or {}
    target = ""
    if isinstance(inp, dict):
        target = inp.get("file_path") or inp.get("path") or inp.get("command") or inp.get("pattern") or ""
    if not isinstance(target, str):
        target = ""
    target = redact_secrets(target.replace("\n", " "))
    if len(target) > 60:
        target = target[:57] + "..."
    return "{}({})".format(tname, target) if target else tname


class StreamState:
    """
    Pure, line-at-a-time parser for `claude -p --output-format stream-json --verbose`
    (optionally with --include-partial-messages). No I/O except through callbacks,
    so it is fully unit-testable offline.

    Callbacks (all optional):
      on_stage(name, msg, **kv)   progress line
      on_text(str)                assistant text increment (only meaningful with --stream)
      on_end_text()               end of a streamed text block
      on_rate(rate_limit_info)    -> returns quota entry dict (persisted 5H/7D) or None
      on_abort(reason, detail)    fatal condition detected; runner kills after grace
    """

    def __init__(self, retry_abort_after=4, callbacks=None, clock=time.time):
        self.retry_abort_after = int(retry_abort_after or 0)
        self.cb = callbacks or {}
        self.clock = clock
        self.t_start = clock()
        self.result_ev = None
        self.last_rate_ev = None
        self.assistant_texts = []
        self.tools_used = []
        self.model_seen = ""
        self.raw_non_json = []
        self.n_events = 0
        self.t_first_event = None
        self.t_init = None
        self.t_first_output = None
        self.t_last_event = None
        self.retry_count = 0
        self.last_retry = None
        self.last_event_was_retry = False
        self.in_tool_call = False
        self.abort_reason = ""
        self.abort_detail = ""
        self._streamed_in_msg = False

    # -- helpers ---------------------------------------------------------
    def _cb(self, name, *a, **kw):
        fn = self.cb.get(name)
        if fn:
            try:
                return fn(*a, **kw)
            except Exception:
                return None
        return None

    def _since(self, t):
        return None if t is None else _ms(t - self.t_start)

    def _mark_output(self):
        if self.t_first_output is None:
            self.t_first_output = self.clock()
            self._cb("on_stage", "first_token", "", ttfb_ms=self._since(self.t_first_output))

    def request_abort(self, reason, detail):
        if self.abort_reason:
            return
        self.abort_reason = reason
        self.abort_detail = detail
        self._cb("on_stage", "abort", reason, detail=detail[:160])
        self._cb("on_abort", reason, detail)

    # -- main entry ------------------------------------------------------
    def feed(self, raw_line):
        line = (raw_line or "").strip()
        if not line:
            return None
        now = self.clock()
        try:
            ev = json.loads(line)
        except Exception:
            self.raw_non_json.append(line)
            return None
        if not isinstance(ev, dict):
            return None
        self.n_events += 1
        self.t_last_event = now
        if self.t_first_event is None:
            self.t_first_event = now
        ev_type = ev.get("type")

        if ev_type == "system":
            st = ev.get("subtype")
            if st == "init":
                self.last_event_was_retry = False
                self.model_seen = ev.get("model") or self.model_seen
                self.t_init = now
                self._cb("on_stage", "cli_init", "", model=self.model_seen or None, init_ms=self._since(now))
            elif st and "retry" in str(st):
                self._on_api_retry(ev)
        elif ev_type == "rate_limit_event":
            self.last_event_was_retry = False
            self.last_rate_ev = ev
            rli = ev.get("rate_limit_info")
            entry = self._cb("on_rate", rli)
            q = fmt_quota(entry) if entry else {}
            if isinstance(rli, dict) and not q:
                q = {"status": rli.get("status"), "type": rli.get("rateLimitType")}
            self._cb("on_stage", "quota", "", **q)
            if rate_info_rejected(rli):
                resets = rli.get("resetsAt") if isinstance(rli, dict) else None
                self.request_abort(
                    "rate_limit_rejected",
                    "rate_limit_event rejected type={} resetsAt={}".format(
                        (rli or {}).get("rateLimitType"), resets
                    ),
                )
        elif ev_type == "stream_event":
            self.last_event_was_retry = False
            inner = ev.get("event") or {}
            itype = inner.get("type")
            if itype == "content_block_delta":
                delta = inner.get("delta") or {}
                if delta.get("type") == "text_delta" and delta.get("text"):
                    self._mark_output()
                    self._streamed_in_msg = True
                    self._cb("on_text", delta["text"])
                elif delta.get("type") in ("thinking_delta", "input_json_delta"):
                    self._mark_output()
            elif itype == "content_block_stop" and self._streamed_in_msg:
                self._cb("on_end_text")
            elif itype == "message_start":
                self._streamed_in_msg = False
        elif ev_type == "assistant":
            self.last_event_was_retry = False
            self._mark_output()
            msg = ev.get("message") or {}
            if msg.get("model") and msg.get("model") != "<synthetic>":
                self.model_seen = msg["model"]
            texts = []
            saw_tool_use = False
            for blk in (msg.get("content") or []):
                if not isinstance(blk, dict):
                    continue
                btype = blk.get("type")
                if btype == "text" and blk.get("text"):
                    self.assistant_texts.append(blk["text"])
                    texts.append(blk["text"])
                elif btype == "tool_use" and blk.get("name"):
                    saw_tool_use = True
                    desc = describe_tool(blk)
                    self.tools_used.append(desc)
                    self._cb("on_end_text")
                    self._cb("on_stage", "tool", "#{} {}".format(len(self.tools_used), desc))
            if saw_tool_use:
                self.in_tool_call = True
            if texts and not self._streamed_in_msg:
                # No partial deltas seen (flag absent / old CLI): echo the full block once.
                for t in texts:
                    self._cb("on_text", t)
                self._cb("on_end_text")
            self._streamed_in_msg = False
            joined = "\n".join(texts)
            synthetic = msg.get("model") == "<synthetic>" or ev.get("error") in (
                "rate_limit", "overloaded", "authentication_failed", "billing_error"
            )
            if ev.get("error") in ("authentication_failed","authentication_error","invalid_token"):
                self.request_abort("auth_or_ban","authentication_error")
            elif ev.get("error")=="billing_error":
                self.request_abort("billing_exhausted","billing_exhausted")
            elif joined and (synthetic or ev.get("error")):
                if _ACCOUNT_RESTRICTED_RE.search(joined):
                    self.request_abort("account_restricted", joined[:300])
                elif _SIGN_IN_NOT_PERMITTED_RE.search(joined):
                    self.request_abort("auth_sign_in_not_permitted", joined[:300])
                elif _BILLING_EXHAUSTED_RE.search(joined):
                    self.request_abort("billing_exhausted", joined[:300])
                elif _RATE_LIMIT_RE.search(joined):
                    self.request_abort("rate_limit_message", joined[:300])
        elif ev_type == "user":
            self.last_event_was_retry = False
            msg = ev.get("message") or {}
            for blk in (msg.get("content") or []):
                if isinstance(blk, dict) and blk.get("type") == "tool_result":
                    self.in_tool_call = False
                    if blk.get("is_error"):
                        self._cb("on_stage", "tool_error", "#{}".format(len(self.tools_used)))
        elif ev_type == "result":
            self.last_event_was_retry = False
            self.in_tool_call = False
            self.result_ev = ev
            self._cb("on_end_text")
        return ev

    def _on_api_retry(self, ev):
        self.retry_count += 1
        self.last_event_was_retry = True
        status = ev.get("error_status") or ev.get("status")
        try:
            status = int(status) if status is not None else None
        except Exception:
            status = None
        err = str(ev.get("error") or "")
        self.last_retry = {"status": status, "error": err, "attempt": ev.get("attempt")}
        self._cb(
            "on_stage", "api_retry", "",
            n=self.retry_count, status=status, delay_ms=ev.get("retry_delay_ms"),
            max=ev.get("max_retries"), error=err[:80] or None,
        )
        # v2.5 fast circuit-breakers: never waste retries on restricted/sign-in-rejected/billing-429 errors
        if err:
            if _ACCOUNT_RESTRICTED_RE.search(err):
                self.request_abort("account_restricted", "account is on hold / restricted: {}".format(err[:240]))
                return
            if _SIGN_IN_NOT_PERMITTED_RE.search(err):
                self.request_abort("auth_sign_in_not_permitted", "sign_in_not_permitted: {}".format(err[:240]))
                return
            if _BILLING_EXHAUSTED_RE.search(err):
                self.request_abort("billing_exhausted", "billing_exhausted (status {}): {}".format(status, err[:240]))
                return
        if status in (401,403) or re.search(r"authentication_(?:error|failed)|invalid_token",err,re.I):
            self.request_abort("auth_or_ban","authentication_error")
            return
        if self.retry_abort_after <= 0 or self.retry_count < self.retry_abort_after:
            return
        if status == 429:
            detail = "rate_limit_error (api_retry status 429 x{}) {}".format(self.retry_count, err)
        elif status in (500, 502, 503, 504, 529) or status is None:
            detail = "overloaded_error (api_retry status {} x{}) network error {}".format(status, self.retry_count, err)
        else:
            return
        self.request_abort("api_retry_exhausted", detail.strip())

    def synthesized_stderr(self):
        """Extra diagnostic text fed into classify_outcome so fast-aborts classify correctly."""
        if self.abort_reason in (
            "rate_limit_message",
            "api_retry_exhausted",
            "no_first_event",
            "account_restricted",
            "auth_or_ban",
            "auth_sign_in_not_permitted",
            "billing_exhausted",
            "stream_stall_watchdog",
        ):
            return self.abort_detail
        return ""


KILL_IN_CONTAINER = (
    'P="$1"; case "$P" in ""|*[!0-9]*) exit 0;; esac; '
    'kill -TERM "$P" 2>/dev/null || exit 0; '
    'for i in $(seq 1 30); do kill -0 "$P" 2>/dev/null || exit 0; sleep 0.1; done; '
    'kill -KILL "$P" 2>/dev/null; exit 0'
)


def kill_attempt(proc, cont, pid_holder):
    """Stop the claude process INSIDE the container (TERM, then KILL after 3s), then the docker client."""
    # Shield synchronous kill cleanup from nested SIGINT/SIGTERM/SIGHUP so container PID
    # is always terminated before flock is released.
    saved = {}
    if threading.current_thread() is threading.main_thread():
        for sig in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP):
            try:
                saved[sig] = signal.getsignal(sig)
                signal.signal(sig, signal.SIG_IGN)
            except Exception:
                pass
    try:
        # If interrupted in the first milliseconds before stderr yielded __FLEET_PID__, wait briefly.
        if pid_holder and pid_holder[0] is None and proc.poll() is None:
            deadline = time.time() + 0.5
            while pid_holder[0] is None and proc.poll() is None and time.time() < deadline:
                time.sleep(0.02)
        pid = pid_holder[0] if pid_holder else None
        if pid:
            try:
                run_cmd(["docker", "exec", "-u", "coder", cont, "bash", "-c", KILL_IN_CONTAINER, "--", str(pid)], timeout=10)
            except Exception:
                pass
        try:
            proc.kill()
        except Exception:
            pass
    finally:
        for sig, prev in saved.items():
            try:
                signal.signal(sig, prev)
            except Exception:
                pass


def session_args(model, effort, permission_mode, stream):
    if permission_mode not in ("", "acceptEdits", "plan", "dontAsk"):
        raise ValueError("permission_mode_denied")
    tools = "Read,Grep,Glob" if permission_mode == "plan" else "Read,Grep,Glob,Edit,Write"
    argv = ["/usr/local/bin/claude", "-p", "--output-format", "stream-json", "--verbose",
            "--safe-mode", "--restricted", "--no-session-persistence",
            "--strict-mcp-config", "--disable-slash-commands", "--tools", tools,
            "--permission-prompts", "none", "--permission-mode", permission_mode or "acceptEdits"]
    if model:
        argv += ["--model", model]
    if effort:
        argv += ["--effort", effort]
    if stream:
        argv.append("--include-partial-messages")
    return argv


def run_claude_attempt(inst, cwd, prompt_text, model, effort, permission_mode, timeout_sec, quiet=False,
                       progress=None, stream=False, heartbeat_sec=20, abort_grace_sec=3.0,
                       retry_abort_after=4, first_event_timeout_sec=90,
                       stream_stall_timeout_sec=120, retry_stall_timeout_sec=45,
                       on_rate=None, stop_event=None):
    """
    Executes native `claude -p --output-format stream-json --verbose` inside orca-<inst>.
    Delivers prompt via stdin (zero shell injection risk). Streams progress live.
    Synchronously terminates the in-container claude PID on timeout, abort, signal, or broken pipe
    BEFORE returning (and therefore strictly before releasing the node lock).
    """
    cont = "orca-{}".format(inst)
    progress = progress or Progress(quiet=True)
    claude_args = session_args(model, effort, permission_mode, stream)
    # The wrapper prints its PID (== claude's PID after exec) on stderr so the engine can
    # terminate the in-container process on abort/timeout/signal. No secrets involved.
    docker_cmd = scrub_exec_argv([
        "docker", "exec", "-i", "-u", "1001:62001", "-w", cwd, cont,
        "/bin/bash", "--noprofile", "--norc", "-c", 'unset EGRESS_PROXY_URL; export HOME=/home/coder USER=coder; if test -r /etc/profile.d/orca-proxy.sh; then . /etc/profile.d/orca-proxy.sh; fi; echo "{}$$" >&2; exec "$@"'.format(PID_MARKER), "--",
    ] + claude_args)

    t_spawn = time.time()
    proc = subprocess.Popen(
        docker_cmd,
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        bufsize=1,
    )
    progress.stage("spawn", "claude -p in {}".format(cont), stream=("on" if stream else None))

    stderr_chunks = []
    pid_holder = [None]
    timed_out_flag = [False]
    abort_at = [None]
    kill_lock = threading.Lock()
    kill_started = [False]
    kill_done = threading.Event()
    done = threading.Event()

    state = StreamState(
        retry_abort_after=retry_abort_after,
        callbacks={
            "on_stage": progress.stage,
            "on_text": progress.text,
            "on_end_text": progress.end_text,
            "on_rate": on_rate,
            "on_abort": lambda reason, detail: abort_at.__setitem__(0, time.time()),
        },
    )
    state.t_start = t_spawn

    def drain_stderr():
        try:
            for line in proc.stderr:
                if pid_holder[0] is None and line.startswith(PID_MARKER):
                    v = line[len(PID_MARKER):].strip()
                    if v.isdigit() and 1 < int(v) <= 4194304:
                        pid_holder[0] = v
                        continue
                if len(stderr_chunks) < 512:
                    stderr_chunks.append(line[:2048])
        except Exception:
            pass

    def do_kill():
        should_run = False
        with kill_lock:
            if not kill_started[0]:
                kill_started[0] = True
                should_run = True
        if should_run:
            try:
                kill_attempt(proc, cont, pid_holder)
            finally:
                kill_done.set()
        else:
            kill_done.wait(timeout=15)

    def monitor():
        deadline = t_spawn + timeout_sec
        last_beat = t_spawn
        while not done.wait(0.25):
            now = time.time()
            if proc.poll() is not None:
                continue
            if (stop_event is not None and stop_event.is_set()) or progress.pipe_broken:
                do_kill()
                continue
            if now >= deadline:
                timed_out_flag[0] = True
                progress.stage("timeout", "after {}s, stopping claude in container".format(timeout_sec))
                do_kill()
                continue
            if abort_at[0] is not None and now - abort_at[0] >= abort_grace_sec:
                progress.stage("kill", "fast-abort ({}), stopping claude in container".format(state.abort_reason))
                do_kill()
                continue
            if (first_event_timeout_sec and state.t_first_event is None
                    and now - t_spawn >= first_event_timeout_sec and not state.abort_reason):
                state.request_abort(
                    "no_first_event",
                    "gateway timeout: no stream-json event within {}s of spawn".format(first_event_timeout_sec),
                )
                continue
            ref = state.t_last_event or t_spawn
            idle_now = now - ref
            # v2.5 watchdog: catch proxies hanging a 429/retry response body or silent API stream (~200s hang)
            if state.t_first_event is not None and not state.abort_reason:
                if retry_stall_timeout_sec and state.last_event_was_retry and idle_now >= retry_stall_timeout_sec:
                    last_st = (state.last_retry or {}).get("status")
                    if last_st == 429:
                        msg = "rate_limit_error: 429 response body stalled silently for {}s (watchdog)".format(int(idle_now))
                    else:
                        msg = "gateway timeout: stream stalled silently for {}s after api_retry status={}".format(
                            int(idle_now), last_st
                        )
                    state.request_abort("stream_stall_watchdog", msg)
                    continue
                if stream_stall_timeout_sec and (not state.in_tool_call) and idle_now >= stream_stall_timeout_sec:
                    state.request_abort(
                        "stream_stall_watchdog",
                        "gateway timeout: stream stalled silently for {}s waiting on upstream API/proxy".format(
                            int(idle_now)
                        ),
                    )
                    continue
            if heartbeat_sec and idle_now >= heartbeat_sec and now - last_beat >= heartbeat_sec:
                last_beat = now
                progress.stage(
                    "waiting", "",
                    idle_s=int(now - ref), elapsed_s=int(now - t_spawn), events=state.n_events,
                    tools=len(state.tools_used), retries=state.retry_count or None,
                )

    t_err = threading.Thread(target=drain_stderr, daemon=True)
    t_err.start()
    t_mon = threading.Thread(target=monitor, daemon=True)
    t_mon.start()

    aborted_exc = False
    # Feed prompt safely via stdin and close stdin so claude -p begins immediately
    try:
        proc.stdin.write(prompt_text)
        proc.stdin.close()
    except BaseException:
        pass

    try:
        for line in proc.stdout:
            if (stop_event is not None and stop_event.is_set()) or progress.pipe_broken:
                aborted_exc = True
                do_kill()
                raise BrokenPipeError("client disconnected")
            state.feed(line)
    except BaseException:
        aborted_exc = True
        do_kill()
        raise
    finally:
        if aborted_exc or (stop_event is not None and stop_event.is_set()) or progress.pipe_broken:
            do_kill()
            try:
                proc.wait(timeout=5)
            except Exception:
                pass
        else:
            try:
                proc.wait(timeout=15)
            except BaseException:
                do_kill()
                try:
                    proc.wait(timeout=5)
                except Exception:
                    pass
            if kill_started[0]:
                kill_done.wait(timeout=15)
        done.set()
        t_mon.join(timeout=2)
        t_err.join(timeout=5)
        for fh in (proc.stdout, proc.stderr):
            try:
                fh.close()
            except Exception:
                pass
    progress.end_text()
    t_end = time.time()

    stderr_text = redact_secrets("".join(stderr_chunks).strip())
    if state.raw_non_json and not stderr_text:
        stderr_text = redact_secrets("\n".join(state.raw_non_json[:10]))
    extra = state.synthesized_stderr()
    if extra:
        stderr_text = redact_secrets((stderr_text + "\n" + extra).strip())

    return {
        "returncode": proc.returncode,
        "timed_out": timed_out_flag[0],
        "result_ev": state.result_ev,
        "rate_ev": state.last_rate_ev,
        "assistant_texts": state.assistant_texts,
        "tools_used": state.tools_used,
        "model": state.model_seen,
        "stderr": stderr_text,
        "abort_reason": state.abort_reason or None,
        "timings_ms": {
            "init": state._since(state.t_init),
            "ttfb": state._since(state.t_first_output),
            "claude_total": _ms(t_end - t_spawn),
        },
        "api_retries": state.retry_count,
    }


def save_run_record(record):
    RUNS_DIR.mkdir(parents=True, exist_ok=True)
    try:
        os.chmod(str(RUNS_DIR), 0o700)
    except OSError:
        pass
    path = RUNS_DIR / "{}.json".format(record["run_id"])
    atomic_write_text(path, json.dumps(record, indent=2, ensure_ascii=False) + "\n", mode=0o600)
    # Prune beyond latest 100 run logs
    files = sorted(RUNS_DIR.glob("run-*.json"), key=lambda p: p.stat().st_mtime, reverse=True)
    for old in files[100:]:
        try:
            old.unlink()
        except Exception:
            pass


if __name__ == "__main__":
    # No plaintext shell, manual repository path, or legacy unguarded handoff.
    sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
    if len(sys.argv) != 3 or sys.argv[1] != "--device":
        print(json.dumps({"ok":False,"error":"use_isolated_client"}))
        sys.exit(2)
    from fleet_gateway import admin_cli
    sys.exit(admin_cli(sys.argv[1:]))
