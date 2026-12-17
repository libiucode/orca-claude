#!/usr/bin/env python3
"""Offline unit tests for server/bin/local-doh-dns.py (zero external network)."""
import concurrent.futures
import http.server
import importlib.util
import os
import pathlib
import shutil
import socket
import socketserver
import stat
import struct
import tempfile
import threading
import time
import unittest

ROOT = pathlib.Path(__file__).resolve().parent.parent
STUB_PATH = ROOT / "server" / "bin" / "local-doh-dns.py"


def load_stub():
    spec = importlib.util.spec_from_file_location("local_doh_dns_mod", str(STUB_PATH))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def build_a_response(query_packet, ip_str, ttl=120):
    """Construct a valid minimal DNS A-record response for a single-question query."""
    txid, req_flags, _qd = struct.unpack("!HHH", query_packet[:6])
    # Find end of question
    pos = 12
    while pos < len(query_packet) and query_packet[pos] != 0:
        pos += 1 + query_packet[pos]
    q_end = pos + 1 + 4
    rd = req_flags & 0x0100
    resp_flags = 0x8180 | rd
    hdr = struct.pack("!HHHHHH", txid, resp_flags, 1, 1, 0, 0)
    # Answer RR: pointer to offset 12 (0xC00C), TYPE=A(1), CLASS=IN(1), TTL, RDLENGTH=4, RDATA
    rdata = socket.inet_aton(ip_str)
    ans = struct.pack("!HHHIH", 0xC00C, 1, 1, ttl, 4) + rdata
    return hdr + query_packet[12:q_end] + ans


def extract_a_ips(resp_packet):
    """Extract IPv4 strings from A answer records of a DNS response."""
    if not resp_packet or len(resp_packet) < 12:
        return []
    _txid, _flags, qd, an, _ns, _ar = struct.unpack("!HHHHHH", resp_packet[:12])
    pos = 12
    for _ in range(qd):
        while pos < len(resp_packet) and resp_packet[pos] != 0:
            pos += 1 + resp_packet[pos]
        pos += 1 + 4
    ips = []
    for _ in range(an):
        if (resp_packet[pos] & 0xC0) == 0xC0:
            pos += 2
        else:
            while pos < len(resp_packet) and resp_packet[pos] != 0:
                pos += 1 + resp_packet[pos]
            pos += 1
        rtype, _rclass, _rttl, rdlen = struct.unpack("!HHIH", resp_packet[pos : pos + 10])
        pos += 10
        if rtype == 1 and rdlen == 4:
            ips.append(socket.inet_ntoa(resp_packet[pos : pos + 4]))
        pos += rdlen
    return ips


