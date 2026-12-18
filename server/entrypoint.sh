#!/usr/bin/env bash
# Container runtime entrypoint for isolated Orca + Claude/Codex nodes (v2.8).
# Hardening guarantees:
#   - `umask 077` & root-only system `PATH` enforced before any config, secret, or log file.
#   - Supervisor runs via `/usr/bin/python3 -I /usr/local/bin/orca-supervisor.py` with pruned caps
#     and absolute tool paths; `/home/coder/.local/bin` is added ONLY after privilege drop to `coder`.
#   - Upstream proxy URL is auto-discovered from `/run/secrets/egress_proxy_url` (never in Config.Env/argv).
#   - `gost` and `local-doh-dns.py` run as `_proxy` with zero capabilities via `/usr/bin/setpriv`,
#     logs in `_proxy:_proxy 0700` `/var/log/orca-proxy/`, DNS health in `/run/orca-dns/status.json`.
#   - `/opt/claude-code` is `root:root 0755` (non-writable by `coder`); `NODE_OPTIONS` is opt-in only.
set -euo pipefail
umask 077
export PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"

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

# v2.8 (P2-05): Keep /opt/claude-code binary root-owned and non-writable by coder (0755)
if [ -d /opt/claude-code ]; then
  chown -R root:root /opt/claude-code
  chmod 755 /opt/claude-code
  if [ -f /opt/claude-code/claude ]; then
    chmod 755 /opt/claude-code/claude
  fi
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

# v2.8 (P2-06): Consistent non-sensitive runtime environment for login, interactive, and tool shells.
# User-writable /home/coder/.local/bin is appended idempotently ONLY for non-root users (id -u != 0).
cat > /etc/profile.d/orca-env.sh <<'ENV_EOF'
umask 077
export ORCA_USER_DATA_PATH="/home/coder/.orca-data"
export DISABLE_AUTOUPDATER=1
export CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1
export NODE_USE_ENV_PROXY=1
if [ "$(id -u)" -ne 0 ]; then
  case ":${PATH}:" in
    *":/home/coder/.local/bin:"*) ;;
    *) export PATH="${PATH}:/home/coder/.local/bin" ;;
  esac
fi
[ -f /etc/profile.d/orca-proxy.sh ] && . /etc/profile.d/orca-proxy.sh
ENV_EOF
chmod 644 /etc/profile.d/orca-env.sh
export ORCA_USER_DATA_PATH="/home/coder/.orca-data"
export DISABLE_AUTOUPDATER=1
export CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1
export NODE_USE_ENV_PROXY=1

if [ ! -f /home/coder/.bashrc ]; then
  cp /etc/skel/.bashrc /home/coder/.bashrc 2>/dev/null || touch /home/coder/.bashrc
  chown coder:coder /home/coder/.bashrc
fi
# Upgrade legacy non-idempotent PATH prepend in persistent /home/coder/.bashrc volumes (v2.8 / P2-06)
if grep -Fq 'export PATH="/usr/local/bin:$HOME/.local/bin:$PATH"' /home/coder/.bashrc 2>/dev/null; then
  /usr/bin/python3 -I - /home/coder/.bashrc <<'PY'
import os, sys, tempfile
p = sys.argv[1]
with open(p, "r", encoding="utf-8", errors="replace") as f:
    lines = f.readlines()
out = [ln for ln in lines if ln.strip() != 'export PATH="/usr/local/bin:$HOME/.local/bin:$PATH"']
fd, tmp = tempfile.mkstemp(prefix=".bashrc.", dir=os.path.dirname(p))
try:
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        f.writelines(out)
    os.chmod(tmp, 0o644)
    os.replace(tmp, p)
except Exception:
    try:
        os.unlink(tmp)
    except OSError:
        pass
    raise
PY
fi
grep -q "ORCA_USER_DATA_PATH" /home/coder/.bashrc || cat >> /home/coder/.bashrc <<'RC_EOF'
umask 077
export ORCA_USER_DATA_PATH="/home/coder/.orca-data"
[ -f /etc/profile.d/orca-env.sh ] && . /etc/profile.d/orca-env.sh
RC_EOF
chown coder:coder /home/coder/.bashrc

