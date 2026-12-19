#!/usr/bin/env bash
# gen-tunnels.sh — Generate & install per-node isolated SSH tunnel LaunchAgents on macOS.
#
# Reads ~/.config/orca-claude/config.env (or ORCA_FLEET_* env vars).
#
# Usage:
#   ./gen-tunnels.sh [--mode split|aggregated] [--out DIR]   # dry-run write plists only
#   ./gen-tunnels.sh --mode split --install                  # install & load LaunchAgents
#   ./gen-tunnels.sh --rollback                              # unload & restore backup
set -euo pipefail

CONFIG_DIR="${XDG_CONFIG_HOME:-${HOME}/.config}/orca-claude"
CONFIG_FILE="${ORCA_CLAUDE_CONFIG:-${CONFIG_DIR}/config.env}"
if [ -f "${CONFIG_FILE}" ]; then
  # shellcheck disable=SC1090
  . "${CONFIG_FILE}"
fi

MODE="split"
OUT_DIR="./out"
ACTION="generate"
ORIG_LABEL="com.orca.claude-fleet-tunnel"
LA_DIR="${HOME}/Library/LaunchAgents"
BACKUP_DIR="${LA_DIR}/.orca-claude-tunnel-backup"

while [ $# -gt 0 ]; do
  case "$1" in
    --mode) MODE="${2:-}"; shift 2 ;;
    --out) OUT_DIR="${2:-}"; shift 2 ;;
    --install) ACTION="install"; shift ;;
    --rollback) ACTION="rollback"; shift ;;
    -h|--help) sed -n '2,12p' "$0"; exit 0 ;;
    *) echo "Unknown arg: $1" >&2; exit 1 ;;
  esac
done

case "${MODE}" in split|aggregated) ;; *) echo "--mode must be split|aggregated" >&2; exit 1 ;; esac

uid_domain() { echo "gui/$(id -u)"; }

if [ "${ACTION}" = "rollback" ]; then
  for f in "${LA_DIR}/${ORIG_LABEL}".*.plist "${LA_DIR}/${ORIG_LABEL}.plist"; do
    [ -f "$f" ] || continue
    launchctl bootout "$(uid_domain)" "$f" 2>/dev/null || true
    rm -f "$f"
  done
  if [ -f "${BACKUP_DIR}/${ORIG_LABEL}.plist" ]; then
    cp "${BACKUP_DIR}/${ORIG_LABEL}.plist" "${LA_DIR}/${ORIG_LABEL}.plist"
    launchctl bootstrap "$(uid_domain)" "${LA_DIR}/${ORIG_LABEL}.plist"
    echo "ROLLBACK_OK: restored ${ORIG_LABEL}."
  else
    echo "ROLLBACK_OK: removed split tunnel agents."
  fi
  exit 0
fi

HOST="${ORCA_FLEET_HOST:?Set ORCA_FLEET_HOST in ${CONFIG_FILE} or environment}"
SSH_KEY="${ORCA_FLEET_SSH_KEY:-${CONFIG_DIR}/id_ed25519}"
KNOWN_HOSTS="${ORCA_FLEET_KNOWN_HOSTS:-${CONFIG_DIR}/known_hosts}"
LOG_DIR="${CONFIG_DIR}/logs"
mkdir -p "${LOG_DIR}"

PORTS=()
if [ -n "${ORCA_FLEET_PORTS:-}" ]; then
  # shellcheck disable=SC2206
  PORTS=(${ORCA_FLEET_PORTS})
else
  BASE_PORT="${ORCA_FLEET_BASE_PORT:-16768}"
  NODE_COUNT="${ORCA_FLEET_NODE_COUNT:-5}"
  i=0
  while [ "${i}" -lt "${NODE_COUNT}" ]; do
    PORTS+=("$((BASE_PORT + i))")
    i=$((i + 1))
  done
  if [ -n "${ORCA_FLEET_EXTRA_PORTS:-}" ]; then
    for ep in ${ORCA_FLEET_EXTRA_PORTS}; do
      PORTS+=("${ep}")
    done
  fi
fi

