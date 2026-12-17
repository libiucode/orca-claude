#!/usr/bin/env python3
"""
Offline tests for the Node-3 fleet-run.py / handoff-wip.sh proposal.

Nothing here talks to real docker, a real container or the real Claude CLI:
  * tests/fakebin/docker  runs `docker exec` locally with path remapping into a temp dir
  * tests/fakebin/claude  replays scripted stream-json scenarios
  * tests/fakebin/fleet-pick.sh / fleet-cooldown.sh record their calls
Run:  python3 -m unittest discover -s proposals/node3-runtime-streaming/tests -v
"""
import importlib.util
import io
import json
import os
import pathlib
import shutil
import subprocess
import sys
import tempfile
import time
import unittest

HERE = pathlib.Path(__file__).resolve().parent
PROP = HERE.parent
FAKEBIN = HERE / "fakebin"
ENGINE = PROP / "server" / "bin" / "fleet-run.py"
HANDOFF = PROP / "server" / "bin" / "handoff-wip.sh"

LEGACY_SUCCESS_KEYS = {
    "ok", "run_id", "final_env", "final_email", "model", "repo", "cwd", "handoff_branch",
    "relay_sync", "failovers", "attempts", "quota_after", "result", "duration_sec",
}
LEGACY_ATTEMPT_KEYS = {
    "attempt", "instance", "env_name", "email", "model", "cwd", "duration_sec", "num_turns",
    "cost_usd", "status", "detail", "tools_used", "partial_text", "cooldown_until_iso",
}
LEGACY_HANDOFF_KEYS = {
    "ok", "from_env", "to_env", "repo", "orig_branch", "base_sha", "wip_branch", "wip_sha",
    "captured_uncommitted", "source_cooldown_min", "handoff_brief_in_container",
    "target_checked_out", "target_repo_path",
}


def git(*args, cwd=None):
    return subprocess.run(["git"] + list(args), cwd=cwd, check=True, stdout=subprocess.PIPE,
                          stderr=subprocess.PIPE, text=True).stdout.strip()


class Sandbox:
    """Temp fleet layout: state/, bin/, relay/ (host + 'container' /git-relay), ws/ (container workspaces)."""

    def __init__(self):
        self.root = pathlib.Path(tempfile.mkdtemp(prefix="n3test-"))
        self.state = self.root / "state"
        self.bin = self.root / "bin"
        self.relay = self.root / "relay"
        self.ws = self.root / "ws"
        self.logs = self.root / "logs"
        for d in (self.state, self.bin, self.relay, self.ws, self.logs):
            d.mkdir(parents=True)
        for f in ("fleet-pick.sh", "fleet-cooldown.sh"):
            (self.bin / f).symlink_to(FAKEBIN / f)
        (self.bin / "handoff-wip.sh").symlink_to(HANDOFF)
        self.env = dict(os.environ)
        self.env.update({
            "PATH": "{}:{}".format(FAKEBIN, os.environ.get("PATH", "")),
            "FLEET_STATE_DIR": str(self.state),
            "FLEET_BIN_DIR": str(self.bin),
            "FLEET_RELAY_HOST_DIR": str(self.relay),
            "FAKE_WS": str(self.ws),
            "FAKE_RELAY": str(self.relay),
            "FAKE_LOG_DIR": str(self.logs),
            "FAKE_POOL": "claude-1,claude-2,claude-3",
            "GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@t", "GIT_COMMITTER_NAME": "t", "GIT_COMMITTER_EMAIL": "t@t",
        })

    def log(self, name):
        p = self.logs / name
        return p.read_text().splitlines() if p.exists() else []

    def make_repo(self, name="demo"):
        """bare relay with fleet/latest + a container working clone."""
        bare = self.relay / "{}.git".format(name)
        git("init", "-q", "--bare", str(bare))
        seed = self.root / "seed"
        git("init", "-q", str(seed))
        (seed / "a.txt").write_text("one\n")
        git("add", "-A", cwd=seed)
        git("commit", "-qm", "init", cwd=seed)
        git("push", "-q", str(bare), "HEAD:refs/heads/fleet/latest", "HEAD:refs/heads/main", cwd=seed)
        work = self.ws / name
        git("clone", "-q", str(bare), str(work))
        git("checkout", "-q", "-B", "fleet-work", "origin/fleet/latest", cwd=work)
        return bare, work, seed

    def cleanup(self):
        shutil.rmtree(str(self.root), ignore_errors=True)


def load_engine(sb):
    for k in ("FLEET_STATE_DIR", "FLEET_BIN_DIR", "FLEET_RELAY_HOST_DIR"):
        os.environ[k] = sb.env[k]
    spec = importlib.util.spec_from_file_location("fleet_run_n3", str(ENGINE))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


