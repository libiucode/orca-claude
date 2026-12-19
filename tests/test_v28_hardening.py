#!/usr/bin/env python3
"""Offline unit tests for orca-claude v2.8 hardening (Round 3 release gates):
  1. P0-01 & P2-05: Privileged startup chain (system-only PATH, /usr/bin/python3 -I, fixed /usr/bin/setpriv,
     no /home/coder/.local/bin before drop, /opt/claude-code root:root 0755, keep --bind 0.0.0.0)
  2. P1-01: Bounded backoff without OverflowError over 100,000 consecutive fast crashes
  3. P1-02: Continuous loopback health probe (3 failures -> restart), restart readiness failure recovery,
     on_ready() failure propagation
  4. P1-03: Pre-started fixed worker pool, startup failure rollback (1st/4th/16th thread), bounded queue
  5. P1-04 & P1-05: Zero TTL never cached, decrementing TTL on cache hits, RD/CD/DO query-flag isolation,
     Content-Type & Question section validation, overall DoH request budget
  6. P1-06: Separated 40s/8s stop budgets & immediate startup signal abort (never launches main)
  7. P1-07: Binary chunk fault-tolerant stderr pipe (invalid UTF-8 + 128 KiB single-line split & rotation)
  8. P2-01..P2-08: Dedicated _proxy 0700 log dir rotation, core dump hardening, tzdata-legacy, shell env
     self-consistency, INTERNAL_SUFFIXES vs NO_PROXY alignment, dev headers/tools, CLI v2.8.0 & docs
"""
import importlib.util
import io
import json
import os
import pathlib
import resource
import signal
import socket
import stat
import struct
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import Mock, patch
import urllib.request

ROOT = pathlib.Path(__file__).resolve().parent.parent
SUP_PATH = ROOT / "server" / "bin" / "orca-supervisor.py"
DNS_PATH = ROOT / "server" / "bin" / "local-doh-dns.py"


def load_module(name, path):
    spec = importlib.util.spec_from_file_location(name, str(path))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def build_a_response(query_packet, ip_str="198.51.100.10", ttl=60, qname_override=None, rd_override=None):
    txid, req_flags, _qd = struct.unpack("!HHH", query_packet[:6])
    pos = 12
    while pos < len(query_packet) and query_packet[pos] != 0:
        pos += 1 + query_packet[pos]
    q_end = pos + 1 + 4
    rd = (0x0100 if rd_override else 0x0000) if rd_override is not None else (req_flags & 0x0100)
    resp_flags = 0x8080 | rd
    hdr = struct.pack("!HHHHHH", txid, resp_flags, 1, 1, 0, 0)
    if qname_override is None:
        question = query_packet[12:q_end]
    else:
        parts = []
        for lbl in qname_override.strip(".").split("."):
            b = lbl.encode("ascii")
            parts.append(struct.pack("!B", len(b)) + b)
        question = b"".join(parts) + b"\x00" + struct.pack("!HH", 1, 1)
    ans = struct.pack("!HHHIH", 0xC00C, 1, 1, int(ttl), 4) + socket.inet_aton(ip_str)
    return hdr + question + ans


def extract_first_answer_ttl(resp_packet):
    _txid, _flags, qd, an, _ns, _ar = struct.unpack("!HHHHHH", resp_packet[:12])
    assert an >= 1, "Expected at least 1 answer RR"
    pos = 12
    for _ in range(qd):
        while pos < len(resp_packet) and resp_packet[pos] != 0:
            pos += 1 + resp_packet[pos]
        pos += 5
    if (resp_packet[pos] & 0xC0) == 0xC0:
        pos += 2
    else:
        while pos < len(resp_packet) and resp_packet[pos] != 0:
            pos += 1 + resp_packet[pos]
        pos += 1
    _rtype, _rclass, rttl, _rdlen = struct.unpack("!HHIH", resp_packet[pos : pos + 10])
    return rttl


