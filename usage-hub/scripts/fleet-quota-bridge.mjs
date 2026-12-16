#!/usr/bin/env node
// Host-side live quota bridge for the US 5-node Claude fleet (runs on the HOST, never in a container).
//
// The UsageHub container gets NO docker.sock. Instead it POSTs /refresh to this bridge over a
// bind-mounted Unix socket (FLEET_QUOTA_REFRESH_SOCK) or loopback HTTP (FLEET_QUOTA_REFRESH_URL).
// The bridge runs the native `orca-ide account list --json` inside every container concurrently,
// keeps ONLY numeric 5H/7D windows + plan type, and atomically merges them into /state/quota.json.
//
// Env:
//   FLEET_BRIDGE_SOCK        Unix socket path to listen on (e.g. /opt/orca-usage-hub/run/quota-refresh.sock)
//   FLEET_BRIDGE_SOCK_GID    Optional numeric GID to chgrp the Unix socket (e.g. 1001 for container user)
//   FLEET_BRIDGE_PORT        ...or a loopback TCP port instead (binds 127.0.0.1 only)
//   FLEET_STATE_DIR          Directory holding quota.json (default /opt/orca-fleet/state)
//   FLEET_NODES              Comma list (default claude-1..claude-5)
//   FLEET_EXEC_TEMPLATE      Command per node, {node} placeholder
//                            (default: "docker exec -e ORCA_USER_DATA_PATH=/home/coder/.orca-data -u coder orca-{node} orca-ide account list --json")
//   LOCAL_QUOTA_FORWARD_URL  Optional loopback URL (e.g. http://127.0.0.1:18791/refresh) forwarded via POST /local
//   QUOTA_REFRESH_SECRET     Optional; required as X-Refresh-Secret header when set
//   FLEET_EXEC_TIMEOUT_MS    Per-node timeout (default 10000)
//   FLEET_BRIDGE_TTL_MS      Short cache TTL to prevent stampedes (default 15000; bypass with ?force=1)

import { execFile, execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readCappedText, redactSecrets } from "../src/quotas.mjs";

function safeEqual(a, b) {
  const sa = String(a || "");
  const sb = String(b || "");
  if (!sa || !sb) return false;
  const ha = crypto.createHash("sha256").update(sa, "utf8").digest();
  const hb = crypto.createHash("sha256").update(sb, "utf8").digest();
  return crypto.timingSafeEqual(ha, hb);
}

/** Map one container's `orca-ide account list --json` to a quota.json entry (numbers only). */
export function claudeReadingToQuotaEntry(json, nowMs = Date.now()) {
  const root = json && json.result ? json.result : json || {};
  const c = root.rateLimits && root.rateLimits.claude;
  if (!c || c.status !== "ok") return null;
  const pct = (w) => (w && Number.isFinite(Number(w.usedPercent)) ? Math.max(0, Math.min(100, Number(w.usedPercent))) : null);
  const sec = (w) => (w && Number(w.resetsAt) > 0 ? Math.floor(Number(w.resetsAt) > 1e11 ? Number(w.resetsAt) / 1000 : Number(w.resetsAt)) : 0);
  const st = (p) => (p == null ? "" : p >= 100 ? "rejected" : p >= 80 ? "allowed_warning" : "allowed");
  const five = pct(c.session);
  const seven = pct(c.weekly);
  return {
    five_hour_pct: five,
    five_hour_resets_at: sec(c.session),
    five_hour_status: st(five),
    seven_day_pct: seven,
    seven_day_resets_at: sec(c.weekly),
    seven_day_status: st(seven),
    plan_type: typeof c.planType === "string" ? c.planType.slice(0, 40) : "",
    updated_at: Math.floor((Number(c.updatedAt) || nowMs) / 1000),
  };
}

