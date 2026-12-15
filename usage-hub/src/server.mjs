import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { openUsageDb } from "./db.mjs";
import { collectFleetQuotas, collectUsFleet } from "./fleet-collector.mjs";
import { sanitizeIngestedEvent } from "./parser.mjs";
import { normalizeProvider, USD_TO_CNY_DEFAULT } from "./pricing.mjs";
import { callRefreshSource, redactSecrets, resolveRefreshSources, sanitizeQuotaRecord } from "./quotas.mjs";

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

function parseCookies(req) {
  const out = {};
  const header = req.headers.cookie || "";
  for (const seg of header.split(";")) {
    const idx = seg.indexOf("=");
    if (idx <= 0) continue;
    const k = seg.slice(0, idx).trim();
    const v = seg.slice(idx + 1).trim();
    out[k] = decodeURIComponent(v);
  }
  return out;
}

function extractBearer(req) {
  const auth = String(req.headers.authorization || "");
  if (auth.toLowerCase().startsWith("bearer ")) return auth.slice(7).trim();
  const alt = req.headers["x-usage-token"];
  return alt ? String(alt).trim() : "";
}

function readJsonBody(req, maxBytes = 4 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        const err = new Error("Payload too large");
        err.statusCode = 413;
        reject(err);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        const err = new Error("Invalid JSON body");
        err.statusCode = 400;
        reject(err);
      }
    });
    req.on("error", reject);
  });
}