class TestV28SupervisorResilience(unittest.TestCase):
    def setUp(self):
        self.sup = load_module("orca_supervisor_v28", SUP_PATH)
        self.tmp = pathlib.Path(os.path.realpath(tempfile.mkdtemp(prefix="v28-sup-")))

    def tearDown(self):
        import shutil
        shutil.rmtree(str(self.tmp), ignore_errors=True)

    def test_p1_01_backoff_100k_crashes_no_overflow_and_healthy_reset(self):
        sc = self.sup.ManagedSidecar("sim", [], restart_delay=0.5, restart_max_delay=5.0, healthy_reset_sec=10.0)
        sc.started_at = 100.0
        first_six = [sc.schedule_restart(100.1) for _ in range(6)]
        self.assertEqual(first_six, [0.5, 1.0, 2.0, 4.0, 5.0, 5.0])

        # Round 3 reproducer + 100,000 consecutive fast crashes must never raise OverflowError
        sc.consecutive_fast_crashes = 1024
        for _ in range(100_000):
            d = sc.schedule_restart(100.1)
            self.assertGreater(d, 0.0)
            self.assertLessEqual(d, 5.0)

        # Running healthy >= healthy_reset_sec resets backoff back to initial restart_delay
        d_reset = sc.schedule_restart(115.0)
        self.assertEqual(d_reset, 0.5)
        self.assertEqual(sc.consecutive_fast_crashes, 1)

    def test_p1_02_on_ready_false_or_exception_prevents_false_ready(self):
        proc = Mock()
        proc.poll.return_value = None

        sc_false = self.sup.ManagedSidecar(
            "dns",
            [],
            ready_check=lambda: True,
            ready_timeout=0.3,
            on_ready=lambda: False,
        )
        sc_false.proc = proc
        self.assertFalse(sc_false.wait_ready())

        def _boom():
            raise OSError("read-only filesystem")

        sc_err = self.sup.ManagedSidecar(
            "dns",
            [],
            ready_check=lambda: True,
            ready_timeout=0.3,
            on_ready=_boom,
        )
        sc_err.proc = proc
        self.assertFalse(sc_err.wait_ready())

        # switch_resolv_to_local returns False on non-existent directory
        bad_resolv = str(self.tmp / "missing_dir" / "resolv.conf")
        self.assertFalse(self.sup.switch_resolv_to_local(bad_resolv))

    def test_p1_02_livelocked_sidecar_restarts_after_three_health_failures(self):
        fake_sc = self.tmp / "livelock_sc.py"
        pid_file = self.tmp / "sc.pid"
        fake_sc.write_text(
            "#!/usr/bin/env python3\n"
            "import os, signal, time\n"
            "with open({!r}, 'a') as f: f.write(str(os.getpid()) + '\\n')\n"
            "stop = False\n"
            "def _h(_s, _f):\n"
            "    global stop; stop = True\n"
            "signal.signal(signal.SIGTERM, _h)\n"
            "while not stop: time.sleep(0.05)\n".format(str(pid_file)),
            encoding="utf-8",
        )
        fake_sc.chmod(0o755)

        health_calls = {"n": 0}

        def _health():
            health_calls["n"] += 1
            # Fail 3 times while first instance runs, then report healthy after restart
            return health_calls["n"] > 3

        sc = self.sup.ManagedSidecar(
            "livelock",
            [sys.executable, str(fake_sc)],
            ready_check=lambda: True,
            ready_timeout=1.0,
            restart_delay=0.05,
            restart_max_delay=0.2,
            health_check=_health,
            health_interval=0.04,
            health_fail_threshold=3,
        )
        main_exit = self.tmp / "main_go"
        fake_main = self.tmp / "main.py"
        fake_main.write_text(
            "#!/usr/bin/env python3\n"
            "import os, time\n"
            "while not os.path.exists({!r}): time.sleep(0.03)\n".format(str(main_exit)),
            encoding="utf-8",
        )
        fake_main.chmod(0o755)

        sup = self.sup.OrcaSupervisor(
            sidecars=[sc],
            main_cmd=[sys.executable, str(fake_main)],
            logger=None,
            main_stop_timeout=2.0,
            sidecar_stop_timeout=1.0,
            poll_interval=0.03,
        )

        def _stopper():
            deadline = time.monotonic() + 4.0
            while time.monotonic() < deadline:
                if sc.restart_count >= 1 and health_calls["n"] >= 4:
                    break
                time.sleep(0.05)
            main_exit.write_text("done", encoding="utf-8")

        t = threading.Thread(target=_stopper, daemon=True)
        t.start()
        rc = sup.run()
        t.join(timeout=2.0)

        self.assertEqual(rc, 0)
        self.assertGreaterEqual(sc.restart_count, 1)
        pids = [line.strip() for line in pid_file.read_text(encoding="utf-8").splitlines() if line.strip()]
        self.assertGreaterEqual(len(set(pids)), 2, "Livelocked sidecar must be stopped and restarted with a new PID")

    def test_p1_02_restart_readiness_failure_terminates_and_retries(self):
        fake_sc = self.tmp / "flaky_sc.py"
        fake_sc.write_text(
            "#!/usr/bin/env python3\n"
            "import signal, time\n"
            "stop = False\n"
            "def _h(_s, _f):\n"
            "    global stop; stop = True\n"
            "signal.signal(signal.SIGTERM, _h)\n"
            "while not stop: time.sleep(0.05)\n",
            encoding="utf-8",
        )
        fake_sc.chmod(0o755)

        # Start #1 ready=True; Restart #1 ready=False (process stays alive); Restart #2 ready=True
        starts = {"n": 0}

        def _pre():
            starts["n"] += 1

        def _ready():
            return starts["n"] != 2

        sc = self.sup.ManagedSidecar(
            "flaky",
            [sys.executable, str(fake_sc)],
            pre_start=_pre,
            ready_check=_ready,
            ready_timeout=0.18,
            restart_delay=0.05,
            restart_max_delay=0.15,
        )
        main_exit = self.tmp / "main_exit2"
        fake_main = self.tmp / "main2.py"
        fake_main.write_text(
            "#!/usr/bin/env python3\n"
            "import os, time\n"
            "while not os.path.exists({!r}): time.sleep(0.03)\n".format(str(main_exit)),
            encoding="utf-8",
        )
        fake_main.chmod(0o755)

        sup = self.sup.OrcaSupervisor(
            sidecars=[sc],
            main_cmd=[sys.executable, str(fake_main)],
            logger=None,
            main_stop_timeout=2.0,
            sidecar_stop_timeout=1.0,
            poll_interval=0.03,
        )

        def _driver():
            # Wait until start #1 is up and main is running, then kill sidecar #1
            deadline = time.monotonic() + 3.0
            while time.monotonic() < deadline and sup.main_proc is None:
                time.sleep(0.03)
            if sc.proc is not None:
                sc.proc.kill()
            # Wait for start #2 (fails ready -> must be terminated & retried) -> start #3 (succeeds!)
            deadline = time.monotonic() + 4.0
            while time.monotonic() < deadline and starts["n"] < 3:
                time.sleep(0.04)
            main_exit.write_text("ok", encoding="utf-8")

        t = threading.Thread(target=_driver, daemon=True)
        t.start()
        rc = sup.run()
        t.join(timeout=2.0)

        self.assertEqual(rc, 0)
        self.assertGreaterEqual(starts["n"], 3, "Failed restart readiness must kill stale process and retry")

    def test_p1_06_separated_stop_timeouts_and_startup_signal_aborts_before_main(self):
        ap = self.sup.build_arg_parser()
        args_def = ap.parse_args(["--", "/bin/true"])
        self.assertIsNone(args_def.main_stop_timeout)
        self.assertIsNone(args_def.stop_timeout)
        self.assertEqual(args_def.sidecar_stop_timeout, 8.0)

        sup_def = self.sup.OrcaSupervisor([], ["/bin/true"], None)
        self.assertEqual(sup_def.main_stop_timeout, 40.0)
        self.assertEqual(sup_def.sidecar_stop_timeout, 8.0)

        # Backward-compatible --stop-timeout alias overrides main_stop_timeout when main_stop_timeout is omitted
        sup_alias = self.sup.OrcaSupervisor([], ["/bin/true"], None, stop_timeout=12.0)
        self.assertEqual(sup_alias.main_stop_timeout, 12.0)
        self.assertEqual(sup_alias.sidecar_stop_timeout, 8.0)

        # Signal during sidecar startup wait_ready must abort immediately and NEVER call start_main()
        sleeper = self.tmp / "sleeper.py"
        sleeper.write_text("#!/usr/bin/env python3\nimport time\ntime.sleep(30)\n", encoding="utf-8")
        sleeper.chmod(0o755)

        main_ran = self.tmp / "main_should_not_exist"
        sc = self.sup.ManagedSidecar(
            "slow-boot",
            [sys.executable, str(sleeper)],
            ready_check=lambda: False,
            ready_timeout=5.0,
        )
        sup = self.sup.OrcaSupervisor(
            sidecars=[sc],
            main_cmd=[sys.executable, "-c", "open({!r}, 'w').write('ran')".format(str(main_ran))],
            logger=None,
            sidecar_stop_timeout=1.0,
        )
        sup.start_main = Mock(side_effect=AssertionError("start_main must NOT be called after startup signal"))

        def _inject_sig():
            time.sleep(0.15)
            sup._stop_signal = int(signal.SIGTERM)

        t = threading.Thread(target=_inject_sig, daemon=True)
        t.start()
        t0 = time.monotonic()
        rc = sup.run()
        elapsed = time.monotonic() - t0
        t.join(timeout=2.0)

        self.assertEqual(rc, 128 + int(signal.SIGTERM))
        self.assertLess(elapsed, 2.0)
        self.assertEqual(sup.start_main.call_count, 0)
        self.assertFalse(main_ran.exists())
        self.assertIsNotNone(sc.proc.poll(), "Sidecar started before signal must be cleaned up")

    def test_p1_07_binary_stderr_pipe_invalid_utf8_and_128k_single_line_rotation(self):
        # 1. Invalid UTF-8 bytes in both raw BytesIO and wrapped TextIOWrapper never kill drain thread
        for stream in (
            io.BytesIO(b"A\n\xff\xfe\nB\n"),
            io.TextIOWrapper(io.BytesIO(b"A\n\xff\xfe\nB\n"), encoding="utf-8"),
        ):
            sink = Mock()
            sink.max_bytes = 5 * 1024 * 1024
            sc = self.sup.ManagedSidecar("sim", [], pipe_sink=sink)
            sc._drain_pipe(stream)
            self.assertEqual(sink.write_line.call_count, 3)
            lines = [call.args[0] for call in sink.write_line.call_args_list]
            self.assertEqual(lines[0], "A")
            self.assertIn("\ufffd", lines[1])
            self.assertEqual(lines[2], "B")

        # 2. 128 KiB without newlines against 1 KiB rotating sink splits chunks & enforces rotation limit
        log_path = self.tmp / "gost-stderr.log"
        sink = self.sup.RotatingPipeSink(str(log_path), max_bytes=1024, backups=2)
        try:
            sc = self.sup.ManagedSidecar("gost", [], pipe_sink=sink)
            sc._drain_pipe(io.BytesIO(b"X" * (128 * 1024)))
        finally:
            sink.close()

        self.assertGreater(sc.pipe_truncated_lines, 0)
        rot1 = pathlib.Path(str(log_path) + ".1")
        rot2 = pathlib.Path(str(log_path) + ".2")
        self.assertTrue(log_path.is_file())
        self.assertTrue(rot1.is_file())
        self.assertTrue(rot2.is_file())
        for p in (log_path, rot1, rot2):
            self.assertEqual(stat.S_IMODE(p.stat().st_mode), 0o600)
            self.assertLessEqual(p.stat().st_size, 2048, "No-newline 128 KiB blast must not blow past 1 KiB rotation")
        self.assertIn("...[truncated]", log_path.read_text(encoding="utf-8") + rot1.read_text(encoding="utf-8"))

        # 3. Sink write error is counted instead of silently aborting subsequent reads
        flaky_sink = Mock()
        flaky_sink.max_bytes = 1024 * 1024
        flaky_sink.write_line.side_effect = [OSError("disk hiccup"), None]
        sc_err = self.sup.ManagedSidecar("sim", [], pipe_sink=flaky_sink)
        sc_err._drain_pipe(io.BytesIO(b"first\nsecond\n"))
        self.assertEqual(sc_err.pipe_errors, 1)
        self.assertEqual(flaky_sink.write_line.call_count, 2)