class EnvMixin:
    def setUp(self):
        self.sb = Sandbox()
        self._old_env = dict(os.environ)
        os.environ.update(self.sb.env)
        self.m = load_engine(self.sb)

    def tearDown(self):
        os.environ.clear()
        os.environ.update(self._old_env)
        self.sb.cleanup()


# ---------------------------------------------------------------------------
# 1. Pure stream parser
# ---------------------------------------------------------------------------
class TestStreamState(EnvMixin, unittest.TestCase):
    def mk(self, **kw):
        self.stages, self.texts, self.aborts = [], [], []
        cb = {
            "on_stage": lambda n, msg="", **k: self.stages.append((n, msg, k)),
            "on_text": self.texts.append,
            "on_end_text": lambda: self.texts.append("<EOT>"),
            "on_abort": lambda r, d: self.aborts.append((r, d)),
            "on_rate": lambda rli: {"five_hour_pct": 42.0, "seven_day_pct": 10.0},
        }
        return self.m.StreamState(callbacks=cb, **kw)

    def test_success_flow_partial_deltas_not_duplicated(self):
        st = self.mk()
        lines = [
            {"type": "system", "subtype": "init", "model": "m1"},
            {"type": "stream_event", "event": {"type": "message_start"}},
            {"type": "stream_event", "event": {"type": "content_block_delta", "delta": {"type": "text_delta", "text": "Hi "}}},
            {"type": "stream_event", "event": {"type": "content_block_delta", "delta": {"type": "text_delta", "text": "there"}}},
            {"type": "stream_event", "event": {"type": "content_block_stop"}},
            {"type": "assistant", "message": {"model": "m1", "content": [
                {"type": "text", "text": "Hi there"},
                {"type": "tool_use", "name": "Edit", "input": {"file_path": "/x/y.py"}}]}},
            {"type": "result", "is_error": False, "result": "done"},
        ]
        for l in lines:
            st.feed(json.dumps(l) + "\n")
        self.assertEqual(st.model_seen, "m1")
        self.assertEqual(st.assistant_texts, ["Hi there"])
        self.assertEqual(st.tools_used, ["Edit(/x/y.py)"])
        self.assertEqual("".join(t for t in self.texts if t != "<EOT>"), "Hi there")  # streamed once, not twice
        names = [s[0] for s in self.stages]
        self.assertIn("cli_init", names)
        self.assertIn("first_token", names)
        self.assertIn("tool", names)
        self.assertEqual(st.result_ev["result"], "done")
        self.assertFalse(self.aborts)

    def test_full_message_echo_without_partials(self):
        st = self.mk()
        st.feed(json.dumps({"type": "assistant", "message": {"content": [{"type": "text", "text": "whole"}]}}))
        self.assertIn("whole", self.texts)

    def test_quota_stage_reports_5h_7d(self):
        st = self.mk()
        st.feed(json.dumps({"type": "rate_limit_event", "rate_limit_info": {"status": "allowed"}}))
        q = [s for s in self.stages if s[0] == "quota"][0]
        self.assertEqual(q[2]["5h"], "42.0%")
        self.assertEqual(q[2]["7d"], "10.0%")
        self.assertFalse(self.aborts)

    def test_rejected_rate_limit_aborts(self):
        st = self.mk()
        st.feed(json.dumps({"type": "rate_limit_event", "rate_limit_info": {"status": "rejected", "rateLimitType": "five_hour"}}))
        self.assertEqual(self.aborts[0][0], "rate_limit_rejected")

    def test_rejected_unified_window_aborts(self):
        st = self.mk()
        st.feed(json.dumps({"type": "rate_limit_event", "rate_limit_info": {
            "status": "allowed", "unifiedWindows": {"seven_day": {"status": "rejected"}}}}))
        self.assertEqual(self.aborts[0][0], "rate_limit_rejected")

    def test_rejected_but_overage_allowed_does_not_abort(self):
        st = self.mk()
        st.feed(json.dumps({"type": "rate_limit_event", "rate_limit_info": {"status": "rejected", "overageStatus": "allowed"}}))
        self.assertFalse(self.aborts)

    def test_api_retry_threshold(self):
        st = self.mk(retry_abort_after=3)
        for i in range(2):
            st.feed(json.dumps({"type": "system", "subtype": "api_retry", "attempt": i + 1, "error_status": 529}))
        self.assertFalse(self.aborts)
        st.feed(json.dumps({"type": "system", "subtype": "api_retry", "attempt": 3, "error_status": 529}))
        self.assertEqual(self.aborts[0][0], "api_retry_exhausted")
        self.assertIn("overloaded_error", st.synthesized_stderr())

    def test_api_retry_disabled_and_auth_ignored(self):
        st = self.mk(retry_abort_after=0)
        for _ in range(8):
            st.feed(json.dumps({"type": "system", "subtype": "api_retry", "error_status": 529}))
        self.assertFalse(self.aborts)
        st2 = self.mk(retry_abort_after=1)
        st2.feed(json.dumps({"type": "system", "subtype": "api_retry", "error_status": 401}))
        self.assertFalse(self.aborts)

    def test_synthetic_limit_message_aborts(self):
        st = self.mk()
        st.feed(json.dumps({"type": "assistant", "message": {"model": "<synthetic>", "content": [
            {"type": "text", "text": "You've hit your limit · resets 5pm (UTC)"}]}}))
        self.assertEqual(self.aborts[0][0], "rate_limit_message")
        self.assertEqual(st.model_seen, "")  # synthetic model never reported as the run's model

    def test_normal_text_mentioning_limits_does_not_abort(self):
        st = self.mk()
        st.feed(json.dumps({"type": "assistant", "message": {"model": "m1", "content": [
            {"type": "text", "text": "I fixed the 'too many requests' handler and the 5-hour limit docs."}]}}))
        self.assertFalse(self.aborts)

    def test_non_json_and_blank_lines(self):
        st = self.mk()
        st.feed("")
        st.feed("not json at all")
        self.assertEqual(st.raw_non_json, ["not json at all"])
        self.assertEqual(st.n_events, 0)


