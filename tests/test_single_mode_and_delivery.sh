#!/usr/bin/env bash
# Offline tests for:
#   1. Dockerless single-account mode (server/single/setup-single.sh & server/setup-server.sh)
#   2. Turnkey client packager & non-interactive bundle installer (pack-client.sh + install-bundle.sh)
#   3. Dual-mode CLI & `orca-claude doctor [--json]` in both single and docker-fleet modes
#   4. GHCR workflow YAML validation (.github/workflows/publish-images.yml)
set -u

HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "${HERE}/.." && pwd)"
T="$(mktemp -d)"
trap 'rm -rf "$T"' EXIT

PASS=0; FAIL=0
ok()    { PASS=$((PASS + 1)); echo "ok   - $1"; }
bad()   { FAIL=$((FAIL + 1)); echo "FAIL - $1"; }
check() { if eval "$2"; then ok "$1"; else bad "$1"; fi; }

perm_octal() {
  stat -c %a "$1" 2>/dev/null || stat -f %Lp "$1" 2>/dev/null || echo ""
}

# ---------------------------------------------------------------------------
# 1. Single-mode setup syntax, bash 3.2 checks, and dry-run unit rendering
# ---------------------------------------------------------------------------
check "setup-single.sh bash -n" "bash -n '${ROOT}/server/single/setup-single.sh'"
check "single-status/run/pair bash -n" "bash -n '${ROOT}/server/single/single-status.sh' '${ROOT}/server/single/single-run.sh' '${ROOT}/server/single/single-pair-code.sh'"
check "pack-client.sh bash 3.2 clean" "! grep -v '^ *#' '${ROOT}/scripts/pack-client.sh' | grep -nE '(^|[^a-z])(mapfile|readarray|declare -A|wait -n|local -n)([^a-z]|$)'"
check "install-bundle.sh bash 3.2 clean" "! grep -v '^ *#' '${ROOT}/client/install-bundle.sh' | grep -nE '(^|[^a-z])(mapfile|readarray|declare -A|wait -n|local -n)([^a-z]|$)'"

DRY_OUT="$T/single-dry"
DRY_LOG="$(bash "${ROOT}/server/setup-server.sh" --mode single --config "${ROOT}/server/stack.example.env" --enable-usage-hub --dry-run --out-dir "${DRY_OUT}" 2>&1)"
DRY_RC=$?
check "setup-server.sh --mode single --dry-run rc0" "[ ${DRY_RC} -eq 0 ] && grep -q 'DRY_RUN_OK' <<< \"\$DRY_LOG\""
check "single dry-run renders orca-single.service" "[ -f '${DRY_OUT}/orca-single.service' ]"
check "orca-single.service binds strictly 127.0.0.1 and disables autoupdater" \
  "grep -q -- '--bind 127.0.0.1 --port 16768 --pairing-address 127.0.0.1' '${DRY_OUT}/orca-single.service' && grep -q 'DISABLE_AUTOUPDATER=1' '${DRY_OUT}/orca-single.service' && grep -q 'Restart=always' '${DRY_OUT}/orca-single.service' && grep -q 'EnvironmentFile=-/etc/orca-single/proxy.env' '${DRY_OUT}/orca-single.service'"
check "orca-single.service runs as non-root coder with NoNewPrivileges" \
  "grep -q '^User=coder$' '${DRY_OUT}/orca-single.service' && grep -q 'NoNewPrivileges=true' '${DRY_OUT}/orca-single.service' && grep -q 'ORCA_SESSION_LOCK_FILE=/run/fleet-control/session.lock' '${DRY_OUT}/orca-single.service' && grep -q '^ExecStartPre=+' '${DRY_OUT}/orca-single.service'"
check "single dry-run renders unified ORCA_SESSION_LOCK_FILE in single.conf and tmpfiles" \
  "grep -q 'ORCA_SESSION_LOCK_FILE=\"/run/fleet-control/session.lock\"' '${DRY_OUT}/single.conf' && [ -f '${DRY_OUT}/orca-single-tmpfiles.conf' ] && grep -q 'f /run/fleet-control/session.lock 0644 root root -' '${DRY_OUT}/orca-single-tmpfiles.conf'"
