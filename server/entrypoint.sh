#!/usr/bin/env bash
# Container runtime entrypoint for isolated Orca + Claude/Codex nodes (v2.8.2).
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
if [ "${ORCA_READONLY_ROOT:-0}" != 1 ] && [ -f "/usr/share/zoneinfo/${TARGET_TZ}" ]; then
  ln -snf "/usr/share/zoneinfo/${TARGET_TZ}" /etc/localtime
  echo "${TARGET_TZ}" > /etc/timezone
  chmod 644 /etc/timezone 2>/dev/null || true
fi
export TZ="${TARGET_TZ}"

# 2. Ensure isolated coder home, neutral workspace & relay paths exist (v2.4/v2.5/v2.6/v2.8.1)
WS_DIR="${CONTAINER_WORKSPACE_DIR:-/workspace}"
RELAY_DIR="${RELAY_MOUNT_DIR:-/srv/relay}"
# v2.8.1 (P1-01): Root only ensures top-level mount points exist as non-symlinks and adjusts ownership
# with `chown -h`. All operations inside user-writable /home/coder execute dropped to `coder`.
for _topdir in /home/coder "${WS_DIR}"; do
  if [ -L "${_topdir}" ]; then
    echo "[ERROR] refusing symlink at mount point: ${_topdir}" >&2
    exit 1
  fi
  if [ ! -d "${_topdir}" ]; then
    mkdir -p "${_topdir}"
  fi
  if [ ! -L "${_topdir}" ] && [ -d "${_topdir}" ]; then
    chown -h coder:coder "${_topdir}"
  fi
done

# Drop to unprivileged `coder` (zero caps, no-new-privs) for all /home/coder directory creation
# and sensitive directory permission tightening (skipping symlinks; regular files/dirs only).
/usr/bin/setpriv --reuid=coder --regid=coder --clear-groups \
  --inh-caps=-all --ambient-caps=-all --bounding-set=-all --no-new-privs \
  -- /usr/bin/env HOME=/home/coder USER=coder LOGNAME=coder \
     PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin" \
  /bin/bash -euo pipefail -c '
    umask 077
    for _d in /home/coder/workspaces /home/coder/.orca-data /home/coder/.claude /home/coder/.local /home/coder/.local/bin; do
      if [ ! -L "${_d}" ] && [ ! -d "${_d}" ]; then
        mkdir -p "${_d}"
      fi
    done
    # Tighten permissions on sensitive auth/session/cache directories (0700, skip symlinks)
    for _sdir in /home/coder/.claude /home/coder/.codex /home/coder/.orca-data /home/coder/.npm; do
      if [ ! -L "${_sdir}" ] && [ -d "${_sdir}" ]; then
        chmod 700 "${_sdir}" 2>/dev/null || true
        /usr/bin/find -P "${_sdir}" -xdev \( -type d -o -type f \) -exec chmod go-rwx {} + 2>/dev/null || true
      fi
    done
    if [ ! -L /home/coder/.codex ] && [ -d /home/coder/.codex ] && [ ! -L /home/coder/.codex/installation_id ] && [ -f /home/coder/.codex/installation_id ]; then
      chmod 600 /home/coder/.codex/installation_id 2>/dev/null || true
    fi
  '

# v2.8 (P2-05): Keep /opt/claude-code binary root-owned and non-writable by coder (0755)
if [ "${ORCA_READONLY_ROOT:-0}" != 1 ] && [ -d /opt/claude-code ]; then
  chown -R root:root /opt/claude-code
  chmod 755 /opt/claude-code
  if [ -f /opt/claude-code/claude ]; then
    chmod 755 /opt/claude-code/claude
  fi
fi

# Backward-compatible bridge between neutral RELAY_MOUNT_DIR (default /srv/relay) and legacy /git-relay
if [ "${ORCA_READONLY_ROOT:-0}" != 1 ] && [ "${RELAY_DIR}" != "/git-relay" ]; then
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

