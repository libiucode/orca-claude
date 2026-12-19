#!/usr/bin/python3 -I
"""Small, single-request host broker. SSH principals never get a Docker socket."""
import concurrent.futures
import contextlib
import hashlib
import importlib.util
import json
import os
import pathlib
import re
import secrets
import signal
import subprocess
import sys
import time

BIN = pathlib.Path(__file__).resolve().parent
sys.path.insert(0, str(BIN))
if not (BIN/"fleet_snapshot.py").exists() and (BIN.parent.parent/"client/fleet_snapshot.py").is_file():
    sys.path.insert(1,str(BIN.parent.parent/"client"))
import fleet_policy as policy
import fleet_summary
import fleet_meter
import fleet_probe as probe
import fleet_sandbox as sandbox
from fleet_snapshot import (ATTACH_DIR, MAX_BYTES, MAX_FILES, MAX_WIRE, Invalid, require,
                            ID, name, unpack, unpack_attachments, OID)

spec = importlib.util.spec_from_file_location("runner", str(BIN/"fleet-run.py"))
runner = importlib.util.module_from_spec(spec)
spec.loader.exec_module(runner)
ROOT = pathlib.Path("/opt/orca-fleet/isolation-v29")
STATE = runner.STATE_DIR
PROTOCOL = "isolated/1"
READ_FIELDS = {"instance", "env_name", "running", "runtime_checked", "eligible", "busy", "lock_active",
               "session_lock_active", "proxy_bridge_ok", "auth_checked", "claude_logged_in", "claude_tier",
               "block_reasons", "active_claude_procs", "active_worker_procs", "idle_tui_procs",
               "in_cooldown", "egress_drift", "egress_baseline_locked",
               "policy_state", "review_required", "quota", "cooldown_until",
               "cooldown_remaining_min", "mem", "cpu", "busy_reason", "tz"}
TASK_KEYS = {"repo", "source_id", "run_id", "node", "prompt", "model", "effort",
             "review", "timeout", "suite", "stream"}
OPTIONAL_TASK_KEYS = {"attachments"}


def encode(obj):
    raw = json.dumps(obj, ensure_ascii=False, allow_nan=False, separators=(",", ":")).encode()
    require(len(raw) <= MAX_WIRE, "size_limit")
    return raw


def command(argv, value=None, timeout=60):
    result = subprocess.run(argv, input=encode(value) if value is not None else b"",
                            capture_output=True, timeout=timeout)
    require(result.returncode == 0 and len(result.stdout) <= MAX_WIRE, "operation_failed")
    return json.loads(result.stdout)


def store(owner, op, **kwargs):
    obj = command(["/usr/bin/setpriv", "--reuid=orcagit", "--regid=orcagit", "--clear-groups",
                   "--no-new-privs", "--bounding-set=-all", "--", "/usr/bin/env", "-i",
                   "HOME=/nonexistent", "PATH=/usr/bin:/bin", "LANG=C.UTF-8",
                   "/usr/bin/python3", "-I", "-B", str(BIN/"fleet_store.py")],
                  {"owner": owner, "operation": op, "args": kwargs}, 120)
    require(obj["ok"], obj.get("error", "delivery_failed"))
    return obj["value"]


def node_cmd(node, op, run_id, value=None):
    require(op in {"start", "read", "clean"})
    return command(["docker", "exec", "-i", "-u", "coder", "-w", "/", "orca-"+policy.validate_node(node),
                    "/usr/bin/python3", "-I", "-B", "/opt/fleet-tools/fleet_task.py", op, run_id], value)


def gate(node, rid, argv=None):
    directory = ROOT/"permits"/policy.validate_node(node)
    path = directory/"permit.json"
    if argv is None:
        with contextlib.suppress(FileNotFoundError):
            os.unlink(path)
    else:
        policy.put(path, {"run_id": rid, "argv": argv}, replace=False, mode=0o640, gid=62001)


def admission_config(owner):
    obj = json.loads((ROOT/"access.json").read_text())
    rules = obj["devices"][name(owner)]
    require(rules["enabled"] is True, "revoked")
    denied = rules.get("denied_repos", [])
    require(type(rules.get("own_projects", False)) is bool and type(rules["repos"]) is list
            and type(rules["nodes"]) is list and type(denied) is list, "invalid_policy")
    return rules


