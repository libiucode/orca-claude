#!/usr/bin/env bash
# egress-probe.sh — lightweight, credential-free egress latency probe (runs INSIDE a container).
#
# - Only goes through the container's local gost bridge (127.0.0.1:18080) -> orca-mihomo -> egress.
#   It never dials the target directly and refuses to run if the bridge is down (kill-switch friendly).
# - Sends only unauthenticated HEAD requests to https://api.anthropic.com/ (answers 404 from Cloudflare).
#   No API key, no OAuth token, no request body, no account identifiers.
# - One curl process: 1 cold connection (CONNECT + TLS) followed by N-1 reused HTTP/2 requests,
#   so it measures both the "new process" cost and the steady-state round trip.
# - Prints one JSON object on stdout, e.g.
#   {"ok":true,"cold_tls_ms":1191,"cold_ttfb_ms":1642,"warm_rtt_ms":512,"warm_jitter_ms":38,"colo":"BOM","samples":5,"ts":1797326000}
#
# Usage: egress-probe.sh [samples=5]   (samples clamped to 2..10)
set -euo pipefail

PROXY="http://127.0.0.1:18080"
TARGET="https://api.anthropic.com/"
N="${1:-5}"
case "$N" in ''|*[!0-9]*) N=5 ;; esac
[ "$N" -lt 2 ] && N=2
[ "$N" -gt 10 ] && N=10

if ! (echo -n >/dev/tcp/127.0.0.1/18080) >/dev/null 2>&1; then
  printf '{"ok":false,"error":"proxy_bridge_down","ts":%s}\n' "$(date +%s)"
  exit 0
fi

args=()
for _ in $(seq 1 "$N"); do args+=(-o /dev/null "$TARGET"); done

# -D - dumps headers so we can read cf-ray's POP suffix (e.g. ...-BOM / -LAX / -ORD).
RAW="$(curl -sS -I --proxy "$PROXY" --noproxy '' --max-time 45 \
  -w 'M %{time_appconnect} %{time_starttransfer} %{num_connects} %{http_code}\n' \
  -D - "${args[@]}" 2>/dev/null || true)"

python3 -I -c '
import sys, json, re, time, statistics
raw = sys.stdin.read()
rows = [l.split() for l in raw.splitlines() if l.startswith("M ")]
colo = ""
m = re.findall(r"(?im)^cf-ray:\s*[0-9a-f]+-([A-Z]{3})", raw)
if m: colo = m[-1]
ok = [r for r in rows if len(r) == 5 and r[4] not in ("000",)]
if not ok:
    print(json.dumps({"ok": False, "error": "no_response", "ts": int(time.time())})); sys.exit(0)
cold = [r for r in ok if r[3] != "0"]
warm = [float(r[2]) * 1000 for r in ok if r[3] == "0"]
out = {"ok": True, "samples": len(ok), "colo": colo, "ts": int(time.time())}
if cold:
    out["cold_tls_ms"] = int(float(cold[0][1]) * 1000)
    out["cold_ttfb_ms"] = int(float(cold[0][2]) * 1000)
if warm:
    out["warm_rtt_ms"] = int(statistics.median(warm))
    out["warm_jitter_ms"] = int(statistics.pstdev(warm)) if len(warm) > 1 else 0
print(json.dumps(out, separators=(",", ":")))
' <<<"$RAW"
