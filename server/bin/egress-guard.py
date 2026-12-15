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
import fcntl
import json
import os
import pathlib
import re
import subprocess
import sys
import tempfile
import time

FLEET_ROOT = pathlib.Path(os.environ.get("FLEET_ROOT") or "/opt/orca-fleet")
STATE_DIR = pathlib.Path(os.environ.get("FLEET_STATE_DIR") or str(FLEET_ROOT / "state"))
BASELINE_FILE = STATE_DIR / "egress_baseline.json"
BASELINE_LOCK = STATE_DIR / "egress_baseline.lock"
COOLDOWNS_FILE = pathlib.Path(os.environ.get("FLEET_COOLDOWNS_FILE") or str(STATE_DIR / "cooldowns.json"))
COOLDOWNS_LOCK = COOLDOWNS_FILE.parent / "cooldowns.lock"

PROXY_URL = "http://127.0.0.1:18080"
PRIMARY_GEO_URL = os.environ.get(
    "EGRESS_GUARD_GEO_URL",
    "http://ip-api.com/json/?fields=status,message,query,country,countryCode,regionName,city,timezone,isp,org,as,proxy,hosting",
)
FALLBACK_GEO_URL = os.environ.get("EGRESS_GUARD_FALLBACK_GEO_URL", "https://ipinfo.io/json")
CF_TRACE_URL = os.environ.get("EGRESS_GUARD_CF_TRACE_URL", "https://cloudflare.com/cdn-cgi/trace")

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
TIMEOUT_RE = re.compile(r"(?:timed?\s*out|operation\s+timed\s+out|connection\s+timed\s+out)", re.I)
COUNTRY_CODE_RE = re.compile(r"^[A-Z]{2}$")
ASN_RE = re.compile(r"\b(AS\d+)\b", re.I)


