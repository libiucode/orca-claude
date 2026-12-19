#!/usr/bin/env bash
# install-bundle.sh — Non-interactive one-line bundle installer for macOS / Linux / WSL2.
#
# Automatically performs:
#   1. Installs dedicated SSH private key & pins known_hosts (strict chmod 600 / dir 700).
#   2. Writes ~/.config/orca-claude/config.env (chmod 600) & installs `orca-claude` CLI to PATH.
#   3. Creates & starts boot/login persistent SSH loopback tunnels (LaunchAgent / systemd --user / WSL2).
#   4. Auto-pairs remote Orca environment(s) if local `orca` CLI is present (friendly skip if absent).
#   5. Installs `cusage` if bundle enables UsageHub with a configured token.
#   6. Runs `orca-claude doctor` and prints the green/red acceptance report.
#
# Compatible with macOS stock bash 3.2, Linux bash, and WSL2 bash.
set -euo pipefail
umask 077

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BUNDLE_DIR=""
MODE_OVERRIDE=""
CONFIG_DIR="${XDG_CONFIG_HOME:-${HOME}/.config}/orca-claude"
BIN_DIR="${HOME}/.local/bin"
SKIP_TUNNELS=0
SKIP_PAIR=0
SKIP_DOCTOR=0
SKIP_CUSAGE=0
NO_PATH_EDIT=0
DRY_RUN=0

usage() {
  cat <<'EOF'
Usage: bash install-bundle.sh [options]

Options:
  --bundle-dir <dir>           Directory of extracted bundle (default: auto-detected next to script)
  --mode <single|docker-fleet> Override ORCA_FLEET_MODE from bundle config
  --config-dir <dir>           Target config directory (default: ~/.config/orca-claude)
  --bin-dir <dir>              Target CLI binary directory (default: ~/.local/bin)
  --skip-tunnels               Skip creating/starting background SSH tunnels
  --skip-pair                  Skip auto-pairing local Orca CLI
  --skip-cusage                Skip optional UsageHub cusage install
  --skip-doctor                Skip running `orca-claude doctor` at the end
  --no-path-edit               Do not modify shell rc (~/.zshrc / ~/.bashrc)
  --dry-run                    Print planned actions without writing files
  -h, --help                   Show this help
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    --bundle-dir) BUNDLE_DIR="${2:-}"; shift 2 ;;
    --mode) MODE_OVERRIDE="${2:-}"; shift 2 ;;
    --config-dir) CONFIG_DIR="${2:-}"; shift 2 ;;
    --bin-dir) BIN_DIR="${2:-}"; shift 2 ;;
    --skip-tunnels) SKIP_TUNNELS=1; shift ;;
    --skip-pair) SKIP_PAIR=1; shift ;;
    --skip-cusage) SKIP_CUSAGE=1; shift ;;
    --skip-doctor) SKIP_DOCTOR=1; shift ;;
    --no-path-edit) NO_PATH_EDIT=1; shift ;;
    --dry-run) DRY_RUN=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "ERROR: unknown option: $1" >&2; usage >&2; exit 1 ;;
  esac
done

if [ -z "${BUNDLE_DIR}" ]; then
  if [ -f "${SCRIPT_DIR}/config.env" ]; then
    BUNDLE_DIR="${SCRIPT_DIR}"
  elif [ -f "${SCRIPT_DIR}/../config.env" ]; then
    BUNDLE_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
  else
    echo "ERROR: could not locate bundle config.env (pass --bundle-dir <dir>)" >&2
    exit 1
  fi
fi

[ -f "${BUNDLE_DIR}/config.env" ] || { echo "ERROR: missing ${BUNDLE_DIR}/config.env" >&2; exit 1; }
[ -f "${BUNDLE_DIR}/keys/id_ed25519" ] || { echo "ERROR: missing ${BUNDLE_DIR}/keys/id_ed25519" >&2; exit 1; }

