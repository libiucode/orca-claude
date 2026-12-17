#!/usr/bin/env bash
# apply-killswitch.sh — Kernel-level iptables Kill-Switch for the isolated Claude bridge.
#
# Blocks ALL direct outbound traffic from containers on br-orca-claude (172.30.0.0/24)
# so every container can ONLY reach the internet via orca-mihomo (172.30.0.2).
set -euo pipefail

BRIDGE="${ORCA_ISOLATED_BRIDGE:-br-orca-claude}"
MIHOMO_IP="${ORCA_MIHOMO_IP:-172.30.0.2}"

iptables -N ORCA-KILLSWITCH 2>/dev/null || true
iptables -F ORCA-KILLSWITCH

# 1. Allow return traffic for established connections (e.g. host SSH tunnel -> 127.0.0.1:16768, mihomo replies)
iptables -A ORCA-KILLSWITCH -i "${BRIDGE}" -m conntrack --ctstate ESTABLISHED,RELATED -j RETURN
# 2. Allow intra-bridge traffic ONLY toward orca-mihomo (blocks lateral peer-to-peer container access, e.g. orcad ports)
iptables -A ORCA-KILLSWITCH -i "${BRIDGE}" -o "${BRIDGE}" -d "${MIHOMO_IP}/32" -j RETURN
# 3. Allow mihomo sidecar itself
iptables -A ORCA-KILLSWITCH -i "${BRIDGE}" -s "${MIHOMO_IP}/32" -j RETURN
# 4. DROP all other traffic on/leaving the isolated bridge (blocks lateral container access & direct TCP/UDP/ICMP/DNS)
iptables -A ORCA-KILLSWITCH -i "${BRIDGE}" -j DROP
iptables -A ORCA-KILLSWITCH -j RETURN

# Ensure jump rule exists at position 1 of DOCKER-USER
if ! iptables -C DOCKER-USER -j ORCA-KILLSWITCH 2>/dev/null; then
  iptables -I DOCKER-USER 1 -j ORCA-KILLSWITCH
fi

# Belt-and-suspenders IPv6 drop on the isolated bridge
if command -v ip6tables >/dev/null 2>&1; then
  ip6tables -N ORCA-KILLSWITCH 2>/dev/null || true
  ip6tables -F ORCA-KILLSWITCH
  ip6tables -A ORCA-KILLSWITCH -i "${BRIDGE}" -j DROP
  ip6tables -A ORCA-KILLSWITCH -j RETURN
  if ip6tables -L DOCKER-USER >/dev/null 2>&1; then
    ip6tables -C DOCKER-USER -j ORCA-KILLSWITCH 2>/dev/null || ip6tables -I DOCKER-USER 1 -j ORCA-KILLSWITCH
  else
    ip6tables -C FORWARD -j ORCA-KILLSWITCH 2>/dev/null || ip6tables -I FORWARD 1 -j ORCA-KILLSWITCH
  fi
fi

echo "ORCA_KILLSWITCH_APPLIED_OK (bridge=${BRIDGE}, mihomo=${MIHOMO_IP})"
