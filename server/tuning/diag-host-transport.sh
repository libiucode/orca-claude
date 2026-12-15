#!/usr/bin/env bash
# [node1-transport] READ-ONLY transport diagnostics on the US host (or inside an
# orca-claude-N container: the per-container parts still apply).
# It changes nothing: it only reads sysctls, qdiscs, sshd -T and per-socket TCP_INFO.
#   sudo ./diag-host-transport.sh            # summary
#   sudo ./diag-host-transport.sh --watch 30 # sample sshd tunnel sockets for 30s (retransmits/rtt drift)
set -uo pipefail

WATCH=0
[ "${1:-}" = "--watch" ] && WATCH="${2:-30}"

hr() { printf '\n=== %s ===\n' "$*"; }

hr "kernel / TCP sysctls"
uname -r
for k in net.ipv4.tcp_congestion_control net.ipv4.tcp_available_congestion_control net.core.default_qdisc \
         net.ipv4.tcp_slow_start_after_idle net.ipv4.tcp_notsent_lowat net.ipv4.tcp_mtu_probing \
         net.ipv4.tcp_rmem net.ipv4.tcp_wmem net.core.rmem_max net.core.wmem_max net.ipv4.tcp_ecn; do
  printf '%-44s %s\n' "$k" "$(sysctl -n "$k" 2>/dev/null | tr '\t' ' ' || echo n/a)"
done

hr "WAN qdisc"
IF="$(ip -o route get 1.1.1.1 2>/dev/null | sed -n 's/.* dev \([^ ]*\).*/\1/p')"
echo "dev=${IF:-?}"; [ -n "${IF}" ] && tc -s qdisc show dev "${IF}" 2>/dev/null | head -8

hr "sshd effective config (latency relevant)"
sshd -T 2>/dev/null | grep -Ei '^(usedns|gssapiauthentication|clientalive|tcpkeepalive|ipqos|maxsessions|maxstartups|gatewayports|allowtcpforwarding) ' || echo "(sshd -T needs root / not on host)"
grep -nE '^\s*session\s+optional\s+pam_motd' /etc/pam.d/sshd 2>/dev/null && echo "  -> pam_motd runs update-motd.d on every ssh exec (adds 50ms-1s+ to every us-claude call)"

hr "listeners on Orca ports (must all be 127.0.0.1 on the host)"
ss -ltnH '( sport >= :16768 and sport <= :16772 ) or sport = :18790' 2>/dev/null | awk '{print "  "$4}'
ss -ltnH '( sport >= :16768 and sport <= :16772 ) or sport = :18790' 2>/dev/null | awk '{print $4}' | grep -vE '^(127\.0\.0\.1|\[::1\]):' | grep -q . \
  && echo "  !! non-loopback listener found on an Orca port (on the HOST this violates the red line; inside a container 0.0.0.0 is expected)"

hr "sshd tunnel sockets: rtt / retrans / cwnd / unsent queue"
# One line per established sshd TCP connection (the cross-ocean legs).
ss -tinpH state established '( sport = :22 )' 2>/dev/null | awk '
  /^[0-9]/ || /^ *[0-9]+ +[0-9]+ / {peer=$4; sendq=$2; next}
  /rtt:/ {
    rtt=""; rv=""; cw=""; rx=""; cc=""; nu="";
    for (i=1;i<=NF;i++){
      if ($i ~ /^rtt:/) rtt=$i; if ($i ~ /^cwnd:/) cw=$i; if ($i ~ /^retrans:/) rx=$i;
      if ($i ~ /^(cubic|bbr|reno)$/) cc=$i; if ($i ~ /^notsent:/) nu=$i; if ($i ~ /^bytes_retrans:/) rv=$i;
    }
    printf "  %-22s %-6s %-18s %-10s %-14s %-20s sendq=%s %s\n", peer, cc, rtt, cw, rx, rv, sendq, nu
  }'
echo "  (rtt:avg/var in ms. Many retrans plus a large sendq/notsent means queueing delay and HoL blocking on that tunnel.)"

hr "Orca port forwards per sshd connection (how many WS ride one TCP)"
ss -tnpH state established '( dport >= :16768 and dport <= :16772 ) or dport = :18790' 2>/dev/null \
  | grep -oE 'users:\(\("[^"]+",pid=[0-9]+' | sort | uniq -c | sed 's/^/  /'

hr "docker-proxy hop (userland copy between sshd and container)"
pgrep -af docker-proxy 2>/dev/null | grep -E '1676[8-9]|1677[0-2]|18790' | sed 's/^/  /' || echo "  none / not on host"

if [ "${WATCH}" -gt 0 ]; then
  hr "watch ${WATCH}s: TCP retransmit counters (host-wide)"
  a="$(nstat -az TcpRetransSegs TcpExtTCPLostRetransmit TcpExtTCPTimeouts 2>/dev/null)"
  sleep "${WATCH}"
  b="$(nstat -az TcpRetransSegs TcpExtTCPLostRetransmit TcpExtTCPTimeouts 2>/dev/null)"
  paste <(echo "$a") <(echo "$b") | awk 'NF>=4 && $1==$4 {printf "  %-28s +%d\n", $1, $5-$2}'
fi
