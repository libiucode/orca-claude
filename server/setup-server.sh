#!/usr/bin/env bash
# setup-server.sh — Interactive one-shot initializer for the Linux VPS host.
#
# Run as root on Ubuntu 20.04/22.04/24.04 (or Debian 11/12):
#   sudo bash server/setup-server.sh
#
# What it does:
#   1. Verifies Docker, docker compose, python3, git, and iptables.
#   2. Creates /opt/orca-fleet/{bin,tuning,mihomo,instances,state,git-relay,cache}.
#   3. Installs all V2 fleet scripts, Dockerfile, and hardened entrypoint.sh.
#   4. Installs systemd unit `orca-killswitch.service` so the iptables Kill-Switch
#      survives host reboots.
#   5. Optionally applies BBR/fq TCP tuning and sshd low-latency tuning.
#   6. Guides you to build `orca-claude-node:v2`, start `orca-mihomo`, and add node 1..N.
set -euo pipefail

if [ "$(id -u)" -ne 0 ]; then
  echo "ERROR: please run as root (sudo bash server/setup-server.sh)" >&2
  exit 1
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
FLEET_ROOT="${FLEET_ROOT:-/opt/orca-fleet}"

say()  { printf '%s\n' "$*"; }
step() { printf '\n=== %s ===\n' "$*"; }
ask()  { local p="$1" d="${2:-}" v=""; read -r -p "${p}${d:+ [${d}]}: " v; printf '%s' "${v:-$d}"; }

step "1/6 Checking prerequisites"
for cmd in docker python3 git iptables; do
  if ! command -v "${cmd}" >/dev/null 2>&1; then
    echo "ERROR: missing required command '${cmd}'. Please install it first." >&2
    exit 1
  fi
done
if ! docker compose version >/dev/null 2>&1; then
  echo "ERROR: 'docker compose' plugin not found. Install docker-compose-plugin first." >&2
  exit 1
fi
say "Docker: $(docker --version)"
say "Python: $(python3 --version)"

step "2/6 Creating ${FLEET_ROOT} directory layout"
mkdir -p \
  "${FLEET_ROOT}/bin" \
  "${FLEET_ROOT}/tuning" \
  "${FLEET_ROOT}/mihomo" \
  "${FLEET_ROOT}/instances" \
  "${FLEET_ROOT}/state/locks" \
  "${FLEET_ROOT}/state/runs" \
  "${FLEET_ROOT}/git-relay" \
  "${FLEET_ROOT}/cache"

chmod 700 "${FLEET_ROOT}/mihomo"
chown -R 1001:1001 "${FLEET_ROOT}/git-relay"

step "3/6 Installing V2 scripts & templates into ${FLEET_ROOT}"
install -m 644 "${SCRIPT_DIR}/Dockerfile" "${FLEET_ROOT}/Dockerfile"
install -m 755 "${SCRIPT_DIR}/entrypoint.sh" "${FLEET_ROOT}/entrypoint.sh"
install -m 644 "${SCRIPT_DIR}/bin/fleet_probe.py" "${FLEET_ROOT}/bin/fleet_probe.py"
for f in "${SCRIPT_DIR}"/bin/*.sh "${SCRIPT_DIR}/bin/fleet-run.py"; do
  install -m 755 "$f" "${FLEET_ROOT}/bin/$(basename "$f")"
done
for f in "${SCRIPT_DIR}"/tuning/*.sh; do
  install -m 755 "$f" "${FLEET_ROOT}/tuning/$(basename "$f")"
done

if [ ! -f "${FLEET_ROOT}/docker-compose.yml" ]; then
  cp "${SCRIPT_DIR}/docker-compose.example.yml" "${FLEET_ROOT}/docker-compose.yml"
  say "Created ${FLEET_ROOT}/docker-compose.yml from template."
else
  say "Kept existing ${FLEET_ROOT}/docker-compose.yml (not overwritten)."
fi

if [ ! -f "${FLEET_ROOT}/mihomo/config.yaml" ]; then
  cp "${SCRIPT_DIR}/mihomo/config.example.yaml" "${FLEET_ROOT}/mihomo/config.yaml"
  chmod 600 "${FLEET_ROOT}/mihomo/config.yaml"
  say "Created ${FLEET_ROOT}/mihomo/config.yaml — IMPORTANT: edit it with your real per-node proxies!"
else
  say "Kept existing ${FLEET_ROOT}/mihomo/config.yaml (not overwritten)."
fi

step "4/6 Installing persistent systemd Kill-Switch service"
cat > /etc/systemd/system/orca-killswitch.service <<EOF
[Unit]
Description=Orca Claude Fleet Kernel Kill-Switch (block direct container egress)
After=docker.service network-online.target
Requires=docker.service

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=${FLEET_ROOT}/bin/apply-killswitch.sh

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
systemctl enable orca-killswitch.service
"${FLEET_ROOT}/bin/apply-killswitch.sh"

step "5/6 Optional host transport tuning (BBR/fq + sshd low-latency)"
if [ -t 0 ]; then
  DO_BBR="$(ask "Apply TCP BBR/fq + low-latency sysctl tuning? (y/N)" "y")"
  if [[ "${DO_BBR}" =~ ^[Yy]$ ]]; then
    "${FLEET_ROOT}/tuning/sysctl-bbr-tuning.sh" apply || say "WARN: BBR tuning skipped (check kernel support)."
  fi
  DO_SSHD="$(ask "Apply sshd low-latency tuning (MaxSessions=32, IPQoS=af21, sshd -t verified)? (y/N)" "y")"
  if [[ "${DO_SSHD}" =~ ^[Yy]$ ]]; then
    "${FLEET_ROOT}/tuning/sshd-latency-tuning.sh" apply --no-motd
  fi
else
  say "Non-interactive shell detected; run tuning scripts manually when ready:"
  say "  ${FLEET_ROOT}/tuning/sysctl-bbr-tuning.sh apply"
  say "  ${FLEET_ROOT}/tuning/sshd-latency-tuning.sh apply --no-motd"
fi

step "6/6 Next steps to launch your fleet"
cat <<EOF
Setup finished! Complete these 4 quick steps:

  1. Place the headless Orca Linux x64 server tarball at:
       ${FLEET_ROOT}/cache/orca-server-linux-x64.tar.gz
     (Download the Linux x64 server release matching your Orca desktop app.)

  2. Build the hardened node image:
       cd ${FLEET_ROOT} && docker build -t orca-claude-node:v2 .

  3. Edit ${FLEET_ROOT}/mihomo/config.yaml with your per-node residential proxies
     and start the Mihomo sidecar:
       cd ${FLEET_ROOT} && docker compose up -d mihomo

  4. Add your nodes (example for nodes 1 and 2):
       ${FLEET_ROOT}/bin/add-instance.sh claude-1 16768 America/Los_Angeles http://mihomo:10011
       ${FLEET_ROOT}/bin/check-egress.sh claude-1
       ${FLEET_ROOT}/bin/add-instance.sh claude-2 16769 America/New_York http://mihomo:10012
       ${FLEET_ROOT}/bin/check-egress.sh claude-2

  5. Log in to Claude inside each container (once per account):
       docker exec -it -u coder orca-claude-1 bash -lc 'claude auth login'

  6. Verify fleet health & real RTT:
       ${FLEET_ROOT}/bin/fleet-status.sh --check-rtt
EOF
