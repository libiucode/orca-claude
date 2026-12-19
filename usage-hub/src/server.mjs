import { execFile } from "node:child_process";
import crypto from "node:crypto";
import { collectSummaries } from "./isolated-summary.mjs";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";
import { can, createAuditLog, createBurstTracker, createTokenStore, principalFromToken, validateTokenRequest } from "./auth-tokens.mjs";
import { decodeEventCursor, openUsageDb } from "./db.mjs";
import { createHttpMetrics, createLoopMonitor, OPENMETRICS_CONTENT_TYPE, renderOpenMetrics } from "./metrics.mjs";
import { collectFleetQuotas, collectLocalClaudeProjects, collectUsFleet } from "./fleet-collector.mjs";
import { buildEventKey, formatDayCst, sanitizeIngestedEvent } from "./parser.mjs";
import { createReadPool, defaultReadWorkers } from "./read-pool.mjs";
import { createResponseCache } from "./response-cache.mjs";
import { createSseHub } from "./sse.mjs";
import { normalizeProvider, pricingCatalog, pricingFor, USD_TO_CNY_DEFAULT } from "./pricing.mjs";
import { applyNonce, htmlCsp, isHttpsRequest, newCspNonce, parseCookieSecure, parseTrustProxy, resolveClientIp } from "./net-trust.mjs";
import {
  callRefreshSource,
  claudeReadingToQuotaEntry,
  readClaudeAccountMeta,
  redactSecrets,
  resolveRefreshSources,
  sanitizeQuotaRecord,
} from "./quotas.mjs";
import { periodProgress, previousPeriod } from "./ui/analytics.js";
import { buildSafeChildEnv, computeTotalTokens, createWorkspaceEngine } from "./workspace.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");
const UI_DIR = path.join(__dirname, "ui");
const UI_HTML_PATH = path.join(UI_DIR, "index.html");

const STATIC_MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".ttf": "font/ttf",
};

const PLUGIN_FILES = {
  "plugin.json": path.join(ROOT_DIR, "plugin", ".claude-plugin", "plugin.json"),
  "hooks.json": path.join(ROOT_DIR, "plugin", "hooks", "hooks.json"),
  "SKILL.md": path.join(ROOT_DIR, "plugin", "SKILL.md"),
  "usage-reporter.mjs": path.join(ROOT_DIR, "plugin", "scripts", "usage-reporter.mjs"),
  "hook-sync.mjs": path.join(ROOT_DIR, "plugin", "scripts", "hook-sync.mjs"),
};
const INSTALL_SCRIPT_PATH = path.join(ROOT_DIR, "scripts", "install-client.sh");
const OPENAPI_PATH = path.join(ROOT_DIR, "docs", "openapi.json");
const INSTALL_PS1_PATH = path.join(ROOT_DIR, "scripts", "install-client.ps1");

function safeEqual(a, b) {
  const sa = String(a || "");
  const sb = String(b || "");
  if (!sa || !sb) return false;
  const ha = crypto.createHash("sha256").update(sa, "utf8").digest();
  const hb = crypto.createHash("sha256").update(sb, "utf8").digest();
  return crypto.timingSafeEqual(ha, hb);
}

function signSession(secret, expSec) {
  const payload = `v1.${expSec}`;
  const sig = crypto.createHmac("sha256", secret).update(payload).digest("hex");
  return `${payload}.${sig}`;
}

function verifySession(secret, rawCookie) {
  if (!rawCookie) return false;
  const parts = String(rawCookie).split(".");
  if (parts.length !== 3 || parts[0] !== "v1") return false;
  const expSec = Number(parts[1]);
  if (!Number.isFinite(expSec) || expSec < Math.floor(Date.now() / 1000)) return false;
  const expected = signSession(secret, expSec);
  return safeEqual(rawCookie, expected);
}

/** Session bound to a DB token (read/workspace/admin): revocation and expiry apply on every request. */
function signTokenSession(secret, expSec, tokenId) {
  const payload = `v2.${expSec}.${tokenId}`;
  return `${payload}.${crypto.createHmac("sha256", secret).update(payload).digest("hex")}`;
}

function verifyTokenSession(secret, rawCookie) {
  const parts = String(rawCookie || "").split(".");
  if (parts.length !== 4 || parts[0] !== "v2" || !/^[a-f0-9]{8}$/.test(parts[2])) return "";
  const expSec = Number(parts[1]);
  if (!Number.isFinite(expSec) || expSec < Math.floor(Date.now() / 1000)) return "";
  return safeEqual(rawCookie, signTokenSession(secret, expSec, parts[2])) ? parts[2] : "";
}

/** Session bound to a legacy non-admin role (e.g. WORKSPACE_TOKEN -> role "workspace"). */
function signRoleSession(secret, expSec, role) {
  const payload = `v3.${expSec}.${role}`;
  return `${payload}.${crypto.createHmac("sha256", secret).update(payload).digest("hex")}`;
}

function verifyRoleSession(secret, rawCookie) {
  const parts = String(rawCookie || "").split(".");
  if (parts.length !== 4 || parts[0] !== "v3") return "";
  const expSec = Number(parts[1]);
  const role = parts[2];
  if (!Number.isFinite(expSec) || expSec < Math.floor(Date.now() / 1000)) return "";
  if (role !== "workspace") return "";
  return safeEqual(rawCookie, signRoleSession(secret, expSec, role)) ? role : "";
}

function parseCookies(req) {
  const out = Object.create(null);
  const header = String(req.headers.cookie || "").slice(0, 8192);
  for (const seg of header.split(";")) {
    const idx = seg.indexOf("=");
    if (idx <= 0) continue;
    const k = seg.slice(0, idx).trim();
    const v = seg.slice(idx + 1).trim();
    // Malformed percent-escapes ("%E0%A4%A") must never turn into a 500.
    try {
      out[k] = decodeURIComponent(v);
    } catch {
      out[k] = v;
    }
  }
  return out;
}

function extractBearer(req) {
  const auth = String(req.headers.authorization || "");
  if (auth.toLowerCase().startsWith("bearer ")) return auth.slice(7).trim();
  const alt = req.headers["x-usage-token"];
  return alt ? String(alt).trim() : "";
}

function httpError(statusCode, message) {
  return Object.assign(new Error(message), { statusCode });
}

function parseJsonObjectText(raw, resolve, reject) {
  const text = raw.toString("utf8").trim();
  if (!text) return resolve({});
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return reject(httpError(400, "Invalid JSON body"));
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return reject(httpError(400, "JSON body must be an object"));
  }
  resolve(parsed);
}

// A short drain window lets the client finish a bounded upload before
// Connection: close. Otherwise a TCP reset can hide the 413 on a busy host.
const rejectingUploads = new WeakSet();
function rejectDeclaredUpload(req, declared, fail) {
  if (req.socket) rejectingUploads.add(req.socket);
  const finish = () => {
    clearTimeout(timer);
    req.off("end", finish);
    req.off("aborted", finish);
    req.off("error", finish);
    fail(413, "Payload too large");
  };
  const timer = setTimeout(finish, 125);
  if (declared > 2 * 1024 * 1024 || req.readableEnded) return finish();
  req.once("end", finish);
  req.once("aborted", finish);
  req.once("error", finish);
  req.resume();
}

/**
 * Read a bounded JSON object body. Supports `Content-Encoding: gzip` (streaming gunzip) with
 * independent `maxBytes` (wire) and `maxDecompressedBytes` (inflated) limits so gzip bombs
 * return 413 cleanly. Oversized Content-Length returns 413 without parsing, corrupt gzip returns 400,
 * unsupported Content-Encoding returns 415, and non-object JSON returns 400 (never 500).
 */
export function readJsonBody(req, maxBytes = 4 * 1024 * 1024, { maxDecompressedBytes = maxBytes } = {}) {
  return new Promise((resolve, reject) => {
    const enc = String(req.headers["content-encoding"] || "identity").trim().toLowerCase();
    let settled = false;
    const fail = (status, message, { drain = true } = {}) => {
      if (settled) return;
      settled = true;
      reject(httpError(status, message));
      if (drain) req.resume(); // drain so the error response can still be delivered
    };

    if (enc !== "identity" && enc !== "gzip" && enc !== "x-gzip") {
      fail(415, `Unsupported Content-Encoding: ${enc.slice(0, 32)}`);
      return;
    }

    const declared = Number(req.headers["content-length"]);
    if (Number.isFinite(declared) && declared > maxBytes) {
      rejectDeclaredUpload(req, declared, fail);
      return;
    }

    let total = 0;
    if (enc === "identity") {
      const chunks = [];
      req.on("data", (chunk) => {
        if (settled) return;
        total += chunk.length;
        if (total > maxBytes) {
          chunks.length = 0;
          fail(413, "Payload too large", { drain: false });
          return;
        }
        chunks.push(chunk);
      });
      req.on("end", () => {
        if (settled) return;
        settled = true;
        parseJsonObjectText(Buffer.concat(chunks), resolve, reject);
      });
      req.on("error", () => fail(400, "request_aborted"));
      return;
    }

    const gunzip = zlib.createGunzip();
    const out = [];
    let outTotal = 0;
    const abortGzip = (status, message) => {
      try {
        req.unpipe(gunzip);
      } catch {}
      gunzip.destroy();
      fail(status, message);
    };
    req.on("data", (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) abortGzip(413, "Payload too large");
    });
    req.on("error", () => abortGzip(400, "request_aborted"));
    gunzip.on("data", (chunk) => {
      if (settled) return;
      outTotal += chunk.length;
      if (outTotal > maxDecompressedBytes) return abortGzip(413, "Decompressed payload too large");
      out.push(chunk);
    });
    gunzip.on("error", () => abortGzip(400, "Invalid gzip body"));
    gunzip.on("end", () => {
      if (settled) return;
      settled = true;
      parseJsonObjectText(Buffer.concat(out), resolve, reject);
    });
    req.pipe(gunzip);
  });
}

import { csvCell, EXPORT_CSV_COLUMNS, redactExportRow } from "./export-format.mjs";
export { csvCell };

const EXPORT_STALL_MS = 60000;

/**
 * Write export pages with backpressure, letting other requests run between pages.
 * Uses formula-safe CSV cells and defensive secret redaction from export-format.mjs.
 */
async function streamExport(res, pages, { csv, archivedCount, totalCount }) {
  let closed = false;
  let wake = () => {};
  res.on("close", () => {
    closed = true;
    wake();
  });
  res.on("drain", () => wake());
  res.setTimeout(EXPORT_STALL_MS, () => res.destroy());
  let count = 0;
  try {
    res.write(csv ? `${EXPORT_CSV_COLUMNS.join(",")}\n` : '{"ok":true,"rows":[');
    for (const { rows } of pages) {
      let chunk = "";
      for (const rawRow of rows) {
        const row = redactExportRow(rawRow);
        row.event_key = undefined; // cursor detail, not part of the export format
        if (csv) chunk += `${EXPORT_CSV_COLUMNS.map((c) => csvCell(row[c])).join(",")}\n`;
        else chunk += `${count ? "," : ""}${JSON.stringify(row)}`;
        count += 1;
      }
      if (closed) return;
      if (res.write(chunk)) await new Promise((resolve) => setImmediate(resolve));
      else {
        await new Promise((resolve) => {
          wake = resolve;
          if (closed) resolve();
        });
      }
      if (closed) return;
    }
    const total = totalCount ?? count;
    res.end(csv ? "" : `],"count":${count},"totalCount":${total},"truncated":${count < total},"archivedCount":${archivedCount}}`);
  } catch (err) {
    console.error("[usage-hub] export aborted:", redactSecrets(err?.message || err, 200));
    res.destroy();
  }
}

const SAFE_HOST_RE = /^(?:[A-Za-z0-9.-]{1,253}|\[[0-9A-Fa-f:.]{2,45}\])(?::\d{1,5})?$/;

// Known routes -> allowed methods (used for 405 + Allow on wrong-method requests).
export const ROUTE_METHODS = new Map([
  ["/healthz", "GET"],
  ["/health", "GET"],
  ["/api/v1/openapi.json", "GET"],
  ["/api/v1/events/ingest", "POST"],
  ["/api/v1/events/stream", "GET"],
  ["/favicon.ico", "GET"],
  ["/", "GET"],
  ["/index.html", "GET"],
  ["/install.sh", "GET"],
  ["/install.ps1", "GET"],
  ["/api/auth/status", "GET"],
  ["/api/auth/login", "POST"],
  ["/api/auth/logout", "POST"],
  ["/api/auth/one-time-code", "POST"],
  ["/api/auth/redeem", "GET"],
  ["/api/v1/ingest", "POST"],
  ["/api/v1/quotas/ingest", "POST"],
  ["/api/dashboard", "GET"],
  ["/api/providers", "GET"],
  ["/api/v1/providers", "GET"],
  ["/api/v1/sync-fleet", "POST"],
  ["/api/v1/rescan", "POST"],
  ["/api/v1/dashboard", "GET"],
  ["/api/v1/summary", "GET"],
  ["/api/v1/breakdown", "GET"],
  ["/api/v1/timeseries", "GET"],
  ["/api/v1/devices", "GET"],
  ["/api/v1/quotas", "GET"],
  ["/api/v1/quotas/refresh", "POST"],
  ["/api/v1/onboarding", "GET"],
  ["/api/v1/export.json", "GET"],
  ["/api/v1/export.csv", "GET"],
  ["/api/v1/pricing", "GET"],
  ["/api/v1/events", "GET"],
  ["/api/v1/tokens", "GET, POST"],
  ["/api/v1/audit", "GET"],
  ["/api/v1/audit/verify", "GET"],
  ["/metrics", "GET"],
  ["/api/v1/diagnostics", "GET"],
  ["/api/v1/workspace/status", "GET"],
  ["/api/v1/workspace/projects", "GET, POST"],
  ["/api/v1/workspace/sessions", "GET, POST"],
  ["/api/v1/workspace/upload", "POST"],
  ["/api/v1/workspace/chat", "POST"],
  ["/api/v1/workspace/abort", "POST"],
]);

