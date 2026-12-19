// Unified "all callable accounts" quota model shared by the collector, the DB layer
// and the HTTP refresh bridge. Every field is whitelisted: nothing that could hold a
// credential (tokens, API keys, cookies, passwords) is ever accepted or persisted.

import fs from "node:fs";
import http from "node:http";
import path from "node:path";

export const QUOTA_STATUSES = new Set(["ok", "metered", "pending", "error", "unavailable", "cooldown"]);

export const QUOTA_GROUPS = [
  { key: "us_fleet", label: "美国 Claude 集群" },
  { key: "gemini", label: "本机 Antigravity / Gemini" },
  { key: "codex", label: "本机 OpenAI / Codex" },
  { key: "claude", label: "本机 Claude" },
  { key: "other", label: "其他可调用账号" },
];

// Values that look like credentials are dropped even if they arrive in an allowed field.
const SECRETISH = /(sk-[A-Za-z0-9_-]{8,}|sk_live|eyJ[A-Za-z0-9_-]{10,}|bearer\s+\S|ghp_[A-Za-z0-9]{10,}|gho_[A-Za-z0-9]{10,}|github_pat_|ya29\.|AIza[0-9A-Za-z_-]{20,}|xox[abp]-|refresh_token|access_token|api[_-]?key\s*[=:]|x-refresh-secret|x-usage-token|(?:https?|socks5h?|socks4a?|ftp|ssh|wss?):\/\/[^\s/@:"'`]+:[^\s/@"'`]+@)/i;

/** Redact credentials, tokens, headers, and URL userinfo from logs/errors/HTTP responses. */
export function redactSecrets(input, max = 300) {
  if (input == null) return "";
  const s = redactSecretTokens(String(input).replace(/[\u0000-\u001f\u007f]/g, " ")).trim();
  return max > 0 ? s.slice(0, max) : s;
}

/** Credential-pattern redaction only: preserves whitespace/newlines and length (for data exports). */
export function redactSecretTokens(input) {
  if (input == null) return "";
  let s = String(input);
  // URLs with user:pass@host
  s = s.replace(/\b((?:https?|socks5h?|socks4a?|ftp|ssh|wss?):\/\/)[^\s/@:"'`]+:[^\s/@"'`]+@/gi, "$1<REDACTED>@");
  // Sensitive headers & Bearer tokens
  s = s.replace(/\b((?:Authorization\s*[:=]\s*(?:Bearer\s+|Basic\s+)?|(?:X-Refresh-Secret|X-Usage-Token)\s*[:=]\s*))[^\s"',;\}]+/gi, "$1<REDACTED>");
  s = s.replace(/\b(Bearer\s+)[^\s"',;\}]+/gi, "$1<REDACTED>");
  // Common provider / OAuth / JWT tokens
  s = s.replace(/\b(?:sk-ant-[A-Za-z0-9_-]{8,}|sk-proj-[A-Za-z0-9_-]{8,}|sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16}|ya29\.[A-Za-z0-9._-]+|AIza[0-9A-Za-z_-]{20,}|xox[abp]-[A-Za-z0-9-]+|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})\b/g, "<REDACTED>");
  // Key-value secrets
  s = s.replace(/\b((?:access_token|refresh_token|oauth_token|api[_-]?key|refresh_secret|password|passwd|EGRESS_PROXY_URL)\s*[:=]\s*["']?)[^\s"',;\}]+/gi, "$1<REDACTED>");
  return s;
}

export function cleanStr(v, max = 120) {
  if (v == null) return "";
  const s = String(v).replace(/[\u0000-\u001f\u007f]/g, " ").trim();
  if (!s || SECRETISH.test(s)) return "";
  // Long unbroken opaque blobs are never labels.
  if (s.length > 48 && !/\s/.test(s) && !s.includes("@") && /^[A-Za-z0-9+/=_.-]+$/.test(s)) return "";
  return s.slice(0, max);
}

/** ms / s / ISO string -> integer epoch seconds (0 when unknown). */
export function toEpochSec(v) {
  if (v == null || v === "") return 0;
  if (typeof v === "number" || /^\d+(\.\d+)?$/.test(String(v))) {
    const n = Number(v);
    if (!Number.isFinite(n) || n <= 0) return 0;
    return Math.floor(n > 1e11 ? n / 1000 : n);
  }
  const t = Date.parse(String(v));
  return Number.isFinite(t) ? Math.floor(t / 1000) : 0;
}

/** ms / s / ISO string -> integer epoch milliseconds (0 when unknown). */
export function toEpochMs(v) {
  if (v == null || v === "") return 0;
  if (typeof v === "number" || /^\d+(\.\d+)?$/.test(String(v))) {
    const n = Number(v);
    if (!Number.isFinite(n) || n <= 0) return 0;
    return Math.floor(n > 1e11 ? n : n * 1000);
  }
  const t = Date.parse(String(v));
  return Number.isFinite(t) ? t : 0;
}

export function clampPct(v) {
  if (v == null || v === "") return null;
  const n = Number(v);
  if (!Number.isFinite(n)) return null;
  return Math.round(Math.max(0, Math.min(100, n)) * 10) / 10;
}

function cleanBuckets(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const b of raw.slice(0, 16)) {
    if (!b || typeof b !== "object") continue;
    const label = cleanStr(b.label ?? b.name ?? b.title ?? b.id, 60);
    const pct = clampPct(b.pct ?? b.usedPercent ?? b.used_percent ?? b.percent);
    if (!label && pct == null) continue;
    out.push({
      label: label || "额度",
      pct,
      resets_at: toEpochSec(b.resets_at ?? b.resetsAt),
      window_minutes: Number.isFinite(Number(b.window_minutes ?? b.windowMinutes)) ? Number(b.window_minutes ?? b.windowMinutes) : 0,
    });
  }
  return out;
}

function cleanCredits(raw) {
  if (!raw || typeof raw !== "object") return null;
  const out = {};
  const num = (v) => (Number.isFinite(Number(v)) && v !== null && v !== "" ? Number(v) : null);
  const avail = num(raw.available_count ?? raw.availableCount);
  if (avail != null) out.available_count = Math.max(0, Math.floor(avail));
  const earned = num(raw.total_earned_count ?? raw.totalEarnedCount);
  if (earned != null) out.total_earned_count = Math.max(0, Math.floor(earned));
  const next = toEpochSec(raw.next_expires_at ?? raw.nextExpiresAt);
  if (next) out.next_expires_at = next;
  const bal = num(raw.prepaid_balance ?? raw.balance);
  if (bal != null) out.prepaid_balance = Math.round(bal * 100) / 100;
  const ccy = cleanStr(raw.currency, 8);
  if (ccy) out.currency = ccy;
  return Object.keys(out).length ? out : null;
}

function keyPart(v, max = 120) {
  return String(v || "")
    .trim()
    .replace(/[^A-Za-z0-9@._:+\-/]/g, "-")
    .slice(0, max);
}

/**
 * Whitelist-sanitize one inbound quota record (from cusage, the host collector,
 * or the fleet scanner). Returns null if it has no usable identity.
 */
export function sanitizeQuotaRecord(raw, defaults = {}) {
  if (!raw || typeof raw !== "object") return null;
  const provider = keyPart(String(raw.provider || defaults.provider || "other").toLowerCase(), 32) || "other";
  const source = keyPart(String(raw.source || defaults.source || "remote").toLowerCase(), 32) || "remote";
  const accountId = cleanStr(raw.account_id ?? raw.accountId, 160);
  const accountLabel = cleanStr(raw.account_label ?? raw.accountLabel ?? raw.email, 160) || accountId;
  const quotaKey = keyPart(raw.quota_key ?? raw.quotaKey, 200) || (accountId ? keyPart(`${source}:${provider}:${accountId}`, 200) : "");
  if (!quotaKey) return null;
  let status = String(raw.status || "").toLowerCase();
  if (!QUOTA_STATUSES.has(status)) status = "ok";
  const nowMs = Date.now();
  let updatedAt = toEpochMs(raw.updated_at_ms ?? raw.updatedAtMs ?? raw.updated_at);
  if (!updatedAt || updatedAt > nowMs + 5 * 60 * 1000) updatedAt = nowMs;
  const aliases = Array.isArray(raw.aliases)
    ? [...new Set(raw.aliases.map((a) => cleanStr(a, 160)).filter(Boolean))].slice(0, 8)
    : [];
  return {
    quota_key: quotaKey,
    provider,
    source,
    group_label: cleanStr(raw.group_label ?? raw.groupLabel ?? defaults.group_label, 60),
    account_id: accountId || accountLabel || quotaKey,
    account_label: accountLabel || accountId || quotaKey,
    node_name: cleanStr(raw.node_name ?? raw.nodeName ?? defaults.node_name, 80),
    device_id: keyPart(raw.device_id ?? defaults.device_id, 80),
    plan_type: cleanStr(raw.plan_type ?? raw.planType, 40),
    status,
    five_hour_pct: clampPct(raw.five_hour_pct),
    five_hour_resets_at: toEpochSec(raw.five_hour_resets_at),
    seven_day_pct: clampPct(raw.seven_day_pct),
    seven_day_resets_at: toEpochSec(raw.seven_day_resets_at),
    monthly_pct: clampPct(raw.monthly_pct),
    monthly_resets_at: toEpochSec(raw.monthly_resets_at),
    buckets: cleanBuckets(raw.buckets ?? raw.buckets_json),
    credits: cleanCredits(raw.credits ?? raw.credits_json),
    cooldown_until: toEpochSec(raw.cooldown_until),
    cooldown_reason: cleanStr(raw.cooldown_reason, 120),
    error_message: cleanStr(raw.error_message ?? raw.error, 200),
    aliases,
    updated_at_ms: updatedAt,
  };
}

export function groupKeyFor(rec) {
  if (rec.source === "us_fleet") return "us_fleet";
  const p = String(rec.provider || "");
  if (p === "antigravity" || p === "gemini" || p === "gemini-cli") return "gemini";
  if (p === "codex" || p === "openai") return "codex";
  if (p === "claude") return "claude";
  return "other";
}

/** Compute the display state for one account (also zeroes windows that already reset). */
export function decorateQuota(rec, nowMs = Date.now()) {
  const nowSec = Math.floor(nowMs / 1000);
  const win = (pct, reset) => (reset && reset <= nowSec && pct != null ? 0 : pct);
  const out = {
    ...rec,
    five_hour_pct: win(rec.five_hour_pct, rec.five_hour_resets_at),
    seven_day_pct: win(rec.seven_day_pct, rec.seven_day_resets_at),
    monthly_pct: win(rec.monthly_pct, rec.monthly_resets_at),
    buckets: (rec.buckets || []).map((b) => ({ ...b, pct: win(b.pct, b.resets_at) })),
  };
  out.group_key = groupKeyFor(out);
  if (!out.group_label) out.group_label = QUOTA_GROUPS.find((g) => g.key === out.group_key)?.label || "其他可调用账号";
  const pcts = [out.five_hour_pct, out.seven_day_pct, out.monthly_pct, ...out.buckets.map((b) => b.pct)]
    .filter((v) => v != null)
    .map(Number);
  const peak = pcts.length ? Math.max(...pcts) : null;
  out.peak_pct = peak;
  out.stale = Boolean(out.updated_at_ms) && nowMs - out.updated_at_ms > 30 * 60 * 1000;
  let state = "ok";
  if (out.cooldown_until && out.cooldown_until > nowSec) state = "cooldown";
  else if (out.status === "metered") state = "metered";
  else if (out.status === "pending" || !out.updated_at_ms) state = "pending";
  else if (out.status === "error" || out.status === "unavailable") state = "error";
  else if (out.status === "cooldown" || (peak != null && peak >= 100)) state = "cooldown";
  else if (peak != null && peak >= 80) state = "warn";
  out.state = state;
  out.callable = state === "ok" || state === "warn" || state === "metered";
  return out;
}

// ---------- US fleet discovery (read-only, never touches credentials) ----------

/** Reads ONLY oauthAccount.emailAddress + plan metadata from a container's .claude.json (O_NOFOLLOW). */
export function readClaudeAccountMeta(homeDir) {
  let fd = -1;
  try {
    const p = path.join(homeDir, ".claude.json");
    fd = fs.openSync(p, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > 8 * 1024 * 1024) return { email: "", plan: "" };
    const buf = Buffer.alloc(st.size);
    let off = 0;
    while (off < st.size) {
      const n = fs.readSync(fd, buf, off, st.size - off, off);
      if (n <= 0) break;
      off += n;
    }
    const obj = JSON.parse(buf.subarray(0, off).toString("utf8"));
    const oa = (obj && obj.oauthAccount) || {};
    const email = typeof oa.emailAddress === "string" ? oa.emailAddress.trim() : "";
    const orgType = typeof oa.organizationType === "string" ? oa.organizationType : "";
    const plan = orgType.replace(/^claude_/, "") || (typeof oa.subscriptionType === "string" ? oa.subscriptionType : "");
    return { email: cleanStr(email, 160), plan: cleanStr(plan, 40) };
  } catch {
    return { email: "", plan: "" };
  } finally {
    if (fd >= 0) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }
}

/**
 * Tolerant reader for /state/cooldown.json. Accepts
 *   { "claude-1": { "until": <s|ms|iso>, "reason": "..." } }
 *   { "claude-1": <s|ms> }
 *   [ { "instance": "claude-1", "until": ..., "reason": ... } ]
 */
export function readCooldowns(stateDir) {
  const out = new Map();
  if (!stateDir) return out;
  const add = (inst, v) => {
    if (!inst || !/^claude-[A-Za-z0-9_-]+$/.test(inst)) return;
    if (v == null) return;
    if (typeof v !== "object") {
      out.set(inst, { until: toEpochSec(v), reason: "" });
      return;
    }
    const until = toEpochSec(v.until ?? v.cooldown_until ?? v.untilMs ?? v.expires_at ?? v.expiresAt ?? v.resets_at);
    out.set(inst, { until, reason: cleanStr(v.reason ?? v.cooldown_reason ?? v.kind, 120) });
  };
  for (const fname of ["cooldown.json", "cooldowns.json"]) {
    let raw;
    try {
      raw = JSON.parse(fs.readFileSync(path.join(stateDir, fname), "utf8") || "{}");
    } catch {
      continue;
    }
    if (Array.isArray(raw)) for (const v of raw) add(String(v?.instance || v?.name || ""), v);
    else if (raw && typeof raw === "object") {
      const map = raw.instances && typeof raw.instances === "object" ? raw.instances : raw;
      for (const [k, v] of Object.entries(map)) add(k, v);
    }
  }
  return out;
}

export function listFleetInstanceDirs(instancesDir) {
  if (!instancesDir) return [];
  try {
    return fs
      .readdirSync(instancesDir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && /^claude-[A-Za-z0-9_-]+$/.test(d.name))
      .map((d) => d.name)
      .sort((a, b) => a.localeCompare(b, "en", { numeric: true }));
  } catch {
    return [];
  }
}

/** Map `orca-ide account list --json` output to a normalized Claude 5H/7D quota entry (numbers only). */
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

/**
 * Parse live 5H/7D rate_limit_event lines from `claude -p ... --output-format stream-json --verbose`.
 * Shared between fleet-quota-bridge fallback and Web Workspace live quota updates.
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

// ---------- Live refresh bridge ----------

function parseUnixTarget(raw) {
  const cleaned = String(raw || "").replace(/^unix:/, "");
  const hashIdx = cleaned.indexOf("#");
  if (hashIdx > 0) {
    return { socketPath: cleaned.slice(0, hashIdx), reqPath: cleaned.slice(hashIdx + 1) || "/refresh" };
  }
  return { socketPath: cleaned, reqPath: "/refresh" };
}

function redactTarget(kind, target) {
  if (kind === "unix") {
    const { socketPath, reqPath } = parseUnixTarget(target);
    return reqPath && reqPath !== "/refresh" ? `unix:${path.basename(socketPath)}${reqPath}` : `unix:${path.basename(socketPath)}`;
  }
  try {
    const u = new URL(target);
    return `${u.protocol}//${u.host}${u.pathname}`;
  } catch {
    return "invalid-url";
  }
}

function postUnix(socketPath, reqPath, headers, timeoutMs) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { socketPath, path: reqPath, method: "POST", headers: { "Content-Type": "application/json", "Content-Length": 2, ...headers } },
      (res) => {
        const chunks = [];
        let size = 0;
        res.on("data", (c) => {
          if (size >= 256 * 1024) return;
          chunks.push(c.subarray(0, 256 * 1024 - size));
          size += Math.min(c.length, 256 * 1024 - size);
        });
        res.on("end", () => resolve({ status: res.statusCode || 0, text: Buffer.concat(chunks).toString("utf8") }));
        res.on("error", reject);
      },
    );
    req.setTimeout(timeoutMs, () => req.destroy(Object.assign(new Error("timeout"), { code: "ETIMEDOUT" })));
    req.on("error", reject);
    req.end("{}");
  });
}

/** Read at most maxBytes of a fetch Response body; a hostile/huge upstream can't exhaust memory. */
export async function readCappedText(res, maxBytes) {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const room = maxBytes - size;
      if (value.length >= room) {
        chunks.push(Buffer.from(value.buffer, value.byteOffset, room));
        size = maxBytes;
        break;
      }
      chunks.push(Buffer.from(value.buffer, value.byteOffset, value.length));
      size += value.length;
    }
  } finally {
    reader.cancel().catch(() => {});
  }
  return Buffer.concat(chunks, size).toString("utf8");
}

async function postUrl(url, headers, timeoutMs) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: "{}",
      signal: ctrl.signal,
      redirect: "error",
    });
    const text = await readCappedText(res, 256 * 1024);
    return { status: res.status, text };
  } catch (err) {
    if (err && (err.name === "AbortError" || err.name === "TimeoutError")) throw Object.assign(new Error("timeout"), { code: "ETIMEDOUT" });
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/** Parse bridge env vars into a list of refresh sources. */
export function resolveRefreshSources(env = {}) {
  const sources = [];
  const fleetSock = String(env.FLEET_QUOTA_REFRESH_SOCK || "").trim();
  const fleetUrl = String(env.FLEET_QUOTA_REFRESH_URL || "").trim();
  if (fleetSock) sources.push({ id: "fleet", kind: "fleet", transport: "unix", target: fleetSock });
  else if (fleetUrl) sources.push({ id: "fleet", kind: "fleet", transport: "http", target: fleetUrl });
  const locals = String(env.LOCAL_QUOTA_REFRESH_URLS || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  locals.forEach((u, i) => {
    const id = locals.length > 1 ? `local-${i + 1}` : "local";
    if (u.startsWith("unix:")) {
      sources.push({ id, kind: "local", transport: "unix", target: u.slice(5) });
    } else {
      sources.push({ id, kind: "local", transport: "http", target: u });
    }
  });
  return sources;
}

/** Fire one refresh source; never throws. */
export async function callRefreshSource(src, { timeoutMs = 12000, secret = "", force = false } = {}) {
  const started = Date.now();
  const base = { id: src.id, kind: src.kind, transport: src.transport, target: redactTarget(src.transport, src.target) };
  const headers = secret ? { "X-Refresh-Secret": secret } : {};
  try {
    let resp;
    if (src.transport === "unix") {
      const { socketPath, reqPath } = parseUnixTarget(src.target);
      const effectivePath = force ? `${reqPath}${reqPath.includes("?") ? "&" : "?"}force=1` : reqPath;
      resp = await postUnix(socketPath, effectivePath, headers, timeoutMs);
    } else {
      const u = new URL(src.target);
      if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error("unsupported_protocol");
      if (force) u.searchParams.set("force", "1");
      resp = await postUrl(u.toString(), headers, timeoutMs);
    }
    let body = null;
    try {
      body = JSON.parse(resp.text || "null");
    } catch {}
    const ok = resp.status >= 200 && resp.status < 300 && (!body || body.ok !== false);
    const accounts = Number(body?.accounts ?? body?.count ?? body?.nodes ?? NaN);
    return {
      ...base,
      ok,
      status: ok ? "refreshed" : resp.status === 401 || resp.status === 403 ? "unauthorized" : "error",
      http_status: resp.status,
      accounts: Number.isFinite(accounts) ? accounts : null,
      debounced: Boolean(body?.debounced),
      coalesced: Boolean(body?.coalesced),
      error: ok ? "" : redactSecrets(body?.error || `HTTP ${resp.status}`, 160),
      ms: Date.now() - started,
    };
  } catch (err) {
    const code = String(err?.code || "");
    const timedOut = code === "ETIMEDOUT" || /timeout/i.test(String(err?.message || ""));
    return {
      ...base,
      ok: false,
      status: timedOut ? "timeout" : "offline",
      http_status: 0,
      accounts: null,
      debounced: false,
      coalesced: false,
      error: timedOut ? `超时（>${Math.round(timeoutMs / 1000)}s）` : redactSecrets(code || err?.message || "unreachable", 160),
      ms: Date.now() - started,
    };
  }
}
