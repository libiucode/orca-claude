#!/usr/bin/env bash
# init-firefox-signin-profile.sh — Initialize or maintain a clean, isolated Firefox ESR
# profile for manual user-operated OAuth sign-in.
#
# Compatibility: macOS stock Bash 3.2+ and Linux Bash. Zero external dependencies.
# Design (aligned with Claude-Cage v0.2.7-rc / PR #1831 & #1825):
#   - Uses vanilla Firefox native defaults: does NOT force-write artificial user.js
#     overrides (intl.accept_languages, intl.locale.requested, network.trr.mode=5,
#     network.http.http3.enable=false, media.peerconnection.enabled=false,
#     browser.startup.page=0, etc.), inheriting natural locale & timezone from the OS/env.
#   - Writes minimal SOCKS5 proxy prefs to user.js (0600) ONLY when --socks-proxy or
#     --socks-port is explicitly provided.
#   - Losslessly migrates legacy orca-claude v2.7 user.js / prefs.js overrides by exact
#     key-value match (preserving cookies, sessions, and all unrelated user preferences).
#   - Detects WebDriver / Marionette / BiDi automation contamination in prefs.js / user.js
#     and supports --clean-automation to strip frozen automation keys + clear
#     extensions.lastAppBuildId so Firefox rescans extensions cleanly.
#   - Never automates sign-in, never attaches debugging/BiDi/Marionette ports,
#     never installs custom extensions, and never spoofs User-Agent.
set -euo pipefail
umask 077

usage() {
  cat <<'EOF'
Usage: init-firefox-signin-profile.sh [options]

Initialize or maintain a clean, isolated Firefox ESR profile for manual sign-in.
By default, creates a 0700 profile directory with NO unnecessary user.js overrides
so Firefox keeps its natural native defaults (inheriting locale & timezone from env).

Options:
  --dir <profile_dir>          Target profile directory (default: new isolated dir under ~/.orca-claude/firefox-profiles/)
  --socks-proxy <host:port>    Optional SOCKS5 proxy (e.g. 127.0.0.1:1080 or [::1]:1080); writes minimal SOCKS5 user.js
  --socks-port <port>          Optional local SOCKS5 proxy port (1-65535; alternative to --socks-proxy)
  --socks-host <host>          SOCKS5 proxy host when using --socks-port (default: 127.0.0.1)
  --migrate                    Explicitly run lossless v2.7 legacy user.js/prefs.js migration (also runs automatically on existing profiles)
  --clean-automation           Remove frozen WebDriver/Marionette/BiDi contamination prefs and clear extensions.lastAppBuildId
  --lang <locale>              Deprecated (ignored; Firefox inherits natural locale from LANG/LC_ALL)
  --force                      Replace existing user.js proxy block when writing minimal SOCKS5 config
  -h, --help                   Show this help message
EOF
}

PROFILE_DIR=""
SOCKS_PROXY=""
SOCKS_PORT=""
SOCKS_HOST="127.0.0.1"
LANG_DEPRECATED=""
MIGRATE=0
CLEAN_AUTOMATION=0
FORCE=0

while [ "$#" -gt 0 ]; do
  case "$1" in
    --dir)
      [ "$#" -ge 2 ] || { echo "ERROR: --dir requires a value" >&2; exit 2; }
      PROFILE_DIR="$2"
      shift 2
      ;;
    --dir=*)
      PROFILE_DIR="${1#--dir=}"
      shift
      ;;
    --socks-proxy)
      [ "$#" -ge 2 ] || { echo "ERROR: --socks-proxy requires a value (HOST:PORT)" >&2; exit 2; }
      SOCKS_PROXY="$2"
      shift 2
      ;;
    --socks-proxy=*)
      SOCKS_PROXY="${1#--socks-proxy=}"
      shift
      ;;
    --socks-port)
      [ "$#" -ge 2 ] || { echo "ERROR: --socks-port requires a value" >&2; exit 2; }
      SOCKS_PORT="$2"
      shift 2
      ;;
    --socks-port=*)
      SOCKS_PORT="${1#--socks-port=}"
      shift
      ;;
    --socks-host)
      [ "$#" -ge 2 ] || { echo "ERROR: --socks-host requires a value" >&2; exit 2; }
      SOCKS_HOST="$2"
      shift 2
      ;;
    --socks-host=*)
      SOCKS_HOST="${1#--socks-host=}"
      shift
      ;;
    --migrate)
      MIGRATE=1
      shift
      ;;
    --clean-automation)
      CLEAN_AUTOMATION=1
      shift
      ;;
    --lang)
      [ "$#" -ge 2 ] || { echo "ERROR: --lang requires a value" >&2; exit 2; }
      LANG_DEPRECATED="$2"
      shift 2
      ;;
    --lang=*)
      LANG_DEPRECATED="${1#--lang=}"
      shift
      ;;
    --force)
      FORCE=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "ERROR: unknown argument: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

