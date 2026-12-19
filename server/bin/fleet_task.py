#!/usr/bin/env python3
"""Node-side tools. The caller runs this as coder, never as host root."""
import os
import sys
import json
import pathlib
import stat
import subprocess
import re
import shutil
import time
sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
from fleet_snapshot import MAX_WIRE, MAX_BYTES, MAX_FILES, safe_path, pack, unpack, require, ID

WORK = pathlib.Path("/run/fleet-work")


def path_for(run_id):
    require(ID.fullmatch(run_id) and run_id.startswith("run-"), "invalid_id")
    return WORK / run_id


def materialize(directory, rows):
    files = unpack(rows)
    directory.mkdir(mode=0o700)
    try:
        for path, (mode, data) in files.items():
            target = directory / path
            target.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
            require(target.parent.resolve().is_relative_to(directory.resolve())
                    if sys.version_info >= (3, 9) else target.resolve().parents[len(path.split("/"))-1] == directory.resolve())
            fd = os.open(target, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW,
                         0o700 if mode == "100755" else 0o600)
            with os.fdopen(fd, "wb") as fp:
                fp.write(data)
    except Exception:
        shutil.rmtree(directory, ignore_errors=True)
        raise


def capture(directory):
    files = {}
    total = 0

    def walk(fd, prefix):
        nonlocal total
        require(len(prefix) < 40)
        for part in os.listdir(fd):
            path = safe_path("/".join(prefix+[part]))
            info = os.stat(part, dir_fd=fd, follow_symlinks=False)
            if stat.S_ISDIR(info.st_mode):
                sub = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
                try:
                    walk(sub, prefix+[part])
                finally:
                    os.close(sub)
                continue
            require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1, "special_file")
            require(len(files) < MAX_FILES and total + info.st_size <= MAX_BYTES, "size_limit")
            handle = os.open(part, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=fd)
            with os.fdopen(handle, "rb") as stream:
                now = os.fstat(stream.fileno())
                require((now.st_dev, now.st_ino, now.st_nlink, now.st_size) ==
                        (info.st_dev, info.st_ino, 1, info.st_size), "file_changed")
                data = stream.read(now.st_size + 1)
                require(len(data) == now.st_size, "file_changed")
            total += len(data)
            files[path] = ("100755" if info.st_mode & stat.S_IXUSR else "100644", data)

    root = os.open(str(directory), os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        walk(root, [])
    finally:
        os.close(root)
    return pack(files)


def status():
    # Only return explicit success and a bounded subscription label.
    require(os.getgid()==62001)
    p = subprocess.run(["/opt/claude-code/claude", "auth", "status", "--json"],
                       cwd="/", capture_output=True, timeout=10, stdin=subprocess.DEVNULL)
    obj = json.loads(p.stdout or "{}")
    t = str(obj.get("subscriptionType") or "").lower()
    return {"verified": obj.get("loggedIn") is False or (p.returncode == 0 and obj.get("loggedIn") is True),
            "loggedIn": p.returncode == 0 and obj.get("loggedIn") is True,
            "tier": t if t in {"free", "pro", "max", "team", "enterprise"} else ""}


def quotas():
    p = subprocess.run(["/opt/orca-server/bin/orca-ide", "account", "list", "--json"],
                       cwd="/", capture_output=True, timeout=12, stdin=subprocess.DEVNULL,
                       env=dict(os.environ, ORCA_USER_DATA_PATH="/home/coder/.orca-data"))
    src = json.loads(p.stdout or "{}")["result"]["rateLimits"]["claude"]
    require(p.returncode == 0 and src.get("status") == "ok")
    now = int(time.time())
    def epoch(n):
        require(type(n) in (int, float))
        return int(n // 1000 if n > 10**11 else n)
    sample = epoch(src["updatedAt"])
    require(0 < sample <= now + 300)
    out = {"status": "ok", "updatedAt": sample * 1000}
    for key in ("session", "weekly"):
        bucket = src.get(key)
        if not bucket:
            continue
        value = bucket["usedPercent"]
        reset = epoch(bucket["resetsAt"])
        require(type(value) in (int, float) and 0 <= value <= 100 and 0 < reset <= now+32*86400)
        out[key] = {"usedPercent": value, "resetsAt": reset}
    require("session" in out or "weekly" in out)
    return {"rateLimits": {"claude": out}}


def main(args):
    require(os.getuid() != 0)
    action = args[0]
    if action == "status":
        return status()
    if action == "quota":
        return quotas()
    path = path_for(args[1])
    require(WORK.resolve() == WORK and WORK.is_dir() and WORK.stat().st_uid == os.getuid())
    if action == "start":
        require(not os.listdir(WORK), "workspace_in_use")
        materialize(path, json.loads(sys.stdin.buffer.read(MAX_WIRE+1)))
    elif action == "read":
        return capture(path)
    elif action == "clean":
        require(not path.is_symlink())
        shutil.rmtree(path)
    else:
        raise ValueError()
    return {"ok": True}


if __name__ == "__main__":
    try:
        print(json.dumps(main(sys.argv[1:]), ensure_ascii=False, separators=(",", ":")))
    except Exception:
        sys.exit(1)