check "single dry-run renders pure-Node orca-usage-hub-native.service" \
  "[ -f '${DRY_OUT}/orca-usage-hub-native.service' ] && grep -q 'HOST=127.0.0.1' '${DRY_OUT}/orca-usage-hub-native.service' && grep -q 'PORT=18790' '${DRY_OUT}/orca-usage-hub-native.service' && grep -q 'ORCA_SESSION_LOCK_FILE=/run/fleet-control/session.lock' '${DRY_OUT}/orca-usage-hub-native.service' && grep -q 'USAGE_HUB_SESSION_LOCK_FILE=/run/fleet-control/session.lock' '${DRY_OUT}/orca-usage-hub-native.service' && grep -q 'src/server.mjs' '${DRY_OUT}/orca-usage-hub-native.service'"

FLEET_DRY="$(bash "${ROOT}/server/setup-server.sh" --mode docker-fleet --config "${ROOT}/server/stack.example.env" --dry-run 2>&1)"
check "setup-server.sh --mode docker-fleet --dry-run rc0" "[ $? -eq 0 ] && grep -q 'DRY_RUN_OK' <<< \"\$FLEET_DRY\""

# ---------------------------------------------------------------------------
# 2. pack-client.sh + install-bundle.sh end-to-end offline tests
# ---------------------------------------------------------------------------
BUNDLES_OUT="$T/bundles"
PACK_LOG="$(bash "${ROOT}/scripts/pack-client.sh" \
  --name alice-mac \
  --host root@203.0.113.10 \
  --mode single \
  --base-port 16768 \
  --extra-ports "18790" \
  --host-key "203.0.113.10 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFakeHostKeyForOfflineTestingOnly" \
  --out-dir "${BUNDLES_OUT}" 2>&1)"
PACK_RC=$?
check "pack-client.sh (single) rc0" "[ ${PACK_RC} -eq 0 ] && grep -q 'PACK_CLIENT_OK' <<< \"\$PACK_LOG\""
check "pack-client.sh emits .tar.gz and .zip" "[ -f '${BUNDLES_OUT}/orca-client-alice-mac.tar.gz' ] && [ -f '${BUNDLES_OUT}/orca-client-alice-mac.zip' ]"
check "authorized_keys snippet has no-pty and permitopen for 16768 & 18790" \
  "grep -q 'no-pty,' '${BUNDLES_OUT}/orca-client-alice-mac.authorized_keys.snippet' && grep -q 'permitopen=\"127.0.0.1:16768\"' '${BUNDLES_OUT}/orca-client-alice-mac.authorized_keys.snippet' && grep -q 'permitopen=\"127.0.0.1:18790\"' '${BUNDLES_OUT}/orca-client-alice-mac.authorized_keys.snippet'"

# Unpack tarball and run install-bundle.sh offline
UNPACK_DIR="$T/unpack"
mkdir -p "${UNPACK_DIR}"
tar -C "${UNPACK_DIR}" -xzf "${BUNDLES_OUT}/orca-client-alice-mac.tar.gz"
check "unpacked bundle contains config.env, config.ps1, keypair, and installers" \
  "[ -f '${UNPACK_DIR}/orca-client-alice-mac/config.env' ] && [ -f '${UNPACK_DIR}/orca-client-alice-mac/config.ps1' ] && [ -f '${UNPACK_DIR}/orca-client-alice-mac/keys/id_ed25519' ] && [ -f '${UNPACK_DIR}/orca-client-alice-mac/install-bundle.sh' ] && [ -f '${UNPACK_DIR}/orca-client-alice-mac/install-bundle.ps1' ]"

FAKE_HOME="$T/client-home"
mkdir -p "${FAKE_HOME}"
INST_CFG="${FAKE_HOME}/.config/orca-claude"
INST_BIN="${FAKE_HOME}/.local/bin"
INST_LOG="$(HOME="${FAKE_HOME}" bash "${UNPACK_DIR}/orca-client-alice-mac/install-bundle.sh" \
  --config-dir "${INST_CFG}" \
  --bin-dir "${INST_BIN}" \
  --skip-tunnels --skip-pair --skip-cusage --skip-doctor --no-path-edit 2>&1)"
