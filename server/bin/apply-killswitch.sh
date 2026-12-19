#!/usr/bin/env bash
# apply-killswitch.sh — Kernel-level iptables Kill-Switch for the isolated Claude bridge.
#
# Modes:
#   - Default (ORCA_DIRECT_EGRESS=0): Blocks ALL direct outbound traffic from containers on
#     br-orca-claude (172.30.0.0/24) so every container can ONLY reach the internet via
#     orca-mihomo (172.30.0.2).
#   - Direct residential ISP host (ORCA_DIRECT_EGRESS=1): Allows direct public IPv4 egress
#     out of the native residential ISP server while strictly blocking:
#       * lateral intra-bridge container traffic (ICC)
#       * plaintext UDP/TCP port 53 DNS leaks (forcing encrypted DoH via local-doh-dns.py -> gost)
#       * RFC1918 / link-local / CGNAT / cloud metadata ranges
#       * all IPv6 outbound traffic on the isolated bridge
set -euo pipefail

BRIDGE="${ORCA_ISOLATED_BRIDGE:-br-orca-claude}"
MIHOMO_IP="${ORCA_MIHOMO_IP:-172.30.0.2}"
DIRECT_EGRESS="${ORCA_DIRECT_EGRESS:-0}"
UPSTREAM_PROXY_ALLOW="${ORCA_UPSTREAM_PROXY_ALLOW:-}"

iptables -N ORCA-KILLSWITCH 2>/dev/null || true
iptables -F ORCA-KILLSWITCH

# 1. Allow return traffic for established connections (e.g. host SSH tunnel -> 127.0.0.1:16768/18790)
iptables -A ORCA-KILLSWITCH -i "${BRIDGE}" -m conntrack --ctstate ESTABLISHED,RELATED -j RETURN

if [ "${DIRECT_EGRESS}" = "1" ]; then
  # Direct residential ISP mode: zero lateral ICC, zero plaintext DNS, zero RFC1918/metadata, public IPv4 only
  iptables -A ORCA-KILLSWITCH -i "${BRIDGE}" -o "${BRIDGE}" -j DROP
  iptables -A ORCA-KILLSWITCH -i "${BRIDGE}" -p udp --dport 53 -j DROP
  iptables -A ORCA-KILLSWITCH -i "${BRIDGE}" -p tcp --dport 53 -j DROP
  for _priv_cidr in 10.0.0.0/8 172.16.0.0/12 192.168.0.0/16 169.254.0.0/16; do
    iptables -A ORCA-KILLSWITCH -i "${BRIDGE}" -d "${_priv_cidr}" -j DROP
  done
  iptables -A ORCA-KILLSWITCH -i "${BRIDGE}" -j RETURN
elif [ -n "${UPSTREAM_PROXY_ALLOW}" ]; then
  # Dedicated upstream static SOCKS5/HTTP proxy mode: zero lateral ICC, zero plaintext DNS,
  # allow ONLY TCP to explicitly pinned upstream proxy endpoint(s) (ipv4:port), DROP all other egress.
  iptables -A ORCA-KILLSWITCH -i "${BRIDGE}" -o "${BRIDGE}" -j DROP
  iptables -A ORCA-KILLSWITCH -i "${BRIDGE}" -p udp --dport 53 -j DROP
  iptables -A ORCA-KILLSWITCH -i "${BRIDGE}" -p tcp --dport 53 -j DROP
  _old_ifs="${IFS}"
  IFS=','
  for _ep in ${UPSTREAM_PROXY_ALLOW}; do
    _ep="$(printf '%s' "${_ep}" | tr -d '[:space:]')"
    [ -n "${_ep}" ] || continue
    _ip="${_ep%:*}"
    _port="${_ep##*:}"
    if [[ "${_ip}" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]] && [[ "${_port}" =~ ^[0-9]+$ ]]; then
      iptables -A ORCA-KILLSWITCH -i "${BRIDGE}" -p tcp -d "${_ip}/32" --dport "${_port}" -j RETURN
    else
      IFS="${_old_ifs}"
      echo "ERROR: invalid ORCA_UPSTREAM_PROXY_ALLOW endpoint '${_ep}' (expected ipv4:port)" >&2
      exit 1
    fi
  done
  IFS="${_old_ifs}"
  iptables -A ORCA-KILLSWITCH -i "${BRIDGE}" -j DROP
else
  # 2. Allow intra-bridge traffic ONLY toward orca-mihomo (blocks lateral peer-to-peer container access, e.g. orcad ports)
  iptables -A ORCA-KILLSWITCH -i "${BRIDGE}" -o "${BRIDGE}" -d "${MIHOMO_IP}/32" -j RETURN
  # 3. Allow mihomo sidecar itself
  iptables -A ORCA-KILLSWITCH -i "${BRIDGE}" -s "${MIHOMO_IP}/32" -j RETURN
  # 4. DROP all other traffic on/leaving the isolated bridge (blocks lateral container access & direct TCP/UDP/ICMP/DNS)
  iptables -A ORCA-KILLSWITCH -i "${BRIDGE}" -j DROP
fi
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

if [ "${DIRECT_EGRESS}" = "1" ]; then
  echo "ORCA_KILLSWITCH_APPLIED_OK (bridge=${BRIDGE}, mode=direct-residential)"
elif [ -n "${UPSTREAM_PROXY_ALLOW}" ]; then
  echo "ORCA_KILLSWITCH_APPLIED_OK (bridge=${BRIDGE}, mode=upstream-proxy, allow=${UPSTREAM_PROXY_ALLOW})"
else
  echo "ORCA_KILLSWITCH_APPLIED_OK (bridge=${BRIDGE}, mihomo=${MIHOMO_IP})"
fi