xml_escape() { sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g' <<<"$1"; }

write_plist() {
  local label="$1" log="$2"; shift 2
  local file="${OUT_DIR}/${label}.plist"
  {
    cat <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>Label</key>
	<string>${label}</string>
	<key>KeepAlive</key>
	<true/>
	<key>RunAtLoad</key>
	<true/>
	<key>ProcessType</key>
	<string>Interactive</string>
	<key>ThrottleInterval</key>
	<integer>3</integer>
	<key>ProgramArguments</key>
	<array>
		<string>/usr/bin/ssh</string>
		<string>-F</string><string>none</string>
		<string>-o</string><string>IdentitiesOnly=yes</string>
		<string>-o</string><string>ForwardAgent=no</string>
		<string>-N</string>
		<string>-T</string>
		<string>-o</string><string>BatchMode=yes</string>
		<string>-o</string><string>ExitOnForwardFailure=yes</string>
		<string>-o</string><string>ConnectTimeout=10</string>
		<string>-o</string><string>ServerAliveInterval=10</string>
		<string>-o</string><string>ServerAliveCountMax=3</string>
		<string>-o</string><string>TCPKeepAlive=no</string>
		<string>-o</string><string>IPQoS=af21 af21</string>
		<string>-o</string><string>Compression=no</string>
		<string>-o</string><string>Ciphers=aes128-gcm@openssh.com,chacha20-poly1305@openssh.com,aes256-gcm@openssh.com</string>
		<string>-o</string><string>ControlMaster=no</string>
		<string>-o</string><string>ControlPath=none</string>
		<string>-o</string><string>StrictHostKeyChecking=yes</string>
		<string>-o</string><string>UserKnownHostsFile=$(xml_escape "${KNOWN_HOSTS}")</string>
		<string>-i</string><string>$(xml_escape "${SSH_KEY}")</string>
EOF
    local p
    for p in "$@"; do
      printf '\t\t<string>-L</string><string>127.0.0.1:%s:127.0.0.1:%s</string>\n' "$p" "$p"
    done
    cat <<EOF
		<string>$(xml_escape "${HOST}")</string>
	</array>
	<key>StandardErrorPath</key>
	<string>$(xml_escape "${log}")</string>
	<key>StandardOutPath</key>
	<string>$(xml_escape "${log}")</string>
</dict>
</plist>
EOF
  } > "${file}"
  if command -v plutil >/dev/null 2>&1; then plutil -lint -s "${file}"; fi
  echo "${file}"
}

mkdir -p "${OUT_DIR}"
GENERATED=()
if [ "${MODE}" = "aggregated" ]; then
  GENERATED+=("$(write_plist "${ORIG_LABEL}" "${LOG_DIR}/tunnel-fleet.log" "${PORTS[@]}")")
else
  for p in "${PORTS[@]}"; do
    GENERATED+=("$(write_plist "${ORIG_LABEL}.${p}" "${LOG_DIR}/tunnel-${p}.log" "${p}")")
  done
fi
printf 'GENERATED: %s\n' "${GENERATED[@]}"

[ "${ACTION}" = "install" ] || { echo "Dry run only. Re-run with --install to load them."; exit 0; }

mkdir -p "${LA_DIR}" "${BACKUP_DIR}"
if [ -f "${LA_DIR}/${ORIG_LABEL}.plist" ] && [ ! -f "${BACKUP_DIR}/${ORIG_LABEL}.plist" ]; then
  cp "${LA_DIR}/${ORIG_LABEL}.plist" "${BACKUP_DIR}/${ORIG_LABEL}.plist"
fi
launchctl bootout "$(uid_domain)/${ORIG_LABEL}" 2>/dev/null || true
if [ "${MODE}" = "split" ]; then
  rm -f "${LA_DIR}/${ORIG_LABEL}.plist"
fi
sleep 1
for f in "${GENERATED[@]}"; do
  dst="${LA_DIR}/$(basename "$f")"
  launchctl bootout "$(uid_domain)" "${dst}" 2>/dev/null || true
  cp "$f" "${dst}"
  launchctl bootstrap "$(uid_domain)" "${dst}"
done
sleep 3
echo "Listening loopback tunnels:"
lsof_args=()
for p in "${PORTS[@]}"; do lsof_args+=(-iTCP:"${p}"); done
lsof -nP "${lsof_args[@]}" -sTCP:LISTEN 2>/dev/null | awk 'NR>1{print "  "$1" "$9}' | sort -u || true
echo "INSTALL_OK (${MODE}). Roll back with: $0 --rollback"