class TestV28LocalDoHDNSHardening(unittest.TestCase):
    def setUp(self):
        self.dns = load_module("local_doh_dns_v28", DNS_PATH)
        self.sup = load_module("orca_supervisor_v28_dns", SUP_PATH)
        self.tmp = pathlib.Path(tempfile.mkdtemp(prefix="v28-dns-"))

    def tearDown(self):
        import shutil
        shutil.rmtree(str(self.tmp), ignore_errors=True)

    def test_p1_03_prestarted_pool_rejects_startup_on_thread_failure_1_4_16(self):
        for fail_at in (1, 4, 16):
            orig_start = threading.Thread.start
            counter = {"n": 0}

            def _flaky_start(thread_self, _orig=orig_start, _fail=fail_at, _cnt=counter):
                if thread_self.name.startswith("dns-w-"):
                    _cnt["n"] += 1
                    if _cnt["n"] == _fail:
                        raise RuntimeError("can't start new thread (simulated at #{})".format(_fail))
                return _orig(thread_self)

            resolver = self.dns.ProxyAwareDoHResolver(proxy_url="http://127.0.0.1:18080")
            srv = self.dns.LocalDoHDNSServer("127.0.0.1", 0, resolver, max_workers=16, max_queue=32)
            with patch.object(threading.Thread, "start", _flaky_start):
                with self.assertRaises(RuntimeError):
                    srv.start()

            # Must not bind sockets or leave leaked dns-w-* threads
            self.assertIsNone(srv.udp_server)
            self.assertIsNone(srv.tcp_server)
            self.assertIsNone(srv.bound_port)
            time.sleep(0.05)
            leaked = [t.name for t in threading.enumerate() if t.name.startswith("dns-w-")]
            self.assertEqual(leaked, [], msg="Leaked threads after failure at #{}: {}".format(fail_at, leaked))

    def test_p1_03_bounded_queue_caps_inflight_and_shutdown_returns_quickly(self):
        gate = threading.Event()
        pool = self.dns._FixedWorkerPool(max_workers=4, max_inflight=10, thread_name_prefix="dns-cap")
        pool.start()
        try:
            accepted = 0
            rejected = 0
            dropped = []

            def _slow_job():
                gate.wait(2.0)

            for i in range(60):
                ok = pool.submit_nowait(_slow_job, on_drop=lambda idx=i: dropped.append(idx))
                if ok:
                    accepted += 1
                else:
                    rejected += 1

            self.assertEqual(accepted, 10)
            self.assertEqual(rejected, 50)
            self.assertLessEqual(pool.qsize, 10)
            self.assertLessEqual(pool.inflight, 10)

            # Bounded shutdown drops queued tasks immediately and joins quickly once running workers unblock
            t0 = time.monotonic()
            threading.Timer(0.1, gate.set).start()
            pool.shutdown(timeout=1.0)
            elapsed = time.monotonic() - t0
            self.assertLess(elapsed, 1.5)
            self.assertGreater(len(dropped), 0, "Pending queued tasks should be drained cleanly on shutdown")
        finally:
            gate.set()
            pool.shutdown(timeout=1.0)

    def test_p1_04_zero_ttl_never_cached_and_positive_ttl_decrements_and_flags_isolated(self):
        # 1. Direct extract_min_ttl verification (Round 3 reproducer)
        q = self.dns.build_dns_query("example.com")
        p_zero = build_a_response(q, "198.51.100.1", ttl=0)
        p_one = build_a_response(q, "198.51.100.1", ttl=1)
        p_sixty = build_a_response(q, "198.51.100.1", ttl=60)
        self.assertEqual(self.dns.extract_min_ttl(p_zero), 0)
        self.assertEqual(self.dns.extract_min_ttl(p_one), 1)
        self.assertEqual(self.dns.extract_min_ttl(p_sixty), 60)

        # 2. Fake clock resolver tests: TTL=0 never cached, TTL=60 decrements to 55 after 5s, expires at 60s
        now = {"t": 1000.0}
        resolver = self.dns.ProxyAwareDoHResolver(
            proxy_url="http://127.0.0.1:18080",
            doh_urls=["https://1.1.1.1/dns-query"],
            clock_fn=lambda: now["t"],
        )

        # Case A: TTL=0 -> never stored in cache, second query calls upstream again
        zero_calls = []

        def _fake_doh_zero(url, wire_q, timeout=None):
            zero_calls.append(wire_q)
            return build_a_response(wire_q, "198.51.100.5", ttl=0)

        with patch.object(resolver, "_query_doh_single", side_effect=_fake_doh_zero):
            r1 = resolver.resolve(self.dns.build_dns_query("zero.example.com", txid=0x1111))
            r2 = resolver.resolve(self.dns.build_dns_query("zero.example.com", txid=0x1112))
        self.assertEqual(len(zero_calls), 2, "TTL=0 response must NOT be cached")
        self.assertEqual(len(resolver.cache), 0)
        self.assertEqual(extract_first_answer_ttl(r1), 0)
        self.assertEqual(extract_first_answer_ttl(r2), 0)

        # Case B: TTL=60 -> decrements by elapsed seconds and expires at >= 60s
        dec_calls = []

        def _fake_doh_60(url, wire_q, timeout=None):
            dec_calls.append(wire_q)
            return build_a_response(wire_q, "198.51.100.6", ttl=60)

        with patch.object(resolver, "_query_doh_single", side_effect=_fake_doh_60):
            r_t0 = resolver.resolve(self.dns.build_dns_query("dec.example.com", txid=0x2001))
            self.assertEqual(extract_first_answer_ttl(r_t0), 60)
            self.assertEqual(len(dec_calls), 1)

            now["t"] = 1005.0
            r_t5 = resolver.resolve(self.dns.build_dns_query("dec.example.com", txid=0x2002))
            self.assertEqual(struct.unpack("!H", r_t5[:2])[0], 0x2002)
            self.assertEqual(extract_first_answer_ttl(r_t5), 55)
            self.assertEqual(len(dec_calls), 1, "Hit within TTL must serve from cache with decremented TTL")

            now["t"] = 1060.0
            r_t60 = resolver.resolve(self.dns.build_dns_query("dec.example.com", txid=0x2003))
            self.assertEqual(extract_first_answer_ttl(r_t60), 60)
            self.assertEqual(len(dec_calls), 2, "Expired cache entry must re-query upstream")

        # Case C: RD=0 query must NOT be polluted by RD=1 cache; CD=1 & DO=1 isolated
        flag_calls = []

        def _fake_doh_flags(url, wire_q, timeout=None):
            q_info = self.dns.parse_dns_question(wire_q)
            flag_calls.append((q_info["rd"], q_info["cd"], q_info["do"]))
            return build_a_response(wire_q, "198.51.100.9", ttl=60, rd_override=bool(q_info["rd"]))

        with patch.object(resolver, "_query_doh_single", side_effect=_fake_doh_flags):
            r_rd1 = resolver.resolve(self.dns.build_dns_query("flags.example.com", rd=True, txid=0x3001))
            self.assertNotEqual(struct.unpack("!HH", r_rd1[:4])[1] & 0x0100, 0)

            r_rd0 = resolver.resolve(self.dns.build_dns_query("flags.example.com", rd=False, txid=0x3002))
            self.assertEqual(struct.unpack("!HH", r_rd0[:4])[1] & 0x0100, 0, "RD=0 response must not inherit RD=1 from cache")

            resolver.resolve(self.dns.build_dns_query("flags.example.com", rd=True, cd=True, txid=0x3003))
            resolver.resolve(self.dns.build_dns_query("flags.example.com", rd=True, do=True, txid=0x3004))

        self.assertEqual(flag_calls, [(1, 0, 0), (0, 0, 0), (1, 1, 0), (1, 0, 1)])

    def test_p1_05_rejects_non_dns_content_type_and_mismatched_question_and_honors_budget(self):
        # 1. HTTP 200 text/plain ("backend offline") rejected, NOT cached, fails over to backup
        resolver = self.dns.ProxyAwareDoHResolver(
            proxy_url="http://127.0.0.1:18080",
            doh_urls=["https://1.1.1.1/dns-query", "https://8.8.8.8/dns-query"],
        )
        q = self.dns.build_dns_query("good.example.com", txid=0x4444)
        wire_zero = b"\x00\x00" + q[2:]
        good_resp = build_a_response(wire_zero, "203.0.113.55", ttl=45)

        fake_resp_bad_ct = Mock()
        fake_resp_bad_ct.status = 200
        fake_resp_bad_ct.read.return_value = b"backend offline"
        fake_resp_bad_ct.getheader.return_value = "text/plain; charset=utf-8"

        fake_resp_good = Mock()
        fake_resp_good.status = 200
        fake_resp_good.read.return_value = good_resp
        fake_resp_good.getheader.return_value = "application/dns-message"

        with patch("http.client.HTTPSConnection") as mock_https:
            mock_https.return_value.getresponse.side_effect = [fake_resp_bad_ct, fake_resp_good]
            out = resolver.resolve(q)
        self.assertEqual(struct.unpack("!H", out[:2])[0], 0x4444)
        self.assertEqual(mock_https.return_value.getresponse.call_count, 2)
        self.assertEqual(len(resolver.cache), 1)

        # 2. HTTP 200 application/dns-message with mismatched Question domain rejected & fails over
        resolver2 = self.dns.ProxyAwareDoHResolver(
            proxy_url="http://127.0.0.1:18080",
            doh_urls=["https://1.1.1.1/dns-query", "https://8.8.8.8/dns-query"],
        )
        wrong_domain_resp = build_a_response(wire_zero, "198.51.100.99", ttl=60, qname_override="evil.example.com")
        valid_bad, _ = self.dns.validate_doh_response(wire_zero, wrong_domain_resp)
        self.assertFalse(valid_bad)

        fake_wrong = Mock()
        fake_wrong.status = 200
        fake_wrong.read.return_value = wrong_domain_resp
        fake_wrong.getheader.return_value = "application/dns-message"

        with patch("http.client.HTTPSConnection") as mock_https2:
            mock_https2.return_value.getresponse.side_effect = [fake_wrong, fake_resp_good]
            out2 = resolver2.resolve(q)
        self.assertEqual(struct.unpack("!HH", out2[:4])[1] & 0x0F, 0)
        self.assertEqual(mock_https2.return_value.getresponse.call_count, 2)

        # 3. Overall total_budget prevents accumulating timeouts across all upstreams
        now = {"t": 10.0}
        seen_timeouts = []
        resolver3 = self.dns.ProxyAwareDoHResolver(
            proxy_url="http://127.0.0.1:18080",
            doh_urls=["https://1.1.1.1/dns-query", "https://8.8.8.8/dns-query", "https://9.9.9.9/dns-query"],
            timeout=2.5,
            total_budget=4.0,
            clock_fn=lambda: now["t"],
        )

        def _slow_upstream(url, wire_q, timeout=None):
            seen_timeouts.append(round(timeout, 2))
            now["t"] += timeout
            return None

        with patch.object(resolver3, "_query_doh_single", side_effect=_slow_upstream):
            resp_fail = resolver3.resolve(self.dns.build_dns_query("slow.example.com", txid=0x5555))
        self.assertEqual(struct.unpack("!HH", resp_fail[:4])[1] & 0x0F, 2)  # SERVFAIL
        # 1st hop gets 2.5s, 2nd hop gets remaining 1.5s, 3rd hop skipped (budget exhausted)
        self.assertEqual(seen_timeouts, [2.5, 1.5])

    def test_p1_02_dns_loopback_probe_succeeds_locally_without_external_network(self):
        resolver = self.dns.ProxyAwareDoHResolver(
            proxy_url="http://127.0.0.1:1",
            doh_urls=["https://1.1.1.1/dns-query"],
            docker_dns=("127.0.0.1", 1),
        )
        srv = self.dns.LocalDoHDNSServer("127.0.0.1", 0, resolver, max_workers=4, max_queue=8)
        port = srv.start()
        try:
            self.assertTrue(self.sup.dns_loopback_probe("127.0.0.1", port, timeout=1.0))
        finally:
            srv.stop()
        # After stopping, probe returns False
        self.assertFalse(self.sup.dns_loopback_probe("127.0.0.1", port, timeout=0.2))

    def test_p2_07_internal_domain_classification_matches_no_proxy(self):
        no_proxy_val = "127.0.0.1,localhost,::1,mihomo,.internal,.local"
        with patch.dict(os.environ, {"NO_PROXY": no_proxy_val, "no_proxy": no_proxy_val}, clear=False):
            # Unauthorized suffixes previously misclassified by DNS must now align (False == False)
            for name in ("a.lan", "a.localdomain", "a.home.arpa", "a.docker", "api.anthropic.com"):
                self.assertFalse(self.dns.is_internal_domain(name), msg="Should not be internal: " + name)
                self.assertFalse(urllib.request.proxy_bypass_environment(name), msg="Should not bypass proxy: " + name)
            # Authorized internal names align (True == True)
            for name in ("localhost", "mihomo", "svc.internal", "app.local"):
                self.assertTrue(self.dns.is_internal_domain(name), msg="Should be internal: " + name)
                self.assertTrue(urllib.request.proxy_bypass_environment(name), msg="Should bypass proxy: " + name)

    def test_p2_01_dedicated_proxy_log_dir_rotation_retains_backups(self):
        proxy_dir = self.tmp / "orca-proxy"
        proxy_dir.mkdir(mode=0o700)
        log_file = proxy_dir / "local-doh-dns.log"
        logger, handler = self.dns.build_logger(str(log_file), max_bytes=1024, backups=2, verbose=True)
        try:
            for i in range(120):
                logger.info("v28-rotation-entry-%04d %s", i, "z" * 40)
            handler.flush()
        finally:
            logger.removeHandler(handler)
            handler.close()

        self.assertTrue((proxy_dir / "local-doh-dns.log.1").is_file())
        self.assertTrue((proxy_dir / "local-doh-dns.log.2").is_file())
        self.assertFalse((proxy_dir / "local-doh-dns.log.3").exists())
        self.assertEqual(stat.S_IMODE(proxy_dir.stat().st_mode), 0o700)
        for p in (log_file, proxy_dir / "local-doh-dns.log.1", proxy_dir / "local-doh-dns.log.2"):
            self.assertEqual(stat.S_IMODE(p.stat().st_mode), 0o600)


