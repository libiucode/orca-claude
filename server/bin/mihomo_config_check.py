#!/usr/bin/env python3
"""
mihomo_config_check.py — Zero-dependency Mihomo / Clash YAML proxy preflight validator
and `hosts:` domain-mapping resolver (Python 3.8+ stdlib only).

Aligned with Claude-Cage v0.2.7-rc / PR #1831 (c7fa844b):
  1. Fake-IP & illegal dial target blocking:
     - Rejects proxy `server` and `hosts:` targets in Clash Fake-IP range 198.18.0.0/15,
       empty addresses, unspecified (0.0.0.0 / ::), link-local (169.254.0.0/16 / fe80::/10),
       multicast, and unauthorized loopback (127.0.0.0/8 / ::1 / localhost).
  2. Literal-IP TLS SNI / WebSocket Host completeness checks:
     - Warns when TLS-enabled proxy nodes (trojan, vless, vmess, anytls, tuic, hysteria,
       hysteria2, tls-enabled http) use a literal IPv4/IPv6 `server` without explicit
       `sni` / `servername` (or `ws-opts.headers.Host` for `network: ws`).
     - Warns explicitly when `socks5` with `tls: true` uses or is rewritten to a literal IP,
       because TLS certificate hostname cannot be preserved separately.
  3. Clash `hosts:` resolution & `preserve_server_name` helper:
     - Precedence: exact match > `+.domain` > `*.domain` > `.domain` (longest suffix wins).
     - Enforces max 32 hops and detects cycles.
     - Prefers the first valid global unicast IPv4 from multi-IP lists to avoid unintended IPv6.
     - Automatically preserves original domain into `sni` / `servername` / `ws-opts.headers.Host`
       when rewriting `server` to a resolved IP, without overwriting non-empty user values.
"""
import argparse
import copy
import ipaddress
import json
import os
import pathlib
import sys

MAX_HOSTS_HOPS = 32
FAKE_IP_NET = ipaddress.IPv4Network("198.18.0.0/15")
RFC1918_NETS = (
    ipaddress.IPv4Network("10.0.0.0/8"),
    ipaddress.IPv4Network("172.16.0.0/12"),
    ipaddress.IPv4Network("192.168.0.0/16"),
)
CGNAT_NET = ipaddress.IPv4Network((0x64400000, 10))  # RFC 6598 shared address space (/10)
UNSPEC_V4_NET = ipaddress.IPv4Network("0.0.0.0/8")
RESERVED_V4_NET = ipaddress.IPv4Network("240.0.0.0/4")

IMPLICIT_TLS_TYPES = frozenset({"trojan", "anytls", "tuic", "hysteria", "hysteria2"})
OPTIONAL_TLS_SNI_TYPES = frozenset({"vless", "vmess", "http"})
SNI_FIELD_BY_TYPE = {
    "trojan": "sni",
    "anytls": "sni",
    "tuic": "sni",
    "hysteria": "sni",
    "hysteria2": "sni",
    "http": "sni",
    "vless": "servername",
    "vmess": "servername",
}


# ---------------------------------------------------------------------------
# Minimal zero-dependency YAML subset parser for Mihomo / Clash configs
# ---------------------------------------------------------------------------

def _strip_yaml_comment(line):
    in_sq = False
    in_dq = False
    i = 0
    n = len(line)
    while i < n:
        ch = line[i]
        if ch == "\\" and in_dq and i + 1 < n:
            i += 2
            continue
        if ch == "'" and not in_dq:
            in_sq = not in_sq
        elif ch == '"' and not in_sq:
            in_dq = not in_dq
        elif ch == "#" and not in_sq and not in_dq:
            if i == 0 or line[i - 1] in (" ", "\t"):
                return line[:i].rstrip()
        i += 1
    return line.rstrip()


def _split_flow_items(inner):
    items = []
    buf = []
    depth = 0
    in_sq = False
    in_dq = False
    i = 0
    n = len(inner)
    while i < n:
        ch = inner[i]
        if ch == "\\" and in_dq and i + 1 < n:
            buf.append(ch)
            buf.append(inner[i + 1])
            i += 2
            continue
        if ch == "'" and not in_dq:
            in_sq = not in_sq
            buf.append(ch)
        elif ch == '"' and not in_sq:
            in_dq = not in_dq
            buf.append(ch)
        elif not in_sq and not in_dq:
            if ch in "{[":
                depth += 1
                buf.append(ch)
            elif ch in "}]":
                depth = max(0, depth - 1)
                buf.append(ch)
            elif ch == "," and depth == 0:
                items.append("".join(buf).strip())
                buf = []
            else:
                buf.append(ch)
        else:
            buf.append(ch)
        i += 1
    tail = "".join(buf).strip()
    if tail:
        items.append(tail)
    return items


