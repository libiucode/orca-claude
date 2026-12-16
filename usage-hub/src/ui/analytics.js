// Pure analytics: China-Standard-Time calendar math, period-over-period comparison,
// spend projection, budgets and zero-filled series. No DOM — also imported by the server
// so the browser and the API agree on exactly which window "the previous period" is.

import { t, tIn } from "./i18n.js";

export const DAY_MS = 86400000;
export const HOUR_MS = 3600000;
const CST_MS = 8 * HOUR_MS;
const DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

const pad2 = (n) => String(n).padStart(2, "0");

/** "YYYY-MM-DD" for a timestamp, in China Standard Time (UTC+8, no DST). */
export function cstDay(ms) {
  const d = new Date(Number(ms) + CST_MS);
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
}

/** Epoch ms of 00:00 CST for a "YYYY-MM-DD" (NaN when malformed / impossible, e.g. 02-30). */
export function dayStartMs(day) {
  const m = DAY_RE.exec(String(day ?? ""));
  if (!m) return NaN;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  if (mo < 1 || mo > 12 || d < 1 || d > daysInMonth(y, mo)) return NaN;
  return Date.UTC(y, mo - 1, d) - CST_MS;
}

export function isValidDay(day) {
  return Number.isFinite(dayStartMs(day));
}

/** Calendar day arithmetic on "YYYY-MM-DD" strings (handles month/year/leap boundaries). */
export function addDays(day, n) {
  const t = dayStartMs(day);
  if (!Number.isFinite(t)) return "";
  return cstDay(t + Number(n) * DAY_MS);
}

export function daysInMonth(year, month) {
  return new Date(Date.UTC(Number(year), Number(month), 0)).getUTCDate();
}

/** Monday on or before `day` (matches the server's week bucket key). */
export function weekStart(day) {
  const t = dayStartMs(day);
  if (!Number.isFinite(t)) return "";
  const dow = new Date(t + CST_MS).getUTCDay(); // 0 = Sunday
  return addDays(day, -((dow + 6) % 7));
}

/** 0 = Monday … 6 = Sunday. */
export function weekdayIndex(day) {
  const t = dayStartMs(day);
  return Number.isFinite(t) ? (new Date(t + CST_MS).getUTCDay() + 6) % 7 : -1;
}

/** Start of the current period for a dashboard range, in ms (CST). null for "all". */
export function rangeStartMs(range, nowMs) {
  const today = dayStartMs(cstDay(nowMs));
  switch (range) {
    case "today":
      return today;
    case "7d":
      return today - 6 * DAY_MS;
    case "30d":
      return today - 29 * DAY_MS;
    case "90d":
      return today - 89 * DAY_MS;
    case "month":
      return dayStartMs(`${cstDay(nowMs).slice(0, 8)}01`);
    default:
      return null;
  }
}

// labelKey/labelN let the browser localise the label; `label` stays zh-CN for API clients.
const PREV = { today: ["cmp.prev.today"], "7d": ["cmp.prev.days", 7], "30d": ["cmp.prev.days", 30], "90d": ["cmp.prev.days", 90], month: ["cmp.prev.month"] };
const prevLabel = (range) => {
  const [labelKey, n] = PREV[range];
  return { label: tIn("zh-CN", labelKey, { n }), labelKey, labelN: n ?? null };
};

/**
 * The comparable previous window for a range: same length, ending exactly one period earlier.
 * "today" compares with yesterday up to the same clock time; "month" compares the first N days
 * of last month (clamped to its length, so Mar 31 compares against Feb 1–28/29).
 * Returns { fromTs, toTs, label, curFromTs, curToTs } or null (for "all" / unknown ranges).
 */
export function previousPeriod(range, nowMs) {
  const now = Number(nowMs);
  if (!Number.isFinite(now)) return null;
  const curFrom = rangeStartMs(range, now);
  if (curFrom == null) return null;
  if (range === "month") {
    const today = cstDay(now);
    const y = Number(today.slice(0, 4));
    const mo = Number(today.slice(5, 7));
    const py = mo === 1 ? y - 1 : y;
    const pm = mo === 1 ? 12 : mo - 1;
    const prevFrom = dayStartMs(`${py}-${pad2(pm)}-01`);
    const prevEnd = prevFrom + daysInMonth(py, pm) * DAY_MS - 1;
    const elapsed = now - curFrom;
    return { fromTs: prevFrom, toTs: Math.min(prevFrom + elapsed, prevEnd), ...prevLabel("month"), curFromTs: curFrom, curToTs: now };
  }
  const span = { today: 1, "7d": 7, "30d": 30, "90d": 90 }[range] * DAY_MS;
  return { fromTs: curFrom - span, toTs: now - span, ...prevLabel(range), curFromTs: curFrom, curToTs: now };
}