function csvCell(v) {
  const s = String(v ?? "");
  if (s.includes(",") || s.includes('"') || s.includes("\n")) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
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
  const dashboardToken = String(opts.dashboardToken ?? process.env.DASHBOARD_TOKEN ?? ingestToken).trim();
  const sessionSecret =
    String(opts.sessionSecret ?? process.env.SESSION_SECRET ?? "").trim() ||
    crypto.createHash("sha256").update(`session:${dashboardToken}:${ingestToken}`).digest("hex");
  const fleetInstancesDir = opts.fleetInstancesDir ?? process.env.FLEET_INSTANCES_DIR ?? "";
  const fleetStateDir = opts.fleetStateDir ?? process.env.FLEET_STATE_DIR ?? "";
  const scanIntervalMs = Number(opts.scanIntervalMs ?? process.env.FLEET_SCAN_INTERVAL_MS ?? 60000);
  // US fleet nodes that are always listed (placeholders until their first quota report).
  const rawExpected = String(opts.fleetExpectedNodes ?? process.env.FLEET_EXPECTED_NODES ?? (fleetInstancesDir ? "5" : "0")).trim();
  const expectedFleetNodes = /^\d+$/.test(rawExpected)
    ? Array.from({ length: Math.min(64, Number(rawExpected)) }, (_, i) => `claude-${i + 1}`)
    : rawExpected.split(",").map((x) => x.trim()).filter((x) => /^claude-[A-Za-z0-9_-]+$/.test(x));
  const refreshEnv = opts.refreshEnv ?? process.env;
  const refreshSources = resolveRefreshSources(refreshEnv);
  const refreshSecret = String(opts.quotaRefreshSecret ?? refreshEnv.QUOTA_REFRESH_SECRET ?? "").trim();
  const refreshTimeoutMs = Number(opts.quotaRefreshTimeoutMs ?? refreshEnv.QUOTA_REFRESH_TIMEOUT_MS ?? 12000);
  const refreshMinIntervalMs = Number(opts.quotaRefreshMinIntervalMs ?? refreshEnv.QUOTA_REFRESH_MIN_INTERVAL_MS ?? 5000);

  if (!ingestToken || ingestToken.length < 16) {
    throw new Error("INGEST_TOKEN env var is required (at least 16 chars)");
  }

  const store = openUsageDb(dbPath);

  // Simple sliding-window rate limiter per IP + bucket
  const rateBuckets = new Map();
  function allowRate(ip, bucket, limit, windowMs) {
    const key = `${bucket}:${ip}`;
    const now = Date.now();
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
    return String(req.socket?.remoteAddress || "unknown");
  }

  function isIngestAuthed(req) {
    const tok = extractBearer(req);
    return safeEqual(tok, ingestToken) || safeEqual(tok, dashboardToken);
  }

  function isDashboardAuthed(req) {
    const tok = extractBearer(req);
    if (tok && (safeEqual(tok, dashboardToken) || safeEqual(tok, ingestToken))) return true;
    const cookies = parseCookies(req);
    return verifySession(sessionSecret, cookies.cuh_session);
  }

  function setSecurityHeaders(res, isHtml = false) {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Referrer-Policy", "no-referrer");
    if (isHtml) {
      res.setHeader(
        "Content-Security-Policy",
        "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline' https://cdn.jsdelivr.net https://fonts.googleapis.com; font-src 'self' https://cdn.jsdelivr.net https://fonts.gstatic.com data:; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'",
      );
    }
  }

  function sendJson(res, status, data, extraHeaders = {}) {
    setSecurityHeaders(res, false);
    const body = JSON.stringify(data);
    res.writeHead(status, {
      "Content-Type": "application/json; charset=utf-8",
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
    if (!fleetInstancesDir) return { skipped: true };
    try {
      lastFleetReport = {
        ...collectUsFleet(store, {
          instancesDir: fleetInstancesDir,
          stateDir: fleetStateDir,
          fullRescan,
        }),
        ran_at: Date.now(),
      };
      return lastFleetReport;
    } catch (err) {
      lastFleetReport = { error: redactSecrets(err?.message || err, 200), ran_at: Date.now() };
      return lastFleetReport;
    }
  }

  function rescanFleetQuotas() {
    if (!fleetInstancesDir && !fleetStateDir) return { skipped: true };
    try {
      return collectFleetQuotas(store, { instancesDir: fleetInstancesDir, stateDir: fleetStateDir });
    } catch (err) {
      return { error: redactSecrets(err?.message || err, 200) };
    }
  }

  function dashboardQuotaFields() {
    const p = quotaPayload();
    return { fleetQuotas: p.fleetQuotas, allQuotas: p.accounts, quotaSummary: p.summary };
  }

  function quotaPayload() {
    const all = store.getAllQuotas({ expectedFleetNodes });
    return {
      accounts: all.accounts,
      allQuotas: all.accounts,
      summary: { ...all.summary, last_bridge_refresh: lastRefresh ? lastRefresh.refreshedAt : 0 },
      fleetQuotas: store.getFleetQuotas(),
    };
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
      const sources = await Promise.all(
        refreshSources.map((src) => callRefreshSource(src, { timeoutMs: refreshTimeoutMs, secret: refreshSecret, force })),
      );
      if (!refreshSources.some((x) => x.kind === "fleet")) {
        sources.unshift({ id: "fleet", kind: "fleet", transport: "", target: "", ok: false, status: "not_configured", accounts: null, error: "", ms: 0 });
      }
      if (!refreshSources.some((x) => x.kind === "local")) {
        sources.push({ id: "local", kind: "local", transport: "", target: "", ok: false, status: "not_configured", accounts: null, error: "", ms: 0 });
      }
      const rescan = fleetInstancesDir ? runFleetSync(false) : rescanFleetQuotas();
      const refreshedAt = Date.now();
      const partial = sources.some((x) => !x.ok);
      const result = { refreshedAt, partial, sources, rescan: rescan && rescan.error ? { error: redactSecrets(rescan.error, 200) } : { ok: true } };
      lastRefresh = { finishedAt: Date.now(), refreshedAt, result };
      return result;
    })();
    try {
      return await refreshInFlight;
    } finally {
      refreshInFlight = null;
    }
  }

  // Initial host fleet scan + periodic timer
  runFleetSync(false);
  let scanTimer = null;
  if (fleetInstancesDir && scanIntervalMs > 0) {
    scanTimer = setInterval(() => runFleetSync(false), scanIntervalMs);
    scanTimer.unref();
  }

  const server = http.createServer(async (req, res) => {
    try {
      const urlObj = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
      const pathname = urlObj.pathname;
      const method = (req.method || "GET").toUpperCase();
      const ip = clientIp(req);

      if ((pathname === "/healthz" || pathname === "/health") && method === "GET") {
        return sendJson(res, 200, { ok: true, ts: Date.now() });
      }

      if (pathname === "/favicon.ico" && method === "GET") {
        setSecurityHeaders(res, false);
        res.writeHead(204, { "Cache-Control": "public, max-age=86400" });
        return res.end();
      }

      // Serve Web UI (HTML shell handles auth cleanly via /api/auth/status + login gate)
      if ((pathname === "/" || pathname === "/index.html") && method === "GET") {
        setSecurityHeaders(res, true);
        const html = fs.readFileSync(UI_HTML_PATH, "utf8");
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

      // Authenticated plugin file download for 1-line remote device setup
      if (pathname.startsWith("/plugin/") && method === "GET") {
        if (!isIngestAuthed(req)) {
          return sendJson(res, 401, { ok: false, error: "unauthorized" });
        }
        const fname = pathname.slice("/plugin/".length);
        const target = PLUGIN_FILES[fname];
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
        return sendJson(res, 200, { ok: true, authenticated: isDashboardAuthed(req) });
      }

      if (pathname === "/api/auth/login" && method === "POST") {
        if (!allowRate(ip, "login", 15, 5 * 60 * 1000)) {
          return sendJson(res, 429, { ok: false, error: "too_many_attempts" });
        }
        const body = await readJsonBody(req, 16 * 1024);
        const supplied = String(body.token || "").trim();
        if (!safeEqual(supplied, dashboardToken) && !safeEqual(supplied, ingestToken)) {
          return sendJson(res, 401, { ok: false, error: "invalid_token" });
        }
        const maxAge = 30 * 86400;
        const expSec = Math.floor(Date.now() / 1000) + maxAge;
        const cookieVal = signSession(sessionSecret, expSec);
        return sendJson(
          res,
          200,
          { ok: true, authenticated: true },
          {
            "Set-Cookie": `cuh_session=${encodeURIComponent(cookieVal)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAge}`,
          },
        );
      }

      if (pathname === "/api/auth/logout" && method === "POST") {
        return sendJson(
          res,
          200,
          { ok: true },
          { "Set-Cookie": "cuh_session=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0" },
        );
      }

      // Ingest endpoint for plugins across Mac / Linux / Windows / remote servers
      if (pathname === "/api/v1/ingest" && method === "POST") {
        if (!isIngestAuthed(req)) {
          return sendJson(res, 401, { ok: false, error: "unauthorized" });
        }
        if (!allowRate(ip, "ingest", 180, 60 * 1000)) {
          return sendJson(res, 429, { ok: false, error: "rate_limited" });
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
        const { accepted } = store.ingestBatch(sanitized, deviceMeta);
        return sendJson(res, 200, { ok: true, accepted, skipped, server_time: Date.now() });
      }

      // Sanitized account quota snapshots from `cusage quotas --sync` / quota-bridge / host collectors
      if (pathname === "/api/v1/quotas/ingest" && method === "POST") {
        if (!isIngestAuthed(req)) {
          return sendJson(res, 401, { ok: false, error: "unauthorized" });
        }
        if (!allowRate(ip, "quota-ingest", 120, 60 * 1000)) {
          return sendJson(res, 429, { ok: false, error: "rate_limited" });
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
        const snapshot = body.snapshot === true && deviceId;
        const sourceKey = clean[0]?.source || String(defaults.source).toLowerCase();
        const { accepted, removed } = store.upsertAccountQuotas(clean, snapshot ? { snapshotDeviceId: deviceId, snapshotSource: sourceKey } : {});
        return sendJson(res, 200, { ok: true, accepted, skipped, removed, server_time: Date.now() });
      }

      // Alias /api/dashboard -> same authenticated dashboard payload as /api/v1/dashboard
      if (pathname === "/api/dashboard" && method === "GET") {
        if (!isDashboardAuthed(req)) {
          return sendJson(res, 401, { ok: false, error: "unauthorized" });
        }
        const filters = parseFilters(urlObj, "today");
        const bucket = urlObj.searchParams.get("bucket") || (filters.range === "all" || filters.range === "90d" ? "week" : "day");
        return sendJson(res, 200, {
          ok: true,
          filtersApplied: filters,
          usdToCny: USD_TO_CNY_DEFAULT,
          summary: store.getSummary(filters),
          timeseries: store.getTimeseries(filters, bucket),
          timeseriesByProvider: store.getTimeseriesByProvider(filters, bucket),
          byProvider: store.getProvidersSummary(filters),
          byClient: store.getBreakdown(filters, "client"),
          byAccount: store.getBreakdown(filters, "account"),
          byDevice: store.getBreakdown(filters, "device"),
          byProject: store.getBreakdown(filters, "project"),
          byModel: store.getBreakdown(filters, "model"),
          byDay: store.getBreakdown(filters, "day"),
          filterOptions: store.getFilterOptions(),
          quotas: store.getFleetQuotas(),
          ...dashboardQuotaFields(),
          lastFleetSync: lastFleetReport,
          serverTime: Date.now(),
        });
      }

      // Alias /api/providers -> same authenticated multi-provider summary as /api/v1/providers
      if ((pathname === "/api/providers" || pathname === "/api/v1/providers") && method === "GET") {
        if (!isDashboardAuthed(req)) {
          return sendJson(res, 401, { ok: false, error: "unauthorized" });
        }
        const filters = parseFilters(urlObj);
        return sendJson(res, 200, {
          ok: true,
          filtersApplied: filters,
          usdToCny: USD_TO_CNY_DEFAULT,
          summary: store.getSummary(filters),
          providers: store.getProvidersSummary(filters),
          serverTime: Date.now(),
        });
      }

      // All remaining /api/v1/* routes require authenticated Dashboard or Bearer token
      if (pathname.startsWith("/api/v1/")) {
        if (!isDashboardAuthed(req)) {
          return sendJson(res, 401, { ok: false, error: "unauthorized" });
        }

        if ((pathname === "/api/v1/sync-fleet" || pathname === "/api/v1/rescan") && method === "POST") {
          const body = await readJsonBody(req, 16 * 1024);
          const rep = runFleetSync(Boolean(body.full));
          return sendJson(res, 200, { ok: true, report: rep });
        }

        if (pathname === "/api/v1/dashboard" && method === "GET") {
          const filters = parseFilters(urlObj, "today");
          const bucket = urlObj.searchParams.get("bucket") || (filters.range === "all" || filters.range === "90d" ? "week" : "day");
          return sendJson(res, 200, {
            ok: true,
            filtersApplied: filters,
            usdToCny: USD_TO_CNY_DEFAULT,
            summary: store.getSummary(filters),
            timeseries: store.getTimeseries(filters, bucket),
            timeseriesByProvider: store.getTimeseriesByProvider(filters, bucket),
            byProvider: store.getProvidersSummary(filters),
            byClient: store.getBreakdown(filters, "client"),
            byAccount: store.getBreakdown(filters, "account"),
            byDevice: store.getBreakdown(filters, "device"),
            byProject: store.getBreakdown(filters, "project"),
            byModel: store.getBreakdown(filters, "model"),
            byDay: store.getBreakdown(filters, "day"),
            filterOptions: store.getFilterOptions(),
            quotas: store.getFleetQuotas(),
            ...dashboardQuotaFields(),
            lastFleetSync: lastFleetReport,
            serverTime: Date.now(),
          });
        }

        if (pathname === "/api/v1/summary" && method === "GET") {
          const filters = parseFilters(urlObj);
          return sendJson(res, 200, {
            ok: true,
            filtersApplied: filters,
            usdToCny: USD_TO_CNY_DEFAULT,
            summary: store.getSummary(filters),
          });
        }

        if (pathname === "/api/v1/breakdown" && method === "GET") {
          const filters = parseFilters(urlObj);
          const by = urlObj.searchParams.get("by") || "account";
          return sendJson(res, 200, {
            ok: true,
            by,
            filtersApplied: filters,
            usdToCny: USD_TO_CNY_DEFAULT,
            summary: store.getSummary(filters),
            rows: store.getBreakdown(filters, by),
          });
        }

        if (pathname === "/api/v1/timeseries" && method === "GET") {
          const filters = parseFilters(urlObj);
          const bucket = urlObj.searchParams.get("bucket") || "day";
          const splitProvider =
            urlObj.searchParams.get("groupBy") === "provider" ||
            urlObj.searchParams.get("splitProvider") === "1";
          const payload = {
            ok: true,
            bucket,
            filtersApplied: filters,
            usdToCny: USD_TO_CNY_DEFAULT,
            rows: store.getTimeseries(filters, bucket),
          };
          if (splitProvider) {
            payload.byProvider = store.getTimeseriesByProvider(filters, bucket);
          }
          return sendJson(res, 200, payload);
        }

        if (pathname === "/api/v1/devices" && method === "GET") {
          const filters = parseFilters(urlObj);
          return sendJson(res, 200, {
            ok: true,
            filtersApplied: filters,
            devices: store.getBreakdown(filters, "device"),
            registered: store.getFilterOptions().registeredDevices,
          });
        }

        if (pathname === "/api/v1/quotas" && method === "GET") {
          const p = quotaPayload();
          return sendJson(res, 200, { ok: true, quotas: p.fleetQuotas, ...p, serverTime: Date.now() });
        }

        if (pathname === "/api/v1/quotas/refresh" && method === "POST") {
          if (!allowRate(ip, "quota-refresh", 20, 60 * 1000)) {
            return sendJson(res, 429, { ok: false, error: "rate_limited" });
          }
          const body = await readJsonBody(req, 16 * 1024).catch(() => ({}));
          const force = urlObj.searchParams.get("force") === "1" || body?.force === true;
          let result;
          try {
            result = await refreshAllQuotas({ force });
          } catch (err) {
            // Never fail the button: fall back to cached data with an explicit error.
            result = { refreshedAt: Date.now(), partial: true, sources: [], error: redactSecrets(err?.message || err, 160) };
          }
          const p = quotaPayload();
          return sendJson(res, 200, { ok: true, ...result, ...p, quotas: p.fleetQuotas, serverTime: Date.now() });
        }

        if (pathname === "/api/v1/onboarding" && method === "GET") {
          const publicBase = String(process.env.PUBLIC_URL || "").trim() || `http://${req.headers.host || "127.0.0.1:18790"}`;
          return sendJson(res, 200, {
            ok: true,
            publicBase,
            installCommand: `curl -fsSL ${publicBase}/install.sh | bash -s -- --url ${publicBase} --token <YOUR_INGEST_TOKEN> --device "$(hostname -s)"`,
            tokenHint: `${ingestToken.slice(0, 6)}...${ingestToken.slice(-4)}`,
          });
        }

        if (pathname === "/api/v1/export.json" && method === "GET") {
          const filters = parseFilters(urlObj);
          const rows = store.exportEvents(filters, Number(urlObj.searchParams.get("limit") || 10000));
          return sendJson(res, 200, { ok: true, count: rows.length, rows }, {
            "Content-Disposition": 'attachment; filename="usage-hub-export.json"',
          });
        }

        if (pathname === "/api/v1/export.csv" && method === "GET") {
          const filters = parseFilters(urlObj);
          const rows = store.exportEvents(filters, Number(urlObj.searchParams.get("limit") || 20000));
          const cols = [
            "day_cst", "ts", "account_id", "device_name", "source_type", "client", "project",
            "canonical_model", "raw_model", "provider",
            "input_tokens", "output_tokens", "cache_read_tokens",
            "cache_create_5m_tokens", "cache_create_1h_tokens", "thinking_tokens",
            "total_tokens", "cost_usd", "request_id", "session_id",
          ];
          const lines = [cols.join(",")];
          for (const r of rows) {
            lines.push(cols.map((c) => csvCell(r[c])).join(","));
          }
          setSecurityHeaders(res, false);
          res.writeHead(200, {
            "Content-Type": "text/csv; charset=utf-8",
            "Content-Disposition": 'attachment; filename="usage-hub-export.csv"',
            "Cache-Control": "no-store",
          });
          return res.end(lines.join("\n") + "\n");
        }
      }

      return sendJson(res, 404, { ok: false, error: "not_found" });
    } catch (err) {
      const status = Number(err?.statusCode) || 500;
      return sendJson(res, status, { ok: false, error: status === 500 ? "internal_error" : redactSecrets(err?.message || "request_error", 160) });
    }
  });

  function shutdown() {
    if (scanTimer) clearInterval(scanTimer);
    try {
      store.close();
    } catch {}
  }

  return { server, store, runFleetSync, shutdown };
}

// Start directly when executed as main entry
const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const host = process.env.HOST || "0.0.0.0";
  const port = Number(process.env.PORT || 18790);
  const { server, shutdown } = createUsageHubServer();
  server.listen(port, host, () => {
    console.log(`[usage-hub] listening on http://${host}:${port}`);
  });
  process.on("SIGTERM", () => {
    server.close(() => {
      shutdown();
      process.exit(0);
    });
  });
  process.on("SIGINT", () => {
    server.close(() => {
      shutdown();
      process.exit(0);
    });
  });
}