# ---------------------------------------------------------------------------
# 2. classify_outcome on fast-abort outputs
# ---------------------------------------------------------------------------
class TestClassifyFastAbort(EnvMixin, unittest.TestCase):
    def test_api_retry_overload_classifies_transient(self):
        now = int(time.time())
        v = self.m.classify_outcome(-9, None, None, "overloaded_error (api_retry status 529 x4) network error", False, "UTC", now)
        self.assertEqual(v["status"], "overloaded_transient")
        self.assertTrue(v["failover"])

    def test_api_retry_429_classifies_rate_limit(self):
        now = int(time.time())
        v = self.m.classify_outcome(-9, None, None, "rate_limit_error (api_retry status 429 x4)", False, "UTC", now)
        self.assertTrue(v["status"].startswith("rate_limit"))

    def test_no_first_event_classifies_transient(self):
        now = int(time.time())
        v = self.m.classify_outcome(-9, None, None, "gateway timeout: no stream-json event within 90s of spawn", False, "UTC", now)
        self.assertEqual(v["status"], "overloaded_transient")

    def test_rejected_event_uses_reset_ts(self):
        now = int(time.time())
        rate_ev = {"rate_limit_info": {"status": "rejected", "rateLimitType": "five_hour", "resetsAt": now + 7200}}
        v = self.m.classify_outcome(-9, None, rate_ev, "", False, "UTC", now)
        self.assertEqual(v["status"], "rate_limit_5h")
        self.assertEqual(v["cooldown_until"], now + 7200 + 120)


