#!/usr/bin/env bash
# Test double for remote SSH host in offline client CLI tests.
set -euo pipefail
CMD="$1"
RELAY="${FAKE_RELAY:?}"
LOG="${FAKE_LOG:-/dev/null}"
echo "$CMD" >> "$LOG"
case "$CMD" in
  *fleet-pick.sh*)
    printf '{"ok":true,"selected":{"instance":"claude-2","env_name":"us-claude-2","repos":["demo"]},"candidates":[{"instance":"claude-2"},{"instance":"claude-4"},{"instance":"claude-5"}]}\n'
    ;;
  *fleet-run.sh*)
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
  *fleet-status.sh*) echo '{"instances":[]}' ;;
  *fleet-runs.sh*) echo '[]' ;;
  *)
    C="${CMD//\/opt\/orca-fleet\/git-relay/$RELAY}"
    C="${C//chown -R 1001:1001/true}"
    C="$(sed -E "s|find [^&]+-exec chown 1001:1001 \\{\\} \\+|true|g" <<< "$C")"
    C="${C//os.chown(p, 1001, 1001)/pass}"
    bash -c "$C"
    ;;
esac
