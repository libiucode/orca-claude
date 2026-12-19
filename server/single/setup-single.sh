#!/usr/bin/env bash
# setup-single.sh — Dockerless single-account initializer for Ubuntu / Debian VPS.
#
# Installs NO Docker and needs NO containers (~2C2G VPS ready in ~3 minutes):
#   1. Creates restricted non-root user (default: coder, zero NOPASSWD sudo).
#   2. Installs Node.js 22+, git, ripgrep, jq, official Claude Code CLI, and headless Orca Server.
#   3. Writes persistent systemd unit `orca-single.service` bound STRICTLY to 127.0.0.1:<port>,
#      enforcing DISABLE_AUTOUPDATER=1, Restart=always, and optional root-only 0600 proxy config
#      (never placing proxy credentials in process argv).
#   4. Optionally installs native pure-Node.js `orca-usage-hub-native.service` (~45 MiB RAM,
#      loopback 127.0.0.1:18790, zero Docker).
#   5. Optionally applies TCP BBR/fq and sshd low-latency tuning.
#
# Usage:
#   sudo bash server/single/setup-single.sh [--config server/stack.env] [--port 16768] \
#        [--user coder] [--enable-usage-hub] [--non-interactive] [--dry-run [--out-dir DIR]]
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SERVER_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
REPO_ROOT="$(cd "${SERVER_DIR}/.." && pwd)"

# Defaults (may be overridden by --config and CLI flags)
FLEET_ROOT="${FLEET_ROOT:-/opt/orca-fleet}"
SINGLE_USER="${SINGLE_USER:-coder}"
SINGLE_PORT="${SINGLE_PORT:-16768}"
SINGLE_ENV_NAME="${SINGLE_ENV_NAME:-us-claude-1}"
SINGLE_TZ="${SINGLE_TZ:-America/Los_Angeles}"
SINGLE_WORKSPACE_DIR="${SINGLE_WORKSPACE_DIR:-}"
INSTANCE_PREFIX="${INSTANCE_PREFIX:-dev}"
CONTAINER_WORKSPACE_DIR="${CONTAINER_WORKSPACE_DIR:-/workspace}"
RELAY_MOUNT_DIR="${RELAY_MOUNT_DIR:-/srv/relay}"
SINGLE_ORCA_TARBALL="${SINGLE_ORCA_TARBALL:-}"
SINGLE_ORCA_DOWNLOAD_URL="${SINGLE_ORCA_DOWNLOAD_URL:-}"
SINGLE_PROXY_URL="${SINGLE_PROXY_URL:-}"
SKIP_PREFLIGHT="${SKIP_PREFLIGHT:-0}"
NEUTRAL_NAMES=0
ENABLE_USAGE_HUB="${ENABLE_USAGE_HUB:-0}"
USAGE_HUB_PORT="${USAGE_HUB_PORT:-18790}"
USAGE_HUB_DIR="${USAGE_HUB_DIR:-/opt/orca-usage-hub}"
ENABLE_BBR="${ENABLE_BBR:-1}"
ENABLE_SSHD_TUNING="${ENABLE_SSHD_TUNING:-1}"
NON_INTERACTIVE="${NON_INTERACTIVE:-0}"
DRY_RUN=0
OUT_DIR=""
CONFIG_FILE=""

