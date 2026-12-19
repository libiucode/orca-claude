#!/usr/bin/env bash
# pack-client.sh — Generate a turnkey per-machine client delivery bundle (.tar.gz + optional .zip).
#
# Creates a dedicated ed25519 SSH keypair for one target computer, renders least-privilege
# server `authorized_keys` snippets (e.g. no-pty,permitopen="127.0.0.1:16768"), writes
# ready-to-install config.env (macOS/Linux/WSL) & config.ps1 (native Windows PowerShell),
# includes known_hosts (scanned or template) and one-line installers.
#
# Compatible with macOS stock bash 3.2 and Linux bash.
#
# Usage:
#   bash scripts/pack-client.sh --name alice-mac --host coder@example.invalid --mode single --known-hosts /path/to/verified_hosts
#   bash scripts/pack-client.sh --name bob-win --host orcatunnel@example.invalid --known-hosts /path/to/verified_hosts --mode docker-fleet --nodes 4 --extra-ports "18790" --zip
set -euo pipefail
umask 077

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"

MACHINE_NAME=""
REMOTE_HOST=""
MODE=""
CONFIG_FILE=""
BASE_PORT=""
NODE_COUNT=""
EXTRA_PORTS=""
REMOTE_DIR="/opt/orca-fleet"
SINGLE_ENV_NAME="us-claude-1"
INSTANCE_PREFIX="${INSTANCE_PREFIX:-}"
CONTAINER_WORKSPACE_DIR="${CONTAINER_WORKSPACE_DIR:-}"
RELAY_MOUNT_DIR="${RELAY_MOUNT_DIR:-}"
NEUTRAL_NAMES=0
KNOWN_HOSTS_SRC=""
HOST_KEY_LINE=""
SCAN_HOST=0
EXISTING_KEY=""
OUT_DIR="${REPO_ROOT}/bundles"
MAKE_ZIP=1
USAGE_HUB_URL=""
USAGE_HUB_TOKEN=""
USAGE_HUB_PORT=""