def repo_allowed(rules, repo):
    repo = name(repo)
    denied = rules.get("denied_repos", [])
    if type(denied) is list and repo in denied:
        return False
    return rules.get("own_projects") is True or repo in rules["repos"]


def allow(rules, node=None, repo=None):
    if node is not None:
        require(policy.validate_node(node) in rules["nodes"], "node_denied")
    if repo:
        require(repo_allowed(rules, repo), "repo_denied")


def record_denial(row, owned=""):
    # A timeout blocks this probe only. A confirmed rejection requires a human.
    if (row.get("policy_state") != "ready" or row.get("auth_checked") is not True or
            row.get("claude_logged_in") is not False):
        return
    n = row["instance"]
    try:
        with contextlib.nullcontext() if n == owned else policy.lock(STATE,n):
            current = policy.state(STATE,n)
            if current["status"] == "ready":
                policy.change(STATE,n,"review","auth_unavailable")
                row["policy_state"]="review"
                row["review_required"]=True
                row["block_reasons"] = row["block_reasons"] + ["policy_review"]
    except policy.Denied as exc:
        if str(exc)!="busy":
            raise


def status(rules, owned=""):
    obj = probe.collect(want_cpu=False, fresh=True)
    visible = []
    for x in obj["instances"]:
        if x["instance"] not in rules["nodes"]:
            continue
        row = {k:v for k,v in x.items() if k in READ_FIELDS}
        record_denial(row, owned)
        row["quota"]["stale"] = obj["timestamp"] - row["quota"].get("updated_at", 0) > 1800
        row["eligible"] = policy.eligible(row, obj)
        visible.append(row)
    return {"ok": True, "protocol": PROTOCOL, "timestamp": obj["timestamp"],
            "killswitch_active": obj["killswitch_active"], "mihomo_status": obj["mihomo_status"],
            "instances": visible, "total": len(visible), "ready_idle": sum(x["eligible"] for x in visible)}


def choose(summary, exclude, prefer):
    require(isinstance(exclude, list) and len(exclude) <= 64)
    candidates = [x for x in summary["instances"] if x["eligible"] and x["instance"] not in exclude
                  and (not prefer or x["instance"] == prefer)]
    if not candidates:
        return {"ok": False, "selected": None, "error": "no_eligible_node", "failovers": 0}
    # Once allocated there is no cross-account retry. Load sharing is only for new jobs.
    node = min(candidates, key=lambda v: (v["quota"].get("last_used_at", 0),v["instance"]))
    return {"ok": True, "selected": {"instance":node["instance"], "env_name":node["env_name"]}}


def auth_after_lock(owner, node, repo):
    rules = admission_config(owner)
    allow(rules, node, repo)
    info = status(rules, owned=node)
    item = next((x for x in info["instances"] if x["instance"] == node), None)
    require(item and policy.eligible(item, info, owned=True), "admission_denied")
    return item


def validate_launch(rules, req):
    require(TASK_KEYS <= set(req) <= (TASK_KEYS | OPTIONAL_TASK_KEYS))
    rid = req["run_id"]
    require(isinstance(rid, str) and ID.fullmatch(rid) and rid.startswith("run-"))
    allow(rules, req["node"], req["repo"])
    require(type(req["review"]) is bool and type(req["stream"]) is bool)
    require(type(req["timeout"]) is int and 10 <= req["timeout"] <= 7200, "invalid_timeout")
    require(req["suite"] in ("", "python", "npm", "node", "offline"))
    require(req["effort"] in ("", "low", "medium", "high", "xhigh", "max"))
    require(re.fullmatch(r"(?:[a-zA-Z0-9][a-zA-Z0-9._-]{0,79})?", req["model"]))
    require(isinstance(req["prompt"],str) and 0 < len(req["prompt"].strip()) <= 128000, "bad_prompt")
    require(type(req["repo"]) is str and type(req["source_id"]) is str)
    require((not req["repo"] and not req["source_id"] and not req["suite"]) or
            (req["repo"] and ID.fullmatch(req["source_id"]) and req["source_id"].startswith("src-")),
            "missing_source")
    if "attachments" in req and req["attachments"]:
        unpack_attachments(req["attachments"])
    elif "attachments" in req:
        require(req["attachments"] == [], "invalid_attachment")