# v2.8.1 (P1-01): Maintain /home/coder/.bashrc and /home/coder/.profile strictly as unprivileged `coder`
# with O_NOFOLLOW + regular-file verification (zero root path operations on persistent user volume).
/usr/bin/setpriv --reuid=coder --regid=coder --clear-groups \
  --inh-caps=-all --ambient-caps=-all --bounding-set=-all --no-new-privs \
  -- /usr/bin/env HOME=/home/coder USER=coder LOGNAME=coder \
     PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin" \
  /usr/bin/python3 -I - <<'PY'
import errno, os, stat, tempfile

HOME = "/home/coder"
LEGACY_PATH_LINE = 'export PATH="/usr/local/bin:$HOME/.local/bin:$PATH"'
BASHRC_SNIPPET = (
    'umask 077\n'
    'export ORCA_USER_DATA_PATH="/home/coder/.orca-data"\n'
    '[ -f /etc/profile.d/orca-env.sh ] && . /etc/profile.d/orca-env.sh\n'
)
PROFILE_DEFAULT = (
    '# ~/.profile: executed by login shells for coder (managed by orca-claude v2.8.1)\n'
    '[ -f /etc/profile.d/orca-env.sh ] && . /etc/profile.d/orca-env.sh\n'
    'if [ -n "${BASH_VERSION:-}" ] && [ -f "$HOME/.bashrc" ]; then\n'
    '  . "$HOME/.bashrc"\n'
    'fi\n'
)
PROFILE_SNIPPET = '[ -f /etc/profile.d/orca-env.sh ] && . /etc/profile.d/orca-env.sh\n'

def read_reg_nofollow(path):
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
    try:
        fd = os.open(path, flags)
    except FileNotFoundError:
        return "missing", "", 0o644
    except OSError as e:
        if e.errno in (errno.ELOOP, errno.EISDIR, errno.ENXIO):
            return "skip", "", 0o644
        raise
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            return "skip", "", 0o644
        with os.fdopen(fd, "r", encoding="utf-8", errors="replace") as f:
            fd = -1
            return "ok", f.read(), stat.S_IMODE(st.st_mode) or 0o644
    finally:
        if fd >= 0:
            os.close(fd)

def atomic_write_reg(path, content, mode=0o644):
    try:
        st = os.lstat(path)
        if not stat.S_ISREG(st.st_mode):
            return
    except FileNotFoundError:
        pass
    fd, tmp = tempfile.mkstemp(prefix=".rc.", dir=HOME)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            fd = -1
            f.write(content)
            f.flush()
        os.chmod(tmp, mode)
        os.replace(tmp, path)
        tmp = None
    finally:
        if fd >= 0:
            os.close(fd)
        if tmp:
            try:
                os.unlink(tmp)
            except OSError:
                pass

# 1. Maintain ~/.bashrc (seed from /etc/skel/.bashrc if absent, drop legacy PATH prepend, ensure orca-env.sh)
bashrc = os.path.join(HOME, ".bashrc")
st_kind, text, mode = read_reg_nofollow(bashrc)
if st_kind != "skip":
    changed = False
    if st_kind == "missing":
        skel_kind, skel_text, _ = read_reg_nofollow("/etc/skel/.bashrc")
        text = skel_text if skel_kind == "ok" else ""
        changed = True
    if LEGACY_PATH_LINE in text:
        lines = text.splitlines(keepends=True)
        text = "".join(ln for ln in lines if ln.strip() != LEGACY_PATH_LINE)
        changed = True
    if "ORCA_USER_DATA_PATH" not in text:
        if text and not text.endswith("\n"):
            text += "\n"
        text += BASHRC_SNIPPET
        changed = True
    if changed:
        atomic_write_reg(bashrc, text, mode=mode)

# 2. Maintain ~/.profile (ensure login shells source /etc/profile.d/orca-env.sh without duplicating PATH)
profile = os.path.join(HOME, ".profile")
p_kind, p_text, p_mode = read_reg_nofollow(profile)
if p_kind == "missing":
    atomic_write_reg(profile, PROFILE_DEFAULT, mode=0o644)
