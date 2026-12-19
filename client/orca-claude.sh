#!/usr/bin/env bash
# orca-claude — Cross-platform (macOS / Linux / WSL2) CLI for an isolated multi-account
# Orca + Claude Code fleet.
#
# Configuration is loaded from ~/.config/orca-claude/config.env (or ORCA_FLEET_* env vars).
# Compatibility: macOS stock bash 3.2, Linux bash, and Windows WSL2 bash.
# Managed nodes use a fixed SSH request and immutable snapshots.
set -euo pipefail

# ---------------------------------------------------------------------------
# Configuration (loaded from ~/.config/orca-claude/config.env or environment)
# ---------------------------------------------------------------------------
CONFIG_DIR="${XDG_CONFIG_HOME:-${HOME}/.config}/orca-claude"
CONFIG_FILE="${ORCA_CLAUDE_CONFIG:-${CONFIG_DIR}/config.env}"
if [ -f "${CONFIG_FILE}" ]; then
  # shellcheck disable=SC1090
  . "${CONFIG_FILE}"
fi

ORCA_CLAUDE_VERSION="2.9.0"
FLEET_MODE="${ORCA_FLEET_MODE:-docker-fleet}"
SINGLE_ENV_NAME="${ORCA_SINGLE_ENV_NAME:-us-claude-1}"
INSTANCE_PREFIX="${ORCA_INSTANCE_PREFIX:-${INSTANCE_PREFIX:-orca}}"
USAGE_HUB_PORT="${ORCA_USAGE_HUB_PORT:-}"
REMOTE_HOST="${ORCA_FLEET_HOST:-${US_CLAUDE_REMOTE_HOST:-}}"
SSH_KEY="${ORCA_FLEET_SSH_KEY:-${CONFIG_DIR}/id_ed25519}"
KNOWN_HOSTS="${ORCA_FLEET_KNOWN_HOSTS:-${CONFIG_DIR}/known_hosts}"
ORCA_BIN="${ORCA_CLI_COMMAND:-orca}"
REMOTE_FLEET_DIR="${ORCA_FLEET_REMOTE_DIR:-/opt/orca-fleet}"
RELAY_DIR="${REMOTE_FLEET_DIR}/git-relay"
RELAY_MOUNT_DIR="${ORCA_RELAY_MOUNT_DIR:-${RELAY_MOUNT_DIR:-/srv/relay}}"
RELAY_URL_PREFIX="${ORCA_CLAUDE_RELAY_URL_PREFIX:-${US_CLAUDE_RELAY_URL_PREFIX:-${REMOTE_HOST}:${RELAY_DIR}}}"
US_CLAUDE_HOME="${ORCA_CLAUDE_HOME:-${US_CLAUDE_HOME:-${HOME}/.orca-claude}}"
JOURNAL="${US_CLAUDE_HOME}/journal.tsv"
REMOTE_WS="${ORCA_CONTAINER_WORKSPACE_DIR:-${CONTAINER_WORKSPACE_DIR:-/home/coder/workspaces}}"
FLEET_BASE_PORT="${ORCA_FLEET_BASE_PORT:-16768}"
if [ -n "${ORCA_FLEET_NODE_COUNT:-}" ]; then
  FLEET_NODE_COUNT="${ORCA_FLEET_NODE_COUNT}"
elif [ "${FLEET_MODE}" = "single" ]; then
  FLEET_NODE_COUNT=1
else
  FLEET_NODE_COUNT=5
fi
FLEET_EXTRA_PORTS="${ORCA_FLEET_EXTRA_PORTS:-}"
FLEET_PORTS_EXPLICIT="${ORCA_FLEET_PORTS:-}"
SSH_TEST_HOOK="${ORCA_CLAUDE_SSH:-${US_CLAUDE_SSH:-}}"

# --- SSH multiplexing (ControlMaster + V2.1 self-heal + 0700 safety) ---------
# Persistent ControlMaster shared by ssh_us and git push/fetch (~1 RTT after warm).
# Kept separate from tunnel daemons so CLI/git bulk transfers never cause HoL
# blocking on Orca WebSockets. Set ORCA_SSH_MUX=0 to disable.
US_SSH_MUX="${ORCA_SSH_MUX:-${US_SSH_MUX:-1}}"
US_SSH_PERSIST="${ORCA_SSH_PERSIST:-${US_SSH_PERSIST:-7200}}"
US_SSH_PROBE_AFTER="${ORCA_SSH_PROBE_AFTER:-${US_SSH_PROBE_AFTER:-300}}"
US_SSH_PROBE_TIMEOUT="${ORCA_SSH_PROBE_TIMEOUT:-${US_SSH_PROBE_TIMEOUT:-3}}"
US_SSH_MAX_SESSIONS="${ORCA_SSH_MAX_SESSIONS:-${US_SSH_MAX_SESSIONS:-10}}"
# Prefer private 0700 dir under $US_CLAUDE_HOME (out of shared /tmp) when <= 42 chars.
US_SSH_CTL_DIR="${ORCA_SSH_CTL_DIR:-${US_SSH_CTL_DIR:-${US_CLAUDE_HOME}/cm}}"
# macOS caps unix socket paths at 104 bytes; %C is 40 hex chars + OpenSSH appends
# a 17-char temp suffix during bind(), so dir must be <= 42 chars.
if [ "${#US_SSH_CTL_DIR}" -gt 42 ]; then
  US_SSH_CTL_DIR="/tmp/orca-claude-cm-$(id -u)"
fi

ctl_dir_safe() {
  local d="$1" owner mode
  [ -d "$d" ] && [ ! -L "$d" ] || return 1
  owner="$(stat -c %u "$d" 2>/dev/null || stat -f %u "$d" 2>/dev/null)" || return 1
  mode="$(stat -c %a "$d" 2>/dev/null || stat -f %Lp "$d" 2>/dev/null)" || return 1
  [ "${owner}" = "$(id -u)" ] && [ "${mode}" = "700" ]
}

build_ssh_opts() {
  SSH_BASE_OPTS=(
    -i "${SSH_KEY}"
    -o "UserKnownHostsFile=${KNOWN_HOSTS}"
    -o StrictHostKeyChecking=yes
    -o BatchMode=yes
    -o ConnectTimeout=10
    -o ServerAliveInterval=5
    -o ServerAliveCountMax=3
    -o "IPQoS=af21 af21"
    -o Compression=no
    -o IdentitiesOnly=yes
    -o PreferredAuthentications=publickey
    -o GSSAPIAuthentication=no
  )
  if [ "${US_SSH_MUX}" = "1" ] && [ -z "${SSH_TEST_HOOK}" ]; then
    if [ ! -e "${US_SSH_CTL_DIR}" ] && [ ! -L "${US_SSH_CTL_DIR}" ]; then
      (umask 077; mkdir -p "${US_SSH_CTL_DIR}") 2>/dev/null || true
    fi
    if ! ctl_dir_safe "${US_SSH_CTL_DIR}"; then
      printf '[orca-claude] WARN: unsafe ssh mux dir %s (owner/mode/symlink); multiplexing disabled\n' "${US_SSH_CTL_DIR}" >&2
      US_SSH_MUX=0
    fi
  fi
  if [ "${US_SSH_MUX}" = "1" ] && [ -z "${SSH_TEST_HOOK}" ]; then
    SSH_BASE_OPTS+=(
      -o ControlMaster=auto
      -o "ControlPath=${US_SSH_CTL_DIR}/%C"
      -o "ControlPersist=${US_SSH_PERSIST}"
    )
  fi
}

MUX_STAMP="${US_SSH_CTL_DIR}/.last-ok"
MUX_NET_FILE="${US_SSH_CTL_DIR}/.net"

with_deadline() {
  local sec="$1"
  shift
  if command -v perl >/dev/null 2>&1; then
    perl -e 'alarm shift @ARGV; exec @ARGV or exit 127' "${sec}" "$@"
  else
    "$@"
  fi
}

file_mtime() {
  local m
  m="$(stat -c %Y "$1" 2>/dev/null || stat -f %m "$1" 2>/dev/null || true)"
  case "${m}" in ''|*[!0-9]*) echo 0 ;; *) echo "${m}" ;; esac
}

last_wake_epoch() {
  local w
  w="$(sysctl -n kern.waketime 2>/dev/null || true)"
  w="${w#*sec = }"
  w="${w%%,*}"
  case "${w}" in ''|*[!0-9]*) echo 0 ;; *) echo "${w}" ;; esac
}

net_fingerprint() {
  { route -n get default 2>/dev/null || ip route show default 2>/dev/null; } \
    | awk '/interface:|gateway:|default via/ {printf "%s ", $0}' | tr -s ' '
}

mux_mark_ok() {
  [ -d "${US_SSH_CTL_DIR}" ] || return 0
  (umask 077; : > "${MUX_STAMP}"; net_fingerprint > "${MUX_NET_FILE}") 2>/dev/null || true
}

mux_suspect() {
  [ -f "${MUX_STAMP}" ] || return 0
  local now last wake
  now="$(date +%s)"
  last="$(file_mtime "${MUX_STAMP}")"
  [ $(( now - last )) -gt "${US_SSH_PROBE_AFTER}" ] && return 0
  wake="$(last_wake_epoch)"
  [ "${wake}" -gt "${last}" ] && return 0
  [ "$(net_fingerprint)" != "$(cat "${MUX_NET_FILE}" 2>/dev/null)" ] && return 0
  return 1
}