def announce_usage(node, rid, exec_res):
    event = exec_res.get("result_ev") or {}
    usage = event.get("usage") or {}
    def count(obj, key):
        n = obj.get(key,0)
        return n if type(n) is int and 0 <= n <= 10**10 else 0
    cache = usage.get("cache_creation") or {}
    one = count(cache,"ephemeral_1h_input_tokens")
    summary = {"node":node, "ts":int(time.time()*1000),
               "input":count(usage,"input_tokens"), "output":count(usage,"output_tokens"),
               "read":count(usage,"cache_read_input_tokens"),
               "short":max(0,count(usage,"cache_creation_input_tokens")-one), "long":one}
    if any(summary[k] for k in ("input","output","read","short","long")):
        # A one-way event key provides deduplication without a session identifier.
        key = hashlib.sha256((node+rid).encode()).hexdigest()
        policy.put(ROOT/"summary"/"events"/node/(key+".json"), summary, replace=False, mode=0o644)


def run_model(req, item):
    mode = "plan" if req["review"] or not req["repo"] else "acceptEdits"
    node, rid = req["node"], req["run_id"]
    where = "/run/fleet-work/" + rid
    argv = runner.session_args(req["model"], req["effort"], mode, req["stream"])
    gate(node, rid, argv[1:])
    try:
        started = time.time()
        runner.update_quota_state(node, touch_last_used=True)
        progress = runner.Progress(quiet=not req["stream"], stream=req["stream"], run_id=rid, t0=started)
        res = runner.run_claude_attempt(
            node, where, req["prompt"], req["model"], req["effort"], mode, req["timeout"], quiet=not req["stream"],
            stream=req["stream"], progress=progress, retry_abort_after=2,
            on_rate=lambda data: runner.update_quota_state(node, data, touch_last_used=True))
        verdict = runner.classify_outcome(res["returncode"], res["result_ev"], res["rate_ev"],
                                          res["stderr"], res["timed_out"], item.get("tz") or "UTC", int(time.time()))
        if res.get("abort_reason") in policy.REVIEWS:
            verdict["status"] = res["abort_reason"]
        return res, verdict
    finally:
        gate(node, rid)