elif p_kind == "ok" and "orca-env.sh" not in p_text:
    if p_text and not p_text.endswith("\n"):
        p_text += "\n"
    p_text += PROFILE_SNIPPET
    atomic_write_reg(profile, p_text, mode=p_mode)
PY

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

# v2.8.2 (P1-01): Verify no symlink component exists along privileged paths before creating/mutating them.
_assert_safe_path_nofollow() {
  /usr/bin/python3 -I - "$@" <<'PY'
import os, stat, sys
dir_flags = os.O_RDONLY | getattr(os, "O_DIRECTORY", 0) | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_CLOEXEC", 0)
for raw in sys.argv[1:]:
    if not raw or "\x00" in raw or not os.path.isabs(raw):
        sys.stderr.write("[ERROR] refusing unsafe path: %r\n" % (raw,))
        sys.exit(1)
    parts = raw.split("/")
    if ".." in parts or "." in parts:
        sys.stderr.write("[ERROR] refusing path traversal: %r\n" % (raw,))
        sys.exit(1)
    comps = [p for p in parts if p]
    if not comps:
        sys.stderr.write("[ERROR] refusing root path\n")
        sys.exit(1)
    cur_fd = os.open("/", dir_flags)
    try:
        for idx, comp in enumerate(comps):
            try:
                st = os.lstat(comp, dir_fd=cur_fd)
            except FileNotFoundError:
                break
            if stat.S_ISLNK(st.st_mode):
                sys.stderr.write("[ERROR] refusing symlink component %r in %s\n" % (comp, raw))
                sys.exit(1)
            if idx < len(comps) - 1:
                if not stat.S_ISDIR(st.st_mode):
                    sys.stderr.write("[ERROR] non-directory component %r in %s\n" % (comp, raw))
                    sys.exit(1)
                nxt_fd = os.open(comp, dir_flags, dir_fd=cur_fd)
                os.close(cur_fd)
                cur_fd = nxt_fd
    finally:
        os.close(cur_fd)
PY
}

# v2.8.2 (P1-01): Create/converge regular files strictly via component-pinned dirfd + O_NOFOLLOW + fchown/fchmod.
_ensure_safe_file_nofollow() {
  /usr/bin/python3 -I - "$@" <<'PY'
import os, pwd, stat, sys
owner, mode_str, paths = sys.argv[1], sys.argv[2], sys.argv[3:]
pw = pwd.getpwnam(owner)
mode = int(mode_str, 8)
dir_flags = os.O_RDONLY | getattr(os, "O_DIRECTORY", 0) | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_CLOEXEC", 0)
file_flags = os.O_WRONLY | os.O_CREAT | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_CLOEXEC", 0) | getattr(os, "O_NONBLOCK", 0)
for raw in paths:
    if not raw or "\x00" in raw or not os.path.isabs(raw):
        sys.stderr.write("[ERROR] refusing unsafe file path: %r\n" % (raw,))
        sys.exit(1)
    parts = raw.split("/")
    if ".." in parts or "." in parts:
        sys.stderr.write("[ERROR] refusing file path traversal: %r\n" % (raw,))
        sys.exit(1)
    comps = [p for p in parts if p]
    if len(comps) < 2:
        sys.stderr.write("[ERROR] refusing invalid file path: %r\n" % (raw,))
        sys.exit(1)
    cur_fd = os.open("/", dir_flags)
    try:
        for comp in comps[:-1]:
            nxt_fd = os.open(comp, dir_flags, dir_fd=cur_fd)
            os.close(cur_fd)
            cur_fd = nxt_fd
        fd = os.open(comps[-1], file_flags, mode, dir_fd=cur_fd)
        try:
            st = os.fstat(fd)
            if not stat.S_ISREG(st.st_mode):
                sys.stderr.write("[ERROR] refusing non-regular file: %s\n" % raw)
                sys.exit(1)
            os.fchown(fd, pw.pw_uid, pw.pw_gid)
            os.fchmod(fd, mode)
        finally:
            os.close(fd)
    finally:
        os.close(cur_fd)
PY
}