usage() {
  cat <<'EOF'
Usage: sudo bash server/single/setup-single.sh [options]

Options:
  --config <path>          Load declarative manifest (see server/stack.example.env)
  --fleet-root <dir>       Install root (default: /opt/orca-fleet)
  --user <name>            Restricted non-root run user (default: coder)
  --port <port>            Loopback Orca port (default: 16768, binds 127.0.0.1 only)
  --env-name <name>        Logical Orca environment name (default: us-claude-1)
  --tz <timezone>          Timezone (default: America/Los_Angeles)
  --orca-tarball <path>    Path to orca-server-linux-x64.tar.gz
  --orca-url <url>         Optional download URL for headless Orca Linux x64 tarball
  --proxy-url <url|->      Optional outbound proxy ('-' reads from stdin; written to 0600 file)
  --instance-prefix <pfx>  Logical instance prefix (default: dev)
  --workspace-dir <dir>    Workspace directory path (default: /home/<user>/workspaces or /workspace with --neutral-names)
  --relay-dir <dir>        Relay mount/symlink path (default: /srv/relay)
  --neutral-names          Use neutral naming defaults (prefix=dev, workspace=/workspace, env=dev-1)
  --skip-preflight         Skip mandatory DoH + egress split-routing preflight when proxy is set
  --enable-usage-hub       Install pure-Node.js orca-usage-hub-native.service (127.0.0.1:18790)
  --disable-usage-hub      Skip UsageHub installation
  --enable-bbr / --no-bbr  Toggle BBR/fq TCP tuning
  --enable-sshd-tuning / --no-sshd-tuning  Toggle sshd low-latency tuning
  --non-interactive        Never prompt; use flags/manifest defaults
  --dry-run                Validate inputs and render systemd units without modifying the host
  --out-dir <dir>          With --dry-run, write rendered systemd units/configs to <dir>
  -h, --help               Show this help
EOF
}

# Pre-scan for --config first so CLI flags override manifest values
ARGS=("$@")
i=0
while [ "${i}" -lt "${#ARGS[@]}" ]; do
  if [ "${ARGS[$i]}" = "--config" ] && [ $((i + 1)) -lt "${#ARGS[@]}" ]; then
    CONFIG_FILE="${ARGS[$((i + 1))]}"
  fi
  i=$((i + 1))
done

if [ -n "${CONFIG_FILE}" ]; then
  if [ ! -f "${CONFIG_FILE}" ]; then
    echo "ERROR: config manifest not found: ${CONFIG_FILE}" >&2
    exit 1
  fi
  # shellcheck disable=SC1090
  . "${CONFIG_FILE}"
fi

while [ $# -gt 0 ]; do
  case "$1" in
    --config) shift 2 ;;
    --mode) shift 2 ;; # accepted when forwarded from setup-server.sh
    --fleet-root) FLEET_ROOT="${2:-}"; shift 2 ;;
    --user) SINGLE_USER="${2:-}"; shift 2 ;;
    --port) SINGLE_PORT="${2:-}"; shift 2 ;;
    --env-name) SINGLE_ENV_NAME="${2:-}"; shift 2 ;;
    --tz) SINGLE_TZ="${2:-}"; shift 2 ;;
    --orca-tarball) SINGLE_ORCA_TARBALL="${2:-}"; shift 2 ;;
    --orca-url) SINGLE_ORCA_DOWNLOAD_URL="${2:-}"; shift 2 ;;
    --proxy-url) SINGLE_PROXY_URL="${2:-}"; shift 2 ;;
    --instance-prefix|--prefix) INSTANCE_PREFIX="${2:-}"; shift 2 ;;
    --workspace-dir) SINGLE_WORKSPACE_DIR="${2:-}"; CONTAINER_WORKSPACE_DIR="${2:-}"; shift 2 ;;
    --relay-dir) RELAY_MOUNT_DIR="${2:-}"; shift 2 ;;
    --neutral-names) NEUTRAL_NAMES=1; shift ;;
    --skip-preflight) SKIP_PREFLIGHT=1; shift ;;
    --enable-usage-hub) ENABLE_USAGE_HUB=1; shift ;;
    --disable-usage-hub) ENABLE_USAGE_HUB=0; shift ;;
    --usage-hub-port) USAGE_HUB_PORT="${2:-18790}"; shift 2 ;;
    --enable-bbr) ENABLE_BBR=1; shift ;;
    --no-bbr) ENABLE_BBR=0; shift ;;
    --enable-sshd-tuning) ENABLE_SSHD_TUNING=1; shift ;;
    --no-sshd-tuning) ENABLE_SSHD_TUNING=0; shift ;;
    --non-interactive) NON_INTERACTIVE=1; shift ;;
    --dry-run) DRY_RUN=1; shift ;;
    --out-dir) OUT_DIR="${2:-}"; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "ERROR: unknown option: $1" >&2; usage >&2; exit 1 ;;
  esac
done