// Parameterised routes: [pattern, OpenAPI template, allowed methods].
export const ROUTE_PATTERNS = [
  [/^\/api\/v1\/tokens\/([^/]+)$/, "/api/v1/tokens/{id}", "DELETE"],
  [/^\/api\/v1\/workspace\/sessions\/([^/]+)$/, "/api/v1/workspace/sessions/{id}", "GET, PATCH, DELETE"],
  [/^\/api\/v1\/workspace\/sessions\/([^/]+)\/stream$/, "/api/v1/workspace/sessions/{id}/stream", "GET"],
  [/^\/api\/v1\/workspace\/sessions\/([^/]+)\/attachments\/([^/]+)$/, "/api/v1/workspace/sessions/{id}/attachments/{name}", "GET"],
  [/^\/api\/v1\/workspace\/projects\/([^/]+)\/files$/, "/api/v1/workspace/projects/{project}/files", "GET"],
  [/^\/api\/v1\/workspace\/projects\/([^/]+)\/file-preview$/, "/api/v1/workspace/projects/{project}/file-preview", "GET"],
  [/^\/api\/v1\/workspace\/projects\/([^/]+)\/download$/, "/api/v1/workspace/projects/{project}/download", "GET"],
  [/^\/api\/v1\/workspace\/projects\/([^/]+)\/archive\.zip$/, "/api/v1/workspace/projects/{project}/archive.zip", "GET"],
];

/** Minimum role permission per authenticated /api/v1 route (admin implies read + ingest + workspace; workspace implies read + workspace). */
export const ROUTE_PERMS = new Map([
  ["/api/v1/sync-fleet", "admin"],
  ["/api/v1/rescan", "admin"],
  ["/api/v1/quotas/refresh", "workspace"],
  ["/api/v1/onboarding", "admin"],
  ["/api/v1/tokens", "admin"],
  ["/api/v1/tokens/{id}", "admin"],
  ["/api/v1/audit", "admin"],
  ["/api/v1/audit/verify", "admin"],
  ["/api/v1/workspace/status", "workspace"],
  ["/api/v1/workspace/projects", "workspace"],
  ["/api/v1/workspace/projects/{project}/files", "workspace"],
  ["/api/v1/workspace/projects/{project}/file-preview", "workspace"],
  ["/api/v1/workspace/projects/{project}/download", "workspace"],
  ["/api/v1/workspace/projects/{project}/archive.zip", "workspace"],
  ["/api/v1/workspace/sessions", "workspace"],
  ["/api/v1/workspace/sessions/{id}", "workspace"],
  ["/api/v1/workspace/sessions/{id}/stream", "workspace"],
  ["/api/v1/workspace/sessions/{id}/attachments/{name}", "workspace"],
  ["/api/v1/workspace/upload", "workspace"],
  ["/api/v1/workspace/chat", "workspace"],
  ["/api/v1/workspace/abort", "workspace"],
  ["/api/v1/events/stream", "read"],
  ["/api/v1/diagnostics", "read"],
  ["/api/v1/summary", "read"],
  ["/api/v1/breakdown", "read"],
  ["/api/v1/timeseries", "read"],
  ["/api/v1/devices", "read"],
  ["/api/v1/quotas", "read"],
  ["/api/v1/export.json", "read"],
  ["/api/v1/export.csv", "read"],
  ["/api/v1/pricing", "read"],
  ["/api/v1/events", "read"],
]);

/** Allowed methods ("GET" / "GET, POST") for a route or template; "" when unknown. */
export function allowedMethods(route) {
  if (ROUTE_METHODS.has(route)) return ROUTE_METHODS.get(route);
  for (const [, tpl, m] of ROUTE_PATTERNS) if (tpl === route) return m;
  return "";
}
const ROUTE_METHOD_OK = (route, method) => allowedMethods(route).split(", ").includes(method);

/** Bounded route label for a request path (metrics, audit): a known route or template, never the raw path. */
export function routeTemplate(pathname) {
  if (ROUTE_METHODS.has(pathname)) return pathname;
  for (const [re, tpl] of ROUTE_PATTERNS) if (re.test(pathname)) return tpl;
  if (pathname.startsWith("/ui/") || pathname.startsWith("/assets/")) return "/ui/{asset}";
  if (pathname.startsWith("/plugin/")) return "/plugin/{name}";
  return "unmatched";
}

function resolveUiAssetPath(reqPath) {
  let rel = "";
  if (reqPath.startsWith("/ui/")) rel = reqPath.slice("/ui/".length);
  else if (reqPath.startsWith("/assets/")) rel = reqPath.slice("/assets/".length);
  else return null;
  if (!rel || rel.includes("\0")) return null;
  const candidate = path.resolve(UI_DIR, rel);
  const rootWithSep = UI_DIR.endsWith(path.sep) ? UI_DIR : UI_DIR + path.sep;
  if (!candidate.startsWith(rootWithSep)) return null;
  return candidate;
}

