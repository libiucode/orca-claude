#!/usr/bin/env python3
"""Offline unit tests for orca-claude v2.8.2 final sign-off (Round 5 closure):
  1. P1-01 tail:
     - _ensure_owned_dir_nofollow walks from `/` with O_DIRECTORY|O_NOFOLLOW and only calls
       os.mkdir(..., dir_fd=cur_fd) after validating parents; intermediate symlink with missing
       child returns False with ZERO directories created inside symlink target.
     - Supervisor main() checks _ensure_owned_dir_nofollow return value and refuses startup
       (non-zero exit, never enters OrcaSupervisor.run()) when directory validation fails.
     - _OwnedRotatingFileHandler pins parent dirfd with O_DIRECTORY|O_NOFOLLOW on both _open()
       and doRollover() (rejects parent symlinks, leaf symlinks, non-regular backups).
     - server/entrypoint.sh no longer root-touches/chowns/chmods status.json and guards
       privileged config/log/runtime paths with dirfd + O_NOFOLLOW helpers.
  2. P1-03 tail:
     - _DeadlineSocketWrapper + _DeadlineHTTPSConnection enforce fixed absolute deadlines
       across EVERY underlying blocking operation: Round 5 Appendix 1 (4 virtual-clock cases +
       real monotonic-clock cross-check), CONNECT response headers (4x1.7s), TCP+CONNECT+TLS
       (3x2.2s and 1.0+1.0+2.2s), POST header+body send (1.7+1.7s), and chunked length+body
       (3x1.7s) — all strictly <= 2.5s (single hop) / <= 6.0s (total budget) with cache == 0.
  3. P2-B:
     - _pre_dns() removes stale status.json via dirfd+O_NOFOLLOW regular-file unlink before
       DNS restart so worker #1/#4/#16 startup failures never leave a stale 'ok' on disk.
     - publish_initial_health() only publishes 'ok' when ('starting', seq==0) under unified
       _pref_lock -> _status_lock; never overwrites an earlier live failure or update.
  4. P2-E:
     - dns_loopback_probe() validates complete Question + first Answer RR (TYPE=A, CLASS=IN,
       RDLENGTH=4, RDATA=127.0.0.1); rejects 27B Question-only with ANCOUNT=1, 42B truncated
       Answer (missing 1 byte), wrong IP, and wrong TYPE/CLASS; accepts valid 43B response.
"""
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
EP_PATH = ROOT / "server" / "entrypoint.sh"


def load_module(name, path):
    spec = importlib.util.spec_from_file_location(name, str(path))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


