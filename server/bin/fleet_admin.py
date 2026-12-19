#!/usr/bin/python3 -I
"""Emergency operator only. The daily gateway cannot call these commands."""
import argparse
import fcntl
import json
import os
import pathlib
import re
import sys
import time

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
import fleet_gateway as gateway
import fleet_policy as policy
from fleet_snapshot import ID, OID, name, require, Invalid


def recover(owner,node,rid):
    name(owner)
    require(ID.fullmatch(rid) and rid.startswith("run-"))
    meta = gateway.ROOT/"jobs"/owner/(rid+".json")
    job = json.loads(meta.read_text())
    require(job["owner"]==owner and job["instance"]==node and job["run_id"]==rid)
    require(job.get("pending_recovery") and job["error"]=="delivery_failed","not_a_delivery_failure")
    payload = gateway.ROOT/"recovery"/owner/(rid+".json")
    recovered = gateway.store(owner,"finish",rid=rid,repo=job["repo"],node=node,
                              rows=json.loads(payload.read_text()))
    require(recovered["run_id"]==rid and recovered["node"]==node and
            recovered["repo"]==job["repo"] and recovered["source_id"]==job["source_id"] and
            recovered["base"]==job["base"] and OID.fullmatch(recovered["full_sha"]),"wrong_receipt")
    # Retrieval is explicit. Never relaunch the model, infer a merge, or remove an account hold.
    job.update(relay_sync=dict(recovered,synced=True),pending_recovery=False,
               recovered_at=int(time.time()),error="recovered_for_inspection",ok=False)
    policy.put(meta,job)
    return {"ok":True,"run_id":rid,"full_sha":recovered["full_sha"],"review_required":True}


def archive(owner, node, rid, ticket, verified):
    # Retain failed work in private recovery storage without publishing it.
    name(owner)
    require(ID.fullmatch(rid) and rid.startswith("run-"))
    require(verified and re.fullmatch(r"[A-Za-z0-9_.-]{6,72}",ticket),"verification_required")
    meta = gateway.ROOT/"jobs"/owner/(rid+".json")
    job = json.loads(meta.read_text())
    require(job["owner"]==owner and job["instance"]==node and job["run_id"]==rid)
    require(job.get("pending_recovery") and not job["ok"],"not_pending")
    payload = gateway.ROOT/"recovery"/owner/(rid+".json")
    from fleet_snapshot import unpack
    unpack(json.loads(payload.read_text()))
    job.update(pending_recovery=False, archived_at=int(time.time()), archive_reason=ticket)
    policy.put(meta,job)
    return {"ok":True, "run_id":rid, "review_required":True}


def transition(action,node,epoch="",ticket="",verified=False,owner="",rid=""):
    node = policy.validate_node(node)
    require(node in json.loads((gateway.ROOT/"access.json").read_text())["nodes"],"unmanaged")
    if action=="status":
        return policy.state(gateway.STATE,node)
    with policy.lock(gateway.STATE,node):
        current = policy.state(gateway.STATE,node)
        if action=="archive":
            require(current["status"] in ("review","running") and current["run_id"]==rid
                    and current["epoch"]==epoch,"stale_request")
            return archive(owner,node,rid,ticket,verified)
        if action=="recover":
            require(current["status"] in ("review","running") and current["run_id"]==rid)
            return recover(owner,node,rid)
        if action=="drain":
            require(current["status"] in ("ready","drained"))
            return policy.change(gateway.STATE,node,"drained","maintenance")
        if action=="hold":
            require(current["status"] in ("ready","drained"))
            return policy.change(gateway.STATE,node,"review","manual_hold")
        require(current.get("epoch")==epoch,"stale_request")
        require(not (gateway.ROOT/"permits"/node/"permit.json").exists(),"active_permit")
        work = gateway.ROOT/"work"/node
        require(work.is_dir() and not work.is_symlink() and not any(work.iterdir()),"workspace_not_empty")
        if current.get("run_id"):
            for file in (gateway.ROOT/"jobs").glob("*/"+current["run_id"]+".json"):
                record = json.loads(file.read_text())
                require(not record.get("pending_recovery"),"unrecovered_work")
        if action=="release":
            return policy.release_review(gateway.STATE,node,epoch,ticket,verified)
        if action=="enable":
            require(current["status"]=="drained")
            info = gateway.status({"nodes":[node]})
            require(len(info["instances"])==1 and info["killswitch_active"] and
                    info["mihomo_status"]=="running","verification_failed")
            row = info["instances"][0]
            require(all(row.get(k) is True for k in ("runtime_checked","auth_checked","claude_logged_in",
                    "proxy_bridge_ok","running","egress_baseline_locked")),"incomplete_probe")
            require(set(row["block_reasons"])=={"policy_drained","busy(lock)"} and
                    row["active_claude_procs"]==0 and row["lock_active"],"not_idle")
            return policy.change(gateway.STATE,node,"ready","verified")
        raise Invalid("bad_action")


