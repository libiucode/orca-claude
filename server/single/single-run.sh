#!/usr/bin/env bash
# single-run.sh — Dockerless single-account Claude Code runner with flock single-concurrency lock,
# optional /git-relay sync, streaming output, and fleet-run-compatible JSON output.
set -euo pipefail

SINGLE_USER="${ORCA_SINGLE_USER:-coder}"
SINGLE_ENV_NAME="${ORCA_SINGLE_ENV_NAME:-us-claude-1}"
FLEET_ROOT="${FLEET_ROOT:-/opt/orca-fleet}"
RELAY_DIR="${FLEET_ROOT}/git-relay"
LOCK_FILE="${FLEET_ROOT}/state/locks/single.lock"

if [ -f /etc/orca-single/single.conf ]; then
  # shellcheck disable=SC1091
  . /etc/orca-single/single.conf
fi

HOME_DIR="$(eval echo "~${SINGLE_USER}")"
WS_DIR="${SINGLE_WORKSPACE_DIR:-${HOME_DIR}/workspaces}"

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

if [ "${PROMPT_STDIN}" -eq 1 ]; then
  PROMPT_TEXT="$(cat)"
elif [ -z "${PROMPT_TEXT}" ] && [ ${#POS[@]} -gt 0 ]; then
  PROMPT_TEXT="${POS[*]}"
fi

if [ -z "${PROMPT_TEXT}" ]; then
  echo "ERROR: prompt is empty" >&2
  exit 1
fi

mkdir -p "$(dirname "${LOCK_FILE}")" "${WS_DIR}"
RUN_ID="single-$(date -u +%Y%m%d-%H%M%S)-$$"
START_TS="$(date +%s)"

exec 9>"${LOCK_FILE}"
if ! flock -n 9; then
  if [ "${JSON_MODE}" -eq 1 ]; then
    printf '{"ok":false,"run_id":"%s","error":"account_busy","detail":"single account lock held"}\n' "${RUN_ID}"
  else
    echo "ERROR: single account is currently busy with another Claude session." >&2
  fi
  exit 3
fi

run_as_coder() {
  if [ "$(id -u)" -eq 0 ] && id "${SINGLE_USER}" >/dev/null 2>&1; then
    runuser -u "${SINGLE_USER}" -- env DISABLE_AUTOUPDATER=1 CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 NODE_USE_ENV_PROXY=1 HOME="${HOME_DIR}" "$@"
  else
    env DISABLE_AUTOUPDATER=1 CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 NODE_USE_ENV_PROXY=1 "$@"
  fi
}

# Load optional root-only proxy env (kept off argv)
if [ -r /etc/orca-single/proxy.env ]; then
  set -a
  # shellcheck disable=SC1091
  . /etc/orca-single/proxy.env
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
    mkdir -p "${WORK_DIR}"
  fi
fi

CLAUDE_ARGS=(claude -p --permission-mode "${PERM_MODE}")
[ -n "${MODEL}" ] && CLAUDE_ARGS+=(--model "${MODEL}")
[ -n "${EFFORT}" ] && CLAUDE_ARGS+=(--effort "${EFFORT}")

TMP_OUT="$(mktemp)"
trap 'rm -f "${TMP_OUT}"' EXIT

[ "${QUIET}" -eq 0 ] && echo "[orca-single] running on ${SINGLE_ENV_NAME} (run_id=${RUN_ID})..." >&2

RC=0
if [ "${STREAM}" -eq 1 ] && [ "${JSON_MODE}" -eq 0 ]; then
  ( cd "${WORK_DIR}" && printf '%s' "${PROMPT_TEXT}" | timeout "${TIMEOUT_SEC}" run_as_coder "${CLAUDE_ARGS[@]}" ) || RC=$?
  exit "${RC}"
else
  ( cd "${WORK_DIR}" && printf '%s' "${PROMPT_TEXT}" | timeout "${TIMEOUT_SEC}" run_as_coder "${CLAUDE_ARGS[@]}" ) > "${TMP_OUT}" 2>&1 || RC=$?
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
    out["error"] = "claude_exit_" + str(rc)
    out["detail"] = txt[-300:]
print(json.dumps(out, ensure_ascii=False))
PY
  exit "${RC}"
else
  cat "${TMP_OUT}"
  exit "${RC}"
fi