def _find_mapping_colon(text):
    """Return index of key: value separator colon outside quotes/brackets, or -1."""
    in_sq = False
    in_dq = False
    depth = 0
    i = 0
    n = len(text)
    while i < n:
        ch = text[i]
        if ch == "\\" and in_dq and i + 1 < n:
            i += 2
            continue
        if ch == "'" and not in_dq:
            in_sq = not in_sq
        elif ch == '"' and not in_sq:
            in_dq = not in_dq
        elif not in_sq and not in_dq:
            if ch in "{[":
                depth += 1
            elif ch in "}]":
                depth = max(0, depth - 1)
            elif ch == ":" and depth == 0:
                if i + 1 == n or text[i + 1] in (" ", "\t"):
                    return i
        i += 1
    return -1


def _parse_scalar(raw):
    s = raw.strip()
    if not s:
        return ""
    if (s.startswith("{") and s.endswith("}")) or (s.startswith("[") and s.endswith("]")):
        return _parse_flow(s)
    if len(s) >= 2 and s[0] == '"' and s[-1] == '"':
        try:
            return json.loads(s)
        except ValueError:
            return s[1:-1]
    if len(s) >= 2 and s[0] == "'" and s[-1] == "'":
        return s[1:-1].replace("''", "'")
    low = s.lower()
    if low in ("null", "~"):
        return None
    if low == "true":
        return True
    if low == "false":
        return False
    if s.isdigit() or (s.startswith("-") and s[1:].isdigit()):
        try:
            return int(s)
        except ValueError:
            pass
    return s


def _parse_flow(text):
    s = text.strip()
    if s.startswith("[") and s.endswith("]"):
        inner = s[1:-1].strip()
        if not inner:
            return []
        return [_parse_scalar(it) for it in _split_flow_items(inner)]
    if s.startswith("{") and s.endswith("}"):
        inner = s[1:-1].strip()
        if not inner:
            return {}
        out = {}
        for part in _split_flow_items(inner):
            cidx = _find_mapping_colon(part)
            if cidx < 0:
                continue
            k = str(_parse_scalar(part[:cidx]))
            v = _parse_scalar(part[cidx + 1:])
            out[k] = v
        return out
    return _parse_scalar(s)


def _preprocess_lines(text):
    out = []
    for raw in (text or "").splitlines():
        cleaned = _strip_yaml_comment(raw)
        if not cleaned.strip():
            continue
        if cleaned.strip() in ("---", "..."):
            continue
        indent = len(cleaned) - len(cleaned.lstrip(" "))
        out.append((indent, cleaned.lstrip(" ")))
    return out


def _parse_block(lines, idx, base_indent):
    if idx >= len(lines):
        return None, idx
    indent, content = lines[idx]
    if indent < base_indent:
        return None, idx
    if content == "-" or content.startswith("- "):
        return _parse_seq(lines, idx, indent)
    if _find_mapping_colon(content) >= 0:
        return _parse_map(lines, idx, indent)
    return _parse_scalar(content), idx + 1


def _parse_seq(lines, idx, seq_indent):
    arr = []
    n = len(lines)
    while idx < n:
        indent, content = lines[idx]
        if indent < seq_indent:
            break
        if indent > seq_indent or not (content == "-" or content.startswith("- ")):
            break
        rest = content[1:].lstrip(" ") if len(content) > 1 else ""
        if not rest:
            idx += 1
            if idx < n and lines[idx][0] > seq_indent:
                val, idx = _parse_block(lines, idx, lines[idx][0])
                arr.append(val)
            else:
                arr.append(None)
            continue
        if rest.startswith("{") or rest.startswith("["):
            arr.append(_parse_flow(rest))
            idx += 1
            continue
        cidx = _find_mapping_colon(rest)
        if cidx >= 0:
            # Inline mapping starting on the `- ` line
            item_indent = seq_indent + (len(content) - len(rest))
            k = str(_parse_scalar(rest[:cidx]))
            v_raw = rest[cidx + 1:].strip()
            item = {}
            idx += 1
            if v_raw:
                item[k] = _parse_scalar(v_raw)
            elif idx < n and lines[idx][0] > item_indent:
                val, idx = _parse_block(lines, idx, lines[idx][0])
                item[k] = val
            else:
                item[k] = None
            while idx < n and lines[idx][0] >= item_indent:
                sub_ind, sub_txt = lines[idx]
                if sub_ind != item_indent:
                    break
                if sub_txt == "-" or sub_txt.startswith("- "):
                    break
                scidx = _find_mapping_colon(sub_txt)
                if scidx < 0:
                    break
                sk = str(_parse_scalar(sub_txt[:scidx]))
                sv_raw = sub_txt[scidx + 1:].strip()
                idx += 1
                if sv_raw:
                    item[sk] = _parse_scalar(sv_raw)
                elif idx < n and lines[idx][0] > item_indent:
                    val, idx = _parse_block(lines, idx, lines[idx][0])
                    item[sk] = val
                else:
                    item[sk] = None
            arr.append(item)
        else:
            arr.append(_parse_scalar(rest))
            idx += 1
    return arr, idx