INST_RC=$?
check "install-bundle.sh rc0 (offline)" "[ ${INST_RC} -eq 0 ]"
check "installed private key exists with 600 permissions" "[ -f '${INST_CFG}/id_ed25519' ] && [ \"\$(perm_octal '${INST_CFG}/id_ed25519')\" = '600' ]"
check "installed config.env has 600 perms and ORCA_FLEET_MODE=single" "[ \"\$(perm_octal '${INST_CFG}/config.env')\" = '600' ] && grep -q 'ORCA_FLEET_MODE=\"single\"' '${INST_CFG}/config.env'"
check "installed known_hosts copied with 600 perms" "[ \"\$(perm_octal '${INST_CFG}/known_hosts')\" = '600' ] && grep -q '203.0.113.10' '${INST_CFG}/known_hosts'"
check "installed orca-claude CLI executable" "[ -x '${INST_BIN}/orca-claude' ]"

# Every fleet bundle requires an explicit host pin and two independent identities.
ssh-keygen -q -t ed25519 -N "" -f "$T/test-server"
printf '203.0.113.10 %s\n' "$(cat "$T/test-server.pub")" > "$T/known_hosts"
bash "$ROOT/scripts/pack-client.sh" --mode docker-fleet --host test.invalid --name no-pin --out-dir "$T" >/dev/null 2>&1
check "fleet rejects missing host pin" "[ $? -ne 0 ] && [ ! -e '$T/orca-client-no-pin.tar.gz' ]"

bash "${ROOT}/scripts/pack-client.sh" \
  --name fleet-pc --known-hosts "$T/known_hosts" \
  --host root@203.0.113.10 \
  --mode docker-fleet \
  --nodes 5 \
  --no-zip \
  --out-dir "${BUNDLES_OUT}" >/dev/null 2>&1
check "pack-client.sh (docker-fleet) includes 5 permitopen ports" \
  "grep -q 'permitopen=\"127.0.0.1:16768\"' '${BUNDLES_OUT}/orca-client-fleet-pc.authorized_keys.snippet' && grep -q 'permitopen=\"127.0.0.1:16772\"' '${BUNDLES_OUT}/orca-client-fleet-pc.authorized_keys.snippet'"

# ---------------------------------------------------------------------------
tar -C "$T" -xzf "$BUNDLES_OUT/orca-client-fleet-pc.tar.gz"
managed="$T/orca-client-fleet-pc"
client="$T/managed"
HOME="$client" XDG_CONFIG_HOME="$client/.config" bash "$ROOT/client/linux/install-linux.sh" --bundle-dir "$managed" \
  --skip-tunnels --skip-pair --skip-cusage --skip-doctor --no-path-edit >"$T/managed-log" 2>&1
check "managed device install" "[ $? -eq 0 ] && [ -f '$client/.config/orca-claude/isolated.json' ]"
cat > "$T/verify-device.py" <<'PY'
import json,pathlib,sys
d=pathlib.Path(sys.argv[1])/".config/orca-claude"
profile=json.loads((d/"isolated.json").read_text())
assert profile["endpoint"]=="orcaops@203.0.113.10" and len(profile["ports"])==5
assert "orcatunnel@" in (d/"config.env").read_text()
assert (d/"ops").read_bytes() != (d/"id_ed25519").read_bytes()
for x in ("ops","isolated.json","id_ed25519","known_hosts"):
    assert (d/x).stat().st_mode & 0o777 == 0o600
PY
check "separate device keys and ACLs" "python3 '$T/verify-device.py' '$client'"
: > "$managed/known_hosts"
HOME="$T/denied" XDG_CONFIG_HOME="$T/denied/.config" bash "$managed/install-bundle.sh" \
  --skip-tunnels --skip-pair --skip-cusage --skip-doctor --no-path-edit >/dev/null 2>&1
check "no key installed before pin validation" "[ $? -ne 0 ] && [ ! -e '$T/denied/.config/orca-claude/id_ed25519' ]"

# 3. orca-claude doctor & dual-mode CLI tests (single + docker-fleet mocks)
# ---------------------------------------------------------------------------
MOCK_DIR="$T/mocks"
mkdir -p "${MOCK_DIR}"

