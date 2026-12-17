#!/usr/bin/env bash
# Proposed replacement for us-host/entrypoint.sh (node 4 / container-egress track).
# Diff vs. original, all behaviour-preserving for the coder user and the egress path:
#   [E1] gost is started from a root-only YAML config (0600) instead of `-F <url>` on argv,
#        so upstream proxy credentials (if EGRESS_PROXY_URL ever carries user:pass) never
#        appear in `ps`/`/proc/<pid>/cmdline` for the coder user.
#   [E2] gost log level warn + size-based rotation (was: info, one JSON line per connection,
#        unbounded file; ~300 KB per 2.7 h measured on claude-4, plus a "malformed HTTP request"
#        error line for every fleet-status /dev/tcp probe).
#   [E3] TCP keepalive on the listener/handler (cheap; keeps long idle SSE/MCP tunnels from
#        being silently dropped by NAT on the mihomo/residential side, which shows up as a
#        hung stream that only fails after the client-side timeout).
#   [E4] Hard fail (exit 1) if EGRESS_PROXY_URL is empty, unless ORCA_ALLOW_DIRECT_EGRESS=1.
#        Original only printed a WARNING and continued with direct VPS egress.
#   [E5] Bounded PTY host terminals (ORCA_DAEMON_MAX_HOST_TERMINALS, default 256 upstream)
#        and an optional opt-in orcad heap cap (ORCAD_MAX_OLD_SPACE_MB, unset = no change).
#   [E6] /usr/local/bin/orca-egress-probe installed for fleet-status --check-rtt.
# Not changed on purpose: TZ alignment, proxy env vars, NO_PROXY, orca-ide serve flags,
# gosu drop to coder, port. No new outbound destinations are added.
set -euo pipefail

# 1. Align container timezone with residential proxy region
TARGET_TZ="${TZ:-America/Los_Angeles}"
if [ -f "/usr/share/zoneinfo/${TARGET_TZ}" ]; then
  ln -snf "/usr/share/zoneinfo/${TARGET_TZ}" /etc/localtime
  echo "${TARGET_TZ}" > /etc/timezone
fi
export TZ="${TARGET_TZ}"

# 2. Ensure isolated coder home, neutral workspace & relay paths exist (v2.4/v2.5)
WS_DIR="${CONTAINER_WORKSPACE_DIR:-/workspace}"
RELAY_DIR="${RELAY_MOUNT_DIR:-/srv/relay}"
mkdir -p "${WS_DIR}" /home/coder/workspaces /home/coder/.orca-data /home/coder/.claude /home/coder/.local/bin
chown coder:coder /home/coder "${WS_DIR}" /home/coder/workspaces /home/coder/.orca-data /home/coder/.claude /home/coder/.local /home/coder/.local/bin

# v2.5: Tighten permissions on sensitive auth/session/state directories (0700, non-world-readable)
for _sdir in /home/coder/.claude /home/coder/.codex /home/coder/.orca-data; do
  if [ -d "${_sdir}" ]; then
    chown coder:coder "${_sdir}"
    chmod 700 "${_sdir}"
    chmod -R go-rwx "${_sdir}" 2>/dev/null || true
  fi
done

# Backward-compatible bridge between neutral RELAY_MOUNT_DIR (default /srv/relay) and legacy /git-relay
if [ "${RELAY_DIR}" != "/git-relay" ]; then
  if [ -d "${RELAY_DIR}" ] && [ ! -e /git-relay ]; then
    ln -sfn "${RELAY_DIR}" /git-relay
  elif [ -d /git-relay ] && [ ! -e "${RELAY_DIR}" ]; then
    mkdir -p "$(dirname "${RELAY_DIR}")"
    ln -sfn /git-relay "${RELAY_DIR}"
  fi
fi

if [ ! -f /home/coder/.bashrc ]; then
  cp /etc/skel/.bashrc /home/coder/.bashrc 2>/dev/null || touch /home/coder/.bashrc
  chown coder:coder /home/coder/.bashrc
fi
grep -q "ORCA_USER_DATA_PATH" /home/coder/.bashrc || cat >> /home/coder/.bashrc <<'RC_EOF'
umask 077
export PATH="/usr/local/bin:$HOME/.local/bin:$PATH"
export ORCA_USER_DATA_PATH="/home/coder/.orca-data"
export DISABLE_AUTOUPDATER=1
export CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1
export NODE_USE_ENV_PROXY=1
[ -f /etc/profile.d/orca-env.sh ] && source /etc/profile.d/orca-env.sh
[ -f /etc/profile.d/orca-proxy.sh ] && source /etc/profile.d/orca-proxy.sh
RC_EOF
chown coder:coder /home/coder/.bashrc

