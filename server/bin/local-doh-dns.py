#!/usr/bin/env python3
"""
local-doh-dns.py — Zero-dependency local proxy-aware DoH/DNS stub for isolated containers (v2.8.2).

Listens strictly on 127.0.0.1:53 (UDP + TCP) using Python 3.8+ standard library only:
  1. `localhost` A queries are answered directly as `127.0.0.1` (RFC 6761) for fast loopback
     liveness without external traffic. Single-label hostnames (e.g. `mihomo`), authorized
     internal suffixes aligned with `NO_PROXY` (`.internal`, `.local`), and private reverse
     lookups are forwarded to the original Docker embedded resolver (`/etc/resolv.conf.docker`,
     fallback `127.0.0.11:53`).
  2. External public FQDNs are resolved via RFC 8484 DNS-over-HTTPS (`POST` with
     `application/dns-message`, `Connection: close`) strictly through the container's local HTTP
     proxy bridge (`http://127.0.0.1:18080`) to numeric-IP DoH upstreams (`1.1.1.1`, `8.8.8.8`,
     `9.9.9.9`) with a bounded, decrementing-TTL, query-flag-aware LRU cache (TTL=0 never cached).
  3. Validates HTTP `Content-Type: application/dns-message`, RFC 1035 QR=1, TXID, Question
     section `(qname, qtype, qclass)` match, and RCODE (`SERVFAIL`/`REFUSED`/`FORMERR` fail over
     immediately without caching), bounded by a per-request total budget (default 6.0s) and
     per-hop timeout (default 2.5s), with 300s primary re-probing.
  4. Pre-starts a fixed pool of worker threads (`--max-workers`, default 16) backed by a truly
     bounded `queue.Queue(maxsize=max_inflight)` (default 48) before binding sockets or writing
     the ready file; refuses startup cleanly if any worker thread fails to start.
  5. Under IPv6-disabled containers (`--disable-aaaa`, `--disable-type65`), `AAAA` and Type 65
     (`HTTPS`/`SVCB`) queries immediately return clean `NOERROR` empty answers.
  6. Never sends raw UDP/TCP port-53 packets to any public IP (preserves ORCA-KILLSWITCH).
"""

import argparse
import base64
from collections import OrderedDict
import ctypes
import http.client
import io
import ipaddress
import json
import logging
import logging.handlers
import os
import queue
import re
import resource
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
DEFAULT_TOTAL_BUDGET = 6.0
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

# Aligned strictly with NO_PROXY="127.0.0.1,localhost,::1,mihomo,.internal,.local" (v2.8 / P2-07).
DEFAULT_INTERNAL_SUFFIXES = (
    ".internal",
    ".local",
)
INTERNAL_SUFFIXES = DEFAULT_INTERNAL_SUFFIXES


def harden_core_dumps(disable_dumpable=True):
    """Best-effort RLIMIT_CORE=0 and Linux PR_SET_DUMPABLE=0 (opt-out via ORCA_ALLOW_CORE_DUMP=1)."""
    if os.environ.get("ORCA_ALLOW_CORE_DUMP") == "1":
        return False
    applied = False
    try:
        resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
        applied = True
    except (ValueError, OSError):
        pass
    if disable_dumpable and sys.platform.startswith("linux"):
        try:
            libc = ctypes.CDLL(None)
            # PR_SET_DUMPABLE = 4
            if libc.prctl(4, 0, 0, 0, 0) == 0:
                applied = True
        except Exception:
            pass
    return applied


def parse_internal_suffixes(spec):
    """Parse comma-separated internal suffix list into normalized leading-dot lowercase tuple."""
    if not spec:
        return DEFAULT_INTERNAL_SUFFIXES
    out = []
    for raw in str(spec).split(","):
        s = raw.strip().lower().rstrip(".")
        if not s:
            continue
        if not s.startswith("."):
            s = "." + s
        if s not in out:
            out.append(s)
    return tuple(out) if out else DEFAULT_INTERNAL_SUFFIXES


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


def is_internal_domain(qname, internal_suffixes=None):
    """True for single-label names (e.g. `mihomo`), authorized internal suffixes, and private PTR."""
    name = str(qname or "").strip().rstrip(".").lower()
    if not name:
        return False
    if "." not in name:
        return True
    suffixes = INTERNAL_SUFFIXES if internal_suffixes is None else internal_suffixes
    for sfx in suffixes:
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


def _extract_edns_do_bit(packet, q_end, qdcount, ancount, nscount, arcount):
    """Inspect Additional section OPT RR (type 41) for DNSSEC OK (DO) bit."""
    if arcount <= 0:
        return 0
    pos = q_end
    n = len(packet)
    for _ in range(max(0, qdcount - 1)):
        name, pos = _decode_dns_name(packet, pos)
        if name is None or pos + 4 > n:
            return 0
        pos += 4
    for _ in range(ancount + nscount):
        name, pos = _decode_dns_name(packet, pos)
        if name is None or pos + 10 > n:
            return 0
        _rtype, _rclass, _rttl, rdlen = struct.unpack("!HHIH", packet[pos : pos + 10])
        pos += 10 + rdlen
        if pos > n:
            return 0
    for _ in range(arcount):
        name, pos = _decode_dns_name(packet, pos)
        if name is None or pos + 10 > n:
            return 0
        rtype, _rclass, rttl, rdlen = struct.unpack("!HHIH", packet[pos : pos + 10])
        pos += 10 + rdlen
        if pos > n:
            return 0
        if rtype == QTYPE_OPT:
            return 1 if (rttl & 0x8000) else 0
    return 0