# Mock remote SSH double supporting doctor probes in both single & docker-fleet modes
cat > "${MOCK_DIR}/mock-ssh.sh" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
CMD="$1"
echo "${CMD}" >> "${MOCK_SSH_LOG:-/dev/null}"
case "${CMD}" in
  *"echo ORCA_SSH_OK"*)
    [ "${MOCK_SSH_FAIL:-0}" = "1" ] && exit 255
    echo "ORCA_SSH_OK"
    ;;
  *"single-status.sh"*)
    if [ "${MOCK_SINGLE_FAIL:-0}" = "1" ]; then
      echo '{"mode":"single","env_name":"us-claude-1","user":"coder","port":16768,"service":"orca-single.service","service_state":"inactive","loopback_listening":false,"public_exposed":false,"claude_version":"","claude_auth":"not_logged_in","ready":false}'
    elif [ "${MOCK_SINGLE_UNAUTH:-0}" = "1" ]; then
      echo '{"mode":"single","env_name":"us-claude-1","user":"coder","port":16768,"service":"orca-single.service","service_state":"active","loopback_listening":true,"public_exposed":false,"claude_version":"1.0.50","claude_auth":"not_logged_in","ready":true}'
    else
      echo '{"mode":"single","env_name":"us-claude-1","user":"coder","port":16768,"service":"orca-single.service","service_state":"active","loopback_listening":true,"public_exposed":false,"claude_version":"1.0.50","claude_auth":"logged_in","ready":true}'
    fi
    ;;
  *"single-pair-code.sh"*)
    echo "orca://pair?code=SINGLE_TEST_CODE_123"
    ;;
  *"single-run.sh"*)
    cat >/dev/null
    echo "SINGLE_STREAM_OK"
    ;;
  *"fleet-status.sh"*)
    if [ "${MOCK_FLEET_FAIL:-0}" = "1" ]; then
      echo '{"killswitch_active":false,"mihomo_status":"exited","instances":[{"instance":"claude-1","eligible":false,"status":"DOWN"}]}'
    else
      echo '{"killswitch_active":true,"mihomo_status":"running","instances":[{"instance":"claude-1","eligible":true,"status":"READY"},{"instance":"claude-2","eligible":true,"status":"READY"}]}'
    fi
    ;;
  *"egress-guard.sh --status-summary"*)
    if [ "${MOCK_PREFLIGHT_STATE:-skip}" = "pass" ]; then
      echo '{"ok":true,"hasPreflight":true,"baselineNodeCount":2,"preflight":{"ok":true,"country":"US","dohReachable":true,"splitRoutingDetected":false,"recommendedTz":"America/Los_Angeles","checked_at":"2026-12-16T00:00:00Z"}}'
    elif [ "${MOCK_PREFLIGHT_STATE:-skip}" = "warn" ]; then
      echo '{"ok":true,"hasPreflight":false,"baselineNodeCount":0,"preflight":null}'
    else
      echo "OK"
    fi
    ;;
  *)
    echo "OK"
    ;;
esac
EOF
chmod 755 "${MOCK_DIR}/mock-ssh.sh"

# Mock local orca CLI
cat > "${MOCK_DIR}/mock-orca" <<'EOF'
#!/usr/bin/env bash
case "$1" in
  environment)
    if [ "${2:-}" = "list" ]; then
      echo '{"result":{"environments":[{"name":"us-claude-1"},{"name":"us-claude-2"}]}}'
    else
      echo '{"ok":true}'
    fi
    ;;
  *) echo '{"ok":true}' ;;
esac
EOF
chmod 755 "${MOCK_DIR}/mock-orca"

# Prepare valid 600 key + known_hosts for doctor tests
DOC_CFG_DIR="$T/doc-cfg"
mkdir -p "${DOC_CFG_DIR}"
cp "${INST_CFG}/id_ed25519" "${DOC_CFG_DIR}/id_ed25519"
chmod 600 "${DOC_CFG_DIR}/id_ed25519"
echo "203.0.113.10 ssh-ed25519 AAAAFake" > "${DOC_CFG_DIR}/known_hosts"
chmod 600 "${DOC_CFG_DIR}/known_hosts"