if [ "${SINGLE_PROXY_URL}" = "-" ]; then
  if [ -t 0 ]; then
    printf 'Optional proxy URL (hidden, enter for direct): ' >&2
    IFS= read -rs SINGLE_PROXY_URL
    printf '\n' >&2
  else
    IFS= read -r SINGLE_PROXY_URL || true
  fi
fi

# Validate inputs strictly
if ! [[ "${SINGLE_USER}" =~ ^[a-z_][a-z0-9_-]*$ ]] || [ "${SINGLE_USER}" = "root" ]; then
  echo "ERROR: SINGLE_USER must be a valid non-root username (got '${SINGLE_USER}')" >&2
  exit 1
fi
if ! [[ "${SINGLE_PORT}" =~ ^[0-9]+$ ]] || [ "${SINGLE_PORT}" -lt 1024 ] || [ "${SINGLE_PORT}" -gt 65535 ]; then
  echo "ERROR: SINGLE_PORT must be 1024..65535 (got '${SINGLE_PORT}')" >&2
  exit 1
fi
if ! [[ "${USAGE_HUB_PORT}" =~ ^[0-9]+$ ]] || [ "${USAGE_HUB_PORT}" -lt 1024 ] || [ "${USAGE_HUB_PORT}" -gt 65535 ]; then
  echo "ERROR: USAGE_HUB_PORT must be 1024..65535 (got '${USAGE_HUB_PORT}')" >&2
  exit 1
fi
if [ "${NEUTRAL_NAMES}" -eq 1 ]; then
  INSTANCE_PREFIX="${INSTANCE_PREFIX:-dev}"
  [ "${SINGLE_ENV_NAME}" = "us-claude-1" ] && SINGLE_ENV_NAME="${INSTANCE_PREFIX}-1"
  [ -z "${SINGLE_WORKSPACE_DIR}" ] && SINGLE_WORKSPACE_DIR="${CONTAINER_WORKSPACE_DIR:-/workspace}"
fi
if [ -z "${SINGLE_WORKSPACE_DIR}" ]; then
  SINGLE_WORKSPACE_DIR="/home/${SINGLE_USER}/workspaces"
fi
if [ -z "${SINGLE_ORCA_TARBALL}" ]; then
  SINGLE_ORCA_TARBALL="${FLEET_ROOT}/cache/orca-server-linux-x64.tar.gz"
fi

say()  { printf '%s\n' "$*"; }
step() { printf '\n=== %s ===\n' "$*"; }
ask()  { local p="$1" d="${2:-}" v=""; read -r -p "${p}${d:+ [${d}]}: " v; printf '%s' "${v:-$d}"; }

render_orca_single_service() {
  cat <<EOF
[Unit]
Description=Orca Headless Server (Single-Account Dockerless Mode)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=${SINGLE_USER}
Group=${SINGLE_USER}
WorkingDirectory=${SINGLE_WORKSPACE_DIR}
Environment=HOME=/home/${SINGLE_USER}
Environment=USER=${SINGLE_USER}
Environment=TZ=${SINGLE_TZ}
Environment=PATH=/usr/local/bin:/home/${SINGLE_USER}/.local/bin:/usr/sbin:/usr/bin:/sbin:/bin
Environment=ORCA_USER_DATA_PATH=/home/${SINGLE_USER}/.orca-data
Environment=ORCA_DAEMON_MAX_HOST_TERMINALS=32
Environment=DISABLE_AUTOUPDATER=1
Environment=CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1
Environment=NODE_USE_ENV_PROXY=1
# Optional root-only 0600 proxy/env file read by systemd before dropping privileges (never in argv)
EnvironmentFile=-/etc/orca-single/proxy.env
ExecStart=/opt/orca-server/bin/orca-ide serve --bind 127.0.0.1 --port ${SINGLE_PORT} --pairing-address 127.0.0.1
Restart=always
RestartSec=3
NoNewPrivileges=true
UMask=0077

[Install]
WantedBy=multi-user.target
EOF
}

