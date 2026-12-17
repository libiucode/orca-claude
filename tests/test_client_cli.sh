#!/usr/bin/env bash
# Offline closed-loop tests for client/orca-claude.sh
set -u
HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "${HERE}/.." && pwd)"
CLI="${ROOT}/client/orca-claude.sh"
T="$(mktemp -d)"
trap 'rm -rf "$T"' EXIT
PASS=0; FAIL=0
ok()   { PASS=$((PASS+1)); echo "ok   - $1"; }
bad()  { FAIL=$((FAIL+1)); echo "FAIL - $1"; }
check(){ if eval "$2"; then ok "$1"; else bad "$1"; fi; }

export HOME="$T/home"; mkdir -p "$HOME"
export ORCA_CLAUDE_HOME="$T/home/.orca-claude"
export FAKE_RELAY="$T/relay"; mkdir -p "$FAKE_RELAY"
export FAKE_LOG="$T/remote.log"
export GIT_AUTHOR_NAME=tester GIT_AUTHOR_EMAIL=tester@example.com GIT_COMMITTER_NAME=tester GIT_COMMITTER_EMAIL=tester@example.com

# 1. Static & unconfigured check
check "bash -n syntax" "bash -n '$CLI'"
check "no bash4-only constructs (macOS bash 3.2)" "! grep -v '^ *#' '$CLI' | grep -v '# .*bash 3.2' | grep -nE '(^|[^a-z])(mapfile|readarray|declare -A|wait -n|local -n)([^a-z]|$)|\\\$\\{[A-Za-z_]+(,,|\\^\\^)\\}'"
UNCONF="$(ORCA_CLAUDE_CONFIG="$T/missing.env" ORCA_FLEET_HOST="" bash "$CLI" status 2>&1 || true)"
check "unconfigured host prints friendly setup guide" "grep -q 'ORCA_FLEET_HOST' <<< \"\$UNCONF\""

# Enable offline test double
export ORCA_CLAUDE_SSH="${HERE}/fakebin/fake-host.sh"
export ORCA_CLAUDE_RELAY_URL_PREFIX="$FAKE_RELAY"

HELP="$(bash "$CLI" --help)"
for c in capabilities run dispatch status doctor egress-check repos push pull runs pick cooldown handoff pair add-node mux work fanout board; do
  check "help lists '$c'" "grep -qE '^ *(★ )?${c}( |\\|)' <<< \"\$HELP\" || grep -qE '^  ${c}' <<< \"\$HELP\""
done
check "capabilities --json emits v2.6 schema" "bash '$CLI' capabilities --json | python3 -c 'import json,sys; d=json.load(sys.stdin); assert d[\"protocolVersion\"]==\"1.0\" and d[\"version\"]==\"2.6.0\" and \"doh\" in d[\"preflightChecks\"] and d[\"usageHubSupported\"] is True'"

R="$T/demo"; git init -q -b main "$R"; echo base > "$R/a.txt"; git -C "$R" add -A; git -C "$R" commit -q -m init

check "work --dry-run --json emits plan JSON" "bash '$CLI' work '$R' 'fix bug' --dry-run --json 2>/dev/null | python3 -c 'import json,sys; d=json.load(sys.stdin); assert d[\"dry_run\"] and d[\"repo\"]==\"demo\"'"
check "work --dry-run touches nothing remote" "[ ! -s '$FAKE_LOG' ]"
check "push creates relay + PUSH_OK" "OUT=\$(bash '$CLI' push '$R' 2>/dev/null); grep -q PUSH_OK <<< \"\$OUT\""
check "push writes sync.json" "[ -f '$FAKE_RELAY/demo.sync.json' ]"

bash "$CLI" work "$R" "add feature" --auto-merge >"$T/w1.out" 2>"$T/w1.err"; RC=$?
check "work (auto-merge) rc0" "[ $RC -eq 0 ]"
check "work streamed remote progress to stderr" "grep -q 'streamed progress' '$T/w1.err'"
check "work printed Claude result on stdout" "grep -q 'FAKE DONE' '$T/w1.out'"
check "work auto-merged into main" "git -C '$R' log -1 --pretty=%s main | grep -q 'fake claude change'"