cat > "${DOC_CFG_DIR}/single.env" <<EOF
ORCA_FLEET_MODE="single"
ORCA_FLEET_HOST="root@203.0.113.10"
ORCA_FLEET_SSH_KEY="${DOC_CFG_DIR}/id_ed25519"
ORCA_FLEET_KNOWN_HOSTS="${DOC_CFG_DIR}/known_hosts"
ORCA_FLEET_BASE_PORT=16768
ORCA_FLEET_NODE_COUNT=1
ORCA_SINGLE_ENV_NAME="us-claude-1"
ORCA_CLI_COMMAND="${MOCK_DIR}/mock-orca"
EOF

cat > "${DOC_CFG_DIR}/fleet.env" <<EOF
ORCA_FLEET_MODE="docker-fleet"
ORCA_FLEET_HOST="root@203.0.113.10"
ORCA_FLEET_SSH_KEY="${DOC_CFG_DIR}/id_ed25519"
ORCA_FLEET_KNOWN_HOSTS="${DOC_CFG_DIR}/known_hosts"
ORCA_FLEET_BASE_PORT=16768
ORCA_FLEET_NODE_COUNT=2
ORCA_CLI_COMMAND="${MOCK_DIR}/mock-orca"
EOF

CLI="${ROOT}/client/orca-claude.sh"
SSH_LOG="$T/mock-ssh.log"

# 3a. doctor single PASS (including egress_preflight summary PASS & SKIP resilience)
DOC_S_PASS="$(ORCA_CLAUDE_CONFIG="${DOC_CFG_DIR}/single.env" ORCA_CLAUDE_SSH="${MOCK_DIR}/mock-ssh.sh" MOCK_SSH_LOG="${SSH_LOG}" MOCK_PREFLIGHT_STATE="pass" ORCA_DOCTOR_LISTENING_PORTS="127.0.0.1:16768" bash "${CLI}" doctor --json)"
RC=$?
check "doctor (single PASS) rc0 & ok=true with egress_preflight PASS" "[ ${RC} -eq 0 ] && python3 -c 'import json,sys; d=json.loads(sys.argv[1]); assert d[\"ok\"] and d[\"mode\"]==\"single\" and d[\"fail\"]==0 and len(d[\"checks\"])==7 and any(c[\"id\"]==\"egress_preflight\" and c[\"status\"]==\"PASS\" for c in d[\"checks\"])' \"\$DOC_S_PASS\""

DOC_S_SKIP="$(ORCA_CLAUDE_CONFIG="${DOC_CFG_DIR}/single.env" ORCA_CLAUDE_SSH="${MOCK_DIR}/mock-ssh.sh" MOCK_PREFLIGHT_STATE="skip" ORCA_DOCTOR_LISTENING_PORTS="127.0.0.1:16768" bash "${CLI}" doctor --json)"
RC=$?
check "doctor (single preflight unavailable -> SKIP, no crash)" "[ ${RC} -eq 0 ] && python3 -c 'import json,sys; d=json.loads(sys.argv[1]); assert d[\"ok\"] and d[\"fail\"]==0 and any(c[\"id\"]==\"egress_preflight\" and c[\"status\"]==\"SKIP\" for c in d[\"checks\"])' \"\$DOC_S_SKIP\""

# 3b. doctor single WARN (not logged in yet -> rc0, warn >= 1, self-login hint)
DOC_S_WARN="$(ORCA_CLAUDE_CONFIG="${DOC_CFG_DIR}/single.env" ORCA_CLAUDE_SSH="${MOCK_DIR}/mock-ssh.sh" MOCK_SINGLE_UNAUTH=1 ORCA_DOCTOR_LISTENING_PORTS="127.0.0.1:16768" bash "${CLI}" doctor --json)"
RC=$?
check "doctor (single not_logged_in -> WARN, rc0)" "[ ${RC} -eq 0 ] && python3 -c 'import json,sys; d=json.loads(sys.argv[1]); assert d[\"ok\"] and d[\"warn\"]>=1 and any(c[\"id\"]==\"remote_runtime\" and c[\"status\"]==\"WARN\" and \"claude auth login\" in c[\"hint\"] for c in d[\"checks\"])' \"\$DOC_S_WARN\""

