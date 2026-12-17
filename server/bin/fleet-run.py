#!/usr/bin/env python3
"""
US Orca Claude Fleet - Scheme A Auto-Router & Automatic Rate-Limit Failover Engine
Runs on the remote Linux fleet host, strictly dispatching native `claude` inside
each isolated container (orca-claude-N) with atomic per-account locking, live
stream-json 5H/7D quota telemetry, exact reset-time cooldowns, and automatic
cross-container Git WIP / context failover via /git-relay.

Python 3.8+ stdlib only. Zero secrets stored or printed.

Node-3 runtime/streaming revision (proposals/node3-runtime-streaming):
  * Live stage progress on stderr (text or --progress ndjson) with elapsed timestamps:
    pick / lock / repo-prep / CLI init / TTFB / tool calls / 5H-7D quota / heartbeat.
  * --stream: assistant text (token deltas via --include-partial-messages) flushed live
    to stderr; stdout stays reserved for the final result / --json document.
  * Git fast path: pre-run alignment is ONE docker exec (was 3) and skips remote rewrite,
    fetch, checkout and backup when HEAD == relay fleet/latest. Post-run sync is ONE
    docker exec (was 2) with a single multi-refspec push and no in-container python.
  * Fast fail-over: line-level detection of rejected rate_limit_event, synthetic
    "hit your limit" messages and repeated api_retry (429/529/5xx/network) aborts the
    attempt after a short grace instead of waiting for CLI back-off or --timeout-sec.
    Abort/timeout now kill the claude process INSIDE the container (previously only the
    host-side `docker exec` client was killed, which could leave a headless turn running
    on the account after its flock was released).
  * Fail-over pick + cooldown stamp run concurrently, cooldown is stamped before the
    Git hand-off, and the pre-selected successor is reused (one fleet-pick less).
"""

import argparse
import datetime
import errno
import fcntl
import json
import os
import pathlib
import random
import re
import signal
import string
import subprocess
import sys
import tempfile
import threading
import time

STATE_DIR = pathlib.Path(os.environ.get("FLEET_STATE_DIR") or "/opt/orca-fleet/state")
LOCKS_DIR = STATE_DIR / "locks"
RUNS_DIR = STATE_DIR / "runs"
QUOTA_FILE = STATE_DIR / "quota.json"
QUOTA_LOCK = STATE_DIR / "quota.lock"
RELAY_HOST_DIR = pathlib.Path(os.environ.get("FLEET_RELAY_HOST_DIR") or "/opt/orca-fleet/git-relay")
RELAY_MOUNT_DIR = (os.environ.get("RELAY_MOUNT_DIR") or "/git-relay").rstrip("/") or "/git-relay"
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


def redact_secrets(text, max_len=0):
    """Strip credentials, tokens, headers, and URL userinfo from logs/errors/records."""
    if text is None:
        return ""
    s = str(text)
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
    Assistant text (--stream) is written raw in text mode, or as {"ev":"text","text":..} in ndjson.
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
        if not self.stream or not s:
            return
        if self.fmt == "ndjson":
            self._write(json.dumps({"ev": "text", "t": round(self.elapsed(), 3), "text": s}, ensure_ascii=False) + "\n")
            return
        self._mid_line = not s.endswith("\n")
        self._write(s)

    def end_text(self):
        if self.stream and self.fmt != "ndjson" and self._mid_line:
            self._mid_line = False
            self._write("\n")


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
    rnd = "".join(random.choice(string.ascii_lowercase + string.digits) for _ in range(4))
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


class InstanceLock:
    """Atomic non-blocking per-account flock so 1 Claude account never runs >1 concurrent turn."""

    def __init__(self, inst, run_id):
        self.inst = inst
        self.run_id = run_id
        self.path = LOCKS_DIR / "{}.lock".format(inst)
        self.fd = None

    def acquire(self):
        LOCKS_DIR.mkdir(parents=True, exist_ok=True)
        fd = os.open(str(self.path), os.O_CREAT | os.O_RDWR, 0o600)
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            os.close(fd)
            return False
        os.ftruncate(fd, 0)
        os.lseek(fd, 0, os.SEEK_SET)
        meta = json.dumps({"pid": os.getpid(), "run_id": self.run_id, "ts": int(time.time())})
        os.write(fd, (meta + "\n").encode("utf-8"))
        self.fd = fd
        return True

    def release(self):
        if self.fd is not None:
            try:
                fcntl.flock(self.fd, fcntl.LOCK_UN)
            except Exception:
                pass
            try:
                os.close(self.fd)
            except Exception:
                pass
            self.fd = None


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
            data = json.loads(QUOTA_FILE.read_text() or "{}") if QUOTA_FILE.exists() else {}
        except Exception:
            data = {}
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
            mode=0o640,
            uid=0,
            gid=1001,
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
    if timed_out:
        return {
            "status": "timeout",
            "failover": False,
            "cooldown_until": 0,
            "cooldown_reason": "",
            "detail": "Execution timed out",
        }

    is_error = False
    api_status = None
    result_text = ""
    subtype = ""
    if isinstance(result_ev, dict):
        is_error = bool(result_ev.get("is_error"))
        api_status = result_ev.get("api_error_status")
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
    if returncode == 0 and not is_error and result_ev is not None and not rl_rejected:
        return {
            "status": "success",
            "failover": False,
            "cooldown_until": 0,
            "cooldown_reason": "",
            "detail": "ok",
        }

    # 0a. Account restricted / on hold (non-retryable fast circuit breaker, 24h quarantine)
    if _ACCOUNT_RESTRICTED_RE.search(low):
        return {
            "status": "account_restricted",
            "failover": True,
            "retryable": False,
            "cooldown_until": now + 24 * 3600,
            "cooldown_reason": "account_restricted_manual_review",
            "detail": (redact_secrets(combined, 300) or "account_restricted"),
        }

    # 0b. Explicit OAuth / login rejection (`sign_in_not_permitted`, 12h quarantine)
    if _SIGN_IN_NOT_PERMITTED_RE.search(low):
        return {
            "status": "auth_sign_in_not_permitted",
            "failover": True,
            "retryable": False,
            "cooldown_until": now + 12 * 3600,
            "cooldown_reason": "auth_sign_in_not_permitted",
            "detail": (redact_secrets(combined, 300) or "auth_sign_in_not_permitted"),
        }

    # 0c. Billing / credit balance exhaustion (including 429 billing errors — never retry blindly)
    if _BILLING_EXHAUSTED_RE.search(low):
        return {
            "status": "billing_exhausted",
            "failover": True,
            "retryable": False,
            "cooldown_until": now + 6 * 3600,
            "cooldown_reason": "billing_exhausted_check_credits",
            "detail": (redact_secrets(combined, 300) or "billing_exhausted"),
        }

    # 1. Rate limit / quota exhaustion (highest priority for failover)
    rate_limit_patterns = RATE_LIMIT_PATTERNS
    is_rate_limit = rl_rejected or (api_status == 429) or any(re.search(p, low) for p in rate_limit_patterns)
    if is_rate_limit:
        is_weekly = (rl_type == "seven_day") or bool(re.search(r"7[- ]day|weekly\s+limit", low))
        is_5h = (rl_type == "five_hour") or bool(re.search(r"5[- ]hour|usage\s+limit|hit\s+your\s+limit|reached\s+your", low))
        parsed_ts = rl_resets_at + 120 if rl_resets_at > now else parse_reset_timestamp(combined, container_tz, now)
        if parsed_ts and parsed_ts > now:
            # Clamp sensibly: [10m, 24h]
            min_ts = now + 600
            max_ts = now + (86400 * 2 if is_weekly else 86400)
            until_ts = max(min_ts, min(max_ts, parsed_ts))
        else:
            if is_weekly:
                until_ts = now + 12 * 3600
            elif is_5h:
                until_ts = now + 300 * 60
            else:
                until_ts = now + 15 * 60
        st = "rate_limit_7d" if is_weekly else ("rate_limit_5h" if is_5h else "rate_limit_generic")
        return {
            "status": st,
            "failover": True,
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
            "failover": True,
            "cooldown_until": now + 5 * 60,
            "cooldown_reason": "overloaded_transient",
            "detail": (redact_secrets(combined, 300) or "overloaded_transient"),
        }

    # 3. Auth / account suspended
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
            "failover": True,
            "cooldown_until": now + 12 * 3600,
            "cooldown_reason": "auth_error_check_account",
            "detail": (redact_secrets(combined, 300) or "auth_or_ban"),
        }

    # 4. Non-retryable CLI / task error
    return {
        "status": "task_or_cli_error",
        "failover": False,
        "cooldown_until": 0,
        "cooldown_reason": "",
        "detail": (redact_secrets(combined, 400) or "exit_code={}".format(returncode)),
    }


