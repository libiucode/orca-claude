#!/usr/bin/env bash
# Test double for remote SSH host in offline client CLI tests.
set -euo pipefail
CMD="$1"
RELAY="${FAKE_RELAY:?}"
LOG="${FAKE_LOG:-/dev/null}"
echo "$CMD" >> "$LOG"

run_post_if_present() {
  local raw="$1"
  if [[ "$raw" == *".sync.json"* ]]; then
    local pre="${raw%%; /opt/orca-fleet/*}"
    local c="${pre//\/opt\/orca-fleet\/git-relay/$RELAY}"
    c="$(sed -E "s|find [^&]+-exec chown (-h )?1001:1001 \\{\\} \\+|true|g" <<< "$c")"
    c="${c//os.fchown(fd, 1001, 1001)/pass}"
    bash -c "$c" >/dev/null 2>&1 || true
  fi
}

case "$CMD" in
  *@@US_CLAUDE_RUNS@@*)
    if [[ "$CMD" == *"--json"* ]]; then
      printf '{"instances":[]}\n@@US_CLAUDE_RUNS@@\n[]\n'
    else
      printf '=== Fake Fleet Status ===\n@@US_CLAUDE_RUNS@@\nNo fleet-run history yet.\n'
    fi
    ;;
  *fleet-pick.sh*)
    run_post_if_present "$CMD"
    printf '{"ok":true,"selected":{"instance":"claude-2","env_name":"us-claude-2","repos":["demo"]},"candidates":[{"instance":"claude-2"},{"instance":"claude-4"},{"instance":"claude-5"}]}\n'
    ;;
  *fleet-run.sh*)
    run_post_if_present "$CMD"
    PROMPT="$(cat)"
    REPO="$(sed -n 's/.*--repo \([A-Za-z0-9._-]*\).*/\1/p' <<< "$CMD")"
    NO_LATEST=0
    [[ "$CMD" == *"--no-latest"* ]] && NO_LATEST=1
    RUN_ID="run-$(date +%s)-$RANDOM"
    if [ -n "${FAKE_EXHAUSTED:-}" ]; then
      echo "[fleet] all accounts rate-limited" >&2
      printf '{"ok":false,"run_id":"%s","error":"all_accounts_exhausted","earliest_resume_at":%s,"earliest_resume_iso":"soon"}\n' "$RUN_ID" "$(( $(date +%s) + 99999 ))"
      exit 1
    fi
    W="$(mktemp -d)"
    git clone -q "$RELAY/$REPO.git" "$W/r" 2>/dev/null
    cd "$W/r"
    git checkout -q -B fleet-work origin/fleet/latest
    if [ -z "${FAKE_NOCHANGE:-}" ]; then
      echo "$PROMPT" | head -c 200 > "claude-$RUN_ID.txt"
      git add -A
      git -c user.name=fake -c user.email=fake@example.com commit -q -m "feat: fake claude change ($RUN_ID)"
      if [ "${NO_LATEST}" -eq 1 ]; then
        git push -q --force origin "HEAD:refs/heads/runs/$RUN_ID"
      else
        git push -q --force origin HEAD:refs/heads/fleet/latest "HEAD:refs/heads/runs/$RUN_ID"
      fi
      CH=true
    else
      CH=false
    fi
    SHA="$(git rev-parse HEAD)"
    echo "[fleet] attempt 1/5 -> us-claude-2 (streamed progress)" >&2
    printf '{"ok":true,"run_id":"%s","final_env":"us-claude-2","model":"fake","failovers":0,"duration_sec":1,"relay_sync":{"changed":%s,"full_sha":"%s","sha":"%s"},"result":"FAKE DONE"}\n' "$RUN_ID" "$CH" "$SHA" "${SHA:0:7}"
    rm -rf "$W"
    ;;
  *add-instance.sh*)
    cat > "${FAKE_ADD_NODE_STDIN:-/dev/null}"
    echo "ADD_INSTANCE_OK"
    ;;
  *fleet-status.sh*) echo '{"instances":[]}' ;;
  *fleet-runs.sh*) echo '[]' ;;
  *)
    C="${CMD//\/opt\/orca-fleet\/git-relay/$RELAY}"
    C="$(sed -E "s|chown -R (-P -h )?1001:1001|true|g" <<< "$C")"
    C="$(sed -E "s|find [^&]+-exec chown (-h )?1001:1001 \\{\\} \\+|true|g" <<< "$C")"
    C="${C//os.chown(p, 1001, 1001)/pass}"
    C="${C//os.fchown(fd, 1001, 1001)/pass}"
    bash -c "$C"
    ;;
esac