# 3c. doctor single FAIL (key 644 + missing tunnel + inactive service -> rc1)
chmod 644 "${DOC_CFG_DIR}/id_ed25519"
DOC_S_FAIL="$(ORCA_CLAUDE_CONFIG="${DOC_CFG_DIR}/single.env" ORCA_CLAUDE_SSH="${MOCK_DIR}/mock-ssh.sh" MOCK_SINGLE_FAIL=1 ORCA_DOCTOR_LISTENING_PORTS="" bash "${CLI}" doctor --json || true)"
ORCA_CLAUDE_CONFIG="${DOC_CFG_DIR}/single.env" ORCA_CLAUDE_SSH="${MOCK_DIR}/mock-ssh.sh" MOCK_SINGLE_FAIL=1 ORCA_DOCTOR_LISTENING_PORTS="" bash "${CLI}" doctor >/dev/null 2>&1
RC=$?
chmod 600 "${DOC_CFG_DIR}/id_ed25519"
check "doctor (single FAIL: 644 key + missing port + inactive svc) rc1" "[ ${RC} -eq 1 ] && python3 -c 'import json,sys; d=json.loads(sys.argv[1]); assert (not d[\"ok\"]) and d[\"fail\"]>=3' \"\$DOC_S_FAIL\""

# 3d. Fail closed when the only available identity is a legacy administrator.
: > "$SSH_LOG"
for action in status doctor; do
  ORCA_ISOLATED_CONFIG="$T/no-profile" ORCA_CLAUDE_CONFIG="$DOC_CFG_DIR/fleet.env" ORCA_CLAUDE_SSH="$MOCK_DIR/mock-ssh.sh" bash "$CLI" "$action" --json >/dev/null 2>&1
  RC=$?
  check "fleet $action never dials a legacy shell" "[ $RC -eq 2 ] && [ ! -s '$SSH_LOG' ]"
done

# 3f. single-mode run / status / pair never invoke docker
: > "${SSH_LOG}"
SINGLE_RUN_OUT="$(ORCA_CLAUDE_CONFIG="${DOC_CFG_DIR}/single.env" ORCA_CLAUDE_SSH="${MOCK_DIR}/mock-ssh.sh" MOCK_SSH_LOG="${SSH_LOG}" bash "${CLI}" run --stream "hello")"
SINGLE_PAIR_OUT="$(ORCA_CLAUDE_CONFIG="${DOC_CFG_DIR}/single.env" ORCA_CLAUDE_SSH="${MOCK_DIR}/mock-ssh.sh" MOCK_SSH_LOG="${SSH_LOG}" bash "${CLI}" pair)"
check "single-mode run & pair invoke single-run.sh / single-pair-code.sh (zero docker)" \
  "grep -q 'SINGLE_STREAM_OK' <<< \"\$SINGLE_RUN_OUT\" && grep -q 'single-run.sh' '${SSH_LOG}' && grep -q 'single-pair-code.sh' '${SSH_LOG}' && ! grep -q 'docker ' '${SSH_LOG}'"

# ---------------------------------------------------------------------------
# 3g. Real single-run.sh execution (JSON, stream, timeout, 0444 lock, concurrency)
# ---------------------------------------------------------------------------
check "single-run.sh never passes bash function to timeout or uses eval/export -f" \
  "! grep -v '^[[:space:]]*#' '${ROOT}/server/single/single-run.sh' | grep -nE 'timeout[[:space:]].*run_as_coder|export[[:space:]]+-f|\beval\b'"

SR_DIR="$T/single-run-real"
mkdir -p "${SR_DIR}/bin" "${SR_DIR}/ws" "${SR_DIR}/fleet"
cat > "${SR_DIR}/bin/claude" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
PROMPT="$(cat)"
if [ "${PROMPT}" = "SLEEP_FOREVER" ]; then
  sleep 30
  exit 0
fi
if [ "${PROMPT}" = "HOLD_LOCK_BRIEF" ]; then
  [ -n "${READY_MARKER:-}" ] && : > "${READY_MARKER}"
  sleep 1.5
  echo "LOCK_HELD_DONE"
  exit 0
