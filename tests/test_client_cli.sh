#!/usr/bin/env bash
# Managed fleet protocol. No live SSH, provider account or real Git remote.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
export TEST_ROOT="$(cd "$HERE/.." && pwd)"
CLI="$TEST_ROOT/client/orca-claude.sh"
T="$(mktemp -d)"
trap 'rm -rf "$T"' EXIT
export TEST_TMP="$T" HOME="$T/home" ORCA_FLEET_MODE=docker-fleet
export XDG_CONFIG_HOME="$HOME/.config" ORCA_CLAUDE_CONFIG="$T/not-set" ORCA_ISOLATED_CONFIG="$T/isolated.json"
export GIT_AUTHOR_NAME=test GIT_AUTHOR_EMAIL=test@example.invalid GIT_COMMITTER_NAME=test GIT_COMMITTER_EMAIL=test@example.invalid
export PYTHONDONTWRITEBYTECODE=1
unset ORCA_CLAUDE_SSH ORCA_FLEET_HOST US_CLAUDE_REMOTE_HOST
mkdir -p "$T/bin" "$HOME"
ln -s "$HERE/fakebin/isolated-ssh.py" "$T/bin/ssh"
export PATH="$T/bin:$PATH"
PASS=0
pass() { PASS=$((PASS+1)); echo "ok   - $*"; }
cli() { bash "$CLI" "$@" --json; }
fail_command() {
  if cli "$@" > "$T/fail" 2>&1; then echo "FAIL - expected rejection for $1"; exit 1; fi
  pass "denied $1"
}
value() { python3 -I -B -c 'import sys,json; print(json.load(open(sys.argv[1]))[sys.argv[2]])' "$1" "$2"; }
bash -n "$CLI"
if grep -v '^ *#' "$CLI" | grep -E '(^|[^a-z])(readarray|mapfile|declare -A|wait -n|local -n)([^a-z]|$)|\$\{[A-Za-z_]+(,,|\^\^)\}' >/dev/null; then exit 1; fi
pass "bash 3 syntax"
fail_command work nowhere hello
printf '%s\n' '{"endpoint":"orcaops@fixture.invalid","key":"fixture","known_hosts":"fixture","ports":[]}' > "$ORCA_ISOLATED_CONFIG"
for v in status doctor pick board repos runs; do
  cli "$v" | python3 -I -B -c 'import json,sys; assert json.load(sys.stdin)["ok"]'
  pass "$v"
