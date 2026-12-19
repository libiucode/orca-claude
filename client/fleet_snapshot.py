"""Wire format for immutable snapshots. Shared by the client and non-root store."""
import base64
import hashlib
import json
import math
import re
import unicodedata
from urllib.parse import parse_qsl, unquote, urlsplit

MAX_FILES = 12000
MAX_BYTES = 32 * 1024 * 1024
MAX_WIRE = 56 * 1024 * 1024
ATTACH_DIR = "_attachments"
MAX_ATTACH_IMAGES = 32
MAX_ATTACH_META = 32
MAX_ATTACH_BYTES = 24 * 1024 * 1024
MAX_ATTACH_META_BYTES = 16 * 1024
IMAGE_EXTS = frozenset((".png", ".jpg", ".jpeg", ".webp", ".gif"))
VIDEO_EXTS = frozenset((".mp4", ".m4v", ".mov", ".mkv", ".webm"))
ATTACH_NAME = re.compile(r"[0-9]{2,3}_[a-zA-Z0-9._-]{1,120}\.(?:png|jpg|jpeg|webp|gif|json)")
VIDEO_META_KEYS = frozenset((
    "source_name", "duration_sec", "width", "height", "fps",
    "video_codec", "audio_codec", "has_audio", "frames_extracted",
    "frame_files", "size_bytes",
))
OID = re.compile(r"[0-9a-f]{40}")
ID = re.compile(r"(?:run|src)-\d{8}-\d{6}-[a-f0-9]{24}")
NAME = re.compile(r"[a-zA-Z0-9][a-zA-Z0-9_.-]{0,89}")
BAD = re.compile(rb"-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----|"
                 rb"(?:sk-(?:ant-|proj-)?|gh[pousr]_|github_pat_|AKIA|xox[bp]-)[a-zA-Z0-9_-]{16,}|"
                 rb"(?:https?|ssh|socks5h?)://[^/\s:@]+:[^/\s@]{3,}@|"
                 rb"(?i:(?:access.token|refresh.token|api.key|password|authorization)[\"']?\s*[:=]\s*[\"']?(?:bearer )?[A-Za-z0-9._/-]{16,})")
PRIVATE_NAMES = {".claude", ".ssh", ".git", ".codex", ".aws", ".gnupg", ".npmrc", "id_ed25519",
                 "id_rsa", ".netrc", ".credentials.json", ".claude.json", ".mcp.json", ".gitmodules",
                 ".orcarc", ".envrc", ".docker", ".gitconfig", ".gitattributes.local", ".git-credentials"}
RESERVED = {"aux", "con", "prn", "nul", "conin$", "conout$"} | {k + str(i) for k in ("lpt", "com") for i in range(1, 10)}


class Invalid(ValueError):
    def __init__(self, code="invalid_snapshot", detail=""):
        super().__init__(code)
        self.detail = detail


def require(ok, code="invalid_snapshot", detail=""):
    if not ok:
        raise Invalid(code, detail)


def name(s):
    require(isinstance(s, str) and NAME.fullmatch(s) and ".." not in s and not s.endswith("."),
            "invalid_repo")
    return s


def safe_path(s):
    require(isinstance(s, str) and 0 < len(s.encode()) <= 1024 and
            not re.search(r'[\\:*?"<>|\x00-\x1f\x7f]', s), "invalid_path")
    parts = s.split("/")
    require(len(parts) <= 40, "path_too_deep")
    for part in parts:
        key = unicodedata.normalize("NFKC", part).casefold()
        require(key and key not in {".", ".."} and not key.endswith((".", " ")) and
                not set(key) & set("/\\:") and len(part.encode()) <= 250 and
                key.split(".")[0] not in RESERVED and not key.startswith("git~") and
                not any(unicodedata.category(c) == "Cf" for c in part), "invalid_path")
        require(key not in PRIVATE_NAMES and not key.endswith((".pem", ".key", ".pfx", ".p12")) and
                (not (key == ".env" or key.startswith(".env.")) or key == ".env.example"),
                "private_path")
    return s


def oid(kind, content):
    return hashlib.sha1(kind + b" " + str(len(content)).encode() + b"\0" + content).hexdigest()