/**
 * Relative change. dir: "up" | "down" | "flat" | "new" (from zero) | "none" (no data).
 * pct is null when it is not meaningful (division by zero / missing).
 */
export function pctChange(cur, prev) {
  const c = Number(cur);
  const p = Number(prev);
  if (!Number.isFinite(c) || !Number.isFinite(p)) return { pct: null, dir: "none", delta: null };
  const delta = c - p;
  if (p === 0) return c === 0 ? { pct: 0, dir: "flat", delta: 0 } : { pct: null, dir: c > 0 ? "new" : "down", delta };
  const pct = (delta / Math.abs(p)) * 100;
  const dir = Math.abs(pct) < 0.05 ? "flat" : pct > 0 ? "up" : "down";
  return { pct, dir, delta };
}

/** Period-over-period for the ledger facts; cache hit compares percentage points. */
export function compareSummaries(cur = {}, prev = {}) {
  const pp = (Number(cur.cache_hit_rate_pct) || 0) - (Number(prev.cache_hit_rate_pct) || 0);
  const hasPrev = prev && Number(prev.requests) > 0;
  return {
    cost: pctChange(cur.cost_usd, prev.cost_usd),
    tokens: pctChange(cur.total_tokens, prev.total_tokens),
    requests: pctChange(cur.requests, prev.requests),
    cacheHit: hasPrev ? { pp, dir: Math.abs(pp) < 0.05 ? "flat" : pp > 0 ? "up" : "down" } : { pp: null, dir: "none" },
  };
}

/** "+12.3%", "-4.0%", "持平"/"flat", "新增"/"new", "—" (active language). */
export function fmtChange(ch) {
  if (!ch || ch.dir === "none") return "—";
  if (ch.dir === "new") return t("chg.new");
  if (ch.dir === "flat") return t("chg.flat");
  if (ch.pp != null) return t("chg.pp", { v: `${ch.pp > 0 ? "+" : ""}${ch.pp.toFixed(1)}` });
  if (ch.pct == null) return ch.dir === "down" ? t("chg.down") : "—";
  const a = Math.abs(ch.pct);
  const s = a >= 1000 ? `${Math.round(a / 100) / 10}k` : a.toFixed(1);
  return `${ch.pct > 0 ? "+" : "-"}${s}%`;
}

/** Elapsed / total ms of the current CST day or month. */
export function periodProgress(kind, nowMs) {
  const now = Number(nowMs);
  const day = cstDay(now);
  if (kind === "month") {
    const start = dayStartMs(`${day.slice(0, 8)}01`);
    const total = daysInMonth(Number(day.slice(0, 4)), Number(day.slice(5, 7))) * DAY_MS;
    return { elapsedMs: now - start, periodMs: total, startMs: start };
  }
  const start = dayStartMs(day);
  return { elapsedMs: now - start, periodMs: DAY_MS, startMs: start };
}

/**
 * Linear run-rate projection: spent / elapsed × period. `reliable` is false in the first 5%
 * of the period (≈ first 72 minutes of a day) where extrapolation is mostly noise.
 */
export function projectSpend(spent, elapsedMs, periodMs) {
  const s = Math.max(0, Number(spent) || 0);
  const e = Number(elapsedMs);
  const p = Number(periodMs);
  if (!(p > 0) || !Number.isFinite(e)) return { projected: s, reliable: false, fraction: 0 };
  const frac = Math.min(1, Math.max(0, e / p));
  if (frac <= 0) return { projected: s, reliable: false, fraction: 0 };
  return { projected: s / frac, reliable: frac >= 0.05, fraction: frac };
}

