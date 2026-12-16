"""Shared host-side probe core for fleet-status.sh / fleet-pick.sh / fleet-repos.sh.

Runs on the US host (root, Python >= 3.8, stdlib only).

Strategy
  * 1x `docker ps` + 1x batched `docker inspect`; everything else is read straight
    from the host's /proc, cgroupfs and /proc/<container-init-pid>/root.
  * The fast path may only assert what it can prove. Anything unexpected raises
    `Uncertain` and that one container falls back to the original in-container
    `docker exec` probe (all containers in parallel), so answers never get looser.
  * Locks, processes, cooldown/quota, proxy port, container state and the
    kill-switch are read live on every call and are NEVER cached. The only cached
    value is a positive result of the slow `claude auth status` fallback.
"""
import fcntl
import json
import os
import pathlib
import re
import stat
import subprocess
import sys
import tempfile
import threading
import time

FLEET_ROOT = pathlib.Path(os.environ.get("FLEET_ROOT") or "/opt/orca-fleet")
INSTANCE_PREFIX = (os.environ.get("INSTANCE_PREFIX") or "orca").strip() or "orca"
PROC = os.environ.get("FLEET_PROC") or "/proc"
CGROUP = os.environ.get("FLEET_CGROUP") or "/sys/fs/cgroup"
STATE_DIR = FLEET_ROOT / "state"
AUTH_CACHE = STATE_DIR / "auth-probe-cache.json"
RTT_CACHE = STATE_DIR / "egress_rtt.json"
RTT_BASE_MS = 150.0
RTT_CAP = 40.0
# V2.1: Egress topology is static, so samples stay meaningful for hours.
# Longer TTL = 4x fewer unauthenticated HEAD probes per egress IP, and pick
# never blocks on a probe (stale-while-revalidate async refresh).
RTT_STALE_SEC = 6 * 3600
RTT_DEFAULT_TTL_SEC = 3600
RTT_FAIL_BACKOFF_SEC = 180
RTT_SPAWN_DEBOUNCE_SEC = 60
# Mode-aware routing weights:
#   interactive: short turns are RTT-bound -> fast nodes win unless 5H is ~47%+ higher
#   batch: multi-minute jobs are quota-bound -> RTT barely matters, 7D balanced 2x harder
PICK_MODES = {
    "interactive": {"rtt_k": 2.0, "rtt_cap": 60.0, "fh_w": 0.8, "sd_w": 0.3},
    "batch": {"rtt_k": 0.3, "rtt_cap": 15.0, "fh_w": 0.8, "sd_w": 0.6},
}
UI_ACTIVE_SEC = int(os.environ.get("FLEET_UI_ACTIVE_SEC", "60"))
WORKER_ACTIVE_SEC = int(os.environ.get("FLEET_WORKER_ACTIVE_SEC", "180"))
REPO_QUIET_SEC = int(os.environ.get("FLEET_REPO_QUIET_SEC", "120"))

PROXY_PORT_HEX = "46A0"  # 18080
CPU_SAMPLE_SEC = 0.1
MAX_JSON_BYTES = 64 * 1024 * 1024
GIT_PARALLEL = 8

# Verbatim in-container probe of the original fleet-status.sh (fallback / --deep).
PROBE_SCRIPT = r"""
TZ_VAL=$(cat /etc/timezone 2>/dev/null || echo "$TZ")
PROXY_OK=0
(echo -n >/dev/tcp/127.0.0.1/18080) >/dev/null 2>&1 && PROXY_OK=1
PRINT_CLAUDE=$(ps -eo comm=,args= | awk '($1=="claude" || $2 ~ /(^|\/)claude$/) && ($0 ~ /(^|[[:space:]])(-p|--print)([[:space:]]|$)/) {c++} END{print c+0}')
WORKER_CLAUDE=$(ps -eo comm=,args= | awk '($1 ~ /^orca-provider-e/ || $0 ~ /orca-provider-exec/) || (($1=="claude" || $2 ~ /(^|\/)claude$/) && ($0 ~ /--input-format/)) {c++} END{print c+0}')
TUI_CLAUDE=$(ps -eo comm=,args= | awk '($1=="claude" || $2 ~ /(^|\/)claude$/) && ($0 !~ /(^|[[:space:]])(-p|--print)([[:space:]]|$)/) && ($0 !~ /--input-format/) {c++} END{print c+0}')
LAST_JSONL_AGE=999999
if [ "$TUI_CLAUDE" -gt 0 ] || [ "$WORKER_CLAUDE" -gt 0 ]; then
  NEWEST_TS=$(find /home/coder/.claude/projects -name "*.jsonl" -printf "%T@\n" 2>/dev/null | sort -rn | head -n 1 | cut -d. -f1)
  if [ -n "$NEWEST_TS" ]; then
    NOW_TS=$(date +%s)
    LAST_JSONL_AGE=$((NOW_TS - NEWEST_TS))
  fi
fi
REPOS=$(find /home/coder/workspaces -mindepth 1 -maxdepth 2 -name .git -type d 2>/dev/null | sed 's|/.git$||; s|^/home/coder/workspaces/||' | sort | tr '\n' ',' | sed 's/,$//')
AUTH_JSON=$(claude auth status --json 2>/dev/null || echo "{}")
printf "TZ=%s\nPROXY_OK=%s\nPRINT_CLAUDE=%s\nWORKER_CLAUDE=%s\nTUI_CLAUDE=%s\nLAST_JSONL_AGE=%s\nREPOS=%s\nAUTH_JSON=%s\n" \
  "$TZ_VAL" "$PROXY_OK" "$PRINT_CLAUDE" "$WORKER_CLAUDE" "$TUI_CLAUDE" "$LAST_JSONL_AGE" "$REPOS" "$(echo "$AUTH_JSON" | tr -d "\n")"
"""

EGRESS_CMD = ("curl -4 -fsSL --no-keepalive --max-time 10 "
              "\"http://ip-api.com/json/?fields=status,query,country,city,isp,as,proxy,hosting\"")

# Only variable NAMES are emitted: Config.Env also holds proxy credentials.
INSPECT_FMT = ("{{.Name}}|{{.Id}}|{{.State.Pid}}|"
               "{{range .Config.Env}}{{index (split . \"=\") 0}},{{end}}")


class Uncertain(Exception):
    """The host-side fast path cannot prove the answer; use docker exec."""


def run(cmd, timeout=12):
    # Blank EGRESS_PROXY_URL on every docker exec so Config.Env proxy creds never reach exec children.
    if list(cmd[:2]) == ["docker", "exec"] and "EGRESS_PROXY_URL=" not in cmd:
        cmd = list(cmd[:2]) + ["-e", "EGRESS_PROXY_URL="] + list(cmd[2:])
    try:
        p = subprocess.run(cmd, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                           stderr=subprocess.PIPE, text=True, timeout=timeout)
        return p.returncode, p.stdout.strip(), p.stderr.strip()
    except Exception as e:
        return 1, "", str(e)


def parallel(fn, items, limit=None):
    """[fn(x) for x in items] on threads; an exception is re-raised to the caller."""
    items = list(items)
    out = [None] * len(items)
    errs = []
    todo = iter(list(enumerate(items)))
    mutex = threading.Lock()

    def worker():
        while True:
            with mutex:
                nxt = next(todo, None)
            if nxt is None:
                return
            try:
                out[nxt[0]] = fn(nxt[1])
            except BaseException as e:
                errs.append(e)

    threads = [threading.Thread(target=worker) for _ in range(min(limit or len(items), len(items)))]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    if errs:
        raise errs[0]
    return out


def background(fn):
    box = {}

    def target():
        box["v"] = fn()

    t = threading.Thread(target=target)
    t.start()

    def wait():
        t.join()
        return box["v"]
    return wait