def _parse_map(lines, idx, map_indent):
    obj = {}
    n = len(lines)
    while idx < n:
        indent, content = lines[idx]
        if indent < map_indent:
            break
        if indent > map_indent:
            break
        if content == "-" or content.startswith("- "):
            break
        cidx = _find_mapping_colon(content)
        if cidx < 0:
            break
        k = str(_parse_scalar(content[:cidx]))
        v_raw = content[cidx + 1:].strip()
        idx += 1
        if v_raw:
            obj[k] = _parse_scalar(v_raw)
        elif idx < n and (
            lines[idx][0] > map_indent
            or (lines[idx][0] == map_indent and (lines[idx][1] == "-" or lines[idx][1].startswith("- ")))
        ):
            val, idx = _parse_block(lines, idx, lines[idx][0])
            obj[k] = val
        else:
            obj[k] = None
    return obj, idx


def load_yaml_text(text):
    """Parse Mihomo/Clash YAML text into Python objects using stdlib only."""
    lines = _preprocess_lines(text)
    if not lines:
        return {}
    val, _ = _parse_block(lines, 0, lines[0][0])
    return val if isinstance(val, dict) else {}


# ---------------------------------------------------------------------------
# IP & dial-target classification
# ---------------------------------------------------------------------------

def _strip_brackets(host):
    s = str(host or "").strip()
    if s.startswith("[") and s.endswith("]"):
        return s[1:-1].strip()
    return s


def parse_ip_literal(host):
    """Return ipaddress.IPv4Address / IPv6Address if host is a literal IP, else None."""
    s = _strip_brackets(host)
    if not s:
        return None
    try:
        return ipaddress.ip_address(s)
    except ValueError:
        return None


def _unwrap_v4(addr):
    if isinstance(addr, ipaddress.IPv4Address):
        return addr
    if isinstance(addr, ipaddress.IPv6Address) and addr.ipv4_mapped is not None:
        return addr.ipv4_mapped
    return None


def classify_dial_target(target, allow_loopback=False):
    """Validate a proxy server or `hosts:` target address.

    Returns (ok: bool, code: str, message: str).
    """
    raw = str(target or "").strip()
    if not raw:
        return False, "empty_server", "proxy server / host target is empty"
    norm = raw.lower().rstrip(".")
    if norm == "localhost":
        if allow_loopback:
            return True, "ok", ""
        return False, "loopback_target", "unauthorized loopback target 'localhost'"

    addr = parse_ip_literal(raw)
    if addr is None:
        # Domain name — check basic hygiene (no whitespace/control chars)
        if any(c.isspace() or ord(c) < 32 for c in raw):
            return False, "invalid_hostname", "invalid whitespace or control characters in target"
        return True, "ok", ""

    v4 = _unwrap_v4(addr)
    if v4 is not None:
        if v4 in FAKE_IP_NET:
            return False, "fake_ip_target", "target {} falls inside Clash Fake-IP range 198.18.0.0/15".format(raw)
        if v4.is_unspecified or v4 in UNSPEC_V4_NET:
            return False, "unspecified_target", "target {} is an unspecified IPv4 address".format(raw)
        if v4.is_loopback:
            if allow_loopback:
                return True, "ok", ""
            return False, "loopback_target", "unauthorized loopback target {}".format(raw)
        if v4.is_link_local:
            return False, "link_local_target", "target {} is a link-local IPv4 address".format(raw)
        if v4.is_multicast:
            return False, "multicast_target", "target {} is a multicast address".format(raw)
        return True, "ok", ""

    # Pure IPv6
    if addr.is_unspecified:
        return False, "unspecified_target", "target {} is an unspecified IPv6 address".format(raw)
    if addr.is_loopback:
        if allow_loopback:
            return True, "ok", ""
        return False, "loopback_target", "unauthorized loopback target {}".format(raw)
    if addr.is_link_local:
        return False, "link_local_target", "target {} is a link-local IPv6 address".format(raw)
    if addr.is_multicast:
        return False, "multicast_target", "target {} is a multicast IPv6 address".format(raw)
    return True, "ok", ""