class TestV28ContractsAndHardening(unittest.TestCase):
    def setUp(self):
        self.tmp = pathlib.Path(tempfile.mkdtemp(prefix="v28-contract-"))

    def tearDown(self):
        import shutil
        shutil.rmtree(str(self.tmp), ignore_errors=True)

    def test_p0_01_and_p2_05_privileged_startup_chain_and_claude_permissions(self):
        ep = (ROOT / "server" / "entrypoint.sh").read_text(encoding="utf-8")
        sup_src = SUP_PATH.read_text(encoding="utf-8")
        df = (ROOT / "server" / "Dockerfile").read_text(encoding="utf-8")

        # 1. Privileged PATH strictly system-only; /home/coder/.local/bin never exported before drop
        self.assertIn('export PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"', ep)
        for line in ep.splitlines():
            s = line.strip()
            if s.startswith("#"):
                continue
            if s.startswith("export PATH=") and "/home/coder/.local/bin" in s:
                self.fail("entrypoint.sh must never export /home/coder/.local/bin in root PATH: " + s)

        # 2. Privileged supervisor invocation uses /usr/bin/python3 -I and keeps Docker --bind 0.0.0.0
        self.assertIn("/usr/bin/python3 -I /usr/local/bin/orca-supervisor.py", ep)
        self.assertIn("--bind 0.0.0.0", ep)
        self.assertIn("/usr/bin/setpriv --reuid=coder --regid=coder --init-groups", ep)
        self.assertIn('/usr/bin/env PATH="/usr/local/bin:/home/coder/.local/bin:/usr/sbin:/usr/bin:/sbin:/bin"', ep)

        # 3. orca-supervisor.py never scans $PATH for setpriv and invokes DNS stub with -I
        self.assertNotIn("shutil.which", sup_src)
        self.assertIn('DEFAULT_SETPRIV_BIN = "/usr/bin/setpriv"', sup_src)
        self.assertIn('DEFAULT_PYTHON_BIN = "/usr/bin/python3"', sup_src)
        self.assertIn('DEFAULT_DNS_LOG = "/var/log/orca-proxy/local-doh-dns.log"', sup_src)
        self.assertIn('DEFAULT_DNS_STATUS_FILE = "/run/orca-dns/status.json"', sup_src)

        sup_mod = load_module("orca_supervisor_v28_env", SUP_PATH)
        sidecar_env = sup_mod.build_sidecar_env(
            base_env={"PATH": "/home/coder/.local/bin:/usr/bin", "TZ": "UTC"},
            include_dns_vars=False,
        )
        self.assertNotIn("/home/coder/.local/bin", sidecar_env["PATH"])

        # 4. P2-01 dedicated _proxy 0700 log dir and /run/orca-dns/status.json
        self.assertIn("install -d -m 700 -o _proxy -g _proxy /etc/gost /run/orca-proxy /var/log/orca-proxy", ep)
        self.assertIn("output: /var/log/orca-proxy/gost-proxy.log", ep)
        self.assertIn("/var/log/orca-proxy/local-doh-dns.log", ep)
        self.assertIn("install -d -m 755 -o _proxy -g _proxy /run/orca-dns", ep)
        self.assertIn('ORCA_DNS_STATUS_FILE="${ORCA_DNS_STATUS_FILE:-/run/orca-dns/status.json}"', ep)

        # 5. P2-05 /opt/claude-code root:root 0755 in both Dockerfile and entrypoint.sh
        self.assertIn("chown -R root:root /opt/claude-code", df)
        self.assertIn("chmod 755 /opt/claude-code /opt/claude-code/claude", df)
        self.assertIn("chown -R root:root /opt/claude-code", ep)

    def test_p2_02_core_dump_hardening_helper(self):
        sup_mod = load_module("orca_supervisor_v28_core", SUP_PATH)
        with patch.dict(os.environ, {"ORCA_ALLOW_CORE_DUMP": "1"}, clear=False):
            self.assertFalse(sup_mod.harden_core_dumps(disable_dumpable=False))
        # Calling in child process confirms RLIMIT_CORE becomes (0, 0)
        code = (
            "import importlib.util, resource; "
            "spec = importlib.util.spec_from_file_location('s', {!r}); "
            "m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m); "
            "m.harden_core_dumps(disable_dumpable=False); "
            "print(resource.getrlimit(resource.RLIMIT_CORE))"
        ).format(str(SUP_PATH))
        p = subprocess.run([sys.executable, "-c", code], capture_output=True, text=True, timeout=5)
        self.assertEqual(p.returncode, 0, msg=p.stderr)
        self.assertEqual(p.stdout.strip(), "(0, 0)")

    def test_p2_03_and_p2_08_dockerfile_tzdata_legacy_and_dev_toolchain(self):
        df = (ROOT / "server" / "Dockerfile").read_text(encoding="utf-8")
        for pkg in (
            "tzdata-legacy",
            "python3-dev",
            "libssl-dev",
            "zlib1g-dev",
            "libsqlite3-dev",
            "libffi-dev",
            "libbz2-dev",
            "liblzma-dev",
            "cmake",
            "ninja-build",
            "pkg-config",
            "lsof",
            "strace",
            "file",
            "zip",
            "tree",
            "rsync",
            "git-lfs",
            "zstd",
        ):
            self.assertIn(pkg, df, msg="Missing package in server/Dockerfile: " + pkg)

    def test_p2_06_orca_env_idempotent_path_and_root_exclusion(self):
        ep = (ROOT / "server" / "entrypoint.sh").read_text(encoding="utf-8")
        m = ep.split("cat > /etc/profile.d/orca-env.sh <<'ENV_EOF'\n", 1)[1].split("\nENV_EOF\n", 1)[0]
        env_script = self.tmp / "orca-env.sh"
        env_script.write_text(m + "\n", encoding="utf-8")

        # Sourcing twice as non-root adds /home/coder/.local/bin exactly once and sets ORCA_USER_DATA_PATH
        p = subprocess.run(
            [
                "bash",
                "-c",
                'export PATH="/usr/local/bin:/usr/bin:/bin"; '
                '. "$1"; . "$1"; '
                'printf "%s\\n%s\\n%s\\n" "$ORCA_USER_DATA_PATH" "$NODE_USE_ENV_PROXY" "$PATH"',
                "_",
                str(env_script),
            ],
            capture_output=True,
            text=True,
            timeout=5,
        )
        self.assertEqual(p.returncode, 0, msg=p.stderr)
        lines = p.stdout.splitlines()
        self.assertEqual(lines[0], "/home/coder/.orca-data")
        self.assertEqual(lines[1], "1")
        path_parts = lines[2].split(":")
        self.assertEqual(path_parts.count("/home/coder/.local/bin"), 1)
        self.assertIn('if [ "$(id -u)" -ne 0 ]; then', m)

    def test_v28_version_and_docs(self):
        env = dict(os.environ)
        env["ORCA_CLAUDE_CONFIG"] = str(self.tmp / "missing.env")
        env["ORCA_FLEET_HOST"] = ""
        p = subprocess.run(
            ["bash", str(ROOT / "client" / "orca-claude.sh"), "capabilities", "--json"],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            env=env,
            timeout=5,
        )
        self.assertEqual(p.returncode, 0, msg=p.stderr)
        self.assertEqual(json.loads(p.stdout)["version"], "2.9.0")

        ps = (ROOT / "client" / "windows" / "orca-claude.ps1").read_text(encoding="utf-8")
        self.assertIn('"2.9.0"', ps)

        arch = (ROOT / "docs" / "ARCHITECTURE.md").read_text(encoding="utf-8")
        ab = (ROOT / "docs" / "ANTI-BAN.md").read_text(encoding="utf-8")
        readme = (ROOT / "README.md").read_text(encoding="utf-8")
        agent_md = (ROOT / "AGENT_INSTALL.md").read_text(encoding="utf-8")
        for doc_name, txt in (("ARCHITECTURE.md", arch), ("ANTI-BAN.md", ab)):
            for needle in ("/var/log/orca-proxy", "/run/orca-dns/status.json", "Apport", "tzdata-legacy", "v2.8"):
                self.assertIn(needle, txt, msg="Missing '{}' in docs/{}".format(needle, doc_name))
        self.assertIn("v2.8", readme)
        self.assertIn("2.9.0", agent_md)


if __name__ == "__main__":
    unittest.main()
