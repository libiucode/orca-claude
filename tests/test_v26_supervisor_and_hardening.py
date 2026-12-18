#!/usr/bin/env python3
"""Offline unit tests for orca-claude v2.6:
  1. orca-supervisor.py (ordered startup, kill -9 auto-restart <= 2s, main exit cascade,
     graceful SIGTERM cleanup, daemon.log truncation, setpriv cap-drop command builder)
  2. v2.6 Dockerfile / entrypoint.sh / docker-compose / add-instance / fleet-run / handoff-wip /
     CLI capabilities 2.6.0 / docs invariants
"""
import importlib.util
import json
import os
import pathlib
import re
import shutil
import signal
import socket
import stat
import subprocess
import sys
import tempfile
import time
import unittest

ROOT = pathlib.Path(__file__).resolve().parent.parent
SUP_PATH = ROOT / "server" / "bin" / "orca-supervisor.py"


def load_supervisor():
    spec = importlib.util.spec_from_file_location("orca_supervisor_mod", str(SUP_PATH))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def pick_free_port():
    s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    try:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]
    finally:
        s.close()


def wait_for(predicate, timeout=5.0, interval=0.05):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        val = predicate()
        if val:
            return val
        time.sleep(interval)
    return None


class TestV26Supervisor(unittest.TestCase):
    def setUp(self):
        self.mod = load_supervisor()
        self.tmp = pathlib.Path(os.path.realpath(tempfile.mkdtemp(prefix="v26-sup-")))

    def tearDown(self):
        shutil.rmtree(str(self.tmp), ignore_errors=True)

    def test_build_setpriv_cmd_drops_all_caps_or_adaptive_net_bind(self):
        cmd_zero = self.mod.build_setpriv_cmd(
            ["/usr/local/bin/gost", "-C", "/etc/gost/gost.yaml"],
            user="_proxy",
            bind_port=18080,
            unpriv_port_start=0,
            uid_gid=(999, 999),
        )
        self.assertIn("--reuid=999", cmd_zero)
        self.assertIn("--regid=999", cmd_zero)
        self.assertIn("--clear-groups", cmd_zero)
        self.assertIn("--inh-caps=-all", cmd_zero)
        self.assertIn("--ambient-caps=-all", cmd_zero)
        self.assertIn("--bounding-set=-all", cmd_zero)
        self.assertIn("--no-new-privs", cmd_zero)

        cmd_dns_unpriv0 = self.mod.build_setpriv_cmd(
            ["python3", "/usr/local/bin/local-doh-dns.py"],
            user="_proxy",
            bind_port=53,
            unpriv_port_start=0,
            uid_gid=(999, 999),
        )
        self.assertIn("--inh-caps=-all", cmd_dns_unpriv0)
        self.assertIn("--bounding-set=-all", cmd_dns_unpriv0)

        cmd_dns_restricted = self.mod.build_setpriv_cmd(
            ["python3", "/usr/local/bin/local-doh-dns.py"],
            user="_proxy",
            bind_port=53,
            unpriv_port_start=1024,
            uid_gid=(999, 999),
        )
        self.assertIn("--inh-caps=-all,+net_bind_service", cmd_dns_restricted)
        self.assertIn("--ambient-caps=-all,+net_bind_service", cmd_dns_restricted)
        self.assertIn("--bounding-set=-all,+net_bind_service", cmd_dns_restricted)

    def test_truncate_log_tail_caps_oversized_file_and_enforces_0600(self):
        log_f = self.tmp / "daemon.log"
        data = b"A" * 5000 + b"TAIL_MARKER_1234"
        log_f.write_bytes(data)
        os.chmod(str(log_f), 0o644)

        changed = self.mod.truncate_log_tail(str(log_f), max_bytes=2048, keep_bytes=512)
        self.assertTrue(changed)
        kept = log_f.read_bytes()
        self.assertEqual(len(kept), 512)
        self.assertTrue(kept.endswith(b"TAIL_MARKER_1234"))
        self.assertEqual(stat.S_IMODE(log_f.stat().st_mode), 0o600)

        # Already within limit -> no truncation
        self.assertFalse(self.mod.truncate_log_tail(str(log_f), max_bytes=2048, keep_bytes=512))

    def _write_fake_stack_scripts(self, gost_port, dns_port):
        gost_pid_file = self.tmp / "gost.pid"
        dns_pid_file = self.tmp / "dns.pid"
        main_pid_file = self.tmp / "main.pid"
        main_exit_flag = self.tmp / "main.exit"

        fake_gost = self.tmp / "fake_gost.py"
        fake_gost.write_text(
            "#!/usr/bin/env python3\n"
            "import os, signal, socket, sys, time\n"
            "s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)\n"
            "s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)\n"
            "s.bind(('127.0.0.1', {}))\n"
            "s.listen(16)\n"
            "with open({!r}, 'w') as f: f.write(str(os.getpid()))\n"
            "sys.stderr.write('fake-gost-started pid=%d\\n' % os.getpid())\n"
            "sys.stderr.flush()\n"
            "stop = False\n"
            "def _h(_s, _f):\n"
            "    global stop; stop = True\n"
            "signal.signal(signal.SIGTERM, _h)\n"
            "s.settimeout(0.1)\n"
            "while not stop:\n"
            "    try:\n"
            "        c, _ = s.accept()\n"
            "        c.close()\n"
            "    except socket.timeout:\n"
            "        pass\n"
            "    except OSError:\n"
            "        break\n"
            "s.close()\n".format(gost_port, str(gost_pid_file)),
            encoding="utf-8",
        )
        fake_gost.chmod(0o755)

        fake_dns = self.tmp / "fake_dns.py"
        fake_dns.write_text(
            "#!/usr/bin/env python3\n"
            "import argparse, os, signal, socket, sys\n"
            "ap = argparse.ArgumentParser()\n"
            "ap.add_argument('--listen', default='127.0.0.1')\n"
            "ap.add_argument('--port', type=int, default={})\n"
            "ap.add_argument('--ready-file', default='')\n"
            "args, _ = ap.parse_known_args()\n"
            "s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)\n"
            "s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)\n"
            "s.bind((args.listen, args.port))\n"
            "s.listen(16)\n"
            "with open({!r}, 'w') as f: f.write(str(os.getpid()))\n"
            "if args.ready_file:\n"
            "    with open(args.ready_file, 'w') as f: f.write('ok\\n')\n"
            "stop = False\n"
            "def _h(_s, _f):\n"
            "    global stop; stop = True\n"
            "signal.signal(signal.SIGTERM, _h)\n"
            "s.settimeout(0.1)\n"
            "while not stop:\n"
            "    try:\n"
            "        c, _ = s.accept()\n"
            "        c.close()\n"
            "    except socket.timeout:\n"
            "        pass\n"
            "    except OSError:\n"
            "        break\n"
            "s.close()\n".format(dns_port, str(dns_pid_file)),
            encoding="utf-8",
        )
        fake_dns.chmod(0o755)

        fake_main = self.tmp / "fake_main.py"
        fake_main.write_text(
            "#!/usr/bin/env python3\n"
            "import os, signal, sys, time\n"
            "with open({!r}, 'w') as f: f.write(str(os.getpid()))\n"
            "def _h(_s, _f): sys.exit(0)\n"
            "signal.signal(signal.SIGTERM, _h)\n"
            "while True:\n"
            "    if os.path.exists({!r}):\n"
            "        code = int(open({!r}).read().strip() or '0')\n"
            "        sys.exit(code)\n"
            "    time.sleep(0.05)\n".format(str(main_pid_file), str(main_exit_flag), str(main_exit_flag)),
            encoding="utf-8",
        )
        fake_main.chmod(0o755)
        return fake_gost, fake_dns, fake_main, gost_pid_file, dns_pid_file, main_pid_file, main_exit_flag

    def _pid_alive(self, pid):
        try:
            os.kill(pid, 0)
            return True
        except OSError:
            return False

    def test_supervisor_kill9_auto_restart_and_main_exit_cascade(self):
        gost_port = pick_free_port()
        dns_port = pick_free_port()
        fake_gost, fake_dns, fake_main, gost_pf, dns_pf, main_pf, exit_flag = self._write_fake_stack_scripts(
            gost_port, dns_port
        )
        resolv = self.tmp / "resolv.conf"
        resolv.write_text("nameserver 127.0.0.11\n", encoding="utf-8")
        docker_resolv = self.tmp / "resolv.conf.docker"
        gost_stderr = self.tmp / "gost-proxy.stderr"
        sup_log = self.tmp / "orca-supervisor.log"
        ready_file = self.tmp / "dns.ready"

        proc = subprocess.Popen(
            [
                sys.executable, str(SUP_PATH),
                "--no-priv-drop",
                "--log-file", str(sup_log),
                "--daemon-log", str(self.tmp / "missing-daemon.log"),
                "--enable-gost",
                "--gost-bin", str(fake_gost),
                "--gost-config", str(self.tmp / "dummy.yaml"),
                "--gost-addr", "127.0.0.1:{}".format(gost_port),
                "--gost-stderr-log", str(gost_stderr),
                "--enable-dns",
                "--dns-script", str(fake_dns),
                "--dns-listen", "127.0.0.1",
                "--dns-port", str(dns_port),
                "--dns-log", str(self.tmp / "dns.log"),
                "--dns-ready-file", str(ready_file),
                "--resolv-conf", str(resolv),
                "--docker-resolv", str(docker_resolv),
                "--restart-delay", "0.25",
                "--poll-interval", "0.05",
                "--", sys.executable, str(fake_main),
            ],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        try:
            gost_pid1 = int(wait_for(lambda: gost_pf.read_text().strip() if gost_pf.exists() else "", timeout=5.0))
            dns_pid1 = int(wait_for(lambda: dns_pf.read_text().strip() if dns_pf.exists() else "", timeout=5.0))
            main_pid = int(wait_for(lambda: main_pf.read_text().strip() if main_pf.exists() else "", timeout=5.0))

            # /etc/resolv.conf switched to 127.0.0.1 and backup preserved
            self.assertIn("nameserver 127.0.0.1", resolv.read_text(encoding="utf-8"))
            self.assertIn("nameserver 127.0.0.11", docker_resolv.read_text(encoding="utf-8"))
            # gost stderr captured into 0600 rotating log
            self.assertTrue(wait_for(lambda: gost_stderr.exists() and "fake-gost-started" in gost_stderr.read_text()))
            self.assertEqual(stat.S_IMODE(gost_stderr.stat().st_mode), 0o600)

            # kill -9 both gost and dns -> must auto-restart with new PIDs within 2s
            os.kill(gost_pid1, signal.SIGKILL)
            os.kill(dns_pid1, signal.SIGKILL)

            t0 = time.monotonic()
            gost_pid2 = wait_for(
                lambda: int(gost_pf.read_text().strip()) if int(gost_pf.read_text().strip()) != gost_pid1 else 0,
                timeout=2.5,
            )
            dns_pid2 = wait_for(
                lambda: int(dns_pf.read_text().strip()) if int(dns_pf.read_text().strip()) != dns_pid1 else 0,
                timeout=2.5,
            )
            elapsed = time.monotonic() - t0
            self.assertTrue(gost_pid2 and gost_pid2 != gost_pid1, "gost did not auto-restart after kill -9")
            self.assertTrue(dns_pid2 and dns_pid2 != dns_pid1, "dns did not auto-restart after kill -9")
            self.assertLess(elapsed, 2.0)

            # Trigger main exit with rc=42 -> supervisor must stop sidecars and propagate rc=42
            exit_flag.write_text("42", encoding="utf-8")
            rc = proc.wait(timeout=5.0)
            self.assertEqual(rc, 42)
            self.assertFalse(wait_for(lambda: not self._pid_alive(gost_pid2), timeout=2.0) is None)
            self.assertFalse(wait_for(lambda: not self._pid_alive(dns_pid2), timeout=2.0) is None)
            self.assertFalse(self._pid_alive(main_pid))
        finally:
            if proc.poll() is None:
                proc.kill()
                proc.wait(timeout=2.0)
            proc.stdout.close()
            proc.stderr.close()

    def test_supervisor_graceful_sigterm_stops_all_children(self):
        gost_port = pick_free_port()
        dns_port = pick_free_port()
        fake_gost, fake_dns, fake_main, gost_pf, dns_pf, main_pf, _exit_flag = self._write_fake_stack_scripts(
            gost_port, dns_port
        )
        proc = subprocess.Popen(
            [
                sys.executable, str(SUP_PATH),
                "--no-priv-drop",
                "--log-file", str(self.tmp / "sup2.log"),
                "--daemon-log", str(self.tmp / "missing-daemon.log"),
                "--enable-gost",
                "--gost-bin", str(fake_gost),
                "--gost-config", str(self.tmp / "dummy.yaml"),
                "--gost-addr", "127.0.0.1:{}".format(gost_port),
                "--gost-stderr-log", str(self.tmp / "gost2.stderr"),
                "--enable-dns",
                "--dns-script", str(fake_dns),
                "--dns-listen", "127.0.0.1",
                "--dns-port", str(dns_port),
                "--dns-log", str(self.tmp / "dns2.log"),
                "--dns-ready-file", str(self.tmp / "dns2.ready"),
                "--resolv-conf", str(self.tmp / "resolv2.conf"),
                "--docker-resolv", str(self.tmp / "resolv2.docker"),
                "--poll-interval", "0.05",
                "--", sys.executable, str(fake_main),
            ],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        try:
            gost_pid = int(wait_for(lambda: gost_pf.read_text().strip() if gost_pf.exists() else "", timeout=5.0))
            dns_pid = int(wait_for(lambda: dns_pf.read_text().strip() if dns_pf.exists() else "", timeout=5.0))
            main_pid = int(wait_for(lambda: main_pf.read_text().strip() if main_pf.exists() else "", timeout=5.0))

            proc.terminate()
            proc.wait(timeout=5.0)
            self.assertTrue(wait_for(lambda: not self._pid_alive(main_pid), timeout=2.0))
            self.assertTrue(wait_for(lambda: not self._pid_alive(gost_pid), timeout=2.0))
            self.assertTrue(wait_for(lambda: not self._pid_alive(dns_pid), timeout=2.0))
        finally:
            if proc.poll() is None:
                proc.kill()
                proc.wait(timeout=2.0)
            proc.stdout.close()
            proc.stderr.close()


class TestV26HardeningContracts(unittest.TestCase):
    def setUp(self):
        self.tmp = pathlib.Path(tempfile.mkdtemp(prefix="v26-contract-"))

    def tearDown(self):
        shutil.rmtree(str(self.tmp), ignore_errors=True)

    def test_dockerfile_proxy_user_and_supervisor(self):
        df = (ROOT / "server" / "Dockerfile").read_text(encoding="utf-8")
        for needle in (
            "groupadd --system _proxy",
            "useradd --system --gid _proxy --home-dir /nonexistent --shell /usr/sbin/nologin _proxy",
            "COPY bin/orca-supervisor.py /usr/local/bin/orca-supervisor.py",
            "/usr/local/bin/orca-supervisor.py",
        ):
            self.assertIn(needle, df, msg="Missing in server/Dockerfile: " + needle)

    def test_entrypoint_v26_invariants(self):
        ep = (ROOT / "server" / "entrypoint.sh").read_text(encoding="utf-8")
        lines = ep.splitlines()
        # umask 077 must be near the very top (before any file creation)
        umask_line = next((i for i, l in enumerate(lines, 1) if l.strip() == "umask 077"), None)
        self.assertIsNotNone(umask_line)
        self.assertLessEqual(umask_line, 20, "umask 077 must be set at the top of entrypoint.sh")

        for needle in (
            "/home/coder/.claude /home/coder/.codex /home/coder/.orca-data /home/coder/.npm",
            "/home/coder/.codex/installation_id",
            'DEFAULT_PROXY_SECRET_FILE="/run/secrets/egress_proxy_url"',
            "install -d -m 700 -o _proxy -g _proxy /etc/gost /run/orca-proxy /var/log/orca-proxy",
            "_ensure_safe_file_nofollow _proxy",
            "/usr/bin/setpriv --reuid=_proxy --regid=_proxy --clear-groups",
            "--inh-caps=-all --ambient-caps=-all --bounding-set=-all --no-new-privs",
            'export NO_PROXY="127.0.0.1,localhost,::1,mihomo,.internal,.local"',
            'export no_proxy="127.0.0.1,localhost,::1,mihomo,.internal,.local"',
            "ORCA_SUPPRESS_NODE_PROXY_WARNING",
            "/usr/bin/python3 -I /usr/local/bin/orca-supervisor.py",
        ):
            self.assertIn(needle, ep, msg="Missing in server/entrypoint.sh: " + needle)

        # Supervisor argv must not contain `--dns-script` so `pkill -f local-doh-dns.py` never kills supervisor
        self.assertNotIn("--dns-script /usr/local/bin/local-doh-dns.py", ep)

        # NODE_OPTIONS must NOT be unconditionally exported globally
        for line in lines:
            stripped = line.strip()
            if stripped.startswith("#"):
                continue
            if "UNDICI-EHPA" in stripped:
                # Must be indented inside the opt-in `if [ "${ORCA_SUPPRESS_NODE_PROXY_WARNING:-0}" = "1" ]` block
                self.assertTrue(line.startswith("  "), "UNDICI-EHPA NODE_OPTIONS must be opt-in only")

    def test_compose_and_add_instance_strip_default_fingerprint_env(self):
        dc = (ROOT / "server" / "docker-compose.example.yml").read_text(encoding="utf-8")
        self.assertNotIn("EGRESS_PROXY_URL_FILE=", dc)
        self.assertIn("/run/secrets/egress_proxy_url:ro", dc)

        p = subprocess.run(
            ["bash", str(ROOT / "server" / "bin" / "add-instance.sh"), "--dry-run", "claude-9", "16779", "UTC", "http://mihomo:10019"],
            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=10,
        )
        self.assertEqual(p.returncode, 0, msg=p.stderr)
        self.assertNotIn("EGRESS_PROXY_URL_FILE=", p.stdout)
        self.assertIn("/run/secrets/egress_proxy_url:ro", p.stdout)

    def test_relay_git_clones_use_no_local_and_cli_version_260(self):
        fr = (ROOT / "server" / "bin" / "fleet-run.py").read_text(encoding="utf-8")
        hw = (ROOT / "server" / "bin" / "handoff-wip.sh").read_text(encoding="utf-8")
        self.assertIn('git clone --no-local "$RELAY_BARE"', fr)
        self.assertIn('git clone --no-local -q "$RELAY_BARE"', hw)

        env = dict(os.environ)
        env["ORCA_CLAUDE_CONFIG"] = str(self.tmp / "missing.env")
        env["ORCA_FLEET_HOST"] = ""
        p = subprocess.run(
            ["bash", str(ROOT / "client" / "orca-claude.sh"), "capabilities", "--json"],
            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, env=env, timeout=5,
        )
        self.assertEqual(p.returncode, 0, msg=p.stderr)
        self.assertEqual(json.loads(p.stdout)["version"], "2.8.2")

        ps = (ROOT / "client" / "windows" / "orca-claude.ps1").read_text(encoding="utf-8")
        self.assertIn('"2.8.2"', ps)

    def test_docs_cover_v26_supervisor_proxy_user_node_options_and_nolocal(self):
        arch = (ROOT / "docs" / "ARCHITECTURE.md").read_text(encoding="utf-8")
        ab = (ROOT / "docs" / "ANTI-BAN.md").read_text(encoding="utf-8")
        for needle in ("orca-supervisor.py", "_proxy", "NODE_OPTIONS", "http.client", "urllib.request", "--no-local"):
            self.assertIn(needle, arch, msg="Missing in docs/ARCHITECTURE.md: " + needle)
        for needle in ("orca-supervisor.py", "_proxy", "NODE_OPTIONS", "ORCA_SUPPRESS_NODE_PROXY_WARNING", "--no-local"):
            self.assertIn(needle, ab, msg="Missing in docs/ANTI-BAN.md: " + needle)


if __name__ == "__main__":
    unittest.main()