export function safeExecError(err) {
  if (!err) return "";
  if (err.killed || err.signal) return `killed_${String(err.signal || "timeout").replace(/[^A-Z0-9_]/gi, "")}`.slice(0, 40);
  if (typeof err.code === "number") return `exit_${err.code}`;
  if (typeof err.code === "string" && /^[A-Z0-9_]{2,40}$/.test(err.code)) return err.code;
  return "exec_failed";
}

export function scrubExecArgv(argv) {
  if (argv[0] === "docker" && argv[1] === "exec" && !argv.includes("EGRESS_PROXY_URL=")) {
    return ["docker", "exec", "-e", "EGRESS_PROXY_URL=", ...argv.slice(2)];
  }
  return argv;
}

const DEFAULT_DOCKER_EXEC_TEMPLATE =
  "docker exec -e EGRESS_PROXY_URL= -u coder orca-{node} bash -lc 'ORCA_USER_DATA_PATH=/home/coder/.orca-data orca-ide account list --json'";
const DEFAULT_DOCKER_FALLBACK_TEMPLATE =
  "docker exec -e EGRESS_PROXY_URL= -u coder orca-{node} bash -lc 'claude -p hi --model claude-haiku-4-5 --max-turns 1 --no-session-persistence --output-format stream-json --verbose'";

/** Split a command template into argv tokens, honoring single/double quotes without a host shell. */
export function splitExecTemplate(template) {
  const s = String(template || "");
  const out = [];
  let cur = "";
  let quote = "";
  let inTok = false;
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (quote) {
      if (ch === quote) quote = "";
      else if (quote === '"' && ch === "\\" && i + 1 < s.length) cur += s[++i];
      else cur += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      inTok = true;
    } else if (/\s/.test(ch)) {
      if (inTok) {
        out.push(cur);
        cur = "";
        inTok = false;
      }
    } else {
      cur += ch;
      inTok = true;
    }
  }
  if (inTok) out.push(cur);
  return out;
}

/**
 * Parse live 5H/7D rate_limit_event lines from `claude -p ... --output-format stream-json --verbose`.
 * Used only as a fallback when `orca-ide account list --json` reports stale-token / non-ok.
 */
export function claudeStreamJsonToQuotaEntry(stdout, { planType = "", nowMs = Date.now() } = {}) {
  const lines = String(stdout || "").split(/\r?\n/);
  let five = null;
  let fiveReset = 0;
  let fiveStatus = "";
  let seven = null;
  let sevenReset = 0;
  let sevenStatus = "";
  let found = false;

  const pctFromUtil = (u) => {
    const n = Number(u);
    if (!Number.isFinite(n)) return null;
    // stream-json utilization is a 0..1 fraction (e.g. 0.31 -> 31%).
    const scaled = n >= 0 && n <= 1 ? n * 100 : n;
    return Math.max(0, Math.min(100, Math.round(scaled * 10) / 10));
  };
  const secOf = (v) => {
    const n = Number(v);
    if (!Number.isFinite(n) || n <= 0) return 0;
    return Math.floor(n > 1e11 ? n / 1000 : n);
  };
  const stOf = (raw, p) => {
    const s = String(raw || "").trim().toLowerCase();
    if (s === "allowed" || s === "allowed_warning" || s === "rejected") return s;
    return p == null ? "" : p >= 100 ? "rejected" : p >= 80 ? "allowed_warning" : "allowed";
  };

  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line[0] !== "{") continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    const info = obj && (obj.rate_limit_info || (obj.type === "rate_limit_event" ? obj : null));
    if (!info || typeof info !== "object") continue;
    const uw = info.unifiedWindows && typeof info.unifiedWindows === "object" ? info.unifiedWindows : null;
    if (uw) {
      if (uw.five_hour && typeof uw.five_hour === "object") {
        const p = pctFromUtil(uw.five_hour.utilization);
        if (p != null) {
          five = p;
          fiveReset = secOf(uw.five_hour.resetsAt);
          fiveStatus = stOf(uw.five_hour.status, p);
          found = true;
        }
      }
      if (uw.seven_day && typeof uw.seven_day === "object") {
        const p = pctFromUtil(uw.seven_day.utilization);
        if (p != null) {
          seven = p;
          sevenReset = secOf(uw.seven_day.resetsAt);
          sevenStatus = stOf(uw.seven_day.status, p);
          found = true;
        }
      }
    } else if (info.rateLimitType === "five_hour" || info.rateLimitType === "seven_day") {
      const p = pctFromUtil(info.utilization);
      if (p != null) {
        if (info.rateLimitType === "five_hour") {
          five = p;
          fiveReset = secOf(info.resetsAt);
          fiveStatus = stOf(info.status, p);
        } else {
          seven = p;
          sevenReset = secOf(info.resetsAt);
          sevenStatus = stOf(info.status, p);
        }
        found = true;
      }
    }
  }
  if (!found) return null;
  return {
    five_hour_pct: five,
    five_hour_resets_at: fiveReset,
    five_hour_status: fiveStatus,
    seven_day_pct: seven,
    seven_day_resets_at: sevenReset,
    seven_day_status: sevenStatus,
    plan_type: typeof planType === "string" ? planType.slice(0, 40) : "",
    updated_at: Math.floor(nowMs / 1000),
  };
}

