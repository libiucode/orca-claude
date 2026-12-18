#!/usr/bin/env python3
"""
orca-supervisor.py — Zero-dependency lightweight container process supervisor (Python 3.8+ stdlib).

Manages the container runtime stack after entrypoint.sh finishes one-time setup:
  1. Truncates oversized daemon logs (>20 MiB -> tail 1 MiB, preserving owner & 0600).
  2. Launches `gost` as dedicated unprivileged user `_proxy` with capabilities dropped via
     `setpriv`, capturing its stderr into a rotating 0600 log (5 MiB x 2), and waits until
     127.0.0.1:18080 accepts connections.
  3. Launches `local-doh-dns.py` as `_proxy` with capabilities dropped (keeping only minimal
     `net_bind_service` when kernel `ip_unprivileged_port_start > port`), waits for readiness,
     and switches `/etc/resolv.conf` in-place to `127.0.0.1` (preserving `/etc/resolv.conf.docker`).
  4. Launches the main workload (`orcad` / `orca-ide` as `coder`) and supervises sidecars:
     - Auto-restarts crashed `gost` or `local-doh-dns.py` within 0.5-1.0s (with bounded backoff).
     - Propagates main process exit code after stopping sidecars cleanly.
     - Handles SIGTERM/SIGINT gracefully with ordered shutdown.
"""

import argparse
import logging
import logging.handlers
import os
import pwd
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import threading
import time