mux_heal() {
  say "[orca-claude mux] master looks stale (sleep/wake or network change) → re-dialing"
  with_deadline 2 ssh "${SSH_BASE_OPTS[@]}" -O stop "${REMOTE_HOST}" >/dev/null 2>&1 || true
  local sock
  for sock in "${US_SSH_CTL_DIR}"/*; do
    [ -S "${sock}" ] && rm -f "${sock}"
  done
  rm -f "${MUX_STAMP}"
}

MUX_ENSURED=0
mux_ensure() {
  [ "${MUX_ENSURED}" = "1" ] && return 0
  MUX_ENSURED=1
  [ "${US_SSH_MUX}" = "1" ] && [ -z "${SSH_TEST_HOOK}" ] || return 0
  if ! with_deadline 2 ssh "${SSH_BASE_OPTS[@]}" -O check "${REMOTE_HOST}" >/dev/null 2>&1; then
    rm -f "${MUX_STAMP}"
    return 0
  fi
  mux_suspect || return 0
  if with_deadline "${US_SSH_PROBE_TIMEOUT}" ssh "${SSH_BASE_OPTS[@]}" "${REMOTE_HOST}" true >/dev/null 2>&1; then
    mux_mark_ok
  else
    mux_heal
  fi
}

require_config() {
  [ -n "${SSH_TEST_HOOK}" ] && return 0
  if [ -z "${REMOTE_HOST}" ]; then
    cat >&2 <<EOF
ERROR: 未配置远端集群地址 (ORCA_FLEET_HOST is empty).
请先运行对应平台的安装向导，或创建配置文件 ${CONFIG_FILE}：
  macOS:   bash client/macos/install-macos.sh
  Linux:   bash client/linux/install-linux.sh
  WSL2:    bash client/windows/install-wsl.sh
或手动写入：
  mkdir -p "${CONFIG_DIR}"
  cp client/config.example.env "${CONFIG_FILE}"
  chmod 600 "${CONFIG_FILE}"
EOF
    return 1
  fi
  if [ ! -f "${SSH_KEY}" ]; then
    echo "ERROR: SSH 私钥不存在: ${SSH_KEY} (请检查 ${CONFIG_FILE} 中的 ORCA_FLEET_SSH_KEY)" >&2
    return 1
  fi
  if [ ! -f "${KNOWN_HOSTS}" ]; then
    echo "ERROR: known_hosts 不存在: ${KNOWN_HOSTS} (运行 ssh-keyscan 固定服务器指纹或重新运行安装脚本)" >&2
    return 1
  fi
  build_ssh_opts
}

fleet_ports_list() {
  if [ -n "${FLEET_PORTS_EXPLICIT}" ]; then
    printf '%s\n' "${FLEET_PORTS_EXPLICIT}"
    return 0
  fi
  local out="" i=0 p
  while [ "${i}" -lt "${FLEET_NODE_COUNT}" ]; do
    p=$(( FLEET_BASE_PORT + i ))
    out="${out:+${out} }${p}"
    i=$((i + 1))
  done
  if [ -n "${FLEET_EXTRA_PORTS}" ]; then
    out="${out:+${out} }${FLEET_EXTRA_PORTS}"
  fi
  printf '%s\n' "${out}"
}

list_tunnel_ports() {
  if [ -n "${ORCA_DOCTOR_LISTENING_PORTS+x}" ]; then
    printf '%s' "${ORCA_DOCTOR_LISTENING_PORTS}"
    return 0
  fi
  local ports p found=""
  ports="$(fleet_ports_list)"
  if command -v lsof >/dev/null 2>&1; then
    local lsof_args=()
    for p in ${ports}; do lsof_args+=(-iTCP:"${p}"); done
    found="$(lsof -nP "${lsof_args[@]}" -sTCP:LISTEN 2>/dev/null | awk 'NR>1 {print $9}' | sort -u | tr '\n' ' ' || true)"
  elif command -v ss >/dev/null 2>&1; then
    for p in ${ports}; do
      if ss -tln 2>/dev/null | grep -qE "127\.0\.0\.1:${p}\b"; then
        found="${found}127.0.0.1:${p} "
      fi
    done
  fi
  printf '%s' "${found}"
}

file_perm_octal() {
  local p="$1"
  stat -c %a "$p" 2>/dev/null || stat -f %Lp "$p" 2>/dev/null || echo ""
}

ssh_us() {
  # Test hook: ORCA_CLAUDE_SSH / US_CLAUDE_SSH receives the remote command string as $1.
  if [ -n "${SSH_TEST_HOOK}" ]; then
    "${SSH_TEST_HOOK}" "$@"
    return $?
  fi
  require_config || return 1
  mux_ensure
  local rc=0
  ssh "${SSH_BASE_OPTS[@]}" "${REMOTE_HOST}" "$@" || rc=$?
  [ "${rc}" -ne 255 ] && [ "${US_SSH_MUX}" = "1" ] && mux_mark_ok
  return "${rc}"
}

mux_ctl() {
  require_config || return 1
  local action="${1:-check}"
  case "${action}" in
    check|exit|stop)
      ssh "${SSH_BASE_OPTS[@]}" -O "${action}" "${REMOTE_HOST}"
      ;;
    warm)
      ssh_us true && echo "MUX_READY: ${US_SSH_CTL_DIR}"
      ;;
    heal)
      MUX_ENSURED=1
      mux_heal
      ssh_us true && echo "MUX_READY: ${US_SSH_CTL_DIR}"
      ;;
    *)
      echo "Usage: orca-claude mux <check|warm|heal|exit|stop>" >&2
      return 1
      ;;
  esac
}

say()  { printf '%s\n' "$*" >&2; }
safe_tmpdir() {
  local d="${TMPDIR:-/tmp}"
  [ -d "$d" ] && [ -w "$d" ] || d="/tmp"
  printf '%s' "${d%/}"
}
step() {
  if [ -t 2 ]; then printf '\n\033[1m▶ %s\033[0m\n' "$*" >&2; else printf '\n▶ %s\n' "$*" >&2; fi
}
q()    { printf '%q' "$1"; }
now_tag() { date +%Y%m%d-%H%M%S; }

journal_add() {
  # kind repo top ref env local_branch sha status
  (umask 077; mkdir -p "${US_CLAUDE_HOME}") 2>/dev/null || return 0
  [ -e "${JOURNAL}" ] || (umask 077; : >> "${JOURNAL}") 2>/dev/null || true
  printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n' "$(date +%Y-%m-%dT%H:%M:%S)" "$@" >> "${JOURNAL}" 2>/dev/null || true
}

usage() {
  if [ "$FLEET_MODE" = "docker-fleet" ]; then
    cat <<'FLEET_HELP'
Usage: us-claude <command> [options]
  capabilities --json     Print supported operations.
  status [--fresh]        Show admission and quotas. --fresh requests current samples.
  doctor [--json]         Require verified policy, sidecar, status and tunnels.
  board                   Show the current fleet and recent jobs.
  egress-check            Verify the active host network policy.
  pick [--prefer NODE]    Preview one eligible worker.
  run "task"              Start one locked job on one node, with no transfer.
  dispatch --spec "task"  Use the same locked job entrypoint.
  work|go DIR "task"      Submit tracked files. Use --include PATH and --review for a scoped report.
  fanout DIR -t A -t B    Submit explicit independent jobs to distinct idle nodes.
  push DIR                Upload a checked immutable snapshot.
  pull DIR --run-id ID    Rebuild only this receipt, without checking it out.
  repos                   List this device's snapshots.
  runs                    List this device's results.
  result --run-id ID      Retrieve a saved report for this device.
  tunnels status          Check configured loopback ports.
  handoff                 Disabled. Retrieve the assigned job by run ID.
  pair, add-node, cooldown, mux and policy changes are administrator operations.
Options include --review, --wip, --stream, --suite, --no-pull, --dry-run and --json.
Managed tasks require a protected isolated.json profile and Python 3.9+.
FLEET_HELP
    return
  fi
  cat <<'EOF'
Usage: us-claude <command> [args]
       us-claude [run-options] "<prompt>"    (shorthand for `us-claude run ...`)

★ Daily one-liners (new)
  work|go [local-dir] [options] "<需求>"  One-shot closed loop for a LOCAL Git repo:
                                         detect repo -> safe incremental push -> smart pick
                                         (affinity/quota/latency) -> streamed run with auto
                                         5H/7D failover -> pull result to local branch
                                         us-fleet/<ts> -> commit + diff summary
    Options:
      -C, --dir <path>                   Local repo dir (default: current dir)
      --repo <name>                      Relay repo name (default: basename of git toplevel)
      --wip                              Include tracked uncommitted edits (clean snapshot commit)
      --force                            Overwrite unpulled relay commits (see "防呆" in playbook)
      --auto-merge                       Merge result into current branch (ff-only first, then
                                         --no-edit merge; aborts cleanly on conflict)
      --no-pull                          Leave the result on the relay only
      --wait <minutes>                   If all 5 accounts are rate-limited, wait for the
                                         earliest reset (up to <minutes>) and retry once
      --prompt <text> | --prompt-file <path> | stdin
      --model/--effort/--permission-mode/--prefer/--exclude/--max-attempts/--timeout-sec
                                         Passed through to the remote fleet-run engine
      --json                             One JSON summary on stdout (bot friendly); logs -> stderr
      --dry-run                          Print the plan, touch nothing
  fanout [local-dir] [options]           Fan N independent sub-tasks out to N idle accounts
                                         (strictly 1 account = 1 task), then pull each result
                                         to us-fleet/<ts>-t<i> and print one summary table
    Options:
      -t, --task "<sub-task>"            Repeatable
      --tasks-file <path>                One task per line, or blocks separated by '---'
      --max-parallel <n>                 Default: number of currently eligible accounts
      --repo/--wip/--force/--model/--effort/--permission-mode/--timeout-sec/--json/--dry-run
  board [--json]                         One screen: tunnel + fleet quota board + recent runs
                                         + recent local work/dispatch/fanout journal

Commands (original, all still supported)
  run [options] [prompt...]              Auto-pick best idle US Claude container, run native Claude,
                                         auto-detect 5H/7D rate limits & failover across all 5 accounts
    Options:
      --repo <name>                      Target Git repo under /home/coder/workspaces/<name>
      --git-url <url>                    Clone repo via isolated proxy if not present yet
      --prompt <text>                    Explicit prompt text (or pass positional args / stdin)
      --prompt-file <path>               Read prompt from a local file
      --model <alias|id>                 Claude model (e.g. opus, sonnet)
      --effort <level>                   Reasoning effort (low|medium|high|xhigh|max)
      --permission-mode <mode>           Default: acceptEdits (or plan|auto|dontAsk|bypassPermissions)
      --prefer <claude-N>                Soft preference for an instance
      --exclude <a,b>                    Exclude instances (comma-separated)
      --max-attempts <n>                 Max failover attempts (default: 5)
      --timeout-sec <n>                  Per-attempt timeout in seconds (default: 900)
      --stream                           Stream assistant text live to stderr
      --progress <text|ndjson>           Stderr progress format (default: text)
      --heartbeat-sec <n>                Idle heartbeat interval on stderr (default: 20)
      --pick-mode <interactive|batch>    RTT weighting mode for smart router
      --no-latest                        Push only refs/heads/runs/<run_id> (leave fleet/latest)
      --json                             Structured JSON output
      --quiet                            Suppress progress notes on stderr

  dispatch [options] "<spec>"            Auto-pick best idle US Claude container and launch a visible
                                         supervised Orca worker (`orca orchestration worker-start --on`)
    Options:
      --repo <name>                      Prefer container with this repo; when that container has
                                         it, the worker opens directly in /home/coder/workspaces/<name>
      --sync [local-dir]                 (new) push local repo first, align the target container to
                                         relay fleet/latest, open the worker in the repo and tell it
                                         to push its result back to relay runs/<tag>
      --wip | --force                    (new) passed to the --sync push
      --spec <text> | --spec-file <path> Task spec
      --model <id> | --effort <level>    Optional model/effort
      --prefer <claude-N> | --exclude <a,b>
      --keep-open                        Keep remote Orca worker tab open after finish
      --json                             Structured JSON output
      --dry-run                          (new) print the plan, touch nothing

  capabilities [--json]                  Print CLI protocol version, supported modes, operations,
                                         and preflight capabilities (local, zero SSH/network)
  status [--check-egress] [--check-rtt] [--fresh] [--deep] [--json]
                                         Show SSH tunnels + mux + single/fleet runtime status
  doctor [--json]                        Run end-to-end health & delivery acceptance checklist
                                         ([PASS]/[WARN]/[FAIL]/[SKIP]: config/key, SSH/mux, tunnels,
                                         remote single/docker-fleet runtime, Orca pairing, UsageHub,
                                         and egress/preflight summary)
  egress-check [--preflight] [--check-doh] [--geoip-host-fallback] [--lock-baseline] [--check-split] [--node <claude-N>] [--clear-drift <claude-N>] [--json] [--mask-ip]
                                         Run pre-node/pre-signin preflight (geo+DoH+SNI split-routing+TZ),
                                         check encrypted DNS (DoH), lock/verify egress baseline, or clear drift
  repos [--json]                         List all repos synced in /git-relay and which containers hold them
  push [local-dir] [--repo <name>] [--wip] [--force]
                                         Push local Mac Git repo incrementally via SSH to US /git-relay (fleet/latest)
  pull [local-dir] [--repo <name>] [--merge] [--ref <remote-ref>] [--branch <local-branch>]
                                         Fetch US cluster's latest commits (fleet/latest) back to local Mac
                                         (--ref runs/<id> fetches one specific run/dispatch result)
  runs [limit] [--json]                  Show recent auto-failover execution history
  pick [--repo <name>] [--prefer <x>] [--exclude <x>] [--mode interactive|batch] [--json]
                                         Preview which container the smart router will pick next
  cooldown <set|set-until|warmup|clear|list> ...
                                         Manage rate-limit cooldown / 48h warmup markers
  handoff --from <src> --repo <name> [--to <dst>] [--cooldown-min <m>] [--note <text>] [--json]
                                         Manual Git WIP handoff via /git-relay
  mux <check|warm|exit|stop>             Manage persistent CLI SSH ControlMaster connection
  pair <claude-N>                        Pair remote instance into local Orca
  add-node <claude-N> <port> <tz> <proxy-url>
                                         Create new isolated container on US server and pair with Orca

Exit codes: 0 ok | 1 error | 2 safety stop (unpulled relay commits / dirty tree) | 3 all accounts rate-limited
EOF
}

# ---------------------------------------------------------------------------
# Shared helpers
# ---------------------------------------------------------------------------

# resolve_local_repo <dir> [repo-name] -> sets R_TOP, R_NAME
resolve_local_repo() {
  local dir="$1" name="${2:-}"
  if [ ! -d "${dir}" ]; then
    echo "ERROR: directory not found: ${dir}" >&2
    return 1
  fi
  R_TOP="$(git -C "${dir}" rev-parse --show-toplevel 2>/dev/null || true)"
  if [ -z "${R_TOP}" ]; then
    echo "ERROR: '${dir}' is not a Git repository (run git init && git commit first)." >&2
    return 1
  fi
  if ! git -C "${R_TOP}" rev-parse --verify HEAD >/dev/null 2>&1; then
    echo "ERROR: repository '${R_TOP}' has no commits yet." >&2
    return 1
  fi
  R_NAME="${name:-$(basename "${R_TOP}")}"
  if [[ ! "${R_NAME}" =~ ^[A-Za-z0-9._-]+$ ]]; then
    echo "ERROR: invalid repo name '${R_NAME}' (use --repo <safe-name> with A-Za-z0-9._-)." >&2
    return 1
  fi
}

# read_prompt <text> <file> <positional...> -> sets PROMPT_OUT
read_prompt() {
  local text="$1" file="$2"
  shift 2
  PROMPT_OUT=""
  if [ -n "${file}" ]; then
    if [ ! -f "${file}" ]; then
      echo "ERROR: prompt file not found: ${file}" >&2
      return 1
    fi
    PROMPT_OUT="$(cat "${file}")"
  elif [ -n "${text}" ]; then
    PROMPT_OUT="${text}"
  elif [ $# -gt 0 ]; then
    PROMPT_OUT="$*"
  elif [ ! -t 0 ]; then
    PROMPT_OUT="$(cat)"
  fi
}

git_ssh_cmd() {
  build_ssh_opts
  printf 'ssh'
  printf ' %q' "${SSH_BASE_OPTS[@]}"
}

relay_url() { printf '%s/%s.git' "${RELAY_URL_PREFIX}" "$1"; }

with_post() {
  if [ -n "${PUSH_POST_CMD:-}" ]; then
    printf '%s; %s' "${PUSH_POST_CMD}" "$1"
  else
    printf '%s' "$1"
  fi
}

git_relay() {
  # git with the fleet SSH identity: git_relay <top> <git args...>
  local top="$1"
  shift
  if [ -z "${SSH_TEST_HOOK}" ]; then
    require_config || return 1
    mux_ensure
  fi
  GIT_SSH_COMMAND="$(git_ssh_cmd)" git -C "${top}" "$@"
}

# fetch_result <top> <repo> <remote-ref> <local-branch> -> sets FETCHED_SHA (empty on failure)
fetch_result() {
  local top="$1" repo="$2" ref="$3" lbranch="$4"
  local tracking="refs/remotes/us-fleet/${ref#refs/heads/}"
  FETCHED_SHA=""
  if ! git_relay "${top}" fetch -q --force "$(relay_url "${repo}")" "refs/heads/${ref#refs/heads/}:${tracking}" 2>/dev/null; then
    return 1
  fi
  FETCHED_SHA="$(git -C "${top}" rev-parse "${tracking}")"
  if [ "$(git -C "${top}" rev-parse --abbrev-ref HEAD)" != "${lbranch}" ]; then
    git -C "${top}" branch -f "${lbranch}" "${tracking}" >/dev/null
  fi
}

# print_result_summary <top> <base> <branch>
print_result_summary() {
  local top="$1" base="$2" br="$3"
  local n
  n="$(git -C "${top}" rev-list --count "${base}..${br}" 2>/dev/null || echo 0)"
  say "=== ${br}: ${n} new commit(s) on top of ${base:0:7} ==="
  git -C "${top}" log --oneline --no-decorate "${base}..${br}" >&2 2>/dev/null || true
  say "=== Diff stat ==="
  git -C "${top}" diff --stat "${base}" "${br}" >&2 2>/dev/null || true
}

# ---------------------------------------------------------------------------
# run (unchanged behaviour)
# ---------------------------------------------------------------------------
run_auto() {
  local PROMPT_TEXT=""
  local PROMPT_FILE=""
  local REMOTE_ARGS=()
  local POS_ARGS=()

  while [ $# -gt 0 ]; do
    case "$1" in
      --prompt) PROMPT_TEXT="${2:-}"; shift 2 ;;
      --prompt-file) PROMPT_FILE="${2:-}"; shift 2 ;;
      --repo|--git-url|--prefer|--exclude|--model|--effort|--permission-mode|--max-attempts|--timeout-sec|--simulate-rate-limit|--progress|--heartbeat-sec|--abort-grace-sec|--retry-abort-after|--first-event-timeout-sec|--pick-mode)
        REMOTE_ARGS+=("$1" "${2:-}")
        shift 2
        ;;
      --json|--quiet|--stream|--no-latest) REMOTE_ARGS+=("$1"); shift ;;
      -h|--help) usage; return 0 ;;
      --)
        shift
        while [ $# -gt 0 ]; do POS_ARGS+=("$1"); shift; done
        ;;
      *) POS_ARGS+=("$1"); shift ;;
    esac
  done

  if [ ${#POS_ARGS[@]} -gt 0 ]; then
    read_prompt "${PROMPT_TEXT}" "${PROMPT_FILE}" "${POS_ARGS[@]}" || return 1
  else
    read_prompt "${PROMPT_TEXT}" "${PROMPT_FILE}" || return 1
  fi
  if [ -z "${PROMPT_OUT}" ]; then
    echo "ERROR: prompt is empty. Usage: us-claude run [options] \"<prompt>\"" >&2
    return 1
  fi

  local REMOTE_CMD="${REMOTE_FLEET_DIR}/bin/fleet-run.sh --prompt-stdin"
  if [ "${FLEET_MODE}" = "single" ]; then
    REMOTE_CMD="${REMOTE_FLEET_DIR}/bin/single-run.sh --prompt-stdin"
  fi
  if [ ${#REMOTE_ARGS[@]} -gt 0 ]; then
    local arg
    for arg in "${REMOTE_ARGS[@]}"; do
      REMOTE_CMD+=" $(q "$arg")"
    done
  fi

  printf '%s' "${PROMPT_OUT}" | ssh_us "${REMOTE_CMD}"
}

# ---------------------------------------------------------------------------
# push (compatible; --wip now creates a clean single-parent snapshot commit)
# ---------------------------------------------------------------------------
LAST_PUSH_SHA=""
LAST_PUSH_WIP=0
PUSH_POST_CMD=""

sync_push() {
  local LOCAL_DIR="."
  local REPO_NAME=""
  local INCLUDE_WIP=0
  local FORCE_PUSH=0

  while [ $# -gt 0 ]; do
    case "$1" in
      --repo) REPO_NAME="${2:-}"; shift 2 ;;
      --wip) INCLUDE_WIP=1; shift ;;
      --force) FORCE_PUSH=1; shift ;;
      -h|--help) usage; return 0 ;;
      *) LOCAL_DIR="$1"; shift ;;
    esac
  done

  resolve_local_repo "${LOCAL_DIR}" "${REPO_NAME}" || return 1
  local TOP_DIR="${R_TOP}"
  REPO_NAME="${R_NAME}"

  local CUR_BRANCH PUSH_REF DIRTY_COUNT TRACKED_DIRTY
  CUR_BRANCH="$(git -C "${TOP_DIR}" rev-parse --abbrev-ref HEAD)"
  [ "${CUR_BRANCH}" = "HEAD" ] && CUR_BRANCH="detached"
  PUSH_REF="$(git -C "${TOP_DIR}" rev-parse HEAD)"
  LAST_PUSH_WIP=0
  DIRTY_COUNT="$(git -C "${TOP_DIR}" status --porcelain | wc -l | tr -d ' ')"
  TRACKED_DIRTY="$(git -C "${TOP_DIR}" status --porcelain --untracked-files=no | wc -l | tr -d ' ')"
  if [ "${DIRTY_COUNT}" -gt 0 ]; then
    if [ "${INCLUDE_WIP}" -eq 1 ] && [ "${TRACKED_DIRTY}" -gt 0 ]; then
      # Clean single-parent snapshot of tracked edits via a throwaway index:
      # the working tree, the real index and the stash list are never touched.
      local TMP_INDEX TREE
      TMP_INDEX="$(mktemp "$(safe_tmpdir)/us-claude-index.XXXXXX")"
      local REAL_INDEX
      REAL_INDEX="$(cd "${TOP_DIR}" && git rev-parse --git-path index)"
      case "${REAL_INDEX}" in /*) ;; *) REAL_INDEX="${TOP_DIR}/${REAL_INDEX}" ;; esac
      if [ -f "${REAL_INDEX}" ]; then
        cp "${REAL_INDEX}" "${TMP_INDEX}"
      else
        GIT_INDEX_FILE="${TMP_INDEX}" git -C "${TOP_DIR}" read-tree HEAD
      fi
      GIT_INDEX_FILE="${TMP_INDEX}" git -C "${TOP_DIR}" add -u
      TREE="$(GIT_INDEX_FILE="${TMP_INDEX}" git -C "${TOP_DIR}" write-tree)"
      rm -f "${TMP_INDEX}"
      PUSH_REF="$(git -C "${TOP_DIR}" commit-tree "${TREE}" -p HEAD -m "wip(us-claude): snapshot of uncommitted edits on ${CUR_BRANCH}")"
      LAST_PUSH_WIP=1
      echo "[us-claude push] Packing tracked uncommitted edits non-destructively (${PUSH_REF:0:7})..." >&2
    elif [ "${INCLUDE_WIP}" -eq 1 ]; then
      echo "[us-claude push] NOTE: only untracked files are dirty; pushing committed HEAD (untracked/.env never uploaded)." >&2
    else
      echo "[us-claude push] NOTE: ${DIRTY_COUNT} uncommitted local item(s); pushing committed HEAD only (pass --wip for tracked edits)." >&2
    fi
  fi

  local REMOTE_BARE="${RELAY_DIR}/${REPO_NAME}.git"
  local REMOTE_URL
  REMOTE_URL="$(relay_url "${REPO_NAME}")"

  local REMOTE_SHA LAST_MINE PUSHED=0
  LAST_MINE="$(git -C "${TOP_DIR}" rev-parse -q --verify "refs/us-fleet/last-push/${REPO_NAME}" 2>/dev/null || true)"

  if [ "${US_PUSH_FASTPATH:-1}" = "1" ]; then
    local LEASE="--force-with-lease=refs/heads/fleet/latest:${LAST_MINE}"
    [ "${FORCE_PUSH}" -eq 1 ] && LEASE="--force"
    if git_relay "${TOP_DIR}" push -q "${LEASE}" "${REMOTE_URL}" \
        "${PUSH_REF}:refs/heads/fleet/latest" "+${PUSH_REF}:refs/heads/local/${CUR_BRANCH}" >/dev/null 2>&1; then
      PUSHED=1
    fi
  fi

  if [ "${PUSHED}" -eq 0 ]; then
    REMOTE_SHA="$(ssh_us "mkdir -p ${RELAY_DIR} && if [ ! -d '${REMOTE_BARE}' ]; then git init --bare '${REMOTE_BARE}' >/dev/null && git --git-dir='${REMOTE_BARE}' symbolic-ref HEAD refs/heads/fleet/latest && chown -R -P -h 1001:1001 '${REMOTE_BARE}'; fi; git --git-dir='${REMOTE_BARE}' rev-parse -q --verify refs/heads/fleet/latest 2>/dev/null || true")"
    REMOTE_SHA="$(printf '%s' "${REMOTE_SHA}" | tail -n 1 | tr -d '[:space:]')"
    if [ -n "${REMOTE_SHA}" ] && [ "${FORCE_PUSH}" -eq 0 ] && [ "${REMOTE_SHA}" != "${LAST_MINE}" ]; then
      if ! git -C "${TOP_DIR}" cat-file -e "${REMOTE_SHA}^{commit}" 2>/dev/null; then
        git_relay "${TOP_DIR}" fetch -q "${REMOTE_URL}" refs/heads/fleet/latest:refs/remotes/us-fleet/latest >/dev/null 2>&1 || true
      fi
      if ! git -C "${TOP_DIR}" merge-base --is-ancestor "${REMOTE_SHA}" "${PUSH_REF}" 2>/dev/null; then
        echo "ERROR: US cluster '${REPO_NAME}' (fleet/latest @ ${REMOTE_SHA:0:7}) has commits not in your local HEAD!" >&2
        echo "Run \`us-claude pull '${TOP_DIR}' --repo '${REPO_NAME}'\` to review/merge first, or pass --force to overwrite." >&2
        return 2
      fi
    fi

    git_relay "${TOP_DIR}" push -q --force "${REMOTE_URL}" "${PUSH_REF}:refs/heads/fleet/latest" "${PUSH_REF}:refs/heads/local/${CUR_BRANCH}"
  fi
  git -C "${TOP_DIR}" update-ref "refs/us-fleet/last-push/${REPO_NAME}" "${PUSH_REF}"

  local PUSH_FULL PUSH_SHORT PUSH_SUBJ
  PUSH_FULL="$(git -C "${TOP_DIR}" rev-parse "${PUSH_REF}")"
  PUSH_SHORT="$(git -C "${TOP_DIR}" rev-parse --short "${PUSH_REF}")"
  PUSH_SUBJ="$(git -C "${TOP_DIR}" log -1 --pretty=%s "${PUSH_REF}")"
  LAST_PUSH_SHA="${PUSH_FULL}"

  # Keep container UID 1001 writeable (symlink-safe -h) + atomic symlink-safe .sync.json update
  PUSH_POST_CMD="{ find '${REMOTE_BARE}' ! -uid 1001 -exec chown -h 1001:1001 {} + && python3 -c '
import json, os, sys, time, datetime, tempfile
meta = {
    \"repo\": sys.argv[1],
    \"last_writer\": \"mac-local\",
    \"source_branch\": sys.argv[2],
    \"sha\": sys.argv[3],
    \"full_sha\": sys.argv[4],
    \"subject\": sys.argv[5],
    \"updated_at\": datetime.datetime.utcnow().strftime(\"%Y-%m-%dT%H:%M:%SZ\"),
    \"updated_ts\": int(time.time()),
}
d = \"${RELAY_DIR}\"
p = os.path.join(d, sys.argv[1] + \".sync.json\")
fd, tmp = tempfile.mkstemp(prefix=\".sync-\", suffix=\".tmp\", dir=d)
try:
    os.fchmod(fd, 0o640)
    try: os.fchown(fd, 1001, 1001)
    except OSError: pass
    with os.fdopen(fd, \"w\", encoding=\"utf-8\") as f:
        fd = -1
        f.write(json.dumps(meta, indent=2, ensure_ascii=False) + \"\n\")
        f.flush()
        os.fsync(f.fileno())
    os.replace(tmp, p)
except BaseException:
    if fd >= 0:
        try: os.close(fd)
        except OSError: pass
    try: os.unlink(tmp)
    except OSError: pass
    raise
' $(printf '%q ' "${REPO_NAME}" "${CUR_BRANCH}" "${PUSH_SHORT}" "${PUSH_FULL}" "${PUSH_SUBJ}"); } >/dev/null 2>&1"
  if [ "${PUSH_DEFER_POST:-0}" != "1" ]; then
    ssh_us "${PUSH_POST_CMD}"
    PUSH_POST_CMD=""
  fi

  echo "PUSH_OK: ${REPO_NAME} (${CUR_BRANCH} @ ${PUSH_SHORT}) -> US /git-relay (fleet/latest)"
  echo "Next: us-claude work '${TOP_DIR}' \"你的开发需求\"   (or: us-claude --repo ${REPO_NAME} \"你的开发需求\")"
}

# ---------------------------------------------------------------------------
# pull (compatible; adds --ref / --branch)
# ---------------------------------------------------------------------------
sync_pull() {
  local LOCAL_DIR="."
  local REPO_NAME=""
  local DO_MERGE=0
  local REF="fleet/latest"
  local LBRANCH=""

  while [ $# -gt 0 ]; do
    case "$1" in
      --repo) REPO_NAME="${2:-}"; shift 2 ;;
      --merge) DO_MERGE=1; shift ;;
      --ref) REF="${2:-}"; shift 2 ;;
      --branch) LBRANCH="${2:-}"; shift 2 ;;
      -h|--help) usage; return 0 ;;
      *) LOCAL_DIR="$1"; shift ;;
    esac
  done

  if [ ! -d "${LOCAL_DIR}" ]; then
    echo "ERROR: directory not found: ${LOCAL_DIR}" >&2
    return 1
  fi
  local TOP_DIR
  TOP_DIR="$(git -C "${LOCAL_DIR}" rev-parse --show-toplevel 2>/dev/null || true)"
  if [ -z "${TOP_DIR}" ]; then
    echo "ERROR: '${LOCAL_DIR}' is not a Git repository." >&2
    return 1
  fi
  [ -z "${REPO_NAME}" ] && REPO_NAME="$(basename "${TOP_DIR}")"
  if [[ ! "${REPO_NAME}" =~ ^[A-Za-z0-9._-]+$ ]]; then
    echo "ERROR: invalid repo name '${REPO_NAME}'." >&2
    return 1
  fi
  REF="${REF#refs/heads/}"
  if [[ ! "${REF}" =~ ^[A-Za-z0-9._/-]+$ ]]; then
    echo "ERROR: invalid --ref '${REF}'." >&2
    return 1
  fi
  if [ -z "${LBRANCH}" ]; then
    if [ "${REF}" = "fleet/latest" ]; then LBRANCH="us-fleet-latest"; else LBRANCH="us-fleet/${REF##*/}"; fi
  fi

  if ! fetch_result "${TOP_DIR}" "${REPO_NAME}" "${REF}" "${LBRANCH}"; then
    echo "ERROR: could not fetch '${REPO_NAME}' (refs/heads/${REF}) from US /git-relay." >&2
    return 1
  fi

  local CUR_BRANCH REMOTE_SHORT AHEAD_COUNT
  CUR_BRANCH="$(git -C "${TOP_DIR}" rev-parse --abbrev-ref HEAD)"
  REMOTE_SHORT="$(git -C "${TOP_DIR}" rev-parse --short "${FETCHED_SHA}")"

  AHEAD_COUNT="$(git -C "${TOP_DIR}" rev-list --count "HEAD..${FETCHED_SHA}")"
  if [ "${AHEAD_COUNT}" -eq 0 ]; then
    echo "ALREADY_UP_TO_DATE: ${REPO_NAME} local HEAD already includes US ${REF} (${REMOTE_SHORT})."
    return 0
  fi

  echo "PULL_OK: fetched ${AHEAD_COUNT} new commit(s) from US /git-relay (${REPO_NAME} @ ${REMOTE_SHORT})"
  echo "=== New commits (HEAD..${LBRANCH}) ==="
  git -C "${TOP_DIR}" log --oneline "HEAD..${FETCHED_SHA}"
  echo "=== Diff stat ==="
  git -C "${TOP_DIR}" diff --stat "HEAD...${FETCHED_SHA}"

  if [ "${DO_MERGE}" -eq 1 ]; then
    if [ -n "$(git -C "${TOP_DIR}" status --porcelain --untracked-files=no)" ]; then
      echo "ERROR: local working tree is dirty; commit/stash local changes before --merge (fetched ref is safe at branch '${LBRANCH}')." >&2
      return 2
    fi
    if ! git -C "${TOP_DIR}" merge --no-edit "${FETCHED_SHA}"; then
      git -C "${TOP_DIR}" merge --abort 2>/dev/null || true
      echo "ERROR: merge conflict; merge aborted, your branch is unchanged. Resolve manually: git merge ${LBRANCH}" >&2
      return 2
    fi
    echo "MERGED_OK: merged US ${REF} (${REMOTE_SHORT}) into '${CUR_BRANCH}'."
  else
    echo "Review: git -C '${TOP_DIR}' diff HEAD...${LBRANCH}"
    echo "Merge:  git -C '${TOP_DIR}' merge ${LBRANCH}   (or re-run with --merge)"
  fi
}