# Load bundle defaults
ORCA_FLEET_MODE="single"
ORCA_FLEET_HOST=""
ORCA_FLEET_BASE_PORT=16768
ORCA_FLEET_NODE_COUNT=1
ORCA_FLEET_EXTRA_PORTS=""
ORCA_FLEET_REMOTE_DIR="/opt/orca-fleet"
ORCA_SINGLE_ENV_NAME="us-claude-1"
ORCA_USAGE_HUB_PORT=""
ORCA_SSH_MUX=1
ORCA_SSH_PERSIST=600
ORCA_CLI_COMMAND="orca"

# shellcheck disable=SC1090
. "${BUNDLE_DIR}/config.env"

case "$ORCA_FLEET_MODE" in single|docker-fleet) ;; *) echo "Unknown bundle mode" >&2; exit 2 ;; esac
if [ -n "$MODE_OVERRIDE" ] && [ "$MODE_OVERRIDE" != "$ORCA_FLEET_MODE" ]; then
  echo "Bundle mode mismatch" >&2
  exit 2
fi
[ -n "$ORCA_FLEET_HOST" ] || { echo "Missing host" >&2; exit 2; }
if [ "$ORCA_FLEET_MODE" = "docker-fleet" ]; then
  target="${ORCA_FLEET_HOST#*@}"
  [[ "$ORCA_FLEET_HOST" =~ ^orcatunnel@[a-zA-Z0-9][a-zA-Z0-9.-]*$ ]] &&
  [ "$(cat "$BUNDLE_DIR/ops-endpoint")" = "orcaops@$target" ] &&
  [ -s "$BUNDLE_DIR/keys/ops" ] && [ -s "$BUNDLE_DIR/ops-ports" ] &&
  ! cmp -s "$BUNDLE_DIR/keys/id_ed25519" "$BUNDLE_DIR/keys/ops" &&
  ssh-keygen -F "$target" -f "$BUNDLE_DIR/known_hosts" >/dev/null &&
  ssh-keygen -F "$target" -f "$BUNDLE_DIR/known_hosts" | ssh-keygen -l -f - >/dev/null 2>&1 &&
  python3 -I -c 'import sys; assert sys.version_info >= (3,9)' || {
    echo "Invalid device bundle, missing verified host key or Python 3.9+." >&2
    exit 2
  }
fi

# Locate client scripts (from inside bundle or repo tree)
CLI_SRC="${BUNDLE_DIR}/client/orca-claude.sh"
[ -f "${CLI_SRC}" ] || CLI_SRC="${SCRIPT_DIR}/orca-claude.sh"
[ -f "${CLI_SRC}" ] || { echo "ERROR: cannot find orca-claude.sh in bundle or ${SCRIPT_DIR}" >&2; exit 1; }

GEN_TUNNELS_SRC="${BUNDLE_DIR}/client/macos/gen-tunnels.sh"
[ -f "${GEN_TUNNELS_SRC}" ] || GEN_TUNNELS_SRC="${SCRIPT_DIR}/macos/gen-tunnels.sh"

SYSTEMD_UNIT_SRC="${BUNDLE_DIR}/client/linux/orca-claude-tunnel@.service"
[ -f "${SYSTEMD_UNIT_SRC}" ] || SYSTEMD_UNIT_SRC="${SCRIPT_DIR}/linux/orca-claude-tunnel@.service"

CONFIG_FILE="${CONFIG_DIR}/config.env"
KEY_DST="${CONFIG_DIR}/id_ed25519"
KNOWN_HOSTS_DST="${CONFIG_DIR}/known_hosts"

if [ "${DRY_RUN}" -eq 1 ]; then
  echo "=== DRY-RUN: install-bundle.sh ==="
  echo "  Bundle dir  : ${BUNDLE_DIR}"
  echo "  Mode        : ${ORCA_FLEET_MODE}"
  echo "  Host        : ${ORCA_FLEET_HOST}"
  echo "  Ports       : base=${ORCA_FLEET_BASE_PORT}, count=${ORCA_FLEET_NODE_COUNT}, extra=${ORCA_FLEET_EXTRA_PORTS:-none}"
  echo "  Config dir  : ${CONFIG_DIR}"
  echo "  CLI target  : ${BIN_DIR}/orca-claude"
  echo "DRY_RUN_OK"
  exit 0