if [ -n "${PROXY_RAW}" ]; then
  if ! id -u _proxy >/dev/null 2>&1; then
    echo "[ERROR] dedicated system user '_proxy' missing in image; refusing to run proxy as root or coder" >&2
    exit 1
  fi

  _assert_safe_path_nofollow /etc/gost /run/orca-proxy /var/log/orca-proxy
  install -d -m 700 -o _proxy -g _proxy /etc/gost /run/orca-proxy /var/log/orca-proxy
  GOST_CFG=/etc/gost/gost.yaml
  # Render config with python (urllib) so user/pass are parsed and YAML-quoted safely,
  # writing strictly via component-pinned dirfd + O_NOFOLLOW + fchown/fchmod (v2.8.2 P1-01).
  # The URL is passed via the environment of this one child only, never via argv.
  (
    umask 077
    GOST_UPSTREAM="${PROXY_RAW}" GOST_LOG_LEVEL="${GOST_LOG_LEVEL}" GOST_CFG_PATH="${GOST_CFG}" /usr/bin/python3 -I - <<'PY'
import os, json, pwd, stat, sys
from urllib.parse import urlsplit, unquote
raw_upstream = os.environ["GOST_UPSTREAM"].strip()
if raw_upstream.lower() in ("direct", "direct://"):
    # Native residential ISP server direct-egress mode: local _proxy gost bridge on
    # 127.0.0.1:18080 dials destinations directly over the host's native residential IP
    # without an external third-party proxy hop, while keeping local-doh-dns.py (HTTPS DoH),
    # NODE_USE_ENV_PROXY=1, orca-supervisor.py, and egress-guard.py 100% intact.
    yaml_text = "\n".join([
    "services:",
    "- name: local-http",
    "  addr: 127.0.0.1:18080",
    "  handler:",
    "    type: http",
    "    metadata:",
    "      keepalive: true",
    "  listener:",
    "    type: tcp",
    "    metadata:",
    "      keepalive: true",
    "log:",
    "  level: " + os.environ["GOST_LOG_LEVEL"],
    "  format: json",
    "  output: /var/log/orca-proxy/gost-proxy.log",
    "  rotation:",
    "    maxSize: 10",
    "    maxBackups: 2",
    "    compress: true",
    ]) + "\n"
else:
    u = urlsplit(raw_upstream)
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
    yaml_text = "\n".join([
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
    ]) + "\n"
cfg_path = os.environ["GOST_CFG_PATH"]
parts = [p for p in cfg_path.split("/") if p]
if not os.path.isabs(cfg_path) or ".." in cfg_path.split("/") or "." in cfg_path.split("/") or len(parts) < 2:
    sys.stderr.write("unsafe GOST_CFG_PATH\n"); sys.exit(2)
pw = pwd.getpwnam("_proxy")
dir_flags = os.O_RDONLY | getattr(os, "O_DIRECTORY", 0) | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_CLOEXEC", 0)
file_flags = os.O_WRONLY | os.O_CREAT | os.O_TRUNC | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_CLOEXEC", 0) | getattr(os, "O_NONBLOCK", 0)
cur_fd = os.open("/", dir_flags)
try:
    for comp in parts[:-1]:
        nxt_fd = os.open(comp, dir_flags, dir_fd=cur_fd)
        os.close(cur_fd)
        cur_fd = nxt_fd
    fd = os.open(parts[-1], file_flags, 0o600, dir_fd=cur_fd)
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            sys.stderr.write("refusing non-regular gost config\n"); sys.exit(2)
        os.fchown(fd, pw.pw_uid, pw.pw_gid)
        os.fchmod(fd, 0o600)
        with os.fdopen(fd, "wb") as f:
            fd = -1
            f.write(yaml_text.encode("utf-8"))
            f.flush()
            os.fsync(f.fileno())
    finally:
        if fd >= 0:
            os.close(fd)
finally:
    os.close(cur_fd)
PY
  )
  unset PROXY_RAW

  # Fail fast on a config gost cannot parse (run as _proxy with capabilities dropped).
  if ! /usr/bin/timeout 5 /usr/bin/setpriv --reuid=_proxy --regid=_proxy --clear-groups \
      --inh-caps=-all --ambient-caps=-all --bounding-set=-all --no-new-privs \
      -- /usr/local/bin/gost -C "${GOST_CFG}" -O yaml >/dev/null 2>&1; then
    echo "[ERROR] gost config rejected; refusing to start without egress bridge" >&2
    exit 1
  fi

  # v2.8/v2.8.2 (P1-01/P2-01): _proxy self-rotated logs live in _proxy:_proxy 0700 /var/log/orca-proxy
  # so RotatingFileHandler / lumberjack can rename backups (.1/.2) cleanly; coder gets EACCES.
  _ensure_safe_file_nofollow _proxy 0600 /var/log/orca-proxy/gost-proxy.log /var/log/orca-proxy/local-doh-dns.log
  # gost-proxy.stderr is written and rotated by root-owned orca-supervisor.py (0600 root:root).
  _ensure_safe_file_nofollow root 0600 /var/log/gost-proxy.stderr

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
    if [ "${ORCA_READONLY_ROOT:-0}" != 1 ] && [ -f /etc/resolv.conf ] && grep -E '^nameserver[[:space:]]+' /etc/resolv.conf | grep -qvE '^nameserver[[:space:]]+127\.0\.0\.1([[:space:]]|$)'; then
      cp /etc/resolv.conf /etc/resolv.conf.docker
      chmod 644 /etc/resolv.conf.docker
    fi
    # Sanitized DNS health status file (index/counters only, zero proxy URLs/creds/IPs):
    # dedicated _proxy:_proxy 0755 dir; status.json itself is created/atomically replaced solely
    # by unprivileged _proxy (v2.8.2 P1-01: never root-touched/chowned/chmodded by path).
    _assert_safe_path_nofollow /run/orca-dns
    install -d -m 755 -o _proxy -g _proxy /run/orca-dns
    export ORCA_DNS_STATUS_FILE="${ORCA_DNS_STATUS_FILE:-/run/orca-dns/status.json}"
    _assert_safe_path_nofollow "${ORCA_DNS_STATUS_FILE}"
    SUPERVISOR_ARGS+=(--enable-dns)
    if [ "${ORCA_READONLY_ROOT:-0}" = 1 ]; then
      # Static read-only resolv.conf points exclusively to the supervised local resolver.
      grep -qx 'nameserver 127.0.0.1' /etc/resolv.conf
      SUPERVISOR_ARGS+=(--resolv-conf /var/log/orca-resolv.local --docker-resolv /etc/resolv.conf.docker)
    fi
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
if [ "${ORCA_READONLY_ROOT:-0}" != 1 ] && [ -f /usr/local/share/orca/egress-probe.sh ]; then
  install -m 755 /usr/local/share/orca/egress-probe.sh /usr/local/bin/orca-egress-probe