def tree_id(files):
    tree = {}
    seen = {}
    def nested(obj):
        order = lambda p: (p + ("/" if isinstance(obj[p], dict) else "")).encode()
        packed = []
        for part in sorted(obj, key=order):
            val = obj[part]
            mode, h = ("40000", nested(val)) if isinstance(val, dict) else val
            packed.append(mode.encode() + b" " + part.encode() + b"\0" + bytes.fromhex(h))
        return oid(b"tree", b"".join(packed))
    for path, (mode, data) in files.items():
        parts = safe_path(path).split("/")
        entry = tree
        for i, part in enumerate(parts):
            slug = "/".join(parts[:i+1])
            norm = unicodedata.normalize("NFKC", slug).casefold()
            require(seen.setdefault(norm, slug) == slug, "case_collision")
            if i + 1 < len(parts):
                entry = entry.setdefault(part, {})
                require(isinstance(entry, dict), "path_conflict")
            else:
                require(part not in entry and mode in ("100644", "100755"), "path_conflict")
                entry[part] = (mode, oid(b"blob", data))
    return nested(tree)


def pack(files):
    return [[path, mode, base64.b64encode(data).decode("ascii")]
            for path, (mode, data) in sorted(files.items())]


def unpack(rows, scan=True):
    require(isinstance(rows, list) and len(rows) <= MAX_FILES, "size_limit")
    total = 0
    out = {}
    for row in rows:
        require(isinstance(row, list) and len(row) == 3)
        path, mode, raw = row
        safe_path(path)
        require(mode in ("100644", "100755") and path not in out and isinstance(raw, str))
        data = base64.b64decode(raw, validate=True)
        total += len(data)
        require(total <= MAX_BYTES, "size_limit")
        if scan:
            require(not BAD.search(data), "suspected_secret")
        out[path] = (mode, data)
    tree_id(out)
    return out


def verify_source(src):
    require(type(src) is dict and set(src) == {"base", "tree", "files"})
    require(all(isinstance(src[k], str) and OID.fullmatch(src[k]) for k in ("base", "tree")))
    files = unpack(src["files"])
    require(tree_id(files) == src["tree"], "input_tree_mismatch")
    return files


def commit_bytes(result):
    ident = "Fleet Delivery <delivery@example.invalid> {} +0000".format(result["created"])
    return ("tree {}\nparent {}\nauthor {}\ncommitter {}\n\nIsolated change {}\n".format(
        result["tree"], result["base"], ident, ident, result["run_id"])).encode()


def receipt(binding, old_files, new_files, now):
    require(tree_id(old_files) == binding["input_tree"], "input_tree_mismatch")
    out = {k: binding[k] for k in ("run_id", "repo", "node", "base", "input_tree", "source_id", "review")}
    out["created"] = int(now)
    out["tree"] = tree_id(new_files)
    out["removed"] = sorted(set(old_files) - set(new_files))
    out["files"] = pack({k: v for k, v in new_files.items() if v != old_files.get(k)})
    out["changed"] = out["tree"] != binding["input_tree"]
    require(not out["review"] or not out["changed"], "readonly_modified")
    out["full_sha"] = oid(b"commit", commit_bytes(out)) if out["changed"] else out["base"]
    return out


def apply_result(src, result, repo, run, node=None, expected=None):
    require(isinstance(result, dict) and ID.fullmatch(run) and run.startswith("run-") and
            result["run_id"] == run and result["repo"] == name(repo) and
            re.fullmatch(r"claude-[1-9]\d{0,2}", result["node"]) and
            (node is None or result["node"] == node) and result["base"] == src["base"] and
            result["input_tree"] == src["tree"] and type(result["created"]) is int and
            ID.fullmatch(result["source_id"]) and result["source_id"].startswith("src-") and
            type(result["review"]) is bool, "wrong_receipt")
    old = verify_source(src)
    new = old.copy()
    for key in result["removed"]:
        require(key in new, "wrong_deletion")
        del new[key]
    new.update(unpack(result["files"]))
    require(receipt(result, old, new, result["created"]) == result and
            (expected is None or result["full_sha"] == expected), "receipt_mismatch")
    return new


def check_image_magic(ext, data):
    """Verify binary magic header matches the declared lowercase image extension."""
    ext = str(ext or "").lower()
    if not isinstance(data, (bytes, bytearray)) or ext not in IMAGE_EXTS:
        return False
    if ext == ".png":
        return len(data) >= 8 and data[:8] == b"\x89PNG\r\n\x1a\n"
    if ext in (".jpg", ".jpeg"):
        return len(data) >= 3 and data[:3] == b"\xff\xd8\xff"
    if ext == ".webp":
        return len(data) >= 12 and data[:4] == b"RIFF" and data[8:12] == b"WEBP"
    if ext == ".gif":
        return len(data) >= 6 and (data[:6] == b"GIF87a" or data[:6] == b"GIF89a")
    return False


