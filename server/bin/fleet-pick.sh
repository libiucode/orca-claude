#!/usr/bin/env bash
# fleet-pick.sh [--repo R] [--exclude a,b] [--prefer X] [--mode interactive|batch] [--check-rtt|--no-check-rtt] [--json] [--fresh] [--deep]
# Needs fleet_probe.py in the same directory.
set -euo pipefail
SELF="${BASH_SOURCE[0]}"
[ -L "$SELF" ] && SELF="$(readlink -f "$SELF")"
case "$SELF" in */*) BIN="${SELF%/*}" ;; *) BIN="." ;; esac

REPO=""
EXCLUDE=""
PREFER=""
JSON_MODE=0
FRESH=0
DEEP=0
MODE="interactive"
CHECK_RTT=1
while [ $# -gt 0 ]; do
  case "$1" in
    --repo) REPO="${2:-}"; shift 2 ;;
    --exclude) EXCLUDE="${2:-}"; shift 2 ;;
    --prefer) PREFER="${2:-}"; shift 2 ;;
    --mode) MODE="${2:-interactive}"; shift 2 ;;
    --check-rtt) CHECK_RTT=1; shift ;;
    --no-check-rtt) CHECK_RTT=0; shift ;;
    --json) JSON_MODE=1; shift ;;
    --fresh) FRESH=1; shift ;;
    --deep) DEEP=1; shift ;;
    *) shift ;;
  esac
done

# Importing (instead of running) the module lets Python reuse its compiled .pyc.
exec python3 -c 'import sys; sys.path[0] = sys.argv.pop(1); import fleet_probe; fleet_probe.main()' \
  "$BIN" pick "$REPO" "$EXCLUDE" "$PREFER" "$JSON_MODE" "$FRESH" "$DEEP" "$MODE" "$CHECK_RTT"
