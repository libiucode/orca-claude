#!/usr/bin/env bash
# [node1-transport] US host TCP tuning for the trans-Pacific SSH tunnel:
# BBR + fq, no slow-start after idle, small unsent-queue watermark, MTU probing.
#
#   sudo ./sysctl-bbr-tuning.sh plan       # default: show current vs proposed, change nothing
#   sudo ./sysctl-bbr-tuning.sh apply      # write /etc/sysctl.d/60-orca-transport.conf + fq qdisc on WAN NIC
#   sudo ./sysctl-bbr-tuning.sh rollback   # restore the saved values and qdisc
#
# Scope and safety:
#   * Only host-namespace TCP sysctls and the root qdisc of the default-route NIC.
#     It never runs iptables, and it never touches DOCKER-USER/ORCA-KILLSWITCH,
#     docker networks or container netns. The iptables ruleset hash is compared
#     before and after apply, and the script fails loudly if it changed.
#   * Needs Linux >= 4.9 for BBR (the host runs Ubuntu 20.04 / 5.4).
#   * Exposes no ports.
set -euo pipefail

ACTION="${1:-plan}"
CONF="/etc/sysctl.d/60-orca-transport.conf"
STATE_DIR="/var/lib/orca-node1-transport"
SAVED="${STATE_DIR}/sysctl.before"
SAVED_QDISC="${STATE_DIR}/qdisc.before"

declare -A WANT=(
  [net.core.default_qdisc]=fq
  [net.ipv4.tcp_congestion_control]=bbr
  # cwnd is no longer reset after ~1 RTO of idle. Interactive WS traffic is idle
  # between bursts, so every burst used to restart from slow start across ~180ms RTT.
  [net.ipv4.tcp_slow_start_after_idle]=0
  # Keep at most 128 KiB of not-yet-sent data in the kernel per socket, so a bulk
  # writer cannot park seconds of data in front of the next interactive frame
  # (default: unlimited, with wmem up to 4 MiB).
  [net.ipv4.tcp_notsent_lowat]=131072
  # Recover from PMTU black holes, common on cross-border paths.
  [net.ipv4.tcp_mtu_probing]=1
  # Larger ceilings so BBR can fill a 200ms x 100Mbit pipe (~2.5 MB BDP).
  [net.core.rmem_max]=16777216
  [net.core.wmem_max]=16777216
  [net.ipv4.tcp_rmem]="4096 131072 16777216"
  [net.ipv4.tcp_wmem]="4096 16384 16777216"
)
ORDER=(net.core.default_qdisc net.ipv4.tcp_congestion_control net.ipv4.tcp_slow_start_after_idle
       net.ipv4.tcp_notsent_lowat net.ipv4.tcp_mtu_probing net.core.rmem_max net.core.wmem_max
       net.ipv4.tcp_rmem net.ipv4.tcp_wmem)

wan_if() { ip -o route get 1.1.1.1 2>/dev/null | sed -n 's/.* dev \([^ ]*\).*/\1/p'; }
cur() { sysctl -n "$1" 2>/dev/null | tr '\t' ' ' || echo "n/a"; }
ipt_hash() { { iptables-save 2>/dev/null; ip6tables-save 2>/dev/null; } | grep -v '^#' | sed 's/\[[0-9]*:[0-9]*\]//g' | md5sum | cut -d' ' -f1; }

need_root() { [ "$(id -u)" -eq 0 ] || { echo "run as root" >&2; exit 1; }; }

plan() {
  local IF; IF="$(wan_if)"
  printf '%-36s %-24s %s\n' "sysctl" "current" "proposed"
  for k in "${ORDER[@]}"; do printf '%-36s %-24s %s\n' "$k" "$(cur "$k")" "${WANT[$k]}"; done
  echo "available congestion control: $(cur net.ipv4.tcp_available_congestion_control)"
  modprobe -n tcp_bbr >/dev/null 2>&1 && echo "tcp_bbr module: available" || echo "tcp_bbr module: NOT available (apply will abort)"
  echo "WAN interface: ${IF:-unknown}; root qdisc: $(tc qdisc show dev "${IF}" 2>/dev/null | grep -m1 ' root ' || true)"
}