function execTemplateOnce(template, node, timeoutMs) {
  const argv = scrubExecArgv(splitExecTemplate(template.replaceAll("{node}", node)));
  return new Promise((resolve) => {
    if (!argv.length) return resolve({ ok: false, error: "empty_template", stdout: "" });
    execFile(argv[0], argv.slice(1), { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 }, (err, stdout) => {
      if (err) return resolve({ ok: false, error: safeExecError(err), stdout: String(stdout || "") });
      resolve({ ok: true, error: "", stdout: String(stdout || "") });
    });
  });
}

async function runNode(template, node, timeoutMs, { fallbackTemplate = "", fallbackTimeoutMs = 25000 } = {}) {
  const primary = await execTemplateOnce(template, node, timeoutMs);
  let planType = "";
  let primaryError = primary.error || "claude_not_ok";
  if (primary.ok) {
    try {
      const parsed = JSON.parse(primary.stdout);
      const entry = claudeReadingToQuotaEntry(parsed);
      if (entry) return { node, ok: true, entry };
      const c = (parsed && parsed.result ? parsed.result : parsed || {}).rateLimits?.claude;
      if (c && typeof c.planType === "string") planType = c.planType;
      primaryError = "claude_not_ok";
    } catch {
      primaryError = "invalid_json";
    }
  }
  if (!fallbackTemplate) {
    return { node, ok: false, error: primaryError };
  }
  const fb = await execTemplateOnce(fallbackTemplate, node, fallbackTimeoutMs);
  if (!fb.ok) {
    return { node, ok: false, error: primaryError };
  }
  const fbEntry = claudeStreamJsonToQuotaEntry(fb.stdout, { planType });
  if (!fbEntry) {
    return { node, ok: false, error: primaryError };
  }
  return { node, ok: true, entry: fbEntry, via: "claude_stream" };
}

const FLOCK_MERGE_PY = `
import fcntl, json, os, sys, tempfile
state_dir, quota_path, lock_path = sys.argv[1], sys.argv[2], sys.argv[3]
updates = json.loads(sys.stdin.read() or "{}")
os.makedirs(state_dir, exist_ok=True)
lfd = os.open(lock_path, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600)
try:
    os.fchmod(lfd, 0o600)
except OSError:
    pass
try:
    fcntl.flock(lfd, fcntl.LOCK_EX)
    prev_stat = None
    current = {}
    if os.path.exists(quota_path):
        try:
            prev_stat = os.lstat(quota_path)
            with open(quota_path, "r", encoding="utf-8") as f:
                raw = json.loads(f.read() or "{}")
                if isinstance(raw, dict):
                    current = raw
        except Exception:
            current = {}
    for node, entry in updates.items():
        merged = dict(current.get(node) or {})
        merged.update(entry)
        current[node] = merged
    fd, tmp = tempfile.mkstemp(prefix=".quota-", suffix=".tmp", dir=state_dir)
    try:
        mode = (prev_stat.st_mode & 0o640) if prev_stat else 0o640
        os.fchmod(fd, mode)
        if os.geteuid() == 0:
            uid = prev_stat.st_uid if prev_stat else 0
            gid = prev_stat.st_gid if prev_stat else 1001
            try:
                os.fchown(fd, uid, gid)
            except OSError:
                pass
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            fd = -1
            f.write(json.dumps(current, indent=2, ensure_ascii=False) + "\\n")
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, quota_path)
    except BaseException:
        if fd >= 0:
            try:
                os.close(fd)
            except OSError:
                pass
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise
finally:
    try:
        fcntl.flock(lfd, fcntl.LOCK_UN)
    finally:
        os.close(lfd)
`;