render_usage_hub_native_service() {
  local node_bin="${1:-/usr/bin/node}"
  cat <<EOF
[Unit]
Description=Orca UsageHub Dashboard (Native Node.js, Zero Docker, Loopback Only)
After=network-online.target

[Service]
Type=simple
User=${SINGLE_USER}
Group=${SINGLE_USER}
WorkingDirectory=${USAGE_HUB_DIR}
Environment=NODE_ENV=production
Environment=HOST=127.0.0.1
Environment=PORT=${USAGE_HUB_PORT}
Environment=DB_PATH=${USAGE_HUB_DIR}/data/usage-hub.db
Environment=FLEET_INSTANCES_DIR=${FLEET_ROOT}/instances
Environment=FLEET_STATE_DIR=${FLEET_ROOT}/state
EnvironmentFile=${USAGE_HUB_DIR}/.env
ExecStart=${node_bin} ${USAGE_HUB_DIR}/src/server.mjs
Restart=always
RestartSec=3
NoNewPrivileges=true
MemoryMax=256M

[Install]
WantedBy=multi-user.target
EOF
}

render_single_conf() {
  cat <<EOF
# Generated by server/single/setup-single.sh
ORCA_SINGLE_USER="${SINGLE_USER}"
ORCA_SINGLE_PORT=${SINGLE_PORT}
ORCA_SINGLE_ENV_NAME="${SINGLE_ENV_NAME}"
ORCA_SINGLE_SERVICE="orca-single.service"
ORCA_USAGE_HUB_SERVICE="orca-usage-hub-native.service"
ORCA_USAGE_HUB_PORT=${USAGE_HUB_PORT}
SINGLE_WORKSPACE_DIR="${SINGLE_WORKSPACE_DIR}"
INSTANCE_PREFIX="${INSTANCE_PREFIX}"
CONTAINER_WORKSPACE_DIR="${CONTAINER_WORKSPACE_DIR}"
RELAY_MOUNT_DIR="${RELAY_MOUNT_DIR}"
FLEET_ROOT="${FLEET_ROOT}"
EOF
}

if [ "${DRY_RUN}" -eq 1 ]; then
  step "DRY-RUN: Dockerless Single-Account Setup Plan"
  say "Mode             : single (zero Docker required)"
  say "Run user         : ${SINGLE_USER} (non-root, NO NOPASSWD sudo)"
  say "Listen address   : 127.0.0.1:${SINGLE_PORT} (loopback only)"
  say "Env name         : ${SINGLE_ENV_NAME}"
  say "Timezone         : ${SINGLE_TZ}"
  say "Workspace dir    : ${SINGLE_WORKSPACE_DIR}"
  say "Instance prefix  : ${INSTANCE_PREFIX} | Relay dir: ${RELAY_MOUNT_DIR}"
  say "Fleet root       : ${FLEET_ROOT}"
  say "Orca tarball     : ${SINGLE_ORCA_TARBALL}"
  say "Proxy configured : $([ -n "${SINGLE_PROXY_URL}" ] && echo "yes (written to root-only 0600 /etc/orca-single/proxy.env, off argv)" || echo "no (direct egress)")"
  say "Egress preflight : $([ -n "${SINGLE_PROXY_URL}" ] && ([ "${SKIP_PREFLIGHT}" = "1" ] && echo "skipped (--skip-preflight)" || echo "mandatory before start (Fail-Closed)") || echo "n/a (no proxy)")"
  say "UsageHub native  : $([ "${ENABLE_USAGE_HUB}" = "1" ] && echo "enabled (127.0.0.1:${USAGE_HUB_PORT}, pure Node.js)" || echo "disabled")"
  say "Tuning           : BBR=${ENABLE_BBR}, sshd=${ENABLE_SSHD_TUNING}"
  if [ -n "${OUT_DIR}" ]; then
    mkdir -p "${OUT_DIR}"
    render_orca_single_service > "${OUT_DIR}/orca-single.service"
    render_single_conf > "${OUT_DIR}/single.conf"
    if [ "${ENABLE_USAGE_HUB}" = "1" ]; then
      render_usage_hub_native_service "/usr/bin/node" > "${OUT_DIR}/orca-usage-hub-native.service"
    fi
    say "Rendered unit files into: ${OUT_DIR}"
  fi
  say "DRY_RUN_OK"
  exit 0