def load_state(name):
    path = STATE_DIR / name
    try:
        data = json.loads(path.read_text() or "{}") if path.exists() else {}
    except Exception:
        return {}
    return data


# ---------------------------------------------------------------- state files

def check_lock_active(inst):
    """Live flock probe. LOCK_SH still conflicts with fleet-run's LOCK_EX, but two
    concurrent status calls no longer report each other as busy(lock)."""
    path = STATE_DIR / "locks" / (inst + ".lock")
    if not path.exists():
        return False, ""
    try:
        fd = os.open(str(path), os.O_RDWR)
    except Exception:
        return False, ""
    try:
        try:
            fcntl.flock(fd, fcntl.LOCK_SH | fcntl.LOCK_NB)
            fcntl.flock(fd, fcntl.LOCK_UN)
            return False, ""
        except BlockingIOError:
            try:
                meta = path.read_text().strip()
            except Exception:
                meta = "locked"
            return True, meta
    finally:
        os.close(fd)


def normalize_quota(q_raw, now):
    if not isinstance(q_raw, dict):
        q_raw = {}
    fh_reset = int(q_raw.get("five_hour_resets_at") or 0)
    sd_reset = int(q_raw.get("seven_day_resets_at") or 0)
    fh_pct = q_raw.get("five_hour_pct")
    fh_status = q_raw.get("five_hour_status") or ""
    if fh_reset and fh_reset <= now:
        fh_pct = 0.0
        fh_status = "allowed"
    sd_pct = q_raw.get("seven_day_pct")
    sd_status = q_raw.get("seven_day_status") or ""
    if sd_reset and sd_reset <= now:
        sd_pct = 0.0
        sd_status = "allowed"
    return {
        "five_hour_pct": fh_pct,
        "five_hour_resets_at": fh_reset,
        "five_hour_status": fh_status,
        "seven_day_pct": sd_pct,
        "seven_day_resets_at": sd_reset,
        "seven_day_status": sd_status,
        "last_used_at": int(q_raw.get("last_used_at") or 0),
        "updated_at": int(q_raw.get("updated_at") or 0),
    }


# ------------------------------------------------- container filesystem access
# The container user controls these paths and we are host root, so every path
# component is opened with O_NOFOLLOW: a symlink can never lead us to host files.

def open_beneath(rootfd, path, flags):
    """Return an fd, None if a component does not exist, or raise Uncertain."""
    parts = path.strip("/").split("/")
    cur = os.dup(rootfd)
    try:
        for i, part in enumerate(parts):
            fl = flags if i == len(parts) - 1 else os.O_RDONLY | os.O_DIRECTORY
            nxt = os.open(part, fl | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC, dir_fd=cur)
            os.close(cur)
            cur = nxt
        fd, cur = cur, -1
        return fd
    except FileNotFoundError:
        return None
    except OSError as e:
        raise Uncertain("{}: {}".format(path, e))
    finally:
        if cur >= 0:
            os.close(cur)


def read_beneath(rootfd, path):
    """(text, identity) or (None, None) if missing."""
    fd = open_beneath(rootfd, path, os.O_RDONLY)
    if fd is None:
        return None, None
    with os.fdopen(fd, "rb") as f:
        st = os.fstat(f.fileno())
        if not stat.S_ISREG(st.st_mode) or st.st_size > MAX_JSON_BYTES:
            raise Uncertain(path + ": not a plain small file")
        return f.read(MAX_JSON_BYTES).decode("utf-8", "replace"), [st.st_ino, st.st_size, st.st_mtime_ns]


def json_beneath(rootfd, path):
    text, ident = read_beneath(rootfd, path)
    if text is None:
        return None, None
    try:
        data = json.loads(text)
    except ValueError:
        raise Uncertain(path + ": invalid JSON")
    if not isinstance(data, dict):
        raise Uncertain(path + ": not an object")
    return data, ident


def subdirs(fd):
    with os.scandir(fd) as it:
        return [e.name for e in it if e.is_dir(follow_symlinks=False)]


def _collation_key():
    """Match `sort` inside the container (LC_ALL=en_US.UTF-8)."""
    import locale
    try:
        locale.setlocale(locale.LC_COLLATE, "en_US.UTF-8")
        return lambda s: (locale.strxfrm(s), s)
    except (locale.Error, ValueError):
        # Approximation of glibc's en_US rules: punctuation only breaks ties.
        def key(s):
            word = [c for c in s if c.isalnum()]
            return ([c.lower() for c in word], [c.isupper() for c in word],
                    [c if not c.isalnum() else "\U0010ffff" for c in s])
        return key


def list_repos(rootfd):
    base = "/home/coder/workspaces"
    fd = open_beneath(rootfd, base, os.O_RDONLY | os.O_DIRECTORY)
    if fd is None:
        return []
    found = []
    try:
        for name in subdirs(fd):
            if name == ".git":
                found.append(base)  # same label the original sed pipeline prints
            else:
                try:
                    st = os.stat(name + "/.git", dir_fd=fd, follow_symlinks=False)
                except OSError:
                    continue
                if stat.S_ISDIR(st.st_mode):
                    found.append(os.fsencode(name).decode("utf-8", "replace"))
    except OSError as e:
        raise Uncertain("workspaces: {}".format(e))
    finally:
        os.close(fd)
    if len(found) > 1:
        found.sort(key=_collation_key())
    return [r for r in ",".join(found).split(",") if r]


def newest_jsonl_age(rootfd):
    top = open_beneath(rootfd, "/home/coder/.claude/projects", os.O_RDONLY | os.O_DIRECTORY)
    newest = None
    stack = [top] if top is not None else []
    try:
        while stack:
            fd = stack.pop()
            try:
                with os.scandir(fd) as it:
                    for e in it:
                        try:
                            if e.name.endswith(".jsonl"):
                                ts = e.stat(follow_symlinks=False).st_mtime
                                newest = ts if newest is None else max(newest, ts)
                            if e.is_dir(follow_symlinks=False):
                                stack.append(os.open(
                                    e.name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC, dir_fd=fd))
                        except FileNotFoundError:
                            continue
            finally:
                os.close(fd)
    except OSError as e:
        raise Uncertain("projects: {}".format(e))
    finally:
        for fd in stack:
            os.close(fd)
    return 999999 if newest is None else int(time.time()) - int(newest)


def repo_activity_check(rootfd, repo):
    """Return (has_git_lock: bool, newest_age_sec: int) for /home/coder/workspaces/<repo>.
    Uses open_beneath (O_NOFOLLOW) and bounded shallow inspection (<1ms) to detect active
    interactive edits or running git operations before fleet-run touches the workspace."""
    if not repo or not re.match(r"^[A-Za-z0-9._-]+$", repo):
        return False, 999999
    base = "/home/coder/workspaces/{}".format(repo)
    try:
        rfd = open_beneath(rootfd, base, os.O_RDONLY | os.O_DIRECTORY)
    except Uncertain:
        return False, 999999
    if rfd is None:
        return False, 999999
    now = int(time.time())
    has_git_lock = False
    newest = None
    try:
        try:
            gfd = os.open(".git", os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC, dir_fd=rfd)
        except OSError:
            gfd = -1
        if gfd >= 0:
            try:
                try:
                    os.stat("index.lock", dir_fd=gfd, follow_symlinks=False)
                    has_git_lock = True
                except OSError:
                    pass
                for name in ("index", "HEAD", "FETCH_HEAD"):
                    try:
                        mt = os.stat(name, dir_fd=gfd, follow_symlinks=False).st_mtime
                        newest = mt if newest is None else max(newest, mt)
                    except OSError:
                        pass
            finally:
                os.close(gfd)
        # Shallow scan of top-level entries (and dir mtime itself) for recent file edits.
        try:
            mt = os.fstat(rfd).st_mtime
            newest = mt if newest is None else max(newest, mt)
        except OSError:
            pass
        try:
            with os.scandir(rfd) as it:
                for i, e in enumerate(it):
                    if i >= 200:
                        break
                    if e.name == ".git":
                        continue
                    try:
                        mt = e.stat(follow_symlinks=False).st_mtime
                        newest = mt if newest is None else max(newest, mt)
                    except OSError:
                        continue
        except OSError:
            pass
    finally:
        os.close(rfd)
    return has_git_lock, (999999 if newest is None else max(0, now - int(newest)))


