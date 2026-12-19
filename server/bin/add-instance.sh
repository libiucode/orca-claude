#!/usr/bin/env bash
# add-instance.sh — Stage a private home and secret. Never start a worker or modify Compose.
#
# Usage: add-instance.sh [options] <name> <port> [timezone] [proxy-url|-]
#   Options:
#     --prefix, --instance-prefix <pfx>  Container name prefix (default: INSTANCE_PREFIX or 'orca')
#     --workspace-dir <path>             In-container workspace path (default: /workspace)
#     --relay-dir <path>                 In-container relay mount path (default: /srv/relay)
#     --neutral-names                    Apply neutral naming (prefix=dev, /workspace, /srv/relay)
#     --skip-preflight                   Skip mandatory DoH + egress split-routing preflight
#     --dry-run                          Render compose snippet and validate inputs without Docker
#   proxy-url '-' (recommended) reads the URL from stdin so credentials never appear in
#   ps/argv/shell history; EGRESS_PROXY_URL in the environment is also accepted.
# Example: printf '%s\n' 'http://mihomo:10012' | add-instance.sh claude-2 16769 America/New_York -
set -euo pipefail
umask 077

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
FLEET_ROOT="${FLEET_ROOT:-/opt/orca-fleet}"
IMAGE_NAME="${ORCA_NODE_IMAGE:-orca-claude-node:v2}"
INSTANCE_PREFIX="${INSTANCE_PREFIX:-orca}"
CONTAINER_WORKSPACE_DIR="${CONTAINER_WORKSPACE_DIR:-/workspace}"
RELAY_MOUNT_DIR="${RELAY_MOUNT_DIR:-/srv/relay}"
MIHOMO_HOST_IP="${MIHOMO_HOST_IP:-172.30.0.2}"
SKIP_PREFLIGHT="${SKIP_PREFLIGHT:-0}"
DRY_RUN=0

POS=()
while [ $# -gt 0 ]; do
  case "$1" in
    --prefix|--instance-prefix) INSTANCE_PREFIX="${2:-}"; shift 2 ;;
    --workspace-dir) CONTAINER_WORKSPACE_DIR="${2:-}"; shift 2 ;;
    --relay-dir) RELAY_MOUNT_DIR="${2:-}"; shift 2 ;;
    --neutral-names)
      INSTANCE_PREFIX="dev"
      CONTAINER_WORKSPACE_DIR="/workspace"
      RELAY_MOUNT_DIR="/srv/relay"
      shift
      ;;
    --skip-preflight) SKIP_PREFLIGHT=1; shift ;;
    --dry-run) DRY_RUN=1; shift ;;
    -h|--help)
      echo "Usage: $0 [options] <name> <port> [timezone] [proxy-url|-]"
      echo "  Options: --prefix <pfx> --workspace-dir <dir> --relay-dir <dir> --neutral-names --skip-preflight --dry-run"
      exit 0
      ;;
    --) shift; while [ $# -gt 0 ]; do POS+=("$1"); shift; done ;;
    -*)
      if [ "$1" = "-" ]; then
        POS+=("$1"); shift
      else
        echo "ERROR: unknown option: $1" >&2
        exit 1
      fi
      ;;
    *) POS+=("$1"); shift ;;
  esac
done

if [ "${#POS[@]}" -lt 2 ]; then
  echo "Usage: $0 [options] <name> <port> [timezone] [proxy-url|-]" >&2
  echo "  proxy-url '-' (recommended) reads the URL from stdin so credentials stay off argv." >&2
  echo "Example: printf '%s\n' 'http://mihomo:10012' | $0 claude-2 16769 America/New_York -" >&2
  exit 1
fi

NAME="${POS[0]}"
PORT="${POS[1]}"
TZ_VAL="${POS[2]:-America/Los_Angeles}"
PROXY_ARG="${POS[3]:-}"
PROXY_VAL="${PROXY_ARG:-${EGRESS_PROXY_URL:-}}"
if [ "${PROXY_VAL}" = "-" ]; then
  IFS= read -r PROXY_VAL || true
elif [ -n "${PROXY_ARG}" ]; then
  case "${PROXY_VAL}" in
    *://*:*@*) echo "[WARN] proxy credentials passed on argv are visible in ps; prefer '-' + stdin" >&2 ;;
  esac
fi

if [[ ! "${INSTANCE_PREFIX}" =~ ^[a-z0-9][a-z0-9_-]{0,24}$ ]]; then
  echo "ERROR: invalid INSTANCE_PREFIX '${INSTANCE_PREFIX}' (use lowercase letters, digits, hyphens/underscores)" >&2
  exit 1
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
if [[ ! "${CONTAINER_WORKSPACE_DIR}" =~ ^/[A-Za-z0-9._/-]+$ ]]; then
  echo "ERROR: invalid CONTAINER_WORKSPACE_DIR '${CONTAINER_WORKSPACE_DIR}'" >&2
  exit 1
fi
if [[ ! "${RELAY_MOUNT_DIR}" =~ ^/[A-Za-z0-9._/-]+$ ]]; then
  echo "ERROR: invalid RELAY_MOUNT_DIR '${RELAY_MOUNT_DIR}'" >&2
  exit 1
fi
if [ -z "${PROXY_VAL}" ]; then
  echo "ERROR: verified service endpoint required. Example: http://mihomo:10011" >&2
  exit 1
fi
case "${PROXY_VAL}" in
  *$'\n'*|*$'\r'*|*' '*|*'"'*|*"'"*)
    echo "ERROR: invalid proxy url (whitespace/quotes not allowed)" >&2
    exit 1
    ;;
