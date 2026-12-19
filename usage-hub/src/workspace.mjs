// Native Claude Code Web Workspace engine:
// - Cross-entry POSIX kernel fcntl.flock() single-concurrency lock via system python3 (O_RDONLY compatible for 0644 root:root locks)
// - Real fail-closed egress mismatch lock enforcement (503 egress_blocked)
// - Path-traversal & symlink-escape proof workspace project & file browsing/preview/download/ZIP export
// - Magic-byte verified image, safe text/code, and binary office/PDF/archive attachment uploads (up to 20 MiB)
// - Decoupled background Claude CLI (-p --output-format stream-json --verbose --include-partial-messages --permission-mode ...)
//   with stdin prompt delivery, --resume continuity, multi-step delta tracking, throttled DB checkpoints,
//   F5 SSE catch-up reconnect (/sessions/:id/stream), live rate_limit_event quota sync, and turn timeout watchdog.
// Zero external npm dependencies (Node 22 built-ins + system python3 only).

import crypto from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import {
  claudeStreamJsonToQuotaEntry,
  readClaudeAccountMeta,
  redactSecrets,
  sanitizeQuotaRecord,
} from "./quotas.mjs";

export const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024; // 20 MiB
export const MAX_ATTACHMENTS_PER_TURN = 8;
export const MAX_MESSAGE_CHARS = 200_000;
export const MAX_TOOL_PREVIEW_CHARS = 4000;
export const MAX_PREVIEW_TEXT_BYTES = 256 * 1024; // 256 KiB
export const MAX_PREVIEW_IMAGE_BYTES = 10 * 1024 * 1024; // 10 MiB
export const MAX_FILES_LIST = 500;
export const MAX_ARCHIVE_BYTES = 100 * 1024 * 1024; // 100 MiB
export const DEFAULT_TURN_TIMEOUT_MS = 900_000; // 15 minutes
const CHECKPOINT_INTERVAL_MS = 1200;

export const WORKSPACE_MODELS = Object.freeze([
  { id: "", label: "Default" },
  { id: "sonnet", label: "Claude Sonnet" },
  { id: "opus", label: "Claude Opus" },
  { id: "haiku", label: "Claude Haiku" },
]);

export const WORKSPACE_PERMISSION_MODES = Object.freeze([
  "bypassPermissions",
  "acceptEdits",
  "plan",
]);

export const DEFAULT_EGRESS_LOCK_FILES = Object.freeze([
  "/run/fleet-control/egress-mismatch.lock",
  "/etc/orca-single/egress-mismatch.lock",
]);

// Explicit allowlist for child processes spawned by the workspace engine (P0-1).
// Strips all UsageHub admin/control/session/DB variables (DASHBOARD_TOKEN, INGEST_TOKEN,
// WORKSPACE_TOKEN, SESSION_SECRET, QUOTA_REFRESH_SECRET, AUDIT_HMAC_KEY, USAGE_HUB_*, DB_PATH, etc.).
export const SAFE_CHILD_ENV_KEYS = Object.freeze([
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "LANG",
  "LC_ALL",
  "TZ",
  "TERM",
  "TMPDIR",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "all_proxy",
  "no_proxy",
  "CLAUDE_CONFIG_DIR",
  "DISABLE_TELEMETRY",
  "DISABLE_ERROR_REPORTING",
  "DISABLE_BUG_COMMAND",
  "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC",
  "ANTHROPIC_BASE_URL",
  "NODE_EXTRA_CA_CERTS",
  "SSL_CERT_FILE",
]);

const SAFE_CHILD_ENV_KEY_SET = new Set(SAFE_CHILD_ENV_KEYS);

export function buildSafeChildEnv(srcEnv = process.env, overrides = null) {
  const out = {};
  const source = srcEnv && typeof srcEnv === "object" ? srcEnv : {};
  for (const key of SAFE_CHILD_ENV_KEYS) {
    if (Object.prototype.hasOwnProperty.call(source, key) && source[key] !== undefined) {
      out[key] = String(source[key]);
    }
  }
  if (overrides && typeof overrides === "object") {
    for (const [key, val] of Object.entries(overrides)) {
      if (SAFE_CHILD_ENV_KEY_SET.has(key) && val !== undefined) {
        out[key] = String(val);
      }
    }
  }
  return out;
}

const PROJECT_NAME_RE = /^[A-Za-z0-9._-]{1,64}$/;
const SESSION_ID_RE = /^[a-z0-9_-]{8,64}$/i;
const SAFE_MODEL_RE = /^[A-Za-z0-9._:-]{0,64}$/;
const SAFE_ATTACHMENT_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/;

const IMAGE_EXT_TO_TYPE = Object.freeze({
  ".png": { mime: "image/png", kind: "png" },
  ".jpg": { mime: "image/jpeg", kind: "jpeg" },
  ".jpeg": { mime: "image/jpeg", kind: "jpeg" },
  ".gif": { mime: "image/gif", kind: "gif" },
  ".webp": { mime: "image/webp", kind: "webp" },
});