# Parse --socks-proxy HOST:PORT or [IPv6]:PORT
if [ -n "${SOCKS_PROXY}" ]; then
  case "${SOCKS_PROXY}" in
    \[*\]:*)
      sp_host="${SOCKS_PROXY#\[}"
      sp_host="${sp_host%%\]:*}"
      sp_port="${SOCKS_PROXY##*\]:}"
      ;;
    *:*)
      sp_host="${SOCKS_PROXY%:*}"
      sp_port="${SOCKS_PROXY##*:}"
      ;;
    *)
      echo "ERROR: invalid --socks-proxy '${SOCKS_PROXY}' (expected HOST:PORT)" >&2
      exit 2
      ;;
  esac
  if [ -z "${sp_host}" ] || [ -z "${sp_port}" ]; then
    echo "ERROR: invalid --socks-proxy '${SOCKS_PROXY}' (expected HOST:PORT)" >&2
    exit 2
  fi
  SOCKS_HOST="${sp_host}"
  SOCKS_PORT="${sp_port}"
fi

# Validate SOCKS_HOST (no quotes, backslashes, whitespace, or control chars)
if [ -z "${SOCKS_HOST}" ]; then
  echo "ERROR: --socks-host cannot be empty" >&2
  exit 2
fi
case "${SOCKS_HOST}" in
  *[!A-Za-z0-9._:-]*)
    echo "ERROR: invalid --socks-host (only hostname/IP characters allowed): ${SOCKS_HOST}" >&2
    exit 2
    ;;
esac

# Validate SOCKS_PORT when provided
if [ -n "${SOCKS_PORT}" ]; then
  case "${SOCKS_PORT}" in
    *[!0-9]*)
      echo "ERROR: --socks-port must be an integer between 1 and 65535" >&2
      exit 2
      ;;
  esac
  if [ "${SOCKS_PORT}" -lt 1 ] || [ "${SOCKS_PORT}" -gt 65535 ]; then
    echo "ERROR: --socks-port must be between 1 and 65535" >&2
    exit 2
  fi
fi

if [ -n "${LANG_DEPRECATED}" ]; then
  echo "NOTE: --lang is deprecated; native Firefox defaults inherit natural locale from OS/env (LANG/LC_ALL) without writing intl.* user.js overrides." >&2
fi

# Determine isolated default profile directory if --dir was omitted
if [ -z "${PROFILE_DIR}" ]; then
  BASE_PROFILES_DIR="${ORCA_CLAUDE_HOME:-${HOME}/.orca-claude}/firefox-profiles"
  STAMP="$(date +%Y%m%d-%H%M%S)"
  PROFILE_DIR="${BASE_PROFILES_DIR}/signin-${STAMP}-$$"
fi

if [ -L "${PROFILE_DIR}" ]; then
  echo "ERROR: refusing to use symlink profile directory: ${PROFILE_DIR}" >&2
  exit 1
fi

mkdir -p "${PROFILE_DIR}"
chmod 700 "${PROFILE_DIR}"

USER_JS="${PROFILE_DIR}/user.js"
PREFS_JS="${PROFILE_DIR}/prefs.js"

if [ -L "${USER_JS}" ]; then
  echo "ERROR: refusing to touch symlink: ${USER_JS}" >&2
  exit 1
fi
if [ -L "${PREFS_JS}" ]; then
  echo "ERROR: refusing to touch symlink: ${PREFS_JS}" >&2
  exit 1
fi

TMP_CLEANUP=""
cleanup_tmp() {
  if [ -n "${TMP_CLEANUP}" ]; then
    rm -f "${TMP_CLEANUP}" 2>/dev/null || true
  fi
}
trap cleanup_tmp EXIT

