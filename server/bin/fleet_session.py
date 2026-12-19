#!/usr/bin/env python3
"""Account-local session gate, used by the managed launcher and native Orca sessions."""
import fcntl
import json
import os
import pathlib
import re
import sys

gate = pathlib.Path("/run/fleet-control")
exe = "/opt/claude-code/claude"
args = sys.argv[1:]
if args == ["--version"]:
    print(pathlib.Path("/opt/fleet-tools/version").read_text().strip())
    sys.exit(0)

uid = os.getuid()
gid = os.getgid()


def acquire_lock():
    fd = os.open(gate / "session.lock", os.O_RDONLY | os.O_NOFOLLOW)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        os.close(fd)
        sys.stderr.write(
            "Managed Claude node busy: another session holds the single-concurrency lock on this node. "
            "Pick another idle node.\n"
        )
        sys.exit(75)
    os.set_inheritable(fd, True)
    return fd


# Branch A: Managed fleet task (uid=1001, gid=62001) — strict permit.json + argv + cwd + session.lock.
if uid == 1001 and gid == 62001:
    try:
        permit = json.loads((gate / "permit.json").read_text())
        run = permit["run_id"]
        if not (re.fullmatch(r"run-\d{8}-\d{6}-[0-9a-f]{24}", run) and
                pathlib.Path.cwd() == pathlib.Path("/run/fleet-work") / run and
                "--restricted" in args and "--strict-mcp-config" in args and
                args == permit["argv"]):
            raise ValueError()
        acquire_lock()
        if json.loads((gate / "permit.json").read_text()) != permit:
            raise ValueError()
    except SystemExit:
        raise
    except Exception:
        sys.stderr.write("Managed Claude node: use the authorized fleet task launcher.\n")
        sys.exit(77)
    os.execv(exe, [exe] + args)

# Branch B: Native Orca remote session / coder direct invocation (uid=1001).
# Shares the same per-node single-concurrency lock (/run/fleet-control/session.lock)
# and never overlaps a managed fleet task.
if uid == 1001:
    if (gate / "permit.json").exists():
        sys.stderr.write(
            "Managed Claude node busy: a managed fleet task holds this node. "
            "Pick another idle node.\n"
        )
        sys.exit(75)
    try:
        acquire_lock()
    except SystemExit:
        raise
    except Exception:
        sys.stderr.write("Managed Claude node: session lock unavailable.\n")
        sys.exit(77)
    if (gate / "permit.json").exists():
        sys.stderr.write(
            "Managed Claude node busy: a managed fleet task holds this node. "
            "Pick another idle node.\n"
        )
        sys.exit(75)
    os.execv(exe, [exe] + args)

sys.stderr.write("Use the managed task launcher or its status command.\n")
sys.exit(77)