const BINARY_DOC_EXT_TO_SPEC = Object.freeze({
  ".pdf": { mime: "application/pdf", magic: "pdf" },
  ".docx": { mime: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", magic: "zip" },
  ".xlsx": { mime: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", magic: "zip" },
  ".pptx": { mime: "application/vnd.openxmlformats-officedocument.presentationml.presentation", magic: "zip" },
  ".zip": { mime: "application/zip", magic: "zip" },
  ".tar.gz": { mime: "application/gzip", magic: "gzip" },
  ".tgz": { mime: "application/gzip", magic: "gzip" },
  ".sqlite": { mime: "application/vnd.sqlite3", magic: "sqlite" },
  ".db": { mime: "application/vnd.sqlite3", magic: "sqlite" },
  ".parquet": { mime: "application/vnd.apache.parquet", magic: "parquet" },
});

const TEXT_EXTS = new Set([
  ".txt", ".md", ".markdown", ".json", ".csv", ".tsv", ".py", ".js", ".mjs", ".cjs",
  ".ts", ".tsx", ".jsx", ".html", ".htm", ".css", ".scss", ".sh", ".bash", ".zsh",
  ".yaml", ".yml", ".sql", ".toml", ".log", ".xml", ".ini", ".conf", ".env",
  ".rs", ".go", ".java", ".c", ".cpp", ".h", ".hpp", ".rb", ".php", ".swift", ".kt",
  ".svg", ".vue", ".svelte", ".graphql", ".proto", ".makefile", ".dockerfile",
]);

const TEXT_BASENAMES = new Set([
  "readme", "license", "makefile", "dockerfile", "procfile", ".gitignore", ".env",
]);

const DOWNLOAD_MIME_BY_EXT = Object.freeze({
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".markdown": "text/markdown; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".csv": "text/csv; charset=utf-8",
  ".tsv": "text/tab-separated-values; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".ts": "text/plain; charset=utf-8",
  ".py": "text/x-python; charset=utf-8",
  ".sh": "text/x-shellscript; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".pdf": "application/pdf",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".zip": "application/zip",
  ".tar.gz": "application/gzip",
  ".tgz": "application/gzip",
  ".sqlite": "application/vnd.sqlite3",
  ".db": "application/vnd.sqlite3",
  ".parquet": "application/vnd.apache.parquet",
});

const ATTACHMENTS_DIRNAME = ".workspace-attachments";
const BUSY_MESSAGE = "当前独享账号正在其他终端或会话执行任务，请等待完成后重试";
export const EGRESS_BLOCKED_MESSAGE =
  "出口 IP 安全校验未通过，已熔断联网保护账号安全，请联系管理员核查代理出口";
const NOFOLLOW = fs.constants.O_NOFOLLOW || 0;

// POSIX fcntl.flock() supports LOCK_EX on an O_RDONLY file descriptor on Linux & macOS.
// Opening O_RDONLY first ensures non-root users can lock 0644 root:root /run/fleet-control/session.lock
// without hitting EACCES (PermissionError).
const PYTHON_LOCK_HOLD_SCRIPT = [
  "import fcntl, os, signal, sys",
  "p = sys.argv[1]",
  "nofollow = getattr(os, 'O_NOFOLLOW', 0)",
  "writable = False",
  "try:",
  "    fd = os.open(p, os.O_RDONLY | nofollow)",
  "except FileNotFoundError:",
  "    try:",
  "        os.makedirs(os.path.dirname(os.path.abspath(p)), mode=0o755, exist_ok=True)",
  "    except OSError:",
  "        pass",
  "    try:",
  "        fd = os.open(p, os.O_CREAT | os.O_RDWR | nofollow, 0o644)",
  "        writable = True",
  "        try:",
  "            os.fchmod(fd, 0o644)",
  "        except OSError:",
  "            pass",
  "    except PermissionError:",
  "        fd = os.open(p, os.O_RDONLY | nofollow)",
  "try:",
  "    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)",
  "except BlockingIOError:",
  "    sys.stdout.write('BUSY\\n')",
  "    sys.stdout.flush()",
  "    sys.exit(2)",
  "if writable:",
  "    try:",
  "        os.ftruncate(fd, 0)",
  "        os.write(fd, f'web-workspace pid={os.getpid()}\\n'.encode('utf-8'))",
  "    except Exception:",
  "        pass",
  "def _stop(*_a):",
  "    sys.exit(0)",
  "signal.signal(signal.SIGTERM, _stop)",
  "signal.signal(signal.SIGINT, _stop)",
  "sys.stdout.write('LOCKED\\n')",
  "sys.stdout.flush()",
  "try:",
  "    sys.stdin.read()",
  "except Exception:",
  "    pass",
].join("\n");

const PYTHON_LOCK_PROBE_SCRIPT = [
  "import fcntl, os, sys",
  "p = sys.argv[1]",
  "nofollow = getattr(os, 'O_NOFOLLOW', 0)",
  "try:",
  "    fd = os.open(p, os.O_RDONLY | nofollow)",
  "except FileNotFoundError:",
  "    sys.exit(0)",
  "try:",
  "    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)",
  "    fcntl.flock(fd, fcntl.LOCK_UN)",
  "    sys.exit(0)",
  "except BlockingIOError:",
  "    sys.exit(2)",
  "finally:",
  "    os.close(fd)",
].join("\n");

const PYTHON_ZIP_ARCHIVE_SCRIPT = [
  "import os, sys, zipfile",
  "proj_real = os.path.realpath(sys.argv[1])",
  "target_dir = os.path.realpath(sys.argv[2])",
  "out_zip = sys.argv[3]",
  "max_bytes = int(sys.argv[4])",
  "SKIP_DIRS = {'.git', 'node_modules', '.workspace-attachments'}",
  "def inside(root, child):",
  "    return child == root or child.startswith(root + os.sep)",
  "if not inside(proj_real, target_dir):",
  "    sys.exit(4)",
  "total_src = 0",
  "with zipfile.ZipFile(out_zip, 'w', compression=zipfile.ZIP_DEFLATED, allowZip64=True) as zf:",
  "    for root, dirs, files in os.walk(target_dir, topdown=True, followlinks=False):",
  "        keep = []",
  "        for d in sorted(dirs):",
  "            if d in SKIP_DIRS:",
  "                continue",
  "            dp = os.path.join(root, d)",
  "            if os.path.islink(dp):",
  "                continue",
  "            dr = os.path.realpath(dp)",
  "            if not inside(proj_real, dr):",
  "                continue",
  "            keep.append(d)",
  "        dirs[:] = keep",
  "        for fn in sorted(files):",
  "            fp = os.path.join(root, fn)",
  "            if os.path.islink(fp):",
  "                continue",
  "            try:",
  "                st = os.lstat(fp)",
  "            except OSError:",
  "                continue",
  "            if not os.path.isfile(fp):",
  "                continue",
  "            fr = os.path.realpath(fp)",
  "            if not inside(proj_real, fr):",
  "                continue",
  "            total_src += st.st_size",
  "            if total_src > max_bytes:",
  "                sys.exit(3)",
  "            arcname = os.path.relpath(fp, target_dir).replace(os.sep, '/')",
  "            zf.write(fp, arcname)",
  "if os.path.getsize(out_zip) > max_bytes:",
  "    sys.exit(3)",
].join("\n");

function httpErr(statusCode, code, message = "") {
  const err = new Error(message || code);
  err.statusCode = statusCode;
  err.code = code;
  if (message) err.userMessage = message;
  return err;
}

function isExecutableFile(p) {
  if (!p) return false;
  try {
    fs.accessSync(p, fs.constants.X_OK);
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

export function resolvePythonBin(explicit = "") {
  if (explicit && isExecutableFile(explicit)) return explicit;
  if (isExecutableFile("/usr/bin/python3")) return "/usr/bin/python3";
  const pathEnv = String(process.env.PATH || "");
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    const cand = path.join(dir, "python3");
    if (isExecutableFile(cand)) return cand;
  }
  return "/usr/bin/python3";
}

export function resolveClaudeBin(explicit = "") {
  const raw = String(explicit || "").trim();
  if (raw) {
    if (isExecutableFile(raw)) return raw;
    // Allow PATH lookup if caller passed a bare executable name.
    if (!raw.includes(path.sep) && !raw.includes("/")) {
      for (const dir of String(process.env.PATH || "").split(path.delimiter)) {
        if (!dir) continue;
        const cand = path.join(dir, raw);
        if (isExecutableFile(cand)) return cand;
      }
    }
    return "";
  }
  if (isExecutableFile("/opt/claude-code/claude")) return "/opt/claude-code/claude";
  for (const dir of String(process.env.PATH || "").split(path.delimiter)) {
    if (!dir) continue;
    const cand = path.join(dir, "claude");
    if (isExecutableFile(cand)) return cand;
  }
  return "";
}

/** Detect real image format by file magic bytes; returns "png"|"jpeg"|"gif"|"webp"|"". */
export function detectImageMagic(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 4) return "";
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buf.length >= 8 &&
    buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 &&
    buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a
  ) return "png";
  // JPEG: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "jpeg";
  // GIF: GIF87a or GIF89a
  if (
    buf.length >= 6 &&
    buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38 &&
    (buf[4] === 0x37 || buf[4] === 0x39) && buf[5] === 0x61
  ) return "gif";
  // WebP: RIFF....WEBP
  if (
    buf.length >= 12 &&
    buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46 &&
    buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50
  ) return "webp";
  return "";
}

/** Verify magic header for whitelisted binary documents & archives (prevents uploading disguised executables). */
export function matchesBinaryDocMagic(buf, magicKind) {
  if (!Buffer.isBuffer(buf) || buf.length < 2) return false;
  if (magicKind === "pdf") {
    return (
      buf.length >= 5 &&
      buf[0] === 0x25 && buf[1] === 0x50 && buf[2] === 0x44 && buf[3] === 0x46 && buf[4] === 0x2d
    ); // %PDF-
  }
  if (magicKind === "zip") {
    return (
      buf.length >= 4 &&
      buf[0] === 0x50 && buf[1] === 0x4b &&
      ((buf[2] === 0x03 && buf[3] === 0x04) ||
        (buf[2] === 0x05 && buf[3] === 0x06) ||
        (buf[2] === 0x07 && buf[3] === 0x08))
    ); // PK\x03\x04 / empty / spanned
  }
  if (magicKind === "gzip") {
    return buf[0] === 0x1f && buf[1] === 0x8b;
  }
  if (magicKind === "sqlite") {
    return buf.length >= 16 && buf.subarray(0, 16).toString("latin1") === "SQLite format 3\u0000";
  }
  if (magicKind === "parquet") {
    return (
      buf.length >= 4 &&
      buf[0] === 0x50 && buf[1] === 0x41 && buf[2] === 0x52 && buf[3] === 0x31
    ); // PAR1
  }
  return false;
}

/** Reject binary payloads disguised as text (NUL bytes or common binary file headers). */
export function looksLikeSafeText(buf) {
  if (!Buffer.isBuffer(buf)) return false;
  if (buf.includes(0x00)) return false;
  // Reject executable / archive / PDF magic headers even if no NUL in tiny payload
  if (buf.length >= 4) {
    if (buf[0] === 0x7f && buf[1] === 0x45 && buf[2] === 0x4c && buf[3] === 0x46) return false; // ELF
    if (buf[0] === 0x25 && buf[1] === 0x50 && buf[2] === 0x44 && buf[3] === 0x46) return false; // %PDF
    if (buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04) return false; // ZIP
  }
  if (detectImageMagic(buf)) return false;
  return true;
}

export function validateProjectName(name) {
  const s = String(name ?? "").trim();
  if (!s || !PROJECT_NAME_RE.test(s) || s.startsWith(".") || s.includes("..")) {
    throw httpErr(400, "invalid_project_name");
  }
  return s;
}

export function validateSessionId(id) {
  const s = String(id ?? "").trim();
  if (!SESSION_ID_RE.test(s)) throw httpErr(400, "invalid_session_id");
  return s;
}

export function validateModel(model) {
  const s = String(model ?? "").trim();
  if (!SAFE_MODEL_RE.test(s)) throw httpErr(400, "invalid_model");
  return s;
}

export function validatePermissionMode(mode, fallback = "bypassPermissions") {
  const s = String(mode ?? "").trim();
  if (!s) return fallback;
  if (!WORKSPACE_PERMISSION_MODES.includes(s)) {
    throw httpErr(400, "invalid_permission_mode");
  }
  return s;
}

function extractExt(base) {
  const lower = String(base || "").toLowerCase();
  if (lower.endsWith(".tar.gz")) return ".tar.gz";
  return path.extname(lower);
}

function sanitizeFilename(rawName) {
  const base = path.basename(String(rawName || "file").replace(/\\/g, "/")).trim();
  const ext = extractExt(base);
  const stemRaw = ext ? base.slice(0, -ext.length) : base;
  const stem = stemRaw.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^\.+/, "").slice(0, 48) || "file";
  const cleanExt = ext.replace(/[^a-z0-9.]/g, "").slice(0, 12);
  return { displayName: `${stem}${cleanExt}`.slice(0, 64), ext: cleanExt };
}

function isWithinDir(parentReal, childReal) {
  const prefix = parentReal.endsWith(path.sep) ? parentReal : parentReal + path.sep;
  return childReal.startsWith(prefix);
}

function assertNotSymlink(targetPath) {
  let st;
  try {
    st = fs.lstatSync(targetPath);
  } catch (err) {
    if (err && err.code === "ENOENT") return null;
    throw err;
  }
  if (st.isSymbolicLink()) throw httpErr(403, "symlink_not_allowed");
  return st;
}

function summarizeToolInput(name, input) {
  if (!input || typeof input !== "object") return "";
  const pick =
    input.file_path || input.path || input.command || input.pattern || input.query || input.url || input.description || "";
  if (pick) return String(pick).replace(/\s+/g, " ").trim().slice(0, 140);
  try {
    return JSON.stringify(input).slice(0, 140);
  } catch {
    return "";
  }
}

function truncateText(val, max = MAX_TOOL_PREVIEW_CHARS) {
  const s = typeof val === "string" ? val : JSON.stringify(val ?? "");
  if (s.length <= max) return s;
  return `${s.slice(0, max)}…`;
}

function extractToolResultText(content) {
  if (typeof content === "string") return truncateText(content);
  if (Array.isArray(content)) {
    const parts = [];
    for (const item of content) {
      if (typeof item === "string") parts.push(item);
      else if (item && typeof item === "object") {
        if (typeof item.text === "string") parts.push(item.text);
        else if (item.type === "image") parts.push("[image]");
        else parts.push(JSON.stringify(item));
      }
    }
    return truncateText(parts.join("\n"));
  }
  if (content && typeof content === "object") return truncateText(JSON.stringify(content));
  return "";
}

function autoTitleFromMessage(message, attachments) {
  const collapsed = String(message || "").replace(/\s+/g, " ").trim();
  if (collapsed) return collapsed.length > 36 ? `${collapsed.slice(0, 36)}…` : collapsed;
  if (Array.isArray(attachments) && attachments.length > 0) {
    return String(attachments[0].filename || "Attachment").slice(0, 36);
  }
  return "";
}