def project(action, owner, repo, ticket, verified):
    """Record a per-device grant or revocation and its audit record atomically."""
    require(action in ("grant-project", "revoke-project") and verified and
            re.fullmatch(r"[A-Za-z0-9_.-]{6,72}",ticket), "verification_required")
    name(owner)
    name(repo)
    with (gateway.ROOT/"access.lock").open("a") as lock:
        fcntl.flock(lock.fileno(),fcntl.LOCK_EX)
        path = gateway.ROOT/"access.json"
        config = json.loads(path.read_text())
        rules = config["devices"][owner]
        own_projects = rules.get("own_projects", False)
        denied_raw = rules.get("denied_repos", [])
        require(type(own_projects) is bool and type(rules["repos"]) is list
                and type(denied_raw) is list, "invalid_policy")
        grant = action == "grant-project"
        require(not grant or rules["enabled"] is True,"revoked")
        existing = {name(item) for item in rules["repos"]}
        denied = {name(item) for item in denied_raw}
        if grant:
            new_repos = sorted(existing | {repo})
            new_denied = sorted(denied - {repo})
            changed = (repo not in existing) or (repo in denied)
        else:
            new_repos = sorted(existing - {repo})
            new_denied = sorted(denied | {repo}) if own_projects else sorted(denied)
            changed = (repo in existing) or (own_projects and repo not in denied)
        if changed:
            rules["repos"] = new_repos
            if new_denied or "denied_repos" in rules:
                rules["denied_repos"] = new_denied
            config.setdefault("history",[]).append({"action":action,"owner":owner,"repo":repo,
                                                   "ticket":ticket,"at":int(time.time())})
            policy.put(path,config)
        effective_access = bool(rules["enabled"] is True and gateway.repo_allowed(rules, repo))
        return {
            "ok": True,
            "changed": changed,
            "granted": grant,
            "own_projects": own_projects,
            "effective_access": effective_access,
        }


def main():
    p=argparse.ArgumentParser()
    p.add_argument("action",choices=["status","hold","drain","recover","archive","release","enable","grant-project","revoke-project"])
    p.add_argument("node",help="Node name, or the explicit project name for grant-project and revoke-project")
    p.add_argument("--epoch",default="")
    p.add_argument("--ticket",default="")
    p.add_argument("--verified",action="store_true")
    p.add_argument("--owner",default="")
    p.add_argument("--rid",default="")
    os.umask(0o077)
    if os.geteuid()!=0:
        return 2
    try:
        args = p.parse_args()
        if args.action in ("grant-project","revoke-project"):
            result = project(args.action,args.owner,args.node,args.ticket,args.verified)
        else:
            result = transition(**vars(args))
        print(json.dumps(result))
        return 0
    except (Invalid,policy.Denied) as e:
        print(json.dumps({"ok":False,"error":str(e)}))
    except Exception:
        print(json.dumps({"ok":False,"error":"verification_failed"}))
    return 2


if __name__=="__main__":
    sys.exit(main())
