#!/usr/bin/env bash
# Container runtime entrypoint for isolated Orca + Claude/Codex nodes (v2.6).
# Hardening guarantees:
#   - `umask 077` enforced at line 1 before creating any config, secret, or log file.
#   - Upstream proxy URL is auto-discovered from `/run/secrets/egress_proxy_url` (or explicit
#     EGRESS_PROXY_URL_FILE), never left in Config.Env or process argv.
#   - `gost` and `local-doh-dns.py` run under dedicated unprivileged user `_proxy` (UID != 0,
#     UID != 1001) with zero capabilities via `setpriv` (retaining minimal `net_bind_service`
#     only if kernel `ip_unprivileged_port_start > 53`), supervised by `orca-supervisor.py`
#     with automatic crash recovery (0.5-1s), bounded rotating logs, and graceful shutdown.
#   - `coder` cannot read `/etc/gost/gost.yaml`, `/run/secrets/egress_proxy_url`, or proxy logs.
#   - `NODE_OPTIONS` is NOT exported globally by default (Claude Code CLI checks NODE_OPTIONS
#     as an anti-debugging signal; set ORCA_SUPPRESS_NODE_PROXY_WARNING=1 only on opt-in nodes).
set -euo pipefail
umask 077

# 1. Align container timezone with residential proxy region
TARGET_TZ="${TZ:-America/Los_Angeles}"
if [ -f "/usr/share/zoneinfo/${TARGET_TZ}" ]; then
  ln -snf "/usr/share/zoneinfo/${TARGET_TZ}" /etc/localtime
  echo "${TARGET_TZ}" > /etc/timezone
  chmod 644 /etc/timezone 2>/dev/null || true
fi
export TZ="${TARGET_TZ}"

# 2. Ensure isolated coder home, neutral workspace & relay paths exist (v2.4/v2.5/v2.6)
WS_DIR="${CONTAINER_WORKSPACE_DIR:-/workspace}"
RELAY_DIR="${RELAY_MOUNT_DIR:-/srv/relay}"
mkdir -p "${WS_DIR}" /home/coder/workspaces /home/coder/.orca-data /home/coder/.claude /home/coder/.local/bin
chown coder:coder /home/coder "${WS_DIR}" /home/coder/workspaces /home/coder/.orca-data /home/coder/.claude /home/coder/.local /home/coder/.local/bin

# v2.5/v2.6: Tighten permissions on sensitive auth/session/cache directories (0700, non-world-readable)
for _sdir in /home/coder/.claude /home/coder/.codex /home/coder/.orca-data /home/coder/.npm; do
  if [ -d "${_sdir}" ]; then
    chown coder:coder "${_sdir}"
    chmod 700 "${_sdir}"
    chmod -R go-rwx "${_sdir}" 2>/dev/null || true
  fi
done
if [ -f /home/coder/.codex/installation_id ]; then
  chown coder:coder /home/coder/.codex/installation_id 2>/dev/null || true
  chmod 600 /home/coder/.codex/installation_id 2>/dev/null || true
fi

# Backward-compatible bridge between neutral RELAY_MOUNT_DIR (default /srv/relay) and legacy /git-relay
if [ "${RELAY_DIR}" != "/git-relay" ]; then
  if [ -d "${RELAY_DIR}" ] && [ ! -e /git-relay ]; then
    ln -sfn "${RELAY_DIR}" /git-relay
  elif [ -d /git-relay ] && [ ! -e "${RELAY_DIR}" ]; then
    mkdir -p -m 755 "$(dirname "${RELAY_DIR}")"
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

# 3. Per-container egress proxy bridge (hides upstream credentials from coder env, argv, and /proc)
# Preferred (v2.6): mount secret file directly at /run/secrets/egress_proxy_url (root:root 0600)
# without injecting EGRESS_PROXY_URL_FILE into Config.Env (explicit EGRESS_PROXY_URL_FILE still honored).
DEFAULT_PROXY_SECRET_FILE="/run/secrets/egress_proxy_url"
PROXY_RAW=""
if [ -n "${EGRESS_PROXY_URL_FILE:-}" ]; then
  if [ -f "${EGRESS_PROXY_URL_FILE}" ] && [ ! -L "${EGRESS_PROXY_URL_FILE}" ]; then
    IFS= read -r PROXY_RAW < "${EGRESS_PROXY_URL_FILE}" || true
  else
    echo "[ERROR] EGRESS_PROXY_URL_FILE is not a regular file" >&2
    exit 1
  fi
