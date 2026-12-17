#!/usr/bin/env python3
# Node-3 revision of handoff-wip.sh (same CLI + same --json keys; additive "timings_ms").
#   * source snapshot: one multi-refspec push (was 2 pushes) and no in-container python3
#     spawn (key=value + base64 instead of JSON-by-python)
#   * --no-cooldown-write: let fleet-run.py stamp the exact set-until itself (avoids a
#     duplicate fleet-cooldown.sh spawn that also overwrote the precise reset timestamp)
#   * target checkout skips the fetch when the WIP commit is already present
import argparse, base64, json, os, re, subprocess, sys, time
from datetime import datetime, timezone

BIN_DIR = os.environ.get("FLEET_BIN_DIR") or "/opt/orca-fleet/bin"
RELAY_HOST_DIR = os.environ.get("FLEET_RELAY_HOST_DIR") or "/opt/orca-fleet/git-relay"
RELAY_MOUNT_DIR = os.environ.get("RELAY_MOUNT_DIR") or "/git-relay"

_REDACT_RULES = [
    (re.compile(r"\b((?:https?|socks5h?|socks4a?|ftp|ssh|wss?)://)[^\s/@:\"'`]+:[^\s/@\"'`]+@", re.I), r"\1<REDACTED>@"),
    (re.compile(r"\b((?:Authorization\s*[:=]\s*(?:Bearer\s+|Basic\s+)?|(?:X-Refresh-Secret|X-Usage-Token)\s*[:=]\s*))[^\s\"',;\}]+", re.I), r"\1<REDACTED>"),
    (re.compile(r"\b(Bearer\s+)[^\s\"',;\}]+", re.I), r"\1<REDACTED>"),
    (re.compile(r"\b(?:sk-ant-[A-Za-z0-9_-]{8,}|sk-proj-[A-Za-z0-9_-]{8,}|sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16}|ya29\.[A-Za-z0-9._-]+|AIza[0-9A-Za-z_-]{20,}|xox[abp]-[A-Za-z0-9-]+|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})\b"), "<REDACTED>"),
    (re.compile(r"\b((?:access_token|refresh_token|oauth_token|api[_-]?key|refresh_secret|password|passwd|EGRESS_PROXY_URL)\s*[:=]\s*[\"']?)[^\s\"',;\}]+", re.I), r"\1<REDACTED>"),
]
# Strip private host paths from handoff notes so handoff-*.md stays pure code-handoff info.
_HOST_PATH_RE = re.compile(r"(?:/opt/orca-(?:fleet|usage-hub)/[^\s\"')]+|/root/[^\s\"')]+)")


def redact_secrets(text, max_len=0):
    s = str(text or "")
    for rx, repl in _REDACT_RULES:
        s = rx.sub(repl, s)
    return s[:max_len] if max_len and len(s) > max_len else s


def sanitize_brief_text(text):
    return _HOST_PATH_RE.sub("<host-path>", redact_secrets(text))


def norm(name):
    s = (name or "").strip()
    for pfx in ("orca-", "us-"):
        if s.startswith(pfx):
            s = s[len(pfx):]
    return s


def scrub_exec_argv(cmd):
    """Ensure `docker exec` never exposes Config.Env EGRESS_PROXY_URL inside containers."""
    cmd = list(cmd)
    if cmd[:2] == ["docker", "exec"] and "EGRESS_PROXY_URL=" not in cmd:
        cmd = cmd[:2] + ["-e", "EGRESS_PROXY_URL="] + cmd[2:]
    return cmd


