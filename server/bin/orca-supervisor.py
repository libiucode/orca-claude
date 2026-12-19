#!/usr/bin/env python3
"""
orca-supervisor.py — Zero-dependency lightweight container process supervisor (Python 3.8+ stdlib, v2.8.2).

Manages the container runtime stack after entrypoint.sh finishes one-time setup:
  1. Hardens core dumps (RLIMIT_CORE=0 + PR_SET_DUMPABLE=0 on Linux unless ORCA_ALLOW_CORE_DUMP=1).
  2. Truncates oversized daemon logs (>20 MiB -> tail 1 MiB, preserving owner & 0600).
  3. Launches `gost` as dedicated unprivileged user `_proxy` with capabilities dropped via
     `/usr/bin/setpriv`, capturing its stderr via a fault-tolerant binary chunk reader into a
     rotating 0600 log (5 MiB x 2), and waits until 127.0.0.1:18080 accepts connections.
  4. Launches `/usr/bin/python3 -I /usr/local/bin/local-doh-dns.py` as `_proxy` with capabilities
     dropped (keeping only minimal `net_bind_service` when kernel `ip_unprivileged_port_start > port`),
     waits for readiness, and switches `/etc/resolv.conf` in-place to `127.0.0.1` (propagating
     `on_ready()` failure so false-ready never occurs).
  5. Launches the main workload (`orcad` / `orca-ide` as `coder`) and supervises sidecars:
     - Auto-restarts crashed or livelocked sidecars using overflow-safe bounded backoff.
     - Periodic loopback-only functional health checks (20s interval, 3 failures -> force restart)
       that never send external network traffic.
     - Separated graceful stop budgets (40s main / 8s sidecar) and immediate startup abort on
       SIGTERM/SIGINT without launching the main process.
"""

import argparse
import ctypes
import errno
import io
import logging
import logging.handlers
import os
import pwd
import resource
import signal
import socket
import stat
import struct
import subprocess
import sys
import tempfile
import threading
import time


DEFAULT_PROXY_USER = "_proxy"
DEFAULT_SETPRIV_BIN = "/usr/bin/setpriv"
DEFAULT_PYTHON_BIN = "/usr/bin/python3"
DEFAULT_SYSTEM_PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
DEFAULT_GOST_BIN = "/usr/local/bin/gost"
DEFAULT_GOST_CONFIG = "/etc/gost/gost.yaml"
DEFAULT_GOST_ADDR = "127.0.0.1:18080"
DEFAULT_GOST_STDERR_LOG = "/var/log/gost-proxy.stderr"
DEFAULT_DNS_SCRIPT = "/usr/local/bin/local-doh-dns.py"
DEFAULT_DNS_LISTEN = "127.0.0.1"
DEFAULT_DNS_PORT = 53
DEFAULT_DNS_LOG = "/var/log/orca-proxy/local-doh-dns.log"
DEFAULT_DNS_READY_FILE = "/run/orca-proxy/local-doh-dns.ready"
DEFAULT_DNS_STATUS_FILE = "/run/orca-dns/status.json"
DEFAULT_RESOLV_CONF = "/etc/resolv.conf"
DEFAULT_DOCKER_RESOLV = "/etc/resolv.conf.docker"
DEFAULT_SUPERVISOR_LOG = "/var/log/orca-supervisor.log"
DEFAULT_DAEMON_LOG = "/home/coder/.orca-data/logs/daemon.log"
DEFAULT_DAEMON_LOG_MAX_BYTES = 20 * 1024 * 1024
DEFAULT_DAEMON_LOG_KEEP_BYTES = 1 * 1024 * 1024
DEFAULT_ROTATE_MAX_BYTES = 5 * 1024 * 1024
DEFAULT_ROTATE_BACKUPS = 2
DEFAULT_MAIN_STOP_TIMEOUT = 40.0
DEFAULT_SIDECAR_STOP_TIMEOUT = 8.0
DEFAULT_HEALTH_INTERVAL = 20.0
DEFAULT_HEALTH_FAIL_THRESHOLD = 3
DEFAULT_PIPE_MAX_LINE_BYTES = 16384
DEFAULT_USAGE_HUB_USER = "coder"
DEFAULT_USAGE_HUB_NODE_BIN = "/usr/bin/node"
DEFAULT_USAGE_HUB_SCRIPT = "/opt/usage-hub/src/server.mjs"
DEFAULT_USAGE_HUB_HOST = "0.0.0.0"
DEFAULT_USAGE_HUB_PORT = 18790
DEFAULT_USAGE_HUB_DATA_DIR = "/usage-hub-data"
DEFAULT_USAGE_HUB_LOG = "/var/log/orca-usage-hub.log"
DEFAULT_USAGE_HUB_WORKSPACE_ROOT = "/workspace"
DEFAULT_USAGE_HUB_SESSION_LOCK_FILE = "/run/fleet-control/session.lock"
DEFAULT_USAGE_HUB_CLAUDE_BIN = "/opt/claude-code/claude"
USAGE_HUB_SECRET_ENV_KEYS = (
    "INGEST_TOKEN",
    "INGEST_TOKEN_ROLE",
    "WORKSPACE_TOKEN",
    "DASHBOARD_TOKEN",
    "SESSION_SECRET",
    "QUOTA_REFRESH_SECRET",
    "AUDIT_HMAC_KEY",
)


def harden_core_dumps(disable_dumpable=True):
    """Best-effort RLIMIT_CORE=0 and Linux PR_SET_DUMPABLE=0 (opt-out via ORCA_ALLOW_CORE_DUMP=1)."""
    if os.environ.get("ORCA_ALLOW_CORE_DUMP") == "1":
        return False
    applied = False
    try:
        resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
        applied = True
    except (ValueError, OSError):
        pass
    if disable_dumpable and sys.platform.startswith("linux"):
        try:
            libc = ctypes.CDLL(None)
            # PR_SET_DUMPABLE = 4
            if libc.prctl(4, 0, 0, 0, 0) == 0:
                applied = True
        except Exception:
            pass
    return applied


def parse_host_port(spec, default_port):
    s = str(spec or "").strip()
    if ":" in s and s.count(":") == 1:
        h, p = s.rsplit(":", 1)
        if p.isdigit():
            return h.strip() or "127.0.0.1", int(p)
    return s or "127.0.0.1", int(default_port)


def resolve_user_ids(username):
    """Return (uid, gid) for a system username, or (None, None) if not found."""
    if not username:
        return None, None
    try:
        pw = pwd.getpwnam(username)
        return pw.pw_uid, pw.pw_gid
    except KeyError:
        return None, None


def read_unprivileged_port_start(proc_path="/proc/sys/net/ipv4/ip_unprivileged_port_start"):
    """Read kernel net.ipv4.ip_unprivileged_port_start (returns 1024 if unavailable)."""
    try:
        with open(proc_path, "r", encoding="utf-8") as f:
            raw = f.read().strip()
        return int(raw)
    except (OSError, ValueError):
        return 1024


def build_setpriv_cmd(
    cmd,
    user=DEFAULT_PROXY_USER,
    bind_port=None,
    unpriv_port_start=None,
    setpriv_bin=DEFAULT_SETPRIV_BIN,
    uid_gid=None,
):
    """
    Wrap `cmd` with fixed-path `/usr/bin/setpriv` dropping privileges to `user` and clearing all
    capabilities. Only retains minimal `net_bind_service` if `bind_port` is below kernel
    `ip_unprivileged_port_start`.
    """
    if uid_gid is not None:
        uid, gid = uid_gid
    else:
        uid, gid = resolve_user_ids(user)
    reuid = str(uid) if uid is not None else str(user)
    regid = str(gid) if gid is not None else str(user)

    if unpriv_port_start is None:
        unpriv_port_start = read_unprivileged_port_start()

    need_net_bind = bind_port is not None and int(bind_port) > 0 and int(bind_port) < int(unpriv_port_start)
    if need_net_bind:
        cap_flags = [
            "--inh-caps=-all,+net_bind_service",
            "--ambient-caps=-all,+net_bind_service",
            "--bounding-set=-all,+net_bind_service",
        ]
    else:
        cap_flags = [
            "--inh-caps=-all",
            "--ambient-caps=-all",
            "--bounding-set=-all",
        ]

    return (
        [
            setpriv_bin or DEFAULT_SETPRIV_BIN,
            "--reuid={}".format(reuid),
            "--regid={}".format(regid),
            "--clear-groups",
        ]
        + cap_flags
        + ["--no-new-privs", "--"]
        + list(cmd)
    )


