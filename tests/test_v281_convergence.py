#!/usr/bin/env python3
"""Offline unit tests for orca-claude v2.8.1 convergence (Round 4 P1 + P2 closure):
  1. P1-01: Component-pinned dirfd + O_NOFOLLOW truncate_log_tail (rejects leaf/parent symlinks,
     hardlinks, FIFOs; atomically truncates regular files with 0600), O_NOFOLLOW in
     _OwnedRotatingFileHandler, _ensure_owned_dir_nofollow, and entrypoint.sh dropped-privilege
     /home/coder maintenance + SHELL=/bin/bash (B7).
  2. P1-02: OrcaSupervisor.run() restart exception closure for BlockingIOError (EAGAIN),
     OSError (EMFILE), and RuntimeError (reader thread start failure after Popen -> cleans up
     half-started child + pipe FD, resets sc.proc=None, schedules bounded backoff, recovers).
  3. P1-03: End-to-end absolute deadlines for DNS TCP per-frame reading (slow trickle > tcp_timeout
     disconnected) and DoH multi-stage HTTPResponse (4 x 1.7s = 6.8s > 6.0s hard-cut, cache=0,
     plus truncated Content-Length rejection).
  4. P2 (B5.3, B6, A4, B7): TC=1 not cached, truncated RR rejected & fails over, status.json not
     published 'ok' on worker startup failure, unified lock order for _preferred_idx + status.json,
     and hardened dns_loopback_probe rejecting NXDOMAIN / ANCOUNT=0 / bare 12-byte headers.
"""
import errno
import http.client
import importlib.util
import io
import json
import os
import pathlib
import shutil
import socket
import stat
import struct
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

ROOT = pathlib.Path(__file__).resolve().parent.parent
SUP_PATH = ROOT / "server" / "bin" / "orca-supervisor.py"
DNS_PATH = ROOT / "server" / "bin" / "local-doh-dns.py"


def load_module(name, path):
    spec = importlib.util.spec_from_file_location(name, str(path))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def build_a_response(query_packet, ip_str="198.51.100.42", ttl=60, tc=False, include_opt=False):
    txid, req_flags, _qd = struct.unpack("!HHH", query_packet[:6])
    pos = 12
    while pos < len(query_packet) and query_packet[pos] != 0:
        pos += 1 + query_packet[pos]
    q_end = pos + 1 + 4
    rd = req_flags & 0x0100
    resp_flags = 0x8080 | rd | (0x0200 if tc else 0x0000)
    arcount = 1 if include_opt else 0
    hdr = struct.pack("!HHHHHH", txid, resp_flags, 1, 1, 0, arcount)
    question = query_packet[12:q_end]
    ans = struct.pack("!HHHIH", 0xC00C, 1, 1, int(ttl), 4) + socket.inet_aton(ip_str)
    extra = (b"\x00" + struct.pack("!HHIH", 41, 1232, 0, 0)) if include_opt else b""
    return hdr + question + ans + extra


