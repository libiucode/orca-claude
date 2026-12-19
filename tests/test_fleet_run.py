#!/usr/bin/env python3
"""
Offline stream, signal and legacy entrypoint regression tests.

Nothing here talks to real docker, a real container or the real Claude CLI:
  * tests/fakebin/docker  runs `docker exec` locally with path remapping into a temp dir
  * tests/fakebin/claude  replays scripted stream-json scenarios
  * tests/fakebin/fleet-pick.sh / fleet-cooldown.sh record their calls
Run with python3 -m unittest tests.test_fleet_run -v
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

    def test_api_retry_disabled_still_stops_on_auth(self):
        st = self.mk(retry_abort_after=0)
        for _ in range(8):
            st.feed(json.dumps({"type": "system", "subtype": "api_retry", "error_status": 529}))
        self.assertFalse(self.aborts)
        st2 = self.mk(retry_abort_after=1)
        st2.feed(json.dumps({"type": "system", "subtype": "api_retry", "error_status": 401}))
        self.assertEqual(st2.abort_reason,"auth_or_ban")
        self.assertEqual(len(self.aborts),1)

    def test_auth_signals_without_final_message(self):
        for event, reason in [
            ({"type":"system","subtype":"api_retry","error_status":403},"auth_or_ban"),
            ({"type":"assistant","error":"authentication_failed","message":{}},"auth_or_ban"),
            ({"type":"assistant","error":"billing_error","message":{}},"billing_exhausted"),
        ]:
            state=self.mk(retry_abort_after=0)
            state.feed(json.dumps(event))
            self.assertEqual(state.abort_reason,reason)

    def test_stream_redacts_across_chunks(self):
        for fmt in ("text","ndjson"):
            buf=io.StringIO()
            progress=self.m.Progress(stream=True,fmt=fmt,out=buf)
            progress.text('demo {"access_token":"fake-')
            progress.text('sensitive-value"}')
            self.assertEqual(buf.getvalue(),"")
            progress.end_text()
            self.assertNotIn("sensitive",buf.getvalue())
            self.assertIn("<REDACTED>",buf.getvalue())
            self.assertIn("demo",buf.getvalue())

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
        self.assertFalse(v["failover"])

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
        self.assertFalse(v["failover"])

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
            [sys.executable, "-c", """
import sys,runpy,signal,pathlib
sys.path.insert(0, str(pathlib.Path(sys.argv[1]).parent))
import fleet_policy
m = runpy.run_path(sys.argv[1])
def interrupt(sig,frame):
    raise m["InterruptedBySignal"](sig)
signal.signal(signal.SIGTERM, interrupt)
try:
    with fleet_policy.lock(m["STATE_DIR"], "claude-1"):
        m["run_claude_attempt"]("claude-1",sys.argv[2],"hi","","","acceptEdits",30,quiet=True)
except m["InterruptedBySignal"] as e:
    sys.exit(128 + e.signum)
""",str(ENGINE),str(self.sb.ws)],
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
        sys.path.insert(0, str(ENGINE.parent))
        import fleet_policy
        with fleet_policy.lock(self.sb.state, "claude-1"):
            self.assertFalse(alive)


class TestEmbeddedShellSyntax(EnvMixin, unittest.TestCase):
    def test_bash_n(self):
        scripts = {"KILL_IN_CONTAINER": self.m.KILL_IN_CONTAINER}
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

    def test_legacy_entrypoints_do_not_dispatch_or_transfer(self):
        for path, args, error in (
            (ENGINE, ["--prompt","test","--repo","test","--json"],"use_isolated_client"),
            (HANDOFF,["--from","claude-1","--repo","demo","--json"],"cross_node_handoff_disabled")):
            p = subprocess.run([sys.executable,str(path),*args],env=self.sb.env,
                               capture_output=True,text=True,timeout=10)
            self.assertEqual(p.returncode,2,p.stderr)
            self.assertEqual(json.loads(p.stdout)["error"],error)
        self.assertFalse(self.sb.log("docker-calls.log"))
        self.assertFalse(list(self.sb.relay.iterdir()))


if __name__ == "__main__":
    unittest.main(verbosity=2)
