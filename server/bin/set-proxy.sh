#!/usr/bin/env bash
# set-proxy.sh — Update a node's root-only egress proxy secret file (and optional TZ) and recreate it.
set -euo pipefail
umask 077

FLEET_ROOT="${FLEET_ROOT:-/opt/orca-fleet}"

if [ $# -lt 2 ]; then
  echo "Usage: $0 <instance-name> <proxy-url|-> [timezone]" >&2
  echo "Example: printf '%s\\n' 'http://mihomo:10011' | $0 claude-1 - America/New_York" >&2
  exit 1
fi

NAME="$1"
PROXY_URL="$2"
NEW_TZ="${3:-}"
if [ "${PROXY_URL}" = "-" ]; then
  IFS= read -r PROXY_URL || true
fi
ENV_FILE="${FLEET_ROOT}/instances/${NAME}/.env"
if [ ! -f "${ENV_FILE}" ]; then
  echo "Instance env not found: ${ENV_FILE}" >&2
  exit 1
fi
if [ -z "${PROXY_URL}" ]; then
  echo "ERROR: proxy-url cannot be empty" >&2
  exit 1
fi

SECRET_DIR="${FLEET_ROOT}/secrets"
SECRET_FILE="${SECRET_DIR}/${NAME}.proxy"
mkdir -p "${SECRET_DIR}"
chmod 700 "${SECRET_DIR}"
TMP_SEC="$(mktemp "${SECRET_DIR}/.${NAME}.proxy.XXXXXX")"
chmod 600 "${TMP_SEC}"
printf '%s\n' "${PROXY_URL}" > "${TMP_SEC}"
mv -f "${TMP_SEC}" "${SECRET_FILE}"
chmod 600 "${SECRET_FILE}"
unset PROXY_URL

python3 - "${ENV_FILE}" "${NEW_TZ}" <<'PY'
import sys, pathlib
p = pathlib.Path(sys.argv[1])
tz = sys.argv[2]
lines = p.read_text().splitlines()
out = []
seen_tz = False
for l in lines:
    if l.startswith("EGRESS_PROXY_URL="):
        # Never keep plaintext proxy URL in .env when using secrets/<name>.proxy
        continue
    elif tz and l.startswith("TZ="):
        out.append(f"TZ={tz}")
        seen_tz = True
    else:
        out.append(l)
if tz and not seen_tz:
    out.append(f"TZ={tz}")
p.write_text("\n".join(out) + "\n")
PY

chmod 600 "${ENV_FILE}"
cd "${FLEET_ROOT}"
docker compose up -d --force-recreate "${NAME}"
sleep 3
"${FLEET_ROOT}/bin/check-egress.sh" "${NAME}"
