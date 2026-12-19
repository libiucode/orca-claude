#!/usr/bin/env python3
"""Offline unit tests for orca-claude v2.4 upgrades:
  1. Container/guest identifier neutralization & configurable prefix/paths (backward compatible)
  2. Dual-platform `capabilities --json` & `egress-check` pass-through & `doctor` preflight check
  3. AGENT_INSTALL.md, docs/SIGNIN_CHECKLIST.md, README.md contracts & relative doc link integrity
"""
import json
import os
import pathlib
import re
import shutil
import subprocess
import tempfile
import unittest

ROOT = pathlib.Path(__file__).resolve().parent.parent


class TestV24Neutralization(unittest.TestCase):
    def setUp(self):
        self.tmp = pathlib.Path(tempfile.mkdtemp(prefix="v24-neutral-"))

    def tearDown(self):
        shutil.rmtree(str(self.tmp), ignore_errors=True)

    def test_dockerfile_and_entrypoint_neutral_defaults_and_env_hygiene(self):
        df = (ROOT / "server" / "Dockerfile").read_text(encoding="utf-8")
        self.assertIn("ENV DISABLE_AUTOUPDATER=1", df)
        self.assertIn("ENV CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1", df)
        self.assertIn("WORKDIR /workspace", df)
        self.assertIn("/srv/relay", df)
        self.assertNotIn("ORCA_FLEET_", df)
        self.assertNotIn("CLAUDE_FLEET_", df)

        ep = (ROOT / "server" / "entrypoint.sh").read_text(encoding="utf-8")
        self.assertIn("CONTAINER_WORKSPACE_DIR:-/workspace", ep)
        self.assertIn("RELAY_MOUNT_DIR:-/srv/relay", ep)
        self.assertIn("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1", ep)
        self.assertIn("ORCA_FLEET_*|CLAUDE_FLEET_*", ep)
        # Backward compatibility symlink bridge for legacy /git-relay
        self.assertIn("/git-relay", ep)

        dc = (ROOT / "server" / "docker-compose.example.yml").read_text(encoding="utf-8")
        self.assertIn("${INSTANCE_PREFIX:-orca}-mihomo", dc)
        self.assertNotIn("  claude-1:", dc)
        self.assertNotIn("./git-relay:", dc)
        self.assertNotIn("/home/coder", dc)
        self.assertNotIn("ORCA_FLEET_", dc)
        self.assertNotIn("CLAUDE_FLEET_", dc)

        stack_env = (ROOT / "server" / "stack.example.env").read_text(encoding="utf-8")
        self.assertIn("INSTANCE_PREFIX=", stack_env)
        self.assertIn("CONTAINER_WORKSPACE_DIR=/workspace", stack_env)
        self.assertIn("RELAY_MOUNT_DIR=/srv/relay", stack_env)

    def test_add_instance_custom_prefix_and_paths_and_legacy_default(self):
        script = str(ROOT / "server" / "bin" / "add-instance.sh")

        # 1. Custom INSTANCE_PREFIX, CONTAINER_WORKSPACE_DIR, RELAY_MOUNT_DIR
        p = subprocess.run(
            [
                "bash", script,
                "--dry-run",
                "--prefix", "studio",
                "--workspace-dir", "/work",
                "--relay-dir", "/srv/git-sync",
                "claude-2", "16769", "America/New_York", "http://mihomo:10012",
            ],
            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=10,
        )
        self.assertEqual(p.returncode, 0, msg=p.stderr)
        self.assertIn("DRY_RUN_OK", p.stdout)
        self.assertIn("container_name: studio-claude-2", p.stdout)
        self.assertIn("hostname: studio-node-claude-2", p.stdout)
        self.assertIn("./instances/claude-2/workspace:/work", p.stdout)
        self.assertNotIn("./git-relay:", p.stdout)
        self.assertIn("DISABLE_AUTOUPDATER=1", p.stdout)
        self.assertIn("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1", p.stdout)
        self.assertNotIn("ORCA_FLEET_", p.stdout)
        self.assertNotIn("CLAUDE_FLEET_", p.stdout)

        # 2. --neutral-names shortcut
        p2 = subprocess.run(
            ["bash", script, "--dry-run", "--neutral-names", "claude-3", "16770", "UTC", "http://mihomo:10013"],
            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=10,
        )
        self.assertEqual(p2.returncode, 0, msg=p2.stderr)
        self.assertIn("container_name: dev-claude-3", p2.stdout)
        self.assertNotIn("./git-relay:", p2.stdout)
        self.assertIn(":/workspace", p2.stdout)

        # 3. Backward compatibility: legacy positional args with unset INSTANCE_PREFIX -> orca-claude-1
        env_clean = {k: v for k, v in os.environ.items() if k not in ("INSTANCE_PREFIX", "CONTAINER_WORKSPACE_DIR", "RELAY_MOUNT_DIR")}
        p3 = subprocess.run(
            ["bash", script, "--dry-run", "claude-1", "16768", "America/Los_Angeles", "http://mihomo:10011"],
            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, env=env_clean, timeout=10,
        )
        self.assertEqual(p3.returncode, 0, msg=p3.stderr)
        self.assertIn("container_name: orca-claude-1", p3.stdout)

    def test_single_setup_dry_run_neutral_and_env_cleanliness(self):
        out_dir = self.tmp / "single-out"
        p = subprocess.run(
            [
                "bash", str(ROOT / "server" / "setup-server.sh"),
                "--mode", "single",
                "--neutral-names",
                "--instance-prefix", "studio",
                "--relay-dir", "/srv/custom-relay",
                "--dry-run",
                "--out-dir", str(out_dir),
            ],
            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=15,
        )
        self.assertEqual(p.returncode, 0, msg=p.stderr)
        self.assertIn("DRY_RUN_OK", p.stdout)
        svc = (out_dir / "orca-single.service").read_text(encoding="utf-8")
        self.assertIn("Environment=DISABLE_AUTOUPDATER=1", svc)
        self.assertIn("Environment=CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1", svc)
        self.assertNotIn("ORCA_FLEET_", svc)
        self.assertNotIn("CLAUDE_FLEET_", svc)
        conf = (out_dir / "single.conf").read_text(encoding="utf-8")
        self.assertIn('INSTANCE_PREFIX="studio"', conf)
        self.assertIn('RELAY_MOUNT_DIR="/srv/custom-relay"', conf)

    def test_pack_client_renders_custom_prefix_and_paths(self):
        out_dir = self.tmp / "bundles"
        key = self.tmp / "server-ed25519"
        subprocess.run(["ssh-keygen","-q","-t","ed25519","-N","","-f",str(key)],check=True)
        pinned = "203.0.113.10 " + key.with_suffix(".pub").read_text().strip()
        p = subprocess.run(
            [
                "bash", str(ROOT / "scripts" / "pack-client.sh"),
                "--name", "neutral-mac", "--host-key", pinned,
                "--host", "root@203.0.113.10",
                "--mode", "docker-fleet",
                "--nodes", "2",
                "--instance-prefix", "studio",
                "--workspace-dir", "/workspace",
                "--relay-dir", "/srv/relay",
                "--no-zip",
                "--out-dir", str(out_dir),
            ],
            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=20,
        )
        self.assertEqual(p.returncode, 0, msg=p.stderr)
        unpack = self.tmp / "unpack"
        unpack.mkdir()
        subprocess.run(["tar", "-C", str(unpack), "-xzf", str(out_dir / "orca-client-neutral-mac.tar.gz")], check=True)
        bdir = unpack / "orca-client-neutral-mac"
        cfg_env = (bdir / "config.env").read_text(encoding="utf-8")
        cfg_ps1 = (bdir / "config.ps1").read_text(encoding="utf-8")
        inst_txt = (bdir / "INSTALL.txt").read_text(encoding="utf-8")
        self.assertIn('INSTANCE_PREFIX="studio"', cfg_env)
        self.assertIn('CONTAINER_WORKSPACE_DIR="/workspace"', cfg_env)
        self.assertIn('RELAY_MOUNT_DIR="/srv/relay"', cfg_env)
        self.assertIn('$script:OrcaInstancePrefix = "studio"', cfg_ps1)
        self.assertIn('$script:OrcaWorkspaceDir = "/workspace"', cfg_ps1)
        self.assertIn('$script:OrcaRelayMountDir = "/srv/relay"', cfg_ps1)
        self.assertIn("studio-claude-1", inst_txt)
        self.assertIn("docs/SIGNIN_CHECKLIST.md", inst_txt)