class TestV281P101FilesystemHardening(unittest.TestCase):
    def setUp(self):
        self.sup = load_module("orca_supervisor_v281_fs", SUP_PATH)
        # Resolve OS-level /tmp -> /private/tmp symlink on macOS so only our injected symlinks exist
        self.tmp = pathlib.Path(os.path.realpath(tempfile.mkdtemp(prefix="v281-fs-")))

    def tearDown(self):
        shutil.rmtree(str(self.tmp), ignore_errors=True)

    def test_truncate_log_tail_dirfd_nofollow_and_atomic_replace(self):
        # 1. Normal oversized regular file -> truncated to tail, 0600 mode, zero stray temp files
        log_dir = self.tmp / "logs"
        log_dir.mkdir(mode=0o700)
        log_f = log_dir / "daemon.log"
        log_f.write_bytes(b"X" * 4096 + b"V281_TAIL_OK")
        os.chmod(str(log_f), 0o644)

        self.assertTrue(self.sup.truncate_log_tail(str(log_f), max_bytes=1024, keep_bytes=256))
        data = log_f.read_bytes()
        self.assertEqual(len(data), 256)
        self.assertTrue(data.endswith(b"V281_TAIL_OK"))
        self.assertEqual(stat.S_IMODE(log_f.stat().st_mode), 0o600)
        leftovers = [p.name for p in log_dir.iterdir() if p.name.startswith(".trunc.")]
        self.assertEqual(leftovers, [])

        # 2. Leaf symlink -> rejected safely, real target untouched
        secret = self.tmp / "secret_target.txt"
        secret.write_bytes(b"SECRET" * 1000)
        leaf_link = log_dir / "leaf_link.log"
        leaf_link.symlink_to(secret)
        self.assertFalse(self.sup.truncate_log_tail(str(leaf_link), max_bytes=100, keep_bytes=50))
        self.assertEqual(len(secret.read_bytes()), 6000)

        # 3. Parent directory symlink -> rejected safely, real target untouched
        real_dir = self.tmp / "real_dir"
        real_dir.mkdir()
        target_in_real = real_dir / "daemon.log"
        target_in_real.write_bytes(b"PARENT" * 1000)
        sym_parent = self.tmp / "sym_parent"
        sym_parent.symlink_to(real_dir)
        self.assertFalse(self.sup.truncate_log_tail(str(sym_parent / "daemon.log"), max_bytes=100, keep_bytes=50))
        self.assertEqual(len(target_in_real.read_bytes()), 6000)

        # 4. Hardlink (st_nlink > 1) -> rejected safely
        hl_orig = log_dir / "hl_orig.log"
        hl_orig.write_bytes(b"H" * 3000)
        hl_dup = log_dir / "hl_dup.log"
        os.link(str(hl_orig), str(hl_dup))
        self.assertFalse(self.sup.truncate_log_tail(str(hl_dup), max_bytes=100, keep_bytes=50))
        self.assertEqual(len(hl_orig.read_bytes()), 3000)

        # 5. FIFO (non-regular file) -> rejected immediately without blocking
        fifo = log_dir / "pipe.log"
        os.mkfifo(str(fifo))
        self.assertFalse(self.sup.truncate_log_tail(str(fifo), max_bytes=10, keep_bytes=5))

        # 6. Wrong expected_uid -> rejected safely
        other_log = log_dir / "uid_check.log"
        other_log.write_bytes(b"U" * 3000)
        self.assertFalse(
            self.sup.truncate_log_tail(str(other_log), max_bytes=100, keep_bytes=50, expected_uid=os.getuid() + 99999)
        )
        self.assertEqual(len(other_log.read_bytes()), 3000)

    def test_owned_rotating_file_handler_rejects_symlink_with_o_nofollow(self):
        victim = self.tmp / "victim.log"
        victim.write_text("DO_NOT_TOUCH\n", encoding="utf-8")
        sym_log = self.tmp / "sup.log"
        sym_log.symlink_to(victim)

        with self.assertRaises(OSError):
            self.sup._OwnedRotatingFileHandler(str(sym_log), maxBytes=2048, backupCount=2)
        self.assertEqual(victim.read_text(encoding="utf-8"), "DO_NOT_TOUCH\n")

        # Regular file still opens cleanly with 0600
        good_log = self.tmp / "good.log"
        h = self.sup._OwnedRotatingFileHandler(str(good_log), maxBytes=2048, backupCount=2)
        try:
            self.assertEqual(stat.S_IMODE(good_log.stat().st_mode), 0o600)
        finally:
            h.close()

    def test_ensure_owned_dir_nofollow_rejects_symlink(self):
        real_d = self.tmp / "real_status_dir"
        real_d.mkdir(mode=0o755)
        sym_d = self.tmp / "sym_status_dir"
        sym_d.symlink_to(real_d)
        self.assertFalse(self.sup._ensure_owned_dir_nofollow(str(sym_d), 0o700))
        self.assertFalse(self.sup._ensure_owned_dir_nofollow(str(sym_d / "nested"), 0o700))
        self.assertTrue(self.sup._ensure_owned_dir_nofollow(str(self.tmp / "clean_dir"), 0o750))
        self.assertEqual(stat.S_IMODE((self.tmp / "clean_dir").stat().st_mode), 0o750)

    def test_entrypoint_drops_to_coder_for_home_maintenance_and_exports_shell(self):
        ep = (ROOT / "server" / "entrypoint.sh").read_text(encoding="utf-8")
        # Top-level mount points only use non-following chown -h after symlink rejection
        self.assertIn('chown -h coder:coder "${_topdir}"', ep)
        self.assertIn('if [ -L "${_topdir}" ]; then', ep)
        # All /home/coder internal maintenance runs dropped via fixed setpriv --reuid=coder --clear-groups
        self.assertGreaterEqual(
            ep.count("/usr/bin/setpriv --reuid=coder --regid=coder --clear-groups"),
            2,
            "Both /home/coder dir/chmod maintenance and .bashrc/.profile maintenance must drop to coder",
        )
        # Root must no longer run `chown coder:coder /home/coder/...` or `chmod -R`
        self.assertNotIn("chown coder:coder /home/coder/.bashrc", ep)
        self.assertNotIn("chown coder:coder /home/coder/.profile", ep)
        self.assertNotIn("chmod -R", ep)
        # B7: SHELL=/bin/bash exported for dropped coder main process
        self.assertIn("SHELL=/bin/bash", ep)


