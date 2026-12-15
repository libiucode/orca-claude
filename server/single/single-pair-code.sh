#!/usr/bin/env bash
# single-pair-code.sh — Obtain a loopback-only Orca pairing URL in dockerless single mode.
set -euo pipefail

SINGLE_USER="${ORCA_SINGLE_USER:-coder}"
SINGLE_SERVICE="${ORCA_SINGLE_SERVICE:-orca-single.service}"

if [ -f /etc/orca-single/single.conf ]; then
  # shellcheck disable=SC1091
  . /etc/orca-single/single.conf
fi

HOME_DIR="$(eval echo "~${SINGLE_USER}")"
ORCA_DATA="${HOME_DIR}/.orca-data"

PAIR_URL=""
if command -v journalctl >/dev/null 2>&1; then
  PAIR_URL="$(journalctl -u "${SINGLE_SERVICE}" -n 200 --no-pager 2>/dev/null | grep -oE 'orca://pair\?code=[A-Za-z0-9._-]+' | tail -n 1 || true)"
fi

if [ -z "${PAIR_URL}" ] && command -v orca-ide >/dev/null 2>&1; then
  if [ "$(id -u)" -eq 0 ] && id "${SINGLE_USER}" >/dev/null 2>&1; then
    PAIR_URL="$(runuser -u "${SINGLE_USER}" -- env ORCA_USER_DATA_PATH="${ORCA_DATA}" DISABLE_AUTOUPDATER=1 orca-ide pair --pairing-address 127.0.0.1 2>&1 | grep -oE 'orca://pair\?code=[A-Za-z0-9._-]+' | tail -n 1 || true)"
  else
    PAIR_URL="$(ORCA_USER_DATA_PATH="${ORCA_DATA}" DISABLE_AUTOUPDATER=1 orca-ide pair --pairing-address 127.0.0.1 2>&1 | grep -oE 'orca://pair\?code=[A-Za-z0-9._-]+' | tail -n 1 || true)"
  fi
fi

if [ -z "${PAIR_URL}" ]; then
  echo "ERROR: could not obtain pairing URL from ${SINGLE_SERVICE} or orca-ide pair" >&2
  exit 1
fi
printf '%s\n' "${PAIR_URL}"