# ---------------------------------------------------------- /proc and cgroupfs

def read_proc(*parts):
    with open(os.path.join(PROC, *parts), "rb") as f:
        return f.read().decode("utf-8", "replace")


PRINT_FLAG_RE = re.compile(r"(^|\s)(-p|--print)(\s|$)")
INPUT_FMT_RE = re.compile(r"(^|\s)--input-format(\s|=|$)")
CTRL = {c: "?" for c in list(range(1, 32)) + [127]}
CTRL[0] = " "


def _read_ppid(pid):
    try:
        stat_s = read_proc(pid, "stat")
        rp = stat_s.rfind(")")
        if rp > 0:
            parts = stat_s[rp + 2:].split()
            if len(parts) >= 2 and parts[1].isdigit():
                return parts[1]
    except OSError:
        pass
    return ""


def scan_claude_procs():
    """One pass over /proc -> [(cgroup_text, kind, has_tool_child)].
    kind is one of: 'print' (claude -p), 'worker' (orca-provider-exec / claude --input-format),
    or 'tui' (interactive terminal claude). Also detects whether any claude process has an
    active non-wrapper child process (e.g. bash/pytest/npm/git)."""
    claude_pids = {}   # pid -> (cgroup_text, kind)
    ppid_children = {}  # ppid -> list of child comm
    for pid in os.listdir(PROC):
        if not pid.isdigit():
            continue
        try:
            comm = read_proc(pid, "comm").rstrip("\n").translate(CTRL)
            ppid = _read_ppid(pid)
            if ppid:
                ppid_children.setdefault(ppid, []).append(comm)
            args = read_proc(pid, "cmdline").rstrip("\0").translate(CTRL) or "[{}]".format(comm)
            line = comm + " " + args
            f = line.split()
            if not f:
                continue
            is_claude = (f[0] == "claude" or (len(f) > 1 and re.search(r"(^|/)claude$", f[1])))
            is_provider = (comm.startswith("orca-provider-e") or "orca-provider-exec" in args)
            if not is_claude and not is_provider:
                continue
            cg = read_proc(pid, "cgroup")
            if is_claude and PRINT_FLAG_RE.search(line):
                kind = "print"
            elif is_provider or (is_claude and INPUT_FMT_RE.search(line)):
                kind = "worker"
            else:
                kind = "tui"
            claude_pids[pid] = (cg, kind, is_claude)
        except (FileNotFoundError, ProcessLookupError, OSError):
            continue
    found = []
    for pid, (cg, kind, is_claude) in claude_pids.items():
        has_tool_child = False
        if is_claude:
            for ch_comm in ppid_children.get(pid, ()):
                if not ch_comm.startswith("orca-provider-e"):
                    has_tool_child = True
                    break
        found.append((cg, kind, has_tool_child))
    return found


def proxy_listening(pid):
    """Same truth as connecting to 127.0.0.1:18080 inside the container netns."""
    for line in read_proc(pid, "net", "tcp").splitlines()[1:]:
        f = line.split()
        if len(f) > 3 and f[3] == "0A" and f[1] in ("0100007F:" + PROXY_PORT_HEX, "00000000:" + PROXY_PORT_HEX):
            return True
    try:
        tcp6 = read_proc(pid, "net", "tcp6")
    except FileNotFoundError:
        return False
    for line in tcp6.splitlines()[1:]:
        f = line.split()
        if len(f) > 3 and f[3] == "0A" and f[1].endswith(":" + PROXY_PORT_HEX):
            raise Uncertain("port 18080 only bound on IPv6")
    return False


def read_num(*parts):
    with open(os.path.join(*parts)) as f:
        return int(f.read().strip())


def cgroup_dirs(cgroup_text, cid):
    """(memory_dir, cpu_dir, is_v2) of the container's own cgroup."""
    v1, v2 = {}, None
    for line in cgroup_text.splitlines():
        _, ctrls, path = line.split(":", 2)
        if cid not in path:
            continue
        comps = path.strip("/").split("/")
        path = "/".join(comps[:next(i for i, c in enumerate(comps) if cid in c) + 1])
        if ctrls:
            for c in ctrls.split(","):
                v1[c] = os.path.join(CGROUP, ctrls, path)
        else:
            v2 = os.path.join(CGROUP, path)
    if "memory" in v1 and "cpuacct" in v1:
        return v1["memory"], v1["cpuacct"], False
    if v2:
        return v2, v2, True
    raise Uncertain("container cgroup not found")


def cpu_ns(cpu_dir, is_v2):
    if not is_v2:
        return read_num(cpu_dir, "cpuacct.usage")
    with open(os.path.join(cpu_dir, "cpu.stat")) as f:
        for line in f:
            if line.startswith("usage_usec "):
                return int(line.split()[1]) * 1000
    raise Uncertain("cpu.stat")


def bytes_size(n):
    """docker CLI units.BytesSize()"""
    n = float(n)
    for unit in ("B", "KiB", "MiB", "GiB", "TiB"):
        if n < 1024.0 or unit == "TiB":
            return "%.4g%s" % (n, unit)
        n /= 1024.0


def mem_stats(mem_dir, is_v2):
    """Same formula as `docker stats` (usage minus inactive page cache)."""
    usage = read_num(mem_dir, "memory.current" if is_v2 else "memory.usage_in_bytes")
    with open(os.path.join(PROC, "meminfo")) as f:
        limit = int(f.readline().split()[1]) * 1024
    with open(os.path.join(mem_dir, "memory.max" if is_v2 else "memory.limit_in_bytes")) as f:
        raw = f.read().strip()
    if raw != "max":
        limit = min(limit, int(raw))
    key = "inactive_file" if is_v2 else "total_inactive_file"
    with open(os.path.join(mem_dir, "memory.stat")) as f:
        for line in f:
            k, _, v = line.partition(" ")
            if k == key:
                if int(v) < usage:
                    usage -= int(v)
                break
    return "{} / {}".format(bytes_size(usage), bytes_size(limit)), "%.2f%%" % (usage * 100.0 / limit)


def docker_stats():
    rc, out, _ = run(["docker", "stats", "--no-stream", "--format",
                      "{{.Name}}|{{.CPUPerc}}|{{.MemUsage}}|{{.MemPerc}}"])
    stats = {}
    for line in out.splitlines() if rc == 0 else []:
        parts = line.split("|")
        if len(parts) == 4:
            stats[parts[0]] = {"cpu": parts[1], "mem": parts[2], "mem_pct": parts[3]}
    return stats


# ---------------------------------------------------------------- claude login

def env_overrides_auth(names):
    return any(n.startswith(("ANTHROPIC_", "CLAUDE_")) for n in names)