# Always disable Claude Code background auto-updater, enable Node 22 env proxy, and enforce umask 077
cat > /etc/profile.d/orca-env.sh <<'ENV_EOF'
umask 077
export DISABLE_AUTOUPDATER=1
export CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1
export NODE_USE_ENV_PROXY=1
ENV_EOF
chmod 644 /etc/profile.d/orca-env.sh
export DISABLE_AUTOUPDATER=1
export CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1
export NODE_USE_ENV_PROXY=1

# 3. Per-container egress proxy bridge (hides upstream credentials from coder env AND argv)
# Preferred: EGRESS_PROXY_URL_FILE (compose `secrets:` -> /run/secrets/..., root:root 0400)
# so proxy URLs never remain in container Config.Env (docker inspect / docker exec).
PROXY_RAW=""
if [ -n "${EGRESS_PROXY_URL_FILE:-}" ]; then
  if [ -f "${EGRESS_PROXY_URL_FILE}" ] && [ ! -L "${EGRESS_PROXY_URL_FILE}" ]; then
    IFS= read -r PROXY_RAW < "${EGRESS_PROXY_URL_FILE}" || true
  else
    echo "[ERROR] EGRESS_PROXY_URL_FILE is not a regular file" >&2
    exit 1
  fi
fi
if [ -z "${PROXY_RAW}" ]; then
  PROXY_RAW="${EGRESS_PROXY_URL:-}"
  if [ -n "${PROXY_RAW}" ]; then
    case "${PROXY_RAW}" in
      *://*:*@*) echo "[orca-node] WARNING: proxy credentials supplied via env (visible to docker inspect / docker exec); prefer EGRESS_PROXY_URL_FILE" >&2 ;;
    esac
  fi
fi
unset EGRESS_PROXY_URL EGRESS_PROXY_URL_FILE
GOST_LOG_LEVEL="${GOST_LOG_LEVEL:-warn}"
case "${GOST_LOG_LEVEL}" in debug|info|warn|error) ;; *) GOST_LOG_LEVEL=warn ;; esac

if [ -n "${PROXY_RAW}" ]; then
  install -d -m 700 -o root -g root /etc/gost
  GOST_CFG=/etc/gost/gost.yaml
  # [E1] Render config with python (urllib) so user/pass are parsed and YAML-quoted safely.
  #      The URL is passed via the environment of this one child only, never via argv.
  ( umask 077
    GOST_UPSTREAM="${PROXY_RAW}" GOST_LOG_LEVEL="${GOST_LOG_LEVEL}" python3 -I - >"${GOST_CFG}" <<'PY'
import os, json, sys
from urllib.parse import urlsplit, unquote
u = urlsplit(os.environ["GOST_UPSTREAM"])
scheme = (u.scheme or "http").lower()
connector = {"socks5h": "socks5", "socks5": "socks5", "socks": "socks5",
             "http": "http", "https": "http"}.get(scheme)
if connector is None or not u.hostname or not u.port:
    sys.stderr.write("unsupported EGRESS_PROXY_URL scheme/host/port\n"); sys.exit(2)
q = json.dumps  # JSON strings are valid YAML scalars
node_conn = ["        type: " + connector]
if u.username is not None:
    node_conn += ["        auth:",
                  "          username: " + q(unquote(u.username)),
                  "          password: " + q(unquote(u.password or ""))]
dialer = ["        type: tcp"]
if scheme == "https":
    dialer += ["        tls:", "          serverName: " + q(u.hostname)]
host = u.hostname if ":" not in u.hostname else "[" + u.hostname + "]"
print("\n".join([
"services:",
"- name: local-http",
"  addr: 127.0.0.1:18080",
"  handler:",
"    type: http",
"    chain: egress",
"    metadata:",
"      keepalive: true",
"  listener:",
"    type: tcp",
"    metadata:",
"      keepalive: true",
"chains:",
"- name: egress",
"  hops:",
"  - name: hop-0",
"    nodes:",
"    - name: upstream",
"      addr: " + q("%s:%d" % (host, u.port)),
"      connector:"] + node_conn + [
"      dialer:"] + dialer + [
"log:",
"  level: " + os.environ["GOST_LOG_LEVEL"],
"  format: json",
"  output: /var/log/gost-proxy.log",
"  rotation:",
"    maxSize: 10",
"    maxBackups: 2",
"    compress: true",
]))
PY
  )
  unset PROXY_RAW
  chmod 600 "${GOST_CFG}"
  # Fail fast on a config gost cannot parse (prints nothing sensitive: output discarded).
  if ! timeout 5 /usr/local/bin/gost -C "${GOST_CFG}" -O yaml >/dev/null 2>&1; then
    echo "[ERROR] gost config rejected; refusing to start without egress bridge" >&2
    exit 1
  fi
  # gost logs carry upstream host:port and error details: keep root-only (0600).
  ( umask 077; touch /var/log/gost-proxy.log /var/log/gost-proxy.stderr )
  chmod 600 /var/log/gost-proxy.log /var/log/gost-proxy.stderr
  /usr/local/bin/gost -C "${GOST_CFG}" >>/var/log/gost-proxy.stderr 2>&1 &
  GOST_PID=$!
  for _ in $(seq 1 25); do
    # `echo -n` sends 0 bytes -> no "malformed HTTP request" error line per probe
    if (echo -n >/dev/tcp/127.0.0.1/18080) >/dev/null 2>&1; then
      break
    fi
    sleep 0.2
  done
  if ! kill -0 "${GOST_PID}" >/dev/null 2>&1; then
    echo "[ERROR] Local egress proxy bridge failed to start. Check /var/log/gost-proxy.stderr" >&2
    exit 1
  fi
  cat > /etc/profile.d/orca-proxy.sh <<'PROXY_EOF'
