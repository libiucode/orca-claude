#!/usr/bin/env bash
# add-instance.sh — Create and start a new isolated Claude + Orca node container.
#
# Usage: add-instance.sh <name> <port> [timezone] [proxy-url|-]
#   proxy-url '-' (recommended) reads the URL from stdin so credentials never appear in
#   ps/argv/shell history; EGRESS_PROXY_URL in the environment is also accepted.
# Example: printf '%s\n' 'http://mihomo:10012' | add-instance.sh claude-2 16769 America/New_York -
set -euo pipefail
umask 077

FLEET_ROOT="${FLEET_ROOT:-/opt/orca-fleet}"
IMAGE_NAME="${ORCA_NODE_IMAGE:-orca-claude-node:v2}"

if [ $# -lt 2 ]; then
  echo "Usage: $0 <name> <port> [timezone] [proxy-url|-]" >&2
  echo "  proxy-url '-' (recommended) reads the URL from stdin so credentials stay off argv." >&2
  echo "Example: printf '%s\n' 'http://mihomo:10012' | $0 claude-2 16769 America/New_York -" >&2
  exit 1
fi

NAME="$1"
PORT="$2"
TZ_VAL="${3:-America/Los_Angeles}"
PROXY_VAL="${4:-${EGRESS_PROXY_URL:-}}"
if [ "${PROXY_VAL}" = "-" ]; then
  IFS= read -r PROXY_VAL || true
elif [ -n "${4:-}" ]; then
  case "${PROXY_VAL}" in
    *://*:*@*) echo "[WARN] proxy credentials passed on argv are visible in ps; prefer '-' + stdin" >&2 ;;
  esac
fi

if [[ ! "${NAME}" =~ ^[a-z0-9][a-z0-9_-]{0,31}$ ]]; then
  echo "ERROR: invalid instance name '${NAME}' (use lowercase letters, digits, hyphens/underscores)" >&2
  exit 1
fi
if [[ ! "${PORT}" =~ ^[0-9]{2,5}$ ]] || [ "${PORT}" -lt 1024 ] || [ "${PORT}" -gt 65535 ]; then
  echo "ERROR: invalid port '${PORT}' (must be 1024..65535)" >&2
  exit 1
fi
if [[ ! "${TZ_VAL}" =~ ^[A-Za-z0-9_+/-]{1,64}$ ]]; then
  echo "ERROR: invalid timezone '${TZ_VAL}'" >&2
  exit 1
fi
if [ -z "${PROXY_VAL}" ]; then
  echo "ERROR: proxy-url is required (fail-closed anti-ban rule). Example: http://mihomo:10011" >&2
  exit 1
fi
case "${PROXY_VAL}" in
  *$'\n'*|*$'\r'*|*' '*|*'"'*|*"'"*)
    echo "ERROR: invalid proxy url (whitespace/quotes not allowed)" >&2
    exit 1
    ;;
esac

DIR="${FLEET_ROOT}/instances/${NAME}"
if [ -d "${DIR}" ]; then
  echo "Instance already exists: ${DIR}" >&2
  exit 1
fi

mkdir -p "${DIR}/home" "${FLEET_ROOT}/secrets"
chmod 700 "${FLEET_ROOT}/secrets"
chown -h 1001:1001 "${DIR}/home"
# Write upstream proxy URL strictly into a root-only 0600 secret file (never in .env / Config.Env).
SECRET_FILE="${FLEET_ROOT}/secrets/${NAME}.proxy"
( set -o noclobber; printf '%s\n' "${PROXY_VAL}" > "${SECRET_FILE}" )
chmod 600 "${SECRET_FILE}"
# noclobber + umask 077: created 0600 atomically, never through a pre-existing file/symlink.
( set -o noclobber; cat > "${DIR}/.env" <<ENV_EOF
ORCA_PORT=${PORT}
TZ=${TZ_VAL}
ENV_EOF
)
unset PROXY_VAL EGRESS_PROXY_URL
chmod 600 "${DIR}/.env"

cat >> "${FLEET_ROOT}/docker-compose.yml" <<EOF

  ${NAME}:
    image: ${IMAGE_NAME}
    container_name: orca-${NAME}
    hostname: fleet-${NAME}
    init: true
    restart: unless-stopped
    depends_on:
      - mihomo
    networks:
      - z_claude_isolated
    env_file:
      - ./instances/${NAME}/.env
    environment:
      - EGRESS_PROXY_URL_FILE=/run/secrets/egress_proxy_url
    ports:
      - "127.0.0.1:${PORT}:${PORT}"
    volumes:
      - ./instances/${NAME}/home:/home/coder
      - ./git-relay:/git-relay
      - ./secrets/${NAME}.proxy:/run/secrets/egress_proxy_url:ro
    dns:
      - 1.1.1.1
      - 8.8.8.8
    sysctls:
      net.ipv6.conf.all.disable_ipv6: 1
      net.ipv6.conf.default.disable_ipv6: 1
    shm_size: 256m
    mem_limit: 3g
EOF

cd "${FLEET_ROOT}"
docker compose up -d "${NAME}"
sleep 5
# Filter the pairing code (a bearer credential) out of the echoed log tail.
docker logs --tail 25 "orca-${NAME}" 2>&1 | sed -E 's#(orca://pair\?code=)[A-Za-z0-9._-]+#\1<redacted: use orca-claude pair>#g'