def auth_from_files(rootfd, env_names):
    """Reproduce `claude auth status` for a plain claude.ai login.

    Only ever asserts a positive login; "not logged in" and every unusual setup
    go to the real CLI. Raises Uncertain with .ident = credential file identity."""
    ident = None
    try:
        if env_overrides_auth(env_names):
            raise Uncertain("auth-related environment variables")
        cred, ident = json_beneath(rootfd, "/home/coder/.claude/.credentials.json")
        oauth = (cred or {}).get("claudeAiOauth")
        if not isinstance(oauth, dict) or not oauth.get("accessToken") \
                or "user:inference" not in (oauth.get("scopes") or []):
            raise Uncertain("no usable claude.ai credentials")
        for p in ("/home/coder/.claude/settings.json", "/etc/claude-code/managed-settings.json"):
            conf = json_beneath(rootfd, p)[0] or {}
            if conf.get("apiKeyHelper") or env_overrides_auth(conf.get("env") or {}):
                raise Uncertain("auth overridden in " + p)
        sub, limit_tier = oauth.get("subscriptionType"), str(oauth.get("rateLimitTier") or "")
        if sub == "pro":
            tier = "pro"
        elif sub == "max" and limit_tier.endswith(("_max_5x", "_max_20x")):
            tier = "max_" + limit_tier.rsplit("_", 1)[1]
        else:
            raise Uncertain("unmapped subscription tier")
        account = (json_beneath(rootfd, "/home/coder/.claude.json")[0] or {}).get("oauthAccount")
        email = account.get("emailAddress") if isinstance(account, dict) else None
        if not email or not isinstance(email, str):
            raise Uncertain("no account email on disk")
        return {"loggedIn": True, "email": email, "tier": tier}
    except Uncertain as e:
        e.ident = ident
        raise


def parse_auth(text):
    try:
        a = json.loads(text)
        return {"loggedIn": bool(a.get("loggedIn")), "email": a.get("email") or "",
                "tier": a.get("planTier") or a.get("subscriptionType") or ""}
    except Exception:
        return {"loggedIn": False, "email": "", "tier": ""}


def cache_ttl():
    try:
        return min(300.0, max(0.0, float(os.environ.get("FLEET_STATUS_CACHE_TTL", "30"))))
    except ValueError:
        return 0.0


def atomic_locked_json_merge(target_path, lock_name, updates, mode=0o600):
    """Acquire flock(LOCK_EX) on an O_NOFOLLOW 0600 lock file, merge updates into existing JSON,
    and write atomically via mkstemp + fchmod + fsync + os.replace."""
    STATE_DIR.mkdir(parents=True, exist_ok=True)
    lock_path = STATE_DIR / lock_name
    lfd = -1
    tmp = None
    fd = -1
    try:
        lfd = os.open(str(lock_path), os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600)
        try:
            os.fchmod(lfd, 0o600)
        except OSError:
            pass
        fcntl.flock(lfd, fcntl.LOCK_EX)
        current = {}
        if target_path.exists():
            try:
                raw = json.loads(target_path.read_text(encoding="utf-8") or "{}")
                if isinstance(raw, dict):
                    current = raw
            except Exception:
                current = {}
        current.update(updates)
        fd, tmp = tempfile.mkstemp(prefix=".{}.".format(target_path.name), suffix=".tmp", dir=str(STATE_DIR))
        os.fchmod(fd, mode)
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            fd = -1
            json.dump(current, f, indent=2)
            f.write("\n")
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, str(target_path))
        tmp = None
    except OSError:
        pass
    finally:
        if fd >= 0:
            try:
                os.close(fd)
            except OSError:
                pass
        if tmp:
            try:
                os.unlink(tmp)
            except OSError:
                pass
        if lfd >= 0:
            try:
                fcntl.flock(lfd, fcntl.LOCK_UN)
            except OSError:
                pass
            try:
                os.close(lfd)
            except OSError:
                pass


def save_auth_cache(entries):
    """Locked, atomic, 0600, best effort. Contains no tokens."""
    atomic_locked_json_merge(AUTH_CACHE, "auth-probe-cache.lock", entries, mode=0o600)


# ------------------------------------------------------------------ collection

class Container:
    def __init__(self, line):
        self.name, self.state, self.status, self.ports = (line.split("|") + [""] * 4)[:4]
        self.inst = self.name
        for pfx in (INSTANCE_PREFIX + "-", "orca-"):
            if self.name.startswith(pfx):
                self.inst = self.name[len(pfx):]
                break
        self.running = self.state == "running"
        self.cid, self.pid, self.env_names = "", 0, []
        self.rootfd = None
        self.why = ""            # why the fast path was abandoned, if it was
        self.stats = {}
        self.cpu0 = None
        self.probe = None        # dict(tz, proxy, print, tui, age, repos, auth)
        self.auth_cache_entry = None

    def attach(self):
        """Pin the container's root; the cgroup check rules out a recycled PID."""
        if not self.pid or not self.cid:
            raise Uncertain("no inspect data")
        try:
            self.rootfd = os.open(os.path.join(PROC, str(self.pid), "root"), os.O_RDONLY | os.O_DIRECTORY | os.O_CLOEXEC)
            self.cgroup = read_proc(str(self.pid), "cgroup")
        except OSError as e:
            raise Uncertain("container root: {}".format(e))
        if self.cid not in self.cgroup:
            raise Uncertain("pid no longer belongs to the container")


def list_containers():
    """docker ps (claude nodes + mihomo) then one batched docker inspect."""
    node_prefixes = [INSTANCE_PREFIX + "-claude-"]
    mihomo_names = {INSTANCE_PREFIX + "-mihomo"}
    if "orca-claude-" not in node_prefixes:
        node_prefixes.append("orca-claude-")
    mihomo_names.add("orca-mihomo")
    cmd = ["docker", "ps", "-a"]
    for pfx in node_prefixes:
        cmd.extend(["--filter", "name=^" + pfx])
    for mn in sorted(mihomo_names):
        cmd.extend(["--filter", "name=^" + mn + "$"])
    cmd.extend(["--format", "{{.Names}}|{{.State}}|{{.Status}}|{{.Ports}}"])
    rc, out, _ = run(cmd)
    mihomo, conts = "missing", []
    for line in sorted(out.splitlines()) if rc == 0 else []:
        if not line.strip():
            continue
        c = Container(line)
        if c.name in mihomo_names:
            mihomo = c.state
        elif any(c.name.startswith(pfx) for pfx in node_prefixes):
            conts.append(c)
    live = {c.name: c for c in conts if c.state in ("running", "paused")}
    if live:
        _, out, _ = run(["docker", "inspect", "-f", INSPECT_FMT] + sorted(live))
        for line in out.splitlines():
            f = line.split("|")
            c = live.get(f[0].lstrip("/"))
            if c and len(f) == 4 and f[2].isdigit():
                c.cid, c.pid, c.env_names = f[1], int(f[2]), [n for n in f[3].split(",") if n]
    return mihomo, conts


def exec_probe(c):
    rc, out, _ = run(["docker", "exec", "-u", "coder", c.name, "bash", "-lc", PROBE_SCRIPT], timeout=12)
    if rc != 0:
        return None
    kv = dict(l.split("=", 1) for l in out.splitlines() if "=" in l)
    return {
        "tz": kv.get("TZ", ""),
        "proxy": kv.get("PROXY_OK") == "1",
        "print": int(kv.get("PRINT_CLAUDE") or 0),
        "worker": int(kv.get("WORKER_CLAUDE") or 0),
        "tui": int(kv.get("TUI_CLAUDE") or 0),
        "has_tool_child": False,
        "age": int(kv.get("LAST_JSONL_AGE") or 999999),
        "repos": [r for r in kv.get("REPOS", "").strip().split(",") if r],
        "repo_git_lock": False,
        "repo_recent_age": 999999,
        "auth": parse_auth(kv.get("AUTH_JSON", "{}")),
    }