# Detect WebDriver / Marionette / BiDi automation contamination in a prefs/user.js file.
# Prints detected key names (one per line).
detect_automation_in_file() {
  local fpath="$1"
  [ -f "${fpath}" ] || return 0
  awk '
    function trim(s) { gsub(/^[ \t\r\n]+|[ \t\r\n]+$/, "", s); return s }
    {
      line = trim($0)
      if (line !~ /^user_pref[ \t]*\(/) next
      if (match(line, /^user_pref[ \t]*\([ \t]*"([^"]+)"[ \t]*,[ \t]*(.*)[ \t]*\)[ \t]*;?$/)) {
        inner = line
        sub(/^user_pref[ \t]*\([ \t]*"/, "", inner)
        qpos = index(inner, "\"")
        if (qpos <= 1) next
        key = substr(inner, 1, qpos - 1)
        val = substr(inner, qpos + 1)
        sub(/^[ \t]*,[ \t]*/, "", val)
        sub(/[ \t]*\)[ \t]*;?$/, "", val)
        val = trim(val)
        if (key == "remote.prefs.recommended.applied" && val == "true") print key
        else if (key == "focusmanager.testmode" && val == "true") print key
        else if (key == "marionette.port") print key
        else if (key == "marionette.log.level") print key
        else if (key == "remote.active-protocols") print key
        else if (key == "remote.enabled" && val == "true") print key
        else if (key == "extensions.enabledScopes" && val == "5") print key
        else if (key == "extensions.autoDisableScopes" && val == "10") print key
        else if (key == "extensions.webextensions.restrictedDomains" && val == "\"\"") print key
      }
    }
  ' "${fpath}"
}

# Process a prefs.js or user.js file losslessly:
#   - Strips exact legacy orca-claude v2.7 override key-value pairs (and v2.7 banner comments on user.js)
#   - When clean_auto=1, also strips frozen automation keys and extensions.lastAppBuildId
#   - When strip_proxy=1, also strips existing network.proxy.* lines so a new minimal block replaces them cleanly
# Outputs counts on stdout as: "<legacy_removed> <auto_removed> <buildid_removed> <kept_meaningful>"
rewrite_pref_file() {
  local fpath="$1"
  local is_userjs="$2"
  local clean_auto="$3"
  local strip_proxy="$4"
  local tmp_out tmp_meta

  [ -f "${fpath}" ] || { echo "0 0 0 0"; return 0; }

  tmp_out="$(mktemp "${PROFILE_DIR}/.pref.tmp.XXXXXX")"
  tmp_meta="$(mktemp "${PROFILE_DIR}/.meta.tmp.XXXXXX")"
  TMP_CLEANUP="${tmp_out}"
  chmod 600 "${tmp_out}" "${tmp_meta}"

  awk -v is_userjs="${is_userjs}" -v clean_auto="${clean_auto}" -v strip_proxy="${strip_proxy}" -v meta_file="${tmp_meta}" '
    function trim(s) { gsub(/^[ \t\r\n]+|[ \t\r\n]+$/, "", s); return s }
    BEGIN {
      leg_rm = 0; auto_rm = 0; build_rm = 0; proxy_rm = 0; kept_pref = 0; kept_other = 0;
    }
    {
      raw = $0
      sub(/\r$/, "", raw)
      line = trim(raw)

      if (is_userjs == 1) {
        if (line == "// Clean isolated Firefox ESR sign-in profile generated by orca-claude" ||
            line == "// Manual sign-in only: no debugging ports, no automation extensions, no UA spoofing." ||
            line == "// Minimal SOCKS5 proxy configuration generated by orca-claude" ||
            line == "// Manual sign-in only: native Firefox defaults preserved, zero debugging ports, zero UA spoofing.") {
          leg_rm++
          next
        }
      }

      if (line ~ /^user_pref[ \t]*\([ \t]*"/) {
        inner = line
        sub(/^user_pref[ \t]*\([ \t]*"/, "", inner)
        qpos = index(inner, "\"")
        if (qpos > 1) {
          key = substr(inner, 1, qpos - 1)
          val = substr(inner, qpos + 1)
          sub(/^[ \t]*,[ \t]*/, "", val)
          sub(/[ \t]*\)[ \t]*;?$/, "", val)
          val = trim(val)

          # 1. Exact v2.7 legacy forced-override key-value pairs
          is_legacy = 0
          if (key == "intl.accept_languages" && (val == "\"en-US,en\"" || val == "\"en-US\"")) is_legacy = 1
          else if (key == "intl.locale.requested" && val == "\"en-US\"") is_legacy = 1
          else if (key == "media.peerconnection.enabled" && val == "false") is_legacy = 1
          else if (key == "network.http.http3.enable" && val == "false") is_legacy = 1
          else if (key == "network.trr.mode" && val == "5") is_legacy = 1
          else if (key == "browser.startup.page" && val == "0") is_legacy = 1
          else if (key == "signon.rememberSignons" && val == "false") is_legacy = 1
          else if (key == "browser.shell.checkDefaultBrowser" && val == "false") is_legacy = 1
          else if (key == "network.dns.disablePrefetch" && val == "true") is_legacy = 1

          if (is_legacy) {
            leg_rm++
            next
          }

          # 2. Frozen WebDriver / Marionette / BiDi automation contamination keys
          if (clean_auto == 1) {
            is_auto = 0
            if (key == "remote.prefs.recommended.applied" && val == "true") is_auto = 1
            else if (key == "focusmanager.testmode" && val == "true") is_auto = 1
            else if (key == "marionette.port") is_auto = 1
            else if (key == "marionette.log.level") is_auto = 1
            else if (key == "remote.active-protocols") is_auto = 1
            else if (key == "remote.enabled" && val == "true") is_auto = 1
            else if (key == "extensions.enabledScopes" && val == "5") is_auto = 1
            else if (key == "extensions.autoDisableScopes" && val == "10") is_auto = 1
            else if (key == "extensions.webextensions.restrictedDomains" && val == "\"\"") is_auto = 1
            if (is_auto) {
              auto_rm++
              next
            }
            if (key == "extensions.lastAppBuildId") {
              build_rm++
              next
            }
          }

          # 3. Strip existing proxy lines when updating minimal SOCKS5 proxy block
          if (strip_proxy == 1) {
            if (key == "network.proxy.type" ||
                key == "network.proxy.socks" ||
                key == "network.proxy.socks_port" ||
                key == "network.proxy.socks_version" ||
                key == "network.proxy.socks_remote_dns" ||
                key == "network.proxy.no_proxies_on" ||
                key == "network.proxy.failover_direct") {
              proxy_rm++
              next
            }
          }

          kept_pref++
          print raw
          next
        }
      }

      if (line != "") {
        kept_other++
      }
      print raw
    }
    END {
      printf "%d %d %d %d %d\n", leg_rm, auto_rm, build_rm, proxy_rm, (kept_pref + kept_other) > meta_file
    }
  ' "${fpath}" > "${tmp_out}"

  local leg_rm auto_rm build_rm proxy_rm kept_meaningful
  read -r leg_rm auto_rm build_rm proxy_rm kept_meaningful < "${tmp_meta}"
  rm -f "${tmp_meta}"

  if [ "${leg_rm}" -gt 0 ] || [ "${auto_rm}" -gt 0 ] || [ "${build_rm}" -gt 0 ] || [ "${proxy_rm}" -gt 0 ]; then
    if [ "${is_userjs}" -eq 1 ] && [ "${kept_meaningful}" -eq 0 ]; then
      rm -f "${tmp_out}" "${fpath}"
      TMP_CLEANUP=""
    else
      chmod 600 "${tmp_out}"
      mv -f "${tmp_out}" "${fpath}"
      chmod 600 "${fpath}"
      TMP_CLEANUP=""
    fi
  else
    rm -f "${tmp_out}"
    TMP_CLEANUP=""
  fi

  echo "${leg_rm} ${auto_rm} ${build_rm} ${kept_meaningful}"
}

# Step 1: Detect automation contamination across existing prefs.js / user.js
AUTO_FOUND_RAW="$(
  {
    detect_automation_in_file "${PREFS_JS}"
    detect_automation_in_file "${USER_JS}"
  } | sort -u
)"
AUTO_FOUND_CSV="$(printf '%s\n' "${AUTO_FOUND_RAW}" | awk 'NF { if (out != "") out = out "," $0; else out = $0 } END { print out }')"

# Step 2: Lossless migration of legacy v2.7 overrides (and optional automation cleaning)
TOTAL_LEGACY_REMOVED=0
TOTAL_AUTO_REMOVED=0
BUILD_CACHE_CLEARED=0

WANT_SOCKS=0
[ -n "${SOCKS_PORT}" ] && WANT_SOCKS=1

if [ -f "${PREFS_JS}" ]; then
  read -r p_leg p_auto p_bld _p_kept <<EOF
$(rewrite_pref_file "${PREFS_JS}" 0 "${CLEAN_AUTOMATION}" 0)
EOF
  TOTAL_LEGACY_REMOVED=$((TOTAL_LEGACY_REMOVED + p_leg))
  TOTAL_AUTO_REMOVED=$((TOTAL_AUTO_REMOVED + p_auto))
  [ "${p_bld}" -gt 0 ] && BUILD_CACHE_CLEARED=1
fi

if [ -f "${USER_JS}" ]; then
  read -r u_leg u_auto u_bld _u_kept <<EOF
$(rewrite_pref_file "${USER_JS}" 1 "${CLEAN_AUTOMATION}" "${WANT_SOCKS}")
EOF
  TOTAL_LEGACY_REMOVED=$((TOTAL_LEGACY_REMOVED + u_leg))
  TOTAL_AUTO_REMOVED=$((TOTAL_AUTO_REMOVED + u_auto))
  [ "${u_bld}" -gt 0 ] && BUILD_CACHE_CLEARED=1
fi

if [ -n "${AUTO_FOUND_CSV}" ]; then
  if [ "${CLEAN_AUTOMATION}" -eq 1 ]; then
    echo "INFO: cleaned WebDriver/automation contamination keys: ${AUTO_FOUND_CSV}" >&2
  else
    echo "WARN: WebDriver/automation contamination detected in profile (${AUTO_FOUND_CSV}). Re-run with --clean-automation to clean without resetting cookies/sessions." >&2
  fi
fi

# Step 3: Write minimal SOCKS5 proxy user.js ONLY if explicitly requested
USER_JS_STATUS="none"
if [ "${WANT_SOCKS}" -eq 1 ]; then
  TMP_JS="$(mktemp "${PROFILE_DIR}/.user.js.tmp.XXXXXX")"
  TMP_CLEANUP="${TMP_JS}"
  chmod 600 "${TMP_JS}"
  {
    if [ -s "${USER_JS}" ] && [ "${FORCE}" -ne 1 ]; then
      cat "${USER_JS}"
      printf '\n'
    fi
    printf '// Minimal SOCKS5 proxy configuration generated by orca-claude\n'
    printf '// Manual sign-in only: native Firefox defaults preserved, zero debugging ports, zero UA spoofing.\n'
    printf 'user_pref("network.proxy.type", 1);\n'
    printf 'user_pref("network.proxy.socks", "%s");\n' "${SOCKS_HOST}"
    printf 'user_pref("network.proxy.socks_port", %s);\n' "${SOCKS_PORT}"
    printf 'user_pref("network.proxy.socks_version", 5);\n'
    printf 'user_pref("network.proxy.socks_remote_dns", true);\n'
    printf 'user_pref("network.proxy.no_proxies_on", "");\n'
    printf 'user_pref("network.proxy.failover_direct", false);\n'
  } > "${TMP_JS}"
  chmod 600 "${TMP_JS}"
  mv -f "${TMP_JS}" "${USER_JS}"
  chmod 600 "${USER_JS}"
  TMP_CLEANUP=""
  USER_JS_STATUS="${USER_JS}"
elif [ -f "${USER_JS}" ]; then
  USER_JS_STATUS="${USER_JS} (user-preserved)"
fi

trap - EXIT

echo "PROFILE_DIR=${PROFILE_DIR}"
echo "USER_JS=${USER_JS_STATUS}"
echo "PREF_MODE=native-default"
if [ "${TOTAL_LEGACY_REMOVED}" -gt 0 ] || [ "${MIGRATE}" -eq 1 ]; then
  echo "LEGACY_PREFS_REMOVED=${TOTAL_LEGACY_REMOVED}"
fi
if [ -n "${AUTO_FOUND_CSV}" ]; then
  echo "AUTOMATION_POLLUTION=${AUTO_FOUND_CSV}"
fi
if [ "${CLEAN_AUTOMATION}" -eq 1 ]; then
  echo "AUTOMATION_CLEANED=${TOTAL_AUTO_REMOVED}"
  echo "CLEARED_EXT_BUILD_CACHE=${BUILD_CACHE_CLEARED}"
fi
if [ "${WANT_SOCKS}" -eq 1 ]; then
  echo "SOCKS5_PROXY=${SOCKS_HOST}:${SOCKS_PORT} (remote_dns=true, failover_direct=false)"
fi
echo ""
echo "Launch vanilla Firefox ESR manually (account owner completes sign-in directly):"
printf 'firefox --no-remote --profile "%s"\n' "${PROFILE_DIR}"