class TestV24CapabilitiesAndProtocol(unittest.TestCase):
    def setUp(self):
        self.tmp = pathlib.Path(tempfile.mkdtemp(prefix="v24-cap-"))

    def tearDown(self):
        shutil.rmtree(str(self.tmp), ignore_errors=True)

    def test_bash_cli_capabilities_json_offline_unconfigured(self):
        env = dict(os.environ)
        env["ORCA_CLAUDE_CONFIG"] = str(self.tmp / "does-not-exist.env")
        env["ORCA_FLEET_HOST"] = ""
        env.pop("ORCA_CLAUDE_SSH", None)
        p = subprocess.run(
            ["bash", str(ROOT / "client" / "orca-claude.sh"), "capabilities", "--json"],
            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, env=env, timeout=5,
        )
        self.assertEqual(p.returncode, 0, msg=p.stderr)
        d = json.loads(p.stdout)
        self.assertEqual(d["protocolVersion"], "1.0")
        self.assertEqual(d["version"], "2.9.0")
        self.assertIn(d["platform"], ("darwin", "linux", "wsl", "windows"))
        self.assertEqual(d["modes"], ["single", "docker-fleet"])
        for op in ("capabilities", "doctor", "status", "board", "work", "run", "dispatch", "result", "egress-check", "fanout", "pick", "push", "pull"):
            self.assertIn(op, d["operations"])
        self.assertEqual(d["preflightChecks"], ["firewall", "sidecar", "status", "ready"])
        self.assertFalse(set(d["operations"]) & {"handoff","pair","cooldown","mux","add-node"})
        self.assertFalse(d["cross_account_handoff"])
        self.assertIs(d["usageHubSupported"], True)
        self.assertIn("installBundleScripts", d)
        self.assertEqual(d["installBundleScripts"]["unix"], "install-bundle.sh")
        self.assertEqual(d["installBundleScripts"]["windows"], "install-bundle.ps1")

    def test_egress_check_passthrough_and_single_mode_preflight(self):
        ssh_log = self.tmp / "ssh.log"
        mock_ssh = self.tmp / "mock-ssh.sh"
        mock_ssh.write_text(
            "#!/usr/bin/env bash\n"
            "echo \"$1\" >> \"${MOCK_LOG}\"\n"
            "echo '{\"ok\":true,\"dohReachable\":true,\"splitRoutingDetected\":false}'\n",
            encoding="utf-8",
        )
        mock_ssh.chmod(0o755)

        env = dict(os.environ)
        env["ORCA_CLAUDE_CONFIG"] = str(self.tmp / "missing.env")
        env["ORCA_CLAUDE_SSH"] = str(mock_ssh)
        env["MOCK_LOG"] = str(ssh_log)
        env["ORCA_FLEET_MODE"] = "single"

        # single mode allows --preflight and --check-doh pass-through
        p1 = subprocess.run(
            ["bash", str(ROOT / "client" / "orca-claude.sh"), "egress-check", "--preflight", "--json"],
            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, env=env, timeout=5,
        )
        self.assertEqual(p1.returncode, 0, msg=p1.stderr)
        p2 = subprocess.run(
            ["bash", str(ROOT / "client" / "orca-claude.sh"), "egress-check", "--check-doh", "--json"],
            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, env=env, timeout=5,
        )
        self.assertEqual(p2.returncode, 0, msg=p2.stderr)
        logged = ssh_log.read_text(encoding="utf-8")
        self.assertIn("egress-guard.sh --preflight --json", logged)
        self.assertIn("egress-guard.sh --check-doh --json", logged)

    def test_agent_install_and_signin_checklist_contracts_and_doc_links(self):
        agent_md = (ROOT / "AGENT_INSTALL.md").read_text(encoding="utf-8")
        for needle in (
            "1.0",
            "orca-claude capabilities --json",
            "orca-claude doctor --json",
            "--preflight",
            "docs/SIGNIN_CHECKLIST.md",
            "single",
            "docker-fleet",
            "pack-client.sh",
            "install-bundle.sh",
            "install-bundle.ps1",
            "绝不代登",
            "征得明确同意",
        ):
            self.assertIn(needle, agent_md, msg="Missing contract item in AGENT_INSTALL.md: " + needle)

        signin_md = (ROOT / "docs" / "SIGNIN_CHECKLIST.md").read_text(encoding="utf-8")
        for needle in (
            "orca-claude egress-check --preflight",
            "orca-claude doctor",
            "intl.accept_languages",
            "intl.selected_languages",
            "en-US,en",
            "--accept-lang=en-US",
            "1.1.1.1",
            "8.8.8.8",
            "9.9.9.9",
            "Profile",
        ):
            self.assertIn(needle, signin_md, msg="Missing checklist item in docs/SIGNIN_CHECKLIST.md: " + needle)

        readme = (ROOT / "README.md").read_text(encoding="utf-8")
        self.assertIn("https://raw.githubusercontent.com/libiucode/orca-claude/main/AGENT_INSTALL.md", readme)
        self.assertIn("orca-claude capabilities --json", readme)
        self.assertIn("docs/SIGNIN_CHECKLIST.md", readme)
        self.assertIn("AGENT_INSTALL.md", readme)

        # Verify all relative markdown file links across root and docs/*.md resolve cleanly
        md_files = [ROOT / "README.md", ROOT / "AGENT_INSTALL.md"] + sorted((ROOT / "docs").glob("*.md"))
        link_re = re.compile(r"\[[^\]]+\]\(([^)#]+)(?:#[^)]*)?\)")
        for md in md_files:
            txt = md.read_text(encoding="utf-8")
            for target in link_re.findall(txt):
                target = target.strip()
                if not target or "://" in target or target.startswith("mailto:"):
                    continue
                resolved = (md.parent / target).resolve()
                self.assertTrue(
                    resolved.exists(),
                    msg="Broken relative link in {}: {} -> {}".format(md.relative_to(ROOT), target, resolved),
                )


if __name__ == "__main__":
    unittest.main()