def probe_auth(c, cache, ttl):
    try:
        return auth_from_files(c.rootfd, c.env_names)
    except Uncertain as e:
        key = [c.cid, c.pid, e.ident]
    hit = cache.get(c.inst)
    if cache_hit(hit, key, ttl):
        c.auth_cache_entry = hit
        return hit["auth"]
    rc, out, _ = run(["docker", "exec", "-u", "coder", c.name, "bash", "-lc",
                      "claude auth status --json 2>/dev/null || echo '{}'"], timeout=12)
    auth = parse_auth(out if rc == 0 else "{}")
    if auth["loggedIn"] and key[2] and ttl > 0:
        c.auth_cache_entry = {"key": key, "ts": time.time(), "auth": auth}
    return auth


def cache_hit(hit, key, ttl):
    """A cache entry counts only for this container boot and this credential file."""
    try:
        return key[2] is not None and hit["key"] == key and 0 <= time.time() - hit["ts"] < ttl \
            and hit["auth"]["loggedIn"] is True
    except (TypeError, KeyError):
        return False


def probe_container(c, procs, cache, ttl, target_repo=""):
    try:
        if c.why:
            raise Uncertain(c.why)
        if procs is None:
            raise Uncertain("process table unreadable")
        try:
            tz = read_beneath(c.rootfd, "/etc/timezone")[0]
            if tz is None or not tz.strip():
                raise Uncertain("no /etc/timezone")
            mine = [(kind, has_child) for cg, kind, has_child in procs if c.cid in cg]
            n_print = sum(1 for k, _ in mine if k == "print")
            n_worker = sum(1 for k, _ in mine if k == "worker")
            n_tui = sum(1 for k, _ in mine if k == "tui")
            has_tool_child = any(hc for _, hc in mine)
            repos = list_repos(c.rootfd)
            repo_git_lock, repo_recent_age = (
                repo_activity_check(c.rootfd, target_repo)
                if target_repo and target_repo in repos
                else (False, 999999)
            )
            c.probe = {
                "tz": tz.strip().splitlines()[0],
                "proxy": proxy_listening(str(c.pid)),
                "print": n_print,
                "worker": n_worker,
                "tui": n_tui,
                "has_tool_child": has_tool_child,
                "age": newest_jsonl_age(c.rootfd) if (n_tui or n_worker) else 999999,
                "repos": repos,
                "repo_git_lock": repo_git_lock,
                "repo_recent_age": repo_recent_age,
            }
        except (OSError, ValueError) as e:
            raise Uncertain(str(e))
        c.probe["auth"] = probe_auth(c, cache, ttl)
    except Uncertain as e:
        c.why = str(e)
        c.probe = exec_probe(c)


def rtt_ttl():
    try:
        return max(0, int(os.environ.get("ORCA_RTT_TTL_SEC", str(RTT_DEFAULT_TTL_SEC))))
    except ValueError:
        return RTT_DEFAULT_TTL_SEC


def spawn_rtt_refresh(skip=()):
    """Stale-while-revalidate: refresh RTT samples in a detached process so a pick
    never blocks 2-5s on egress probes. Debounced; child holds flock so two refreshes
    never overlap; skips the instance just selected."""
    marker = STATE_DIR / ".rtt-refresh.spawned"
    try:
        if time.time() - marker.stat().st_mtime < RTT_SPAWN_DEBOUNCE_SEC:
            return False
    except OSError:
        pass
    try:
        STATE_DIR.mkdir(parents=True, exist_ok=True)
        mfd = os.open(str(marker), os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600)
        try:
            os.fchmod(mfd, 0o600)
            os.utime(mfd, None)
        finally:
            os.close(mfd)
        here = str(pathlib.Path(__file__).resolve().parent)
        subprocess.Popen(
            [sys.executable, "-I", "-c",
             "import sys; sys.path.insert(0, sys.argv[1]); import fleet_probe; "
             "fleet_probe.refresh_rtt(sys.argv[2:])", here] + [s for s in skip if s],
            stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            start_new_session=True, close_fds=True, env=dict(os.environ, ORCA_RTT_ASYNC="0"))
        return True
    except OSError:
        return False


def refresh_rtt(skip=()):
    lock = STATE_DIR / ".rtt-refresh.lock"
    try:
        STATE_DIR.mkdir(parents=True, exist_ok=True)
        fd = os.open(str(lock), os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600)
    except OSError:
        return 1
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        os.close(fd)
        return 0
    try:
        collect(want_cpu=False, check_rtt=True, rtt_skip=set(skip))
    finally:
        try:
            fcntl.flock(fd, fcntl.LOCK_UN)
        except OSError:
            pass
        os.close(fd)
    return 0


def probe_egress_rtt(c):
    """Run credential-free HEAD probe via container's local gost bridge (never direct)."""
    script_path = pathlib.Path(__file__).resolve().parent / "egress-probe.sh"
    if script_path.is_file():
        try:
            script = script_path.read_text(encoding="utf-8")
            p = subprocess.run(
                ["docker", "exec", "-e", "EGRESS_PROXY_URL=", "-i", "-u", "coder", c.name, "bash", "-s", "--", "4"],
                input=script, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                text=True, timeout=50,
            )
            rc, out = p.returncode, p.stdout.strip()
        except Exception:
            rc, out = 1, ""
    else:
        rc, out, _ = run(
            ["docker", "exec", "-u", "coder", c.name, "/usr/local/bin/orca-egress-probe", "4"],
            timeout=50,
        )
    try:
        r = json.loads(out) if rc == 0 and out else {"ok": False}
    except Exception:
        r = {"ok": False}
    return r if isinstance(r, dict) else {"ok": False}


def save_rtt_cache(rtt_updates):
    """Locked, atomic, 0600 merge into egress_rtt.json."""
    atomic_locked_json_merge(RTT_CACHE, "egress_rtt.lock", rtt_updates, mode=0o600)