DEFAULT_PROXY_USER = "_proxy"
DEFAULT_GOST_BIN = "/usr/local/bin/gost"
DEFAULT_GOST_CONFIG = "/etc/gost/gost.yaml"
DEFAULT_GOST_ADDR = "127.0.0.1:18080"
DEFAULT_GOST_STDERR_LOG = "/var/log/gost-proxy.stderr"
DEFAULT_DNS_SCRIPT = "/usr/local/bin/local-doh-dns.py"
DEFAULT_DNS_LISTEN = "127.0.0.1"
DEFAULT_DNS_PORT = 53
DEFAULT_DNS_LOG = "/var/log/local-doh-dns.log"
DEFAULT_DNS_READY_FILE = "/run/orca-proxy/local-doh-dns.ready"
DEFAULT_RESOLV_CONF = "/etc/resolv.conf"
DEFAULT_DOCKER_RESOLV = "/etc/resolv.conf.docker"
DEFAULT_SUPERVISOR_LOG = "/var/log/orca-supervisor.log"
DEFAULT_DAEMON_LOG = "/home/coder/.orca-data/logs/daemon.log"
DEFAULT_DAEMON_LOG_MAX_BYTES = 20 * 1024 * 1024
DEFAULT_DAEMON_LOG_KEEP_BYTES = 1 * 1024 * 1024
DEFAULT_ROTATE_MAX_BYTES = 5 * 1024 * 1024
DEFAULT_ROTATE_BACKUPS = 2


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
    setpriv_bin="setpriv",
    uid_gid=None,
):
    """
    Wrap `cmd` with `setpriv` dropping privileges to `user` and clearing all capabilities.
    Only retains minimal `net_bind_service` if `bind_port` is below kernel `ip_unprivileged_port_start`.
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
            setpriv_bin,
            "--reuid={}".format(reuid),
            "--regid={}".format(regid),
            "--clear-groups",
        ]
        + cap_flags
        + ["--no-new-privs", "--"]
        + list(cmd)
    )


class _OwnedRotatingFileHandler(logging.handlers.RotatingFileHandler):
    """RotatingFileHandler that enforces 0600 permissions and optional uid/gid ownership."""

    def __init__(self, filename, maxBytes=DEFAULT_ROTATE_MAX_BYTES, backupCount=DEFAULT_ROTATE_BACKUPS, owner_uid=None, owner_gid=None):
        self._owner_uid = owner_uid
        self._owner_gid = owner_gid
        super().__init__(filename, mode="a", maxBytes=max(1024, int(maxBytes)), backupCount=max(0, int(backupCount)), encoding="utf-8")

    def _apply_perms(self, path):
        try:
            os.chmod(path, 0o600)
        except OSError:
            pass
        if self._owner_uid is not None or self._owner_gid is not None:
            try:
                os.chown(
                    path,
                    -1 if self._owner_uid is None else self._owner_uid,
                    -1 if self._owner_gid is None else self._owner_gid,
                )
            except OSError:
                pass

    def _open(self):
        flags = os.O_CREAT | os.O_WRONLY | os.O_APPEND
        if hasattr(os, "O_CLOEXEC"):
            flags |= os.O_CLOEXEC
        fd = os.open(self.baseFilename, flags, 0o600)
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

    def doRollover(self):
        super().doRollover()
        self._apply_perms(self.baseFilename)
        for i in range(1, self.backupCount + 1):
            p = self.rotation_filename("{}.{}".format(self.baseFilename, i))
            if os.path.exists(p):
                self._apply_perms(p)


class RotatingPipeSink:
    """Thread-safe rotating byte-bounded sink for capturing child stdout/stderr pipes."""

    def __init__(self, path, max_bytes=DEFAULT_ROTATE_MAX_BYTES, backups=DEFAULT_ROTATE_BACKUPS, owner_uid=None, owner_gid=None):
        self.path = path
        self._lock = threading.Lock()
        self._handler = _OwnedRotatingFileHandler(
            path,
            maxBytes=max_bytes,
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


def truncate_log_tail(path, max_bytes=DEFAULT_DAEMON_LOG_MAX_BYTES, keep_bytes=DEFAULT_DAEMON_LOG_KEEP_BYTES):
    """
    If `path` is a regular non-symlink file larger than `max_bytes`, atomically replace it
    with only its trailing `keep_bytes`, preserving uid/gid ownership and enforcing 0600 mode.
    Returns True if truncated, False otherwise.
    """
    if not path:
        return False
    try:
        st = os.lstat(path)
    except OSError:
        return False
    if not os.path.isfile(path) or os.path.islink(path):
        return False
    if st.st_size <= max_bytes:
        try:
            os.chmod(path, 0o600)
        except OSError:
            pass
        return False

    keep = max(1, min(int(keep_bytes), st.st_size))
    parent = os.path.dirname(os.path.abspath(path))
    fd, tmp_path = tempfile.mkstemp(prefix=".trunc.", suffix=".tmp", dir=parent)
    try:
        os.fchmod(fd, 0o600)
        try:
            os.fchown(fd, st.st_uid, st.st_gid)
        except OSError:
            pass
        with open(path, "rb") as src:
            src.seek(-keep, os.SEEK_END)
            tail = src.read(keep)
        with os.fdopen(fd, "wb") as dst:
            fd = -1
            dst.write(tail)
            dst.flush()
            os.fsync(dst.fileno())
        os.replace(tmp_path, path)
        tmp_path = None
        return True
    finally:
        if fd >= 0:
            try:
                os.close(fd)
            except OSError:
                pass
        if tmp_path:
            try:
                os.unlink(tmp_path)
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
    """Minimal clean environment for `_proxy` sidecars (never leaks proxy env loops)."""
    src = base_env if base_env is not None else os.environ
    keep_keys = {"PATH", "TZ", "LANG", "LC_ALL"}
    out = {k: v for k, v in src.items() if k in keep_keys}
    if include_dns_vars:
        for k, v in src.items():
            if k.startswith("ORCA_DNS_") or k.startswith("LOCAL_DOH_"):
                out[k] = v
    return out


class ManagedSidecar:
    """Supervises one background helper process with crash detection and bounded backoff."""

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
    ):
        self.name = name
        self.cmd = list(cmd)
        self.env = env
        self.pipe_sink = pipe_sink
        self.ready_check = ready_check
        self.ready_timeout = float(ready_timeout)
        self.pre_start = pre_start
        self.on_ready = on_ready
        self.restart_delay = float(restart_delay)
        self.restart_max_delay = float(restart_max_delay)
        self.healthy_reset_sec = float(healthy_reset_sec)

        self.proc = None
        self.started_at = 0.0
        self.next_restart_at = 0.0
        self.consecutive_fast_crashes = 0
        self.restart_count = 0
        self._reader_thread = None

    def _drain_pipe(self, pipe):
        try:
            for line in iter(pipe.readline, ""):
                if not line:
                    break
                if self.pipe_sink is not None:
                    self.pipe_sink.write_line(line)
        except Exception:
            pass
        finally:
            try:
                pipe.close()
            except Exception:
                pass

    def start(self):
        if self.pre_start is not None:
            self.pre_start()
        stdout_target = subprocess.PIPE if self.pipe_sink is not None else subprocess.DEVNULL
        stderr_target = subprocess.STDOUT if self.pipe_sink is not None else subprocess.DEVNULL
        self.proc = subprocess.Popen(
            self.cmd,
            stdin=subprocess.DEVNULL,
            stdout=stdout_target,
            stderr=stderr_target,
            env=self.env,
            text=True if self.pipe_sink is not None else False,
            bufsize=1 if self.pipe_sink is not None else -1,
            close_fds=True,
        )
        self.started_at = time.monotonic()
        self.next_restart_at = 0.0
        if self.pipe_sink is not None and self.proc.stdout is not None:
            t = threading.Thread(
                target=self._drain_pipe,
                args=(self.proc.stdout,),
                name="pipe-{}".format(self.name),
                daemon=True,
            )
            t.start()
            self._reader_thread = t
        return self.proc.pid

    def wait_ready(self):
        if self.ready_check is None:
            return self.proc is not None and self.proc.poll() is None
        deadline = time.monotonic() + self.ready_timeout
        while time.monotonic() < deadline:
            if self.proc is None or self.proc.poll() is not None:
                return False
            if self.ready_check():
                if self.on_ready is not None:
                    self.on_ready()
                return True
            time.sleep(0.08)
        return False

    def schedule_restart(self, now):
        lived = max(0.0, now - self.started_at)
        if lived >= self.healthy_reset_sec:
            self.consecutive_fast_crashes = 0
        delay = min(self.restart_max_delay, self.restart_delay * (2 ** self.consecutive_fast_crashes))
        self.consecutive_fast_crashes += 1
        self.next_restart_at = now + delay
        return delay

    def stop(self, timeout=5.0):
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

    def __init__(self, sidecars, main_cmd, logger, stop_timeout=5.0, poll_interval=0.15):
        self.sidecars = list(sidecars)
        self.main_cmd = list(main_cmd)
        self.logger = logger
        self.stop_timeout = float(stop_timeout)
        self.poll_interval = float(poll_interval)
        self.main_proc = None
        self._stop_signal = None

    def _log(self, level, msg, *args):
        if self.logger is not None:
            self.logger.log(level, msg, *args)
        formatted = (msg % args) if args else msg
        try:
            sys.stderr.write("[orca-supervisor] {}\n".format(formatted))
            sys.stderr.flush()
        except OSError:
            pass

    def _stop_main(self):
        proc = self.main_proc
        if proc is None or proc.poll() is not None:
            return
        try:
            proc.terminate()
        except OSError:
            return
        deadline = time.monotonic() + self.stop_timeout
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
            sc.stop(timeout=self.stop_timeout)

    def run(self):
        def _on_signal(signum, _frame):
            self._stop_signal = int(signum)

        prev_term = signal.signal(signal.SIGTERM, _on_signal)
        prev_int = signal.signal(signal.SIGINT, _on_signal)

        try:
            # 1. Ordered sidecar startup + readiness verification
            for sc in self.sidecars:
                pid = sc.start()
                self._log(logging.INFO, "started %s (pid=%d)", sc.name, pid)
                if not sc.wait_ready():
                    rc = sc.proc.poll() if sc.proc is not None else None
                    self._log(logging.ERROR, "%s failed readiness check (rc=%s); aborting fail-closed", sc.name, rc)
                    self._stop_all_sidecars()
                    return 1
                self._log(logging.INFO, "%s is ready", sc.name)

            # 2. Launch main workload
            self.main_proc = subprocess.Popen(self.main_cmd, close_fds=True)
            self._log(logging.INFO, "started main process (pid=%d)", self.main_proc.pid)

            # 3. Supervise loop
            while True:
                if self._stop_signal is not None:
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
                            pid = sc.start()
                            sc.restart_count += 1
                            self._log(
                                logging.INFO,
                                "restarted %s (pid=%d, restarts=%d)",
                                sc.name,
                                pid,
                                sc.restart_count,
                            )
                            if sc.wait_ready():
                                self._log(logging.INFO, "%s recovered and ready", sc.name)
                            else:
                                self._log(logging.WARNING, "%s did not become ready after restart", sc.name)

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
    ap.add_argument("--dns-status-file", default=os.environ.get("ORCA_DNS_STATUS_FILE", ""))
    ap.add_argument("--dns-ready-timeout", type=float, default=5.0)
    ap.add_argument("--dns-max-workers", type=int, default=0, help="Override ORCA_DNS_MAX_WORKERS when > 0")
    ap.add_argument("--resolv-conf", default=DEFAULT_RESOLV_CONF)
    ap.add_argument("--docker-resolv", default=DEFAULT_DOCKER_RESOLV)

    # restart & stop timings
    ap.add_argument("--restart-delay", type=float, default=0.5)
    ap.add_argument("--restart-max-delay", type=float, default=5.0)
    ap.add_argument("--stop-timeout", type=float, default=5.0)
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
            parent = os.path.dirname(os.path.abspath(log_file))
            if parent:
                os.makedirs(parent, exist_ok=True)
            handler = _OwnedRotatingFileHandler(log_file, maxBytes=max_bytes, backupCount=backups)
            handler.setFormatter(logging.Formatter("%(asctime)s [orca-supervisor] %(levelname)s %(message)s", "%Y-%m-%dT%H:%M:%S"))
            logger.addHandler(handler)
        except OSError:
            handler = None
    return logger, handler


def main(argv=None):
    os.umask(0o077)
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
        if truncate_log_tail(args.daemon_log, args.daemon_log_max_bytes, args.daemon_log_keep_bytes):
            logger.info("truncated oversized daemon log %s to tail %d bytes", args.daemon_log, args.daemon_log_keep_bytes)

        use_priv_drop = (not args.no_priv_drop) and bool(args.proxy_user) and (os.geteuid() == 0)
        proxy_uid, proxy_gid = resolve_user_ids(args.proxy_user) if use_priv_drop else (None, None)
        if use_priv_drop and proxy_uid is None:
            sys.stderr.write("[orca-supervisor] ERROR: proxy user '{}' does not exist\n".format(args.proxy_user))
            return 1

        setpriv_bin = shutil.which("setpriv") or "/usr/bin/setpriv"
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
            gost_sink = RotatingPipeSink(
                args.gost_stderr_log,
                max_bytes=args.log_max_bytes,
                backups=args.log_backups,
                owner_uid=proxy_uid,
                owner_gid=proxy_gid,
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
                )
            )

        # 3. Configure local-doh-dns.py sidecar
        if args.enable_dns:
            backup_docker_resolv(args.resolv_conf, args.docker_resolv)
            if args.dns_ready_file:
                ready_dir = os.path.dirname(os.path.abspath(args.dns_ready_file))
                if ready_dir:
                    os.makedirs(ready_dir, mode=0o700, exist_ok=True)
                    if proxy_uid is not None:
                        try:
                            os.chown(ready_dir, proxy_uid, proxy_gid)
                            os.chmod(ready_dir, 0o700)
                        except OSError:
                            pass

            dns_cmd = [
                sys.executable or "python3",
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

            def _pre_dns(rf=args.dns_ready_file):
                if rf:
                    try:
                        os.unlink(rf)
                    except OSError:
                        pass

            def _dns_ready(rf=args.dns_ready_file, h=args.dns_listen, p=args.dns_port):
                if rf and not os.path.isfile(rf):
                    return False
                return tcp_ready(h, p, timeout=0.25)

            def _on_dns_ready(rc=args.resolv_conf, h=args.dns_listen, dr=args.docker_resolv):
                switch_resolv_to_local(rc, listen_host=h, docker_resolv=dr)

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
                )
            )

        sup = OrcaSupervisor(
            sidecars=sidecars,
            main_cmd=main_cmd,
            logger=logger,
            stop_timeout=args.stop_timeout,
            poll_interval=args.poll_interval,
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