# ---------------------------------------------------------------------------
# work | go — the one-shot closed loop
# ---------------------------------------------------------------------------

# parse_run_json <json-file> -> prints shell-safe KEY=VALUE lines; result text -> <json-file>.txt
parse_run_json() {
  python3 - "$1" <<'PY'
import json, re, shlex, sys
p = sys.argv[1]
def redact(s):
    s = re.sub(r"(?i)\b((?:https?|socks5h?|socks4a?|ftp|ssh|wss?)://)[^\s/@:\"'`]+:[^\s/@\"'`]+@", r"\1<REDACTED>@", str(s or ""))
    s = re.sub(r"(?i)\b(Bearer\s+)[^\s\"',;\}]+", r"\1<REDACTED>", s)
    s = re.sub(r"\bsk-ant-[A-Za-z0-9_-]{8,}\b", "<REDACTED>", s)
    return s
try:
    raw = open(p, encoding="utf-8").read()
    d = json.loads(raw[raw.index("{"):]) if "{" in raw else {}
except Exception:
    d = {}
rs = d.get("relay_sync") or {}
out = {
    "J_OK": "1" if d.get("ok") else "0",
    "J_RUN_ID": d.get("run_id") or "",
    "J_ENV": d.get("final_env") or "",
    "J_FAILOVERS": str(d.get("failovers") or 0),
    "J_DURATION": str(d.get("duration_sec") or 0),
    "J_ERROR": d.get("error") or ("" if d else "invalid_json"),
    "J_DETAIL": redact(str(d.get("detail") or ""))[:300],
    "J_EARLIEST": str(d.get("earliest_resume_at") or ""),
    "J_EARLIEST_ISO": d.get("earliest_resume_iso") or "",
    "J_CHANGED": "1" if rs.get("changed") else "0",
    "J_SYNC_SHA": rs.get("full_sha") or "",
    "J_MODEL": d.get("model") or "",
}
for k, v in out.items():
    print("{}={}".format(k, shlex.quote(str(v))))
open(p + ".txt", "w", encoding="utf-8").write(str(d.get("result") or ""))
PY
}

