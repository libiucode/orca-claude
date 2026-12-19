#!/usr/bin/env bash
# apply-single-killswitch.sh — User-level kernel iptables/ip6tables Kill-Switch for bare-metal single mode.
#
# Restricts the unprivileged runtime user (default: coder) in OUTPUT so that:
#   1. Loopback traffic (127.0.0.1 / ::1, e.g., local _proxy gost on 127.0.0.1:18080 & local services) is allowed.
#   2. Return packets for established inbound connections (e.g., SSH/IDE sessions) are allowed.
#   3. ALL direct public IPv4 and IPv6 outbound traffic initiated by `coder` is physically REJECT/DROP'd,
#      preventing any bypass of the local `_proxy` bridge or raw VPS IP / IPv6 leakage.
#
# Meanwhile, the dedicated `_proxy` system user (running `orca-single-proxy.service`) is NOT matched
# by `--uid-owner coder`, so `_proxy` can connect to the configured upstream residential proxy normally.
#
# Usage:
#   sudo bash server/single/apply-single-killswitch.sh [--user coder] [--dry-run] [--flush]
set -euo pipefail

SINGLE_USER="${ORCA_SINGLE_USER:-coder}"
CHAIN="ORCA-SINGLE-KS"
DRY_RUN=0
FLUSH_ONLY=0

if [ -f /etc/orca-single/single.conf ]; then
  # shellcheck disable=SC1091
  . /etc/orca-single/single.conf
  SINGLE_USER="${ORCA_SINGLE_USER:-${SINGLE_USER}}"
fi

usage() {
  cat <<'EOF'
Usage: sudo bash server/single/apply-single-killswitch.sh [options]

Options:
  --user <name>   Runtime non-root user to confine (default: coder)
  --dry-run       Print planned iptables/ip6tables rules without modifying firewall
  --flush         Remove ORCA-SINGLE-KS rules for the target user
  -h, --help      Show this help
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    --user) SINGLE_USER="${2:-}"; shift 2 ;;
    --dry-run) DRY_RUN=1; shift ;;
    --flush) FLUSH_ONLY=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "ERROR: unknown option: $1" >&2; usage >&2; exit 1 ;;
  esac
done

if ! [[ "${SINGLE_USER}" =~ ^[a-z_][a-z0-9_-]*$ ]] || [ "${SINGLE_USER}" = "root" ] || [ "${SINGLE_USER}" = "_proxy" ]; then
  echo "ERROR: invalid --user '${SINGLE_USER}' (must be a non-root, non-_proxy user)" >&2
  exit 1
fi

if [ "${DRY_RUN}" -eq 1 ]; then
  cat <<EOF
=== DRY-RUN: apply-single-killswitch.sh (user=${SINGLE_USER}, chain=${CHAIN}) ===
iptables -N ${CHAIN}
iptables -F ${CHAIN}
iptables -A ${CHAIN} -o lo -j RETURN
iptables -A ${CHAIN} -d 127.0.0.0/8 -j RETURN
iptables -A ${CHAIN} -m conntrack --ctstate ESTABLISHED,RELATED -j RETURN
iptables -A ${CHAIN} -j REJECT --reject-with icmp-port-unreachable  # fallback: DROP
iptables -I OUTPUT 1 -m owner --uid-owner ${SINGLE_USER} -j ${CHAIN}
ip6tables -N ${CHAIN}
ip6tables -F ${CHAIN}
ip6tables -A ${CHAIN} -o lo -j RETURN
ip6tables -A ${CHAIN} -d ::1/128 -j RETURN
ip6tables -A ${CHAIN} -m conntrack --ctstate ESTABLISHED,RELATED -j RETURN
ip6tables -A ${CHAIN} -j DROP
ip6tables -I OUTPUT 1 -m owner --uid-owner ${SINGLE_USER} -j ${CHAIN}
SINGLE_KILLSWITCH_DRY_RUN_OK
EOF
  exit 0
fi

if [ "$(id -u)" -ne 0 ]; then
  echo "ERROR: apply-single-killswitch.sh must be run as root" >&2
  exit 1
fi

if ! id "${SINGLE_USER}" >/dev/null 2>&1; then
  echo "ERROR: user '${SINGLE_USER}' does not exist" >&2
  exit 1
fi

SINGLE_UID="$(id -u "${SINGLE_USER}")"

if [ "${FLUSH_ONLY}" -eq 1 ]; then
  while iptables -D OUTPUT -m owner --uid-owner "${SINGLE_UID}" -j "${CHAIN}" 2>/dev/null; do :; done
  iptables -F "${CHAIN}" 2>/dev/null || true
  iptables -X "${CHAIN}" 2>/dev/null || true
  if command -v ip6tables >/dev/null 2>&1; then
    while ip6tables -D OUTPUT -m owner --uid-owner "${SINGLE_UID}" -j "${CHAIN}" 2>/dev/null; do :; done
    ip6tables -F "${CHAIN}" 2>/dev/null || true
    ip6tables -X "${CHAIN}" 2>/dev/null || true
  fi
  echo "ORCA_SINGLE_KILLSWITCH_FLUSHED (user=${SINGLE_USER}, uid=${SINGLE_UID})"
  exit 0
fi

# IPv4 user-level Kill-Switch
iptables -N "${CHAIN}" 2>/dev/null || true
iptables -F "${CHAIN}"
iptables -A "${CHAIN}" -o lo -j RETURN
iptables -A "${CHAIN}" -d 127.0.0.0/8 -j RETURN
iptables -A "${CHAIN}" -m conntrack --ctstate ESTABLISHED,RELATED -j RETURN
iptables -A "${CHAIN}" -j REJECT --reject-with icmp-port-unreachable 2>/dev/null || iptables -A "${CHAIN}" -j DROP

if ! iptables -C OUTPUT -m owner --uid-owner "${SINGLE_UID}" -j "${CHAIN}" 2>/dev/null; then
  iptables -I OUTPUT 1 -m owner --uid-owner "${SINGLE_UID}" -j "${CHAIN}"
fi

# IPv6 user-level Kill-Switch (blocks direct IPv6 leak)
if command -v ip6tables >/dev/null 2>&1; then
  ip6tables -N "${CHAIN}" 2>/dev/null || true
  ip6tables -F "${CHAIN}"
  ip6tables -A "${CHAIN}" -o lo -j RETURN
  ip6tables -A "${CHAIN}" -d ::1/128 -j RETURN
  ip6tables -A "${CHAIN}" -m conntrack --ctstate ESTABLISHED,RELATED -j RETURN
  ip6tables -A "${CHAIN}" -j DROP
  if ! ip6tables -C OUTPUT -m owner --uid-owner "${SINGLE_UID}" -j "${CHAIN}" 2>/dev/null; then
    ip6tables -I OUTPUT 1 -m owner --uid-owner "${SINGLE_UID}" -j "${CHAIN}"
  fi
fi

echo "ORCA_SINGLE_KILLSWITCH_APPLIED_OK (user=${SINGLE_USER}, uid=${SINGLE_UID}, chain=${CHAIN})"