def is_global_unicast_ipv4(ip_str):
    """True for routable global unicast IPv4 (including RFC 5737 doc ranges; excluding Fake-IP/RFC1918/loopback/link-local)."""
    addr = parse_ip_literal(ip_str)
    if addr is None:
        return False
    v4 = _unwrap_v4(addr)
    if v4 is None:
        return False
    if v4 in FAKE_IP_NET:
        return False
    if v4.is_loopback or v4.is_link_local or v4.is_multicast or v4.is_unspecified:
        return False
    if v4 in UNSPEC_V4_NET or v4 in CGNAT_NET or v4 in RESERVED_V4_NET:
        return False
    for net in RFC1918_NETS:
        if v4 in net:
            return False
    return True


def is_global_unicast_ipv6(ip_str):
    addr = parse_ip_literal(ip_str)
    if not isinstance(addr, ipaddress.IPv6Address):
        return False
    if addr.ipv4_mapped is not None:
        return False
    if addr.is_loopback or addr.is_link_local or addr.is_multicast or addr.is_unspecified:
        return False
    if addr in ipaddress.IPv6Network("fc00::/7"):
        return False
    return True


# ---------------------------------------------------------------------------
# Clash `hosts:` pattern matching & resolution
# ---------------------------------------------------------------------------

def _norm_host(h):
    return _strip_brackets(str(h or "")).strip().lower().rstrip(".")


def match_hosts_entry(hosts_map, hostname):
    """Match hostname against Clash/Mihomo `hosts:` patterns.

    Precedence:
      1. Exact match (`host == pattern`)
      2. `+.domain` (matches apex `domain` and any subdomain `*.domain`; longest suffix wins)
      3. `*.domain` (matches single-label subdomain `label.domain` only; longest suffix wins)
      4. `.domain` (matches any subdomain excluding apex `domain`; longest suffix wins)
    Returns (matched_pattern, raw_value) or (None, None).
    """
    if not isinstance(hosts_map, dict):
        return None, None
    host = _norm_host(hostname)
    if not host:
        return None, None

    norm_entries = []
    for raw_k, raw_v in hosts_map.items():
        k = str(raw_k or "").strip().lower().rstrip(".")
        if not k:
            continue
        norm_entries.append((raw_k, k, raw_v))

    # 1. Exact match
    for raw_k, k, raw_v in norm_entries:
        if not k.startswith("+.") and not k.startswith("*.") and not k.startswith("."):
            if k == host:
                return raw_k, raw_v

    # 2. `+.domain` (apex + all subdomains)
    best_plus = None
    for raw_k, k, raw_v in norm_entries:
        if k.startswith("+.") and len(k) > 2:
            dom = k[2:]
            if host == dom or host.endswith("." + dom):
                if best_plus is None or len(dom) > best_plus[0]:
                    best_plus = (len(dom), raw_k, raw_v)
    if best_plus is not None:
        return best_plus[1], best_plus[2]

    # 3. `*.domain` (single-label subdomain only)
    best_star = None
    for raw_k, k, raw_v in norm_entries:
        if k.startswith("*.") and len(k) > 2:
            dom = k[2:]
            suffix = "." + dom
            if host.endswith(suffix) and len(host) > len(suffix):
                prefix = host[:-len(suffix)]
                if "." not in prefix:
                    if best_star is None or len(dom) > best_star[0]:
                        best_star = (len(dom), raw_k, raw_v)
    if best_star is not None:
        return best_star[1], best_star[2]

    # 4. `.domain` (any subdomain, excluding apex)
    best_dot = None
    for raw_k, k, raw_v in norm_entries:
        if k.startswith(".") and len(k) > 1:
            dom = k[1:]
            if host.endswith("." + dom) and host != dom:
                if best_dot is None or len(dom) > best_dot[0]:
                    best_dot = (len(dom), raw_k, raw_v)
    if best_dot is not None:
        return best_dot[1], best_dot[2]

    return None, None