def iso_utc(ts=None):
    if ts is None:
        ts = int(time.time())
    return datetime.datetime.fromtimestamp(int(ts), tz=datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def norm_instance(name):
    s = str(name or "").strip()
    for pfx in ("orca-", "us-"):
        if s.startswith(pfx):
            s = s[len(pfx):]
    return s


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


def _locked_json_rw(target_path, lock_path, mutator, mode=0o600, group_1001=False):
    """Acquire flock(LOCK_EX) on O_NOFOLLOW lock_path, read JSON, apply mutator(data),
    and atomically write via mkstemp + fchmod + fsync + os.replace."""
    target_path.parent.mkdir(parents=True, exist_ok=True)
    lock_path.parent.mkdir(parents=True, exist_ok=True)
    lfd = os.open(str(lock_path), os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600)
    try:
        try:
            os.fchmod(lfd, 0o600)
        except OSError:
            pass
        fcntl.flock(lfd, fcntl.LOCK_EX)
        try:
            data = json.loads(target_path.read_text(encoding="utf-8") or "{}") if target_path.exists() else {}
            if not isinstance(data, dict):
                data = {}
        except Exception:
            data = {}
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


def load_baseline():
    try:
        data = json.loads(BASELINE_FILE.read_text(encoding="utf-8") or "{}") if BASELINE_FILE.exists() else {}
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def save_baseline_entries(updates):
    def mutate(data):
        data.update(updates)
        return dict(data), True

    return _locked_json_rw(BASELINE_FILE, BASELINE_LOCK, mutate, mode=0o600, group_1001=False)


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
    try:
        p = subprocess.run(
            ["docker", "ps", "--filter", "name=^orca-claude-", "--format", "{{.Names}}"],
            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            text=True, timeout=10,
        )
    except Exception:
        return []
    if p.returncode != 0:
        return []
    nodes = []
    for line in p.stdout.splitlines():
        name = line.strip()
        if name.startswith("orca-claude-"):
            nodes.append(norm_instance(name))
    nodes.sort()
    return nodes


def exec_curl_in_container(inst, url, max_time=CURL_MAX_TIME):
    """Run an isolated non-keep-alive curl inside orca-<inst> through 127.0.0.1:18080."""
    container = "orca-" + norm_instance(inst)
    cmd = [
        "docker", "exec",
        "-e", "EGRESS_PROXY_URL=",
        "-e", "DISABLE_AUTOUPDATER=1",
        "-u", "coder",
        container,
        "curl", "-4", "-sS",
        "--no-keepalive",
        "--max-time", str(max_time),
        "--proxy", PROXY_URL,
        "--noproxy", "",
        "-w", "\n__HTTP_CODE__=%{http_code}\n",
        url,
    ]
    try:
        p = subprocess.run(
            cmd,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            timeout=max_time + 6,
        )
    except subprocess.TimeoutExpired:
        return 28, "", "exec timeout", 0
    except Exception as e:
        return 1, "", str(e), 0

    body = p.stdout or ""
    http_code = 0
    m = re.search(r"\n?__HTTP_CODE__=(\d{3})\s*$", body)
    if m:
        http_code = int(m.group(1))
        body = body[:m.start()]
    return p.returncode, body.strip(), (p.stderr or "").strip(), http_code


def classify_curl_failure(rc, stderr, http_code):
    """Classify curl transport errors into proxy_auth_rejected / proxy_bridge_down / timeout / transport_error."""
    if http_code == 407 or PROXY_AUTH_RE.search(stderr or ""):
        return "proxy_auth_rejected"
    if rc == 28 or TIMEOUT_RE.search(stderr or ""):
        return "timeout"
    if rc == 7 and ("127.0.0.1" in (stderr or "") or "18080" in (stderr or "") or "Failed to connect" in (stderr or "")):
        return "proxy_bridge_down"
    return "transport_error"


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
    """One non-keep-alive geo probe attempt (primary + fallback only on HTTP 429/5xx/bad JSON)."""
    rc, body, err, code = curl_fn(inst, PRIMARY_GEO_URL, CURL_MAX_TIME)
    if rc != 0 or code == 407:
        kind = classify_curl_failure(rc, err, code)
        if kind in ("proxy_auth_rejected", "proxy_bridge_down", "timeout"):
            return {"ok": False, "error_kind": kind, "http_code": code, "rc": rc}
    if rc == 0 and code == 200:
        sample = parse_geo_payload(body, source="ip-api")
        if is_valid_geo(sample):
            return {"ok": True, "sample": sample}

    # Primary failed to return valid country/IP (e.g. 429/5xx/malformed) — try fallback once
    rc2, body2, err2, code2 = curl_fn(inst, FALLBACK_GEO_URL, CURL_MAX_TIME)
    if rc2 != 0 or code2 == 407:
        kind2 = classify_curl_failure(rc2, err2, code2)
        if kind2 in ("proxy_auth_rejected", "proxy_bridge_down"):
            return {"ok": False, "error_kind": kind2, "http_code": code2, "rc": rc2}
        if kind2 == "timeout" and rc != 0:
            return {"ok": False, "error_kind": "timeout", "http_code": code2, "rc": rc2}
        return {"ok": False, "error_kind": "country_lookup_failed", "http_code": code2 or code, "rc": rc2}

    if code2 == 200:
        sample2 = parse_geo_payload(body2, source="ipinfo")
        if is_valid_geo(sample2):
            return {"ok": True, "sample": sample2}

    return {"ok": False, "error_kind": "country_lookup_failed", "http_code": code2 or code, "rc": rc2}


def probe_node_geo(inst, curl_fn=exec_curl_in_container, sleep_fn=time.sleep):
    """Probe a single node; on first timeout wait RETRY_DELAY_SEC and re-probe once in-place."""
    res = _single_geo_attempt(inst, curl_fn=curl_fn)
    if not res["ok"] and res["error_kind"] == "timeout":
        if RETRY_DELAY_SEC > 0:
            sleep_fn(RETRY_DELAY_SEC)
        res2 = _single_geo_attempt(inst, curl_fn=curl_fn)
        res2["retried"] = True
        return res2
    res["retried"] = False
    return res


def probe_cloudflare_split(inst, expected_ip, expected_country="", curl_fn=exec_curl_in_container):
    """Low-frequency check against Cloudflare /cdn-cgi/trace (zero credentials)."""
    rc, body, err, code = curl_fn(inst, CF_TRACE_URL, CURL_MAX_TIME)
    if rc != 0 or code != 200:
        kind = classify_curl_failure(rc, err, code)
        return {"checked": True, "ok": False, "split_routing_detected": False, "error": kind, "http_code": code}
    kv = {}
    for line in body.splitlines():
        if "=" in line:
            k, v = line.split("=", 1)
            kv[k.strip()] = v.strip()
    cf_ip = kv.get("ip", "")
    cf_loc = kv.get("loc", "").upper()
    cf_colo = kv.get("colo", "")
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


def evaluate_node(inst, baseline_map, lock_baseline=False, check_split=False,
                  curl_fn=exec_curl_in_container, sleep_fn=time.sleep, now=None):
    """Probe and evaluate one node; returns structured result dict and optional baseline update."""
    inst = norm_instance(inst)
    now = int(now if now is not None else time.time())
    probe = probe_node_geo(inst, curl_fn=curl_fn, sleep_fn=sleep_fn)

    if not probe["ok"]:
        kind = probe["error_kind"]
        if kind == "timeout":
            return {
                "instance": inst,
                "env_name": "us-" + inst,
                "status": "transient_timeout",
                "ok": False,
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
            "tripped_circuit_breaker": True,
            "cooldown_reason": "egress_drift:" + detail,
            "retried": probe.get("retried", False),
            "detail": detail,
        }, None

    sample = probe["sample"]
    base = baseline_map.get(inst) if isinstance(baseline_map, dict) else None
    new_baseline = None
    status = "ok"
    mismatches = []
    tripped = False
    cooldown_reason = ""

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

    split_info = None
    warning = ""
    if check_split:
        split_info = probe_cloudflare_split(inst, sample["ip"], sample["country"], curl_fn=curl_fn)
        if split_info.get("split_routing_detected"):
            warning = "split_routing_detected"

    res = {
        "instance": inst,
        "env_name": "us-" + inst,
        "status": status,
        "ok": status in ("ok", "locked"),
        "tripped_circuit_breaker": tripped,
        "cooldown_reason": cooldown_reason,
        "retried": probe.get("retried", False),
        "sample": sample,
        "mismatches": mismatches,
        "warning": warning,
        "split_check": split_info,
        "baseline_locked_at": (new_baseline or base or {}).get("locked_at") or "",
    }
    return res, new_baseline


def redact_result_for_display(res, mask=False):
    if not mask:
        return res
    out = json.loads(json.dumps(res))
    if isinstance(out.get("sample"), dict) and out["sample"].get("ip"):
        out["sample"]["ip"] = mask_ip(out["sample"]["ip"])
    if isinstance(out.get("split_check"), dict) and out["split_check"].get("cf_ip"):
        out["split_check"]["cf_ip"] = mask_ip(out["split_check"]["cf_ip"])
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
    ap = argparse.ArgumentParser(description="Egress baseline lock, drift circuit-breaker & split-routing detector")
    ap.add_argument("--lock-baseline", action="store_true", help="Lock verified egress baseline for target node(s)")
    ap.add_argument("--check-split", action="store_true", help="Also verify Cloudflare /cdn-cgi/trace for split routing")
    ap.add_argument("--node", default="", help="Target a single node (e.g. claude-5)")
    ap.add_argument("--clear-drift", default="", metavar="NODE", help="Clear egress_drift circuit-breaker pause on NODE")
    ap.add_argument("--json", action="store_true", help="Output structured JSON")
    ap.add_argument("--mask-ip", action="store_true", help="Mask IP addresses in stdout display")
    args = ap.parse_args(argv)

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
        )
        results.append(res)
        if new_base:
            baseline_updates[inst] = new_base

    if baseline_updates:
        save_baseline_entries(baseline_updates)

    any_tripped = any(r.get("tripped_circuit_breaker") for r in results)
    any_warn = any(
        r.get("status") in ("transient_timeout", "unlocked") or bool(r.get("warning"))
        for r in results
    )
    overall_ok = (not any_tripped) and all(r.get("ok") for r in results)

    payload = {
        "ok": overall_ok,
        "timestamp": int(time.time()),
        "checked_at": iso_utc(),
        "lock_baseline": bool(args.lock_baseline),
        "check_split": bool(args.check_split),
        "baseline_file": str(BASELINE_FILE),
        "tripped_count": sum(1 for r in results if r.get("tripped_circuit_breaker")),
        "warning_count": sum(
            1 for r in results if r.get("status") in ("transient_timeout", "unlocked") or r.get("warning")
        ),
        "nodes": [redact_result_for_display(r, mask=args.mask_ip) for r in results],
    }

    if args.json:
        print(json.dumps(payload, indent=2, ensure_ascii=False))
    else:
        print("=== Egress Guard (mode={} | nodes={} | tripped={} | warnings={}) ===".format(
            "lock-baseline" if args.lock_baseline else "verify",
            len(results), payload["tripped_count"], payload["warning_count"],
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