export function computeTotalTokens(usage) {
  if (!usage || typeof usage !== "object") return 0;
  const n = (v) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Math.floor(Number(v)) : 0);
  return (
    n(usage.input_tokens) +
    n(usage.output_tokens) +
    n(usage.cache_read_input_tokens) +
    n(usage.cache_creation_input_tokens)
  );
}

function parseEgressLockFiles(explicit) {
  if (Array.isArray(explicit)) return explicit.map((x) => String(x || "").trim()).filter(Boolean);
  const raw = explicit !== undefined ? String(explicit) : String(process.env.USAGE_HUB_EGRESS_LOCK_FILES ?? "");
  if (!raw.trim()) return [...DEFAULT_EGRESS_LOCK_FILES];
  return raw
    .split(/[,:]/)
    .map((x) => x.trim())
    .filter(Boolean);
}

function contentDispositionAttachment(filename) {
  const clean = String(filename || "download").replace(/[\r\n"\\/\u0000-\u001f\u007f]/g, "_").slice(0, 180) || "download";
  const ascii = clean.replace(/[^\x20-\x7e]/g, "_").replace(/[;"]/g, "_") || "download";
  const encoded = encodeURIComponent(clean).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

function classifyPreviewKind(name, size) {
  const ext = extractExt(name);
  if (IMAGE_EXT_TO_TYPE[ext]) return size <= MAX_PREVIEW_IMAGE_BYTES ? "image" : "none";
  if (BINARY_DOC_EXT_TO_SPEC[ext]) return "none";
  const lower = String(name || "").toLowerCase();
  if (TEXT_EXTS.has(ext) || TEXT_BASENAMES.has(lower)) {
    return size <= MAX_PREVIEW_TEXT_BYTES ? "text" : "none";
  }
  return "none";
}

function readSingleConfLockFile(confPath = "/etc/orca-single/single.conf") {
  if (!confPath) return "";
  try {
    const text = fs.readFileSync(confPath, "utf8");
    for (const rawLine of text.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith("#")) continue;
      const m = /^(?:export\s+)?ORCA_SESSION_LOCK_FILE=(.+)$/.exec(line);
      if (!m) continue;
      let val = m[1].trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      if (val) return val.trim();
    }
  } catch {
    // single.conf absent or unreadable
  }
  return "";
}

/**
 * Create the native Claude Workspace engine bound to a store and filesystem paths.
 */
export function createWorkspaceEngine({
  store,
  dbPath,
  workspaceRoot,
  sessionLockFile,
  singleNodeMode,
  singleConfPath,
  egressLockFiles,
  claudeBin,
  pythonBin,
  permissionMode,
  turnTimeoutMs,
  abortGraceMs = 3000,
  singleNodeAccountId,
  singleNodeAccountLabel,
  claudeHomeDir,
  onQuotaUpdated = null,
  onTurnCompleted = null,
} = {}) {
  const dataDir = path.dirname(path.resolve(dbPath || "/data/usage-hub.db"));
  const pyBin = resolvePythonBin(pythonBin || process.env.USAGE_HUB_PYTHON_BIN || "");
  const explicitClaudeBin = claudeBin !== undefined ? claudeBin : process.env.USAGE_HUB_CLAUDE_BIN || "";
  const egressPaths = parseEgressLockFiles(egressLockFiles);

  const rawDefaultPerm = String(permissionMode ?? process.env.USAGE_HUB_PERMISSION_MODE ?? "bypassPermissions").trim();
  const defaultPermissionMode = WORKSPACE_PERMISSION_MODES.includes(rawDefaultPerm) ? rawDefaultPerm : "bypassPermissions";

  const rawTurnTimeout = Number(turnTimeoutMs ?? process.env.USAGE_HUB_TURN_TIMEOUT_MS ?? DEFAULT_TURN_TIMEOUT_MS);
  const maxTurnTimeoutMs = Number.isFinite(rawTurnTimeout) && rawTurnTimeout > 0 ? Math.floor(rawTurnTimeout) : DEFAULT_TURN_TIMEOUT_MS;

  const homeDir = String(claudeHomeDir ?? process.env.HOME ?? os.homedir() ?? "").trim();
  const quotaAccountLabel = String(
    singleNodeAccountLabel ?? process.env.SINGLE_NODE_ACCOUNT_LABEL ?? "Claude 独享工作站",
  ).trim() || "Claude 独享工作站";
  const quotaAccountId = String(
    singleNodeAccountId ?? process.env.SINGLE_NODE_ACCOUNT_ID ?? "claude-node",
  ).trim() || "claude-node";

  // Heal any leftover 'streaming' messages from a previous process crash immediately on startup.
  try {
    store?.recoverInterruptedWorkspaceMessages?.();
  } catch {}

  // Resolve workspace root: explicit -> writable /workspace -> <dataDir>/workspaces
  let rootDir = String(workspaceRoot ?? process.env.USAGE_HUB_WORKSPACE_ROOT ?? "").trim();
  if (!rootDir) {
    let canUseDefault = false;
    try {
      if (fs.existsSync("/workspace") && fs.statSync("/workspace").isDirectory()) {
        fs.accessSync("/workspace", fs.constants.R_OK | fs.constants.W_OK);
        canUseDefault = true;
      }
    } catch {
      canUseDefault = false;
    }
    rootDir = canUseDefault ? "/workspace" : path.join(dataDir, "workspaces");
  }
  rootDir = path.resolve(rootDir);
  fs.mkdirSync(rootDir, { recursive: true, mode: 0o700 });
  const defaultProj = path.join(rootDir, "default");
  if (!fs.existsSync(defaultProj)) {
    fs.mkdirSync(defaultProj, { recursive: true, mode: 0o700 });
  }

  // Resolve session lock file:
  //   1. Explicit option / USAGE_HUB_SESSION_LOCK_FILE / ORCA_SESSION_LOCK_FILE
  //   2. Single-mode config (/etc/orca-single/single.conf or ORCA_SINGLE_CONF) ORCA_SESSION_LOCK_FILE
  //   3. /run/fleet-control/session.lock when /run/fleet-control exists and lock is readable or dir is writable
  //   4. <dataDir>/session.lock fallback
  const isSingleNode = Boolean(
    singleNodeMode ?? /^(1|true|yes|on)$/i.test(String(process.env.SINGLE_NODE_MODE ?? "").trim()),
  );
  let lockFile = String(
    sessionLockFile ??
      process.env.USAGE_HUB_SESSION_LOCK_FILE ??
      process.env.ORCA_SESSION_LOCK_FILE ??
      "",
  ).trim();
  if (!lockFile && (isSingleNode || singleConfPath || process.env.ORCA_SINGLE_CONF)) {
    lockFile = readSingleConfLockFile(singleConfPath ?? process.env.ORCA_SINGLE_CONF ?? "/etc/orca-single/single.conf");
  }
  if (!lockFile) {
    let canUseFleetRun = false;
    try {
      if (fs.existsSync("/run/fleet-control") && fs.statSync("/run/fleet-control").isDirectory()) {
        try {
          fs.accessSync("/run/fleet-control/session.lock", fs.constants.R_OK);
          canUseFleetRun = true;
        } catch {
          try {
            fs.accessSync("/run/fleet-control", fs.constants.W_OK);
            canUseFleetRun = true;
          } catch {
            canUseFleetRun = false;
          }
        }
      }
    } catch {
      canUseFleetRun = false;
    }
    lockFile = canUseFleetRun ? "/run/fleet-control/session.lock" : path.join(dataDir, "session.lock");
  }
  lockFile = path.resolve(lockFile);

  let activeRun = null;
  let acquiringLock = false;

  function rootRealPath() {
    return fs.realpathSync(rootDir);
  }

  // ---------- Egress Mismatch Kill-Switch Check ----------

  function isEgressBlocked() {
    for (const p of egressPaths) {
      if (!p) continue;
      let st;
      try {
        st = fs.statSync(p);
      } catch (err) {
        if (err && err.code === "ENOENT") continue;
        // Unexpected stat permission error on a configured lock path: fail-closed
        return true;
      }
      if (!st.isFile() || st.size <= 0) continue;
      try {
        const fd = fs.openSync(p, fs.constants.O_RDONLY);
        try {
          const buf = Buffer.alloc(Math.min(256, st.size));
          const n = fs.readSync(fd, buf, 0, buf.length, 0);
          if (buf.subarray(0, n).toString("utf8").trim().length > 0) return true;
        } finally {
          fs.closeSync(fd);
        }
      } catch {
        // File exists and is non-empty, unreadable -> fail-closed
        return true;
      }
    }
    return false;
  }

  // ---------- Project & File Management ----------

  function listProjects() {
    const rootReal = rootRealPath();
    const out = [];
    for (const entry of fs.readdirSync(rootReal, { withFileTypes: true })) {
      if (!entry.name || entry.name.startsWith(".")) continue;
      if (!PROJECT_NAME_RE.test(entry.name) || entry.name.includes("..")) continue;
      const full = path.join(rootReal, entry.name);
      try {
        const lst = fs.lstatSync(full);
        const real = fs.realpathSync(full);
        if (!isWithinDir(rootReal, real)) continue;
        const st = lst.isSymbolicLink() ? fs.statSync(real) : lst;
        if (!st.isDirectory()) continue;
        out.push({
          name: entry.name,
          updated_at: Math.floor(st.mtimeMs),
        });
      } catch {
        // Broken symlink or inaccessible entry: skip
      }
    }
    out.sort((a, b) => {
      if (a.name === "default") return -1;
      if (b.name === "default") return 1;
      return a.name.localeCompare(b.name);
    });
    return out;
  }

  function resolveProjectDir(projectName) {
    const name = validateProjectName(projectName || "default");
    const rootReal = rootRealPath();
    const candidate = path.join(rootReal, name);
    let lst;
    try {
      lst = fs.lstatSync(candidate);
    } catch (err) {
      if (err && err.code === "ENOENT") throw httpErr(404, "project_not_found");
      throw err;
    }
    let real;
    try {
      real = fs.realpathSync(candidate);
    } catch {
      throw httpErr(403, "path_traversal_blocked");
    }
    if (!isWithinDir(rootReal, real)) {
      throw httpErr(403, "path_traversal_blocked");
    }
    const st = lst.isSymbolicLink() ? fs.statSync(real) : lst;
    if (!st.isDirectory()) throw httpErr(400, "invalid_project_dir");
    return { name, dir: real };
  }

  function createProject(projectName) {
    const name = validateProjectName(projectName);
    const rootReal = rootRealPath();
    const target = path.join(rootReal, name);
    let exists = false;
    try {
      const lst = fs.lstatSync(target);
      exists = true;
      if (lst.isSymbolicLink()) {
        const real = fs.realpathSync(target);
        if (!isWithinDir(rootReal, real)) throw httpErr(403, "path_traversal_blocked");
      }
    } catch (err) {
      if (err && err.statusCode) throw err;
      if (!err || err.code !== "ENOENT") throw err;
    }
    if (exists) throw httpErr(409, "project_exists");
    fs.mkdirSync(target, { mode: 0o700 });
    const st = fs.statSync(target);
    return { name, updated_at: Math.floor(st.mtimeMs) };
  }

  /**
   * Resolve a relative path inside a project directory.
   * Rejects "..", absolute paths, NUL bytes, .git internals, and ANY symlink along the path.
   */
  function resolveProjectSubpath(projectName, rawRel, { allowEmpty = false, expectDir = false, expectFile = false } = {}) {
    const { name: projName, dir: projReal } = resolveProjectDir(projectName);
    const raw = String(rawRel ?? "").trim();
    if (!raw) {
      if (!allowEmpty) throw httpErr(400, "invalid_path");
      const st = fs.statSync(projReal);
      return { project: projName, projReal, relPath: "", name: projName, absPath: projReal, stat: st };
    }
    if (raw.includes("\0") || raw.startsWith("/") || raw.startsWith("\\")) {
      throw httpErr(400, "invalid_path");
    }
    const trimmed = raw.replace(/\/+$/, "");
    if (!trimmed) {
      if (!allowEmpty) throw httpErr(400, "invalid_path");
      const st = fs.statSync(projReal);
      return { project: projName, projReal, relPath: "", name: projName, absPath: projReal, stat: st };
    }
    const segs = trimmed.split(/[\\/]+/);
    for (const seg of segs) {
      if (!seg || seg === "." || seg === ".." || seg === ".git") {
        throw httpErr(400, "invalid_path");
      }
    }

    let cur = projReal;
    let lastSt = null;
    for (const seg of segs) {
      cur = path.join(cur, seg);
      let lst;
      try {
        lst = fs.lstatSync(cur);
      } catch (err) {
        if (err && err.code === "ENOENT") throw httpErr(404, "file_not_found");
        throw err;
      }
      if (lst.isSymbolicLink()) {
        throw httpErr(403, "symlink_not_allowed");
      }
      lastSt = lst;
    }

    let real;
    try {
      real = fs.realpathSync(cur);
    } catch {
      throw httpErr(403, "path_traversal_blocked");
    }
    if (real !== projReal && !isWithinDir(projReal, real)) {
      throw httpErr(403, "path_traversal_blocked");
    }
    if (expectDir && !lastSt.isDirectory()) throw httpErr(400, "not_a_directory");
    if (expectFile && !lastSt.isFile()) throw httpErr(400, "not_a_file");

    return {
      project: projName,
      projReal,
      relPath: segs.join("/"),
      name: segs[segs.length - 1],
      absPath: real,
      stat: lastSt,
    };
  }

  function listProjectFiles(projectName, subpath = "") {
    const resolved = resolveProjectSubpath(projectName, subpath, { allowEmpty: true, expectDir: true });
    const items = [];
    let truncated = false;

    const SKIP_DIRS = new Set([".git", ATTACHMENTS_DIRNAME]);

    function walk(absDir, relPrefix, depth) {
      if (truncated || depth > 12) return;
      let entries;
      try {
        entries = fs.readdirSync(absDir, { withFileTypes: true });
      } catch {
        return;
      }
      entries.sort((a, b) => {
        const ad = a.isDirectory() ? 0 : 1;
        const bd = b.isDirectory() ? 0 : 1;
        if (ad !== bd) return ad - bd;
        return a.name.localeCompare(b.name);
      });
      for (const ent of entries) {
        if (truncated) return;
        if (!ent.name || SKIP_DIRS.has(ent.name)) continue;
        if (ent.isSymbolicLink()) continue; // never surface symlinks (esp. escaping links)
        const full = path.join(absDir, ent.name);
        let lst;
        let real;
        try {
          lst = fs.lstatSync(full);
          if (lst.isSymbolicLink()) continue;
          real = fs.realpathSync(full);
          if (!isWithinDir(resolved.projReal, real)) continue;
        } catch {
          continue;
        }
        const rel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
        if (lst.isDirectory()) {
          if (items.length >= MAX_FILES_LIST) {
            truncated = true;
            return;
          }
          items.push({
            path: rel,
            name: ent.name,
            kind: "dir",
            size: 0,
            mtimeMs: Math.floor(lst.mtimeMs),
            previewKind: "none",
          });
          if (ent.name !== "node_modules") {
            walk(real, rel, depth + 1);
          }
        } else if (lst.isFile()) {
          if (items.length >= MAX_FILES_LIST) {
            truncated = true;
            return;
          }
          items.push({
            path: rel,
            name: ent.name,
            kind: "file",
            size: lst.size,
            mtimeMs: Math.floor(lst.mtimeMs),
            previewKind: classifyPreviewKind(ent.name, lst.size),
          });
        }
      }
    }

    walk(resolved.absPath, resolved.relPath, 0);
    return {
      ok: true,
      project: resolved.project,
      subpath: resolved.relPath,
      files: items,
      truncated,
    };
  }

  function previewProjectFile(projectName, relPath) {
    const resolved = resolveProjectSubpath(projectName, relPath, { expectFile: true });
    const ext = extractExt(resolved.name);
    const imgSpec = IMAGE_EXT_TO_TYPE[ext] || null;

    const fd = fs.openSync(resolved.absPath, fs.constants.O_RDONLY | NOFOLLOW);
    try {
      const st = fs.fstatSync(fd);
      if (!st.isFile()) throw httpErr(400, "not_a_file");

      if (imgSpec) {
        if (st.size > MAX_PREVIEW_IMAGE_BYTES) throw httpErr(413, "preview_too_large");
        const buf = Buffer.alloc(st.size);
        let off = 0;
        while (off < st.size) {
          const n = fs.readSync(fd, buf, off, st.size - off, off);
          if (n <= 0) break;
          off += n;
        }
        const slice = buf.subarray(0, off);
        const realKind = detectImageMagic(slice);
        if (!realKind) throw httpErr(400, "invalid_image_magic");
        const mimeByKind = { png: "image/png", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp" };
        const mimeType = mimeByKind[realKind];
        return {
          ok: true,
          project: resolved.project,
          path: resolved.relPath,
          name: resolved.name,
          kind: "image",
          mimeType,
          size: st.size,
          content: "",
          dataUrl: `data:${mimeType};base64,${slice.toString("base64")}`,
        };
      }

      if (st.size > MAX_PREVIEW_TEXT_BYTES) {
        throw httpErr(413, "preview_too_large");
      }
      const buf = Buffer.alloc(st.size);
      let off = 0;
      while (off < st.size) {
        const n = fs.readSync(fd, buf, off, st.size - off, off);
        if (n <= 0) break;
        off += n;
      }
      const slice = buf.subarray(0, off);
      if (!looksLikeSafeText(slice)) {
        throw httpErr(400, "binary_preview_not_supported");
      }
      return {
        ok: true,
        project: resolved.project,
        path: resolved.relPath,
        name: resolved.name,
        kind: "text",
        mimeType: "text/plain; charset=utf-8",
        size: st.size,
        content: slice.toString("utf8"),
        dataUrl: "",
      };
    } finally {
      try { fs.closeSync(fd); } catch {}
    }
  }

  function openProjectFileDownload(projectName, relPath) {
    const resolved = resolveProjectSubpath(projectName, relPath, { expectFile: true });
    const fd = fs.openSync(resolved.absPath, fs.constants.O_RDONLY | NOFOLLOW);
    let st;
    try {
      st = fs.fstatSync(fd);
      if (!st.isFile()) {
        fs.closeSync(fd);
        throw httpErr(400, "not_a_file");
      }
    } catch (err) {
      try { fs.closeSync(fd); } catch {}
      throw err;
    }
    const ext = extractExt(resolved.name);
    const mimeType = DOWNLOAD_MIME_BY_EXT[ext] || "application/octet-stream";
    const stream = fs.createReadStream(null, { fd, autoClose: true });
    return {
      stream,
      size: st.size,
      mimeType,
      filename: resolved.name,
      contentDisposition: contentDispositionAttachment(resolved.name),
    };
  }

  function buildProjectArchiveZip(projectName, subpath = "") {
    const resolved = resolveProjectSubpath(projectName, subpath, { allowEmpty: true, expectDir: true });
    const tmpName = `cuh-archive-${process.pid}-${crypto.randomBytes(6).toString("hex")}.zip`;
    const zipPath = path.join(os.tmpdir(), tmpName);
    const r = spawnSync(
      pyBin,
      ["-c", PYTHON_ZIP_ARCHIVE_SCRIPT, resolved.projReal, resolved.absPath, zipPath, String(MAX_ARCHIVE_BYTES)],
      { env: buildSafeChildEnv(), stdio: ["ignore", "pipe", "pipe"], timeout: 60000 },
    );
    const cleanup = () => {
      try { fs.unlinkSync(zipPath); } catch {}
    };
    if (r.error || r.status !== 0) {
      cleanup();
      if (r.status === 3) throw httpErr(413, "archive_too_large");
      if (r.status === 4) throw httpErr(403, "path_traversal_blocked");
      throw httpErr(500, "archive_failed");
    }
    let st;
    try {
      st = fs.statSync(zipPath);
    } catch {
      cleanup();
      throw httpErr(500, "archive_failed");
    }
    const baseName = resolved.relPath
      ? `${resolved.project}-${resolved.relPath.replace(/[^A-Za-z0-9._-]+/g, "_")}.zip`
      : `${resolved.project}.zip`;
    return {
      zipPath,
      size: st.size,
      filename: baseName,
      contentDisposition: contentDispositionAttachment(baseName),
      cleanup,
    };
  }

  // ---------- Attachment Upload & Resolution ----------

  function ensureAttachmentDir(projectDir, sessionId, { create = false } = {}) {
    const sid = validateSessionId(sessionId);
    const projReal = fs.realpathSync(projectDir);
    if (!isWithinDir(rootRealPath(), projReal)) throw httpErr(403, "path_traversal_blocked");

    const baseDir = path.join(projReal, ATTACHMENTS_DIRNAME);
    const baseSt = assertNotSymlink(baseDir);
    if (!baseSt) {
      if (!create) return null;
      fs.mkdirSync(baseDir, { mode: 0o700 });
    } else if (!baseSt.isDirectory()) {
      throw httpErr(403, "invalid_attachment_dir");
    }

    const sessDir = path.join(baseDir, sid);
    const sessSt = assertNotSymlink(sessDir);
    if (!sessSt) {
      if (!create) return null;
      fs.mkdirSync(sessDir, { mode: 0o700 });
    } else if (!sessSt.isDirectory()) {
      throw httpErr(403, "invalid_attachment_dir");
    }

    const realSessDir = fs.realpathSync(sessDir);
    if (!isWithinDir(projReal, realSessDir)) throw httpErr(403, "path_traversal_blocked");
    return realSessDir;
  }

  function uploadAttachment({ sessionId, filename, mimeType = "", dataBase64 = "" }) {
    const sid = validateSessionId(sessionId);
    const session = store.getWorkspaceSession(sid);
    if (!session) throw httpErr(404, "session_not_found");
    const { dir: projectDir } = resolveProjectDir(session.project);

    const rawB64 = String(dataBase64 || "").trim().replace(/^data:[^;]+;base64,/i, "").replace(/\s+/g, "");
    if (!rawB64) throw httpErr(400, "empty_file");
    if (!/^[A-Za-z0-9+/=]+$/.test(rawB64)) throw httpErr(400, "invalid_base64");
    const approxBytes = Math.floor((rawB64.length * 3) / 4);
    if (approxBytes > MAX_ATTACHMENT_BYTES + 64) throw httpErr(413, "file_too_large");

    const buf = Buffer.from(rawB64, "base64");
    if (buf.length === 0) throw httpErr(400, "empty_file");
    if (buf.length > MAX_ATTACHMENT_BYTES) throw httpErr(413, "file_too_large");

    const { displayName, ext } = sanitizeFilename(filename);
    const declaredMime = String(mimeType || "").trim().toLowerCase();
    const imgSpec = IMAGE_EXT_TO_TYPE[ext] || null;
    const docSpec = BINARY_DOC_EXT_TO_SPEC[ext] || null;
    const isImageIntent = Boolean(imgSpec) || (!docSpec && declaredMime.startsWith("image/"));

    let kind = "text";
    let finalMime = "text/plain";
    let finalExt = ext || ".txt";

    if (isImageIntent) {
      const realKind = detectImageMagic(buf);
      if (!realKind) throw httpErr(400, "invalid_image_magic");
      if (imgSpec && imgSpec.kind !== realKind) throw httpErr(400, "invalid_image_magic");
      const mimeByKind = { png: "image/png", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp" };
      const extByKind = { png: ".png", jpeg: ".jpg", gif: ".gif", webp: ".webp" };
      if (
        declaredMime.startsWith("image/") &&
        declaredMime !== mimeByKind[realKind] &&
        !(realKind === "jpeg" && declaredMime === "image/jpg")
      ) {
        throw httpErr(400, "invalid_image_magic");
      }
      kind = "image";
      finalMime = mimeByKind[realKind];
      finalExt = imgSpec ? ext : extByKind[realKind];
    } else if (docSpec) {
      if (!matchesBinaryDocMagic(buf, docSpec.magic)) {
        throw httpErr(400, "invalid_file_magic");
      }
      kind = "file";
      finalMime = docSpec.mime;
      finalExt = ext;
    } else if (TEXT_EXTS.has(ext)) {
      if (!looksLikeSafeText(buf)) throw httpErr(400, "binary_file_rejected");
      kind = "text";
      finalMime = declaredMime && /^text\/|application\/json/.test(declaredMime) ? declaredMime : "text/plain";
      finalExt = ext;
    } else {
      throw httpErr(400, "unsupported_file_type");
    }

    const attachDir = ensureAttachmentDir(projectDir, sid, { create: true });
    const id = crypto.randomBytes(6).toString("hex");
    const stemRaw = ext && displayName.toLowerCase().endsWith(ext)
      ? displayName.slice(0, -ext.length)
      : path.basename(displayName, path.extname(displayName));
    const stem = stemRaw.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^\.+/, "").slice(0, 48) || "file";
    const safeName = `${id}-${stem}${finalExt}`;
    const destPath = path.join(attachDir, safeName);

    assertNotSymlink(destPath);
    const fd = fs.openSync(
      destPath,
      fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | NOFOLLOW,
      0o600,
    );
    try {
      fs.writeSync(fd, buf, 0, buf.length, 0);
    } finally {
      fs.closeSync(fd);
    }
    const realDest = fs.realpathSync(destPath);
    if (!isWithinDir(attachDir, realDest)) {
      try { fs.unlinkSync(destPath); } catch {}
      throw httpErr(403, "path_traversal_blocked");
    }

    return {
      id,
      sessionId: sid,
      filename: displayName,
      safeName,
      mimeType: finalMime,
      kind,
      sizeBytes: buf.length,
    };
  }

  function readAttachmentImage(sessionId, safeName) {
    const sid = validateSessionId(sessionId);
    const name = String(safeName || "").trim();
    if (!SAFE_ATTACHMENT_NAME_RE.test(name) || name.includes("..")) {
      throw httpErr(400, "invalid_attachment_name");
    }
    const session = store.getWorkspaceSession(sid);
    if (!session) throw httpErr(404, "session_not_found");
    const { dir: projectDir } = resolveProjectDir(session.project);
    const attachDir = ensureAttachmentDir(projectDir, sid, { create: false });
    if (!attachDir) throw httpErr(404, "attachment_not_found");
    const target = path.join(attachDir, name);
    const st = assertNotSymlink(target);
    if (!st || !st.isFile()) throw httpErr(404, "attachment_not_found");
    const realTarget = fs.realpathSync(target);
    if (!isWithinDir(attachDir, realTarget)) throw httpErr(403, "path_traversal_blocked");
    const buf = fs.readFileSync(realTarget);
    const realKind = detectImageMagic(buf);
    if (!realKind) throw httpErr(400, "invalid_image_magic");
    const mimeByKind = { png: "image/png", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp" };
    return { buf, mimeType: mimeByKind[realKind] };
  }

  function resolveSessionAttachments(projectDir, sessionId, rawList) {
    if (!Array.isArray(rawList) || rawList.length === 0) return { attachDir: "", items: [] };
    if (rawList.length > MAX_ATTACHMENTS_PER_TURN) throw httpErr(400, "too_many_attachments");
    const attachDir = ensureAttachmentDir(projectDir, sessionId, { create: false });
    if (!attachDir) throw httpErr(400, "attachment_not_found");
    const items = [];
    const seen = new Set();
    for (const raw of rawList) {
      if (!raw || typeof raw !== "object") throw httpErr(400, "invalid_attachment");
      const safeName = String(raw.safeName || "").trim();
      if (!SAFE_ATTACHMENT_NAME_RE.test(safeName) || safeName.includes("..")) {
        throw httpErr(400, "invalid_attachment_name");
      }
      if (seen.has(safeName)) continue;
      seen.add(safeName);
      const fullPath = path.join(attachDir, safeName);
      const st = assertNotSymlink(fullPath);
      if (!st || !st.isFile()) throw httpErr(400, "attachment_not_found");
      const realPath = fs.realpathSync(fullPath);
      if (!isWithinDir(attachDir, realPath)) throw httpErr(403, "path_traversal_blocked");
      const ext = extractExt(safeName);
      const imgSpec = IMAGE_EXT_TO_TYPE[ext] || null;
      const docSpec = BINARY_DOC_EXT_TO_SPEC[ext] || null;
      const filename = String(raw.filename || safeName).replace(/[\u0000-\u001f\u007f]/g, "").slice(0, 64) || safeName;
      items.push({
        id: String(raw.id || safeName.split("-")[0] || ""),
        safeName,
        filename,
        kind: imgSpec ? "image" : docSpec ? "file" : "text",
        mimeType: imgSpec ? imgSpec.mime : docSpec ? docSpec.mime : "text/plain",
        sizeBytes: st.size,
        absPath: realPath,
      });
    }
    return { attachDir, items };
  }

  function removeSessionAttachments(session) {
    if (!session) return;
    try {
      const { dir: projectDir } = resolveProjectDir(session.project);
      const attachDir = ensureAttachmentDir(projectDir, session.id, { create: false });
      if (attachDir && isWithinDir(projectDir, attachDir)) {
        fs.rmSync(attachDir, { recursive: true, force: true });
      }
    } catch {
      // Best-effort cleanup if project dir was already removed
    }
  }

  // ---------- Kernel POSIX fcntl.flock() lock management ----------

  function probeExternalLock() {
    if (activeRun || acquiringLock) return { busy: true, error: "" };
    if (!fs.existsSync(lockFile)) return { busy: false, error: "" };
    try {
      const r = spawnSync(pyBin, ["-c", PYTHON_LOCK_PROBE_SCRIPT, lockFile], {
        env: buildSafeChildEnv(),
        stdio: ["ignore", "ignore", "pipe"],
        timeout: 3000,
      });
      if (r.status === 0) return { busy: false, error: "" };
      if (r.status === 2) return { busy: true, error: "" };
      // Never silently mask unexpected permission/probe errors: fail closed.
      const errText = redactSecrets(String(r.stderr || r.error?.message || `probe_exit_${r.status}`), 160);
      return { busy: true, error: errText || "lock_probe_failed" };
    } catch (err) {
      return { busy: true, error: redactSecrets(err?.message || "lock_probe_failed", 160) };
    }
  }

  function isExternalLockBusy() {
    return probeExternalLock().busy;
  }

  function acquireKernelLock() {
    return new Promise((resolve, reject) => {
      try {
        fs.mkdirSync(path.dirname(lockFile), { recursive: true, mode: 0o755 });
      } catch {}
      const proc = spawn(pyBin, ["-u", "-c", PYTHON_LOCK_HOLD_SCRIPT, lockFile], {
        env: buildSafeChildEnv(),
        stdio: ["pipe", "pipe", "pipe"],
      });
      let settled = false;
      let stdoutBuf = "";
      let stderrBuf = "";
      let released = false;

      const release = () => {
        if (released) return Promise.resolve();
        released = true;
        return new Promise((done) => {
          if (proc.exitCode !== null || proc.signalCode !== null) return done();
          let finished = false;
          const finish = () => {
            if (finished) return;
            finished = true;
            clearTimeout(hard);
            done();
          };
          proc.once("close", finish);
          try { proc.stdin.end(); } catch {}
          try { proc.kill("SIGTERM"); } catch {}
          const hard = setTimeout(() => {
            try { proc.kill("SIGKILL"); } catch {}
            finish();
          }, 1500);
          hard.unref?.();
        });
      };

      const timeout = setTimeout(() => {
        if (settled) return;
        settled = true;
        release();
        reject(httpErr(500, "lock_timeout"));
      }, 5000);
      timeout.unref?.();

      proc.stdout.setEncoding("utf8");
      proc.stdout.on("data", (chunk) => {
        if (settled) return;
        stdoutBuf += chunk;
        const nl = stdoutBuf.indexOf("\n");
        if (nl < 0) return;
        const line = stdoutBuf.slice(0, nl).trim();
        settled = true;
        clearTimeout(timeout);
        if (line === "LOCKED") {
          resolve({ proc, release });
        } else if (line === "BUSY") {
          release();
          reject(httpErr(409, "session_busy", BUSY_MESSAGE));
        } else {
          release();
          reject(httpErr(500, "lock_failed"));
        }
      });

      proc.stderr.setEncoding("utf8");
      proc.stderr.on("data", (chunk) => {
        if (stderrBuf.length < 512) stderrBuf += chunk;
      });

      proc.once("error", () => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        reject(httpErr(500, "lock_helper_error"));
      });

      proc.once("close", (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        if (code === 2) reject(httpErr(409, "session_busy", BUSY_MESSAGE));
        else reject(httpErr(500, "lock_failed", stderrBuf ? redactSecrets(stderrBuf, 160) : ""));
      });
    });
  }

  // ---------- Live Quota Persistence from rate_limit_event ----------

  function persistLiveQuota(entry) {
    if (!entry || !store?.upsertAccountQuotas) return;
    const meta = homeDir ? readClaudeAccountMeta(homeDir) : { email: "", plan: "" };
    const acctId = meta.email || quotaAccountId;
    const acctLabel = quotaAccountLabel || acctId;
    const quotaKey = `local:claude:${acctId}`;

    // Preserve any existing 5H/7D window if this event only updated one window.
    const existing = (store.listAccountQuotas?.() || []).find((r) => r.quota_key === quotaKey) || null;
    const fivePct = entry.five_hour_pct != null ? entry.five_hour_pct : existing?.five_hour_pct ?? null;
    const fiveReset = entry.five_hour_resets_at || existing?.five_hour_resets_at || 0;
    const sevenPct = entry.seven_day_pct != null ? entry.seven_day_pct : existing?.seven_day_pct ?? null;
    const sevenReset = entry.seven_day_resets_at || existing?.seven_day_resets_at || 0;
    const rejected =
      /reject|block|exceed/i.test(`${entry.five_hour_status || ""} ${entry.seven_day_status || ""}`) ||
      (fivePct != null && fivePct >= 100) ||
      (sevenPct != null && sevenPct >= 100);

    const rec = sanitizeQuotaRecord({
      quota_key: quotaKey,
      provider: "claude",
      source: "workspace",
      group_label: "本机 Claude",
      account_id: acctId,
      account_label: acctLabel,
      node_name: quotaAccountId,
      device_id: "local-workstation",
      plan_type: entry.plan_type || meta.plan || existing?.plan_type || "",
      status: rejected ? "cooldown" : "ok",
      five_hour_pct: fivePct,
      five_hour_resets_at: fiveReset,
      seven_day_pct: sevenPct,
      seven_day_resets_at: sevenReset,
      aliases: [...new Set([acctId, quotaAccountId, quotaAccountLabel, meta.email].filter(Boolean))],
      updated_at_ms: Date.now(),
    });
    if (!rec) return;
    try {
      store.upsertAccountQuotas([rec]);
      onQuotaUpdated?.();
    } catch {}
  }

  // ---------- Status & Session CRUD ----------

  function getStatus() {
    const bin = resolveClaudeBin(explicitClaudeBin);
    const probe = probeExternalLock();
    return {
      ok: true,
      claudeBinAvailable: Boolean(bin),
      lockBusy: probe.busy,
      egressBlocked: isEgressBlocked(),
      activeSessionId: activeRun ? activeRun.sessionId : "",
      workspaceRoot: rootDir,
      models: WORKSPACE_MODELS,
      defaultPermissionMode,
      permissionModes: WORKSPACE_PERMISSION_MODES,
    };
  }

  function listSessions() {
    return store.listWorkspaceSessions(200);
  }

  function createSession({ title = "", project = "default", model = "" } = {}) {
    const proj = resolveProjectDir(project || "default");
    const cleanModel = validateModel(model);
    const cleanTitle = String(title || "").replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, 120);
    const id = `ws_${crypto.randomBytes(8).toString("hex")}`;
    return store.createWorkspaceSession({
      id,
      title: cleanTitle,
      project: proj.name,
      model: cleanModel,
      now: Date.now(),
    });
  }

  function getSessionDetail(id) {
    const sid = validateSessionId(id);
    const session = store.getWorkspaceSession(sid);
    if (!session) throw httpErr(404, "session_not_found");
    const messages = store.listWorkspaceMessages(sid);
    return { session, messages };
  }

  function updateSession(id, patch = {}) {
    const sid = validateSessionId(id);
    const existing = store.getWorkspaceSession(sid);
    if (!existing) throw httpErr(404, "session_not_found");
    const next = { updated_at: Date.now() };
    if (patch.title !== undefined) {
      next.title = String(patch.title || "").replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, 120);
    }
    if (patch.model !== undefined) {
      next.model = validateModel(patch.model);
    }
    return store.updateWorkspaceSession(sid, next);
  }

  function deleteSession(id) {
    const sid = validateSessionId(id);
    if (activeRun && activeRun.sessionId === sid) {
      throw httpErr(409, "session_running");
    }
    const removed = store.deleteWorkspaceSession(sid);
    if (!removed) throw httpErr(404, "session_not_found");
    removeSessionAttachments(removed);
    return removed;
  }

  // ---------- Process Group Kill / Abort ----------

  function terminateChild(run) {
    if (!run || !run.child) return;
    const pid = run.child.pid;
    if (!pid || run.child.exitCode !== null) return;
    const sendSig = (sig) => {
      try {
        process.kill(-pid, sig);
      } catch {
        try { run.child.kill(sig); } catch {}
      }
    };
    sendSig("SIGTERM");
    if (!run.killTimer) {
      run.killTimer = setTimeout(() => {
        if (run.child && run.child.exitCode === null) sendSig("SIGKILL");
      }, Math.max(200, Number(abortGraceMs) || 3000));
      run.killTimer.unref?.();
    }
  }

  async function abortChat(sessionId = "") {
    if (!activeRun) return { aborted: false, activeSessionId: "" };
    const sid = String(sessionId || "").trim();
    if (sid && activeRun.sessionId !== sid) {
      return { aborted: false, activeSessionId: activeRun.sessionId };
    }
    const target = activeRun;
    target.aborted = true;
    terminateChild(target);
    if (target.donePromise) {
      try {
        await target.donePromise;
      } catch {}
    }
    return { aborted: true, activeSessionId: target.sessionId };
  }

  // ---------- SSE Subscriber Helpers ----------

  function setupSseResponse(req, res) {
    req.setTimeout?.(0);
    res.setTimeout?.(0);
    req.socket?.setNoDelay?.(true);
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-store, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
  }

  function writeSseFrame(res, event, payload) {
    if (!res || res.destroyed || res.writableEnded) return;
    try {
      res.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`);
    } catch {}
  }

  function subscribeToRun(run, req, res, { sendSnapshot = false, startPayload = null } = {}) {
    setupSseResponse(req, res);

    return new Promise((resolveSub) => {
      let detached = false;
      const heartbeat = setInterval(() => {
        if (!res.destroyed && !res.writableEnded) {
          try { res.write(`: ping ${Date.now()}\n\n`); } catch {}
        }
      }, 15000);
      heartbeat.unref?.();

      const detach = ({ endRes = false } = {}) => {
        if (detached) return;
        detached = true;
        clearInterval(heartbeat);
        req.off?.("close", onClose);
        res.off?.("close", onClose);
        run.subscribers.delete(sub);
        if (endRes) {
          try {
            if (!res.destroyed && !res.writableEnded) res.end();
          } catch {}
        }
        resolveSub();
      };

      // Client disconnect (F5 refresh / tab close) ONLY detaches this subscriber;
      // the background claude child process continues uninterrupted.
      const onClose = () => detach({ endRes: false });

      const sub = { res, detach };
      run.subscribers.add(sub);
      req.on("close", onClose);
      res.on("close", onClose);

      if (startPayload) {
        writeSseFrame(res, "start", startPayload);
      }
      if (sendSnapshot) {
        writeSseFrame(res, "snapshot", {
          sessionId: run.sessionId,
          assistantMessageId: run.assistantMessageId,
          claudeSessionId: run.claudeSessionId,
          title: run.title,
          content: run.accText,
          thinking: run.accThinking,
          tool_events: run.toolEvents,
          status: "streaming",
        });
      }
    });
  }

  // ---------- Streaming Chat Execution & Reconnect Catch-Up ----------

  async function streamChat(req, res, body) {
    const sid = validateSessionId(body.sessionId);
    const session = store.getWorkspaceSession(sid);
    if (!session) throw httpErr(404, "session_not_found");

    const userText = String(body.message ?? "").trim();
    if (userText.length > MAX_MESSAGE_CHARS) throw httpErr(400, "message_too_long");

    const requestedModel = body.model !== undefined ? validateModel(body.model) : session.model;
    const effectivePermissionMode = validatePermissionMode(body.permissionMode, defaultPermissionMode);
    const { dir: projectDir } = resolveProjectDir(session.project);
    const { attachDir, items: resolvedAttachments } = resolveSessionAttachments(projectDir, sid, body.attachments);

    if (!userText && resolvedAttachments.length === 0) {
      throw httpErr(400, "empty_message");
    }

    // Fail-closed egress mismatch kill-switch BEFORE acquiring lock or spawning claude.
    if (isEgressBlocked()) {
      throw httpErr(503, "egress_blocked", EGRESS_BLOCKED_MESSAGE);
    }

    const bin = resolveClaudeBin(explicitClaudeBin);
    if (!bin) throw httpErr(503, "claude_not_available");

    if (activeRun || acquiringLock) {
      throw httpErr(409, "session_busy", BUSY_MESSAGE);
    }

    acquiringLock = true;
    let lockHandle;
    try {
      lockHandle = await acquireKernelLock();
    } finally {
      acquiringLock = false;
    }

    // Persist user message (public attachment metadata only; never leak server absPath in UI)
    const now = Date.now();
    const publicAttachments = resolvedAttachments.map(({ absPath: _ignored, ...pub }) => pub);
    const userMsgId = `msg_${crypto.randomBytes(8).toString("hex")}`;
    const assistantMsgId = `msg_${crypto.randomBytes(8).toString("hex")}`;

    const userMsg = store.insertWorkspaceMessage({
      id: userMsgId,
      session_id: sid,
      role: "user",
      content: userText,
      attachments: publicAttachments,
      status: "done",
      created_at: now,
    });

    store.insertWorkspaceMessage({
      id: assistantMsgId,
      session_id: sid,
      role: "assistant",
      content: "",
      thinking: "",
      tool_events: [],
      usage: {},
      cost_usd: 0,
      duration_ms: 0,
      status: "streaming",
      created_at: now + 1,
    });

    // Update model preference or auto-title on first turn
    const shouldAutoTitle = !session.title || session.title === "新对话" || session.title === "New Chat";
    const autoTitle = shouldAutoTitle ? autoTitleFromMessage(userText, publicAttachments) : session.title;
    if (requestedModel !== session.model || autoTitle !== session.title) {
      store.updateWorkspaceSession(sid, { title: autoTitle, model: requestedModel, updated_at: now });
    }

    // Construct stdin prompt (NEVER put user prompt in argv)
    let stdinPrompt = userText;
    if (resolvedAttachments.length > 0) {
      const lines = ["[Attached local files — use Read tool to inspect them]"];
      for (const att of resolvedAttachments) {
        lines.push(`- ${att.filename} (${att.mimeType}): ${att.absPath}`);
      }
      stdinPrompt = userText ? `${lines.join("\n")}\n\n${userText}` : lines.join("\n");
    }

    const args = [
      "-p",
      "--output-format",
      "stream-json",
      "--verbose",
      "--include-partial-messages",
      "--permission-mode",
      effectivePermissionMode,
    ];
    if (session.claude_session_id) {
      args.push("--resume", session.claude_session_id);
    }
    if (requestedModel && requestedModel !== "default") {
      args.push("--model", requestedModel);
    }
    if (attachDir && resolvedAttachments.length > 0) {
      args.push("--add-dir", attachDir);
    }

    const startedAt = Date.now();
    let child;
    try {
      child = spawn(bin, args, {
        cwd: projectDir,
        detached: true,
        env: buildSafeChildEnv(),
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (err) {
      await lockHandle.release();
      const errMsg = redactSecrets(err?.message || "spawn_failed", 200);
      store.updateWorkspaceMessage(assistantMsgId, { status: "error", content: errMsg, duration_ms: Date.now() - startedAt });
      setupSseResponse(req, res);
      writeSseFrame(res, "error", { sessionId: sid, error: "spawn_failed", message: errMsg });
      res.end();
      return;
    }

    let resolveDonePromise;
    const donePromise = new Promise((r) => { resolveDonePromise = r; });

    const run = {
      sessionId: sid,
      assistantMessageId: assistantMsgId,
      title: autoTitle,
      claudeSessionId: session.claude_session_id || "",
      model: requestedModel,
      actualModel: requestedModel,
      project: session.project,
      child,
      lockHandle,
      aborted: false,
      timedOut: false,
      finalized: false,
      killTimer: null,
      timeoutTimer: null,
      checkpointTimer: null,
      checkpointDirty: false,
      donePromise,
      accText: "",
      accThinking: "",
      toolEvents: [],
      subscribers: new Set(),
    };
    activeRun = run;

    const broadcast = (event, payload) => {
      for (const sub of [...run.subscribers]) {
        writeSseFrame(sub.res, event, payload);
      }
    };

    const scheduleCheckpoint = () => {
      if (run.finalized) return;
      run.checkpointDirty = true;
      if (run.checkpointTimer) return;
      run.checkpointTimer = setTimeout(() => {
        run.checkpointTimer = null;
        if (run.finalized || !run.checkpointDirty) return;
        run.checkpointDirty = false;
        try {
          store.updateWorkspaceMessage(assistantMsgId, {
            content: run.accText,
            thinking: run.accThinking,
            tool_events: run.toolEvents,
            duration_ms: Math.max(1, Date.now() - startedAt),
            status: "streaming",
          });
        } catch {}
      }, CHECKPOINT_INTERVAL_MS);
      run.checkpointTimer.unref?.();
    };

    // Single-turn maximum execution watchdog
    if (maxTurnTimeoutMs > 0) {
      run.timeoutTimer = setTimeout(() => {
        if (run.finalized) return;
        run.timedOut = true;
        terminateChild(run);
      }, maxTurnTimeoutMs);
      run.timeoutTimer.unref?.();
    }

    const turnTextEmittedForMsg = new Map();
    const turnThinkEmittedForMsg = new Map();
    const toolIndexById = new Map();
    const seenMessageIds = new Set();
    const seenRequestIds = new Set();
    let sawStreamTextDelta = false;
    let sawStreamThinkDelta = false;
    let currentStreamMsgId = "";
    let pendingTextSep = false;
    let pendingThinkSep = false;
    let usageObj = {};
    let costUsd = 0;
    let durationMs = 0;
    let isErrorResult = false;
    let stderrTail = "";

    function emitTextDelta(delta) {
      if (!delta) return;
      run.accText += delta;
      scheduleCheckpoint();
      broadcast("text", { sessionId: sid, delta });
    }

    function emitThinkDelta(delta) {
      if (!delta) return;
      run.accThinking += delta;
      scheduleCheckpoint();
      broadcast("thinking", { sessionId: sid, delta });
    }

    function handleStreamLine(rawLine) {
      const line = rawLine.trim();
      if (!line) return;
      let ev;
      try {
        ev = JSON.parse(line);
      } catch {
        return;
      }
      if (!ev || typeof ev !== "object") return;

      if (ev.type === "system" && ev.subtype === "init") {
        if (typeof ev.session_id === "string" && ev.session_id.trim()) {
          run.claudeSessionId = ev.session_id.trim();
          store.updateWorkspaceSession(sid, { claude_session_id: run.claudeSessionId, updated_at: Date.now() });
        }
        if (typeof ev.model === "string" && ev.model.trim()) {
          run.actualModel = ev.model.trim();
        }
        broadcast("init", {
          sessionId: sid,
          claudeSessionId: run.claudeSessionId,
          model: String(ev.model || requestedModel || ""),
        });
        return;
      }

      if (ev.type === "rate_limit_event" || ev.rate_limit_info) {
        const entry = claudeStreamJsonToQuotaEntry(line);
        if (entry) persistLiveQuota(entry);
        return;
      }

      if (ev.type === "stream_event" && ev.event && typeof ev.event === "object") {
        const inner = ev.event;
        if (inner.type === "message_start") {
          sawStreamTextDelta = false;
          sawStreamThinkDelta = false;
          currentStreamMsgId = String(inner.message?.id || "");
          if (currentStreamMsgId) seenMessageIds.add(currentStreamMsgId);
          pendingTextSep = Boolean(run.accText);
          pendingThinkSep = Boolean(run.accThinking);
          return;
        }
        if (inner.type === "content_block_delta" && inner.delta) {
          if (inner.delta.type === "text_delta" && typeof inner.delta.text === "string") {
            if (pendingTextSep && run.accText && !run.accText.endsWith("\n")) {
              emitTextDelta("\n\n");
            }
            pendingTextSep = false;
            sawStreamTextDelta = true;
            emitTextDelta(inner.delta.text);
          } else if (inner.delta.type === "thinking_delta" && typeof inner.delta.thinking === "string") {
            if (pendingThinkSep && run.accThinking && !run.accThinking.endsWith("\n")) {
              emitThinkDelta("\n");
            }
            pendingThinkSep = false;
            sawStreamThinkDelta = true;
            emitThinkDelta(inner.delta.thinking);
          }
        }
        return;
      }

      if (ev.type === "assistant" && ev.message && Array.isArray(ev.message.content)) {
        const msgKey = String(ev.message.id || `m_${turnTextEmittedForMsg.size}`);
        if (ev.message.id) seenMessageIds.add(String(ev.message.id));
        if (ev.requestId) seenRequestIds.add(String(ev.requestId));
        if (typeof ev.message.model === "string" && ev.message.model.trim()) {
          run.actualModel = ev.message.model.trim();
        }
        const streamedThisMessage = !currentStreamMsgId || currentStreamMsgId === msgKey;

        let blockThink = "";
        let blockText = "";
        for (const block of ev.message.content) {
          if (!block || typeof block !== "object") continue;
          if (block.type === "thinking" && typeof block.thinking === "string") {
            blockThink += block.thinking;
          } else if (block.type === "text" && typeof block.text === "string") {
            blockText += block.text;
          } else if (block.type === "tool_use") {
            const tid = String(block.id || `tool_${run.toolEvents.length + 1}`);
            if (!toolIndexById.has(tid)) {
              const name = String(block.name || "Tool").slice(0, 64);
              const inputObj = block.input && typeof block.input === "object" ? block.input : {};
              const item = {
                id: tid,
                name,
                summary: summarizeToolInput(name, inputObj),
                input: truncateText(inputObj, MAX_TOOL_PREVIEW_CHARS),
                output: "",
                isError: false,
                done: false,
              };
              toolIndexById.set(tid, run.toolEvents.length);
              run.toolEvents.push(item);
              scheduleCheckpoint();
              broadcast("tool_use", { sessionId: sid, tool: item });
            }
          }
        }
        if (blockThink && !(sawStreamThinkDelta && streamedThisMessage)) {
          const prev = turnThinkEmittedForMsg.get(msgKey) || "";
          if (blockThink.startsWith(prev)) {
            const delta = blockThink.slice(prev.length);
            if (delta) {
              turnThinkEmittedForMsg.set(msgKey, blockThink);
              emitThinkDelta((!prev && run.accThinking && !run.accThinking.endsWith("\n") ? "\n" : "") + delta);
            }
          } else if (blockThink !== prev) {
            turnThinkEmittedForMsg.set(msgKey, blockThink);
            emitThinkDelta((run.accThinking && !run.accThinking.endsWith("\n") ? "\n" : "") + blockThink);
          }
        }
        if (blockText && !(sawStreamTextDelta && streamedThisMessage)) {
          const prev = turnTextEmittedForMsg.get(msgKey) || "";
          if (blockText.startsWith(prev)) {
            const delta = blockText.slice(prev.length);
            if (delta) {
              turnTextEmittedForMsg.set(msgKey, blockText);
              emitTextDelta((!prev && run.accText && !run.accText.endsWith("\n") ? "\n\n" : "") + delta);
            }
          } else if (blockText !== prev) {
            turnTextEmittedForMsg.set(msgKey, blockText);
            emitTextDelta((run.accText && !run.accText.endsWith("\n") ? "\n\n" : "") + blockText);
          }
        }
        return;
      }

      if (ev.type === "user" && ev.message && Array.isArray(ev.message.content)) {
        // Tool execution round completed -> reset stream delta flags for the next assistant step!
        sawStreamTextDelta = false;
        sawStreamThinkDelta = false;
        currentStreamMsgId = "";
        pendingTextSep = Boolean(run.accText);
        pendingThinkSep = Boolean(run.accThinking);
        for (const block of ev.message.content) {
          if (!block || typeof block !== "object" || block.type !== "tool_result") continue;
          const tid = String(block.tool_use_id || "");
          const output = extractToolResultText(block.content);
          const isError = Boolean(block.is_error);
          if (toolIndexById.has(tid)) {
            const item = run.toolEvents[toolIndexById.get(tid)];
            item.output = output;
            item.isError = isError;
            item.done = true;
          }
          scheduleCheckpoint();
          broadcast("tool_result", { sessionId: sid, toolUseId: tid, output, isError });
        }
        return;
      }

      if (ev.type === "result") {
        if (typeof ev.session_id === "string" && ev.session_id.trim()) {
          run.claudeSessionId = ev.session_id.trim();
        }
        if (!run.accText && typeof ev.result === "string" && ev.result.length > 0) {
          emitTextDelta(ev.result);
        }
        if (ev.usage && typeof ev.usage === "object") usageObj = ev.usage;
        if (Number.isFinite(Number(ev.total_cost_usd))) costUsd = Number(ev.total_cost_usd);
        if (Number.isFinite(Number(ev.duration_ms))) durationMs = Math.max(0, Math.floor(Number(ev.duration_ms)));
        if (ev.is_error === true) isErrorResult = true;
      }
    }

    const decoder = new StringDecoder("utf8");
    let lineBuf = "";
    child.stdout.on("data", (chunk) => {
      lineBuf += decoder.write(chunk);
      let nl;
      while ((nl = lineBuf.indexOf("\n")) >= 0) {
        const line = lineBuf.slice(0, nl);
        lineBuf = lineBuf.slice(nl + 1);
        handleStreamLine(line);
      }
    });

    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      stderrTail = (stderrTail + chunk).slice(-2000);
    });

    const finish = async (code, signal, spawnErr = null) => {
      if (run.finalized) return;
      run.finalized = true;
      if (run.killTimer) clearTimeout(run.killTimer);
      if (run.timeoutTimer) clearTimeout(run.timeoutTimer);
      if (run.checkpointTimer) clearTimeout(run.checkpointTimer);

      // Flush remaining stdout line buffer
      lineBuf += decoder.end();
      if (lineBuf.trim()) handleStreamLine(lineBuf);

      // Release kernel flock BEFORE updating state / closing SSE so immediate next request sees unlocked
      if (activeRun === run) activeRun = null;
      await lockHandle.release();

      const elapsed = durationMs || Math.max(1, Date.now() - startedAt);
      let status = "done";
      let errText = "";
      if (run.timedOut) {
        status = "timeout";
        errText = `单轮执行超过最大时限（${Math.round(maxTurnTimeoutMs / 1000)}s），已自动终止并保存当前内容`;
      } else if (run.aborted) {
        status = "aborted";
      } else if (spawnErr || isErrorResult || (code !== 0 && code !== null) || signal) {
        status = "error";
        errText = redactSecrets(
          spawnErr?.message || stderrTail.trim() || `Claude exited with code ${code ?? signal}`,
          400,
        );
        if (!run.accText) run.accText = errText;
      }

      const savedMsg = store.updateWorkspaceMessage(assistantMsgId, {
        content: run.accText,
        thinking: run.accThinking,
        tool_events: run.toolEvents,
        usage: usageObj,
        cost_usd: costUsd,
        duration_ms: elapsed,
        status,
      });

      const updatedSession = store.recordWorkspaceTurn(sid, {
        claudeSessionId: run.claudeSessionId,
        title: autoTitle,
        costUsd,
        totalTokens: computeTotalTokens(usageObj),
        now: Date.now(),
      });

      try {
        onTurnCompleted?.({
          assistantMsgId,
          session: updatedSession,
          claudeSessionId: run.claudeSessionId,
          model: run.actualModel || requestedModel || "",
          usage: usageObj,
          costUsd,
          startedAt,
          finishedAt: Date.now(),
          seenMessageIds: [...seenMessageIds],
          seenRequestIds: [...seenRequestIds],
        });
      } catch {}

      if (status === "timeout") {
        broadcast("timeout", {
          sessionId: sid,
          error: "turn_timeout",
          message: savedMsg,
          session: updatedSession,
        });
      } else if (status === "aborted") {
        broadcast("aborted", { sessionId: sid, message: savedMsg, session: updatedSession });
      } else if (status === "error") {
        broadcast("error", {
          sessionId: sid,
          error: "claude_error",
          message: errText || run.accText,
          assistantMessage: savedMsg,
          session: updatedSession,
        });
      } else {
        broadcast("done", { sessionId: sid, message: savedMsg, session: updatedSession });
      }

      for (const sub of [...run.subscribers]) {
        sub.detach({ endRes: true });
      }
      resolveDonePromise();
    };

    child.once("error", (err) => finish(null, null, err));
    child.once("close", (code, signal) => finish(code, signal, null));

    // Attach initial HTTP response BEFORE delivering stdin so no early stdout delta is missed.
    const subDone = subscribeToRun(run, req, res, {
      sendSnapshot: false,
      startPayload: {
        sessionId: sid,
        userMessage: userMsg,
        assistantMessageId: assistantMsgId,
        title: autoTitle,
      },
    });

    // Deliver prompt via stdin and close stdin cleanly
    child.stdin.on("error", () => {});
    child.stdin.end(stdinPrompt, "utf8");

    // Wait for either the initial client to disconnect or the run to finish.
    // If client disconnects early (e.g., F5 refresh), subDone resolves cleanly while child keeps running!
    await subDone;
  }

  async function attachSessionStream(req, res, sessionId) {
    const sid = validateSessionId(sessionId);
    const session = store.getWorkspaceSession(sid);
    if (!session) throw httpErr(404, "session_not_found");

    if (activeRun && activeRun.sessionId === sid && !activeRun.finalized) {
      await subscribeToRun(activeRun, req, res, { sendSnapshot: true });
      return;
    }

    // Run already settled before client reconnected: emit final state immediately and close SSE.
    setupSseResponse(req, res);
    const messages = store.listWorkspaceMessages(sid);
    const lastAssistant = [...messages].reverse().find((m) => m.role === "assistant") || null;
    if (lastAssistant) {
      const evName =
        lastAssistant.status === "aborted"
          ? "aborted"
          : lastAssistant.status === "timeout"
            ? "timeout"
            : lastAssistant.status === "error"
              ? "error"
              : "done";
      if (evName === "error") {
        writeSseFrame(res, "error", {
          sessionId: sid,
          error: "claude_error",
          message: lastAssistant.content || "error",
          assistantMessage: lastAssistant,
          session,
        });
      } else {
        writeSseFrame(res, evName, { sessionId: sid, message: lastAssistant, session });
      }
    } else {
      writeSseFrame(res, "done", { sessionId: sid, message: null, session });
    }
    res.end();
  }

  function shutdown() {
    if (activeRun) {
      const r = activeRun;
      r.aborted = true;
      if (r.timeoutTimer) clearTimeout(r.timeoutTimer);
      if (r.checkpointTimer) clearTimeout(r.checkpointTimer);
      for (const sub of [...r.subscribers]) {
        sub.detach({ endRes: true });
      }
      terminateChild(r);
      r.lockHandle?.release?.();
      activeRun = null;
    }
  }

  return {
    rootDir,
    lockFile,
    getStatus,
    isEgressBlocked,
    listProjects,
    createProject,
    resolveProjectDir,
    listProjectFiles,
    previewProjectFile,
    openProjectFileDownload,
    buildProjectArchiveZip,
    listSessions,
    createSession,
    getSessionDetail,
    updateSession,
    deleteSession,
    uploadAttachment,
    readAttachmentImage,
    streamChat,
    attachSessionStream,
    abortChat,
    shutdown,
  };
}
