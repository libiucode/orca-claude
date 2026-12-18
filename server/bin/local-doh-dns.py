#!/usr/bin/env python3
"""
local-doh-dns.py — Zero-dependency local proxy-aware DoH/DNS stub for isolated containers.

Listens strictly on 127.0.0.1:53 (UDP + TCP) using Python 3.8+ standard library only:
  1. Single-label hostnames (e.g. `mihomo`) and local/internal domains (`.internal`,
     `.local`, `.localdomain`, `.lan`, `.home.arpa`, private reverse lookups) are
     forwarded to the original Docker embedded resolver (backed up in
     `/etc/resolv.conf.docker`, fallback `127.0.0.11:53`).
  2. External public FQDNs are resolved via RFC 8484 DNS-over-HTTPS (`POST` with
     `application/dns-message`, `Connection: close`) strictly through the container's
     local HTTP proxy bridge (`http://127.0.0.1:18080`) to numeric-IP DoH upstreams
     (`1.1.1.1`, `8.8.8.8`, `9.9.9.9`) with a bounded TTL in-memory cache.
  3. Under IPv6-disabled containers (`--disable-aaaa`, enabled by default), `AAAA`
     queries immediately return a clean `NOERROR` empty answer so clients never stall;
     similarly `--disable-type65` (enabled by default) suppresses Type 65 (`HTTPS`/`SVCB`)
     records to avoid QUIC/IPv6/ECH hints conflicting with the IPv4 TCP proxy chain.
  4. Fast 2.5s per-hop DoH failover fits within glibc's 5s UDP timeout window, validates
     RFC 1035 RCODE (`SERVFAIL`/`REFUSED`/`FORMERR` immediately fail over without caching),
     re-probes the primary upstream every 300s, and optionally publishes a sanitized
     sequence-ordered health status file (`--status-file`).
  5. Never sends raw UDP/TCP port-53 packets to any public IP (preserves ORCA-KILLSWITCH).
"""

import argparse
import base64
from collections import OrderedDict
import concurrent.futures
import http.client
import ipaddress
import json
import logging
import logging.handlers
import os
import re
import signal
import socket
import socketserver
import ssl
import struct
import sys
import tempfile
import threading
import time
from urllib.parse import unquote, urlsplit


DEFAULT_LISTEN = "127.0.0.1"
DEFAULT_PORT = 53
DEFAULT_PROXY = "http://127.0.0.1:18080"
DEFAULT_DOCKER_DNS = "127.0.0.11:53"
DEFAULT_DOCKER_RESOLV = "/etc/resolv.conf.docker"
DEFAULT_TIMEOUT = 2.5
DEFAULT_PRIMARY_RETRY_SEC = 300.0
DEFAULT_MAX_WORKERS = 16
DEFAULT_MAX_QUEUE = 32
DEFAULT_LOG_MAX_BYTES = 5 * 1024 * 1024
DEFAULT_LOG_BACKUPS = 2
DEFAULT_DOH_URLS = (
    "https://1.1.1.1/dns-query",
    "https://8.8.8.8/dns-query",
    "https://9.9.9.9/dns-query",
)

QTYPE_A = 1
QTYPE_AAAA = 28
QTYPE_OPT = 41
QTYPE_HTTPS = 65
RCODE_NOERROR = 0
RCODE_FORMERR = 1
RCODE_SERVFAIL = 2
RCODE_NXDOMAIN = 3
RCODE_REFUSED = 5
FAILOVER_RCODES = frozenset((RCODE_FORMERR, RCODE_SERVFAIL, RCODE_REFUSED))

INTERNAL_SUFFIXES = (
    ".internal",
    ".local",
    ".localdomain",
    ".lan",
    ".home.arpa",
    ".docker",
)


def is_local_or_private_ip(host):
    """Return True only for loopback or RFC1918/private IPs (never public IPs)."""
    try:
        addr = ipaddress.ip_address(str(host).strip())
        return bool(addr.is_loopback or addr.is_private or addr.is_link_local)
    except ValueError:
        return False


def parse_host_port(spec, default_port=53):
    s = str(spec or "").strip()
    if not s:
        return "127.0.0.11", default_port
    if s.startswith("["):
        m = re.match(r"^\[([^\]]+)\](?::(\d+))?$", s)
        if m:
            return m.group(1), int(m.group(2) or default_port)
    if ":" in s and s.count(":") == 1:
        h, p = s.rsplit(":", 1)
        if p.isdigit():
            return h.strip(), int(p)
    return s, default_port


def detect_docker_dns(resolv_path=DEFAULT_DOCKER_RESOLV, fallback=DEFAULT_DOCKER_DNS):
    """Find the first non-127.0.0.1 local/private nameserver from backed-up Docker resolv.conf."""
    fb_host, fb_port = parse_host_port(fallback, 53)
    try:
        if resolv_path and os.path.isfile(resolv_path):
            with open(resolv_path, "r", encoding="utf-8", errors="replace") as f:
                for raw in f:
                    line = raw.split("#", 1)[0].strip()
                    if not line:
                        continue
                    parts = line.split()
                    if len(parts) >= 2 and parts[0].lower() == "nameserver":
                        ip_s = parts[1].strip()
                        if ip_s in ("127.0.0.1", "::1", "0.0.0.0"):
                            continue
                        # Never forward raw port 53 to public IPs (keep Kill-Switch invariant).
                        if is_local_or_private_ip(ip_s):
                            return ip_s, 53
    except OSError:
        pass
    return fb_host, fb_port