/** Split a projected total across providers by their current cost share (token share if no cost). */
export function projectByProvider(byProvider, projectedTotal) {
  const rows = (Array.isArray(byProvider) ? byProvider : []).filter((r) => r && r.provider);
  const costSum = rows.reduce((a, r) => a + Math.max(0, Number(r.cost_usd) || 0), 0);
  const tokSum = rows.reduce((a, r) => a + Math.max(0, Number(r.total_tokens) || 0), 0);
  const total = Math.max(0, Number(projectedTotal) || 0);
  return rows
    .map((r) => {
      const share = costSum > 0 ? Math.max(0, Number(r.cost_usd) || 0) / costSum : tokSum > 0 ? Math.max(0, Number(r.total_tokens) || 0) / tokSum : 0;
      return { provider: r.provider, share: share * 100, projected: total * share };
    })
    .filter((r) => r.share > 0)
    .sort((a, b) => b.share - a.share);
}

// ---------- budgets ----------

export const BUDGET_KEY = "cuh.budget.v1";
export const BUDGET_MAX_USD = 1e7;

/** Accept only positive finite USD amounts up to BUDGET_MAX_USD; anything else becomes null. */
export function sanitizeBudget(raw) {
  const out = { daily: null, monthly: null };
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const k of ["daily", "monthly"]) {
    const v = typeof raw[k] === "string" ? Number(raw[k].trim()) : raw[k];
    if (typeof v === "number" && Number.isFinite(v) && v > 0 && v <= BUDGET_MAX_USD) out[k] = Math.round(v * 1e6) / 1e6;
  }
  return out;
}

/** Parse a user-typed amount ("1,200.5", "¥80") in display currency into USD, or null. */
export function parseBudgetInput(text, cur = "USD", rate = 7.25) {
  const s = String(text ?? "")
    .replace(/[,\uff0c\s$¥]/g, "")
    .trim();
  if (!s || !/^\d+(\.\d+)?$/.test(s)) return null;
  const v = Number(s);
  const r = Number(rate) > 0 ? Number(rate) : 7.25;
  const usd = cur === "CNY" ? v / r : v;
  return usd > 0 && usd <= BUDGET_MAX_USD ? usd : null;
}

/** level: "none" (no budget) | "ok" | "warn" (≥80%) | "over" (≥100%). */
export function budgetLevel(spent, budget) {
  const b = Number(budget);
  if (!(b > 0) || !Number.isFinite(b)) return { ratio: null, level: "none" };
  const ratio = Math.max(0, Number(spent) || 0) / b;
  return { ratio, level: ratio >= 1 ? "over" : ratio >= 0.8 ? "warn" : "ok" };
}

// ---------- zero-filled series ----------

/**
 * Every bucket key the server would emit for a range, oldest first:
 * hour → "00:00"…"23:00"; day → "YYYY-MM-DD"; week → Monday "YYYY-MM-DD".
 * For "all" (unknown start) pass `fromDay`.
 */
export function expectedBuckets(range, nowMs, bucket, { fromDay } = {}) {
  if (bucket === "hour") return Array.from({ length: 24 }, (_, h) => `${pad2(h)}:00`);
  const start = rangeStartMs(range, nowMs);
  const first = start != null ? cstDay(start) : isValidDay(fromDay) ? fromDay : null;
  const last = cstDay(nowMs);
  if (!first || first > last) return [];
  const out = [];
  if (bucket === "week") {
    for (let d = weekStart(first); d && d <= last && out.length < 600; d = addDays(d, 7)) out.push(d);
    return out;
  }
  for (let d = first; d && d <= last && out.length < 4000; d = addDays(d, 1)) out.push(d);
  return out;
}

/**
 * Align rows to `keys`, inserting zero rows for missing buckets. Rows whose key is not expected
 * are kept in order (never silently dropped). numericFields default to the usual totals.
 */
export function fillSeries(rows, keys, numericFields = ["cost_usd", "total_tokens", "requests"]) {
  const list = Array.isArray(rows) ? rows : [];
  if (!Array.isArray(keys) || !keys.length) return list.slice();
  const by = new Map();
  for (const r of list) if (r && r.bucket != null) by.set(String(r.bucket), r);
  const out = keys.map((k) => {
    if (by.has(k)) {
      const r = by.get(k);
      by.delete(k);
      return r;
    }
    const z = { bucket: k, filled: true };
    for (const f of numericFields) z[f] = 0;
    return z;
  });
  for (const r of by.values()) out.push(r);
  return out.sort((a, b) => (String(a.bucket) < String(b.bucket) ? -1 : String(a.bucket) > String(b.bucket) ? 1 : 0));
}