usage() {
  cat <<'EOF'
Usage: bash scripts/pack-client.sh --name <machine-id> --host <user@ip-or-domain> [options]

Options:
  --name <id>                  Unique machine name (e.g. alice-mac, win-pc-01)
  --host <user@host>           Remote VPS SSH address (e.g. coder@example.invalid)
  --mode <single|docker-fleet> Deployment mode (default: single, or MODE from --config)
  --config <stack.env>         Optional server stack.env manifest to inherit ports/mode
  --base-port <port>           Base loopback Orca port (default: 16768)
  --nodes <count>              Node count (default: 1 in single mode, 4 in docker-fleet)
  --extra-ports "<p1 p2>"      Extra loopback ports (e.g. "18790" for UsageHub)
  --env-name <name>            Logical Orca env name for single mode (default: us-claude-1)
  --instance-prefix <prefix>   Container name prefix (e.g. dev; default: orca for legacy compatibility)
  --workspace-dir <path>       Container workspace path (default: /workspace when neutralized)
  --relay-dir <path>           Container relay mount path (default: /srv/relay)
  --neutral-names              Apply neutral container prefix/paths (dev, /workspace, /srv/relay)
  --remote-dir <path>          Remote fleet dir on VPS (default: /opt/orca-fleet)
  --known-hosts <file>         Copy pinned known_hosts from local file
  --host-key "<line>"          Provide an explicit known_hosts host key line
  --scan-host                  Single mode only. Verify the collected key separately.
  --existing-key <path>        Reuse an existing ed25519 private key instead of generating new
  --usage-hub-url <url>        Optional UsageHub URL (e.g. http://127.0.0.1:18790)
  --usage-hub-token <token>    Single mode only. Prefer out-of-band configuration.
  --out-dir <dir>              Output directory (default: ./bundles, gitignored)
  --zip                        Also generate .zip archive (default: enabled)
  --no-zip                     Skip .zip generation (only .tar.gz)
  -h, --help                   Show this help
EOF
}

# Pre-scan --config so explicit CLI flags override manifest defaults
ARGS=("$@")
idx=0
while [ "${idx}" -lt "${#ARGS[@]}" ]; do
  if [ "${ARGS[$idx]}" = "--config" ] && [ $((idx + 1)) -lt "${#ARGS[@]}" ]; then
    CONFIG_FILE="${ARGS[$((idx + 1))]}"
  fi
  idx=$((idx + 1))
done

if [ -n "${CONFIG_FILE}" ]; then
  if [ ! -f "${CONFIG_FILE}" ]; then
    echo "ERROR: config file not found: ${CONFIG_FILE}" >&2
    exit 1
  fi
  # shellcheck disable=SC1090
  . "${CONFIG_FILE}"
  [ -n "${FLEET_ROOT:-}" ] && REMOTE_DIR="${FLEET_ROOT}"
  if [ "${ENABLE_USAGE_HUB:-0}" = "1" ]; then
    USAGE_HUB_PORT="${USAGE_HUB_PORT:-18790}"
  fi
fi

CLI_MODE=""
CLI_BASE_PORT=""
CLI_NODE_COUNT=""
CLI_EXTRA_PORTS=""
CLI_INSTANCE_PREFIX=""
CLI_WORKSPACE_DIR=""
CLI_RELAY_MOUNT_DIR=""

while [ $# -gt 0 ]; do
  case "$1" in
    --name) MACHINE_NAME="${2:-}"; shift 2 ;;
    --host) REMOTE_HOST="${2:-}"; shift 2 ;;
    --mode) CLI_MODE="${2:-}"; shift 2 ;;
    --config) shift 2 ;;
    --base-port) CLI_BASE_PORT="${2:-}"; shift 2 ;;
    --nodes) CLI_NODE_COUNT="${2:-}"; shift 2 ;;
    --extra-ports) CLI_EXTRA_PORTS="${2:-}"; shift 2 ;;
    --env-name) SINGLE_ENV_NAME="${2:-}"; shift 2 ;;
    --instance-prefix) CLI_INSTANCE_PREFIX="${2:-}"; shift 2 ;;
    --workspace-dir) CLI_WORKSPACE_DIR="${2:-}"; shift 2 ;;
    --relay-dir) CLI_RELAY_MOUNT_DIR="${2:-}"; shift 2 ;;
    --neutral-names) NEUTRAL_NAMES=1; shift ;;
    --remote-dir) REMOTE_DIR="${2:-}"; shift 2 ;;
    --known-hosts) KNOWN_HOSTS_SRC="${2:-}"; shift 2 ;;
    --host-key) HOST_KEY_LINE="${2:-}"; shift 2 ;;
    --scan-host) SCAN_HOST=1; shift ;;
    --existing-key) EXISTING_KEY="${2:-}"; shift 2 ;;
    --usage-hub-url) USAGE_HUB_URL="${2:-}"; shift 2 ;;
    --usage-hub-token) USAGE_HUB_TOKEN="${2:-}"; shift 2 ;;
    --out-dir) OUT_DIR="${2:-}"; shift 2 ;;
    --zip) MAKE_ZIP=1; shift ;;
    --no-zip) MAKE_ZIP=0; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "ERROR: unknown option: $1" >&2; usage >&2; exit 1 ;;
  esac
done

MODE="${CLI_MODE:-${MODE:-single}}"
case "${MODE}" in
  single|docker-fleet) ;;
  *) echo "ERROR: --mode must be 'single' or 'docker-fleet' (got '${MODE}')" >&2; exit 1 ;;
esac

if [ "${NEUTRAL_NAMES}" -eq 1 ]; then
  [ -z "${CLI_INSTANCE_PREFIX}" ] && [ -z "${INSTANCE_PREFIX}" ] && INSTANCE_PREFIX="dev"
  [ -z "${CLI_WORKSPACE_DIR}" ] && [ -z "${CONTAINER_WORKSPACE_DIR}" ] && CONTAINER_WORKSPACE_DIR="/workspace"
  [ -z "${CLI_RELAY_MOUNT_DIR}" ] && [ -z "${RELAY_MOUNT_DIR}" ] && RELAY_MOUNT_DIR="/srv/relay"