def pick_instance(repo, excludes, prefer, pick_mode=""):
    cmd = [str(BIN_DIR / "fleet-pick.sh"), "--json"]
    if repo:
        cmd.extend(["--repo", repo])
    if excludes:
        cmd.extend(["--exclude", ",".join(sorted(excludes))])
    if prefer:
        cmd.extend(["--prefer", prefer])
    if pick_mode:
        cmd.extend(["--mode", pick_mode])
    p = run_cmd(cmd, timeout=30)
    try:
        data = json.loads(p.stdout)
    except Exception:
        return None, {"ok": False, "error": "pick_parse_failed", "raw": redact_secrets(p.stdout, 300), "stderr": redact_secrets(p.stderr, 300)}
    if p.returncode != 0 or not data.get("ok"):
        return None, data
    return data["selected"], data


def is_relay_writable_host():
    """Detect whether RELAY_HOST_DIR is writable before creating bare repos or writing sync metadata."""
    try:
        RELAY_HOST_DIR.mkdir(parents=True, exist_ok=True)
        probe = RELAY_HOST_DIR / ".orca-relay-write-probe-{}".format(os.getpid())
        fd = os.open(str(probe), os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600)
        os.close(fd)
        os.unlink(str(probe))
        return True, ""
    except OSError as e:
        return False, str(e)


def init_relay_bare(repo):
    RELAY_HOST_DIR.mkdir(parents=True, exist_ok=True)
    relay_bare_host = RELAY_HOST_DIR / "{}.git".format(repo)
    if not relay_bare_host.exists():
        run_cmd(["git", "init", "--bare", str(relay_bare_host)], timeout=15)
        run_cmd(["git", "--git-dir", str(relay_bare_host), "symbolic-ref", "HEAD", "refs/heads/fleet/latest"], timeout=10)
        # -P -h: never dereference symlinks planted in shared relay dir.
        run_cmd(["chown", "-R", "-P", "-h", "1001:1001", str(relay_bare_host)], timeout=15)
    return relay_bare_host


def write_sync_meta(repo, meta):
    try:
        RELAY_HOST_DIR.mkdir(parents=True, exist_ok=True)
        meta_path = RELAY_HOST_DIR / "{}.sync.json".format(repo)
        atomic_write_text(
            meta_path,
            json.dumps(meta, indent=2, ensure_ascii=False) + "\n",
            mode=0o640,
            uid=1001,
            gid=1001,
        )
    except Exception:
        pass


# One docker exec: probe dir/git/relay and align with relay fleet/latest.
# stdout protocol (one token per line, parsed by parse_prep_output):
#   STATE:MISSING                       -> dir absent (fall through to clone paths)
#   STATE:PRESENT                       -> dir exists (always printed before any git work)
#   STATE:NOT_GIT | STATE:NO_RELAY | NO_RELAY_LATEST
#   UP_TO_DATE:<sha7> | UP_TO_DATE_DIRTY:<sha7>          (fast path: zero writes)
#   SYNCED:<sha7> BACKUP:<branch|-> FETCH:<0|1>
PREP_SYNC_SCRIPT = r"""
set -uo pipefail
if [ ! -d "$REPO_PATH" ]; then echo "STATE:MISSING"; exit 0; fi
cd "$REPO_PATH" || { echo "STATE:MISSING"; exit 0; }
echo "STATE:PRESENT"
if [ "$(git rev-parse --is-inside-work-tree 2>/dev/null)" != "true" ]; then echo "STATE:NOT_GIT"; exit 0; fi
if [ "${RELAY_EXISTS:-0}" != "1" ] || [ ! -d "$RELAY_BARE" ]; then echo "STATE:NO_RELAY"; exit 0; fi
set -e
# Local object-store read of the relay ref (no upload-pack round trip like ls-remote).
RELAY_SHA=$(git --git-dir="$RELAY_BARE" rev-parse -q --verify "refs/heads/fleet/latest^{commit}" 2>/dev/null || true)
if [ -z "$RELAY_SHA" ]; then echo "NO_RELAY_LATEST"; exit 0; fi
CUR_SHA=$(git rev-parse -q --verify HEAD 2>/dev/null || true)
if [ "$CUR_SHA" = "$RELAY_SHA" ]; then
  # FAST PATH: already aligned -> no remote rewrite, no fetch, no checkout, no backup.
  if [ -z "$(git status --porcelain 2>/dev/null | head -c1)" ]; then
    echo "UP_TO_DATE:${CUR_SHA:0:7}"
  else
    echo "UP_TO_DATE_DIRTY:${CUR_SHA:0:7}"
  fi
  exit 0
fi
if [ "$(git remote get-url relay 2>/dev/null || true)" != "$RELAY_BARE" ]; then
  git remote set-url relay "$RELAY_BARE" >/dev/null 2>&1 || git remote add relay "$RELAY_BARE" >/dev/null 2>&1 || true
fi
BACKUP=""
if [ -n "$(git status --porcelain)" ]; then
  TS=$(date -u +%Y%m%d-%H%M%S)
  BACKUP="backup/pre-sync-${TS}"
  git checkout -b "$BACKUP" >/dev/null 2>&1 || true
  git add -A
  git -c user.name="Orca Sync" -c user.email="sync@local" commit -m "backup: pre-sync snapshot before pulling fleet/latest" >/dev/null 2>&1 || true
fi
FETCH=0
if ! git cat-file -e "${RELAY_SHA}^{commit}" 2>/dev/null; then
  git fetch -q --no-tags "$RELAY_BARE" refs/heads/fleet/latest >/dev/null 2>&1
  FETCH=1
fi
git checkout -B fleet-work "$RELAY_SHA" >/dev/null 2>&1
echo "SYNCED:${RELAY_SHA:0:7} BACKUP:${BACKUP:--} FETCH:${FETCH}"
"""