def check_video_magic(ext, data):
    """Verify binary magic header matches the declared lowercase video extension."""
    ext = str(ext or "").lower()
    if not isinstance(data, (bytes, bytearray)) or ext not in VIDEO_EXTS:
        return False
    if ext in (".mp4", ".m4v"):
        return len(data) >= 12 and data[4:8] == b"ftyp"
    if ext == ".mov":
        return len(data) >= 12 and data[4:8] in (b"ftyp", b"moov", b"mdat", b"wide", b"free", b"skip", b"pnot")
    if ext in (".mkv", ".webm"):
        return len(data) >= 4 and data[:4] == b"\x1a\x45\xdf\xa3"
    return False


def validate_attachment_path(path):
    """Validate that an attachment path is flat inside _attachments/ with safe filename."""
    safe_path(path)
    parts = path.split("/")
    require(len(parts) == 2 and parts[0] == ATTACH_DIR, "invalid_attachment_path")
    fname = parts[1]
    require(".." not in fname and bool(ATTACH_NAME.fullmatch(fname)), "invalid_attachment_path")
    return fname


def validate_video_meta(data):
    """Validate pure JSON video metadata generated by the client."""
    require(isinstance(data, (bytes, bytearray)) and 0 < len(data) <= MAX_ATTACH_META_BYTES,
            "attachment_meta_too_large")
    require(not BAD.search(data), "suspected_secret")
    try:
        obj = json.loads(data.decode("utf-8"))
    except Exception:
        raise Invalid("invalid_attachment_meta")
    require(type(obj) is dict and set(obj) <= VIDEO_META_KEYS and
            {"source_name", "frames_extracted", "frame_files"} <= set(obj),
            "invalid_attachment_meta")
    for k in ("source_name", "video_codec", "audio_codec"):
        if k in obj:
            v = obj[k]
            require(isinstance(v, str) and len(v) <= 256 and not re.search(r"[\x00-\x1f\x7f]", v),
                    "invalid_attachment_meta")
    for k in ("width", "height", "frames_extracted", "size_bytes"):
        if k in obj:
            v = obj[k]
            require(type(v) is int and 0 <= v <= 10**12, "invalid_attachment_meta")
    for k in ("duration_sec", "fps"):
        if k in obj:
            v = obj[k]
            require(type(v) in (int, float) and math.isfinite(v) and 0 <= v <= 10**7,
                    "invalid_attachment_meta")
    if "has_audio" in obj:
        require(type(obj["has_audio"]) is bool, "invalid_attachment_meta")
    frames = obj["frame_files"]
    require(isinstance(frames, list) and 0 < len(frames) <= 24 and len(frames) == obj["frames_extracted"],
            "invalid_attachment_meta")
    for fp in frames:
        require(isinstance(fp, str), "invalid_attachment_meta")
        fname = validate_attachment_path(fp)
        ext = "." + fname.rsplit(".", 1)[1].lower()
        require(ext in IMAGE_EXTS, "invalid_attachment_meta")
    return obj


def unpack_attachments(rows, scan=True):
    """Strict dual-side validator for media attachments: flat _attachments/, non-exec, magic bytes, counts & size."""
    require(isinstance(rows, list) and len(rows) <= MAX_ATTACH_IMAGES + MAX_ATTACH_META,
            "attachment_limit_exceeded")
    total = 0
    images = 0
    metas = 0
    out = {}
    for row in rows:
        require(isinstance(row, list) and len(row) == 3, "invalid_attachment")
        path, mode, raw = row
        fname = validate_attachment_path(path)
        require(mode == "100644" and path not in out and isinstance(raw, str), "invalid_attachment")
        try:
            data = base64.b64decode(raw, validate=True)
        except Exception:
            raise Invalid("invalid_attachment")
        total += len(data)
        require(total <= MAX_ATTACH_BYTES, "attachment_size_limit")
        ext = "." + fname.rsplit(".", 1)[1].lower()
        if ext == ".json":
            require(fname.endswith("_video_meta.json"), "invalid_attachment_type")
            metas += 1
            require(metas <= MAX_ATTACH_META, "attachment_limit_exceeded")
            validate_video_meta(data)
        else:
            require(ext in IMAGE_EXTS, "invalid_attachment_type")
            require(check_image_magic(ext, data), "invalid_attachment_magic")
            images += 1
            require(images <= MAX_ATTACH_IMAGES, "attachment_limit_exceeded")
            if scan:
                require(not BAD.search(data), "suspected_secret")
        out[path] = (mode, data)
    tree_id(out)
    return out