fi

echo "=== orca-claude 一键接入安装 (mode=${ORCA_FLEET_MODE}) ==="

# 1. Install private key + known_hosts with strict 600 permissions
echo "[1/6] 安装 SSH 私钥与服务器指纹并锁定权限 (chmod 600)..."
mkdir -p "${CONFIG_DIR}/logs" "${BIN_DIR}"
chmod 700 "${CONFIG_DIR}"

cp "${BUNDLE_DIR}/keys/id_ed25519" "${KEY_DST}"
chmod 600 "${KEY_DST}"
if [ -f "${BUNDLE_DIR}/keys/id_ed25519.pub" ]; then
  cp "${BUNDLE_DIR}/keys/id_ed25519.pub" "${KEY_DST}.pub"
  chmod 644 "${KEY_DST}.pub"
fi

if [ -f "${BUNDLE_DIR}/known_hosts" ] && grep -qvE '^[[:space:]]*(#|$)' "${BUNDLE_DIR}/known_hosts"; then
  cp "${BUNDLE_DIR}/known_hosts" "${KNOWN_HOSTS_DST}"
  chmod 600 "${KNOWN_HOSTS_DST}"
else
  HOST_ONLY="${ORCA_FLEET_HOST#*@}"
  if [ "${SKIP_TUNNELS}" -eq 0 ] && command -v ssh-keyscan >/dev/null 2>&1; then
    echo "  正在扫描并固定服务器指纹 (${HOST_ONLY})..."
    ssh-keyscan -H -T 10 "${HOST_ONLY}" > "${KNOWN_HOSTS_DST}" 2>/dev/null || : > "${KNOWN_HOSTS_DST}"
  else
    cp "${BUNDLE_DIR}/known_hosts" "${KNOWN_HOSTS_DST}" 2>/dev/null || : > "${KNOWN_HOSTS_DST}"
  fi
  chmod 600 "${KNOWN_HOSTS_DST}"
fi

if [ "$ORCA_FLEET_MODE" = "docker-fleet" ]; then
  [ -s "$BUNDLE_DIR/keys/ops" ] || { echo "Missing isolated operations key" >&2; exit 2; }
  install -m 600 "$BUNDLE_DIR/keys/ops" "$CONFIG_DIR/ops"
  python3 -I - "$BUNDLE_DIR" "$CONFIG_DIR" <<'PY'
import json,sys,os,pathlib,tempfile
bundle,target=map(pathlib.Path,sys.argv[1:])
cfg=dict(endpoint=(bundle/"ops-endpoint").read_text().strip(),key=str(target/"ops"),
         known_hosts=str(target/"known_hosts"),ports=[int(x) for x in (bundle/"ops-ports").read_text().split()])
with tempfile.NamedTemporaryFile(dir=target,mode="w",delete=False) as f:
    json.dump(cfg,f)
os.replace(f.name,target/"isolated.json")
PY
  SKIP_PAIR=1
  SKIP_CUSAGE=1
fi

# 2. Write config.env & install orca-claude CLI
echo "[2/6] 写入配置 (${CONFIG_FILE}) 并安装 orca-claude CLI..."
cat > "${CONFIG_FILE}" <<EOF
# Installed by install-bundle.sh
ORCA_FLEET_MODE="${ORCA_FLEET_MODE}"
ORCA_FLEET_HOST="${ORCA_FLEET_HOST}"
ORCA_FLEET_SSH_KEY="${KEY_DST}"
ORCA_FLEET_KNOWN_HOSTS="${KNOWN_HOSTS_DST}"
ORCA_FLEET_BASE_PORT=${ORCA_FLEET_BASE_PORT}
ORCA_FLEET_NODE_COUNT=${ORCA_FLEET_NODE_COUNT}
ORCA_FLEET_EXTRA_PORTS="${ORCA_FLEET_EXTRA_PORTS}"
ORCA_FLEET_REMOTE_DIR="${ORCA_FLEET_REMOTE_DIR}"
ORCA_SINGLE_ENV_NAME="${ORCA_SINGLE_ENV_NAME}"
ORCA_USAGE_HUB_PORT="${ORCA_USAGE_HUB_PORT}"
ORCA_SSH_MUX=${ORCA_SSH_MUX}
ORCA_SSH_PERSIST=${ORCA_SSH_PERSIST}
ORCA_CLI_COMMAND="${ORCA_CLI_COMMAND}"
EOF
chmod 600 "${CONFIG_FILE}"