fi
[ -n "${CLI_INSTANCE_PREFIX}" ] && INSTANCE_PREFIX="${CLI_INSTANCE_PREFIX}"
[ -n "${CLI_WORKSPACE_DIR}" ] && CONTAINER_WORKSPACE_DIR="${CLI_WORKSPACE_DIR}"
[ -n "${CLI_RELAY_MOUNT_DIR}" ] && RELAY_MOUNT_DIR="${CLI_RELAY_MOUNT_DIR}"
EFFECTIVE_PREFIX="${INSTANCE_PREFIX:-orca}"
EFFECTIVE_WS_DIR="${CONTAINER_WORKSPACE_DIR:-/workspace}"
EFFECTIVE_RELAY_MOUNT="${RELAY_MOUNT_DIR:-/srv/relay}"

if [ -z "${MACHINE_NAME}" ]; then
  MACHINE_NAME="client-$(date +%Y%m%d-%H%M%S)"
fi
if ! [[ "${MACHINE_NAME}" =~ ^[A-Za-z0-9._-]+$ ]]; then
  echo "ERROR: invalid --name '${MACHINE_NAME}' (allowed: A-Za-z0-9._-)" >&2
  exit 1
fi
if [ -z "${REMOTE_HOST}" ]; then
  echo "ERROR: --host is required (e.g. --host coder@example.invalid)" >&2
  exit 1
fi

if [ "${MODE}" = "single" ]; then
  BASE_PORT="${CLI_BASE_PORT:-${SINGLE_PORT:-${BASE_PORT:-16768}}}"
  NODE_COUNT="${CLI_NODE_COUNT:-1}"
else
  BASE_PORT="${CLI_BASE_PORT:-${BASE_PORT:-16768}}"
  NODE_COUNT="${CLI_NODE_COUNT:-${NODE_COUNT:-4}}"
fi

if [ -n "${CLI_EXTRA_PORTS}" ]; then
  EXTRA_PORTS="${CLI_EXTRA_PORTS}"
elif [ -n "${USAGE_HUB_PORT}" ]; then
  EXTRA_PORTS="${USAGE_HUB_PORT}"
fi

# Auto-include UsageHub port if --usage-hub-url points to loopback port
if [ -n "${USAGE_HUB_URL}" ] && [ -z "${USAGE_HUB_PORT}" ]; then
  USAGE_HUB_PORT="$(printf '%s' "${USAGE_HUB_URL}" | sed -nE 's|^https?://127\.0\.0\.1:([0-9]+).*|\1|p')"
  if [ -n "${USAGE_HUB_PORT}" ]; then
    case " ${EXTRA_PORTS} " in
      *" ${USAGE_HUB_PORT} "*) ;;
      *) EXTRA_PORTS="${EXTRA_PORTS:+${EXTRA_PORTS} }${USAGE_HUB_PORT}" ;;
    esac
  fi
fi

if ! [[ "$BASE_PORT" =~ ^[1-9][0-9]{0,4}$ && "$NODE_COUNT" =~ ^[1-9][0-9]?$ ]] ||
   [ "$NODE_COUNT" -gt 64 ] || [ "$((BASE_PORT + NODE_COUNT - 1))" -gt 65535 ] ||
   ! [[ "$EXTRA_PORTS" =~ ^[0-9[:space:]]*$ ]]; then
  echo "Invalid port range or node count" >&2
  exit 2
fi
if [ "$MODE" = "docker-fleet" ]; then
  if [ -n "$USAGE_HUB_TOKEN" ]; then
    echo "Managed device packages cannot include dashboard credentials." >&2
    exit 2
  fi
  if [ -n "$EXISTING_KEY" ] || [ "$SCAN_HOST" = 1 ] || { [ -z "$HOST_KEY_LINE" ] && [ -z "$KNOWN_HOSTS_SRC" ]; }; then
    echo "Managed fleets require a verified --known-hosts or --host-key and new device keys." >&2
    exit 2
  fi
  for v in "$EFFECTIVE_PREFIX" "$SINGLE_ENV_NAME" "$EFFECTIVE_WS_DIR" "$EFFECTIVE_RELAY_MOUNT" "$REMOTE_DIR"; do
    [[ "$v" =~ ^[a-zA-Z0-9/_.-]+$ ]] || { echo "Invalid bundle field" >&2; exit 2; }
  done
  [[ "$USAGE_HUB_PORT" =~ ^[0-9]*$ ]] || exit 2