# ---------------------------------------------------------------------------
# 3. Git fast path (real git, fake docker)
# ---------------------------------------------------------------------------
class TestGitFastPath(EnvMixin, unittest.TestCase):
    def test_up_to_date_clean_is_single_exec_and_no_writes(self):
        bare, work, _ = self.sb.make_repo()
        reflog_before = git("reflog", "-n", "50", cwd=work)
        ok, path, msg = self.m.ensure_repo_on_instance("claude-1", "demo", "")
        self.assertTrue(ok)
        self.assertEqual(path, "/home/coder/workspaces/demo")
        self.assertTrue(msg.startswith("UP_TO_DATE:"), msg)
        self.assertEqual(len(self.sb.log("docker-calls.log")), 1)          # was 3 execs before
        self.assertEqual(git("reflog", "-n", "50", cwd=work), reflog_before)  # no checkout/fetch happened
        self.assertNotIn("relay", git("remote", cwd=work))                   # no remote rewrite on fast path

    def test_up_to_date_dirty_keeps_edits(self):
        _, work, _ = self.sb.make_repo()
        (work / "a.txt").write_text("edited\n")
        ok, _, msg = self.m.ensure_repo_on_instance("claude-1", "demo", "")
        self.assertTrue(msg.startswith("UP_TO_DATE_DIRTY:"), msg)
        self.assertEqual((work / "a.txt").read_text(), "edited\n")

    def test_behind_relay_syncs_and_backs_up_dirty(self):
        bare, work, seed = self.sb.make_repo()
        (seed / "b.txt").write_text("two\n")
        git("add", "-A", cwd=seed)
        git("commit", "-qm", "second", cwd=seed)
        git("push", "-q", str(bare), "HEAD:refs/heads/fleet/latest", cwd=seed)
        (work / "a.txt").write_text("local-dirty\n")
        ok, _, msg = self.m.ensure_repo_on_instance("claude-1", "demo", "")
        self.assertTrue(msg.startswith("SYNCED:"), msg)
        self.assertEqual(git("rev-parse", "HEAD", cwd=work), git("rev-parse", "HEAD", cwd=seed))
        self.assertEqual(git("rev-parse", "--abbrev-ref", "HEAD", cwd=work), "fleet-work")
        backups = git("branch", "--list", "backup/pre-sync-*", cwd=work)
        self.assertTrue(backups.strip(), "dirty edits must be preserved on a backup branch")
        self.assertEqual(len(self.sb.log("docker-calls.log")), 1)

    def test_missing_repo_falls_through_to_clone(self):
        self.sb.make_repo("other")
        shutil.rmtree(str(self.sb.ws / "other"))
        ok, _, msg = self.m.ensure_repo_on_instance("claude-1", "other", "")
        self.assertTrue(ok)
        self.assertEqual(msg, "cloned_from_relay")
        self.assertTrue((self.sb.ws / "other" / "a.txt").exists())

    def test_not_git_and_no_relay(self):
        (self.sb.ws / "plain").mkdir()
        self.assertEqual(self.m.ensure_repo_on_instance("claude-1", "plain", "")[2], "already_present")
        self.assertEqual(self.m.parse_prep_output("STATE:PRESENT\nSTATE:NO_RELAY\n"), (True, "STATE:NO_RELAY"))
        self.assertEqual(self.m.parse_prep_output(""), (None, ""))
        self.assertEqual(self.m.parse_prep_output("STATE:MISSING\n"), (False, "STATE:MISSING"))

    def test_post_sync_single_exec_multi_refspec(self):
        bare, work, _ = self.sb.make_repo()
        (work / "new.txt").write_text("x\n")
        info = self.m.sync_repo_to_relay("claude-1", "demo", "/home/coder/workspaces/demo", "run-T-1")
        self.assertTrue(info["synced"] and info["changed"] and info["auto_committed"])
        self.assertEqual(set(info), {"synced", "sha", "full_sha", "auto_committed", "changed", "branch", "subject"})
        self.assertIn("auto-sync from us-claude-1", info["subject"])
        self.assertEqual(git("--git-dir", str(bare), "rev-parse", "refs/heads/fleet/latest"), info["full_sha"])
        self.assertEqual(git("--git-dir", str(bare), "rev-parse", "refs/heads/runs/run-T-1"), info["full_sha"])
        self.assertEqual(len(self.sb.log("docker-calls.log")), 1)
        meta = json.loads((self.sb.relay / "demo.sync.json").read_text())
        self.assertEqual(meta["full_sha"], info["full_sha"])
        # second call: nothing changed -> no push
        info2 = self.m.sync_repo_to_relay("claude-1", "demo", "/home/coder/workspaces/demo", "run-T-2")
        self.assertFalse(info2["changed"])

    def test_post_sync_not_git_returns_none(self):
        (self.sb.relay / "plain.git").mkdir()
        (self.sb.ws / "plain").mkdir()
        self.assertIsNone(self.m.sync_repo_to_relay("claude-1", "plain", "/home/coder/workspaces/plain", "r"))


