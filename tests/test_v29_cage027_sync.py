#!/usr/bin/env python3
"""Offline unit & regression tests for Claude-Cage v0.2.7-rc / PR #1831 sync on v2.9.0:
  1. Firefox ESR sign-in profile scripts:
     - Native defaults (no unnecessary user.js), optional --socks-proxy
     - Lossless v2.7 user.js & prefs.js migration (preserves cookies & unrelated user prefs)
     - WebDriver/Marionette/BiDi contamination detection & --clean-automation (+ extensions.lastAppBuildId)
     - Symlink guard & doc contracts
  2. Mihomo / Clash proxy config static preflight & hosts resolver:
     - Exact / +.domain / *.domain / .domain precedence
     - Cycle detection & >32 hop interception
     - Fake-IP 198.18.0.0/15, loopback, link-local, unspecified, empty target interception
     - IPv4-preferred selection over IPv6 in multi-IP lists
     - preserve_server_name populating sni / servername / ws-opts.headers.Host without overwriting explicit values
     - Literal IP missing SNI / WS Host warnings & socks5+tls warnings
     - egress-guard.py --check-mihomo & --preflight --mihomo-config integration
  3. Auth & challenge callback URL redaction across fleet_snapshot, fleet-run, egress-guard:
     - Normal URLs preserved
     - magic-link, /cai/magic-link, /api/challenge_redirect, OAuth/login, localhost/127.0.0.1/[::1] callbacks
     - Nested Firefox about:neterror / about:certerror u=<encoded_url> unwrapping & redaction
  4. egress-guard.py 90s non-renewing soft lease for runtime periodic recheck:
     - Default --recheck-grace-seconds 0 & --preflight remain strict Fail-Closed
     - First run without verified history -> Fail-Closed
     - Within 90s transient timeout -> grace_active=True, ok=True, verified_at NOT renewed
     - Expired (>90s) timeout -> hard Fail-Closed circuit-breaker
     - Clock rollback (now < verified_at) -> hard Fail-Closed
     - Symlink on recheck state file -> O_NOFOLLOW refused, no grace
     - Within 90s drifted IP or restricted region -> 0-tolerance hard Fail-Closed
"""
import importlib.util
import json
import os
import pathlib
import shutil
import stat
import subprocess
import sys
import tempfile
import unittest

ROOT = pathlib.Path(__file__).resolve().parent.parent
FF_SH = ROOT / "scripts" / "init-firefox-signin-profile.sh"
FF_PS1 = ROOT / "client" / "windows" / "init-firefox-signin-profile.ps1"
MIHOMO_CHK_PATH = ROOT / "server" / "bin" / "mihomo_config_check.py"
GUARD_PATH = ROOT / "server" / "bin" / "egress-guard.py"
FLEET_RUN_PATH = ROOT / "server" / "bin" / "fleet-run.py"

sys.path.insert(0, str(ROOT / "client"))
sys.dont_write_bytecode = True
import fleet_snapshot  # noqa: E402


def _load_mod(name, path, extra_env=None):
    old_env = dict(os.environ)
    if extra_env:
        os.environ.update(extra_env)
    try:
        spec = importlib.util.spec_from_file_location(name, str(path))
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        return mod
    finally:
        os.environ.clear()
        os.environ.update(old_env)


# ---------------------------------------------------------------------------
# 1. Firefox ESR clean profile, lossless v2.7 migration & automation cleaning
# ---------------------------------------------------------------------------