class TestV281P102SidecarStartExceptionRecovery(unittest.TestCase):
    def setUp(self):
        self.sup = load_module("orca_supervisor_v281_sup", SUP_PATH)
        self.tmp = pathlib.Path(os.path.realpath(tempfile.mkdtemp(prefix="v281-sup-")))

    def tearDown(self):
        shutil.rmtree(str(self.tmp), ignore_errors=True)

    def test_restart_start_exceptions_eagain_emfile_runtimeerror_recover_cleanly(self):
        """
        Inject BlockingIOError(EAGAIN), OSError(EMFILE), and RuntimeError (thread start failure
        after Popen succeeds) during restart inside real OrcaSupervisor.run():
          - None of the exceptions escape OrcaSupervisor.run()
          - Half-started child from the RuntimeError case is terminated, waited, and pipe FD closed
          - Sidecar enters bounded backoff and recovers on the next attempt while main stays alive
        """
        fake_sc_script = self.tmp / "sc.py"
        fake_sc_script.write_text(
            "#!/usr/bin/env python3\n"
            "import signal, sys, time\n"
            "stop = False\n"
            "def _h(_s, _f):\n"
            "    global stop; stop = True\n"
            "signal.signal(signal.SIGTERM, _h)\n"
            "sys.stdout.write('ready\\n'); sys.stdout.flush()\n"
            "while not stop:\n"
            "    time.sleep(0.03)\n",
            encoding="utf-8",
        )
        fake_sc_script.chmod(0o755)

        main_exit_flag = self.tmp / "main.exit"
        fake_main_script = self.tmp / "main.py"
        fake_main_script.write_text(
            "#!/usr/bin/env python3\n"
            "import os, time\n"
            "while not os.path.exists({!r}):\n"
            "    time.sleep(0.03)\n".format(str(main_exit_flag)),
            encoding="utf-8",
        )
        fake_main_script.chmod(0o755)

        sink = self.sup.RotatingPipeSink(str(self.tmp / "sc.stderr"), max_bytes=4096, backups=1)
        sc = self.sup.ManagedSidecar(
            name="flaky-start",
            cmd=[sys.executable, str(fake_sc_script)],
            pipe_sink=sink,
            ready_check=lambda: True,
            ready_timeout=1.0,
            restart_delay=0.04,
            restart_max_delay=0.25,
            healthy_reset_sec=10.0,
        )

        real_popen = subprocess.Popen
        real_thread_start = threading.Thread.start
        popen_attempts = {"n": 0}
        half_started_procs = []
        observed_delays = []
        orig_schedule = sc.schedule_restart

        def _spy_schedule(now):
            d = orig_schedule(now)
            observed_delays.append(d)
            return d

        sc.schedule_restart = _spy_schedule

        def _patched_popen(cmd, *args, **kwargs):
            # Only intercept sidecar spawns, not main workload
            if cmd and str(fake_sc_script) in cmd:
                popen_attempts["n"] += 1
                n = popen_attempts["n"]
                if n == 2:
                    raise BlockingIOError(errno.EAGAIN, "Resource temporarily unavailable")
                if n == 3:
                    raise OSError(errno.EMFILE, "Too many open files")
                proc = real_popen(cmd, *args, **kwargs)
                if n == 4:
                    half_started_procs.append(proc)
                return proc
            return real_popen(cmd, *args, **kwargs)

        def _patched_thread_start(thread_self):
            if thread_self.name == "pipe-flaky-start" and popen_attempts["n"] == 4:
                raise RuntimeError("can't start new thread")
            return real_thread_start(thread_self)

        sup = self.sup.OrcaSupervisor(
            sidecars=[sc],
            main_cmd=[sys.executable, str(fake_main_script)],
            logger=None,
            main_stop_timeout=2.0,
            sidecar_stop_timeout=1.0,
            poll_interval=0.02,
        )

        def _driver():
            # Wait for initial sidecar + main launch, then kill sidecar #1 to trigger restart loop
            deadline = time.monotonic() + 5.0
            while time.monotonic() < deadline and (sc.proc is None or sup.main_proc is None):
                time.sleep(0.02)
            first_proc = sc.proc
            self.assertIsNotNone(first_proc)
            first_proc.kill()
            first_proc.wait(timeout=2.0)

            # Wait until 5th spawn succeeds (1st ok, 2nd EAGAIN, 3rd EMFILE, 4th RuntimeError, 5th recovered)
            while time.monotonic() < deadline:
                if popen_attempts["n"] >= 5 and sc.restart_count >= 1 and sc.proc is not None and sc.proc.poll() is None:
                    break
                time.sleep(0.03)
            main_exit_flag.write_text("go", encoding="utf-8")

        driver_t = threading.Thread(target=_driver, daemon=True)
        driver_t.start()
        try:
            with patch.object(subprocess, "Popen", side_effect=_patched_popen), patch.object(
                threading.Thread, "start", autospec=True, side_effect=_patched_thread_start
            ):
                rc = sup.run()
        finally:
            driver_t.join(timeout=3.0)
            sink.close()

        self.assertEqual(rc, 0, "Supervisor loop must survive restart start() exceptions and exit cleanly with main")
        self.assertGreaterEqual(popen_attempts["n"], 5)
        self.assertGreaterEqual(sc.restart_count, 1)
        # Verify half-started child from RuntimeError (attempt #4) was terminated and its pipe FD closed
        self.assertEqual(len(half_started_procs), 1)
        self.assertIsNotNone(half_started_procs[0].poll(), "Half-started sidecar must be reaped immediately")
        self.assertTrue(half_started_procs[0].stdout.closed, "Half-started sidecar stdout pipe must be closed")
        # Backoff must advance across consecutive failures rather than resetting to 0.04 each time
        self.assertGreaterEqual(len(observed_delays), 4)
        self.assertEqual(observed_delays[:4], [0.04, 0.08, 0.16, 0.25])