install -m 755 "${CLI_SRC}" "${BIN_DIR}/orca-claude"
install -d -m 700 "$CONFIG_DIR/lib"
for f in fleet_client.py fleet_snapshot.py; do
  install -m 600 "$(dirname "$CLI_SRC")"/"$f" "$CONFIG_DIR/lib/$f"
done

if [ "${NO_PATH_EDIT}" -eq 0 ] && [[ ":${PATH}:" != *":${BIN_DIR}:"* ]]; then
  SHELL_RC="${HOME}/.bashrc"
  if [ "$(uname -s)" = "Darwin" ] && [ -f "${HOME}/.zshrc" -o "${SHELL:-}" = "/bin/zsh" ]; then
    SHELL_RC="${HOME}/.zshrc"
  fi
  grep -q '\.local/bin' "${SHELL_RC}" 2>/dev/null || echo 'export PATH="${HOME}/.local/bin:${PATH}"' >> "${SHELL_RC}"
  echo "  已将 ${BIN_DIR} 加入 ${SHELL_RC}"
fi
export PATH="${BIN_DIR}:${PATH}"

# 3. Create & start persistent boot/login SSH tunnels
if [ "${SKIP_TUNNELS}" -eq 1 ]; then
  echo "[3/6] 已跳过隧道启动 (--skip-tunnels)"
else
  echo "[3/6] 配置并启动持久化独立 SSH 隧道..."
  OS_NAME="$(uname -s)"
  if [ "${OS_NAME}" = "Darwin" ]; then
    if [ -f "${GEN_TUNNELS_SRC}" ]; then
      TMP_PLISTS="$(mktemp -d)"
      ORCA_CLAUDE_CONFIG="${CONFIG_FILE}" bash "${GEN_TUNNELS_SRC}" --mode split --out "${TMP_PLISTS}" --install || \
        echo "  WARN: LaunchAgent 隧道安装出现警告，请查看 ${CONFIG_DIR}/logs/"
      rm -rf "${TMP_PLISTS}"
    else
      echo "  WARN: 缺少 gen-tunnels.sh，请手动配置 macOS 隧道。"
    fi
  else
    # Linux / WSL2
    PORTS=()
    i=0
    while [ "${i}" -lt "${ORCA_FLEET_NODE_COUNT}" ]; do
      PORTS+=("$((ORCA_FLEET_BASE_PORT + i))")
      i=$((i + 1))
    done
    if [ -n "${ORCA_FLEET_EXTRA_PORTS}" ]; then
      for ep in ${ORCA_FLEET_EXTRA_PORTS}; do PORTS+=("${ep}"); done
    fi

    if command -v systemctl >/dev/null 2>&1 && systemctl --user status >/dev/null 2>&1 && [ -f "${SYSTEMD_UNIT_SRC}" ]; then
      SYSTEMD_USER_DIR="${XDG_CONFIG_HOME:-${HOME}/.config}/systemd/user"
      mkdir -p "${SYSTEMD_USER_DIR}"
      install -m 644 "${SYSTEMD_UNIT_SRC}" "${SYSTEMD_USER_DIR}/orca-claude-tunnel@.service"
      systemctl --user daemon-reload
      for p in "${PORTS[@]}"; do
        systemctl --user enable --now "orca-claude-tunnel@${p}.service" || true
      done
      echo "  已启用 systemd --user 独立隧道: ${PORTS[*]}"
    else
      # Lightweight WSL2 / non-systemd background supervisor
      cat > "${BIN_DIR}/orca-claude-tunnels" <<'TUN_EOF'
