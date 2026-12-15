#!/usr/bin/env python3
"""Offline unit tests for server/bin/egress-guard.py (V2.2 Fail-Closed egress guard)."""
import importlib.util
import json
import os
import pathlib
import shutil
import stat
import sys
import tempfile
import time
import unittest
from unittest import mock

ROOT = pathlib.Path(__file__).resolve().parent.parent
GUARD_PATH = ROOT / "server" / "bin" / "egress-guard.py"
sys.path.insert(0, str(ROOT / "server" / "bin"))
sys.dont_write_bytecode = True
import fleet_probe  # noqa: E402


def load_guard(state_dir):
    os.environ["FLEET_STATE_DIR"] = str(state_dir)
    os.environ["FLEET_COOLDOWNS_FILE"] = str(state_dir / "cooldowns.json")
    os.environ["EGRESS_GUARD_RETRY_SEC"] = "0"
    os.environ["EGRESS_GUARD_STAGGER_SEC"] = "0"
    spec = importlib.util.spec_from_file_location("egress_guard_mod", str(GUARD_PATH))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


class TestEgressGuard(unittest.TestCase):
    def setUp(self):
        self.tmp = pathlib.Path(tempfile.mkdtemp(prefix="egress-guard-test-"))
        self._old_env = dict(os.environ)
        self.g = load_guard(self.tmp)

    def tearDown(self):
        os.environ.clear()
        os.environ.update(self._old_env)
        shutil.rmtree(str(self.tmp), ignore_errors=True)

    def _ipapi_ok(self, ip="198.51.100.10", cc="US", asn="AS64501", org="Example ISP"):
        return (
            0,
            json.dumps({
                "status": "success",
                "query": ip,
                "country": "United States" if cc == "US" else cc,
                "countryCode": cc,
                "as": f"{asn} {org}",
                "org": org,
                "proxy": False,
                "hosting": False,
            }),
            "",
            200,
        )

    def test_lock_baseline_permissions_and_steady_match(self):
        curl_fn = lambda inst, url, mt: self._ipapi_ok()
        res, new_b = self.g.evaluate_node("claude-1", {}, lock_baseline=True, curl_fn=curl_fn)
        self.assertEqual(res["status"], "locked")
        self.assertTrue(res["ok"])
        self.assertIsNotNone(new_b)
        self.g.save_baseline_entries({"claude-1": new_b})
        mode = stat.S_IMODE(self.g.BASELINE_FILE.stat().st_mode)
        self.assertEqual(mode, 0o600)

        loaded = self.g.load_baseline()
        self.assertEqual(loaded["claude-1"]["ip"], "198.51.100.10")
        self.assertEqual(loaded["claude-1"]["country"], "US")
        self.assertEqual(loaded["claude-1"]["asn"], "AS64501")

        # Subsequent matching probe passes cleanly
        res2, _ = self.g.evaluate_node("claude-1", loaded, lock_baseline=False, curl_fn=curl_fn)
        self.assertEqual(res2["status"], "ok")
        self.assertTrue(res2["ok"])
        self.assertFalse(res2["tripped_circuit_breaker"])

    def test_transient_timeout_retries_once_and_preserves_baseline(self):
        base = {"claude-2": {"ip": "198.51.100.20", "country": "US", "asn": "AS64502", "org": "ISP2", "locked_at": "2026-01-01T00:00:00Z"}}
        self.g.save_baseline_entries(base)

        # Case 1: timeout on first attempt, success on retry -> ok + retried=True
        calls = []
        def flaky_once(inst, url, mt):
            calls.append(url)
            if len(calls) == 1:
                return (28, "", "curl: (28) Operation timed out", 0)
            return self._ipapi_ok(ip="198.51.100.20", cc="US", asn="AS64502", org="ISP2")

        sleeps = []
        res, _ = self.g.evaluate_node("claude-2", base, curl_fn=flaky_once, sleep_fn=sleeps.append)
        self.assertEqual(res["status"], "ok")
        self.assertTrue(res["retried"])
        self.assertFalse(res["tripped_circuit_breaker"])
        self.assertEqual(len(calls), 2)

        # Case 2: double timeout -> transient_timeout warning, NO baseline deletion, NO drift cooldown
        always_timeout = lambda inst, url, mt: (28, "", "curl: (28) Connection timed out", 0)
        res2, _ = self.g.evaluate_node("claude-2", base, curl_fn=always_timeout, sleep_fn=sleeps.append)
        self.assertEqual(res2["status"], "transient_timeout")
        self.assertTrue(res2["retried"])
        self.assertFalse(res2["tripped_circuit_breaker"])
        self.assertEqual(self.g.load_baseline()["claude-2"]["ip"], "198.51.100.20")
        self.assertFalse(self.g.COOLDOWNS_FILE.exists())

    def test_drift_trips_cooldown_and_blocks_fleet_pick_until_cleared(self):
        base = {"claude-3": {"ip": "198.51.100.30", "country": "IN", "asn": "AS64503", "org": "ISP3", "locked_at": "2026-01-01T00:00:00Z"}}
        self.g.save_baseline_entries(base)

        drifted = lambda inst, url, mt: self._ipapi_ok(ip="203.0.113.99", cc="NL", asn="AS64599", org="OtherISP")
        now = int(time.time())
        res, _ = self.g.evaluate_node("claude-3", base, curl_fn=drifted, now=now)
        self.assertEqual(res["status"], "drift_detected")
        self.assertTrue(res["tripped_circuit_breaker"])
        self.assertIn("country_changed(IN->NL)", res["cooldown_reason"])
        self.assertIn("asn_changed(AS64503->AS64599)", res["cooldown_reason"])
        self.assertIn("ip_changed", res["cooldown_reason"])

        # Verify fleet_probe surfaces egress_drift and blocks fleet-pick
        cd = json.loads(self.g.COOLDOWNS_FILE.read_text())
        c = fleet_probe.Container("orca-claude-3|running|Up 1h|")
        c.probe = {
            "tz": "Asia/Kolkata", "proxy": True, "print": 0, "worker": 0, "tui": 0,
            "has_tool_child": False, "age": 999999, "repos": ["demo"],
            "repo_git_lock": False, "repo_recent_age": 999999,
            "auth": {"loggedIn": True, "email": "node3@example.com", "tier": "pro"},
        }
        info = fleet_probe.build_info(c, now, cd, {}, True, None, False, None, base["claude-3"])
        self.assertTrue(info["egress_drift"])
        self.assertFalse(info["eligible"])
        self.assertIn("egress_drift", info["block_reasons"])
        sel = fleet_probe.select({"timestamp": now, "instances": [info]}, "demo", "", "")
        self.assertFalse(sel["ok"])
        self.assertIsNone(sel["earliest_resume_at"])

        # Clear drift restores eligibility
        clr = self.g.clear_drift_cooldown("us-claude-3")
        self.assertTrue(clr["cleared"])
        cd_after = json.loads(self.g.COOLDOWNS_FILE.read_text())
        self.assertNotIn("claude-3", cd_after)

    def test_clear_drift_does_not_clobber_rate_limit_cooldown(self):
        now = int(time.time())
        self.g.COOLDOWNS_FILE.write_text(json.dumps({
            "claude-4": {"cooldown_until": now + 1800, "reason": "rate_limit_5h"}
        }))
        clr = self.g.clear_drift_cooldown("claude-4")
        self.assertFalse(clr["ok"])
        self.assertFalse(clr["cleared"])
        self.assertEqual(json.loads(self.g.COOLDOWNS_FILE.read_text())["claude-4"]["reason"], "rate_limit_5h")

    def test_fail_closed_on_country_lookup_failure_and_proxy_auth_rejected(self):
        # Country lookup failure (both primary and fallback fail to return valid countryCode)
        bad_geo = lambda inst, url, mt: (0, json.dumps({"status": "fail", "message": "private range"}), "", 200)
        res, _ = self.g.evaluate_node("claude-4", {}, curl_fn=bad_geo)
        self.assertEqual(res["status"], "fail_closed")
        self.assertTrue(res["tripped_circuit_breaker"])
        self.assertEqual(res["cooldown_reason"], "egress_drift:country_lookup_failed")

        # Proxy auth rejection (HTTP 407)
        auth_407 = lambda inst, url, mt: (56, "", "CONNECT tunnel failed, response 407 Proxy Authentication Required", 407)
        res2, _ = self.g.evaluate_node("claude-5", {}, curl_fn=auth_407)
        self.assertEqual(res2["status"], "fail_closed")
        self.assertTrue(res2["tripped_circuit_breaker"])
        self.assertEqual(res2["cooldown_reason"], "egress_drift:proxy_auth_rejected")

    def test_check_split_routing_detection(self):
        base = {"claude-1": {"ip": "198.51.100.10", "country": "US", "asn": "AS64501", "org": "ISP1", "locked_at": "2026-01-01T00:00:00Z"}}
        def split_curl(inst, url, mt):
            if "cdn-cgi/trace" in url:
                return (0, "fl=1\nip=203.0.113.77\nloc=DE\ncolo=FRA\n", "", 200)
            return self._ipapi_ok(ip="198.51.100.10", cc="US", asn="AS64501")

        res, _ = self.g.evaluate_node("claude-1", base, check_split=True, curl_fn=split_curl)
        self.assertEqual(res["status"], "ok")
        self.assertEqual(res["warning"], "split_routing_detected")
        self.assertTrue(res["split_check"]["split_routing_detected"])
        self.assertTrue(res["split_check"]["loc_mismatch"])

    def test_exec_curl_enforces_no_keepalive_and_env_hardening(self):
        fake_proc = mock.Mock(returncode=0, stdout="ok\n__HTTP_CODE__=200\n", stderr="")
        with mock.patch("subprocess.run", return_value=fake_proc) as m_run:
            rc, body, err, code = self.g.exec_curl_in_container("claude-5", "http://ip-api.com/json/")
            self.assertEqual((rc, body, code), (0, "ok", 200))
            argv = m_run.call_args[0][0]
            self.assertIn("--no-keepalive", argv)
            self.assertIn("EGRESS_PROXY_URL=", argv)
            self.assertIn("DISABLE_AUTOUPDATER=1", argv)
            self.assertIn("http://127.0.0.1:18080", argv)


if __name__ == "__main__":
    unittest.main()