class TestV282P101PrivilegedPaths(unittest.TestCase):
    def setUp(self):
        self.sup = load_module("orca_supervisor_v282_p101", SUP_PATH)
        self.tmp = pathlib.Path(os.path.realpath(tempfile.mkdtemp(prefix="v282-p101-")))

    def tearDown(self):
        shutil.rmtree(str(self.tmp), ignore_errors=True)

    def test_ensure_owned_dir_nofollow_never_creates_inside_symlink_target(self):
        real_target = self.tmp / "real_target"
        real_target.mkdir(mode=0o755)
        before_entries = sorted(p.name for p in real_target.iterdir())
        before_mode = stat.S_IMODE(real_target.stat().st_mode)

        sym_dir = self.tmp / "sym_mid"
        sym_dir.symlink_to(real_target)

        # Intermediate symlink with NON-EXISTENT child: must return False AND create NOTHING in target
        self.assertFalse(self.sup._ensure_owned_dir_nofollow(str(sym_dir / "missing_child" / "deep"), 0o700))
        self.assertEqual(sorted(p.name for p in real_target.iterdir()), before_entries)
        self.assertEqual(stat.S_IMODE(real_target.stat().st_mode), before_mode)

        # Leaf symlink: must return False and leave target mode unchanged
        self.assertFalse(self.sup._ensure_owned_dir_nofollow(str(sym_dir), 0o700))
        self.assertEqual(stat.S_IMODE(real_target.stat().st_mode), before_mode)

        # Relative paths, '.', '..', empty path -> rejected
        for bad in ("", "relative/dir", str(self.tmp) + "/a/../b", str(self.tmp) + "/./c", "/"):
            self.assertFalse(self.sup._ensure_owned_dir_nofollow(bad, 0o700), msg="Should reject: " + repr(bad))

        # Clean nested directory creation -> succeeds with exact mode
        clean = self.tmp / "nested_ok" / "leaf"
        self.assertTrue(self.sup._ensure_owned_dir_nofollow(str(clean), 0o750))
        self.assertTrue(clean.is_dir())
        self.assertEqual(stat.S_IMODE(clean.stat().st_mode), 0o750)

    def test_supervisor_main_aborts_when_ensure_owned_dir_fails(self):
        real_dir = self.tmp / "real_s"
        real_dir.mkdir(mode=0o755)
        sym_dir = self.tmp / "sym_s"
        sym_dir.symlink_to(real_dir)

        base_args = [
            "--no-priv-drop",
            "--log-file", str(self.tmp / "sup.log"),
            "--daemon-log", str(self.tmp / "missing-daemon.log"),
            "--enable-dns",
            "--dns-script", str(DNS_PATH),
            "--dns-log", str(self.tmp / "dns_logs" / "local-doh-dns.log"),
            "--dns-ready-file", str(self.tmp / "dns_ready" / "dns.ready"),
            "--dns-status-file", str(sym_dir / "nested" / "status.json"),
            "--resolv-conf", str(self.tmp / "resolv.conf"),
            "--docker-resolv", str(self.tmp / "resolv.conf.docker"),
            "--", "/usr/bin/true",
        ]
        with patch.object(self.sup.OrcaSupervisor, "run", side_effect=AssertionError("must not run")) as mock_run:
            rc = self.sup.main(base_args)
        self.assertNotEqual(rc, 0)
        self.assertEqual(mock_run.call_count, 0)
        self.assertFalse((real_dir / "nested").exists(), "Must not create nested dir inside symlink target")

        # Forced False from _ensure_owned_dir_nofollow must also abort before OrcaSupervisor.run()
        clean_args = [
            "--no-priv-drop",
            "--log-file", str(self.tmp / "sup2.log"),
            "--daemon-log", str(self.tmp / "missing-daemon.log"),
            "--enable-dns",
            "--dns-script", str(DNS_PATH),
            "--dns-log", str(self.tmp / "dns_logs2" / "local-doh-dns.log"),
            "--dns-ready-file", str(self.tmp / "dns_ready2" / "dns.ready"),
            "--dns-status-file", str(self.tmp / "dns_status2" / "status.json"),
            "--resolv-conf", str(self.tmp / "resolv.conf"),
            "--docker-resolv", str(self.tmp / "resolv.conf.docker"),
            "--", "/usr/bin/true",
        ]
        with patch.object(self.sup, "_ensure_owned_dir_nofollow", return_value=False), patch.object(
            self.sup.OrcaSupervisor, "run", side_effect=AssertionError("must not run")
        ) as mock_run2:
            rc2 = self.sup.main(clean_args)
        self.assertNotEqual(rc2, 0)
        self.assertEqual(mock_run2.call_count, 0)

    def test_owned_rotating_file_handler_rejects_parent_symlink_and_rolls_over_via_dirfd(self):
        real_parent = self.tmp / "real_log_dir"
        real_parent.mkdir(mode=0o700)
        sym_parent = self.tmp / "sym_log_dir"
        sym_parent.symlink_to(real_parent)

        # Parent symlink rejected on open, zero files created in real_parent
        with self.assertRaises(OSError):
            self.sup._OwnedRotatingFileHandler(str(sym_parent / "sup.log"), maxBytes=1024, backupCount=2)
        self.assertEqual(list(real_parent.iterdir()), [])

        # Path traversal rejected
        with self.assertRaises(OSError):
            self.sup._OwnedRotatingFileHandler(str(real_parent / ".." / "escape.log"), maxBytes=1024, backupCount=2)

        # Clean open + rollover rotates .1/.2 strictly with 0600 mode
        log_file = real_parent / "app.log"
        h = self.sup._OwnedRotatingFileHandler(str(log_file), maxBytes=1024, backupCount=2)
        try:
            for i in range(4):
                h.stream.write(("line-%d-" % i + "X" * 1100) + "\n")
                h.stream.flush()
                h.doRollover()
        finally:
            h.close()

        for p in (log_file, pathlib.Path(str(log_file) + ".1"), pathlib.Path(str(log_file) + ".2")):
            self.assertTrue(p.is_file())
            self.assertEqual(stat.S_IMODE(p.stat().st_mode), 0o600)

        # Rollover refuses if a backup target was replaced with a symlink
        victim = self.tmp / "victim.txt"
        victim.write_text("INTACT\n", encoding="utf-8")
        bak1 = pathlib.Path(str(log_file) + ".1")
        bak1.unlink()
        bak1.symlink_to(victim)
        h2 = self.sup._OwnedRotatingFileHandler(str(log_file), maxBytes=1024, backupCount=2)
        try:
            with self.assertRaises(OSError):
                h2.doRollover()
        finally:
            h2.close()
        self.assertEqual(victim.read_text(encoding="utf-8"), "INTACT\n")

    def test_entrypoint_no_root_status_json_touch_and_nofollow_guards(self):
        ep = EP_PATH.read_text(encoding="utf-8")
        # Root must NEVER pre-touch/chown/chmod ORCA_DNS_STATUS_FILE
        self.assertNotIn('touch "${ORCA_DNS_STATUS_FILE}"', ep)
        self.assertNotIn('chown _proxy:_proxy "${ORCA_DNS_STATUS_FILE}"', ep)
        self.assertNotIn('chmod 644 "${ORCA_DNS_STATUS_FILE}"', ep)
        # Privileged path helpers present for gost/proxy/dns dirs & files
        self.assertIn("_assert_safe_path_nofollow", ep)
        self.assertIn("_ensure_safe_file_nofollow", ep)
        self.assertNotIn('>"${GOST_CFG}"', ep)
        self.assertNotIn('touch "${_plog}"', ep)