def is_internal_domain(qname):
    """True for single-label names (e.g. `mihomo`), `.internal`/`.local*`, and private reverse PTR."""
    name = str(qname or "").strip().rstrip(".").lower()
    if not name:
        return False
    if "." not in name:
        return True
    for sfx in INTERNAL_SUFFIXES:
        if name.endswith(sfx):
            return True
    if name.endswith(".in-addr.arpa"):
        labels = name[: -len(".in-addr.arpa")].split(".")
        if len(labels) == 4 and all(x.isdigit() for x in labels):
            rev_ip = ".".join(reversed(labels))
            if is_local_or_private_ip(rev_ip):
                return True
    return False


def _decode_dns_name(packet, offset):
    """Safely decode a DNS domain name with pointer-loop protection; returns (name, next_offset)."""
    n = len(packet)
    labels = []
    pos = offset
    jumped = False
    next_offset = offset
    hops = 0
    while pos < n:
        length = packet[pos]
        if length == 0:
            if not jumped:
                next_offset = pos + 1
            break
        if (length & 0xC0) == 0xC0:
            if pos + 1 >= n:
                return None, offset
            ptr = ((length & 0x3F) << 8) | packet[pos + 1]
            if ptr >= n:
                return None, offset
            if not jumped:
                next_offset = pos + 2
                jumped = True
            pos = ptr
            hops += 1
            if hops > 16:
                return None, offset
            continue
        if (length & 0xC0) != 0:
            return None, offset
        pos += 1
        if pos + length > n:
            return None, offset
        labels.append(packet[pos : pos + length].decode("ascii", "replace"))
        pos += length
        if not jumped:
            next_offset = pos
    else:
        return None, offset
    return ".".join(labels).lower(), next_offset


def parse_dns_question(packet):
    """Parse DNS header and first question. Returns dict or None on malformed packet."""
    if not packet or len(packet) < 12:
        return None
    txid, flags, qdcount, ancount, nscount, arcount = struct.unpack("!HHHHHH", packet[:12])
    if qdcount < 1:
        return {
            "txid": txid,
            "flags": flags,
            "qdcount": qdcount,
            "qname": "",
            "qtype": 0,
            "qclass": 0,
            "q_end": 12,
            "arcount": arcount,
        }
    qname, pos = _decode_dns_name(packet, 12)
    if qname is None or pos + 4 > len(packet):
        return None
    qtype, qclass = struct.unpack("!HH", packet[pos : pos + 4])
    return {
        "txid": txid,
        "flags": flags,
        "qdcount": qdcount,
        "qname": qname,
        "qtype": qtype,
        "qclass": qclass,
        "q_end": pos + 4,
        "arcount": arcount,
    }


def build_dns_query(qname, qtype=QTYPE_A, qclass=1, txid=0x1234, rd=True):
    """Build a minimal standard RFC 1035 DNS query wire packet."""
    flags = 0x0100 if rd else 0x0000
    header = struct.pack("!HHHHHH", txid & 0xFFFF, flags, 1, 0, 0, 0)
    parts = []
    clean = str(qname or "").strip().strip(".")
    if clean:
        for lbl in clean.split("."):
            b = lbl.encode("ascii")
            parts.append(struct.pack("!B", len(b)) + b)
    parts.append(b"\x00")
    parts.append(struct.pack("!HH", qtype, qclass))
    return header + b"".join(parts)


def build_empty_response(packet, q_end, rcode=RCODE_NOERROR):
    """Synthesize a clean DNS response (e.g. NODATA for AAAA or SERVFAIL) preserving question."""
    if len(packet) < 12:
        return b""
    txid, req_flags, qdcount = struct.unpack("!HHH", packet[:6])
    rd = req_flags & 0x0100
    resp_flags = 0x8080 | rd | (rcode & 0x0F)
    if qdcount >= 1 and q_end >= 12 and q_end <= len(packet):
        hdr = struct.pack("!HHHHHH", txid, resp_flags, 1, 0, 0, 0)
        return hdr + packet[12:q_end]
    return struct.pack("!HHHHHH", txid, resp_flags, 0, 0, 0, 0)


def patch_txid(response, txid):
    if not response or len(response) < 12:
        return response
    return struct.pack("!H", txid & 0xFFFF) + response[2:]


def validate_doh_response(wire_req, response):
    """Validate RFC 1035 DNS header (length >= 12, matching TXID) and extract RCODE (byte 3 low 4 bits)."""
    if not response or not isinstance(response, (bytes, bytearray)) or len(response) < 12:
        return False, None
    if not wire_req or len(wire_req) < 2 or response[:2] != wire_req[:2]:
        return False, None
    rcode = response[3] & 0x0F
    return True, rcode


