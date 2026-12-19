#!/usr/bin/env bash
# run-all.sh — Offline test runner for orca-claude (no Docker, no real SSH, no LLM calls).
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "${ROOT}"

echo "=== 1/7 Shell syntax checks (bash -n) ==="
for script in \
  "${ROOT}"/server/entrypoint.sh \
  "${ROOT}"/server/isolated/build-image.sh \
  "${ROOT}"/server/isolated/orca-{daily,daily-ssh,quota-read} \
  "${ROOT}"/server/setup-server.sh \
  "${ROOT}"/server/single/*.sh \
  "${ROOT}"/server/bin/fleet-status.sh \
  "${ROOT}"/server/bin/fleet-pick.sh \
  "${ROOT}"/server/bin/fleet-repos.sh \
  "${ROOT}"/server/bin/fleet-run.sh \
  "${ROOT}"/server/bin/fleet-runs.sh \
  "${ROOT}"/server/bin/fleet-cooldown.sh \
  "${ROOT}"/server/bin/egress-probe.sh \
  "${ROOT}"/server/bin/egress-guard.sh \
  "${ROOT}"/server/bin/apply-killswitch.sh \
  "${ROOT}"/server/bin/add-instance.sh \
  "${ROOT}"/server/bin/set-proxy.sh \
  "${ROOT}"/server/bin/check-egress.sh \
  "${ROOT}"/server/bin/pair-code.sh \
  "${ROOT}"/server/tuning/*.sh \
  "${ROOT}"/client/orca-claude.sh \
  "${ROOT}"/client/install-bundle.sh \
  "${ROOT}"/client/macos/*.sh \
  "${ROOT}"/client/linux/*.sh \
  "${ROOT}"/client/windows/install-wsl.sh \
  "${ROOT}"/scripts/secret-scan.sh \
  "${ROOT}"/scripts/pack-client.sh \
  "${ROOT}"/scripts/init-firefox-signin-profile.sh \
  "${ROOT}"/tests/test_client_cli.sh \
  "${ROOT}"/tests/test_single_mode_and_delivery.sh; do
    bash -n "$script"
  done
echo "ok   - all shell scripts passed bash -n"

echo "=== 2/7 Python bytecode compilation (py_compile) ==="
python3 -m py_compile \
  "${ROOT}"/server/bin/fleet_*.py "${ROOT}"/client/fleet_*.py \
  "${ROOT}/server/bin/fleet-run.py" \
  "${ROOT}/server/bin/egress-guard.py" \
  "${ROOT}/server/bin/mihomo_config_check.py" \
  "${ROOT}/server/bin/local-doh-dns.py" \
  "${ROOT}/server/bin/orca-supervisor.py" \
  "${ROOT}/server/bin/handoff-wip.sh" \
  "${ROOT}/tests/test_fleet_probe_rtt.py" \
  "${ROOT}/tests/test_egress_guard.py" \
  "${ROOT}/tests/test_local_doh_dns.py" \
  "${ROOT}/tests/test_fleet_run.py" \
  "${ROOT}/tests/test_windows_ps_lint.py" \
  "${ROOT}/tests/test_v24_neutralization_and_protocol.py" \
  "${ROOT}/tests/test_v25_hardening.py" \
  "${ROOT}/tests/test_v26_supervisor_and_hardening.py" \
  "${ROOT}/tests/test_v27_firefox_and_contracts.py" \
  "${ROOT}/tests/test_v28_hardening.py" \
  "${ROOT}/tests/test_v281_convergence.py" \
  "${ROOT}/tests/test_v282_signoff.py" \
  "${ROOT}/tests/test_v29_cage027_sync.py"
echo "ok   - all Python scripts compiled cleanly"

echo "=== 3/7 Fleet probe + egress-guard + local-doh-dns + v2.4..v2.8.2 unit tests ==="
python3 -m unittest \
  tests/test_site.py \
  tests/test_isolation.py \
  tests/test_fleet_probe_rtt.py \
  tests/test_egress_guard.py \
  tests/test_local_doh_dns.py \
  tests/test_v24_neutralization_and_protocol.py \
  tests/test_v25_hardening.py \
  tests/test_v26_supervisor_and_hardening.py \
  tests/test_v27_firefox_and_contracts.py \
  tests/test_v28_hardening.py \
  tests/test_v281_convergence.py \
  tests/test_v282_signoff.py \
  tests/test_v29_cage027_sync.py -v

echo "=== 4/7 Fleet runtime, secrets hygiene & signal cleanup tests ==="
python3 -W error::ResourceWarning -m unittest tests/test_fleet_run.py

echo "=== 5/7 Client CLI closed-loop tests & Windows PowerShell lint ==="
bash "${ROOT}/tests/test_client_cli.sh"
python3 "${ROOT}/tests/test_windows_ps_lint.py"

echo "=== 6/7 Single-account mode, bundle delivery, doctor & GHCR workflow tests ==="
bash "${ROOT}/tests/test_single_mode_and_delivery.sh"

echo "=== 7/7 UsageHub dashboard & quota-bridge unit tests (npm test) ==="
if command -v node >/dev/null 2>&1 && [ -d "${ROOT}/usage-hub" ]; then
  (cd "${ROOT}/usage-hub" && env -u NO_COLOR npm test)
else
  echo "SKIP: node not installed"
fi

echo ""
echo "ALL_OFFLINE_TESTS_PASSED"