fi
printf 'MOCK_CLAUDE_OK prompt=%s args=%s\n' "${PROMPT}" "$*"
EOF
chmod 755 "${SR_DIR}/bin/claude"

SR_LOCK="${SR_DIR}/shared/session.lock"
SR_CONF="${SR_DIR}/single.conf"
cat > "${SR_CONF}" <<EOF
ORCA_SINGLE_ENV_NAME="test-single-1"
ORCA_SESSION_LOCK_FILE="${SR_LOCK}"
SINGLE_WORKSPACE_DIR="${SR_DIR}/ws"
FLEET_ROOT="${SR_DIR}/fleet"
EOF

# JSON mode with shell metacharacters in prompt (must never execute or exit 127)
SR_JSON_OUT="$(printf 'hello $(echo SHELL_INJECTED) `uname`' | \
  ORCA_SINGLE_CONF="${SR_CONF}" ORCA_CLAUDE_BIN="${SR_DIR}/bin/claude" \
  bash "${ROOT}/server/single/single-run.sh" --prompt-stdin --json --model sonnet --quiet)"
SR_JSON_RC=$?
check "single-run.sh real JSON execution rc0 & zero shell injection" \
  "[ ${SR_JSON_RC} -eq 0 ] && python3 -c 'import json,sys; d=json.loads(sys.argv[1]); assert d[\"ok\"] is True and \"SHELL_INJECTED\" in d[\"result\"] and \"\$(echo SHELL_INJECTED)\" in d[\"result\"] and \"--model sonnet\" in d[\"result\"]' \"\$SR_JSON_OUT\""

# Stream mode execution
SR_STREAM_OUT="$(printf 'stream-check-payload' | \
  ORCA_SINGLE_CONF="${SR_CONF}" ORCA_CLAUDE_BIN="${SR_DIR}/bin/claude" \
  bash "${ROOT}/server/single/single-run.sh" --prompt-stdin --stream --quiet)"
SR_STREAM_RC=$?
check "single-run.sh real stream execution rc0 (no Exit 127)" \
  "[ ${SR_STREAM_RC} -eq 0 ] && grep -q 'MOCK_CLAUDE_OK prompt=stream-check-payload' <<< \"\$SR_STREAM_OUT\""

# Timeout trigger in JSON mode (must exit 124, not 127)
SR_TO_JSON="$(printf 'SLEEP_FOREVER' | \
  ORCA_SINGLE_CONF="${SR_CONF}" ORCA_CLAUDE_BIN="${SR_DIR}/bin/claude" \
  bash "${ROOT}/server/single/single-run.sh" --prompt-stdin --json --timeout-sec 1 --quiet)"
SR_TO_JSON_RC=$?
check "single-run.sh timeout (JSON) exits 124 with error=timeout (not 127)" \
  "[ ${SR_TO_JSON_RC} -eq 124 ] && python3 -c 'import json,sys; d=json.loads(sys.argv[1]); assert d[\"ok\"] is False and d[\"error\"]==\"timeout\" and d[\"exit_code\"]==124' \"\$SR_TO_JSON\""

# Timeout trigger in stream mode (must exit 124, not 127)
printf 'SLEEP_FOREVER' | \
  ORCA_SINGLE_CONF="${SR_CONF}" ORCA_CLAUDE_BIN="${SR_DIR}/bin/claude" \
  bash "${ROOT}/server/single/single-run.sh" --prompt-stdin --stream --timeout-sec 1 --quiet >/dev/null 2>&1
SR_TO_STREAM_RC=$?
check "single-run.sh timeout (stream) exits 124 (not 127)" "[ ${SR_TO_STREAM_RC} -eq 124 ]"

# Read-only 0444 shared lock file works without EACCES (simulating 0644 root:root for non-root coder)
chmod 444 "${SR_LOCK}"
SR_RO_OUT="$(printf 'readonly-lock-ok' | \
  ORCA_SINGLE_CONF="${SR_CONF}" ORCA_CLAUDE_BIN="${SR_DIR}/bin/claude" \
  bash "${ROOT}/server/single/single-run.sh" --prompt-stdin --stream --quiet)"