esac

CONTAINER_NAME="${INSTANCE_PREFIX}-${NAME}"
HOST_NAME="${INSTANCE_PREFIX}-node-${NAME}"

render_compose_block() {
  local extra_env=""
  if [ "${CONTAINER_WORKSPACE_DIR}" != "/workspace" ]; then
    extra_env+="      - CONTAINER_WORKSPACE_DIR=${CONTAINER_WORKSPACE_DIR}"$'\n'
  fi
  if [ "${RELAY_MOUNT_DIR}" != "/srv/relay" ]; then
    extra_env+="      - RELAY_MOUNT_DIR=${RELAY_MOUNT_DIR}"$'\n'
  fi
  cat <<EOF

  ${NAME}:
    image: ${IMAGE_NAME}
    container_name: ${CONTAINER_NAME}
    hostname: ${HOST_NAME}
    init: true
    restart: unless-stopped
    depends_on:
      - mihomo
    networks:
      - z_claude_isolated
    env_file:
      - ./instances/${NAME}/.env
    environment:
${extra_env}      - DISABLE_AUTOUPDATER=1
      - CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1
      - NODE_USE_ENV_PROXY=1
    ports:
      - "127.0.0.1:${PORT}:${PORT}"
    volumes:
      - ./instances/${NAME}/home:/home/coder
      - ./instances/${NAME}/workspace:${CONTAINER_WORKSPACE_DIR}
      - ./secrets/${NAME}.proxy:/run/secrets/egress_proxy_url:ro
    dns:
      - 1.1.1.1
      - 8.8.8.8
    sysctls:
      net.ipv6.conf.all.disable_ipv6: 1
      net.ipv6.conf.default.disable_ipv6: 1
    security_opt:
      - no-new-privileges:true
    pids_limit: 512
    shm_size: 256m
    mem_limit: 3g
EOF
}

if [ "${DRY_RUN}" -eq 1 ]; then
  echo "=== DRY-RUN: add-instance (${CONTAINER_NAME}) ==="
  echo "  Instance Prefix : ${INSTANCE_PREFIX}"
  echo "  Container Name  : ${CONTAINER_NAME}"
  echo "  Hostname        : ${HOST_NAME}"
  echo "  Workspace Dir   : ${CONTAINER_WORKSPACE_DIR}"
  echo "  Preview only. Use the managed profile for deployment."
  echo "  Preflight       : $([ "${SKIP_PREFLIGHT}" = "1" ] && echo "skipped (--skip-preflight)" || echo "enabled (Fail-Closed)")"
  render_compose_block
  echo "DRY_RUN_OK"
  exit 0
fi

if [ -e "$FLEET_ROOT/isolation-v29" ] || [ -L "$FLEET_ROOT/isolation-v29" ]; then
  echo "Existing managed deployment, use the maintenance procedure." >&2
  exit 2
fi
if ! [[ "$NAME" =~ ^claude-[1-9][0-9]{0,2}$ ]] || [ "$INSTANCE_PREFIX" != orca ] ||
   [ "$SKIP_PREFLIGHT" != 0 ]; then
  echo "Managed nodes require orca, claude-N, a nonprivileged port and preflight." >&2
  exit 2
fi
# Mandatory preflight before creating node (Fail-Closed on restricted region / DoH failure / SNI split routing)
if [ "${SKIP_PREFLIGHT}" != "1" ]; then
  GUARD_PY="${SCRIPT_DIR}/egress-guard.py"
  [ -f "${GUARD_PY}" ] || GUARD_PY="${FLEET_ROOT}/bin/egress-guard.py"
  if [ -f "${GUARD_PY}" ]; then
    PREFLIGHT_PROXY="${PROXY_VAL}"
    # Translate in-bridge Docker alias `mihomo` to its fixed bridge IP for host-side preflight
    case "${PREFLIGHT_PROXY}" in
      *"://mihomo:"*) PREFLIGHT_PROXY="${PREFLIGHT_PROXY/"://mihomo:"/"://${MIHOMO_HOST_IP}:"}" ;;
      *"@mihomo:"*)   PREFLIGHT_PROXY="${PREFLIGHT_PROXY/"@mihomo:"/"@${MIHOMO_HOST_IP}:"}" ;;
    esac
    echo "=== Running mandatory egress preflight (DoH + geo + SNI split-routing) ===" >&2
    if ! printf '%s\n' "${PREFLIGHT_PROXY}" | python3 "${GUARD_PY}" --preflight --expected-tz "${TZ_VAL}" --proxy-url - --mask-ip; then
      echo "ERROR: egress preflight FAILED (Fail-Closed). Refusing to create node '${CONTAINER_NAME}'." >&2
      echo "       Resolve preflight errors before staging this node." >&2
      exit 2
    fi
    unset PREFLIGHT_PROXY
  else
    echo "Missing preflight guard" >&2
    exit 2
  fi
fi

DIR="${FLEET_ROOT}/instances/${NAME}"
if [ -e "${DIR}" ] || [ -L "${DIR}" ]; then
  echo "Instance already exists: ${DIR}" >&2
  exit 1
fi

mkdir "$DIR"
mkdir -p "${DIR}/home" "${DIR}/workspace" "${FLEET_ROOT}/secrets"
chmod 700 "${FLEET_ROOT}/secrets"
chown -h 1001:1001 "${DIR}/home" "${DIR}/workspace"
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

echo "Staged $NAME without starting a worker. Continue with docs/ISOLATION.md."
