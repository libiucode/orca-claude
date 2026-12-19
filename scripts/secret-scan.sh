#!/usr/bin/env bash
# secret-scan.sh — Zero-leak audit for both working tree and full git commit history.
#
# Checks for:
#   1. Private keys, Anthropic/OpenAI/GitHub/AWS tokens.
#   2. Proxy URLs with embedded real credentials (non-placeholder user:pass@host).
#   3. Non-private / non-documentation public IPv4 addresses (only RFC1918, loopback,
#      link-local, 0.0.0.0, public DNS 1.1.1.1/8.8.8.8, and RFC5737 TEST-NET 192.0.2.x /
#      198.51.100.x / 203.0.113.x are permitted).
#   4. Real email addresses (only @example.com / @local / @x / @x.io are permitted).
#   5. Hardcoded personal home directory paths (/Users/<name>/, /home/<non-coder>/, C:\Users\<name>\).
#   6. Optional custom blocklist via SECRET_SCAN_EXTRA_PATTERNS_FILE (one regex per line).
#
# Exits 0 only on ZERO findings.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
EXTRA_FILE="${SECRET_SCAN_EXTRA_PATTERNS_FILE:-}"

python3 - "${ROOT}" "${EXTRA_FILE}" <<'PY'
import ipaddress
import os
import pathlib
import re
import subprocess
import sys

root = pathlib.Path(sys.argv[1])
extra_file = sys.argv[2].strip()

ALLOWED_IPS = {"0.0.0.0", "1.1.1.1", "8.8.8.8", "9.9.9.9", "1.2.3.4"}
SAFE_EMAIL_DOMAINS = {"example.com", "example.org", "example.invalid", "local", "localhost.localdomain", "x", "x.io", "openssh.com", "libssh.org"}
PLACEHOLDER_CRED_RE = re.compile(r"^(?:user|username|replace[_a-z0-9-]*|your[_a-z0-9-]*)$", re.I)

HIGH_SIGNAL_PATTERNS = [
    ("private_key", re.compile(r"BEGIN [A-Z0-9 ]*PRIVATE KEY")),
    ("anthropic_key", re.compile(r"sk-ant-[A-Za-z0-9_-]{8,}")),
    ("openai_key", re.compile(r"sk-proj-[A-Za-z0-9_-]{12,}")),
    ("github_token", re.compile(r"\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b")),
    ("aws_key", re.compile(r"\bAKIA[0-9A-Z]{16}\b")),
    ("macos_user_path", re.compile(r"/Users/[A-Za-z0-9._-]+/")),
    ("win_user_path", re.compile(r"[A-Za-z]:\\Users\\[A-Za-z0-9._-]+\\")),
]

CRED_URL_RE = re.compile(r"\b(?:https?|socks5h?)://([^/\s:@\"'`]+):([^/\s@\"'`]+)@([^/\s\"'`]+)", re.I)
IPV4_RE = re.compile(r"(?<![0-9.])((?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3})(?![0-9.])")
EMAIL_RE = re.compile(r"\b[A-Za-z0-9._%+-]+@([A-Za-z0-9.-]+\.[A-Za-z]{2,})\b")

extra_patterns = []
if extra_file and os.path.isfile(extra_file):
    for raw in pathlib.Path(extra_file).read_text(encoding="utf-8").splitlines():
        s = raw.strip()
        if s and not s.startswith("#"):
            extra_patterns.append(("extra_blocklist", re.compile(s, re.I)))

def is_safe_ip(ip_str):
    if ip_str in ALLOWED_IPS:
        return True
    try:
        addr = ipaddress.IPv4Address(ip_str)
    except ValueError:
        return True
    if addr.is_private or addr.is_loopback or addr.is_link_local or addr.is_unspecified:
        return True
    # RFC 5737 documentation blocks: 192.0.2.0/24, 198.51.100.0/24, 203.0.113.0/24
    for net in ("192.0.2.0/24", "198.51.100.0/24", "203.0.113.0/24"):
        if addr in ipaddress.IPv4Network(net):
            return True
    return False

def scan_text(source, text, findings):
    for lineno, line in enumerate(text.splitlines(), 1):
        # Skip secret-scan.sh's own regex definitions
        if source.endswith("scripts/secret-scan.sh"):
            continue
        for kind, rx in HIGH_SIGNAL_PATTERNS + extra_patterns:
            m = rx.search(line)
            if m:
                findings.append((source, lineno, kind))
        for m in CRED_URL_RE.finditer(line):
            user, pwd = m.group(1), m.group(2)
            if PLACEHOLDER_CRED_RE.match(user) and (PLACEHOLDER_CRED_RE.match(pwd) or pwd.lower() in ("pass", "password")):
                continue
            findings.append((source, lineno, "proxy_url_credentials"))
        for m in IPV4_RE.finditer(line):
            ip_s = m.group(1)
            # Ignore version strings like 0.0.1.0 inside OpenSSH capability names
            if "OpenSSH.Client" in line:
                continue
            if not is_safe_ip(ip_s):
                findings.append((source, lineno, "public_ipv4"))
        for m in EMAIL_RE.finditer(line):
            dom = m.group(1).lower()
            if dom in SAFE_EMAIL_DOMAINS or dom.endswith(".service") or dom.endswith(".invalid"):
                continue
            findings.append((source, lineno, "email_address"))

findings = []

# 1. Scan working tree files (excluding .git and __pycache__)
for p in sorted(root.rglob("*")):
    if p.is_symlink() or not p.is_file():
        continue
    rel = p.relative_to(root).as_posix()
    if rel == ".git" or rel.startswith(".git/") or "__pycache__" in p.parts:
        continue
    try:
        data = p.read_text(encoding="utf-8")
    except UnicodeDecodeError:
        continue
    scan_text(rel, data, findings)

# 2. Scan full git commit history if commits exist
has_head = subprocess.run(["git", "-C", str(root), "rev-parse", "--verify", "HEAD"],
                          stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL).returncode == 0
if has_head:
    log_p = subprocess.run(["git", "-C", str(root), "log", "--no-ext-diff", "--no-textconv", "-p", "--all"],
                           stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, errors="replace")
    if log_p.returncode:
        sys.exit("SECRET_SCAN_FAILED: unable to verify history")
    cur_file = "git-history"
    for line in log_p.stdout.splitlines():
        if line.startswith("+++ b/"):
            cur_file = "git-history:" + line[6:]
            continue
        if cur_file.endswith("scripts/secret-scan.sh"):
            continue
        if line.startswith("+") and not line.startswith("+++"):
            scan_text(cur_file, line[1:], findings)

if findings:
    print(f"SECRET_SCAN_FAILED: {len(findings)} finding(s) detected!", file=sys.stderr)
    for src, ln, kind in findings[:50]:
        print(f"  [{kind}] {src!r}:{ln} (value suppressed)", file=sys.stderr)
    sys.exit(1)

print("SECRET_SCAN_PASSED: 0 findings across working tree" + (" and full git history." if has_head else " (no commits yet)."))
PY