def run(cmd, input_text=None, check=True):
    cmd = scrub_exec_argv(cmd)
    p = subprocess.run(cmd, input=input_text, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
    if check and p.returncode != 0:
        err_tail = redact_secrets((p.stderr or "").strip()[-300:])
        raise RuntimeError("Command failed ({}): {} ...\nstderr: {}".format(p.returncode, " ".join(cmd[:2]), err_tail))
    return p


def check_relay_writable_host(path):
    """Probe whether host relay directory is writable (detects read-only mounts/perms cleanly)."""
    try:
        if not os.path.isdir(path):
            os.makedirs(path, exist_ok=True)
        probe = os.path.join(path, ".orca-relay-write-probe-{}".format(os.getpid()))
        fd = os.open(probe, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600)
        os.close(fd)
        os.unlink(probe)
        return True, ""
    except OSError as e:
        return False, str(e)


def emit_read_only_relay_error(json_mode, detail):
    msg = "Relay mount is read-only ({}); cannot push WIP snapshot or write handoff brief.".format(detail or "ro")
    if json_mode:
        print(json.dumps({"ok": False, "error": "read_only_relay", "detail": msg}, indent=2, ensure_ascii=False))
    else:
        sys.stderr.write("ERROR [read_only_relay]: {}\n".format(msg))
    raise SystemExit(2)


def write_brief_secure(path, text, uid=1001, gid=1001, mode=0o640):
    """Symlink-safe exclusive create in /git-relay (O_CREAT|O_EXCL|O_NOFOLLOW + fd fchmod/fchown + fsync)."""
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC, mode)
    try:
        os.fchmod(fd, mode)
        try:
            os.fchown(fd, uid, gid)
        except (PermissionError, OSError):
            pass  # non-root offline tests; production runs as root
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            fd = -1
            f.write(text)
            f.flush()
            os.fsync(f.fileno())
    finally:
        if fd >= 0:
            try:
                os.close(fd)
            except OSError:
                pass


def parse_kv(stdout):
    out = {}
    for line in (stdout or "").splitlines():
        if "=" in line:
            k, v = line.split("=", 1)
            out[k.strip()] = v
    return out


def b64d(s):
    try:
        return base64.b64decode((s or "").encode("ascii")).decode("utf-8", "replace").rstrip("\n")
    except Exception:
        return ""


SNAP_SCRIPT = r"""
set -euo pipefail
RELAY_DIR="$(dirname "$RELAY_BARE")"
if [ ! -w "$RELAY_DIR" ] || ! ( : > "$RELAY_DIR/.orca-write-probe-$$" ) 2>/dev/null; then
  echo "READ_ONLY_RELAY=1"
  exit 0
fi
rm -f "$RELAY_DIR/.orca-write-probe-$$" 2>/dev/null || true
cd "$REPO_PATH"
git rev-parse --is-inside-work-tree >/dev/null
ORIG_BRANCH=$(git rev-parse --abbrev-ref HEAD)
BASE_SHA=$(git rev-parse --short HEAD)
git checkout -b "$WIP_BRANCH" >/dev/null 2>&1
if [ -n "$(git status --porcelain)" ]; then
  git add -A
  git -c user.name="Orca Handoff" -c user.email="handoff@local" commit -m "wip: handoff snapshot from ${FROM_INST} at ${TS}" >/dev/null
  HAD_UNCOMMITTED=1
else
  HAD_UNCOMMITTED=0
fi
WIP_SHA=$(git rev-parse --short HEAD)
WIP_FULL=$(git rev-parse HEAD)
git push -q --force "$RELAY_BARE" "HEAD:refs/heads/${WIP_BRANCH}" "HEAD:refs/heads/fleet/latest" >/dev/null 2>&1
DIFF_STAT=$(git diff --stat "${BASE_SHA}..HEAD" 2>/dev/null || true)
RECENT_LOG=$(git log -n 5 --oneline 2>/dev/null || true)
git checkout "$ORIG_BRANCH" >/dev/null 2>&1 || true
echo "ORIG_BRANCH=${ORIG_BRANCH}"
echo "BASE_SHA=${BASE_SHA}"
echo "WIP_SHA=${WIP_SHA}"
echo "WIP_FULL=${WIP_FULL}"
echo "HAD_UNCOMMITTED=${HAD_UNCOMMITTED}"
echo "DIFF_STAT_B64=$(printf '%s' "$DIFF_STAT" | base64 | tr -d '\n')"
echo "RECENT_LOG_B64=$(printf '%s' "$RECENT_LOG" | base64 | tr -d '\n')"
"""

