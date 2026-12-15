#!/usr/bin/env bash
# setup-server.sh — Unified one-shot initializer for the Linux VPS host.
#
# Supports two modes:
#   1. --mode single (DEFAULT, Zero Docker):
#        Lightweight single-account setup via server/single/setup-single.sh.
#        Ideal for 1 account & 2C2G+ VPS; ready in ~3 minutes with zero Docker overhead.
#   2. --mode docker-fleet (Advanced Multi-Account Isolation):
#        Full V2.2 isolated Docker fleet with kernel Kill-Switch, Mihomo sidecar,
#        egress-guard circuit breaker, and streaming auto-failover scheduler.
#
# Usage:
#   sudo bash server/setup-server.sh --mode single
#   sudo bash server/setup-server.sh --mode docker-fleet
#   sudo bash server/setup-server.sh --config server/stack.env
#   bash server/setup-server.sh --mode single --config server/stack.example.env --dry-run
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
FLEET_ROOT="${FLEET_ROOT:-/opt/orca-fleet}"

MODE=""
CONFIG_FILE=""
NON_INTERACTIVE="${NON_INTERACTIVE:-0}"
DRY_RUN=0
ENABLE_BBR="${ENABLE_BBR:-1}"
ENABLE_SSHD_TUNING="${ENABLE_SSHD_TUNING:-1}"
ORCA_NODE_IMAGE="${ORCA_NODE_IMAGE:-ghcr.io/libiucode/orca-claude-node:latest}"
ORIG_ARGS=("$@")

usage() {
  cat <<'EOF'
Usage: sudo bash server/setup-server.sh [options]

Options:
  --mode <single|docker-fleet>   Deployment mode (default: single, or MODE in --config)
  --config <path>                Declarative manifest (see server/stack.example.env)
  --non-interactive              Skip interactive prompts and apply manifest/default choices
  --dry-run                      Print deployment plan without modifying the host
  -h, --help                     Show this help

Examples:
  sudo bash server/setup-server.sh --mode single
  sudo bash server/setup-server.sh --mode docker-fleet
  sudo bash server/setup-server.sh --config server/stack.env
EOF
}

# Pre-parse unified flags (preserving ORIG_ARGS for single-mode forwarding)
i=0
while [ "${i}" -lt "${#ORIG_ARGS[@]}" ]; do
  arg="${ORIG_ARGS[$i]}"
  case "${arg}" in
    --mode)
      if [ $((i + 1)) -lt "${#ORIG_ARGS[@]}" ]; then MODE="${ORIG_ARGS[$((i + 1))]}"; fi
      i=$((i + 2))
      ;;
    --config)
      if [ $((i + 1)) -lt "${#ORIG_ARGS[@]}" ]; then CONFIG_FILE="${ORIG_ARGS[$((i + 1))]}"; fi
      i=$((i + 2))
      ;;
    --non-interactive)
      NON_INTERACTIVE=1
      i=$((i + 1))
      ;;
    --dry-run)
      DRY_RUN=1
      i=$((i + 1))
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      i=$((i + 1))
      ;;
  esac
done

CLI_MODE="${MODE}"
if [ -n "${CONFIG_FILE}" ]; then
  if [ ! -f "${CONFIG_FILE}" ]; then
    echo "ERROR: config manifest not found: ${CONFIG_FILE}" >&2
    exit 1
  fi
  # shellcheck disable=SC1090
  . "${CONFIG_FILE}"
fi
[ -n "${CLI_MODE}" ] && MODE="${CLI_MODE}"

say()  { printf '%s\n' "$*"; }
step() { printf '\n=== %s ===\n' "$*"; }
ask()  { local p="$1" d="${2:-}" v=""; read -r -p "${p}${d:+ [${d}]}: " v; printf '%s' "${v:-$d}"; }

if [ -z "${MODE}" ]; then
  if [ "${NON_INTERACTIVE}" = "1" ] || [ "${DRY_RUN}" -eq 1 ] || [ ! -t 0 ]; then
    MODE="single"
  else
    say "Select deployment mode:"
    say "  single       - Single account, ZERO Docker required (recommended for 1 account / 2C2G+ VPS)"
    say "  docker-fleet - Multi-account isolated Docker fleet (Kill-Switch + Mihomo + auto-failover)"
    MODE="$(ask "Mode (single/docker-fleet)" "single")"
  fi
fi

case "${MODE}" in
  single)
    exec bash "${SCRIPT_DIR}/single/setup-single.sh" "${ORIG_ARGS[@]}"
    ;;
  docker-fleet)
    ;;
  *)
    echo "ERROR: invalid --mode '${MODE}' (expected 'single' or 'docker-fleet')" >&2
    exit 1
    ;;
esac

# ---------------------------------------------------------------------------
# Docker Multi-Account Isolated Fleet Mode (V2.2)
# ---------------------------------------------------------------------------
if [ "${DRY_RUN}" -eq 1 ]; then
  step "DRY-RUN: Docker Multi-Account Fleet Setup Plan"
  say "Mode           : docker-fleet (V2.2 isolated containers + Kill-Switch + Mihomo)"
  say "Fleet root     : ${FLEET_ROOT}"
  say "Node image     : ${ORCA_NODE_IMAGE}"
  say "Node count     : ${NODE_COUNT:-5} (base port ${BASE_PORT:-16768})"
  say "Tuning         : BBR=${ENABLE_BBR}, sshd=${ENABLE_SSHD_TUNING}"
  say "DRY_RUN_OK"
  exit 0