# ---------------------------------------------------------------------------
# 4. run_claude_attempt end-to-end with fake docker + fake claude
# ---------------------------------------------------------------------------
class TestAttemptRunner(EnvMixin, unittest.TestCase):
    def attempt(self, scenario, **kw):
        os.environ["FAKE_CLAUDE_SCENARIO"] = scenario
        pidfile = self.sb.root / "claude.pid"
        os.environ["FAKE_CLAUDE_PIDFILE"] = str(pidfile)
        buf = io.StringIO()
        prog = self.m.Progress(quiet=False, fmt="text", stream=kw.pop("stream", False), out=buf)
        params = dict(timeout_sec=30, heartbeat_sec=0, abort_grace_sec=0.3, retry_abort_after=4, first_event_timeout_sec=0)
        params.update(kw)
        t = time.time()
        res = self.m.run_claude_attempt("claude-1", str(self.sb.ws), "prompt", "", "", "acceptEdits",
                                        progress=prog, on_rate=lambda rli: None, **params)
        res["_elapsed"] = time.time() - t
        res["_stderr_progress"] = buf.getvalue()
        pid = int(pidfile.read_text()) if pidfile.exists() else None
        res["_alive"] = False
        if pid:
            try:
                os.kill(pid, 0)
                res["_alive"] = True
            except ProcessLookupError:
                pass
        return res

    def test_success_streaming(self):
        r = self.attempt("success", stream=True)
        self.assertEqual(r["returncode"], 0)
        self.assertEqual(r["result_ev"]["result"], "FINAL-ANSWER")
        self.assertIsNone(r["abort_reason"])
        out = r["_stderr_progress"]
        self.assertIn("Hello world", out)            # live text
        self.assertEqual(out.count("Hello world"), 1)  # not duplicated by the full assistant message
        self.assertIn("cli_init", out)
        self.assertIn("first_token", out)
        self.assertIn("tool #1 Bash(ls)", out)
        self.assertIsNotNone(r["timings_ms"]["ttfb"])
        self.assertNotIn("__FLEET_PID__", r["stderr"])

    def test_rejected_fast_abort_kills_in_container_process(self):
        r = self.attempt("rejected")
        self.assertEqual(r["abort_reason"], "rate_limit_rejected")
        self.assertLess(r["_elapsed"], 10, "must not wait for the 60s hang / timeout")
        self.assertFalse(r["_alive"], "claude process inside the container must be terminated")
        v = self.m.classify_outcome(r["returncode"], r["result_ev"], r["rate_ev"], r["stderr"], r["timed_out"], "UTC", int(time.time()))
        self.assertEqual(v["status"], "rate_limit_5h")
        self.assertTrue(v["failover"])

    def test_retry529_fast_abort(self):
        r = self.attempt("retry529")
        self.assertEqual(r["abort_reason"], "api_retry_exhausted")
        self.assertLess(r["_elapsed"], 10)
        self.assertFalse(r["_alive"])
        v = self.m.classify_outcome(r["returncode"], r["result_ev"], r["rate_ev"], r["stderr"], r["timed_out"], "UTC", int(time.time()))
        self.assertEqual(v["status"], "overloaded_transient")

    def test_synthetic_limit_fast_abort(self):
        r = self.attempt("synthetic")
        self.assertEqual(r["abort_reason"], "rate_limit_message")
        v = self.m.classify_outcome(r["returncode"], r["result_ev"], r["rate_ev"], r["stderr"], r["timed_out"], "UTC", int(time.time()))
        self.assertTrue(v["status"].startswith("rate_limit"))
        self.assertFalse(r["_alive"])

    def test_silent_cli_first_event_watchdog(self):
        r = self.attempt("silent", first_event_timeout_sec=1)
        self.assertEqual(r["abort_reason"], "no_first_event")
        self.assertLess(r["_elapsed"], 10)
        self.assertFalse(r["_alive"])
        v = self.m.classify_outcome(r["returncode"], r["result_ev"], r["rate_ev"], r["stderr"], r["timed_out"], "UTC", int(time.time()))
        self.assertEqual(v["status"], "overloaded_transient")

    def test_timeout_kills_in_container_process(self):
        r = self.attempt("hang", timeout_sec=1)
        self.assertTrue(r["timed_out"])
        self.assertFalse(r["_alive"], "legacy engine leaked this process; new engine must kill it")

    def test_heartbeat_emitted_while_idle(self):
        r = self.attempt("hang", timeout_sec=3, heartbeat_sec=1)
        self.assertIn("waiting", r["_stderr_progress"])
        self.assertIn("idle_s=", r["_stderr_progress"])