def docker_exec_script(cont, script, env, timeout):
    cmd = ["docker", "exec", "-i", "-u", "coder"]
    for k, v in env.items():
        cmd.extend(["-e", "{}={}".format(k, v)])
    cmd.extend([cont, "bash", "-s"])
    return run_cmd(cmd, input_text=script, timeout=timeout)


def parse_prep_output(stdout):
    """Returns (present: bool|None, tag: str). present=None means the exec produced nothing."""
    lines = [l.strip() for l in (stdout or "").splitlines() if l.strip()]
    if not lines:
        return None, ""
    if "STATE:MISSING" in lines:
        return False, "STATE:MISSING"
    present = "STATE:PRESENT" in lines
    return present, lines[-1]


def ensure_repo_on_instance(inst, repo, git_url, quiet=False):
    """
    Ensure /home/coder/workspaces/<repo> exists inside orca-<inst> and is aligned
    with /git-relay/<repo>.git refs/heads/fleet/latest (if present).
    Never deletes dirty uncommitted changes (snapshots them to backup/pre-sync-* first).
    Returns (ok, repo_path, message).

    Node-3: the common "repo already present" case is ONE docker exec
    (previously `test -d` + `git rev-parse` + sync script = 3 execs), and the
    already-aligned case performs no git writes, no fetch and no checkout.
    """
    if not repo:
        return True, "/home/coder/workspaces", "workspace_root"
    if not SAFE_REPO_RE.match(repo):
        return False, "", "Invalid repo name: {}".format(repo)

    cont = "orca-{}".format(inst)
    repo_path = "/home/coder/workspaces/{}".format(repo)
    relay_bare_host = RELAY_HOST_DIR / "{}.git".format(repo)
    relay_bare_cont = "/git-relay/{}.git".format(repo)

    # 1. Already present inside target container? Probe + align in a single exec.
    sp = docker_exec_script(
        cont,
        PREP_SYNC_SCRIPT,
        {
            "REPO_PATH": repo_path,
            "RELAY_BARE": relay_bare_cont,
            "RELAY_EXISTS": "1" if relay_bare_host.exists() else "0",
        },
        timeout=60,
    )
    present, tag = parse_prep_output(sp.stdout)
    if present:
        if sp.returncode != 0:
            log_err("Pre-run sync warning on us-{}: {}".format(inst, redact_secrets(sp.stderr, 180)), quiet)
            return True, repo_path, "already_present"
        if tag.startswith("SYNCED:"):
            log_err("Synced '{}' on us-{} to relay fleet/latest ({})".format(repo, inst, tag.split(":", 1)[1]), quiet)
            return True, repo_path, tag.split(" ")[0]
        if tag.startswith("UP_TO_DATE") or tag == "NO_RELAY_LATEST":
            return True, repo_path, tag
        return True, repo_path, "already_present"

    # 2. If relay bare doesn't exist yet, check if another running container has it and bootstrap relay
    if not relay_bare_host.exists():
        st_p = run_cmd([str(BIN_DIR / "fleet-status.sh"), "--json"], timeout=20)
        if st_p.returncode == 0:
            try:
                st = json.loads(st_p.stdout)
                for other in st.get("instances", []):
                    if other["instance"] != inst and other["running"] and repo in other.get("repos", []):
                        log_err("Bootstrapping repo '{}' into /git-relay from us-{}".format(repo, other["instance"]), quiet)
                        init_relay_bare(repo)
                        push_cmd = (
                            "cd /home/coder/workspaces/{repo} && "
                            "git push {relay} HEAD:refs/heads/fleet/latest --force >/dev/null 2>&1 && "
                            "git push {relay} HEAD:refs/heads/main --force >/dev/null 2>&1"
                        ).format(repo=repo, relay=relay_bare_cont)
                        run_cmd(["docker", "exec", "-u", "coder", other["container"], "bash", "-lc", push_cmd], timeout=60)
                        break
            except Exception:
                pass

    # 3. Clone from /git-relay/<repo>.git if available (checkout fleet/latest if present)
    if relay_bare_host.exists():
        log_err("Cloning '{}' from /git-relay onto us-{}".format(repo, inst), quiet)
        clone_script = r"""
set -euo pipefail
mkdir -p /home/coder/workspaces
git clone --no-local "$RELAY_BARE" "$REPO_PATH" >/dev/null 2>&1
cd "$REPO_PATH"
git remote rename origin relay >/dev/null 2>&1 || true
if git ls-remote "$RELAY_BARE" refs/heads/fleet/latest 2>/dev/null | grep -q fleet/latest; then
  git fetch "$RELAY_BARE" refs/heads/fleet/latest >/dev/null 2>&1
  git checkout -B fleet-work FETCH_HEAD >/dev/null 2>&1
fi
"""
        p = run_cmd(
            [
                "docker", "exec", "-i", "-u", "coder",
                "-e", "REPO_PATH={}".format(repo_path),
                "-e", "RELAY_BARE={}".format(relay_bare_cont),
                cont, "bash", "-s",
            ],
            input_text=clone_script,
            timeout=120,
        )
        if p.returncode == 0:
            return True, repo_path, "cloned_from_relay"
        return False, "", "Failed cloning from relay: {}".format(redact_secrets(p.stderr, 200))

    # 4. Clone from --git-url via container's isolated proxy (deliver URL on stdin, never argv)
    if git_url:
        log_err("Cloning '{}' from remote URL via us-{} isolated proxy".format(repo, inst), quiet)
        p = run_cmd(
            ["docker", "exec", "-i", "-u", "coder", "-e", "REPO_PATH={}".format(repo_path), "-e", "GIT_TERMINAL_PROMPT=0",
             cont, "bash", "-lc",
             'unset EGRESS_PROXY_URL; IFS= read -r GIT_URL; mkdir -p /home/coder/workspaces && git clone -q "$GIT_URL" "$REPO_PATH"'],
            input_text=git_url + "\n",
            timeout=180,
        )
        if p.returncode == 0:
            return True, repo_path, "cloned_from_url"
        return False, "", "Failed cloning git_url: {}".format(redact_secrets(p.stderr, 300))

    return False, "", "Repo '{}' not found in any container or /git-relay (run `us-claude push <dir>` or pass --git-url)".format(repo)


