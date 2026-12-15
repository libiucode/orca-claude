#!/usr/bin/env bash
# fleet-status.sh [--json] [--check-egress] [--check-rtt] [--fresh] [--deep]
#   --check-rtt  probe idle nodes' egress RTT to api.anthropic.com (15m TTL cache)
#   --fresh      ignore the short-lived `claude auth status` fallback cache (and RTT TTL)
#   --deep       skip the host-side fast path and use the original docker exec probe
# Needs fleet_probe.py in the same directory.
set -euo pipefail
SELF="${BASH_SOURCE[0]}"
[ -L "$SELF" ] && SELF="$(readlink -f "$SELF")"
case "$SELF" in */*) BIN="${SELF%/*}" ;; *) BIN="." ;; esac
# Importing (instead of running) the module lets Python reuse its compiled .pyc.
exec python3 -c 'import sys; sys.path[0] = sys.argv.pop(1); import fleet_probe; fleet_probe.main()' \
  "$BIN" status "$@"