class TestFirefoxNativeDefaultsMigrationAndAutomation(unittest.TestCase):
    def setUp(self):
        self.tmp = pathlib.Path(tempfile.mkdtemp(prefix="v29-ff-"))

    def tearDown(self):
        shutil.rmtree(str(self.tmp), ignore_errors=True)

    def test_new_profile_defaults_no_userjs_and_optional_socks_proxy(self):
        pdir = self.tmp / "fresh-native"
        p = subprocess.run(
            ["bash", str(FF_SH), "--dir", str(pdir)],
            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=10,
        )
        self.assertEqual(p.returncode, 0, msg=p.stderr)
        self.assertTrue(pdir.is_dir())
        self.assertEqual(stat.S_IMODE(pdir.stat().st_mode), 0o700)
        self.assertFalse((pdir / "user.js").exists(), msg="Default profile must not create unnecessary user.js")
        self.assertIn("PREF_MODE=native-default", p.stdout)
        self.assertIn('firefox --no-remote --profile "{}"'.format(pdir), p.stdout)

        # Optional --socks-proxy HOST:PORT writes minimal SOCKS5-only user.js (0600)
        p2 = subprocess.run(
            ["bash", str(FF_SH), "--dir", str(pdir), "--socks-proxy", "127.0.0.1:10808"],
            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=10,
        )
        self.assertEqual(p2.returncode, 0, msg=p2.stderr)
        ujs = pdir / "user.js"
        self.assertTrue(ujs.is_file())
        self.assertEqual(stat.S_IMODE(ujs.stat().st_mode), 0o600)
        txt = ujs.read_text(encoding="utf-8")
        self.assertIn('user_pref("network.proxy.socks", "127.0.0.1");', txt)
        self.assertIn('user_pref("network.proxy.socks_port", 10808);', txt)
        self.assertIn('user_pref("network.proxy.socks_remote_dns", true);', txt)
        self.assertIn('user_pref("network.proxy.failover_direct", false);', txt)
        for banned in (
            "intl.accept_languages",
            "intl.locale.requested",
            "media.peerconnection.enabled",
            "network.http.http3.enable",
            "network.trr.mode",
            "browser.startup.page",
        ):
            self.assertNotIn(banned, txt)

    def test_v27_legacy_migration_exact_removal_preserves_cookies_and_user_prefs(self):
        pdir = self.tmp / "legacy-v27"
        pdir.mkdir(mode=0o700)
        cookies = pdir / "cookies.sqlite"
        cookies.write_bytes(b"SQLite format 3\x00dummy-session-cookie-bytes")

        # Legacy v2.7 user.js with ONLY legacy keys -> should be deleted cleanly after migration
        (pdir / "user.js").write_text(
            "// Clean isolated Firefox ESR sign-in profile generated by orca-claude\n"
            "// Manual sign-in only: no debugging ports, no automation extensions, no UA spoofing.\n"
            'user_pref("intl.accept_languages", "en-US,en");\n'
            'user_pref("intl.locale.requested", "en-US");\n'
            'user_pref("media.peerconnection.enabled", false);\n'
            'user_pref("network.http.http3.enable", false);\n'
            'user_pref("network.trr.mode", 5);\n'
            'user_pref("browser.startup.page", 0);\n'
            'user_pref("signon.rememberSignons", false);\n'
            'user_pref("browser.shell.checkDefaultBrowser", false);\n'
            'user_pref("network.dns.disablePrefetch", true);\n',
            encoding="utf-8",
        )
        # prefs.js contains both copied legacy overrides AND user's own custom prefs (including different values!)
        (pdir / "prefs.js").write_text(
            "// Mozilla User Preferences\n"
            'user_pref("intl.accept_languages", "en-US,en");\n'
            'user_pref("network.trr.mode", 5);\n'
            'user_pref("network.http.http3.enable", false);\n'
            'user_pref("media.peerconnection.enabled", false);\n'
            'user_pref("browser.startup.page", 0);\n'
            'user_pref("browser.startup.page", 3);\n'
            'user_pref("network.trr.mode", 2);\n'
            'user_pref("browser.download.dir", "/home/coder/Downloads");\n'
            'user_pref("intl.accept_languages", "ja,en-US,en");\n',
            encoding="utf-8",
        )

        p = subprocess.run(
            ["bash", str(FF_SH), "--dir", str(pdir), "--migrate"],
            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=10,
        )
        self.assertEqual(p.returncode, 0, msg=p.stderr)
        # Cookies untouched
        self.assertEqual(cookies.read_bytes(), b"SQLite format 3\x00dummy-session-cookie-bytes")
        # Legacy-only user.js removed cleanly
        self.assertFalse((pdir / "user.js").exists())
        # prefs.js kept user's own prefs & non-legacy values, stripped exact legacy overrides
        prefs_after = (pdir / "prefs.js").read_text(encoding="utf-8")
        self.assertEqual(stat.S_IMODE((pdir / "prefs.js").stat().st_mode), 0o600)
        self.assertNotIn('user_pref("intl.accept_languages", "en-US,en");', prefs_after)
        self.assertNotIn('user_pref("network.trr.mode", 5);', prefs_after)
        self.assertNotIn('user_pref("network.http.http3.enable", false);', prefs_after)
        self.assertNotIn('user_pref("media.peerconnection.enabled", false);', prefs_after)
        self.assertNotIn('user_pref("browser.startup.page", 0);', prefs_after)
        # Preserved user custom prefs
        self.assertIn('user_pref("browser.startup.page", 3);', prefs_after)
        self.assertIn('user_pref("network.trr.mode", 2);', prefs_after)
        self.assertIn('user_pref("browser.download.dir", "/home/coder/Downloads");', prefs_after)
        self.assertIn('user_pref("intl.accept_languages", "ja,en-US,en");', prefs_after)

    def test_webdriver_automation_detection_warn_and_clean_automation(self):
        pdir = self.tmp / "polluted"
        pdir.mkdir(mode=0o700)
        cookies = pdir / "cookies.sqlite"
        cookies.write_bytes(b"cookie-data")
        (pdir / "prefs.js").write_text(
            "// Mozilla User Preferences\n"
            'user_pref("remote.prefs.recommended.applied", true);\n'
            'user_pref("focusmanager.testmode", true);\n'
            'user_pref("marionette.port", 2828);\n'
            'user_pref("extensions.enabledScopes", 5);\n'
            'user_pref("extensions.lastAppBuildId", "20260101000000");\n'
            'user_pref("browser.theme.content-theme", 0);\n',
            encoding="utf-8",
        )

        # Without --clean-automation: emits prominent WARN, does NOT delete automation keys yet
        p_warn = subprocess.run(
            ["bash", str(FF_SH), "--dir", str(pdir)],
            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=10,
        )
        self.assertEqual(p_warn.returncode, 0, msg=p_warn.stderr)
        self.assertIn("WARN:", p_warn.stderr)
        self.assertIn("remote.prefs.recommended.applied", p_warn.stderr)
        self.assertIn("focusmanager.testmode", p_warn.stderr)
        self.assertIn("marionette.port", p_warn.stderr)
        self.assertIn("extensions.enabledScopes", p_warn.stderr)
        self.assertIn("remote.prefs.recommended.applied", (pdir / "prefs.js").read_text(encoding="utf-8"))

        # With --clean-automation: cleans frozen automation keys + clears extensions.lastAppBuildId
        p_clean = subprocess.run(
            ["bash", str(FF_SH), "--dir", str(pdir), "--clean-automation"],
            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=10,
        )
        self.assertEqual(p_clean.returncode, 0, msg=p_clean.stderr)
        self.assertIn("CLEARED_EXT_BUILD_CACHE=1", p_clean.stdout)
        prefs_cleaned = (pdir / "prefs.js").read_text(encoding="utf-8")
        for removed in (
            "remote.prefs.recommended.applied",
            "focusmanager.testmode",
            "marionette.port",
            "extensions.enabledScopes",
            "extensions.lastAppBuildId",
        ):
            self.assertNotIn(removed, prefs_cleaned)
        # Preserved normal user pref and cookies
        self.assertIn('user_pref("browser.theme.content-theme", 0);', prefs_cleaned)
        self.assertEqual(cookies.read_bytes(), b"cookie-data")

        # Non-5 extensions.enabledScopes must NOT be flagged or removed
        pdir2 = self.tmp / "normal-scopes"
        pdir2.mkdir(mode=0o700)
        (pdir2 / "prefs.js").write_text('user_pref("extensions.enabledScopes", 15);\n', encoding="utf-8")
        p_norm = subprocess.run(
            ["bash", str(FF_SH), "--dir", str(pdir2), "--clean-automation"],
            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=10,
        )
        self.assertEqual(p_norm.returncode, 0, msg=p_norm.stderr)
        self.assertNotIn("AUTOMATION_POLLUTION=", p_norm.stdout)
        self.assertIn('user_pref("extensions.enabledScopes", 15);', (pdir2 / "prefs.js").read_text(encoding="utf-8"))

    def test_symlink_profile_or_prefs_refused(self):
        real_dir = self.tmp / "real"
        real_dir.mkdir()
        link_dir = self.tmp / "link"
        link_dir.symlink_to(real_dir)
        p = subprocess.run(
            ["bash", str(FF_SH), "--dir", str(link_dir)],
            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=10,
        )
        self.assertNotEqual(p.returncode, 0)

        pdir = self.tmp / "prof-link-prefs"
        pdir.mkdir(mode=0o700)
        victim = self.tmp / "victim.js"
        victim.write_text("do-not-touch\n", encoding="utf-8")
        (pdir / "prefs.js").symlink_to(victim)
        p2 = subprocess.run(
            ["bash", str(FF_SH), "--dir", str(pdir)],
            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=10,
        )
        self.assertNotEqual(p2.returncode, 0)
        self.assertEqual(victim.read_text(encoding="utf-8"), "do-not-touch\n")


