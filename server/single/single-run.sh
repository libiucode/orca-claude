#!/usr/bin/env bash
# single-run.sh — Dockerless single-account Claude Code runner with flock single-concurrency lock,
# optional /git-relay sync, streaming output, and fleet-run-compatible JSON output.
set -euo pipefail

SINGLE_CONF="${ORCA_SINGLE_CONF:-/etc/orca-single/single.conf}"

# Preserve explicit caller environment overrides before sourcing single.conf
_ENV_SINGLE_USER="${ORCA_SINGLE_USER:-}"
_ENV_SINGLE_ENV_NAME="${ORCA_SINGLE_ENV_NAME:-}"
_ENV_FLEET_ROOT="${FLEET_ROOT:-}"
_ENV_WS_DIR="${SINGLE_WORKSPACE_DIR:-}"
_ENV_LOCK_FILE="${ORCA_SESSION_LOCK_FILE:-${USAGE_HUB_SESSION_LOCK_FILE:-}}"
_ENV_PROXY_ENV="${ORCA_SINGLE_PROXY_ENV:-}"
_ENV_CLAUDE_BIN="${ORCA_CLAUDE_BIN:-}"

if [ -r "${SINGLE_CONF}" ]; then
  # shellcheck disable=SC1090
  . "${SINGLE_CONF}"
fi

SINGLE_USER="${_ENV_SINGLE_USER:-${ORCA_SINGLE_USER:-coder}}"
SINGLE_ENV_NAME="${_ENV_SINGLE_ENV_NAME:-${ORCA_SINGLE_ENV_NAME:-us-claude-1}}"
FLEET_ROOT="${_ENV_FLEET_ROOT:-${FLEET_ROOT:-/opt/orca-fleet}}"
RELAY_DIR="${FLEET_ROOT}/git-relay"
PROXY_ENV_FILE="${_ENV_PROXY_ENV:-/etc/orca-single/proxy.env}"
EXPLICIT_LOCK_FILE="${_ENV_LOCK_FILE:-${ORCA_SESSION_LOCK_FILE:-${USAGE_HUB_SESSION_LOCK_FILE:-}}}"
LOCK_FILE="${EXPLICIT_LOCK_FILE:-/run/fleet-control/session.lock}"

resolve_user_home() {
  local u="$1"
  local h=""
  if command -v getent >/dev/null 2>&1; then
    h="$(getent passwd "${u}" 2>/dev/null | cut -d: -f6 || true)"
  fi
  if [ -z "${h}" ] && [ -r /etc/passwd ]; then
    h="$(awk -F: -v user="${u}" '$1 == user { print $6; exit }' /etc/passwd 2>/dev/null || true)"
  fi
  printf '%s' "${h}"
}

RUN_AS_SWITCH=0
if [ "$(id -u)" -eq 0 ] && id "${SINGLE_USER}" >/dev/null 2>&1; then
  RUN_AS_SWITCH=1
  HOME_DIR="$(resolve_user_home "${SINGLE_USER}")"
  [ -n "${HOME_DIR}" ] || HOME_DIR="/home/${SINGLE_USER}"
else
  HOME_DIR="${HOME:-$(resolve_user_home "$(id -un 2>/dev/null || printf '%s' "${SINGLE_USER}")")}"
  [ -n "${HOME_DIR}" ] || HOME_DIR="/tmp"
fi
WS_DIR="${_ENV_WS_DIR:-${SINGLE_WORKSPACE_DIR:-${HOME_DIR}/workspaces}}"

PROMPT_STDIN=0
PROMPT_TEXT=""
REPO=""
MODEL=""
EFFORT=""
PERM_MODE="acceptEdits"
TIMEOUT_SEC=900
STREAM=0
JSON_MODE=0
NO_LATEST=0
QUIET=0
POS=()

while [ $# -gt 0 ]; do
  case "$1" in
    --prompt-stdin) PROMPT_STDIN=1; shift ;;
    --prompt) PROMPT_TEXT="${2:-}"; shift 2 ;;
    --repo) REPO="${2:-}"; shift 2 ;;
    --model) MODEL="${2:-}"; shift 2 ;;
    --effort) EFFORT="${2:-}"; shift 2 ;;
    --permission-mode) PERM_MODE="${2:-}"; shift 2 ;;
    --timeout-sec) TIMEOUT_SEC="${2:-900}"; shift 2 ;;
    --stream) STREAM=1; shift ;;
    --json) JSON_MODE=1; shift ;;
    --no-latest) NO_LATEST=1; shift ;;
    --quiet) QUIET=1; shift ;;
    # Ignore multi-account flags gracefully in single mode
    --prefer|--exclude|--max-attempts|--pick-mode|--progress|--heartbeat-sec|--abort-grace-sec|--retry-abort-after|--first-event-timeout-sec|--git-url|--simulate-rate-limit)
      shift 2 ;;
    -h|--help)
      echo "Usage: single-run.sh [--prompt-stdin|--prompt <text>] [--repo <name>] [--stream] [--json] [--model <m>] [--effort <lvl>] [--permission-mode <mode>] [--timeout-sec <n>]"
      exit 0
      ;;
    *) POS+=("$1"); shift ;;
  esac