def _select_best_ip(candidates, allow_loopback=False):
    """Select the best IP from a list of IP strings:
      1. First valid global unicast IPv4
      2. First valid non-blocked IPv4 (e.g. private LAN relay)
      3. First valid global unicast IPv6
      4. First valid non-blocked IPv6
    Returns (selected_ip_or_None, first_error_tuple_or_None).
    """
    valid_global_v4 = []
    valid_other_v4 = []
    valid_global_v6 = []
    valid_other_v6 = []
    first_err = None

    for c in candidates:
        ok, code, msg = classify_dial_target(c, allow_loopback=allow_loopback)
        if not ok:
            if first_err is None:
                first_err = (code, msg)
            continue
        addr = parse_ip_literal(c)
        if addr is None:
            continue
        s_clean = str(addr)
        if isinstance(addr, ipaddress.IPv4Address) or (isinstance(addr, ipaddress.IPv6Address) and addr.ipv4_mapped):
            v4_s = str(_unwrap_v4(addr))
            if is_global_unicast_ipv4(v4_s):
                valid_global_v4.append(v4_s)
            else:
                valid_other_v4.append(v4_s)
        else:
            if is_global_unicast_ipv6(s_clean):
                valid_global_v6.append(s_clean)
            else:
                valid_other_v6.append(s_clean)

    for bucket in (valid_global_v4, valid_other_v4, valid_global_v6, valid_other_v6):
        if bucket:
            return bucket[0], first_err
    return None, first_err


def resolve_host_mapping(hosts_map, hostname, max_hops=MAX_HOSTS_HOPS, allow_loopback=False):
    """Resolve `hostname` through Clash/Mihomo `hosts:` with hop cap (32) and cycle detection.

    Returns dict:
      {
        "matched": bool,
        "ok": bool,
        "resolved": str,          # resolved IP or final hostname
        "is_ip": bool,
        "hops": int,
        "matched_patterns": [...],
        "error_code": str,
        "error_message": str,
        "warnings": [...],
      }
    """
    start = _norm_host(hostname)
    if not start or parse_ip_literal(start) is not None:
        return {
            "matched": False, "ok": True, "resolved": str(hostname or "").strip(),
            "is_ip": parse_ip_literal(hostname) is not None, "hops": 0,
            "matched_patterns": [], "error_code": "", "error_message": "", "warnings": [],
        }

    current = start
    visited = {current}
    hops = 0
    matched_patterns = []
    warnings = []

    while True:
        pat, raw_val = match_hosts_entry(hosts_map, current)
        if pat is None:
            return {
                "matched": len(matched_patterns) > 0,
                "ok": True,
                "resolved": current if matched_patterns else str(hostname).strip(),
                "is_ip": False,
                "hops": hops,
                "matched_patterns": matched_patterns,
                "error_code": "",
                "error_message": "",
                "warnings": warnings,
            }

        hops += 1
        if hops > max_hops:
            return {
                "matched": True, "ok": False, "resolved": "",
                "is_ip": False, "hops": hops, "matched_patterns": matched_patterns,
                "error_code": "hosts_max_depth_exceeded",
                "error_message": "hosts mapping for '{}' exceeded maximum {} hops".format(hostname, max_hops),
                "warnings": warnings,
            }

        matched_patterns.append(str(pat))
        if isinstance(raw_val, (list, tuple)):
            vals = [str(x).strip() for x in raw_val if x is not None and str(x).strip()]
        elif raw_val is None or not str(raw_val).strip():
            return {
                "matched": True, "ok": False, "resolved": "",
                "is_ip": False, "hops": hops, "matched_patterns": matched_patterns,
                "error_code": "empty_hosts_target",
                "error_message": "hosts entry '{}' mapped to empty target".format(pat),
                "warnings": warnings,
            }
        else:
            vals = [str(raw_val).strip()]

        if not vals:
            return {
                "matched": True, "ok": False, "resolved": "",
                "is_ip": False, "hops": hops, "matched_patterns": matched_patterns,
                "error_code": "empty_hosts_target",
                "error_message": "hosts entry '{}' mapped to empty list".format(pat),
                "warnings": warnings,
            }

        ip_vals = [v for v in vals if parse_ip_literal(v) is not None]
        host_vals = [v for v in vals if parse_ip_literal(v) is None]

        if ip_vals:
            chosen, first_err = _select_best_ip(ip_vals, allow_loopback=allow_loopback)
            if chosen is None:
                code, msg = first_err or ("invalid_hosts_target", "no usable IP target in hosts entry")
                return {
                    "matched": True, "ok": False, "resolved": "",
                    "is_ip": False, "hops": hops, "matched_patterns": matched_patterns,
                    "error_code": code, "error_message": msg, "warnings": warnings,
                }
            if first_err is not None:
                warnings.append("skipped blocked IP in hosts '{}' ({})".format(pat, first_err[0]))
            return {
                "matched": True, "ok": True, "resolved": chosen,
                "is_ip": True, "hops": hops, "matched_patterns": matched_patterns,
                "error_code": "", "error_message": "", "warnings": warnings,
            }

        # Alias to another hostname (check loopback / invalid first)
        nxt_raw = host_vals[0]
        ok_t, code_t, msg_t = classify_dial_target(nxt_raw, allow_loopback=allow_loopback)
        if not ok_t:
            return {
                "matched": True, "ok": False, "resolved": "",
                "is_ip": False, "hops": hops, "matched_patterns": matched_patterns,
                "error_code": code_t, "error_message": msg_t, "warnings": warnings,
            }
        nxt = _norm_host(nxt_raw)
        if nxt in visited:
            return {
                "matched": True, "ok": False, "resolved": "",
                "is_ip": False, "hops": hops, "matched_patterns": matched_patterns,
                "error_code": "hosts_cycle_detected",
                "error_message": "hosts mapping cycle detected: '{}' -> '{}'".format(current, nxt),
                "warnings": warnings,
            }
        visited.add(nxt)
        current = nxt