export function createUsageHubServer(opts = {}) {
  const dbPath = opts.dbPath || process.env.DB_PATH || "/data/usage-hub.db";
  const ingestToken = String(opts.ingestToken ?? process.env.INGEST_TOKEN ?? "").trim();
  const rawDashboardToken = String(opts.dashboardToken ?? process.env.DASHBOARD_TOKEN ?? "").trim();
  const rawWorkspaceToken = String(opts.workspaceToken ?? process.env.WORKSPACE_TOKEN ?? "").trim();
  const workspaceToken = rawWorkspaceToken.length >= 16 ? rawWorkspaceToken : "";
  const singleTokenMode = (!rawDashboardToken || rawDashboardToken === ingestToken) && !workspaceToken;
  const dashboardToken = rawDashboardToken || (singleTokenMode ? ingestToken : "");
  const sessionSecret =
    String(opts.sessionSecret ?? process.env.SESSION_SECRET ?? "").trim() ||
    crypto.createHash("sha256").update(`session:${dashboardToken}:${ingestToken}:${workspaceToken}`).digest("hex");
  const summaryDir = opts.summaryDir ?? process.env.FLEET_SUMMARY_DIR ?? "";
  const fleetInstancesDir = summaryDir ? "" : opts.fleetInstancesDir ?? process.env.FLEET_INSTANCES_DIR ?? "";
  const fleetStateDir = summaryDir ? "" : opts.fleetStateDir ?? process.env.FLEET_STATE_DIR ?? "";
  const scanIntervalMs = Number(opts.scanIntervalMs ?? process.env.FLEET_SCAN_INTERVAL_MS ?? 60000);
  const envFlag = (v) => /^(1|true|yes|on)$/i.test(String(v ?? "").trim());
  const singleNodeMode = envFlag(opts.singleNodeMode ?? process.env.SINGLE_NODE_MODE);
  const singleNodeHomeDir = String(opts.claudeHomeDir ?? process.env.HOME ?? os.homedir() ?? "").trim();
  const localClaudeProjectsDir = String(
    opts.localClaudeProjectsDir ??
      process.env.LOCAL_CLAUDE_PROJECTS_DIR ??
      (singleNodeMode && singleNodeHomeDir ? path.join(singleNodeHomeDir, ".claude", "projects") : ""),
  ).trim();
  const singleNodeAccountId = String(opts.singleNodeAccountId ?? process.env.SINGLE_NODE_ACCOUNT_ID ?? "claude-node").trim() || "claude-node";
  const singleNodeAccountLabel =
    String(opts.singleNodeAccountLabel ?? process.env.SINGLE_NODE_ACCOUNT_LABEL ?? "Claude 独享工作站").trim() || "Claude 独享工作站";
  const orcaIdeBin = String(opts.orcaIdeBin ?? process.env.ORCA_IDE_BIN ?? "orca-ide").trim();
  const orcaUserDataPath = String(opts.orcaUserDataPath ?? process.env.ORCA_USER_DATA_PATH ?? "").trim();
  const configuredPublicUrl = String(opts.publicUrl ?? process.env.PUBLIC_URL ?? "").trim();
  // US fleet nodes that are always listed (placeholders until their first quota report).
  // In single-node mode, default to 0 so no phantom "us-claude-1" pending placeholder is injected.
  const rawExpected = String(
    opts.fleetExpectedNodes ?? process.env.FLEET_EXPECTED_NODES ?? (singleNodeMode ? "0" : fleetInstancesDir ? "5" : "0"),
  ).trim();
  const expectedFleetNodes = /^\d+$/.test(rawExpected)
    ? Array.from({ length: Math.min(64, Number(rawExpected)) }, (_, i) => `claude-${i + 1}`)
    : rawExpected.split(",").map((x) => x.trim()).filter((x) => /^claude-[A-Za-z0-9_-]+$/.test(x));
  const refreshEnv = opts.refreshEnv ?? process.env;
  const refreshSources = resolveRefreshSources(refreshEnv);
  const refreshSecret = String(opts.quotaRefreshSecret ?? refreshEnv.QUOTA_REFRESH_SECRET ?? "").trim();
  const refreshTimeoutMs = Number(opts.quotaRefreshTimeoutMs ?? refreshEnv.QUOTA_REFRESH_TIMEOUT_MS ?? 30000);
  const refreshMinIntervalMs = Number(opts.quotaRefreshMinIntervalMs ?? refreshEnv.QUOTA_REFRESH_MIN_INTERVAL_MS ?? 5000);
  // Off by default: X-Forwarded-For / X-Forwarded-Proto are ignored unless the peer is a trusted proxy.
  const trustProxy = parseTrustProxy(opts.trustProxy ?? process.env.TRUST_PROXY ?? "");
  const cookieSecure = parseCookieSecure(opts.cookieSecure ?? process.env.COOKIE_SECURE ?? "auto");

  if (!ingestToken || ingestToken.length < 16) {
    throw new Error("INGEST_TOKEN env var is required (at least 16 chars)");
  }

  if (summaryDir && (dashboardToken.length < 16 || safeEqual(dashboardToken, ingestToken))) {
    throw new Error("isolated dashboard requires distinct management credentials");
  }
  function reservedFleet(...rows) {
    return summaryDir && rows.some(r => r && (
      [r.source,r.source_type,r.sourceType].some(k=>String(k || "").toLowerCase()==="us_fleet") ||
      /^us_fleet:/i.test(String(r.quota_key || "")) ||
      [r.device_id,r.deviceId,r.node_name,r.account_id,r.device_name].some(k=>/^(us-)?claude-\d+$/i.test(String(k || "")))
    ));
  }

  const dbBusyTimeoutMs = Number(opts.dbBusyTimeoutMs ?? process.env.DB_BUSY_TIMEOUT_MS ?? 5000);
  const store = openUsageDb(dbPath, { busyTimeoutMs: dbBusyTimeoutMs });
  let onWsQuotaUpdated = () => {};
  let onWsTurnCompleted = () => {};
  const workspace = createWorkspaceEngine({
    store,
    dbPath,
    workspaceRoot: opts.workspaceRoot,
    sessionLockFile: opts.sessionLockFile,
    singleNodeMode,
    singleConfPath: opts.singleConfPath,
    egressLockFiles: opts.egressLockFiles,
    claudeBin: opts.claudeBin,
    pythonBin: opts.pythonBin,
    permissionMode: opts.workspacePermissionMode,
    turnTimeoutMs: opts.workspaceTurnTimeoutMs ?? opts.turnTimeoutMs,
    abortGraceMs: opts.workspaceAbortGraceMs,
    singleNodeAccountId,
    singleNodeAccountLabel,
    claudeHomeDir: singleNodeHomeDir,
    onQuotaUpdated: () => onWsQuotaUpdated(),
    onTurnCompleted: (turn) => onWsTurnCompleted(turn),
  });

  // ---------------- RBAC tokens + append-only audit log ----------------
  // Least-privilege default: an independent INGEST_TOKEN defaults to role "ingest" whenever a
  // separate DASHBOARD_TOKEN or WORKSPACE_TOKEN is configured (unless INGEST_TOKEN_ROLE=admin).
  // Isolated summaryDir deployments always lock INGEST_TOKEN to role "ingest".
  // Legacy single-token deployments (only INGEST_TOKEN configured, or DASHBOARD_TOKEN===INGEST_TOKEN
  // with no WORKSPACE_TOKEN and no explicit INGEST_TOKEN_ROLE) keep admin compatibility.
  const rawIngestTokenRole = opts.ingestTokenRole ?? process.env.INGEST_TOKEN_ROLE;
  const legacyIngestRole = summaryDir ? "ingest" : String(rawIngestTokenRole ?? "ingest").trim().toLowerCase();
  if (!["admin", "ingest"].includes(legacyIngestRole)) throw new Error("INGEST_TOKEN_ROLE must be admin or ingest");
  const effectiveIngestRole = summaryDir
    ? "ingest"
    : singleTokenMode && rawIngestTokenRole === undefined
      ? "admin"
      : legacyIngestRole;
  const tokens = createTokenStore(store.db);
  const audit = createAuditLog(store.db, {
    key: String(opts.auditKey ?? process.env.AUDIT_HMAC_KEY ?? "").trim() || sessionSecret,
    secrets: [ingestToken, dashboardToken, workspaceToken, sessionSecret, String(opts.auditKey ?? process.env.AUDIT_HMAC_KEY ?? "")],
  });
  const authBurst = createBurstTracker({ windowMs: 60000, threshold: Math.max(1, Number(opts.auditAuthBurstThreshold ?? process.env.AUDIT_AUTH_BURST_THRESHOLD ?? 5)) });
  const auditOnce = createBurstTracker({ windowMs: 60000, threshold: 1 }); // first event per key per minute
  const authFailures = Object.create(null);
  const LEGACY_DASH = Object.freeze({ kind: "legacy", role: "admin", actor: "legacy:dashboard", scopes: null });
  const LEGACY_WORKSPACE = Object.freeze({ kind: "legacy", role: "workspace", actor: "legacy:workspace", scopes: null });
  const LEGACY_INGEST = Object.freeze({ kind: "legacy", role: effectiveIngestRole, actor: "legacy:ingest", scopes: null });
  const LEGACY_SESSION = Object.freeze({ kind: "session", role: "admin", actor: "session:legacy", scopes: null });
  const LEGACY_WORKSPACE_SESSION = Object.freeze({ kind: "session", role: "workspace", actor: "session:workspace", scopes: null });

  // Ephemeral in-memory one-time redeem codes (30 s TTL, capped at 64 unexpired entries, never persisted).
  const otcTtlMs = Math.max(50, Number(opts.otcTtlMs ?? process.env.OTC_TTL_MS ?? 30000));
  const OTC_MAX_CODES = 64;
  const OTC_CODE_RE = /^[A-Za-z0-9_-]{16,128}$/;
  const otcStore = new Map();
  function sweepOtc(now = Date.now()) {
    for (const [k, v] of otcStore) {
      if (v.expiresAt <= now) otcStore.delete(k);
    }
  }

  // ---------------- read layer: data versions, response cache, worker pool, SSE ----------------
  // Monotonic data versions. Every write path bumps them synchronously *before* its response is
  // sent, and every cache key embeds them, so a read issued after an acknowledged write can never
  // be served from a pre-write entry (read-your-writes, zero stale cache).
  const bootId = crypto.randomBytes(8).toString("hex"); // ETags never survive a restart
  let eventsVersion = 0;
  let quotasVersion = 0;
  const responseCache = createResponseCache({
    maxEntries: Number(opts.cacheMaxEntries ?? process.env.CACHE_MAX_ENTRIES ?? 256),
    maxBytes: Number(opts.cacheMaxBytes ?? process.env.CACHE_MAX_BYTES ?? 64 * 1024 * 1024),
    disabled: envFlag(opts.cacheDisabled ?? process.env.CACHE_DISABLED),
  });
  // Quota state depends on wall-clock time (window resets, staleness, cooldown expiry):
  // quota-bearing keys also roll over every timeBucketMs.
  const timeBucketMs = Math.max(1000, Number(opts.cacheTimeBucketMs ?? process.env.CACHE_TIME_BUCKET_MS ?? 10000));
  const readPool = createReadPool({
    dbPath,
    size: opts.readWorkers ?? process.env.DB_READ_WORKERS ?? defaultReadWorkers(),
    queueMax: Number(opts.readQueueMax ?? process.env.DB_READ_QUEUE_MAX ?? 128),
    taskTimeoutMs: Number(opts.readTimeoutMs ?? process.env.DB_READ_TIMEOUT_MS ?? 30000),
    busyTimeoutMs: dbBusyTimeoutMs,
    testHooks: Boolean(opts.readPoolTestHooks),
    inlineStore: store,
  });
  const sseHeartbeatMs = Number(opts.sseHeartbeatMs ?? process.env.SSE_HEARTBEAT_MS ?? 15000);
  const sse = createSseHub({
    maxClients: Number(opts.sseMaxClients ?? process.env.SSE_MAX_CLIENTS ?? 64),
    maxPerIp: Number(opts.sseMaxPerIp ?? process.env.SSE_MAX_PER_IP ?? 8),
    heartbeatMs: sseHeartbeatMs,
  });
  const sseCoalesceMs = Math.max(0, Number(opts.sseCoalesceMs ?? 100));
  let sseTimer = null;
  const sseReasons = new Set();
  let notModifiedCount = 0;
  const ingestChunkSize = Math.max(1, Number(opts.ingestChunkSize ?? process.env.INGEST_CHUNK_SIZE ?? 64));

  // ---------------- observability ----------------
  const httpMetrics = createHttpMetrics({ maxSeries: Number(opts.metricsMaxSeries ?? 1000) });
  const loopMonitor = createLoopMonitor({
    resolutionMs: Number(opts.loopResolutionMs ?? process.env.EVENT_LOOP_RESOLUTION_MS ?? 10),
    windowMs: Number(opts.loopWindowMs ?? process.env.EVENT_LOOP_WINDOW_MS ?? 60000),
  });
  const startedAt = Date.now();
  let inflightRequests = 0;
  const fileSize = (p) => {
    try {
      return fs.statSync(p).size;
    } catch {
      return 0;
    }
  };
  function dbFiles() {
    return { dbBytes: fileSize(dbPath), walBytes: fileSize(`${dbPath}-wal`), shmBytes: fileSize(`${dbPath}-shm`) };
  }
  function poolHealth(st) {
    if (st.closing) return "closing";
    if (st.size === 0) return "inline";
    if (st.queued >= st.queueMax) return "saturated";
    if (st.busy >= st.size && st.queued > 0) return "busy";
    return "ok";
  }

  function bumpVersions({ events = false, quotas = false }, reason) {
    if (events) eventsVersion += 1;
    if (quotas) quotasVersion += 1;
    sseReasons.add(reason);
    if (!sseTimer) {
      sseTimer = setTimeout(() => {
        sseTimer = null;
        // Redacted signal only: counters + coarse reasons, never data.
        sse.broadcast("version", { eventsVersion, quotasVersion, reasons: [...sseReasons].sort(), ts: Date.now() });
        sseReasons.clear();
      }, sseCoalesceMs);
      sseTimer.unref();
    }
  }

  // Simple sliding-window rate limiter per IP + bucket
  const rateBuckets = new Map();
  const MAX_RATE_KEYS = 10000;
  function sweepRateBuckets(now = Date.now()) {
    for (const [key, arr] of rateBuckets) {
      // Longest window in use is 5 minutes.
      if (!arr.length || now - arr[arr.length - 1] > 5 * 60 * 1000) rateBuckets.delete(key);
    }
  }
  const rateSweepTimer = setInterval(() => sweepRateBuckets(), 60 * 1000);
  rateSweepTimer.unref();
  /** Seconds until the oldest hit in a sliding window expires (for Retry-After). */
  function retryAfterSec(ip, bucket, windowMs) {
    const arr = rateBuckets.get(`${bucket}:${ip}`) || [];
    if (!arr.length) return 1;
    return Math.max(1, Math.ceil((arr[0] + windowMs - Date.now()) / 1000));
  }
  function allowRate(ip, bucket, limit, windowMs) {
    const key = `${bucket}:${ip}`;
    const now = Date.now();
    if (rateBuckets.size >= MAX_RATE_KEYS && !rateBuckets.has(key)) {
      sweepRateBuckets(now);
      // Still saturated (address-spray): evict the oldest key instead of growing unbounded.
      if (rateBuckets.size >= MAX_RATE_KEYS) rateBuckets.delete(rateBuckets.keys().next().value);
    }
    let arr = rateBuckets.get(key) || [];
    arr = arr.filter((t) => now - t < windowMs);
    if (arr.length >= limit) {
      rateBuckets.set(key, arr);
      return false;
    }
    arr.push(now);
    rateBuckets.set(key, arr);
    return true;
  }

  function clientIp(req) {
    return resolveClientIp({ remoteAddress: req.socket?.remoteAddress, xForwardedFor: req.headers["x-forwarded-for"], trust: trustProxy });
  }

  function cookieAttrs(req) {
    const secure = cookieSecure === "always" || (cookieSecure === "auto" && isHttpsRequest(req, trustProxy));
    return `HttpOnly; SameSite=Lax; Path=/${secure ? "; Secure" : ""}`;
  }

  /** Bearer / X-Usage-Token (always) or the session cookie (dashboard routes) -> { principal } | { failure }. */
  function authenticate(req, { cookie = true } = {}) {
    const tok = extractBearer(req);
    let failure = "missing";
    let prefix = "";
    if (tok) {
      if (dashboardToken && (dashboardToken !== ingestToken || effectiveIngestRole === "admin") && safeEqual(tok, dashboardToken)) {
        return { principal: dashboardToken === ingestToken ? LEGACY_INGEST : LEGACY_DASH };
      }
      if (workspaceToken && workspaceToken !== ingestToken && safeEqual(tok, workspaceToken)) {
        return { principal: LEGACY_WORKSPACE };
      }
      if (safeEqual(tok, ingestToken)) return { principal: LEGACY_INGEST };
      if (tok.startsWith("cuh_")) {
        const v = tokens.verify(tok);
        if (v.ok) return { principal: principalFromToken(v.row) };
        failure = v.reason;
        prefix = v.row?.prefix || "";
      } else failure = "invalid";
    }
    // As before round 4, a valid session cookie still authenticates next to a bad bearer.
    if (cookie) {
      const raw = parseCookies(req).cuh_session;
      if (raw) {
        if (verifySession(sessionSecret, raw)) return { principal: LEGACY_SESSION };
        const legacyRole = verifyRoleSession(sessionSecret, raw);
        if (legacyRole === "workspace" && workspaceToken) return { principal: LEGACY_WORKSPACE_SESSION };
        const id = verifyTokenSession(sessionSecret, raw);
        const row = id ? tokens.byIdActive(id) : null;
        if (row && row.role !== "ingest") return { principal: principalFromToken(row, "session") };
        if (failure === "missing") failure = id ? "session_token_inactive" : "invalid_session";
      }
    }
    return { failure, prefix };
  }

  /** Validate a token for interactive web session creation (admin / workspace / read; never ingest-only). */
  function resolveLoginCredential(supplied) {
    const tok = String(supplied || "").trim();
    if (!tok) return { ok: false, status: 401, reason: "missing", prefix: "" };
    if (dashboardToken && safeEqual(tok, dashboardToken) && (dashboardToken !== ingestToken || effectiveIngestRole === "admin")) {
      return {
        ok: true,
        kind: "legacy-admin",
        role: "admin",
        actor: dashboardToken === ingestToken ? "legacy:ingest" : "legacy:dashboard",
      };
    }
    if (workspaceToken && workspaceToken !== ingestToken && safeEqual(tok, workspaceToken)) {
      return { ok: true, kind: "legacy-workspace", role: "workspace", actor: "legacy:workspace" };
    }
    if (safeEqual(tok, ingestToken)) {
      if (effectiveIngestRole === "admin") {
        return { ok: true, kind: "legacy-admin", role: "admin", actor: "legacy:ingest" };
      }
      return { ok: false, status: 403, reason: "ingest_only", actor: "legacy:ingest", role: "ingest", prefix: "" };
    }
    if (tok.startsWith("cuh_")) {
      const v = tokens.verify(tok);
      if (v.ok) {
        if (v.row.role === "ingest") {
          return { ok: false, status: 403, reason: "ingest_only", actor: `token:${v.row.prefix}`, role: "ingest", prefix: v.row.prefix };
        }
        return {
          ok: true,
          kind: "db-token",
          role: v.row.role,
          actor: `token:${v.row.prefix}`,
          tokenId: v.row.id,
          tokenExpiresAt: v.row.expires_at,
        };
      }
      return { ok: false, status: 401, reason: v.reason, prefix: v.row?.prefix || "" };
    }
    return { ok: false, status: 401, reason: "invalid", prefix: "" };
  }

  /** Mint a signed `cuh_session` cookie value for an already-validated credential. */
  function buildSessionCookieValue(cred, maxAgeSec = 30 * 86400) {
    const nowSec = Math.floor(Date.now() / 1000);
    const expSec = nowSec + maxAgeSec;
    if (cred.kind === "legacy-admin") {
      return { cookieVal: signSession(sessionSecret, expSec), maxAge: maxAgeSec };
    }
    if (cred.kind === "legacy-workspace") {
      if (!workspaceToken) return null;
      return { cookieVal: signRoleSession(sessionSecret, expSec, "workspace"), maxAge: maxAgeSec };
    }
    if (cred.kind === "db-token") {
      const row = tokens.byIdActive(cred.tokenId);
      if (!row || row.role === "ingest") return null;
      const tokenExpSec = row.expires_at ? Math.floor(row.expires_at / 1000) : expSec;
      const finalExp = Math.min(expSec, tokenExpSec);
      const effectiveMaxAge = Math.max(1, finalExp - nowSec);
      return { cookieVal: signTokenSession(sessionSecret, finalExp, row.id), maxAge: effectiveMaxAge };
    }
    return null;
  }

  function noteAuthFailure(ip, reason, prefix = "") {
    authFailures[reason] = (authFailures[reason] || 0) + 1;
    const burst = authBurst.hit(ip);
    if (burst) audit.record({ action: "auth.failure_burst", ip, status: 401, details: { failures: burst, window_s: 60 } });
    // Use of a revoked / expired token is security-relevant on its own (once per token per minute).
    if (prefix && (reason === "revoked" || reason === "expired") && auditOnce.hit(`rejected:${prefix}`)) {
      audit.record({ actor: `token:${prefix}`, action: "auth.token_rejected", ip, status: 401, details: { reason } });
    }
  }

  function unauthorized(res, ip, a) {
    if (a.failure !== "missing") noteAuthFailure(ip, a.failure, a.prefix);
    else authFailures.missing = (authFailures.missing || 0) + 1;
    return sendJson(res, 401, { ok: false, error: "unauthorized" }, { "WWW-Authenticate": 'Bearer realm="usagehub"' });
  }

  function forbidden(res, ip, principal, route, need, code = "forbidden") {
    if (auditOnce.hit(`403:${principal.actor}:${route}:${code}`)) {
      audit.record({ actor: principal.actor, role: principal.role, action: "auth.forbidden", target: route, ip, status: 403, details: { required: need, code } });
    }
    return sendJson(res, 403, { ok: false, error: code });
  }

  /** Authenticate + authorize. Sends 401/403 itself and returns null when the caller must stop. */
  function gate(req, res, ip, route, need, { cookie = true } = {}) {
    const a = authenticate(req, { cookie });
    if (!a.principal) {
      unauthorized(res, ip, a);
      return null;
    }
    if (need && !can(a.principal, need)) {
      forbidden(res, ip, a.principal, route, need);
      return null;
    }
    return a.principal;
  }

  const hasScopes = (p) => Boolean(p?.scopes && (p.scopes.devices || p.scopes.providers));

  /**
   * Scoped read tokens: the scope becomes a mandatory filter. With several allowed values the
   * caller must pick one explicitly; anything outside the scope is a 403.
   */
  function scopeFilters(p, filters) {
    if (!hasScopes(p)) return filters;
    const out = { ...filters };
    for (const [dim, set] of [["provider", p.scopes.providers], ["device", p.scopes.devices]]) {
      if (!set) continue;
      if (!out[dim]) {
        if (set.size !== 1) throw Object.assign(httpError(403, "scope_filter_required"), { principal: p });
        out[dim] = [...set][0];
      } else if (!set.has(out[dim])) throw Object.assign(httpError(403, "scope_violation"), { principal: p });
    }
    return out;
  }

  function auditExport(p, ip, action, status, filters, limit) {
    const f = Object.fromEntries(Object.entries(filters).filter(([k, v]) => v !== "" && k !== "excludeSynthetic"));
    audit.record({ actor: p.actor, role: p.role, action, ip, status, details: { filters: f, limit } });
  }

  function requireUnscoped(p) {
    if (hasScopes(p)) throw Object.assign(httpError(403, "scope_not_supported"), { principal: p });
  }

  /** Same-origin Origin/Referer/Sec-Fetch-Site CSRF guard for mutating endpoints. */
  function verifySameOriginCsrf(req) {
    const fetchSite = String(req.headers["sec-fetch-site"] || "").trim().toLowerCase();
    if (fetchSite === "cross-site") return false;
    const reqHost = String(req.headers.host || "").trim().toLowerCase();
    const origin = req.headers.origin;
    if (origin !== undefined) {
      const raw = String(origin || "").trim();
      if (!raw || raw.toLowerCase() === "null") return false;
      try {
        const u = new URL(raw);
        return Boolean(reqHost) && u.host.toLowerCase() === reqHost;
      } catch {
        return false;
      }
    }
    const referer = req.headers.referer;
    if (referer !== undefined) {
      const raw = String(referer || "").trim();
      if (!raw) return true;
      try {
        const u = new URL(raw);
        return Boolean(reqHost) && u.host.toLowerCase() === reqHost;
      } catch {
        return false;
      }
    }
    return true;
  }

  function setSecurityHeaders(res, isHtml = false, nonce = "") {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Referrer-Policy", "no-referrer");
    if (isHtml) {
      // No 'unsafe-inline': the shell has no inline script/style; a fresh nonce per response
      // covers the <script>/<link> tags it does have.
      res.setHeader("Content-Security-Policy", htmlCsp(nonce));
    } else {
      // Non-HTML responses (JSON/CSV/JS/CSS) must never be rendered as a document.
      res.setHeader("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'");
    }
    res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
  }

  function sendJson(res, status, data, extraHeaders = {}) {
    setSecurityHeaders(res, false);
    const body = JSON.stringify(data);
    res.writeHead(status, {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Length": Buffer.byteLength(body),
      "Cache-Control": "no-store",
      ...extraHeaders,
    });
    res.end(body);
  }

  function parseFilters(urlObj, defaultRange = "30d") {
    const q = urlObj.searchParams;
    const rawProvider = q.get("provider") || "";
    const rawClient = (q.get("client") || "").trim().toLowerCase();
    return {
      range: q.get("range") || defaultRange,
      from: q.get("from") || "",
      to: q.get("to") || "",
      account: q.get("account") || "",
      device: q.get("device") || "",
      project: q.get("project") || "",
      model: q.get("model") || "",
      provider: normalizeProvider(rawProvider),
      client: rawClient === "all" ? "" : rawClient,
      excludeSynthetic: q.get("includeSynthetic") !== "1",
    };
  }

  let lastFleetReport = null;
  function runFleetSync(fullRescan = false) {
    if (!fleetInstancesDir && !summaryDir) return { skipped: true };
    try {
      lastFleetReport = {
        ...(summaryDir ? collectSummaries(store, summaryDir, expectedFleetNodes) : collectUsFleet(store, {
          instancesDir: fleetInstancesDir,
          stateDir: fleetStateDir,
          fullRescan,
        })),
        ran_at: Date.now(),
      };
      return lastFleetReport;
    } catch (err) {
      lastFleetReport = { error: redactSecrets(err?.message || err, 200), ran_at: Date.now() };
      return lastFleetReport;
    } finally {
      bumpVersions({ events: true, quotas: true }, "fleet_sync");
    }
  }

  function rescanFleetQuotas() {
    if (!fleetInstancesDir && !fleetStateDir) return { skipped: true };
    try {
      return collectFleetQuotas(store, { instancesDir: fleetInstancesDir, stateDir: fleetStateDir });
    } catch (err) {
      return { error: redactSecrets(err?.message || err, 200) };
    } finally {
      bumpVersions({ quotas: true }, "quota_rescan");
    }
  }

  /** Single-day custom range (heatmap drill) — gets the same 24h hourly series as "today". */
  function isSingleDay(filters) {
    return String(filters.range).toLowerCase() === "custom" && /^\d{4}-\d{2}-\d{2}$/.test(filters.from) && filters.from === filters.to;
  }

  // Read builders: each runs one plan on the worker pool (single WAL snapshot) and splices the
  // per-query JSON strings into the response body without re-serializing them on the main thread.
  const J = JSON.stringify;
  function quotaSummaryJson(allQuotasJson) {
    const all = JSON.parse(allQuotasJson);
    return { accounts: J(all.accounts), summary: J({ ...all.summary, last_bridge_refresh: lastRefresh ? lastRefresh.refreshedAt : 0 }) };
  }

  const BUILD = {
    async dashboard(filters, bucket, { compare = false } = {}) {
      const range = String(filters.range || "today").toLowerCase();
      const now = Date.now();
      const wantHourly = range === "today" || isSingleDay(filters);
      const scope = { provider: filters.provider, client: filters.client, excludeSynthetic: filters.excludeSynthetic };
      const dayFilters = { ...scope, range: "today" };
      const monthFilters = { ...scope, range: "month" };
      const prev = compare ? previousPeriod(range, now) : null;

      const plan = [
        ["getSummary", filters],
        ["getTimeseries", filters, bucket],
        ["getTimeseriesByProvider", filters, bucket],
        ["getProvidersSummary", filters],
        ["getBreakdown", filters, "client"],
        ["getBreakdown", filters, "account"],
        ["getBreakdown", filters, "device"],
        ["getBreakdown", filters, "project"],
        ["getBreakdown", filters, "model"],
        ["getBreakdown", filters, "day"],
        ["getFilterOptions"],
        ["getFleetQuotas"],
        ["getAllQuotas", { expectedFleetNodes }],
        ["getSummary", dayFilters],
        ["getProvidersSummary", dayFilters],
        ["getSummary", monthFilters],
        ["getProvidersSummary", monthFilters],
      ];
      const hourlyIdx = wantHourly ? plan.push(["getHourlyByProvider", filters]) - 1 : -1;
      const cmpIdx = prev ? plan.push(["getSummary", { ...filters, range: "window", fromTs: prev.fromTs, toTs: prev.toTs }]) - 1 : -1;

      const r = await readPool.run(plan);
      const q = quotaSummaryJson(r[12]);

      const dayProg = periodProgress("day", now);
      const monthProg = periodProgress("month", now);
      const forecast = {
        day: {
          cost_usd: JSON.parse(r[13]).cost_usd,
          elapsed_ms: dayProg.elapsedMs,
          period_ms: dayProg.periodMs,
          byProvider: JSON.parse(r[14]).map((x) => ({ provider: x.provider, cost_usd: x.cost_usd, total_tokens: x.total_tokens })),
        },
        month: {
          cost_usd: JSON.parse(r[15]).cost_usd,
          elapsed_ms: monthProg.elapsedMs,
          period_ms: monthProg.periodMs,
          byProvider: JSON.parse(r[16]).map((x) => ({ provider: x.provider, cost_usd: x.cost_usd, total_tokens: x.total_tokens })),
        },
      };

      const hourlyJson = hourlyIdx >= 0 ? r[hourlyIdx] : "null";
      let comparisonPart = "";
      if (compare) {
        if (prev && cmpIdx >= 0) {
          comparisonPart = `,"comparison":{"label":${J(prev.label)},"labelKey":${J(prev.labelKey)},"labelN":${J(prev.labelN)},"fromTs":${J(prev.fromTs)},"toTs":${J(prev.toTs)},"summary":${r[cmpIdx]}}`;
        } else {
          comparisonPart = `,"comparison":null`;
        }
      }

      return (
        `{"ok":true,"filtersApplied":${J(filters)},"usdToCny":${J(USD_TO_CNY_DEFAULT)},"summary":${r[0]},"timeseries":${r[1]},` +
        `"timeseriesByProvider":${r[2]},"hourlyByProvider":${hourlyJson},"byProvider":${r[3]},"byClient":${r[4]},"byAccount":${r[5]},"byDevice":${r[6]},` +
        `"byProject":${r[7]},"byModel":${r[8]},"byDay":${r[9]},"filterOptions":${r[10]},"quotas":${r[11]},` +
        `"fleetQuotas":${r[11]},"allQuotas":${q.accounts},"quotaSummary":${q.summary},"lastFleetSync":${J(lastFleetReport)},"forecast":${J(forecast)}${comparisonPart}}`
      );
    },
    async providers(filters) {
      const r = await readPool.run([["getSummary", filters], ["getProvidersSummary", filters]]);
      return `{"ok":true,"filtersApplied":${J(filters)},"usdToCny":${J(USD_TO_CNY_DEFAULT)},"summary":${r[0]},"providers":${r[1]}}`;
    },
    async summary(filters) {
      const r = await readPool.run([["getSummary", filters]]);
      return `{"ok":true,"filtersApplied":${J(filters)},"usdToCny":${J(USD_TO_CNY_DEFAULT)},"summary":${r[0]}}`;
    },
    async breakdown(filters, by) {
      const r = await readPool.run([["getSummary", filters], ["getBreakdown", filters, by]]);
      return `{"ok":true,"by":${J(by)},"filtersApplied":${J(filters)},"usdToCny":${J(USD_TO_CNY_DEFAULT)},"summary":${r[0]},"rows":${r[1]}}`;
    },
    async timeseries(filters, bucket, split) {
      if (bucket === "hour") {
        const r = await readPool.run([["getHourlyByProvider", filters]]);
        return `{"ok":true,"bucket":"hour","filtersApplied":${J(filters)},"usdToCny":${J(USD_TO_CNY_DEFAULT)},"rows":${r[0]}${split ? `,"byProvider":${r[0]}` : ""}}`;
      }
      const plan = [["getTimeseries", filters, bucket]];
      if (split) plan.push(["getTimeseriesByProvider", filters, bucket]);
      const r = await readPool.run(plan);
      return `{"ok":true,"bucket":${J(bucket)},"filtersApplied":${J(filters)},"usdToCny":${J(USD_TO_CNY_DEFAULT)},"rows":${r[0]}${split ? `,"byProvider":${r[1]}` : ""}}`;
    },
    async events(filters, { limit, cursor, rawCursor }) {
      const r = await readPool.run([["listEvents", filters, { limit, cursor }]]);
      const applied = {
        range: filters.range,
        from: filters.from,
        to: filters.to,
        provider: filters.provider,
        client: filters.client,
        account: filters.account,
        model: filters.model,
        project: filters.project,
      };
      return `{"ok":true,"filtersApplied":${J(applied)},${r[0].slice(1, -1)},"cursorReset":${Boolean(rawCursor) && !cursor}}`;
    },
    async devices(filters) {
      const r = await readPool.run([["getBreakdown", filters, "device"], ["getFilterOptions"]]);
      return `{"ok":true,"filtersApplied":${J(filters)},"devices":${r[0]},"registered":${J(JSON.parse(r[1]).registeredDevices)}}`;
    },
    async quotas() {
      const r = await readPool.run([["getAllQuotas", { expectedFleetNodes }], ["getFleetQuotas"]]);
      const q = quotaSummaryJson(r[0]);
      return `{"ok":true,"quotas":${r[1]},"accounts":${q.accounts},"allQuotas":${q.accounts},"summary":${q.summary},"fleetQuotas":${r[1]}}`;
    },
    async exportJson(filters, limit) {
      return (await readPool.run([["exportJsonBody", filters, limit]]))[0];
    },
    async exportCsv(filters, limit) {
      return (await readPool.run([["exportCsv", filters, limit]]))[0];
    },
  };

  function readKey(name, parts, deps) {
    const now = Date.now();
    const segs = [bootId, name, J(parts), `d${formatDayCst(now)}`];
    if (deps.includes("e")) segs.push(`e${eventsVersion}`);
    if (deps.includes("q")) segs.push(`q${quotasVersion}`);
    if (deps.includes("t")) segs.push(`t${Math.floor(now / timeBucketMs)}`);
    return segs.join("|");
  }

  function etagFor(key, strong) {
    const h = crypto.createHash("sha256").update(key).digest("base64url").slice(0, 32);
    return strong ? `"${h}"` : `W/"${h}"`;
  }

  /** RFC 9110 If-None-Match uses the weak comparison function. */
  function etagMatches(req, etag) {
    const h = req.headers["if-none-match"];
    if (!h) return false;
    const header = String(h).slice(0, 4096).trim();
    if (header === "*") return true;
    const opaque = etag.replace(/^W\//, "");
    return header.split(",").some((t) => t.trim().replace(/^W\//, "") === opaque);
  }

  async function cachedBody(name, parts, deps, build) {
    const key = readKey(name, parts, deps);
    return { key, ...(await responseCache.getOrCompute(key, build)) };
  }

  /**
   * Serve a cacheable read: ETag (weak for JSON bodies that carry serverTime, strong for
   * byte-stable exports), If-None-Match -> 304 with no body, LRU + singleflight otherwise.
   */
  async function serveRead(req, res, { name, parts, deps, build, serverTime = false, strong = false, contentType = "application/json; charset=utf-8", extraHeaders = {} }) {
    const key = readKey(name, parts, deps);
    const etag = etagFor(key, strong);
    const headers = { ETag: etag, "Cache-Control": "private, no-cache", Vary: "Authorization, Cookie, X-Usage-Token" };
    setSecurityHeaders(res, false);
    if (etagMatches(req, etag)) {
      notModifiedCount += 1;
      res.writeHead(304, headers);
      return res.end();
    }
    const { value, hit, coalesced } = await responseCache.getOrCompute(key, build);
    const body = serverTime ? `${value.slice(0, -1)},"serverTime":${Date.now()}}` : value;
    res.writeHead(200, { "Content-Type": contentType, ...headers, ...extraHeaders, "X-Cache": hit ? "hit" : coalesced ? "coalesced" : "miss" });
    return res.end(body);
  }

  function runLocalProjectsScan(fullRescan = false) {
    if (!localClaudeProjectsDir) return { skipped: true, events_ingested: 0 };
    try {
      const rep = collectLocalClaudeProjects(store, {
        projectsDir: localClaudeProjectsDir,
        homeDir: singleNodeHomeDir,
        deviceId: "local-workstation",
        deviceName: singleNodeAccountLabel,
        accountId: singleNodeAccountId,
        fullRescan,
      });
      if (rep.events_ingested > 0) bumpVersions({ events: true }, "ingest");
      return rep;
    } catch (err) {
      return { error: redactSecrets(err?.message || err, 200), events_ingested: 0 };
    }
  }

  onWsQuotaUpdated = () => {
    bumpVersions({ quotas: true }, "quota_ingest");
  };

  onWsTurnCompleted = (turn) => {
    if (!turn) return;
    if (localClaudeProjectsDir) {
      runLocalProjectsScan(false);
    }
    const alreadyRecorded = store.hasUsageEventForTurn?.({
      sessionId: turn.claudeSessionId || "",
      requestIds: turn.seenRequestIds || [],
      messageIds: turn.seenMessageIds || [],
    });
    if (alreadyRecorded) return;
    const u = turn.usage || {};
    if (computeTotalTokens(u) <= 0) return;
    const meta = singleNodeHomeDir ? readClaudeAccountMeta(singleNodeHomeDir) : { email: "", plan: "" };
    const acctId = meta.email || singleNodeAccountId;
    const ev = sanitizeIngestedEvent(
      {
        event_key: buildEventKey({ material: `ws:${turn.assistantMsgId}` }),
        ts: turn.finishedAt || Date.now(),
        device_id: "local-workstation",
        device_name: singleNodeAccountLabel,
        source_type: "workspace",
        client: "claude-code",
        account_id: acctId,
        project: turn.session?.project || "default",
        session_id: turn.claudeSessionId || turn.session?.id || "",
        request_id: `ws:${turn.assistantMsgId}`,
        message_id: turn.assistantMsgId,
        raw_model: turn.model || "claude-sonnet-4-5",
        provider: "claude",
        input_tokens: u.input_tokens || 0,
        output_tokens: u.output_tokens || 0,
        cache_read_tokens: u.cache_read_input_tokens || 0,
        cache_create_5m_tokens: u.cache_creation_input_tokens || 0,
        cache_create_1h_tokens: 0,
        thinking_tokens: u.thinking_tokens || 0,
      },
      {
        device_id: "local-workstation",
        device_name: singleNodeAccountLabel,
        source_type: "workspace",
        account_id: acctId,
      },
    );
    if (!ev) return;
    if (Number.isFinite(Number(turn.costUsd)) && Number(turn.costUsd) > 0 && ev.cost_usd === 0) {
      ev.cost_usd = Number(turn.costUsd);
    }
    store.ingestBatch([ev], {
      device_id: "local-workstation",
      device_name: singleNodeAccountLabel,
      source_type: "workspace",
      platform: process.platform || "linux",
    });
    bumpVersions({ events: true }, "ingest");
  };

  function probeLocalOrcaQuota() {
    if (!orcaIdeBin) return Promise.resolve({ ok: false, available: false, ms: 0 });
    const started = Date.now();
    return new Promise((resolve) => {
      const orcaEnv = buildSafeChildEnv();
      if (orcaUserDataPath) orcaEnv.ORCA_USER_DATA_PATH = orcaUserDataPath;
      execFile(orcaIdeBin, ["account", "list", "--json"], { timeout: 5000, maxBuffer: 4 * 1024 * 1024, env: orcaEnv }, (err, stdout) => {
        const ms = Date.now() - started;
        if (err) {
          return resolve({ ok: false, available: err.code !== "ENOENT", ms });
        }
        try {
          const parsed = JSON.parse(String(stdout || ""));
          const entry = claudeReadingToQuotaEntry(parsed);
          if (!entry) return resolve({ ok: false, available: true, ms });
          const meta = singleNodeHomeDir ? readClaudeAccountMeta(singleNodeHomeDir) : { email: "", plan: "" };
          const acctId = meta.email || singleNodeAccountId;
          const rec = sanitizeQuotaRecord({
            quota_key: `local:claude:${acctId}`,
            provider: "claude",
            source: "local_orca",
            group_label: "本机 Claude",
            account_id: acctId,
            account_label: singleNodeAccountLabel || acctId,
            node_name: singleNodeAccountId,
            device_id: "local-workstation",
            plan_type: entry.plan_type || meta.plan || "",
            status: /reject/i.test(`${entry.five_hour_status} ${entry.seven_day_status}`) ? "cooldown" : "ok",
            five_hour_pct: entry.five_hour_pct,
            five_hour_resets_at: entry.five_hour_resets_at,
            seven_day_pct: entry.seven_day_pct,
            seven_day_resets_at: entry.seven_day_resets_at,
            aliases: [...new Set([acctId, singleNodeAccountId, singleNodeAccountLabel, meta.email].filter(Boolean))],
            updated_at_ms: Date.now(),
          });
          if (rec) store.upsertAccountQuotas([rec]);
          resolve({ ok: Boolean(rec), available: true, ms });
        } catch {
          resolve({ ok: false, available: true, ms });
        }
      });
    });
  }

  // Live quota refresh: fan out to configured bridges in parallel, then re-read caches.
  let refreshInFlight = null;
  let lastRefresh = null;
  async function refreshAllQuotas({ force = false } = {}) {
    if (refreshInFlight) {
      const r = await refreshInFlight;
      return { ...r, coalesced: true };
    }
    if (!force && lastRefresh && Date.now() - lastRefresh.finishedAt < refreshMinIntervalMs) {
      return { ...lastRefresh.result, debounced: true };
    }
    refreshInFlight = (async () => {
      // Single-node turnkey mode when no multi-node bridge is configured:
      // try local orca-ide probe if installed, otherwise return live stream-synced cached quotas cleanly.
      if (singleNodeMode && refreshSources.length === 0) {
        const probe = await probeLocalOrcaQuota();
        if (localClaudeProjectsDir) runLocalProjectsScan(false);
        const existingCount = store.listAccountQuotas().length;
        const refreshedAt = Date.now();
        const sources = [
          {
            id: "local",
            kind: "local",
            transport: "",
            target: probe.ok ? "local:orca-ide" : "local:live-stream",
            ok: true,
            status: "refreshed",
            accounts: probe.ok ? Math.max(1, existingCount) : existingCount,
            error: "",
            ms: probe.ms,
          },
        ];
        const result = {
          refreshedAt,
          partial: false,
          sources,
          rescan: { ok: true },
          ...(probe.ok ? {} : { hint: "live_stream" }),
        };
        lastRefresh = { finishedAt: Date.now(), refreshedAt, result };
        bumpVersions({ quotas: true }, "quota_refresh");
        return result;
      }

      const sources = await Promise.all(
        refreshSources.map((src) => callRefreshSource(src, { timeoutMs: refreshTimeoutMs, secret: refreshSecret, force })),
      );
      if (!refreshSources.some((x) => x.kind === "fleet")) {
        sources.unshift({ id: "fleet", kind: "fleet", transport: "", target: "", ok: false, status: "not_configured", accounts: null, error: "", ms: 0 });
      }
      if (!refreshSources.some((x) => x.kind === "local")) {
        sources.push({ id: "local", kind: "local", transport: "", target: "", ok: false, status: "not_configured", accounts: null, error: "", ms: 0 });
      }
      const rescan = (summaryDir || fleetInstancesDir) ? runFleetSync(false) : rescanFleetQuotas();
      const refreshedAt = Date.now();
      const partial = sources.some((x) => !x.ok);
      const result = { refreshedAt, partial, sources, rescan: rescan && rescan.error ? { error: redactSecrets(rescan.error, 200) } : { ok: true } };
      lastRefresh = { finishedAt: Date.now(), refreshedAt, result };
      bumpVersions({ quotas: true }, "quota_refresh");
      return result;
    })();
    try {
      return await refreshInFlight;
    } finally {
      refreshInFlight = null;
    }
  }

  // Initial host fleet / local single-node scan + periodic timer
  runFleetSync(false);
  runLocalProjectsScan(false);
  let scanTimer = null;
  if ((summaryDir || fleetInstancesDir || localClaudeProjectsDir) && scanIntervalMs > 0) {
    scanTimer = setInterval(() => {
      if (summaryDir || fleetInstancesDir) runFleetSync(false);
      if (localClaudeProjectsDir) runLocalProjectsScan(false);
    }, scanIntervalMs);
    scanTimer.unref();
  }

  const server = http.createServer({
    // Slow-client (slowloris) protection: bound header/body receive time and idle keep-alives.
    headersTimeout: Number(opts.headersTimeoutMs ?? 15000),
    requestTimeout: Number(opts.requestTimeoutMs ?? 30000),
    keepAliveTimeout: Number(opts.keepAliveTimeoutMs ?? 5000),
    // Node's default 30s sweep would let a 15s headersTimeout drift to ~45s.
    connectionsCheckingInterval: Number(opts.connectionsCheckingIntervalMs ?? 2000),
    maxHeaderSize: 16 * 1024,
  }, (req, res) => {
    // No side effects from a pipelined request queued behind a rejected upload.
    if (rejectingUploads.has(req.socket)) return;
    // Instrumentation: one observation per request when the socket side is done (aborted
    // requests included), labelled by route template only.
    const t0 = process.hrtime.bigint();
    inflightRequests += 1;
    res.once("close", () => {
      inflightRequests -= 1;
      let route = "unmatched";
      try {
        route = routeTemplate(new URL(String(req.url || "/"), "http://localhost").pathname);
      } catch {}
      const status = res.writableFinished ? res.statusCode : "aborted";
      httpMetrics.observe(
        route,
        String(req.method || "").toUpperCase(),
        status,
        Number(process.hrtime.bigint() - t0) / 1e9,
        route !== "/api/v1/events/stream" &&
          route !== "/api/v1/workspace/chat" &&
          route !== "/api/v1/workspace/sessions/{id}/stream",
      );
    });
    handleRequest(req, res);
  });

  async function handleRequest(req, res) {
    try {
      const rawUrl = String(req.url || "/");
      if (!rawUrl.startsWith("/") || rawUrl.startsWith("//") || rawUrl.length > 8192) {
        return sendJson(res, 400, { ok: false, error: "bad_request" }, { Connection: "close" });
      }
      // Fixed base: the Host header is attacker-controlled and must never break URL parsing.
      const urlObj = new URL(rawUrl, "http://localhost");
      const pathname = urlObj.pathname;
      const method = (req.method || "GET").toUpperCase();
      const ip = clientIp(req);

      if ((pathname === "/healthz" || pathname === "/health") && method === "GET") {
        return sendJson(res, 200, { ok: true, ts: Date.now() });
      }

      // Public, credential-free API contract (OpenAPI 3.1).
      if (pathname === "/api/v1/openapi.json" && method === "GET") {
        if (!fs.existsSync(OPENAPI_PATH)) return sendJson(res, 404, { ok: false, error: "not_found" });
        setSecurityHeaders(res, false);
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-cache" });
        return res.end(fs.readFileSync(OPENAPI_PATH));
      }

      // Prometheus / OpenMetrics scrape endpoint (role read or admin; bearer for scrapers).
      if (pathname === "/metrics" && method === "GET") {
        if (!gate(req, res, ip, "/metrics", "read")) return;
        setSecurityHeaders(res, false);
        res.writeHead(200, { "Content-Type": OPENMETRICS_CONTENT_TYPE, "Cache-Control": "no-store" });
        return res.end(metricsText());
      }

      if (pathname === "/favicon.ico" && method === "GET") {
        setSecurityHeaders(res, false);
        res.writeHead(204, { "Cache-Control": "public, max-age=86400" });
        return res.end();
      }

      // Serve Web UI (HTML shell handles auth cleanly via /api/auth/status + login gate)
      if ((pathname === "/" || pathname === "/index.html" || pathname === "/ui/index.html") && method === "GET") {
        const nonce = newCspNonce();
        setSecurityHeaders(res, true, nonce);
        const html = applyNonce(fs.readFileSync(UI_HTML_PATH, "utf8"), nonce);
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
        });
        return res.end(html);
      }

      // Serve decoupled frontend static assets under src/ui/ (for Phase 2 modular CSS/JS/SVG)
      if ((pathname.startsWith("/ui/") || pathname.startsWith("/assets/")) && method === "GET") {
        const assetPath = resolveUiAssetPath(pathname);
        if (!assetPath || !fs.existsSync(assetPath) || !fs.statSync(assetPath).isFile()) {
          return sendJson(res, 404, { ok: false, error: "not_found" });
        }
        const ext = path.extname(assetPath).toLowerCase();
        const ct = STATIC_MIME[ext] || "application/octet-stream";
        setSecurityHeaders(res, ext === ".html");
        const content = fs.readFileSync(assetPath);
        res.writeHead(200, { "Content-Type": ct, "Cache-Control": "no-store" });
        return res.end(content);
      }

      // Public non-secret client installer script (user supplies --token when running)
      if (pathname === "/install.sh" && method === "GET") {
        setSecurityHeaders(res, false);
        const script = fs.readFileSync(INSTALL_SCRIPT_PATH, "utf8");
        res.writeHead(200, {
          "Content-Type": "text/x-shellscript; charset=utf-8",
          "Cache-Control": "no-store",
        });
        return res.end(script);
      }

      // Public non-secret Windows installer (token comes from $env:USAGE_HUB_TOKEN or a SecureString prompt)
      if (pathname === "/install.ps1" && method === "GET") {
        setSecurityHeaders(res, false);
        const script = fs.readFileSync(INSTALL_PS1_PATH, "utf8");
        res.writeHead(200, {
          "Content-Type": "text/plain; charset=utf-8",
          "Cache-Control": "no-store",
        });
        return res.end(script);
      }

      // Authenticated plugin file download for 1-line remote device setup
      if (pathname.startsWith("/plugin/") && method === "GET") {
        if (!gate(req, res, ip, "/plugin/{name}", "ingest", { cookie: false })) return;
        const fname = pathname.slice("/plugin/".length);
        const target = Object.hasOwn(PLUGIN_FILES, fname) ? PLUGIN_FILES[fname] : null;
        if (!target || !fs.existsSync(target)) {
          return sendJson(res, 404, { ok: false, error: "not_found" });
        }
        setSecurityHeaders(res, false);
        const content = fs.readFileSync(target, "utf8");
        const ct = fname.endsWith(".json")
          ? "application/json; charset=utf-8"
          : fname.endsWith(".mjs")
            ? "application/javascript; charset=utf-8"
            : "text/plain; charset=utf-8";
        res.writeHead(200, { "Content-Type": ct, "Cache-Control": "no-store" });
        return res.end(content);
      }

      // Auth endpoints
      if (pathname === "/api/auth/status" && method === "GET") {
        const p = authenticate(req).principal;
        const authed = Boolean(p && p.role !== "ingest");
        return sendJson(res, 200, { ok: true, authenticated: authed, role: authed ? p.role : null });
      }

      if (pathname === "/api/auth/login" && method === "POST") {
        if (!allowRate(ip, "login", 15, 5 * 60 * 1000)) {
          return sendJson(res, 429, { ok: false, error: "too_many_attempts" });
        }
        const body = await readJsonBody(req, 16 * 1024);
        const supplied = String(body.token || "").trim();
        const cred = resolveLoginCredential(supplied);
        const sess = cred.ok ? buildSessionCookieValue(cred) : null;
        if (!cred.ok || !sess) {
          if (cred.reason && cred.reason !== "missing" && cred.reason !== "ingest_only") {
            noteAuthFailure(ip, supplied.startsWith("cuh_") ? cred.reason : "invalid_login", cred.prefix);
          } else {
            noteAuthFailure(ip, "invalid_login", cred.prefix);
          }
          return sendJson(res, 401, { ok: false, error: "invalid_token" });
        }
        audit.record({ actor: cred.actor, role: cred.role, action: "auth.login", ip, status: 200 });
        return sendJson(
          res,
          200,
          { ok: true, authenticated: true, role: cred.role },
          {
            "Set-Cookie": `cuh_session=${encodeURIComponent(sess.cookieVal)}; ${cookieAttrs(req)}; Max-Age=${sess.maxAge}`,
          },
        );
      }

      if (pathname === "/api/auth/one-time-code" && method === "POST") {
        if (!allowRate(ip, "otc", 30, 5 * 60 * 1000)) {
          return sendJson(res, 429, { ok: false, error: "too_many_attempts" });
        }
        const body = await readJsonBody(req, 16 * 1024);
        const supplied = extractBearer(req) || String(body.token || "").trim();
        const cred = resolveLoginCredential(supplied);
        if (!cred.ok) {
          if (cred.status === 403) {
            return forbidden(res, ip, { actor: cred.actor, role: cred.role }, "/api/auth/one-time-code", "read");
          }
          return unauthorized(res, ip, { failure: cred.reason || "invalid", prefix: cred.prefix || "" });
        }
        const rawTab = String(body.tab || urlObj.searchParams.get("tab") || "workspace").trim().toLowerCase();
        const safeTab = rawTab === "dashboard" ? "dashboard" : "workspace";
        const now = Date.now();
        sweepOtc(now);
        while (otcStore.size >= OTC_MAX_CODES) {
          const oldest = otcStore.keys().next().value;
          if (oldest === undefined) break;
          otcStore.delete(oldest);
        }
        const code = crypto.randomBytes(24).toString("base64url");
        otcStore.set(code, {
          kind: cred.kind,
          role: cred.role,
          actor: cred.actor,
          tokenId: cred.tokenId || "",
          tokenExpiresAt: cred.tokenExpiresAt || 0,
          expiresAt: now + otcTtlMs,
        });
        const expiresInSec = Math.max(1, Math.ceil(otcTtlMs / 1000));
        audit.record({ actor: cred.actor, role: cred.role, action: "auth.otc_issue", ip, status: 200, details: { tab: safeTab } });
        return sendJson(res, 200, {
          ok: true,
          code,
          expiresInSec,
          redeemPath: `/api/auth/redeem?code=${code}&tab=${safeTab}`,
        });
      }

      if (pathname === "/api/auth/redeem" && method === "GET") {
        if (!allowRate(ip, "redeem", 60, 5 * 60 * 1000)) {
          return sendJson(res, 429, { ok: false, error: "too_many_attempts" });
        }
        const sendRedeemRejected = () => {
          const accept = String(req.headers.accept || "").toLowerCase();
          if (accept.includes("text/html")) {
            const nonce = newCspNonce();
            setSecurityHeaders(res, true, nonce);
            const html =
              '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>UsageHub</title></head><body><main><h1>401</h1><p>One-time sign-in link is invalid or expired.</p><p><a href="/">Return to UsageHub sign-in</a></p></main></body></html>';
            res.writeHead(401, {
              "Content-Type": "text/html; charset=utf-8",
              "Content-Length": Buffer.byteLength(html),
              "Cache-Control": "no-store",
              "Referrer-Policy": "no-referrer",
            });
            return res.end(html);
          }
          return sendJson(
            res,
            401,
            { ok: false, error: "invalid_or_expired_code" },
            { "WWW-Authenticate": 'Bearer realm="usagehub"' },
          );
        };

        const code = String(urlObj.searchParams.get("code") || "").trim();
        const entry = code && OTC_CODE_RE.test(code) ? otcStore.get(code) : null;
        if (entry) otcStore.delete(code); // Atomic single-use burn before any async work.
        if (!entry || entry.expiresAt <= Date.now()) {
          noteAuthFailure(ip, entry ? "otc_expired" : "otc_invalid");
          return sendRedeemRejected();
        }
        const sess = buildSessionCookieValue(entry);
        if (!sess) {
          noteAuthFailure(ip, "otc_token_inactive");
          return sendRedeemRejected();
        }
        const rawTab = String(urlObj.searchParams.get("tab") || "workspace").trim().toLowerCase();
        const safeTab = rawTab === "dashboard" ? "dashboard" : "workspace";
        audit.record({ actor: entry.actor, role: entry.role, action: "auth.otc_redeem", ip, status: 302, details: { tab: safeTab } });
        setSecurityHeaders(res, false);
        res.writeHead(302, {
          Location: `/#tab=${safeTab}`,
          "Set-Cookie": `cuh_session=${encodeURIComponent(sess.cookieVal)}; ${cookieAttrs(req)}; Max-Age=${sess.maxAge}`,
          "Cache-Control": "no-store",
          "Referrer-Policy": "no-referrer",
          "Content-Length": 0,
        });
        return res.end();
      }

      if (pathname === "/api/auth/logout" && method === "POST") {
        return sendJson(
          res,
          200,
          { ok: true },
          { "Set-Cookie": `cuh_session=; ${cookieAttrs(req)}; Max-Age=0` },
        );
      }

      // Ingest endpoint for plugins across Mac / Linux / Windows / remote servers
      if ((pathname === "/api/v1/ingest" || pathname === "/api/v1/events/ingest") && method === "POST") {
        const principal = gate(req, res, ip, pathname, "ingest", { cookie: false });
        if (!principal) return;
        if (!allowRate(ip, "ingest", 180, 60 * 1000)) {
          return sendJson(res, 429, { ok: false, error: "rate_limited" }, { "Retry-After": String(retryAfterSec(ip, "ingest", 60 * 1000)) });
        }
        const body = await readJsonBody(req, 4 * 1024 * 1024);
        const deviceMeta = body.device && typeof body.device === "object" ? body.device : null;
        const rawEvents = Array.isArray(body.events) ? body.events : [];
        if (rawEvents.length > 5000) {
          return sendJson(res, 400, { ok: false, error: "batch_too_large_max_5000" });
        }
        const sanitized = [];
        let skipped = 0;
        for (const r of rawEvents) {
          const ev = sanitizeIngestedEvent(r, deviceMeta || {});
          if (ev) sanitized.push(ev);
          else skipped += 1;
        }
        if (reservedFleet(deviceMeta, ...rawEvents, ...sanitized)) throw Object.assign(httpError(403,"reserved_fleet"), {principal});
        // Scoped ingest tokens: the whole batch is rejected if any event leaves the scope.
        if (principal.scopes?.devices) {
          const devs = new Set(sanitized.map((e) => e.device_id));
          if (deviceMeta?.device_id !== undefined) devs.add(String(deviceMeta.device_id).trim().slice(0, 80));
          if (![...devs].every((d) => principal.scopes.devices.has(d))) throw Object.assign(httpError(403, "scope_violation"), { principal });
        }
        if (principal.scopes?.providers && !sanitized.every((e) => principal.scopes.providers.has(e.provider))) {
          throw Object.assign(httpError(403, "scope_violation"), { principal });
        }
        // Writes stay on the single writer connection, but large batches are committed in
        // chunks with a yield in between so one 5000-event upload cannot stall the event loop
        // (health checks, cached reads). Event-key upserts are idempotent, so a client retry
        // after a mid-batch failure is safe. The version bump happens once, after the last chunk.
        let accepted = 0;
        for (let i = 0; i < sanitized.length || i === 0; i += ingestChunkSize) {
          const chunk = sanitized.slice(i, i + ingestChunkSize);
          const last = i + ingestChunkSize >= sanitized.length;
          accepted += store.ingestBatch(chunk, last ? deviceMeta : null).accepted;
          if (!last) await new Promise((r) => setImmediate(r));
          else break;
        }
        bumpVersions({ events: true }, "ingest");
        return sendJson(res, 200, { ok: true, accepted, skipped, server_time: Date.now() });
      }

      // Sanitized account quota snapshots from `cusage quotas --sync` / quota-bridge / host collectors
      if (pathname === "/api/v1/quotas/ingest" && method === "POST") {
        const principal = gate(req, res, ip, pathname, "ingest", { cookie: false });
        if (!principal) return;
        if (!allowRate(ip, "quota-ingest", 120, 60 * 1000)) {
          return sendJson(res, 429, { ok: false, error: "rate_limited" }, { "Retry-After": String(retryAfterSec(ip, "quota-ingest", 60 * 1000)) });
        }
        const body = await readJsonBody(req, 1024 * 1024);
        const raw = Array.isArray(body.quotas) ? body.quotas : Array.isArray(body.accounts) ? body.accounts : [];
        if (raw.length > 500) {
          return sendJson(res, 400, { ok: false, error: "batch_too_large_max_500" });
        }
        const dev = body.device && typeof body.device === "object" ? body.device : {};
        const deviceId = String(dev.device_id || "").replace(/[^A-Za-z0-9._:@-]/g, "-").slice(0, 80);
        const defaults = {
          source: String(body.source || "remote"),
          device_id: deviceId,
          node_name: String(dev.device_name || "").slice(0, 80),
        };
        const clean = [];
        let skipped = 0;
        for (const r of raw) {
          const q = sanitizeQuotaRecord(r, defaults);
          if (q) clean.push(q);
          else skipped += 1;
        }
        if (reservedFleet(defaults, dev, ...raw, ...clean)) throw Object.assign(httpError(403,"reserved_fleet"), {principal});
        if ((principal.scopes?.devices && !principal.scopes.devices.has(deviceId)) || (principal.scopes?.providers && !clean.every((q) => principal.scopes.providers.has(q.provider)))) {
          throw Object.assign(httpError(403, "scope_violation"), { principal });
        }
        const snapshot = body.snapshot === true && deviceId;
        const sourceKey = clean[0]?.source || String(defaults.source).toLowerCase();
        const { accepted, removed } = store.upsertAccountQuotas(clean, snapshot ? { snapshotDeviceId: deviceId, snapshotSource: sourceKey } : {});
        bumpVersions({ quotas: true }, "quota_ingest");
        return sendJson(res, 200, { ok: true, accepted, skipped, removed, server_time: Date.now() });
      }

      // Dashboard (+ /api/dashboard alias) and providers (+ /api/providers alias)
      const isDashboardPath = pathname === "/api/dashboard" || pathname === "/api/v1/dashboard";
      const isProvidersPath = pathname === "/api/providers" || pathname === "/api/v1/providers";
      if ((isDashboardPath || isProvidersPath) && method === "GET") {
        const principal = gate(req, res, ip, pathname, "read");
        if (!principal) return;
        if (isDashboardPath) {
          // The dashboard embeds every account's quota state: not expressible under a scope.
          requireUnscoped(principal);
          const filters = parseFilters(urlObj, "today");
          const bucket = urlObj.searchParams.get("bucket") || (filters.range === "all" || filters.range === "90d" ? "week" : "day");
          const compare = urlObj.searchParams.get("compare") === "1";
          return await serveRead(req, res, {
            name: "dashboard",
            parts: [filters, bucket, compare],
            deps: "eqt",
            serverTime: true,
            build: () => BUILD.dashboard(filters, bucket, { compare }),
          });
        }
        const filters = scopeFilters(principal, parseFilters(urlObj));
        return await serveRead(req, res, { name: "providers", parts: [filters], deps: "e", serverTime: true, build: () => BUILD.providers(filters) });
      }

      // All remaining /api/v1/* routes require authenticated Dashboard or Bearer token
      if (pathname.startsWith("/api/v1/")) {
        const a = authenticate(req);
        if (!a.principal) return unauthorized(res, ip, a);
        const principal = a.principal;
        const route = routeTemplate(pathname);
        // Least privilege per route; unknown routes fall through to 404 for any authenticated caller.
        const need = ROUTE_PERMS.get(route);
        if (need && ROUTE_METHOD_OK(route, method) && !can(principal, need)) return forbidden(res, ip, principal, route, need);

        if ((pathname === "/api/v1/sync-fleet" || pathname === "/api/v1/rescan") && method === "POST") {
          const body = await readJsonBody(req, 16 * 1024);
          const rep = runFleetSync(Boolean(body.full));
          audit.record({ actor: principal.actor, role: principal.role, action: "fleet.rescan", target: pathname, ip, status: 200, details: { full: Boolean(body.full), skipped: Boolean(rep?.skipped), error: Boolean(rep?.error) } });
          return sendJson(res, 200, { ok: true, report: rep });
        }

        if (pathname === "/api/v1/tokens" && method === "GET") {
          return sendJson(res, 200, { ok: true, tokens: tokens.list() });
        }

        if (pathname === "/api/v1/tokens" && method === "POST") {
          const body = await readJsonBody(req, 16 * 1024);
          const spec = validateTokenRequest(body);
          const { token, record } = tokens.create(spec, principal.actor);
          audit.record({
            actor: principal.actor,
            role: principal.role,
            action: "token.create",
            target: record.prefix,
            ip,
            status: 201,
            details: { role: record.role, name: record.name, expires_at: record.expires_at, allowed_devices: record.allowed_devices, allowed_providers: record.allowed_providers },
          });
          // The plaintext is shown exactly once and is never stored or logged.
          return sendJson(res, 201, { ok: true, token, record });
        }

        const tokenPath = /^\/api\/v1\/tokens\/([^/]+)$/.exec(pathname);
        if (tokenPath && method === "DELETE") {
          const out = /^[a-f0-9]{8}$/.test(tokenPath[1]) ? tokens.revoke(tokenPath[1]) : null;
          if (!out) return sendJson(res, 404, { ok: false, error: "not_found" });
          if (out.changed) {
            audit.record({ actor: principal.actor, role: principal.role, action: "token.revoke", target: out.record.prefix, ip, status: 200, details: { role: out.record.role } });
          }
          return sendJson(res, 200, { ok: true, record: out.record });
        }

        if (pathname === "/api/v1/audit" && method === "GET") {
          const q = urlObj.searchParams;
          const num = (k) => {
            const v = Number(q.get(k) || 0);
            return Number.isFinite(v) && v > 0 ? Math.floor(v) : 0;
          };
          return sendJson(res, 200, {
            ok: true,
            ...audit.query({ action: String(q.get("action") || "").slice(0, 64), actor: String(q.get("actor") || "").slice(0, 80), since: num("since"), until: num("until"), before: num("before"), limit: num("limit") || 100 }),
          });
        }

        // Price list for the what-if simulator: the catalogue plus the exact rate of each
        // requested model ("model@provider", comma separated, at most 200).
        if (pathname === "/api/v1/pricing" && method === "GET") {
          const models = {};
          const raw = String(urlObj.searchParams.get("models") || "").slice(0, 20000);
          for (const item of raw.split(",").slice(0, 200)) {
            const at = item.lastIndexOf("@");
            const model = (at > 0 ? item.slice(0, at) : item).trim().slice(0, 128);
            const hint = at > 0 ? item.slice(at + 1).trim().slice(0, 32) : "";
            if (model && !Object.prototype.hasOwnProperty.call(models, model)) models[model] = pricingFor(model, hint);
          }
          return sendJson(res, 200, { ok: true, unit: "usd_per_1m_tokens", usdToCny: USD_TO_CNY_DEFAULT, catalog: pricingCatalog(), models });
        }

        if (pathname === "/api/v1/diagnostics" && method === "GET") {
          return sendJson(res, 200, diagnostics());
        }

        // ---------------- Native Claude Web Workspace API (workspace or admin) ----------------
        if (pathname.startsWith("/api/v1/workspace/")) {
          if (method !== "GET" && ROUTE_METHOD_OK(route, method) && !verifySameOriginCsrf(req)) {
            return forbidden(res, ip, principal, route, "workspace", "csrf_origin_mismatch");
          }

          if (pathname === "/api/v1/workspace/status" && method === "GET") {
            return sendJson(res, 200, workspace.getStatus());
          }

          if (pathname === "/api/v1/workspace/projects" && method === "GET") {
            return sendJson(res, 200, { ok: true, workspaceRoot: workspace.rootDir, projects: workspace.listProjects() });
          }

          if (pathname === "/api/v1/workspace/projects" && method === "POST") {
            const body = await readJsonBody(req, 16 * 1024);
            const project = workspace.createProject(body.name);
            audit.record({ actor: principal.actor, role: principal.role, action: "workspace.project_create", target: project.name, ip, status: 201 });
            return sendJson(res, 201, { ok: true, project });
          }

          const wsProjFilesPath = /^\/api\/v1\/workspace\/projects\/([^/]+)\/files$/.exec(pathname);
          if (wsProjFilesPath && method === "GET") {
            let proj = wsProjFilesPath[1];
            try { proj = decodeURIComponent(proj); } catch { return sendJson(res, 400, { ok: false, error: "invalid_project_name" }); }
            const subpath = urlObj.searchParams.get("subpath") || "";
            return sendJson(res, 200, workspace.listProjectFiles(proj, subpath));
          }

          const wsProjPreviewPath = /^\/api\/v1\/workspace\/projects\/([^/]+)\/file-preview$/.exec(pathname);
          if (wsProjPreviewPath && method === "GET") {
            let proj = wsProjPreviewPath[1];
            try { proj = decodeURIComponent(proj); } catch { return sendJson(res, 400, { ok: false, error: "invalid_project_name" }); }
            const rel = urlObj.searchParams.get("path") || "";
            return sendJson(res, 200, workspace.previewProjectFile(proj, rel));
          }

          const wsProjDownloadPath = /^\/api\/v1\/workspace\/projects\/([^/]+)\/download$/.exec(pathname);
          if (wsProjDownloadPath && method === "GET") {
            let proj = wsProjDownloadPath[1];
            try { proj = decodeURIComponent(proj); } catch { return sendJson(res, 400, { ok: false, error: "invalid_project_name" }); }
            const rel = urlObj.searchParams.get("path") || "";
            const dl = workspace.openProjectFileDownload(proj, rel);
            setSecurityHeaders(res, false);
            res.writeHead(200, {
              "Content-Type": dl.mimeType,
              "Content-Length": dl.size,
              "Content-Disposition": dl.contentDisposition,
              "Cache-Control": "private, no-store",
            });
            dl.stream.on("error", () => {
              if (!res.destroyed) res.destroy();
            });
            res.on("close", () => dl.stream.destroy());
            dl.stream.pipe(res);
            return;
          }

          const wsProjArchivePath = /^\/api\/v1\/workspace\/projects\/([^/]+)\/archive\.zip$/.exec(pathname);
          if (wsProjArchivePath && method === "GET") {
            let proj = wsProjArchivePath[1];
            try { proj = decodeURIComponent(proj); } catch { return sendJson(res, 400, { ok: false, error: "invalid_project_name" }); }
            const subpath = urlObj.searchParams.get("subpath") || "";
            const arch = workspace.buildProjectArchiveZip(proj, subpath);
            setSecurityHeaders(res, false);
            res.writeHead(200, {
              "Content-Type": "application/zip",
              "Content-Length": arch.size,
              "Content-Disposition": arch.contentDisposition,
              "Cache-Control": "private, no-store",
            });
            const rs = fs.createReadStream(arch.zipPath);
            let cleaned = false;
            const clean = () => {
              if (cleaned) return;
              cleaned = true;
              arch.cleanup();
            };
            rs.on("close", clean);
            rs.on("error", () => {
              clean();
              if (!res.destroyed) res.destroy();
            });
            res.on("close", () => {
              rs.destroy();
              clean();
            });
            rs.pipe(res);
            return;
          }

          if (pathname === "/api/v1/workspace/sessions" && method === "GET") {
            return sendJson(res, 200, { ok: true, sessions: workspace.listSessions() });
          }

          if (pathname === "/api/v1/workspace/sessions" && method === "POST") {
            const body = await readJsonBody(req, 32 * 1024);
            const session = workspace.createSession({ title: body.title, project: body.project, model: body.model });
            audit.record({ actor: principal.actor, role: principal.role, action: "workspace.session_create", target: session.id, ip, status: 201, details: { project: session.project } });
            return sendJson(res, 201, { ok: true, session });
          }

          const wsStreamPath = /^\/api\/v1\/workspace\/sessions\/([^/]+)\/stream$/.exec(pathname);
          if (wsStreamPath && method === "GET") {
            let sid = wsStreamPath[1];
            try { sid = decodeURIComponent(sid); } catch { return sendJson(res, 400, { ok: false, error: "invalid_session_id" }); }
            setSecurityHeaders(res, false);
            await workspace.attachSessionStream(req, res, sid);
            return;
          }

          const wsAttPath = /^\/api\/v1\/workspace\/sessions\/([^/]+)\/attachments\/([^/]+)$/.exec(pathname);
          if (wsAttPath && method === "GET") {
            let sid = wsAttPath[1];
            let fname = wsAttPath[2];
            try {
              sid = decodeURIComponent(sid);
              fname = decodeURIComponent(fname);
            } catch {
              return sendJson(res, 400, { ok: false, error: "invalid_attachment_name" });
            }
            const { buf, mimeType } = workspace.readAttachmentImage(sid, fname);
            setSecurityHeaders(res, false);
            res.writeHead(200, {
              "Content-Type": mimeType,
              "Content-Length": buf.length,
              "Cache-Control": "private, no-store",
            });
            return res.end(buf);
          }

          const wsSessPath = /^\/api\/v1\/workspace\/sessions\/([^/]+)$/.exec(pathname);
          if (wsSessPath) {
            let sid = wsSessPath[1];
            try {
              sid = decodeURIComponent(sid);
            } catch {
              return sendJson(res, 400, { ok: false, error: "invalid_session_id" });
            }
            if (method === "GET") {
              const detail = workspace.getSessionDetail(sid);
              return sendJson(res, 200, { ok: true, ...detail });
            }
            if (method === "PATCH") {
              const body = await readJsonBody(req, 16 * 1024);
              const session = workspace.updateSession(sid, { title: body.title, model: body.model });
              return sendJson(res, 200, { ok: true, session });
            }
            if (method === "DELETE") {
              const removed = workspace.deleteSession(sid);
              audit.record({ actor: principal.actor, role: principal.role, action: "workspace.session_delete", target: removed.id, ip, status: 200 });
              return sendJson(res, 200, { ok: true, deleted: removed.id });
            }
          }

          if (pathname === "/api/v1/workspace/upload" && method === "POST") {
            const body = await readJsonBody(req, 30 * 1024 * 1024);
            const attachment = workspace.uploadAttachment({
              sessionId: body.sessionId,
              filename: body.filename,
              mimeType: body.mimeType,
              dataBase64: body.dataBase64,
            });
            return sendJson(res, 201, { ok: true, attachment });
          }

          if (pathname === "/api/v1/workspace/chat" && method === "POST") {
            const body = await readJsonBody(req, 1024 * 1024);
            setSecurityHeaders(res, false);
            await workspace.streamChat(req, res, body);
            return;
          }

          if (pathname === "/api/v1/workspace/abort" && method === "POST") {
            const body = await readJsonBody(req, 16 * 1024).catch((err) => {
              if (err?.statusCode === 413) throw err;
              return {};
            });
            const out = await workspace.abortChat(body.sessionId || "");
            return sendJson(res, 200, { ok: true, ...out });
          }
        }

        if (pathname === "/api/v1/audit/verify" && method === "GET") {
          return sendJson(res, 200, { ok: true, ...audit.verify() });
        }

        // Authenticated SSE stream of redacted data-version changes.
        if (pathname === "/api/v1/events/stream" && method === "GET") {
          const why = sse.canAccept(ip);
          if (why) return sendJson(res, 503, { ok: false, error: why }, { "Retry-After": "5" });
          setSecurityHeaders(res, false);
          res.writeHead(200, {
            "Content-Type": "text/event-stream; charset=utf-8",
            "Cache-Control": "no-store, no-transform",
            Connection: "keep-alive",
            "X-Accel-Buffering": "no",
          });
          sse.add(req, res, ip, { eventsVersion, quotasVersion, heartbeatMs: sseHeartbeatMs });
          return;
        }

        if (pathname === "/api/v1/summary" && method === "GET") {
          const filters = scopeFilters(principal, parseFilters(urlObj));
          return await serveRead(req, res, { name: "summary", parts: [filters], deps: "e", build: () => BUILD.summary(filters) });
        }

        if (pathname === "/api/v1/breakdown" && method === "GET") {
          const filters = scopeFilters(principal, parseFilters(urlObj));
          const by = urlObj.searchParams.get("by") || "account";
          // Account rows join live quota state -> also depends on quotas + time.
          return await serveRead(req, res, { name: "breakdown", parts: [filters, by], deps: "eqt", build: () => BUILD.breakdown(filters, by) });
        }

        if (pathname === "/api/v1/timeseries" && method === "GET") {
          const filters = scopeFilters(principal, parseFilters(urlObj));
          const bucket = urlObj.searchParams.get("bucket") || "day";
          const split = urlObj.searchParams.get("groupBy") === "provider" || urlObj.searchParams.get("splitProvider") === "1";
          return await serveRead(req, res, { name: "timeseries", parts: [filters, bucket, split], deps: "e", build: () => BUILD.timeseries(filters, bucket, split) });
        }

        if (pathname === "/api/v1/devices" && method === "GET") {
          requireUnscoped(principal); // lists every registered device
          const filters = parseFilters(urlObj);
          return await serveRead(req, res, { name: "devices", parts: [filters], deps: "e", build: () => BUILD.devices(filters) });
        }

        if (pathname === "/api/v1/quotas" && method === "GET") {
          requireUnscoped(principal);
          return await serveRead(req, res, { name: "quotas", parts: [], deps: "eqt", serverTime: true, build: () => BUILD.quotas() });
        }

        if (pathname === "/api/v1/quotas/refresh" && method === "POST") {
          if (!allowRate(ip, "quota-refresh", 20, 60 * 1000)) {
            return sendJson(res, 429, { ok: false, error: "rate_limited" });
          }
          // Malformed JSON is tolerated (button never fails), but oversized bodies are still 413.
          const body = await readJsonBody(req, 16 * 1024).catch((err) => {
            if (err?.statusCode === 413) throw err;
            return {};
          });
          const force = urlObj.searchParams.get("force") === "1" || body?.force === true;
          let result;
          try {
            result = await refreshAllQuotas({ force });
          } catch (err) {
            // Never fail the button: fall back to cached data with an explicit error.
            result = { refreshedAt: Date.now(), partial: true, sources: [], error: redactSecrets(err?.message || err, 160) };
          }
          audit.record({
            actor: principal.actor,
            role: principal.role,
            action: "quota.refresh",
            ip,
            status: 200,
            details: { force, partial: Boolean(result.partial), coalesced: Boolean(result.coalesced), debounced: Boolean(result.debounced), sources: (result.sources || []).map((x) => `${x.id}:${x.status}`) },
          });
          // Fresh quota view at the post-refresh version (also warms the GET /api/v1/quotas cache).
          const { value } = await cachedBody("quotas", [], "eqt", () => BUILD.quotas());
          setSecurityHeaders(res, false);
          res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
          return res.end(`{"ok":true,${J(result).slice(1, -1)},${value.slice('{"ok":true,'.length, -1)},"serverTime":${Date.now()}}`);
        }

        if (pathname === "/api/v1/onboarding" && method === "GET") {
          const reqHost = String(req.headers.host || "");
          const publicBase =
            configuredPublicUrl ||
            `http://${SAFE_HOST_RE.test(reqHost) ? reqHost : "127.0.0.1:18790"}`;
          return sendJson(res, 200, {
            ok: true,
            publicBase,
            installCommand: `curl -fsSL ${publicBase}/install.sh | bash -s -- --url ${publicBase} --token <YOUR_INGEST_TOKEN> --device "$(hostname -s)"`,
            installCommandWindows: `$env:USAGE_HUB_TOKEN='<YOUR_INGEST_TOKEN>'; irm ${publicBase}/install.ps1 -OutFile $env:TEMP\\cusage-install.ps1; powershell -ExecutionPolicy Bypass -File $env:TEMP\\cusage-install.ps1 -Url ${publicBase}`,
            tokenHint: summaryDir ? "restricted" : `${ingestToken.slice(0, 6)}...${ingestToken.slice(-4)}`,
          });
        }

        if (pathname === "/api/v1/events" && method === "GET") {
          const filters = scopeFilters(principal, parseFilters(urlObj, "today"));
          const rawCursor = urlObj.searchParams.get("cursor") || "";
          const cursor = rawCursor ? decodeEventCursor(rawCursor) : null;
          const limit = urlObj.searchParams.get("limit");
          return await serveRead(req, res, {
            name: "events",
            parts: [filters, limit || "", rawCursor],
            deps: "e",
            build: () => BUILD.events(filters, { limit, cursor, rawCursor }),
          });
        }

        if ((pathname === "/api/v1/export.json" || pathname === "/api/v1/export.csv") && method === "GET") {
          const filters = scopeFilters(principal, parseFilters(urlObj));
          const csv = pathname.endsWith(".csv");
          const sp = urlObj.searchParams;
          const rawLimit = sp.get("limit");
          const defaultLimit = csv ? 20000 : 10000;
          const limit = rawLimit != null ? Number(rawLimit) : defaultLimit;
          res.once("finish", () => auditExport(principal, ip, csv ? "export.csv" : "export.json", res.statusCode, filters, limit));

          // Incremental offline cache sync mode (client pulls in (ingested_at, event_key) order).
          if (!csv && sp.get("order") === "ingested") {
            const rows = store
              .exportEvents(filters, limit, {
                incremental: true,
                since: sp.get("since") || 0,
                afterKey: sp.get("after_key") || "",
              })
              .map(redactExportRow);
            return sendJson(
              res,
              200,
              { ok: true, count: rows.length, incremental: true, serverTime: Date.now(), rows },
              { "Content-Disposition": 'attachment; filename="usage-hub-export.json"' },
            );
          }

          const wantStream = sp.get("stream") === "1";
          const counts = store.countExportEvents(filters);
          // Stream unbounded exports when explicitly requested (?stream=1) or when an uncapped
          // export exceeds the single-shot cap (50k rows); otherwise serve through the versioned
          // read-pool + strong ETag path so conditional GETs get 304 and never block the event loop.
          if (wantStream || (rawLimit == null && counts.totalCount > 50000)) {
            setSecurityHeaders(res, false);
            res.writeHead(200, {
              "Content-Type": csv ? "text/csv; charset=utf-8" : "application/json; charset=utf-8",
              "Content-Disposition": `attachment; filename="usage-hub-export.${csv ? "csv" : "json"}"`,
              "Cache-Control": "no-store",
              "X-Total-Count": String(counts.totalCount),
              "X-Archived-Count": String(counts.archivedCount),
              "X-Truncated": "false",
            });
            await streamExport(res, store.iterateExportEvents(filters, { batchSize: 1000 }), {
              csv,
              archivedCount: counts.archivedCount,
              totalCount: counts.totalCount,
            });
            return;
          }
          const effectiveLimit = rawLimit != null ? limit : Math.max(defaultLimit, Math.min(50000, counts.totalCount || defaultLimit));
          const truncated = rawLimit != null && counts.totalCount > Math.min(50000, Math.max(1, Math.floor(Number.isFinite(limit) && limit > 0 ? limit : defaultLimit)));
          return await serveRead(req, res, {
            name: csv ? "export.csv" : "export.json",
            parts: [filters, effectiveLimit],
            deps: "e",
            strong: true,
            ...(csv ? { contentType: "text/csv; charset=utf-8" } : {}),
            build: () => (csv ? BUILD.exportCsv(filters, effectiveLimit) : BUILD.exportJson(filters, effectiveLimit)),
            extraHeaders: {
              "Content-Disposition": `attachment; filename="usage-hub-export.${csv ? "csv" : "json"}"`,
              "X-Total-Count": String(counts.totalCount),
              "X-Archived-Count": String(counts.archivedCount),
              "X-Truncated": String(Boolean(truncated)),
            },
          });
        }
      }

      const allowed = allowedMethods(routeTemplate(pathname));
      if (allowed && !allowed.split(", ").includes(method)) {
        return sendJson(res, 405, { ok: false, error: "method_not_allowed" }, { Allow: allowed });
      }
      return sendJson(res, 404, { ok: false, error: "not_found" });
    } catch (err) {
      // SQLite lock contention beyond busy_timeout is transient: tell the client to retry.
      const busy = /SQLITE_BUSY|SQLITE_LOCKED|database is locked/i.test(String(err?.message || "")) || err?.errcode === 5 || err?.errcode === 6;
      const status = busy ? 503 : Number(err?.statusCode) || 500;
      if (status === 500) errorCount += 1;
      if (busy) busyCount += 1;
      if (status === 403 && err?.principal) {
        let route = "unmatched";
        try {
          route = routeTemplate(new URL(String(req.url || "/"), "http://localhost").pathname);
        } catch {}
        const p = err.principal;
        if (auditOnce.hit(`403:${p.actor}:${route}:${err.message}`)) {
          audit.record({ actor: p.actor, role: p.role, action: "auth.forbidden", target: route, ip: clientIp(req), status: 403, details: { code: err.message } });
        }
      }
      if (res.headersSent) {
        res.destroy();
        return;
      }
      // 4xx body errors close the connection so an unread oversized body cannot be
      // misparsed as the next pipelined request. Never echo stacks or secrets.
      if (status === 413 || status === 400) {
        try {
          req.resume();
          res.socket?.setNoDelay?.(true);
        } catch {}
      }
      const errCode = status === 500 ? "internal_error" : busy ? "database_busy" : redactSecrets(err?.code || err?.message || "request_error", 160);
      const errBody = { ok: false, error: errCode };
      if (status !== 500 && !busy && err?.userMessage) errBody.message = redactSecrets(err.userMessage, 240);
      return sendJson(
        res,
        status,
        errBody,
        status === 413 || status === 400 ? { Connection: "close" } : status === 503 ? { "Retry-After": String(err?.retryAfter || 1) } : {},
      );
    }
  }
  let errorCount = 0;
  let busyCount = 0;
  server.on("clientError", (err, socket) => {
    if (!socket.writable || err?.code === "ECONNRESET") return socket.destroy();
    const code = err?.code === "HPE_HEADER_OVERFLOW" ? 431 : err?.code === "ERR_HTTP_REQUEST_TIMEOUT" ? 408 : 400;
    const reason = code === 431 ? "Request Header Fields Too Large" : code === 408 ? "Request Timeout" : "Bad Request";
    socket.end(`HTTP/1.1 ${code} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  });

  const g = (name, help, value, unit) => ({ name, type: "gauge", help, unit, samples: [{ value }] });
  const c = (name, help, samples) => ({ name, type: "counter", help, samples: Array.isArray(samples) ? samples : [{ value: samples }] });

  function metricsText() {
    const mem = process.memoryUsage();
    const cache = responseCache.stats();
    const pool = readPool.stats();
    const ss = sse.stats();
    const files = dbFiles();
    const loop = loopMonitor.recent();
    const tok = tokens.list();
    const tokCount = (st) => tok.filter((t) => t.status === st).length;
    const aud = audit.stats();
    const families = [
      ...httpMetrics.families(),
      g("usagehub_http_inflight_requests", "Requests currently being served (SSE streams included).", inflightRequests),
      c("usagehub_http_not_modified", "Conditional reads answered 304 without touching SQLite.", notModifiedCount),
      c("usagehub_http_internal_errors", "Responses that ended in 500 internal_error.", errorCount),
      c("usagehub_db_busy_errors", "Requests answered 503 database_busy.", busyCount),
      c("usagehub_cache_hits", "Read-cache hits.", cache.hits),
      c("usagehub_cache_misses", "Read-cache misses (a plan ran on the worker pool).", cache.misses),
      c("usagehub_cache_coalesced", "Reads that joined an in-flight identical computation (singleflight).", cache.coalesced),
      c("usagehub_cache_evictions", "LRU evictions.", cache.evictions),
      g("usagehub_cache_entries", "Entries in the read cache.", cache.entries),
      g("usagehub_cache_bytes", "Estimated bytes held by the read cache.", cache.bytes, "bytes"),
      g("usagehub_read_pool_size", "Configured read workers (0 = inline).", pool.size),
      g("usagehub_read_pool_workers", "Live read worker threads.", pool.workers),
      g("usagehub_read_pool_busy", "Read workers running a plan.", pool.busy),
      g("usagehub_read_pool_queued", "Plans waiting for a worker.", pool.queued),
      c("usagehub_read_pool_tasks", "Read plans by outcome.", [
        { labels: { outcome: "completed" }, value: pool.completed },
        { labels: { outcome: "failed" }, value: pool.failed },
        { labels: { outcome: "rejected" }, value: pool.rejected },
        { labels: { outcome: "timeout" }, value: pool.timeouts },
      ]),
      c("usagehub_read_pool_crashes", "Read workers that died while busy.", pool.crashes),
      c("usagehub_read_pool_restarts", "Read worker respawns.", pool.restarts),
      g("usagehub_sse_clients", "Open SSE streams.", ss.clients),
      c("usagehub_sse_connections", "SSE stream lifecycle events.", ["opened", "closed", "rejected", "dropped"].map((k) => ({ labels: { event: k }, value: ss[k] }))),
      g("usagehub_sqlite_db_bytes", "SQLite main database file size.", files.dbBytes, "bytes"),
      g("usagehub_sqlite_wal_bytes", "SQLite write-ahead log size.", files.walBytes, "bytes"),
      { name: "usagehub_data_version", type: "gauge", help: "Monotonic data versions (cache keys / ETags).", samples: [{ labels: { kind: "events" }, value: eventsVersion }, { labels: { kind: "quotas" }, value: quotasVersion }] },
      c("usagehub_auth_failures", "Rejected credentials by reason (missing credentials included).", Object.entries(authFailures).map(([reason, value]) => ({ labels: { reason }, value }))),
      { name: "usagehub_api_tokens", type: "gauge", help: "API tokens by status.", samples: ["active", "expired", "revoked"].map((st) => ({ labels: { status: st }, value: tokCount(st) })) },
      c("usagehub_audit_events_written", "Audit rows appended.", aud.written),
      c("usagehub_audit_events_failed", "Audit rows that could not be written.", aud.failed),
      {
        name: "usagehub_event_loop_lag_seconds",
        type: "gauge",
        unit: "seconds",
        help: "Event-loop lag percentiles over the recent window (monitorEventLoopDelay minus resolution).",
        samples: loop ? [["p50", loop.p50Ms], ["p90", loop.p90Ms], ["p99", loop.p99Ms], ["max", loop.maxMs]].map(([q, v]) => ({ labels: { stat: q }, value: v / 1000 })) : [],
      },
      g("process_resident_memory_bytes", "Resident set size.", mem.rss, "bytes"),
      g("nodejs_heap_used_bytes", "V8 heap used.", mem.heapUsed, "bytes"),
      g("nodejs_heap_total_bytes", "V8 heap total.", mem.heapTotal, "bytes"),
      g("nodejs_external_memory_bytes", "Memory held outside the V8 heap.", mem.external, "bytes"),
      g("process_start_time_seconds", "Process start time (unix seconds).", Math.floor(startedAt / 1000), "seconds"),
    ];
    return renderOpenMetrics(families);
  }

  function diagnostics() {
    const mem = process.memoryUsage();
    const pool = readPool.stats();
    return {
      ok: true,
      ts: Date.now(),
      uptimeS: Math.round((Date.now() - startedAt) / 1000),
      node: process.version,
      eventLoop: { resolutionMs: loopMonitor.resolutionMs, current: loopMonitor.current(), previous: loopMonitor.previous() },
      memory: { rss: mem.rss, heapUsed: mem.heapUsed, heapTotal: mem.heapTotal, external: mem.external, arrayBuffers: mem.arrayBuffers },
      readPool: { ...pool, health: poolHealth(pool) },
      cache: responseCache.stats(),
      sse: sse.stats(),
      db: dbFiles(),
      versions: { eventsVersion, quotasVersion },
      http: { inflight: inflightRequests, notModified: notModifiedCount, internalErrors: errorCount, busyErrors: busyCount },
      audit: { written: audit.stats().written, failed: audit.stats().failed },
      tokens: tokens.size,
    };
  }

  function shutdown() {
    workspace.shutdown();
    loopMonitor.stop();
    if (scanTimer) clearInterval(scanTimer);
    clearInterval(rateSweepTimer);
    if (sseTimer) clearTimeout(sseTimer);
    sse.close();
    readPool.terminateNow();
    try {
      store.close();
    } catch {}
  }

  /** Graceful stop: refuse new connections, drop idle keep-alives, force-close after graceMs. */
  function close(graceMs = 5000) {
    // SSE streams are long-lived by design: end them first so they cannot hold the drain open.
    workspace.shutdown();
    sse.close();
    return new Promise((resolve) => {
      const force = setTimeout(() => server.closeAllConnections?.(), graceMs);
      force.unref();
      server.close(async () => {
        clearTimeout(force);
        await readPool.close(Math.min(graceMs, 2000));
        shutdown();
        resolve();
      });
      server.closeIdleConnections?.();
    });
  }

  function stats() {
    return {
      trustProxy: trustProxy.mode,
      cookieSecure,
      rateKeys: rateBuckets.size,
      internalErrors: errorCount,
      busyErrors: busyCount,
      refreshInFlight: Boolean(refreshInFlight),
      versions: { eventsVersion, quotasVersion },
      notModified: notModifiedCount,
      cache: responseCache.stats(),
      readPool: readPool.stats(),
      sse: sse.stats(),
      tokens: tokens.size,
      audit: audit.stats(),
      authFailures: { ...authFailures },
      eventLoop: loopMonitor.recent(),
      http: { inflight: inflightRequests, series: httpMetrics.series },
    };
  }

  return { server, store, workspace, runFleetSync, shutdown, close, stats, readPool, sse, responseCache, tokens, audit, metricsText, diagnostics, loopMonitor };
}

// Strip sensitive management/control/session variables from standalone process.env once
// createUsageHubServer() has latched them into private closure state (P0-1 defense-in-depth).
export const STANDALONE_SCRUB_ENV_KEYS = Object.freeze([
  "INGEST_TOKEN",
  "INGEST_TOKEN_ROLE",
  "WORKSPACE_TOKEN",
  "DASHBOARD_TOKEN",
  "SESSION_SECRET",
  "QUOTA_REFRESH_SECRET",
  "AUDIT_HMAC_KEY",
  "DB_PATH",
  "FLEET_SUMMARY_DIR",
  "FLEET_INSTANCES_DIR",
  "FLEET_STATE_DIR",
  "FLEET_EXPECTED_NODES",
  "SINGLE_NODE_MODE",
  "SINGLE_NODE_ACCOUNT_ID",
  "SINGLE_NODE_ACCOUNT_LABEL",
  "LOCAL_CLAUDE_PROJECTS_DIR",
  "PUBLIC_URL",
  "ORCA_IDE_BIN",
  "ORCA_SESSION_LOCK_FILE",
  "ORCA_SINGLE_CONF",
  "TRUST_PROXY",
  "COOKIE_SECURE",
]);

export function scrubStandaloneProcessEnv(targetEnv = process.env) {
  if (!targetEnv || typeof targetEnv !== "object") return;
  for (const key of STANDALONE_SCRUB_ENV_KEYS) {
    delete targetEnv[key];
  }
  for (const key of Object.keys(targetEnv)) {
    if (key.startsWith("USAGE_HUB_")) {
      delete targetEnv[key];
    }
  }
}

// Start directly when executed as main entry
const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const host = process.env.HOST || "0.0.0.0";
  const port = Number(process.env.PORT || 18790);
  const shutdownGraceMs = Number(process.env.SHUTDOWN_GRACE_MS || 5000);
  const { server, close } = createUsageHubServer();
  scrubStandaloneProcessEnv(process.env);
  server.listen(port, host, () => {
    console.log(`[usage-hub] listening on http://${host}:${server.address().port}`);
  });
  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    close(shutdownGraceMs).then(() => process.exit(0));
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}