cmd_work() {
  local DIR="" REPO="" WIP=0 FORCE=0 AUTO_MERGE=0 NO_PULL=0 DRY=0 JSON=0 WAIT_MIN=0
  local PROMPT_TEXT="" PROMPT_FILE=""
  local RUN_ARGS=()
  local POS=()

  while [ $# -gt 0 ]; do
    case "$1" in
      -C|--dir) DIR="${2:-}"; shift 2 ;;
      --repo) REPO="${2:-}"; shift 2 ;;
      --wip) WIP=1; shift ;;
      --force) FORCE=1; shift ;;
      --auto-merge|--merge) AUTO_MERGE=1; shift ;;
      --no-pull) NO_PULL=1; shift ;;
      --dry-run) DRY=1; shift ;;
      --json) JSON=1; shift ;;
      --wait) WAIT_MIN="${2:-0}"; shift 2 ;;
      --prompt) PROMPT_TEXT="${2:-}"; shift 2 ;;
      --prompt-file) PROMPT_FILE="${2:-}"; shift 2 ;;
      --model|--effort|--permission-mode|--prefer|--exclude|--max-attempts|--timeout-sec|--simulate-rate-limit|--progress|--heartbeat-sec|--abort-grace-sec|--retry-abort-after|--first-event-timeout-sec|--pick-mode)
        RUN_ARGS+=("$1" "${2:-}"); shift 2 ;;
      --quiet|--stream) RUN_ARGS+=("$1"); shift ;;
      -h|--help) usage; return 0 ;;
      --) shift; while [ $# -gt 0 ]; do POS+=("$1"); shift; done ;;
      -*) echo "ERROR: unknown option for work: $1 (see us-claude --help)" >&2; return 1 ;;
      *) POS+=("$1"); shift ;;
    esac
  done
  if ! [[ "${WAIT_MIN}" =~ ^[0-9]+$ ]]; then
    echo "ERROR: --wait expects minutes (integer), got '${WAIT_MIN}'" >&2
    return 1
  fi

  # `us-claude work ~/proj "需求"`: first positional is the dir when it exists and a prompt follows
  if [ -z "${DIR}" ] && [ ${#POS[@]} -gt 0 ] && [ -d "${POS[0]}" ]; then
    if [ ${#POS[@]} -ge 2 ] || [ -n "${PROMPT_TEXT}${PROMPT_FILE}" ]; then
      DIR="${POS[0]}"
      POS=("${POS[@]:1}")
    fi
  fi
  DIR="${DIR:-.}"

  if [ ${#POS[@]} -gt 0 ]; then
    read_prompt "${PROMPT_TEXT}" "${PROMPT_FILE}" "${POS[@]}" || return 1
  else
    read_prompt "${PROMPT_TEXT}" "${PROMPT_FILE}" || return 1
  fi
  local PROMPT="${PROMPT_OUT}"
  if [ -z "${PROMPT}" ]; then
    echo "ERROR: 需求为空. Usage: us-claude work [local-dir] \"<需求>\"" >&2
    return 1
  fi

  resolve_local_repo "${DIR}" "${REPO}" || return 1
  local TOP="${R_TOP}" NAME="${R_NAME}"
  local BRANCH HEAD_SHA DIRTY TRACKED_DIRTY
  BRANCH="$(git -C "${TOP}" rev-parse --abbrev-ref HEAD)"
  HEAD_SHA="$(git -C "${TOP}" rev-parse --short HEAD)"
  DIRTY="$(git -C "${TOP}" status --porcelain | wc -l | tr -d ' ')"
  TRACKED_DIRTY="$(git -C "${TOP}" status --porcelain --untracked-files=no | wc -l | tr -d ' ')"

  local REMOTE_CMD="${REMOTE_FLEET_DIR}/bin/fleet-run.sh --prompt-stdin --json --repo $(q "${NAME}")"
  if [ "${FLEET_MODE}" = "single" ]; then
    REMOTE_CMD="${REMOTE_FLEET_DIR}/bin/single-run.sh --prompt-stdin --json --repo $(q "${NAME}")"
  fi
  if [ ${#RUN_ARGS[@]} -gt 0 ]; then
    local a
    for a in "${RUN_ARGS[@]}"; do REMOTE_CMD+=" $(q "$a")"; done
  fi

  step "us-claude work · ${NAME} (${BRANCH} @ ${HEAD_SHA}) · ${TOP}"
  if [ "${TRACKED_DIRTY}" -gt 0 ] && [ "${WIP}" -eq 0 ]; then
    say "⚠ ${TRACKED_DIRTY} tracked file(s) uncommitted — Claude will NOT see them. Add --wip to include them."
  fi
  if [ "${DRY}" -eq 1 ]; then
    say "[dry-run] 1. push   : sync_push '${TOP}' --repo ${NAME}$([ "${WIP}" -eq 1 ] && echo ' --wip')$([ "${FORCE}" -eq 1 ] && echo ' --force')  (dirty=${DIRTY})"
    say "[dry-run] 2. run    : ssh us '${REMOTE_CMD}'  <<< prompt(${#PROMPT} chars)"
    say "[dry-run] 3. pull   : $([ "${NO_PULL}" -eq 1 ] && echo 'skipped (--no-pull)' || echo "relay runs/<run_id> -> local branch us-fleet/<ts>")"
    say "[dry-run] 4. merge  : $([ "${AUTO_MERGE}" -eq 1 ] && echo "ff-only/--no-edit into ${BRANCH}, abort on conflict" || echo 'manual (pass --auto-merge)')"
    say "[dry-run] wait-on-exhausted: ${WAIT_MIN}m"
    [ "${JSON}" -eq 1 ] && printf '{"ok":true,"dry_run":true,"repo":"%s","branch":"%s","head":"%s"}\n' "${NAME}" "${BRANCH}" "${HEAD_SHA}"
    return 0
  fi

  # 1. push (防呆: refuses when relay holds commits you have not pulled)
  step "1/3 push → /git-relay/${NAME}.git (fleet/latest)"
  local push_args=("${TOP}" --repo "${NAME}")
  [ "${WIP}" -eq 1 ] && push_args+=(--wip)
  [ "${FORCE}" -eq 1 ] && push_args+=(--force)
  local rc=0
  PUSH_DEFER_POST=1 sync_push "${push_args[@]}" >&2 || rc=$?
  if [ "${rc}" -ne 0 ]; then
    if [ "${rc}" -eq 2 ]; then
      say "防呆: relay 上有你尚未拉回的提交（通常是上一次 work/dispatch 的结果）。"
      say "  审阅/合并: us-claude pull '${TOP}' --repo ${NAME}   然后重新执行本命令"
      say "  明确放弃: 追加 --force（旧结果仍保存在 relay 的 runs/* 分支里，不会丢）"
    fi
    return "${rc}"
  fi
  local BASE="${LAST_PUSH_SHA}"

  # 2. run with live progress on stderr; auto failover is inside fleet-run.py
  local TMP OUT
  TMP="$(mktemp -d "$(safe_tmpdir)/us-claude-work.XXXXXX")"
  trap 'rm -rf "${TMP:-}"' EXIT
  trap 'rm -rf "${TMP:-}"; exit 130' INT TERM
  OUT="${TMP}/run.json"
  local tries=0
  while :; do
    tries=$((tries + 1))
    step "2/3 run on best idle account (auto 5H/7D failover)…"
    rc=0
    printf '%s' "${PROMPT}" | ssh_us "$(with_post "${REMOTE_CMD}")" > "${OUT}" || rc=$?
    PUSH_POST_CMD=""
    eval "$(parse_run_json "${OUT}")"
    if [ "${J_OK}" != "1" ] && [ "${J_ERROR}" = "all_accounts_exhausted" ] && [ "${WAIT_MIN}" -gt 0 ] && [ "${tries}" -eq 1 ] && [ -n "${J_EARLIEST}" ]; then
      local wait_s=$(( J_EARLIEST - $(date +%s) + 60 ))
      [ "${wait_s}" -lt 60 ] && wait_s=60
      if [ "${wait_s}" -le $(( WAIT_MIN * 60 )) ]; then
        say "All 5 accounts rate-limited; earliest reset ${J_EARLIEST_ISO}. Waiting $(( wait_s / 60 ))m then retrying once (Ctrl-C to stop)…"
        sleep "${wait_s}"
        continue
      fi
      say "Earliest reset ${J_EARLIEST_ISO} is beyond --wait ${WAIT_MIN}m; not waiting."
    fi
    break
  done

  local RESULT_TXT="${OUT}.txt"
  if [ "${J_OK}" != "1" ]; then
    say "✗ run failed: ${J_ERROR} ${J_DETAIL} ${J_EARLIEST_ISO:+(earliest reset ${J_EARLIEST_ISO})}"
    journal_add work "${NAME}" "${TOP}" "${J_RUN_ID:--}" "${J_ENV:--}" "-" "-" "failed:${J_ERROR}"
    if [ "${JSON}" -eq 1 ]; then cat "${OUT}"; fi
    rm -rf "${TMP}"
    [ "${J_ERROR}" = "all_accounts_exhausted" ] && return 3
    return 1
  fi

  if [ "${JSON}" -eq 0 ]; then
    step "Claude (${J_ENV}, ${J_MODEL:-model?}, failovers=${J_FAILOVERS}, ${J_DURATION}s):"
    cat "${RESULT_TXT}"
    echo
  fi

  # 3. pull to safe branch us-fleet/<ts>
  local LB="-" MERGED="no" NEWC=0
  if [ "${J_CHANGED}" != "1" ]; then
    say "No code changes were produced (relay unchanged)."
  elif [ "${NO_PULL}" -eq 1 ]; then
    say "Result kept on relay only: us-claude pull '${TOP}' --repo ${NAME} --ref runs/${J_RUN_ID}"
  else
    step "3/3 pull → local branch"
    LB="us-fleet/$(now_tag)"
    if ! fetch_result "${TOP}" "${NAME}" "runs/${J_RUN_ID}" "${LB}"; then
      fetch_result "${TOP}" "${NAME}" "fleet/latest" "${LB}" || { say "✗ fetch failed; retry: us-claude pull '${TOP}' --ref runs/${J_RUN_ID}"; LB="-"; }
    fi
    if [ "${LB}" != "-" ]; then
      NEWC="$(git -C "${TOP}" rev-list --count "${BASE}..${LB}" 2>/dev/null || echo 0)"
      print_result_summary "${TOP}" "${BASE}" "${LB}"
      if [ "${AUTO_MERGE}" -eq 1 ]; then
        if [ "${BRANCH}" = "HEAD" ]; then
          say "auto-merge skipped: detached HEAD."
        elif [ -n "$(git -C "${TOP}" status --porcelain --untracked-files=no)" ]; then
          say "auto-merge skipped: working tree has uncommitted edits."
          [ "${LAST_PUSH_WIP}" -eq 1 ] && say "  (Your --wip edits are already inside ${LB}:  git stash && git merge ${LB} && git stash drop)"
        elif git -C "${TOP}" merge -q --ff-only "${LB}" >/dev/null 2>&1; then
          MERGED="ff"
        elif git -C "${TOP}" merge -q --no-edit "${LB}" >/dev/null 2>&1; then
          MERGED="merge"
        else
          git -C "${TOP}" merge --abort >/dev/null 2>&1 || true
          MERGED="conflict"
          say "auto-merge hit a conflict → aborted, '${BRANCH}' untouched. Resolve with: git merge ${LB}"
        fi
      fi
    fi
  fi
  # Relay now holds the result: remember it as "mine" only if merged (keeps 防呆 honest).
  if [ "${MERGED}" = "ff" ] || [ "${MERGED}" = "merge" ]; then
    git -C "${TOP}" update-ref "refs/us-fleet/last-push/${NAME}" "${J_SYNC_SHA}" 2>/dev/null || true
  elif [ "${J_CHANGED}" != "1" ]; then
    : # relay still equals our push -> next push stays green
  fi
  journal_add work "${NAME}" "${TOP}" "runs/${J_RUN_ID}" "${J_ENV}" "${LB}" "${J_SYNC_SHA:0:7}" "ok:merge=${MERGED}"

  if [ "${JSON}" -eq 1 ]; then
    python3 - "${OUT}" "${LB}" "${MERGED}" "${NEWC}" "${BASE}" <<'PY'
import json, sys
raw = open(sys.argv[1], encoding="utf-8").read()
d = json.loads(raw[raw.index("{"):])
print(json.dumps({
    "ok": True, "run_id": d.get("run_id"), "env": d.get("final_env"),
    "failovers": d.get("failovers"), "duration_sec": d.get("duration_sec"),
    "base": sys.argv[5], "local_branch": None if sys.argv[2] == "-" else sys.argv[2],
    "new_commits": int(sys.argv[4]), "merged": sys.argv[3],
    "relay_ref": "runs/" + str(d.get("run_id")), "result": d.get("result", ""),
}, ensure_ascii=False, indent=2))
PY
  else
    step "Done"
    say "  account   : ${J_ENV} (failovers=${J_FAILOVERS}, ${J_DURATION}s, run ${J_RUN_ID})"
    say "  result    : ${LB} (${NEWC} new commit(s))  merged=${MERGED}"
    if [ "${LB}" != "-" ] && [ "${MERGED}" = "no" ]; then
      say "  review    : git -C '${TOP}' diff ${BASE:0:7} ${LB}"
      say "  accept    : git -C '${TOP}' merge ${LB}"
      say "  discard   : git -C '${TOP}' branch -D ${LB}   (then next push needs --force)"
    fi
  fi
  rm -rf "${TMP}"
}

# ---------------------------------------------------------------------------
# fanout — N sub-tasks -> N idle accounts, strictly 1 account = 1 task
# ---------------------------------------------------------------------------
cmd_fanout() {
  local DIR="" REPO="" WIP=0 FORCE=0 DRY=0 JSON=0 MAXP=0 TASKS_FILE=""
  local TASKS=()
  local RUN_ARGS=()
  local POS=()
  while [ $# -gt 0 ]; do
    case "$1" in
      -C|--dir) DIR="${2:-}"; shift 2 ;;
      --repo) REPO="${2:-}"; shift 2 ;;
      -t|--task) TASKS+=("${2:-}"); shift 2 ;;
      --tasks-file) TASKS_FILE="${2:-}"; shift 2 ;;
      --max-parallel) MAXP="${2:-0}"; shift 2 ;;
      --wip) WIP=1; shift ;;
      --force) FORCE=1; shift ;;
      --dry-run) DRY=1; shift ;;
      --json) JSON=1; shift ;;
      --model|--effort|--permission-mode|--timeout-sec|--max-attempts|--simulate-rate-limit|--progress|--heartbeat-sec|--abort-grace-sec|--retry-abort-after|--first-event-timeout-sec|--pick-mode)
        RUN_ARGS+=("$1" "${2:-}"); shift 2 ;;
      --stream) RUN_ARGS+=("$1"); shift ;;
      -h|--help) usage; return 0 ;;
      -*) echo "ERROR: unknown option for fanout: $1" >&2; return 1 ;;
      *) POS+=("$1"); shift ;;
    esac
  done
  if ! [[ "${MAXP}" =~ ^[0-9]+$ ]]; then echo "ERROR: --max-parallel expects an integer" >&2; return 1; fi
  if [ -z "${DIR}" ] && [ ${#POS[@]} -gt 0 ]; then DIR="${POS[0]}"; fi
  DIR="${DIR:-.}"
  if [ -n "${TASKS_FILE}" ]; then
    [ -f "${TASKS_FILE}" ] || { echo "ERROR: tasks file not found: ${TASKS_FILE}" >&2; return 1; }
    local t
    while IFS= read -r -d '' t; do TASKS+=("$t"); done < <(python3 - "${TASKS_FILE}" <<'PY'
import sys, re
txt = open(sys.argv[1], encoding="utf-8").read()
if re.search(r"(?m)^---\s*$", txt):
    items = [b.strip() for b in re.split(r"(?m)^---\s*$", txt)]
else:
    items = [l.strip() for l in txt.splitlines() if not l.strip().startswith("#")]
for it in items:
    if it:
        sys.stdout.write(it + "\0")
PY
)
  fi
  local N=${#TASKS[@]}
  if [ "${N}" -eq 0 ]; then
    echo "ERROR: no tasks. Usage: us-claude fanout [dir] -t \"子任务1\" -t \"子任务2\" | --tasks-file f" >&2
    return 1
  fi
  resolve_local_repo "${DIR}" "${REPO}" || return 1
  local TOP="${R_TOP}" NAME="${R_NAME}"

  step "us-claude fanout · ${N} task(s) · ${NAME} · ${TOP}"
  if [ "${DRY}" -eq 1 ]; then
    local i=0
    while [ "${i}" -lt "${N}" ]; do
      say "[dry-run] task t$((i + 1)): ${TASKS[$i]:0:80}"
      i=$((i + 1))
    done
    say "[dry-run] push once → pick --json → launch min(max-parallel, eligible accounts) concurrent fleet-run.sh --prefer <distinct claude-N>"
    say "[dry-run] each result: relay runs/<run_id> → local branch us-fleet/<ts>-t<i>"
    [ "${JSON}" -eq 1 ] && printf '{"ok":true,"dry_run":true,"repo":"%s","tasks":%s}\n' "${NAME}" "${N}"
    return 0
  fi

  local rc=0
  local push_args=("${TOP}" --repo "${NAME}")
  [ "${WIP}" -eq 1 ] && push_args+=(--wip)
  [ "${FORCE}" -eq 1 ] && push_args+=(--force)
  PUSH_DEFER_POST=1 sync_push "${push_args[@]}" >&2 || rc=$?
  [ "${rc}" -ne 0 ] && { say "fanout aborted at push (see above)."; return "${rc}"; }
  case " ${RUN_ARGS[*]:-} " in *" --pick-mode "*) ;; *) RUN_ARGS+=(--pick-mode batch) ;; esac
  local BASE="${LAST_PUSH_SHA}"

  # Eligible accounts, best first (batch mode balances 7D across accounts)
  local CANDS
  CANDS="$(ssh_us "$(with_post "/opt/orca-fleet/bin/fleet-pick.sh --json --mode batch --repo $(q "${NAME}")")" 2>/dev/null | python3 -c '
import sys, json
try:
    d = json.loads(sys.stdin.read())
except Exception:
    d = {}
print(" ".join(c["instance"] for c in (d.get("candidates") or [])))
' || true)"
  PUSH_POST_CMD=""
  # shellcheck disable=SC2206
  local CAND_ARR=(${CANDS})
  local NC=${#CAND_ARR[@]}
  if [ "${NC}" -eq 0 ]; then
    say "✗ no eligible account right now (all busy / rate-limited). Check: us-claude board"
    return 3
  fi
  local P="${NC}"
  [ "${MAXP}" -gt 0 ] && [ "${MAXP}" -lt "${P}" ] && P="${MAXP}"
  local MUX_CAP=$(( US_SSH_MAX_SESSIONS - 3 ))
  [ "${MUX_CAP}" -lt 1 ] && MUX_CAP=1
  if [ "${US_SSH_MUX}" = "1" ] && [ "${P}" -gt "${MUX_CAP}" ]; then
    say "NOTE: capping parallel=${P} -> ${MUX_CAP} (sshd MaxSessions=${US_SSH_MAX_SESSIONS} on shared mux)"
    P="${MUX_CAP}"
  fi
  [ "${N}" -lt "${P}" ] && P="${N}"
  say "eligible accounts: ${CANDS}  → parallel=${P}"
  [ "${N}" -gt "${P}" ] && say "NOTE: ${N} tasks > ${P} slots; later waves start from relay fleet/latest as left by earlier waves."

  local TMP TAG
  TMP="$(mktemp -d "$(safe_tmpdir)/us-claude-fanout.XXXXXX")"
  TAG="$(now_tag)"
  local PIDS=""
  trap 'for p in ${PIDS}; do kill "$p" 2>/dev/null || true; done' INT TERM

  local i=0
  while [ "${i}" -lt "${N}" ]; do
    local wave_end=$(( i + P ))
    [ "${wave_end}" -gt "${N}" ] && wave_end="${N}"
    PIDS=""
    local j="${i}"
    while [ "${j}" -lt "${wave_end}" ]; do
      local inst="${CAND_ARR[$(( (j - i) % NC ))]}"
      local cmd="/opt/orca-fleet/bin/fleet-run.sh --prompt-stdin --json --no-latest --repo $(q "${NAME}") --prefer $(q "${inst}")"
      if [ ${#RUN_ARGS[@]} -gt 0 ]; then
        local a
        for a in "${RUN_ARGS[@]}"; do cmd+=" $(q "$a")"; done
      fi
      local body
      body="【并行扇出子任务 t$((j + 1))/${N}】你只负责下面这一个子任务，不要处理其它子任务，改动尽量局限在相关文件，完成后自行验证。

${TASKS[$j]}"
      ( printf '%s' "${body}" | ssh_us "${cmd}" > "${TMP}/t$((j + 1)).json" 2> "${TMP}/t$((j + 1)).log"; echo $? > "${TMP}/t$((j + 1)).rc" ) &
      PIDS="${PIDS} $!"
      say "  t$((j + 1)) → prefer us-${inst}   (log: ${TMP}/t$((j + 1)).log)"
      sleep 2   # stagger picks so the router sees the previous lock
      j=$((j + 1))
    done
    # progress ticker (bash 3.2: no wait -n)
    while :; do
      local alive=0 p
      for p in ${PIDS}; do kill -0 "$p" 2>/dev/null && alive=$((alive + 1)); done
      [ "${alive}" -eq 0 ] && break
      say "  [fanout] wave $(( i / P + 1 )): $(( wave_end - i - alive ))/$(( wave_end - i )) done…"
      sleep 15
    done
    for p in ${PIDS}; do wait "$p" 2>/dev/null || true; done
    i="${wave_end}"
  done
  trap - INT TERM

  # Collect + pull
  step "fanout results"
  local SUMMARY="${TMP}/summary.tsv"
  : > "${SUMMARY}"
  local k=1 okc=0
  while [ "${k}" -le "${N}" ]; do
    eval "$(parse_run_json "${TMP}/t${k}.json")"
    local lb="-" nc=0
    if [ "${J_OK}" = "1" ]; then
      okc=$((okc + 1))
      if [ "${J_CHANGED}" = "1" ]; then
        lb="us-fleet/${TAG}-t${k}"
        if fetch_result "${TOP}" "${NAME}" "runs/${J_RUN_ID}" "${lb}"; then
          nc="$(git -C "${TOP}" rev-list --count "${BASE}..${lb}" 2>/dev/null || echo 0)"
        else
          lb="fetch-failed"
        fi
      fi
    fi
    printf 't%s\t%s\t%s\t%s\t%s\t%s\t%s\n' "${k}" "$([ "${J_OK}" = "1" ] && echo OK || echo "${J_ERROR:-ERR}")" "${J_ENV:--}" "${J_FAILOVERS}" "${lb}" "${nc}" "${J_RUN_ID:--}" >> "${SUMMARY}"
    journal_add fanout "${NAME}" "${TOP}" "runs/${J_RUN_ID:--}" "${J_ENV:--}" "${lb}" "${J_SYNC_SHA:0:7}" "$([ "${J_OK}" = "1" ] && echo ok || echo "failed:${J_ERROR}")"
    k=$((k + 1))
  done

  if [ "${JSON}" -eq 1 ]; then
    python3 - "${SUMMARY}" "${BASE}" <<'PY'
import json, sys
rows = [l.rstrip("\n").split("\t") for l in open(sys.argv[1], encoding="utf-8") if l.strip()]
print(json.dumps({"base": sys.argv[2], "tasks": [
    {"task": r[0], "status": r[1], "env": r[2], "failovers": int(r[3] or 0),
     "local_branch": None if r[4] in ("-", "fetch-failed") else r[4], "new_commits": int(r[5] or 0), "run_id": r[6]}
    for r in rows]}, ensure_ascii=False, indent=2))
PY
  else
    printf '%-4s %-10s %-12s %-3s %-34s %-4s %s\n' TASK STATUS ENV FO LOCAL_BRANCH NEW RUN_ID >&2
    while IFS="$(printf '\t')" read -r a b c d e f g; do
      printf '%-4s %-10s %-12s %-3s %-34s %-4s %s\n' "$a" "${b:0:10}" "$c" "$d" "$e" "$f" "$g" >&2
    done < "${SUMMARY}"
    say ""
    say "${okc}/${N} succeeded. Per-task Claude answers: ${TMP}/t*.json(.txt) · logs: ${TMP}/t*.log"
    say "Review each: git -C '${TOP}' diff ${BASE:0:7} us-fleet/${TAG}-t<i>"
    say "Integrate  : git -C '${TOP}' merge us-fleet/${TAG}-t1 us-fleet/${TAG}-t2 …   (octopus; conflicts → merge one by one)"
    say "Note: fanout passed --no-latest so relay fleet/latest stays at base ${BASE:0:7}; each task is saved at refs/heads/runs/<run_id>."
  fi
  [ "${okc}" -eq "${N}" ] || return 1
}

# ---------------------------------------------------------------------------
# dispatch (compatible; --sync, repo-targeted worktree, closed-loop instructions)
# ---------------------------------------------------------------------------
REMOTE_ALIGN_SCRIPT='
set -euo pipefail
mkdir -p /home/coder/workspaces
if [ ! -d "$REPO_PATH/.git" ]; then
  git clone --no-local -q "$RELAY_BARE" "$REPO_PATH"
  cd "$REPO_PATH"
  git remote rename origin relay >/dev/null 2>&1 || true
else
  cd "$REPO_PATH"
  git remote get-url relay >/dev/null 2>&1 || git remote add relay "$RELAY_BARE"
  if [ -n "$(git status --porcelain)" ]; then
    TS=$(date -u +%Y%m%d-%H%M%S)
    git checkout -q -b "backup/pre-dispatch-${TS}"
    git add -A
    git -c user.name="Orca Sync" -c user.email="sync@local" commit -q -m "backup: pre-dispatch snapshot"
  fi
fi
git fetch -q "$RELAY_BARE" refs/heads/fleet/latest
git checkout -q -B fleet-work FETCH_HEAD
echo "ALIGNED:$(git rev-parse --short HEAD)"
'

# Single-RTT dispatch --sync: (deferred push post-step ;) pick ; align in picked container.
DISPATCH_PREP_SCRIPT='
set -uo pipefail
REPO_PATH="$1"; RELAY_BARE="$2"; shift 2
PJ="$(/opt/orca-fleet/bin/fleet-pick.sh --json "$@")" || true
printf "%s\n@@US_CLAUDE_PICK_END@@\n" "$PJ"
INST="$(printf "%s" "$PJ" | python3 -c "
import sys, json
try:
    d = json.load(sys.stdin)
except Exception:
    d = {}
print((d.get(\"selected\") or {}).get(\"instance\", \"\"))
")"
case "$INST" in ""|*[!A-Za-z0-9._-]*) exit 0 ;; esac
if OUT="$(docker exec -i -u coder -e EGRESS_PROXY_URL= -e REPO_PATH="$REPO_PATH" -e RELAY_BARE="$RELAY_BARE" "orca-$INST" bash -s <<"__US_CLAUDE_ALIGN__"
'
DISPATCH_PREP_TAIL='
__US_CLAUDE_ALIGN__
)"; then
  printf "%s\n" "$OUT" | tail -n 1
else
  echo ALIGN_FAILED
fi
'

dispatch_orca_worker() {
  local REPO=""
  local SPEC_TEXT=""
  local SPEC_FILE=""
  local MODEL=""
  local EFFORT=""
  local PREFER=""
  local EXCLUDE=""
  local KEEP_OPEN=0
  local JSON_MODE=0
  local SYNC=0 SYNC_DIR="" WIP=0 FORCE=0 DRY=0
  local POS_ARGS=()

  while [ $# -gt 0 ]; do
    case "$1" in
      --repo) REPO="${2:-}"; shift 2 ;;
      --spec) SPEC_TEXT="${2:-}"; shift 2 ;;
      --spec-file) SPEC_FILE="${2:-}"; shift 2 ;;
      --model) MODEL="${2:-}"; shift 2 ;;
      --effort) EFFORT="${2:-}"; shift 2 ;;
      --prefer) PREFER="${2:-}"; shift 2 ;;
      --exclude) EXCLUDE="${2:-}"; shift 2 ;;
      --keep-open) KEEP_OPEN=1; shift ;;
      --json) JSON_MODE=1; shift ;;
      --sync)
        SYNC=1
        if [ $# -ge 2 ] && [ -d "$2" ]; then SYNC_DIR="$2"; shift 2; else shift; fi
        ;;
      --wip) WIP=1; shift ;;
      --force) FORCE=1; shift ;;
      --dry-run) DRY=1; shift ;;
      -h|--help) usage; return 0 ;;
      *) POS_ARGS+=("$1"); shift ;;
    esac
  done

  if [ -n "${SPEC_FILE}" ]; then
    SPEC_TEXT="$(cat "${SPEC_FILE}")"
  elif [ -z "${SPEC_TEXT}" ] && [ ${#POS_ARGS[@]} -gt 0 ]; then
    SPEC_TEXT="${POS_ARGS[*]}"
  fi

  if [ -z "${SPEC_TEXT}" ]; then
    echo "ERROR: spec is empty. Usage: us-claude dispatch [--repo <name>] [--sync [dir]] \"<spec>\"" >&2
    return 1
  fi

  local TOP=""
  if [ "${SYNC}" -eq 1 ]; then
    resolve_local_repo "${SYNC_DIR:-.}" "${REPO}" || return 1
    TOP="${R_TOP}"
    REPO="${R_NAME}"
  fi
  local TAG="dispatch-$(now_tag)"

  if [ "${DRY}" -eq 1 ]; then
    say "[dry-run] dispatch repo=${REPO:-<none>} sync=${SYNC} ${TOP:+dir=${TOP}}"
    [ "${SYNC}" -eq 1 ] && say "[dry-run] 1. push ${TOP} → relay fleet/latest$([ "${WIP}" -eq 1 ] && echo ' (--wip)')"
    say "[dry-run] 2. fleet-pick.sh --json${REPO:+ --repo ${REPO}}${PREFER:+ --prefer ${PREFER}}${EXCLUDE:+ --exclude ${EXCLUDE}}"
    [ "${SYNC}" -eq 1 ] && say "[dry-run] 3. align container repo ${REMOTE_WS}/${REPO} to fleet/latest (dirty → backup/pre-dispatch-*)"
    say "[dry-run] 4. ${ORCA_BIN} orchestration worker-start --on us-claude-N --worktree <${REPO:+repo worktree or }workspaces> --agent claude"
    [ -n "${REPO}" ] && say "[dry-run] 5. worker pushes result to relay runs/${TAG}; collect: us-claude pull ${TOP:-<dir>} --ref runs/${TAG}"
    return 0
  fi

  if [ "${SYNC}" -eq 1 ]; then
    local push_args=("${TOP}" --repo "${REPO}")
    [ "${WIP}" -eq 1 ] && push_args+=(--wip)
    [ "${FORCE}" -eq 1 ] && push_args+=(--force)
    PUSH_DEFER_POST=1 sync_push "${push_args[@]}" >&2 || return $?
  fi

  local PICK_ARGS=""
  [ -n "${REPO}" ] && PICK_ARGS+=" --repo $(q "${REPO}")"
  [ -n "${PREFER}" ] && PICK_ARGS+=" --prefer $(q "${PREFER}")"
  [ -n "${EXCLUDE}" ] && PICK_ARGS+=" --exclude $(q "${EXCLUDE}")"

  local PICK_JSON="" ALIGN="" TARGET_ENV="" TARGET_INST="" HAS_REPO="0"
  if [ "${FLEET_MODE}" = "single" ]; then
    TARGET_ENV="${SINGLE_ENV_NAME}"
    TARGET_INST="single"
    if [ "${SYNC}" -eq 1 ] && [ -n "${REPO}" ]; then
      ALIGN="$(printf '%s' "${REMOTE_ALIGN_SCRIPT}" | ssh_us "$(with_post "runuser -u coder -- env REPO_PATH=$(q "${REMOTE_WS}/${REPO}") RELAY_BARE=$(q "${RELAY_DIR}/${REPO}.git") bash -s")" 2>/dev/null | tail -n 1 || true)"
      PUSH_POST_CMD=""
    elif [ -n "${REPO}" ]; then
      HAS_REPO="1"
    fi
  else
    if [ "${SYNC}" -eq 1 ] && [ -n "${REPO}" ]; then
      local PREP_OUT PREP_SCRIPT
      PREP_SCRIPT="${DISPATCH_PREP_SCRIPT}${REMOTE_ALIGN_SCRIPT}${DISPATCH_PREP_TAIL}"
      PREP_OUT="$(printf '%s' "${PREP_SCRIPT}" | ssh_us "$(with_post "bash -s -- $(q "${REMOTE_WS}/${REPO}") $(q "/git-relay/${REPO}.git")${PICK_ARGS}")" || true)"
      PUSH_POST_CMD=""
      PICK_JSON="$(printf '%s\n' "${PREP_OUT}" | sed '/^@@US_CLAUDE_PICK_END@@$/,$d')"
      ALIGN="$(printf '%s\n' "${PREP_OUT}" | sed '1,/^@@US_CLAUDE_PICK_END@@$/d' | tail -n 1)"
    else
      PICK_JSON="$(ssh_us "${REMOTE_FLEET_DIR}/bin/fleet-pick.sh --json${PICK_ARGS}" || true)"
    fi
    read -r TARGET_ENV TARGET_INST HAS_REPO < <(python3 -c '
import sys, json
try:
    d = json.loads(sys.stdin.read())
except Exception:
    d = {}
s = d.get("selected") or {}
repo = sys.argv[1]
if not s:
    print("- - 0")
else:
    print(s["env_name"], s["instance"], "1" if repo and repo in (s.get("repos") or []) else "0")
' "${REPO}" <<< "${PICK_JSON}") || true
    if [ -z "${TARGET_ENV:-}" ] || [ "${TARGET_ENV}" = "-" ]; then
      echo "ERROR: no eligible US Claude account right now (all busy or rate-limited). See: us-claude board" >&2
      return 3
    fi
  fi

  local REPO_PATH=""
  if [ -n "${REPO}" ]; then
    REPO_PATH="${REMOTE_WS}/${REPO}"
    if [ "${SYNC}" -eq 1 ]; then
      case "${ALIGN}" in
        ALIGNED:*) ;;
        *)
          echo "ERROR: could not align ${REPO_PATH} on ${TARGET_ENV}" >&2
          return 1
          ;;
      esac
      [ "${JSON_MODE}" -eq 0 ] && say "[us-claude dispatch] ${TARGET_ENV}: ${REPO_PATH} ${ALIGN}"
      HAS_REPO=1
    fi
    [ "${HAS_REPO:-0}" = "1" ] || REPO_PATH=""
  fi

  # Worktree: the repo itself when available, otherwise the paired workspaces folder (old behaviour)
  local WT_ID=""
  if [ -n "${REPO_PATH}" ]; then
    "${ORCA_BIN}" repo add --path "${REPO_PATH}" --kind git --environment "${TARGET_ENV}" --json >/dev/null 2>&1 || true
    WT_ID="$("${ORCA_BIN}" worktree list --environment "${TARGET_ENV}" --json 2>/dev/null | python3 -c '
import sys, json
want = sys.argv[1]
try:
    d = json.loads(sys.stdin.read())
except Exception:
    raise SystemExit(0)
for w in (d.get("result") or {}).get("worktrees") or []:
    if w.get("path") == want:
        print("id:" + w["id"]); break
' "${REPO_PATH}" || true)"
  fi
  if [ -z "${WT_ID}" ]; then
    local WT_JSON
    WT_JSON="$("${ORCA_BIN}" worktree list --environment "${TARGET_ENV}" --json)"
    WT_ID="$(python3 -c '
import sys, json
d = json.loads(sys.stdin.read())
wts = (d.get("result") or {}).get("worktrees") or []
if not wts:
    raise SystemExit(1)
print("id:" + wts[0]["id"])
' <<< "${WT_JSON}")"
  fi

  # Closed-loop footer: tell the worker where it is and how to hand code back
  if [ -n "${REPO_PATH}" ]; then
    SPEC_TEXT="${SPEC_TEXT}

---
[us-claude dispatch] 工作目录: ${REPO_PATH}（若当前不在该目录，先 cd 进去）。
完成并自测后必须执行（把结果交回主人本地）：
  git add -A && git commit -m \"<简述>\"   # 若有未提交改动
  git push relay HEAD:refs/heads/runs/${TAG} HEAD:refs/heads/fleet/latest --force
不要 push 到其它远端，不要读取或复制任何凭据文件。"
  fi

  local ORCA_ARGS=(orchestration worker-start --on "${TARGET_ENV}" --worktree "${WT_ID}" --agent claude --spec-file -)
  [ -n "${MODEL}" ] && ORCA_ARGS+=(--model "${MODEL}")
  [ -n "${EFFORT}" ] && ORCA_ARGS+=(--effort "${EFFORT}")
  [ "${KEEP_OPEN}" -eq 1 ] && ORCA_ARGS+=(--keep-open)
  [ "${JSON_MODE}" -eq 1 ] && ORCA_ARGS+=(--json)

  if [ "${JSON_MODE}" -eq 0 ]; then
    echo "[us-claude dispatch] Auto-selected ${TARGET_ENV} (${WT_ID})" >&2
  fi

  printf '%s' "${SPEC_TEXT}" | "${ORCA_BIN}" "${ORCA_ARGS[@]}"

  if [ -n "${REPO_PATH}" ]; then
    journal_add dispatch "${REPO}" "${TOP:--}" "runs/${TAG}" "${TARGET_ENV}" "-" "-" "started"
    if [ "${JSON_MODE}" -eq 0 ]; then
      say "[us-claude dispatch] When the worker finishes, collect with:"
      say "  us-claude pull ${TOP:+'${TOP}' }--repo ${REPO} --ref runs/${TAG}"
    fi
  fi
}

