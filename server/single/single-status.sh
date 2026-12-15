#!/usr/bin/env bash
# single-status.sh — Status reporter for dockerless single-account mode (orca-single.service).
# Supports: --json
set -euo pipefail

SINGLE_USER="${ORCA_SINGLE_USER:-coder}"
SINGLE_PORT="${ORCA_SINGLE_PORT:-16768}"
SINGLE_ENV_NAME="${ORCA_SINGLE_ENV_NAME:-us-claude-1}"
SINGLE_SERVICE="${ORCA_SINGLE_SERVICE:-orca-single.service}"
USAGE_HUB_SERVICE="${ORCA_USAGE_HUB_SERVICE:-orca-usage-hub-native.service}"
USAGE_HUB_PORT="${ORCA_USAGE_HUB_PORT:-18790}"

if [ -f /etc/orca-single/single.conf ]; then
  # shellcheck disable=SC1091
  . /etc/orca-single/single.conf
fi

JSON_MODE=0
for arg in "$@"; do
  [ "${arg}" = "--json" ] && JSON_MODE=1
done

svc_state="inactive"
if command -v systemctl >/dev/null 2>&1; then
  svc_state="$(systemctl is-active "${SINGLE_SERVICE}" 2>/dev/null || true)"
  [ -z "${svc_state}" ] && svc_state="inactive"
fi

hub_state="disabled"
if command -v systemctl >/dev/null 2>&1 && systemctl list-unit-files "${USAGE_HUB_SERVICE}" >/dev/null 2>&1; then
  hub_state="$(systemctl is-active "${USAGE_HUB_SERVICE}" 2>/dev/null || echo inactive)"
fi

loopback_listen=0
public_exposed=0
if command -v ss >/dev/null 2>&1; then
  ss_out="$(ss -tln 2>/dev/null | grep -E ":${SINGLE_PORT}\b" || true)"
  if printf '%s\n' "${ss_out}" | grep -qE "127\.0\.0\.1:${SINGLE_PORT}\b"; then
    loopback_listen=1
  fi
  if printf '%s\n' "${ss_out}" | grep -qE "(0\.0\.0\.0|\*|\[::\]):${SINGLE_PORT}\b"; then
    public_exposed=1
  fi
fi

claude_ver=""
claude_auth="unknown"
claude_bin="$(command -v claude 2>/dev/null || echo /usr/local/bin/claude)"
if [ -x "${claude_bin}" ]; then
  if [ "$(id -u)" -eq 0 ] && id "${SINGLE_USER}" >/dev/null 2>&1; then
    claude_ver="$(runuser -u "${SINGLE_USER}" -- env DISABLE_AUTOUPDATER=1 "${claude_bin}" --version 2>/dev/null | head -n 1 || true)"
    auth_out="$(runuser -u "${SINGLE_USER}" -- env DISABLE_AUTOUPDATER=1 "${claude_bin}" auth status 2>&1 || true)"
  else
    claude_ver="$(DISABLE_AUTOUPDATER=1 "${claude_bin}" --version 2>/dev/null | head -n 1 || true)"
    auth_out="$(DISABLE_AUTOUPDATER=1 "${claude_bin}" auth status 2>&1 || true)"
  fi
  if printf '%s' "${auth_out}" | grep -qiE '"loggedIn"\s*:\s*true|logged in|authenticated'; then
    claude_auth="logged_in"
  elif [ -n "${ANTHROPIC_API_KEY:-}" ]; then
    claude_auth="api_key"
  elif [ -f "/etc/orca-single/proxy.env" ] && grep -qE '^[[:space:]]*(export[[:space:]]+)?ANTHROPIC_API_KEY=.+' /etc/orca-single/proxy.env 2>/dev/null; then
    claude_auth="api_key"
  else
    claude_auth="not_logged_in"
  fi
fi

orcad_ver=""
if command -v orca-ide >/dev/null 2>&1; then
  orcad_ver="$(orca-ide --version 2>/dev/null | head -n 1 || true)"
fi

proxy_mode="direct"
if [ -f /etc/orca-single/proxy.env ] && grep -qE '^[[:space:]]*(export[[:space:]]+)?(HTTPS_PROXY|HTTP_PROXY|ALL_PROXY)=.+' /etc/orca-single/proxy.env 2>/dev/null; then
  proxy_mode="proxy"
fi

if [ "${JSON_MODE}" -eq 1 ]; then
  python3 - "${SINGLE_ENV_NAME}" "${SINGLE_USER}" "${SINGLE_PORT}" "${SINGLE_SERVICE}" "${svc_state}" "${loopback_listen}" "${public_exposed}" "${claude_ver}" "${claude_auth}" "${orcad_ver}" "${proxy_mode}" "${hub_state}" "${USAGE_HUB_PORT}" <<'PY'
import json, sys
print(json.dumps({
    "mode": "single",
    "env_name": sys.argv[1],
    "user": sys.argv[2],
    "port": int(sys.argv[3]),
    "service": sys.argv[4],
    "service_state": sys.argv[5],
    "loopback_listening": sys.argv[6] == "1",
    "public_exposed": sys.argv[7] == "1",
    "claude_version": sys.argv[8],
    "claude_auth": sys.argv[9],
    "orca_server_version": sys.argv[10],
    "egress_mode": sys.argv[11],
    "usage_hub_state": sys.argv[12],
    "usage_hub_port": int(sys.argv[13]),
    "ready": sys.argv[5] == "active" and sys.argv[6] == "1" and sys.argv[7] == "0",
}, ensure_ascii=False, indent=2))
PY
else
  printf '=== Orca Single-Account Mode (Zero Docker) ===\n'
  printf '  Env / User    : %s (user=%s, egress=%s)\n' "${SINGLE_ENV_NAME}" "${SINGLE_USER}" "${proxy_mode}"
  printf '  Orca Service  : %s (%s) | loopback 127.0.0.1:%s=%s | public_exposed=%s\n' \
    "${SINGLE_SERVICE}" "${svc_state}" "${SINGLE_PORT}" \
    "$([ "${loopback_listen}" -eq 1 ] && echo LISTEN || echo DOWN)" \
    "$([ "${public_exposed}" -eq 1 ] && echo YES_WARN || echo no)"
  printf '  Orca Server   : %s\n' "${orcad_ver:-not-installed}"
  printf '  Claude CLI    : %s | auth=%s\n' "${claude_ver:-not-installed}" "${claude_auth}"
  printf '  UsageHub      : %s (127.0.0.1:%s)\n' "${hub_state}" "${USAGE_HUB_PORT}"
  if [ "${claude_auth}" = "not_logged_in" ]; then
    printf '  Next Action   : 请本人登录一次账号 -> su - %s -c "claude auth login"（或配置个人 API Key）\n' "${SINGLE_USER}"
  fi
fi