POST_SYNC_SCRIPT = r"""
set -euo pipefail
cd "$REPO_PATH" 2>/dev/null || { echo "STATE=NOT_GIT"; exit 0; }
if [ "$(git rev-parse --is-inside-work-tree 2>/dev/null)" != "true" ]; then echo "STATE=NOT_GIT"; exit 0; fi
RELAY_DIR="$(dirname "$RELAY_BARE")"
if [ ! -w "$RELAY_DIR" ] || ! ( : > "$RELAY_DIR/.orca-write-probe-$$" ) 2>/dev/null; then
  echo "STATE=READ_ONLY_RELAY"
  exit 0
fi
rm -f "$RELAY_DIR/.orca-write-probe-$$" 2>/dev/null || true
if [ "$(git remote get-url relay 2>/dev/null || true)" != "$RELAY_BARE" ]; then
  git remote set-url relay "$RELAY_BARE" >/dev/null 2>&1 || git remote add relay "$RELAY_BARE" >/dev/null 2>&1 || true
fi
AUTO_COMMITTED=0
if [ -n "$(git status --porcelain)" ]; then
  git add -A
  git -c user.name="US Claude Fleet" -c user.email="us-claude@local" commit -m "chore(us-claude): auto-sync from us-${INST} (${RUN_ID})" >/dev/null
  AUTO_COMMITTED=1
fi
HEAD_FULL=$(git rev-parse HEAD)
RELAY_SHA=$(git --git-dir="$RELAY_BARE" rev-parse -q --verify refs/heads/fleet/latest 2>/dev/null || true)
CHANGED=0
if [ "$HEAD_FULL" != "$RELAY_SHA" ]; then
  if [ "${NO_LATEST:-0}" = "1" ]; then
    git push -q --force "$RELAY_BARE" "HEAD:refs/heads/runs/${RUN_ID}" >/dev/null 2>&1
  else
    # One connection, two refspecs (was two separate pushes).
    git push -q --force "$RELAY_BARE" "HEAD:refs/heads/fleet/latest" "HEAD:refs/heads/runs/${RUN_ID}" >/dev/null 2>&1
  fi
  CHANGED=1
fi
echo "STATE=OK"
echo "FULL_SHA=${HEAD_FULL}"
echo "SHA=${HEAD_FULL:0:7}"
echo "AUTO_COMMITTED=${AUTO_COMMITTED}"
echo "CHANGED=${CHANGED}"
echo "SUBJECT=$(git log -1 --pretty=%s 2>/dev/null | head -n1 || true)"
"""


def parse_kv_lines(stdout):
    out = {}
    for line in (stdout or "").splitlines():
        if "=" in line:
            k, v = line.split("=", 1)
            out[k.strip()] = v
    return out


def parse_post_sync(stdout, run_id="", no_latest=False):
    """Map POST_SYNC_SCRIPT key=value output to the legacy relay_sync JSON shape (or None if not a git repo)."""
    kv = parse_kv_lines(stdout)
    if kv.get("STATE") == "NOT_GIT":
        return None
    if kv.get("STATE") == "READ_ONLY_RELAY":
        return {
            "synced": False,
            "error": "read_only_relay",
            "detail": "Relay mount is read-only inside container; skipped push to relay",
        }
    if kv.get("STATE") != "OK" or not kv.get("FULL_SHA"):
        return {"synced": False, "error": "invalid_sync_json"}
    return {
        "synced": True,
        "sha": kv.get("SHA") or kv["FULL_SHA"][:7],
        "full_sha": kv["FULL_SHA"],
        "auto_committed": kv.get("AUTO_COMMITTED") == "1",
        "changed": kv.get("CHANGED") == "1",
        "branch": ("runs/" + run_id) if (no_latest and run_id) else "fleet/latest",
        "subject": kv.get("SUBJECT", ""),
    }


def sync_repo_to_relay(inst, repo, repo_path, run_id, quiet=False, no_latest=False):
    """
    Post-run closed-loop sync: auto-commits any uncommitted changes in the repo and
    pushes HEAD -> /git-relay/<repo>.git refs/heads/fleet/latest & refs/heads/runs/<run_id>
    (or only refs/heads/runs/<run_id> when no_latest=True, used by parallel fanout).

    Node-3: ONE docker exec (git check folded into the script), one multi-refspec push,
    and no in-container python3 spawn for JSON encoding.
    """
    if not repo:
        return None
    host_writable, ro_err = is_relay_writable_host()
    if not host_writable:
        msg = "Relay directory is read-only ({}); skipped post-run push".format(redact_secrets(ro_err, 120))
        log_err("Post-run relay sync skipped on us-{} [read_only_relay]: {}".format(inst, msg), quiet)
        return {"synced": False, "error": "read_only_relay", "detail": msg}
    if not (RELAY_HOST_DIR / "{}.git".format(repo)).exists():
        # Rare first-time path: keep original semantics (don't create a relay for a non-git dir).
        if not is_git_repo_in_container(inst, repo_path):
            return None
        init_relay_bare(repo)
    cont = "orca-{}".format(inst)
    relay_bare_cont = "{}/{}.git".format(RELAY_MOUNT_DIR, repo)

    p = docker_exec_script(
        cont,
        POST_SYNC_SCRIPT,
        {
            "REPO_PATH": repo_path,
            "RELAY_BARE": relay_bare_cont,
            "INST": inst,
            "RUN_ID": run_id,
            "NO_LATEST": "1" if no_latest else "0",
        },
        timeout=90,
    )
    if p.returncode != 0:
        err_s = redact_secrets(p.stderr, 220)
        log_err("Post-run relay sync warning on us-{}: {}".format(inst, err_s), quiet)
        return {"synced": False, "error": err_s}
    info = parse_post_sync(p.stdout, run_id=run_id, no_latest=no_latest)
    if info is None or not info.get("synced"):
        return info
    if info.get("changed"):
        if not no_latest:
            now = int(time.time())
            write_sync_meta(repo, {
                "repo": repo,
                "last_writer": "us-{}".format(inst),
                "run_id": run_id,
                "sha": info["sha"],
                "full_sha": info["full_sha"],
                "subject": info.get("subject", ""),
                "updated_at": utc_iso(now),
                "updated_ts": now,
            })
        log_err(
            "Synced '{}' -> /git-relay ({} @ {}, auto_committed={})".format(
                repo, info["branch"], info["sha"], info["auto_committed"]
            ),
            quiet,
        )
    return info