fi

# A personal host installation must never re-own existing managed state.
if [ -e "$FLEET_ROOT/isolation-v29" ] || [ -L "$FLEET_ROOT/isolation-v29" ] ||
   [ -e /opt/orca-fleet/isolation-v29 ] || [ -L /opt/orca-fleet/isolation-v29 ]; then
  echo "Existing managed workers. Refusing a single-mode host installation." >&2
  exit 2
fi

if [ "$(id -u)" -ne 0 ]; then
  echo "ERROR: please run as root (sudo bash server/setup-server.sh --mode single)" >&2
  exit 1
fi

step "1/7 Checking OS and installing base packages (Zero Docker)"
if [ -r /etc/os-release ]; then
  # shellcheck disable=SC1091
  . /etc/os-release
  case "${ID:-}" in
    ubuntu|debian) say "Detected OS: ${PRETTY_NAME:-${ID}}" ;;
    *) say "WARN: tested on Ubuntu/Debian; detected '${ID:-unknown}', proceeding with apt-get." ;;
  esac
fi

export DEBIAN_FRONTEND=noninteractive
apt-get update -y
apt-get install -y --no-install-recommends \
  ca-certificates curl git jq ripgrep openssh-client python3 tmux tzdata unzip openssl

NEED_NODE=1
if command -v node >/dev/null 2>&1; then
  NODE_MAJOR="$(node -v | sed -E 's/^v([0-9]+).*/\1/')"
  if [ "${NODE_MAJOR:-0}" -ge 22 ]; then
    NEED_NODE=0
    say "Node.js already >= 22: $(node -v)"
  fi
fi
if [ "${NEED_NODE}" -eq 1 ]; then
  say "Installing Node.js 22 LTS..."
  curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
  apt-get install -y --no-install-recommends nodejs
fi
NODE_BIN="$(command -v node)"
say "Node.js: $(node -v) (${NODE_BIN})"

step "2/7 Creating restricted non-root user '${SINGLE_USER}' (NO passwordless sudo)"
if ! id "${SINGLE_USER}" >/dev/null 2>&1; then
  if ! getent passwd 1001 >/dev/null 2>&1; then
    useradd -m -u 1001 -s /bin/bash "${SINGLE_USER}"
  else
    useradd -m -s /bin/bash "${SINGLE_USER}"
  fi
fi
# Enforce least privilege: remove any passwordless sudoers drop-in for SINGLE_USER
rm -f "/etc/sudoers.d/${SINGLE_USER}"

SINGLE_UID="$(id -u "${SINGLE_USER}")"
SINGLE_GID="$(id -g "${SINGLE_USER}")"
mkdir -p \
  "/home/${SINGLE_USER}/.orca-data" \
  "/home/${SINGLE_USER}/.claude" \
  "/home/${SINGLE_USER}/.local/bin" \
  "${SINGLE_WORKSPACE_DIR}" \
  "${FLEET_ROOT}/bin" \
  "${FLEET_ROOT}/tuning" \
  "${FLEET_ROOT}/cache" \
  "${FLEET_ROOT}/git-relay" \
  "${FLEET_ROOT}/state/locks" \
  "${FLEET_ROOT}/instances"

chown -R "${SINGLE_UID}:${SINGLE_GID}" \
  "/home/${SINGLE_USER}/.orca-data" \
  "/home/${SINGLE_USER}/.claude" \
  "/home/${SINGLE_USER}/.local" \
  "${SINGLE_WORKSPACE_DIR}" \
  "${FLEET_ROOT}/git-relay"

# Disable Claude background auto-updater, enable Node 22 env proxy, and enforce umask 077 across all shells
cat > /etc/profile.d/orca-env.sh <<EOF
umask 077
export DISABLE_AUTOUPDATER=1
export CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1
export NODE_USE_ENV_PROXY=1
export TZ="${SINGLE_TZ}"
export ORCA_USER_DATA_PATH="/home/${SINGLE_USER}/.orca-data"
EOF
chmod 644 /etc/profile.d/orca-env.sh
chmod 700 "/home/${SINGLE_USER}/.orca-data" "/home/${SINGLE_USER}/.claude"

