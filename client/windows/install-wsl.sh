#!/usr/bin/env bash
# All platforms validate the same per-device package before installing credentials.
set -euo pipefail
client="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
if [ "$#" -eq 0 ]; then
  read -r -p "请输入已验证的设备包解压目录 " bundle
  [ -n "$bundle" ] || exit 2
  set -- --bundle-dir "$bundle"
fi
exec bash "$client/install-bundle.sh" "$@"
