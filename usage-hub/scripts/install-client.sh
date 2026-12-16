#!/usr/bin/env bash
set -euo pipefail

HUB_URL=""
FALLBACK_URL=""
TOKEN=""
DEVICE_NAME="$(hostname -s 2>/dev/null || hostname)"
ACCOUNT_OVERRIDE=""
INSTALL_DAEMON="0"
SYNC_INTERVAL="5"
INSTALL_BRIDGE="0"
BRIDGE_PORT="18791"
QUOTA_SECRET=""
ORCA_CLI="${ORCA_CLI_COMMAND:-}"

# Flags that take a value fail loudly when the value is missing (instead of `shift 2`
# silently aborting under `set -e`, or swallowing the next flag as the value).
need_value() {
  if [ $# -lt 2 ] || [ -z "${2:-}" ] || [ "${2#--}" != "${2}" ]; then
    echo "ERROR: $1 requires a value." >&2
    exit 2
  fi
}

while [ $# -gt 0 ]; do
  case "$1" in
    --url) need_value "$@"; HUB_URL="$2"; shift 2 ;;
    --fallback-url) need_value "$@"; FALLBACK_URL="$2"; shift 2 ;;
    --token) need_value "$@"; TOKEN="$2"; shift 2 ;;
    --device) need_value "$@"; DEVICE_NAME="$2"; shift 2 ;;
    --account) need_value "$@"; ACCOUNT_OVERRIDE="$2"; shift 2 ;;
    --install-daemon) INSTALL_DAEMON="1"; shift ;;
    --sync-interval) need_value "$@"; SYNC_INTERVAL="$2"; shift 2 ;;
    --quota-bridge) INSTALL_BRIDGE="1"; shift ;;
    --bridge-port) need_value "$@"; BRIDGE_PORT="$2"; shift 2 ;;
    --quota-refresh-secret) need_value "$@"; QUOTA_SECRET="$2"; shift 2 ;;
    --orca-cli) need_value "$@"; ORCA_CLI="$2"; shift 2 ;;
    -h|--help)
      echo "Usage: install-client.sh --url <hub-url> --token <token> [--device <name>] [--fallback-url <url>] [--account <email>] [--install-daemon] [--sync-interval <minutes>] [--quota-bridge] [--bridge-port <port>] [--quota-refresh-secret <secret>] [--orca-cli <path>]"
      exit 0
      ;;
    *) echo "[usage-hub] WARN: ignoring unknown argument: $1" >&2; shift ;;
  esac
done

case "${SYNC_INTERVAL}" in
  ''|*[!0-9]*) echo "ERROR: --sync-interval must be a positive integer (minutes)." >&2; exit 2 ;;
esac
case "${BRIDGE_PORT}" in
  ''|*[!0-9]*) echo "ERROR: --bridge-port must be a numeric port." >&2; exit 2 ;;
esac

if [ -z "${HUB_URL}" ] || [ -z "${TOKEN}" ]; then
  echo "ERROR: --url and --token are required." >&2
  exit 1
fi

if ! command -v node >/dev/null 2>&1; then
  echo "ERROR: Node.js (>=18, recommended >=22.13) is required." >&2
  exit 1
fi
if ! command -v curl >/dev/null 2>&1; then
  echo "ERROR: curl is required." >&2
  exit 1
fi

INSTALL_BASE="${HOME}/.claude-usage-hub/plugin"
mkdir -p "${INSTALL_BASE}/.claude-plugin" "${INSTALL_BASE}/hooks" "${INSTALL_BASE}/scripts" "${HOME}/.local/bin"

HUB_BASE="${HUB_URL%/}"
fetch_plugin_file() {
  local fname="$1"
  local dest="$2"
  local tmp="${dest}.download.$$"
  local esc_token="${TOKEN//\\/\\\\}"
  esc_token="${esc_token//\"/\\\"}"
  # Token goes through curl's stdin config (not argv) so it never shows up in `ps`.
  # Download to a temp file first so a failed/partial download never clobbers a working install.
  if ! printf 'header = "Authorization: Bearer %s"\n' "${esc_token}" | \
      curl -fsSL --retry 2 --connect-timeout 10 --max-time 120 --config - "${HUB_BASE}/plugin/${fname}" -o "${tmp}"; then
    rm -f "${tmp}"
    echo "ERROR: failed to download ${fname} from ${HUB_BASE}." >&2
    exit 1
  fi
  mv -f "${tmp}" "${dest}"
}

