#!/usr/bin/env bash
# check-egress.sh — Verify a node's timezone, proxy bridge, IPv6 status, and egress IP reputation.
set -euo pipefail

NAME="${1:-claude-1}"
PREFIX="${INSTANCE_PREFIX:-orca}"
CONTAINER="${PREFIX}-${NAME}"
if ! docker inspect "${CONTAINER}" >/dev/null 2>&1 && docker inspect "orca-${NAME}" >/dev/null 2>&1; then
  CONTAINER="orca-${NAME}"
fi
echo "=== Container: ${CONTAINER} ==="
docker exec -u coder -e EGRESS_PROXY_URL= -e DISABLE_AUTOUPDATER=1 -e CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 "${CONTAINER}" bash -lc '
echo "User: $(id -un) | TZ: $(cat /etc/timezone 2>/dev/null || echo $TZ) | Time: $(date)"
echo "HTTP_PROXY: ${HTTP_PROXY:-<DIRECT_VPS_WARNING>}"
echo "DISABLE_AUTOUPDATER: ${DISABLE_AUTOUPDATER:-<unset>}"
echo "IPv6 disabled: $(cat /proc/sys/net/ipv6/conf/all/disable_ipv6 2>/dev/null || echo unknown)"
echo "Claude CLI: $(claude --version 2>/dev/null || echo missing)"
echo "Orca CLI: $(orca-ide --version 2>/dev/null || echo missing)"
echo "=== Egress IP & Reputation ==="
curl -4 -fsSL --no-keepalive --max-time 12 "http://ip-api.com/json/?fields=status,query,country,regionName,city,timezone,isp,as,proxy,hosting" | jq .
'
