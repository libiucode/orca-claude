#!/usr/bin/env bash
set -euo pipefail
STATE_FILE="/opt/orca-fleet/state/cooldowns.json"
mkdir -p "$(dirname "$STATE_FILE")"
[ -f "$STATE_FILE" ] || echo "{}" > "$STATE_FILE"

CMD="${1:-list}"
shift || true

python3 - "$STATE_FILE" "$CMD" "$@" <<'PY'
import sys, os, json, time, fcntl, pathlib
from datetime import datetime, timezone

state_path = pathlib.Path(sys.argv[1])
lock_path = state_path.parent / "cooldowns.lock"
cmd = sys.argv[2]
args = sys.argv[3:]

def norm(inst):
    s = str(inst or "").strip()
    for pfx in ("orca-", "us-"):
        if s.startswith(pfx):
            s = s[len(pfx):]
    return s

def iso(ts):
    return datetime.fromtimestamp(int(ts), tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")

now = int(time.time())

with open(str(lock_path), "w") as lf:
    fcntl.flock(lf.fileno(), fcntl.LOCK_EX)
    try:
        data = json.loads(state_path.read_text() or "{}")
    except Exception:
        data = {}

    def save():
        tmp = state_path.with_suffix(".json.tmp")
        tmp.write_text(json.dumps(data, indent=2, ensure_ascii=False) + "\n")
        os.chmod(str(tmp), 0o600)
        os.replace(str(tmp), str(state_path))

    if cmd == "set":
        if len(args) < 2:
            raise SystemExit("Usage: fleet-cooldown.sh set <instance> <minutes> [reason]")
        inst = norm(args[0])
        mins = max(1, int(args[1]))
        reason = " ".join(args[2:]) if len(args) > 2 else "rate_limit_5h"
        until = now + mins * 60
        entry = data.get(inst, {})
        entry["cooldown_until"] = until
        entry["cooldown_until_iso"] = iso(until)
        entry["reason"] = reason
        entry["updated_at"] = iso(now)
        data[inst] = entry
        save()
        print(json.dumps({
            "ok": True,
            "instance": inst,
            "cooldown_until": until,
            "cooldown_until_iso": iso(until),
            "cooldown_minutes": mins,
            "reason": reason,
        }, ensure_ascii=False))
    elif cmd == "set-until":
        if len(args) < 2:
            raise SystemExit("Usage: fleet-cooldown.sh set-until <instance> <unix_ts> [reason]")
        inst = norm(args[0])
        until = int(float(args[1]))
        if until <= now:
            until = now + 60
        reason = " ".join(args[2:]) if len(args) > 2 else "rate_limit_5h"
        entry = data.get(inst, {})
        entry["cooldown_until"] = until
        entry["cooldown_until_iso"] = iso(until)
        entry["reason"] = reason
        entry["updated_at"] = iso(now)
        data[inst] = entry
        save()
        print(json.dumps({
            "ok": True,
            "instance": inst,
            "cooldown_until": until,
            "cooldown_until_iso": iso(until),
            "cooldown_minutes": round((until - now) / 60.0, 1),
            "reason": reason,
        }, ensure_ascii=False))
    elif cmd == "warmup":
        if len(args) < 2:
            raise SystemExit("Usage: fleet-cooldown.sh warmup <instance> <hours>")
        inst = norm(args[0])
        hrs = max(1, int(args[1]))
        until = now + hrs * 3600
        entry = data.get(inst, {})
        entry["warmup_until"] = until
        entry["warmup_until_iso"] = iso(until)
        entry["updated_at"] = iso(now)
        data[inst] = entry
        save()
        print(json.dumps({
            "ok": True,
            "instance": inst,
            "warmup_until": until,
            "warmup_until_iso": iso(until),
        }, ensure_ascii=False))
    elif cmd == "clear":
        if len(args) < 1:
            raise SystemExit("Usage: fleet-cooldown.sh clear <instance>")
        inst = norm(args[0])
        if inst in data:
            data[inst].pop("cooldown_until", None)
            data[inst].pop("cooldown_until_iso", None)
            data[inst].pop("reason", None)
            if not data[inst].get("warmup_until"):
                data.pop(inst, None)
        save()
        print(json.dumps({"ok": True, "instance": inst, "cleared": True}, ensure_ascii=False))
    elif cmd == "list":
        out = {}
        for k, v in data.items():
            cd_rem = max(0, int(v.get("cooldown_until", 0)) - now)
            wm_rem = max(0, int(v.get("warmup_until", 0)) - now)
            out[k] = {
                "in_cooldown": cd_rem > 0,
                "cooldown_remaining_min": round(cd_rem / 60, 1),
                "cooldown_until": int(v.get("cooldown_until", 0)) if cd_rem > 0 else 0,
                "cooldown_until_iso": v.get("cooldown_until_iso"),
                "reason": v.get("reason", ""),
                "in_warmup": wm_rem > 0,
                "warmup_remaining_hr": round(wm_rem / 3600, 1),
                "warmup_until_iso": v.get("warmup_until_iso"),
            }
        print(json.dumps(out, indent=2, ensure_ascii=False))
    else:
        raise SystemExit("Unknown command: " + cmd)
PY