case "${ACTION}" in
  plan) plan ;;

  apply)
    need_root
    modprobe tcp_bbr
    grep -qw bbr /proc/sys/net/ipv4/tcp_available_congestion_control || { echo "BBR unavailable" >&2; exit 1; }
    IF="$(wan_if)"; [ -n "${IF}" ] || { echo "cannot detect WAN interface" >&2; exit 1; }
    QD="$(tc qdisc show dev "${IF}" 2>/dev/null | grep -m1 ' root ' || true)"
    case "${QD}" in
      *"qdisc mq"*|*"qdisc fq_codel"*|*"qdisc pfifo_fast"*|*"qdisc fq "*|*"qdisc noqueue"*) ;;
      *) echo "Refusing: ${IF} has a custom root qdisc (${QD}); review by hand." >&2; exit 1 ;;
    esac
    mkdir -p "${STATE_DIR}"
    if [ ! -f "${SAVED}" ]; then
      for k in "${ORDER[@]}"; do echo "$k = $(cur "$k")"; done > "${SAVED}"
      echo "${IF} ${QD}" > "${SAVED_QDISC}"
    fi
    H0="$(ipt_hash)"
    {
      echo "# [node1-transport] Orca trans-Pacific tunnel tuning. Rollback: delete this file + sysctl-bbr-tuning.sh rollback"
      echo "# (net.ipv4.tcp_available_congestion_control needs tcp_bbr; see /etc/modules-load.d/orca-bbr.conf)"
      for k in "${ORDER[@]}"; do echo "$k = ${WANT[$k]}"; done
    } > "${CONF}"
    echo tcp_bbr > /etc/modules-load.d/orca-bbr.conf
    sysctl -q -p "${CONF}"
    # default_qdisc only affects new qdiscs, so replace the WAN root qdisc explicitly.
    tc qdisc replace dev "${IF}" root fq
    H1="$(ipt_hash)"
    [ "${H0}" = "${H1}" ] || { echo "WARNING: iptables ruleset hash changed during apply (unexpected). Investigate!" >&2; exit 2; }
    echo "APPLY_OK. Kill-switch ruleset unchanged (hash ${H1:0:12})."
    echo "Note: existing TCP connections keep their old congestion control. Restart the tunnel"
    echo "      (launchctl kickstart -k gui/\$UID/com.orca.us-fleet-tunnel on the Mac) to pick up BBR."
    plan
    ;;

  rollback)
    need_root
    [ -f "${SAVED}" ] || { echo "no saved state in ${STATE_DIR}" >&2; exit 1; }
    rm -f "${CONF}" /etc/modules-load.d/orca-bbr.conf
    while IFS= read -r line; do
      k="${line%% = *}"; v="${line#* = }"
      [ "$v" = "n/a" ] && continue
      sysctl -q -w "$k=$v" || true
    done < "${SAVED}"
    read -r IF QD < "${SAVED_QDISC}" || true
    if [ -n "${IF:-}" ]; then
      case "${QD}" in
        *"qdisc mq"*) tc qdisc replace dev "${IF}" root mq || true ;;
        *"qdisc fq_codel"*) tc qdisc replace dev "${IF}" root fq_codel || true ;;
        *"qdisc pfifo_fast"*) tc qdisc replace dev "${IF}" root pfifo_fast || true ;;
        *) tc qdisc del dev "${IF}" root 2>/dev/null || true ;;
      esac
    fi
    rm -rf "${STATE_DIR}"
    echo "ROLLBACK_OK"; plan
    ;;

  *) echo "Usage: $0 [plan|apply|rollback]" >&2; exit 1 ;;
esac
