#!/usr/bin/env bash
# pair-code.sh — Generate a loopback-only Orca pairing URL inside an isolated container.
set -euo pipefail

NAME="${1:-claude-1}"
CONTAINER="orca-${NAME}"
docker exec -u coder -e EGRESS_PROXY_URL= "${CONTAINER}" bash -lc 'export ORCA_USER_DATA_PATH=/home/coder/.orca-data; orca-ide pair --pairing-address 127.0.0.1'