def collect(want_cpu=True, check_egress=False, check_rtt=False, fresh=False, deep=False,
            rtt_async=False, rtt_skip=(), target_repo=""):
    now = int(time.time())
    ks_wait = background(lambda: run(["iptables", "-L", "ORCA-KILLSWITCH", "-n"]))
    stats_wait = background(docker_stats) if deep else None
    mihomo, conts = list_containers()
    running = [c for c in conts if c.running]
    ttl = cache_ttl()
    cache = load_state(AUTH_CACHE.name) if ttl and not fresh else {}
    cache = cache if isinstance(cache, dict) else {}

    for c in conts:
        if c.state not in ("running", "paused"):
            continue
        try:
            if deep:
                raise Uncertain("--deep")
            c.attach()
        except Uncertain as e:
            c.why = str(e)
            continue
        try:
            mem_dir, c.cpu_dir, c.v2 = cgroup_dirs(c.cgroup, c.cid)
            mem, mem_pct = mem_stats(mem_dir, c.v2)
            c.cpu0 = (time.monotonic_ns(), cpu_ns(c.cpu_dir, c.v2))
            c.stats = {"cpu": "-", "mem": mem, "mem_pct": mem_pct}
        except (Uncertain, OSError, ValueError, StopIteration):
            c.stats = {}

    live = [c for c in conts if c.state in ("running", "paused")]
    if stats_wait is None and any(not c.stats for c in live):
        stats_wait = background(docker_stats)

    egress = {}
    egress_wait = None
    if check_egress:
        egress_wait = background(lambda: parallel(lambda c: run(
            ["docker", "exec", "-u", "coder", c.name, "bash", "-lc", EGRESS_CMD], timeout=14), running))

    try:
        procs = None if deep else scan_claude_procs()
    except OSError:
        procs = None
    parallel(lambda c: probe_container(c, procs, cache, ttl, target_repo=target_repo), running)

    if want_cpu and any(c.cpu0 for c in live):
        last = max(c.cpu0[0] for c in live if c.cpu0)
        time.sleep(max(0.0, CPU_SAMPLE_SEC - (time.monotonic_ns() - last) / 1e9))
        for c in live:
            if c.cpu0:
                try:
                    used = cpu_ns(c.cpu_dir, c.v2) - c.cpu0[1]
                    c.stats["cpu"] = "%.2f%%" % (max(0, used) * 100.0 / (time.monotonic_ns() - c.cpu0[0]))
                except (OSError, ValueError, Uncertain):
                    pass
    if stats_wait:
        stats = stats_wait()
        for c in conts:
            c.stats = c.stats or stats.get(c.name, {})
    if egress_wait:
        for c, (rc, out, _) in zip(running, egress_wait()):
            try:
                egress[c.name] = json.loads(out) if rc == 0 else {"error": "egress_check_failed"}
            except ValueError:
                egress[c.name] = {"error": "invalid_json"}

    entries = {c.inst: c.auth_cache_entry for c in running if c.auth_cache_entry}
    if ttl and any(cache.get(k) is not v for k, v in entries.items()):
        save_auth_cache(entries)

    rc_ks, ks_out, _ = ks_wait()
    killswitch = rc_ks == 0 and "DROP" in ks_out
    # Read last, so the answer is as fresh as possible when a caller acts on it.
    cooldowns, quotas = load_state("cooldowns.json"), load_state("quota.json")
    baselines = load_state("egress_baseline.json")
    baselines = baselines if isinstance(baselines, dict) else {}
    rtt_cache = load_state(RTT_CACHE.name)
    rtt_cache = rtt_cache if isinstance(rtt_cache, dict) else {}
    for c in conts:
        if c.rootfd is not None:
            os.close(c.rootfd)
    if os.environ.get("FLEET_PROBE_DEBUG"):
        for c in live:
            sys.stderr.write("[fleet-probe] {}: {}\n".format(c.name, "docker exec: " + c.why if c.why else "host"))
    instances = [
        build_info(c, now, cooldowns, quotas, killswitch, egress.get(c.name), check_egress,
                   rtt_cache.get(c.inst), baselines.get(c.inst))
        for c in conts
    ]

    # Node 4: rate-limited parallel egress RTT probe on idle, healthy nodes only.
    if check_rtt and os.environ.get("ORCA_RTT_PROBE", "1") != "0":
        r_ttl = rtt_ttl()
        to_probe = []
        for c, info in zip(conts, instances):
            if not (info["running"] and not info["busy"] and info["proxy_bridge_ok"]):
                continue
            if c.inst in rtt_skip:
                continue
            prev = rtt_cache.get(c.inst) if isinstance(rtt_cache.get(c.inst), dict) else {}
            last_ok = int(prev.get("ts") or 0)
            last_try = int(prev.get("last_probe_ts") or 0)
            if not fresh:
                if prev.get("ok") and (now - last_ok) < r_ttl:
                    continue
                if last_try and (now - last_try) < RTT_FAIL_BACKOFF_SEC:
                    continue
            to_probe.append((c, info, prev))
        if to_probe and rtt_async:
            # Serve cached sample now and refresh asynchronously in the background.
            rtt_async(tuple(c.inst for c, _, _ in to_probe))
            to_probe = []
        if to_probe:
            results = parallel(lambda item: probe_egress_rtt(item[0]), to_probe)
            rtt_updates = {}
            for (c, info, prev), r in zip(to_probe, results):
                if r.get("ok"):
                    old = prev.get("warm_rtt_ms") if prev.get("ok") else None
                    if old and r.get("warm_rtt_ms") is not None:
                        r["warm_rtt_ms"] = int(0.5 * r["warm_rtt_ms"] + 0.5 * old)
                    rtt_cache[c.inst] = r
                    rtt_updates[c.inst] = r
                    info["egress_rtt"] = r
                else:
                    # Keep prior good sample if any, record backoff timestamp so flaky nodes don't stall pick.
                    updated = dict(prev) if prev else {"ok": False}
                    updated["last_probe_ts"] = now
                    rtt_cache[c.inst] = updated
                    rtt_updates[c.inst] = updated
                    info["egress_rtt"] = updated
            if rtt_updates:
                save_rtt_cache(rtt_updates)

    return {
        "timestamp": now,
        "killswitch_active": killswitch,
        "mihomo_status": mihomo,
        "total": len(instances),
        "ready_idle": sum(1 for x in instances if x["eligible"]),
        "instances": instances,
    }


def build_info(c, now, cooldowns, quotas, killswitch, egress, check_egress, egress_rtt=None, egress_baseline=None):
    cd = cooldowns.get(c.inst, {})
    cd_until = int(cd.get("cooldown_until", 0))
    cd_rem = max(0, cd_until - now)
    cd_reason = str(cd.get("reason") or "") if cd_rem > 0 else ""
    is_egress_drift = cd_rem > 0 and cd_reason.startswith("egress_drift:")
    wm_rem = max(0, int(cd.get("warmup_until", 0)) - now)
    q = normalize_quota(quotas.get(c.inst), now)
    lock_active, lock_meta = check_lock_active(c.inst)
    eb = egress_baseline if isinstance(egress_baseline, dict) else {}
    info = {
        "instance": c.inst,
        "container": c.name,
        "env_name": "us-" + c.inst,
        "state": c.state,
        "status": c.status,
        "ports": c.ports,
        "running": c.running,
        "cpu": c.stats.get("cpu", "-"),
        "mem": c.stats.get("mem", "-"),
        "mem_pct": c.stats.get("mem_pct", "0%"),
        "proxy_bridge_ok": False,
        "claude_logged_in": False,
        "claude_email": "",
        "claude_tier": "",
        "active_claude_procs": 0,
        "idle_tui_procs": 0,
        "lock_active": lock_active,
        "lock_meta": lock_meta,
        "busy": lock_active,
        "busy_reason": "busy(lock)" if lock_active else "",
        "tz": "",
        "repos": [],
        "in_cooldown": cd_rem > 0,
        "cooldown_until": cd_until if cd_rem > 0 else 0,
        "cooldown_remaining_min": round(cd_rem / 60, 1),
        "cooldown_reason": cd_reason,
        "egress_drift": is_egress_drift,
        "egress_drift_reason": cd_reason if is_egress_drift else "",
        "egress_baseline_locked": bool(eb.get("ip") and eb.get("country")),
        "egress_baseline_country": str(eb.get("country") or ""),
        "in_warmup": wm_rem > 0,
        "warmup_remaining_hr": round(wm_rem / 3600, 1),
        "quota": q,
        "egress": egress,
        "egress_rtt": egress_rtt,
        "eligible": False,
        "block_reasons": [],
    }
    p = c.probe
    if p:
        n_worker = int(p.get("worker") or 0)
        has_tool_child = bool(p.get("has_tool_child"))
        worker_active = n_worker > 0 and (p["age"] <= WORKER_ACTIVE_SEC or has_tool_child)
        tui_active = p["tui"] > 0 and (p["age"] <= UI_ACTIVE_SEC or has_tool_child)
        repo_git_lock = bool(p.get("repo_git_lock"))
        repo_active = (n_worker > 0 or p["tui"] > 0) and int(p.get("repo_recent_age", 999999)) <= REPO_QUIET_SEC
        info["tz"] = p["tz"]
        info["proxy_bridge_ok"] = p["proxy"]
        info["active_claude_procs"] = p["print"] + (1 if (worker_active or tui_active) else 0)
        info["active_worker_procs"] = n_worker
        info["idle_tui_procs"] = 0 if tui_active else p["tui"]
        if not lock_active:
            if p["print"] > 0:
                info["busy"] = True
                info["busy_reason"] = "busy(cli)"
            elif worker_active:
                info["busy"] = True
                info["busy_reason"] = "busy(worker)"
            elif repo_git_lock:
                info["busy"] = True
                info["busy_reason"] = "busy(git_lock)"
            elif repo_active:
                info["busy"] = True
                info["busy_reason"] = "busy(repo_active)"
            elif tui_active:
                info["busy"] = True
                info["busy_reason"] = "busy(ui)"
        info["repos"] = p["repos"]
        info["claude_logged_in"] = p["auth"]["loggedIn"]
        info["claude_email"] = p["auth"]["email"]
        info["claude_tier"] = p["auth"]["tier"]

    reasons = []
    if not info["running"]:
        reasons.append("not_running")
    if not info["proxy_bridge_ok"]:
        reasons.append("proxy_bridge_down")
    if not info["claude_logged_in"]:
        reasons.append("not_logged_in")
    if info["busy"]:
        reasons.append(info["busy_reason"] or "busy")
    if info["egress_drift"]:
        reasons.append("egress_drift")
    elif info["in_cooldown"]:
        reasons.append("cooldown({}m)".format(info["cooldown_remaining_min"]))
    elif q["five_hour_status"] == "rejected" and q["five_hour_resets_at"] > now:
        reasons.append("quota_5h_exhausted({}m)".format(round((q["five_hour_resets_at"] - now) / 60.0, 1)))
    elif q["seven_day_status"] == "rejected" and q["seven_day_resets_at"] > now:
        reasons.append("quota_7d_exhausted({}m)".format(round((q["seven_day_resets_at"] - now) / 60.0, 1)))
    if not killswitch:
        reasons.append("killswitch_off")
    if check_egress and egress and egress.get("error"):
        reasons.append("egress_failed")
    info["block_reasons"] = reasons
    info["eligible"] = not reasons
    return info