class TestLocalDoHDNS(unittest.TestCase):
    def setUp(self):
        self.mod = load_stub()
        self.tmp = pathlib.Path(tempfile.mkdtemp(prefix="doh-dns-test-"))
        self.doh_calls = []
        self.docker_calls = []
        self.doh_fail_first_url = False

        test_ref = self
        mod_ref = self.mod

        # 1. Mock local HTTP proxy serving RFC 8484 DoH POST requests
        class MockDoHProxyHandler(http.server.BaseHTTPRequestHandler):
            def log_message(self, format, *args):
                return

            def do_POST(self):
                length = int(self.headers.get("Content-Length") or 0)
                body = self.rfile.read(length)
                ctype = self.headers.get("Content-Type", "")
                q = mod_ref.parse_dns_question(body)
                qname = q["qname"] if q else ""
                qtype = q["qtype"] if q else 0
                test_ref.doh_calls.append((self.path, ctype, qname, qtype))
                if test_ref.doh_fail_first_url and "/doh1" in self.path:
                    self.send_response(503)
                    self.end_headers()
                    return
                if qname == "api.example.com" and qtype == 1:
                    resp = build_a_response(body, "198.51.100.42", ttl=90)
                elif qname == "api.example.com" and qtype == 28:
                    # Return a synthetic NOERROR empty or AAAA test response
                    resp = mod_ref.build_empty_response(body, q["q_end"], rcode=0)
                else:
                    resp = build_a_response(body, "203.0.113.7", ttl=60)
                self.send_response(200)
                self.send_header("Content-Type", "application/dns-message")
                self.send_header("Content-Length", str(len(resp)))
                self.end_headers()
                self.wfile.write(resp)

        self.proxy_srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), MockDoHProxyHandler)
        self.proxy_port = self.proxy_srv.server_address[1]
        self.proxy_thread = threading.Thread(target=self.proxy_srv.serve_forever, daemon=True)
        self.proxy_thread.start()

        # 2. Mock Docker embedded DNS server (UDP + TCP)
        class MockDockerUDP(socketserver.BaseRequestHandler):
            def handle(self):
                data, sock = self.request
                q = mod_ref.parse_dns_question(data)
                qname = q["qname"] if q else ""
                test_ref.docker_calls.append(("udp", qname))
                ip = "172.30.0.2" if qname == "mihomo" else "172.30.0.99"
                sock.sendto(build_a_response(data, ip, ttl=30), self.client_address)

        class MockDockerTCP(socketserver.BaseRequestHandler):
            def handle(self):
                hdr = mod_ref._recv_exact(self.request, 2)
                if not hdr:
                    return
                ln = struct.unpack("!H", hdr)[0]
                data = mod_ref._recv_exact(self.request, ln)
                q = mod_ref.parse_dns_question(data)
                qname = q["qname"] if q else ""
                test_ref.docker_calls.append(("tcp", qname))
                ip = "172.30.0.2" if qname == "mihomo" else "172.30.0.99"
                resp = build_a_response(data, ip, ttl=30)
                self.request.sendall(struct.pack("!H", len(resp)) + resp)

        class _ReuseUDP(socketserver.ThreadingUDPServer):
            allow_reuse_address = True

        class _ReuseTCP(socketserver.ThreadingTCPServer):
            allow_reuse_address = True

        self.docker_udp = None
        self.docker_tcp = None
        for _ in range(10):
            u = _ReuseUDP(("127.0.0.1", 0), MockDockerUDP)
            port = u.server_address[1]
            try:
                t = _ReuseTCP(("127.0.0.1", port), MockDockerTCP)
                self.docker_udp = u
                self.docker_tcp = t
                self.docker_port = port
                break
            except OSError:
                u.server_close()
        self.assertIsNotNone(self.docker_tcp, "Failed to bind paired mock Docker UDP+TCP port")
        self.docker_udp_t = threading.Thread(target=self.docker_udp.serve_forever, daemon=True)
        self.docker_tcp_t = threading.Thread(target=self.docker_tcp.serve_forever, daemon=True)
        self.docker_udp_t.start()
        self.docker_tcp_t.start()

        # 3. Start LocalDoHDNSServer bound to ephemeral loopback port (UDP+TCP)
        self.resolver = self.mod.ProxyAwareDoHResolver(
            proxy_url="http://127.0.0.1:{}".format(self.proxy_port),
            doh_urls=[
                "http://198.51.100.1/doh1",
                "http://198.51.100.2/doh2",
            ],
            docker_dns=("127.0.0.1", self.docker_port),
            disable_aaaa=True,
            timeout=3.0,
            cache_max=128,
        )
        self.dns_srv = self.mod.LocalDoHDNSServer("127.0.0.1", 0, self.resolver)
        self.dns_port = self.dns_srv.start()

    def tearDown(self):
        self.dns_srv.stop()
        self.proxy_srv.shutdown()
        self.proxy_srv.server_close()
        self.docker_udp.shutdown()
        self.docker_udp.server_close()
        self.docker_tcp.shutdown()
        self.docker_tcp.server_close()
        shutil.rmtree(str(self.tmp), ignore_errors=True)

    def _udp_query(self, qname, qtype=1, txid=0x1111):
        pkt = self.mod.build_dns_query(qname, qtype=qtype, txid=txid)
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        try:
            s.settimeout(3.0)
            s.sendto(pkt, ("127.0.0.1", self.dns_port))
            resp, _ = s.recvfrom(4096)
            return resp
        finally:
            s.close()

    def _tcp_query(self, qname, qtype=1, txid=0x2222):
        pkt = self.mod.build_dns_query(qname, qtype=qtype, txid=txid)
        s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        try:
            s.settimeout(3.0)
            s.connect(("127.0.0.1", self.dns_port))
            s.sendall(struct.pack("!H", len(pkt)) + pkt)
            hdr = self.mod._recv_exact(s, 2)
            ln = struct.unpack("!H", hdr)[0]
            return self.mod._recv_exact(s, ln)
        finally:
            s.close()

    def test_public_fqdn_uses_doh_proxy_and_caches_with_txid_patch(self):
        r1 = self._udp_query("api.example.com", qtype=1, txid=0x4321)
        self.assertEqual(struct.unpack("!H", r1[:2])[0], 0x4321)
        self.assertEqual(extract_a_ips(r1), ["198.51.100.42"])
        self.assertEqual(len(self.doh_calls), 1)
        self.assertEqual(self.doh_calls[0][1], "application/dns-message")
        self.assertEqual(self.docker_calls, [])

        # Second query with different txid over TCP must hit cache (still 1 DoH call)
        r2 = self._tcp_query("api.example.com", qtype=1, txid=0x9876)
        self.assertEqual(struct.unpack("!H", r2[:2])[0], 0x9876)
        self.assertEqual(extract_a_ips(r2), ["198.51.100.42"])
        self.assertEqual(len(self.doh_calls), 1)

    def test_single_label_and_internal_domains_route_to_docker_dns(self):
        r1 = self._udp_query("mihomo", qtype=1, txid=0xAAAA)
        self.assertEqual(struct.unpack("!H", r1[:2])[0], 0xAAAA)
        self.assertEqual(extract_a_ips(r1), ["172.30.0.2"])
        self.assertEqual(self.doh_calls, [])
        self.assertEqual(self.docker_calls[-1], ("udp", "mihomo"))

        r2 = self._tcp_query("service.internal", qtype=1, txid=0xBBBB)
        self.assertEqual(struct.unpack("!H", r2[:2])[0], 0xBBBB)
        self.assertEqual(extract_a_ips(r2), ["172.30.0.99"])
        self.assertEqual(self.doh_calls, [])
        self.assertEqual(self.docker_calls[-1], ("tcp", "service.internal"))

    def test_disable_aaaa_returns_fast_noerror_empty_without_doh(self):
        r = self._udp_query("api.example.com", qtype=28, txid=0x5555)
        txid, flags, qd, an, ns, ar = struct.unpack("!HHHHHH", r[:12])
        self.assertEqual(txid, 0x5555)
        self.assertEqual(flags & 0x0F, 0)  # NOERROR
        self.assertEqual((qd, an, ns, ar), (1, 0, 0, 0))
        self.assertEqual(self.doh_calls, [])

        # When disable_aaaa is False, AAAA forwards to DoH normally
        self.resolver.disable_aaaa = False
        r2 = self._udp_query("api.example.com", qtype=28, txid=0x5556)
        self.assertEqual(struct.unpack("!H", r2[:2])[0], 0x5556)
        self.assertEqual(len(self.doh_calls), 1)
        self.assertEqual(self.doh_calls[0][3], 28)

    def test_doh_upstream_failover(self):
        self.doh_fail_first_url = True
        r = self._udp_query("failover.example.com", qtype=1, txid=0x7777)
        self.assertEqual(extract_a_ips(r), ["203.0.113.7"])
        paths = [c[0] for c in self.doh_calls]
        self.assertTrue(any("/doh1" in p for p in paths))
        self.assertTrue(any("/doh2" in p for p in paths))

    def test_detect_docker_dns_ignores_public_and_self_ips(self):
        r1 = self.tmp / "resolv1.conf"
        r1.write_text("nameserver 127.0.0.1\nnameserver 1.1.1.1\nnameserver 127.0.0.11\n", encoding="utf-8")
        self.assertEqual(self.mod.detect_docker_dns(str(r1)), ("127.0.0.11", 53))

        r2 = self.tmp / "resolv2.conf"
        r2.write_text("nameserver 1.1.1.1\nnameserver 8.8.8.8\n", encoding="utf-8")
        # Never returns public DNS for raw port-53 forwarding
        self.assertEqual(self.mod.detect_docker_dns(str(r2)), ("127.0.0.11", 53))

    def test_bounded_concurrency_caps_threads_and_returns_servfail_on_overload(self):
        # Slow resolver simulating upstream latency to force concurrent saturation
        gate = threading.Event()
        active_peak = {"cur": 0, "max": 0}
        lock = threading.Lock()

        class SlowResolver:
            timeout = 2.0

            def resolve(self, packet, use_tcp=False):
                with lock:
                    active_peak["cur"] += 1
                    if active_peak["cur"] > active_peak["max"]:
                        active_peak["max"] = active_peak["cur"]
                gate.wait(0.15)
                with lock:
                    active_peak["cur"] -= 1
                return build_a_response(packet, "198.51.100.77", ttl=30)

        max_workers = 8
        max_queue = 8
        srv = self.mod.LocalDoHDNSServer(
            "127.0.0.1",
            0,
            SlowResolver(),
            max_workers=max_workers,
            max_queue=max_queue,
        )
        port = srv.start()
        try:
            def _send(idx):
                pkt = self.mod.build_dns_query("burst-{}.example.com".format(idx), qtype=1, txid=(0x1000 + idx) & 0xFFFF)
                s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
                try:
                    s.settimeout(3.0)
                    s.sendto(pkt, ("127.0.0.1", port))
                    resp, _ = s.recvfrom(4096)
                    _tx, flags = struct.unpack("!HH", resp[:4])
                    return flags & 0x0F
                finally:
                    s.close()

            peak_worker_threads = 0
            with concurrent.futures.ThreadPoolExecutor(max_workers=100) as client_pool:
                futs = [client_pool.submit(_send, i) for i in range(100)]
                # Sample live dns-w worker thread count during the burst
                for _ in range(15):
                    w_cnt = sum(1 for t in threading.enumerate() if t.name.startswith("dns-w"))
                    if w_cnt > peak_worker_threads:
                        peak_worker_threads = w_cnt
                    time.sleep(0.01)
                gate.set()
                rcodes = [f.result(timeout=5.0) for f in futs]

            # Strict thread ceiling: never exceeds max_workers
            self.assertLessEqual(peak_worker_threads, max_workers)
            self.assertLessEqual(active_peak["max"], max_workers)
            # Excess burst above max_workers+max_queue fast-failed with SERVFAIL (2)
            self.assertIn(0, rcodes)
            self.assertIn(2, rcodes)
            self.assertGreater(srv.udp_server.overload_drops, 0)
        finally:
            gate.set()
            srv.stop()

    def test_rotating_file_handler_bounds_size_and_enforces_0600(self):
        log_path = self.tmp / "local-doh-dns.log"
        logger, handler = self.mod.build_logger(
            log_file=str(log_path),
            max_bytes=2048,
            backups=2,
            verbose=True,
        )
        try:
            for i in range(120):
                logger.info("rotation-test-line-%04d %s", i, "x" * 64)
            handler.flush()
        finally:
            logger.removeHandler(handler)
            handler.close()

        self.assertTrue(log_path.is_file())
        rot1 = pathlib.Path(str(log_path) + ".1")
        rot2 = pathlib.Path(str(log_path) + ".2")
        rot3 = pathlib.Path(str(log_path) + ".3")
        self.assertTrue(rot1.is_file(), "Expected rotated backup .1")
        self.assertTrue(rot2.is_file(), "Expected rotated backup .2")
        self.assertFalse(rot3.exists(), "Backup count must stay capped at 2")
        for p in (log_path, rot1, rot2):
            self.assertEqual(stat.S_IMODE(p.stat().st_mode), 0o600)
            self.assertLessEqual(p.stat().st_size, 4096)


if __name__ == "__main__":
    unittest.main()