# ---------------------------------------------------------------------------
# 5. CLI end-to-end: --json contract, fail-over, pick reuse, ndjson progress
# ---------------------------------------------------------------------------
class TestCliEndToEnd(EnvMixin, unittest.TestCase):
    def run_cli(self, *args, scenario="success"):
        env = dict(self.sb.env)
        env["FAKE_CLAUDE_SCENARIO"] = scenario
        return subprocess.run([sys.executable, str(ENGINE)] + list(args), env=env, stdout=subprocess.PIPE,
                              stderr=subprocess.PIPE, stdin=subprocess.DEVNULL, text=True, timeout=60)

    def test_json_contract_and_failover_pick_reuse(self):
        p = self.run_cli("--prompt", "hi", "--json", "--simulate-rate-limit", "claude-1", "--progress", "ndjson")
        self.assertEqual(p.returncode, 0, p.stderr)
        out = json.loads(p.stdout)  # stdout must be pure JSON
        self.assertTrue(LEGACY_SUCCESS_KEYS.issubset(out), LEGACY_SUCCESS_KEYS - set(out))
        self.assertTrue(out["ok"])
        self.assertEqual(out["failovers"], 1)
        self.assertEqual(out["final_env"], "us-claude-2")
        self.assertEqual(out["result"], "FINAL-ANSWER")
        for a in out["attempts"]:
            self.assertTrue(LEGACY_ATTEMPT_KEYS.issubset(a), LEGACY_ATTEMPT_KEYS - set(a))
        self.assertEqual(out["attempts"][0]["status"], "rate_limit_5h")
        # initial pick + concurrent pre-pick during fail-over; the successor is reused (legacy: 3 picks)
        self.assertEqual(len(self.sb.log("pick-calls.log")), 2)
        cds = self.sb.log("cooldown-calls.log")
        self.assertEqual(len(cds), 1)
        self.assertTrue(cds[0].startswith("set-until claude-1 "))
        # ndjson progress on stderr: every line parses, includes key stages
        stages = [json.loads(l)["stage"] for l in p.stderr.splitlines() if l.startswith("{")]
        for s in ("start", "pick", "lock", "spawn", "cli_init", "first_token", "quota", "claude_done", "failover"):
            self.assertIn(s, stages)
        rec = json.loads(next((self.sb.state / "runs").glob("run-*.json")).read_text())
        self.assertEqual(rec["failovers"], 1)

    def test_text_mode_stdout_is_result_only(self):
        p = self.run_cli("--prompt", "hi", "--stream")
        self.assertEqual(p.returncode, 0, p.stderr)
        self.assertEqual(p.stdout.strip(), "FINAL-ANSWER")
        self.assertIn("Hello world", p.stderr)
        self.assertIn("[fleet-run +", p.stderr)
        self.assertIn("DONE run_id=", p.stderr)

    def test_quiet_suppresses_progress(self):
        p = self.run_cli("--prompt", "hi", "--quiet")
        self.assertEqual(p.returncode, 0)
        self.assertEqual(p.stderr.strip(), "")
        self.assertEqual(p.stdout.strip(), "FINAL-ANSWER")

    def test_all_exhausted(self):
        p = self.run_cli("--prompt", "hi", "--json", "--quiet", "--simulate-rate-limit", "claude-1,claude-2,claude-3")
        self.assertEqual(p.returncode, 0)  # legacy: --json mode exits 0 and reports ok=false
        out = json.loads(p.stdout)
        self.assertFalse(out["ok"])
        self.assertEqual(out["error"], "all_accounts_exhausted")
        self.assertEqual(out["failovers"], 2)
        # 1 initial pick + 1 concurrent pre-pick per fail-over; the empty last pre-pick is reused
        self.assertEqual(len(self.sb.log("pick-calls.log")), 4)

    def test_legacy_flags_still_parse(self):
        ap = self.m.build_arg_parser()
        a = ap.parse_args(["--prompt", "x", "--prompt-file", "f", "--prompt-stdin", "--repo", "r", "--git-url", "u",
                           "--prefer", "claude-1", "--exclude", "a,b", "--model", "m", "--effort", "high",
                           "--permission-mode", "plan", "--max-attempts", "2", "--timeout-sec", "5", "--json",
                           "--quiet", "--simulate-rate-limit", "claude-1"])
        self.assertEqual(a.max_attempts, 2)
        self.assertFalse(a.stream)
        self.assertEqual(a.progress, "text")


# ---------------------------------------------------------------------------
# 6. handoff-wip.sh (real git through fake docker)
# ---------------------------------------------------------------------------
class TestHandoff(EnvMixin, unittest.TestCase):
    def test_handoff_snapshot_and_target_checkout(self):
        bare, work, _ = self.sb.make_repo()
        (work / "wip.txt").write_text("half done\n")
        env = dict(self.sb.env)
        p = subprocess.run([sys.executable, str(HANDOFF), "--from", "claude-1", "--to", "claude-2", "--repo", "demo",
                            "--cooldown-min", "30", "--no-cooldown-write", "--note", "n", "--json"],
                           env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=60)
        self.assertEqual(p.returncode, 0, p.stderr)
        out = json.loads(p.stdout)
        self.assertTrue(LEGACY_HANDOFF_KEYS.issubset(out), LEGACY_HANDOFF_KEYS - set(out))
        self.assertTrue(out["captured_uncommitted"])
        self.assertEqual(out["source_cooldown_min"], 30)
        self.assertEqual(self.sb.log("cooldown-calls.log"), [])  # --no-cooldown-write honoured
        wip = out["wip_branch"]
        tip = git("--git-dir", str(bare), "rev-parse", "refs/heads/" + wip)
        self.assertEqual(git("--git-dir", str(bare), "rev-parse", "refs/heads/fleet/latest"), tip)
        self.assertTrue(out["target_checked_out"])
        # same fake ws is shared by "both containers", so the target checkout reused local objects (FETCH=0 path)
        self.assertEqual(git("rev-parse", "HEAD", cwd=work), tip)
        brief = (self.sb.relay / pathlib.Path(out["handoff_brief_in_container"]).name).read_text()
        self.assertIn("wip.txt", brief)          # diff stat round-tripped through base64
        self.assertIn("Recent Commits", brief)

    def test_handoff_writes_cooldown_by_default(self):
        self.sb.make_repo()
        p = subprocess.run([sys.executable, str(HANDOFF), "--from", "us-claude-1", "--repo", "demo",
                            "--cooldown-min", "7", "--json"],
                           env=self.sb.env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=60)
        self.assertEqual(p.returncode, 0, p.stderr)
        self.assertEqual(self.sb.log("cooldown-calls.log"), ["set claude-1 7 handoff_rate_limit"])
        self.assertEqual(json.loads(p.stdout)["to_env"], "us-claude-2")

    def test_handoff_rejects_path_traversal_and_redacts_note_stdin(self):
        p = subprocess.run([sys.executable, str(HANDOFF), "--from", "claude-1", "--repo", "../etc", "--json"],
                           env=self.sb.env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=30)
        self.assertNotEqual(p.returncode, 0)
        self.assertIn("invalid --repo", p.stderr)

        self.sb.make_repo()
        fake_key = "sk-" + "ant-api03-test000000"
        fake_proxy = "http://user:" + "pass@proxy.example.invalid:8080"
        secret_note = "fail {} Bearer tok_abc123 {} /opt/orca-fleet/state/x".format(fake_proxy, fake_key)
        p2 = subprocess.run([sys.executable, str(HANDOFF), "--from", "claude-1", "--to", "claude-2", "--repo", "demo",
                             "--no-cooldown-write", "--note-stdin", "--json"],
                            input=secret_note, env=self.sb.env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=60)
        self.assertEqual(p2.returncode, 0, p2.stderr)
        out = json.loads(p2.stdout)
        brief = (self.sb.relay / pathlib.Path(out["handoff_brief_in_container"]).name).read_text()
        for bad in ("user:pass", "tok_abc123", fake_key, "/opt/orca-fleet/state/x"):
            self.assertNotIn(bad, brief)
        self.assertIn("<REDACTED>", brief)