#!/usr/bin/env bash
set -euo pipefail
CONFIG_DIR="${XDG_CONFIG_HOME:-${HOME}/.config}/orca-claude"
CONFIG_FILE="${ORCA_CLAUDE_CONFIG:-${CONFIG_DIR}/config.env}"
[ -f "${CONFIG_FILE}" ] || { echo "Missing ${CONFIG_FILE}" >&2; exit 1; }
. "${CONFIG_FILE}"
PID_DIR="${CONFIG_DIR}/pids"
LOG_DIR="${CONFIG_DIR}/logs"
mkdir -p "${PID_DIR}" "${LOG_DIR}"
ports() {
  if [ -n "${ORCA_FLEET_PORTS:-}" ]; then echo "${ORCA_FLEET_PORTS}"; return; fi
  local base="${ORCA_FLEET_BASE_PORT:-16768}" cnt="${ORCA_FLEET_NODE_COUNT:-1}" i=0 out=""
  while [ "${i}" -lt "${cnt}" ]; do out="${out:+${out} }$((base + i))"; i=$((i + 1)); done
  [ -n "${ORCA_FLEET_EXTRA_PORTS:-}" ] && out="${out:+${out} }${ORCA_FLEET_EXTRA_PORTS}"
  echo "${out}"
}
start_one() {
  local p="$1" pf="${PID_DIR}/tunnel-${p}.pid"
  [ -f "${pf}" ] && kill -0 "$(cat "${pf}")" 2>/dev/null && return 0
  (
    while true; do
      ssh -N -T -F none -o IdentitiesOnly=yes -o ForwardAgent=no -o BatchMode=yes -o ExitOnForwardFailure=yes -o ConnectTimeout=10 \
        -o ServerAliveInterval=10 -o ServerAliveCountMax=3 -o TCPKeepAlive=no \
        -o "IPQoS=af21 af21" -o Compression=no -o ControlMaster=no -o ControlPath=none \
        -o StrictHostKeyChecking=yes -o "UserKnownHostsFile=${ORCA_FLEET_KNOWN_HOSTS}" \
        -i "${ORCA_FLEET_SSH_KEY}" -L "127.0.0.1:${p}:127.0.0.1:${p}" \
        "${ORCA_FLEET_HOST}" >> "${LOG_DIR}/tunnel-${p}.log" 2>&1 || true
      sleep 3
    done
  ) </dev/null >/dev/null 2>&1 &
  echo $! > "${pf}"
}
case "${1:-status}" in
  start) for p in $(ports); do start_one "${p}"; done; sleep 2 ;;
  stop)
    for pf in "${PID_DIR}"/tunnel-*.pid; do
      [ -f "${pf}" ] || continue
      pid="$(cat "${pf}")"; pkill -P "${pid}" 2>/dev/null || true; kill "${pid}" 2>/dev/null || true; rm -f "${pf}"
    done ;;
  status)
    for p in $(ports); do
      st="DOWN"; ss -tln 2>/dev/null | grep -qE "127\.0\.0\.1:${p}\b" && st="LISTEN"
      printf '  127.0.0.1:%-5s  %s\n' "${p}" "${st}"
    done ;;
esac
TUN_EOF
      chmod 755 "${BIN_DIR}/orca-claude-tunnels"
      ORCA_CLAUDE_CONFIG="${CONFIG_FILE}" "${BIN_DIR}/orca-claude-tunnels" start || true
      if [ "${NO_PATH_EDIT}" -eq 0 ]; then
        grep -q "orca-claude-tunnels start" "${HOME}/.bashrc" 2>/dev/null || \
          echo '[ -x "${HOME}/.local/bin/orca-claude-tunnels" ] && "${HOME}/.local/bin/orca-claude-tunnels" start >/dev/null 2>&1' >> "${HOME}/.bashrc"
      fi
      echo "  已启动后台独立隧道: ${PORTS[*]}"
    fi
  fi
fi

# 4. Auto-pair local Orca CLI if installed
if [ "${SKIP_PAIR}" -eq 1 ]; then
  echo "[4/6] 已跳过自动配对 (--skip-pair)"
