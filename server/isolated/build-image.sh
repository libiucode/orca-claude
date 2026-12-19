#!/usr/bin/env bash
# Build a managed worker from a trusted local base. No instance directory in context.
set -euo pipefail
umask 077
[[ $# == 2 && "$1" =~ ^[a-z0-9][a-z0-9./:_-]+$ && "$2" =~ ^sha256:[0-9a-f]{64}$ ]] || {
    echo "Usage: build-image.sh verified-local-base:tag sha256:<reviewed-image-id>" >&2
    exit 2
}
[[ "$(docker image inspect --format '{{.Id}}' "$1")" == "$2" ]] || {
    echo "Unverified local base" >&2
    exit 1
}
repo="$(cd "$(dirname "$0")/../.." && pwd)"
ctx="$(mktemp -d)"
trap 'rm -rf -- "$ctx"' EXIT
for f in server/Dockerfile.isolated server/entrypoint.sh server/bin/fleet_session.py \
         server/bin/fleet_task.py client/fleet_snapshot.py; do
    [[ -f "$repo/$f" && ! -L "$repo/$f" ]] || exit 1
    install -m 0644 "$repo/$f" "$ctx/$(basename "$f")"
done
# Fail if the local tag moves during the build. Use only the resulting image ID in the site manifest.
out=orca-claude-node:isolation-v29
docker build --network=none --pull=false --build-arg BASE="$1" -t "$out" -f "$ctx/Dockerfile.isolated" "$ctx"
[[ "$(docker image inspect --format '{{.Id}}' "$1")" == "$2" ]]
docker image inspect --format '{{.Id}}' "$out"