# ---------------------------------------------------------------------------
# 6b. V2.1 Secrets Hygiene & Signal Orphan-Prevention
# ---------------------------------------------------------------------------
class TestV21HygieneAndSignals(EnvMixin, unittest.TestCase):
    def test_redact_secrets_and_scrub_exec_argv(self):
        fake_key = "sk-" + "ant-api03-xyz12345"
        fake_proxy = "http://user:" + "pass@proxy.example.invalid:8080"
        raw = "err {} Authorization: Bearer btok999 X-Refresh-Secret: rsec888 {}".format(fake_proxy, fake_key)
        clean = self.m.redact_secrets(raw)
        for bad in ("user:pass", "btok999", "rsec888", fake_key):
            self.assertNotIn(bad, clean)
        self.assertIn("http://<REDACTED>@proxy.example.invalid:8080", clean)
        argv = self.m.scrub_exec_argv(["docker", "exec", "-u", "coder", "orca-claude-1", "true"])
        self.assertEqual(argv[:4], ["docker", "exec", "-e", "EGRESS_PROXY_URL="])
        self.assertEqual(argv[4:6], ["-e", "DISABLE_AUTOUPDATER=1"])
        self.assertEqual(self.m.scrub_exec_argv(argv), argv)  # idempotent

    def test_atomic_write_never_follows_planted_symlink(self):
        victim = self.sb.root / "victim.txt"
        victim.write_text("UNTOUCHED")
        target = self.sb.relay / "demo.sync.json"
        os.symlink(str(victim), str(target))
        self.m.atomic_write_text(target, '{"ok": true}\n', mode=0o640)
        self.assertEqual(victim.read_text(), "UNTOUCHED")
        self.assertFalse(target.is_symlink())
        self.assertEqual(json.loads(target.read_text())["ok"], True)

    def test_sigterm_kills_in_container_child_before_releasing_lock(self):
        import signal
        pidfile = self.sb.root / "sigterm-claude.pid"
        env = dict(self.sb.env)
        env["FAKE_CLAUDE_SCENARIO"] = "hang"
        env["FAKE_CLAUDE_PIDFILE"] = str(pidfile)
        proc = subprocess.Popen(
            [sys.executable, str(ENGINE), "--prompt", "hi", "--timeout-sec", "30"],
            env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, stdin=subprocess.DEVNULL, text=True,
        )
        # Wait until fake claude inside container has started and written its PID
        deadline = time.time() + 10
        while not pidfile.exists() and time.time() < deadline:
            time.sleep(0.05)
        self.assertTrue(pidfile.exists(), "fake claude never started")
        child_pid = int(pidfile.read_text().strip())
        # Give fleet-run a moment to receive __FLEET_PID__ on stderr
        time.sleep(0.15)
        proc.send_signal(signal.SIGTERM)
        proc.communicate(timeout=10)
        self.assertEqual(proc.returncode, 128 + signal.SIGTERM)
        # In-container child must already be dead (zero orphans)
        alive = True
        try:
            os.kill(child_pid, 0)
        except ProcessLookupError:
            alive = False
        self.assertFalse(alive, "SIGTERM leaked in-container child process")
        # Per-account flock must be cleanly released
        lk = self.m.InstanceLock("claude-1", "verify-after-sigterm")
        self.assertTrue(lk.acquire(), "flock was not released after SIGTERM")
        lk.release()