def dump(obj):
    print(json.dumps(obj, indent=2, ensure_ascii=False))


# --------------------------------------------------------------------- status

def cmd_status(argv):
    check_egress = "--check-egress" in argv
    check_rtt = "--check-rtt" in argv
    # Text table never shows CPU -> skip 100ms CPU sampling sleep; --json keeps full payload.
    summary = collect(want_cpu="--json" in argv, check_egress=check_egress, check_rtt=check_rtt,
                      fresh="--fresh" in argv, deep="--deep" in argv)
    if "--json" in argv:
        dump(summary)
        return 0
    print("=== US Orca Claude Fleet (KillSwitch={} | Mihomo={} | Ready={}/{}) ===".format(
        "ON" if summary["killswitch_active"] else "OFF!", summary["mihomo_status"],
        summary["ready_idle"], summary["total"]))
    fmt = "{:<12} {:<15} {:<30} {:<14} {:<10} {:<18} {}"
    print(fmt.format("ENV", "STATUS", "ACCOUNT", "QUOTA(5H/7D)", "MEM", "TZ", "REPOS / NOTE"))
    for x in summary["instances"]:
        st_lbl = "READY" if x["eligible"] else ",".join(x["block_reasons"])
        acc = (x["claude_email"] or "-") + (" ({})".format(x["claude_tier"]) if x["claude_tier"] else "")
        q = x["quota"]
        fh_s = "{}%".format(int(round(q["five_hour_pct"]))) if q["five_hour_pct"] is not None else "-"
        sd_s = "{}%".format(int(round(q["seven_day_pct"]))) if q["seven_day_pct"] is not None else "-"
        extra = ",".join(x["repos"]) if x["repos"] else "-"
        rtt = x.get("egress_rtt") or {}
        if rtt.get("ok") and rtt.get("warm_rtt_ms") is not None:
            colo = rtt.get("colo") or ""
            extra += " | RTT={}ms{}".format(rtt["warm_rtt_ms"], "({})".format(colo) if colo else "")
        if x["egress"]:
            if x["egress"].get("query"):
                extra += " | IP={} (h={},p={})".format(
                    x["egress"]["query"], x["egress"].get("hosting"), x["egress"].get("proxy"))
            else:
                extra += " | IP=ERR"
        if x.get("egress_drift"):
            detail = (x.get("egress_drift_reason") or "").replace("egress_drift:", "", 1) or "paused"
            extra += " | DRIFT={}".format(detail)
        if x["in_warmup"]:
            extra += " | warmup({}h)".format(x["warmup_remaining_hr"])
        print(fmt.format(x["env_name"], st_lbl[:15], acc[:30], "{}/{}".format(fh_s, sd_s)[:14],
                         x["mem"].split("/")[0].strip()[:10], (x["tz"] or "-")[:18], extra))
    return 0


# ----------------------------------------------------------------------- pick

def norm(s):
    s = str(s or "").strip()
    for pfx in ("orca-", "us-"):
        if s.startswith(pfx):
            s = s[len(pfx):]
    return s


def mem_pct_num(s):
    m = re.search(r"([0-9.]+)", str(s or "0"))
    return float(m.group(1)) if m else 0.0


def rtt_sample(inst, now):
    """(warm_ms, cold_ms) of a fresh-enough sample, else None."""
    r = inst.get("egress_rtt") or {}
    if not r.get("ok") or r.get("warm_rtt_ms") is None or now - int(r.get("ts") or 0) > RTT_STALE_SEC:
        return None
    return float(r.get("warm_rtt_ms") or 0), float(r.get("cold_tls_ms") or 0)


def rtt_penalty(inst, now, weight):
    """Legacy absolute curve (kept for V2 callers/tests)."""
    smp = rtt_sample(inst, now)
    if smp is None:
        return 0.0, None
    warm, cold = smp
    pen = max(0.0, (warm - RTT_BASE_MS) / 10.0) + max(0.0, (cold - 3 * RTT_BASE_MS) / 100.0)
    return round(min(RTT_CAP, pen) * weight, 2), int(warm)


def rtt_penalties(eligible, now, mode):
    """Penalty RELATIVE to the fastest eligible node.
    Keeps the fastest node at 0 and scales the gap per mode. Unprobed nodes use a
    pessimistic prior in interactive mode and mean gap in batch mode."""
    w = PICK_MODES.get(mode, PICK_MODES["interactive"])
    samples = {i["instance"]: rtt_sample(i, now) for i in eligible}
    known = [v for v in samples.values() if v is not None]
    if not known:
        return {k: (0.0, None) for k in samples}
    best_w = min(v[0] for v in known)
    best_c = min(v[1] for v in known)
    gaps = {k: max(0.0, v[0] - best_w) / 10.0 + max(0.0, v[1] - best_c) / 100.0
            for k, v in samples.items() if v is not None}
    if mode == "interactive":
        try:
            prior = float(os.environ.get("ORCA_RTT_UNKNOWN_MS", "460"))
        except ValueError:
            prior = 460.0
        unknown_gap = max(max(gaps.values()), max(0.0, prior - best_w) / 10.0)
    else:
        unknown_gap = sum(gaps.values()) / len(gaps)
    out = {}
    for k, v in samples.items():
        gap = gaps.get(k, unknown_gap)
        out[k] = (round(min(w["rtt_cap"], gap * w["rtt_k"]), 2), int(v[0]) if v else None)
    return out


