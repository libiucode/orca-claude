#!/usr/bin/env python3
"""Offline unit tests for orca-claude v2.5 hardening, DX, and intel updates."""
import json
import os
import pathlib
import re
import shutil
import subprocess
import tempfile
import unittest

ROOT = pathlib.Path(__file__).resolve().parent.parent


class TestV25HardeningAndBaseline(unittest.TestCase):
    def setUp(self):
        self.tmp = pathlib.Path(tempfile.mkdtemp(prefix="v25-harden-"))

    def tearDown(self):
        shutil.rmtree(str(self.tmp), ignore_errors=True)

    def test_dockerfile_v25_proxy_dns_and_dev_tools(self):
        df = (ROOT / "server" / "Dockerfile").read_text(encoding="utf-8")
        for needle in (
            "ENV NODE_USE_ENV_PROXY=1",
            "gh ",
            "fd-find",
            "sqlite3",
            "ln -sf /usr/bin/fdfind /usr/local/bin/fd",
            "COPY bin/local-doh-dns.py /usr/local/bin/local-doh-dns.py",
        ):
            self.assertIn(needle, df, msg="Missing in server/Dockerfile: " + needle)

    def test_entrypoint_v25_umask_dns_stub_permissions_git_identity(self):
        ep = (ROOT / "server" / "entrypoint.sh").read_text(encoding="utf-8")
        for needle in (
            "NODE_USE_ENV_PROXY=1",
            "umask 077",
            "/home/coder/.claude /home/coder/.codex /home/coder/.orca-data",
            "chmod 700",
            "chmod -R go-rwx",
            "ORCA_LOCAL_DNS_STUB",
            "/usr/local/bin/local-doh-dns.py",
            "/etc/resolv.conf.docker",
            "nameserver 127.0.0.1",
            "git config --global user.name",
            "dev@localhost.localdomain",
        ):
            self.assertIn(needle, ep, msg="Missing in server/entrypoint.sh: " + needle)

    def test_compose_killswitch_add_instance_and_single_hardening(self):
        dc = (ROOT / "server" / "docker-compose.example.yml").read_text(encoding="utf-8")
        for needle in (
            'com.docker.network.bridge.enable_icc: "false"',
            "no-new-privileges:true",
            "pids_limit: 512",
            "mem_limit: 3g",
            "NODE_USE_ENV_PROXY=1",
            "cap_drop:",
        ):
            self.assertIn(needle, dc, msg="Missing in docker-compose.example.yml: " + needle)

        ks = (ROOT / "server" / "bin" / "apply-killswitch.sh").read_text(encoding="utf-8")
        # Must restrict intra-bridge traffic strictly to mihomo IP (block peer-to-peer lateral access)
        self.assertIn('-i "${BRIDGE}" -o "${BRIDGE}" -d "${MIHOMO_IP}/32" -j RETURN', ks)
        self.assertNotIn('-i "${BRIDGE}" -o "${BRIDGE}" -j RETURN', ks)

        p = subprocess.run(
            ["bash", str(ROOT / "server" / "bin" / "add-instance.sh"), "--dry-run", "claude-9", "16779", "UTC", "http://mihomo:10019"],
            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=10,
        )
        self.assertEqual(p.returncode, 0, msg=p.stderr)
        for needle in ("no-new-privileges:true", "pids_limit: 512", "NODE_USE_ENV_PROXY=1"):
            self.assertIn(needle, p.stdout, msg="Missing in add-instance dry-run: " + needle)

        out_dir = self.tmp / "single"
        p2 = subprocess.run(
            ["bash", str(ROOT / "server" / "single" / "setup-single.sh"), "--dry-run", "--out-dir", str(out_dir)],
            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=10,
        )
        self.assertEqual(p2.returncode, 0, msg=p2.stderr)
        svc = (out_dir / "orca-single.service").read_text(encoding="utf-8")
        self.assertIn("Environment=NODE_USE_ENV_PROXY=1", svc)
        self.assertIn("UMask=0077", svc)

    def test_no_claude_code_entrypoint_override_in_server_code(self):
        # Policy invariant: never spoof or assign undocumented CLAUDE_CODE_ENTRYPOINT
        assign_re = re.compile(r"(?:export\s+|Environment=|-e\s+|\b)CLAUDE_CODE_ENTRYPOINT\s*=")
        for p in (ROOT / "server").rglob("*"):
            if not p.is_file():
                continue
            txt = p.read_text(encoding="utf-8", errors="replace")
            self.assertIsNone(
                assign_re.search(txt),
                msg="Forbidden CLAUDE_CODE_ENTRYPOINT assignment in {}".format(p.relative_to(ROOT)),
            )

    def test_v25_docs_and_cli_capabilities_version(self):
        signin = (ROOT / "docs" / "SIGNIN_CHECKLIST.md").read_text(encoding="utf-8")
        for needle in (
            "--disable-blink-features=AutomationControlled",
            "--no-first-run",
            "--no-default-browser-check",
            "sign_in_not_permitted",
            "Stripe",
            "1799",
            "1812",
        ):
            self.assertIn(needle, signin, msg="Missing in docs/SIGNIN_CHECKLIST.md: " + needle)

        antiban = (ROOT / "docs" / "ANTI-BAN.md").read_text(encoding="utf-8")
        for needle in ("NODE_USE_ENV_PROXY=1", "local-doh-dns.py", "AppArmor", "ENOTEMPTY", "--geoip-host-fallback", "ip_churn"):
            self.assertIn(needle, antiban, msg="Missing in docs/ANTI-BAN.md: " + needle)

        env = dict(os.environ)
        env["ORCA_CLAUDE_CONFIG"] = str(self.tmp / "missing.env")
        env["ORCA_FLEET_HOST"] = ""
        p = subprocess.run(
            ["bash", str(ROOT / "client" / "orca-claude.sh"), "capabilities", "--json"],
            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, env=env, timeout=5,
        )
        self.assertEqual(p.returncode, 0, msg=p.stderr)
        d = json.loads(p.stdout)
        self.assertEqual(d["version"], "2.5.0")


if __name__ == "__main__":
    unittest.main()