class TestV282P103DoHDeadlineHardConstraint(unittest.TestCase):
    def setUp(self):
        self.dns = load_module("local_doh_dns_v282_p103", DNS_PATH)

    def _build_http_parts(self):
        q = self.dns.build_dns_query("example.org")
        a = self.dns.build_localhost_a_response(bytes(2) + q[2:], len(q))
        h = (
            b"HTTP/1.1 200 OK\r\n"
            b"Content-Type: application/dns-message\r\n"
            b"Content-Length: %d\r\n\r\n"
        ) % len(a)
        fail = a[:3] + b"\x82" + a[4:]
        return q, a, h, fail

    def test_round5_appendix1_exact_four_cases_virtual_clock(self):
        q, a, h, fail = self._build_http_parts()

        def four(s):
            return [(1.7, s[i * len(s) // 4 : (i + 1) * len(s) // 4]) for i in range(4)]

        prev = [[(0, h), (2.2, fail)]] * 2
        tests = [
            ([[(0, h)] + four(a)], 2.5),
            ([four(h) + [(0, a)]], 2.5),
            (prev + [[(0, h), (2.2, a)]], 6.0),
            (prev + [[(1.1, h[:9]), (1.1, h[9:]), (0, a)]], 6.0),
        ]

        t = [0.0]
        plans_holder = [None]

        class Stream:
            def __init__(self):
                self.parts = iter(next(plans_holder[0]))
                self.limit = 10.0

            def settimeout(self, v):
                self.limit = v

            def sendall(self, data):
                pass

            def close(self):
                pass

            def _decref_socketios(self):
                pass

            def makefile(self, *args):
                return io.BufferedReader(socket.SocketIO(self, "r"))

            def recv_into(self, buf):
                dt, b = next(self.parts, (0, b""))
                t[0] += min(dt, self.limit)
                if dt > self.limit:
                    raise TimeoutError
                buf[: len(b)] = b
                return len(b)

        with patch.object(
            http.client.HTTPSConnection, "connect", lambda c: setattr(c, "sock", Stream())
        ), patch.object(socket, "create_connection", side_effect=AssertionError):
            for case, max_expected in tests:
                t[0] = 0.0
                plans_holder[0] = iter(case)
                r = self.dns.ProxyAwareDoHResolver(
                    doh_urls=self.dns.DEFAULT_DOH_URLS[: len(case)],
                    clock_fn=lambda: t[0],
                )
                p = r.resolve(q)
                elapsed = round(t[0], 3)
                rcode = p[3] & 15
                self.assertLessEqual(elapsed, max_expected, msg="Exceeded deadline: %s > %s" % (elapsed, max_expected))
                self.assertEqual(rcode, 2)
                self.assertEqual(len(r.cache), 0)

    def test_round5_appendix1_real_monotonic_clock_crosscheck(self):
        """Real monotonic clock verification (scaled budgets so offline test completes in ~1.5s)."""
        q, a, h, fail = self._build_http_parts()

        def four_scaled(s):
            return [(0.17, s[i * len(s) // 4 : (i + 1) * len(s) // 4]) for i in range(4)]

        prev = [[(0.0, h), (0.22, fail)]] * 2
        tests = [
            ([[(0.0, h)] + four_scaled(a)], 0.25, 0.36),
            ([four_scaled(h) + [(0.0, a)]], 0.25, 0.36),
            (prev + [[(0.0, h), (0.22, a)]], 0.60, 0.75),
            (prev + [[(0.11, h[:9]), (0.11, h[9:]), (0.0, a)]], 0.60, 0.75),
        ]

        plans_holder = [None]

        class RealSleepStream:
            def __init__(self):
                self.parts = iter(next(plans_holder[0]))
                self.limit = 1.0

            def settimeout(self, v):
                self.limit = float(v)

            def sendall(self, data):
                pass

            def close(self):
                pass

            def _decref_socketios(self):
                pass

            def recv_into(self, buf):
                dt, b = next(self.parts, (0.0, b""))
                wait = min(dt, max(0.0, self.limit))
                if wait > 0:
                    time.sleep(wait)
                if dt > self.limit:
                    raise TimeoutError("real clock timeout")
                buf[: len(b)] = b
                return len(b)

        with patch.object(
            http.client.HTTPSConnection, "connect", lambda c: setattr(c, "sock", RealSleepStream())
        ), patch.object(socket, "create_connection", side_effect=AssertionError):
            for case, _nominal, upper_bound in tests:
                plans_holder[0] = iter(case)
                r = self.dns.ProxyAwareDoHResolver(
                    doh_urls=self.dns.DEFAULT_DOH_URLS[: len(case)],
                    timeout=0.25,
                    total_budget=0.60,
                    clock_fn=time.monotonic,
                )
                t0 = time.monotonic()
                p = r.resolve(q)
                elapsed = time.monotonic() - t0
                self.assertLessEqual(elapsed, upper_bound, msg="Real-clock elapsed=%.3fs > %.3fs" % (elapsed, upper_bound))
                self.assertEqual(p[3] & 15, 2)
                self.assertEqual(len(r.cache), 0)

    def test_connect_headers_tcp_tunnel_tls_post_send_and_chunked_deadlines(self):
        q, a, h, _fail = self._build_http_parts()

        # 1. CONNECT response headers: 4 x 1.7s -> must cut at <= 2.5s
        t = [0.0]
        connect_hdr = b"HTTP/1.1 200 Connection Established\r\nProxy-Agent: test\r\n\r\n"
        connect_parts = [(1.7, connect_hdr[i * len(connect_hdr) // 4 : (i + 1) * len(connect_hdr) // 4]) for i in range(4)]

        class VirtualRawSocket:
            def __init__(self, recv_plan=None, send_delays=None):
                self.recv_plan = iter(recv_plan or [])
                self.send_delays = iter(send_delays or [])
                self.limit = 10.0
                self.closed = False

            def settimeout(self, v):
                self.limit = float(v)

            def gettimeout(self):
                return self.limit

            def setsockopt(self, *args):
                pass

            def sendall(self, data):
                dt = next(self.send_delays, 0.0)
                t[0] += min(dt, self.limit)
                if dt > self.limit:
                    raise TimeoutError("send timeout")

            def recv_into(self, buf):
                dt, b = next(self.recv_plan, (0.0, b""))
                t[0] += min(dt, self.limit)
                if dt > self.limit:
                    raise TimeoutError("recv timeout")
                buf[: len(b)] = b
                return len(b)

            def close(self):
                self.closed = True

            def _decref_socketios(self):
                pass

        r1 = self.dns.ProxyAwareDoHResolver(
            doh_urls=[self.dns.DEFAULT_DOH_URLS[0]],
            timeout=2.5,
            total_budget=6.0,
            clock_fn=lambda: t[0],
        )
        with patch.object(socket, "create_connection", return_value=VirtualRawSocket(recv_plan=connect_parts)), patch.object(
            r1.ssl_ctx, "wrap_socket", side_effect=AssertionError("TLS should not run after CONNECT timeout")
        ):
            p1 = r1.resolve(q)
        self.assertLessEqual(round(t[0], 3), 2.5)
        self.assertEqual(p1[3] & 15, 2)
        self.assertEqual(len(r1.cache), 0)

        # 2. TCP connect (2.2s) + CONNECT tunnel (2.2s) + TLS (2.2s) = 6.6s -> must cut at <= 2.5s
        t[0] = 0.0
        r2 = self.dns.ProxyAwareDoHResolver(
            doh_urls=[self.dns.DEFAULT_DOH_URLS[0]],
            timeout=2.5,
            total_budget=6.0,
            clock_fn=lambda: t[0],
        )

        def _slow_tcp_connect(addr, timeout=None, source_address=None):
            t[0] += min(2.2, float(timeout))
            if 2.2 > float(timeout):
                raise TimeoutError("tcp timeout")
            return VirtualRawSocket(recv_plan=[(2.2, connect_hdr)])

        with patch.object(socket, "create_connection", side_effect=_slow_tcp_connect), patch.object(
            r2.ssl_ctx, "wrap_socket", side_effect=AssertionError("TLS must not start when budget exhausted")
        ):
            p2 = r2.resolve(q)
        self.assertLessEqual(round(t[0], 3), 2.5)
        self.assertEqual(p2[3] & 15, 2)
        self.assertEqual(len(r2.cache), 0)

        # 2b. TCP (1.0s) + CONNECT (1.0s) + TLS (2.2s) -> TLS sees remaining 0.5s and cuts at 2.5s
        t[0] = 0.0
        r2b = self.dns.ProxyAwareDoHResolver(
            doh_urls=[self.dns.DEFAULT_DOH_URLS[0]],
            timeout=2.5,
            total_budget=6.0,
            clock_fn=lambda: t[0],
        )
        seen_tls_timeout = []

        def _mid_tcp_connect(addr, timeout=None, source_address=None):
            t[0] += 1.0
            return VirtualRawSocket(recv_plan=[(1.0, connect_hdr)])

        def _slow_tls_wrap(raw_sock, server_hostname=None):
            lim = raw_sock.gettimeout()
            seen_tls_timeout.append(round(lim, 3))
            t[0] += min(2.2, lim)
            if 2.2 > lim:
                raise TimeoutError("tls timeout")
            return raw_sock

        with patch.object(socket, "create_connection", side_effect=_mid_tcp_connect), patch.object(
            r2b.ssl_ctx, "wrap_socket", side_effect=_slow_tls_wrap
        ):
            p2b = r2b.resolve(q)
        self.assertEqual(seen_tls_timeout, [0.5])
        self.assertLessEqual(round(t[0], 3), 2.5)
        self.assertEqual(p2b[3] & 15, 2)
        self.assertEqual(len(r2b.cache), 0)

        # 3. POST request headers + body send (1.7s + 1.7s = 3.4s) -> must cut at <= 2.5s
        t[0] = 0.0
        r3 = self.dns.ProxyAwareDoHResolver(
            doh_urls=[self.dns.DEFAULT_DOH_URLS[0]],
            timeout=2.5,
            total_budget=6.0,
            clock_fn=lambda: t[0],
        )
        post_sock = VirtualRawSocket(recv_plan=[(0.0, h), (0.0, a)], send_delays=[1.7, 1.7])
        with patch.object(http.client.HTTPSConnection, "connect", lambda c: setattr(c, "sock", post_sock)):
            p3 = r3.resolve(q)
        self.assertLessEqual(round(t[0], 3), 2.5)
        self.assertEqual(p3[3] & 15, 2)
        self.assertEqual(len(r3.cache), 0)

        # 4. Chunked response length line + body (3 x 1.7s = 5.1s) -> must cut at <= 2.5s
        t[0] = 0.0
        chunk_hdr = b"HTTP/1.1 200 OK\r\nContent-Type: application/dns-message\r\nTransfer-Encoding: chunked\r\n\r\n"
        half = len(a) // 2
        c1 = ("%x\r\n" % half).encode("ascii") + a[:half] + b"\r\n"
        c2 = ("%x\r\n" % (len(a) - half)).encode("ascii") + a[half:] + b"\r\n"
        c_end = b"0\r\n\r\n"
        chunk_sock = VirtualRawSocket(recv_plan=[(0.0, chunk_hdr), (1.7, c1), (1.7, c2), (1.7, c_end)])
        r4 = self.dns.ProxyAwareDoHResolver(
            doh_urls=[self.dns.DEFAULT_DOH_URLS[0]],
            timeout=2.5,
            total_budget=6.0,
            clock_fn=lambda: t[0],
        )
        with patch.object(http.client.HTTPSConnection, "connect", lambda c: setattr(c, "sock", chunk_sock)):
            p4 = r4.resolve(q)
        self.assertLessEqual(round(t[0], 3), 2.5)
        self.assertEqual(p4[3] & 15, 2)
        self.assertEqual(len(r4.cache), 0)

        # 5. Positive control: fast response succeeds and caches cleanly
        t[0] = 0.0
        ok_sock = VirtualRawSocket(recv_plan=[(0.1, h), (0.2, a)])
        r5 = self.dns.ProxyAwareDoHResolver(
            doh_urls=[self.dns.DEFAULT_DOH_URLS[0]],
            timeout=2.5,
            total_budget=6.0,
            clock_fn=lambda: t[0],
        )
        with patch.object(http.client.HTTPSConnection, "connect", lambda c: setattr(c, "sock", ok_sock)):
            p5 = r5.resolve(q)
        self.assertEqual(round(t[0], 3), 0.3)
        self.assertEqual(p5[3] & 15, 0)
        self.assertEqual(len(r5.cache), 1)


class TestV282P2BStatusLifecycleAndP2EDnsProbe(unittest.TestCase):
    def setUp(self):
        self.sup = load_module("orca_supervisor_v282_p2", SUP_PATH)
        self.dns = load_module("local_doh_dns_v282_p2", DNS_PATH)
        self.tmp = pathlib.Path(os.path.realpath(tempfile.mkdtemp(prefix="v282-p2-")))

    def tearDown(self):
        shutil.rmtree(str(self.tmp), ignore_errors=True)

    def test_p2b_pre_dns_clears_stale_ok_and_worker_failure_leaves_no_stale_ok(self):
        status_file = self.tmp / "dns_status" / "status.json"
        status_file.parent.mkdir(mode=0o755)
        ready_file = self.tmp / "dns_ready" / "dns.ready"
        ready_file.parent.mkdir(mode=0o700)

        # Pre-seed stale 'ok' status from previous run
        stale = {"status": "ok", "seq": 9, "preferred_upstream_index": 0, "consecutive_failures": 0, "updated_at_ms": 1}
        status_file.write_text(json.dumps(stale), encoding="utf-8")
        ready_file.write_text("ready\n", encoding="utf-8")

        # Capture the real ManagedSidecar built by supervisor.main() and invoke its pre_start hook
        captured = {}

        def _fake_run(sup_self):
            captured["sidecars"] = list(sup_self.sidecars)
            return 0

        argv = [
            "--no-priv-drop",
            "--log-file", str(self.tmp / "sup.log"),
            "--daemon-log", str(self.tmp / "missing-daemon.log"),
            "--enable-dns",
            "--dns-script", str(DNS_PATH),
            "--dns-log", str(self.tmp / "dns_logs" / "local-doh-dns.log"),
            "--dns-ready-file", str(ready_file),
            "--dns-status-file", str(status_file),
            "--resolv-conf", str(self.tmp / "resolv.conf"),
            "--docker-resolv", str(self.tmp / "resolv.conf.docker"),
            "--", "/usr/bin/true",
        ]
        with patch.object(self.sup.OrcaSupervisor, "run", _fake_run):
            rc = self.sup.main(argv)
        self.assertEqual(rc, 0)
        dns_sc = [sc for sc in captured["sidecars"] if sc.name == "local-doh-dns"][0]
        self.assertIsNotNone(dns_sc.pre_start)

        # Simulate worker startup failure at worker #1, #4, #16 after pre_start runs
        for fail_idx in (1, 4, 16):
            status_file.write_text(json.dumps(stale), encoding="utf-8")
            ready_file.write_text("ready\n", encoding="utf-8")
            dns_sc.pre_start()
            self.assertFalse(ready_file.exists())
            self.assertFalse(status_file.exists(), "Stale status.json must be cleared by _pre_dns()")

            resolver = self.dns.ProxyAwareDoHResolver(
                proxy_url="http://127.0.0.1:18080",
                doh_urls=["https://1.1.1.1/dns-query"],
                status_file=str(status_file),
            )
            srv = self.dns.LocalDoHDNSServer("127.0.0.1", 0, resolver, max_workers=16, max_queue=32)
            real_start = threading.Thread.start
            seen = {"n": 0}

            def _boom(t_self):
                if t_self.name.startswith("dns-w"):
                    seen["n"] += 1
                    if seen["n"] == fail_idx:
                        raise RuntimeError("injected worker #%d start failure" % fail_idx)
                return real_start(t_self)

            with patch.object(threading.Thread, "start", autospec=True, side_effect=_boom):
                with self.assertRaises(RuntimeError):
                    srv.start()

            self.assertEqual(resolver.get_health_status()["status"], "starting")
            self.assertFalse(status_file.exists(), "Disk must NOT retain stale 'ok' after worker #%d failure" % fail_idx)

        # Safety check: _unlink_regular_nofollow refuses to unlink symlinks
        victim = self.tmp / "victim.json"
        victim.write_text("keep", encoding="utf-8")
        sym_status = status_file.parent / "sym_status.json"
        sym_status.symlink_to(victim)
        self.assertFalse(self.sup._unlink_regular_nofollow(str(sym_status)))
        self.assertTrue(sym_status.is_symlink())
        self.assertTrue(victim.exists())

    def test_p2b_publish_initial_health_never_overwrites_earlier_failure(self):
        status_file = self.tmp / "race_status.json"
        resolver = self.dns.ProxyAwareDoHResolver(
            proxy_url="http://127.0.0.1:18080",
            doh_urls=["https://1.1.1.1/dns-query"],
            status_file=str(status_file),
        )
        # Simulate narrow startup window: a real query fails BEFORE publish_initial_health() runs
        with patch.object(resolver, "_query_doh_single", return_value=None):
            q = self.dns.build_dns_query("fail-first.example.org")
            resp = resolver.resolve(q)
        self.assertEqual(resp[3] & 15, 2)

        before_disk = json.loads(status_file.read_text(encoding="utf-8"))
        self.assertEqual(before_disk["seq"], 1)
        self.assertEqual(before_disk["status"], "dns_unavailable")
        self.assertEqual(before_disk["consecutive_failures"], 1)

        # Now late publish_initial_health() executes -> MUST NOT overwrite seq=1 dns_unavailable
        snap = resolver.publish_initial_health()
        after_disk = json.loads(status_file.read_text(encoding="utf-8"))
        self.assertEqual(snap["seq"], 1)
        self.assertEqual(snap["status"], "dns_unavailable")
        self.assertEqual(snap["consecutive_failures"], 1)
        self.assertEqual(after_disk, before_disk)

        # Normal startup control: untouched resolver publishes ok with seq=1
        status_ok = self.tmp / "clean_status.json"
        r_ok = self.dns.ProxyAwareDoHResolver(
            proxy_url="http://127.0.0.1:18080",
            doh_urls=["https://1.1.1.1/dns-query"],
            status_file=str(status_ok),
        )
        snap_ok = r_ok.publish_initial_health()
        self.assertEqual(snap_ok["seq"], 1)
        self.assertEqual(snap_ok["status"], "ok")
        self.assertEqual(json.loads(status_ok.read_text(encoding="utf-8"))["status"], "ok")

    def test_p2e_dns_loopback_probe_validates_complete_localhost_a_rr(self):
        def _build_valid(req):
            return self.dns.build_localhost_a_response(req, len(req), ttl=60)

        def _build_question_only_27b(req):
            txid = struct.unpack("!H", req[:2])[0]
            return struct.pack("!HHHHHH", txid, 0x8180, 1, 1, 0, 0) + req[12:]

        def _build_truncated_42b(req):
            return _build_valid(req)[:-1]

        def _build_wrong_ip(req):
            good = _build_valid(req)
            return good[:-4] + socket.inet_aton("127.0.0.2")

        def _build_wrong_type(req):
            txid = struct.unpack("!H", req[:2])[0]
            hdr = struct.pack("!HHHHHH", txid, 0x8180, 1, 1, 0, 0)
            ans = struct.pack("!HHHIH", 0xC00C, 28, 1, 60, 4) + socket.inet_aton("127.0.0.1")
            return hdr + req[12:] + ans

        cases = [
            ("valid_43b_localhost_127_0_0_1", _build_valid, 43, True),
            ("question_only_27b_ancount1", _build_question_only_27b, 27, False),
            ("truncated_answer_42b", _build_truncated_42b, 42, False),
            ("wrong_ip_127_0_0_2", _build_wrong_ip, 43, False),
            ("wrong_rtype_aaaa", _build_wrong_type, 43, False),
        ]

        for name, builder, expected_len, expected_ok in cases:
            srv = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
            srv.bind(("127.0.0.1", 0))
            port = srv.getsockname()[1]
            srv.settimeout(2.0)
            built_len = {}

            def _responder(s=srv, b=builder, bl=built_len):
                try:
                    req, addr = s.recvfrom(4096)
                    pkt = b(req)
                    bl["n"] = len(pkt)
                    s.sendto(pkt, addr)
                except OSError:
                    pass
                finally:
                    s.close()

            t = threading.Thread(target=_responder, daemon=True)
            t.start()
            got = self.sup.dns_loopback_probe("127.0.0.1", port, timeout=1.0)
            t.join(timeout=2.0)
            self.assertEqual(built_len.get("n"), expected_len, msg="Unexpected packet length for " + name)
            self.assertEqual(got, expected_ok, msg="dns_loopback_probe mismatch for " + name)


if __name__ == "__main__":
    unittest.main()