class _OwnedRotatingFileHandler(logging.handlers.RotatingFileHandler):
    """RotatingFileHandler that enforces component-pinned O_NOFOLLOW dirfd opens, 0600 mode, and optional ownership."""

    def __init__(self, filename, maxBytes=DEFAULT_ROTATE_MAX_BYTES, backupCount=DEFAULT_ROTATE_BACKUPS, owner_uid=None, owner_gid=None):
        if not filename or "\x00" in str(filename) or ".." in str(filename).split("/"):
            raise OSError(errno.EINVAL, "Refusing unsafe log file path", filename)
        self._owner_uid = owner_uid
        self._owner_gid = owner_gid
        super().__init__(filename, mode="a", maxBytes=max(1024, int(maxBytes)), backupCount=max(0, int(backupCount)), encoding="utf-8")

    def _split_and_pin_parent(self, path=None):
        target = path or self.baseFilename
        if not target or "\x00" in target or ".." in target.split("/"):
            raise OSError(errno.EINVAL, "Refusing unsafe log file path", target)
        abs_path = target if os.path.isabs(target) else os.path.join(os.getcwd(), target)
        parts = [p for p in abs_path.split("/") if p and p != "."]
        if not parts or ".." in parts:
            raise OSError(errno.EINVAL, "Refusing invalid log file path", target)
        parent_path = "/" + "/".join(parts[:-1])
        base_name = parts[-1]
        parent_fd = _open_dir_nofollow(parent_path)
        if parent_fd < 0:
            raise OSError(errno.ELOOP, "Refusing symlink or invalid log parent directory", parent_path)
        return parent_fd, base_name

    def _apply_perms_dirfd(self, parent_fd, name):
        flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_CLOEXEC", 0) | getattr(os, "O_NONBLOCK", 0)
        try:
            fd = os.open(name, flags, dir_fd=parent_fd)
        except OSError:
            return
        try:
            st = os.fstat(fd)
            if not stat.S_ISREG(st.st_mode):
                return
            try:
                os.fchmod(fd, 0o600)
            except OSError:
                pass
            if self._owner_uid is not None or self._owner_gid is not None:
                try:
                    os.fchown(
                        fd,
                        -1 if self._owner_uid is None else self._owner_uid,
                        -1 if self._owner_gid is None else self._owner_gid,
                    )
                except OSError:
                    pass
        finally:
            try:
                os.close(fd)
            except OSError:
                pass

    def _open(self):
        parent_fd, base_name = self._split_and_pin_parent(self.baseFilename)
        try:
            flags = os.O_CREAT | os.O_WRONLY | os.O_APPEND
            if hasattr(os, "O_NOFOLLOW"):
                flags |= os.O_NOFOLLOW
            if hasattr(os, "O_CLOEXEC"):
                flags |= os.O_CLOEXEC
            if hasattr(os, "O_NONBLOCK"):
                flags |= os.O_NONBLOCK
            fd = os.open(base_name, flags, 0o600, dir_fd=parent_fd)
            try:
                st = os.fstat(fd)
                if not stat.S_ISREG(st.st_mode):
                    raise OSError(errno.EINVAL, "Refusing non-regular log file", self.baseFilename)
                try:
                    os.fchmod(fd, 0o600)
                except OSError:
                    pass
                if self._owner_uid is not None or self._owner_gid is not None:
                    try:
                        os.fchown(
                            fd,
                            -1 if self._owner_uid is None else self._owner_uid,
                            -1 if self._owner_gid is None else self._owner_gid,
                        )
                    except OSError:
                        pass
                return os.fdopen(fd, self.mode, encoding=self.encoding or "utf-8")
            except Exception:
                try:
                    os.close(fd)
                except OSError:
                    pass
                raise
        finally:
            try:
                os.close(parent_fd)
            except OSError:
                pass

    def doRollover(self):
        if self.stream:
            self.stream.close()
            self.stream = None
        parent_fd, base_name = self._split_and_pin_parent(self.baseFilename)
        try:
            if self.backupCount > 0:
                for i in range(self.backupCount - 1, 0, -1):
                    sfn = "{}.{}".format(base_name, i)
                    dfn = "{}.{}".format(base_name, i + 1)
                    try:
                        src_st = os.lstat(sfn, dir_fd=parent_fd)
                    except FileNotFoundError:
                        continue
                    if not stat.S_ISREG(src_st.st_mode):
                        raise OSError(errno.EINVAL, "Refusing non-regular backup log file", sfn)
                    try:
                        dst_st = os.lstat(dfn, dir_fd=parent_fd)
                        if not stat.S_ISREG(dst_st.st_mode):
                            raise OSError(errno.EINVAL, "Refusing non-regular backup target", dfn)
                    except FileNotFoundError:
                        pass
                    os.replace(sfn, dfn, src_dir_fd=parent_fd, dst_dir_fd=parent_fd)
                dfn = "{}.1".format(base_name)
                try:
                    src_st = os.lstat(base_name, dir_fd=parent_fd)
                    if not stat.S_ISREG(src_st.st_mode):
                        raise OSError(errno.EINVAL, "Refusing non-regular log file on rollover", base_name)
                    try:
                        dst_st = os.lstat(dfn, dir_fd=parent_fd)
                        if not stat.S_ISREG(dst_st.st_mode):
                            raise OSError(errno.EINVAL, "Refusing non-regular backup target", dfn)
                    except FileNotFoundError:
                        pass
                    os.replace(base_name, dfn, src_dir_fd=parent_fd, dst_dir_fd=parent_fd)
                except FileNotFoundError:
                    pass
            if not self.delay:
                self.stream = self._open()
            self._apply_perms_dirfd(parent_fd, base_name)
            for i in range(1, self.backupCount + 1):
                self._apply_perms_dirfd(parent_fd, "{}.{}".format(base_name, i))
        finally:
            try:
                os.close(parent_fd)
            except OSError:
                pass


class RotatingPipeSink:
    """Thread-safe rotating byte-bounded sink for capturing child stdout/stderr pipes."""

    def __init__(self, path, max_bytes=DEFAULT_ROTATE_MAX_BYTES, backups=DEFAULT_ROTATE_BACKUPS, owner_uid=None, owner_gid=None):
        self.path = path
        self.max_bytes = max(1024, int(max_bytes))
        self._lock = threading.Lock()
        self._handler = _OwnedRotatingFileHandler(
            path,
            maxBytes=self.max_bytes,
            backupCount=backups,
            owner_uid=owner_uid,
            owner_gid=owner_gid,
        )
        self._handler.setFormatter(logging.Formatter("%(message)s"))
        self._logger = logging.getLogger("orca_sup_pipe.{}".format(id(self)))
        self._logger.setLevel(logging.INFO)
        self._logger.propagate = False
        self._logger.addHandler(self._handler)

    def write_line(self, line):
        clean = line.rstrip("\r\n")
        with self._lock:
            self._logger.info("%s", clean)

    def close(self):
        with self._lock:
            try:
                self._logger.removeHandler(self._handler)
                self._handler.close()
            except Exception:
                pass


def _open_dir_nofollow(dir_path):
    """
    Walk `dir_path` component-by-component from `/` using O_RDONLY | O_DIRECTORY | O_NOFOLLOW.
    Returns an open directory file descriptor, or -1 if any component is missing, a symlink,
    or not a directory (eliminating symlink/TOCTOU path traversal).
    """
    if not dir_path or "\x00" in dir_path:
        return -1
    raw_parts = dir_path.split("/")
    if ".." in raw_parts:
        return -1
    abs_path = dir_path if os.path.isabs(dir_path) else os.path.join(os.getcwd(), dir_path)
    parts = [p for p in abs_path.split("/") if p and p != "."]
    if ".." in parts:
        return -1
    dir_flags = (
        os.O_RDONLY
        | getattr(os, "O_DIRECTORY", 0)
        | getattr(os, "O_NOFOLLOW", 0)
        | getattr(os, "O_CLOEXEC", 0)
    )
    try:
        cur_fd = os.open("/", dir_flags)
    except OSError:
        return -1
    try:
        for part in parts:
            nxt_fd = os.open(part, dir_flags, dir_fd=cur_fd)
            os.close(cur_fd)
            cur_fd = nxt_fd
        return cur_fd
    except OSError:
        try:
            os.close(cur_fd)
        except OSError:
            pass
        return -1


def _ensure_owned_dir_nofollow(dir_path, mode, uid=None, gid=None):
    """
    Walk `dir_path` component-by-component from `/` using O_RDONLY | O_DIRECTORY | O_NOFOLLOW,
    creating missing directories ONLY via `os.mkdir(..., dir_fd=cur_fd)` under an already-verified
    parent descriptor. Refuses relative paths, '.', '..', symlinks, or non-directories without
    creating any directory or mutating attributes inside a symlink target. Applies fchown/fchmod
    strictly on the final pinned directory FD.
    """
    if not dir_path or "\x00" in dir_path or not os.path.isabs(dir_path):
        return False
    raw_parts = dir_path.split("/")
    if ".." in raw_parts or "." in raw_parts:
        return False
    parts = [p for p in raw_parts if p]
    if not parts:
        return False
    dir_flags = (
        os.O_RDONLY
        | getattr(os, "O_DIRECTORY", 0)
        | getattr(os, "O_NOFOLLOW", 0)
        | getattr(os, "O_CLOEXEC", 0)
    )
    cur_fd = -1
    try:
        cur_fd = os.open("/", dir_flags)
        for idx, part in enumerate(parts):
            is_last = idx == len(parts) - 1
            try:
                nxt_fd = os.open(part, dir_flags, dir_fd=cur_fd)
            except FileNotFoundError:
                create_mode = mode if is_last else 0o755
                try:
                    os.mkdir(part, create_mode, dir_fd=cur_fd)
                except FileExistsError:
                    pass
                nxt_fd = os.open(part, dir_flags, dir_fd=cur_fd)
            os.close(cur_fd)
            cur_fd = nxt_fd
        if uid is not None or gid is not None:
            os.fchown(cur_fd, -1 if uid is None else uid, -1 if gid is None else gid)
        os.fchmod(cur_fd, mode)
        return True
    except OSError:
        return False
    finally:
        if cur_fd >= 0:
            try:
                os.close(cur_fd)
            except OSError:
                pass