def run_job(owner, req, executor=None):
    validate_launch(admission_config(owner), req)
    node, repo, rid = req["node"], req["repo"], req["run_id"]
    stamp = int(time.time())
    record = {"run_id":rid, "repo":repo, "owner":owner, "instance":node,
              "started_at":runner.utc_iso(stamp), "ok":False, "error":"incomplete_run",
              "failovers":0,"final_env":"us-"+node}
    jobdir = ROOT/"jobs"/owner
    with policy.lock(STATE,node):
        item = auth_after_lock(owner,node,repo)
        policy.put(jobdir/(rid+".json"), record, replace=False)
        rows = []
        attach_rows = req.get("attachments") or []
        attach_files = unpack_attachments(attach_rows) if attach_rows else {}
        if attach_rows:
            record["attachments"] = len(attach_rows)
        if repo:
            bundle = store(owner, "begin", rid=rid, repo=repo, source_id=req["source_id"],
                           node=node, review=req["review"])
            rows = bundle["source"]["files"]
            binding = bundle["binding"]
            record["base"] = binding["base"]
            record["source_id"] = req["source_id"]
            record["scoped"] = bool(binding.get("scope"))
            policy.put(jobdir/(rid+".json"), record)
            if attach_rows:
                prefix = ATTACH_DIR + "/"
                require(not any(r[0] == ATTACH_DIR or r[0].startswith(prefix) for r in rows),
                        "attachment_path_conflict")
                repo_files = unpack(rows, scan=False)
                combined_bytes = sum(len(v[1]) for v in repo_files.values()) + sum(len(v[1]) for v in attach_files.values())
                require(len(repo_files) + len(attach_files) <= MAX_FILES and combined_bytes <= MAX_BYTES,
                        "size_limit")
        start_rows = rows + attach_rows if attach_rows else rows
        policy.change(STATE,node,"running","task",rid)
        prepared = False
        have_copy = False
        completed = False
        result = ""
        try:
            node_cmd(node,"start",rid,start_rows)
            prepared = True
            res, verdict = (executor or run_model)(req,item)
            policy.handle_verdict(STATE,node,rid,verdict)
            record["error"] = verdict["status"] if verdict["status"] != "success" else ""
            result = runner.redact_secrets((res.get("result_ev") or {}).get("result") or "", 1000000)
            try:
                announce_usage(node,rid,res)
                if executor is None:
                    fleet_summary.publish()
            except Exception:
                record["telemetry_pending"] = True
            if repo:
                new_rows = node_cmd(node,"read",rid)
                if attach_rows:
                    prefix = ATTACH_DIR + "/"
                    new_rows = [r for r in new_rows if not (r[0] == ATTACH_DIR or r[0].startswith(prefix))]
                if verdict["status"] != "success":
                    if new_rows != rows:
                        # Private recovery area, never exposed to reporting or another node.
                        policy.put(ROOT/"recovery"/owner/(rid+".json"),new_rows,replace=False)
                        record["pending_recovery"] = True
                    have_copy = True
                else:
                    try:
                        delivered = store(owner,"finish",rid=rid,repo=repo,node=node,rows=new_rows)
                        require(delivered["run_id"] == rid and delivered["node"] == node and
                                delivered["repo"] == repo and delivered["base"] == binding["base"] and
                                delivered["source_id"] == req["source_id"] and OID.fullmatch(delivered["full_sha"]),
                                "receipt_mismatch")
                        record["relay_sync"] = dict(delivered, synced=True)
                        have_copy = True
                    except Exception:
                        policy.put(ROOT/"recovery"/owner/(rid+".json"),new_rows,replace=False)
                        have_copy = True
                        record["pending_recovery"] = True
                        record["error"] = "delivery_failed"
                    if req["suite"] and not record["error"]:
                        test = sandbox.run(admission_config(owner)["test_image"], new_rows, req["suite"])
                        record["test"] = test
                        if not test["ok"]:
                            record["error"] = "test_failed"
            else:
                have_copy = True
            record["ok"] = not record["error"]
            if record["ok"] and result:
                # Separate a report from the log. A lost client connection must not
                # require repeating a model invocation or granting another node access.
                policy.put(ROOT/"results"/owner/(rid+".json"),
                           {"run_id":rid,"result":result}, replace=False)
                record["report_saved"] = True
            completed = True
        except (Exception, runner.InterruptedBySignal, KeyboardInterrupt) as exc:
            record["error"] = "incomplete_run"
            if prepared and not have_copy and repo:
                try:
                    rec_rows = node_cmd(node,"read",rid)
                    if attach_rows:
                        prefix = ATTACH_DIR + "/"
                        rec_rows = [r for r in rec_rows if not (r[0] == ATTACH_DIR or r[0].startswith(prefix))]
                    policy.put(ROOT/"recovery"/owner/(rid+".json"),rec_rows,replace=False)
                    record["pending_recovery"] = True
                    have_copy = True
                except Exception:
                    pass
        finally:
            if prepared and (have_copy or not repo):
                try:
                    node_cmd(node,"clean",rid)
                except Exception:
                    completed = False
                    record.update(ok=False, error="cleanup_failed")
            record["duration_sec"] = int(time.time())-stamp
            policy.put(jobdir/(rid+".json"), record)
            if policy.state(STATE,node).get("status") == "running":
                if not completed or record.get("pending_recovery"):
                    policy.change(STATE,node,"review","delivery_recovery" if prepared else "incomplete_run",rid)
                else:
                    policy.change(STATE,node,"ready","finished",rid)
        reply = dict(record)
        reply.pop("owner",None)
        if reply["ok"]:
            reply["result"] = result
        reply["quota_after"] = probe.normalize_quota(probe.load_state("quota.json").get(node),int(time.time()))
        reply["quota_after"]["stale"] = int(time.time()) - reply["quota_after"]["updated_at"] > 1800
        reply["review_required"] = policy.state(STATE,node)["status"] != "ready"
        return reply