fi

# 3b. Optional embedded UsageHub (single-container mode; default OFF -> 0 impact on docker-fleet)
if [ "${ORCA_ENABLE_EMBEDDED_USAGE_HUB:-0}" = "1" ]; then
  if [ ! -f /opt/usage-hub/src/server.mjs ]; then
    echo "[ERROR] ORCA_ENABLE_EMBEDDED_USAGE_HUB=1 but /opt/usage-hub/src/server.mjs not found in image" >&2
    exit 1
  fi
  if [ -n "${USAGE_HUB_DATA_DIR:-}" ]; then
    HUB_DATA_DIR="${USAGE_HUB_DATA_DIR}"
  elif [ -d /usage-hub-data ] && [ ! -L /usage-hub-data ]; then
    HUB_DATA_DIR="/usage-hub-data"
  else
    HUB_DATA_DIR="/var/lib/orca-usage-hub"
  fi
  _assert_safe_path_nofollow "${HUB_DATA_DIR}" "${WS_DIR}"
  if [ ! -d "${HUB_DATA_DIR}" ]; then
    mkdir -p "${HUB_DATA_DIR}"
  fi
  # P0-2: Recursively converge /usage-hub-data (dir 0700, regular DB / *-wal / *-shm files 0600,
  # owned by coder:coder) strictly via component-pinned dirfd + O_NOFOLLOW (zero symlink traversal).
  /usr/bin/python3 -I - "${HUB_DATA_DIR}" coder <<'PY'