fi

if [ "$(id -u)" -ne 0 ]; then
  echo "ERROR: please run as root (sudo bash server/setup-server.sh --mode docker-fleet)" >&2
  exit 1
fi

step "1/6 Checking prerequisites (docker-fleet mode)"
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
  "${FLEET_ROOT}/secrets" \
  "${FLEET_ROOT}/state/locks" \
  "${FLEET_ROOT}/state/runs" \
  "${FLEET_ROOT}/git-relay" \
  "${FLEET_ROOT}/cache"

chmod 700 "${FLEET_ROOT}/mihomo" "${FLEET_ROOT}/secrets"
chown -R 1001:1001 "${FLEET_ROOT}/git-relay"

step "3/6 Installing V2.2 scripts & templates into ${FLEET_ROOT}"
install -m 644 "${SCRIPT_DIR}/Dockerfile" "${FLEET_ROOT}/Dockerfile"
install -m 755 "${SCRIPT_DIR}/entrypoint.sh" "${FLEET_ROOT}/entrypoint.sh"
install -m 644 "${SCRIPT_DIR}/bin/fleet_probe.py" "${FLEET_ROOT}/bin/fleet_probe.py"
for f in "${SCRIPT_DIR}"/bin/*.sh "${SCRIPT_DIR}/bin/fleet-run.py" "${SCRIPT_DIR}/bin/egress-guard.py"; do
  [ -f "$f" ] && install -m 755 "$f" "${FLEET_ROOT}/bin/$(basename "$f")"
done
for f in "${SCRIPT_DIR}"/tuning/*.sh; do
  [ -f "$f" ] && install -m 755 "$f" "${FLEET_ROOT}/tuning/$(basename "$f")"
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
if [ "${NON_INTERACTIVE}" = "1" ] || [ ! -t 0 ]; then
  if [ "${ENABLE_BBR}" = "1" ]; then
    "${FLEET_ROOT}/tuning/sysctl-bbr-tuning.sh" apply || say "WARN: BBR tuning skipped (check kernel support)."
  fi
  if [ "${ENABLE_SSHD_TUNING}" = "1" ]; then
    "${FLEET_ROOT}/tuning/sshd-latency-tuning.sh" apply --no-motd || say "WARN: sshd tuning skipped."
  fi
else
  DO_BBR="$(ask "Apply TCP BBR/fq + low-latency sysctl tuning? (Y/n)" "y")"
  if [[ ! "${DO_BBR}" =~ ^[Nn]$ ]]; then
    "${FLEET_ROOT}/tuning/sysctl-bbr-tuning.sh" apply || say "WARN: BBR tuning skipped (check kernel support)."
  fi
  DO_SSHD="$(ask "Apply sshd low-latency tuning (MaxSessions=32, IPQoS=af21, sshd -t verified)? (Y/n)" "y")"
  if [[ ! "${DO_SSHD}" =~ ^[Nn]$ ]]; then
    "${FLEET_ROOT}/tuning/sshd-latency-tuning.sh" apply --no-motd
  fi
fi

step "6/6 Next steps to launch your docker-fleet"
cat <<EOF
Setup finished! Complete these quick steps:

  1. Place the headless Orca Linux x64 server tarball at:
       ${FLEET_ROOT}/cache/orca-server-linux-x64.tar.gz

  2. Pull the prebuilt GHCR base image (fast, zero compile) OR build locally:
       # Option A (GHCR prebuilt):
       docker pull ${ORCA_NODE_IMAGE} && docker tag ${ORCA_NODE_IMAGE} orca-claude-node:v2
       # Option B (local build):
       cd ${FLEET_ROOT} && docker build -t orca-claude-node:v2 .

  3. Edit ${FLEET_ROOT}/mihomo/config.yaml with your per-node residential proxies
     and start the Mihomo sidecar:
       cd ${FLEET_ROOT} && docker compose up -d mihomo

  4. Add your nodes (example for nodes 1 and 2):
       ${FLEET_ROOT}/bin/add-instance.sh claude-1 16768 America/Los_Angeles http://mihomo:10011
       ${FLEET_ROOT}/bin/check-egress.sh claude-1
       ${FLEET_ROOT}/bin/add-instance.sh claude-2 16769 America/New_York http://mihomo:10012
       ${FLEET_ROOT}/bin/check-egress.sh claude-2

  5. Log in to YOUR OWN Claude account inside each container (once per account):
       docker exec -it -u coder orca-claude-1 bash -lc 'claude auth login'

  6. Lock egress baselines & verify fleet health:
       ${FLEET_ROOT}/bin/egress-guard.sh --lock-baseline
       ${FLEET_ROOT}/bin/fleet-status.sh --check-rtt

  7. Pack a one-line client bundle for any Mac / Linux / Windows machine:
       bash scripts/pack-client.sh --name my-laptop --host root@<VPS_IP> --mode docker-fleet --nodes 5 --scan-host
EOF