fi

# Compute full port list
PORTS=()
i=0
while [ "${i}" -lt "${NODE_COUNT}" ]; do
  PORTS+=("$((BASE_PORT + i))")
  i=$((i + 1))
done
if [ -n "${EXTRA_PORTS}" ]; then
  for ep in ${EXTRA_PORTS}; do
    [[ "$ep" =~ ^[1-9][0-9]{0,4}$ ]] && [ "$ep" -le 65535 ] || { echo "Invalid extra port" >&2; exit 2; }
    case " ${PORTS[*]} " in *" $ep "*) continue ;; esac
    PORTS+=("${ep}")
  done
fi

BUNDLE_NAME="orca-client-${MACHINE_NAME}"
mkdir -p "${OUT_DIR}"
STAGE_DIR="$(mktemp -d)"
trap 'rm -rf "${STAGE_DIR}"' EXIT
BUNDLE_DIR="${STAGE_DIR}/${BUNDLE_NAME}"

mkdir -p \
  "${BUNDLE_DIR}/keys" \
  "${BUNDLE_DIR}/client/macos" \
  "${BUNDLE_DIR}/client/linux" \
  "${BUNDLE_DIR}/client/windows"
chmod 700 "${BUNDLE_DIR}/keys"

# 1. Dedicated per-machine ed25519 SSH keypair
KEY_PRIV="${BUNDLE_DIR}/keys/id_ed25519"
KEY_PUB="${BUNDLE_DIR}/keys/id_ed25519.pub"
if [ -n "${EXISTING_KEY}" ]; then
  [ -f "${EXISTING_KEY}" ] || { echo "ERROR: existing key not found: ${EXISTING_KEY}" >&2; exit 1; }
  cp "${EXISTING_KEY}" "${KEY_PRIV}"
  chmod 600 "${KEY_PRIV}"
  if [ -f "${EXISTING_KEY}.pub" ]; then
    cp "${EXISTING_KEY}.pub" "${KEY_PUB}"
  else
    ssh-keygen -y -f "${KEY_PRIV}" > "${KEY_PUB}"
  fi
else
  ssh-keygen -q -t ed25519 -N "" -C "orca-client-${MACHINE_NAME}" -f "${KEY_PRIV}"
  chmod 600 "${KEY_PRIV}"
fi
PUB_CONTENT="$(cat "${KEY_PUB}")"

# 2. Least-privilege server authorized_keys snippet (easy per-machine grant & instant revoke)
PERMIT_OPTS=""
for p in "${PORTS[@]}"; do
  PERMIT_OPTS="${PERMIT_OPTS:+${PERMIT_OPTS},}permitopen=\"127.0.0.1:${p}\""
done
if [ "$MODE" = "docker-fleet" ]; then
  HOST_ONLY="${REMOTE_HOST#*@}"
  [[ "$HOST_ONLY" =~ ^[a-zA-Z0-9][a-zA-Z0-9.-]*$ ]] || { echo "Invalid host" >&2; exit 2; }
  REMOTE_HOST="orcatunnel@$HOST_ONLY"
  ssh-keygen -q -t ed25519 -N "" -C "orca-ops-$MACHINE_NAME" -f "$BUNDLE_DIR/keys/ops"
  chmod 600 "$BUNDLE_DIR/keys/ops"
  printf '%s\n' '# Forwarding key for orcatunnel only. Require MaxSessions 0, local TCP only and PermitListen none.' > "$BUNDLE_DIR/server-authorized_keys.snippet"
  printf 'restrict,port-forwarding,command="/bin/false",%s %s\n' "$PERMIT_OPTS" "$PUB_CONTENT" >> "$BUNDLE_DIR/server-authorized_keys.snippet"
  # Operations keys are provisioned separately, per approved device and project list.
  printf '%s\n' "orcaops@$HOST_ONLY" > "$BUNDLE_DIR/ops-endpoint"
  printf '%s\n' "${PORTS[@]}" > "$BUNDLE_DIR/ops-ports"