def request(owner, obj):
    require(type(obj) is dict and set(obj) == {"action","args"} and type(obj["args"]) is dict)
    action, req = obj["action"], obj["args"]
    rules = admission_config(owner)
    if action == "status" and not req:
        return status(rules)
    if action == "status" and set(req)=={"fresh"} and req["fresh"] is True:
        try:
            refresh = fleet_meter.refresh(rules["nodes"])
            unavailable = [r["node"] for r in refresh["failed"]]
        except Exception:
            unavailable = list(rules["nodes"])
        result = status(admission_config(owner))
        for row in result["instances"]:
            row["quota"]["refresh_ok"] = row["instance"] not in unavailable
            if not row["quota"]["refresh_ok"]:
                row["quota"]["stale"] = True
        return result
    if action == "pick" and set(req) == {"exclude","prefer"}:
        return choose(status(rules),req["exclude"],req["prefer"])
    if action == "upload" and set(req) in ({"rid","repo","src"},{"rid","repo","src","scope"}):
        allow(rules,repo=name(req["repo"]))
        return {"ok":True,**store(owner,action,**req)}
    if action == "run":
        return run_job(owner,req)
    if action == "fetch" and set(req) == {"rid","repo","node"}:
        allow(rules,node=req["node"],repo=req["repo"])
        require(ID.fullmatch(req["rid"]) and req["rid"].startswith("run-"))
        meta = json.loads((ROOT/"jobs"/owner/(req["rid"]+".json")).read_text())
        require(meta["instance"]==req["node"] and meta["repo"]==req["repo"] and
                meta["owner"]==owner and meta.get("relay_sync",{}).get("synced") is True, "unconfirmed_result")
        out = store(owner,action,**req)
        require(meta["relay_sync"]["full_sha"]==out["full_sha"],"receipt_mismatch")
        return {"ok": True,"receipt":out,"scoped":meta.get("scoped",False)}
    if action == "repos" and not req:
        return {"ok": True, "repos":[m for m in store(owner,"records") if
                      repo_allowed(rules, m["repo"])]}
    if action in ("run_info","result") and set(req) == {"rid"}:
        rid = req["rid"]
        require(ID.fullmatch(rid) and rid.startswith("run-"))
        row = json.loads((ROOT/"jobs"/owner/(rid+".json")).read_text())
        allow(rules, row["instance"], row["repo"])
        require(row.pop("owner") == owner and row["run_id"] == rid)
        if action=="result":
            require(row.get("ok") and row.get("report_saved"),"report_unavailable")
            value = json.loads((ROOT/"results"/owner/(rid+".json")).read_text())
            require(value["run_id"]==rid,"report_mismatch")
            return {"ok":True,"run_id":rid,"result":value["result"]}
        return {"ok":True,"record":row}
    if action == "runs" and not req:
        rows=[]
        for f in sorted((ROOT/"jobs"/owner).glob("run-*.json"), reverse=True)[:100]:
            meta=json.loads(f.read_text())
            if meta["instance"] in rules["nodes"] and (not meta["repo"] or repo_allowed(rules, meta["repo"])):
                meta.pop("owner",None)
                rows.append(meta)
        return {"ok":True,"runs":rows}
    raise policy.Denied("operation_denied")


def admin_cli(argv):
    # The emergency operator uses the same gate and may not submit arbitrary launch flags.
    if len(argv)!=2 or argv[0]!="--device":
        print(json.dumps({"ok":False,"error":"use_isolated_client"}))
        return 2
    return entry(argv[1])


def entry(owner):
    os.umask(0o077)
    def stop(sig, frame):
        raise runner.InterruptedBySignal(sig)
    for sig in (signal.SIGHUP,signal.SIGTERM,signal.SIGINT):
        signal.signal(sig,stop)
    try:
        raw = sys.stdin.buffer.read(MAX_WIRE+1)
        require(0 < len(raw) <= MAX_WIRE)
        value = request(name(owner), json.loads(raw))
    except (Invalid, policy.Denied) as exc:
        value = {"ok":False, "error":str(exc)}
    except BaseException:
        value = {"ok":False,"error":"operation_failed"}
    print(json.dumps(value,ensure_ascii=False,separators=(",",":"),allow_nan=False))
    return 0 if value.get("ok") else 2


if __name__ == "__main__":
    sys.exit(admin_cli(sys.argv[1:]))
