#!/usr/bin/env python3
"""
egress-guard.py — Egress baseline lock, non-keep-alive probe, Fail-Closed drift
circuit-breaker, and low-frequency per-domain split-routing detector.

Runs on the Linux fleet host (Python 3.8+ stdlib only).

Design invariants:
  1. Non-Keep-Alive short connections: every curl probe uses `--no-keepalive --max-time 10`
     via the container's local gost bridge (127.0.0.1:18080), never direct VPS egress.
  2. Zero-burst sequential probing: multi-node sweeps run sequentially with an inter-node
     stagger delay (default 1.0s, EGRESS_GUARD_STAGGER_SEC) — never 5-way burst fanout.
  3. Transient timeout vs deterministic failure:
     - First timeout retries once in-place after 2s (EGRESS_GUARD_RETRY_SEC).
     - Double timeout records a `transient_timeout` warning without deleting baseline
       or tripping the permanent drift circuit-breaker.
     - Deterministic IP/country/ASN drift, country lookup failure (Fail-Closed),
       proxy auth rejection (HTTP 407 / proxy auth error), or proxy bridge failure
       immediately trips a flock-protected pause in `cooldowns.json`
       (`reason="egress_drift:<detail>"`), blocking `fleet-pick` until manual
       `--clear-drift <claude-N>` or re-locking with `--lock-baseline`.
  4. Low-frequency split-routing check (`--check-split`, opt-in only): compares regular
     egress IP against Cloudflare edge `/cdn-cgi/trace` (credential-free, never touches
     any Anthropic/Claude API endpoint) and emits `split_routing_detected` on mismatch.
  5. Baseline storage (`egress_baseline.json`): `0600` atomic write (`mkstemp` + `fsync`
     + `os.replace`) protected by `flock(LOCK_EX)` on an `O_NOFOLLOW` lock file.
"""
import argparse
import datetime
import errno
import fcntl
import importlib.util
import ipaddress
import json
import os
import pathlib
import re
import stat
import subprocess
import sys
import tempfile
import time
from urllib.parse import parse_qsl, unquote, urlsplit

FLEET_ROOT = pathlib.Path(os.environ.get("FLEET_ROOT") or "/opt/orca-fleet")
STATE_DIR = pathlib.Path(os.environ.get("FLEET_STATE_DIR") or str(FLEET_ROOT / "state"))
BASELINE_FILE = STATE_DIR / "egress_baseline.json"
BASELINE_LOCK = STATE_DIR / "egress_baseline.lock"
RECHECK_STATE_FILE = STATE_DIR / "egress_recheck_state.json"
RECHECK_STATE_LOCK = STATE_DIR / "egress_recheck_state.lock"
PREFLIGHT_STATE_FILE = STATE_DIR / "last_preflight.json"
PREFLIGHT_STATE_LOCK = STATE_DIR / "last_preflight.lock"
IP_HISTORY_FILE = STATE_DIR / "egress_ip_history.json"
IP_HISTORY_LOCK = STATE_DIR / "egress_ip_history.lock"
COOLDOWNS_FILE = pathlib.Path(os.environ.get("FLEET_COOLDOWNS_FILE") or str(STATE_DIR / "cooldowns.json"))
COOLDOWNS_LOCK = COOLDOWNS_FILE.parent / "cooldowns.lock"
DEFAULT_MIHOMO_CONFIG = pathlib.Path(os.environ.get("MIHOMO_CONFIG_FILE") or str(FLEET_ROOT / "mihomo" / "config.yaml"))
INSTANCE_PREFIX = (os.environ.get("INSTANCE_PREFIX") or "orca").strip() or "orca"

PROXY_URL = "http://127.0.0.1:18080"
PRIMARY_GEO_URL = os.environ.get(
    "EGRESS_GUARD_GEO_URL",
    "http://ip-api.com/json/?fields=status,message,query,country,countryCode,regionName,city,timezone,isp,org,as,proxy,hosting",
)
FALLBACK_GEO_URL = os.environ.get("EGRESS_GUARD_FALLBACK_GEO_URL", "https://ipinfo.io/json")
HOST_GEO_URL_TEMPLATE = os.environ.get(
    "EGRESS_GUARD_HOST_GEO_URL_TEMPLATE",
    "http://ip-api.com/json/{ip}?fields=status,message,query,country,countryCode,regionName,city,timezone,isp,org,as,proxy,hosting",
)
HOST_FALLBACK_GEO_URL_TEMPLATE = os.environ.get(
    "EGRESS_GUARD_HOST_FALLBACK_GEO_URL_TEMPLATE",
    "https://ipinfo.io/{ip}/json",
)
CF_TRACE_URL = os.environ.get("EGRESS_GUARD_CF_TRACE_URL", "https://cloudflare.com/cdn-cgi/trace")
AI_TRACE_URL = os.environ.get("EGRESS_GUARD_AI_TRACE_URL", "https://claude.ai/cdn-cgi/trace")
DEFAULT_SPLIT_TRACE_URLS = (
    "https://claude.ai/cdn-cgi/trace",
    "https://api.anthropic.com/cdn-cgi/trace",
    "https://platform.claude.com/cdn-cgi/trace",
)
IP_CHURN_WINDOW_DAYS = 30
IP_CHURN_WARN_THRESHOLD = int(os.environ.get("EGRESS_IP_CHURN_WARN", "3"))
IP_CHURN_HIGH_THRESHOLD = int(os.environ.get("EGRESS_IP_CHURN_HIGH", "5"))

# RFC 8484 wireformat DNS query for "example.com IN A" (zero credentials, numeric IP DoH)
_DOH_DNS_QUERY = "AAABAAABAAAAAAAAB2V4YW1wbGUDY29tAAABAAE"
DEFAULT_DOH_ENDPOINTS = [
    "https://1.1.1.1/dns-query?dns=" + _DOH_DNS_QUERY,
    "https://8.8.8.8/dns-query?dns=" + _DOH_DNS_QUERY,
    "https://9.9.9.9/dns-query?dns=" + _DOH_DNS_QUERY,
]
DEFAULT_RESTRICTED_COUNTRIES = frozenset({
    "CN", "HK", "MO", "RU", "BY", "KP", "IR", "SY", "CU", "VE", "AF",
})
COUNTRY_DEFAULT_TZ = {
    "US": "America/Los_Angeles",
    "CA": "America/Toronto",
    "GB": "Europe/London",
    "UK": "Europe/London",
    "DE": "Europe/Berlin",
    "FR": "Europe/Paris",
    "NL": "Europe/Amsterdam",
    "IE": "Europe/Dublin",
    "CH": "Europe/Zurich",
    "SE": "Europe/Stockholm",
    "JP": "Asia/Tokyo",
    "SG": "Asia/Singapore",
    "KR": "Asia/Seoul",
    "TW": "Asia/Taipei",
    "IN": "Asia/Kolkata",
    "AU": "Australia/Sydney",
    "NZ": "Pacific/Auckland",
    "BR": "America/Sao_Paulo",
}

CURL_MAX_TIME = int(os.environ.get("EGRESS_GUARD_CURL_TIMEOUT", "10"))
EXEC_TIMEOUT = CURL_MAX_TIME + 6
RETRY_DELAY_SEC = float(os.environ.get("EGRESS_GUARD_RETRY_SEC", "2.0"))
STAGGER_SEC = float(os.environ.get("EGRESS_GUARD_STAGGER_SEC", "1.0"))
DRIFT_PAUSE_SEC = 365 * 86400  # Held until manual --clear-drift or --lock-baseline

PROXY_AUTH_RE = re.compile(
    r"(?:407|proxy\s+authentication\s+required|connect\s+tunnel\s+failed,\s*response\s+407"
    r"|socks5.*authentication|proxy.*auth(?:entication)?\s+(?:failed|required|rejected))",
    re.I,
)
PROXY_CONFIG_RE = re.compile(
    r"(?:could\s+not\s+resolve\s+proxy|unsupported\s+proxy|malformed.*proxy|invalid\s+proxy"
    r"|proxy\s+syntax|bad\s+proxy|failed\s+parsing\s+proxy)",
    re.I,
)
TLS_EOF_RE = re.compile(
    r"(?:unexpected\s+eof|eof\s+while\s+reading|ssl_connect|tlsv1|openssl\s+ssl|gnutls_handshake|ssl\s+connect\s+error)",
    re.I,
)
TIMEOUT_RE = re.compile(r"(?:timed?\s*out|operation\s+timed\s+out|connection\s+timed\s+out)", re.I)
COUNTRY_CODE_RE = re.compile(r"^[A-Z]{2}$")
ASN_RE = re.compile(r"\b(AS\d+)\b", re.I)