if [ ! -f "/home/${SINGLE_USER}/.bashrc" ]; then
  touch "/home/${SINGLE_USER}/.bashrc"
fi
grep -q "DISABLE_AUTOUPDATER=1" "/home/${SINGLE_USER}/.bashrc" || cat >> "/home/${SINGLE_USER}/.bashrc" <<EOF
umask 077
export PATH="/usr/local/bin:\$HOME/.local/bin:\$PATH"
export ORCA_USER_DATA_PATH="/home/${SINGLE_USER}/.orca-data"
export DISABLE_AUTOUPDATER=1
export CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1
export NODE_USE_ENV_PROXY=1
EOF
chown "${SINGLE_UID}:${SINGLE_GID}" "/home/${SINGLE_USER}/.bashrc"

step "3/7 Installing official Claude Code CLI & headless Orca Server"
if ! command -v claude >/dev/null 2>&1; then
  TMP_CLAUDE_HOME="$(mktemp -d)"
  chown "${SINGLE_UID}:${SINGLE_GID}" "${TMP_CLAUDE_HOME}"
  runuser -u "${SINGLE_USER}" -- bash -lc "HOME='${TMP_CLAUDE_HOME}' curl -fsSL https://claude.ai/install.sh | HOME='${TMP_CLAUDE_HOME}' bash"
  CLAUDE_BIN="$(readlink -f "${TMP_CLAUDE_HOME}/.local/bin/claude")"
  mkdir -p /opt/claude-code
  cp -a "${CLAUDE_BIN}" /opt/claude-code/claude
  chmod 755 /opt/claude-code/claude
  ln -sf /opt/claude-code/claude /usr/local/bin/claude
  rm -rf "${TMP_CLAUDE_HOME}"
fi
say "Claude CLI: $(runuser -u "${SINGLE_USER}" -- env DISABLE_AUTOUPDATER=1 claude --version 2>/dev/null || echo installed)"

if [ ! -x /opt/orca-server/bin/orca-ide ]; then
  if [ ! -f "${SINGLE_ORCA_TARBALL}" ] && [ -n "${SINGLE_ORCA_DOWNLOAD_URL}" ]; then
    say "Downloading headless Orca Server from SINGLE_ORCA_DOWNLOAD_URL..."
    curl -fsSL "${SINGLE_ORCA_DOWNLOAD_URL}" -o "${SINGLE_ORCA_TARBALL}"
  fi
  if [ -f "${SINGLE_ORCA_TARBALL}" ]; then
    mkdir -p /opt/orca-server
    tar -xzf "${SINGLE_ORCA_TARBALL}" --strip-components=1 -C /opt/orca-server
    ln -sf /opt/orca-server/bin/orca-ide /usr/local/bin/orca-ide
    say "Orca Server installed: $(/opt/orca-server/bin/orca-ide --version 2>/dev/null || echo ok)"
  else
    say "WARN: headless Orca tarball not found at ${SINGLE_ORCA_TARBALL}."
    say "      Upload orca-server-linux-x64.tar.gz there, unpack to /opt/orca-server, and run:"
    say "        systemctl restart orca-single.service"
  fi
else
  ln -sf /opt/orca-server/bin/orca-ide /usr/local/bin/orca-ide
  say "Orca Server already present: $(/opt/orca-server/bin/orca-ide --version 2>/dev/null || echo ok)"
fi

step "4/7 Installing single-mode runtime helpers & root-only proxy config"
install -m 755 "${SCRIPT_DIR}/single-status.sh" "${FLEET_ROOT}/bin/single-status.sh"
install -m 755 "${SCRIPT_DIR}/single-run.sh" "${FLEET_ROOT}/bin/single-run.sh"
install -m 755 "${SCRIPT_DIR}/single-pair-code.sh" "${FLEET_ROOT}/bin/single-pair-code.sh"
if [ -f "${SERVER_DIR}/bin/egress-guard.py" ]; then
  install -m 755 "${SERVER_DIR}/bin/egress-guard.py" "${FLEET_ROOT}/bin/egress-guard.py"