# ---------------------------------------------------------------------------
# 2. Mihomo / Clash proxy config preflight & hosts resolver
# ---------------------------------------------------------------------------

class TestMihomoConfigPreflightAndHosts(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.mc = _load_mod("mihomo_config_check_test", MIHOMO_CHK_PATH)

    def setUp(self):
        self.tmp = pathlib.Path(tempfile.mkdtemp(prefix="v29-mihomo-"))

    def tearDown(self):
        shutil.rmtree(str(self.tmp), ignore_errors=True)

    def test_hosts_precedence_exact_plus_star_dot(self):
        hosts = {
            "exact.edge.example.com": "203.0.113.1",
            "+.edge.example.com": "203.0.113.2",
            "*.sub.example.com": "203.0.113.3",
            ".sub.example.com": "203.0.113.4",
            "+.deep.example.com": "203.0.113.5",
        }
        # Exact wins over +.domain
        r1 = self.mc.resolve_host_mapping(hosts, "exact.edge.example.com")
        self.assertTrue(r1["ok"] and r1["resolved"] == "203.0.113.1")
        # +.domain matches apex AND deep subdomain
        r2 = self.mc.resolve_host_mapping(hosts, "edge.example.com")
        self.assertTrue(r2["ok"] and r2["resolved"] == "203.0.113.2")
        r3 = self.mc.resolve_host_mapping(hosts, "a.b.edge.example.com")
        self.assertTrue(r3["ok"] and r3["resolved"] == "203.0.113.2")
        # *.domain wins over .domain for single-label subdomain
        r4 = self.mc.resolve_host_mapping(hosts, "one.sub.example.com")
        self.assertTrue(r4["ok"] and r4["resolved"] == "203.0.113.3")
        # Multi-label subdomain falls through *.domain to .domain
        r5 = self.mc.resolve_host_mapping(hosts, "a.b.sub.example.com")
        self.assertTrue(r5["ok"] and r5["resolved"] == "203.0.113.4")
        # .domain does NOT match apex
        r6 = self.mc.resolve_host_mapping(hosts, "sub.example.com")
        self.assertFalse(r6["matched"])

    def test_hosts_cycle_and_32_hop_limit(self):
        cycle_hosts = {
            "a.example.com": "b.example.com",
            "b.example.com": "a.example.com",
        }
        rc = self.mc.resolve_host_mapping(cycle_hosts, "a.example.com")
        self.assertFalse(rc["ok"])
        self.assertEqual(rc["error_code"], "hosts_cycle_detected")

        # 33 hops (> 32) must fail
        deep_hosts = {"h{}.example.com".format(i): "h{}.example.com".format(i + 1) for i in range(33)}
        deep_hosts["h33.example.com"] = "203.0.113.50"
        rd = self.mc.resolve_host_mapping(deep_hosts, "h0.example.com")
        self.assertFalse(rd["ok"])
        self.assertEqual(rd["error_code"], "hosts_max_depth_exceeded")

        # 32 hops (<= 32) succeeds
        ok_hosts = {"h{}.example.com".format(i): "h{}.example.com".format(i + 1) for i in range(31)}
        ok_hosts["h31.example.com"] = "203.0.113.50"
        rok = self.mc.resolve_host_mapping(ok_hosts, "h0.example.com")
        self.assertTrue(rok["ok"])
        self.assertEqual(rok["resolved"], "203.0.113.50")

    def test_fake_ip_and_illegal_dial_targets_blocked(self):
        yaml_txt = """
hosts:
  bad-fake.example.com: 198.18.0.42
  bad-loop.example.com: 127.0.0.1
proxies:
  - name: p-fake
    type: trojan
    server: 198.19.10.5
    port: 443
    sni: relay.example.com
  - name: p-fake-v6mapped
    type: vless
    server: "::ffff:198.18.0.9"
    port: 443
    tls: true
    servername: relay.example.com
  - name: p-linklocal
    type: http
    server: 169.254.1.10
    port: 8080
  - name: p-empty
    type: socks5
    server: ""
    port: 1080
"""
        rep = self.mc.validate_mihomo_config(yaml_txt)
        self.assertFalse(rep["ok"])
        self.assertEqual(rep["status"], "FAIL")
        codes = {(f["target"], f["code"]) for f in rep["findings"] if f["severity"] == "FAIL"}
        self.assertIn(("hosts:bad-fake.example.com", "fake_ip_target"), codes)
        self.assertIn(("hosts:bad-loop.example.com", "loopback_target"), codes)
        self.assertIn(("p-fake", "fake_ip_target"), codes)
        self.assertIn(("p-fake-v6mapped", "fake_ip_target"), codes)
        self.assertIn(("p-linklocal", "link_local_target"), codes)
        self.assertIn(("p-empty", "empty_server"), codes)

    def test_ipv4_preferred_and_preserve_server_name_without_overwriting_explicit(self):
        yaml_txt = """
hosts:
  edge.example.com:
    - "2001:db8::10"
    - "198.51.100.77"
    - "203.0.113.88"
proxies:
  - name: tr-auto
    type: trojan
    server: edge.example.com
    port: 443
    network: ws
  - name: vl-explicit
    type: vless
    server: edge.example.com
    port: 443
    tls: true
    servername: custom-sni.example.com
    network: ws
    ws-opts:
      path: /ws
      headers:
        Host: custom-ws.example.com
  - name: vl-auto
    type: vless
    server: edge.example.com
    port: 443
    tls: true
  - name: s5-tls-host
    type: socks5
    server: edge.example.com
    port: 1080
    tls: true
"""
        rep = self.mc.validate_mihomo_config(yaml_txt)
        self.assertTrue(rep["ok"])  # no FAIL, only WARN for socks5+tls
        by_name = {p["name"]: p for p in rep["resolved_proxies"]}

        # Preferred first global unicast IPv4 over IPv6
        self.assertEqual(by_name["tr-auto"]["server"], "198.51.100.77")
        self.assertEqual(by_name["tr-auto"]["sni"], "edge.example.com")
        self.assertEqual(by_name["tr-auto"]["ws-opts"]["headers"]["Host"], "edge.example.com")

        # User-explicit servername & ws-opts.headers.Host MUST NOT be overwritten
        self.assertEqual(by_name["vl-explicit"]["server"], "198.51.100.77")
        self.assertEqual(by_name["vl-explicit"]["servername"], "custom-sni.example.com")
        self.assertEqual(by_name["vl-explicit"]["ws-opts"]["headers"]["Host"], "custom-ws.example.com")

        # vless auto-populates servername
        self.assertEqual(by_name["vl-auto"]["servername"], "edge.example.com")

        # socks5+tls emits warning
        warn_codes = [f["code"] for f in rep["findings"] if f["severity"] == "WARN"]
        self.assertIn("socks5_tls_cannot_preserve_sni", warn_codes)

    def test_literal_ip_missing_sni_ws_host_and_socks5_tls_warnings(self):
        yaml_txt = """
proxies:
  - name: tr-nosni
    type: trojan
    server: 203.0.113.10
    port: 443
  - name: hy2-nosni
    type: hysteria2
    server: 203.0.113.11
    port: 443
  - name: vm-ws-nohost
    type: vmess
    server: 203.0.113.12
    port: 443
    tls: true
    servername: cdn.example.com
    network: ws
  - name: http-tls-nosni
    type: http
    server: 203.0.113.13
    port: 443
    tls: true
  - name: s5-tls-ip
    type: socks5
    server: 203.0.113.14
    port: 1080
    tls: true
  - name: tr-ok
    type: trojan
    server: 203.0.113.15
    port: 443
    sni: ok.example.com
"""
        rep = self.mc.validate_mihomo_config(yaml_txt)
        self.assertTrue(rep["ok"])
        self.assertEqual(rep["status"], "WARN")
        warns = {(f["target"], f["code"]) for f in rep["findings"] if f["severity"] == "WARN"}
        self.assertIn(("tr-nosni", "literal_ip_tls_missing_sni"), warns)
        self.assertIn(("hy2-nosni", "literal_ip_tls_missing_sni"), warns)
        self.assertIn(("vm-ws-nohost", "literal_ip_ws_missing_host"), warns)
        self.assertIn(("http-tls-nosni", "literal_ip_tls_missing_sni"), warns)
        self.assertIn(("s5-tls-ip", "socks5_tls_literal_ip_no_sni"), warns)
        self.assertNotIn("tr-ok", {f["target"] for f in rep["findings"]})

    def test_egress_guard_cli_check_mihomo_integration(self):
        bad_cfg = self.tmp / "bad-mihomo.yaml"
        bad_cfg.write_text("proxies:\n  - name: n1\n    type: socks5\n    server: 198.18.0.1\n    port: 1080\n", encoding="utf-8")
        p = subprocess.run(
            [sys.executable, str(GUARD_PATH), "--check-mihomo", "--mihomo-config", str(bad_cfg), "--json"],
            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=10,
        )
        self.assertEqual(p.returncode, 2, msg=p.stderr)
        d = json.loads(p.stdout)
        self.assertFalse(d["ok"])
        self.assertEqual(d["findings"][0]["code"], "fake_ip_target")
        self.assertNotIn("resolved_proxies", d)

        ok_cfg = ROOT / "server" / "mihomo" / "config.example.yaml"
        p2 = subprocess.run(
            [sys.executable, str(GUARD_PATH), "--check-mihomo", "--mihomo-config", str(ok_cfg), "--json"],
            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=10,
        )
        self.assertEqual(p2.returncode, 0, msg=p2.stderr)
        d2 = json.loads(p2.stdout)
        self.assertTrue(d2["ok"])
        self.assertEqual(d2["status"], "PASS")


# ---------------------------------------------------------------------------
# 3. Auth & challenge callback URL redaction
# ---------------------------------------------------------------------------

class TestSensitiveAuthUrlRedaction(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.fr = _load_mod("fleet_run_redact_test", FLEET_RUN_PATH)
        cls.eg = _load_mod("egress_guard_redact_test", GUARD_PATH)

    def _assert_all_redactors(self, fn_check):
        for label, fn in (
            ("fleet_snapshot", fleet_snapshot.redact_sensitive_urls),
            ("fleet-run.redact_secrets", self.fr.redact_secrets),
            ("egress-guard", self.eg.redact_sensitive_urls),
        ):
            fn_check(label, fn)

    def test_normal_urls_preserved(self):
        sample = (
            "Docs https://example.com/guide?page=2&lang=en#top "
            "and health http://127.0.0.1:18790/health and https://claude.ai/docs"
        )
        def check(label, fn):
            self.assertEqual(fn(sample), sample, msg=label)
        self._assert_all_redactors(check)

    def test_magic_link_challenge_oauth_and_localhost_callbacks_redacted(self):
        cases = [
            ("https://claude.ai/magic-link?token=secret123&email=u", "https://claude.ai/magic-link?<REDACTED>", "secret123"),
            ("https://claude.com/magic-link?token=tok456#frag", "https://claude.com/magic-link?<REDACTED>", "tok456"),
            ("https://claude.ai/cai/magic-link?code=c789&state=s789", "https://claude.ai/cai/magic-link?<REDACTED>", "c789"),
            ("https://claude.ai/api/challenge_redirect?token=chalSecret&next=/", "https://claude.ai/api/challenge_redirect?<REDACTED>", "chalSecret"),
            ("https://console.anthropic.com/oauth/authorize?code=o123&state=st456", "https://console.anthropic.com/oauth/authorize?<REDACTED>", "o123"),
            ("https://platform.claude.com/login?token=platTok", "https://platform.claude.com/login?<REDACTED>", "platTok"),
            ("http://127.0.0.1:54321/callback?code=locCode&state=locState", "http://127.0.0.1:54321/callback?<REDACTED>", "locCode"),
            ("http://localhost:8080/auth#access_token=fragSecret", "http://localhost:8080/auth#<REDACTED>", "fragSecret"),
            ("http://[::1]:54321/cb?code=v6Code&state=v6State", "http://[::1]:54321/cb?<REDACTED>", "v6Code"),
        ]
        def check(label, fn):
            for raw, expected, secret in cases:
                out = fn("failed navigating to " + raw + ".")
                self.assertIn(expected + ".", out, msg=f"{label}: {raw} -> {out}")
                self.assertNotIn(secret, out, msg=f"{label}: secret leaked for {raw}")
        self._assert_all_redactors(check)

    def test_about_neterror_and_certerror_nested_u_unwrapping_redaction(self):
        neterr = (
            "timeout at about:neterror?e=netTimeout"
            "&u=https%3A%2F%2Fclaude.ai%2Fapi%2Fchallenge_redirect%3Ftoken%3DsuperSecretChal%26state%3Dst99"
            "&c=UTF-8&d=Timed%20out"
        )
        certerr = (
            "tls at about:certerror?e=nssBadCert"
            "&u=https%3A%2F%2Fclaude.ai%2Foauth%2Fauthorize%3Fcode%3DmyAuthCode%26state%3DmyState"
        )
        benign_err = "about:neterror?e=netTimeout&u=https%3A%2F%2Fexample.com%2Fstatus%3Fview%3D1"

        def check(label, fn):
            out1 = fn(neterr)
            self.assertIn("about:neterror?<REDACTED>", out1, msg=label + ": " + out1)
            self.assertNotIn("superSecretChal", out1, msg=label)
            self.assertNotIn("st99", out1, msg=label)

            out2 = fn(certerr)
            self.assertIn("about:certerror?<REDACTED>", out2, msg=label + ": " + out2)
            self.assertNotIn("myAuthCode", out2, msg=label)
            self.assertNotIn("myState", out2, msg=label)

            out3 = fn(benign_err)
            self.assertEqual(out3, benign_err, msg=label + ": benign error URL should stay intact")
        self._assert_all_redactors(check)

    def test_fleet_client_main_redacts_error_detail_and_result_urls(self):
        import io
        from unittest import mock

        fc = _load_mod("fleet_client_redact_test", ROOT / "client" / "fleet_client.py")
        leaked = (
            "redirect https://claude.ai/api/challenge_redirect?token=clientSecret1 "
            "and about:neterror?e=netTimeout&u=https%3A%2F%2Fclaude.ai%2Fmagic-link%3Ftoken%3DclientSecret2"
        )
        buf = io.StringIO()
        with mock.patch.object(fc, "execute", side_effect=fleet_snapshot.Invalid("auth_fail", leaked)), \
             mock.patch("sys.stdout", buf):
            rc = fc.main(["capabilities", "--json"])
        self.assertEqual(rc, 2)
        out = buf.getvalue()
        self.assertNotIn("clientSecret1", out)
        self.assertNotIn("clientSecret2", out)
        self.assertIn("https://claude.ai/api/challenge_redirect?<REDACTED>", out)
        self.assertIn("about:neterror?<REDACTED>", out)


# ---------------------------------------------------------------------------
# 4. egress-guard.py 90s non-renewing soft lease
# ---------------------------------------------------------------------------

class TestEgressGuardRecheckSoftLease(unittest.TestCase):
    def setUp(self):
        self.tmp = pathlib.Path(tempfile.mkdtemp(prefix="v29-egress-lease-"))
        self.g = _load_mod(
            "egress_guard_lease_test",
            GUARD_PATH,
            extra_env={
                "FLEET_STATE_DIR": str(self.tmp),
                "FLEET_COOLDOWNS_FILE": str(self.tmp / "cooldowns.json"),
                "EGRESS_GUARD_RETRY_SEC": "0",
                "EGRESS_GUARD_STAGGER_SEC": "0",
            },
        )

    def tearDown(self):
        shutil.rmtree(str(self.tmp), ignore_errors=True)

    def _geo_ok(self, ip="198.51.100.10", cc="US", asn="AS64501", org="Example ISP"):
        return (
            0,
            json.dumps({
                "status": "success", "query": ip, "country": cc, "countryCode": cc,
                "as": f"{asn} {org}", "org": org, "proxy": False, "hosting": False,
            }),
            "",
            200,
        )

    def _timeout(self, _inst, _url, _mt):
        return (28, "", "curl: (28) Operation timed out", 0)

    def test_first_run_no_history_timeout_always_fails_closed(self):
        base = {"claude-1": {"ip": "198.51.100.10", "country": "US", "asn": "AS64501", "org": "ISP", "locked_at": "2026-01-01T00:00:00Z"}}
        self.g.save_baseline_entries(base)
        # No verified recheck record exists yet -> grace MUST be denied & circuit-breaker tripped
        res, _ = self.g.evaluate_node("claude-1", base, curl_fn=self._timeout, now=1790000000, recheck_grace_seconds=90)
        self.assertFalse(res["ok"])
        self.assertFalse(res["grace_active"])
        self.assertTrue(res["tripped_circuit_breaker"])
        self.assertEqual(res["detail"], "grace_denied_no_verified_record")

    def test_90s_soft_lease_passes_non_renewing_and_trips_after_expiry(self):
        t0 = 1790000000
        ok_curl = lambda inst, url, mt: self._geo_ok()

        # 1. Lock baseline & establish verified_at = t0
        res_lock, new_b = self.g.evaluate_node("claude-1", {}, lock_baseline=True, curl_fn=ok_curl, now=t0)
        self.assertTrue(res_lock["ok"])
        self.g.save_baseline_entries({"claude-1": new_b})
        base = self.g.load_baseline()
        self.assertEqual(self.g.load_recheck_state()["claude-1"]["verified_at"], t0)
        self.assertEqual(stat.S_IMODE(self.g.RECHECK_STATE_FILE.stat().st_mode), 0o600)

        # 2. At t0 + 30s: transient timeout passes under soft lease (60s remaining), verified_at NOT renewed!
        res_g1, _ = self.g.evaluate_node("claude-1", base, curl_fn=self._timeout, now=t0 + 30, recheck_grace_seconds=90)
        self.assertTrue(res_g1["ok"])
        self.assertEqual(res_g1["status"], "grace_active")
        self.assertTrue(res_g1["grace_active"])
        self.assertEqual(res_g1["grace_remaining_sec"], 60)
        self.assertFalse(res_g1["tripped_circuit_breaker"])
        self.assertEqual(self.g.load_recheck_state()["claude-1"]["verified_at"], t0)

        # 3. At t0 + 80s: consecutive timeout still passes (10s remaining), STILL NOT renewed!
        res_g2, _ = self.g.evaluate_node("claude-1", base, curl_fn=self._timeout, now=t0 + 80, recheck_grace_seconds=90)
        self.assertTrue(res_g2["ok"])
        self.assertTrue(res_g2["grace_active"])
        self.assertEqual(res_g2["grace_remaining_sec"], 10)
        self.assertEqual(self.g.load_recheck_state()["claude-1"]["verified_at"], t0)

        # 4. At t0 + 91s: lease expired -> HARD fail-closed circuit-breaker!
        res_exp, _ = self.g.evaluate_node("claude-1", base, curl_fn=self._timeout, now=t0 + 91, recheck_grace_seconds=90)
        self.assertFalse(res_exp["ok"])
        self.assertFalse(res_exp["grace_active"])
        self.assertTrue(res_exp["tripped_circuit_breaker"])
        self.assertIn("recheck_grace_expired(91s>90s)", res_exp["cooldown_reason"])
        self.assertTrue(self.g.COOLDOWNS_FILE.exists())

    def test_clock_rollback_and_symlink_state_denied(self):
        t0 = 1790000100
        ok_curl = lambda inst, url, mt: self._geo_ok()
        _, new_b = self.g.evaluate_node("claude-2", {}, lock_baseline=True, curl_fn=ok_curl, now=t0)
        self.g.save_baseline_entries({"claude-2": new_b})
        base = self.g.load_baseline()

        # Clock rollback: now < verified_at -> MUST deny grace & fail closed
        res_rb, _ = self.g.evaluate_node("claude-2", base, curl_fn=self._timeout, now=t0 - 10, recheck_grace_seconds=90)
        self.assertFalse(res_rb["ok"])
        self.assertFalse(res_rb["grace_active"])
        self.assertTrue(res_rb["tripped_circuit_breaker"])
        self.assertEqual(res_rb["detail"], "grace_denied_clock_rollback")

        # Symlink recheck state file -> ignored via O_NOFOLLOW, grace denied
        real_state = self.tmp / "other.json"
        real_state.write_text(json.dumps({"claude-2": {"ip": "198.51.100.10", "country": "US", "verified_at": t0}}), encoding="utf-8")
        self.g.RECHECK_STATE_FILE.unlink()
        self.g.RECHECK_STATE_FILE.symlink_to(real_state)
        self.assertEqual(self.g.load_recheck_state(), {})
        res_sym, _ = self.g.evaluate_node("claude-2", base, curl_fn=self._timeout, now=t0 + 10, recheck_grace_seconds=90)
        self.assertFalse(res_sym["ok"])
        self.assertEqual(res_sym["detail"], "grace_denied_no_verified_record")

    def test_zero_tolerance_within_90s_for_drifted_ip_and_restricted_region(self):
        t0 = 1790000200
        ok_curl = lambda inst, url, mt: self._geo_ok(ip="198.51.100.10", cc="US")
        _, new_b = self.g.evaluate_node("claude-3", {}, lock_baseline=True, curl_fn=ok_curl, now=t0)
        self.g.save_baseline_entries({"claude-3": new_b})
        base = self.g.load_baseline()

        # Even 5s into grace window, drifted IP immediately trips circuit breaker
        drifted_curl = lambda inst, url, mt: self._geo_ok(ip="203.0.113.99", cc="US")
        res_drift, _ = self.g.evaluate_node("claude-3", base, curl_fn=drifted_curl, now=t0 + 5, recheck_grace_seconds=90)
        self.assertFalse(res_drift["ok"])
        self.assertFalse(res_drift["grace_active"])
        self.assertTrue(res_drift["tripped_circuit_breaker"])
        self.assertEqual(res_drift["status"], "drift_detected")

        # Even 5s into grace window, restricted region (CN) immediately trips circuit breaker
        self.g.clear_drift_cooldown("claude-3")
        cn_curl = lambda inst, url, mt: self._geo_ok(ip="198.51.100.10", cc="CN")
        res_cn, _ = self.g.evaluate_node("claude-3", base, curl_fn=cn_curl, now=t0 + 5, recheck_grace_seconds=90)
        self.assertFalse(res_cn["ok"])
        self.assertFalse(res_cn["grace_active"])
        self.assertTrue(res_cn["tripped_circuit_breaker"])
        self.assertIn("restricted_region(CN)", res_cn["cooldown_reason"])

    def test_cli_main_exit_codes_for_grace_active_vs_expired_and_preflight(self):
        import io
        from unittest import mock

        t0 = 1790000500
        ok_curl = lambda inst, url, mt: self._geo_ok(ip="198.51.100.10", cc="US")
        _, new_b = self.g.evaluate_node("claude-1", {}, lock_baseline=True, curl_fn=ok_curl, now=t0)
        self.g.save_baseline_entries({"claude-1": new_b})

        # Inside 90s grace window: main() returns 0 with grace_active=True
        buf = io.StringIO()
        with mock.patch.object(self.g, "exec_curl_in_container", side_effect=self._timeout), \
             mock.patch.object(self.g.time, "time", return_value=t0 + 25), \
             mock.patch("sys.stdout", buf):
            rc = self.g.main(["--node", "claude-1", "--recheck-grace-seconds", "90", "--json"])
        self.assertEqual(rc, 0, msg=buf.getvalue())
        payload = json.loads(buf.getvalue())
        self.assertTrue(payload["ok"])
        self.assertTrue(payload["grace_active"])
        self.assertEqual(payload["nodes"][0]["grace_remaining_sec"], 65)

        # Past 90s grace window: main() returns 2 (hard circuit-breaker)
        buf2 = io.StringIO()
        with mock.patch.object(self.g, "exec_curl_in_container", side_effect=self._timeout), \
             mock.patch.object(self.g.time, "time", return_value=t0 + 95), \
             mock.patch("sys.stdout", buf2):
            rc2 = self.g.main(["--node", "claude-1", "--recheck-grace-seconds", "90", "--json"])
        self.assertEqual(rc2, 2, msg=buf2.getvalue())
        payload2 = json.loads(buf2.getvalue())
        self.assertFalse(payload2["ok"])
        self.assertFalse(payload2["grace_active"])
        self.assertEqual(payload2["tripped_count"], 1)

        # --preflight with --mihomo-config containing Fake-IP fails closed
        bad_cfg = self.tmp / "fake-mihomo.yaml"
        bad_cfg.write_text("proxies:\n  - name: n1\n    type: socks5\n    server: 198.18.0.5\n    port: 1080\n", encoding="utf-8")
        def healthy_pf_curl(inst, url, mt):
            if "cdn-cgi/trace" in url:
                return (0, "fl=1\nip=198.51.100.10\nloc=US\ncolo=SJC\n", "", 200)
            if "dns-query" in url:
                return (0, "ok", "", 200)
            return self._geo_ok(ip="198.51.100.10", cc="US")
        pf = self.g.run_preflight(inst="claude-1", curl_fn=healthy_pf_curl, mihomo_config=str(bad_cfg))
        self.assertFalse(pf["ok"])
        mchk = [c for c in pf["checks"] if c["id"] == "mihomo_config"][0]
        self.assertEqual(mchk["status"], "FAIL")
        self.assertIn("fake_ip_target", mchk["detail"])


if __name__ == "__main__":
    unittest.main()