SR_RO_RC=$?
chmod 644 "${SR_LOCK}"
check "single-run.sh locks 0444 read-only session.lock via O_RDONLY without EACCES" \
  "[ ${SR_RO_RC} -eq 0 ] && grep -q 'readonly-lock-ok' <<< \"\$SR_RO_OUT\""

# Real concurrent single-run.sh exclusion via shared flock
SR_MARKER="${SR_DIR}/holder.ready"
rm -f "${SR_MARKER}"
(
  printf 'HOLD_LOCK_BRIEF' | \
    READY_MARKER="${SR_MARKER}" ORCA_SINGLE_CONF="${SR_CONF}" ORCA_CLAUDE_BIN="${SR_DIR}/bin/claude" \
    bash "${ROOT}/server/single/single-run.sh" --prompt-stdin --stream --quiet >/dev/null 2>&1
) &
SR_HOLDER_PID=$!
for _ in $(seq 1 40); do
  [ -f "${SR_MARKER}" ] && break
  sleep 0.1
done
SR_BUSY_JSON="$(printf 'blocked-concurrent' | \
  ORCA_SINGLE_CONF="${SR_CONF}" ORCA_CLAUDE_BIN="${SR_DIR}/bin/claude" \
  bash "${ROOT}/server/single/single-run.sh" --prompt-stdin --json --quiet || true)"
printf 'blocked-concurrent' | \
  ORCA_SINGLE_CONF="${SR_CONF}" ORCA_CLAUDE_BIN="${SR_DIR}/bin/claude" \
  bash "${ROOT}/server/single/single-run.sh" --prompt-stdin --json --quiet >/dev/null 2>&1
SR_BUSY_RC=$?
wait "${SR_HOLDER_PID}" || true
check "single-run.sh rejects concurrent run with rc3 & account_busy while lock held" \
  "[ ${SR_BUSY_RC} -eq 3 ] && python3 -c 'import json,sys; d=json.loads(sys.argv[1]); assert d[\"ok\"] is False and d[\"error\"]==\"account_busy\"' \"\$SR_BUSY_JSON\""

# ---------------------------------------------------------------------------
# 4. GHCR workflow YAML structural & content validation
# ---------------------------------------------------------------------------
check "publish-images.yml valid YAML & required GHCR config" "python3 - '${ROOT}/.github/workflows/publish-images.yml' <<'PY'
import pathlib, sys
p = pathlib.Path(sys.argv[1])
txt = p.read_text(encoding='utf-8')
try:
    import yaml
    doc = yaml.safe_load(txt)
    assert isinstance(doc, dict), 'root must be mapping'
    on_key = True if True in doc else 'on'
    on_block = doc[on_key]
    assert 'push' in on_block and 'workflow_dispatch' in on_block
    assert 'jobs' in doc and 'test-gate' in doc['jobs'] and 'publish-orca-node' in doc['jobs'] and 'publish-usage-hub' in doc['jobs']
    for pub_job in ('publish-orca-node', 'publish-usage-hub'):
        needs = doc['jobs'][pub_job].get('needs')
        if isinstance(needs, str):
            needs = [needs]
        assert isinstance(needs, list) and 'test-gate' in needs, f'{pub_job} must depend on test-gate'
except ModuleNotFoundError:
    # Fallback indentation/colon hygiene check if PyYAML is not installed
    for ln, line in enumerate(txt.splitlines(), 1):
        assert '\t' not in line, f'tab indentation at line {ln}'
for needle in ('ghcr.io', 'GITHUB_TOKEN', 'linux/amd64', 'starcabin-node', 'starcabin-usage-hub', 'orca-claude-node', 'orca-usage-hub', 'workflow_dispatch', 'server/**', 'usage-hub/**', 'test-gate', 'bash tests/run-all.sh', 'bash scripts/secret-scan.sh', 'needs: [test-gate]'):
    assert needle in txt, f'missing {needle} in publish-images.yml'
PY"

echo ""
echo "SINGLE_AND_DELIVERY_TESTS: ${PASS} passed, ${FAIL} failed"
[ "${FAIL}" -eq 0 ]