# Ensure /home/coder/.profile exists and loads /etc/profile.d/orca-env.sh without duplicating PATH
if [ ! -f /home/coder/.profile ]; then
  cat > /home/coder/.profile <<'PROF_EOF'
# ~/.profile: executed by login shells for coder (managed by orca-claude v2.8)
[ -f /etc/profile.d/orca-env.sh ] && . /etc/profile.d/orca-env.sh
if [ -n "${BASH_VERSION:-}" ] && [ -f "$HOME/.bashrc" ]; then
  . "$HOME/.bashrc"
fi
PROF_EOF
  chown coder:coder /home/coder/.profile
  chmod 644 /home/coder/.profile
elif ! grep -q "orca-env.sh" /home/coder/.profile 2>/dev/null; then
  cat >> /home/coder/.profile <<'PROF_EOF'
[ -f /etc/profile.d/orca-env.sh ] && . /etc/profile.d/orca-env.sh
PROF_EOF
  chown coder:coder /home/coder/.profile
fi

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

# Keep supervisor argv free of child script/binary paths (`local-doh-dns.py`, `gost`) so
# `pkill -f local-doh-dns.py` / `pgrep -f gost` targets only the child and never the supervisor.
SUPERVISOR_ARGS=(--proxy-user _proxy)

if [ -n "${PROXY_RAW}" ]; then
  if ! id -u _proxy >/dev/null 2>&1; then
    echo "[ERROR] dedicated system user '_proxy' missing in image; refusing to run proxy as root or coder" >&2
    exit 1
  fi

  install -d -m 700 -o _proxy -g _proxy /etc/gost /run/orca-proxy /var/log/orca-proxy
  GOST_CFG=/etc/gost/gost.yaml
  # Render config with python (urllib) so user/pass are parsed and YAML-quoted safely.
  # The URL is passed via the environment of this one child only, never via argv.
  (
    umask 077
    GOST_UPSTREAM="${PROXY_RAW}" GOST_LOG_LEVEL="${GOST_LOG_LEVEL}" /usr/bin/python3 -I - >"${GOST_CFG}" <<'PY'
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
"  output: /var/log/orca-proxy/gost-proxy.log",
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
  if ! /usr/bin/timeout 5 /usr/bin/setpriv --reuid=_proxy --regid=_proxy --clear-groups \
      --inh-caps=-all --ambient-caps=-all --bounding-set=-all --no-new-privs \
      -- /usr/local/bin/gost -C "${GOST_CFG}" -O yaml >/dev/null 2>&1; then
    echo "[ERROR] gost config rejected; refusing to start without egress bridge" >&2
    exit 1
  fi

  # v2.8 (P2-01): _proxy self-rotated logs live in _proxy:_proxy 0700 /var/log/orca-proxy
  # so RotatingFileHandler / lumberjack can rename backups (.1/.2) cleanly; coder gets EACCES.
  for _plog in /var/log/orca-proxy/gost-proxy.log /var/log/orca-proxy/local-doh-dns.log; do
    touch "${_plog}"
    chown _proxy:_proxy "${_plog}"
    chmod 600 "${_plog}"
  done
  # gost-proxy.stderr is written and rotated by root-owned orca-supervisor.py (0600 root:root).
  touch /var/log/gost-proxy.stderr
  chown root:root /var/log/gost-proxy.stderr
  chmod 600 /var/log/gost-proxy.stderr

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

  SUPERVISOR_ARGS+=(--enable-bridge)
  echo "[orca-node] Egress proxy bridge configured on 127.0.0.1:18080 (user=_proxy, TZ=${TZ}, gost log=${GOST_LOG_LEVEL})"

  # v2.5/v2.6/v2.7: Local proxy-aware DoH/DNS stub on 127.0.0.1:53 (UDP+TCP), supervised as _proxy.
  # Preserves Docker embedded DNS in /etc/resolv.conf.docker and switches /etc/resolv.conf
  # in-place to `nameserver 127.0.0.1` once ready.
  if [ "${ORCA_LOCAL_DNS_STUB:-1}" != "0" ] && [ -x /usr/local/bin/local-doh-dns.py ]; then
    if [ -f /etc/resolv.conf ] && grep -E '^nameserver[[:space:]]+' /etc/resolv.conf | grep -qvE '^nameserver[[:space:]]+127\.0\.0\.1([[:space:]]|$)'; then
      cp /etc/resolv.conf /etc/resolv.conf.docker
      chmod 644 /etc/resolv.conf.docker
    fi
    # Sanitized DNS health status file (index/counters only, zero proxy URLs/creds/IPs):
    # dedicated _proxy:_proxy 0755 dir + 0644 file enables atomic rename by _proxy and read-only inspection by coder.
    install -d -m 755 -o _proxy -g _proxy /run/orca-dns
    export ORCA_DNS_STATUS_FILE="${ORCA_DNS_STATUS_FILE:-/run/orca-dns/status.json}"
    touch "${ORCA_DNS_STATUS_FILE}"
    chown _proxy:_proxy "${ORCA_DNS_STATUS_FILE}"
    chmod 644 "${ORCA_DNS_STATUS_FILE}"
    SUPERVISOR_ARGS+=(--enable-dns)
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
# Keep privileged root/supervisor PATH strictly system-only (P0-01); /home/coder/.local/bin is
# injected ONLY after privilege drop to coder via /usr/bin/env below.
export PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
export ORCA_USER_DATA_PATH="/home/coder/.orca-data"
export DISABLE_AUTOUPDATER=1
export CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1
export NODE_USE_ENV_PROXY=1

# v2.5/v2.8: Ensure neutral Git author identity if /home/coder/.gitconfig lacks user.name/user.email
if [ -x /usr/bin/git ]; then
  if [ -z "$(HOME=/home/coder /usr/bin/setpriv --reuid=coder --regid=coder --init-groups --inh-caps=-all --ambient-caps=-all --bounding-set=-all --no-new-privs -- /usr/bin/git config --global --get user.name 2>/dev/null || true)" ]; then
    HOME=/home/coder /usr/bin/setpriv --reuid=coder --regid=coder --init-groups --inh-caps=-all --ambient-caps=-all --bounding-set=-all --no-new-privs -- /usr/bin/git config --global user.name "${ORCA_GIT_USER_NAME:-Developer}" 2>/dev/null || true
  fi
  if [ -z "$(HOME=/home/coder /usr/bin/setpriv --reuid=coder --regid=coder --init-groups --inh-caps=-all --ambient-caps=-all --bounding-set=-all --no-new-privs -- /usr/bin/git config --global --get user.email 2>/dev/null || true)" ]; then
    HOME=/home/coder /usr/bin/setpriv --reuid=coder --regid=coder --init-groups --inh-caps=-all --ambient-caps=-all --bounding-set=-all --no-new-privs -- /usr/bin/git config --global user.email "${ORCA_GIT_USER_EMAIL:-dev@localhost.localdomain}" 2>/dev/null || true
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
# Prune unnecessary capabilities from supervisor itself when supported, preserving setpriv/supervision caps
# (cap_setuid, cap_setgid, cap_setpcap, cap_chown, cap_dac_override, cap_fowner, cap_kill, cap_net_bind_service).
SUP_CAP_WRAPPER=()
if /usr/bin/setpriv --bounding-set=-net_raw,-mknod,-sys_chroot,-audit_write,-setfcap,-fsetid -- /usr/bin/true >/dev/null 2>&1; then
  SUP_CAP_WRAPPER=(/usr/bin/setpriv --bounding-set=-net_raw,-mknod,-sys_chroot,-audit_write,-setfcap,-fsetid --)
fi
exec "${SUP_CAP_WRAPPER[@]}" /usr/bin/python3 -I /usr/local/bin/orca-supervisor.py \
  "${SUPERVISOR_ARGS[@]}" \
  -- /usr/bin/setpriv --reuid=coder --regid=coder --init-groups \
     --inh-caps=-all --ambient-caps=-all --bounding-set=-all --no-new-privs \
     -- /usr/bin/env PATH="/usr/local/bin:/home/coder/.local/bin:/usr/sbin:/usr/bin:/sbin:/bin" \
     /opt/orca-server/bin/orca-ide serve \
       --bind 0.0.0.0 \
       --port "${PORT}" \
       --pairing-address 127.0.0.1