# ---------------------------------------------------------------------------
# Proxy TLS SNI / WS Host preservation & validation
# ---------------------------------------------------------------------------

def _is_truthy(v):
    if isinstance(v, bool):
        return v
    if isinstance(v, str):
        return v.strip().lower() in ("true", "1", "yes")
    return bool(v)


def _proxy_uses_tls(proxy):
    ptype = str(proxy.get("type") or "").strip().lower()
    if ptype in IMPLICIT_TLS_TYPES:
        return True
    if _is_truthy(proxy.get("tls")):
        return True
    ro = proxy.get("reality-opts")
    if isinstance(ro, dict) and ro:
        return True
    return False


def _get_explicit_sni(proxy):
    for key in ("sni", "servername"):
        val = proxy.get(key)
        if isinstance(val, str) and val.strip():
            return val.strip()
    ro = proxy.get("reality-opts")
    if isinstance(ro, dict):
        for key in ("server-name", "servername", "sni"):
            val = ro.get(key)
            if isinstance(val, str) and val.strip():
                return val.strip()
    return ""


def _get_ws_host_header(proxy):
    ws = proxy.get("ws-opts")
    if not isinstance(ws, dict):
        return ""
    hdrs = ws.get("headers")
    if not isinstance(hdrs, dict):
        return ""
    for k, v in hdrs.items():
        if str(k).strip().lower() == "host" and isinstance(v, str) and v.strip():
            return v.strip()
    return ""


def preserve_server_name(proxy, original_host):
    """Preserve `original_host` into TLS SNI / servername and ws-opts.headers.Host
    when replacing a domain `server` with a resolved literal IP.

    Never overwrites user-supplied non-empty `sni`, `servername`, or `ws-opts.headers.Host`.
    Returns (updated_proxy_copy, warnings_list).
    """
    out = copy.deepcopy(proxy) if isinstance(proxy, dict) else {}
    orig = str(original_host or "").strip()
    warnings = []
    if not orig or parse_ip_literal(orig) is not None:
        return out, warnings

    ptype = str(out.get("type") or "").strip().lower()
    uses_tls = _proxy_uses_tls(out)

    if ptype == "socks5" and uses_tls:
        warnings.append({
            "severity": "WARN",
            "code": "socks5_tls_cannot_preserve_sni",
            "target": str(out.get("name") or orig),
            "message": (
                "socks5 node '{}' has tls=true; replacing server '{}' with a literal IP cannot "
                "preserve TLS certificate hostname (SNI) separately"
            ).format(out.get("name") or "<unnamed>", orig),
        })
    elif uses_tls and ptype in SNI_FIELD_BY_TYPE:
        if not _get_explicit_sni(out):
            out[SNI_FIELD_BY_TYPE[ptype]] = orig

    network = str(out.get("network") or "").strip().lower()
    if network == "ws":
        if not _get_ws_host_header(out):
            ws = out.get("ws-opts")
            if not isinstance(ws, dict):
                ws = {}
                out["ws-opts"] = ws
            hdrs = ws.get("headers")
            if not isinstance(hdrs, dict):
                hdrs = {}
                ws["headers"] = hdrs
            hdrs["Host"] = orig

    return out, warnings


def apply_hosts_to_proxy(proxy, hosts_map, allow_loopback=False):
    """Apply `hosts:` mapping to one proxy dict and preserve original server name into SNI/WS Host.

    Returns (resolved_proxy, findings_list).
    """
    findings = []
    if not isinstance(proxy, dict):
        return proxy, findings
    pname = str(proxy.get("name") or "<unnamed>")
    server = str(proxy.get("server") or "").strip()
    if not server or parse_ip_literal(server) is not None:
        return copy.deepcopy(proxy), findings

    res = resolve_host_mapping(hosts_map, server, allow_loopback=allow_loopback)
    if not res["matched"]:
        return copy.deepcopy(proxy), findings
    if not res["ok"]:
        findings.append({
            "severity": "FAIL",
            "code": res["error_code"],
            "target": pname,
            "message": "proxy '{}' hosts resolution failed: {}".format(pname, res["error_message"]),
        })
        return copy.deepcopy(proxy), findings

    for wmsg in res.get("warnings") or []:
        findings.append({
            "severity": "WARN",
            "code": "hosts_partial_skip",
            "target": pname,
            "message": "proxy '{}': {}".format(pname, wmsg),
        })

    if res["is_ip"]:
        updated, p_warns = preserve_server_name(proxy, server)
        updated["server"] = res["resolved"]
        findings.extend(p_warns)
        return updated, findings

    updated = copy.deepcopy(proxy)
    updated["server"] = res["resolved"]
    return updated, findings


