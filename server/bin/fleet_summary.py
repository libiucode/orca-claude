#!/usr/bin/env python3
"""Publish a numeric snapshot without placing the state tree inside UsageHub."""
import json
import os
import pathlib
import re
import time
import sys
sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
import fleet_policy as policy
import fcntl

DATA = pathlib.Path("/opt/orca-fleet/state")
DEST = pathlib.Path("/opt/orca-fleet/isolation-v29/summary")


def sanitize(records, nodes, now):
    result = {}
    for node in nodes:
        policy.validate_node(node)
        row = records.get(node)
        if type(row) is not dict:
            continue
        ts = row.get("updated_at")
        if type(ts) is not int or not (0 < ts <= now + 300):
            continue
        item = {"updated_at": ts}
        for key in ("five_hour", "seven_day"):
            pct, reset, label = (row.get(key+"_"+s) for s in ("pct","resets_at","status"))
            reset = reset if type(reset) is int and 0 < reset <= now+32*86400 else 0
            if reset and reset <= now:
                pct, label = None, "expired"
            item[key+"_pct"] = pct if type(pct) in (int,float) and 0 <= pct <= 100 else None
            item[key+"_resets_at"] = reset
            item[key+"_status"] = label if label in ("allowed","allowed_warning","rejected","expired") else ""
        result[node] = item
    return result


def publish():
    nodes = json.loads((DEST.parent/"access.json").read_text())["nodes"]
    fd = os.open(str(DATA/"quota.lock"),os.O_CREAT|os.O_RDWR|os.O_NOFOLLOW,0o600)
    try:
        fcntl.flock(fd,fcntl.LOCK_SH)
        snapshot = sanitize(json.loads((DATA/"quota.json").read_text()),nodes,int(time.time()))
        policy.put(DEST/"quota.json",snapshot,mode=0o644)
    finally:
        os.close(fd)


if __name__=="__main__":
    publish()