def select(data, repo, exclude_raw, prefer_raw, mode="interactive"):
    """Scoring rules: original affinity/quota/LRU/memory + V2.1 mode-aware relative RTT weighting."""
    now = int(data.get("timestamp") or time.time())
    mode = (mode or "interactive").strip() or "interactive"
    if mode not in PICK_MODES:
        mode = "interactive"
    weights = PICK_MODES[mode]
    excludes = {norm(i) for i in exclude_raw.split(",") if norm(i)}
    prefer = norm(prefer_raw)
    eligible = [i for i in data.get("instances", []) if i["eligible"] and i["instance"] not in excludes]
    pens = rtt_penalties(eligible, now, mode)
    candidates, rejected, earliest_resume = [], [], None
    for inst in data.get("instances", []):
        name = inst["instance"]
        q = inst.get("quota") or {}
        if name in excludes:
            rejected.append({
                "instance": name,
                "env_name": inst["env_name"],
                "reasons": ["excluded"],
                "cooldown_until": inst.get("cooldown_until", 0),
            })
            continue
        if not inst["eligible"]:
            cd_u = 0 if inst.get("egress_drift") else int(inst.get("cooldown_until") or 0)
            if cd_u == 0 and not inst.get("egress_drift") and q.get("five_hour_status") == "rejected":
                cd_u = int(q.get("five_hour_resets_at") or 0)
            if cd_u > now and (earliest_resume is None or cd_u < earliest_resume):
                earliest_resume = cd_u
            rejected.append({
                "instance": name,
                "env_name": inst["env_name"],
                "reasons": inst["block_reasons"],
                "cooldown_until": cd_u,
            })
            continue

        fh_pct = float(q["five_hour_pct"]) if q.get("five_hour_pct") is not None else 0.0
        sd_pct = float(q["seven_day_pct"]) if q.get("seven_day_pct") is not None else 0.0
        last_used = int(q.get("last_used_at") or 0)
        score = 100.0
        notes = []
        if repo and repo in inst.get("repos", []):
            if fh_pct < 85.0:
                score += 100.0
                notes.append("project_affinity")
            else:
                score += 20.0
                notes.append("project_affinity_low_headroom")
        if prefer and name == prefer and fh_pct < 90.0:
            score += 25.0
            notes.append("preferred")
        if fh_pct > 0:
            score -= round(fh_pct * weights["fh_w"], 2)
            notes.append("5h={}pct".format(int(round(fh_pct))))
        if sd_pct > 0:
            score -= round(sd_pct * weights["sd_w"], 2)
            notes.append("7d={}pct".format(int(round(sd_pct))))
        if last_used == 0:
            score += 10.0
            notes.append("lru_fresh")
        else:
            lru_bonus = round(min(10.0, max(0.0, (now - last_used) / 60.0) / 6.0), 2)
            score += lru_bonus
            if lru_bonus >= 2.0:
                notes.append("lru+{}".format(lru_bonus))
        if inst.get("in_warmup"):
            score -= 50.0
            notes.append("in_48h_warmup")
        pen, warm_ms = pens.get(name, (0.0, None))
        if pen > 0:
            score -= pen
            notes.append("rtt={}(-{})".format("{}ms".format(warm_ms) if warm_ms is not None else "unknown", pen))
        score -= round(mem_pct_num(inst.get("mem_pct")) * 0.3, 2)
        candidates.append({
            "instance": name,
            "env_name": inst["env_name"],
            "email": inst["claude_email"],
            "tier": inst["claude_tier"],
            "tz": inst.get("tz", ""),
            "egress_rtt": inst.get("egress_rtt"),
            "score": round(score, 2),
            "notes": notes,
            "repos": inst["repos"],
            "mem": inst["mem"],
            "quota": q,
        })
    candidates.sort(key=lambda c: (-c["score"], c["instance"]))
    if not candidates:
        return {
            "ok": False,
            "mode": mode,
            "error": "no_eligible_claude_instance",
            "selected": None,
            "candidates": [],
            "rejected": rejected,
            "earliest_resume_at": earliest_resume,
        }
    return {"ok": True, "mode": mode, "selected": candidates[0], "candidates": candidates, "rejected": rejected}


def cmd_pick(argv):
    repo, exclude, prefer, json_mode, fresh, deep = argv[:6]
    mode = argv[6] if len(argv) > 6 else "interactive"
    check_rtt = (argv[7] == "1") if len(argv) > 7 else True
    # V2.1: Never block a pick on egress probes (unless --fresh asks for it).
    pending = []
    use_async = fresh != "1" and os.environ.get("ORCA_RTT_ASYNC", "1") == "1"
    data = collect(
        want_cpu=False,
        check_rtt=check_rtt,
        fresh=fresh == "1",
        deep=deep == "1",
        rtt_async=pending.extend if use_async else False,
        target_repo=repo.strip(),
    )
    res = select(data, repo.strip(), exclude.strip(), prefer.strip(), mode=mode)
    if pending:
        spawn_rtt_refresh(skip=[(res.get("selected") or {}).get("instance", "")])
    if json_mode == "1":
        dump(res)
    elif not res["ok"]:
        print("NO_ELIGIBLE_INSTANCE:", json.dumps(res["rejected"], ensure_ascii=False))
    else:
        s = res["selected"]
        print("{} ({}, score={}, notes={})".format(
            s["env_name"], s["email"], s["score"], ",".join(s["notes"]) or "idle_ready"))
    return 0 if res["ok"] else 2


# ---------------------------------------------------------------------- repos

def container_repos(c):
    try:
        c.attach()
        return list_repos(c.rootfd)
    except Uncertain:
        return (exec_probe(c) or {}).get("repos", [])
    finally:
        if c.rootfd is not None:
            os.close(c.rootfd)


def relay_head(bare):
    for ref in ("refs/heads/fleet/latest", "--all"):
        rc, line, _ = run(["git", "--git-dir", str(bare), "log", "-1", "--format=%h|%cI|%s", ref], timeout=15)
        if rc == 0 and line:
            break
    parts = line.split("|", 2) if rc == 0 else []
    return parts if len(parts) == 3 else ["-", "-", "-"]


def cmd_repos(argv):
    relay_dir = FLEET_ROOT / "git-relay"
    bares = [b for b in sorted(relay_dir.glob("*.git")) if b.is_dir()] if relay_dir.exists() else []
    heads_wait = background(lambda: parallel(relay_head, bares, GIT_PARALLEL))
    running = [c for c in list_containers()[1] if c.running]
    holders = {}
    for c, names in zip(running, parallel(container_repos, running)):
        for r in names:
            holders.setdefault(r, []).append("us-" + c.inst)

    repos = []
    for bare, (sha, cdate, subj) in zip(bares, heads_wait()):
        name = bare.name[:-4]
        try:
            meta = json.loads((relay_dir / (name + ".sync.json")).read_text() or "{}")
            last_writer = meta.get("last_writer") or "-"
        except (OSError, ValueError, AttributeError):
            last_writer = "-"
        repos.append({
            "repo": name,
            "sha": sha,
            "committed_at": cdate,
            "subject": subj,
            "last_writer": last_writer,
            "containers": sorted(holders.pop(name, [])),
            "in_relay": True,
        })
    for name, held in sorted(holders.items()):
        repos.append({
            "repo": name,
            "sha": "-",
            "committed_at": "-",
            "subject": "(container-only, not pushed to /git-relay yet)",
            "last_writer": "-",
            "containers": sorted(held),
            "in_relay": False,
        })

    if "--json" in argv:
        dump(repos)
        return 0
    if not repos:
        print("No synced repos yet. Run `us-claude push <local-repo-dir>` to push one.")
        return 0
    fmt = "{:<18} {:<9} {:<14} {:<26} {}"
    print(fmt.format("REPO", "SHA", "LAST_WRITER", "CONTAINERS", "LATEST_COMMIT"))
    for r in repos:
        conts = ",".join(r["containers"]) if r["containers"] else "(relay only)"
        print(fmt.format(r["repo"][:18], r["sha"][:9], r["last_writer"][:14], conts[:26], r["subject"][:52]))
    return 0


def main():
    cmd = {"status": cmd_status, "pick": cmd_pick, "repos": cmd_repos}[sys.argv[1]]
    sys.exit(cmd(sys.argv[2:]))


if __name__ == "__main__":
    main()