elif [ -f "${DEFAULT_PROXY_SECRET_FILE}" ] && [ ! -L "${DEFAULT_PROXY_SECRET_FILE}" ]; then
  IFS= read -r PROXY_RAW < "${DEFAULT_PROXY_SECRET_FILE}" || true
fi
if [ -z "${PROXY_RAW}" ]; then
  PROXY_RAW="${EGRESS_PROXY_URL:-}"
  if [ -n "${PROXY_RAW}" ]; then
    case "${PROXY_RAW}" in
      *://*:*@*) echo "[orca-node] WARNING: proxy credentials supplied via env (visible to docker inspect / docker exec); mount /run/secrets/egress_proxy_url instead" >&2 ;;
    esac
  fi
fi
unset EGRESS_PROXY_URL EGRESS_PROXY_URL_FILE
GOST_LOG_LEVEL="${GOST_LOG_LEVEL:-warn}"
case "${GOST_LOG_LEVEL}" in debug|info|warn|error) ;; *) GOST_LOG_LEVEL=warn ;; esac

SUPERVISOR_ARGS=(
  --proxy-user _proxy
  --log-file /var/log/orca-supervisor.log
  --daemon-log /home/coder/.orca-data/logs/daemon.log
)

if [ -n "${PROXY_RAW}" ]; then
  if ! id -u _proxy >/dev/null 2>&1; then
    echo "[ERROR] dedicated system user '_proxy' missing in image; refusing to run proxy as root or coder" >&2
    exit 1
  fi

  install -d -m 700 -o _proxy -g _proxy /etc/gost /run/orca-proxy
  GOST_CFG=/etc/gost/gost.yaml
  # Render config with python (urllib) so user/pass are parsed and YAML-quoted safely.
  # The URL is passed via the environment of this one child only, never via argv.
  (
    umask 077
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
  chown _proxy:_proxy "${GOST_CFG}"
  chmod 600 "${GOST_CFG}"

  # Fail fast on a config gost cannot parse (run as _proxy with capabilities dropped).
  if ! timeout 5 setpriv --reuid=_proxy --regid=_proxy --clear-groups \
      --inh-caps=-all --ambient-caps=-all --bounding-set=-all --no-new-privs \
      -- /usr/local/bin/gost -C "${GOST_CFG}" -O yaml >/dev/null 2>&1; then
    echo "[ERROR] gost config rejected; refusing to start without egress bridge" >&2
    exit 1
  fi

  # Proxy & DNS logs carry upstream host:port / error details: strictly _proxy:_proxy 0600.
  for _plog in /var/log/gost-proxy.log /var/log/gost-proxy.stderr /var/log/local-doh-dns.log; do
    touch "${_plog}"
    chown _proxy:_proxy "${_plog}"
    chmod 600 "${_plog}"
  done

  cat > /etc/profile.d/orca-proxy.sh <<'PROXY_EOF'
umask 077
export HTTP_PROXY="http://127.0.0.1:18080"
export HTTPS_PROXY="http://127.0.0.1:18080"
export ALL_PROXY="http://127.0.0.1:18080"
export http_proxy="http://127.0.0.1:18080"
export https_proxy="http://127.0.0.1:18080"
export all_proxy="http://127.0.0.1:18080"
export NO_PROXY="127.0.0.1,localhost,::1,mihomo,.internal,.local"
export no_proxy="127.0.0.1,localhost,::1,mihomo,.internal,.local"
export DISABLE_AUTOUPDATER=1
export CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1
export NODE_USE_ENV_PROXY=1
PROXY_EOF
  chmod 644 /etc/profile.d/orca-proxy.sh
  # shellcheck disable=SC1091
  source /etc/profile.d/orca-proxy.sh

  SUPERVISOR_ARGS+=(
    --enable-gost
    --gost-bin /usr/local/bin/gost
    --gost-config "${GOST_CFG}"
    --gost-addr 127.0.0.1:18080
    --gost-stderr-log /var/log/gost-proxy.stderr
  )
  echo "[orca-node] Egress proxy bridge configured on 127.0.0.1:18080 (user=_proxy, TZ=${TZ}, gost log=${GOST_LOG_LEVEL})"

  # v2.5/v2.6: Local proxy-aware DoH/DNS stub on 127.0.0.1:53 (UDP+TCP), supervised as _proxy.
  # Preserves Docker embedded DNS in /etc/resolv.conf.docker and switches /etc/resolv.conf
  # in-place to `nameserver 127.0.0.1` once ready.
  if [ "${ORCA_LOCAL_DNS_STUB:-1}" != "0" ] && [ -x /usr/local/bin/local-doh-dns.py ]; then
    if [ -f /etc/resolv.conf ] && grep -E '^nameserver[[:space:]]+' /etc/resolv.conf | grep -qvE '^nameserver[[:space:]]+127\.0\.0\.1([[:space:]]|$)'; then
      cp /etc/resolv.conf /etc/resolv.conf.docker
      chmod 644 /etc/resolv.conf.docker
    fi
    SUPERVISOR_ARGS+=(
      --enable-dns
      --dns-script /usr/local/bin/local-doh-dns.py
      --dns-listen 127.0.0.1
      --dns-port 53
      --dns-proxy "http://127.0.0.1:18080"
      --dns-log /var/log/local-doh-dns.log
      --dns-ready-file /run/orca-proxy/local-doh-dns.ready
      --resolv-conf /etc/resolv.conf
      --docker-resolv /etc/resolv.conf.docker
    )
    echo "[orca-node] Local proxy-aware DoH DNS stub configured on 127.0.0.1:53 (user=_proxy, docker backup: /etc/resolv.conf.docker)"
  fi
elif [ "${ORCA_ALLOW_DIRECT_EGRESS:-0}" = "1" ]; then
  rm -f /etc/profile.d/orca-proxy.sh
  echo "[orca-node] WARNING: EGRESS_PROXY_URL empty and ORCA_ALLOW_DIRECT_EGRESS=1 (direct VPS egress). (TZ=${TZ})"
else
  # Fail-closed: never silently fall back to direct egress for a subscription account.
  echo "[ERROR] EGRESS_PROXY_URL is empty. Refusing to start (set ORCA_ALLOW_DIRECT_EGRESS=1 to override)." >&2
  exit 1
fi

# Install the egress RTT probe if shipped next to the entrypoint in the image.
if [ -f /usr/local/share/orca/egress-probe.sh ]; then
  install -m 755 /usr/local/share/orca/egress-probe.sh /usr/local/bin/orca-egress-probe
fi

# Support GHCR public base image: unpack read-only mounted headless Orca Server tarball if needed.
if [ ! -x /opt/orca-server/bin/orca-ide ]; then
  if [ -f /opt/orca-cache/orca-server-linux-x64.tar.gz ]; then
    install -d -m 755 /opt/orca-server
    ( umask 022; tar -xzf /opt/orca-cache/orca-server-linux-x64.tar.gz --strip-components=1 -C /opt/orca-server )
    ln -sf /opt/orca-server/bin/orca-ide /usr/local/bin/orca-ide
    echo "[orca-node] Installed headless Orca Server from /opt/orca-cache/orca-server-linux-x64.tar.gz"
  else
    echo "[ERROR] /opt/orca-server/bin/orca-ide not found. Mount /opt/orca-fleet/cache:/opt/orca-cache:ro with orca-server-linux-x64.tar.gz or build locally." >&2
    exit 1
  fi
fi

# Strip redundant fleet/product-branded environment variables before dropping to coder (v2.4/v2.6)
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

# Resource bounds
export ORCA_DAEMON_MAX_HOST_TERMINALS="${ORCA_DAEMON_MAX_HOST_TERMINALS:-32}"

# Opt-in only (default OFF): Claude Code CLI checks NODE_OPTIONS for anti-debugging detection,
# so never export NODE_OPTIONS globally by default.
if [ "${ORCA_SUPPRESS_NODE_PROXY_WARNING:-0}" = "1" ]; then
  export NODE_OPTIONS="--disable-warning=UNDICI-EHPA${NODE_OPTIONS:+ ${NODE_OPTIONS}}"
fi
if [ -n "${ORCAD_MAX_OLD_SPACE_MB:-}" ] && [ "${ORCAD_MAX_OLD_SPACE_MB}" -ge 512 ] 2>/dev/null; then
  export NODE_OPTIONS="--max-old-space-size=${ORCAD_MAX_OLD_SPACE_MB}${NODE_OPTIONS:+ ${NODE_OPTIONS}}"
fi
PORT="${ORCA_PORT:-16768}"

cd "${WS_DIR}"
exec python3 /usr/local/bin/orca-supervisor.py \
  "${SUPERVISOR_ARGS[@]}" \
  -- gosu coder /opt/orca-server/bin/orca-ide serve \
    --bind 0.0.0.0 \
    --port "${PORT}" \
    --pairing-address 127.0.0.1