done
FAKE_FIREWALL_DOWN=1 fail_command doctor
FAKE_STATUS_INVALID=1 fail_command doctor
for v in pair add-node cooldown handoff mux admin unlock release grant-project revoke-project archive login loguot; do fail_command "$v"; done
ORCA_FLEET_MODE=unknown fail_command run not-a-prompt
R="$T/demo"; git init -q -b main "$R"
echo base > "$R/a.txt"
git -C "$R" add -A
git -C "$R" commit -q -m init
echo private > "$R/untracked"
before="$(git -C "$R" rev-parse HEAD)"
cli work "$R" x --dry-run > "$T/dry"
[ "$(value "$T/dry" dry_run)" = True ] && [ ! -s "$T/starts" ] || exit 1
pass "dry run and no invocation"
cli status --fresh | python3 -I -B -c 'import json,sys; data=json.load(sys.stdin); assert all(row["quota"]["refresh_ok"] for row in data["instances"])'
pass "explicit scoped quota refresh"
FAKE_OLD_QUOTA=1 cli doctor | python3 -I -B -c 'import json,sys; x=json.load(sys.stdin); assert x["ok"] and x["warn"]==1 and x["fail"]==0 and x["checks"][-1]["reason"]=="cached"'
pass "diagnostics distinguish quota age from admission"
FAKE_OLD_QUOTA=1 bash "$CLI" status > "$T/readable"
grep -Eq 'us-claude-1 READY 5H 0% 7D 11% sample [0-9]{4}-.*T.*\(cached\)' "$T/readable"
pass "plain status shows last sample and cached flag"
fail_command fanout "$R" -t repeat -t repeat
fail_command fanout "$R" unexpected -t first
fail_command push "$R" --include not-found
fail_command run hello --include a.txt
cli push "$R" > "$T/pushed"
[ "$(value "$T/pushed" base)" = "$before" ]
pass "upload exact baseline"
fail_command work "$R" hello --auto-merge
fail_command run hello --max-attempts 2
fail_command pull "$R" --ref fleet/latest
fail_command pull "$R"
cli work "$R" hello --stream > "$T/out" 2>"$T/progress"
grep -q "fixture progress" "$T/progress"
[ "$(value "$T/out" result)" = "fixture response" ]
rid="$(value "$T/out" run_id)"
branch="$(value "$T/out" local_branch)"
[ "$branch" = "us-fleet/$rid" ]
git -C "$R" show "$branch:result" | grep -q 'claude-1'
[ "$(git -C "$R" rev-parse HEAD)" = "$before" ]
pass "verified review branch, progress and unchanged HEAD"
cli result --run-id "$rid" > "$T/report"
[ "$(value "$T/report" result)" = "fixture response" ]
cli pull "$R" --run-id "$rid" > "$T/repeat"
[ "$(value "$T/repeat" local_branch)" = "$branch" ]
[ "$(wc -l < "$T/starts")" -eq 1 ]
pass "retry retrieval without running again"
FAKE_TAMPER=1 fail_command pull "$R" --run-id "$rid"
echo changed >> "$R/a.txt"
fail_command work "$R" hello
cli work "$R" hello --wip > "$T/wip"
git -C "$R" show "$(value "$T/wip" local_branch):result" | grep -q changed
git -C "$R" checkout -- a.txt
pass "explicit tracked edits only"
cli work "$R" inspect --review > "$T/review"
[ "$(value "$T/review" local_branch)" = None ]
pass "review returns no branch"
cli work "$R" --include a.txt --review inspect > "$T/scope"
[ "$(value "$T/scope" scoped)" = True ]
pass "scoped read-only review"

count_inputs() { git -C "$R" for-each-ref --format="%(refname)" refs/orca-inputs | wc -l; }
pinned="$(count_inputs)"
FAKE_EXHAUSTED=1 fail_command work "$R" hello
fail_command fanout "$R" -t too -t many -t tasks
fail_command pull "$R" --run-id "$rid" --dry-run
[ "$(count_inputs)" = "$pinned" ] || exit 1
pass "no new input on exhausted or incomplete node assignment"
cli fanout "$R" -t alpha -t beta > "$T/tasks"
python3 -I -B -c 'import json,sys; x=json.load(open(sys.argv[1]))["tasks"]; assert len(x)==2 and len({j["instance"] for j in x})==2 and all(j["ok"] and j["local_branch"] and not j["failovers"] for j in x)' "$T/tasks"
[ "$(git -C "$R" rev-parse HEAD)" = "$before" ]
pass "fanout returns two independent receipts"
cli --prompt "plain" --prefer us-claude-2 > "$T/plain"
[ "$(value "$T/plain" instance)" = "claude-2" ]
pass "explicit prompt and preferred node"
n="$(wc -l < "$T/starts")"
fail_command dispatch --spec account-hold --prefer claude-1
[ "$(wc -l < "$T/starts")" -eq "$((n+1))" ]
grep -q auth_or_ban "$T/state/admission/claude-1.json"
pass "admission on dispatch and no failover"
python3 -I -B -c 'import pathlib,sys; pathlib.Path(sys.argv[1]).write_bytes(b"\x89PNG\r\n\x1a\n"+b"\x00"*32)' "$T/pic.png"
cli run --attach "$T/pic.png" --dry-run > "$T/att_dry"
python3 -I -B -c 'import json,sys; d=json.load(open(sys.argv[1])); assert d["ok"] and d["dry_run"] and d["attachments"]["image_count"]==1 and d["attachments"]["validation"]=="ok"' "$T/att_dry"
pass "attachment dry-run"
cli run --attach "$T/pic.png" --prompt "inspect attachment" > "$T/att_run"
[ "$(value "$T/att_run" ok)" = True ] && [ "$(value "$T/att_run" attachments)" = 1 ]
pass "attachment run over gateway"
echo "CLIENT_CLI_TESTS $PASS passed"