done

if ! [[ "${TIMEOUT_SEC}" =~ ^[0-9]+([.][0-9]+)?$ ]]; then
  echo "ERROR: invalid --timeout-sec value: ${TIMEOUT_SEC}" >&2
  exit 1
fi

if [ "${PROMPT_STDIN}" -eq 1 ]; then
  PROMPT_TEXT="$(cat)"
elif [ -z "${PROMPT_TEXT}" ] && [ ${#POS[@]} -gt 0 ]; then
  PROMPT_TEXT="${POS[*]}"
fi

if [ -z "${PROMPT_TEXT}" ]; then
  echo "ERROR: prompt is empty" >&2
  exit 1
fi

prepare_lock_file() {
  local target="$1"
  local dir
  dir="$(dirname "${target}")"

  if [ -L "${target}" ]; then
    echo "ERROR: session lock path must not be a symlink: ${target}" >&2
    return 1
  fi

  if [ -f "${target}" ] && [ -r "${target}" ]; then
    if [ "$(id -u)" -eq 0 ]; then
      chmod 0755 "${dir}" 2>/dev/null || true
      chmod 0644 "${target}" 2>/dev/null || true
    fi
    return 0
  fi

  if ( umask 022 && mkdir -p "${dir}" && [ ! -L "${target}" ] && : >> "${target}" ) 2>/dev/null; then
    chmod 0644 "${target}" 2>/dev/null || true
    if [ "$(id -u)" -eq 0 ]; then
      chmod 0755 "${dir}" 2>/dev/null || true
    fi
    return 0
  fi

  # Re-check in case another process created the file concurrently with readable perms
  if [ -f "${target}" ] && [ -r "${target}" ] && [ ! -L "${target}" ]; then
    return 0
  fi

  return 1
}

if ! prepare_lock_file "${LOCK_FILE}"; then
  if [ -n "${EXPLICIT_LOCK_FILE}" ]; then
    echo "ERROR: unable to initialize session lock file '${LOCK_FILE}' (ensure parent directory is 0755 and lock file is 0644)." >&2
    exit 1
  fi
  LOCK_READY=0
  for fallback_lock in \
    "${FLEET_ROOT}/state/locks/session.lock" \
    "${XDG_RUNTIME_DIR:-/tmp}/orca-fleet-control-$(id -u)/session.lock"; do
    if prepare_lock_file "${fallback_lock}"; then
      LOCK_FILE="${fallback_lock}"
      LOCK_READY=1
      break
    fi
  done
  if [ "${LOCK_READY}" -ne 1 ]; then
    echo "ERROR: unable to initialize session lock file (tried '${LOCK_FILE}' and fallback paths)." >&2
    exit 1
  fi
fi

acquire_session_lock() {
  local target="$1"
  # Open O_RDONLY so both root and non-root users (including UsageHub running as coder)
  # can flock(LOCK_EX) a 0644 root:root shared lock file on the exact same inode without EACCES.
  exec 9<"${target}"
  if command -v flock >/dev/null 2>&1; then
    flock -n 9
    return $?
  fi
  python3 - <<'PY'
import fcntl, sys
try:
    fcntl.flock(9, fcntl.LOCK_EX | fcntl.LOCK_NB)
except BlockingIOError:
    sys.exit(1)
PY
}

RUN_ID="single-$(date -u +%Y%m%d-%H%M%S)-$$"
START_TS="$(date +%s)"

if ! acquire_session_lock "${LOCK_FILE}"; then
  if [ "${JSON_MODE}" -eq 1 ]; then
    printf '{"ok":false,"run_id":"%s","error":"account_busy","detail":"single account lock held"}\n' "${RUN_ID}"
  else
    echo "ERROR: single account is currently busy with another Claude session." >&2
  fi
  exit 3
fi

if [ ! -d "${WS_DIR}" ]; then
  mkdir -p "${WS_DIR}"
  if [ "${RUN_AS_SWITCH}" -eq 1 ]; then
    chown "${SINGLE_USER}:$(id -gn "${SINGLE_USER}")" "${WS_DIR}" 2>/dev/null || true
  fi
fi

run_as_coder() {
  if [ "${RUN_AS_SWITCH}" -eq 1 ]; then
    runuser -u "${SINGLE_USER}" -- env DISABLE_AUTOUPDATER=1 CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 NODE_USE_ENV_PROXY=1 "HOME=${HOME_DIR}" "$@" 9<&-
  else
    env DISABLE_AUTOUPDATER=1 CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 NODE_USE_ENV_PROXY=1 "$@" 9<&-
  fi
}

# Load optional loopback proxy env (kept off argv)
if [ -r "${PROXY_ENV_FILE}" ]; then
  set -a
  # shellcheck disable=SC1090
  . "${PROXY_ENV_FILE}"
  set +a
fi

WORK_DIR="${WS_DIR}"
BEFORE_SHA=""
if [ -n "${REPO}" ]; then
  RELAY_BARE="${RELAY_DIR}/${REPO}.git"
  WORK_DIR="${WS_DIR}/${REPO}"
  if [ -d "${RELAY_BARE}" ]; then
    if [ ! -d "${WORK_DIR}/.git" ]; then
      run_as_coder git clone --no-local -q "${RELAY_BARE}" "${WORK_DIR}"
      run_as_coder git -C "${WORK_DIR}" remote rename origin relay >/dev/null 2>&1 || true
    else
      run_as_coder git -C "${WORK_DIR}" remote get-url relay >/dev/null 2>&1 || run_as_coder git -C "${WORK_DIR}" remote add relay "${RELAY_BARE}"
      if [ -n "$(run_as_coder git -C "${WORK_DIR}" status --porcelain)" ]; then
        TS="$(date -u +%Y%m%d-%H%M%S)"
        run_as_coder git -C "${WORK_DIR}" checkout -q -b "backup/pre-sync-${TS}"
        run_as_coder git -C "${WORK_DIR}" add -A
        run_as_coder git -C "${WORK_DIR}" -c user.name="Orca Sync" -c user.email="sync@local" commit -q -m "backup: pre-sync snapshot"
      fi
    fi
    run_as_coder git -C "${WORK_DIR}" fetch -q "${RELAY_BARE}" refs/heads/fleet/latest
    run_as_coder git -C "${WORK_DIR}" checkout -q -B fleet-work FETCH_HEAD
    BEFORE_SHA="$(run_as_coder git -C "${WORK_DIR}" rev-parse HEAD)"
  else
    if [ ! -d "${WORK_DIR}" ]; then
      mkdir -p "${WORK_DIR}"
      if [ "${RUN_AS_SWITCH}" -eq 1 ]; then
        chown "${SINGLE_USER}:$(id -gn "${SINGLE_USER}")" "${WORK_DIR}" 2>/dev/null || true
      fi
    fi
  fi
fi

CLAUDE_BIN="${_ENV_CLAUDE_BIN:-}"
if [ -z "${CLAUDE_BIN}" ]; then
  if command -v claude >/dev/null 2>&1; then
    CLAUDE_BIN="$(command -v claude)"
  elif [ -x /opt/claude-code/claude ]; then
    CLAUDE_BIN="/opt/claude-code/claude"
  elif [ -x "${HOME_DIR}/.local/bin/claude" ]; then
    CLAUDE_BIN="${HOME_DIR}/.local/bin/claude"
  else
    CLAUDE_BIN="claude"
  fi
fi

CLAUDE_ARGS=("${CLAUDE_BIN}" -p --permission-mode "${PERM_MODE}")
[ -n "${MODEL}" ] && CLAUDE_ARGS+=(--model "${MODEL}")
[ -n "${EFFORT}" ] && CLAUDE_ARGS+=(--effort "${EFFORT}")

# Build direct external-command invocation array with timeout applied to the real
# executable (never passing a Bash function to external /usr/bin/timeout and never using eval).
TIMEOUT_BIN=""
if command -v timeout >/dev/null 2>&1; then
  TIMEOUT_BIN="$(command -v timeout)"
elif command -v gtimeout >/dev/null 2>&1; then
  TIMEOUT_BIN="$(command -v gtimeout)"
fi

if [ -n "${TIMEOUT_BIN}" ]; then
  TIMED_CMD=("${TIMEOUT_BIN}" -k 5 "${TIMEOUT_SEC}" "${CLAUDE_ARGS[@]}")
else
  PY_TIMEOUT_WRAPPER='import os, signal, subprocess, sys
t = float(sys.argv[1])
cmd = sys.argv[2:]
p = subprocess.Popen(cmd, start_new_session=True)
try:
    sys.exit(p.wait(timeout=t))
except subprocess.TimeoutExpired:
    try:
        os.killpg(p.pid, signal.SIGTERM)
    except OSError:
        pass
    try:
        p.wait(timeout=5)
    except subprocess.TimeoutExpired:
        try:
            os.killpg(p.pid, signal.SIGKILL)
        except OSError:
            pass
        p.wait()
    sys.exit(124)
'
  TIMED_CMD=(python3 -c "${PY_TIMEOUT_WRAPPER}" "${TIMEOUT_SEC}" "${CLAUDE_ARGS[@]}")
fi

if [ "${RUN_AS_SWITCH}" -eq 1 ]; then
  RUN_CMD=(
    runuser -u "${SINGLE_USER}" --
    env
      DISABLE_AUTOUPDATER=1
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1
      NODE_USE_ENV_PROXY=1
      "HOME=${HOME_DIR}"
      "PATH=/usr/local/bin:${HOME_DIR}/.local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
      "${TIMED_CMD[@]}"
  )
else
  RUN_CMD=(
    env
      DISABLE_AUTOUPDATER=1
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1
      NODE_USE_ENV_PROXY=1
      "${TIMED_CMD[@]}"
  )
fi

TMP_OUT="$(mktemp)"
trap 'rm -f "${TMP_OUT}"' EXIT

[ "${QUIET}" -eq 0 ] && echo "[orca-single] running on ${SINGLE_ENV_NAME} (run_id=${RUN_ID})..." >&2

RC=0
if [ "${STREAM}" -eq 1 ] && [ "${JSON_MODE}" -eq 0 ]; then
  ( cd "${WORK_DIR}" && exec 9<&- && printf '%s' "${PROMPT_TEXT}" | "${RUN_CMD[@]}" ) || RC=$?
  exit "${RC}"
else
  ( cd "${WORK_DIR}" && exec 9<&- && printf '%s' "${PROMPT_TEXT}" | "${RUN_CMD[@]}" ) > "${TMP_OUT}" 2>&1 || RC=$?
  if [ "${STREAM}" -eq 1 ] && [ "${QUIET}" -eq 0 ]; then
    cat "${TMP_OUT}" >&2
  fi
fi

END_TS="$(date +%s)"
DUR=$(( END_TS - START_TS ))
CHANGED=0
SYNC_SHA=""
if [ "${RC}" -eq 0 ] && [ -n "${REPO}" ] && [ -d "${WORK_DIR}/.git" ] && [ -d "${RELAY_DIR}/${REPO}.git" ]; then
  if [ -n "$(run_as_coder git -C "${WORK_DIR}" status --porcelain)" ]; then
    run_as_coder git -C "${WORK_DIR}" add -A
    run_as_coder git -C "${WORK_DIR}" -c user.name="Orca Single" -c user.email="single@local" commit -q -m "feat(orca-single): ${RUN_ID}" || true
  fi
  AFTER_SHA="$(run_as_coder git -C "${WORK_DIR}" rev-parse HEAD)"
  if [ "${AFTER_SHA}" != "${BEFORE_SHA}" ]; then
    CHANGED=1
    SYNC_SHA="${AFTER_SHA}"
    if [ "${NO_LATEST}" -eq 1 ]; then
      run_as_coder git -C "${WORK_DIR}" push -q --force "${RELAY_DIR}/${REPO}.git" "HEAD:refs/heads/runs/${RUN_ID}"
    else
      run_as_coder git -C "${WORK_DIR}" push -q --force "${RELAY_DIR}/${REPO}.git" "HEAD:refs/heads/fleet/latest" "HEAD:refs/heads/runs/${RUN_ID}"
    fi
  fi
fi

if [ "${JSON_MODE}" -eq 1 ]; then
  python3 - "${RC}" "${RUN_ID}" "${SINGLE_ENV_NAME}" "${MODEL}" "${DUR}" "${CHANGED}" "${SYNC_SHA}" "${TMP_OUT}" <<'PY'
import json, sys
rc = int(sys.argv[1])
txt = open(sys.argv[8], encoding="utf-8", errors="replace").read()
changed = sys.argv[6] == "1"
full_sha = sys.argv[7]
out = {
    "ok": rc == 0,
    "run_id": sys.argv[2],
    "final_env": sys.argv[3],
    "model": sys.argv[4] or "default",
    "failovers": 0,
    "duration_sec": int(sys.argv[5]),
    "relay_sync": {"changed": changed, "full_sha": full_sha, "sha": full_sha[:7]},
    "result": txt if rc == 0 else "",
}
if rc != 0:
    out["error"] = "timeout" if rc == 124 else ("claude_exit_" + str(rc))
    out["exit_code"] = rc
    out["detail"] = txt[-300:]
print(json.dumps(out, ensure_ascii=False))
PY
  exit "${RC}"
else
  cat "${TMP_OUT}"
  exit "${RC}"
fi
