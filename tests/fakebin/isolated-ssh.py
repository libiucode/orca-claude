#!/usr/bin/env python3
"""Fake the transport and model only, keeping client, gateway and storage real."""
import json
import os
import pathlib
import sys
import shutil
import time

root = pathlib.Path(os.environ["TEST_TMP"])
sys.path[:0] = [str(pathlib.Path(os.environ["TEST_ROOT"])/d) for d in ("client","server/bin")]
import fleet_gateway as g
import fleet_store as storage
import fleet_task as task
import fleet_policy as pol

assert sys.argv[-2:] == ["orcaops@fixture.invalid", "fleet-v1"]
assert "ClearAllForwardings=yes" in sys.argv and "StrictHostKeyChecking=yes" in sys.argv
assert "ForwardAgent=no" in sys.argv
g.ROOT=root
g.STATE=root/"state"
g.probe.STATE_DIR=g.STATE
g.fleet_summary.publish=lambda:None
g.fleet_meter.refresh=lambda allowed: {"failed":[]}
nodes=["claude-1","claude-2"]
if not (root/"access.json").exists():
    pol.put(root/"access.json",{"nodes":nodes,"devices":{"owner":{"enabled":True,"nodes":nodes,"repos":["demo"]}}})
    for node in nodes:
        pol.change(g.STATE,node,"ready","seed",create=True)


def status(**kwargs):
    rows=[]
    for n in nodes:
        try:
            with pol.lock(g.STATE,n):
                locked=False
        except pol.Denied:
            locked=True
        ready=not locked and not os.getenv("FAKE_EXHAUSTED")
        row=dict(instance=n,env_name="us-"+n,policy_state=pol.state(g.STATE,n)["status"],
                 running=True,runtime_checked=True,proxy_bridge_ok=True,claude_logged_in=True,auth_checked=True,egress_baseline_locked=True,
                 active_claude_procs=0,active_worker_procs=0,idle_tui_procs=0,egress_drift=False,
                 in_cooldown=False,eligible=ready,block_reasons=["busy(lock)"] if locked else [],
                 lock_active=locked,quota={"updated_at":int(time.time()),"five_hour_pct":0,"seven_day_pct":11})
        if os.getenv("FAKE_OLD_QUOTA") and n==nodes[0]:
            row["quota"]["updated_at"]-=3600
        rows.append(row)
    if os.getenv("FAKE_STATUS_INVALID"):
        for row in rows:
            row.pop("eligible")
    return dict(instances=rows,timestamp=int(time.time()),killswitch_active=not os.getenv("FAKE_FIREWALL_DOWN"),mihomo_status="running")


def node_cmd(node,op,rid,value=None):
    dest=root/node
    if op=="start":
        task.materialize(dest,value)
    if op=="read":
        return task.capture(dest)
    if op=="clean":
        shutil.rmtree(dest)


def run(req,item):
    wd=root/req["node"]
    with (root/"starts").open("a") as f:
        print(req["node"],req["run_id"],file=f)
    assert not (wd/"untracked").exists()
    if req["prompt"]=="account-hold":
        return {},{"status":"auth_or_ban"}
    if not req["review"] and req["repo"]:
        (wd/"result").write_text((wd/"a.txt").read_text()+req["node"])
    if req["stream"]:
        print("fixture progress",file=sys.stderr)
    return {"result_ev":{"result":"fixture response"}},{"status":"success"}


def store(owner,op,**kwargs):
    out=getattr(storage.Store(root/"storage",owner),op)(**kwargs)
    if op=="fetch" and os.getenv("FAKE_TAMPER"):
        out["full_sha"]="0"*40
    return out


g.probe.collect=status
g.store=store
g.node_cmd=node_cmd
g.run_model=run
sys.exit(g.entry("owner"))