def iso_utc(ts=None):
    if ts is None:
        ts = int(time.time())
    return datetime.datetime.fromtimestamp(int(ts), tz=datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def norm_instance(name):
    s = str(name or "").strip()
    prefixes = ["orca-", "us-"]
    if INSTANCE_PREFIX and (INSTANCE_PREFIX + "-") not in prefixes:
        prefixes.insert(0, INSTANCE_PREFIX + "-")
    for pfx in prefixes:
        if s.startswith(pfx):
            s = s[len(pfx):]
    return s


def container_name_for(inst):
    return "{}-{}".format(INSTANCE_PREFIX, norm_instance(inst))


def get_doh_endpoints(override_csv=""):
    raw = (override_csv or os.environ.get("EGRESS_GUARD_DOH_URLS") or "").strip()
    if raw:
        urls = [u.strip() for u in raw.split(",") if u.strip()]
        if urls:
            return urls
    return list(DEFAULT_DOH_ENDPOINTS)


def get_split_trace_urls(override_urls=None, ai_trace_url=None):
    """Resolve target domain /cdn-cgi/trace URLs for split-routing verification.

    Precedence (100% backward compatible with --split-urls, --ai-trace-url, and offline mock envs):
      1. Explicit override_urls (list/tuple or comma-separated string from --split-urls)
      2. EGRESS_GUARD_SPLIT_URLS environment variable (comma-separated)
      3. Explicit ai_trace_url arg or EGRESS_GUARD_AI_TRACE_URL environment override
      4. Default target domains: claude.ai, api.anthropic.com, platform.claude.com
    """
    if override_urls:
        if isinstance(override_urls, (list, tuple)):
            urls = [str(u).strip() for u in override_urls if str(u).strip()]
        else:
            urls = [u.strip() for u in str(override_urls).split(",") if u.strip()]
        if urls:
            return urls
    env_split = (os.environ.get("EGRESS_GUARD_SPLIT_URLS") or "").strip()
    if env_split:
        urls = [u.strip() for u in env_split.split(",") if u.strip()]
        if urls:
            return urls
    if ai_trace_url and str(ai_trace_url).strip():
        return [str(ai_trace_url).strip()]
    env_ai = (os.environ.get("EGRESS_GUARD_AI_TRACE_URL") or "").strip()
    if env_ai:
        return [env_ai]
    return list(DEFAULT_SPLIT_TRACE_URLS)


def _trace_host_label(url):
    try:
        u = urlsplit(str(url or ""))
        if u.hostname:
            if u.hostname in ("127.0.0.1", "localhost") and u.path and u.path != "/cdn-cgi/trace":
                return u.path.strip("/")
            return u.hostname
    except Exception:
        pass
    return str(url or "")


def get_restricted_countries():
    raw = (os.environ.get("EGRESS_GUARD_RESTRICTED_COUNTRIES") or "").strip()
    if raw:
        return frozenset(c.strip().upper() for c in raw.split(",") if c.strip())
    return DEFAULT_RESTRICTED_COUNTRIES


def recommend_timezone(country_code, geo_tz=""):
    tz = str(geo_tz or "").strip()
    if tz and "/" in tz and re.match(r"^[A-Za-z0-9_+/-]{3,64}$", tz):
        return tz
    cc = str(country_code or "").strip().upper()
    return COUNTRY_DEFAULT_TZ.get(cc, "UTC")


def mask_ip(ip_str):
    s = str(ip_str or "").strip()
    if not s:
        return "-"
    parts = s.split(".")
    if len(parts) == 4:
        return "{}.{}.*.*".format(parts[0], parts[1])
    if ":" in s:
        segs = s.split(":")
        return ":".join(segs[:2]) + ":*:*"
    return "<masked>"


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
    if u.scheme.lower() not in ("http", "https") or not (u.query or u.fragment):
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


def redact_sensitive_urls(text):
    """Mask query/fragment on sensitive auth, magic-link, challenge_redirect, local callback, and wrapped error URLs."""
    if text is None:
        return ""
    def _rep(m):
        raw = m.group(0)
        tail = ""
        core = raw
        while core and core[-1] in ".,;:!":
            tail = core[-1] + tail
            core = core[:-1]
        if not is_sensitive_auth_url(core):
            return raw
        qi = core.find("?")
        fi = core.find("#")
        if qi >= 0 and (fi < 0 or qi < fi):
            return core[:qi] + "?<REDACTED>" + tail
        if fi >= 0:
            return core[:fi] + "#<REDACTED>" + tail
        return raw
    return _SENSITIVE_URL_RE.sub(_rep, str(text))


def _safe_read_json_dict(path):
    """Read a JSON dict from `path` with O_NOFOLLOW (never follow symlinks or read non-regular files)."""
    p = pathlib.Path(path)
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_CLOEXEC", 0)
    try:
        fd = os.open(str(p), flags)
    except OSError:
        return {}
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            return {}
        with os.fdopen(fd, "r", encoding="utf-8") as f:
            fd = -1
            data = json.loads(f.read() or "{}")
            return data if isinstance(data, dict) else {}
    except Exception:
        return {}
    finally:
        if fd >= 0:
            try:
                os.close(fd)
            except OSError:
                pass


def _locked_json_rw(target_path, lock_path, mutator, mode=0o600, group_1001=False):
    """Acquire flock(LOCK_EX) on O_NOFOLLOW lock_path, read JSON with O_NOFOLLOW, apply mutator(data),
    and atomically write via mkstemp + fchmod + fsync + os.replace."""
    target_path.parent.mkdir(parents=True, exist_ok=True)
    lock_path.parent.mkdir(parents=True, exist_ok=True)
    if os.path.islink(str(target_path)):
        raise OSError(errno.ELOOP, "Refusing symlink state file", str(target_path))
    lfd = os.open(str(lock_path), os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600)
    try:
        try:
            os.fchmod(lfd, 0o600)
        except OSError:
            pass
        fcntl.flock(lfd, fcntl.LOCK_EX)
        if os.path.islink(str(target_path)):
            raise OSError(errno.ELOOP, "Refusing symlink state file", str(target_path))
        data = _safe_read_json_dict(target_path)
        result, changed = mutator(data)
        if changed:
            fd, tmp = tempfile.mkstemp(prefix=".{}.".format(target_path.name), suffix=".tmp", dir=str(target_path.parent))
            try:
                file_mode = mode
                if group_1001 and os.geteuid() == 0:
                    os.fchmod(fd, 0o640)
                    try:
                        os.fchown(fd, 0, 1001)
                    except OSError:
                        os.fchmod(fd, 0o600)
                else:
                    os.fchmod(fd, file_mode)
                with os.fdopen(fd, "w", encoding="utf-8") as f:
                    fd = -1
                    f.write(json.dumps(data, indent=2, ensure_ascii=False, sort_keys=True) + "\n")
                    f.flush()
                    os.fsync(f.fileno())
                os.replace(tmp, str(target_path))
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
        return result
    finally:
        try:
            fcntl.flock(lfd, fcntl.LOCK_UN)
        except OSError:
            pass
        os.close(lfd)


def _load_mihomo_checker():
    """Load sibling mihomo_config_check.py (stdlib only) if present."""
    mod_path = pathlib.Path(__file__).resolve().parent / "mihomo_config_check.py"
    if not mod_path.is_file():
        return None
    spec = importlib.util.spec_from_file_location("mihomo_config_check", str(mod_path))
    if spec is None or spec.loader is None:
        return None
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def record_exit_ip_history(target_key, ip_str, now=None):
    """Record exit IP seen for target_key in a rolling 30-day window and emit tiered churn warnings."""
    key = str(target_key or "").strip()
    ip_s = str(ip_str or "").strip()
    now_ts = int(now if now is not None else time.time())
    cutoff = now_ts - IP_CHURN_WINDOW_DAYS * 86400
    if not key or not ip_s:
        return {
            "window_days": IP_CHURN_WINDOW_DAYS,
            "distinct_ip_count": 0,
            "warn_threshold": IP_CHURN_WARN_THRESHOLD,
            "high_threshold": IP_CHURN_HIGH_THRESHOLD,
            "level": "ok",
            "warning": "",
        }

    def mutate(data):
        bucket = data.get(key)
        if not isinstance(bucket, dict):
            bucket = {}
        # Prune entries outside rolling 30-day window
        pruned = {}
        for k_ip, meta in bucket.items():
            last_seen = int(meta.get("last_seen") or 0) if isinstance(meta, dict) else int(meta or 0)
            if last_seen >= cutoff:
                if isinstance(meta, dict):
                    pruned[k_ip] = meta
                else:
                    pruned[k_ip] = {"first_seen": last_seen, "last_seen": last_seen}
        existing = pruned.get(ip_s)
        if isinstance(existing, dict):
            existing["last_seen"] = now_ts
        else:
            pruned[ip_s] = {"first_seen": now_ts, "last_seen": now_ts}
        data[key] = pruned
        count = len(pruned)
        return count, True

    distinct_count = _locked_json_rw(IP_HISTORY_FILE, IP_HISTORY_LOCK, mutate, mode=0o600, group_1001=False)
    level = "ok"
    warn_code = ""
    if distinct_count >= IP_CHURN_HIGH_THRESHOLD:
        level = "high"
        warn_code = "ip_churn_high({}/{}d)".format(distinct_count, IP_CHURN_WINDOW_DAYS)
    elif distinct_count >= IP_CHURN_WARN_THRESHOLD:
        level = "warn"
        warn_code = "ip_churn_warn({}/{}d)".format(distinct_count, IP_CHURN_WINDOW_DAYS)
    return {
        "window_days": IP_CHURN_WINDOW_DAYS,
        "distinct_ip_count": distinct_count,
        "warn_threshold": IP_CHURN_WARN_THRESHOLD,
        "high_threshold": IP_CHURN_HIGH_THRESHOLD,
        "level": level,
        "warning": warn_code,
    }


def load_baseline():
    return _safe_read_json_dict(BASELINE_FILE)


def save_baseline_entries(updates):
    def mutate(data):
        data.update(updates)
        return dict(data), True

    return _locked_json_rw(BASELINE_FILE, BASELINE_LOCK, mutate, mode=0o600, group_1001=False)


def load_recheck_state():
    """Load last verified egress recheck timestamps (O_NOFOLLOW, refuses symlinks)."""
    return _safe_read_json_dict(RECHECK_STATE_FILE)


def record_verified_recheck(inst, ip_str, country_str="", now=None):
    """Persist last FULL verified egress pass timestamp & IP (0600 atomic write, O_NOFOLLOW).
    NEVER call this during a grace-lease pass (non-renewing lease invariant)."""
    inst = norm_instance(inst)
    now_ts = int(now if now is not None else time.time())
    ip_s = str(ip_str or "").strip()
    cc_s = str(country_str or "").strip().upper()
    if not inst or not ip_s:
        return {}

    def mutate(data):
        entry = {
            "ip": ip_s,
            "country": cc_s,
            "verified_at": now_ts,
            "verified_at_iso": iso_utc(now_ts),
        }
        data[inst] = entry
        return entry, True

    return _locked_json_rw(RECHECK_STATE_FILE, RECHECK_STATE_LOCK, mutate, mode=0o600, group_1001=False)


def set_drift_cooldown(inst, detail, now=None):
    now = int(now if now is not None else time.time())
    until = now + DRIFT_PAUSE_SEC
    reason = "egress_drift:{}".format(detail)

    def mutate(data):
        entry = data.get(inst) if isinstance(data.get(inst), dict) else {}
        entry["cooldown_until"] = until
        entry["cooldown_until_iso"] = iso_utc(until)
        entry["reason"] = reason
        entry["egress_drift_at"] = iso_utc(now)
        entry["updated_at"] = iso_utc(now)
        data[inst] = entry
        return entry, True

    return _locked_json_rw(COOLDOWNS_FILE, COOLDOWNS_LOCK, mutate, mode=0o600, group_1001=True)


def clear_drift_cooldown(inst, only_if_drift=True):
    inst = norm_instance(inst)

    def mutate(data):
        entry = data.get(inst)
        if not isinstance(entry, dict):
            return {"ok": True, "instance": inst, "cleared": False, "detail": "no_active_cooldown"}, False
        reason = str(entry.get("reason") or "")
        if only_if_drift and not reason.startswith("egress_drift:"):
            return {
                "ok": False,
                "instance": inst,
                "cleared": False,
                "detail": "not_egress_drift_cooldown",
                "current_reason": reason,
            }, False
        entry.pop("cooldown_until", None)
        entry.pop("cooldown_until_iso", None)
        entry.pop("reason", None)
        entry.pop("egress_drift_at", None)
        if not entry.get("warmup_until"):
            data.pop(inst, None)
        else:
            data[inst] = entry
        return {"ok": True, "instance": inst, "cleared": True, "previous_reason": reason}, True

    return _locked_json_rw(COOLDOWNS_FILE, COOLDOWNS_LOCK, mutate, mode=0o600, group_1001=True)


def list_running_nodes():
    prefixes = []
    if INSTANCE_PREFIX:
        prefixes.append(INSTANCE_PREFIX + "-claude-")
    if "orca-claude-" not in prefixes:
        prefixes.append("orca-claude-")
    try:
        p = subprocess.run(
            ["docker", "ps", "--format", "{{.Names}}"],
            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            text=True, timeout=10,
        )
    except Exception:
        return []
    if p.returncode != 0:
        return []
    nodes = []
    seen = set()
    for line in p.stdout.splitlines():
        name = line.strip()
        if any(name.startswith(pfx) for pfx in prefixes):
            inst = norm_instance(name)
            if inst not in seen:
                seen.add(inst)
                nodes.append(inst)
    nodes.sort()
    return nodes


def _parse_curl_output(rc, stdout_text, stderr_text):
    body = stdout_text or ""
    http_code = 0
    m = re.search(r"\n?__HTTP_CODE__=(\d{3})\s*$", body)
    if m:
        http_code = int(m.group(1))
        body = body[:m.start()]
    return rc, body.strip(), redact_sensitive_urls((stderr_text or "").strip()), http_code


def exec_curl_in_container(inst, url, max_time=CURL_MAX_TIME, headers=None):
    """Run an isolated non-keep-alive curl inside <prefix>-<inst> through 127.0.0.1:18080."""
    container = container_name_for(inst)
    cmd = [
        "docker", "exec",
        "-e", "EGRESS_PROXY_URL=",
        "-e", "DISABLE_AUTOUPDATER=1",
        "-e", "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1",
        "-u", "coder",
        container,
        "curl", "-4", "-sS",
        "--no-keepalive",
        "--max-time", str(max_time),
        "--proxy", PROXY_URL,
        "--noproxy", "",
    ]
    if headers:
        for h in headers:
            cmd.extend(["-H", str(h)])
    cmd.extend([
        "-w", "\n__HTTP_CODE__=%{http_code}\n",
        url,
    ])
    try:
        p = subprocess.run(
            cmd,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            errors="replace",
            timeout=max_time + 6,
        )
    except subprocess.TimeoutExpired:
        return 28, "", "exec timeout", 0
    except Exception as e:
        return 1, "", str(e), 0

    return _parse_curl_output(p.returncode, p.stdout, p.stderr)


def exec_curl_direct(url, proxy_url="", max_time=CURL_MAX_TIME, headers=None):
    """Run an isolated non-keep-alive curl on the host (proxy URL passed via stdin -K -, never argv)."""
    cmd = [
        "curl", "-4", "-sS",
        "--no-keepalive",
        "--max-time", str(max_time),
        "-K", "-",
    ]
    if headers:
        for h in headers:
            cmd.extend(["-H", str(h)])
    cmd.extend([
        "-w", "\n__HTTP_CODE__=%{http_code}\n",
        url,
    ])
    cfg_lines = []
    if proxy_url:
        # JSON string quoting escapes backslashes/quotes safely for curl config syntax
        cfg_lines.append("proxy = " + json.dumps(proxy_url))
        cfg_lines.append('noproxy = ""')
    else:
        cfg_lines.append('noproxy = "*"')
    cfg_data = "\n".join(cfg_lines) + "\n"
    try:
        p = subprocess.run(
            cmd,
            input=cfg_data,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            errors="replace",
            timeout=max_time + 6,
        )
    except subprocess.TimeoutExpired:
        return 28, "", "exec timeout", 0
    except Exception as e:
        return 1, "", str(e), 0

    return _parse_curl_output(p.returncode, p.stdout, p.stderr)


def make_curl_fn(node="", proxy_url=""):
    """Build a uniform curl_fn(inst, url, max_time, headers=None) for container or direct/proxy execution."""
    if node:
        def _container_fn(inst, url, max_time=CURL_MAX_TIME, headers=None):
            return exec_curl_in_container(inst or node, url, max_time=max_time, headers=headers)
        return _container_fn

    def _direct_fn(_inst, url, max_time=CURL_MAX_TIME, headers=None):
        return exec_curl_direct(url, proxy_url=proxy_url, max_time=max_time, headers=headers)
    return _direct_fn


def _call_curl(curl_fn, inst, url, max_time, headers=None):
    """Invoke curl_fn while staying backward compatible with 3-arg test doubles."""
    if headers:
        try:
            return curl_fn(inst, url, max_time, headers=headers)
        except TypeError:
            return curl_fn(inst, url, max_time)
    return curl_fn(inst, url, max_time)


def classify_curl_failure(rc, stderr, http_code):
    """Classify curl transport errors, distinguishing proxy core outage vs proxy config parse/resolve error."""
    err_s = stderr or ""
    if http_code == 407 or PROXY_AUTH_RE.search(err_s):
        return "proxy_auth_rejected"
    if rc == 5 or PROXY_CONFIG_RE.search(err_s):
        return "proxy_config_error"
    if rc == 28 or TIMEOUT_RE.search(err_s):
        return "timeout"
    if rc == 7 and (
        "127.0.0.1" in err_s
        or "18080" in err_s
        or "Failed to connect" in err_s
        or "Connection refused" in err_s
    ):
        return "proxy_bridge_down"
    if rc == 35 or TLS_EOF_RE.search(err_s):
        return "tls_eof"
    return "transport_error"


def dedupe_probe_errors(error_kinds):
    """Merge identical failure reasons across multiple probe endpoints into a concise summary."""
    counts = {}
    order = []
    for raw in error_kinds or []:
        k = str(raw or "").strip()
        if not k:
            continue
        if k not in counts:
            counts[k] = 0
            order.append(k)
        counts[k] += 1
    if not order:
        return ""
    total = sum(counts.values())
    if len(order) == 1:
        k = order[0]
        return "{} (all {} probes)".format(k, total) if total > 1 else k
    return ", ".join("{} (x{})".format(k, counts[k]) for k in order)


def is_valid_ipv4(ip_str):
    try:
        ipaddress.IPv4Address(str(ip_str or "").strip())
        return True
    except ValueError:
        return False


def probe_geo_host_fallback(measured_ip, host_curl_fn=None):
    """Opt-in host-direct GeoIP lookup for an ALREADY-MEASURED exit IPv4, with strict IP equality check.

    Used ONLY when `--geoip-host-fallback` is explicitly requested (default OFF) and proxy-routed
    third-party GeoIP endpoints fail (e.g. TLS EOF blocked by upstream proxy).
    """
    ip_s = str(measured_ip or "").strip()
    if not is_valid_ipv4(ip_s):
        return {"ok": False, "error_kind": "geoip_host_fallback_invalid_ip", "http_code": 0, "rc": 1}

    fn = host_curl_fn or (lambda _inst, url, mt: exec_curl_direct(url, proxy_url="", max_time=mt))
    candidates = [
        ("ip-api", HOST_GEO_URL_TEMPLATE.format(ip=ip_s)),
        ("ipinfo", HOST_FALLBACK_GEO_URL_TEMPLATE.format(ip=ip_s)),
    ]
    saw_mismatch = False
    returned_ip = ""
    errs = []
    for src, url in candidates:
        rc, body, err, code = _call_curl(fn, "", url, CURL_MAX_TIME)
        if rc != 0:
            errs.append(classify_curl_failure(rc, err, code))
            continue
        if code != 200:
            errs.append("http_{}".format(code))
            continue
        smp = parse_geo_payload(body, source=src)
        if not is_valid_geo(smp):
            errs.append("invalid_geo_payload")
            continue
        if smp["ip"] != ip_s:
            saw_mismatch = True
            returned_ip = smp["ip"]
            errs.append("ip_mismatch")
            continue
        smp["geoip_host_fallback"] = True
        return {"ok": True, "sample": smp}

    if saw_mismatch:
        return {
            "ok": False,
            "error_kind": "geoip_host_fallback_ip_mismatch",
            "expected_ip": ip_s,
            "returned_ip": returned_ip,
            "http_code": 200,
            "rc": 0,
        }
    return {
        "ok": False,
        "error_kind": "country_lookup_failed",
        "error_summary": dedupe_probe_errors(errs),
        "http_code": 0,
        "rc": 1,
    }


def parse_geo_payload(raw_text, source="ip-api"):
    """Parse ip-api.com or ipinfo.io JSON into canonical {ip, country, country_name, asn, org, proxy, hosting}."""
    try:
        d = json.loads(raw_text or "{}")
    except ValueError:
        return None
    if not isinstance(d, dict):
        return None

    if source == "ip-api":
        if d.get("status") != "success":
            return None
        ip = str(d.get("query") or "").strip()
        cc = str(d.get("countryCode") or "").strip().upper()
        country_name = str(d.get("country") or "").strip()
        as_raw = str(d.get("as") or "").strip()
        m_asn = ASN_RE.search(as_raw)
        asn = m_asn.group(1).upper() if m_asn else ""
        org = str(d.get("org") or d.get("isp") or "").strip()
        if not org and as_raw and asn:
            org = as_raw[len(asn):].strip()
        return {
            "ip": ip,
            "country": cc,
            "country_name": country_name,
            "timezone": str(d.get("timezone") or "").strip(),
            "asn": asn,
            "org": org,
            "proxy": d.get("proxy"),
            "hosting": d.get("hosting"),
            "source": "ip-api",
        }
    else:
        # ipinfo.io format
        ip = str(d.get("ip") or "").strip()
        cc = str(d.get("country") or "").strip().upper()
        org_raw = str(d.get("org") or "").strip()
        m_asn = ASN_RE.search(org_raw)
        asn = m_asn.group(1).upper() if m_asn else ""
        org = org_raw[len(asn):].strip() if (asn and org_raw.upper().startswith(asn)) else org_raw
        return {
            "ip": ip,
            "country": cc,
            "country_name": cc,
            "timezone": str(d.get("timezone") or "").strip(),
            "asn": asn,
            "org": org,
            "proxy": None,
            "hosting": None,
            "source": "ipinfo",
        }


def is_valid_geo(sample):
    if not isinstance(sample, dict):
        return False
    ip = str(sample.get("ip") or "").strip()
    cc = str(sample.get("country") or "").strip().upper()
    if not ip or not COUNTRY_CODE_RE.match(cc):
        return False
    return True


def _single_geo_attempt(inst, curl_fn=exec_curl_in_container):
    """One non-keep-alive geo probe attempt (primary + fallback only on HTTP 429/5xx/bad JSON/TLS EOF)."""
    errs = []
    transient_primary = False
    rc, body, err, code = curl_fn(inst, PRIMARY_GEO_URL, CURL_MAX_TIME)
    if rc != 0 or code == 407:
        kind = classify_curl_failure(rc, err, code)
        if kind in ("proxy_auth_rejected", "proxy_bridge_down", "proxy_config_error", "timeout"):
            return {
                "ok": False, "error_kind": kind, "http_code": code, "rc": rc,
                "transient_network": (kind == "timeout"),
            }
        if rc != 0 and code == 0 and kind == "transport_error":
            transient_primary = True
        errs.append(kind)
    elif code == 200:
        sample = parse_geo_payload(body, source="ip-api")
        if is_valid_geo(sample):
            return {"ok": True, "sample": sample}
        errs.append("invalid_geo_payload")
    else:
        errs.append("http_{}".format(code))

    # Primary failed to return valid country/IP (e.g. 429/5xx/malformed/TLS EOF) — try fallback once
    rc2, body2, err2, code2 = curl_fn(inst, FALLBACK_GEO_URL, CURL_MAX_TIME)
    if rc2 != 0 or code2 == 407:
        kind2 = classify_curl_failure(rc2, err2, code2)
        if kind2 in ("proxy_auth_rejected", "proxy_bridge_down", "proxy_config_error"):
            return {"ok": False, "error_kind": kind2, "http_code": code2, "rc": rc2, "transient_network": False}
        if kind2 == "timeout" and rc != 0:
            return {"ok": False, "error_kind": "timeout", "http_code": code2, "rc": rc2, "transient_network": True}
        errs.append(kind2)
        transient_both = transient_primary and rc2 != 0 and code2 == 0 and kind2 in ("timeout", "transport_error")
        return {
            "ok": False,
            "error_kind": "country_lookup_failed",
            "error_summary": dedupe_probe_errors(errs),
            "http_code": code2 or code,
            "rc": rc2,
            "transient_network": transient_both,
        }

    if code2 == 200:
        sample2 = parse_geo_payload(body2, source="ipinfo")
        if is_valid_geo(sample2):
            return {"ok": True, "sample": sample2}
        errs.append("invalid_geo_payload")
    else:
        errs.append("http_{}".format(code2))

    return {
        "ok": False,
        "error_kind": "country_lookup_failed",
        "error_summary": dedupe_probe_errors(errs),
        "http_code": code2 or code,
        "rc": rc2,
        "transient_network": False,
    }


def probe_node_geo(
    inst,
    curl_fn=exec_curl_in_container,
    sleep_fn=time.sleep,
    geoip_host_fallback=False,
    host_curl_fn=None,
    cf_trace_url=None,
):
    """Probe a single node; on first timeout wait RETRY_DELAY_SEC and re-probe once in-place.

    When `geoip_host_fallback=True` (explicit opt-in, default OFF) and proxy-routed GeoIP fails
    with non-core errors (e.g. upstream blocks third-party GeoIP with TLS EOF), measure the exit
    IPv4 via proxy Cloudflare trace and query GeoIP directly from host with strict IP equality check.
    """
    res = _single_geo_attempt(inst, curl_fn=curl_fn)
    retried = False
    if not res["ok"] and res["error_kind"] == "timeout":
        if RETRY_DELAY_SEC > 0:
            sleep_fn(RETRY_DELAY_SEC)
        res = _single_geo_attempt(inst, curl_fn=curl_fn)
        retried = True

    if (
        not res["ok"]
        and geoip_host_fallback
        and res.get("error_kind") not in ("proxy_auth_rejected", "proxy_bridge_down", "proxy_config_error")
    ):
        trace = probe_cloudflare_split(inst, "", "", curl_fn=curl_fn, trace_url=cf_trace_url or CF_TRACE_URL)
        measured_ip = trace.get("cf_ip", "") if trace.get("ok") else ""
        if is_valid_ipv4(measured_ip):
            fb = probe_geo_host_fallback(measured_ip, host_curl_fn=host_curl_fn)
            fb["retried"] = retried
            fb["used_geoip_host_fallback"] = True
            return fb

    res["retried"] = retried
    return res


def parse_cf_trace(body):
    kv = {}
    for line in (body or "").splitlines():
        if "=" in line:
            k, v = line.split("=", 1)
            kv[k.strip()] = v.strip()
    return {
        "ip": kv.get("ip", ""),
        "loc": kv.get("loc", "").upper(),
        "colo": kv.get("colo", ""),
    }


def probe_cloudflare_split(inst, expected_ip, expected_country="", curl_fn=exec_curl_in_container, trace_url=None):
    """Low-frequency check against Cloudflare /cdn-cgi/trace (zero credentials)."""
    url = trace_url or CF_TRACE_URL
    rc, body, err, code = _call_curl(curl_fn, inst, url, CURL_MAX_TIME)
    if rc != 0 or code != 200:
        kind = classify_curl_failure(rc, err, code)
        return {"checked": True, "ok": False, "split_routing_detected": False, "error": kind, "http_code": code}
    parsed = parse_cf_trace(body)
    cf_ip = parsed["ip"]
    cf_loc = parsed["loc"]
    cf_colo = parsed["colo"]
    if not cf_ip:
        return {"checked": True, "ok": False, "split_routing_detected": False, "error": "trace_parse_failed"}
    split = bool(expected_ip and cf_ip != expected_ip)
    loc_mismatch = bool(expected_country and cf_loc and cf_loc != expected_country.upper())
    return {
        "checked": True,
        "ok": True,
        "cf_ip": cf_ip,
        "cf_loc": cf_loc,
        "cf_colo": cf_colo,
        "split_routing_detected": split,
        "loc_mismatch": loc_mismatch,
    }


def probe_multi_domain_split(
    inst,
    expected_ip,
    expected_country="",
    curl_fn=exec_curl_in_container,
    cf_trace_url=None,
    split_urls=None,
    ai_trace_url=None,
    restricted=None,
):
    """Verify consistent exit IP/location across general Cloudflare edge and all target AI domains.

    Default target domains include claude.ai, api.anthropic.com, and platform.claude.com
    (OAuth token refresh domain), while preserving backward compatibility with --split-urls
    and --ai-trace-url / EGRESS_GUARD_AI_TRACE_URL overrides.
    """
    cf_url = cf_trace_url or CF_TRACE_URL
    target_urls = get_split_trace_urls(override_urls=split_urls, ai_trace_url=ai_trace_url)
    cf_trace = probe_cloudflare_split(inst, expected_ip, expected_country, curl_fn=curl_fn, trace_url=cf_url)

    targets = []
    for url in target_urls:
        host = _trace_host_label(url)
        tr = probe_cloudflare_split(inst, expected_ip, expected_country, curl_fn=curl_fn, trace_url=url)
        targets.append({
            "host": host,
            "url": url,
            "ok": bool(tr.get("ok")),
            "ip": tr.get("cf_ip", ""),
            "loc": tr.get("cf_loc", ""),
            "colo": tr.get("cf_colo", ""),
            "split_routing_detected": bool(tr.get("split_routing_detected")),
            "loc_mismatch": bool(tr.get("loc_mismatch")),
            "error": tr.get("error", ""),
        })

    split_detected = False
    loc_mismatch = bool(cf_trace.get("loc_mismatch"))
    reasons = []

    trace_errs = []
    if not cf_trace.get("ok"):
        trace_errs.append(cf_trace.get("error", "err"))
    for t in targets:
        if not t["ok"]:
            trace_errs.append(t["error"] or "err")

    total_probes = 1 + len(targets)
    if trace_errs:
        if len(trace_errs) == total_probes and len(set(trace_errs)) == 1:
            reasons.append("trace_failed({})".format(dedupe_probe_errors(trace_errs)))
        else:
            if not cf_trace.get("ok"):
                reasons.append("cf_trace_failed({})".format(cf_trace.get("error", "err")))
            for t in targets:
                if not t["ok"]:
                    reasons.append("target_trace_failed({}:{})".format(t["host"], t["error"] or "err"))

    cf_ip = cf_trace.get("cf_ip", "")
    cf_loc = cf_trace.get("cf_loc", "")
    cf_colo = cf_trace.get("cf_colo", "")
    first_t = targets[0] if targets else {}
    ai_ip = first_t.get("ip", "")
    ai_loc = first_t.get("loc", "")
    ai_colo = first_t.get("colo", "")

    if cf_trace.get("ok") and expected_ip and cf_ip != expected_ip:
        split_detected = True
        reasons.append("geo_vs_edge_ip_mismatch")

    ok_targets = [t for t in targets if t["ok"]]
    for t in ok_targets:
        if t["loc_mismatch"]:
            loc_mismatch = True
        if cf_trace.get("ok") and cf_ip and t["ip"] != cf_ip:
            split_detected = True
            reasons.append("sni_split_routing(cf!={})".format(t["host"]))
        if expected_ip and t["ip"] != expected_ip:
            split_detected = True
            if "geo_vs_edge_ip_mismatch" not in reasons:
                reasons.append("geo_vs_edge_ip_mismatch")
        if restricted and t["loc"] and t["loc"] in restricted:
            reasons.append("ai_edge_restricted_region({}:{})".format(t["host"], t["loc"]))
        elif cf_trace.get("ok") and cf_loc and t["loc"] and t["loc"] != cf_loc:
            split_detected = True
            loc_mismatch = True
            reasons.append("edge_loc_mismatch({}:{}!={})".format(t["host"], cf_loc, t["loc"]))

    if len(ok_targets) >= 2:
        ref_t = ok_targets[0]
        for t in ok_targets[1:]:
            if t["ip"] != ref_t["ip"]:
                split_detected = True
                reasons.append("subdomain_split_routing({}!={})".format(ref_t["host"], t["host"]))
            if ref_t["loc"] and t["loc"] and t["loc"] != ref_t["loc"]:
                split_detected = True
                loc_mismatch = True
                reasons.append("subdomain_loc_mismatch({}:{}!={}:{})".format(
                    ref_t["host"], ref_t["loc"], t["host"], t["loc"]
                ))

    all_ok = bool(cf_trace.get("ok")) and all(t["ok"] for t in targets)
    return {
        "checked": True,
        "ok": all_ok,
        "cf_ip": cf_ip,
        "cf_loc": cf_loc,
        "cf_colo": cf_colo,
        "ai_ip": ai_ip,
        "ai_loc": ai_loc,
        "ai_colo": ai_colo,
        "targets": targets,
        "split_routing_detected": split_detected,
        "splitRoutingDetected": split_detected,
        "loc_mismatch": loc_mismatch,
        "reasons": reasons,
    }


def check_doh(inst="", endpoints=None, curl_fn=None, proxy_url="", max_time=CURL_MAX_TIME):
    """Verify reachability of primary/fallback numeric-IP DoH endpoints (non-keep-alive, Fail-Closed)."""
    urls = list(endpoints) if endpoints else get_doh_endpoints()
    if curl_fn is None:
        curl_fn = make_curl_fn(node=inst, proxy_url=proxy_url)
    results = []
    headers = ["Accept: application/dns-message, application/dns-json"]
    for url in urls:
        t0 = time.monotonic()
        rc, body, err, code = _call_curl(curl_fn, inst, url, max_time, headers=headers)
        latency_ms = int((time.monotonic() - t0) * 1000)
        ok = (rc == 0 and code == 200 and len(body) > 0)
        error_kind = ""
        if not ok:
            if rc != 0 or code == 407:
                error_kind = classify_curl_failure(rc, err, code)
            elif code != 200:
                error_kind = "http_{}".format(code)
            else:
                error_kind = "empty_doh_response"
        results.append({
            "url": url,
            "ok": ok,
            "http_code": code,
            "latency_ms": latency_ms,
            "error": error_kind,
        })
    reachable_count = sum(1 for r in results if r["ok"])
    doh_ok = reachable_count > 0
    err_summary = dedupe_probe_errors([r["error"] for r in results if not r["ok"] and r.get("error")])
    return {
        "ok": doh_ok,
        "dohReachable": doh_ok,
        "reachableCount": reachable_count,
        "totalCount": len(results),
        "errorSummary": err_summary,
        "endpoints": results,
    }


def run_preflight(inst="", proxy_url="", expected_tz="", doh_urls=None,
                  cf_trace_url=None, ai_trace_url=None, split_urls=None, curl_fn=None, sleep_fn=time.sleep,
                  geoip_host_fallback=False, host_curl_fn=None, now=None, mihomo_config=""):
    """Comprehensive pre-node/pre-signin preflight (ALWAYS strict Fail-Closed, never uses grace lease):
      1. Egress IP & restricted-region Fail-Closed check
      2. Encrypted DNS (DoH) reachability check
      3. General Cloudflare vs Target AI domain /cdn-cgi/trace split-routing consistency check
      4. Exit timezone alignment recommendation
      5. Rolling 30-day exit IP churn advisory
      6. Optional Mihomo / Clash static config preflight (when --mihomo-config is specified)
    """
    if curl_fn is None:
        curl_fn = make_curl_fn(node=inst, proxy_url=proxy_url)
    target = ("node:" + norm_instance(inst)) if inst else ("proxy" if proxy_url else "direct")
    restricted = get_restricted_countries()
    checks = []

    # 1. Egress IP & restricted region check (Fail-Closed)
    geo_res = probe_node_geo(
        inst,
        curl_fn=curl_fn,
        sleep_fn=sleep_fn,
        geoip_host_fallback=geoip_host_fallback,
        host_curl_fn=host_curl_fn,
        cf_trace_url=cf_trace_url,
    )
    exit_ip = ""
    country = ""
    asn = ""
    org = ""
    geo_tz = ""
    if not geo_res.get("ok"):
        err_kind = geo_res.get("error_kind") or "country_lookup_failed"
        err_sum = geo_res.get("error_summary") or ""
        det = "egress geo lookup failed ({})".format(err_kind)
        if err_sum and err_sum != err_kind:
            det += " [{}]".format(err_sum)
        checks.append({
            "id": "egress_geo",
            "status": "FAIL",
            "detail": det,
            "meta": {
                "error": err_kind,
                "errorSummary": err_sum,
                "http_code": geo_res.get("http_code", 0),
                "geoipHostFallback": bool(geoip_host_fallback),
            },
        })
    else:
        smp = geo_res["sample"]
        exit_ip = smp.get("ip") or ""
        country = (smp.get("country") or "").upper()
        asn = smp.get("asn") or ""
        org = smp.get("org") or ""
        geo_tz = smp.get("timezone") or ""
        used_fb = bool(smp.get("geoip_host_fallback"))
        if country in restricted:
            checks.append({
                "id": "egress_geo",
                "status": "FAIL",
                "detail": "restricted region detected: {}".format(country),
                "meta": {"ip": exit_ip, "country": country, "asn": asn, "org": org, "restricted": True, "geoipHostFallback": used_fb},
            })
        else:
            checks.append({
                "id": "egress_geo",
                "status": "PASS",
                "detail": "exit country={} asn={} org={}{}".format(
                    country, asn or "-", org or "-", " (via verified host fallback)" if used_fb else ""
                ),
                "meta": {"ip": exit_ip, "country": country, "asn": asn, "org": org, "restricted": False, "geoipHostFallback": used_fb},
            })

    # 2. DoH encrypted DNS connectivity check (Fail-Closed)
    doh_res = check_doh(inst=inst, endpoints=doh_urls, curl_fn=curl_fn, proxy_url=proxy_url)
    doh_reachable = bool(doh_res.get("dohReachable"))
    if doh_reachable:
        checks.append({
            "id": "doh",
            "status": "PASS",
            "detail": "{}/{} DoH endpoints reachable".format(doh_res["reachableCount"], doh_res["totalCount"]),
            "meta": doh_res,
        })
    else:
        doh_err = doh_res.get("errorSummary") or ""
        checks.append({
            "id": "doh",
            "status": "FAIL",
            "detail": "all {} DoH endpoints unreachable (Fail-Closed){}".format(
                doh_res["totalCount"], ": " + doh_err if doh_err else ""
            ),
            "meta": doh_res,
        })

    # 3. Target AI domains (claude.ai, api.anthropic.com, platform.claude.com) vs general Cloudflare split-routing check
    split_res = probe_multi_domain_split(
        inst,
        exit_ip,
        country,
        curl_fn=curl_fn,
        cf_trace_url=cf_trace_url,
        split_urls=split_urls,
        ai_trace_url=ai_trace_url,
        restricted=restricted,
    )
    split_detected = bool(split_res["split_routing_detected"])
    split_reasons = list(split_res["reasons"])
    split_meta = {
        "cf_ip": split_res["cf_ip"],
        "cf_loc": split_res["cf_loc"],
        "cf_colo": split_res["cf_colo"],
        "ai_ip": split_res["ai_ip"],
        "ai_loc": split_res["ai_loc"],
        "ai_colo": split_res["ai_colo"],
        "targets": split_res["targets"],
        "splitRoutingDetected": split_detected,
        "reasons": split_reasons,
    }
    if split_reasons:
        checks.append({
            "id": "split_routing",
            "status": "FAIL",
            "detail": "; ".join(split_reasons),
            "meta": split_meta,
        })
    else:
        target_hosts = ",".join(t["host"] for t in split_res["targets"])
        checks.append({
            "id": "split_routing",
            "status": "PASS",
            "detail": "consistent exit across geo, general Cloudflare ({}/{}), and target AI domains [{}] ({}/{})".format(
                split_res["cf_loc"] or "-",
                split_res["cf_colo"] or "-",
                target_hosts or "-",
                split_res["ai_loc"] or "-",
                split_res["ai_colo"] or "-",
            ),
            "meta": split_meta,
        })

    # 4. Timezone alignment advisory
    recommended_tz = recommend_timezone(country, geo_tz)
    exp_tz = str(expected_tz or "").strip()
    if exp_tz and recommended_tz and exp_tz != recommended_tz:
        tz_status = "WARN"
        tz_detail = "configured TZ={} differs from exit recommendedTz={} (align timezone before sign-in)".format(
            exp_tz, recommended_tz
        )
    else:
        tz_status = "PASS"
        tz_detail = "recommendedTz={} (aligned{})".format(
            recommended_tz,
            " with " + exp_tz if exp_tz else "",
        )
    checks.append({
        "id": "timezone_alignment",
        "status": tz_status,
        "detail": tz_detail,
        "meta": {"recommendedTz": recommended_tz, "expectedTz": exp_tz, "geoTz": geo_tz},
    })

    # 5. Rolling 30-day exit IP churn advisory (never breaks stable single-IP setups)
    ip_churn = record_exit_ip_history(target, exit_ip, now=now) if exit_ip else {
        "window_days": IP_CHURN_WINDOW_DAYS,
        "distinct_ip_count": 0,
        "warn_threshold": IP_CHURN_WARN_THRESHOLD,
        "high_threshold": IP_CHURN_HIGH_THRESHOLD,
        "level": "ok",
        "warning": "",
    }
    if ip_churn["level"] in ("warn", "high"):
        checks.append({
            "id": "ip_churn_30d",
            "status": "WARN",
            "detail": "{} distinct exit IPs observed in last {}d ({}) — avoid frequent IP switching".format(
                ip_churn["distinct_ip_count"], ip_churn["window_days"], ip_churn["level"].upper()
            ),
            "meta": ip_churn,
        })

    # 6. Optional Mihomo / Clash static proxy config check
    if mihomo_config:
        checker = _load_mihomo_checker()
        if checker is None:
            checks.append({
                "id": "mihomo_config",
                "status": "FAIL",
                "detail": "mihomo_config_check.py unavailable",
                "meta": {"path": str(mihomo_config)},
            })
        else:
            mrep = checker.validate_mihomo_file(mihomo_config)
            safe_mrep = {k: v for k, v in mrep.items() if k != "resolved_proxies"}
            det_parts = ["status={} proxies={} fail={} warn={}".format(
                mrep["status"], mrep["proxy_count"], mrep["fail_count"], mrep["warn_count"]
            )]
            if mrep["findings"]:
                det_parts.append("; ".join(f["code"] + "(" + f["target"] + ")" for f in mrep["findings"][:4]))
            checks.append({
                "id": "mihomo_config",
                "status": mrep["status"],
                "detail": " | ".join(det_parts),
                "meta": safe_mrep,
            })

    overall_ok = all(c["status"] != "FAIL" for c in checks)
    return {
        "ok": overall_ok,
        "mode": "preflight",
        "timestamp": int(now if now is not None else time.time()),
        "checked_at": iso_utc(now),
        "target": target,
        "exitIp": exit_ip,
        "country": country,
        "asn": asn,
        "org": org,
        "recommendedTz": recommended_tz,
        "splitRoutingDetected": split_detected,
        "dohReachable": doh_reachable,
        "ipChurn30d": ip_churn,
        "checks": checks,
    }


def save_preflight_summary(payload):
    """Best-effort atomic persistence of latest preflight summary for `doctor`."""
    try:
        summary = {
            "ok": bool(payload.get("ok")),
            "checked_at": payload.get("checked_at") or iso_utc(),
            "target": payload.get("target") or "",
            "country": payload.get("country") or "",
            "recommendedTz": payload.get("recommendedTz") or "",
            "splitRoutingDetected": bool(payload.get("splitRoutingDetected")),
            "dohReachable": bool(payload.get("dohReachable")),
        }

        def _replace(data):
            data.clear()
            data.update(summary)
            return dict(data), True

        _locked_json_rw(PREFLIGHT_STATE_FILE, PREFLIGHT_STATE_LOCK, _replace, mode=0o600, group_1001=False)
    except Exception:
        pass


def load_preflight_summary():
    try:
        if not PREFLIGHT_STATE_FILE.exists():
            return None
        d = json.loads(PREFLIGHT_STATE_FILE.read_text(encoding="utf-8") or "{}")
        return d if isinstance(d, dict) and "ok" in d else None
    except Exception:
        return None


def redact_preflight_for_display(payload, mask=False):
    out = json.loads(json.dumps(payload))
    for chk in out.get("checks") or []:
        if isinstance(chk, dict) and isinstance(chk.get("detail"), str):
            chk["detail"] = redact_sensitive_urls(chk["detail"])
    if not mask:
        return out
    if out.get("exitIp"):
        out["exitIp"] = mask_ip(out["exitIp"])
    for chk in out.get("checks") or []:
        meta = chk.get("meta")
        if isinstance(meta, dict):
            for key in ("ip", "cf_ip", "ai_ip"):
                if meta.get(key):
                    meta[key] = mask_ip(meta[key])
            for t in meta.get("targets") or []:
                if isinstance(t, dict) and t.get("ip"):
                    t["ip"] = mask_ip(t["ip"])
    return out


def format_preflight_text(payload, mask=False):
    d = redact_preflight_for_display(payload, mask=mask)
    lines = [
        "=== Egress Preflight (target={} | ok={} | country={} | recommendedTz={}) ===".format(
            d.get("target") or "-",
            "PASS" if d.get("ok") else "FAIL",
            d.get("country") or "-",
            d.get("recommendedTz") or "-",
        )
    ]
    for c in d.get("checks") or []:
        lines.append("[{}] {} — {}".format(c["status"], c["id"], c["detail"]))
    lines.append(
        "Summary: exitIp={} | dohReachable={} | splitRoutingDetected={} | recommendedTz={}".format(
            d.get("exitIp") or "-",
            d.get("dohReachable"),
            d.get("splitRoutingDetected"),
            d.get("recommendedTz") or "-",
        )
    )
    return "\n".join(lines)


def _is_transient_probe_failure(probe):
    if not isinstance(probe, dict):
        return False
    kind = probe.get("error_kind") or ""
    if kind == "timeout":
        return True
    if kind == "country_lookup_failed" and probe.get("transient_network") is True:
        return True
    return False


def evaluate_node(inst, baseline_map, lock_baseline=False, check_split=False,
                  curl_fn=exec_curl_in_container, sleep_fn=time.sleep, now=None,
                  geoip_host_fallback=False, host_curl_fn=None, split_urls=None,
                  cf_trace_url=None, ai_trace_url=None,
                  recheck_grace_seconds=0, recheck_state_map=None):
    """Probe and evaluate one node; returns structured result dict and optional baseline update.

    Soft-lease semantics (Claude-Cage v0.2.7-rc):
      - Default `recheck_grace_seconds=0` and `lock_baseline=True` remain 100% strict Fail-Closed.
      - When `recheck_grace_seconds > 0` (e.g. 90 for periodic runtime rechecks) and the probe
        suffers ONLY a transient network timeout/disconnect (never drifted IP or restricted region),
        pass with `grace_active=True` and `grace_remaining_sec` ONLY IF:
          (a) a locked non-restricted baseline exists for `inst`,
          (b) a prior full verified recheck record exists matching the locked baseline IP, and
          (c) `0 <= (now - verified_at) <= recheck_grace_seconds` (rejecting clock rollback).
      - A grace pass NEVER renews `verified_at`. Once expired, or on any drifted IP / restricted
        region / missing history / clock rollback, immediately fail-closed and trip circuit-breaker.
    """
    inst = norm_instance(inst)
    now = int(now if now is not None else time.time())
    effective_grace = 0 if lock_baseline else max(0, int(recheck_grace_seconds or 0))
    restricted = get_restricted_countries()
    base = baseline_map.get(inst) if isinstance(baseline_map, dict) else None

    probe = probe_node_geo(
        inst,
        curl_fn=curl_fn,
        sleep_fn=sleep_fn,
        geoip_host_fallback=geoip_host_fallback,
        host_curl_fn=host_curl_fn,
    )

    if not probe["ok"]:
        kind = probe["error_kind"]
        if effective_grace > 0:
            if _is_transient_probe_failure(probe):
                state_map = recheck_state_map if isinstance(recheck_state_map, dict) else load_recheck_state()
                last_rec = state_map.get(inst) if isinstance(state_map, dict) else None
                b_ip = str(base.get("ip") or "").strip() if isinstance(base, dict) else ""
                b_cc = str(base.get("country") or "").strip().upper() if isinstance(base, dict) else ""
                rec_ip = str(last_rec.get("ip") or "").strip() if isinstance(last_rec, dict) else ""
                verified_at = last_rec.get("verified_at") if isinstance(last_rec, dict) else None
                has_valid_prior = (
                    bool(b_ip)
                    and bool(b_cc)
                    and b_cc not in restricted
                    and rec_ip == b_ip
                    and isinstance(verified_at, int)
                    and not isinstance(verified_at, bool)
                    and verified_at > 0
                )
                if has_valid_prior:
                    elapsed = now - verified_at
                    if elapsed < 0:
                        detail = "grace_denied_clock_rollback"
                    elif elapsed <= effective_grace:
                        remaining = effective_grace - elapsed
                        return {
                            "instance": inst,
                            "env_name": "us-" + inst,
                            "status": "grace_active",
                            "ok": True,
                            "grace_active": True,
                            "grace_remaining_sec": remaining,
                            "grace_window_sec": effective_grace,
                            "last_verified_at": iso_utc(verified_at),
                            "tripped_circuit_breaker": False,
                            "cooldown_reason": "",
                            "retried": probe.get("retried", False),
                            "warning": "",
                            "detail": "transient probe timeout within {}s soft lease ({}s remaining; lease not renewed)".format(
                                effective_grace, remaining
                            ),
                            "sample": {
                                "ip": b_ip,
                                "country": b_cc,
                                "asn": str(base.get("asn") or ""),
                                "org": str(base.get("org") or ""),
                                "source": "grace_lease",
                            },
                            "baseline_locked_at": base.get("locked_at") or "",
                        }, None
                    else:
                        detail = "recheck_grace_expired({}s>{}s)".format(elapsed, effective_grace)
                else:
                    detail = "grace_denied_no_verified_record"
            else:
                detail = kind

            set_drift_cooldown(inst, detail, now=now)
            return {
                "instance": inst,
                "env_name": "us-" + inst,
                "status": "fail_closed",
                "ok": False,
                "grace_active": False,
                "grace_remaining_sec": 0,
                "tripped_circuit_breaker": True,
                "cooldown_reason": "egress_drift:" + detail,
                "retried": probe.get("retried", False),
                "detail": detail,
            }, None

        if kind == "timeout":
            return {
                "instance": inst,
                "env_name": "us-" + inst,
                "status": "transient_timeout",
                "ok": False,
                "grace_active": False,
                "tripped_circuit_breaker": False,
                "retried": probe.get("retried", False),
                "warning": "transient_timeout",
                "detail": "egress probe timed out twice; baseline preserved",
            }, None

        # Deterministic fail-closed failures: proxy_auth_rejected, proxy_bridge_down, country_lookup_failed
        detail = kind
        set_drift_cooldown(inst, detail, now=now)
        return {
            "instance": inst,
            "env_name": "us-" + inst,
            "status": "fail_closed",
            "ok": False,
            "grace_active": False,
            "tripped_circuit_breaker": True,
            "cooldown_reason": "egress_drift:" + detail,
            "retried": probe.get("retried", False),
            "detail": detail,
        }, None

    sample = probe["sample"]
    new_baseline = None
    status = "ok"
    mismatches = []
    tripped = False
    cooldown_reason = ""

    # Zero-tolerance restricted region check (even within grace window)
    if sample["country"] in restricted:
        detail = "restricted_region({})".format(sample["country"])
        set_drift_cooldown(inst, detail, now=now)
        return {
            "instance": inst,
            "env_name": "us-" + inst,
            "status": "fail_closed",
            "ok": False,
            "grace_active": False,
            "grace_remaining_sec": 0,
            "tripped_circuit_breaker": True,
            "cooldown_reason": "egress_drift:" + detail,
            "retried": probe.get("retried", False),
            "sample": sample,
            "mismatches": [detail],
            "warning": "",
            "detail": detail,
            "baseline_locked_at": (base or {}).get("locked_at") or "",
        }, None

    if lock_baseline:
        new_baseline = {
            "ip": sample["ip"],
            "country": sample["country"],
            "country_name": sample.get("country_name") or sample["country"],
            "asn": sample.get("asn") or "",
            "org": sample.get("org") or "",
            "locked_at": iso_utc(now),
        }
        status = "locked"
        # Re-locking a verified baseline clears any previous egress_drift pause on this node.
        clear_drift_cooldown(inst, only_if_drift=True)
    elif isinstance(base, dict) and base.get("ip"):
        b_country = str(base.get("country") or "").strip().upper()
        b_asn = str(base.get("asn") or "").strip().upper()
        b_ip = str(base.get("ip") or "").strip()
        if b_country and sample["country"] != b_country:
            mismatches.append("country_changed({}->{})".format(b_country, sample["country"]))
        if b_asn and sample.get("asn") and sample["asn"].upper() != b_asn:
            mismatches.append("asn_changed({}->{})".format(b_asn, sample["asn"].upper()))
        if sample["ip"] != b_ip:
            mismatches.append("ip_changed")
        if mismatches:
            status = "drift_detected"
            detail = ",".join(mismatches)
            set_drift_cooldown(inst, detail, now=now)
            tripped = True
            cooldown_reason = "egress_drift:" + detail
    else:
        status = "unlocked"

    # Record verified recheck timestamp ONLY on real matching verification or baseline lock
    if status in ("ok", "locked"):
        try:
            record_verified_recheck(inst, sample["ip"], sample["country"], now=now)
        except OSError:
            pass

    split_info = None
    warnings = []
    if check_split:
        split_info = probe_multi_domain_split(
            inst,
            sample["ip"],
            sample["country"],
            curl_fn=curl_fn,
            cf_trace_url=cf_trace_url,
            split_urls=split_urls,
            ai_trace_url=ai_trace_url,
            restricted=restricted,
        )
        if split_info.get("split_routing_detected"):
            warnings.append("split_routing_detected")

    ip_churn = record_exit_ip_history(inst, sample["ip"], now=now)
    if ip_churn.get("warning"):
        warnings.append(ip_churn["warning"])
    warning = ",".join(warnings)

    res = {
        "instance": inst,
        "env_name": "us-" + inst,
        "status": status,
        "ok": status in ("ok", "locked"),
        "grace_active": False,
        "tripped_circuit_breaker": tripped,
        "cooldown_reason": cooldown_reason,
        "retried": probe.get("retried", False),
        "sample": sample,
        "mismatches": mismatches,
        "warning": warning,
        "split_check": split_info,
        "ip_churn_30d": ip_churn,
        "baseline_locked_at": (new_baseline or base or {}).get("locked_at") or "",
    }
    return res, new_baseline


def redact_result_for_display(res, mask=False):
    out = json.loads(json.dumps(res))
    for k in ("detail", "cooldown_reason", "warning"):
        if isinstance(out.get(k), str):
            out[k] = redact_sensitive_urls(out[k])
    if not mask:
        return out
    if isinstance(out.get("sample"), dict) and out["sample"].get("ip"):
        out["sample"]["ip"] = mask_ip(out["sample"]["ip"])
    if isinstance(out.get("split_check"), dict):
        for key in ("cf_ip", "ai_ip"):
            if out["split_check"].get(key):
                out["split_check"][key] = mask_ip(out["split_check"][key])
        for t in out["split_check"].get("targets") or []:
            if isinstance(t, dict) and t.get("ip"):
                t["ip"] = mask_ip(t["ip"])
    return out


def format_table(results, mask=False):
    lines = []
    hdr = "{:<12} {:<18} {:<16} {:<6} {:<10} {}".format(
        "ENV", "STATUS", "IP", "CTRY", "ASN", "DETAIL / SPLIT"
    )
    lines.append(hdr)
    for r in results:
        d = redact_result_for_display(r, mask=mask)
        smp = d.get("sample") or {}
        ip_s = smp.get("ip") or "-"
        cc_s = smp.get("country") or "-"
        asn_s = smp.get("asn") or "-"
        notes = []
        if d.get("grace_active"):
            notes.append("GRACE_ACTIVE({}s_left)".format(d.get("grace_remaining_sec", 0)))
        if d.get("cooldown_reason"):
            notes.append("PAUSED=" + d["cooldown_reason"])
        elif d.get("detail"):
            notes.append(d["detail"])
        if d.get("retried"):
            notes.append("retried_once")
        if d.get("warning"):
            notes.append("WARN=" + d["warning"])
        sc = d.get("split_check")
        if isinstance(sc, dict) and sc.get("checked"):
            if sc.get("ok"):
                notes.append("cf={}/{}({})".format(
                    sc.get("cf_loc") or "-",
                    sc.get("cf_colo") or "-",
                    "SPLIT!" if sc.get("split_routing_detected") else "match",
                ))
            else:
                notes.append("cf_err=" + str(sc.get("error") or "err"))
        if smp.get("org"):
            notes.append(smp["org"][:36])
        lines.append("{:<12} {:<18} {:<16} {:<6} {:<10} {}".format(
            d["env_name"][:12], d["status"][:18], ip_s[:16], cc_s[:6], asn_s[:10], " | ".join(notes) or "-"
        ))
    return "\n".join(lines)


def main(argv=None):
    ap = argparse.ArgumentParser(description="Egress baseline lock, DoH/preflight check, drift circuit-breaker & split-routing detector")
    ap.add_argument("--lock-baseline", action="store_true", help="Lock verified egress baseline for target node(s)")
    ap.add_argument("--check-split", action="store_true", help="Also verify Cloudflare /cdn-cgi/trace for split routing")
    ap.add_argument("--check-doh", action="store_true", help="Verify primary/fallback numeric-IP DoH reachability (Fail-Closed)")
    ap.add_argument("--check-mihomo", action="store_true", help="Run static Mihomo/Clash proxy config preflight (Fake-IP, hosts, TLS SNI, WS Host)")
    ap.add_argument("--mihomo-config", default="", help="Path to Mihomo config.yaml for --check-mihomo or --preflight")
    ap.add_argument("--preflight", action="store_true", help="Run full pre-node/pre-signin preflight (geo, DoH, SNI split-routing, TZ)")
    ap.add_argument("--status-summary", action="store_true", help="Print last cached preflight & baseline summary (offline, zero probes)")
    ap.add_argument("--proxy-url", default="", help="Proxy URL for host-side --check-doh/--preflight ('-' reads from stdin)")
    ap.add_argument("--expected-tz", default="", help="Expected IANA timezone to compare during --preflight")
    ap.add_argument("--doh-urls", default="", help="Comma-separated DoH endpoint URLs (overrides defaults/EGRESS_GUARD_DOH_URLS)")
    ap.add_argument("--cf-trace-url", default="", help="Override general Cloudflare /cdn-cgi/trace URL")
    ap.add_argument("--ai-trace-url", default="", help="Override target AI domain /cdn-cgi/trace URL")
    ap.add_argument(
        "--split-urls",
        default="",
        help="Comma-separated target /cdn-cgi/trace URLs for --check-split/--preflight (default: claude.ai, api.anthropic.com, platform.claude.com)",
    )
    ap.add_argument(
        "--geoip-host-fallback",
        action="store_true",
        help="Opt-in (default OFF): if upstream proxy blocks third-party GeoIP (e.g. TLS EOF), query host-direct GeoIP for the ALREADY-MEASURED exit IPv4 with strict IP equality verification",
    )
    ap.add_argument(
        "--recheck-grace-seconds",
        type=int,
        default=0,
        help="Runtime periodic recheck non-renewing soft lease in seconds for transient timeouts (default: 0 = strict Fail-Closed; recommended runtime value: 90)",
    )
    ap.add_argument("--node", default="", help="Target a single node (e.g. claude-5)")
    ap.add_argument("--clear-drift", default="", metavar="NODE", help="Clear egress_drift circuit-breaker pause on NODE")
    ap.add_argument("--json", action="store_true", help="Output structured JSON")
    ap.add_argument("--mask-ip", action="store_true", help="Mask IP addresses in stdout display")
    args = ap.parse_args(argv)

    if args.recheck_grace_seconds < 0:
        print("ERROR: --recheck-grace-seconds must be >= 0", file=sys.stderr)
        return 2

    proxy_url = args.proxy_url
    if proxy_url == "-":
        proxy_url = (sys.stdin.readline() or "").strip()
    elif not proxy_url:
        proxy_url = (os.environ.get("EGRESS_GUARD_PROXY_URL") or "").strip()

    if args.check_mihomo:
        cfg_path = args.mihomo_config or str(DEFAULT_MIHOMO_CONFIG)
        checker = _load_mihomo_checker()
        if checker is None:
            print("ERROR: mihomo_config_check.py not found alongside egress-guard.py", file=sys.stderr)
            return 2
        rep = checker.validate_mihomo_file(cfg_path)
        if args.json:
            safe_rep = {k: v for k, v in rep.items() if k != "resolved_proxies"}
            print(json.dumps(safe_rep, indent=2, ensure_ascii=False))
        else:
            print(checker.format_report_text(rep, path_label=cfg_path))
        return 2 if rep["fail_count"] > 0 else 0

    if args.status_summary:
        last_pf = load_preflight_summary()
        baseline = load_baseline()
        mihomo_summary = None
        m_cfg = pathlib.Path(args.mihomo_config) if args.mihomo_config else DEFAULT_MIHOMO_CONFIG
        if m_cfg.is_file() and not m_cfg.is_symlink():
            checker = _load_mihomo_checker()
            if checker is not None:
                mrep = checker.validate_mihomo_file(m_cfg)
                mihomo_summary = {
                    "ok": mrep["ok"],
                    "status": mrep["status"],
                    "fail_count": mrep["fail_count"],
                    "warn_count": mrep["warn_count"],
                    "proxy_count": mrep["proxy_count"],
                }
        summary = {
            "ok": True,
            "hasPreflight": last_pf is not None,
            "preflight": last_pf,
            "baselineNodeCount": len(baseline),
        }
        if mihomo_summary is not None:
            summary["mihomoConfig"] = mihomo_summary
        if args.json:
            print(json.dumps(summary, indent=2, ensure_ascii=False))
        else:
            if last_pf:
                print("PREFLIGHT: ok={} country={} doh={} split={} tz={} at={}".format(
                    last_pf.get("ok"), last_pf.get("country"), last_pf.get("dohReachable"),
                    last_pf.get("splitRoutingDetected"), last_pf.get("recommendedTz"), last_pf.get("checked_at"),
                ))
            else:
                print("PREFLIGHT: not_run_yet (baselines={})".format(len(baseline)))
            if mihomo_summary is not None:
                print("MIHOMO_CONFIG: status={} proxies={} fail={} warn={}".format(
                    mihomo_summary["status"], mihomo_summary["proxy_count"],
                    mihomo_summary["fail_count"], mihomo_summary["warn_count"],
                ))
        return 0

    if args.check_doh:
        doh_urls = get_doh_endpoints(args.doh_urls)
        target_node = norm_instance(args.node) if args.node else ""
        res = check_doh(inst=target_node, endpoints=doh_urls, proxy_url=proxy_url)
        if args.json:
            print(json.dumps(res, indent=2, ensure_ascii=False))
        else:
            print("=== DoH Connectivity Check (ok={} | reachable={}/{}) ===".format(
                "PASS" if res["ok"] else "FAIL", res["reachableCount"], res["totalCount"]
            ))
            for ep in res["endpoints"]:
                print("  [{}] {} (http={}, {}ms{})".format(
                    "PASS" if ep["ok"] else "FAIL",
                    ep["url"],
                    ep["http_code"],
                    ep["latency_ms"],
                    ", err=" + ep["error"] if ep["error"] else "",
                ))
        return 0 if res["ok"] else 2

    if args.preflight:
        doh_urls = get_doh_endpoints(args.doh_urls)
        target_node = norm_instance(args.node) if args.node else ""
        res = run_preflight(
            inst=target_node,
            proxy_url=proxy_url,
            expected_tz=args.expected_tz,
            doh_urls=doh_urls,
            cf_trace_url=args.cf_trace_url or None,
            ai_trace_url=args.ai_trace_url or None,
            split_urls=args.split_urls or None,
            geoip_host_fallback=args.geoip_host_fallback,
            mihomo_config=args.mihomo_config or "",
        )
        save_preflight_summary(res)
        if args.json:
            print(json.dumps(redact_preflight_for_display(res, mask=args.mask_ip), indent=2, ensure_ascii=False))
        else:
            print(format_preflight_text(res, mask=args.mask_ip))
        return 0 if res["ok"] else 2

    if args.clear_drift:
        res = clear_drift_cooldown(args.clear_drift, only_if_drift=True)
        if args.json:
            print(json.dumps(res, indent=2, ensure_ascii=False))
        else:
            if res.get("cleared"):
                print("CLEARED_DRIFT: us-{} (was: {})".format(res["instance"], res.get("previous_reason", "")))
            else:
                print("CLEAR_DRIFT_SKIPPED: us-{} ({})".format(res["instance"], res.get("detail", "")))
        return 0 if res.get("ok") else 1

    if args.node:
        nodes = [norm_instance(x) for x in args.node.split(",") if norm_instance(x)]
    else:
        nodes = list_running_nodes()

    if not nodes:
        out = {"ok": False, "error": "no_running_nodes", "nodes": []}
        if args.json:
            print(json.dumps(out, indent=2, ensure_ascii=False))
        else:
            print("ERROR: no running orca-claude-* containers found", file=sys.stderr)
        return 1

    baseline = load_baseline()
    recheck_state = load_recheck_state()
    results = []
    baseline_updates = {}

    for idx, inst in enumerate(nodes):
        if idx > 0 and STAGGER_SEC > 0:
            time.sleep(STAGGER_SEC)
        res, new_base = evaluate_node(
            inst,
            baseline,
            lock_baseline=args.lock_baseline,
            check_split=args.check_split,
            geoip_host_fallback=args.geoip_host_fallback,
            split_urls=args.split_urls or None,
            cf_trace_url=args.cf_trace_url or None,
            ai_trace_url=args.ai_trace_url or None,
            recheck_grace_seconds=args.recheck_grace_seconds,
            recheck_state_map=recheck_state,
        )
        results.append(res)
        if new_base:
            baseline_updates[inst] = new_base

    if baseline_updates:
        save_baseline_entries(baseline_updates)

    any_tripped = any(r.get("tripped_circuit_breaker") for r in results)
    any_warn = any(
        (not r.get("grace_active")) and (r.get("status") in ("transient_timeout", "unlocked") or bool(r.get("warning")))
        for r in results
    )
    any_grace = any(r.get("grace_active") for r in results)
    overall_ok = (not any_tripped) and all(r.get("ok") for r in results)

    payload = {
        "ok": overall_ok,
        "timestamp": int(time.time()),
        "checked_at": iso_utc(),
        "lock_baseline": bool(args.lock_baseline),
        "check_split": bool(args.check_split),
        "recheck_grace_seconds": args.recheck_grace_seconds,
        "grace_active": any_grace,
        "baseline_file": str(BASELINE_FILE),
        "tripped_count": sum(1 for r in results if r.get("tripped_circuit_breaker")),
        "warning_count": sum(
            1 for r in results
            if (not r.get("grace_active")) and (r.get("status") in ("transient_timeout", "unlocked") or r.get("warning"))
        ),
        "nodes": [redact_result_for_display(r, mask=args.mask_ip) for r in results],
    }

    if args.json:
        print(json.dumps(payload, indent=2, ensure_ascii=False))
    else:
        print("=== Egress Guard (mode={} | nodes={} | tripped={} | warnings={}{}) ===".format(
            "lock-baseline" if args.lock_baseline else "verify",
            len(results), payload["tripped_count"], payload["warning_count"],
            " | grace_active=true" if any_grace else "",
        ))
        print(format_table(results, mask=args.mask_ip))

    if any_tripped:
        return 2
    if args.lock_baseline and not overall_ok:
        return 1
    if any_warn:
        return 3
    return 0


if __name__ == "__main__":
    sys.exit(main())
