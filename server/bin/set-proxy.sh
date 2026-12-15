#!/usr/bin/env bash
# set-proxy.sh — Update a node's EGRESS_PROXY_URL (and optional TZ) and recreate it.
set -euo pipefail

FLEET_ROOT="${FLEET_ROOT:-/opt/orca-fleet}"

if [ $# -lt 2 ]; then
  echo "Usage: $0 <instance-name> <proxy-url> [timezone]" >&2
  echo "Example: $0 claude-1 http://mihomo:10011 America/New_York" >&2
  exit 1
fi

NAME="$1"
PROXY_URL="$2"
NEW_TZ="${3:-}"
ENV_FILE="${FLEET_ROOT}/instances/${NAME}/.env"
if [ ! -f "${ENV_FILE}" ]; then
  echo "Instance env not found: ${ENV_FILE}" >&2
  exit 1
fi

python3 - "${ENV_FILE}" "${PROXY_URL}" "${NEW_TZ}" <<'PY'
import sys, pathlib
p = pathlib.Path(sys.argv[1])
proxy = sys.argv[2]
tz = sys.argv[3]
lines = p.read_text().splitlines()
out = []
seen_proxy = False
seen_tz = False
for l in lines:
    if l.startswith("EGRESS_PROXY_URL="):
        out.append(f"EGRESS_PROXY_URL={proxy}")
        seen_proxy = True
    elif tz and l.startswith("TZ="):
        out.append(f"TZ={tz}")
        seen_tz = True
    else:
        out.append(l)
if not seen_proxy:
    out.append(f"EGRESS_PROXY_URL={proxy}")
if tz and not seen_tz:
    out.append(f"TZ={tz}")
p.write_text("\n".join(out) + "\n")
PY

chmod 600 "${ENV_FILE}"
cd "${FLEET_ROOT}"
docker compose up -d --force-recreate "${NAME}"
sleep 3
"${FLEET_ROOT}/bin/check-egress.sh" "${NAME}"