def _unlink_regular_nofollow(path):
    """
    Safely unlink `path` only when every parent directory component is a non-symlink directory
    and the leaf entry itself is a regular file (never following symlinks or unlinking dirs/FIFOs).
    Returns True if unlinked, False otherwise.
    """
    if not path or "\x00" in path or not os.path.isabs(path):
        return False
    raw_parts = path.split("/")
    if ".." in raw_parts or "." in raw_parts:
        return False
    parts = [p for p in raw_parts if p]
    if len(parts) < 2:
        return False
    parent_path = "/" + "/".join(parts[:-1])
    base_name = parts[-1]
    parent_fd = _open_dir_nofollow(parent_path)
    if parent_fd < 0:
        return False
    try:
        st = os.lstat(base_name, dir_fd=parent_fd)
        if not stat.S_ISREG(st.st_mode):
            return False
        os.unlink(base_name, dir_fd=parent_fd)
        return True
    except OSError:
        return False
    finally:
        try:
            os.close(parent_fd)
        except OSError:
            pass


def truncate_log_tail(
    path,
    max_bytes=DEFAULT_DAEMON_LOG_MAX_BYTES,
    keep_bytes=DEFAULT_DAEMON_LOG_KEEP_BYTES,
    expected_uid=None,
):
    """
    If `path` is a regular non-symlink file larger than `max_bytes`, atomically replace it
    with only its trailing `keep_bytes`, preserving uid/gid ownership and enforcing 0600 mode.
    Walks every path component from `/` with O_DIRECTORY | O_NOFOLLOW and performs open, fstat,
    temp-file creation (O_CREAT|O_EXCL|O_NOFOLLOW), and os.replace strictly relative to the
    pinned parent directory FD (zero TOCTOU). Returns True if truncated, False otherwise.
    """
    if not path or "\x00" in path:
        return False
    if ".." in path.split("/"):
        return False
    abs_path = path if os.path.isabs(path) else os.path.join(os.getcwd(), path)
    parts = [p for p in abs_path.split("/") if p and p != "."]
    if not parts or ".." in parts:
        return False
    parent_path = "/" + "/".join(parts[:-1])
    base_name = parts[-1]

    parent_fd = _open_dir_nofollow(parent_path)
    if parent_fd < 0:
        return False

    src_fd = -1
    tmp_fd = -1
    tmp_name = None
    try:
        parent_st = os.fstat(parent_fd)
        file_flags = (
            os.O_RDONLY
            | getattr(os, "O_NOFOLLOW", 0)
            | getattr(os, "O_CLOEXEC", 0)
            | getattr(os, "O_NONBLOCK", 0)
        )
        try:
            src_fd = os.open(base_name, file_flags, dir_fd=parent_fd)
        except OSError:
            return False

        st = os.fstat(src_fd)
        if not stat.S_ISREG(st.st_mode):
            return False
        if st.st_nlink > 1:
            return False
        if expected_uid is not None and st.st_uid != expected_uid:
            return False
        # Refuse truncating a file whose owner does not match its non-root parent directory (hardlink guard)
        if parent_st.st_uid != 0 and st.st_uid != parent_st.st_uid:
            return False

        if st.st_size <= max_bytes:
            try:
                os.fchmod(src_fd, 0o600)
            except OSError:
                pass
            return False

        keep = max(1, min(int(keep_bytes), st.st_size))
        os.lseek(src_fd, st.st_size - keep, os.SEEK_SET)
        chunks = []
        rem = keep
        while rem > 0:
            chunk = os.read(src_fd, min(65536, rem))
            if not chunk:
                break
            chunks.append(chunk)
            rem -= len(chunk)
        tail = b"".join(chunks)

        tmp_flags = (
            os.O_WRONLY
            | os.O_CREAT
            | os.O_EXCL
            | getattr(os, "O_NOFOLLOW", 0)
            | getattr(os, "O_CLOEXEC", 0)
        )
        for _ in range(16):
            cand = ".trunc.{}.{}.tmp".format(os.getpid(), os.urandom(6).hex())
            try:
                tmp_fd = os.open(cand, tmp_flags, 0o600, dir_fd=parent_fd)
                tmp_name = cand
                break
            except FileExistsError:
                continue
        if tmp_fd < 0 or tmp_name is None:
            return False

        os.fchmod(tmp_fd, 0o600)
        try:
            os.fchown(tmp_fd, st.st_uid, st.st_gid)
        except OSError:
            pass
        with os.fdopen(tmp_fd, "wb") as dst:
            tmp_fd = -1
            dst.write(tail)
            dst.flush()
            os.fsync(dst.fileno())
        os.replace(tmp_name, base_name, src_dir_fd=parent_fd, dst_dir_fd=parent_fd)
        tmp_name = None
        return True
    except OSError:
        return False
    finally:
        if src_fd >= 0:
            try:
                os.close(src_fd)
            except OSError:
                pass
        if tmp_fd >= 0:
            try:
                os.close(tmp_fd)
            except OSError:
                pass
        if tmp_name is not None:
            try:
                os.unlink(tmp_name, dir_fd=parent_fd)
            except OSError:
                pass
        try:
            os.close(parent_fd)
        except OSError:
            pass


def tcp_ready(host, port, timeout=0.3):
    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    try:
        sock.settimeout(timeout)
        sock.connect((host, int(port)))
        return True
    except OSError:
        return False
    finally:
        sock.close()


def _skip_dns_name(packet, offset):
    """Safely advance past an RFC 1035 wire-format domain name (labels or backward compression pointer)."""
    n = len(packet)
    pos = offset
    steps = 0
    while steps < 128:
        if pos >= n:
            return -1
        length = packet[pos]
        if length == 0:
            return pos + 1
        tag = length & 0xC0
        if tag == 0xC0:
            if pos + 2 > n:
                return -1
            ptr = ((length & 0x3F) << 8) | packet[pos + 1]
            if ptr >= pos:
                return -1
            return pos + 2
        if tag != 0:
            return -1
        pos += 1 + length
        if pos > n:
            return -1
        steps += 1
    return -1


def dns_loopback_probe(host, port, timeout=1.0):
    """
    Pure local loopback functional probe for local-doh-dns.py.
    Queries `localhost` (A, IN) over UDP and checks for a valid RFC 1035 response with
    matching TXID, QR=1, RCODE=0 (NOERROR), QDCOUNT>=1, ANCOUNT>=1, valid Question section,
    and a complete first Answer RR with TYPE=A(1), CLASS=IN(1), RDLENGTH=4, RDATA=127.0.0.1.
    Never triggers external network traffic.
    """
    txid = 0x4F43
    # Header: TXID, RD=1 (0x0100), QDCOUNT=1, AN/NS/AR=0; Question: \x09localhost\x00 QTYPE=A(1) QCLASS=IN(1)
    query = struct.pack("!HHHHHH", txid, 0x0100, 1, 0, 0, 0) + b"\x09localhost\x00" + struct.pack("!HH", 1, 1)
    sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        sock.settimeout(float(timeout))
        sock.sendto(query, (host, int(port)))
        resp, _ = sock.recvfrom(4096)
        if not resp or len(resp) < 12:
            return False
        resp_txid, flags, qdcount, ancount, _nscount, _arcount = struct.unpack("!HHHHHH", resp[:12])
        if resp_txid != txid:
            return False
        if (flags & 0x8000) == 0:
            return False
        rcode = flags & 0x000F
        if rcode != 0:
            return False
        if qdcount < 1 or ancount < 1:
            return False
        offset = 12
        for _ in range(qdcount):
            offset = _skip_dns_name(resp, offset)
            if offset < 0 or offset + 4 > len(resp):
                return False
            offset += 4
        offset = _skip_dns_name(resp, offset)
        if offset < 0 or offset + 10 > len(resp):
            return False
        rtype, rclass, _rttl, rdlength = struct.unpack("!HHIH", resp[offset : offset + 10])
        rdata_start = offset + 10
        rdata_end = rdata_start + rdlength
        if rdata_end > len(resp):
            return False
        if rtype != 1 or rclass != 1 or rdlength != 4:
            return False
        if resp[rdata_start:rdata_end] != b"\x7f\x00\x00\x01":
            return False
        return True
    except OSError:
        return False
    finally:
        sock.close()


def backup_docker_resolv(resolv_conf, docker_resolv):
    """Idempotently copy original non-127.0.0.1 /etc/resolv.conf to /etc/resolv.conf.docker (0644)."""
    if not resolv_conf or not docker_resolv or not os.path.isfile(resolv_conf):
        return False
    try:
        with open(resolv_conf, "r", encoding="utf-8", errors="replace") as f:
            content = f.read()
    except OSError:
        return False
    has_non_loopback = False
    for raw in content.splitlines():
        line = raw.split("#", 1)[0].strip()
        parts = line.split()
        if len(parts) >= 2 and parts[0].lower() == "nameserver" and parts[1] != "127.0.0.1":
            has_non_loopback = True
            break
    if not has_non_loopback:
        return False
    try:
        with open(docker_resolv, "w", encoding="utf-8") as f:
            f.write(content)
        os.chmod(docker_resolv, 0o644)
        return True
    except OSError:
        return False