def validate_mihomo_config(config_or_text, allow_loopback=False):
    """Validate a Mihomo / Clash YAML config (dict or YAML text).

    Checks:
      - `hosts:` targets (Fake-IP 198.18.0.0/15, loopback, link-local, unspecified, cycles, >32 hops)
      - `proxies:` `server` dial targets (empty, Fake-IP, loopback, link-local, unspecified, multicast)
      - `hosts:` resolution applied to domain-based proxies with `preserve_server_name`
      - Literal IP + TLS nodes missing `sni` / `servername` (or `socks5+tls` literal IP)
      - Literal IP + `network: ws` nodes missing `ws-opts.headers.Host`
    """
    if isinstance(config_or_text, str):
        cfg = load_yaml_text(config_or_text)
    elif isinstance(config_or_text, dict):
        cfg = config_or_text
    else:
        cfg = {}

    findings = []
    hosts_map = cfg.get("hosts") if isinstance(cfg.get("hosts"), dict) else {}
    proxies = cfg.get("proxies") if isinstance(cfg.get("proxies"), list) else []

    # 1. Static audit of `hosts:` entries themselves
    for pat, raw_val in hosts_map.items():
        vals = list(raw_val) if isinstance(raw_val, (list, tuple)) else [raw_val]
        if not vals or all(v is None or not str(v).strip() for v in vals):
            findings.append({
                "severity": "FAIL",
                "code": "empty_hosts_target",
                "target": "hosts:" + str(pat),
                "message": "hosts entry '{}' has empty target".format(pat),
            })
            continue
        has_target_err = False
        for v in vals:
            if v is None or not str(v).strip():
                continue
            ok, code, msg = classify_dial_target(v, allow_loopback=allow_loopback)
            if not ok:
                has_target_err = True
                findings.append({
                    "severity": "FAIL",
                    "code": code,
                    "target": "hosts:" + str(pat),
                    "message": "hosts entry '{}': {}".format(pat, msg),
                })
        pat_s = str(pat or "").strip()
        if not has_target_err and pat_s and not pat_s.startswith(("+", "*", ".")):
            h_res = resolve_host_mapping(hosts_map, pat_s, allow_loopback=allow_loopback)
            if not h_res["ok"] and h_res["error_code"] in ("hosts_cycle_detected", "hosts_max_depth_exceeded"):
                findings.append({
                    "severity": "FAIL",
                    "code": h_res["error_code"],
                    "target": "hosts:" + pat_s,
                    "message": h_res["error_message"],
                })

    # 2. Validate each proxy node
    resolved_proxies = []
    for idx, proxy in enumerate(proxies):
        if not isinstance(proxy, dict):
            continue
        pname = str(proxy.get("name") or "proxy[{}]".format(idx))
        ptype = str(proxy.get("type") or "").strip().lower()
        server = str(proxy.get("server") or "").strip()

        ok_srv, code_srv, msg_srv = classify_dial_target(server, allow_loopback=allow_loopback)
        if not ok_srv:
            findings.append({
                "severity": "FAIL",
                "code": code_srv,
                "target": pname,
                "message": "proxy '{}': {}".format(pname, msg_srv),
            })
            resolved_proxies.append(copy.deepcopy(proxy))
            continue

        if parse_ip_literal(server) is None:
            # Domain server: check if Clash `hosts:` rewrites it
            eff_proxy, h_findings = apply_hosts_to_proxy(proxy, hosts_map, allow_loopback=allow_loopback)
            findings.extend(h_findings)
            resolved_proxies.append(eff_proxy)
            continue

        # Literal IPv4/IPv6 server directly configured on node
        resolved_proxies.append(copy.deepcopy(proxy))
        uses_tls = _proxy_uses_tls(proxy)
        if ptype == "socks5" and uses_tls:
            findings.append({
                "severity": "WARN",
                "code": "socks5_tls_literal_ip_no_sni",
                "target": pname,
                "message": (
                    "proxy '{}' (socks5+tls) uses literal IP '{}'; socks5 TLS cannot preserve a "
                    "separate certificate domain name (SNI)"
                ).format(pname, server),
            })
        elif uses_tls and (ptype in IMPLICIT_TLS_TYPES or ptype in OPTIONAL_TLS_SNI_TYPES):
            if not _get_explicit_sni(proxy):
                findings.append({
                    "severity": "WARN",
                    "code": "literal_ip_tls_missing_sni",
                    "target": pname,
                    "message": (
                        "proxy '{}' ({} + TLS) uses literal IP '{}' without explicit sni/servername "
                        "(likely hand-entered relay IP or missing hosts mapping; TLS handshake or CDN routing may fail)"
                    ).format(pname, ptype, server),
                })

        network = str(proxy.get("network") or "").strip().lower()
        if network == "ws" and not _get_ws_host_header(proxy):
            findings.append({
                "severity": "WARN",
                "code": "literal_ip_ws_missing_host",
                "target": pname,
                "message": (
                    "proxy '{}' ({} + ws) uses literal IP '{}' without ws-opts.headers.Host "
                    "(CDN/WebSocket routing may fail)"
                ).format(pname, ptype, server),
            })

    fail_count = sum(1 for f in findings if f["severity"] == "FAIL")
    warn_count = sum(1 for f in findings if f["severity"] == "WARN")
    status = "FAIL" if fail_count > 0 else ("WARN" if warn_count > 0 else "PASS")
    return {
        "ok": fail_count == 0,
        "status": status,
        "fail_count": fail_count,
        "warn_count": warn_count,
        "proxy_count": len(proxies),
        "hosts_count": len(hosts_map),
        "findings": findings,
        "resolved_proxies": resolved_proxies,
    }