# ---------------------------------------------------------------------------
# board — one screen global progress (single SSH round trip; host status || runs;
# local tunnel port scan overlapped with network wait)
# ---------------------------------------------------------------------------
BOARD_REMOTE='t=$(mktemp) || exit 1; trap "rm -f \"$t\"" EXIT
/opt/orca-fleet/bin/fleet-runs.sh 8 '"'"'@@J@@'"'"' >"$t" 2>/dev/null &
/opt/orca-fleet/bin/fleet-status.sh '"'"'@@J@@'"'"' 2>/dev/null || echo "@@US_CLAUDE_STATUS_FAILED@@"
wait
echo "@@US_CLAUDE_RUNS@@"
if [ -s "$t" ]; then cat "$t"; else echo "@@US_CLAUDE_RUNS_FAILED@@"; fi'

board_remote_cmd() {
  local s="${BOARD_REMOTE//@@J@@/$1}"
  printf 'bash -c %q' "${s}"
}

cmd_board() {
  local JSON=0
  for a in "$@"; do [ "$a" = "--json" ] && JSON=1; done
  local T
  T="$(mktemp -d "$(safe_tmpdir)/us-claude-board.XXXXXX")"
  trap 'rm -rf "${T:-}"' EXIT
  if [ "${JSON}" -eq 1 ]; then
    ssh_us "$(board_remote_cmd --json)" > "${T}/all.txt" 2>/dev/null || true
    sed '/^@@US_CLAUDE_RUNS@@$/,$d' "${T}/all.txt" > "${T}/status.json"
    sed '1,/^@@US_CLAUDE_RUNS@@$/d' "${T}/all.txt" > "${T}/runs.json"
    python3 - "${T}/status.json" "${T}/runs.json" "${JOURNAL}" <<'PY'
import json, os, sys
def load(p):
    try:
        return json.load(open(p, encoding="utf-8"))
    except Exception:
        return None
j = []
if os.path.exists(sys.argv[3]):
    for l in open(sys.argv[3], encoding="utf-8").read().splitlines()[-10:]:
        f = l.split("\t")
        if len(f) >= 9:
            j.append(dict(zip(["ts", "kind", "repo", "dir", "ref", "env", "local_branch", "sha", "status"], f)))
print(json.dumps({"status": load(sys.argv[1]), "runs": load(sys.argv[2]), "journal": j}, ensure_ascii=False, indent=2))
PY
    rm -rf "${T}"
    return 0
  fi
  ( list_tunnel_ports > "${T}/ports" ) &
  local LSOF_PID=$!
  local MUX_LINE=""
  if [ "${US_SSH_MUX}" = "1" ] && [ -z "${SSH_TEST_HOOK}" ] && [ -n "${REMOTE_HOST}" ]; then
    build_ssh_opts
    if with_deadline 2 ssh "${SSH_BASE_OPTS[@]}" -O check "${REMOTE_HOST}" >/dev/null 2>&1; then
      MUX_LINE="=== CLI SSH mux: warm (${US_SSH_CTL_DIR}) ==="
    else
      MUX_LINE="=== CLI SSH mux: cold (first call opens it) ==="
    fi
  fi
  ssh_us "$(board_remote_cmd "")" > "${T}/all.txt" 2>/dev/null || true
  wait "${LSOF_PID}" 2>/dev/null || true
  local PORTS_UP
  PORTS_UP="$(cat "${T}/ports" 2>/dev/null || true)"
  echo "=== Local SSH Tunnel ports: ${PORTS_UP:-DOWN!} ==="
  [ -n "${MUX_LINE}" ] && echo "${MUX_LINE}"
  if [ -s "${T}/all.txt" ]; then
    sed '/^@@US_CLAUDE_RUNS@@$/,$d' "${T}/all.txt" | sed 's/^@@US_CLAUDE_STATUS_FAILED@@$/(fleet status unavailable)/'
  else
    echo "(fleet status unavailable)"
  fi
  echo
  echo "=== Recent fleet runs ==="
  if grep -q '^@@US_CLAUDE_RUNS@@$' "${T}/all.txt" 2>/dev/null; then
    sed '1,/^@@US_CLAUDE_RUNS@@$/d' "${T}/all.txt" | sed 's/^@@US_CLAUDE_RUNS_FAILED@@$/(run history unavailable)/'
  else
    echo "(run history unavailable)"
  fi
  rm -rf "${T}"
  echo
  echo "=== My recent work / dispatch / fanout (local journal) ==="
  if [ -s "${JOURNAL}" ]; then
    printf '%-19s %-8s %-16s %-32s %-12s %-28s %s\n' TIME KIND REPO RELAY_REF ENV LOCAL_BRANCH STATUS
    tail -n 10 "${JOURNAL}" | while IFS="$(printf '\t')" read -r ts kind repo _dir ref env lb _sha status; do
      printf '%-19s %-8s %-16s %-32s %-12s %-28s %s\n' "${ts}" "${kind}" "${repo:0:16}" "${ref:0:32}" "${env}" "${lb:0:28}" "${status}"
    done
  else
    echo "(empty — start with: us-claude work . \"<需求>\")"
  fi
}