function atomicMergeQuotaJson(stateDir, updates) {
  const quotaPath = path.join(stateDir, "quota.json");
  const lockPath = path.join(stateDir, "quota.lock");
  fs.mkdirSync(stateDir, { recursive: true });
  try {
    // Use shared flock on quota.lock so fleet-run.py and fleet-quota-bridge.mjs never race.
    execFileSync("python3", ["-c", FLOCK_MERGE_PY, stateDir, quotaPath, lockPath], {
      input: JSON.stringify(updates),
      timeout: 5000,
      stdio: ["pipe", "pipe", "pipe"],
    });
    return;
  } catch {
    // Fallback if python3 is unavailable in minimal test environments: symlink-safe tmp+fsync+rename.
  }
  let current = {};
  let prevStat = null;
  try {
    prevStat = fs.lstatSync(quotaPath);
    current = JSON.parse(fs.readFileSync(quotaPath, "utf8") || "{}");
  } catch {}
  for (const [node, entry] of Object.entries(updates)) {
    current[node] = { ...(current[node] || {}), ...entry };
  }
  const tmp = `${quotaPath}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`;
  const mode = prevStat ? prevStat.mode & 0o640 : 0o640;
  const fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW || 0), mode);
  try {
    fs.fchmodSync(fd, mode);
    if (prevStat && typeof process.getuid === "function" && process.getuid() === 0) {
      try {
        fs.fchownSync(fd, prevStat.uid, prevStat.gid);
      } catch {}
    }
    fs.writeSync(fd, JSON.stringify(current, null, 2) + "\n");
    fs.fsyncSync(fd);
    fs.closeSync(fd);
  } catch (err) {
    try { fs.closeSync(fd); } catch {}
    try { fs.unlinkSync(tmp); } catch {}
    throw err;
  }
  fs.renameSync(tmp, quotaPath);
}

export async function refreshFleetQuotas({ stateDir, nodes, template, timeoutMs = 10000, fallbackTemplate = "", fallbackTimeoutMs = 25000 }) {
  const results = await Promise.all(
    nodes.map((n) => runNode(template, n, timeoutMs, { fallbackTemplate, fallbackTimeoutMs })),
  );
  const updates = {};
  for (const r of results) if (r.ok) updates[r.node] = r.entry;
  atomicMergeQuotaJson(stateDir, updates);
  return {
    ok: true,
    nodes: results.filter((r) => r.ok).length,
    accounts: results.filter((r) => r.ok).length,
    failed: results.filter((r) => !r.ok).map((r) => ({ node: r.node, error: redactSecrets(r.error, 120) })),
    refreshedAt: Date.now(),
  };
}

function assertLoopbackUrl(raw) {
  const u = new URL(raw);
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error("unsupported_protocol");
  if (!["127.0.0.1", "::1", "[::1]", "localhost"].includes(u.hostname)) {
    throw new Error("local_forward_must_be_loopback");
  }
  return u.toString();
}

