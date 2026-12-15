#!/usr/bin/env bash
set -euo pipefail
exec python3 /opt/orca-fleet/bin/fleet-run.py "$@"