def is_git_repo_in_container(inst, repo_path):
    p = run_cmd(
        ["docker", "exec", "-u", "coder", "orca-{}".format(inst), "git", "-C", repo_path, "rev-parse", "--is-inside-work-tree"],
        timeout=10,
    )
    return p.returncode == 0


def set_cooldown_until(inst, until_ts, reason):
    run_cmd([str(BIN_DIR / "fleet-cooldown.sh"), "set-until", inst, str(int(until_ts)), reason], timeout=15)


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
            if joined and (synthetic or ev.get("error")):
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
        if self.retry_abort_after <= 0 or self.retry_count < self.retry_abort_after:
            return
        if status in (401, 403):
            return  # auth: CLI fails fast by itself; let classify_outcome handle it.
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


def run_claude_attempt(inst, cwd, prompt_text, model, effort, permission_mode, timeout_sec, quiet=False,
                       progress=None, stream=False, heartbeat_sec=20, abort_grace_sec=3.0,
                       retry_abort_after=4, first_event_timeout_sec=90,
                       stream_stall_timeout_sec=120, retry_stall_timeout_sec=45,
                       on_rate=None, stop_event=None):
    """
    Executes native `claude -p --output-format stream-json --verbose` inside orca-<inst>.
    Delivers prompt via stdin (zero shell injection risk). Streams progress live.
    Synchronously terminates the in-container claude PID on timeout, abort, signal, or broken pipe
    BEFORE returning (and therefore strictly before InstanceLock.release()).
    """
    cont = "orca-{}".format(inst)
    progress = progress or Progress(quiet=True)
    claude_args = ["claude", "-p", "--output-format", "stream-json", "--verbose"]
    if stream:
        claude_args.append("--include-partial-messages")
    if permission_mode:
        claude_args.extend(["--permission-mode", permission_mode])
    if model:
        claude_args.extend(["--model", model])
    if effort:
        claude_args.extend(["--effort", effort])

    # The wrapper prints its PID (== claude's PID after exec) on stderr so the engine can
    # terminate the in-container process on abort/timeout/signal. No secrets involved.
    docker_cmd = scrub_exec_argv([
        "docker", "exec", "-i", "-u", "coder", "-w", cwd, cont,
        "bash", "-lc", 'unset EGRESS_PROXY_URL; echo "{}$$" >&2; exec "$@"'.format(PID_MARKER), "--",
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
                    if v.isdigit():
                        pid_holder[0] = v
                        continue
                stderr_chunks.append(line)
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


def build_continuation_prompt(original_prompt, prior_attempts, handoff_info):
    parts = [
        "【自动跨号接力续做说明】",
        "前序独立隔离环境在执行过程中触发了上游限流或瞬态故障，调度器已自动切换至当前隔离环境继续完成同一任务。",
    ]
    if handoff_info:
        parts.append(
            "- 代码与未提交改动已通过 `/git-relay` 同步并检出至分支 `{}`（仓库路径：`{}`）。".format(
                handoff_info.get("wip_branch", ""), handoff_info.get("target_repo_path", "")
            )
        )
        parts.append(
            "- 请先阅读纯文本交接单 `{}` 并运行 `git status` / `git log -n 3`，不要重复已完成步骤，直接补齐剩余工作并验证。".format(
                handoff_info.get("handoff_brief_in_container", "")
            )
        )
    if prior_attempts:
        last = prior_attempts[-1]
        if last.get("tools_used"):
            parts.append("- 前序已调用工具轨迹（供参考）：{}".format(", ".join(last["tools_used"][-12:])))
        excerpt = (last.get("partial_text") or "").strip()
        if excerpt:
            parts.append("- 前序中断前已输出的部分内容摘要：\n```\n{}\n```".format(excerpt[-2000:]))
    parts.append("\n=== 原始任务需求（请完整完成并给出最终答复） ===\n{}".format(original_prompt))
    return "\n".join(parts)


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


def parse_simulate_map(raw):
    sim = {}
    if not raw:
        return sim
    for item in raw.split(","):
        item = item.strip()
        if not item:
            continue
        if ":" in item:
            k, msg = item.split(":", 1)
            sim[norm_inst(k)] = msg.strip()
        else:
            sim[norm_inst(item)] = "You've hit your 5-hour limit · resets in 45 minutes"
    return sim


def run_parallel(*fns):
    """Run zero-arg callables concurrently; return their results in order (exceptions -> None)."""
    results = [None] * len(fns)

    def wrap(i, fn):
        try:
            results[i] = fn()
        except Exception:
            results[i] = None

    threads = [threading.Thread(target=wrap, args=(i, fn), daemon=True) for i, fn in enumerate(fns)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    return results


def build_arg_parser():
    ap = argparse.ArgumentParser(description="US Orca Claude Fleet Auto-Router & Failover Engine")
    ap.add_argument("--prompt", default="", help="Prompt text")
    ap.add_argument("--prompt-file", default="", help="Read prompt from file")
    ap.add_argument("--prompt-stdin", action="store_true", help="Read prompt from stdin")
    ap.add_argument("--repo", default="", help="Target repo name under /home/coder/workspaces/<repo>")
    ap.add_argument("--git-url", default="", help="Optional git URL to clone if --repo does not exist yet")
    ap.add_argument("--prefer", default="", help="Soft preference for an instance (e.g. claude-1)")
    ap.add_argument("--exclude", default="", help="Comma-separated instances to exclude")
    ap.add_argument("--model", default="", help="Optional Claude model alias/id")
    ap.add_argument("--effort", default="", help="Optional effort level (low|medium|high|xhigh|max)")
    ap.add_argument("--permission-mode", default="acceptEdits", help="Claude CLI permission mode (default: acceptEdits)")
    ap.add_argument("--max-attempts", type=int, default=5, help="Max account failover attempts (default: 5)")
    ap.add_argument("--timeout-sec", type=int, default=900, help="Per-attempt timeout in seconds (default: 900)")
    ap.add_argument("--json", action="store_true", dest="json_mode", help="Output structured JSON")
    ap.add_argument("--quiet", action="store_true", help="Suppress stderr progress messages")
    ap.add_argument("--simulate-rate-limit", default="", help="Test hook: inst[:message], comma-separated")
    # --- Node-3 additions (all optional; defaults keep legacy stdout/--json contract) ---
    ap.add_argument("--stream", action="store_true",
                    help="Flush assistant text live to stderr (adds --include-partial-messages)")
    ap.add_argument("--progress", choices=["text", "ndjson"], default="text",
                    help="stderr progress format: text (default) or ndjson for machine consumers")
    ap.add_argument("--heartbeat-sec", type=int, default=20,
                    help="Print a 'waiting' heartbeat after N idle seconds (0=off, default 20)")
    ap.add_argument("--abort-grace-sec", type=float, default=3.0,
                    help="Grace before killing an attempt after a fatal stream signal (default 3)")
    ap.add_argument("--retry-abort-after", type=int, default=4,
                    help="Abort+fail over after N CLI api_retry events for 429/5xx/529/network (0=off, default 4)")
    ap.add_argument("--first-event-timeout-sec", type=int, default=90,
                    help="Fail over if the CLI emits no stream-json event within N s (0=off, default 90)")
    ap.add_argument("--stream-stall-timeout-sec", type=int, default=120,
                    help="Watchdog: abort if upstream API stream stays silent for N s outside tool execution (0=off, default 120)")
    ap.add_argument("--retry-stall-timeout-sec", type=int, default=45,
                    help="Watchdog: abort if 429/api_retry response body hangs silently for N s (0=off, default 45)")
    ap.add_argument("--no-latest", action="store_true",
                    help="Push only refs/heads/runs/<run_id> and leave refs/heads/fleet/latest untouched (used by fanout)")
    ap.add_argument("--pick-mode", choices=["interactive", "batch"], default="",
                    help="Forward --mode interactive|batch to fleet-pick.sh (default: fleet-pick default)")
    return ap


def main(argv=None):
    ap = build_arg_parser()
    args = ap.parse_args(argv)

    if args.prompt_file:
        prompt_text = pathlib.Path(args.prompt_file).read_text(encoding="utf-8")
    elif args.prompt_stdin or (not args.prompt and not sys.stdin.isatty()):
        prompt_text = sys.stdin.read()
    else:
        prompt_text = args.prompt

    prompt_text = (prompt_text or "").strip()
    if not prompt_text:
        raise SystemExit("ERROR: prompt is empty (pass --prompt, --prompt-file, or pipe via stdin)")

    run_id = make_run_id()
    t0 = time.time()
    started_at = int(t0)
    sim_map = parse_simulate_map(args.simulate_rate_limit)
    stop_event = threading.Event()
    progress = Progress(
        quiet=args.quiet,
        fmt=args.progress,
        stream=args.stream,
        run_id=run_id,
        t0=t0,
        on_pipe_broken=stop_event.set,
    )
    progress.stage("start", run_id, repo=args.repo or None, stream=("on" if args.stream else None))

    saved_handlers = {}
    if threading.current_thread() is threading.main_thread():
        def _handle_signal(signum, _frame):
            stop_event.set()
            raise InterruptedBySignal(signum)

        for sig in (signal.SIGTERM, signal.SIGHUP, signal.SIGINT):
            try:
                saved_handlers[sig] = signal.getsignal(sig)
                signal.signal(sig, _handle_signal)
            except Exception:
                pass

    excludes = set()
    if args.exclude:
        for x in args.exclude.split(","):
            nx = norm_inst(x)
            if nx:
                excludes.add(nx)

    attempts = []
    last_handoff = None
    next_prefer = norm_inst(args.prefer)
    final_result = None
    preselected = None        # successor chosen during the previous fail-over (reused, saves one fleet-pick)
    preselected_data = None   # its pick payload (used directly when nobody is left)
    interrupted_code = None

    max_attempts = max(1, args.max_attempts)
    pick_guard = 0
    try:
        while len(attempts) < max_attempts and pick_guard < max_attempts + 10:
            pick_guard += 1
            attempt_no = len(attempts) + 1
            timings = {}
            # 1. Pick best eligible idle container
            t_pick = time.time()
            if preselected is not None or preselected_data is not None:
                selected, pick_data = preselected, (preselected_data or {})
                preselected, preselected_data = None, None
                reused = True
            else:
                selected, pick_data = pick_instance(args.repo, excludes, next_prefer, pick_mode=args.pick_mode)
                reused = False
            next_prefer = ""
            timings["pick"] = _ms(time.time() - t_pick)
            if selected:
                progress.stage("pick", "-> {}".format(selected.get("env_name")), ms=timings["pick"],
                               score=selected.get("score"), reused=("yes" if reused else None))
            if not selected:
                earliest = pick_data.get("earliest_resume_at")
                progress.stage("pick", "no eligible account", ms=timings["pick"])
                final_result = {
                    "ok": False,
                    "run_id": run_id,
                    "error": "all_accounts_exhausted",
                    "attempts": attempts,
                    "failovers": max(0, len(attempts) - 1),
                    "rejected": pick_data.get("rejected", []),
                    "earliest_resume_at": earliest,
                    "earliest_resume_iso": utc_iso(earliest) if earliest else None,
                    "duration_sec": int(time.time()) - started_at,
                }
                break

            inst = selected["instance"]
            env_name = selected["env_name"]
            email = selected["email"]
            container_tz = selected.get("tz") or "UTC"

            # 2. Acquire atomic per-account lock (strictly 1 concurrent session per Claude account)
            lock = InstanceLock(inst, run_id)
            if not lock.acquire():
                log_err("us-{} busy (lock contested), trying next candidate...".format(inst), args.quiet)
                excludes.add(inst)
                continue
            progress.stage("lock", "acquired us-{}".format(inst))

            try:
                # 3. Ensure target repo / workspace ready
                t_repo = time.time()
                ok_repo, cwd, repo_msg = ensure_repo_on_instance(inst, args.repo, args.git_url, quiet=args.quiet)
                timings["repo_prep"] = _ms(time.time() - t_repo)
                if args.repo:
                    progress.stage("git_align", repo_msg if ok_repo else "failed", ms=timings["repo_prep"])
                if not ok_repo:
                    final_result = {
                        "ok": False,
                        "run_id": run_id,
                        "error": "repo_prepare_failed",
                        "detail": redact_secrets(repo_msg, 300),
                        "instance": env_name,
                        "attempts": attempts,
                        "failovers": max(0, len(attempts) - 1),
                        "duration_sec": int(time.time()) - started_at,
                    }
                    break

                effective_prompt = (
                    prompt_text
                    if not attempts
                    else build_continuation_prompt(prompt_text, attempts, last_handoff)
                )

                log_err(
                    "attempt {}/{} -> {} ({}, score={}, cwd={})".format(
                        attempt_no, args.max_attempts, env_name, email, selected.get("score"), cwd
                    ),
                    args.quiet,
                )

                att_start = int(time.time())
                update_quota_state(inst, touch_last_used=True)

                # 4. Run native Claude CLI inside the isolated container (or controlled test simulation)
                if inst in sim_map:
                    sim_msg = sim_map[inst]
                    log_err("[SIMULATE] injecting rate limit on {}: {}".format(env_name, sim_msg), args.quiet)
                    exec_res = {
                        "returncode": 1,
                        "timed_out": False,
                        "result_ev": {"is_error": True, "result": sim_msg, "api_error_status": 429, "subtype": "error_rate_limit"},
                        "rate_ev": None,
                        "assistant_texts": ["[simulated partial work before 5h rate limit]"],
                        "tools_used": ["SimulatedWork"],
                        "model": args.model or "simulated",
                        "stderr": sim_msg,
                        "abort_reason": None,
                        "timings_ms": {},
                    }
                else:
                    exec_res = run_claude_attempt(
                        inst=inst,
                        cwd=cwd,
                        prompt_text=effective_prompt,
                        model=args.model,
                        effort=args.effort,
                        permission_mode=args.permission_mode,
                        timeout_sec=args.timeout_sec,
                        quiet=args.quiet,
                        progress=progress,
                        stream=args.stream,
                        heartbeat_sec=args.heartbeat_sec,
                        abort_grace_sec=args.abort_grace_sec,
                        retry_abort_after=args.retry_abort_after,
                        first_event_timeout_sec=args.first_event_timeout_sec,
                        stream_stall_timeout_sec=args.stream_stall_timeout_sec,
                        retry_stall_timeout_sec=args.retry_stall_timeout_sec,
                        on_rate=lambda rli, _i=inst: update_quota_state(_i, rli, touch_last_used=True),
                        stop_event=stop_event,
                    )
                timings.update({k: v for k, v in (exec_res.get("timings_ms") or {}).items() if v is not None})

                now = int(time.time())
                verdict = classify_outcome(
                    returncode=exec_res["returncode"],
                    result_ev=exec_res["result_ev"],
                    rate_ev=exec_res["rate_ev"],
                    stderr_text=exec_res["stderr"],
                    timed_out=exec_res["timed_out"],
                    container_tz=container_tz,
                    now=now,
                )
                progress.stage("claude_done", verdict["status"], ms=timings.get("claude_total"),
                               ttfb_ms=timings.get("ttfb"), abort=exec_res.get("abort_reason"))

                res_ev = exec_res["result_ev"] or {}
                partial_text = "\n".join(exec_res["assistant_texts"]).strip()
                att_record = {
                    "attempt": attempt_no,
                    "instance": inst,
                    "env_name": env_name,
                    "email": email,
                    "model": exec_res["model"],
                    "cwd": cwd,
                    "duration_sec": now - att_start,
                    "num_turns": res_ev.get("num_turns"),
                    "cost_usd": res_ev.get("total_cost_usd"),
                    "status": verdict["status"],
                    "detail": redact_secrets(verdict["detail"], 300),
                    "tools_used": exec_res["tools_used"][-15:],
                    "partial_text": redact_secrets(partial_text[-2500:]) if verdict["status"] != "success" else "",
                    "cooldown_until_iso": utc_iso(verdict["cooldown_until"]) if verdict["cooldown_until"] else None,
                    "abort_reason": exec_res.get("abort_reason"),
                    "timings_ms": timings,
                }

                # Proactive soft-drain: if succeeded but 5H utilization >= 98%, mark cooldown for NEXT runs
                if verdict["status"] == "success":
                    q_after = update_quota_state(inst, touch_last_used=True)
                    fh_pct = q_after.get("five_hour_pct")
                    fh_reset = int(q_after.get("five_hour_resets_at") or 0)
                    if fh_pct is not None and fh_pct >= 98.0 and fh_reset > now:
                        set_cooldown_until(inst, fh_reset + 60, "quota_near_limit_5h")
                        att_record["proactive_cooldown_iso"] = utc_iso(fh_reset + 60)

                    # Closed-loop post-run sync: push any new commits / uncommitted edits to /git-relay
                    t_sync = time.time()
                    relay_sync = (
                        sync_repo_to_relay(inst, args.repo, cwd, run_id, quiet=args.quiet, no_latest=args.no_latest)
                        if args.repo else None
                    )
                    if args.repo:
                        timings["post_sync"] = _ms(time.time() - t_sync)
                        progress.stage("relay_push", "changed" if (relay_sync or {}).get("changed") else "no-op",
                                       ms=timings["post_sync"], sha=(relay_sync or {}).get("sha"))

                    attempts.append(att_record)
                    final_text = str(res_ev.get("result") or partial_text or "")
                    final_result = {
                        "ok": True,
                        "run_id": run_id,
                        "final_env": env_name,
                        "final_email": email,
                        "model": exec_res["model"],
                        "repo": args.repo or None,
                        "cwd": cwd,
                        "handoff_branch": last_handoff.get("wip_branch") if last_handoff else None,
                        "relay_sync": relay_sync,
                        "failovers": len(attempts) - 1,
                        "attempts": attempts,
                        "quota_after": q_after,
                        "result": final_text,
                        "duration_sec": int(time.time()) - started_at,
                    }
                    break

                # Non-retryable error -> stop cleanly
                if not verdict["failover"]:
                    attempts.append(att_record)
                    final_result = {
                        "ok": False,
                        "run_id": run_id,
                        "error": verdict["status"],
                        "detail": redact_secrets(verdict["detail"], 300),
                        "final_env": env_name,
                        "failovers": len(attempts) - 1,
                        "attempts": attempts,
                        "duration_sec": int(time.time()) - started_at,
                    }
                    break

                # Retryable failure (rate limit / overload / auth) -> cooldown + automatic handoff!
                excludes.add(inst)
                until_ts = verdict["cooldown_until"] or (now + 15 * 60)
                cd_mins = max(1, int(round((until_ts - now) / 60.0)))
                log_err(
                    "{} hit {} (cooldown {}m until {}) -> initiating auto-failover...".format(
                        env_name, verdict["status"], cd_mins, utc_iso(until_ts)
                    ),
                    args.quiet,
                )

                # Stamp the exact cooldown FIRST (so concurrent pickers skip this account immediately)
                # while pre-selecting the successor in parallel.
                t_fo = time.time()
                excl_snapshot = set(excludes)
                par = run_parallel(
                    lambda: set_cooldown_until(inst, until_ts, verdict["cooldown_reason"] or verdict["status"]),
                    lambda: pick_instance(args.repo, excl_snapshot, "", pick_mode=args.pick_mode),
                )
                next_sel, next_data = par[1] if par[1] else (None, {})
                next_inst = next_sel["instance"] if next_sel else ""
                timings["failover_pick"] = _ms(time.time() - t_fo)
                progress.stage("failover", "{} -> {}".format(env_name, next_sel["env_name"] if next_sel else "none"),
                               reason=verdict["status"], cooldown_m=cd_mins, ms=timings["failover_pick"])

                handoff_info = None
                if args.repo and is_git_repo_in_container(inst, cwd):
                    note = "Auto-failover from {} due to {} (run_id={}). Tools: {}. Detail: {}".format(
                        env_name,
                        verdict["status"],
                        run_id,
                        ", ".join(exec_res["tools_used"][-10:]) or "none",
                        redact_secrets(verdict["detail"], 180),
                    )
                    ho_cmd = [
                        str(BIN_DIR / "handoff-wip.sh"),
                        "--from", inst,
                        "--repo", args.repo,
                        "--cooldown-min", str(cd_mins),
                        "--no-cooldown-write",   # engine already stamped the exact set-until above
                        "--note-stdin",          # keep note (stderr excerpt) off host argv
                        "--json",
                    ]
                    if next_inst:
                        ho_cmd.extend(["--to", next_inst])
                    t_ho = time.time()
                    ho_p = run_cmd(ho_cmd, input_text=redact_secrets(note, 600), timeout=120)
                    timings["handoff"] = _ms(time.time() - t_ho)
                    if ho_p.returncode == 0:
                        try:
                            handoff_info = json.loads(ho_p.stdout)
                            log_err(
                                "Git WIP handed off: {} -> {} (branch={}, brief={})".format(
                                    env_name,
                                    handoff_info.get("to_env"),
                                    handoff_info.get("wip_branch"),
                                    handoff_info.get("handoff_brief_in_container"),
                                ),
                                args.quiet,
                            )
                            progress.stage("handoff", handoff_info.get("wip_branch") or "", ms=timings["handoff"])
                        except Exception:
                            handoff_info = None
                    else:
                        log_err("handoff-wip warning: {}".format(redact_secrets(ho_p.stderr, 200)), args.quiet)

                att_record["handoff"] = handoff_info
                attempts.append(att_record)
                if handoff_info:
                    last_handoff = handoff_info
                # Reuse the successor we already picked (lock acquisition still guards concurrency;
                # if it is contested we fall back to a fresh fleet-pick).
                if next_sel:
                    preselected = next_sel
                else:
                    preselected_data = next_data or {"ok": False}
            finally:
                lock.release()
    except InterruptedBySignal as exc:
        interrupted_code = 128 + exc.signum
        final_result = {
            "ok": False,
            "run_id": run_id,
            "error": "interrupted_{}".format(exc.sig_name.lower()),
            "detail": "Interrupted by {} (in-container child terminated before lock release)".format(exc.sig_name),
            "attempts": attempts,
            "failovers": max(0, len(attempts) - 1),
            "duration_sec": int(time.time()) - started_at,
        }
    except KeyboardInterrupt:
        interrupted_code = 130
        final_result = {
            "ok": False,
            "run_id": run_id,
            "error": "interrupted_sigint",
            "detail": "Interrupted by KeyboardInterrupt (in-container child terminated before lock release)",
            "attempts": attempts,
            "failovers": max(0, len(attempts) - 1),
            "duration_sec": int(time.time()) - started_at,
        }
    except BrokenPipeError:
        interrupted_code = 141
        final_result = {
            "ok": False,
            "run_id": run_id,
            "error": "broken_pipe",
            "detail": "Client pipe closed (in-container child terminated before lock release)",
            "attempts": attempts,
            "failovers": max(0, len(attempts) - 1),
            "duration_sec": int(time.time()) - started_at,
        }
    finally:
        for sig, prev in saved_handlers.items():
            try:
                signal.signal(sig, prev)
            except Exception:
                pass

    if final_result is None:
        final_result = {
            "ok": False,
            "run_id": run_id,
            "error": "max_attempts_reached",
            "attempts": attempts,
            "failovers": max(0, len(attempts) - 1),
            "duration_sec": int(time.time()) - started_at,
        }

    # Save compact zero-secret run summary (without huge raw prompt/result body)
    audit_record = {
        "run_id": final_result["run_id"],
        "started_at": utc_iso(started_at),
        "ok": final_result["ok"],
        "error": final_result.get("error"),
        "final_env": final_result.get("final_env"),
        "final_email": final_result.get("final_email"),
        "model": final_result.get("model"),
        "repo": args.repo or None,
        "handoff_branch": final_result.get("handoff_branch"),
        "failovers": final_result.get("failovers", 0),
        "duration_sec": final_result.get("duration_sec", 0),
        "prompt_preview": redact_secrets(prompt_text[:120].replace("\n", " ")),
        "attempts": [
            {
                "attempt": a["attempt"],
                "env_name": a["env_name"],
                "status": a["status"],
                "duration_sec": a["duration_sec"],
                "cooldown_until_iso": a.get("cooldown_until_iso"),
                "abort_reason": a.get("abort_reason"),
                "timings_ms": a.get("timings_ms"),
            }
            for a in attempts
        ],
    }
    try:
        save_run_record(audit_record)
    except Exception:
        pass

    if interrupted_code is not None:
        if interrupted_code != 141:
            log_err("ABORTED run_id={} | {}".format(final_result["run_id"], final_result.get("error")), args.quiet)
        sys.exit(interrupted_code)

    try:
        if args.json_mode:
            print(json.dumps(final_result, indent=2, ensure_ascii=False))
        else:
            if final_result["ok"]:
                log_err(
                    "DONE run_id={} | env={} | model={} | failovers={} | {}s".format(
                        final_result["run_id"],
                        final_result["final_env"],
                        final_result.get("model") or "-",
                        final_result["failovers"],
                        final_result["duration_sec"],
                    ),
                    args.quiet,
                )
                print(final_result.get("result", ""))
            else:
                log_err(
                    "FAILED run_id={} | error={} | failovers={} | detail={}".format(
                        final_result["run_id"],
                        final_result.get("error"),
                        final_result.get("failovers", 0),
                        redact_secrets(final_result.get("detail") or final_result.get("earliest_resume_iso") or "", 300),
                    ),
                    False,
                )
                sys.exit(1)
    except BrokenPipeError:
        sys.exit(141)


if __name__ == "__main__":
    main()