elif command -v "${ORCA_CLI_COMMAND}" >/dev/null 2>&1; then
  echo "[4/6] 检测到本地 ${ORCA_CLI_COMMAND} CLI，正在自动配对远程环境..."
  if [ "${ORCA_FLEET_MODE}" = "single" ]; then
    ORCA_CLAUDE_CONFIG="${CONFIG_FILE}" "${BIN_DIR}/orca-claude" pair "${ORCA_SINGLE_ENV_NAME}" || \
      echo "  WARN: 单节点自动配对未完成，稍后可手动运行: orca-claude pair ${ORCA_SINGLE_ENV_NAME}"
  else
    i=1
    while [ "${i}" -le "${ORCA_FLEET_NODE_COUNT}" ]; do
      ORCA_CLAUDE_CONFIG="${CONFIG_FILE}" "${BIN_DIR}/orca-claude" pair "claude-${i}" || \
        echo "  WARN: claude-${i} 自动配对跳过，稍后可运行: orca-claude pair claude-${i}"
      i=$((i + 1))
    done
  fi
else
  echo "[4/6] 未检测到本地 ${ORCA_CLI_COMMAND} CLI，已友好跳过配对（安装 Orca 桌面端后运行: orca-claude pair）"
fi

# 5. Optional UsageHub cusage install
if [ "${SKIP_CUSAGE}" -eq 1 ]; then
  echo "[5/6] 已跳过 UsageHub cusage 安装 (--skip-cusage)"
elif [ -f "${BUNDLE_DIR}/usage-hub.env" ]; then
  USAGE_HUB_URL=""
  USAGE_HUB_TOKEN=""
  USAGE_HUB_DEVICE=""
  USAGE_HUB_INSTALL_DAEMON=1
  # shellcheck disable=SC1090
  . "${BUNDLE_DIR}/usage-hub.env"
  if [ -n "${USAGE_HUB_URL}" ] && [ -n "${USAGE_HUB_TOKEN}" ] && [ "${USAGE_HUB_TOKEN}" != "REPLACE_WITH_INGEST_TOKEN" ]; then
    echo "[5/6] 检测到 UsageHub 配置，正在安装 cusage 客户端..."
    DAEMON_FLAG=""
    [ "${USAGE_HUB_INSTALL_DAEMON}" = "1" ] && DAEMON_FLAG="--install-daemon"
    if command -v curl >/dev/null 2>&1 && command -v node >/dev/null 2>&1; then
      curl -fsSL "${USAGE_HUB_URL%/}/install.sh" | bash -s -- \
        --url "${USAGE_HUB_URL}" \
        --token "${USAGE_HUB_TOKEN}" \
        --device "${USAGE_HUB_DEVICE:-$(hostname -s 2>/dev/null || hostname)}" \
        ${DAEMON_FLAG} || echo "  WARN: cusage 自动安装未完成（请确认 18790 隧道就绪后重跑）"
    else
      echo "  WARN: 缺少 curl 或 node，已跳过 cusage 自动安装。"
    fi
  else
    echo "[5/6] UsageHub 模板未填写有效 Token，跳过 cusage 安装。"
  fi
else
  echo "[5/6] 未启用 UsageHub，跳过 cusage 安装。"
fi

# 6. Run orca-claude doctor acceptance report
if [ "${SKIP_DOCTOR}" -eq 1 ]; then
  echo "[6/6] 已跳过 doctor 验收 (--skip-doctor)"
else
  echo "[6/6] 正在执行 orca-claude doctor 验收体检..."
  ORCA_CLAUDE_CONFIG="${CONFIG_FILE}" "${BIN_DIR}/orca-claude" doctor || true
fi

echo ""
echo "=== 安装流程结束 ==="
echo "账号授权请由本人完成，详见 docs/SIGNIN_CHECKLIST.md。"
if [ "${ORCA_FLEET_MODE}" = "single" ]; then
  echo "  ssh ${ORCA_FLEET_HOST} \"su - coder -c 'claude auth login'\""
else
  echo "  托管节点由管理员单独配置，日常设备无宿主机登录权限。"
fi