# ---------------------------------------------------------------------------
# capabilities — Machine-readable local capability descriptor (zero SSH/net)
# ---------------------------------------------------------------------------
detect_client_platform() {
  local u
  u="$(uname -s 2>/dev/null || echo unknown)"
  case "${u}" in
    Darwin) echo "darwin" ;;
    Linux)
      if [ -r /proc/version ] && grep -qiE 'microsoft|wsl' /proc/version 2>/dev/null; then
        echo "wsl"
      else
        echo "linux"
      fi
      ;;
    MINGW*|MSYS*|CYGWIN*) echo "windows" ;;
    *) echo "unknown" ;;
  esac
}

cmd_capabilities() {
  local JSON_MODE=0 a
  for a in "$@"; do
    case "$a" in
      --json) JSON_MODE=1 ;;
      -h|--help) usage; return 0 ;;
    esac
  done

  local PLAT
  PLAT="$(detect_client_platform)"
  local CUR_MODE="${FLEET_MODE}"
  case "${CUR_MODE}" in
    single|docker-fleet) ;;
    *) CUR_MODE="docker-fleet" ;;
  esac

  if [ "$CUR_MODE" = "docker-fleet" ] && [ "$JSON_MODE" -eq 1 ]; then
    local driver
    driver="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/fleet_client.py"
    [ -f "$driver" ] || driver="$CONFIG_DIR/lib/fleet_client.py"
    python3 -I -B "$driver" capabilities --json
    return
  fi
  if [ "${JSON_MODE}" -eq 1 ]; then
    cat <<EOF
{
  "protocolVersion": "1.0",
  "version": "${ORCA_CLAUDE_VERSION}",
  "platform": "${PLAT}",
  "configuredMode": "${CUR_MODE}",
  "modes": [
    "single",
    "docker-fleet"
  ],
  "operations": [
    "capabilities",
    "doctor",
    "status",
    "board",
    "work",
    "go",
    "run",
    "dispatch",
    "pair",
    "egress-check",
    "fanout",
    "pick",
    "push",
    "pull",
    "repos",
    "runs",
    "cooldown",
    "handoff",
    "add-node",
    "mux"
  ],
  "preflightChecks": [
    "egress",
    "doh",
    "split-routing",
    "doctor"
  ],
  "usageHubSupported": true,
  "installBundleScripts": {
    "unix": "install-bundle.sh",
    "windows": "install-bundle.ps1",
    "packager": "scripts/pack-client.sh"
  }
}
EOF
  else
    echo "=== orca-claude capabilities ==="
    echo "  Protocol Version : 1.0"
    echo "  CLI Version      : ${ORCA_CLAUDE_VERSION}"
    echo "  Platform         : ${PLAT} (configured mode: ${CUR_MODE})"
    echo "  Modes            : single, docker-fleet"
    echo "  Preflight Checks : egress, doh, split-routing, doctor"
    echo "  UsageHub         : supported"
    echo "  Bundle Scripts   : install-bundle.sh, install-bundle.ps1, scripts/pack-client.sh"
  fi
}