else
  cat > "$BUNDLE_DIR/server-authorized_keys.snippet" <<EOF
# Single-mode deployment for $MACHINE_NAME. For a tunnel-only user require MaxSessions 0 and AllowTcpForwarding local.
restrict,port-forwarding,no-pty,command="/bin/false",$PERMIT_OPTS $PUB_CONTENT
# Single mode needs separate administrator provisioning for shell-based setup.
EOF
fi

# 3. known_hosts (pinned or template)
HOST_ONLY="${REMOTE_HOST#*@}"
KH_FILE="${BUNDLE_DIR}/known_hosts"
if [ -n "${KNOWN_HOSTS_SRC}" ]; then
  [ -f "${KNOWN_HOSTS_SRC}" ] || { echo "ERROR: known_hosts file not found: ${KNOWN_HOSTS_SRC}" >&2; exit 1; }
  cp "${KNOWN_HOSTS_SRC}" "${KH_FILE}"
elif [ -n "${HOST_KEY_LINE}" ]; then
  printf '%s\n' "${HOST_KEY_LINE}" > "${KH_FILE}"
elif [ "${SCAN_HOST}" -eq 1 ]; then
  if ssh-keyscan -H -T 10 "${HOST_ONLY}" > "${KH_FILE}" 2>/dev/null && [ -s "${KH_FILE}" ]; then
    :
  else
    cat > "${KH_FILE}" <<EOF
# TEMPLATE: ssh-keyscan failed during packing; install-bundle will retry automatically.
# Or manually populate with: ssh-keyscan -H ${HOST_ONLY} > known_hosts
EOF
  fi
else
  cat > "${KH_FILE}" <<EOF
# TEMPLATE: populate with server host key before connecting, or let install-bundle scan it:
#   ssh-keyscan -H ${HOST_ONLY} > known_hosts
EOF
fi
chmod 600 "${KH_FILE}"
if [ "$MODE" = "docker-fleet" ]; then
  ssh-keygen -F "$HOST_ONLY" -f "$KH_FILE" >/dev/null &&
  ssh-keygen -F "$HOST_ONLY" -f "$KH_FILE" | ssh-keygen -l -f - >/dev/null 2>&1 || {
    echo "The verified host key must match the bundle target." >&2
    exit 2
  }
fi

# 4. config.env (macOS / Linux / WSL2)
cat > "${BUNDLE_DIR}/config.env" <<EOF
# Generated by scripts/pack-client.sh for ${MACHINE_NAME}
ORCA_FLEET_MODE="${MODE}"
ORCA_FLEET_HOST="${REMOTE_HOST}"
ORCA_FLEET_SSH_KEY="\${HOME}/.config/orca-claude/id_ed25519"
ORCA_FLEET_KNOWN_HOSTS="\${HOME}/.config/orca-claude/known_hosts"
ORCA_FLEET_BASE_PORT=${BASE_PORT}
ORCA_FLEET_NODE_COUNT=${NODE_COUNT}
ORCA_FLEET_EXTRA_PORTS="${EXTRA_PORTS}"
ORCA_FLEET_REMOTE_DIR="${REMOTE_DIR}"
ORCA_SINGLE_ENV_NAME="${SINGLE_ENV_NAME}"
ORCA_USAGE_HUB_PORT="${USAGE_HUB_PORT}"
INSTANCE_PREFIX="${EFFECTIVE_PREFIX}"
CONTAINER_WORKSPACE_DIR="${EFFECTIVE_WS_DIR}"
RELAY_MOUNT_DIR="${EFFECTIVE_RELAY_MOUNT}"
ORCA_SSH_MUX=1
ORCA_SSH_PERSIST=600
ORCA_CLI_COMMAND="orca"
EOF
chmod 600 "${BUNDLE_DIR}/config.env"

# 5. config.ps1 (Native Windows PowerShell)
PORTS_PS=""
for p in "${PORTS[@]}"; do
  PORTS_PS="${PORTS_PS:+${PORTS_PS}, }${p}"