import os, pwd, stat, sys

hub_dir, owner = sys.argv[1], sys.argv[2]
pw = pwd.getpwnam(owner)
dir_flags = os.O_RDONLY | getattr(os, "O_DIRECTORY", 0) | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_CLOEXEC", 0)
file_flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_CLOEXEC", 0) | getattr(os, "O_NONBLOCK", 0)

def open_dir_nofollow(abs_path):
    parts = [p for p in abs_path.split("/") if p]
    if not os.path.isabs(abs_path) or ".." in abs_path.split("/") or "." in abs_path.split("/") or not parts:
        sys.stderr.write("[ERROR] refusing unsafe HUB_DATA_DIR: %r\n" % (abs_path,))
        sys.exit(1)
    cur = os.open("/", dir_flags)
    try:
        for comp in parts:
            nxt = os.open(comp, dir_flags, dir_fd=cur)
            os.close(cur)
            cur = nxt
        return cur
    except Exception:
        os.close(cur)
        raise

def converge_dir(dir_fd):
    os.fchown(dir_fd, pw.pw_uid, pw.pw_gid)
    os.fchmod(dir_fd, 0o700)
    for name in os.listdir(dir_fd):
        try:
            st = os.lstat(name, dir_fd=dir_fd)
        except OSError:
            continue
        if stat.S_ISLNK(st.st_mode):
            continue
        if stat.S_ISDIR(st.st_mode):
            try:
                sub_fd = os.open(name, dir_flags, dir_fd=dir_fd)
            except OSError:
                continue
            try:
                converge_dir(sub_fd)
            finally:
                os.close(sub_fd)
        elif stat.S_ISREG(st.st_mode):
            try:
                f_fd = os.open(name, file_flags, dir_fd=dir_fd)
            except OSError:
                continue
            try:
                fst = os.fstat(f_fd)
                if stat.S_ISREG(fst.st_mode):
                    os.fchown(f_fd, pw.pw_uid, pw.pw_gid)
                    os.fchmod(f_fd, 0o600)
            finally:
                os.close(f_fd)

root_fd = open_dir_nofollow(hub_dir)
try:
    converge_dir(root_fd)
finally:
    os.close(root_fd)
PY
  chmod 700 "${WS_DIR}"

  HUB_ENV_FILE=""
  if [ -n "${USAGE_HUB_ENV_FILE:-}" ]; then
    _assert_safe_path_nofollow "${USAGE_HUB_ENV_FILE}"
    if [ ! -f "${USAGE_HUB_ENV_FILE}" ] || [ -L "${USAGE_HUB_ENV_FILE}" ]; then
      echo "[ERROR] USAGE_HUB_ENV_FILE is not a regular file: ${USAGE_HUB_ENV_FILE}" >&2
      exit 1
    fi
    HUB_ENV_FILE="${USAGE_HUB_ENV_FILE}"
  elif [ -f /run/secrets/usage_hub_env ] && [ ! -L /run/secrets/usage_hub_env ]; then
    _assert_safe_path_nofollow /run/secrets/usage_hub_env
    HUB_ENV_FILE="/run/secrets/usage_hub_env"
  fi

  _ensure_safe_file_nofollow root 0600 /var/log/orca-usage-hub.log
  HUB_PORT="${USAGE_HUB_PORT:-18790}"
  SUPERVISOR_ARGS+=(
    --enable-usage-hub
    --usage-hub-host 0.0.0.0
    --usage-hub-port "${HUB_PORT}"
    --usage-hub-data-dir "${HUB_DATA_DIR}"
    --usage-hub-workspace-root "${WS_DIR}"
    --usage-hub-session-lock-file "${USAGE_HUB_SESSION_LOCK_FILE:-/run/fleet-control/session.lock}"
    --usage-hub-claude-bin "${USAGE_HUB_CLAUDE_BIN:-/opt/claude-code/claude}"
  )
  if [ -n "${HUB_ENV_FILE}" ]; then
    SUPERVISOR_ARGS+=(--usage-hub-env-file "${HUB_ENV_FILE}")
  fi
  if [ -n "${HTTP_PROXY:-}" ]; then
    SUPERVISOR_ARGS+=(--usage-hub-proxy "${HTTP_PROXY}")
  fi
  echo "[orca-node] Embedded UsageHub enabled on 0.0.0.0:${HUB_PORT} (user=coder, data=${HUB_DATA_DIR}, env=${HUB_ENV_FILE:-env-fallback})"