def switch_resolv_to_local(resolv_conf, listen_host="127.0.0.1", docker_resolv=DEFAULT_DOCKER_RESOLV):
    """Overwrite /etc/resolv.conf in-place (Docker bind-mount safe: never unlink/rename)."""
    if not resolv_conf:
        return False
    body = (
        "# Managed by local-doh-dns.py (Docker original backed up to {})\n"
        "nameserver {}\n"
        "options edns0 trust-ad ndots:0\n"
    ).format(docker_resolv, listen_host)
    try:
        with open(resolv_conf, "w", encoding="utf-8") as f:
            f.write(body)
        return True
    except OSError:
        return False


def build_sidecar_env(base_env=None, include_dns_vars=False):
    """Minimal clean environment for `_proxy` sidecars (system-only PATH, never leaks proxy loops)."""
    src = base_env if base_env is not None else os.environ
    keep_keys = {"TZ", "LANG", "LC_ALL"}
    out = {k: v for k, v in src.items() if k in keep_keys}
    out["PATH"] = DEFAULT_SYSTEM_PATH
    if include_dns_vars:
        for k, v in src.items():
            if k.startswith("ORCA_DNS_") or k.startswith("LOCAL_DOH_"):
                out[k] = v
    return out


def read_env_file_nofollow(env_path, require_root_0600=False):
    """
    Read a KEY=VALUE env file strictly via component-pinned dirfd + O_NOFOLLOW + S_ISREG.
    Refuses relative paths, '..', '.', symlinks, and non-regular files.
    When `require_root_0600=True`, enforces that the secret file is owned by root (uid=0, gid=0)
    with no group/other access bits (`mode & 0o077 == 0`), refusing to load if unreadable-isolation
    cannot be guaranteed (prevents `coder` from reading `/run/secrets/usage_hub_env` on disk).
    """
    if not env_path or "\x00" in str(env_path) or not os.path.isabs(env_path):
        raise OSError(errno.EINVAL, "Refusing unsafe env file path", env_path)
    raw_parts = str(env_path).split("/")
    if ".." in raw_parts or "." in raw_parts:
        raise OSError(errno.EINVAL, "Refusing traversal in env file path", env_path)
    parts = [p for p in raw_parts if p]
    if len(parts) < 2:
        raise OSError(errno.EINVAL, "Refusing invalid env file path", env_path)
    parent_path = "/" + "/".join(parts[:-1])
    base_name = parts[-1]
    parent_fd = _open_dir_nofollow(parent_path)
    if parent_fd < 0:
        raise OSError(errno.ELOOP, "Refusing symlink or invalid env parent directory", parent_path)
    fd = -1
    try:
        flags = (
            os.O_RDONLY
            | getattr(os, "O_NOFOLLOW", 0)
            | getattr(os, "O_CLOEXEC", 0)
            | getattr(os, "O_NONBLOCK", 0)
        )
        fd = os.open(base_name, flags, dir_fd=parent_fd)
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            raise OSError(errno.EINVAL, "Refusing non-regular env file", env_path)
        if require_root_0600:
            if st.st_uid != 0 or st.st_gid != 0 or (st.st_mode & 0o077) != 0:
                try:
                    os.fchown(fd, 0, 0)
                    os.fchmod(fd, 0o600)
                    st = os.fstat(fd)
                except OSError:
                    pass
            if st.st_uid != 0 or st.st_gid != 0 or (st.st_mode & 0o077) != 0:
                raise OSError(
                    errno.EPERM,
                    "Refusing usage-hub env file not strictly root:root 0600 (uid={}, gid={}, mode={:o})".format(
                        st.st_uid, st.st_gid, stat.S_IMODE(st.st_mode)
                    ),
                    env_path,
                )
        with os.fdopen(fd, "r", encoding="utf-8", errors="replace") as fh:
            fd = -1
            text = fh.read()
    finally:
        if fd >= 0:
            try:
                os.close(fd)
            except OSError:
                pass
        try:
            os.close(parent_fd)
        except OSError:
            pass

    parsed = {}
    for raw_line in text.splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#"):
            continue
        if line.startswith("export ") and len(line) > 7:
            line = line[7:].strip()
        if "=" not in line:
            continue
        k, v = line.split("=", 1)
        k = k.strip()
        v = v.strip()
        if not k or not (k[0].isalpha() or k[0] == "_"):
            continue
        if not all(ch.isalnum() or ch == "_" for ch in k):
            continue
        if len(v) >= 2 and ((v[0] == "'" and v[-1] == "'") or (v[0] == '"' and v[-1] == '"')):
            v = v[1:-1]
        parsed[k] = v
    return parsed


def build_usage_hub_env(
    base_env=None,
    env_file_vars=None,
    host=DEFAULT_USAGE_HUB_HOST,
    port=DEFAULT_USAGE_HUB_PORT,
    data_dir=DEFAULT_USAGE_HUB_DATA_DIR,
    workspace_root=DEFAULT_USAGE_HUB_WORKSPACE_ROOT,
    session_lock_file=DEFAULT_USAGE_HUB_SESSION_LOCK_FILE,
    claude_bin=DEFAULT_USAGE_HUB_CLAUDE_BIN,
    proxy_url="",
    home_dir=None,
):
    """
    Build clean environment for the embedded UsageHub process running as unprivileged `coder`.
    Loads secrets from mounted secret env file (falling back to process env), enforces
    container-internal bind HOST=0.0.0.0 so host 127.0.0.1 port mapping DNAT works reliably,
    and routes outbound requests strictly through the local loopback gost bridge.
    """
    src = base_env if base_env is not None else os.environ
    eff_home = home_dir if home_dir is not None else ("/home/coder" if os.geteuid() == 0 else (src.get("HOME") or "/home/coder"))
    eff_path = (
        "/usr/local/bin:/home/coder/.local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
        if eff_home == "/home/coder"
        else DEFAULT_SYSTEM_PATH
    )
    out = {
        "HOME": eff_home,
        "USER": "coder",
        "LOGNAME": "coder",
        "SHELL": "/bin/bash",
        "PATH": eff_path,
        "NODE_ENV": "production",
        "ORCA_USER_DATA_PATH": os.path.join(eff_home, ".orca-data"),
        "DISABLE_AUTOUPDATER": "1",
        "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC": "1",
        "NODE_USE_ENV_PROXY": "1",
    }
    for k in ("TZ", "LANG", "LC_ALL"):
        if k in src and src[k]:
            out[k] = src[k]

    # Inherit selected UsageHub configuration/token fallbacks from process env
    passthrough_exact = set(USAGE_HUB_SECRET_ENV_KEYS) | {
        "DB_PATH",
        "SINGLE_NODE_MODE",
        "SINGLE_NODE_ACCOUNT_ID",
        "SINGLE_NODE_ACCOUNT_LABEL",
        "FLEET_EXPECTED_NODES",
        "LOCAL_CLAUDE_PROJECTS_DIR",
        "COOKIE_SECURE",
        "TRUST_PROXY",
        "PUBLIC_URL",
        "ORCA_IDE_BIN",
    }
    for k, v in src.items():
        if k in passthrough_exact or k.startswith("USAGE_HUB_"):
            if v is not None and v != "":
                out[k] = str(v)

    # Overlay secret env file values (mounted /run/secrets/usage_hub_env takes precedence)
    if env_file_vars:
        for k, v in env_file_vars.items():
            if k not in ("PATH", "HOME", "USER", "LOGNAME", "LD_PRELOAD", "LD_LIBRARY_PATH", "NODE_OPTIONS"):
                out[k] = str(v)

    # Single-container embedded UsageHub defaults (preserving explicit non-empty overrides where safe)
    out.setdefault("DB_PATH", os.path.join(data_dir or DEFAULT_USAGE_HUB_DATA_DIR, "usage-hub.db"))
    out.setdefault("SINGLE_NODE_MODE", "1")
    out.setdefault("FLEET_EXPECTED_NODES", "0")
    out.setdefault("LOCAL_CLAUDE_PROJECTS_DIR", "/home/coder/.claude/projects")
    out.setdefault("USAGE_HUB_WORKSPACE_ROOT", workspace_root or DEFAULT_USAGE_HUB_WORKSPACE_ROOT)
    out.setdefault("USAGE_HUB_SESSION_LOCK_FILE", session_lock_file or DEFAULT_USAGE_HUB_SESSION_LOCK_FILE)
    out.setdefault("USAGE_HUB_CLAUDE_BIN", claude_bin or DEFAULT_USAGE_HUB_CLAUDE_BIN)

    # Force container-internal bind address & port (host side maps strictly 127.0.0.1:<port>)
    out["HOST"] = str(host or DEFAULT_USAGE_HUB_HOST)
    out["PORT"] = str(int(port))

    # Route all UsageHub & spawned claude egress through the local _proxy gost bridge
    eff_proxy = str(proxy_url or "").strip()
    if eff_proxy:
        for pk in ("HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"):
            out[pk] = eff_proxy
        out["NO_PROXY"] = "127.0.0.1,localhost,::1,mihomo,.internal,.local"
        out["no_proxy"] = "127.0.0.1,localhost,::1,mihomo,.internal,.local"
        out["NODE_USE_ENV_PROXY"] = "1"
    return out