# ---------------------------------------------------------------------------
# doctor — End-to-end health & delivery acceptance checklist (single & docker-fleet)
# ---------------------------------------------------------------------------
cmd_doctor() {
  local JSON_MODE=0
  local a
  for a in "$@"; do
    case "$a" in
      --json) JSON_MODE=1 ;;
      -h|--help) usage; return 0 ;;
    esac
  done

  local TMP_DOC
  TMP_DOC="$(mktemp -d "$(safe_tmpdir)/orca-doctor.XXXXXX")"
  trap 'rm -rf "${TMP_DOC:-}"' EXIT
  local CHECKS_TSV="${TMP_DOC}/checks.tsv"
  : > "${CHECKS_TSV}"

  local PASS_C=0 WARN_C=0 FAIL_C=0 SKIP_C=0

  doc_add() {
    # id status title detail hint
    local id="$1" st="$2" title="$3" detail="$4" hint="${5:-}"
    case "${st}" in
      PASS) PASS_C=$((PASS_C + 1)) ;;
      WARN) WARN_C=$((WARN_C + 1)) ;;
      FAIL) FAIL_C=$((FAIL_C + 1)) ;;
      SKIP) SKIP_C=$((SKIP_C + 1)) ;;
    esac
    # Strip newlines/tabs so TSV remains strictly 5 columns
    detail="$(printf '%s' "${detail}" | tr '\n\t' '  ')"
    hint="$(printf '%s' "${hint}" | tr '\n\t' '  ')"
    printf '%s\t%s\t%s\t%s\t%s\n' "${id}" "${st}" "${title}" "${detail}" "${hint}" >> "${CHECKS_TSV}"
  }

  # 1. Config & SSH key permissions
  local cfg_issues="" key_perm=""
  if [ -z "${REMOTE_HOST}" ] && [ -z "${SSH_TEST_HOOK}" ]; then
    cfg_issues="ORCA_FLEET_HOST is empty"
  fi
  if [ ! -f "${SSH_KEY}" ] && [ -z "${SSH_TEST_HOOK}" ]; then
    cfg_issues="${cfg_issues:+${cfg_issues}; }SSH key missing (${SSH_KEY})"
  elif [ -f "${SSH_KEY}" ]; then
    key_perm="$(file_perm_octal "${SSH_KEY}")"
    case "${key_perm}" in
      600|400) ;;
      "") ;;
      *) cfg_issues="${cfg_issues:+${cfg_issues}; }SSH key permission too open (${key_perm}, expected 600)" ;;
    esac
  fi
  if [ ! -f "${KNOWN_HOSTS}" ] && [ -z "${SSH_TEST_HOOK}" ]; then
    cfg_issues="${cfg_issues:+${cfg_issues}; }known_hosts missing (${KNOWN_HOSTS})"
  fi

  if [ -n "${cfg_issues}" ]; then
    doc_add "config_key" "FAIL" "Config & SSH key permissions" "${cfg_issues}" \
      "Run chmod 600 '${SSH_KEY}' and verify '${CONFIG_FILE}'"
  else
    local perm_note="${key_perm:-hook}"
    doc_add "config_key" "PASS" "Config & SSH key permissions" \
      "mode=${FLEET_MODE}, host=${REMOTE_HOST:-test-hook}, key_perm=${perm_note}" ""
  fi

  # 2. SSH connectivity & ControlMaster status
  local SSH_OK=0 MUX_STATE="disabled"
  if [ -n "${SSH_TEST_HOOK}" ] || { [ -n "${REMOTE_HOST}" ] && [ -f "${SSH_KEY}" ] && [ -f "${KNOWN_HOSTS}" ]; }; then
    if [ "${US_SSH_MUX}" = "1" ] && [ -z "${SSH_TEST_HOOK}" ]; then
      build_ssh_opts
      if with_deadline 2 ssh "${SSH_BASE_OPTS[@]}" -O check "${REMOTE_HOST}" >/dev/null 2>&1; then
        MUX_STATE="warm"
      else
        MUX_STATE="cold"
      fi
    elif [ -n "${SSH_TEST_HOOK}" ]; then
      MUX_STATE="test-hook"
    fi
    if ssh_us "echo ORCA_SSH_OK" 2>/dev/null | grep -q "ORCA_SSH_OK"; then
      SSH_OK=1
      if [ "${US_SSH_MUX}" = "1" ] && [ -z "${SSH_TEST_HOOK}" ]; then
        if with_deadline 2 ssh "${SSH_BASE_OPTS[@]}" -O check "${REMOTE_HOST}" >/dev/null 2>&1; then
          MUX_STATE="warm"
        fi
      fi
      doc_add "ssh_mux" "PASS" "SSH connectivity & ControlMaster" \
        "connected to ${REMOTE_HOST:-test-hook} (mux=${MUX_STATE})" ""
    else
      doc_add "ssh_mux" "FAIL" "SSH connectivity & ControlMaster" \
        "cannot connect to ${REMOTE_HOST:-<unset>} (mux=${MUX_STATE})" \
        "Verify VPS authorized_keys, known_hosts, and network reachability"
    fi
  else
    doc_add "ssh_mux" "FAIL" "SSH connectivity & ControlMaster" \
      "skipped because config/key check failed" "Fix config & SSH key first"
  fi

  # 3. Local required tunnel ports listening
  local REQ_PORTS LISTEN_RAW MISSING_PORTS="" REQ_COUNT=0 UP_COUNT=0 p
  REQ_PORTS="$(fleet_ports_list)"
  LISTEN_RAW="$(list_tunnel_ports)"
  for p in ${REQ_PORTS}; do
    REQ_COUNT=$((REQ_COUNT + 1))
    case " ${LISTEN_RAW} " in
      *":${p} "*|*":${p},"*|*" ${p} "*)
        UP_COUNT=$((UP_COUNT + 1))
        ;;
      *)
        MISSING_PORTS="${MISSING_PORTS:+${MISSING_PORTS} }${p}"
        ;;
    esac
  done
  if [ "${REQ_COUNT}" -eq 0 ]; then
    doc_add "tunnels" "WARN" "Local SSH tunnel ports" "no ports configured" ""
  elif [ -z "${MISSING_PORTS}" ]; then
    doc_add "tunnels" "PASS" "Local SSH tunnel ports" \
      "all ${UP_COUNT}/${REQ_COUNT} loopback ports listening (${REQ_PORTS})" ""
  else
    doc_add "tunnels" "FAIL" "Local SSH tunnel ports" \
      "${UP_COUNT}/${REQ_COUNT} listening; missing: ${MISSING_PORTS}" \
      "Start local tunnels (macOS: gen-tunnels.sh --install, Linux: systemctl --user start orca-claude-tunnel@<port>, WSL: orca-claude-tunnels start)"
  fi

  # 4. Remote runtime health (mode-aware)
  if [ "${SSH_OK}" -eq 1 ]; then
    if [ "${FLEET_MODE}" = "single" ]; then
      local ST_JSON="${TMP_DOC}/single-status.json"
      ssh_us "${REMOTE_FLEET_DIR}/bin/single-status.sh --json" > "${ST_JSON}" 2>/dev/null || true
      eval "$(python3 - "${ST_JSON}" <<'PY'
import json, shlex, sys
try:
    raw = open(sys.argv[1], encoding="utf-8").read()
    d = json.loads(raw[raw.index("{"):]) if "{" in raw else {}
except Exception:
    d = {}
if not d:
    st, det, hint = "FAIL", "could not query single-status.sh on VPS", "Re-run server/setup-server.sh --mode single"
else:
    svc = d.get("service_state", "unknown")
    loop = bool(d.get("loopback_listening"))
    pub = bool(d.get("public_exposed"))
    cver = d.get("claude_version") or ""
    cauth = d.get("claude_auth") or "unknown"
    port = d.get("port", 16768)
    det = f"orca-single.service={svc}, loopback=127.0.0.1:{port}({'up' if loop else 'down'}), claude={cver or 'missing'}, auth={cauth}"
    if svc != "active" or not loop or pub or not cver:
        st = "FAIL"
        hint = "Check `systemctl status orca-single.service` and ensure binding is 127.0.0.1 only"
        if pub:
            det += " [PUBLIC_EXPOSED!]"
    elif cauth not in ("logged_in", "api_key"):
        st = "WARN"
        hint = "End-user action required: run `su - coder -c 'claude auth login'` (or configure personal ANTHROPIC_API_KEY)"
    else:
        st = "PASS"
        hint = ""
print("R_ST=" + shlex.quote(st))
print("R_DET=" + shlex.quote(det))
print("R_HINT=" + shlex.quote(hint))
PY
)"
      doc_add "remote_runtime" "${R_ST}" "Remote runtime (single mode)" "${R_DET}" "${R_HINT}"
    else
      local ST_JSON="${TMP_DOC}/fleet-status.json"
      ssh_us "${REMOTE_FLEET_DIR}/bin/fleet-status.sh --json" > "${ST_JSON}" 2>/dev/null || true
      eval "$(python3 - "${ST_JSON}" <<'PY'
import json, shlex, sys
try:
    raw = open(sys.argv[1], encoding="utf-8").read()
    d = json.loads(raw[raw.index("{"):]) if "{" in raw else {}
except Exception:
    d = {}
if not d:
    st, det, hint = "FAIL", "could not query fleet-status.sh on VPS", "Verify /opt/orca-fleet/bin/fleet-status.sh"
else:
    ks = d.get("killswitch_active")
    ks_ok = ks is True
    mih = str(d.get("mihomo") or d.get("mihomo_status") or "").lower()
    mih_ok = mih in ("running", "up", "ok", "active")
    insts = d.get("instances") or []
    total = len(insts)
    ready = 0
    drifted = []
    for it in insts:
        if it.get("eligible") is True:
            ready += 1
        cd = str(it.get("cooldown_reason") or it.get("cooldown") or "")
        if "egress_drift" in cd:
            drifted.append(it.get("instance") or it.get("name") or "?")
    det = f"KillSwitch={'ON' if ks_ok else 'OFF'}, Mihomo={mih or 'unknown'}, Ready={ready}/{total}, egress_drift={len(drifted)}"
    if (not ks_ok) or (not mih_ok) or ready == 0 or any(type(it.get("eligible")) is not bool for it in insts):
        st = "FAIL"
        hint = "Check `orca-claude status` and VPS `orca-killswitch.service` / `orca-mihomo`"
    elif drifted:
        st = "WARN"
        hint = f"Egress drift tripped on {','.join(drifted)}; inspect with `orca-claude egress-check`"
    elif total == 0:
        st = "WARN"
        hint = "No docker-fleet containers added yet; add nodes with `add-instance.sh`"
    elif ready < total:
        st = "WARN"
        hint = "Some nodes are not READY; inspect with `orca-claude status`"
    else:
        st = "PASS"
        hint = ""
print("R_ST=" + shlex.quote(st))
print("R_DET=" + shlex.quote(det))
print("R_HINT=" + shlex.quote(hint))
PY
)"
      doc_add "remote_runtime" "${R_ST}" "Remote runtime (docker-fleet)" "${R_DET}" "${R_HINT}"
    fi
  else
    doc_add "remote_runtime" "FAIL" "Remote runtime (${FLEET_MODE})" \
      "skipped because SSH is unreachable" "Fix SSH connectivity first"
  fi

  # 5. Local Orca pairing environment
  if command -v "${ORCA_BIN}" >/dev/null 2>&1; then
    local ORCA_OUT=""
    ORCA_OUT="$("${ORCA_BIN}" environment list --json 2>/dev/null || true)"
    local WANT_PREFIX="us-claude-"
    [ "${FLEET_MODE}" = "single" ] && WANT_PREFIX="${SINGLE_ENV_NAME}"
    if printf '%s' "${ORCA_OUT}" | grep -q "${WANT_PREFIX}"; then
      doc_add "orca_pairing" "PASS" "Local Orca pairing" \
        "${ORCA_BIN} CLI installed and '${WANT_PREFIX}' environment paired" ""
    else
      doc_add "orca_pairing" "WARN" "Local Orca pairing" \
        "${ORCA_BIN} CLI installed, but '${WANT_PREFIX}' not paired yet" \
        "Run: orca-claude pair $([ "${FLEET_MODE}" = "single" ] && echo "${SINGLE_ENV_NAME}" || echo "claude-1")"
    fi
  else
    doc_add "orca_pairing" "WARN" "Local Orca pairing" \
      "local '${ORCA_BIN}' CLI not found (optional if using terminal CLI only)" \
      "Install Orca Desktop if you want GUI remote worktrees, then run: orca-claude pair"
  fi

  # 6. Optional UsageHub /health & cusage status
  local HUB_PORT="${USAGE_HUB_PORT}"
  if [ -z "${HUB_PORT}" ]; then
    case " ${REQ_PORTS} " in
      *" 18790 "*) HUB_PORT="18790" ;;
    esac
  fi
  local HUB_URL="${ORCA_DOCTOR_HUB_HEALTH_URL:-}"
  if [ -n "${HUB_PORT}" ] || [ -n "${HUB_URL}" ] || command -v cusage >/dev/null 2>&1; then
    local HP="${HUB_PORT:-18790}"
    local HBASE="${HUB_URL:-http://127.0.0.1:${HP}}"
    HBASE="${HBASE%/}"
    local HUB_OK=0 CUSAGE_NOTE="cusage: not-installed"
    if command -v curl >/dev/null 2>&1; then
      if curl -fsS --max-time 3 "${HBASE}/health" >/dev/null 2>&1 || curl -fsS --max-time 3 "${HBASE}/healthz" >/dev/null 2>&1; then
        HUB_OK=1
      fi
    fi
    if command -v cusage >/dev/null 2>&1; then
      if cusage status >/dev/null 2>&1; then
        CUSAGE_NOTE="cusage: ok"
      else
        CUSAGE_NOTE="cusage: warn"
      fi
    fi
    if [ "${HUB_OK}" -eq 1 ]; then
      doc_add "usage_hub" "PASS" "UsageHub (optional)" \
        "${HBASE}/health OK (${CUSAGE_NOTE})" ""
    else
      doc_add "usage_hub" "WARN" "UsageHub (optional)" \
        "${HBASE}/health unreachable (${CUSAGE_NOTE})" \
        "Ensure UsageHub service and port ${HP} tunnel are running"
    fi
  else
    doc_add "usage_hub" "PASS" "UsageHub (optional)" "not enabled (skipped)" ""
  fi

  # 7. Egress & Preflight summary (DoH + SNI split-routing + region alignment)
  if [ "${SSH_OK}" -eq 1 ]; then
    local PF_JSON="${TMP_DOC}/preflight-summary.json"
    ssh_us "${REMOTE_FLEET_DIR}/bin/egress-guard.sh --status-summary --json" > "${PF_JSON}" 2>/dev/null || true
    eval "$(python3 - "${PF_JSON}" <<'PY'
import json, shlex, sys
try:
    raw = open(sys.argv[1], encoding="utf-8").read()
    d = json.loads(raw[raw.index("{"):]) if "{" in raw else {}
except Exception:
    d = {}
if not d or "hasPreflight" not in d:
    st = "SKIP"
    det = "remote egress preflight summary unavailable or not enabled"
    hint = "Run: orca-claude egress-check --preflight (before sign-in, see docs/SIGNIN_CHECKLIST.md)"
elif not d.get("hasPreflight"):
    st = "WARN"
    det = "preflight not recorded yet (baselines={})".format(d.get("baselineNodeCount", 0))
    hint = "Run: orca-claude egress-check --preflight (before sign-in, see docs/SIGNIN_CHECKLIST.md)"
else:
    pf = d.get("preflight") or {}
    cc = pf.get("country") or "-"
    doh = bool(pf.get("dohReachable"))
    split = bool(pf.get("splitRoutingDetected"))
    tz = pf.get("recommendedTz") or "-"
    at = pf.get("checked_at") or "-"
    if pf.get("ok"):
        st = "PASS"
        det = "preflight PASS (country={}, doh={}, split={}, tz={}, at={})".format(cc, doh, split, tz, at)
        hint = ""
    else:
        st = "WARN"
        det = "last preflight FAILED (country={}, doh={}, split={}, tz={}, at={})".format(cc, doh, split, tz, at)
        hint = "Re-check proxy/DoH/split-routing: orca-claude egress-check --preflight"
print("PF_ST=" + shlex.quote(st))
print("PF_DET=" + shlex.quote(det))
print("PF_HINT=" + shlex.quote(hint))
PY
)"
    doc_add "egress_preflight" "${PF_ST}" "Egress & Preflight status" "${PF_DET}" "${PF_HINT}"
  else
    doc_add "egress_preflight" "SKIP" "Egress & Preflight status" \
      "skipped because SSH is unreachable" \
      "Once connected, run: orca-claude egress-check --preflight"
  fi

  # Sanitize any sensitive auth/challenge/callback/about:neterror URLs in doctor output
  python3 - "${CHECKS_TSV}" "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)" "${CONFIG_DIR}/lib" <<'PY'
import pathlib, re, sys
from urllib.parse import parse_qsl, unquote, urlsplit

tsv = pathlib.Path(sys.argv[1])
if not tsv.is_file():
    sys.exit(0)
redact_fn = None
for d in (sys.argv[2], sys.argv[3]):
    if d and (pathlib.Path(d) / "fleet_snapshot.py").is_file():
        sys.path.insert(0, d)
        try:
            from fleet_snapshot import redact_sensitive_urls as redact_fn
            break
        except Exception:
            pass
