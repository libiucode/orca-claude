#!/usr/bin/env bash
# add-instance.sh — Create and start a new isolated Claude + Orca node container.
#
# Usage: add-instance.sh <name> <port> [timezone] [proxy-url]
# Example: add-instance.sh claude-2 16769 America/New_York http://mihomo:10012
set -euo pipefail

FLEET_ROOT="${FLEET_ROOT:-/opt/orca-fleet}"
IMAGE_NAME="${ORCA_NODE_IMAGE:-orca-claude-node:v2}"

if [ $# -lt 2 ]; then
  echo "Usage: $0 <name> <port> [timezone] [proxy-url]" >&2
  echo "Example: $0 claude-2 16769 America/New_York http://mihomo:10012" >&2
  exit 1
fi

NAME="$1"
PORT="$2"
TZ_VAL="${3:-America/Los_Angeles}"
PROXY_VAL="${4:-}"

if [[ ! "${NAME}" =~ ^[a-z0-9][a-z0-9-]*$ ]]; then
  echo "ERROR: invalid instance name '${NAME}' (use lowercase letters, digits, hyphens, e.g. claude-1)" >&2
  exit 1
fi
if [[ ! "${PORT}" =~ ^[0-9]+$ ]] || [ "${PORT}" -lt 1024 ] || [ "${PORT}" -gt 65535 ]; then
  echo "ERROR: invalid port '${PORT}' (must be 1024..65535)" >&2
  exit 1
fi
if [ -z "${PROXY_VAL}" ]; then
  echo "ERROR: proxy-url is required (fail-closed anti-ban rule). Example: http://mihomo:10011" >&2
  exit 1
fi

DIR="${FLEET_ROOT}/instances/${NAME}"
if [ -d "${DIR}" ]; then
  echo "Instance already exists: ${DIR}" >&2
  exit 1
fi

mkdir -p "${DIR}/home"
chown 1001:1001 "${DIR}/home"
cat > "${DIR}/.env" <<EOF
ORCA_PORT=${PORT}
TZ=${TZ_VAL}
EGRESS_PROXY_URL=${PROXY_VAL}
EOF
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
    ports:
      - "127.0.0.1:${PORT}:${PORT}"
    volumes:
      - ./instances/${NAME}/home:/home/coder
      - ./git-relay:/git-relay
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
docker logs --tail 25 "orca-${NAME}"