_SENSITIVE_AUTH_HOSTS = frozenset({
    "claude.ai",
    "claude.com",
    "console.anthropic.com",
    "platform.claude.com",
})
_SENSITIVE_AUTH_PATHS = (
    "/magic-link",
    "/cai/magic-link",
    "/api/challenge_redirect",
    "/oauth",
    "/login",
    "/authorize",
    "/auth",
    "/api/auth",
    "/api/oauth",
    "/api/login",
    "/sso",
    "/callback",
)
_SENSITIVE_QUERY_KEYS = frozenset({
    "code", "state", "token", "key", "secret", "ticket", "session", "session_key",
    "access_token", "refresh_token", "id_token", "api_key", "nonce", "verifier",
    "code_verifier", "code_challenge", "sig", "signature", "auth", "password",
})
_LOCALHOST_HOSTS = frozenset({"localhost", "127.0.0.1", "::1"})
_SENSITIVE_URL_RE = re.compile(
    r"(?:https?://(?:\[[0-9a-fA-F:]+\]|[^\s\"'<>)\]]+)|about:(?:neterror|certerror)\b)[^\s\"'<>)\]]*",
    re.I,
)


def _is_auth_host(host):
    h = str(host or "").lower().rstrip(".")
    return h in _SENSITIVE_AUTH_HOSTS or any(h.endswith("." + base) for base in _SENSITIVE_AUTH_HOSTS)


def _path_matches_auth(path):
    p = str(path or "/").lower()
    for pfx in _SENSITIVE_AUTH_PATHS:
        if p == pfx or p.startswith(pfx + "/"):
            return True
    return "/cai/magic-link" in p or "/api/challenge_redirect" in p


def _query_has_sensitive_key(qs):
    if not qs:
        return False
    for k, _ in parse_qsl(qs, keep_blank_values=True):
        if str(k or "").strip().lower() in _SENSITIVE_QUERY_KEYS:
            return True
    return False


def is_sensitive_auth_url(url_str, _depth=0):
    """Return True if url_str is a sensitive auth/OAuth/challenge/local-callback URL
    (including Firefox about:neterror / about:certerror wrappers carrying an encoded `u=` URL)."""
    if not url_str or _depth > 2:
        return False
    s = str(url_str).strip()
    low = s.lower()

    if low.startswith(("about:neterror", "about:certerror")):
        q_idx = s.find("?")
        f_idx = s.find("#")
        if q_idx < 0 and f_idx < 0:
            return False
        query_part = s[q_idx + 1:(f_idx if f_idx > q_idx else len(s))] if q_idx >= 0 else ""
        frag_part = s[f_idx + 1:] if f_idx >= 0 else ""
        for raw_qs in (query_part, frag_part):
            if not raw_qs:
                continue
            for k, v in parse_qsl(raw_qs, keep_blank_values=True):
                kl = str(k or "").strip().lower()
                if kl in _SENSITIVE_QUERY_KEYS:
                    return True
                if kl == "u" or v.lower().startswith(("http://", "https://", "http%3a", "https%3a")):
                    cand = v
                    for _ in range(2):
                        if is_sensitive_auth_url(cand, _depth=_depth + 1):
                            return True
                        decoded = unquote(cand)
                        if decoded == cand:
                            break
                        cand = decoded
        return False

    try:
        u = urlsplit(s)
    except ValueError:
        return False
    if u.scheme.lower() not in ("http", "https"):
        return False
    has_qf = bool(u.query or u.fragment)
    if not has_qf:
        return False
    host = (u.hostname or "").lower().rstrip(".")
    path = u.path or "/"
    if host in _LOCALHOST_HOSTS:
        return True
    if _path_matches_auth(path) and (_is_auth_host(host) or "/cai/magic-link" in path.lower() or "/api/challenge_redirect" in path.lower()):
        return True
    if _is_auth_host(host) and (_query_has_sensitive_key(u.query) or _query_has_sensitive_key(u.fragment)):
        return True
    return False


def _redact_one_url(raw_url):
    tail = ""
    core = raw_url
    while core and core[-1] in ".,;:!":
        tail = core[-1] + tail
        core = core[:-1]
    if not is_sensitive_auth_url(core):
        return raw_url
    q_idx = core.find("?")
    f_idx = core.find("#")
    if q_idx >= 0 and (f_idx < 0 or q_idx < f_idx):
        return core[:q_idx] + "?<REDACTED>" + tail
    if f_idx >= 0:
        return core[:f_idx] + "#<REDACTED>" + tail
    return raw_url


def redact_sensitive_urls(text):
    """Truncate/mask query and fragment parameters on sensitive auth, magic-link,
    challenge_redirect, local OAuth callback, and wrapped about:neterror/certerror URLs."""
    if text is None:
        return ""
    return _SENSITIVE_URL_RE.sub(lambda m: _redact_one_url(m.group(0)), str(text))
