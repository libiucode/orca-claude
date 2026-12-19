"""Durable admission decisions. Only the trusted host writes to these files."""
import contextlib
import fcntl
import json
import os
import pathlib
import re
import secrets
import tempfile
import time

REVIEWS = frozenset(("auth_or_ban", "account_restricted", "billing_exhausted",
                     "auth_sign_in_not_permitted", "manual_hold", "incomplete_run",
                     "delivery_recovery", "auth_unavailable"))
NODE = re.compile(r"claude-[1-9][0-9]{0,2}")
RUN = re.compile(r"run-[0-9]{8}-[0-9]{6}-[a-z0-9]{4,48}")


class Denied(Exception):
    pass


def validate_node(name):
    if not isinstance(name, str) or not NODE.fullmatch(name):
        raise Denied("invalid_node")
    return name


def put(path, obj, replace=True, mode=0o600, gid=None):
    path = pathlib.Path(path)
    path.parent.mkdir(exist_ok=True, parents=True, mode=0o700)
    fd, tmp = tempfile.mkstemp(prefix=".write.", dir=str(path.parent))
    try:
        with os.fdopen(fd, "w") as f:
            os.fchmod(f.fileno(), mode)
            if gid is not None:
                try:
                    os.fchown(f.fileno(), -1, gid)
                except PermissionError:
                    pass
            json.dump(obj, f, sort_keys=True, separators=(",", ":"), allow_nan=False)
            f.flush()
            os.fsync(f.fileno())
        if replace:
            os.replace(tmp, path)
        else:
            os.link(tmp, path)
        d = os.open(str(path.parent), os.O_RDONLY | os.O_DIRECTORY)
        try:
            os.fsync(d)
        finally:
            os.close(d)
    finally:
        with contextlib.suppress(FileNotFoundError):
            os.unlink(tmp)


def state_file(root, node):
    return pathlib.Path(root) / "admission" / (validate_node(node) + ".json")


def state(root, node, required=True):
    path = state_file(root, node)
    try:
        with os.fdopen(os.open(str(path), os.O_RDONLY | os.O_NOFOLLOW), "r") as f:
            obj = json.load(f)
        if (not isinstance(obj, dict) or obj.get("node") != node or
                obj.get("status") not in {"ready", "running", "review", "drained"} or
                obj.get("version") != 1 or not isinstance(obj.get("epoch"), str)):
            raise ValueError()
        return obj
    except FileNotFoundError:
        if not required:
            return {"node": node, "status": "ready", "version": 1, "epoch": "initial"}
    except (OSError, ValueError, TypeError):
        pass
    return {"node": node, "status": "unknown", "reason": "policy_unavailable"}


def change(root, node, status, reason, run_id="", create=False):
    # Caller holds the same node flock as the launcher. A crash leaves the
    # in-flight marker in place, so a reboot cannot implicitly clear a hold.
    before = state(root, node, required=not create)
    if status not in ("ready", "review", "running", "drained"):
        raise Denied("invalid_state")
    if before["status"] == "unknown":
        raise Denied("policy_unavailable")
    if before["status"] == "review" and status != "review":
        raise Denied("manual_review_required")
    if status == "running" and (before["status"] != "ready" or not RUN.fullmatch(run_id)):
        raise Denied("not_admitted")
    if before["status"] == "running" and (run_id != before.get("run_id") or status == "running"):
        raise Denied("wrong_owner")
    return _write(root, node, status, reason, run_id, create)


def _write(root, node, status, reason, run_id="", create=False):
    row = dict(node=node, version=1, status=status, reason=reason, run_id=run_id,
               epoch=secrets.token_hex(12), at=int(time.time()))
    put(state_file(root, node), row, replace=not create)
    return row


def release_review(root, node, epoch, reason, verified):
    row = state(root, node)
    if row["status"] not in ("running", "review") or not epoch or row.get("epoch") != epoch:
        raise Denied("stale_review")
    if not verified or not re.fullmatch(r"[A-Za-z0-9_.-]{6,72}", reason):
        raise Denied("verification_required")
    record = dict(node=node, previous=row, resolution_id=reason, at=int(time.time()))
    put(pathlib.Path(root)/"review-log"/(secrets.token_hex(16)+".json"), record, replace=False)
    return _write(root, node, "drained", "reviewed")


@contextlib.contextmanager
def lock(root, node):
    parent = pathlib.Path(root)/"locks"
    parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    fd = os.open(str(parent/(validate_node(node)+".lock")),
                 os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600)
    try:
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise Denied("busy")
        yield
    finally:
        os.close(fd)


def eligible(info, summary, owned=False):
    if summary.get("killswitch_active") is not True or summary.get("mihomo_status") != "running":
        return False
    if not all(info.get(k) is True for k in ("running", "runtime_checked", "auth_checked", "egress_baseline_locked", "proxy_bridge_ok", "claude_logged_in")):
        return False
    if any(info.get(k) != 0 for k in ("active_claude_procs", "active_worker_procs", "idle_tui_procs")):
        return False
    if info.get("session_lock_active") is True:
        return False
    if info.get("egress_drift") is not False or info.get("in_cooldown") is not False:
        return False
    if info.get("policy_state") != "ready":
        return False
    if owned:
        return info.get("lock_active") is True and info.get("block_reasons") == ["busy(lock)"]
    return info.get("eligible") is True and info.get("block_reasons") == []


def handle_verdict(root, node, run_id, verdict):
    status = verdict["status"]
    if status in REVIEWS:
        change(root, node, "review", status, run_id)
    elif status.startswith("rate_limit_"):
        until = verdict.get("cooldown_until", 0)
        if until <= time.time():
            change(root, node, "review", "manual_hold", run_id)
        else:
            put(pathlib.Path(root)/"quota-holds"/(validate_node(node)+".json"),
                {"node": node, "until": int(until), "reason": status})


def quota_hold(root, node):
    path = pathlib.Path(root)/"quota-holds"/(validate_node(node)+".json")
    try:
        row = json.loads(path.read_text())
        if row["node"] != node or type(row["until"]) is not int:
            raise ValueError()
        return max(0, row["until"] - int(time.time()))
    except FileNotFoundError:
        return 0
    except (ValueError, OSError, TypeError, KeyError):
        return -1
