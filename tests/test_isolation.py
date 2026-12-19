"""Real Git objects, isolated directories, fake auth. No external access."""
import copy
import hashlib
import json
import os
import pathlib
import shutil
import subprocess
import sys
import tempfile
import time
import signal
import unittest
from unittest.mock import patch, Mock
from contextlib import ExitStack

BASE = pathlib.Path(__file__).resolve().parents[1]
sys.path[:0] = [str(BASE/"client"), str(BASE/"server"/"bin")]
import fleet_gateway as gw
import fleet_client as cli
import fleet_admin as admin
import fleet_policy as policy
import fleet_snapshot as snap
import fleet_store
import fleet_task
import fleet_firewall as fw
import fleet_profile as profile
import fleet_meter as meter


class IsolationTest(unittest.TestCase):
    def setUp(self):
        st = ExitStack()
        self.addCleanup(st.close)
        self.root=pathlib.Path(st.enter_context(tempfile.TemporaryDirectory()))
        self.repo=self.root/"demo"
        self.repo.mkdir()
        self.state=self.root/"state"
        for k,v in [(gw,{"ROOT":self.root,"STATE":self.state}),
                    (gw.probe,{"STATE_DIR":self.state}),
                    (gw.runner,{"STATE_DIR":self.state,"QUOTA_FILE":self.state/"quota.json",
                                "QUOTA_LOCK":self.state/"quota.lock"})]:
            st.enter_context(patch.multiple(k,**v))
        self.owner="device-1"
        self.nodes=["claude-1","claude-2"]
        for n in self.nodes:
            policy.change(self.state,n,"ready","seed",create=True)
        self.rules={"enabled":True,"nodes":self.nodes,"repos":["demo"]}
        policy.put(self.root/"access.json",{"nodes":self.nodes,"devices":{self.owner:self.rules}})
        self.mock=st.enter_context(patch.object(gw,"auth_after_lock",return_value={"tz":"UTC"}))
        self.node_commands=st.enter_context(patch.object(gw,"node_cmd",side_effect=self.node))
        st.enter_context(patch.object(gw,"store",side_effect=self.store))
        self.git("init","-q")
        self.git("config","user.email","fixture@example.invalid")
        self.git("config","user.name","Fixture")
        for n in ("a","zero","a.txt","src/tmp.py","src/main.py","中文.md","é.txt"):
            f=self.repo/n
            f.parent.mkdir(exist_ok=True)
            f.write_text("yes\n" if n!="zero" else "")
        self.git("add","-A")
        self.git("commit","-qm","seed")
        self.git("branch","-M","main")
        (self.repo/"old-wip").write_text("not tracked")
        self.src=cli.source(self.repo)
        self.sid=cli.new_id("src")
        cli.pin_source(self.repo,self.src,self.sid)
        self.store(self.owner,"upload",rid=self.sid,repo="demo",src=self.src)
        self.job={"node":"claude-1","repo":"demo","source_id":self.sid,"run_id":cli.new_id("run"),
                  "prompt":"secret-task-text","effort":"","model":"","suite":"","review":False,"stream":False,"timeout":60}

    def git(self,*args):
        return cli.gittext(self.repo,*args)

    def store(self,owner,op,**kwargs):
        return getattr(fleet_store.Store(self.root/"store",owner),op)(**kwargs)

    def node(self,n,op,rid,value=None):
        if op=="start":
            assert not (self.root/n).exists()
            fleet_task.materialize(self.root/n,value)
        elif op=="read":
            return fleet_task.capture(self.root/n)
        elif op=="clean":
            shutil.rmtree(self.root/n)
        else:
            raise AssertionError(op)
        return {"ok":True}

    def edit(self,req,item):
        p=self.root/req["node"]
        (p/"zero").unlink()
        (p/"a.txt").write_text(req["node"])
        (p/"new.sh").write_text("echo safe")
        (p/"new.sh").chmod(0o700)
        return {"result_ev":{"result":"ok"}},{"status":"success"}

    def fetch(self,job):
        return self.store(self.owner,"fetch",rid=job["run_id"],node=job["node"],repo="demo")

    def test_reverse_results_and_retrieve_twice(self):
        older=self.job
        newer=dict(self.job, node=self.nodes[1],run_id=cli.new_id("run"))
        for job in (newer,older):
            returned=gw.run_job(self.owner,job,self.edit)
            self.assertTrue(returned["ok"],returned)
            receipt=self.fetch(job)
            for _ in (0,1):
                branch=cli.publish(self.repo,self.src,receipt,"demo",job["run_id"],job["node"],returned["relay_sync"]["full_sha"])
            self.assertEqual(self.git("show",branch+":a.txt"),job["node"])
            self.assertNotIn("old-wip",self.git("ls-tree","-r","--name-only",branch))
            self.assertNotIn("zero",self.git("ls-tree","-r","--name-only",branch))
            self.assertEqual(self.git("rev-parse",branch+"^"),self.src["base"])
        self.assertEqual(self.git("status","--porcelain"),"?? old-wip")
        self.assertEqual(self.git("rev-parse","main"),self.src["base"])
        self.assertEqual(len(self.git("branch","--list","us-fleet/*").splitlines()),2)

    def test_scoped_snapshot_overlay_and_omitted_files(self):
        (self.repo/".env").write_text("local-only")
        self.git("add",".env")
        self.git("commit","-qm","private fixture")
        with self.assertRaises(snap.Invalid):
            cli.source(self.repo)
        for scope in [["src/*"],["."],[".."],[".env"],["nonexistent"],["a.txt","missing"]]:
            with self.assertRaises(snap.Invalid):
                cli.source(self.repo,scope=scope)
        scope=["src","a.txt"]
        src=cli.source(self.repo,scope=scope)
        self.assertEqual(set(snap.verify_source(src)),{"src/main.py","src/tmp.py","a.txt"})
        sid=cli.new_id("src")
        cli.pin_source(self.repo,src,sid,scope)
        self.store(self.owner,"upload",rid=sid,repo="demo",src=src,scope=scope)
        def edit(req, item):
            d=self.root/req["node"]
            self.assertFalse((d/".env").exists())
            (d/"src/main.py").unlink()
            (d/"src/other.txt").write_text("new")
            (d/"a.txt").write_text("changed")
            return {"result_ev":{"result":"edit"}},{"status":"success"}
        job=dict(self.job, source_id=sid)
        out=gw.run_job(self.owner,job,edit)
        self.assertTrue(out["ok"])
        self.assertTrue(out["scoped"])
        sha=out["relay_sync"]["full_sha"]
        rid=job["run_id"]
        def call(cfg,action,**kw):
            return gw.request(self.owner,dict(action=action,args=kw))
        with patch.object(cli,"ssh",side_effect=call):
            branch=cli.fetch({},self.repo,"demo",rid,job["node"],sha,sid)
            self.assertEqual(cli.fetch({},self.repo,"demo",rid,job["node"],sha,sid),branch)
            self.assertEqual(self.git("show",branch+":.env"),"local-only")
            self.assertEqual(self.git("rev-parse",branch+"^"),src["base"])
            self.assertEqual(self.git("diff","--no-renames","--name-only","HEAD",branch).splitlines(),
                             ["a.txt","src/main.py","src/other.txt"])
            self.assertNotEqual(self.git("rev-parse",branch),sha)
            self.git("update-ref","-d","refs/orca-scopes/"+sid)
            with self.assertRaises(snap.Invalid):
                cli.fetch({},self.repo,"demo",rid,job["node"],sha,sid)

    def test_scope_no_writes_to_omitted_files(self):
        scope=["src"]
        src=cli.source(self.repo,scope=scope)
        sid=cli.new_id("src")
        rid=self.job["run_id"]
        with self.assertRaises(snap.Invalid):
            self.store(self.owner,"upload",rid=sid,repo="demo",src=self.src,scope=scope)
        self.store(self.owner,"upload",rid=sid,repo="demo",src=src,scope=scope)
        job=self.store(self.owner,"begin",rid=rid,repo="demo",source_id=sid,
                       node=self.nodes[0],review=False)
        before=snap.verify_source(src)
        for outside in ("a.txt","src2/file.txt","other","orphan/file"):
            modified={**before,outside:("100644",b"unrelated")}
            with self.assertRaisesRegex(snap.Invalid,"outside_scope"):
                self.store(self.owner,"finish",rid=rid,repo="demo",node=self.nodes[0],rows=snap.pack(modified))
            row=snap.receipt(job["binding"],before,modified,int(time.time()))
            with self.assertRaisesRegex(snap.Invalid,"outside_scope"):
                cli.publish(self.repo,src,row,"demo",rid,self.nodes[0],row["full_sha"],scope)
        with self.assertRaisesRegex(snap.Invalid,"case_collision"):
            self.store(self.owner,"finish",rid=rid,repo="demo",node=self.nodes[0],
                       rows=snap.pack({**before,"SRC/sibling":("100644",b"test")}))
        self.assertFalse(self.git("branch","--list","us-fleet/*"))

    def test_receipt_and_content_tamper(self):
        rid=self.job["run_id"]
        self.assertTrue(gw.run_job(self.owner,self.job,self.edit)["ok"])
        original=self.fetch(self.job)
        for bad in [dict(original,base="0"*40),dict(original,node="claude-2"),
                    dict(original,removed=[]),dict(original,files=[]),dict(original,repo="x")]:
            with self.assertRaises(snap.Invalid):
                cli.publish(self.repo,self.src,bad,"demo",rid,"claude-1",original["full_sha"])
        self.assertEqual(self.git("branch","--list","us-fleet/*"),"")
        p=self.root/"store"/self.owner/"receipts"/(rid+".json")
        p.unlink()
        with self.assertRaisesRegex(snap.Invalid,"missing_receipts"):
            self.fetch(self.job)

    def test_noop_and_review(self):
        job=dict(self.job,review=True)
        self.assertTrue(gw.run_job(self.owner,job,lambda *_:({},{"status":"success"}))["ok"])
        r=self.fetch(self.job)
        self.assertFalse(r["changed"])
        self.assertEqual(r["full_sha"],self.src["base"])
        other=dict(job,run_id=cli.new_id("run"))
        self.assertFalse(gw.run_job(self.owner,other,self.edit)["ok"])
        self.assertTrue((self.root/"recovery"/self.owner/(other["run_id"]+".json")).exists())
        self.assertEqual(policy.state(self.state,self.nodes[0])["status"],"review")

    def test_wrong_node_device_and_replay(self):
        rid=self.job["run_id"]
        self.assertTrue(gw.run_job(self.owner,self.job,self.edit)["ok"])
        for op,n,device in [("fetch","claude-2",self.owner),("fetch","claude-1","other"),
                            ("finish","claude-2",self.owner),("finish","claude-1",self.owner)]:
            with self.assertRaises(snap.Invalid):
                self.store(device,op,rid=rid,repo="demo",node=n,**({"rows":[]} if op=="finish" else {}))
        with self.assertRaises(FileExistsError):
            gw.run_job(self.owner,self.job,self.edit)
        self.assertEqual(self.node_commands.call_count,3)

    def test_review_after_error_and_manual_reset(self):
        for text,code in [("Account is on hold",403),("sign_in_not_permitted",403),
                          ("credit balance is too low",429),("authentication_error",401)]:
            verdict=gw.runner.classify_outcome(1,{"is_error":True,"result":text,"api_error_status":code},None,"",False,"UTC",int(time.time()))
            self.assertIn(verdict["status"],policy.REVIEWS)
            self.assertFalse(verdict["failover"])
            rid=cli.new_id("run")
            executor=Mock(return_value=({},verdict))
            out=gw.run_job(self.owner,dict(self.job,run_id=rid),executor)
            self.assertFalse(out["ok"])
            self.assertEqual(out["failovers"],0)
            self.assertEqual(executor.call_count,1)
            self.assertEqual({x.args[0] for x in self.node_commands.call_args_list},{"claude-1"})
            with patch.object(policy.time,"time",return_value=time.time()+25*3600):
                policy.put(self.state/"cooldowns.json",{})
                state=policy.state(self.state,"claude-1")
                self.assertEqual(state["status"],"review")
                with self.assertRaises(policy.Denied):
                    policy.change(self.state,"claude-1","ready","timer")
                with self.assertRaises(policy.Denied):
                    policy.release_review(self.state,"claude-1",state["epoch"],"demo-123",False)
                policy.release_review(self.state,"claude-1",state["epoch"],"demo-123",True)
                policy.change(self.state,"claude-1","ready","verified")
        self.assertFalse(any("secret-task-text" in f.read_text() for f in (self.root/"jobs").rglob("*.json")))

    def test_lock_competition(self):
        executor=Mock()
        with policy.lock(self.state,"claude-1"):
            with self.assertRaises(policy.Denied):
                gw.run_job(self.owner,self.job,executor)
        executor.assert_not_called()
        with policy.lock(self.state,"claude-1"):
            self.assertTrue(gw.probe.check_lock_active("claude-1")[0])
        self.assertFalse(gw.probe.check_lock_active("claude-1")[0])

    def test_corrupt_lock_and_expired_auth(self):
        f=policy.state_file(self.state,"claude-1")
        f.write_text("{")
        self.assertEqual(policy.state(self.state,"claude-1")["status"],"unknown")
        with self.assertRaises(policy.Denied):
            policy.change(self.state,"claude-1","running","task",self.job["run_id"])
        f.unlink()
        self.assertEqual(policy.state(self.state,"claude-1")["status"],"unknown")
        q=gw.probe.normalize_quota({"five_hour_pct":99,"five_hour_resets_at":1},time.time())
        self.assertIsNone(q["five_hour_pct"])

    def test_quota_no_relay_and_full_week(self):
        t=int(time.time())
        event={"rate_limit_info":{"status":"rejected","rateLimitType":"seven_day","resetsAt":t+6*86400}}
        verdict=gw.runner.classify_outcome(1,None,event,"",False,"UTC",t)
        gw.run_job(self.owner,self.job,lambda *_:({},verdict))
        self.assertGreaterEqual(policy.quota_hold(self.state,"claude-1"),6*86400)
        self.assertEqual(policy.quota_hold(self.state,"claude-2"),0)

    def test_untracked_wip_and_leftover(self):
        self.assertNotIn("old-wip",snap.verify_source(self.src))
        (self.repo/"a.txt").write_text("dirty")
        with self.assertRaises(snap.Invalid):
            cli.source(self.repo)
        wip=cli.source(self.repo,True)
        self.assertNotEqual(self.src["base"],wip["base"])
        self.assertEqual(snap.verify_source(wip)["a.txt"][1],b"dirty")
        self.assertEqual(self.git("rev-parse","HEAD"),self.src["base"])
        self.assertTrue(gw.run_job(self.owner,self.job,self.edit)["ok"])
        def again(job,item):
            self.assertFalse((self.root/job["node"]/"new.sh").exists())
            return {},{"status":"success"}
        self.assertTrue(gw.run_job(self.owner,dict(self.job,run_id=cli.new_id("run")),again)["ok"])

    def test_path_limits_and_special_files(self):
        for key in ["../a","/a","a\\b",".Git/config","a/.env","a/.claude/settings.json",
                    "x/.mcp.json","x/CON.txt","a/..","id_rsa","foo.key","a//b"]:
            with self.assertRaises(snap.Invalid,msg=key):
                snap.safe_path(key)
        with self.assertRaises(snap.Invalid):
            snap.unpack(snap.pack({"a":("100644",b"-----BEGIN "+b"PRIVATE KEY-----")}))
        with self.assertRaises(snap.Invalid):
            snap.unpack([["t","100644",""],["T","100644",""]])
        tmp=self.root/"tmp"
        tmp.mkdir()
        (tmp/"x").symlink_to(self.repo/"a.txt")
        with self.assertRaises(snap.Invalid):
            fleet_task.capture(tmp)
        (tmp/"x").unlink()
        os.link(self.repo/"a.txt",tmp/"y")
        with self.assertRaises(snap.Invalid):
            fleet_task.capture(tmp)

    def test_failure_to_store_is_recoverable(self):
        def fn(owner,op,**kwargs):
            if op=="finish":
                raise OSError("offline")
            return self.store(owner,op,**kwargs)
        with patch.object(gw,"store",side_effect=fn):
            out=gw.run_job(self.owner,self.job,self.edit)
        self.assertEqual(out["error"],"delivery_failed")
        self.assertFalse(out["ok"])
        self.assertTrue(out["pending_recovery"])
        self.assertTrue(out["review_required"])

        rid=self.job["run_id"]
        args={"rid":rid,"node":self.job["node"],"repo":"demo"}
        with self.assertRaises(snap.Invalid):
            gw.request(self.owner,{"action":"fetch","args":args})
        receipt=admin.transition("recover",args["node"],owner=self.owner,rid=rid)
        self.assertTrue(receipt["ok"])
        restored=gw.request(self.owner,{"action":"fetch","args":args})["receipt"]
        self.assertEqual(restored["full_sha"],receipt["full_sha"])
        self.assertEqual(policy.state(self.state,args["node"])["status"],"review")
        self.assertEqual(self.git("rev-parse","HEAD"),self.src["base"])

    def test_review_archive_has_no_publication_or_unblock(self):
        def fail(job,item):
            self.edit(job,item)
            return {},{"status":"auth_or_ban"}
        x=gw.run_job(self.owner,self.job,fail)
        self.assertTrue(x["pending_recovery"])
        n=self.job["node"]
        rid=self.job["run_id"]
        state=policy.state(self.state,n)
        args=dict(owner=self.owner,epoch=state["epoch"],rid=rid,ticket="case-419")
        with self.assertRaises(snap.Invalid):
            admin.transition("archive",n,**args)
        self.assertTrue(admin.transition("archive",n,verified=True,**args)["ok"])
        self.assertEqual(policy.state(self.state,n),state)
        self.assertTrue((self.root/"recovery"/self.owner/(rid+".json")).exists())
        with self.assertRaises(snap.Invalid):
            self.fetch(self.job)

    def test_report_retrieval_checks_current_acl(self):
        rid=self.job["run_id"]
        self.assertTrue(gw.run_job(self.owner,self.job,self.edit)["ok"])
        req={"action":"result","args":{"rid":rid}}
        self.assertEqual(gw.request(self.owner,req)["result"],"ok")
        self.assertNotIn("result",gw.request(self.owner,dict(req,action="run_info"))["record"])
        for rule in (dict(self.rules,enabled=False),dict(self.rules,nodes=[]),dict(self.rules,repos=[])):
            policy.put(self.root/"access.json",{"devices":{self.owner:rule}})
            with self.assertRaises(snap.Invalid):
                gw.request(self.owner,req)
        self.assertEqual(self.node_commands.call_count,3)

    def test_root_only_explicit_project_operations(self):
        owner=self.owner
        with self.assertRaises(snap.Invalid):
            admin.project("grant-project",owner,"demo2","TICKET1",False)
        with self.assertRaises(snap.Invalid):
            admin.project("grant-project",owner,"../shared","TICKET1",True)
        with self.assertRaises(policy.Denied):
            gw.request(owner,{"action":"grant-project","args":{"repo":"demo2"}})
        with self.assertRaises(snap.Invalid):
            gw.allow(gw.admission_config(owner),repo="demo2")
        self.assertTrue(admin.project("grant-project",owner,"demo2","TICKET1",True)["changed"])
        self.assertFalse(admin.project("grant-project",owner,"demo2","TICKET2",True)["changed"])
        gw.allow(gw.admission_config(owner),repo="demo2")
        self.assertFalse(admin.project("revoke-project",owner,"demo2","TICKET3",True)["granted"])
        with self.assertRaises(snap.Invalid):
            gw.allow(gw.admission_config(owner),repo="demo2")
        path = self.root/"access.json"
        config = json.loads(path.read_text())
        self.assertEqual([x["ticket"] for x in config["history"]],["TICKET1","TICKET3"])
        config["devices"][owner]["own_projects"]="yes"
        policy.put(path,config)
        with self.assertRaises(snap.Invalid):
            gw.admission_config(owner)
        config["devices"][owner]["own_projects"]=True
        policy.put(path,config)
        own_rules = gw.admission_config(owner)
        gw.allow(own_rules, repo="any-local-project")
        with self.assertRaises(snap.Invalid):
            gw.allow(own_rules, repo="../escape")

    def test_own_projects_revoke_adds_denied_repos_and_grant_restores_access(self):
        owner = self.owner
        rid = self.job["run_id"]
        # 1. Legacy access.json without denied_repos field + own_projects=True works
        policy.put(self.root / "access.json", {
            "nodes": self.nodes,
            "devices": {owner: {"enabled": True, "nodes": self.nodes, "own_projects": True, "repos": []}},
        })
        self.assertTrue(gw.run_job(owner, self.job, self.edit)["ok"])
        self.assertEqual(gw.request(owner, {"action": "result", "args": {"rid": rid}})["result"], "ok")
        self.assertTrue(gw.request(owner, {"action": "fetch", "args": {"rid": rid, "repo": "demo", "node": "claude-1"}})["ok"])

        # 2. revoke-project on own_projects=True writes denied_repos and immediately blocks result/fetch/work
        rev = admin.project("revoke-project", owner, "demo", "TICKET-REV-1", True)
        self.assertEqual(rev, {
            "ok": True,
            "changed": True,
            "granted": False,
            "own_projects": True,
            "effective_access": False,
        })
        # Idempotent second revoke reports changed=False, effective_access=False
        rev2 = admin.project("revoke-project", owner, "demo", "TICKET-REV-2", True)
        self.assertFalse(rev2["changed"])
        self.assertFalse(rev2["effective_access"])
        cfg_after_rev = json.loads((self.root / "access.json").read_text())
        self.assertEqual(cfg_after_rev["devices"][owner]["denied_repos"], ["demo"])

        for req in (
            {"action": "result", "args": {"rid": rid}},
            {"action": "run_info", "args": {"rid": rid}},
            {"action": "fetch", "args": {"rid": rid, "repo": "demo", "node": "claude-1"}},
            {"action": "upload", "args": {"rid": cli.new_id("src"), "repo": "demo", "src": self.src}},
        ):
            with self.assertRaisesRegex(snap.Invalid, "repo_denied"):
                gw.request(owner, req)
        with self.assertRaisesRegex(snap.Invalid, "repo_denied"):
            gw.validate_launch(gw.admission_config(owner), dict(self.job, run_id=cli.new_id("run")))
        # Unrelated own projects remain allowed
        gw.allow(gw.admission_config(owner), repo="other-own-repo")

        # 3. grant-project removes repo from denied_repos and restores result/fetch/work
        gr = admin.project("grant-project", owner, "demo", "TICKET-GR-1", True)
        self.assertEqual(gr, {
            "ok": True,
            "changed": True,
            "granted": True,
            "own_projects": True,
            "effective_access": True,
        })
        cfg_after_gr = json.loads((self.root / "access.json").read_text())
        self.assertEqual(cfg_after_gr["devices"][owner]["denied_repos"], [])
        self.assertEqual(gw.request(owner, {"action": "result", "args": {"rid": rid}})["result"], "ok")
        self.assertTrue(gw.request(owner, {"action": "fetch", "args": {"rid": rid, "repo": "demo", "node": "claude-1"}})["ok"])
        gw.validate_launch(gw.admission_config(owner), dict(self.job, run_id=cli.new_id("run")))

    def test_fresh_meter_failure_preserves_sample_time(self):
        n=self.nodes[0]
        self.rules["nodes"]=[n]
        policy.put(self.root/"access.json",{"nodes":self.nodes,"devices":{self.owner:self.rules}})
        result={"instances":[{"instance":n,"quota":{"updated_at":12,"stale":False}}]}
        with patch.object(gw,"status",return_value=result),patch.object(meter,"refresh",side_effect=TimeoutError) as probe:
            row=gw.request(self.owner,{"action":"status","args":{"fresh":True}})["instances"][0]
            self.assertEqual(row["quota"],{"updated_at":12,"stale":True,"refresh_ok":False})
            probe.assert_called_once_with([n])
            with self.assertRaises(policy.Denied):
                gw.request(self.owner,{"action":"status","args":{"fresh":1}})
        self.node_commands.assert_not_called()

    def test_quota_scope_and_no_model_fallback(self):
        now=int(time.time())
        policy.put(self.state/"quota.json",{})
        sample={"updated_at":now, "five_hour_pct":12, "five_hour_resets_at":now+3600,
                "five_hour_status":"allowed"}
        with patch.multiple(meter.summary,DATA=self.state,DEST=self.root/"summary"),patch.object(
                meter,"read",return_value=sample) as read:
            out=meter.refresh([self.nodes[1]])
            self.assertEqual(out["nodes"],1)
            read.assert_called_once_with(self.nodes[1])
            with self.assertRaises(ValueError):
                meter.refresh(["claude-99"])
            read.return_value=None
            self.assertFalse(meter.refresh([self.nodes[1]])["ok"])
            saved=json.loads((self.root/"summary/quota.json").read_text())
            self.assertEqual(saved[self.nodes[1]]["updated_at"],now)
            self.assertNotIn(self.nodes[0],saved)
        self.node_commands.assert_not_called()

    def test_profile_rejects_unconfined_and_legacy_secrets(self):
        n=self.nodes[0]
        image="sha256:"+"d"*64
        old=dict(container_name="orca-"+n,networks=["z_claude_isolated"],
                 environment=["DISABLE_AUTOUPDATER=1","NODE_USE_ENV_PROXY=1"],ports=["127.0.0.1:2222:2222"],
                 volumes=["/old/shared:/git-relay"])
        new=profile.worker(old,n,image,"192.0.2.3",root=self.root)
        self.assertTrue(new["read_only"])
        self.assertNotIn("/git-relay",str(new["volumes"]))
        for changed in [dict(environment=["BAD=1"]),dict(devices=["unexpected"]),dict(ports=["2222:2222"])]:
            with self.assertRaises(ValueError):
                profile.worker(dict(old,**changed),n,image,"192.0.2.3",root=self.root)
        data=dict(name="/orca-"+n,image=image,privileged=False,read_only=True,init=True,
                  pid="",ipc="private",devices=None,group_add=None,volumes_from=None,
                  extra_hosts=None,security=["no-new-privileges:true"],pids=512,memory=2**30,nano_cpus=10**9,
                  drop=["ALL"],add=new["cap_add"],ports={"2222/tcp":[{"HostIp":"127.0.0.1"}]},
                  tmpfs=dict(x.split(":",1) for x in new["tmpfs"]),
                  mounts=[dict(Type="bind",Destination=key,Source=src,RW=rw) for key,(src,rw)
                          in profile.mounts(n,self.root).items()])
        conf={"image":image,"workers":{"orca-"+n:"192.0.2.3"}}
        self.assertTrue(profile.verify_state(n,data,conf,self.root))
        big=dict(data,memory=4*1024**3)
        self.assertFalse(profile.verify_state(n,big,conf,self.root))
        pinned=dict(conf,memory_bytes={"orca-"+n:profile.memory_limit("4g")})
        self.assertTrue(profile.verify_state(n,big,pinned,self.root))
        self.assertFalse(profile.verify_state(n,data,pinned,self.root))
        self.assertFalse(profile.verify_state(n,big,dict(conf,memory_bytes={}),self.root))
        with self.assertRaises(ValueError):
            profile.worker(dict(old,mem_limit="5g"),n,image,"192.0.2.3",root=self.root)
        data["security"].append("seccomp=unconfined")
        self.assertFalse(profile.verify_state(n,data,conf,self.root))

    def test_unverified_login_blocks_without_false_manual_hold(self):
        n=self.nodes[0]
        row={"instance":n,"policy_state":"ready","claude_logged_in":False,"block_reasons":["not_logged_in"]}
        gw.record_denial(row)
        self.assertEqual(policy.state(self.state,n)["status"],"ready")
        row["auth_checked"]=True
        with policy.lock(self.state,n):
            gw.record_denial(row)
            self.assertEqual(policy.state(self.state,n)["status"],"ready")
            gw.record_denial(row,n)
        self.assertEqual(policy.state(self.state,n)["status"],"review")
        self.assertTrue(row["review_required"])
        self.assertEqual(policy.state(self.state,self.nodes[1])["status"],"ready")

    def test_quota_warnings_are_independent_of_admission(self):
        q={"updated_at":1700000000,"five_hour_pct":0,"seven_day_pct":13,"stale":False}
        rows=[dict(instance=name,eligible=True,policy_state="ready",quota=dict(q))
              for name in ("claude-1","claude-2","claude-3","claude-4")]
        data=dict(protocol="isolated/1",killswitch_active=True,mihomo_status="running",
                  total=4,ready_idle=4,instances=rows)
        self.assertEqual(cli.doctor(data,[])["warn"],0)
        rows[0]["quota"]["stale"]=True
        rows[1]["quota"]["refresh_ok"]=False
        rows[2]["quota"]["seven_day_pct"]=None
        rows[3]["quota"]={}
        out=cli.doctor(data,[])
        self.assertTrue(out["ok"])
        self.assertEqual((out["pass"],out["fail"],out["warn"]),(5,0,4))
        warnings=[x for x in out["checks"] if x["status"]=="WARN"]
        self.assertEqual([v["reason"] for v in warnings],["cached","cached","incomplete","no_sample"])
        self.assertEqual(warnings[-1]["sampled_at"],"unknown")
        self.assertIn("T",warnings[0]["sampled_at"])
        data["killswitch_active"]=False
        self.assertFalse(cli.doctor(data,[])["ok"])

    def test_quota_display_rejects_bad_samples(self):
        self.assertEqual(cli.quota_notice({"updated_at":True}),"no_sample")
        self.assertEqual(cli.sample_time({"updated_at":10**60}),"unknown")
        self.assertEqual(cli.quota_notice({"updated_at":20,"stale":False,
                                          "five_hour_pct":101,"seven_day_pct":10}),"incomplete")

    def test_network_missing_rule_and_doctor(self):
        cfg={"ports":{"a":1011,"b":1012},"bridge":"br-fixture","service":"192.0.2.2","workers":{"a":"192.0.2.11","b":"192.0.2.12"}}
        saved=["-A FORWARD -j DOCKER-USER"]
        for parent, chain, rules in fw.policy(cfg):
            saved.append("-A "+parent+" -j "+chain)
            saved.extend("-A "+chain+" "+r for r in rules)
        saved.insert(0,"-A ORCA-KILLSWITCH -i br-fixture -j DROP")
        saved.insert(-1,"-A DOCKER-USER -j ORCA-KILLSWITCH")
        self.assertTrue(fw.match(cfg,"\n".join(saved)))
        self.assertFalse(fw.match(cfg,"\n".join(saved[:-1])))
        data={"protocol":"isolated/1","killswitch_active":True,"mihomo_status":"running",
              "total":4,"ready_idle":4,"instances":[{"eligible":True,"policy_state":"ready"}]*4}
        self.assertTrue(cli.doctor(data,[])["ok"])
        data.pop("killswitch_active")
        self.assertFalse(cli.doctor(data,[])["ok"])

    def test_unauthorized_action(self):
        for act in ("eval","exec","handoff","review-clear","cooldown"):
            with self.assertRaises(policy.Denied):
                gw.request(self.owner,{"action":act,"args":{}})
        for field,val in [("repo","other"),("node","claude-3"),("model","--help"),("suite","sh")]:
            with self.assertRaises((snap.Invalid,policy.Denied)):
                gw.validate_launch(self.rules,dict(self.job,**{field:val}))

    def test_restricted_tools_and_cleanup(self):
        args=gw.runner.session_args("","high","plan",False)
        self.assertIn("--restricted",args)
        self.assertIn("--strict-mcp-config",args)
        self.assertEqual(args[args.index("--tools")+1],"Read,Grep,Glob")
        self.assertNotIn("Bash",",".join(args))
        with self.assertRaises(ValueError):
            gw.runner.session_args("","","bypassPermissions",False)

    def test_crash_during_authorized_task(self):
        out=gw.run_job(self.owner,self.job,Mock(side_effect=KeyboardInterrupt()))
        self.assertFalse(out["ok"])
        self.assertTrue(out["review_required"])
        self.assertFalse((self.root/"claude-1").exists())
        self.assertEqual(policy.state(self.state,"claude-1")["status"],"review")

    def _sample_images(self):
        return {
            ".png": b"\x89PNG\r\n\x1a\n" + b"\x00" * 24,
            ".jpg": b"\xff\xd8\xff\xe0" + b"\x00" * 24,
            ".webp": b"RIFF\x18\x00\x00\x00WEBP" + b"\x00" * 16,
            ".gif": b"GIF89a" + b"\x00" * 24,
        }

    def test_media_attachments_validation_and_limits(self):
        import base64
        media_dir = self.root / "media"
        media_dir.mkdir()
        samples = self._sample_images()
        for ext, raw in samples.items():
            p = media_dir / ("sample" + ext)
            p.write_bytes(raw)
            rows, manifest, info = cli.prepare_attachments([str(p)], [], dry_run=False)
            self.assertEqual(info["image_count"], 1)
            self.assertIn("./_attachments/01_sample" + ext, manifest)
            unpacked = snap.unpack_attachments(rows)
            self.assertEqual(unpacked["_attachments/01_sample" + ext], ("100644", raw))

        # Spoofed extension rejected on both client and server
        spoof = media_dir / "fake.png"
        spoof.write_text("not a real png")
        with self.assertRaisesRegex(snap.Invalid, "invalid_attachment_magic"):
            cli.prepare_attachments([str(spoof)], [])
        bad_row = ["_attachments/01_fake.png", "100644", base64.b64encode(b"not a real png").decode()]
        with self.assertRaisesRegex(snap.Invalid, "invalid_attachment_magic"):
            snap.unpack_attachments([bad_row])

        # Wrong magic for extension (JPG bytes named .png) rejected on both sides
        mismatch = media_dir / "wrong.png"
        mismatch.write_bytes(samples[".jpg"])
        with self.assertRaisesRegex(snap.Invalid, "invalid_attachment_magic"):
            cli.prepare_attachments([str(mismatch)], [])
        with self.assertRaisesRegex(snap.Invalid, "invalid_attachment_magic"):
            snap.unpack_attachments([["_attachments/01_wrong.png", "100644",
                                      base64.b64encode(samples[".jpg"]).decode()]])

        # Executable mode or non-meta JSON or nested/traversal paths rejected on server
        valid_b64 = base64.b64encode(samples[".png"]).decode()
        for bad_rows in (
            [["_attachments/01_a.png", "100755", valid_b64]],
            [["_attachments/../01_a.png", "100644", valid_b64]],
            [["/etc/passwd", "100644", valid_b64]],
            [["_attachments/sub/01_a.png", "100644", valid_b64]],
            [["other/01_a.png", "100644", valid_b64]],
            [["_attachments/01_evil.sh", "100644", base64.b64encode(b"#!/bin/sh").decode()]],
            [["_attachments/01_notes.json", "100644", base64.b64encode(b"{}").decode()]],
        ):
            with self.assertRaises(snap.Invalid, msg=str(bad_rows)):
                snap.unpack_attachments(bad_rows)

        # Client rejects symlinks and path traversal
        link = media_dir / "link.png"
        link.symlink_to(media_dir / "sample.png")
        with self.assertRaisesRegex(snap.Invalid, "symlink_not_allowed"):
            cli.prepare_attachments([str(link)], [])
        with self.assertRaisesRegex(snap.Invalid, "invalid_attachment_path"):
            cli.prepare_attachments([str(media_dir / ".." / "media" / "sample.png")], [])

        # --attach-dir natural sorting, hidden skip, symlink rejection
        nat_dir = self.root / "nat"
        nat_dir.mkdir()
        (nat_dir / ".hidden.png").write_bytes(samples[".png"])
        (nat_dir / "notes.txt").write_text("ignored")
        for n in ("10.png", "2.png", "1.png"):
            (nat_dir / n).write_bytes(samples[".png"])
        rows, _, info = cli.prepare_attachments([], [str(nat_dir)])
        self.assertEqual([r[0] for r in rows], [
            "_attachments/01_1.png", "_attachments/02_2.png", "_attachments/03_10.png"
        ])
        (nat_dir / "badlink.png").symlink_to(nat_dir / "1.png")
        with self.assertRaisesRegex(snap.Invalid, "symlink_not_allowed"):
            cli.prepare_attachments([], [str(nat_dir)])
        (nat_dir / "badlink.png").unlink()

        # Image count > 32 rejected on both client and server
        many_paths = []
        for i in range(33):
            p = media_dir / f"m{i:02d}.png"
            p.write_bytes(samples[".png"])
            many_paths.append(str(p))
        with self.assertRaisesRegex(snap.Invalid, "attachment_limit_exceeded"):
            cli.prepare_attachments(many_paths, [])
        server_many = [[f"_attachments/{i:02d}_m.png", "100644", valid_b64] for i in range(1, 34)]
        with self.assertRaisesRegex(snap.Invalid, "attachment_limit_exceeded"):
            snap.unpack_attachments(server_many)

        # Total bytes > 24 MiB rejected on server and on client (when uncompressible)
        big_raw = samples[".png"] + os.urandom(9 * 1024 * 1024)
        big_b64 = base64.b64encode(big_raw).decode()
        with self.assertRaisesRegex(snap.Invalid, "attachment_size_limit"):
            snap.unpack_attachments([
                ["_attachments/01_a.png", "100644", big_b64],
                ["_attachments/02_b.png", "100644", big_b64],
                ["_attachments/03_c.png", "100644", big_b64],
            ])
        big_files = []
        for i in range(3):
            bp = media_dir / f"big{i}.png"
            bp.write_bytes(big_raw)
            big_files.append(str(bp))
        with patch.object(cli.shutil, "which", return_value=None):
            with self.assertRaisesRegex(snap.Invalid, "attachment_size_limit"):
                cli.prepare_attachments(big_files, [])

        # Missing ffmpeg for video returns clear structured Chinese detail
        fake_mp4 = media_dir / "clip.mp4"
        fake_mp4.write_bytes(b"\x00\x00\x00\x18ftypisom" + b"\x00" * 32)
        with patch.object(cli.shutil, "which", return_value=None):
            with self.assertRaises(snap.Invalid) as ctx:
                cli.prepare_attachments([str(fake_mp4)], [])
            self.assertEqual(str(ctx.exception), "ffmpeg_required_for_video")
            self.assertIn("ffmpeg", ctx.exception.detail)

        # Synthetic video extraction via real ffmpeg (if installed) + dry-run zero network
        if shutil.which("ffmpeg") and shutil.which("ffprobe"):
            vid = media_dir / "test_clip.mp4"
            subprocess.run([
                "ffmpeg", "-v", "error", "-y",
                "-f", "lavfi", "-i", "color=c=green:s=160x120:d=1",
                "-f", "lavfi", "-i", "color=c=blue:s=160x120:d=1",
                "-filter_complex", "[0:v][1:v]concat=n=2:v=1:a=0[v]",
                "-map", "[v]", "-pix_fmt", "yuv420p", str(vid)
            ], check=True, timeout=30)
            with patch.object(cli, "ssh", side_effect=AssertionError("dry_run must not call ssh")):
                o = cli.parse(["run", "--attach", str(media_dir / "sample.png"),
                               "--attach", str(vid), "--video-frames", "4", "--dry-run"])
                dry = cli.execute({}, o)
            self.assertTrue(dry["ok"] and dry["dry_run"])
            self.assertEqual(dry["attachments"]["validation"], "ok")
            self.assertEqual(dry["attachments"]["image_count"], 5)
            self.assertEqual(dry["attachments"]["video_count"], 1)
            self.assertEqual(len(dry["attachments"]["items"][1]["timestamps_sec"]), 4)

            rows, manifest, info = cli.prepare_attachments([str(vid)], [], video_frames=4, dry_run=False)
            self.assertEqual(info["image_count"], 4)
            self.assertEqual(info["video_count"], 1)
            unpacked = snap.unpack_attachments(rows)
            meta_key = "_attachments/01_test_clip_video_meta.json"
            self.assertIn(meta_key, unpacked)
            meta = json.loads(unpacked[meta_key][1].decode("utf-8"))
            self.assertEqual(meta["frames_extracted"], 4)
            self.assertEqual(len(meta["frame_files"]), 4)
            for fpath in meta["frame_files"]:
                self.assertIn(fpath, unpacked)
                self.assertTrue(snap.check_image_magic(".jpg", unpacked[fpath][1]))
            self.assertIn("test_clip.mp4", manifest)

    def test_media_run_and_work_isolation_and_cleanup(self):
        png = self._sample_images()[".png"]
        p = self.root / "pic.png"
        p.write_bytes(png)
        attach_rows, _, _ = cli.prepare_attachments([str(p)], [])

        # 1. `run` with attachments requires NO repo authorization even when repos=[] and own_projects=False
        policy.put(self.root / "access.json", {
            "nodes": self.nodes,
            "devices": {self.owner: {"enabled": True, "nodes": self.nodes, "own_projects": False, "repos": []}},
        })
        run_job = dict(self.job, repo="", source_id="", run_id=cli.new_id("run"),
                       review=True, attachments=attach_rows)
        seen_files = {}
        def inspect_run(req, item):
            wd = self.root / req["node"]
            seen_files["exists"] = (wd / "_attachments/01_pic.png").is_file()
            seen_files["bytes"] = (wd / "_attachments/01_pic.png").read_bytes()
            # Verify managed argv & permit match fleet_session.py gate
            mode = "plan" if req["review"] or not req["repo"] else "acceptEdits"
            argv = gw.runner.session_args(req["model"], req["effort"], mode, req["stream"])
            self.assertIn("--restricted", argv)
            self.assertIn("--strict-mcp-config", argv)
            self.assertEqual(argv[argv.index("--permission-mode") + 1], "plan")
            self.assertEqual(argv[argv.index("--tools") + 1], "Read,Grep,Glob")
            return {"result_ev": {"result": "saw-image"}}, {"status": "success"}
        out = gw.run_job(self.owner, run_job, inspect_run)
        self.assertTrue(out["ok"], out)
        self.assertEqual(out["result"], "saw-image")
        self.assertTrue(seen_files["exists"])
        self.assertEqual(seen_files["bytes"], png)
        # Cleaned up after completion
        self.assertFalse((self.root / "claude-1").exists())

        # 2. `run` with attachments ALSO cleans up on crash/exception
        crash_job = dict(run_job, run_id=cli.new_id("run"))
        out_crash = gw.run_job(self.owner, crash_job, Mock(side_effect=KeyboardInterrupt()))
        self.assertFalse(out_crash["ok"])
        self.assertFalse((self.root / "claude-1").exists())
        st = policy.state(self.state, "claude-1")
        policy.release_review(self.state, "claude-1", st["epoch"], "reset-after-crash", True)
        policy.change(self.state, "claude-1", "ready", "verified")

        # 3. `work` with repo + attachments never leaks _attachments/ into Git delivery
        policy.put(self.root / "access.json", {
            "nodes": self.nodes,
            "devices": {self.owner: {"enabled": True, "nodes": self.nodes, "own_projects": True, "repos": []}},
        })
        work_job = dict(self.job, run_id=cli.new_id("run"), attachments=attach_rows)
        def edit_with_attach(req, item):
            wd = self.root / req["node"]
            self.assertTrue((wd / "_attachments/01_pic.png").is_file())
            (wd / "a.txt").write_text("edited-with-img")
            return {"result_ev": {"result": "done"}}, {"status": "success"}
        out_work = gw.run_job(self.owner, work_job, edit_with_attach)
        self.assertTrue(out_work["ok"], out_work)
        rec = self.fetch(work_job)
        self.assertTrue(rec["changed"])
        delivered_paths = {r[0] for r in rec["files"]}
        self.assertEqual(delivered_paths, {"a.txt"})
        self.assertFalse(any(k.startswith("_attachments") for k in delivered_paths))
        self.assertFalse((self.root / "claude-1").exists())

        # 4. `work --review` with attachments reports changed=False (attachments stripped)
        rev_job = dict(self.job, run_id=cli.new_id("run"), review=True, attachments=attach_rows)
        out_rev = gw.run_job(self.owner, rev_job, lambda *_: ({"result_ev": {"result": "ok"}}, {"status": "success"}))
        self.assertTrue(out_rev["ok"], out_rev)
        self.assertFalse(self.fetch(rev_job)["changed"])

    def test_shared_session_lock_blocks_managed_admission(self):
        import fcntl
        lock_dir = self.state.parent / "isolation-v29" / "permits" / "claude-1"
        lock_dir.mkdir(parents=True, exist_ok=True)
        lock_file = lock_dir / "session.lock"
        lock_file.write_bytes(b"")
        self.assertFalse(gw.probe.check_session_lock_active("claude-1"))
        fd = os.open(str(lock_file), os.O_RDONLY | os.O_NOFOLLOW)
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            self.assertTrue(gw.probe.check_session_lock_active("claude-1"))
            base_row = {
                "running": True, "runtime_checked": True, "auth_checked": True,
                "egress_baseline_locked": True, "proxy_bridge_ok": True, "claude_logged_in": True,
                "active_claude_procs": 0, "active_worker_procs": 0, "idle_tui_procs": 0,
                "egress_drift": False, "in_cooldown": False, "policy_state": "ready",
                "eligible": True, "block_reasons": [], "lock_active": False,
                "session_lock_active": True,
            }
            summary = {"killswitch_active": True, "mihomo_status": "running"}
            self.assertFalse(policy.eligible(base_row, summary, owned=False))
            self.assertFalse(policy.eligible(dict(base_row, lock_active=True, block_reasons=["busy(lock)"]),
                                             summary, owned=True))
        finally:
            os.close(fd)
        self.assertFalse(gw.probe.check_session_lock_active("claude-1"))

    def test_fleet_session_dual_branch_contract(self):
        src = (BASE / "server" / "bin" / "fleet_session.py").read_text()
        self.assertIn("gid == 62001", src)
        self.assertIn("uid == 1001", src)
        self.assertIn("session.lock", src)
        self.assertIn("LOCK_EX | fcntl.LOCK_NB", src)
        self.assertIn("set_inheritable(fd, True)", src)
        self.assertIn("permit.json", src)
        dockerfile = (BASE / "server" / "Dockerfile.isolated").read_text()
        self.assertIn("chmod 0755 /opt/claude-code", dockerfile)
        self.assertIn("0:0:755", dockerfile)


if __name__=="__main__":
    unittest.main()
