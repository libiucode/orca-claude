#!/usr/bin/env bash
set -euo pipefail
LIMIT="${1:-15}"
JSON_MODE=0
for a in "$@"; do
  [ "$a" = "--json" ] && JSON_MODE=1
done
python3 - "$LIMIT" "$JSON_MODE" <<'PY'
import sys, json, pathlib

limit = 15
if sys.argv[1].isdigit():
    limit = int(sys.argv[1])
json_mode = sys.argv[2] == "1"

runs_dir = pathlib.Path("/opt/orca-fleet/state/runs")
files = sorted(runs_dir.glob("run-*.json"), key=lambda p: p.stat().st_mtime, reverse=True)[:limit] if runs_dir.exists() else []
items = []
for f in files:
    try:
        items.append(json.loads(f.read_text()))
    except Exception:
        pass

if json_mode:
    print(json.dumps(items, indent=2, ensure_ascii=False))
else:
    if not items:
        print("No fleet-run history yet.")
        raise SystemExit(0)
    fmt = "{:<24} {:<6} {:<12} {:<5} {:<6} {:<14} {}"
    print(fmt.format("RUN_ID", "OK", "FINAL_ENV", "SW", "SEC", "REPO", "PROMPT"))
    for it in items:
        ok_s = "OK" if it.get("ok") else (it.get("error") or "ERR")[:6]
        print(fmt.format(
            str(it.get("run_id", ""))[:24],
            ok_s[:6],
            str(it.get("final_env") or "-")[:12],
            str(it.get("failovers", 0)),
            "{}s".format(it.get("duration_sec", 0)),
            str(it.get("repo") or "-")[:14],
            str(it.get("prompt_preview") or "")[:50],
        ))
PY