class ManagedSidecar:
    """Supervises one background helper process with crash detection, health probes, and bounded backoff."""

    def __init__(
        self,
        name,
        cmd,
        env=None,
        pipe_sink=None,
        ready_check=None,
        ready_timeout=5.0,
        pre_start=None,
        on_ready=None,
        restart_delay=0.5,
        restart_max_delay=5.0,
        healthy_reset_sec=10.0,
        health_check=None,
        health_interval=DEFAULT_HEALTH_INTERVAL,
        health_fail_threshold=DEFAULT_HEALTH_FAIL_THRESHOLD,
        max_line_bytes=DEFAULT_PIPE_MAX_LINE_BYTES,
        logger=None,
    ):
        self.name = name
        self.cmd = list(cmd)
        self.env = env
        self.pipe_sink = pipe_sink
        self.ready_check = ready_check
        self.ready_timeout = float(ready_timeout)
        self.pre_start = pre_start
        self.on_ready = on_ready
        self.restart_delay = max(0.01, float(restart_delay))
        self.restart_max_delay = max(self.restart_delay, float(restart_max_delay))
        self.healthy_reset_sec = float(healthy_reset_sec)
        self.health_check = health_check
        self.health_interval = float(health_interval)
        self.health_fail_threshold = max(1, int(health_fail_threshold))
        self.max_line_bytes = max(64, int(max_line_bytes))
        self.logger = logger

        self.proc = None
        self.started_at = 0.0
        self.next_restart_at = 0.0
        self.consecutive_fast_crashes = 0
        self._next_delay = self.restart_delay
        self.restart_count = 0
        self.consecutive_health_failures = 0
        self.last_health_check_at = 0.0
        self.pipe_errors = 0
        self.pipe_truncated_lines = 0
        self._last_pipe_err_log = 0.0
        self._reader_thread = None

    def _record_pipe_error(self, err):
        self.pipe_errors += 1
        now = time.monotonic()
        if self.pipe_errors == 1 or (now - self._last_pipe_err_log) >= 30.0:
            self._last_pipe_err_log = now
            if self.logger is not None:
                self.logger.warning(
                    "%s pipe reader error (count=%d): %s",
                    self.name,
                    self.pipe_errors,
                    err,
                )

    def _emit_pipe_line(self, raw_bytes, truncated=False):
        if self.pipe_sink is None:
            return
        text = raw_bytes.rstrip(b"\r").decode("utf-8", errors="replace")
        if truncated:
            text = text + "...[truncated]"
        try:
            self.pipe_sink.write_line(text)
        except Exception as e:
            self._record_pipe_error(e)

    def _effective_line_cap(self):
        cap = self.max_line_bytes
        sink_max = getattr(self.pipe_sink, "max_bytes", None)
        if isinstance(sink_max, (int, float)) and sink_max > 0:
            cap = min(cap, max(64, int(sink_max) // 2))
        return max(64, int(cap))

    def _drain_pipe(self, pipe):
        stream = pipe
        if isinstance(pipe, io.TextIOBase) and hasattr(pipe, "buffer") and pipe.buffer is not None:
            stream = pipe.buffer
        read_fn = getattr(stream, "read1", None) or stream.read
        line_cap = self._effective_line_cap()
        buf = bytearray()
        try:
            while True:
                try:
                    chunk = read_fn(4096)
                except Exception as e:
                    self._record_pipe_error(e)
                    break
                if not chunk:
                    break
                if isinstance(chunk, str):
                    chunk = chunk.encode("utf-8", errors="replace")
                buf.extend(chunk)
                while True:
                    nl = buf.find(b"\n")
                    if nl != -1 and nl <= line_cap:
                        raw_line = bytes(buf[:nl])
                        del buf[: nl + 1]
                        self._emit_pipe_line(raw_line, truncated=False)
                    elif len(buf) > line_cap:
                        raw_line = bytes(buf[:line_cap])
                        del buf[:line_cap]
                        self.pipe_truncated_lines += 1
                        self._emit_pipe_line(raw_line, truncated=True)
                    else:
                        break
            if buf:
                self._emit_pipe_line(bytes(buf), truncated=False)
        finally:
            try:
                pipe.close()
            except Exception:
                pass

    def _cleanup_failed_start(self, proc):
        try:
            if proc.poll() is None:
                try:
                    proc.terminate()
                except OSError:
                    pass
                deadline = time.monotonic() + 1.0
                while proc.poll() is None and time.monotonic() < deadline:
                    time.sleep(0.02)
                if proc.poll() is None:
                    try:
                        proc.kill()
                    except OSError:
                        pass
                try:
                    proc.wait(timeout=1.0)
                except Exception:
                    pass
            else:
                try:
                    proc.wait(timeout=0.5)
                except Exception:
                    pass
        finally:
            for stream_name in ("stdout", "stderr"):
                stream = getattr(proc, stream_name, None)
                if stream is not None:
                    try:
                        stream.close()
                    except Exception:
                        pass
            self.proc = None
            self._reader_thread = None

    def start(self):
        if self.pre_start is not None:
            self.pre_start()
        stdout_target = subprocess.PIPE if self.pipe_sink is not None else subprocess.DEVNULL
        stderr_target = subprocess.STDOUT if self.pipe_sink is not None else subprocess.DEVNULL
        proc = subprocess.Popen(
            self.cmd,
            stdin=subprocess.DEVNULL,
            stdout=stdout_target,
            stderr=stderr_target,
            env=self.env,
            text=False,
            bufsize=0 if self.pipe_sink is not None else -1,
            close_fds=True,
        )
        try:
            self.proc = proc
            self.started_at = time.monotonic()
            self.next_restart_at = 0.0
            self.consecutive_health_failures = 0
            self.last_health_check_at = self.started_at
            if self.pipe_sink is not None and proc.stdout is not None:
                t = threading.Thread(
                    target=self._drain_pipe,
                    args=(proc.stdout,),
                    name="pipe-{}".format(self.name),
                    daemon=True,
                )
                t.start()
                self._reader_thread = t
            return proc.pid
        except Exception:
            self._cleanup_failed_start(proc)
            raise

    def _invoke_on_ready(self):
        if self.on_ready is None:
            return True
        try:
            res = self.on_ready()
        except Exception:
            return False
        if res is False:
            return False
        return True

    def wait_ready(self, stop_check=None):
        if stop_check is not None and stop_check():
            return False
        if self.ready_check is None:
            alive = self.proc is not None and self.proc.poll() is None
            if not alive:
                return False
            return self._invoke_on_ready()
        deadline = time.monotonic() + self.ready_timeout
        while time.monotonic() < deadline:
            if stop_check is not None and stop_check():
                return False
            if self.proc is None or self.proc.poll() is not None:
                return False
            try:
                ready = bool(self.ready_check())
            except Exception:
                ready = False
            if ready:
                if not self._invoke_on_ready():
                    return False
                self.last_health_check_at = time.monotonic()
                self.consecutive_health_failures = 0
                return True
            time.sleep(0.08)
        return False

    def schedule_restart(self, now):
        lived = max(0.0, float(now) - self.started_at)
        if lived >= self.healthy_reset_sec:
            self.consecutive_fast_crashes = 0
            self._next_delay = self.restart_delay
        delay = min(self.restart_max_delay, self._next_delay)
        self._next_delay = min(delay * 2.0, self.restart_max_delay)
        self.consecutive_fast_crashes += 1
        self.next_restart_at = float(now) + delay
        return delay

    def stop(self, timeout=DEFAULT_SIDECAR_STOP_TIMEOUT):
        proc = self.proc
        if proc is None:
            return
        if proc.poll() is None:
            try:
                proc.terminate()
            except OSError:
                pass
            deadline = time.monotonic() + float(timeout)
            while proc.poll() is None and time.monotonic() < deadline:
                time.sleep(0.05)
            if proc.poll() is None:
                try:
                    proc.kill()
                except OSError:
                    pass
                try:
                    proc.wait(timeout=2.0)
                except Exception:
                    pass
        if self._reader_thread is not None:
            self._reader_thread.join(timeout=1.0)
            self._reader_thread = None


class OrcaSupervisor:
    """Supervises gost, local-doh-dns.py, and the main orcad workload."""

    def __init__(
        self,
        sidecars,
        main_cmd,
        logger,
        stop_timeout=None,
        main_stop_timeout=None,
        sidecar_stop_timeout=DEFAULT_SIDECAR_STOP_TIMEOUT,
        poll_interval=0.15,
        main_env=None,
    ):
        self.sidecars = list(sidecars)
        self.main_cmd = list(main_cmd)
        self.logger = logger
        self.main_env = main_env
        if main_stop_timeout is not None:
            self.main_stop_timeout = float(main_stop_timeout)
        elif stop_timeout is not None:
            self.main_stop_timeout = float(stop_timeout)
        else:
            self.main_stop_timeout = DEFAULT_MAIN_STOP_TIMEOUT
        self.sidecar_stop_timeout = float(sidecar_stop_timeout)
        self.stop_timeout = self.main_stop_timeout
        self.poll_interval = float(poll_interval)
        self.main_proc = None
        self._stop_signal = None

    def _is_stopping(self):
        return self._stop_signal is not None

    def _log(self, level, msg, *args):
        if self.logger is not None:
            self.logger.log(level, msg, *args)
        formatted = (msg % args) if args else msg
        try:
            sys.stderr.write("[orca-supervisor] {}\n".format(formatted))
            sys.stderr.flush()
        except OSError:
            pass

    def start_main(self):
        self.main_proc = subprocess.Popen(self.main_cmd, env=self.main_env, close_fds=True)
        return self.main_proc.pid

    def _stop_main(self):
        proc = self.main_proc
        if proc is None or proc.poll() is not None:
            return
        try:
            proc.terminate()
        except OSError:
            return
        deadline = time.monotonic() + self.main_stop_timeout
        while proc.poll() is None and time.monotonic() < deadline:
            time.sleep(0.05)
        if proc.poll() is None:
            try:
                proc.kill()
            except OSError:
                pass
            try:
                proc.wait(timeout=2.0)
            except Exception:
                pass

    def _stop_all_sidecars(self):
        for sc in reversed(self.sidecars):
            sc.stop(timeout=self.sidecar_stop_timeout)

    def run(self):
        def _on_signal(signum, _frame):
            self._stop_signal = int(signum)

        prev_term = signal.signal(signal.SIGTERM, _on_signal)
        prev_int = signal.signal(signal.SIGINT, _on_signal)

        try:
            # 1. Ordered sidecar startup + readiness verification (aborts immediately on signal)
            for sc in self.sidecars:
                if self._is_stopping():
                    self._log(
                        logging.INFO,
                        "received signal %d during startup before %s; aborting without starting main",
                        self._stop_signal,
                        sc.name,
                    )
                    self._stop_all_sidecars()
                    return 128 + self._stop_signal

                try:
                    pid = sc.start()
                except Exception as exc:
                    err_tag = (
                        "{}(errno={})".format(type(exc).__name__, exc.errno)
                        if isinstance(exc, OSError) and exc.errno is not None
                        else type(exc).__name__
                    )
                    self._log(logging.ERROR, "%s failed to start (%s); aborting fail-closed", sc.name, err_tag)
                    self._stop_all_sidecars()
                    return 1
                self._log(logging.INFO, "started %s (pid=%d)", sc.name, pid)
                if not sc.wait_ready(stop_check=self._is_stopping):
                    if self._is_stopping():
                        self._log(
                            logging.INFO,
                            "received signal %d while waiting for %s; aborting without starting main",
                            self._stop_signal,
                            sc.name,
                        )
                        self._stop_all_sidecars()
                        return 128 + self._stop_signal
                    rc = sc.proc.poll() if sc.proc is not None else None
                    self._log(logging.ERROR, "%s failed readiness check (rc=%s); aborting fail-closed", sc.name, rc)
                    self._stop_all_sidecars()
                    return 1
                self._log(logging.INFO, "%s is ready", sc.name)

            if self._is_stopping():
                self._log(
                    logging.INFO,
                    "received signal %d before main launch; stopping sidecars",
                    self._stop_signal,
                )
                self._stop_all_sidecars()
                return 128 + self._stop_signal

            # 2. Launch main workload
            main_pid = self.start_main()
            self._log(logging.INFO, "started main process (pid=%d)", main_pid)

            # 3. Supervise loop
            while True:
                if self._is_stopping():
                    self._log(logging.INFO, "received signal %d; stopping main and sidecars", self._stop_signal)
                    self._stop_main()
                    self._stop_all_sidecars()
                    rc = self.main_proc.poll()
                    if rc is not None and rc == 0:
                        return 0
                    return 128 + self._stop_signal

                main_rc = self.main_proc.poll()
                if main_rc is not None:
                    self._log(logging.INFO, "main process exited (rc=%d); stopping sidecars", main_rc)
                    self._stop_all_sidecars()
                    if main_rc < 0:
                        return 128 + (-main_rc)
                    return int(main_rc)

                now = time.monotonic()
                for sc in self.sidecars:
                    if self._is_stopping():
                        break
                    rc = sc.proc.poll() if sc.proc is not None else 0
                    if rc is not None:
                        if sc.next_restart_at == 0.0:
                            delay = sc.schedule_restart(now)
                            self._log(
                                logging.WARNING,
                                "%s exited unexpectedly (rc=%d); restarting in %.2fs",
                                sc.name,
                                rc,
                                delay,
                            )
                        elif now >= sc.next_restart_at:
                            try:
                                pid = sc.start()
                            except Exception as exc:
                                fail_now = time.monotonic()
                                if sc.proc is not None:
                                    sc.stop(timeout=min(self.sidecar_stop_timeout, 1.0))
                                    sc.proc = None
                                sc.started_at = fail_now
                                delay = sc.schedule_restart(fail_now)
                                err_tag = (
                                    "{}(errno={})".format(type(exc).__name__, exc.errno)
                                    if isinstance(exc, OSError) and exc.errno is not None
                                    else type(exc).__name__
                                )
                                self._log(
                                    logging.WARNING,
                                    "%s restart launch failed (%s); scheduling retry in %.2fs",
                                    sc.name,
                                    err_tag,
                                    delay,
                                )
                                continue
                            sc.restart_count += 1
                            self._log(
                                logging.INFO,
                                "restarted %s (pid=%d, restarts=%d)",
                                sc.name,
                                pid,
                                sc.restart_count,
                            )
                            if sc.wait_ready(stop_check=self._is_stopping):
                                self._log(logging.INFO, "%s recovered and ready", sc.name)
                            elif not self._is_stopping():
                                self._log(
                                    logging.WARNING,
                                    "%s did not become ready after restart; terminating and scheduling retry",
                                    sc.name,
                                )
                                if sc.proc is not None and sc.proc.poll() is None:
                                    sc.stop(timeout=min(self.sidecar_stop_timeout, 2.0))
                                delay = sc.schedule_restart(time.monotonic())
                                self._log(
                                    logging.WARNING,
                                    "%s retry scheduled in %.2fs",
                                    sc.name,
                                    delay,
                                )
                    elif sc.health_check is not None and sc.health_interval > 0:
                        if (now - sc.last_health_check_at) >= sc.health_interval:
                            sc.last_health_check_at = now
                            try:
                                healthy = bool(sc.health_check())
                            except Exception:
                                healthy = False
                            if healthy:
                                sc.consecutive_health_failures = 0
                            else:
                                sc.consecutive_health_failures += 1
                                self._log(
                                    logging.WARNING,
                                    "%s loopback health probe failed (%d/%d)",
                                    sc.name,
                                    sc.consecutive_health_failures,
                                    sc.health_fail_threshold,
                                )
                                if sc.consecutive_health_failures >= sc.health_fail_threshold:
                                    self._log(
                                        logging.ERROR,
                                        "%s failed %d consecutive health probes; forcing restart",
                                        sc.name,
                                        sc.consecutive_health_failures,
                                    )
                                    sc.stop(timeout=min(self.sidecar_stop_timeout, 2.0))
                                    sc.consecutive_health_failures = 0
                                    delay = sc.schedule_restart(time.monotonic())
                                    self._log(
                                        logging.WARNING,
                                        "%s stopped after health failure; restarting in %.2fs",
                                        sc.name,
                                        delay,
                                    )

                time.sleep(self.poll_interval)
        finally:
            signal.signal(signal.SIGTERM, prev_term)
            signal.signal(signal.SIGINT, prev_int)


def build_arg_parser():
    ap = argparse.ArgumentParser(
        description="Lightweight zero-dependency container supervisor for gost, local-doh-dns.py, and orcad",
    )
    ap.add_argument("--proxy-user", default=DEFAULT_PROXY_USER, help="Unprivileged user for gost and DNS stub (default: _proxy)")
    ap.add_argument("--no-priv-drop", action="store_true", help="Do not wrap sidecars with setpriv (for non-root tests)")
    ap.add_argument("--setpriv-bin", default=DEFAULT_SETPRIV_BIN, help="Absolute path to setpriv binary (default: /usr/bin/setpriv)")
    ap.add_argument("--python-bin", default="", help="Optional explicit python3 binary for DNS stub (default: /usr/bin/python3 under root)")
    ap.add_argument("--log-file", default=DEFAULT_SUPERVISOR_LOG, help="Supervisor rotating log file (0600)")
    ap.add_argument("--log-max-bytes", type=int, default=DEFAULT_ROTATE_MAX_BYTES)
    ap.add_argument("--log-backups", type=int, default=DEFAULT_ROTATE_BACKUPS)
    ap.add_argument("--daemon-log", default=DEFAULT_DAEMON_LOG, help="Path to orcad daemon.log to cap on startup")
    ap.add_argument("--daemon-log-max-bytes", type=int, default=DEFAULT_DAEMON_LOG_MAX_BYTES)
    ap.add_argument("--daemon-log-keep-bytes", type=int, default=DEFAULT_DAEMON_LOG_KEEP_BYTES)

    # gost options
    ap.add_argument("--enable-gost", "--enable-bridge", dest="enable_gost", action="store_true", help="Supervise gost proxy bridge")
    ap.add_argument("--gost-bin", default=DEFAULT_GOST_BIN)
    ap.add_argument("--gost-config", default=DEFAULT_GOST_CONFIG)
    ap.add_argument("--gost-addr", default=DEFAULT_GOST_ADDR)
    ap.add_argument("--gost-stderr-log", default=DEFAULT_GOST_STDERR_LOG)
    ap.add_argument("--gost-ready-timeout", type=float, default=8.0)

    # local-doh-dns options
    ap.add_argument("--enable-dns", action="store_true", help="Supervise local-doh-dns.py stub")
    ap.add_argument("--dns-script", default=DEFAULT_DNS_SCRIPT)
    ap.add_argument("--dns-listen", default=DEFAULT_DNS_LISTEN)
    ap.add_argument("--dns-port", type=int, default=DEFAULT_DNS_PORT)
    ap.add_argument("--dns-proxy", default="http://127.0.0.1:18080")
    ap.add_argument("--dns-log", default=DEFAULT_DNS_LOG)
    ap.add_argument("--dns-ready-file", default=DEFAULT_DNS_READY_FILE)
    ap.add_argument("--dns-status-file", default=os.environ.get("ORCA_DNS_STATUS_FILE", DEFAULT_DNS_STATUS_FILE))
    ap.add_argument("--dns-ready-timeout", type=float, default=5.0)
    ap.add_argument("--dns-max-workers", type=int, default=0, help="Override ORCA_DNS_MAX_WORKERS when > 0")
    ap.add_argument("--resolv-conf", default=DEFAULT_RESOLV_CONF)
    ap.add_argument("--docker-resolv", default=DEFAULT_DOCKER_RESOLV)

    # embedded UsageHub options (optional single-container mode; default OFF)
    ap.add_argument("--enable-usage-hub", action="store_true", help="Supervise embedded UsageHub as unprivileged coder")
    ap.add_argument("--usage-hub-user", default=DEFAULT_USAGE_HUB_USER)
    ap.add_argument("--usage-hub-node-bin", default=DEFAULT_USAGE_HUB_NODE_BIN)
    ap.add_argument("--usage-hub-script", default=DEFAULT_USAGE_HUB_SCRIPT)
    ap.add_argument("--usage-hub-host", default=DEFAULT_USAGE_HUB_HOST)
    ap.add_argument("--usage-hub-port", type=int, default=DEFAULT_USAGE_HUB_PORT)
    ap.add_argument("--usage-hub-data-dir", default=DEFAULT_USAGE_HUB_DATA_DIR)
    ap.add_argument("--usage-hub-env-file", default="")
    ap.add_argument("--usage-hub-log", default=DEFAULT_USAGE_HUB_LOG)
    ap.add_argument("--usage-hub-ready-timeout", type=float, default=10.0)
    ap.add_argument("--usage-hub-workspace-root", default=DEFAULT_USAGE_HUB_WORKSPACE_ROOT)
    ap.add_argument("--usage-hub-session-lock-file", default=DEFAULT_USAGE_HUB_SESSION_LOCK_FILE)
    ap.add_argument("--usage-hub-claude-bin", default=DEFAULT_USAGE_HUB_CLAUDE_BIN)
    ap.add_argument("--usage-hub-proxy", default="")

    # restart, health probe & stop timings
    ap.add_argument("--restart-delay", type=float, default=0.5)
    ap.add_argument("--restart-max-delay", type=float, default=5.0)
    ap.add_argument("--health-interval", type=float, default=DEFAULT_HEALTH_INTERVAL)
    ap.add_argument("--health-fail-threshold", type=int, default=DEFAULT_HEALTH_FAIL_THRESHOLD)
    ap.add_argument("--main-stop-timeout", type=float, default=None, help="Graceful stop budget for main workload (default: 40.0s)")
    ap.add_argument("--sidecar-stop-timeout", type=float, default=DEFAULT_SIDECAR_STOP_TIMEOUT, help="Graceful stop budget per sidecar (default: 8.0s)")
    ap.add_argument("--stop-timeout", type=float, default=None, help="Backward-compatible alias for --main-stop-timeout")
    ap.add_argument("--poll-interval", type=float, default=0.15)
    ap.add_argument("main_cmd", nargs=argparse.REMAINDER, help="Main command after '--'")
    return ap


def _make_logger(log_file, max_bytes, backups):
    logger = logging.getLogger("orca_supervisor.{}".format(id(object())))
    logger.setLevel(logging.INFO)
    logger.propagate = False
    handler = None
    if log_file:
        try:
            if "\x00" in str(log_file) or ".." in str(log_file).split("/"):
                raise OSError(errno.EINVAL, "Refusing unsafe supervisor log path", log_file)
            parent = os.path.dirname(os.path.abspath(log_file))
            if parent and parent not in ("/var/log", "/tmp", "/run"):
                if not _ensure_owned_dir_nofollow(parent, 0o700):
                    raise OSError(errno.ELOOP, "Refusing unsafe supervisor log directory", parent)
            handler = _OwnedRotatingFileHandler(log_file, maxBytes=max_bytes, backupCount=backups)
            handler.setFormatter(logging.Formatter("%(asctime)s [orca-supervisor] %(levelname)s %(message)s", "%Y-%m-%dT%H:%M:%S"))
            logger.addHandler(handler)
        except OSError:
            handler = None
    return logger, handler


def main(argv=None):
    os.umask(0o077)
    harden_core_dumps(disable_dumpable=True)
    args = build_arg_parser().parse_args(argv)
    main_cmd = list(args.main_cmd or [])
    if main_cmd and main_cmd[0] == "--":
        main_cmd = main_cmd[1:]
    if not main_cmd:
        sys.stderr.write("[orca-supervisor] ERROR: missing main command after '--'\n")
        return 2

    logger, log_handler = _make_logger(args.log_file, args.log_max_bytes, args.log_backups)
    sinks = []

    try:
        # 1. Startup daemon.log truncation (>20 MiB -> tail 1 MiB, 0600, preserve owner)
        daemon_expected_uid = None
        if args.daemon_log == DEFAULT_DAEMON_LOG and os.geteuid() == 0:
            daemon_expected_uid, _ = resolve_user_ids("coder")
        if truncate_log_tail(
            args.daemon_log,
            args.daemon_log_max_bytes,
            args.daemon_log_keep_bytes,
            expected_uid=daemon_expected_uid,
        ):
            logger.info("truncated oversized daemon log %s to tail %d bytes", args.daemon_log, args.daemon_log_keep_bytes)

        use_priv_drop = (not args.no_priv_drop) and bool(args.proxy_user) and (os.geteuid() == 0)
        proxy_uid, proxy_gid = resolve_user_ids(args.proxy_user) if use_priv_drop else (None, None)
        if use_priv_drop and proxy_uid is None:
            sys.stderr.write("[orca-supervisor] ERROR: proxy user '{}' does not exist\n".format(args.proxy_user))
            return 1

        setpriv_bin = args.setpriv_bin or DEFAULT_SETPRIV_BIN
        if args.python_bin:
            dns_python_bin = args.python_bin
        elif use_priv_drop:
            dns_python_bin = DEFAULT_PYTHON_BIN
        else:
            dns_python_bin = sys.executable or DEFAULT_PYTHON_BIN
        sidecars = []

        # 2. Configure gost sidecar
        if args.enable_gost:
            gost_host, gost_port = parse_host_port(args.gost_addr, 18080)
            gost_cmd = [args.gost_bin, "-C", args.gost_config]
            if use_priv_drop:
                gost_cmd = build_setpriv_cmd(
                    gost_cmd,
                    user=args.proxy_user,
                    bind_port=gost_port,
                    setpriv_bin=setpriv_bin,
                    uid_gid=(proxy_uid, proxy_gid),
                )
            # gost-proxy.stderr is written and rotated by supervisor (root 0600 in prod)
            gost_sink = RotatingPipeSink(
                args.gost_stderr_log,
                max_bytes=args.log_max_bytes,
                backups=args.log_backups,
            )
            sinks.append(gost_sink)
            sidecars.append(
                ManagedSidecar(
                    name="gost",
                    cmd=gost_cmd,
                    env=build_sidecar_env(include_dns_vars=False),
                    pipe_sink=gost_sink,
                    ready_check=lambda h=gost_host, p=gost_port: tcp_ready(h, p, timeout=0.25),
                    ready_timeout=args.gost_ready_timeout,
                    restart_delay=args.restart_delay,
                    restart_max_delay=args.restart_max_delay,
                    health_check=lambda h=gost_host, p=gost_port: tcp_ready(h, p, timeout=1.0),
                    health_interval=args.health_interval,
                    health_fail_threshold=args.health_fail_threshold,
                    logger=logger,
                )
            )

        # 3. Configure local-doh-dns.py sidecar
        if args.enable_dns:
            backup_docker_resolv(args.resolv_conf, args.docker_resolv)
            if args.dns_ready_file:
                if "\x00" in args.dns_ready_file or ".." in args.dns_ready_file.split("/") or "." in args.dns_ready_file.split("/"):
                    msg = "refusing unsafe DNS ready file path: {}".format(args.dns_ready_file)
                    logger.error("%s", msg)
                    sys.stderr.write("[orca-supervisor] ERROR: {}\n".format(msg))
                    return 1
                ready_dir = os.path.dirname(args.dns_ready_file) if os.path.isabs(args.dns_ready_file) else ""
                if not ready_dir or not _ensure_owned_dir_nofollow(ready_dir, 0o700, proxy_uid, proxy_gid):
                    msg = "refusing unsafe/symlink DNS ready directory: {}".format(ready_dir or args.dns_ready_file)
                    logger.error("%s", msg)
                    sys.stderr.write("[orca-supervisor] ERROR: {}\n".format(msg))
                    return 1
            if args.dns_log:
                if "\x00" in args.dns_log or ".." in args.dns_log.split("/") or "." in args.dns_log.split("/"):
                    msg = "refusing unsafe DNS log file path: {}".format(args.dns_log)
                    logger.error("%s", msg)
                    sys.stderr.write("[orca-supervisor] ERROR: {}\n".format(msg))
                    return 1
                dns_log_dir = os.path.dirname(args.dns_log) if os.path.isabs(args.dns_log) else ""
                if not dns_log_dir:
                    msg = "refusing relative DNS log file path: {}".format(args.dns_log)
                    logger.error("%s", msg)
                    sys.stderr.write("[orca-supervisor] ERROR: {}\n".format(msg))
                    return 1
                if dns_log_dir == "/var/log":
                    fd = _open_dir_nofollow(dns_log_dir)
                    if fd < 0:
                        msg = "refusing unsafe/symlink DNS log directory: {}".format(dns_log_dir)
                        logger.error("%s", msg)
                        sys.stderr.write("[orca-supervisor] ERROR: {}\n".format(msg))
                        return 1
                    os.close(fd)
                elif not _ensure_owned_dir_nofollow(dns_log_dir, 0o700, proxy_uid, proxy_gid):
                    msg = "refusing unsafe/symlink DNS log directory: {}".format(dns_log_dir)
                    logger.error("%s", msg)
                    sys.stderr.write("[orca-supervisor] ERROR: {}\n".format(msg))
                    return 1

            dns_cmd = [
                dns_python_bin,
                "-I",
                args.dns_script,
                "--listen", args.dns_listen,
                "--port", str(args.dns_port),
                "--proxy", args.dns_proxy,
                "--docker-resolv", args.docker_resolv,
                "--log-file", args.dns_log,
                "--log-max-bytes", str(args.log_max_bytes),
                "--log-backups", str(args.log_backups),
            ]
            if args.dns_ready_file:
                dns_cmd.extend(["--ready-file", args.dns_ready_file])
            if args.dns_status_file:
                if "\x00" in args.dns_status_file or ".." in args.dns_status_file.split("/") or "." in args.dns_status_file.split("/"):
                    msg = "refusing unsafe DNS status file path: {}".format(args.dns_status_file)
                    logger.error("%s", msg)
                    sys.stderr.write("[orca-supervisor] ERROR: {}\n".format(msg))
                    return 1
                status_dir = os.path.dirname(args.dns_status_file) if os.path.isabs(args.dns_status_file) else ""
                if not status_dir:
                    msg = "refusing relative DNS status file path: {}".format(args.dns_status_file)
                    logger.error("%s", msg)
                    sys.stderr.write("[orca-supervisor] ERROR: {}\n".format(msg))
                    return 1
                if use_priv_drop or args.dns_status_file != DEFAULT_DNS_STATUS_FILE:
                    if status_dir in ("/var/log", "/tmp", "/run"):
                        fd = _open_dir_nofollow(status_dir)
                        if fd < 0:
                            msg = "refusing unsafe/symlink DNS status directory: {}".format(status_dir)
                            logger.error("%s", msg)
                            sys.stderr.write("[orca-supervisor] ERROR: {}\n".format(msg))
                            return 1
                        os.close(fd)
                    elif not _ensure_owned_dir_nofollow(status_dir, 0o755, proxy_uid, proxy_gid):
                        msg = "refusing unsafe/symlink DNS status directory: {}".format(status_dir)
                        logger.error("%s", msg)
                        sys.stderr.write("[orca-supervisor] ERROR: {}\n".format(msg))
                        return 1
                dns_cmd.extend(["--status-file", args.dns_status_file])
            if args.dns_max_workers > 0:
                dns_cmd.extend(["--max-workers", str(args.dns_max_workers)])
            if use_priv_drop:
                dns_cmd = build_setpriv_cmd(
                    dns_cmd,
                    user=args.proxy_user,
                    bind_port=args.dns_port,
                    setpriv_bin=setpriv_bin,
                    uid_gid=(proxy_uid, proxy_gid),
                )

            def _pre_dns(rf=args.dns_ready_file, sf=args.dns_status_file):
                if rf:
                    _unlink_regular_nofollow(rf)
                if sf:
                    _unlink_regular_nofollow(sf)

            def _dns_ready(rf=args.dns_ready_file, h=args.dns_listen, p=args.dns_port):
                if rf and not os.path.isfile(rf):
                    return False
                return tcp_ready(h, p, timeout=0.25)

            def _on_dns_ready(rc=args.resolv_conf, h=args.dns_listen, dr=args.docker_resolv):
                return bool(switch_resolv_to_local(rc, listen_host=h, docker_resolv=dr))

            sidecars.append(
                ManagedSidecar(
                    name="local-doh-dns",
                    cmd=dns_cmd,
                    env=build_sidecar_env(include_dns_vars=True),
                    pipe_sink=None,
                    ready_check=_dns_ready,
                    ready_timeout=args.dns_ready_timeout,
                    pre_start=_pre_dns,
                    on_ready=_on_dns_ready,
                    restart_delay=args.restart_delay,
                    restart_max_delay=args.restart_max_delay,
                    health_check=lambda h=args.dns_listen, p=args.dns_port: dns_loopback_probe(h, p, timeout=1.0),
                    health_interval=args.health_interval,
                    health_fail_threshold=args.health_fail_threshold,
                    logger=logger,
                )
            )

        # 4. Optional embedded UsageHub sidecar (single-container mode; default OFF)
        main_env = None
        if args.enable_usage_hub:
            hub_uid, hub_gid = resolve_user_ids(args.usage_hub_user) if use_priv_drop else (None, None)
            if use_priv_drop and hub_uid is None:
                sys.stderr.write("[orca-supervisor] ERROR: usage-hub user '{}' does not exist\n".format(args.usage_hub_user))
                return 1
            hub_env_file_vars = {}
            if args.usage_hub_env_file:
                try:
                    hub_env_file_vars = read_env_file_nofollow(
                        args.usage_hub_env_file,
                        require_root_0600=use_priv_drop,
                    )
                except OSError as exc:
                    msg = "refusing invalid usage-hub env file {}: {}".format(args.usage_hub_env_file, exc)
                    logger.error("%s", msg)
                    sys.stderr.write("[orca-supervisor] ERROR: {}\n".format(msg))
                    return 1
            hub_proxy = str(args.usage_hub_proxy or "").strip()
            if not hub_proxy and args.enable_gost:
                gh, gp = parse_host_port(args.gost_addr, 18080)
                hub_proxy = "http://{}:{}".format(gh, gp)
            hub_env = build_usage_hub_env(
                base_env=os.environ,
                env_file_vars=hub_env_file_vars,
                host=args.usage_hub_host,
                port=args.usage_hub_port,
                data_dir=args.usage_hub_data_dir,
                workspace_root=args.usage_hub_workspace_root,
                session_lock_file=args.usage_hub_session_lock_file,
                claude_bin=args.usage_hub_claude_bin,
                proxy_url=hub_proxy,
            )
            hub_cmd = [args.usage_hub_node_bin, args.usage_hub_script]
            if use_priv_drop:
                hub_cmd = build_setpriv_cmd(
                    hub_cmd,
                    user=args.usage_hub_user,
                    bind_port=args.usage_hub_port,
                    setpriv_bin=setpriv_bin,
                    uid_gid=(hub_uid, hub_gid),
                )
            hub_log_dir = os.path.dirname(os.path.abspath(args.usage_hub_log))
            if hub_log_dir and hub_log_dir not in ("/var/log", "/tmp", "/run"):
                if not _ensure_owned_dir_nofollow(hub_log_dir, 0o700):
                    msg = "refusing unsafe/symlink usage-hub log directory: {}".format(hub_log_dir)
                    logger.error("%s", msg)
                    sys.stderr.write("[orca-supervisor] ERROR: {}\n".format(msg))
                    return 1
            hub_sink = RotatingPipeSink(
                args.usage_hub_log,
                max_bytes=args.log_max_bytes,
                backups=args.log_backups,
            )
            sinks.append(hub_sink)
            sidecars.append(
                ManagedSidecar(
                    name="usage-hub",
                    cmd=hub_cmd,
                    env=hub_env,
                    pipe_sink=hub_sink,
                    ready_check=lambda p=args.usage_hub_port: tcp_ready("127.0.0.1", p, timeout=0.5),
                    ready_timeout=args.usage_hub_ready_timeout,
                    restart_delay=args.restart_delay,
                    restart_max_delay=args.restart_max_delay,
                    health_check=lambda p=args.usage_hub_port: tcp_ready("127.0.0.1", p, timeout=1.0),
                    health_interval=args.health_interval,
                    health_fail_threshold=args.health_fail_threshold,
                    logger=logger,
                )
            )
            # Keep UsageHub tokens out of the main orcad process environment
            main_env = {k: v for k, v in os.environ.items() if k not in USAGE_HUB_SECRET_ENV_KEYS}

        sup = OrcaSupervisor(
            sidecars=sidecars,
            main_cmd=main_cmd,
            logger=logger,
            stop_timeout=args.stop_timeout,
            main_stop_timeout=args.main_stop_timeout,
            sidecar_stop_timeout=args.sidecar_stop_timeout,
            poll_interval=args.poll_interval,
            main_env=main_env,
        )
        return sup.run()
    finally:
        for sink in sinks:
            sink.close()
        if log_handler is not None:
            try:
                logger.removeHandler(log_handler)
                log_handler.close()
            except Exception:
                pass


if __name__ == "__main__":
    sys.exit(main())
