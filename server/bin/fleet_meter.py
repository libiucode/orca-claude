#!/usr/bin/python3 -I
"""Read only the configured quota sources. The bridge has no Docker or state access."""
import concurrent.futures
import fcntl
import json
import os
import pathlib
import subprocess
import sys
import time

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
import fleet_policy as policy
import fleet_summary as summary


def extract(payload, now):
    src = payload["rateLimits"]["claude"]
    if set(src) - {"status", "updatedAt", "weekly", "session"} or src.get("status") != "ok":
        raise ValueError()
    sample = src["updatedAt"]
    if type(sample) is not int or not 0 < sample <= (now + 300)*1000:
        raise ValueError()
    out = {"updated_at": sample // 1000}
    for name, field in [("session","five_hour"), ("weekly","seven_day")]:
        if name not in src:
            continue
        win = src[name]
        if set(win) != {"usedPercent", "resetsAt"}:
            raise ValueError()
        pct, reset = win["usedPercent"], win["resetsAt"]
        if type(pct) not in (int,float) or not 0 <= pct <= 100:
            raise ValueError()
        if type(reset) is not int or not 0 < reset <= now + 32*86400:
            raise ValueError()
        out[field+"_pct"] = pct if reset > now else None
        out[field+"_resets_at"] = reset
        out[field+"_status"] = ("expired" if reset <= now else "rejected" if pct >= 100
                                else "allowed_warning" if pct >= 80 else "allowed")
    if len(out) < 2:
        raise ValueError()
    return out


def read(node):
    try:
        policy.validate_node(node)
        with policy.lock(summary.DATA,node):
            status = policy.state(summary.DATA,node)["status"]
            if status != "ready":
                return None
            p = subprocess.run(["/usr/bin/docker", "exec", "-u","coder","-w","/","orca-"+node,
                                "/usr/bin/python3","-I","-B","/opt/fleet-tools/fleet_task.py","quota"],
                                timeout=16, stdin=subprocess.DEVNULL, capture_output=True)
        if p.returncode or len(p.stdout)>2048:
            return None
        return extract(json.loads(p.stdout),int(time.time()))
    except Exception:
        return None


def refresh(authorized=None):
    nodes = json.loads((summary.DEST.parent/"access.json").read_text())["nodes"]
    if not 0 < len(nodes) <= 64 or len(nodes) != len(set(nodes)):
        raise ValueError()
    if authorized is not None:
        if not authorized or not set(authorized).issubset(nodes):
            raise ValueError()
        nodes = [n for n in nodes if n in authorized]
    with concurrent.futures.ThreadPoolExecutor(max_workers=6) as pool:
        samples = dict(zip(nodes,pool.map(read,nodes)))
    fd = os.open(str(summary.DATA/"quota.lock"),os.O_RDWR|os.O_CREAT|os.O_NOFOLLOW,0o600)
    try:
        fcntl.flock(fd,fcntl.LOCK_EX)
        path = summary.DATA/"quota.json"
        data = json.loads(path.read_text())
        if not isinstance(data,dict):
            raise ValueError()
        for node,row in samples.items():
            if not row:
                continue
            old = data.get(node,{})
            if row["updated_at"] < int(old.get("updated_at") or 0):
                samples[node] = None
                continue
            # Keep the last known ranking, but never assign a new timestamp to an absent window.
            data[node] = {"last_used_at": int(old.get("last_used_at") or 0), **row}
        if any(samples.values()):
            policy.put(path,data,mode=0o600)
    finally:
        os.close(fd)
    summary.publish()
    now = int(time.time())
    failures = [{"node":n,"error":"unavailable" if not row else "stale"}
                for n,row in samples.items() if not row or now-row["updated_at"]>1800]
    n = len(nodes) - len(failures)
    return {"ok":bool(n),"nodes":n,"accounts":n,"failed":failures,"refreshedAt":now*1000}


if __name__=="__main__":
    os.umask(0o077)
    if len(sys.argv)!=1 or os.geteuid()!=0:
        sys.exit(2)
    try:
        print(json.dumps(refresh(),separators=(",",":")))
    except Exception:
        sys.exit(1)