def parse_dns_question(packet):
    """Parse DNS header, query flags (RD/CD/DO), and first question. Returns dict or None."""
    if not packet or len(packet) < 12:
        return None
    txid, flags, qdcount, ancount, nscount, arcount = struct.unpack("!HHHHHH", packet[:12])
    rd = 1 if (flags & 0x0100) else 0
    cd = 1 if (flags & 0x0010) else 0
    if qdcount < 1:
        return {
            "txid": txid,
            "flags": flags,
            "rd": rd,
            "cd": cd,
            "do": 0,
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
    q_end = pos + 4
    do_bit = _extract_edns_do_bit(packet, q_end, qdcount, ancount, nscount, arcount)
    return {
        "txid": txid,
        "flags": flags,
        "rd": rd,
        "cd": cd,
        "do": do_bit,
        "qdcount": qdcount,
        "qname": qname,
        "qtype": qtype,
        "qclass": qclass,
        "q_end": q_end,
        "arcount": arcount,
    }


def build_dns_query(qname, qtype=QTYPE_A, qclass=1, txid=0x1234, rd=True, cd=False, do=False):
    """Build a minimal standard RFC 1035 DNS query wire packet (optional RD/CD/EDNS DO flags)."""
    flags = (0x0100 if rd else 0x0000) | (0x0010 if cd else 0x0000)
    arcount = 1 if do else 0
    header = struct.pack("!HHHHHH", txid & 0xFFFF, flags, 1, 0, 0, arcount)
    parts = []
    clean = str(qname or "").strip().strip(".")
    if clean:
        for lbl in clean.split("."):
            b = lbl.encode("ascii")
            parts.append(struct.pack("!B", len(b)) + b)
    parts.append(b"\x00")
    parts.append(struct.pack("!HH", qtype, qclass))
    if do:
        # EDNS0 OPT RR: root name (0x00), TYPE=41, UDP payload=1232, extTTL with DO=0x8000, RDLEN=0
        parts.append(b"\x00" + struct.pack("!HHIH", QTYPE_OPT, 1232, 0x00008000, 0))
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


def build_localhost_a_response(packet, q_end, ttl=60):
    """Synthesize a direct 127.0.0.1 A response for `localhost` (RFC 6761)."""
    if len(packet) < 12 or q_end < 12 or q_end > len(packet):
        return b""
    txid, req_flags, _qd = struct.unpack("!HHH", packet[:6])
    rd = req_flags & 0x0100
    resp_flags = 0x8180 | rd
    hdr = struct.pack("!HHHHHH", txid, resp_flags, 1, 1, 0, 0)
    ans = struct.pack("!HHHIH", 0xC00C, QTYPE_A, 1, int(ttl), 4) + socket.inet_aton("127.0.0.1")
    return hdr + packet[12:q_end] + ans


def patch_txid(response, txid):
    if not response or len(response) < 12:
        return response
    return struct.pack("!H", txid & 0xFFFF) + response[2:]


def validate_doh_response(wire_req, response):
    """
    Validate RFC 1035 DNS response:
      - length >= 12 bytes
      - matching TXID
      - QR bit == 1 (response, not query or garbage text)
      - Question section `(qname, qtype, qclass)` matches the outgoing query
    Returns (is_valid, rcode_or_None).
    """
    if not response or not isinstance(response, (bytes, bytearray)) or len(response) < 12:
        return False, None
    if not wire_req or len(wire_req) < 12 or response[:2] != wire_req[:2]:
        return False, None
    # QR bit (bit 7 of byte 2) must be 1 for DNS responses
    if (response[2] & 0x80) == 0:
        return False, None
    req_q = parse_dns_question(wire_req)
    resp_q = parse_dns_question(response)
    if req_q is not None and req_q["qdcount"] >= 1:
        if resp_q is None or resp_q["qdcount"] < 1:
            return False, None
        if (resp_q["qname"], resp_q["qtype"], resp_q["qclass"]) != (
            req_q["qname"],
            req_q["qtype"],
            req_q["qclass"],
        ):
            return False, None
    flags = struct.unpack("!H", response[2:4])[0]
    tc = (flags & 0x0200) != 0
    # Reject non-TC responses whose RR sections are truncated/malformed so failover kicks in.
    # TC=1 responses may still pass through to the client (for TCP retry) but are never cached.
    if not tc and extract_rr_ttl_offsets(response) is None:
        return False, None
    rcode = flags & 0x0F
    return True, rcode


def extract_rr_ttl_offsets(response):
    """
    Walk Answer/Authority/Additional sections of a DNS wire response and return a list of
    `(section_index, ttl_byte_offset, original_ttl)` for every non-OPT resource record.
    Returns None if header/question parsing fails OR any declared RR is truncated/malformed.
    """
    if not response or len(response) < 12:
        return None
    _, _flags, qdcount, ancount, nscount, arcount = struct.unpack("!HHHHHH", response[:12])
    pos = 12
    n = len(response)
    for _ in range(qdcount):
        name, pos = _decode_dns_name(response, pos)
        if name is None or pos + 4 > n:
            return None
        pos += 4
    entries = []
    for sec_idx, count in ((0, ancount), (1, nscount), (2, arcount)):
        for _ in range(count):
            name, pos = _decode_dns_name(response, pos)
            if name is None or pos + 10 > n:
                return None
            rtype, _rclass, rttl, rdlength = struct.unpack("!HHIH", response[pos : pos + 10])
            ttl_offset = pos + 4
            next_pos = pos + 10 + rdlength
            if next_pos > n:
                return None
            if rtype != QTYPE_OPT:
                entries.append((sec_idx, ttl_offset, rttl))
            pos = next_pos
    return entries


def extract_min_ttl(response, max_ttl=300, neg_ttl=15):
    """
    Extract effective cache TTL from a DNS response wire packet (RFC 1035 / RFC 2181 compliant):
      - TC=1 (truncated) responses or packets with truncated RRs return 0 (MUST NOT cache).
      - Zero TTL in valid answers returns 0 (caller MUST NOT cache).
      - Positive answer TTL is clamped to [1, max_ttl] (never inflated to 10).
      - Empty NOERROR / NXDOMAIN uses Authority SOA TTL capped at neg_ttl (0 -> 0), or neg_ttl.
      - Malformed or non-cacheable RCODEs return 0.
    """
    if not response or len(response) < 12:
        return 0
    _, flags, _qdcount, ancount, _nscount, _arcount = struct.unpack("!HHHHHH", response[:12])
    if (flags & 0x0200) != 0:
        return 0
    rcode = flags & 0x0F
    rrs = extract_rr_ttl_offsets(response)
    if rrs is None:
        return 0

    ans_ttls = [rttl for sec, _off, rttl in rrs if sec == 0]
    auth_ttls = [rttl for sec, _off, rttl in rrs if sec == 1]

    if rcode == RCODE_NOERROR:
        if ancount > 0:
            if not ans_ttls:
                return 0
            min_ans = min(ans_ttls)
            if min_ans <= 0:
                return 0
            return max(1, min(int(max_ttl), int(min_ans)))
        # NODATA (NOERROR with 0 answers)
        if auth_ttls:
            min_auth = min(auth_ttls)
            if min_auth <= 0:
                return 0
            return max(1, min(int(neg_ttl), int(min_auth)))
        return int(neg_ttl)

    if rcode == RCODE_NXDOMAIN:
        if auth_ttls:
            min_auth = min(auth_ttls)
            if min_auth <= 0:
                return 0
            return max(1, min(int(neg_ttl), int(min_auth)))
        return int(neg_ttl)

    return 0


class TTLCache:
    """Thread-safe bounded LRU+TTL cache that decrements wire RR TTLs on every cache hit."""

    def __init__(self, max_entries=1024, clock_fn=time.monotonic):
        self.max_entries = max(16, int(max_entries))
        self._clock = clock_fn
        self._lock = threading.Lock()
        self._store = OrderedDict()

    def get(self, key, txid=None):
        now = self._clock()
        with self._lock:
            item = self._store.get(key)
            if item is None:
                return None
            payload, inserted_at, orig_ttl, ttl_offsets = item
            elapsed_f = max(0.0, now - inserted_at)
            if elapsed_f >= orig_ttl:
                self._store.pop(key, None)
                return None
            self._store.move_to_end(key)

        elapsed = int(elapsed_f)
        out = bytearray(payload)
        if txid is not None and len(out) >= 12:
            struct.pack_into("!H", out, 0, txid & 0xFFFF)
        for off, orig_rr_ttl in ttl_offsets:
            if off + 4 <= len(out):
                rem = max(1, int(orig_rr_ttl) - elapsed) if orig_rr_ttl > 0 else 0
                struct.pack_into("!I", out, off, rem)
        return bytes(out)

    def put(self, key, payload, ttl_sec, ttl_offsets=None):
        if ttl_sec is None or ttl_sec <= 0:
            return
        if ttl_offsets is None:
            parsed = extract_rr_ttl_offsets(payload)
            if parsed is None:
                return
            ttl_offsets = tuple((off, orig) for _sec, off, orig in parsed)
        else:
            ttl_offsets = tuple(ttl_offsets)
        inserted_at = self._clock()
        with self._lock:
            self._store[key] = (bytes(payload), inserted_at, float(ttl_sec), ttl_offsets)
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
            # Parent directory (e.g. legacy /var/log under _proxy) may not permit rename().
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


_ORIG_HTTPS_CONNECTION = http.client.HTTPSConnection
_ORIG_HTTPS_CONNECT = http.client.HTTPSConnection.connect
_ORIG_HTTP_CONNECTION = http.client.HTTPConnection
_ORIG_HTTP_CONNECT = http.client.HTTPConnection.connect
_ORIG_CREATE_CONNECTION = socket.create_connection


class _DeadlineSocketWrapper:
    """
    Wraps a socket / SSLSocket / stream so EVERY underlying blocking call (connect, handshake,
    send/sendall, recv/recv_into, and makefile()->SocketIO->BufferedReader reads for HTTP status,
    headers, CONNECT tunnel headers, and chunked/fixed bodies) is bounded by a fixed absolute
    deadline.
    """

    def __init__(self, sock, deadline, clock_fn=time.monotonic):
        self._sock = sock
        self._deadline = float(deadline)
        self._clock = clock_fn
        self._io_refs = 0
        self._closed = False

    def _arm(self):
        sock = self._sock
        if sock is None:
            raise OSError("socket is closed")
        rem = self._deadline - self._clock()
        if rem <= 0.0:
            raise TimeoutError("DoH deadline exceeded")
        if hasattr(sock, "settimeout"):
            sock.settimeout(rem)
        return rem

    def _check_after(self):
        if self._clock() > self._deadline:
            raise TimeoutError("DoH deadline exceeded")

    def connect(self, address):
        self._arm()
        res = self._sock.connect(address)
        self._check_after()
        return res

    def do_handshake(self, *args, **kwargs):
        self._arm()
        res = self._sock.do_handshake(*args, **kwargs)
        self._check_after()
        return res

    def recv(self, bufsize, flags=0):
        self._arm()
        if flags:
            data = self._sock.recv(bufsize, flags)
        else:
            data = self._sock.recv(bufsize)
        self._check_after()
        return data

    def recv_into(self, buffer, nbytes=0, flags=0):
        self._arm()
        if hasattr(self._sock, "recv_into"):
            if flags:
                n = self._sock.recv_into(buffer, nbytes, flags)
            elif nbytes:
                n = self._sock.recv_into(buffer, nbytes)
            else:
                n = self._sock.recv_into(buffer)
        else:
            want = nbytes if nbytes else len(buffer)
            data = self._sock.recv(want, flags) if flags else self._sock.recv(want)
            n = len(data)
            buffer[:n] = data
        self._check_after()
        return n

    def send(self, data, flags=0):
        self._arm()
        if flags:
            n = self._sock.send(data, flags)
        else:
            n = self._sock.send(data)
        self._check_after()
        return n

    def sendall(self, data, flags=0):
        self._arm()
        if flags:
            res = self._sock.sendall(data, flags)
        else:
            res = self._sock.sendall(data)
        self._check_after()
        return res

    def settimeout(self, value):
        sock = self._sock
        if sock is None or not hasattr(sock, "settimeout"):
            return
        rem = self._deadline - self._clock()
        if rem <= 0.0:
            raise TimeoutError("DoH deadline exceeded")
        if value is None:
            eff = rem
        else:
            eff = min(float(value), rem)
            if eff <= 0.0:
                raise TimeoutError("DoH deadline exceeded")
        sock.settimeout(eff)

    def gettimeout(self):
        sock = self._sock
        if sock is not None and hasattr(sock, "gettimeout"):
            return sock.gettimeout()
        return max(0.0, self._deadline - self._clock())

    def fileno(self):
        sock = self._sock
        if sock is not None and hasattr(sock, "fileno"):
            return sock.fileno()
        return -1

    def detach(self):
        sock = self._sock
        self._sock = None
        self._closed = True
        return sock

    def _decref_socketios(self):
        if self._io_refs > 0:
            self._io_refs -= 1
        if self._closed and self._io_refs <= 0 and self._sock is not None:
            sock = self._sock
            self._sock = None
            try:
                sock.close()
            except Exception:
                pass

    def close(self):
        self._closed = True
        if self._io_refs <= 0 and self._sock is not None:
            sock = self._sock
            self._sock = None
            try:
                sock.close()
            except Exception:
                pass

    def makefile(self, mode="r", buffering=None, *, encoding=None, errors=None, newline=None):
        sock = self._sock
        if sock is None:
            raise OSError("socket is closed")
        # Support test mocks that only define makefile() without recv/recv_into
        if not (hasattr(sock, "recv_into") or hasattr(sock, "recv")):
            return sock.makefile(mode)
        if not set(mode) <= {"r", "w", "b"}:
            raise ValueError("invalid mode %r (only r, w, b allowed)" % (mode,))
        writing = "w" in mode
        reading = "r" in mode or not writing
        binary = "b" in mode
        rawmode = ""
        if reading:
            rawmode += "r"
        if writing:
            rawmode += "w"
        raw = socket.SocketIO(self, rawmode)
        self._io_refs += 1
        if buffering is None:
            buffering = -1
        if buffering < 0:
            buffering = io.DEFAULT_BUFFER_SIZE
        if buffering == 0:
            if not binary:
                raise ValueError("unbuffered streams must be binary")
            return raw
        if reading and writing:
            buf = io.BufferedRWPair(raw, raw, buffering)
        elif reading:
            buf = io.BufferedReader(raw, buffering)
        else:
            buf = io.BufferedWriter(raw, buffering)
        if binary:
            return buf
        text = io.TextIOWrapper(buf, encoding, errors, newline)
        text.mode = mode
        return text

    def __getattr__(self, name):
        sock = self._sock
        if sock is None:
            raise AttributeError(name)
        return getattr(sock, name)


class _DeadlineHTTPConnection(http.client.HTTPConnection):
    """HTTPConnection whose TCP connect and all subsequent socket I/O obey a fixed absolute deadline."""

    def __init__(self, host, port=None, timeout=socket._GLOBAL_DEFAULT_TIMEOUT, source_address=None, blocksize=8192, deadline=None, clock_fn=time.monotonic):
        super().__init__(host, port=port, timeout=timeout, source_address=source_address, blocksize=blocksize)
        self._clock = clock_fn
        if deadline is None:
            t_val = DEFAULT_TIMEOUT if timeout is socket._GLOBAL_DEFAULT_TIMEOUT or timeout is None else float(timeout)
            self._deadline = self._clock() + max(0.0, t_val)
        else:
            self._deadline = float(deadline)

    def _remaining_deadline(self):
        rem = self._deadline - self._clock()
        if rem <= 0.0:
            raise TimeoutError("DoH deadline exceeded")
        return rem

    def connect(self):
        if http.client.HTTPConnection.connect is not _ORIG_HTTP_CONNECT:
            http.client.HTTPConnection.connect(self)
            if self.sock is not None and not isinstance(self.sock, _DeadlineSocketWrapper):
                self.sock = _DeadlineSocketWrapper(self.sock, self._deadline, self._clock)
            return
        rem = self._remaining_deadline()
        create_fn = self._create_connection if self._create_connection is not _ORIG_CREATE_CONNECTION else socket.create_connection
        raw_sock = create_fn((self.host, self.port), rem, self.source_address)
        try:
            if self._clock() > self._deadline:
                raise TimeoutError("DoH TCP connect exceeded deadline")
            if hasattr(raw_sock, "setsockopt"):
                try:
                    raw_sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
                except OSError:
                    pass
            self.sock = _DeadlineSocketWrapper(raw_sock, self._deadline, self._clock)
        except Exception:
            try:
                raw_sock.close()
            except Exception:
                pass
            self.sock = None
            raise


class _DeadlineHTTPSConnection(http.client.HTTPSConnection):
    """HTTPSConnection enforcing a single absolute deadline across TCP connect, HTTP CONNECT tunnel, TLS wrap, and HTTP I/O."""

    def __init__(self, host, port=None, *, timeout=socket._GLOBAL_DEFAULT_TIMEOUT, source_address=None, context=None, blocksize=8192, deadline=None, clock_fn=time.monotonic):
        super().__init__(host, port=port, timeout=timeout, source_address=source_address, context=context, blocksize=blocksize)
        self._clock = clock_fn
        if deadline is None:
            t_val = DEFAULT_TIMEOUT if timeout is socket._GLOBAL_DEFAULT_TIMEOUT or timeout is None else float(timeout)
            self._deadline = self._clock() + max(0.0, t_val)
        else:
            self._deadline = float(deadline)

    def _remaining_deadline(self):
        rem = self._deadline - self._clock()
        if rem <= 0.0:
            raise TimeoutError("DoH deadline exceeded")
        return rem

    def connect(self):
        # Preserve compatibility with tests that patch http.client.HTTPSConnection.connect directly
        if http.client.HTTPSConnection.connect is not _ORIG_HTTPS_CONNECT:
            http.client.HTTPSConnection.connect(self)
            if self.sock is not None and not isinstance(self.sock, _DeadlineSocketWrapper):
                self.sock = _DeadlineSocketWrapper(self.sock, self._deadline, self._clock)
            return

        rem = self._remaining_deadline()
        create_fn = self._create_connection if self._create_connection is not _ORIG_CREATE_CONNECTION else socket.create_connection
        raw_sock = create_fn((self.host, self.port), rem, self.source_address)
        try:
            if self._clock() > self._deadline:
                raise TimeoutError("DoH TCP connect exceeded deadline")
            if hasattr(raw_sock, "setsockopt"):
                try:
                    raw_sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
                except OSError:
                    pass

            if self._tunnel_host:
                tunnel_sock = _DeadlineSocketWrapper(raw_sock, self._deadline, self._clock)
                self.sock = tunnel_sock
                try:
                    self._tunnel()
                finally:
                    detached = tunnel_sock.detach()
                    if detached is not None:
                        raw_sock = detached
                    self.sock = None

            rem = self._remaining_deadline()
            if hasattr(raw_sock, "settimeout"):
                raw_sock.settimeout(rem)
            server_hostname = self._tunnel_host if self._tunnel_host else self.host
            tls_sock = self._context.wrap_socket(raw_sock, server_hostname=server_hostname)
            raw_sock = None
            try:
                if self._clock() > self._deadline:
                    raise TimeoutError("DoH TLS handshake exceeded deadline")
                self.sock = _DeadlineSocketWrapper(tls_sock, self._deadline, self._clock)
            except Exception:
                try:
                    tls_sock.close()
                except Exception:
                    pass
                self.sock = None
                raise
        except Exception:
            if raw_sock is not None:
                try:
                    raw_sock.close()
                except Exception:
                    pass
            self.sock = None
            raise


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
        total_budget=DEFAULT_TOTAL_BUDGET,
        primary_retry_sec=DEFAULT_PRIMARY_RETRY_SEC,
        cache_max=1024,
        status_file="",
        internal_suffixes=None,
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
        self.total_budget = max(self.timeout, float(total_budget))
        self.primary_retry_sec = max(0.0, float(primary_retry_sec))
        self.status_file = str(status_file or "").strip()
        self.internal_suffixes = INTERNAL_SUFFIXES if internal_suffixes is None else tuple(internal_suffixes)
        self.verbose = bool(verbose)
        self.logger = logger
        self._clock = clock_fn
        self.cache = TTLCache(max_entries=cache_max, clock_fn=clock_fn)
        self.ssl_ctx = ssl.create_default_context()
        self._pref_lock = threading.Lock()
        self._preferred_idx = 0
        self._failover_since = None
        self._last_primary_probe = None

        self._status_lock = threading.Lock()
        self._status_seq = 0
        self._last_updated_ms = 0
        self._consecutive_failures = 0
        self._health_status = "starting"
        self._last_health_snapshot = None

    def publish_initial_health(self):
        """Publish initial 'ok' health status only if still ('starting', seq == 0)."""
        with self._pref_lock:
            with self._status_lock:
                if self._health_status != "starting" or self._status_seq != 0:
                    if self._last_health_snapshot is not None:
                        return dict(self._last_health_snapshot)
                    return {
                        "status": self._health_status,
                        "preferred_upstream_index": int(self._preferred_idx),
                        "consecutive_failures": int(self._consecutive_failures),
                        "seq": int(self._status_seq),
                        "updated_at_ms": int(self._last_updated_ms),
                    }
                return self._record_health_locked(ok=True, preferred_idx=self._preferred_idx)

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

    def _record_health_locked(self, ok, preferred_idx):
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

    def _record_health(self, ok, preferred_idx):
        with self._status_lock:
            return self._record_health_locked(ok, preferred_idx)

    def get_health_status(self):
        with self._pref_lock:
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
                deadline = self._clock() + timeout
                sock.settimeout(timeout)
                sock.connect((host, port))
                rem = deadline - self._clock()
                if rem <= 0.0:
                    return None
                sock.settimeout(rem)
                sock.sendall(struct.pack("!H", len(packet)) + packet)
                hdr = _recv_exact(sock, 2, deadline=deadline, clock_fn=self._clock)
                if not hdr:
                    return None
                resp_len = struct.unpack("!H", hdr)[0]
                if resp_len < 12 or resp_len > 65535:
                    return None
                return _recv_exact(sock, resp_len, deadline=deadline, clock_fn=self._clock)
            except (OSError, TimeoutError):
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

    def _enforce_conn_deadline(self, conn, hop_deadline, resp=None):
        rem = hop_deadline - self._clock()
        if rem <= 0.0:
            raise TimeoutError("DoH hop deadline exceeded")
        if conn is not None:
            conn.timeout = rem
            sock = getattr(conn, "sock", None)
            if sock is not None and hasattr(sock, "settimeout"):
                sock.settimeout(rem)
        if resp is not None:
            fp = getattr(resp, "fp", None)
            raw = getattr(fp, "raw", None) if fp is not None else None
            rsock = getattr(raw, "_sock", None) if raw is not None else None
            if rsock is not None and hasattr(rsock, "settimeout"):
                rsock.settimeout(rem)
        return rem

    def _read_doh_body_with_deadline(self, conn, resp, hop_deadline, max_bytes=65536):
        self._enforce_conn_deadline(conn, hop_deadline, resp=resp)
        if isinstance(resp, http.client.HTTPResponse):
            buf = bytearray()
            while len(buf) < max_bytes:
                self._enforce_conn_deadline(conn, hop_deadline, resp=resp)
                want = min(4096, max_bytes - len(buf))
                chunk = resp.read1(want)
                if self._clock() > hop_deadline:
                    raise TimeoutError("DoH body read exceeded hop deadline")
                if not chunk:
                    break
                buf.extend(chunk)
                if not resp.chunked and resp.length == 0:
                    break
            # Reject incomplete HTTP bodies when Content-Length was not satisfied before EOF
            if not resp.chunked and resp.length is not None and resp.length > 0:
                return None
            return bytes(buf)
        body = resp.read(max_bytes)
        if self._clock() > hop_deadline:
            raise TimeoutError("DoH body read exceeded hop deadline")
        return body

    def _query_doh_single(self, doh_url, wire_query, timeout=None):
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
        req_timeout = self.timeout if timeout is None else max(0.05, float(timeout))
        hop_deadline = self._clock() + req_timeout
        conn = None
        resp = None
        try:
            rem = self._enforce_conn_deadline(None, hop_deadline)
            if scheme == "https":
                if http.client.HTTPSConnection is _ORIG_HTTPS_CONNECTION:
                    conn = _DeadlineHTTPSConnection(
                        self.proxy_host,
                        self.proxy_port,
                        timeout=rem,
                        context=self.ssl_ctx,
                        deadline=hop_deadline,
                        clock_fn=self._clock,
                    )
                else:
                    conn = http.client.HTTPSConnection(
                        self.proxy_host,
                        self.proxy_port,
                        timeout=rem,
                        context=self.ssl_ctx,
                    )
                tunnel_hdrs = {}
                if self.proxy_auth_header:
                    tunnel_hdrs["Proxy-Authorization"] = self.proxy_auth_header
                conn.set_tunnel(target_host, target_port, headers=tunnel_hdrs or None)
                conn.connect()
                if getattr(conn, "sock", None) is not None and not isinstance(conn.sock, _DeadlineSocketWrapper):
                    conn.sock = _DeadlineSocketWrapper(conn.sock, hop_deadline, self._clock)
                self._enforce_conn_deadline(conn, hop_deadline)
                conn.request("POST", path, body=wire_query, headers=headers)
            elif scheme == "http":
                if http.client.HTTPConnection is _ORIG_HTTP_CONNECTION:
                    conn = _DeadlineHTTPConnection(
                        self.proxy_host,
                        self.proxy_port,
                        timeout=rem,
                        deadline=hop_deadline,
                        clock_fn=self._clock,
                    )
                else:
                    conn = http.client.HTTPConnection(
                        self.proxy_host,
                        self.proxy_port,
                        timeout=rem,
                    )
                if self.proxy_auth_header:
                    headers["Proxy-Authorization"] = self.proxy_auth_header
                conn.connect()
                if getattr(conn, "sock", None) is not None and not isinstance(conn.sock, _DeadlineSocketWrapper):
                    conn.sock = _DeadlineSocketWrapper(conn.sock, hop_deadline, self._clock)
                self._enforce_conn_deadline(conn, hop_deadline)
                conn.request("POST", doh_url, body=wire_query, headers=headers)
            else:
                return None

            self._enforce_conn_deadline(conn, hop_deadline)
            resp = conn.getresponse()
            if self._clock() > hop_deadline:
                raise TimeoutError("DoH response headers exceeded hop deadline")
            body = self._read_doh_body_with_deadline(conn, resp, hop_deadline, max_bytes=65536)
            if body is None:
                self._log("DoH {} rejected truncated HTTP body".format(doh_url))
                return None
            ctype = ""
            if hasattr(resp, "getheader"):
                val = resp.getheader("Content-Type")
                if isinstance(val, str):
                    ctype = val
            if not ctype and hasattr(resp, "headers") and resp.headers is not None:
                val = resp.headers.get("Content-Type")
                if isinstance(val, str):
                    ctype = val
            media_type = ctype.split(";", 1)[0].strip().lower()
            if resp.status == 200 and media_type == "application/dns-message" and len(body) >= 12:
                return body
            self._log(
                "DoH {} rejected HTTP {} Content-Type={!r} len={}".format(
                    doh_url, resp.status, media_type or ctype, len(body)
                )
            )
            return None
        except Exception as e:
            self._log("DoH {} error: {}".format(doh_url, e))
            return None
        finally:
            if resp is not None:
                try:
                    resp.close()
                except Exception:
                    pass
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
        deadline = now + self.total_budget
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
            remaining = deadline - self._clock()
            if remaining <= 0.05:
                self._log("DoH overall request budget (%.2fs) exhausted" % self.total_budget)
                break
            hop_timeout = min(self.timeout, remaining)
            resp = self._query_doh_single(self.doh_urls[idx], wire_req, timeout=hop_timeout)
            if self._clock() > deadline:
                self._log("DoH response discarded after total budget (%.2fs) expired" % self.total_budget)
                break
            if resp is None:
                continue
            valid, rcode = validate_doh_response(wire_req, resp)
            if not valid:
                self._log("DoH upstream[{}] returned invalid DNS response/question; failing over".format(idx))
                continue
            if rcode in FAILOVER_RCODES:
                self._log("DoH upstream[{}] returned RCODE={}; failing over".format(idx, rcode))
                continue
            done_ts = self._clock()
            if done_ts > deadline:
                self._log("DoH response discarded after total budget (%.2fs) expired" % self.total_budget)
                break
            # Keep _preferred_idx update and status publication under unified lock order (_pref_lock -> _status_lock).
            with self._pref_lock:
                self._preferred_idx = idx
                if idx == 0:
                    self._failover_since = None
                    self._last_primary_probe = None
                elif self._failover_since is None:
                    self._failover_since = done_ts
                    self._last_primary_probe = done_ts
                self._record_health(ok=True, preferred_idx=self._preferred_idx)
            return resp

        with self._pref_lock:
            self._record_health(ok=False, preferred_idx=self._preferred_idx)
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

        # RFC 6761: Answer `localhost` A queries directly on loopback (zero external or Docker DNS hops).
        if qname == "localhost" and qtype == QTYPE_A and qclass == 1:
            return build_localhost_a_response(packet, q_end, ttl=60)

        # Route single-label names (e.g. `mihomo`) & authorized internal domains to Docker embedded DNS.
        if is_internal_domain(qname, internal_suffixes=self.internal_suffixes):
            resp = self.forward_docker_dns(packet, use_tcp=use_tcp)
            if resp is not None:
                return patch_txid(resp, txid)
            return build_empty_response(packet, q_end, rcode=RCODE_SERVFAIL)

        # Public FQDN: query-flag-aware bounded decrementing-TTL cache (never share RD=0 with RD=1).
        cache_key = (qname, qtype, qclass, q["rd"], q["cd"], q["do"])
        cacheable_query = q["rd"] == 1
        if cacheable_query:
            cached = self.cache.get(cache_key, txid=txid)
            if cached is not None:
                return cached

        resp = self.query_doh(packet)
        if resp is None:
            return build_empty_response(packet, q_end, rcode=RCODE_SERVFAIL)

        if cacheable_query:
            ttl = extract_min_ttl(resp)
            if ttl > 0:
                self.cache.put(cache_key, resp, ttl)
        return patch_txid(resp, txid)


def _recv_exact(sock, count, deadline=None, clock_fn=time.monotonic):
    buf = bytearray()
    while len(buf) < count:
        if deadline is not None:
            remaining = deadline - clock_fn()
            if remaining <= 0.0:
                raise TimeoutError("DNS TCP frame deadline exceeded")
            sock.settimeout(remaining)
        chunk = sock.recv(count - len(buf))
        if not chunk:
            return None
        buf.extend(chunk)
    return bytes(buf)


class _FixedWorkerPool:
    """
    Pre-started fixed worker pool backed by a strictly bounded `queue.Queue(maxsize=max_inflight)`.
    - Starts all `max_workers` threads and verifies readiness before returning from `start()`.
    - If ANY worker thread fails to start, immediately revokes already-started threads and raises.
    - `submit_nowait()` never blocks and never exceeds `max_inflight` (running + queued).
    - `shutdown(timeout)` drains unstarted tasks, sends sentinels, and joins within bounded timeout.
    """

    def __init__(self, max_workers=DEFAULT_MAX_WORKERS, max_inflight=48, thread_name_prefix="dns-w"):
        self.max_workers = max(1, int(max_workers))
        self.max_inflight = max(1, int(max_inflight))
        self.thread_name_prefix = str(thread_name_prefix)
        self._queue = queue.Queue(maxsize=self.max_inflight)
        self._lock = threading.Lock()
        self._inflight = 0
        self._closing = False
        self._threads = []

    def _worker_loop(self, started_ev):
        started_ev.set()
        while True:
            item = self._queue.get()
            if item is None:
                return
            fn, args, _on_drop = item
            try:
                fn(*args)
            finally:
                with self._lock:
                    self._inflight = max(0, self._inflight - 1)

    def start(self, startup_timeout=5.0):
        started_threads = []
        started_events = []
        self._closing = False
        try:
            for i in range(self.max_workers):
                ev = threading.Event()
                t = threading.Thread(
                    target=self._worker_loop,
                    args=(ev,),
                    name="{}-{}".format(self.thread_name_prefix, i),
                    daemon=True,
                )
                t.start()
                started_threads.append(t)
                started_events.append(ev)

            deadline = time.monotonic() + float(startup_timeout)
            for ev in started_events:
                rem = max(0.01, deadline - time.monotonic())
                if not ev.wait(timeout=rem):
                    raise RuntimeError("worker thread failed startup confirmation handshake")
        except Exception:
            self._threads = started_threads
            self.shutdown(timeout=2.0)
            raise
        self._threads = started_threads
        return len(self._threads)

    def submit_nowait(self, fn, args=(), on_drop=None):
        with self._lock:
            if self._closing or self._inflight >= self.max_inflight:
                return False
            self._inflight += 1
        try:
            self._queue.put_nowait((fn, args, on_drop))
            return True
        except queue.Full:
            with self._lock:
                self._inflight = max(0, self._inflight - 1)
            return False

    @property
    def qsize(self):
        return self._queue.qsize()

    @property
    def inflight(self):
        with self._lock:
            return self._inflight

    def shutdown(self, timeout=2.0):
        with self._lock:
            self._closing = True
        # Drop any unstarted tasks immediately so pending sockets close cleanly.
        dropped = []
        while True:
            try:
                item = self._queue.get_nowait()
            except queue.Empty:
                break
            if item is not None:
                dropped.append(item)
                with self._lock:
                    self._inflight = max(0, self._inflight - 1)
        for _fn, _args, on_drop in dropped:
            if on_drop is not None:
                try:
                    on_drop()
                except Exception:
                    pass

        threads = list(self._threads)
        for _ in threads:
            try:
                self._queue.put_nowait(None)
            except queue.Full:
                try:
                    self._queue.put(None, timeout=0.05)
                except queue.Full:
                    pass

        deadline = time.monotonic() + max(0.1, float(timeout))
        for t in threads:
            rem = max(0.0, deadline - time.monotonic())
            t.join(timeout=rem)
        self._threads = []


class _BoundedPoolMixin:
    """Dispatches requests onto a pre-started `_FixedWorkerPool` with strict bounded inflight cap."""

    worker_pool = None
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

    def process_request(self, request, client_address):
        pool = self.worker_pool
        if pool is None:
            self._record_overload_drop()
            self._on_overload(request, client_address)
            return
        accepted = pool.submit_nowait(
            self._run_pooled,
            args=(request, client_address),
            on_drop=lambda r=request, c=client_address: self._on_overload(r, c),
        )
        if not accepted:
            self._record_overload_drop()
            self._on_overload(request, client_address)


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

    def _on_overload(self, request, client_address):
        # Best-effort non-blocking SERVFAIL if query is already buffered; never block accept loop.
        try:
            request.setblocking(False)
            hdr = request.recv(2)
            if hdr and len(hdr) == 2:
                msg_len = struct.unpack("!H", hdr)[0]
                if 12 <= msg_len <= 4096:
                    data = request.recv(msg_len)
                    if data and len(data) >= 12:
                        q = parse_dns_question(data)
                        q_end = q["q_end"] if q is not None else 12
                        resp = build_empty_response(data, q_end, rcode=RCODE_SERVFAIL)
                        if resp:
                            request.sendall(struct.pack("!H", len(resp)) + resp)
        except OSError:
            pass
        self.shutdown_request(request)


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
            clock_fn = getattr(resolver, "_clock", time.monotonic)
            tcp_timeout = min(max(resolver.timeout, 1.0), 5.0)
            try:
                for _ in range(32):
                    frame_deadline = clock_fn() + tcp_timeout
                    hdr = _recv_exact(self.request, 2, deadline=frame_deadline, clock_fn=clock_fn)
                    if not hdr:
                        break
                    msg_len = struct.unpack("!H", hdr)[0]
                    if msg_len < 12 or msg_len > 65535:
                        break
                    data = _recv_exact(self.request, msg_len, deadline=frame_deadline, clock_fn=clock_fn)
                    if not data:
                        break
                    resp = resolver.resolve(data, use_tcp=True)
                    if resp:
                        self.request.settimeout(tcp_timeout)
                        self.request.sendall(struct.pack("!H", len(resp)) + resp)
            except (OSError, TimeoutError):
                pass

    return TCPHandler


class LocalDoHDNSServer:
    """Manages paired UDP + TCP DNS listeners backed by a pre-started bounded worker pool."""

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
        self.max_inflight = self.max_workers + self.max_queue
        self.logger = logger
        self.udp_server = None
        self.tcp_server = None
        self.bound_port = None
        self._threads = []
        self._pool = None
        self._drop_lock = threading.Lock()

    def start(self):
        # P1-03: Pre-start ALL fixed worker threads BEFORE binding sockets or publishing ready.
        pool = _FixedWorkerPool(
            max_workers=self.max_workers,
            max_inflight=self.max_inflight,
            thread_name_prefix="dns-w",
        )
        pool.start()
        self._pool = pool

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
                    srv.worker_pool = self._pool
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
            self._pool.shutdown(timeout=2.0)
            self._pool = None
            raise last_err or OSError("Failed to bind DNS stub")

        for name, srv in (("dns-udp", self.udp_server), ("dns-tcp", self.tcp_server)):
            t = threading.Thread(target=srv.serve_forever, kwargs={"poll_interval": 0.2}, name=name, daemon=True)
            t.start()
            self._threads.append(t)
        if hasattr(self.resolver, "publish_initial_health"):
            self.resolver.publish_initial_health()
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
        if self._pool is not None:
            try:
                self._pool.shutdown(timeout=2.0)
            except Exception:
                pass
            self._pool = None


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
    ap.add_argument(
        "--internal-suffixes",
        default=os.environ.get("ORCA_DNS_INTERNAL_SUFFIXES", ",".join(DEFAULT_INTERNAL_SUFFIXES)),
        help="Comma-separated authorized internal suffixes aligned with NO_PROXY (default: .internal,.local)",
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
        "--total-budget",
        type=float,
        default=_env_float("ORCA_DNS_TOTAL_BUDGET", DEFAULT_TOTAL_BUDGET),
        help="Overall per-request DoH deadline across all upstreams (default: 6.0, env: ORCA_DNS_TOTAL_BUDGET)",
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
        help="Pre-started fixed worker thread pool size (default: 16, env: ORCA_DNS_MAX_WORKERS)",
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
    harden_core_dumps(disable_dumpable=True)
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
    internal_suffixes = parse_internal_suffixes(args.internal_suffixes)
    resolver = ProxyAwareDoHResolver(
        proxy_url=args.proxy,
        doh_urls=doh_urls,
        docker_dns=docker_dns,
        disable_aaaa=args.disable_aaaa,
        disable_type65=args.disable_type65,
        timeout=args.timeout,
        total_budget=args.total_budget,
        primary_retry_sec=args.primary_retry_sec,
        cache_max=args.cache_max,
        status_file=args.status_file,
        internal_suffixes=internal_suffixes,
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
        "listening on %s:%d (UDP+TCP) | proxy=%s | docker_dns=%s:%d | timeout=%.1fs | budget=%.1fs | primary_retry=%ds | disable_aaaa=%s | disable_type65=%s | max_workers=%d | max_inflight=%d",
        args.listen,
        bound_port,
        args.proxy,
        docker_dns[0],
        docker_dns[1],
        resolver.timeout,
        resolver.total_budget,
        int(resolver.primary_retry_sec),
        args.disable_aaaa,
        args.disable_type65,
        server.max_workers,
        server.max_inflight,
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
