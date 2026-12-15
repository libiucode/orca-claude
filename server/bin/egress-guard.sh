#!/usr/bin/env bash
# egress-guard.sh — Host-side wrapper for egress-guard.py (baseline lock, drift circuit-breaker, split-routing check).
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
exec python3 "${SCRIPT_DIR}/egress-guard.py" "$@"