FETCH_SCRIPT = r"""
set -euo pipefail
mkdir -p /home/coder/workspaces
if [ ! -d "$TARGET_PATH/.git" ]; then
  git clone --no-local -q "$RELAY_BARE" "$TARGET_PATH" >/dev/null 2>&1
  cd "$TARGET_PATH"
  git remote rename origin relay >/dev/null 2>&1 || true
else
  cd "$TARGET_PATH"
  git remote get-url relay >/dev/null 2>&1 || git remote add relay "$RELAY_BARE"
fi
cd "$TARGET_PATH"
if [ -n "${WIP_FULL:-}" ] && git cat-file -e "${WIP_FULL}^{commit}" 2>/dev/null; then
  git checkout -B "$WIP_BRANCH" "$WIP_FULL" >/dev/null 2>&1
  echo "FETCH=0"
else
  git fetch -q --no-tags "$RELAY_BARE" "$WIP_BRANCH" >/dev/null 2>&1
  git checkout -B "$WIP_BRANCH" FETCH_HEAD >/dev/null 2>&1
  echo "FETCH=1"
fi
"""


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("--from", dest="src", required=True)
    ap.add_argument("--to", dest="dst", default="")
    ap.add_argument("--repo", required=True)
    ap.add_argument("--worktree-path", default="")
    ap.add_argument("--cooldown-min", type=int, default=0)
    ap.add_argument("--note", default="")
    ap.add_argument("--note-stdin", action="store_true",
                    help="Read handoff note from stdin (keeps it off host process argv)")
    ap.add_argument("--json", action="store_true", dest="json_mode")
    ap.add_argument("--no-cooldown-write", action="store_true",
                    help="Report --cooldown-min but do not call fleet-cooldown.sh (caller stamps set-until itself)")
    args = ap.parse_args(argv)

    t0 = time.time()
    timings = {}
    from_inst = norm(args.src)
    from_cont = f"orca-{from_inst}"
    repo = args.repo.strip()
    if not re.match(r"^[A-Za-z0-9._-]+$", repo) or repo in (".", ".."):
        raise SystemExit("invalid --repo (A-Za-z0-9._- only)")
    repo_path = args.worktree_path.strip() or f"/home/coder/workspaces/{repo}"
    ts = datetime.now(timezone.utc).strftime("%Y%m%d-%H%M%S")
    wip_branch = f"wip/handoff-{ts}"
    relay_mount = RELAY_MOUNT_DIR.rstrip("/") or "/git-relay"
    relay_bare = f"{relay_mount}/{repo}.git"
    handoff_md = f"{relay_mount}/handoff-{repo}-{ts}.md"
    if args.note_stdin:
        args.note = sys.stdin.read()[:4000]
    raw_note = args.note.strip() or "Continue the in-progress task from this WIP branch, run tests, and prepare clean commits."
    note = sanitize_brief_text(raw_note)

    # 0. Pre-check relay writability on host before attempting git init / push / brief write
    writable, ro_detail = check_relay_writable_host(RELAY_HOST_DIR)
    if not writable:
        emit_read_only_relay_error(args.json_mode, ro_detail)

    # 1. Ensure bare relay repo exists (code only)
    if not os.path.isdir(f"{RELAY_HOST_DIR}/{repo}.git"):
        p_init = run(["docker", "exec", "-u", "coder", from_cont, "bash", "-c",
                      'D="$(dirname "$1")"; if [ ! -w "$D" ] || ! ( : > "$D/.orca-init-probe-$$" ) 2>/dev/null; then echo READ_ONLY_RELAY; exit 42; fi; rm -f "$D/.orca-init-probe-$$" 2>/dev/null || true; git init --bare -b main "$1"',
                      "--", relay_bare], check=False)
        if p_init.returncode == 42 or "READ_ONLY_RELAY" in (p_init.stdout or ""):
            emit_read_only_relay_error(args.json_mode, f"container {from_cont}:{relay_mount} is mounted read-only")
        if p_init.returncode != 0:
            err_tail = redact_secrets((p_init.stderr or "").strip()[-300:])
            raise RuntimeError("Command failed ({}): docker exec ...\nstderr: {}".format(p_init.returncode, err_tail))

    # 2. Snapshot source repo onto isolated WIP branch & push to relay (single exec, single push)
    t = time.time()
    p = run([
        "docker", "exec", "-i", "-u", "coder",
        "-e", f"REPO_PATH={repo_path}",
        "-e", f"WIP_BRANCH={wip_branch}",
        "-e", f"FROM_INST={from_inst}",
        "-e", f"TS={ts}",
        "-e", f"RELAY_BARE={relay_bare}",
        from_cont, "bash", "-s",
    ], input_text=SNAP_SCRIPT)
    timings["snapshot"] = int((time.time() - t) * 1000)
    kv = parse_kv(p.stdout)
    if kv.get("READ_ONLY_RELAY") == "1":
        emit_read_only_relay_error(args.json_mode, f"container {from_cont}:{relay_mount} is mounted read-only")
    if not kv.get("WIP_SHA"):
        raise RuntimeError(f"snapshot produced no metadata: {p.stdout[-300:]}")
    meta = {
        "orig_branch": kv.get("ORIG_BRANCH", ""),
        "base_sha": kv.get("BASE_SHA", ""),
        "wip_sha": kv.get("WIP_SHA", ""),
        "wip_full": kv.get("WIP_FULL", ""),
        "had_uncommitted": kv.get("HAD_UNCOMMITTED") == "1",
        "diff_stat": b64d(kv.get("DIFF_STAT_B64")),
        "recent_log": b64d(kv.get("RECENT_LOG_B64")),
    }

    # Write clean plain-text code-only handoff brief to the relay dir (symlink-safe, 0640, 1001:1001)
    brief_host_path = f"{RELAY_HOST_DIR}/handoff-{repo}-{ts}.md"
    clean_recent_log = sanitize_brief_text(meta["recent_log"])
    clean_diff_stat = sanitize_brief_text(meta["diff_stat"])
    brief_text = (
        f"# Task Handoff Snapshot ({repo})\n"
        f"- Snapshot UTC: {ts}\n"
        f"- Original branch: {meta['orig_branch']} (base {meta['base_sha']})\n"
        f"- Handoff WIP branch: {wip_branch} (tip {meta['wip_sha']})\n"
        f"- Uncommitted edits captured: {meta['had_uncommitted']}\n\n"
        f"## Handoff Summary\n{note}\n\n"
        f"## Recent Commits\n```\n{clean_recent_log}\n```\n\n"
        f"## Diff Stat Since Base\n```\n{clean_diff_stat or '(no additional diff since base commit)'}\n```\n"
    )
    write_brief_secure(brief_host_path, brief_text, uid=1001, gid=1001, mode=0o640)

    # 3. Record cooldown on source if requested (skipped when the engine stamps set-until itself)
    if args.cooldown_min > 0 and not args.no_cooldown_write:
        run([f"{BIN_DIR}/fleet-cooldown.sh", "set", from_inst, str(args.cooldown_min), "handoff_rate_limit"])

    # 4. Pick target instance if not explicitly passed
    to_inst = norm(args.dst)
    if not to_inst:
        pk = run([f"{BIN_DIR}/fleet-pick.sh", "--repo", repo, "--exclude", from_inst, "--json"], check=False)
        if pk.returncode == 0:
            try:
                to_inst = json.loads(pk.stdout)["selected"]["instance"]
            except Exception:
                to_inst = ""

    # 5. Checkout WIP branch on target container if one is available
    target_checked_out = False
    target_path = None
    if to_inst:
        to_cont = f"orca-{to_inst}"
        target_path = f"/home/coder/workspaces/{repo}"
        t = time.time()
        run([
            "docker", "exec", "-i", "-u", "coder",
            "-e", f"TARGET_PATH={target_path}",
            "-e", f"RELAY_BARE={relay_bare}",
            "-e", f"WIP_BRANCH={wip_branch}",
            "-e", f"WIP_FULL={meta['wip_full']}",
            to_cont, "bash", "-s",
        ], input_text=FETCH_SCRIPT)
        timings["target_checkout"] = int((time.time() - t) * 1000)
        target_checked_out = True
    timings["total"] = int((time.time() - t0) * 1000)

    res = {
        "ok": True,
        "from_env": f"us-{from_inst}",
        "to_env": f"us-{to_inst}" if to_inst else None,
        "repo": repo,
        "orig_branch": meta["orig_branch"],
        "base_sha": meta["base_sha"],
        "wip_branch": wip_branch,
        "wip_sha": meta["wip_sha"],
        "captured_uncommitted": meta["had_uncommitted"],
        "source_cooldown_min": args.cooldown_min,
        "handoff_brief_in_container": handoff_md,
        "target_checked_out": target_checked_out,
        "target_repo_path": target_path,
        "timings_ms": timings,
    }
    if args.json_mode:
        print(json.dumps(res, indent=2, ensure_ascii=False))
    else:
        tgt = res["to_env"] or "<no-other-idle-instance-yet>"
        print(f"HANDOFF_SNAPSHOT_OK: us-{from_inst} -> {tgt} | branch={wip_branch} ({meta['wip_sha']}) | brief={handoff_md}")
        if target_checked_out:
            print(f"Target checked out at {target_path} on {res['to_env']}; read {handoff_md} to continue.")


if __name__ == "__main__":
    main()