fi
if [ -f "${SERVER_DIR}/bin/egress-guard.sh" ]; then
  install -m 755 "${SERVER_DIR}/bin/egress-guard.sh" "${FLEET_ROOT}/bin/egress-guard.sh"
fi
for f in "${SERVER_DIR}"/tuning/*.sh; do
  [ -f "$f" ] && install -m 755 "$f" "${FLEET_ROOT}/tuning/$(basename "$f")"
done

install -d -m 755 /etc/orca-single
render_single_conf > /etc/orca-single/single.conf
chmod 644 /etc/orca-single/single.conf

# Mandatory egress preflight when proxy is configured (Fail-Closed unless --skip-preflight)
if [ -n "${SINGLE_PROXY_URL}" ] && [ "${SKIP_PREFLIGHT}" != "1" ] && [ -f "${FLEET_ROOT}/bin/egress-guard.py" ]; then
  say "Running mandatory egress preflight (geo + DoH + SNI split-routing)..."
  if ! printf '%s\n' "${SINGLE_PROXY_URL}" | python3 "${FLEET_ROOT}/bin/egress-guard.py" --preflight --expected-tz "${SINGLE_TZ}" --proxy-url - --mask-ip; then
    echo "ERROR: egress preflight FAILED (Fail-Closed). Refusing to start orca-single.service." >&2
    echo "       Check proxy connectivity, DoH reachability, or pass --skip-preflight for offline drills." >&2
    exit 2
  fi
fi

# Root-only 0600 optional proxy config (never passed on argv)
if [ -n "${SINGLE_PROXY_URL}" ]; then
  ( umask 077
    cat > /etc/orca-single/proxy.env <<EOF
HTTP_PROXY=${SINGLE_PROXY_URL}
HTTPS_PROXY=${SINGLE_PROXY_URL}
ALL_PROXY=${SINGLE_PROXY_URL}
http_proxy=${SINGLE_PROXY_URL}
https_proxy=${SINGLE_PROXY_URL}
all_proxy=${SINGLE_PROXY_URL}
NO_PROXY=127.0.0.1,localhost,::1
no_proxy=127.0.0.1,localhost,::1
EOF
  )
  chmod 600 /etc/orca-single/proxy.env
  chown root:root /etc/orca-single/proxy.env
  say "Wrote root-only 0600 proxy config: /etc/orca-single/proxy.env"
else
  if [ ! -f /etc/orca-single/proxy.env ]; then
    ( umask 077
      cat > /etc/orca-single/proxy.env <<'EOF'
# Optional root-only 0600 proxy / env overrides for orca-single.service (never on argv).
# Example:
# HTTP_PROXY=http://127.0.0.1:7890
# HTTPS_PROXY=http://127.0.0.1:7890
# ALL_PROXY=http://127.0.0.1:7890
# NO_PROXY=127.0.0.1,localhost,::1
EOF
    )
    chmod 600 /etc/orca-single/proxy.env
    chown root:root /etc/orca-single/proxy.env
  fi
fi
unset SINGLE_PROXY_URL

step "5/7 Installing persistent systemd service: orca-single.service"
render_orca_single_service > /etc/systemd/system/orca-single.service
chmod 644 /etc/systemd/system/orca-single.service
systemctl daemon-reload
systemctl enable orca-single.service
if [ -x /opt/orca-server/bin/orca-ide ]; then
  systemctl restart orca-single.service
  sleep 2
  say "orca-single.service status: $(systemctl is-active orca-single.service || true)"
else
  say "NOTE: orca-single.service enabled; start it after installing /opt/orca-server/bin/orca-ide."
fi

step "6/7 Optional native Node.js UsageHub & host transport tuning"
if [ "${ENABLE_USAGE_HUB}" = "1" ] && [ -d "${REPO_ROOT}/usage-hub" ]; then
  mkdir -p "${USAGE_HUB_DIR}/data"
  cp -R "${REPO_ROOT}/usage-hub/package.json" \
        "${REPO_ROOT}/usage-hub/src" \
        "${REPO_ROOT}/usage-hub/plugin" \
        "${REPO_ROOT}/usage-hub/scripts" \
        "${USAGE_HUB_DIR}/"
  if [ ! -f "${USAGE_HUB_DIR}/.env" ]; then
    ( umask 077
      cat > "${USAGE_HUB_DIR}/.env" <<EOF
INGEST_TOKEN=$(openssl rand -hex 24)
DASHBOARD_TOKEN=$(openssl rand -hex 24)
SESSION_SECRET=$(openssl rand -hex 24)
QUOTA_REFRESH_SECRET=$(openssl rand -hex 24)
FLEET_EXPECTED_NODES=1
EOF
    )
    chmod 600 "${USAGE_HUB_DIR}/.env"
    chown root:root "${USAGE_HUB_DIR}/.env"
    say "Generated UsageHub secrets at ${USAGE_HUB_DIR}/.env (0600)"
  fi
  chown -R "${SINGLE_UID}:${SINGLE_GID}" "${USAGE_HUB_DIR}/data"
  render_usage_hub_native_service "${NODE_BIN}" > /etc/systemd/system/orca-usage-hub-native.service
  chmod 644 /etc/systemd/system/orca-usage-hub-native.service
  systemctl daemon-reload
  systemctl enable --now orca-usage-hub-native.service
  say "orca-usage-hub-native.service active on 127.0.0.1:${USAGE_HUB_PORT} (Zero Docker)"
else
  say "UsageHub native service skipped (enable with --enable-usage-hub or ENABLE_USAGE_HUB=1)."
fi

if [ "${NON_INTERACTIVE}" = "1" ] || [ ! -t 0 ]; then
  if [ "${ENABLE_BBR}" = "1" ]; then
    "${FLEET_ROOT}/tuning/sysctl-bbr-tuning.sh" apply || say "WARN: BBR tuning skipped."
  fi
  if [ "${ENABLE_SSHD_TUNING}" = "1" ]; then
    "${FLEET_ROOT}/tuning/sshd-latency-tuning.sh" apply --no-motd || say "WARN: sshd tuning skipped."
  fi
else
  DO_BBR="$(ask "Apply TCP BBR/fq low-latency tuning? (Y/n)" "y")"
  if [[ ! "${DO_BBR}" =~ ^[Nn]$ ]]; then
    "${FLEET_ROOT}/tuning/sysctl-bbr-tuning.sh" apply || say "WARN: BBR tuning skipped."
  fi
  DO_SSHD="$(ask "Apply sshd low-latency tuning (sshd -t verified)? (Y/n)" "y")"
  if [[ ! "${DO_SSHD}" =~ ^[Nn]$ ]]; then
    "${FLEET_ROOT}/tuning/sshd-latency-tuning.sh" apply --no-motd || say "WARN: sshd tuning skipped."
  fi
fi

step "7/7 Single-Account Setup Complete"
PAIR_CODE="$("${FLEET_ROOT}/bin/single-pair-code.sh" 2>/dev/null || true)"
cat <<EOF
Dockerless single-account server is ready!

  Service        : orca-single.service (127.0.0.1:${SINGLE_PORT}, loopback ONLY)
  Run User       : ${SINGLE_USER} (non-root, no passwordless sudo)
  Pairing Code   : ${PAIR_CODE:-"(run: ${FLEET_ROOT}/bin/single-pair-code.sh once orca-server is installed)"}
  UsageHub       : $([ "${ENABLE_USAGE_HUB}" = "1" ] && echo "127.0.0.1:${USAGE_HUB_PORT} (orca-usage-hub-native.service)" || echo "disabled")

Next steps:
  1. [Required — End-User Self-Login] Log in to YOUR OWN Claude account once on this VPS:
       su - ${SINGLE_USER} -c 'claude auth login'
     (Or configure your own ANTHROPIC_API_KEY inside /etc/orca-single/proxy.env.)

  2. Generate a turnkey one-line client bundle for a Mac / Linux / Windows machine:
       bash scripts/pack-client.sh --name my-laptop --host root@<VPS_IP> --mode single --base-port ${SINGLE_PORT} --scan-host

  3. Verify host status anytime:
       ${FLEET_ROOT}/bin/single-status.sh
EOF