def validate_mihomo_file(path, allow_loopback=False):
    p = pathlib.Path(path)
    if not p.exists():
        return {
            "ok": False, "status": "FAIL", "fail_count": 1, "warn_count": 0,
            "proxy_count": 0, "hosts_count": 0,
            "findings": [{"severity": "FAIL", "code": "config_not_found", "target": str(p),
                          "message": "Mihomo config file not found: {}".format(p)}],
            "resolved_proxies": [],
        }
    if p.is_symlink():
        return {
            "ok": False, "status": "FAIL", "fail_count": 1, "warn_count": 0,
            "proxy_count": 0, "hosts_count": 0,
            "findings": [{"severity": "FAIL", "code": "symlink_not_allowed", "target": str(p),
                          "message": "Refusing symlink Mihomo config file: {}".format(p)}],
            "resolved_proxies": [],
        }
    text = p.read_text(encoding="utf-8", errors="replace")
    return validate_mihomo_config(text, allow_loopback=allow_loopback)


def format_report_text(report, path_label=""):
    lines = [
        "=== Mihomo Config Preflight ({}status={} | proxies={} | hosts={} | fail={} | warn={}) ===".format(
            "file={} | ".format(path_label) if path_label else "",
            report["status"], report["proxy_count"], report["hosts_count"],
            report["fail_count"], report["warn_count"],
        )
    ]
    if not report["findings"]:
        lines.append("[PASS] all proxy targets, hosts mappings, TLS SNI and WS Host checks passed")
    else:
        for f in report["findings"]:
            lines.append("[{}] {} ({}) — {}".format(f["severity"], f["code"], f["target"], f["message"]))
    return "\n".join(lines)


def main(argv=None):
    ap = argparse.ArgumentParser(description="Static preflight validator for Mihomo / Clash proxy YAML configs")
    ap.add_argument("config", nargs="?", default=os.environ.get("MIHOMO_CONFIG_FILE") or "/opt/orca-fleet/mihomo/config.yaml",
                    help="Path to Mihomo config.yaml")
    ap.add_argument("--allow-loopback", action="store_true", help="Permit 127.0.0.1/::1/localhost proxy servers")
    ap.add_argument("--strict", action="store_true", help="Exit non-zero (3) on WARN findings as well as FAIL (2)")
    ap.add_argument("--json", action="store_true", help="Output structured JSON (excludes sensitive proxy credentials)")
    args = ap.parse_args(argv)

    rep = validate_mihomo_file(args.config, allow_loopback=args.allow_loopback)
    if args.json:
        # Never dump raw proxy credentials in JSON CLI output
        safe_rep = {k: v for k, v in rep.items() if k != "resolved_proxies"}
        print(json.dumps(safe_rep, indent=2, ensure_ascii=False))
    else:
        print(format_report_text(rep, path_label=args.config))

    if rep["fail_count"] > 0:
        return 2
    if args.strict and rep["warn_count"] > 0:
        return 3
    return 0


if __name__ == "__main__":
    sys.exit(main())