done
cat > "${BUNDLE_DIR}/config.ps1" <<EOF
# Generated by scripts/pack-client.sh for ${MACHINE_NAME}
\$script:OrcaFleetMode = "${MODE}"
\$script:OrcaFleetHost = "${REMOTE_HOST}"
\$script:OrcaFleetSshKey = Join-Path \$env:USERPROFILE ".config\orca-claude\id_ed25519"
\$script:OrcaFleetKnownHosts = Join-Path \$env:USERPROFILE ".config\orca-claude\known_hosts"
\$script:OrcaFleetRemoteDir = "${REMOTE_DIR}"
\$script:OrcaFleetPorts = @(${PORTS_PS})
\$script:OrcaSingleEnvName = "${SINGLE_ENV_NAME}"
\$script:OrcaInstancePrefix = "${EFFECTIVE_PREFIX}"
\$script:OrcaWorkspaceDir = "${EFFECTIVE_WS_DIR}"
\$script:OrcaRelayMountDir = "${EFFECTIVE_RELAY_MOUNT}"
\$script:OrcaUsageHubPort = "${USAGE_HUB_PORT}"
\$script:OrcaCliCommand = "orca"
EOF
chmod 600 "${BUNDLE_DIR}/config.ps1"

# 6. Optional UsageHub client config template
if [ "$MODE" = single ] && { [ -n "${USAGE_HUB_URL}" ] || [ -n "${USAGE_HUB_PORT}" ]; }; then
  HUB_URL_VAL="${USAGE_HUB_URL:-http://127.0.0.1:${USAGE_HUB_PORT:-18790}}"
  HUB_TOK_VAL="${USAGE_HUB_TOKEN:-REPLACE_WITH_INGEST_TOKEN}"
  cat > "${BUNDLE_DIR}/usage-hub.env" <<EOF
# Optional UsageHub cusage client template
USAGE_HUB_URL="${HUB_URL_VAL}"
USAGE_HUB_TOKEN="${HUB_TOK_VAL}"
USAGE_HUB_DEVICE="${MACHINE_NAME}"
USAGE_HUB_INSTALL_DAEMON=1
EOF
  chmod 600 "${BUNDLE_DIR}/usage-hub.env"
fi

# 7. Bundle client binaries & installers
for helper in fleet_client.py fleet_snapshot.py; do
  install -m 644 "$REPO_ROOT/client/$helper" "$BUNDLE_DIR/client/$helper"
done
install -m 755 "${REPO_ROOT}/client/orca-claude.sh" "${BUNDLE_DIR}/client/orca-claude.sh"
install -m 755 "${REPO_ROOT}/client/install-bundle.sh" "${BUNDLE_DIR}/install-bundle.sh"
install -m 755 "${REPO_ROOT}/client/macos/gen-tunnels.sh" "${BUNDLE_DIR}/client/macos/gen-tunnels.sh"
install -m 644 "${REPO_ROOT}/client/linux/orca-claude-tunnel@.service" "${BUNDLE_DIR}/client/linux/orca-claude-tunnel@.service"
install -m 644 "${REPO_ROOT}/client/windows/orca-claude.ps1" "${BUNDLE_DIR}/client/windows/orca-claude.ps1"
install -m 644 "${REPO_ROOT}/client/windows/orca-claude.cmd" "${BUNDLE_DIR}/client/windows/orca-claude.cmd"
install -m 644 "${REPO_ROOT}/client/windows/Start-Tunnels.ps1" "${BUNDLE_DIR}/client/windows/Start-Tunnels.ps1"
install -m 644 "${REPO_ROOT}/client/windows/Stop-Tunnels.ps1" "${BUNDLE_DIR}/client/windows/Stop-Tunnels.ps1"
install -m 644 "${REPO_ROOT}/client/windows/install-bundle.ps1" "${BUNDLE_DIR}/install-bundle.ps1"

# 8. Human-friendly 1-line delivery instructions
cat > "${BUNDLE_DIR}/INSTALL.txt" <<EOF
=== orca-claude Client Bundle (${BUNDLE_NAME} | mode=${MODE}) ===

[Step 0 — Operator on VPS]
  Provision the tunnel user from server-authorized_keys.snippet and enforce the SSH rules.
  For docker-fleet authorize the separate ops public key for this device only.
  Verify the pinned host key before installing. See docs/ISOLATION.md.