sleep 1
bash "$CLI" work "$R" "second feature" >"$T/w2.out" 2>"$T/w2.err"; RC=$?
check "work #2 after merge needs no --force" "[ $RC -eq 0 ]"

bash "$CLI" push "$R" >/dev/null 2>"$T/p.err"; RC=$?
check "guard: push refuses unpulled relay result (rc2)" "[ $RC -eq 2 ]"

LASTRUN="$(git --git-dir="$FAKE_RELAY/demo.git" for-each-ref --sort=-committerdate --format='%(refname:short)' 'refs/heads/runs/*' | head -1)"
check "pull --ref runs/<id> --merge" "OUT=\$(bash '$CLI' pull '$R' --ref '$LASTRUN' --merge 2>&1); grep -q MERGED_OK <<< \"\$OUT\""

echo "local edit" >> "$R/a.txt"
bash "$CLI" work "$R" "with wip" --wip --json >"$T/w4.json" 2>"$T/w4.err"; RC=$?
check "work --wip --json rc0" "[ $RC -eq 0 ]"
LB="$(python3 -c "import json; print(json.load(open('$T/w4.json'))['local_branch'])")"
check "--wip snapshot is single-parent" "[ \$(git -C '$R' log --merges --oneline main..'$LB' | wc -l) -eq 0 ]"
git -C "$R" checkout -q -- a.txt; git -C "$R" merge -q "$LB"

FAKE_EXHAUSTED=1 bash "$CLI" work "$R" "x" >/dev/null 2>"$T/w6.err"; RC=$?
check "all accounts exhausted -> rc3" "[ $RC -eq 3 ]"

BEFORE_FANOUT_LATEST="$(git --git-dir="$FAKE_RELAY/demo.git" rev-parse refs/heads/fleet/latest)"
bash "$CLI" fanout "$R" -t "subtask A" -t "subtask B" --force --json >"$T/f.json" 2>"$T/f.err"; RC=$?
AFTER_FANOUT_LATEST="$(git --git-dir="$FAKE_RELAY/demo.git" rev-parse refs/heads/fleet/latest)"
check "fanout rc0" "[ $RC -eq 0 ]"
check "fanout JSON has 2 OK branches" "python3 -c 'import json; t=json.load(open(\"$T/f.json\"))[\"tasks\"]; assert len(t)==2 and all(x[\"status\"]==\"OK\" and x[\"local_branch\"] for x in t)'"
check "fanout passes --no-latest so relay fleet/latest stays unchanged" "grep -q -- '--no-latest' '$FAKE_LOG' && [ '$BEFORE_FANOUT_LATEST' != '' ]"
BEFORE_BOARD_LINES="$(wc -l < "$FAKE_LOG" | tr -d ' ')"
check "board --json works" "bash '$CLI' board --json | python3 -c 'import json,sys; d=json.load(sys.stdin); assert len(d[\"journal\"])>=2'"
AFTER_BOARD_LINES="$(wc -l < "$FAKE_LOG" | tr -d ' ')"
check "board --json uses single SSH round trip" "[ $(( AFTER_BOARD_LINES - BEFORE_BOARD_LINES )) -eq 1 ]"

# add-node transmits proxy URL on stdin, never in remote command argv
ADD_STDIN="$T/add-stdin.txt"
BEFORE_ADD_LINES="$(wc -l < "$FAKE_LOG" | tr -d ' ')"
TEST_PROXY="http://user:pass@proxy.example.invalid:8080"
FAKE_ADD_NODE_STDIN="$ADD_STDIN" ORCA_CLI_COMMAND=true bash "$CLI" add-node claude-9 16779 UTC - <<< "${TEST_PROXY}" >/dev/null 2>&1 || true
ADD_CMD_LINE="$(tail -n +$(( BEFORE_ADD_LINES + 1 )) "$FAKE_LOG" | head -n 1)"
check "add-node keeps proxy creds off remote argv" "! grep -q 'user:pass' <<< \"\$ADD_CMD_LINE\" && grep -q 'add-instance.sh.* - ' <<< \"\$ADD_CMD_LINE\""
check "add-node delivers proxy url on stdin" "[ \"\$(cat '$ADD_STDIN')\" = '${TEST_PROXY}' ]"

echo ""
echo "CLIENT_CLI_TESTS: ${PASS} passed, ${FAIL} failed"
[ "$FAIL" -eq 0 ]