umask 077
export HTTP_PROXY="http://127.0.0.1:18080"
export HTTPS_PROXY="http://127.0.0.1:18080"
export ALL_PROXY="http://127.0.0.1:18080"
export http_proxy="http://127.0.0.1:18080"
export https_proxy="http://127.0.0.1:18080"
export all_proxy="http://127.0.0.1:18080"
export NO_PROXY="127.0.0.1,localhost,::1"
export no_proxy="127.0.0.1,localhost,::1"
export DISABLE_AUTOUPDATER=1
export CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1
export NODE_USE_ENV_PROXY=1
PROXY_EOF
  chmod 644 /etc/profile.d/orca-proxy.sh
  # shellcheck disable=SC1091
  source /etc/profile.d/orca-proxy.sh
  echo "[orca-node] Per-container egress proxy bridge active on 127.0.0.1:18080 (TZ=${TZ}, gost log=${GOST_LOG_LEVEL})"

  # [E8] v2.5: Local proxy-aware DoH/DNS stub on 127.0.0.1:53 (UDP+TCP).
  # Preserves Docker embedded DNS for single-label/internal names (e.g. `mihomo`),
  # resolves public FQDNs via RFC 8484 DoH over 127.0.0.1:18080, never sends raw port-53 externally.
  if [ "${ORCA_LOCAL_DNS_STUB:-1}" != "0" ] && [ -x /usr/local/bin/local-doh-dns.py ]; then
    if [ -f /etc/resolv.conf ] && grep -E '^nameserver[[:space:]]+' /etc/resolv.conf | grep -qvE '^nameserver[[:space:]]+127\.0\.0\.1([[:space:]]|$)'; then
      cp /etc/resolv.conf /etc/resolv.conf.docker
      chmod 644 /etc/resolv.conf.docker
    fi
    ( umask 077; touch /var/log/local-doh-dns.log )
    chmod 600 /var/log/local-doh-dns.log
    rm -f /run/local-doh-dns.ready
    /usr/local/bin/local-doh-dns.py \
      --listen 127.0.0.1 \
      --port 53 \
      --proxy "http://127.0.0.1:18080" \
      --docker-resolv /etc/resolv.conf.docker \
      --ready-file /run/local-doh-dns.ready >>/var/log/local-doh-dns.log 2>&1 &
    DNS_STUB_PID=$!
    DNS_READY=0
    for _ in $(seq 1 20); do
      if [ -f /run/local-doh-dns.ready ] && kill -0 "${DNS_STUB_PID}" >/dev/null 2>&1; then
        DNS_READY=1
        break
      fi
      sleep 0.15
    done
    if [ "${DNS_READY}" = "1" ]; then
      # Overwrite /etc/resolv.conf in-place (Docker bind-mounts it; never mv/unlink).
      cat > /etc/resolv.conf <<'DNS_EOF'
# Managed by local-doh-dns.py (Docker original backed up to /etc/resolv.conf.docker)
nameserver 127.0.0.1
options edns0 trust-ad ndots:0
DNS_EOF
      echo "[orca-node] Local proxy-aware DoH DNS stub active on 127.0.0.1:53 (docker backup: /etc/resolv.conf.docker)"
    else
      echo "[orca-node] WARNING: local-doh-dns.py did not become ready; keeping original /etc/resolv.conf" >&2
    fi
  fi