# ---------------------------------------------------------------------------
# 7. Embedded shell scripts must pass `bash -n`
# ---------------------------------------------------------------------------
class TestEmbeddedShellSyntax(EnvMixin, unittest.TestCase):
    def test_bash_n(self):
        import importlib.machinery
        loader = importlib.machinery.SourceFileLoader("handoff_n3", str(HANDOFF))
        ho = importlib.util.module_from_spec(importlib.util.spec_from_loader("handoff_n3", loader))
        loader.exec_module(ho)
        scripts = {
            "PREP_SYNC_SCRIPT": self.m.PREP_SYNC_SCRIPT,
            "POST_SYNC_SCRIPT": self.m.POST_SYNC_SCRIPT,
            "KILL_IN_CONTAINER": self.m.KILL_IN_CONTAINER,
            "SNAP_SCRIPT": ho.SNAP_SCRIPT,
            "FETCH_SCRIPT": ho.FETCH_SCRIPT,
        }
        for name, body in scripts.items():
            p = subprocess.run(["bash", "-n"], input=body, text=True, stderr=subprocess.PIPE)
            self.assertEqual(p.returncode, 0, "{}: {}".format(name, p.stderr))


# ---------------------------------------------------------------------------
# 8. v2.5 Fast circuit-breakers (account_restricted, sign_in_not_permitted,
#    billing_exhausted) & read-only relay detection
# ---------------------------------------------------------------------------
class TestV25CircuitBreakersAndReadOnlyRelay(EnvMixin, unittest.TestCase):
    def test_classify_account_restricted_sign_in_and_billing_429(self):
        now = int(time.time())
        v1 = self.m.classify_outcome(1, {"is_error": True, "result": "Your account is on hold. Visit claude.ai/restricted"}, None, "", False, "UTC", now)
        self.assertEqual(v1["status"], "account_restricted")
        self.assertIs(v1.get("retryable"), False)
        self.assertEqual(v1["cooldown_until"], now + 24 * 3600)

        v2 = self.m.classify_outcome(1, {"is_error": True, "api_error_status": 403, "result": "HTTP 403 sign_in_not_permitted"}, None, "", False, "UTC", now)
        self.assertEqual(v2["status"], "auth_sign_in_not_permitted")
        self.assertIs(v2.get("retryable"), False)
        self.assertEqual(v2["cooldown_until"], now + 12 * 3600)

        v3 = self.m.classify_outcome(1, {"is_error": True, "api_error_status": 429, "result": "Your credit balance is too low to access the API (insufficient_quota)"}, None, "", False, "UTC", now)
        self.assertEqual(v3["status"], "billing_exhausted")
        self.assertIs(v3.get("retryable"), False)
        self.assertEqual(v3["cooldown_until"], now + 6 * 3600)

    def test_stream_state_immediate_abort_on_first_non_retryable_retry(self):
        aborts = []
        st = self.m.StreamState(retry_abort_after=4, callbacks={"on_abort": lambda r, d: aborts.append((r, d))})
        st.feed(json.dumps({"type": "system", "subtype": "api_retry", "attempt": 1, "error_status": 429, "error": "credit balance is too low"}))
        self.assertEqual(len(aborts), 1)
        self.assertEqual(aborts[0][0], "billing_exhausted")

        aborts2 = []
        st2 = self.m.StreamState(retry_abort_after=4, callbacks={"on_abort": lambda r, d: aborts2.append((r, d))})
        st2.feed(json.dumps({"type": "system", "subtype": "api_retry", "attempt": 1, "error_status": 403, "error": "account is on hold"}))
        self.assertEqual(len(aborts2), 1)
        self.assertEqual(aborts2[0][0], "account_restricted")

    def test_read_only_relay_detection_fleet_run_and_handoff(self):
        # 1. parse_post_sync maps STATE=READ_ONLY_RELAY cleanly
        ro = self.m.parse_post_sync("STATE=READ_ONLY_RELAY\n", run_id="run-1")
        self.assertEqual(ro["synced"], False)
        self.assertEqual(ro["error"], "read_only_relay")

        # 2. Host-side read-only relay dir returns clean read_only_relay without crash
        bare, work, _ = self.sb.make_repo("rotest")
        os.chmod(str(self.sb.relay), 0o555)
        try:
            res = self.m.sync_repo_to_relay("claude-1", "rotest", "/home/coder/workspaces/rotest", "run-ro", quiet=True)
            self.assertEqual(res["synced"], False)
            self.assertEqual(res["error"], "read_only_relay")

            p = subprocess.run(
                [sys.executable, str(HANDOFF), "--from", "claude-1", "--repo", "rotest", "--json"],
                env=self.sb.env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=15,
            )
            self.assertEqual(p.returncode, 2)
            hd = json.loads(p.stdout)
            self.assertFalse(hd["ok"])
            self.assertEqual(hd["error"], "read_only_relay")
        finally:
            os.chmod(str(self.sb.relay), 0o755)


if __name__ == "__main__":
    unittest.main(verbosity=2)