fi

# Support GHCR public base image: unpack read-only mounted headless Orca Server tarball if needed.
if [ "${ORCA_READONLY_ROOT:-0}" = 1 ] && [ ! -x /opt/orca-server/bin/orca-ide ]; then
  echo "Read-only nodes require a prepared server image." >&2
  exit 1
fi
HAS_ORCA_IDE=1
if [ ! -x /opt/orca-server/bin/orca-ide ]; then
  if [ -f /opt/orca-cache/orca-server-linux-x64.tar.gz ]; then
    install -d -m 755 /opt/orca-server
    ( umask 022; tar -xzf /opt/orca-cache/orca-server-linux-x64.tar.gz --strip-components=1 -C /opt/orca-server )
    ln -sf /opt/orca-server/bin/orca-ide /usr/local/bin/orca-ide
    echo "[orca-node] Installed headless Orca Server from /opt/orca-cache/orca-server-linux-x64.tar.gz"
  elif [ "${ORCA_ENABLE_EMBEDDED_USAGE_HUB:-0}" = "1" ] && [ "${ORCA_REQUIRE_IDE:-0}" != "1" ]; then
    HAS_ORCA_IDE=0
    echo "[orca-node] WARNING: /opt/orca-server/bin/orca-ide not installed; running embedded UsageHub-only mode (mount /opt/orca-cache/orca-server-linux-x64.tar.gz to enable Orca desktop pairing)" >&2
  else
    echo "[ERROR] /opt/orca-server/bin/orca-ide not found (ORCA_REQUIRE_IDE=${ORCA_REQUIRE_IDE:-0}). Package server/cache/orca-server-linux-x64.tar.gz or mount /opt/orca-cache:ro." >&2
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
if [ "${HAS_ORCA_IDE}" = "1" ]; then
  exec "${SUP_CAP_WRAPPER[@]}" /usr/bin/python3 -I /usr/local/bin/orca-supervisor.py \
    "${SUPERVISOR_ARGS[@]}" \
    -- /usr/bin/setpriv --reuid=coder --regid=coder --init-groups \
       --inh-caps=-all --ambient-caps=-all --bounding-set=-all --no-new-privs \
       -- /usr/bin/env PATH="/usr/local/bin:/home/coder/.local/bin:/usr/sbin:/usr/bin:/sbin:/bin" \
          SHELL=/bin/bash \
       /opt/orca-server/bin/orca-ide serve \
         --bind 0.0.0.0 \
         --port "${PORT}" \
         --pairing-address 127.0.0.1
else
  exec "${SUP_CAP_WRAPPER[@]}" /usr/bin/python3 -I /usr/local/bin/orca-supervisor.py \
    "${SUPERVISOR_ARGS[@]}" \
    -- /usr/bin/setpriv --reuid=coder --regid=coder --init-groups \
       --inh-caps=-all --ambient-caps=-all --bounding-set=-all --no-new-privs \
       -- /usr/bin/python3 -I -c "import signal, sys, time; signal.signal(signal.SIGTERM, lambda *_: sys.exit(0)); signal.signal(signal.SIGINT, lambda *_: sys.exit(0)); [time.sleep(3600) for _ in iter(int, 1)]"
fi