elif [ "${ORCA_ALLOW_DIRECT_EGRESS:-0}" = "1" ]; then
  rm -f /etc/profile.d/orca-proxy.sh
  echo "[orca-node] WARNING: EGRESS_PROXY_URL empty and ORCA_ALLOW_DIRECT_EGRESS=1 (direct VPS egress). (TZ=${TZ})"
else
  # [E4] Never silently fall back to direct egress for a subscription account.
  echo "[ERROR] EGRESS_PROXY_URL is empty. Refusing to start (set ORCA_ALLOW_DIRECT_EGRESS=1 to override)." >&2
  exit 1
fi

# [E6] Install the egress RTT probe if shipped next to the entrypoint in the image.
if [ -f /usr/local/share/orca/egress-probe.sh ]; then
  install -m 755 /usr/local/share/orca/egress-probe.sh /usr/local/bin/orca-egress-probe
fi

# [E7] Support GHCR public base image: unpack read-only mounted headless Orca Server tarball if needed.
if [ ! -x /opt/orca-server/bin/orca-ide ]; then
  if [ -f /opt/orca-cache/orca-server-linux-x64.tar.gz ]; then
    mkdir -p /opt/orca-server
    tar -xzf /opt/orca-cache/orca-server-linux-x64.tar.gz --strip-components=1 -C /opt/orca-server
    ln -sf /opt/orca-server/bin/orca-ide /usr/local/bin/orca-ide
    echo "[orca-node] Installed headless Orca Server from /opt/orca-cache/orca-server-linux-x64.tar.gz"
  else
    echo "[ERROR] /opt/orca-server/bin/orca-ide not found. Mount /opt/orca-fleet/cache:/opt/orca-cache:ro with orca-server-linux-x64.tar.gz or build locally." >&2
    exit 1
  fi
fi

# Strip redundant fleet/product-branded environment variables before dropping to coder (v2.4)
while IFS='=' read -r _k _rest; do
  case "${_k}" in
    ORCA_FLEET_*|CLAUDE_FLEET_*) unset "${_k}" ;;
  esac
done < <(env)
unset INSTANCE_PREFIX CONTAINER_WORKSPACE_DIR RELAY_MOUNT_DIR

export HOME=/home/coder
export USER=coder
export LOGNAME=coder
export PATH="/usr/local/bin:/home/coder/.local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
export ORCA_USER_DATA_PATH="/home/coder/.orca-data"
export DISABLE_AUTOUPDATER=1
export CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1
export NODE_USE_ENV_PROXY=1

# v2.5: Ensure neutral Git author identity if /home/coder/.gitconfig lacks user.name/user.email
if command -v git >/dev/null 2>&1; then
  if [ -z "$(HOME=/home/coder gosu coder git config --global --get user.name 2>/dev/null || true)" ]; then
    HOME=/home/coder gosu coder git config --global user.name "${ORCA_GIT_USER_NAME:-Developer}" 2>/dev/null || true
  fi
  if [ -z "$(HOME=/home/coder gosu coder git config --global --get user.email 2>/dev/null || true)" ]; then
    HOME=/home/coder gosu coder git config --global user.email "${ORCA_GIT_USER_EMAIL:-dev@localhost.localdomain}" 2>/dev/null || true
  fi
fi

# v2.5: Enforce umask 077 for orcad and all child PTY/shell processes
umask 077

# [E5] Resource bounds.
# ORCA_TERMINAL_MEMORY_MAX is NOT used here: in orcad 1.4.310 it is applied through a
# `systemctl --user` scope, which does not exist inside these containers (no-op). The docker
# --memory limit (3 GiB on claude-4) is the real bound.
export ORCA_DAEMON_MAX_HOST_TERMINALS="${ORCA_DAEMON_MAX_HOST_TERMINALS:-32}"
# Opt-in only: NODE_OPTIONS is inherited by every node child (incl. user shells/builds),
# so leave unset unless heap growth of orcad-server is confirmed to be the problem.
if [ -n "${ORCAD_MAX_OLD_SPACE_MB:-}" ] && [ "${ORCAD_MAX_OLD_SPACE_MB}" -ge 512 ] 2>/dev/null; then
  export NODE_OPTIONS="--max-old-space-size=${ORCAD_MAX_OLD_SPACE_MB} ${NODE_OPTIONS:-}"
fi
PORT="${ORCA_PORT:-16768}"

cd "${WS_DIR}"
exec gosu coder /opt/orca-server/bin/orca-ide serve \
  --bind 0.0.0.0 \
  --port "${PORT}" \
  --pairing-address 127.0.0.1
