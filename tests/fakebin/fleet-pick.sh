#!/usr/bin/env bash
# Fake picker: first of $FAKE_POOL (comma list) not in --exclude.
EX=""; while [ $# -gt 0 ]; do case "$1" in --exclude) EX="$2"; shift 2;; *) shift;; esac; done
echo "pick exclude=$EX" >> "$FAKE_LOG_DIR/pick-calls.log"
IFS=, read -ra P <<< "$FAKE_POOL"
for i in "${P[@]}"; do
  case ",$EX," in *",$i,"*) continue;; esac
  printf '{"ok":true,"selected":{"instance":"%s","env_name":"us-%s","email":"x@example.invalid","score":1,"tz":"UTC"}}\n' "$i" "$i"; exit 0
done
printf '{"ok":false,"rejected":[],"earliest_resume_at":null}\n'; exit 1