if redact_fn is None:
    _HOSTS = frozenset({"claude.ai", "claude.com", "console.anthropic.com", "platform.claude.com"})
    _PATHS = ("/magic-link", "/cai/magic-link", "/api/challenge_redirect", "/oauth", "/login", "/authorize", "/auth", "/api/auth", "/api/oauth", "/api/login", "/sso", "/callback")
    _KEYS = frozenset({"code", "state", "token", "key", "secret", "ticket", "session", "session_key", "access_token", "refresh_token", "id_token", "api_key", "nonce", "verifier", "code_verifier", "code_challenge", "sig", "signature", "auth", "password"})
    _LOCAL = frozenset({"localhost", "127.0.0.1", "::1"})
    _RX = re.compile(r"(?:https?://(?:\[[0-9a-fA-F:]+\]|[^\s\"'<>)\]]+)|about:(?:neterror|certerror)\b)[^\s\"'<>)\]]*", re.I)
    def _is_sens(u, d=0):
        if not u or d > 2:
            return False
        s = u.strip()
        if s.lower().startswith(("about:neterror", "about:certerror")):
            qi, fi = s.find("?"), s.find("#")
            if qi < 0 and fi < 0:
                return False
            qp = s[qi + 1:(fi if fi > qi else len(s))] if qi >= 0 else ""
            fp = s[fi + 1:] if fi >= 0 else ""
            for qs in (qp, fp):
                for k, v in parse_qsl(qs, keep_blank_values=True):
                    if k.lower() in _KEYS:
                        return True
                    if k.lower() == "u" or v.lower().startswith(("http://", "https://", "http%3a", "https%3a")):
                        c = v
                        for _ in range(2):
                            if _is_sens(c, d + 1):
                                return True
                            dec = unquote(c)
                            if dec == c:
                                break
                            c = dec
            return False
        try:
            p = urlsplit(s)
        except ValueError:
            return False
        if p.scheme.lower() not in ("http", "https") or not (p.query or p.fragment):
            return False
        h = (p.hostname or "").lower().rstrip(".")
        if h in _LOCAL:
            return True
        pl = (p.path or "/").lower()
        ah = h in _HOSTS or any(h.endswith("." + x) for x in _HOSTS)
        if ah and (any(pl == x or pl.startswith(x + "/") for x in _PATHS) or any(k.lower() in _KEYS for k, _ in parse_qsl(p.query, keep_blank_values=True) + parse_qsl(p.fragment, keep_blank_values=True))):
            return True
        return "/cai/magic-link" in pl or "/api/challenge_redirect" in pl
    def redact_fn(txt):
        def _rep(m):
            raw = m.group(0)
            tail = ""
            while raw and raw[-1] in ".,;:!":
                tail = raw[-1] + tail
                raw = raw[:-1]
            if not _is_sens(raw):
                return m.group(0)
            qi, fi = raw.find("?"), raw.find("#")
            if qi >= 0 and (fi < 0 or qi < fi):
                return raw[:qi] + "?<REDACTED>" + tail
            return raw[:fi] + "#<REDACTED>" + tail if fi >= 0 else m.group(0)
        return _RX.sub(_rep, str(txt))

tsv.write_text(redact_fn(tsv.read_text(encoding="utf-8")), encoding="utf-8")
PY

  if [ "${JSON_MODE}" -eq 1 ]; then
    python3 - "${CHECKS_TSV}" "${FLEET_MODE}" "${PASS_C}" "${WARN_C}" "${FAIL_C}" "${SKIP_C}" <<'PY'
import json, sys
checks = []
for line in open(sys.argv[1], encoding="utf-8"):
    parts = line.rstrip("\n").split("\t")
    if len(parts) >= 5:
        checks.append({
            "id": parts[0],
            "status": parts[1],
            "title": parts[2],
            "detail": parts[3],
            "hint": parts[4],
        })
fail_c = int(sys.argv[5])
print(json.dumps({
    "ok": fail_c == 0,
    "mode": sys.argv[2],
    "pass": int(sys.argv[3]),
    "warn": int(sys.argv[4]),
    "fail": fail_c,
    "skip": int(sys.argv[6]),
    "checks": checks,
}, ensure_ascii=False, indent=2))
PY
  else
    echo "=== orca-claude doctor (mode=${FLEET_MODE}) ==="
    while IFS="$(printf '\t')" read -r _id st title detail hint; do
      printf '[%s] %s — %s\n' "${st}" "${title}" "${detail}"
      [ -n "${hint}" ] && printf '       hint: %s\n' "${hint}"
    done < "${CHECKS_TSV}"
    echo "---"
    if [ "${FAIL_C}" -eq 0 ]; then
      printf 'Summary: %d PASS, %d WARN, %d SKIP, %d FAIL  ->  READY\n' "${PASS_C}" "${WARN_C}" "${SKIP_C}" "${FAIL_C}"
    else
      printf 'Summary: %d PASS, %d WARN, %d SKIP, %d FAIL  ->  ACTION REQUIRED\n' "${PASS_C}" "${WARN_C}" "${SKIP_C}" "${FAIL_C}"
    fi
  fi

  rm -rf "${TMP_DOC}"
  [ "${FAIL_C}" -eq 0 ]
}

# ---------------------------------------------------------------------------
# Main dispatch table
# ---------------------------------------------------------------------------
case "$FLEET_MODE" in
  single|docker-fleet) ;;
  *) echo "Unknown fleet mode" >&2; exit 2 ;;
esac
# A fleet profile never falls back to a shell, another worktree or a shared relay.
if [ "$FLEET_MODE" = "docker-fleet" ]; then
  ORCA_ISOLATED_CONFIG="${ORCA_ISOLATED_CONFIG:-$CONFIG_DIR/isolated.json}"
  export ORCA_ISOLATED_CONFIG
  case "${1:-status}" in
    -h|--help|help) usage; exit 0 ;;
    capabilities) cmd_capabilities "$@"; exit 0 ;;
    *) ;;
  esac
  if [ -f "$ORCA_ISOLATED_CONFIG" ] || [[ " $* " = *" --dry-run "* ]] || [ "${1:-status}" = "handoff" ]; then
    DRIVER="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/fleet_client.py"
    [ -f "$DRIVER" ] || DRIVER="$CONFIG_DIR/lib/fleet_client.py"
    [ -f "$DRIVER" ] || { echo "Missing fleet_client.py" >&2; exit 2; }
    exec python3 -I -B "$DRIVER" "$@"
  fi
  case "${1:-status}" in
    doctor|status)
      if [ -z "$REMOTE_HOST" ]; then
        echo "Managed fleet requires isolated.json. ORCA_FLEET_HOST alone cannot authenticate." >&2
      else
        echo "Managed fleet requires isolated.json. Run the per-device bundle installer." >&2
      fi
      exit 2 ;;
    *) echo "Fleet commands require isolated.json. Legacy task submission is disabled." >&2; exit 2 ;;
  esac
fi

if [ $# -eq 0 ]; then
  CMD="status"
else
  case "$1" in
    capabilities|run|dispatch|status|doctor|egress-check|repos|push|pull|runs|pick|cooldown|handoff|pair|add-node|mux|work|go|fanout|board|-h|--help|help)
      CMD="$1"
      shift
      ;;
    *)
      # Smart shorthand: `us-claude "prompt"` or `us-claude --repo foo "prompt"` -> auto `run`
      CMD="run"
      ;;
  esac
fi

case "${CMD}" in
  capabilities) cmd_capabilities "$@" ;;
  run) run_auto "$@" ;;
  work|go) cmd_work "$@" ;;
  fanout)
    if [ "${FLEET_MODE}" = "single" ]; then
      echo "ERROR: 'fanout' requires multi-account docker-fleet mode (ORCA_FLEET_MODE=docker-fleet)." >&2
      exit 1
    fi
    cmd_fanout "$@"
    ;;
  board)
    if [ "${FLEET_MODE}" = "single" ]; then
      IS_JSON=0
      for a in "$@"; do [ "$a" = "--json" ] && IS_JSON=1; done
      if [ "${IS_JSON}" -eq 1 ]; then
        ST="$(ssh_us "${REMOTE_FLEET_DIR}/bin/single-status.sh --json" 2>/dev/null || echo 'null')"
        python3 - "${ST}" "${JOURNAL}" <<'PY'
import json, os, sys
try:
    st = json.loads(sys.argv[1])
except Exception:
    st = None
j = []
if os.path.exists(sys.argv[2]):
    for l in open(sys.argv[2], encoding="utf-8").read().splitlines()[-10:]:
        f = l.split("\t")
        if len(f) >= 9:
            j.append(dict(zip(["ts", "kind", "repo", "dir", "ref", "env", "local_branch", "sha", "status"], f)))
print(json.dumps({"mode": "single", "status": st, "journal": j}, ensure_ascii=False, indent=2))
PY
      else
        PORTS_UP="$(list_tunnel_ports)"
        echo "=== Local SSH Tunnel ports: ${PORTS_UP:-DOWN!} ==="
        ssh_us "${REMOTE_FLEET_DIR}/bin/single-status.sh" || echo "(single status unavailable)"
        echo ""
        echo "=== My recent work (local journal) ==="
        if [ -s "${JOURNAL}" ]; then
          tail -n 10 "${JOURNAL}"
        else
          echo "(empty — start with: orca-claude work . \"<需求>\")"
        fi
      fi
    else
      cmd_board "$@"
    fi
    ;;
  dispatch) dispatch_orca_worker "$@" ;;
  doctor) cmd_doctor "$@" ;;

  status)
    IS_JSON=0
    for a in "$@"; do [ "$a" = "--json" ] && IS_JSON=1; done
    if [ "${IS_JSON}" -eq 0 ]; then
      PORTS_UP="$(list_tunnel_ports)"
      echo "=== Local SSH Tunnel ports: ${PORTS_UP:-DOWN!} ==="
      if [ "${US_SSH_MUX}" = "1" ] && [ -z "${SSH_TEST_HOOK}" ] && [ -n "${REMOTE_HOST}" ]; then
        build_ssh_opts
        if ssh "${SSH_BASE_OPTS[@]}" -O check "${REMOTE_HOST}" >/dev/null 2>&1; then
          echo "=== CLI SSH mux: warm (${US_SSH_CTL_DIR}) ==="
        else
          echo "=== CLI SSH mux: cold (first call opens it) ==="
        fi
      fi
    fi
    if [ "${FLEET_MODE}" = "single" ]; then
      if [ $# -gt 0 ]; then
        ssh_us "${REMOTE_FLEET_DIR}/bin/single-status.sh $(printf '%q ' "$@")"
      else
        ssh_us "${REMOTE_FLEET_DIR}/bin/single-status.sh"
      fi
    else
      if [ $# -gt 0 ]; then
        ssh_us "${REMOTE_FLEET_DIR}/bin/fleet-status.sh $(printf '%q ' "$@")"
      else
        ssh_us "${REMOTE_FLEET_DIR}/bin/fleet-status.sh"
      fi
    fi
    ;;

  egress-check)
    if [ "${FLEET_MODE}" = "single" ]; then
      ALLOW_SINGLE_EG=0
      for a in "$@"; do
        case "$a" in
          --preflight|--check-doh|--status-summary) ALLOW_SINGLE_EG=1 ;;
        esac
      done
      if [ "${ALLOW_SINGLE_EG}" -eq 0 ]; then
        echo "ERROR: In single mode, pass --preflight or --check-doh (baseline drift guard requires ORCA_FLEET_MODE=docker-fleet)." >&2
        exit 1
      fi
    fi
    if [ $# -gt 0 ]; then
      ssh_us "${REMOTE_FLEET_DIR}/bin/egress-guard.sh $(printf '%q ' "$@")"
    else
      ssh_us "${REMOTE_FLEET_DIR}/bin/egress-guard.sh"
    fi
    ;;

  repos)
    if [ "${FLEET_MODE}" = "single" ]; then
      ssh_us "ls -1 '${RELAY_DIR}' 2>/dev/null | sed -n 's/\.git$//p'"
    else
      ssh_us "${REMOTE_FLEET_DIR}/bin/fleet-repos.sh $(printf '%q ' "$@")"
    fi
    ;;
  push) sync_push "$@" ;;
  pull) sync_pull "$@" ;;
  runs) ssh_us "${REMOTE_FLEET_DIR}/bin/fleet-runs.sh $(printf '%q ' "$@")" ;;
  pick) ssh_us "${REMOTE_FLEET_DIR}/bin/fleet-pick.sh $(printf '%q ' "$@")" ;;
  cooldown) ssh_us "${REMOTE_FLEET_DIR}/bin/fleet-cooldown.sh $(printf '%q ' "$@")" ;;

  handoff)
    OUT="$(ssh_us "${REMOTE_FLEET_DIR}/bin/handoff-wip.sh $(printf '%q ' "$@")")"
    echo "${OUT}"
    ;;

  pair)
    if [ "${FLEET_MODE}" = "single" ]; then
      ENV_NAME="${1:-${SINGLE_ENV_NAME}}"
      PAIR_URL="$(ssh_us "${REMOTE_FLEET_DIR}/bin/single-pair-code.sh" | grep -oE 'orca://pair\?code=[A-Za-z0-9._-]+' | tail -n 1 || true)"
      if [ -z "${PAIR_URL}" ]; then
        echo "ERROR: could not obtain pairing URL from orca-single.service" >&2
        exit 1
      fi
      "${ORCA_BIN}" environment add --name "${ENV_NAME}" --pairing-code "${PAIR_URL}" --json
      "${ORCA_BIN}" repo add --path /home/coder/workspaces --kind folder --environment "${ENV_NAME}" --json || true
    else
      INST="${1:-}"
      if [ -z "${INST}" ]; then
        echo "Usage: $0 pair <claude-N>" >&2
        exit 1
      fi
      INST="${INST#${INSTANCE_PREFIX}-}"
      INST="${INST#orca-}"
      INST="${INST#us-}"
      ENV_NAME="us-${INST}"
      PAIR_URL="$(ssh_us "c='${INSTANCE_PREFIX}-${INST}'; docker inspect \"\$c\" >/dev/null 2>&1 || c='orca-${INST}'; u=\$(docker logs \"\$c\" 2>&1 | grep -oE 'orca://pair\\?code=[A-Za-z0-9._-]+' | tail -n 1); [ -n \"\$u\" ] || u=\$(${REMOTE_FLEET_DIR}/bin/pair-code.sh '${INST}' 2>&1 | grep -oE 'orca://pair\\?code=[A-Za-z0-9._-]+' | tail -n 1); printf '%s' \"\$u\"")"
      if [ -z "${PAIR_URL}" ]; then
        echo "ERROR: could not obtain pairing URL for ${INST}" >&2
        exit 1
      fi
      "${ORCA_BIN}" environment add --name "${ENV_NAME}" --pairing-code "${PAIR_URL}" --json
      "${ORCA_BIN}" repo add --path "${REMOTE_WS}" --kind folder --environment "${ENV_NAME}" --json || true
    fi
    ;;

  add-node)
    if [ "${FLEET_MODE}" = "single" ]; then
      echo "ERROR: 'add-node' requires multi-account docker-fleet mode (ORCA_FLEET_MODE=docker-fleet)." >&2
      exit 1
    fi
    if [ $# -lt 4 ]; then
      echo "Usage: $0 add-node <claude-N> <port> <tz> <proxy-url|->   ('-' = hidden prompt, keeps creds off argv)" >&2
      exit 1
    fi
    NAME="$1"; PORT="$2"; TZ_VAL="$3"; PROXY_VAL="$4"
    if [ "${PROXY_VAL}" = "-" ]; then
      if [ -t 0 ]; then
        printf 'proxy-url: ' >&2; IFS= read -rs PROXY_VAL; printf '\n' >&2
      else
        IFS= read -r PROXY_VAL || true
      fi
    fi
    printf '%s\n' "${PROXY_VAL}" | ssh_us "${REMOTE_FLEET_DIR}/bin/add-instance.sh $(printf '%q ' "${NAME}" "${PORT}" "${TZ_VAL}") - && ${REMOTE_FLEET_DIR}/bin/check-egress.sh $(printf '%q' "${NAME}")"
    unset PROXY_VAL
    "$0" pair "${NAME}"
    ;;

  mux) mux_ctl "$@" ;;

  -h|--help|help) usage ;;
esac
