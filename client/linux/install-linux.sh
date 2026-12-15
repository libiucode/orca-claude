#!/usr/bin/env bash
# install-linux.sh — Interactive Linux installer for orca-claude CLI + systemd user split tunnels.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CLIENT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
CONFIG_DIR="${XDG_CONFIG_HOME:-${HOME}/.config}/orca-claude"
CONFIG_FILE="${CONFIG_DIR}/config.env"
BIN_DIR="${HOME}/.local/bin"
SYSTEMD_USER_DIR="${XDG_CONFIG_HOME:-${HOME}/.config}/systemd/user"

ask() { local p="$1" d="${2:-}" v=""; read -r -p "${p}${d:+ [${d}]}: " v; printf '%s' "${v:-$d}"; }

echo "=== orca-claude Linux 一键安装向导 ==="
for cmd in ssh ssh-keygen ssh-keyscan git python3; do
  command -v "${cmd}" >/dev/null 2>&1 || { echo "ERROR: 缺少依赖命令: ${cmd}" >&2; exit 1; }
done

mkdir -p "${CONFIG_DIR}" "${BIN_DIR}" "${SYSTEMD_USER_DIR}"
chmod 700 "${CONFIG_DIR}"

HOST="$(ask "远端 Linux 服务器 SSH 地址 (如 root@203.0.113.10)" "${ORCA_FLEET_HOST:-}")"
[ -n "${HOST}" ] || { echo "ERROR: 必须填写服务器地址" >&2; exit 1; }

NODE_COUNT="$(ask "集群节点数量" "${ORCA_FLEET_NODE_COUNT:-5}")"
BASE_PORT="$(ask "起始本地端口 (对应 claude-1)" "${ORCA_FLEET_BASE_PORT:-16768}")"
EXTRA_PORTS="$(ask "额外需要转发的端口 (可选，空格分隔；无则回车)" "${ORCA_FLEET_EXTRA_PORTS:-}")"
SSH_KEY="$(ask "SSH 私钥路径" "${ORCA_FLEET_SSH_KEY:-${CONFIG_DIR}/id_ed25519}")"
KNOWN_HOSTS="${CONFIG_DIR}/known_hosts"

if [ ! -f "${SSH_KEY}" ]; then
  ssh-keygen -t ed25519 -N "" -C "orca-claude-linux" -f "${SSH_KEY}"
  chmod 600 "${SSH_KEY}"
  echo ""
  echo "请将公钥上传到服务器："
  echo "  ssh-copy-id -i \"${SSH_KEY}.pub\" \"${HOST}\""
  cat "${SSH_KEY}.pub"
  echo ""
  read -r -p "完成公钥上传后按回车继续..." _
fi

HOST_ONLY="${HOST#*@}"
ssh-keyscan -H -T 10 "${HOST_ONLY}" > "${KNOWN_HOSTS}" 2>/dev/null || true
chmod 600 "${KNOWN_HOSTS}"

cat > "${CONFIG_FILE}" <<EOF
ORCA_FLEET_HOST="${HOST}"
ORCA_FLEET_SSH_KEY="${SSH_KEY}"
ORCA_FLEET_KNOWN_HOSTS="${KNOWN_HOSTS}"
ORCA_FLEET_BASE_PORT=${BASE_PORT}
ORCA_FLEET_NODE_COUNT=${NODE_COUNT}
ORCA_FLEET_EXTRA_PORTS="${EXTRA_PORTS}"
ORCA_FLEET_REMOTE_DIR="/opt/orca-fleet"
ORCA_SSH_MUX=1
ORCA_SSH_PERSIST=600
ORCA_CLI_COMMAND="orca"
EOF
chmod 600 "${CONFIG_FILE}"

install -m 755 "${CLIENT_DIR}/orca-claude.sh" "${BIN_DIR}/orca-claude"
echo "已安装 CLI: ${BIN_DIR}/orca-claude"

if [[ ":${PATH}:" != *":${BIN_DIR}:"* ]]; then
  echo 'export PATH="${HOME}/.local/bin:${PATH}"' >> "${HOME}/.bashrc"
  echo "已将 ~/.local/bin 加入 ~/.bashrc"
fi

if command -v systemctl >/dev/null 2>&1 && systemctl --user status >/dev/null 2>&1; then
  install -m 644 "${SCRIPT_DIR}/orca-claude-tunnel@.service" "${SYSTEMD_USER_DIR}/orca-claude-tunnel@.service"
  systemctl --user daemon-reload
  PORTS=()
  i=0
  while [ "${i}" -lt "${NODE_COUNT}" ]; do
    PORTS+=("$((BASE_PORT + i))")
    i=$((i + 1))
  done
  for ep in ${EXTRA_PORTS}; do PORTS+=("${ep}"); done
  for p in "${PORTS[@]}"; do
    systemctl --user enable --now "orca-claude-tunnel@${p}.service"
  done
  echo "已启用 systemd 用户级独立隧道: ${PORTS[*]}"
  echo "如需退出登录后保持隧道常驻，可执行: sudo loginctl enable-linger \"${USER}\""
else
  echo "WARN: 未检测到可用的 systemd --user，请手动启动每端口 SSH 隧道或启用 systemd 用户会话。"
fi

echo ""
echo "=== 安装完成！运行验证： ==="
echo "  orca-claude mux warm"
echo "  orca-claude status"