def extract_min_ttl(response, min_ttl=10, max_ttl=300, neg_ttl=15):
    """Extract minimum RR TTL from a DNS response wire packet (bounds-checked)."""
    if not response or len(response) < 12:
        return neg_ttl
    _, flags, qdcount, ancount, nscount, _ = struct.unpack("!HHHHHH", response[:12])
    rcode = flags & 0x0F
    pos = 12
    n = len(response)
    for _ in range(qdcount):
        name, pos = _decode_dns_name(response, pos)
        if name is None or pos + 4 > n:
            return neg_ttl
        pos += 4
    rr_count = ancount if ancount > 0 else nscount
    found = None
    for _ in range(rr_count):
        name, pos = _decode_dns_name(response, pos)
        if name is None or pos + 10 > n:
            break
        rtype, _rclass, rttl, rdlength = struct.unpack("!HHIH", response[pos : pos + 10])
        pos += 10 + rdlength
        if pos > n:
            break
        if rtype == QTYPE_OPT:
            continue
        found = rttl if found is None else min(found, rttl)
    if found is None:
        return neg_ttl
    if rcode != RCODE_NOERROR:
        return max(5, min(neg_ttl, found))
    return max(min_ttl, min(max_ttl, found))


class TTLCache:
    """Thread-safe bounded LRU+TTL cache for DNS wire responses."""

    def __init__(self, max_entries=1024):
        self.max_entries = max(16, int(max_entries))
        self._lock = threading.Lock()
        self._store = OrderedDict()

    def get(self, key):
        now = time.monotonic()
        with self._lock:
            item = self._store.get(key)
            if item is None:
                return None
            payload, expires_at = item
            if now >= expires_at:
                self._store.pop(key, None)
                return None
            self._store.move_to_end(key)
            return payload

    def put(self, key, payload, ttl_sec):
        if ttl_sec <= 0:
            return
        expires_at = time.monotonic() + float(ttl_sec)
        with self._lock:
            self._store[key] = (payload, expires_at)
            self._store.move_to_end(key)
            while len(self._store) > self.max_entries:
                self._store.popitem(last=False)

    def __len__(self):
        with self._lock:
            return len(self._store)


