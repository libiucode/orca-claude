#!/usr/bin/env python3
"""Offline unit tests for orca-claude Firefox ESR sign-in scripts & doc contracts (v2.7 -> v2.9 native defaults):
  1. scripts/init-firefox-signin-profile.sh (0700 dir, native defaults without artificial user.js,
     optional 0600 minimal SOCKS5 user.js, zero debugging flags, Bash 3.2 lint)
  2. client/windows/init-firefox-signin-profile.ps1 (static syntax & semantic contract)
  3. CLI capabilities --json & documentation cross-links
"""
import json
import os
import pathlib
import re
import shutil
import stat
import subprocess
import tempfile
import unittest

ROOT = pathlib.Path(__file__).resolve().parent.parent
FF_SH = ROOT / "scripts" / "init-firefox-signin-profile.sh"
FF_PS1 = ROOT / "client" / "windows" / "init-firefox-signin-profile.ps1"


class TestV27FirefoxProfileAndContracts(unittest.TestCase):
    def setUp(self):
        self.tmp = pathlib.Path(tempfile.mkdtemp(prefix="v27-ff-"))

    def tearDown(self):
        shutil.rmtree(str(self.tmp), ignore_errors=True)

    def test_firefox_sh_bash32_compatible_and_syntax(self):
        p = subprocess.run(
            ["bash", "-n", str(FF_SH)],
            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=5,
        )
        self.assertEqual(p.returncode, 0, msg=p.stderr)

        non_comment = "\n".join(
            l for l in FF_SH.read_text(encoding="utf-8").splitlines()
            if not l.lstrip().startswith("#")
        )
        self.assertIsNone(
            re.search(r"(^|[^a-z])(mapfile|readarray|declare -A|wait -n|local -n)([^a-z]|$)|\$\{[A-Za-z_]+(,,|\^\^)\}", non_comment),
            msg="Bash 4+-only syntax detected in init-firefox-signin-profile.sh",
        )

    def test_firefox_sh_native_defaults_and_optional_minimal_socks5_no_debug_ports(self):
        profile_dir = self.tmp / "claude-1-profile"
        # Default invocation: 0700 dir, NO unnecessary user.js overrides
        p_def = subprocess.run(
            ["bash", str(FF_SH), "--dir", str(profile_dir)],
            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=10,
        )
        self.assertEqual(p_def.returncode, 0, msg=p_def.stderr)
        self.assertTrue(profile_dir.is_dir())
        self.assertEqual(stat.S_IMODE(profile_dir.stat().st_mode), 0o700)
        self.assertFalse((profile_dir / "user.js").exists())
        self.assertIn('firefox --no-remote --profile "{}"'.format(profile_dir), p_def.stdout)

        # Explicit SOCKS5 proxy writes minimal 0600 user.js without artificial intl/http3/trr/webrtc overrides
        p = subprocess.run(
            [
                "bash", str(FF_SH),
                "--dir", str(profile_dir),
                "--socks-host", "127.0.0.1",
                "--socks-port", "1080",
            ],
            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=10,
        )
        self.assertEqual(p.returncode, 0, msg=p.stderr)

        user_js = profile_dir / "user.js"
        self.assertTrue(user_js.is_file())
        self.assertEqual(stat.S_IMODE(user_js.stat().st_mode), 0o600)

        js = user_js.read_text(encoding="utf-8")
        for expected in (
            'user_pref("network.proxy.type", 1);',
            'user_pref("network.proxy.socks", "127.0.0.1");',
            'user_pref("network.proxy.socks_port", 1080);',
            'user_pref("network.proxy.socks_version", 5);',
            'user_pref("network.proxy.socks_remote_dns", true);',
            'user_pref("network.proxy.no_proxies_on", "");',
            'user_pref("network.proxy.failover_direct", false);',
        ):
            self.assertIn(expected, js, msg="Missing minimal SOCKS5 pref in user.js: " + expected)

        for artificial in (
            "intl.accept_languages",
            "intl.locale.requested",
            "media.peerconnection.enabled",
            "network.http.http3.enable",
            "network.trr.mode",
            "browser.startup.page",
        ):
            self.assertNotIn(artificial, js, msg="Should not force-write artificial override: " + artificial)

        # Launch command is vanilla Firefox with zero debugging/automation flags
        self.assertIn('firefox --no-remote --profile "{}"'.format(profile_dir), p.stdout)
        for forbidden in ("--remote-debugging-port", "--marionette", "--headless", "general.useragent.override"):
            self.assertNotIn(forbidden, p.stdout)
            self.assertNotIn(forbidden, js)

    def test_firefox_sh_default_isolated_dir_when_omitted(self):
        env = dict(os.environ)
        env["ORCA_CLAUDE_HOME"] = str(self.tmp / "orca-home")
        p = subprocess.run(
            ["bash", str(FF_SH)],
            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, env=env, timeout=10,
        )
        self.assertEqual(p.returncode, 0, msg=p.stderr)
        m = re.search(r"^PROFILE_DIR=(.+)$", p.stdout, re.M)
        self.assertIsNotNone(m, msg=p.stdout)
        created = pathlib.Path(m.group(1).strip())
        self.assertTrue(created.is_dir())
        self.assertEqual(stat.S_IMODE(created.stat().st_mode), 0o700)
        self.assertFalse((created / "user.js").exists())

    def test_firefox_ps1_static_contract_and_no_debug_ports(self):
        ps = FF_PS1.read_text(encoding="utf-8")
        for needle in (
            "icacls.exe",
            "UTF8Encoding",
            "SocksProxy",
            "CleanAutomation",
            "remote.prefs.recommended.applied",
            "extensions.lastAppBuildId",
            "network.proxy.type",
            "network.proxy.socks",
            "network.proxy.socks_port",
            "network.proxy.socks_version",
            "network.proxy.socks_remote_dns",
            "network.proxy.no_proxies_on",
            "network.proxy.failover_direct",
            "firefox --no-remote --profile",
        ):
            self.assertIn(needle, ps, msg="Missing in init-firefox-signin-profile.ps1: " + needle)

        for forbidden in ("--remote-debugging-port", "--marionette", "--headless", "general.useragent.override"):
            self.assertNotIn(forbidden, ps, msg="Forbidden flag in init-firefox-signin-profile.ps1: " + forbidden)

    def test_v27_cli_capabilities_and_docs_contracts(self):
        env = dict(os.environ)
        env["ORCA_CLAUDE_CONFIG"] = str(self.tmp / "missing.env")
        env["ORCA_FLEET_HOST"] = ""
        p = subprocess.run(
            ["bash", str(ROOT / "client" / "orca-claude.sh"), "capabilities", "--json"],
            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, env=env, timeout=5,
        )
        self.assertEqual(p.returncode, 0, msg=p.stderr)
        d = json.loads(p.stdout)
        self.assertEqual(d["version"], "2.9.0")
        self.assertEqual(d["protocolVersion"], "1.0")

        ps_cli = (ROOT / "client" / "windows" / "orca-claude.ps1").read_text(encoding="utf-8")
        self.assertIn('"2.9.0"', ps_cli)

        signin = (ROOT / "docs" / "SIGNIN_CHECKLIST.md").read_text(encoding="utf-8")
        for needle in (
            "Firefox ESR",
            "Chromium 156",
            "Couldn't complete sign-in",
            "We couldn't verify your browser",
            "scripts/init-firefox-signin-profile.sh",
            "init-firefox-signin-profile.ps1",
            "platform.claude.com",
            "/etc/apt/preferences.d/00-firefox-esr",
            "Pin-Priority: 990",
        ):
            self.assertIn(needle, signin, msg="Missing in docs/SIGNIN_CHECKLIST.md: " + needle)

        arch = (ROOT / "docs" / "ARCHITECTURE.md").read_text(encoding="utf-8")
        for needle in ("2.5s", "RCODE", "300s", "Type 65", "platform.claude.com", "v2.7.0"):
            self.assertIn(needle, arch, msg="Missing in docs/ARCHITECTURE.md: " + needle)

        readme = (ROOT / "README.md").read_text(encoding="utf-8")
        for needle in ("init-firefox-signin-profile.sh", "platform.claude.com", "Firefox ESR"):
            self.assertIn(needle, readme, msg="Missing in README.md: " + needle)

        agent_md = (ROOT / "AGENT_INSTALL.md").read_text(encoding="utf-8")
        self.assertIn("2.9.0", agent_md)
        self.assertIn("Firefox ESR", agent_md)


if __name__ == "__main__":
    unittest.main()