class TestV281P103AndP2DNSConvergence(unittest.TestCase):
    def setUp(self):
        self.dns = load_module("local_doh_dns_v281", DNS_PATH)
        self.sup = load_module("orca_supervisor_v281_probe", SUP_PATH)
        self.tmp = pathlib.Path(os.path.realpath(tempfile.mkdtemp(prefix="v281-dns-")))

    def tearDown(self):
        shutil.rmtree(str(self.tmp), ignore_errors=True)

    def test_p1_03_tcp_slow_trickle_hits_per_frame_deadline_and_multi_frame_resets(self):
        # 1. Slow byte-by-byte trickle: each recv takes 0.4s (< 2.5s), total > 2.5s -> MUST timeout
        now = {"t": 100.0}
        query = self.dns.build_dns_query("localhost", txid=0x7701)
        wire_frame = struct.pack("!H", len(query)) + query

        class SlowTrickleSocket:
            def __init__(self, payload, step_sec):
                self.data = bytearray(payload)
                self.step_sec = step_sec
                self.timeouts = []
                self.sent = bytearray()

            def settimeout(self, val):
                self.timeouts.append(val)

            def recv(self, n):
                if not self.data:
                    return b""
                now["t"] += self.step_sec
                chunk = bytes(self.data[:1])
                del self.data[:1]
                return chunk

            def sendall(self, b):
                self.sent.extend(b)

        resolver = self.dns.ProxyAwareDoHResolver(
            proxy_url="http://127.0.0.1:18080",
            timeout=2.5,
            clock_fn=lambda: now["t"],
        )
        handler_cls = self.dns._make_tcp_handler(resolver)

        slow_sock = SlowTrickleSocket(wire_frame, step_sec=0.4)
        h = handler_cls.__new__(handler_cls)
        h.request = slow_sock
        h.client_address = ("127.0.0.1", 55555)
        h.handle()

        self.assertEqual(len(slow_sock.sent), 0, "Slow trickle exceeding per-frame deadline must not complete")
        # Timeouts passed to settimeout must shrink monotonically toward 0
        self.assertGreaterEqual(len(slow_sock.timeouts), 5)
        self.assertLess(slow_sock.timeouts[-1], slow_sock.timeouts[0])

        # 2. Two valid frames each taking 2.0s (< 2.5s) -> frame 2 resets deadline and BOTH succeed
        now2 = {"t": 200.0}
        resolver2 = self.dns.ProxyAwareDoHResolver(
            proxy_url="http://127.0.0.1:18080",
            timeout=2.5,
            clock_fn=lambda: now2["t"],
        )
        handler_cls2 = self.dns._make_tcp_handler(resolver2)

        class TwoFrameSocket:
            def __init__(self, frames):
                self.chunks = []
                for f in frames:
                    self.chunks.append(f[:2])
                    self.chunks.append(f[2:])
                self.sent = bytearray()

            def settimeout(self, val):
                pass

            def recv(self, n):
                if not self.chunks:
                    return b""
                now2["t"] += 0.9
                return self.chunks.pop(0)

            def sendall(self, b):
                self.sent.extend(b)

        q1 = self.dns.build_dns_query("localhost", txid=0x7702)
        q2 = self.dns.build_dns_query("localhost", txid=0x7703)
        two_sock = TwoFrameSocket([struct.pack("!H", len(q1)) + q1, struct.pack("!H", len(q2)) + q2])
        h2 = handler_cls2.__new__(handler_cls2)
        h2.request = two_sock
        h2.client_address = ("127.0.0.1", 55556)
        h2.handle()

        # Verify both framed responses were sent back
        pos = 0
        txids = []
        while pos + 2 <= len(two_sock.sent):
            ln = struct.unpack("!H", two_sock.sent[pos : pos + 2])[0]
            pos += 2
            body = bytes(two_sock.sent[pos : pos + ln])
            pos += ln
            txids.append(struct.unpack("!H", body[:2])[0])
        self.assertEqual(txids, [0x7702, 0x7703])

    def test_p1_03_doh_multistage_4x1_7s_exceeding_budget_hard_cut_and_not_cached(self):
        """Reproduce Round 4 4 x 1.7s (= 6.8s > 6.0s) real HTTPResponse test: must fail & cache=0."""
        now = {"t": 10.0}
        q = self.dns.build_dns_query("slow-chunks.example.com", txid=0x8801)
        wire_zero = b"\x00\x00" + q[2:]
        dns_resp = build_a_response(wire_zero, "198.51.100.77", ttl=120)
        part_len = len(dns_resp) // 3
        chunks = [
            "HTTP/1.1 200 OK\r\nContent-Type: application/dns-message\r\nContent-Length: {}\r\n\r\n".format(
                len(dns_resp)
            ).encode("ascii"),
            dns_resp[:part_len],
            dns_resp[part_len : 2 * part_len],
            dns_resp[2 * part_len :],
        ]

        recorded_timeouts = []
        closed_conns = {"n": 0}

        class SegmentedFakeSocket:
            def __init__(self, segs):
                self.segs = list(segs)

            def settimeout(self, val):
                recorded_timeouts.append(val)

            def makefile(self, mode):
                segs = self.segs
                sock = self

                class Raw(io.RawIOBase):
                    def __init__(self):
                        self._sock = sock

                    def readable(self):
                        return True

                    def readinto(self, b):
                        if not segs:
                            return 0
                        now["t"] += 1.7
                        seg = segs.pop(0)
                        n = len(seg)
                        b[:n] = seg
                        return n

                return io.BufferedReader(Raw())

        class FakeHTTPSConn:
            def __init__(self, host, port, timeout=None, context=None):
                self.timeout = timeout
                self.sock = SegmentedFakeSocket(chunks)

            def set_tunnel(self, host, port, headers=None):
                pass

            def connect(self):
                pass

            def request(self, method, path, body=None, headers=None):
                pass

            def getresponse(self):
                resp = http.client.HTTPResponse(self.sock)
                resp.begin()
                return resp

            def close(self):
                closed_conns["n"] += 1

        resolver = self.dns.ProxyAwareDoHResolver(
            proxy_url="http://127.0.0.1:18080",
            doh_urls=["https://1.1.1.1/dns-query", "https://8.8.8.8/dns-query"],
            timeout=2.5,
            total_budget=6.0,
            clock_fn=lambda: now["t"],
        )
        with patch("http.client.HTTPSConnection", FakeHTTPSConn):
            out = resolver.resolve(q)

        rcode = struct.unpack("!HH", out[:4])[1] & 0x0F
        self.assertEqual(rcode, self.dns.RCODE_SERVFAIL, "4 x 1.7s = 6.8s response must be rejected")
        self.assertEqual(len(resolver.cache), 0, "Over-budget response must NEVER be cached")
        self.assertGreaterEqual(closed_conns["n"], 1)
        # Socket timeout must be recomputed downward between stages
        self.assertTrue(any(t < 1.0 for t in recorded_timeouts), f"Expected shrinking timeouts, got {recorded_timeouts}")

        # Also verify truncated HTTP Content-Length body (EOF early) is rejected and not cached
        trunc_chunks = [
            "HTTP/1.1 200 OK\r\nContent-Type: application/dns-message\r\nContent-Length: {}\r\n\r\n".format(
                len(dns_resp) + 15
            ).encode("ascii"),
            dns_resp,
        ]
        now_trunc = {"t": 50.0}

        class TruncFakeConn(FakeHTTPSConn):
            def __init__(self, host, port, timeout=None, context=None):
                self.timeout = timeout
                self.sock = SegmentedFakeSocket(trunc_chunks)

        resolver2 = self.dns.ProxyAwareDoHResolver(
            proxy_url="http://127.0.0.1:18080",
            doh_urls=["https://1.1.1.1/dns-query"],
            timeout=10.0,
            total_budget=10.0,
            clock_fn=lambda: now_trunc["t"],
        )
        with patch("http.client.HTTPSConnection", TruncFakeConn):
            out2 = resolver2.resolve(q)
        self.assertEqual(struct.unpack("!HH", out2[:4])[1] & 0x0F, self.dns.RCODE_SERVFAIL)
        self.assertEqual(len(resolver2.cache), 0)

    def test_p2_b5_3_tc_bit_not_cached_and_truncated_rr_rejected_with_failover(self):
        resolver = self.dns.ProxyAwareDoHResolver(
            proxy_url="http://127.0.0.1:18080",
            doh_urls=["https://1.1.1.1/dns-query", "https://8.8.8.8/dns-query"],
        )
        q = self.dns.build_dns_query("tc-test.example.com", txid=0x9001)
        wire_zero = b"\x00\x00" + q[2:]

        # 1. TC=1 response passes through to client (for TCP retry) but MUST NOT enter cache
        tc_resp = build_a_response(wire_zero, "198.51.100.1", ttl=120, tc=True)
        self.assertEqual(self.dns.extract_min_ttl(tc_resp), 0)
        with patch.object(resolver, "_query_doh_single", return_value=tc_resp) as mock_doh:
            out_tc = resolver.resolve(q)
            self.assertNotEqual(struct.unpack("!HH", out_tc[:4])[1] & 0x0200, 0)
            self.assertEqual(len(resolver.cache), 0, "TC=1 response must never be cached")
            # Second query hits upstream again
            resolver.resolve(q)
            self.assertEqual(mock_doh.call_count, 2)

        # 2. Truncated RR (missing 1 byte from trailing OPT or Answer RR) -> rejected & fails over
        full_with_opt = build_a_response(wire_zero, "198.51.100.2", ttl=90, tc=False, include_opt=True)
        truncated_opt = full_with_opt[:-1]
        self.assertIsNone(self.dns.extract_rr_ttl_offsets(truncated_opt))
        self.assertEqual(self.dns.extract_min_ttl(truncated_opt), 0)
        valid_trunc, _ = self.dns.validate_doh_response(wire_zero, truncated_opt)
        self.assertFalse(valid_trunc, "Truncated non-TC RR packet must be rejected by validate_doh_response")

        good_backup = build_a_response(wire_zero, "203.0.113.99", ttl=90, tc=False)
        calls = []

        def _failover_doh(url, wq, timeout=None):
            calls.append(url)
            return truncated_opt if len(calls) == 1 else good_backup

        with patch.object(resolver, "_query_doh_single", side_effect=_failover_doh):
            out_ok = resolver.resolve(self.dns.build_dns_query("tc-test.example.com", txid=0x9002))
        self.assertEqual(len(calls), 2, "Truncated RR response from primary must trigger failover to backup")
        self.assertEqual(struct.unpack("!HH", out_ok[:4])[1] & 0x0F, 0)
        self.assertEqual(len(resolver.cache), 1)

    def test_p2_b6_worker_start_failure_does_not_publish_ok_and_concurrent_lock_order(self):
        # 1. Worker start failure -> status.json must NOT be written with status='ok'
        status_path = self.tmp / "status.json"
        resolver = self.dns.ProxyAwareDoHResolver(
            proxy_url="http://127.0.0.1:18080",
            doh_urls=["https://1.1.1.1/dns-query", "https://8.8.8.8/dns-query", "https://9.9.9.9/dns-query"],
            status_file=str(status_path),
        )
        self.assertFalse(status_path.exists(), "__init__ must NOT prematurely publish status='ok'")

        real_start = threading.Thread.start
        started = {"n": 0}

        def _fail_4th(t_self):
            started["n"] += 1
            if started["n"] == 4:
                raise RuntimeError("simulated thread limit")
            return real_start(t_self)

        srv_fail = self.dns.LocalDoHDNSServer("127.0.0.1", 0, resolver, max_workers=6, max_queue=6)
        with patch.object(threading.Thread, "start", autospec=True, side_effect=_fail_4th):
            with self.assertRaises(RuntimeError):
                srv_fail.start()
        self.assertFalse(status_path.exists(), "Failed server.start() must NEVER write status='ok'")

        # When server.start() succeeds, status.json is published with status='ok' and seq=1
        srv_ok = self.dns.LocalDoHDNSServer("127.0.0.1", 0, resolver, max_workers=4, max_queue=4)
        try:
            srv_ok.start()
            self.assertTrue(status_path.exists())
            st = json.loads(status_path.read_text(encoding="utf-8"))
            self.assertEqual(st["status"], "ok")
            self.assertEqual(st["seq"], 1)
            self.assertEqual(st["preferred_upstream_index"], 0)
        finally:
            srv_ok.stop()

        # 2. Concurrent failover updates: internal _preferred_idx MUST always match status.json
        orig_write = resolver._write_status_file_locked

        def _slow_write(payload):
            time.sleep(0.005)
            orig_write(payload)

        resolver._write_status_file_locked = _slow_write

        def _doh_by_domain(url, wq, timeout=None):
            qinfo = self.dns.parse_dns_question(wq)
            want_idx = int(qinfo["qname"].split(".")[0].replace("u", ""))
            url_idx = resolver.doh_urls.index(url)
            if url_idx == want_idx:
                return build_a_response(wq, "198.51.100.{}".format(10 + want_idx), ttl=60)
            return None

        with patch.object(resolver, "_query_doh_single", side_effect=_doh_by_domain):
            threads = []
            for i in range(12):
                target_idx = i % 3
                q_i = self.dns.build_dns_query("u{}.race-{}.example.com".format(target_idx, i), txid=0xA000 + i)
                t = threading.Thread(target=resolver.resolve, args=(q_i,))
                threads.append(t)
                t.start()
            for t in threads:
                t.join(timeout=5.0)

        snap = resolver.get_health_status()
        file_st = json.loads(status_path.read_text(encoding="utf-8"))
        self.assertEqual(resolver._preferred_idx, snap["preferred_upstream_index"])
        self.assertEqual(resolver._preferred_idx, file_st["preferred_upstream_index"])
        self.assertEqual(snap["seq"], file_st["seq"])

    def test_p2_a4_dns_loopback_probe_rejects_nxdomain_empty_and_bare_header(self):
        cases = [
            # (name, builder(req) -> bytes, expected_ok)
            (
                "valid_localhost_a",
                lambda req: self.dns.build_localhost_a_response(req, len(req), ttl=60),
                True,
            ),
            (
                "nxdomain",
                lambda req: struct.pack("!HHHHHH", struct.unpack("!H", req[:2])[0], 0x8183, 1, 0, 0, 0) + req[12:],
                False,
            ),
            (
                "empty_noerror_ancount_0",
                lambda req: struct.pack("!HHHHHH", struct.unpack("!H", req[:2])[0], 0x8180, 1, 0, 0, 0) + req[12:],
                False,
            ),
            (
                "bare_12_byte_header_fake_ancount",
                lambda req: struct.pack("!HHHHHH", struct.unpack("!H", req[:2])[0], 0x8180, 1, 1, 0, 0),
                False,
            ),
            (
                "servfail",
                lambda req: struct.pack("!HHHHHH", struct.unpack("!H", req[:2])[0], 0x8182, 1, 0, 0, 0) + req[12:],
                False,
            ),
            (
                "qr_zero",
                lambda req: struct.pack("!HHHHHH", struct.unpack("!H", req[:2])[0], 0x0100, 1, 1, 0, 0) + req[12:],
                False,
            ),
            (
                "wrong_txid",
                lambda req: struct.pack("!HHHHHH", 0x9999, 0x8180, 1, 1, 0, 0) + req[12:] + b"\x00" * 16,
                False,
            ),
        ]

        for case_name, builder, expected in cases:
            srv = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
            srv.bind(("127.0.0.1", 0))
            port = srv.getsockname()[1]
            srv.settimeout(2.0)

            def _responder(s=srv, b=builder):
                try:
                    req, addr = s.recvfrom(4096)
                    s.sendto(b(req), addr)
                except OSError:
                    pass
                finally:
                    s.close()

            t = threading.Thread(target=_responder, daemon=True)
            t.start()
            got = self.sup.dns_loopback_probe("127.0.0.1", port, timeout=1.0)
            t.join(timeout=2.0)
            self.assertEqual(got, expected, msg="dns_loopback_probe mismatch for case: " + case_name)


if __name__ == "__main__":
    unittest.main()
