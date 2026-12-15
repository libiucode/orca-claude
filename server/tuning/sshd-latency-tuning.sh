#!/usr/bin/env bash
# [node1-transport] US host sshd tuning for Orca tunnels and the us-claude CLI.
#
#   sudo ./sshd-latency-tuning.sh plan                  # default: show effective values and the proposed drop-in
#   sudo ./sshd-latency-tuning.sh apply [--no-motd]     # write the drop-in, run sshd -t, reload (sessions survive)
#   sudo ./sshd-latency-tuning.sh rollback              # remove the drop-in (+ restore pam.d/sshd), reload
#
# The drop-in only lowers per-login latency and cleans up dead tunnels faster.
# It does NOT enable new forwarding types, GatewayPorts or listeners: it pins
# GatewayPorts no and AllowStreamLocalForwarding no, so remote forwards can never
# bind publicly. iptables, docker and the kill switch are untouched.
set -euo pipefail

ACTION="${1:-plan}"; shift || true
NO_MOTD=0
[ "${1:-}" = "--no-motd" ] && NO_MOTD=1
DROPIN="/etc/ssh/sshd_config.d/60-orca-latency.conf"
PAM_SSHD="/etc/pam.d/sshd"
PAM_BAK="/etc/pam.d/sshd.pre-node1"

read -r -d '' CONTENT <<'EOF' || true
# [node1-transport] Orca US fleet: low-latency sshd settings. Rollback: rm this file && systemctl reload ssh
# Skip reverse DNS and GSSAPI on every login (each can add one or more RTTs or a timeout).
UseDNS no
GSSAPIAuthentication no
# Reap dead tunnel sessions in ~60s, so orcad WebSockets on the far side are closed
# promptly and Orca reconnects cleanly instead of talking to a half-open channel.
ClientAliveInterval 15
ClientAliveCountMax 4
# ServerAlive/ClientAlive already cover liveness; kernel keepalive (2h) only adds
# spurious resets after short route flaps.
TCPKeepAlive no
# Mark replies (WS frames, Claude stream output) interactive even without a tty.
IPQoS af21 af21
# ControlMaster: up to 32 concurrent channels per multiplexed connection (default 10;
# parallel us-claude/git calls through one master would otherwise hit
# "administratively prohibited").
MaxSessions 32
# 5 nodes dispatching in parallel can open many cold connections at once.
MaxStartups 30:30:100
# Safety pins (security red line): never let a forward bind on a public address.
GatewayPorts no
AllowStreamLocalForwarding no
EOF

show() {
  echo "--- effective (sshd -T) ---"
  sshd -T 2>/dev/null | grep -Ei '^(usedns|gssapiauthentication|clientalive|tcpkeepalive|ipqos|maxsessions|maxstartups|gatewayports|allowtcpforwarding|allowstreamlocalforwarding|ciphers|kexalgorithms) ' || true
  echo "--- Include of sshd_config.d present? ---"
  grep -nE '^\s*Include\s+/etc/ssh/sshd_config.d' /etc/ssh/sshd_config || echo "NO (apply will add it at the top)"
  echo "--- pam_motd (runs update-motd scripts on EVERY ssh exec, incl. us-claude calls) ---"
  grep -nE '^\s*session\s+optional\s+pam_motd' "${PAM_SSHD}" || echo "not active"
  ls /etc/update-motd.d 2>/dev/null | sed 's/^/  update-motd.d: /'
  echo "--- proposed ${DROPIN} ---"; echo "${CONTENT}"
}

case "${ACTION}" in
  plan) show ;;
  apply)
    [ "$(id -u)" -eq 0 ] || { echo "run as root" >&2; exit 1; }
    if ! grep -qE '^\s*Include\s+/etc/ssh/sshd_config.d' /etc/ssh/sshd_config; then
      cp -p /etc/ssh/sshd_config /etc/ssh/sshd_config.pre-node1
      sed -i '1i Include /etc/ssh/sshd_config.d/*.conf' /etc/ssh/sshd_config
    fi
    mkdir -p /etc/ssh/sshd_config.d
    printf '%s\n' "${CONTENT}" > "${DROPIN}"
    if [ "${NO_MOTD}" -eq 1 ] && grep -qE '^\s*session\s+optional\s+pam_motd' "${PAM_SSHD}"; then
      cp -p "${PAM_SSHD}" "${PAM_BAK}"
      sed -i -E 's/^(\s*session\s+optional\s+pam_motd.*)$/# [node1-transport] \1/' "${PAM_SSHD}"
    fi
    if ! sshd -t; then
      rm -f "${DROPIN}"
      [ -f /etc/ssh/sshd_config.pre-node1 ] && cp -p /etc/ssh/sshd_config.pre-node1 /etc/ssh/sshd_config
      [ -f "${PAM_BAK}" ] && cp -p "${PAM_BAK}" "${PAM_SSHD}"
      echo "sshd -t failed; everything reverted." >&2; exit 1
    fi
    # reload (SIGHUP): the listener re-reads config, and established tunnels stay up.
    systemctl reload ssh 2>/dev/null || systemctl reload sshd
    echo "APPLY_OK"; show
    echo "Keep the current SSH session open and test a NEW login before logging out."
    ;;
  rollback)
    [ "$(id -u)" -eq 0 ] || { echo "run as root" >&2; exit 1; }
    rm -f "${DROPIN}"
    [ -f "${PAM_BAK}" ] && mv -f "${PAM_BAK}" "${PAM_SSHD}"
    [ -f /etc/ssh/sshd_config.pre-node1 ] && mv -f /etc/ssh/sshd_config.pre-node1 /etc/ssh/sshd_config
    sshd -t && { systemctl reload ssh 2>/dev/null || systemctl reload sshd; }
    echo "ROLLBACK_OK"
    ;;
  *) echo "Usage: $0 [plan|apply [--no-motd]|rollback]" >&2; exit 1 ;;
esac