class _SecureRotatingFileHandler(logging.handlers.RotatingFileHandler):
    """RotatingFileHandler enforcing 0600 permissions and safe fallback when parent dir is non-writable."""

    def _open(self):
        flags = os.O_CREAT | os.O_WRONLY | os.O_APPEND
        if hasattr(os, "O_CLOEXEC"):
            flags |= os.O_CLOEXEC
        fd = os.open(self.baseFilename, flags, 0o600)
        try:
            os.fchmod(fd, 0o600)
        except OSError:
            pass
        return os.fdopen(fd, self.mode, encoding=self.encoding or "utf-8")

    def doRollover(self):
        try:
            super().doRollover()
            for idx in range(self.backupCount + 1):
                path = self.baseFilename if idx == 0 else self.rotation_filename("{}.{}".format(self.baseFilename, idx))
                if os.path.exists(path):
                    try:
                        os.chmod(path, 0o600)
                    except OSError:
                        pass
        except PermissionError:
            # Parent directory (e.g. /var/log under unprivileged _proxy) may not permit rename().
            # Truncate in-place so log size remains strictly bounded without crashing.
            if self.stream:
                try:
                    self.stream.close()
                except Exception:
                    pass
                self.stream = None
            fd = os.open(self.baseFilename, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
            try:
                os.fchmod(fd, 0o600)
            except OSError:
                pass
            os.close(fd)
            if not self.delay:
                self.stream = self._open()


def build_logger(log_file="", max_bytes=DEFAULT_LOG_MAX_BYTES, backups=DEFAULT_LOG_BACKUPS, verbose=False):
    """Configure a bounded RotatingFileHandler (0600) or stderr StreamHandler."""
    logger = logging.getLogger("local_doh_dns.{}".format(id(object())))
    logger.setLevel(logging.DEBUG if verbose else logging.INFO)
    logger.propagate = False
    fmt = logging.Formatter("%(asctime)s [local-doh-dns] %(levelname)s %(message)s", "%Y-%m-%dT%H:%M:%S")
    if log_file:
        handler = _SecureRotatingFileHandler(
            log_file,
            maxBytes=max(1024, int(max_bytes)),
            backupCount=max(0, int(backups)),
            encoding="utf-8",
        )
    else:
        handler = logging.StreamHandler(sys.stderr)
    handler.setFormatter(fmt)
    logger.addHandler(handler)
    return logger, handler


class ProxyAwareDoHResolver:
    """Routes internal names to Docker DNS and external FQDNs via local HTTP proxy DoH."""

    def __init__(
        self,
        proxy_url=DEFAULT_PROXY,
        doh_urls=DEFAULT_DOH_URLS,
        docker_dns=("127.0.0.11", 53),
        disable_aaaa=True,
        disable_type65=True,
        timeout=DEFAULT_TIMEOUT,
        primary_retry_sec=DEFAULT_PRIMARY_RETRY_SEC,
        cache_max=1024,
        status_file="",
        verbose=False,
        logger=None,
        clock_fn=time.monotonic,
    ):
        self.proxy_url = proxy_url or DEFAULT_PROXY
        pu = urlsplit(self.proxy_url)
        if not pu.hostname or not pu.port:
            raise ValueError("Invalid proxy URL (expected http://host:port): {}".format(self.proxy_url))
        self.proxy_host = pu.hostname
        self.proxy_port = int(pu.port)
        self.proxy_auth_header = None
        if pu.username is not None:
            raw_cred = "{}:{}".format(unquote(pu.username), unquote(pu.password or "")).encode("utf-8")
            self.proxy_auth_header = "Basic " + base64.b64encode(raw_cred).decode("ascii")

        self.doh_urls = [u.strip() for u in doh_urls if str(u).strip()]
        if not self.doh_urls:
            self.doh_urls = list(DEFAULT_DOH_URLS)

        self.docker_dns = (str(docker_dns[0]), int(docker_dns[1]))
        self.disable_aaaa = bool(disable_aaaa)
        self.disable_type65 = bool(disable_type65)
        self.timeout = max(0.1, float(timeout))
        self.primary_retry_sec = max(0.0, float(primary_retry_sec))
        self.status_file = str(status_file or "").strip()
        self.verbose = bool(verbose)
        self.logger = logger
        self._clock = clock_fn
        self.cache = TTLCache(max_entries=cache_max)
        self.ssl_ctx = ssl.create_default_context()
        self._pref_lock = threading.Lock()
        self._preferred_idx = 0
        self._failover_since = None
        self._last_primary_probe = None

        self._status_lock = threading.Lock()
        self._status_seq = 0
        self._last_updated_ms = 0
        self._consecutive_failures = 0
        self._health_status = "ok"
        self._last_health_snapshot = None
        if self.status_file:
            self._record_health(ok=True, preferred_idx=0)

    def _write_status_file_locked(self, payload):
        if not self.status_file:
            return
        raw = (json.dumps(payload, sort_keys=True, separators=(",", ":")) + "\n").encode("utf-8")
        parent = os.path.dirname(os.path.abspath(self.status_file))
        tmp_path = None
        fd = -1
        try:
            fd, tmp_path = tempfile.mkstemp(prefix=".doh-status.", suffix=".tmp", dir=parent)
            try:
                os.fchmod(fd, 0o644)
            except OSError:
                pass
            with os.fdopen(fd, "wb") as f:
                fd = -1
                f.write(raw)
                f.flush()
            os.replace(tmp_path, self.status_file)
            tmp_path = None
        except PermissionError:
            # Parent dir (e.g. /var/log under _proxy) may forbid temp file creation; fall back to in-place update.
            try:
                wfd = os.open(self.status_file, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o644)
                try:
                    os.fchmod(wfd, 0o644)
                except OSError:
                    pass
                with os.fdopen(wfd, "wb") as f:
                    f.write(raw)
                    f.flush()
            except OSError as e:
                self._log("status file write failed: {}".format(e))
        except OSError as e:
            self._log("status file write failed: {}".format(e))
        finally:
            if fd >= 0:
                try:
                    os.close(fd)
                except OSError:
                    pass
            if tmp_path:
                try:
                    os.unlink(tmp_path)
                except OSError:
                    pass

    def _record_health(self, ok, preferred_idx):
        with self._status_lock:
            if ok:
                self._consecutive_failures = 0
                self._health_status = "ok"
            else:
                self._consecutive_failures += 1
                self._health_status = "dns_unavailable"
            self._status_seq += 1
            now_ms = int(time.time() * 1000)
            if now_ms < self._last_updated_ms:
                now_ms = self._last_updated_ms
            self._last_updated_ms = now_ms
            # Strictly sanitized payload: index & counters only (never proxy URLs, credentials, or IPs).
            payload = {
                "status": self._health_status,
                "preferred_upstream_index": int(preferred_idx),
                "consecutive_failures": int(self._consecutive_failures),
                "seq": int(self._status_seq),
                "updated_at_ms": int(now_ms),
            }
            self._last_health_snapshot = dict(payload)
            if self.status_file:
                self._write_status_file_locked(payload)
            return dict(payload)

    def get_health_status(self):
        with self._status_lock:
            if self._last_health_snapshot is not None:
                return dict(self._last_health_snapshot)
            return {
                "status": self._health_status,
                "preferred_upstream_index": int(self._preferred_idx),
                "consecutive_failures": int(self._consecutive_failures),
                "seq": int(self._status_seq),
                "updated_at_ms": int(self._last_updated_ms),
            }

    def _log(self, msg):
        if self.logger is not None:
            if self.verbose:
                self.logger.info("%s", msg)
            else:
                self.logger.debug("%s", msg)
        elif self.verbose:
            sys.stderr.write("[local-doh-dns] {}\n".format(msg))
            sys.stderr.flush()

    def forward_docker_dns(self, packet, use_tcp=False):
        host, port = self.docker_dns
        if not is_local_or_private_ip(host):
            self._log("refusing non-local docker upstream {}".format(host))
            return None
        timeout = min(self.timeout, 2.0)
        if use_tcp:
            sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
            try:
                sock.settimeout(timeout)
                sock.connect((host, port))
                sock.sendall(struct.pack("!H", len(packet)) + packet)
                hdr = _recv_exact(sock, 2)
                if not hdr:
                    return None
                resp_len = struct.unpack("!H", hdr)[0]
                if resp_len < 12 or resp_len > 65535:
                    return None
                return _recv_exact(sock, resp_len)
            except OSError:
                return None
            finally:
                sock.close()
        else:
            sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
            try:
                sock.settimeout(timeout)
                sock.sendto(packet, (host, port))
                resp, _ = sock.recvfrom(4096)
                return resp if len(resp) >= 12 else None
            except OSError:
                return None
            finally:
                sock.close()

    def _query_doh_single(self, doh_url, wire_query):
        u = urlsplit(doh_url)
        scheme = (u.scheme or "https").lower()
        target_host = u.hostname
        if not target_host:
            return None
        target_port = u.port or (443 if scheme == "https" else 80)
        path = u.path or "/dns-query"
        if u.query:
            path = path + "?" + u.query

        host_hdr = target_host
        if (scheme == "https" and target_port != 443) or (scheme == "http" and target_port != 80):
            host_hdr = "{}:{}".format(target_host, target_port)

        headers = {
            "Host": host_hdr,
            "Content-Type": "application/dns-message",
            "Accept": "application/dns-message",
            "Connection": "close",
            "Content-Length": str(len(wire_query)),
        }
        conn = None
        try:
            if scheme == "https":
                conn = http.client.HTTPSConnection(
                    self.proxy_host,
                    self.proxy_port,
                    timeout=self.timeout,
                    context=self.ssl_ctx,
                )
                tunnel_hdrs = {}
                if self.proxy_auth_header:
                    tunnel_hdrs["Proxy-Authorization"] = self.proxy_auth_header
                conn.set_tunnel(target_host, target_port, headers=tunnel_hdrs or None)
                conn.request("POST", path, body=wire_query, headers=headers)
            elif scheme == "http":
                conn = http.client.HTTPConnection(
                    self.proxy_host,
                    self.proxy_port,
                    timeout=self.timeout,
                )
                if self.proxy_auth_header:
                    headers["Proxy-Authorization"] = self.proxy_auth_header
                conn.request("POST", doh_url, body=wire_query, headers=headers)
            else:
                return None

            resp = conn.getresponse()
            body = resp.read(65536)
            if resp.status == 200 and len(body) >= 12:
                return body
            self._log("DoH {} returned HTTP {}".format(doh_url, resp.status))
            return None
        except Exception as e:
            self._log("DoH {} error: {}".format(doh_url, e))
            return None
        finally:
            if conn is not None:
                try:
                    conn.close()
                except Exception:
                    pass

    def query_doh(self, packet):
        # RFC 8484 Section 4.1: zero out query ID before sending over DoH.
        wire_req = b"\x00\x00" + packet[2:]
        n = len(self.doh_urls)
        now = self._clock()
        with self._pref_lock:
            start = self._preferred_idx % n
            probe_primary = False
            if start != 0 and n > 1 and self.primary_retry_sec > 0:
                ref_ts = self._last_primary_probe if self._last_primary_probe is not None else self._failover_since
                if ref_ts is not None and (now - ref_ts) >= self.primary_retry_sec:
                    probe_primary = True
                    # Update probe timestamp under lock so concurrent callers do not herd-probe primary.
                    self._last_primary_probe = now
            if probe_primary:
                candidates = [0] + [(start + off) % n for off in range(n) if (start + off) % n != 0]
            else:
                candidates = [(start + off) % n for off in range(n)]

        for idx in candidates:
            resp = self._query_doh_single(self.doh_urls[idx], wire_req)
            if resp is None:
                continue
            valid, rcode = validate_doh_response(wire_req, resp)
            if not valid:
                self._log("DoH upstream[{}] returned invalid DNS header/TXID; failing over".format(idx))
                continue
            if rcode in FAILOVER_RCODES:
                self._log("DoH upstream[{}] returned RCODE={}; failing over".format(idx, rcode))
                continue
            done_ts = self._clock()
            with self._pref_lock:
                self._preferred_idx = idx
                if idx == 0:
                    self._failover_since = None
                    self._last_primary_probe = None
                elif self._failover_since is None:
                    self._failover_since = done_ts
                    self._last_primary_probe = done_ts
            self._record_health(ok=True, preferred_idx=idx)
            return resp

        with self._pref_lock:
            cur_idx = self._preferred_idx
        self._record_health(ok=False, preferred_idx=cur_idx)
        return None

    def resolve(self, packet, use_tcp=False):
        q = parse_dns_question(packet)
        if q is None:
            return build_empty_response(packet, 12, rcode=RCODE_FORMERR)
        txid = q["txid"]
        qname = q["qname"]
        qtype = q["qtype"]
        qclass = q["qclass"]
        q_end = q["q_end"]

        if q["qdcount"] < 1:
            return build_empty_response(packet, q_end, rcode=RCODE_FORMERR)

        # Under IPv6-disabled containers, reply immediately with clean NOERROR empty for AAAA.
        if self.disable_aaaa and qtype == QTYPE_AAAA:
            return build_empty_response(packet, q_end, rcode=RCODE_NOERROR)

        # Suppress Type 65 (HTTPS/SVCB) records so clients do not chase QUIC/IPv6/ECH hints over IPv4 TCP proxy.
        if self.disable_type65 and qtype == QTYPE_HTTPS:
            return build_empty_response(packet, q_end, rcode=RCODE_NOERROR)

        # Route single-label names (e.g. `mihomo`) & local domains to Docker embedded DNS.
        if is_internal_domain(qname):
            resp = self.forward_docker_dns(packet, use_tcp=use_tcp)
            if resp is not None:
                return patch_txid(resp, txid)
            return build_empty_response(packet, q_end, rcode=RCODE_SERVFAIL)

        # Public FQDN: check bounded TTL cache first.
        cache_key = (qname, qtype, qclass)
        cached = self.cache.get(cache_key)
        if cached is not None:
            return patch_txid(cached, txid)

        resp = self.query_doh(packet)
        if resp is None:
            return build_empty_response(packet, q_end, rcode=RCODE_SERVFAIL)

        ttl = extract_min_ttl(resp)
        self.cache.put(cache_key, resp, ttl)
        return patch_txid(resp, txid)


def _recv_exact(sock, count):
    buf = bytearray()
    while len(buf) < count:
        chunk = sock.recv(count - len(buf))
        if not chunk:
            return None
        buf.extend(chunk)
    return bytes(buf)


class _BoundedPoolMixin:
    """Dispatches requests onto a fixed-size ThreadPoolExecutor with a bounded inflight cap."""

    executor = None
    inflight_sem = None
    logger = None
    overload_drops = 0
    _drop_lock = None

    def _record_overload_drop(self):
        if self._drop_lock is not None:
            with self._drop_lock:
                self.overload_drops += 1
                drops = self.overload_drops
        else:
            self.overload_drops += 1
            drops = self.overload_drops
        if self.logger is not None and (drops == 1 or drops % 50 == 0):
            self.logger.warning("inflight DNS capacity reached; fast-rejected %d request(s) with SERVFAIL", drops)

    def _on_overload(self, request, client_address):
        self.shutdown_request(request)

    def _run_pooled(self, request, client_address):
        try:
            self.finish_request(request, client_address)
        except Exception:
            self.handle_error(request, client_address)
        finally:
            self.shutdown_request(request)
            if self.inflight_sem is not None:
                self.inflight_sem.release()

    def process_request(self, request, client_address):
        sem = self.inflight_sem
        if sem is not None and not sem.acquire(blocking=False):
            self._record_overload_drop()
            self._on_overload(request, client_address)
            return
        try:
            self.executor.submit(self._run_pooled, request, client_address)
        except Exception:
            if sem is not None:
                sem.release()
            self.shutdown_request(request)


class _DNSUDPServer(_BoundedPoolMixin, socketserver.UDPServer):
    allow_reuse_address = True

    def _on_overload(self, request, client_address):
        data, sock = request
        if data and len(data) >= 12:
            q = parse_dns_question(data)
            q_end = q["q_end"] if q is not None else 12
            resp = build_empty_response(data, q_end, rcode=RCODE_SERVFAIL)
            if resp:
                try:
                    sock.sendto(resp, client_address)
                except OSError:
                    pass
        self.shutdown_request(request)


class _DNSTCPServer(_BoundedPoolMixin, socketserver.TCPServer):
    allow_reuse_address = True


def _make_udp_handler(resolver):
    class UDPHandler(socketserver.BaseRequestHandler):
        def handle(self):
            data, sock = self.request
            if not data:
                return
            resp = resolver.resolve(data, use_tcp=False)
            if resp:
                try:
                    sock.sendto(resp, self.client_address)
                except OSError:
                    pass

    return UDPHandler


def _make_tcp_handler(resolver):
    class TCPHandler(socketserver.BaseRequestHandler):
        def handle(self):
            self.request.settimeout(min(max(resolver.timeout, 1.0), 5.0))
            try:
                for _ in range(32):
                    hdr = _recv_exact(self.request, 2)
                    if not hdr:
                        break
                    msg_len = struct.unpack("!H", hdr)[0]
                    if msg_len < 12 or msg_len > 65535:
                        break
                    data = _recv_exact(self.request, msg_len)
                    if not data:
                        break
                    resp = resolver.resolve(data, use_tcp=True)
                    if resp:
                        self.request.sendall(struct.pack("!H", len(resp)) + resp)
            except OSError:
                pass

    return TCPHandler


class LocalDoHDNSServer:
    """Manages paired UDP + TCP DNS listeners backed by a fixed-size bounded thread pool."""

    def __init__(
        self,
        listen_host,
        listen_port,
        resolver,
        max_workers=DEFAULT_MAX_WORKERS,
        max_queue=DEFAULT_MAX_QUEUE,
        logger=None,
    ):
        self.listen_host = listen_host
        self.listen_port = int(listen_port)
        self.resolver = resolver
        self.max_workers = max(1, int(max_workers))
        self.max_queue = max(0, int(max_queue))
        self.logger = logger
        self.udp_server = None
        self.tcp_server = None
        self.bound_port = None
        self._threads = []
        self._executor = None
        self._inflight_sem = None
        self._drop_lock = threading.Lock()

    def start(self):
        self._executor = concurrent.futures.ThreadPoolExecutor(
            max_workers=self.max_workers,
            thread_name_prefix="dns-w",
        )
        self._inflight_sem = threading.BoundedSemaphore(self.max_workers + self.max_queue)
        last_err = None
        attempts = 5 if self.listen_port == 0 else 1
        for _ in range(attempts):
            udp = None
            tcp = None
            try:
                udp = _DNSUDPServer((self.listen_host, self.listen_port), _make_udp_handler(self.resolver))
                port = udp.server_address[1]
                tcp = _DNSTCPServer((self.listen_host, port), _make_tcp_handler(self.resolver))
                for srv in (udp, tcp):
                    srv.executor = self._executor
                    srv.inflight_sem = self._inflight_sem
                    srv.logger = self.logger
                    srv._drop_lock = self._drop_lock
                self.udp_server = udp
                self.tcp_server = tcp
                self.bound_port = port
                break
            except OSError as e:
                last_err = e
                if udp is not None:
                    udp.server_close()
                if tcp is not None:
                    tcp.server_close()
        if self.udp_server is None or self.tcp_server is None:
            self._executor.shutdown(wait=False)
            self._executor = None
            raise last_err or OSError("Failed to bind DNS stub")

        for name, srv in (("dns-udp", self.udp_server), ("dns-tcp", self.tcp_server)):
            t = threading.Thread(target=srv.serve_forever, kwargs={"poll_interval": 0.2}, name=name, daemon=True)
            t.start()
            self._threads.append(t)
        return self.bound_port

    def stop(self):
        for srv in (self.udp_server, self.tcp_server):
            if srv is not None:
                try:
                    srv.shutdown()
                    srv.server_close()
                except Exception:
                    pass
        for t in self._threads:
            t.join(timeout=2.0)
        self._threads = []
        if self._executor is not None:
            try:
                self._executor.shutdown(wait=True)
            except Exception:
                pass
            self._executor = None


def _env_int(name, default):
    raw = os.environ.get(name)
    if raw is None or not str(raw).strip():
        return default
    try:
        return int(str(raw).strip())
    except ValueError:
        return default


def _env_float(name, default):
    raw = os.environ.get(name)
    if raw is None or not str(raw).strip():
        return default
    try:
        return float(str(raw).strip())
    except ValueError:
        return default


def build_arg_parser():
    ap = argparse.ArgumentParser(description="Local proxy-aware DoH/DNS stub (127.0.0.1:53 UDP+TCP)")
    ap.add_argument("--listen", default=DEFAULT_LISTEN, help="Listen address (default: 127.0.0.1)")
    ap.add_argument("--port", type=int, default=DEFAULT_PORT, help="Listen port (default: 53)")
    ap.add_argument(
        "--proxy",
        default=os.environ.get("LOCAL_DOH_PROXY") or os.environ.get("HTTPS_PROXY") or DEFAULT_PROXY,
        help="Local HTTP proxy URL for DoH (default: http://127.0.0.1:18080)",
    )
    ap.add_argument(
        "--docker-resolv",
        default=DEFAULT_DOCKER_RESOLV,
        help="Path to backed-up Docker resolv.conf (default: /etc/resolv.conf.docker)",
    )
    ap.add_argument(
        "--docker-dns",
        default="",
        help="Explicit Docker DNS host:port override (default: parsed from --docker-resolv, fallback 127.0.0.11:53)",
    )
    ap.add_argument(
        "--doh-urls",
        default=os.environ.get("LOCAL_DOH_URLS") or ",".join(DEFAULT_DOH_URLS),
        help="Comma-separated numeric-IP DoH URLs",
    )
    disable_aaaa_default = os.environ.get("ORCA_DNS_DISABLE_AAAA", "1") != "0"
    ap.add_argument(
        "--disable-aaaa",
        dest="disable_aaaa",
        action="store_true",
        default=disable_aaaa_default,
        help="Return clean NOERROR empty answer for AAAA queries (default: on)",
    )
    ap.add_argument(
        "--enable-aaaa",
        dest="disable_aaaa",
        action="store_false",
        help="Forward AAAA queries normally via DoH",
    )
    disable_type65_default = os.environ.get("ORCA_DNS_DISABLE_TYPE65", "1") != "0"
    ap.add_argument(
        "--disable-type65",
        dest="disable_type65",
        action="store_true",
        default=disable_type65_default,
        help="Return clean NOERROR empty answer for Type 65 (HTTPS/SVCB) queries (default: on, env: ORCA_DNS_DISABLE_TYPE65)",
    )
    ap.add_argument(
        "--enable-type65",
        dest="disable_type65",
        action="store_false",
        help="Forward Type 65 (HTTPS/SVCB) queries normally via DoH",
    )
    ap.add_argument(
        "--timeout",
        type=float,
        default=_env_float("ORCA_DNS_TIMEOUT", DEFAULT_TIMEOUT),
        help="Per-hop upstream DoH request timeout seconds (default: 2.5, env: ORCA_DNS_TIMEOUT)",
    )
    ap.add_argument(
        "--primary-retry-sec",
        type=float,
        default=_env_float("ORCA_DNS_PRIMARY_RETRY_SEC", DEFAULT_PRIMARY_RETRY_SEC),
        help="Seconds after failover before re-probing primary DoH upstream (default: 300, env: ORCA_DNS_PRIMARY_RETRY_SEC)",
    )
    ap.add_argument(
        "--status-file",
        default=os.environ.get("ORCA_DNS_STATUS_FILE", ""),
        help="Optional sanitized JSON health status file path (env: ORCA_DNS_STATUS_FILE)",
    )
    ap.add_argument("--cache-max", type=int, default=1024, help="Max bounded cache entries (default: 1024)")
    ap.add_argument(
        "--max-workers",
        type=int,
        default=_env_int("ORCA_DNS_MAX_WORKERS", DEFAULT_MAX_WORKERS),
        help="Fixed worker thread pool size (default: 16, env: ORCA_DNS_MAX_WORKERS)",
    )
    ap.add_argument(
        "--max-queue",
        type=int,
        default=_env_int("ORCA_DNS_MAX_QUEUE", DEFAULT_MAX_QUEUE),
        help="Max queued requests above max-workers before fast SERVFAIL (default: 32, env: ORCA_DNS_MAX_QUEUE)",
    )
    ap.add_argument(
        "--log-file",
        default=os.environ.get("ORCA_DNS_LOG_FILE", ""),
        help="Optional rotating log file path (0600, default: stderr)",
    )
    ap.add_argument(
        "--log-max-bytes",
        type=int,
        default=_env_int("ORCA_DNS_LOG_MAX_BYTES", DEFAULT_LOG_MAX_BYTES),
        help="Max bytes per log file before rotation (default: 5242880)",
    )
    ap.add_argument(
        "--log-backups",
        type=int,
        default=_env_int("ORCA_DNS_LOG_BACKUPS", DEFAULT_LOG_BACKUPS),
        help="Number of rotated log backups to retain (default: 2)",
    )
    ap.add_argument("--ready-file", default="", help="Optional path to write bound host:port once ready")
    ap.add_argument("--verbose", action="store_true", help="Log diagnostic warnings")
    return ap


def main(argv=None):
    os.umask(0o077)
    args = build_arg_parser().parse_args(argv)
    logger, log_handler = build_logger(
        log_file=args.log_file,
        max_bytes=args.log_max_bytes,
        backups=args.log_backups,
        verbose=args.verbose,
    )
    if args.docker_dns:
        docker_dns = parse_host_port(args.docker_dns, 53)
    else:
        docker_dns = detect_docker_dns(args.docker_resolv, DEFAULT_DOCKER_DNS)

    doh_urls = [u.strip() for u in (args.doh_urls or "").split(",") if u.strip()]
    resolver = ProxyAwareDoHResolver(
        proxy_url=args.proxy,
        doh_urls=doh_urls,
        docker_dns=docker_dns,
        disable_aaaa=args.disable_aaaa,
        disable_type65=args.disable_type65,
        timeout=args.timeout,
        primary_retry_sec=args.primary_retry_sec,
        cache_max=args.cache_max,
        status_file=args.status_file,
        verbose=args.verbose,
        logger=logger,
    )
    server = LocalDoHDNSServer(
        args.listen,
        args.port,
        resolver,
        max_workers=args.max_workers,
        max_queue=args.max_queue,
        logger=logger,
    )
    bound_port = server.start()

    if args.ready_file:
        tmp = args.ready_file + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            f.write("{}:{}\n".format(args.listen, bound_port))
        os.replace(tmp, args.ready_file)

    logger.info(
        "listening on %s:%d (UDP+TCP) | proxy=%s | docker_dns=%s:%d | timeout=%.1fs | primary_retry=%ds | disable_aaaa=%s | disable_type65=%s | max_workers=%d | max_queue=%d",
        args.listen,
        bound_port,
        args.proxy,
        docker_dns[0],
        docker_dns[1],
        resolver.timeout,
        int(resolver.primary_retry_sec),
        args.disable_aaaa,
        args.disable_type65,
        server.max_workers,
        server.max_queue,
    )

    stop_ev = threading.Event()

    def _on_signal(_signum, _frame):
        stop_ev.set()

    signal.signal(signal.SIGTERM, _on_signal)
    signal.signal(signal.SIGINT, _on_signal)

    try:
        while not stop_ev.wait(0.5):
            pass
    finally:
        server.stop()
        if args.ready_file:
            try:
                os.unlink(args.ready_file)
            except OSError:
                pass
        try:
            logger.removeHandler(log_handler)
            log_handler.close()
        except Exception:
            pass
    return 0


if __name__ == "__main__":
    sys.exit(main())