async function forwardLocalRefresh(targetUrl, secret, timeoutMs, force = false) {
  const safeUrl = new URL(assertLoopbackUrl(targetUrl));
  if (force) safeUrl.searchParams.set("force", "1");
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(safeUrl.toString(), {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(secret ? { "X-Refresh-Secret": secret } : {}),
      },
      body: "{}",
      signal: ctrl.signal,
      redirect: "error",
    });
    const text = await readCappedText(res, 256 * 1024);
    let body = null;
    try {
      body = JSON.parse(text);
    } catch {}
    if (body && typeof body === "object" && body.error) {
      body = { ...body, error: redactSecrets(body.error, 160) };
    }
    return { status: res.status, body: body || { ok: res.ok, error: res.ok ? "" : `HTTP ${res.status}` } };
  } catch (err) {
    const timedOut = err && err.name === "AbortError";
    return {
      status: timedOut ? 504 : 502,
      body: { ok: false, error: timedOut ? "timeout" : /^[A-Z0-9_]{2,40}$/.test(String(err?.code || "")) ? err.code : "unreachable" },
    };
  } finally {
    clearTimeout(timer);
  }
}

export function createFleetBridge(opts) {
  const secret = String(opts.secret || "");
  const localForwardUrl = String(opts.localForwardUrl || "").trim();
  const forwardTimeoutMs = Number(opts.forwardTimeoutMs || opts.timeoutMs || 12000);
  const ttlMs = Number(opts.minIntervalMs ?? opts.ttlMs ?? 15000);
  let inFlight = null;
  let last = null;
  let localInFlight = null;
  let localLast = null;
  const server = http.createServer({ headersTimeout: 10000, requestTimeout: 45000, keepAliveTimeout: 5000, maxHeaderSize: 16 * 1024 }, async (req, res) => {
    const send = (code, body) => {
      if (res.headersSent || res.destroyed) return;
      res.writeHead(code, { "Content-Type": "application/json", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
      res.end(JSON.stringify(body));
    };
    try {
      await handle(req, res, send);
    } catch {
      // Never leak stacks/paths; never crash the bridge on a bad request.
      send(500, { ok: false, error: "internal_error" });
    }
  });
  server.on("clientError", (_err, socket) => {
    if (socket.writable) socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
    else socket.destroy();
  });
  return server;

  async function handle(req, res, send) {
    const rawUrl = String(req.url || "/");
    if (!rawUrl.startsWith("/") || rawUrl.length > 4096) return send(400, { ok: false, error: "bad_request" });
    const urlObj = new URL(rawUrl, "http://localhost");
    const pathname = urlObj.pathname;
    const force = urlObj.searchParams.get("force") === "1";
    if (req.method === "GET" && pathname === "/healthz") {
      return send(200, { ok: true, localForward: Boolean(localForwardUrl), ttlMs });
    }
    if (req.method !== "POST" || (pathname !== "/refresh" && pathname !== "/local")) {
      return send(404, { ok: false, error: "not_found" });
    }
    if (secret) {
      if (!safeEqual(req.headers["x-refresh-secret"], secret)) {
        return send(401, { ok: false, error: "unauthorized" });
      }
    }
    if (Number(req.headers["content-length"]) > 64 * 1024) {
      res.setHeader("Connection", "close");
      return send(413, { ok: false, error: "payload_too_large" });
    }
    req.resume();
    if (pathname === "/local") {
      if (!localForwardUrl) return send(503, { ok: false, error: "local_forward_not_configured" });
      if (localInFlight) {
        try {
          const fwd = await localInFlight;
          return send(fwd.status, { ...fwd.body, coalesced: true });
        } catch {
          return send(500, { ok: false, error: "forward_failed" });
        }
      }
      if (!force && ttlMs > 0 && localLast && Date.now() - localLast.at < ttlMs) {
        return send(localLast.status, { ...localLast.body, debounced: true });
      }
      localInFlight = forwardLocalRefresh(localForwardUrl, secret, forwardTimeoutMs, force);
      try {
        const fwd = await localInFlight;
        if (fwd.status >= 200 && fwd.status < 300) localLast = { at: Date.now(), status: fwd.status, body: fwd.body };
        return send(fwd.status, fwd.body);
      } catch {
        return send(500, { ok: false, error: "forward_failed" });
      } finally {
        localInFlight = null;
      }
    }
    if (inFlight) {
      try {
        const result = await inFlight;
        return send(200, { ...result, coalesced: true });
      } catch (err) {
        return send(500, { ok: false, error: err && /^[A-Z0-9_]{2,40}$/.test(String(err.code || "")) ? err.code : "refresh_failed" });
      }
    }
    if (!force && ttlMs > 0 && last && Date.now() - last.at < ttlMs) {
      return send(200, { ...last.result, debounced: true });
    }
    inFlight = refreshFleetQuotas(opts);
    try {
      const result = await inFlight;
      last = { at: Date.now(), result };
      return send(200, result);
    } catch (err) {
      console.error(`[fleet-quota-bridge] refresh failed: ${err && err.code ? err.code : "error"}`);
      return send(500, { ok: false, error: err && /^[A-Z0-9_]{2,40}$/.test(String(err.code || "")) ? err.code : "refresh_failed" });
    } finally {
      inFlight = null;
    }
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const template = process.env.FLEET_EXEC_TEMPLATE || DEFAULT_DOCKER_EXEC_TEMPLATE;
  const rawFallback = process.env.FLEET_FALLBACK_EXEC_TEMPLATE;
  const fallbackTemplate =
    rawFallback === "off" || rawFallback === "none"
      ? ""
      : rawFallback !== undefined
        ? rawFallback
        : template.trim().startsWith("docker exec")
          ? DEFAULT_DOCKER_FALLBACK_TEMPLATE
          : "";
  const opts = {
    stateDir: process.env.FLEET_STATE_DIR || "/opt/orca-fleet/state",
    nodes: (process.env.FLEET_NODES || "claude-1,claude-2,claude-3,claude-4,claude-5").split(",").map((s) => s.trim()).filter(Boolean),
    template,
    fallbackTemplate,
    timeoutMs: Number(process.env.FLEET_EXEC_TIMEOUT_MS || 10000),
    fallbackTimeoutMs: Number(process.env.FLEET_FALLBACK_TIMEOUT_MS || 25000),
    ttlMs: Number(process.env.FLEET_BRIDGE_TTL_MS ?? process.env.QUOTA_REFRESH_TTL_MS ?? 15000),
    secret: process.env.QUOTA_REFRESH_SECRET || "",
    localForwardUrl: process.env.LOCAL_QUOTA_FORWARD_URL || "",
    forwardTimeoutMs: Number(process.env.LOCAL_QUOTA_FORWARD_TIMEOUT_MS || 11000),
  };
  const server = createFleetBridge(opts);
  const sock = process.env.FLEET_BRIDGE_SOCK;
  if (!opts.secret) {
    console.warn("[fleet-quota-bridge] WARN: QUOTA_REFRESH_SECRET unset; any peer that can reach the socket/port may trigger refreshes");
  }
  if (sock) {
    fs.mkdirSync(path.dirname(sock), { recursive: true, mode: 0o750 });
    try {
      if (fs.lstatSync(sock).isSocket()) fs.unlinkSync(sock);
    } catch {}
    const prevUmask = process.umask(0o117);
    server.on("listening", () => process.umask(prevUmask));
    server.listen(sock, () => {
      const sockGid = Number(process.env.FLEET_BRIDGE_SOCK_GID || "");
      if (Number.isInteger(sockGid) && sockGid > 0) {
        try {
          fs.chownSync(sock, -1, sockGid);
        } catch {}
      }
      fs.chmodSync(sock, 0o660);
      console.log(`[fleet-quota-bridge] listening on unix:${sock}`);
    });
  } else {
    const port = Number(process.env.FLEET_BRIDGE_PORT || 18792);
    server.listen(port, "127.0.0.1", () => console.log(`[fleet-quota-bridge] listening on http://127.0.0.1:${port}/refresh`));
  }
}