[Step 1 — Target Machine (1 command, zero interactive prompts)]
  macOS / Linux / WSL2:
    tar -xzf ${BUNDLE_NAME}.tar.gz && bash ${BUNDLE_NAME}/install-bundle.sh

  Native Windows PowerShell (after extracting ${BUNDLE_NAME}.zip):
    powershell -ExecutionPolicy Bypass -File .\\${BUNDLE_NAME}\\install-bundle.ps1

[Step 2 — Verify access]
  Follow docs/SIGNIN_CHECKLIST.md. Only the account owner signs in.
  For a single server, use the personal login flow in the checklist.
  For a managed fleet, an operator provisions ${EFFECTIVE_PREFIX}-claude-1 separately.
  Daily devices cannot sign into the host. Run orca-claude doctor --json after setup.
EOF

if [ "$MODE" = "docker-fleet" ]; then
  install -m 600 "$BUNDLE_DIR/keys/ops.pub" "$OUT_DIR/$BUNDLE_NAME.ops.pub"
fi

# 9. Pack .tar.gz (and optional .zip)
TAR_PATH="${OUT_DIR}/${BUNDLE_NAME}.tar.gz"
tar -C "${STAGE_DIR}" -czf "${TAR_PATH}" "${BUNDLE_NAME}"
chmod 600 "${TAR_PATH}"

ZIP_PATH=""
if [ "${MAKE_ZIP}" -eq 1 ]; then
  ZIP_PATH="${OUT_DIR}/${BUNDLE_NAME}.zip"
  rm -f "${ZIP_PATH}"
  if command -v python3 >/dev/null 2>&1; then
    python3 - "${STAGE_DIR}" "${BUNDLE_NAME}" "${ZIP_PATH}" <<'PY'
import os, pathlib, stat, sys, zipfile
stage = pathlib.Path(sys.argv[1])
name = sys.argv[2]
out_zip = pathlib.Path(sys.argv[3])
base = stage / name
with zipfile.ZipFile(out_zip, "w", compression=zipfile.ZIP_DEFLATED) as zf:
    for p in sorted(base.rglob("*")):
        rel = p.relative_to(stage).as_posix()
        if p.is_dir():
            continue
        zi = zipfile.ZipInfo(rel)
        st = p.stat()
        zi.external_attr = (stat.S_IMODE(st.st_mode) & 0xFFFF) << 16
        zf.writestr(zi, p.read_bytes())
PY
    chmod 600 "${ZIP_PATH}"
  elif command -v zip >/dev/null 2>&1; then
    ( cd "${STAGE_DIR}" && zip -qr "${ZIP_PATH}" "${BUNDLE_NAME}" )
    chmod 600 "${ZIP_PATH}"
  fi
fi

# Also save the authorized_keys snippet alongside archives for easy operator copy
SNIPPET_OUT="${OUT_DIR}/${BUNDLE_NAME}.authorized_keys.snippet"
cp "${BUNDLE_DIR}/server-authorized_keys.snippet" "${SNIPPET_OUT}"
chmod 600 "${SNIPPET_OUT}"

echo "=== PACK_CLIENT_OK ==="
echo "  Machine      : ${MACHINE_NAME}"
echo "  Mode         : ${MODE} (ports: ${PORTS[*]})"
echo "  Tarball      : ${TAR_PATH}"
[ -n "${ZIP_PATH}" ] && echo "  Zip (Win)    : ${ZIP_PATH}"
echo "  VPS AuthKey  : ${SNIPPET_OUT}"
echo ""
echo "Review the dedicated tunnel grant and provision the device separately."
echo ""
echo "--- One-line install on target machine ---"
echo "  macOS/Linux/WSL : tar -xzf ${BUNDLE_NAME}.tar.gz && bash ${BUNDLE_NAME}/install-bundle.sh"
if [ -n "${ZIP_PATH}" ]; then
  echo "  Windows (PS)    : powershell -ExecutionPolicy Bypass -File .\\${BUNDLE_NAME}\\install-bundle.ps1"
fi
