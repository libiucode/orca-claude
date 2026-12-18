#!/usr/bin/env python3
"""Offline unit tests for server/bin/egress-guard.py (V2.2 Fail-Closed egress guard)."""
import http.server
import importlib.util
import json
import os
import pathlib
import shutil
import stat
import subprocess
import sys
import tempfile
import threading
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


class _MockEgressHandler(http.server.BaseHTTPRequestHandler):
    routes = {}

    def log_message(self, format, *args):
        return

    def do_GET(self):
        path_only = self.path.split("?", 1)[0]
        entry = self.routes.get(path_only)
        if entry is None:
            self.send_response(404)
            self.end_headers()
            return
        code, ctype, body = entry
        raw = body.encode("utf-8") if isinstance(body, str) else body
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)


class TestEgressGuardV24MockHttp(unittest.TestCase):
    """Offline mock HTTP server tests for --check-doh and --preflight (zero external network)."""

    def setUp(self):
        self.tmp = pathlib.Path(tempfile.mkdtemp(prefix="egress-v24-http-"))
        self.routes = {}

        class BoundHandler(_MockEgressHandler):
            routes = self.routes

        self.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), BoundHandler)
        self.port = self.server.server_address[1]
        self.base = "http://127.0.0.1:{}".format(self.port)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=2)
        shutil.rmtree(str(self.tmp), ignore_errors=True)

    def _run_cli(self, extra_args, extra_env=None):
        env = dict(os.environ)
        env.update({
            "FLEET_STATE_DIR": str(self.tmp),
            "FLEET_COOLDOWNS_FILE": str(self.tmp / "cooldowns.json"),
            "EGRESS_GUARD_RETRY_SEC": "0",
            "EGRESS_GUARD_STAGGER_SEC": "0",
            "EGRESS_GUARD_CURL_TIMEOUT": "5",
            "EGRESS_GUARD_GEO_URL": self.base + "/geo",
            "EGRESS_GUARD_FALLBACK_GEO_URL": self.base + "/geo-fallback",
            "EGRESS_GUARD_CF_TRACE_URL": self.base + "/cf-trace",
            "EGRESS_GUARD_AI_TRACE_URL": self.base + "/ai-trace",
            "EGRESS_GUARD_DOH_URLS": "{}/doh1,{}/doh2".format(self.base, self.base),
        })
        if extra_env:
            env.update(extra_env)
        p = subprocess.run(
            [sys.executable, str(GUARD_PATH)] + extra_args,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            env=env,
            timeout=20,
        )
        return p.returncode, p.stdout, p.stderr

    def _set_healthy_routes(self, ip="198.51.100.10", cc="US", tz="America/Los_Angeles"):
        self.routes.clear()
        self.routes["/geo"] = (
            200,
            "application/json",
            json.dumps({
                "status": "success",
                "query": ip,
                "country": "United States" if cc == "US" else cc,
                "countryCode": cc,
                "timezone": tz,
                "as": "AS64501 Example ISP",
                "org": "Example ISP",
                "proxy": False,
                "hosting": False,
            }),
        )
        self.routes["/geo-fallback"] = (503, "text/plain", "unavailable")
        self.routes["/doh1"] = (200, "application/dns-json", json.dumps({"Status": 0, "Answer": [{"data": "192.0.2.1"}]}))
        self.routes["/doh2"] = (200, "application/dns-message", b"\x00\x00\x81\x80\x00\x01\x00\x01")
        self.routes["/cf-trace"] = (200, "text/plain", "fl=1\nip={}\nloc={}\ncolo=SJC\n".format(ip, cc))
        self.routes["/ai-trace"] = (200, "text/plain", "fl=2\nip={}\nloc={}\ncolo=SJC\n".format(ip, cc))

    def test_check_doh_success_with_fallback(self):
        self._set_healthy_routes()
        self.routes["/doh1"] = (503, "text/plain", "down")
        rc, out, err = self._run_cli(["--check-doh", "--json"])
        self.assertEqual(rc, 0, msg=err)
        d = json.loads(out)
        self.assertTrue(d["ok"])
        self.assertTrue(d["dohReachable"])
        self.assertEqual(d["reachableCount"], 1)
        self.assertEqual(d["totalCount"], 2)

    def test_check_doh_all_fail_closed(self):
        self._set_healthy_routes()
        self.routes["/doh1"] = (503, "text/plain", "down")
        self.routes["/doh2"] = (502, "text/plain", "bad gateway")
        rc, out, err = self._run_cli(["--check-doh", "--json"])
        self.assertEqual(rc, 2, msg=err)
        d = json.loads(out)
        self.assertFalse(d["ok"])
        self.assertFalse(d["dohReachable"])
        self.assertEqual(d["reachableCount"], 0)

    def test_preflight_pass_and_json_schema(self):
        self._set_healthy_routes(ip="198.51.100.10", cc="US", tz="America/Los_Angeles")
        rc, out, err = self._run_cli(["--preflight", "--expected-tz", "America/Los_Angeles", "--json"])
        self.assertEqual(rc, 0, msg=err)
        d = json.loads(out)
        for key in ("ok", "checks", "exitIp", "country", "recommendedTz", "splitRoutingDetected", "dohReachable"):
            self.assertIn(key, d)
        self.assertTrue(d["ok"])
        self.assertEqual(d["exitIp"], "198.51.100.10")
        self.assertEqual(d["country"], "US")
        self.assertEqual(d["recommendedTz"], "America/Los_Angeles")
        self.assertFalse(d["splitRoutingDetected"])
        self.assertTrue(d["dohReachable"])
        ids = {c["id"]: c["status"] for c in d["checks"]}
        self.assertEqual(ids["egress_geo"], "PASS")
        self.assertEqual(ids["doh"], "PASS")
        self.assertEqual(ids["split_routing"], "PASS")
        self.assertEqual(ids["timezone_alignment"], "PASS")

        # Saved summary should be readable via --status-summary --json
        rc2, out2, _ = self._run_cli(["--status-summary", "--json"])
        self.assertEqual(rc2, 0)
        s = json.loads(out2)
        self.assertTrue(s["hasPreflight"])
        self.assertTrue(s["preflight"]["ok"])

    def test_preflight_restricted_region_fail_closed(self):
        self._set_healthy_routes(ip="198.51.100.88", cc="CN", tz="Asia/Shanghai")
        rc, out, err = self._run_cli(["--preflight", "--json"])
        self.assertEqual(rc, 2, msg=err)
        d = json.loads(out)
        self.assertFalse(d["ok"])
        self.assertEqual(d["country"], "CN")
        ids = {c["id"]: c["status"] for c in d["checks"]}
        self.assertEqual(ids["egress_geo"], "FAIL")

    def test_preflight_sni_split_routing_detected_fail_closed(self):
        self._set_healthy_routes(ip="198.51.100.10", cc="US", tz="America/Los_Angeles")
        self.routes["/ai-trace"] = (200, "text/plain", "fl=2\nip=203.0.113.77\nloc=DE\ncolo=FRA\n")
        rc, out, err = self._run_cli(["--preflight", "--json"])
        self.assertEqual(rc, 2, msg=err)
        d = json.loads(out)
        self.assertFalse(d["ok"])
        self.assertTrue(d["splitRoutingDetected"])
        ids = {c["id"]: c["status"] for c in d["checks"]}
        self.assertEqual(ids["split_routing"], "FAIL")

    def test_preflight_doh_unreachable_fail_closed(self):
        self._set_healthy_routes(ip="198.51.100.10", cc="US", tz="America/Los_Angeles")
        self.routes["/doh1"] = (503, "text/plain", "down")
        self.routes["/doh2"] = (503, "text/plain", "down")
        rc, out, err = self._run_cli(["--preflight", "--json"])
        self.assertEqual(rc, 2, msg=err)
        d = json.loads(out)
        self.assertFalse(d["ok"])
        self.assertFalse(d["dohReachable"])
        ids = {c["id"]: c["status"] for c in d["checks"]}
        self.assertEqual(ids["doh"], "FAIL")

    def test_v25_geoip_host_fallback_opt_in_and_ip_mismatch_blocked(self):
        g = load_guard(self.tmp)
        # Proxy GeoIP fails with TLS EOF, Cloudflare trace returns measured exit IP 198.51.100.55
        def proxy_curl(inst, url, mt):
            if "cdn-cgi/trace" in url:
                return (0, "fl=1\nip=198.51.100.55\nloc=US\ncolo=SJC\n", "", 200)
            return (35, "", "curl: (35) OpenSSL SSL_connect: unexpected eof while reading", 0)

        host_calls = []
        def host_curl_matching(_inst, url, mt):
            host_calls.append(url)
            return (
                0,
                json.dumps({
                    "status": "success",
                    "query": "198.51.100.55",
                    "country": "United States",
                    "countryCode": "US",
                    "timezone": "America/Los_Angeles",
                    "as": "AS64555 Example ISP",
                    "org": "Example ISP",
                }),
                "",
                200,
            )

        # 1. Default OFF: never calls host_curl_fn, fails closed with country_lookup_failed
        r_off = g.probe_node_geo("claude-1", curl_fn=proxy_curl, geoip_host_fallback=False, host_curl_fn=host_curl_matching)
        self.assertFalse(r_off["ok"])
        self.assertEqual(r_off["error_kind"], "country_lookup_failed")
        self.assertEqual(host_calls, [])

        # 2. Opt-in ON with matching measured IPv4 -> PASS
        r_on = g.probe_node_geo("claude-1", curl_fn=proxy_curl, geoip_host_fallback=True, host_curl_fn=host_curl_matching)
        self.assertTrue(r_on["ok"])
        self.assertTrue(r_on["sample"]["geoip_host_fallback"])
        self.assertEqual(r_on["sample"]["ip"], "198.51.100.55")
        self.assertEqual(r_on["sample"]["country"], "US")
        self.assertEqual(len(host_calls), 1)
        self.assertIn("198.51.100.55", host_calls[0])

        # 3. Opt-in ON with mismatched IP returned by host GeoIP -> Fail-Closed!
        def host_curl_mismatch(_inst, url, mt):
            return (
                0,
                json.dumps({
                    "status": "success",
                    "query": "203.0.113.1",
                    "country": "United States",
                    "countryCode": "US",
                    "as": "AS64599 Wrong Host",
                }),
                "",
                200,
            )

        r_bad = g.probe_node_geo("claude-1", curl_fn=proxy_curl, geoip_host_fallback=True, host_curl_fn=host_curl_mismatch)
        self.assertFalse(r_bad["ok"])
        self.assertEqual(r_bad["error_kind"], "geoip_host_fallback_ip_mismatch")

    def test_v25_error_dedup_proxy_core_vs_config_and_30d_ip_churn(self):
        g = load_guard(self.tmp)
        self.assertEqual(g.classify_curl_failure(5, "curl: (5) Could not resolve proxy: badhost", 0), "proxy_config_error")
        self.assertEqual(g.classify_curl_failure(7, "Failed to connect to 127.0.0.1 port 18080", 0), "proxy_bridge_down")
        self.assertEqual(g.classify_curl_failure(35, "OpenSSL SSL_connect: unexpected eof", 0), "tls_eof")

        self.assertEqual(g.dedupe_probe_errors(["tls_eof", "tls_eof", "tls_eof"]), "tls_eof (all 3 probes)")
        self.assertEqual(g.dedupe_probe_errors(["tls_eof", "timeout", "tls_eof"]), "tls_eof (x2), timeout (x1)")

        # 30-day rolling IP churn tiers + pruning old entries
        t0 = 1790000000
        c1 = g.record_exit_ip_history("claude-1", "198.51.100.1", now=t0 - 35 * 86400)  # will expire
        self.assertEqual(c1["level"], "ok")
        g.record_exit_ip_history("claude-1", "198.51.100.2", now=t0)
        c2 = g.record_exit_ip_history("claude-1", "198.51.100.3", now=t0 + 60)
        self.assertEqual(c2["distinct_ip_count"], 2)  # old .1 pruned
        self.assertEqual(c2["level"], "ok")
        c3 = g.record_exit_ip_history("claude-1", "198.51.100.4", now=t0 + 120)
        self.assertEqual(c3["distinct_ip_count"], 3)
        self.assertEqual(c3["level"], "warn")
        self.assertIn("ip_churn_warn", c3["warning"])
        g.record_exit_ip_history("claude-1", "198.51.100.5", now=t0 + 180)
        c5 = g.record_exit_ip_history("claude-1", "198.51.100.6", now=t0 + 240)
        self.assertEqual(c5["distinct_ip_count"], 5)
        self.assertEqual(c5["level"], "high")
        self.assertIn("ip_churn_high", c5["warning"])

    def test_v27_platform_claude_com_default_split_domains_and_subdomain_divergence(self):
        old_ai = os.environ.pop("EGRESS_GUARD_AI_TRACE_URL", None)
        old_sp = os.environ.pop("EGRESS_GUARD_SPLIT_URLS", None)
        try:
            g = load_guard(self.tmp)
            defaults = g.get_split_trace_urls()
            self.assertEqual(
                defaults,
                [
                    "https://claude.ai/cdn-cgi/trace",
                    "https://api.anthropic.com/cdn-cgi/trace",
                    "https://platform.claude.com/cdn-cgi/trace",
                ],
            )

            # 1. All three default domains + cloudflare.com agree -> PASS
            seen_urls = []
            def consistent_curl(inst, url, mt):
                seen_urls.append(url)
                if "cdn-cgi/trace" in url:
                    return (0, "fl=1\nip=198.51.100.40\nloc=US\ncolo=SJC\n", "", 200)
                if "dns-query" in url:
                    return (0, "ok", "", 200)
                return (
                    0,
                    json.dumps({
                        "status": "success",
                        "query": "198.51.100.40",
                        "country": "United States",
                        "countryCode": "US",
                        "timezone": "America/Los_Angeles",
                        "as": "AS64501 Example ISP",
                        "org": "Example ISP",
                    }),
                    "",
                    200,
                )

            pf_ok = g.run_preflight(inst="claude-1", expected_tz="America/Los_Angeles", curl_fn=consistent_curl)
            self.assertTrue(pf_ok["ok"])
            self.assertFalse(pf_ok["splitRoutingDetected"])
            self.assertIn("https://claude.ai/cdn-cgi/trace", seen_urls)
            self.assertIn("https://api.anthropic.com/cdn-cgi/trace", seen_urls)
            self.assertIn("https://platform.claude.com/cdn-cgi/trace", seen_urls)
            split_chk = [c for c in pf_ok["checks"] if c["id"] == "split_routing"][0]
            self.assertEqual(split_chk["status"], "PASS")
            hosts = [t["host"] for t in split_chk["meta"]["targets"]]
            self.assertEqual(hosts, ["claude.ai", "api.anthropic.com", "platform.claude.com"])

            # 2. Only platform.claude.com diverges -> Fail-Closed splitRoutingDetected=True
            def platform_diverged_curl(inst, url, mt):
                if "platform.claude.com" in url:
                    return (0, "fl=9\nip=203.0.113.88\nloc=DE\ncolo=FRA\n", "", 200)
                return consistent_curl(inst, url, mt)

            pf_bad = g.run_preflight(inst="claude-1", expected_tz="America/Los_Angeles", curl_fn=platform_diverged_curl)
            self.assertFalse(pf_bad["ok"])
            self.assertTrue(pf_bad["splitRoutingDetected"])
            bad_chk = [c for c in pf_bad["checks"] if c["id"] == "split_routing"][0]
            self.assertEqual(bad_chk["status"], "FAIL")
            self.assertIn("platform.claude.com", bad_chk["detail"])

            # Redaction masks target IPs as well
            masked = g.redact_preflight_for_display(pf_bad, mask=True)
            m_chk = [c for c in masked["checks"] if c["id"] == "split_routing"][0]
            self.assertEqual(m_chk["meta"]["targets"][2]["ip"], "203.0.*.*")

            # 3. evaluate_node(--check-split) also detects platform.claude.com split routing
            base = {"claude-1": {"ip": "198.51.100.40", "country": "US", "asn": "AS64501", "org": "ISP", "locked_at": "2026-01-01T00:00:00Z"}}
            ev, _ = g.evaluate_node("claude-1", base, check_split=True, curl_fn=platform_diverged_curl)
            self.assertIn("split_routing_detected", ev["warning"])
            self.assertTrue(ev["split_check"]["split_routing_detected"])
            self.assertEqual(len(ev["split_check"]["targets"]), 3)
            self.assertEqual(ev["split_check"]["targets"][2]["host"], "platform.claude.com")
        finally:
            if old_ai is not None:
                os.environ["EGRESS_GUARD_AI_TRACE_URL"] = old_ai
            if old_sp is not None:
                os.environ["EGRESS_GUARD_SPLIT_URLS"] = old_sp

    def test_v27_cli_split_urls_override_with_mock_http(self):
        self._set_healthy_routes(ip="198.51.100.10", cc="US", tz="America/Los_Angeles")
        self.routes["/claude-trace"] = (200, "text/plain", "fl=1\nip=198.51.100.10\nloc=US\ncolo=SJC\n")
        self.routes["/api-trace"] = (200, "text/plain", "fl=2\nip=198.51.100.10\nloc=US\ncolo=SJC\n")
        self.routes["/platform-trace"] = (200, "text/plain", "fl=3\nip=203.0.113.99\nloc=DE\ncolo=FRA\n")
        split_csv = "{0}/claude-trace,{0}/api-trace,{0}/platform-trace".format(self.base)
        rc, out, err = self._run_cli(["--preflight", "--split-urls", split_csv, "--json"])
        self.assertEqual(rc, 2, msg=err)
        d = json.loads(out)
        self.assertFalse(d["ok"])
        self.assertTrue(d["splitRoutingDetected"])
        chk = [c for c in d["checks"] if c["id"] == "split_routing"][0]
        self.assertEqual(len(chk["meta"]["targets"]), 3)
        self.assertIn("platform-trace", chk["detail"])


if __name__ == "__main__":
    unittest.main()