echo "[usage-hub] Downloading UsageHub multi-provider plugin & CLI from ${HUB_BASE}..."
fetch_plugin_file "plugin.json" "${INSTALL_BASE}/.claude-plugin/plugin.json"
fetch_plugin_file "hooks.json" "${INSTALL_BASE}/hooks/hooks.json"
fetch_plugin_file "SKILL.md" "${INSTALL_BASE}/SKILL.md"
fetch_plugin_file "usage-reporter.mjs" "${INSTALL_BASE}/scripts/usage-reporter.mjs"
fetch_plugin_file "hook-sync.mjs" "${INSTALL_BASE}/scripts/hook-sync.mjs"
chmod 755 "${INSTALL_BASE}/scripts/usage-reporter.mjs" "${INSTALL_BASE}/scripts/hook-sync.mjs"

# Link into ~/.claude/skills/usage-hub (and ~/.ccpool-claude/skills/usage-hub if present)
mkdir -p "${HOME}/.claude/skills"
ln -sfn "${INSTALL_BASE}" "${HOME}/.claude/skills/usage-hub"
if [ -d "${HOME}/.ccpool-claude" ]; then
  mkdir -p "${HOME}/.ccpool-claude/skills"
  ln -sfn "${INSTALL_BASE}" "${HOME}/.ccpool-claude/skills/usage-hub"
fi

# Link global `cusage` CLI
ln -sfn "${INSTALL_BASE}/scripts/usage-reporter.mjs" "${HOME}/.local/bin/cusage"

# Write chmod-600 client config
CFG_ARGS=(config --url "${HUB_BASE}" --device "${DEVICE_NAME}" --secrets-stdin)
[ -n "${FALLBACK_URL}" ] && CFG_ARGS+=(--fallback-url "${FALLBACK_URL%/}")
[ -n "${ACCOUNT_OVERRIDE}" ] && CFG_ARGS+=(--account "${ACCOUNT_OVERRIDE}")
# LaunchAgents run with a minimal PATH, so pin the absolute Orca CLI path for `cusage quotas`.
if [ -z "${ORCA_CLI}" ]; then
  ORCA_CLI="$(command -v orca 2>/dev/null || command -v orca-ide 2>/dev/null || true)"
fi
[ -n "${ORCA_CLI}" ] && CFG_ARGS+=(--orca-cli "${ORCA_CLI}")
# Token and refresh secret go through stdin, never argv (visible in `ps`).
printf '%s\n%s\n' "${TOKEN}" "${QUOTA_SECRET}" | node "${INSTALL_BASE}/scripts/usage-reporter.mjs" "${CFG_ARGS[@]}"

echo "[usage-hub] Running initial multi-provider historical backfill sync (Claude + Codex + Gemini)..."
# Non-fatal: if the Hub is down the events are spooled and replayed by the next sync,
# and the daemon / bridge steps below must still be installed.
node "${INSTALL_BASE}/scripts/usage-reporter.mjs" sync --full || echo "[usage-hub] WARN: initial sync did not complete (events spooled for retry; see 'cusage status')." >&2

if [ "${INSTALL_DAEMON}" = "1" ]; then
  echo "[usage-hub] Installing periodic background sync daemon (every ${SYNC_INTERVAL}m) for Codex/Gemini..."
  node "${INSTALL_BASE}/scripts/usage-reporter.mjs" daemon install --interval "${SYNC_INTERVAL}"
else
  echo "[usage-hub] Tip: Codex/Gemini do not have Stop hooks. Run 'cusage daemon install' to enable background 5-min sync."
fi

echo "[usage-hub] Syncing live quotas of every callable account (orca account list --json)..."
node "${INSTALL_BASE}/scripts/usage-reporter.mjs" quotas --sync >/dev/null 2>&1 || echo "[usage-hub] Note: quota sync skipped (Orca CLI not found?). Re-run with --orca-cli <path>."

if [ "${INSTALL_BRIDGE}" = "1" ]; then
  echo "[usage-hub] Installing loopback quota-bridge on 127.0.0.1:${BRIDGE_PORT} for the Hub '刷新额度' button..."
  node "${INSTALL_BASE}/scripts/usage-reporter.mjs" daemon install-bridge --port "${BRIDGE_PORT}"
  echo "[usage-hub] Expose it to the Hub host with an SSH reverse tunnel, e.g.:"
  echo "            ssh -N -R 127.0.0.1:${BRIDGE_PORT}:127.0.0.1:${BRIDGE_PORT} <hub-host>"
  echo "            then set LOCAL_QUOTA_REFRESH_URLS=http://127.0.0.1:${BRIDGE_PORT}/refresh on the Hub."
fi

echo "[usage-hub] Installed! Plugin auto-loads as 'usage-hub@skills-dir' in Claude Code, and 'cusage' CLI is ready."
