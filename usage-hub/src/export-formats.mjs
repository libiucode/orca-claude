// Standard export formats for sanitized usage events (zero dependencies, whitelist-only fields).
//
//   FinOps FOCUS 1.0     createFocusAggregator / buildFocusRows -> focusToCsv / focusToNdjson
//                        (all 43 FOCUS 1.0 columns + x_ custom columns, list-price estimates)
//   CSV                  toCsv(rows, columns): RFC 4180 quoting + spreadsheet formula-injection guard
//   Prometheus           createMetricRegistry(): counters / gauges / histograms serialized as
//   / OpenMetrics        Prometheus text 0.0.4 or OpenMetrics 1.0 (strict name / label validation,
//                        label-value escaping, per-metric series cap with an overflow series)
//   BI NDJSON            BI_SCHEMA, toBiRecord / validateBiRecord / toBiNdjson: strongly typed,
//                        one flat record per event, ISO-8601 UTC timestamps
//
// Privacy: every exporter copies an explicit whitelist of identifier / counter fields; free text
// (prompts, completions, tool output, file contents) can never reach an export even if present on
// the input object. Strings are stripped of control characters and clipped.
import { getModelRate } from "./pricing.mjs";

const MS_HOUR = 3_600_000;
const MS_DAY = 86_400_000;

// ---------------------------------------------------------------------------
// shared helpers
// ---------------------------------------------------------------------------

const num = (v) => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : 0;
};

const int = (v) => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
};

/** Strip control characters / lone surrogates and clip. */
export function cleanText(v, max = 200) {
  if (v === null || v === undefined) return "";
  let s = String(v);
  if (typeof s.toWellFormed === "function") s = s.toWellFormed();
  s = s.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, " ").trim();
  return s.length > max ? s.slice(0, max) : s;
}

const round8 = (n) => {
  const v = Number(n);
  if (!Number.isFinite(v)) return 0;
  const r = Math.round(v * 1e8) / 1e8;
  return r === 0 ? 0 : r;
};

/** ISO-8601 UTC with seconds precision ("2026-12-01T00:00:00Z"), as FOCUS date-time columns use. */
export function isoSeconds(ms) {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
}

// ---------------------------------------------------------------------------
// CSV
// ---------------------------------------------------------------------------

// A cell beginning with one of these is evaluated as a formula by Excel / Sheets / LibreOffice.
const FORMULA_START = /^[=+\-@\t\r\uFF1D\uFF0B\uFF0D\uFF20]/;

/**
 * Formula-injection guard (OWASP): a string starting with = + - @ TAB CR (or their full-width
 * forms) is prefixed with a single quote so spreadsheets show it as text. Numbers are untouched.
 */
export function guardCsvFormula(value) {
  if (typeof value !== "string") return value;
  return FORMULA_START.test(value) ? `'${value}` : value;
}

/** RFC 4180 field encoding (quotes when needed, doubles embedded quotes). */
export function csvField(value, { guard = true } = {}) {
  if (value === null || value === undefined) return "";
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : "";
  if (typeof value === "boolean") return value ? "true" : "false";
  let s = typeof value === "string" ? value : JSON.stringify(value);
  if (typeof s.toWellFormed === "function") s = s.toWellFormed();
  if (guard) s = guardCsvFormula(s);
  return /[",\r\n]|^\s|\s$/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/**
 * Rows -> CSV text. `columns` is an array of keys (header = key) or `{ key, header }` objects.
 * Objects / arrays are JSON-encoded. CRLF line endings, header first, trailing CRLF.
 */
export function toCsv(rows, columns, { guard = true, header = true, eol = "\r\n" } = {}) {
  const cols = (columns || []).map((c) => (typeof c === "string" ? { key: c, header: c } : { key: c.key, header: c.header ?? c.key }));
  if (!cols.length) throw new TypeError("toCsv: columns required");
  const out = [];
  if (header) out.push(cols.map((c) => csvField(c.header, { guard })).join(","));
  for (const r of rows || []) {
    const row = r && typeof r === "object" ? r : {};
    out.push(cols.map((c) => csvField(row[c.key], { guard })).join(","));
  }
  return out.length ? out.join(eol) + eol : "";
}

// ---------------------------------------------------------------------------
// FOCUS 1.0
// ---------------------------------------------------------------------------

/** FOCUS 1.0 column set (specification order is alphabetical within the spec's column list). */
export const FOCUS_COLUMNS = Object.freeze([
  "AvailabilityZone",
  "BilledCost",
  "BillingAccountId",
  "BillingAccountName",
  "BillingCurrency",
  "BillingPeriodEnd",
  "BillingPeriodStart",
  "ChargeCategory",
  "ChargeClass",
  "ChargeDescription",
  "ChargeFrequency",
  "ChargePeriodEnd",
  "ChargePeriodStart",
  "CommitmentDiscountCategory",
  "CommitmentDiscountId",
  "CommitmentDiscountName",
  "CommitmentDiscountStatus",
  "CommitmentDiscountType",
  "ConsumedQuantity",
  "ConsumedUnit",
  "ContractedCost",
  "ContractedUnitPrice",
  "EffectiveCost",
  "InvoiceIssuerName",
  "ListCost",
  "ListUnitPrice",
  "PricingCategory",
  "PricingQuantity",
  "PricingUnit",
  "ProviderName",
  "PublisherName",
  "RegionId",
  "RegionName",
  "ResourceId",
  "ResourceName",
  "ResourceType",
  "ServiceCategory",
  "ServiceName",
  "SkuId",
  "SkuPriceId",
  "SubAccountId",
  "SubAccountName",
  "Tags",
]);

/** Custom (non-spec) columns; FOCUS requires the `x_` prefix. */
export const FOCUS_CUSTOM_COLUMNS = Object.freeze(["x_TokenType", "x_PricingTier", "x_EventCount", "x_CostCenter", "x_BusinessLine", "x_FallbackPricing", "x_Client", "x_Project"]);

export const FOCUS_VERSION = "1.0";

const FOCUS_NUMERIC = new Set(["BilledCost", "ConsumedQuantity", "ContractedCost", "ContractedUnitPrice", "EffectiveCost", "ListCost", "ListUnitPrice", "PricingQuantity", "x_EventCount"]);
const FOCUS_ALLOWED = {
  ChargeCategory: new Set(["Usage", "Purchase", "Tax", "Credit", "Adjustment"]),
  ChargeFrequency: new Set(["One-Time", "Recurring", "Usage-Based"]),
  PricingCategory: new Set(["Standard", "Dynamic", "Committed", "Other"]),
};

const PROVIDER_NAMES = {
  anthropic: ["Anthropic", "Claude API"],
  openai: ["OpenAI", "OpenAI API"],
  google: ["Google", "Gemini API"],
  gemini: ["Google", "Gemini API"],
  deepseek: ["DeepSeek", "DeepSeek API"],
  moonshot: ["Moonshot AI", "Kimi API"],
  mistral: ["Mistral AI", "Mistral API"],
  qwen: ["Alibaba Cloud", "Qwen API"],
  meta: ["Meta", "Llama API"],
  xai: ["xAI", "Grok API"],
  zhipu: ["Zhipu AI", "GLM API"],
};

function providerNames(provider) {
  const key = String(provider || "").toLowerCase();
  if (PROVIDER_NAMES[key]) return PROVIDER_NAMES[key];
  const p = cleanText(provider, 64) || "Unknown";
  return [p, `${p} API`];
}

const TOKEN_TYPES = [
  ["input", "input_tokens", "input"],
  ["output", "output_tokens", "output"],
  ["cache_read", "cache_read_tokens", "cacheRead"],
  ["cache_write_5m", "cache_create_5m_tokens", "cacheWrite5m"],
  ["cache_write_1h", "cache_create_1h_tokens", "cacheWrite1h"],
];

function monthBounds(ms) {
  const d = new Date(ms);
  const start = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
  const end = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1);
  return [start, end];
}

/**
 * Streaming FOCUS aggregator. One row per (charge period, account, project, resource, SKU, token
 * type, pricing tier). `granularity` "day" (default) or "hour" sets ChargePeriodStart/End (UTC).
 * `attribution` (from compileAttributionRules) adds cost center / business line / tags.
 */
export function createFocusAggregator({ granularity = "day", attribution = null, maxRows = 2_000_000 } = {}) {
  if (granularity !== "day" && granularity !== "hour") throw new RangeError('granularity must be "day" or "hour"');
  const period = granularity === "hour" ? MS_HOUR : MS_DAY;
  const rows = new Map();
  // Identifier strings repeat millions of times: memoize their sanitized form (bounded).
  const cleanMemos = new Map();
  const cl = (v, max) => {
    const k = typeof v === "string" ? v : v === null || v === undefined ? "" : String(v);
    let memo = cleanMemos.get(max);
    if (!memo) cleanMemos.set(max, (memo = new Map()));
    let r = memo.get(k);
    if (r === undefined) {
      if (memo.size >= 4096) memo.clear();
      r = cleanText(k, max);
      memo.set(k, r);
    }
    return r;
  };
  const stats = { events: 0, skipped: 0, rows_dropped: 0 };
  // `resolved` (optional): attribution already resolved by the caller for this event
  const add = (ev, resolved) => {
    if (!ev || typeof ev !== "object" || !Number.isFinite(Number(ev.ts))) {
      stats.skipped++;
      return;
    }
    stats.events++;
    const ts = Number(ev.ts);
    const pStart = Math.floor(ts / period) * period;
    const model = cl(ev.raw_model || ev.canonical_model || "unknown", 120);
    const rate = getModelRate(model, String(ev.provider || ""));
    const prompt = num(ev.input_tokens) + num(ev.cache_read_tokens) + num(ev.cache_create_5m_tokens) + num(ev.cache_create_1h_tokens);
    const longTier = Boolean(rate.longContext && prompt > rate.longContext.threshold);
    const r = longTier ? rate.longContext : rate;
    const tier = longTier ? "long_context" : "standard";
    const attr = resolved !== undefined ? resolved : attribution && typeof attribution.resolve === "function" ? attribution.resolve(ev) : null;
    const account = cl(ev.account_id, 120) || "unknown";
    const project = cl(ev.project, 80) || "(workspace)";
    const client = cl(ev.client, 32);
    const device = cl(ev.device_id, 80);
    const sku = cl(ev.canonical_model || rate.canonical || model, 80) || "unknown";
    const provider = cl(ev.provider || rate.provider, 32);
    const baseKey = `${pStart}\u0000${account}\u0000${project}\u0000${client}\u0000${device}\u0000${provider}\u0000${sku}\u0000${tier}\u0000`;
    for (const [type, field, rateKey] of TOKEN_TYPES) {
      const q = int(ev[field]);
      if (!q) continue;
      const key = baseKey + type;
      let row = rows.get(key);
      if (!row) {
        if (rows.size >= maxRows) {
          stats.rows_dropped++;
          continue;
        }
        row = {
          pStart,
          account,
          project,
          client,
          device,
          deviceName: cl(ev.device_name, 80),
          provider,
          sku,
          type,
          tier,
          unitPrice: Number(r[rateKey]) || 0,
          fallback: Boolean(rate.isFallback),
          quantity: 0,
          events: 0,
          attr,
        };
        rows.set(key, row);
      }
      row.quantity += q;
      row.events++;
    }
  };
  const build = () => {
    const out = [];
    for (const row of rows.values()) out.push(focusRow(row, period));
    out.sort((a, b) => (a.ChargePeriodStart < b.ChargePeriodStart ? -1 : a.ChargePeriodStart > b.ChargePeriodStart ? 1 : 0) || a.BillingAccountId.localeCompare(b.BillingAccountId) || a.SkuPriceId.localeCompare(b.SkuPriceId) || a.SubAccountId.localeCompare(b.SubAccountId) || String(a.ResourceId).localeCompare(String(b.ResourceId)));
    return out;
  };
  return { add, rows: build, stats, get size() { return rows.size; } };
}

function focusRow(x, period) {
  const [bStart, bEnd] = monthBounds(x.pStart);
  const [providerName, serviceName] = providerNames(x.provider);
  const pricingQty = x.quantity / 1e6;
  const cost = round8(pricingQty * x.unitPrice);
  const tags = { project: x.project };
  if (x.client) tags.client = x.client;
  if (x.device) tags.device = x.device;
  if (x.attr) {
    tags.cost_center = x.attr.cost_center;
    if (x.attr.business_line) tags.business_line = x.attr.business_line;
    for (const [k, v] of Object.entries(x.attr.tags || {})) if (!(k in tags)) tags[k] = v;
  }
  const resourceId = x.device ? `${x.client || "agent"}@${x.device}` : null;
  return {
    AvailabilityZone: null,
    BilledCost: cost,
    BillingAccountId: x.account,
    BillingAccountName: x.account,
    BillingCurrency: "USD",
    BillingPeriodEnd: isoSeconds(bEnd),
    BillingPeriodStart: isoSeconds(bStart),
    ChargeCategory: "Usage",
    ChargeClass: null,
    ChargeDescription: `${x.sku} ${x.type.replace(/_/g, " ")} tokens${x.tier === "long_context" ? " (long context)" : ""}, list-price estimate`,
    ChargeFrequency: "Usage-Based",
    ChargePeriodEnd: isoSeconds(x.pStart + period),
    ChargePeriodStart: isoSeconds(x.pStart),
    CommitmentDiscountCategory: null,
    CommitmentDiscountId: null,
    CommitmentDiscountName: null,
    CommitmentDiscountStatus: null,
    CommitmentDiscountType: null,
    ConsumedQuantity: x.quantity,
    ConsumedUnit: "Tokens",
    ContractedCost: cost,
    ContractedUnitPrice: x.unitPrice,
    EffectiveCost: cost,
    InvoiceIssuerName: providerName,
    ListCost: cost,
    ListUnitPrice: x.unitPrice,
    PricingCategory: "Standard",
    PricingQuantity: round8(pricingQty),
    PricingUnit: "1M Tokens",
    ProviderName: providerName,
    PublisherName: providerName,
    RegionId: null,
    RegionName: null,
    ResourceId: resourceId,
    ResourceName: resourceId ? x.deviceName || x.device : null,
    ResourceType: resourceId ? "AI Coding Agent" : null,
    ServiceCategory: "AI and Machine Learning",
    ServiceName: serviceName,
    SkuId: x.sku,
    SkuPriceId: `${x.sku}:${x.type}:${x.tier}`,
    SubAccountId: x.project,
    SubAccountName: x.project,
    Tags: tags,
    x_TokenType: x.type,
    x_PricingTier: x.tier,
    x_EventCount: x.events,
    x_CostCenter: x.attr ? x.attr.cost_center : null,
    x_BusinessLine: x.attr && x.attr.business_line ? x.attr.business_line : null,
    x_FallbackPricing: x.fallback,
    x_Client: x.client || null,
    x_Project: x.project,
  };
}

/** Batch convenience: events -> FOCUS rows. */
export function buildFocusRows(events, opts = {}) {
  const agg = createFocusAggregator(opts);
  for (const ev of events || []) agg.add(ev);
  return agg.rows();
}

const FOCUS_ALL_COLUMNS = [...FOCUS_COLUMNS, ...FOCUS_CUSTOM_COLUMNS];

/** FOCUS rows -> CSV (all spec columns, then x_ columns; Tags JSON-encoded; formula guard on). */
export function focusToCsv(rows, { customColumns = true } = {}) {
  return toCsv(rows, customColumns ? FOCUS_ALL_COLUMNS : FOCUS_COLUMNS);
}

/** FOCUS rows -> NDJSON (one JSON object per line; Tags stays an object). */
export function focusToNdjson(rows, { customColumns = true } = {}) {
  const cols = customColumns ? FOCUS_ALL_COLUMNS : FOCUS_COLUMNS;
  let out = "";
  for (const r of rows || []) {
    const o = {};
    for (const c of cols) o[c] = r[c] === undefined ? null : r[c];
    out += `${JSON.stringify(o)}\n`;
  }
  return out;
}

/**
 * Conformance checks for FOCUS rows: required columns present, numeric columns finite and
 * non-negative, enumerations valid, date-times ISO-8601 UTC, charge period within the billing
 * period, ListCost = PricingQuantity x ListUnitPrice, custom columns x_-prefixed.
 * Returns a list of `{ row, column, message }` (empty = conformant).
 */
export function validateFocusRows(rows) {
  const problems = [];
  const iso = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
  (rows || []).forEach((r, i) => {
    const bad = (column, message) => problems.push({ row: i, column, message });
    if (!r || typeof r !== "object") return bad(null, "row is not an object");
    for (const c of FOCUS_COLUMNS) if (!(c in r)) bad(c, "missing column");
    for (const c of Object.keys(r)) if (!FOCUS_COLUMNS.includes(c) && !c.startsWith("x_")) bad(c, "custom column without x_ prefix");
    for (const c of FOCUS_NUMERIC) if (c in r && !(Number.isFinite(r[c]) && r[c] >= 0)) bad(c, "must be a finite non-negative number");
    for (const [c, set] of Object.entries(FOCUS_ALLOWED)) if (!set.has(r[c])) bad(c, `invalid value ${JSON.stringify(r[c])}`);
    for (const c of ["BillingPeriodStart", "BillingPeriodEnd", "ChargePeriodStart", "ChargePeriodEnd"]) if (!iso.test(String(r[c]))) bad(c, "not ISO-8601 UTC");
    if (r.ChargePeriodStart >= r.ChargePeriodEnd) bad("ChargePeriodEnd", "must be after ChargePeriodStart");
    if (r.ChargePeriodStart < r.BillingPeriodStart || r.ChargePeriodEnd > r.BillingPeriodEnd) bad("ChargePeriodStart", "outside billing period");
    if (!/^[A-Z]{3}$/.test(String(r.BillingCurrency))) bad("BillingCurrency", "not an ISO 4217 code");
    if (Math.abs(r.ListCost - round8(r.PricingQuantity * r.ListUnitPrice)) > 1e-6 + 1e-9 * r.ListCost) bad("ListCost", "!= PricingQuantity x ListUnitPrice");
    if (r.Tags !== null && (typeof r.Tags !== "object" || Array.isArray(r.Tags))) bad("Tags", "must be a key/value object");
    if (r.ServiceCategory !== "AI and Machine Learning") bad("ServiceCategory", "unexpected category");
  });
  return problems;
}

// ---------------------------------------------------------------------------
// Prometheus / OpenMetrics
// ---------------------------------------------------------------------------

const METRIC_NAME_RE = /^[a-zA-Z_:][a-zA-Z0-9_:]*$/;
const LABEL_NAME_RE = /^[a-zA-Z_][a-zA-Z0-9_]*$/;
/** Label names that would explode series cardinality; refused outright. */
export const HIGH_CARDINALITY_LABELS = Object.freeze(["session_id", "request_id", "message_id", "event_key", "ts", "timestamp", "uuid", "trace_id"]);
export const OVERFLOW_LABEL_VALUE = "__overflow__";
const DEFAULT_BUCKETS = Object.freeze([0.001, 0.005, 0.01, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 25]);

/** Label value escaping shared by both text formats: backslash, double quote, line feed. */
export function escapeLabelValue(v) {
  let s = String(v ?? "");
  if (typeof s.toWellFormed === "function") s = s.toWellFormed();
  return s.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n");
}

function escapeHelp(s, openMetrics) {
  let out = String(s ?? "");
  if (typeof out.toWellFormed === "function") out = out.toWellFormed();
  out = out.replace(/\\/g, "\\\\").replace(/\n/g, "\\n");
  return openMetrics ? out.replace(/"/g, '\\"') : out;
}

/** Sample value formatting: integers plainly, floats shortest round-trip, NaN / +Inf / -Inf. */
export function formatSampleValue(v) {
  const n = Number(v);
  if (Number.isNaN(n)) return "NaN";
  if (n === Infinity) return "+Inf";
  if (n === -Infinity) return "-Inf";
  if (Object.is(n, -0)) return "0";
  return String(n);
}

function validateLabelNames(name, labelNames, reserved) {
  if (!Array.isArray(labelNames)) throw new TypeError(`${name}: labelNames must be an array`);
  const seen = new Set();
  for (const l of labelNames) {
    if (typeof l !== "string" || !LABEL_NAME_RE.test(l)) throw new Error(`${name}: invalid label name ${JSON.stringify(l)}`);
    if (l.startsWith("__")) throw new Error(`${name}: label names starting with "__" are reserved`);
    if (reserved.includes(l)) throw new Error(`${name}: label "${l}" is reserved for this metric type`);
    if (HIGH_CARDINALITY_LABELS.includes(l)) throw new Error(`${name}: label "${l}" is unbounded (high cardinality) and not allowed`);
    if (seen.has(l)) throw new Error(`${name}: duplicate label "${l}"`);
    seen.add(l);
  }
}

/**
 * Metric registry with cardinality protection. When a metric already has `maxSeriesPerMetric`
 * label combinations, new combinations are folded into a single overflow series whose label values
 * are all "__overflow__" (totals stay correct), and `usagehub_exporter_series_overflow_total{metric}`
 * counts folded updates. Label values longer than `maxLabelValueLength` are clipped.
 */
export function createMetricRegistry({ maxSeriesPerMetric = 1000, maxLabelValueLength = 128, prefix = "" } = {}) {
  if (!(Number.isInteger(maxSeriesPerMetric) && maxSeriesPerMetric >= 1)) throw new RangeError("maxSeriesPerMetric must be a positive integer");
  if (prefix && !METRIC_NAME_RE.test(prefix)) throw new Error(`invalid metric prefix ${JSON.stringify(prefix)}`);
  const metrics = new Map();
  const overflow = new Map();

  const define = (type, rawName, help, labelNames = [], extra = {}) => {
    let name = `${prefix}${rawName}`;
    if (typeof rawName !== "string" || !METRIC_NAME_RE.test(name)) throw new Error(`invalid metric name ${JSON.stringify(rawName)}`);
    if (type === "counter") name = name.replace(/_total$/, "");
    for (const suffix of ["_bucket", "_count", "_sum", "_created", "_info"]) {
      if (type !== "counter" && name.endsWith(suffix)) throw new Error(`${name}: metric name must not end with reserved suffix ${suffix}`);
    }
    if (metrics.has(name)) throw new Error(`metric already registered: ${name}`);
    validateLabelNames(name, labelNames, type === "histogram" ? ["le"] : []);
    let buckets = null;
    if (type === "histogram") {
      buckets = [...(extra.buckets || DEFAULT_BUCKETS)].map(Number);
      if (!buckets.length || !buckets.every(Number.isFinite)) throw new Error(`${name}: buckets must be finite numbers`);
      for (let i = 1; i < buckets.length; i++) if (!(buckets[i] > buckets[i - 1])) throw new Error(`${name}: buckets must be strictly increasing`);
    }
    const m = { type, name, help: String(help || ""), labelNames: [...labelNames], buckets, series: new Map(), unit: extra.unit ? String(extra.unit) : "" };
    if (m.unit && !/^[a-zA-Z0-9_]+$/.test(m.unit)) throw new Error(`${name}: invalid unit`);
    if (m.unit && !name.endsWith(`_${m.unit}`)) throw new Error(`${name}: OpenMetrics requires the name to end with _${m.unit}`);
    metrics.set(name, m);
    return handle(m);
  };

  const seriesFor = (m, labels) => {
    const values = m.labelNames.map((l) => {
      const v = labels && labels[l] !== undefined && labels[l] !== null ? String(labels[l]) : "";
      return v.length > maxLabelValueLength ? v.slice(0, maxLabelValueLength) : v;
    });
    if (labels && typeof labels === "object") {
      for (const k of Object.keys(labels)) if (!m.labelNames.includes(k)) throw new Error(`${m.name}: unknown label "${k}"`);
    }
    let key = values.join("\u0000");
    let s = m.series.get(key);
    if (!s) {
      if (m.series.size >= maxSeriesPerMetric) {
        overflow.set(m.name, (overflow.get(m.name) || 0) + 1);
        const ov = m.labelNames.map(() => OVERFLOW_LABEL_VALUE);
        key = ov.join("\u0000");
        s = m.series.get(key);
        if (!s) {
          s = newSeries(m, ov);
          m.series.set(key, s); // the overflow series may exceed the cap by exactly one
        }
        return s;
      }
      s = newSeries(m, values);
      m.series.set(key, s);
    }
    return s;
  };

  const newSeries = (m, values) => (m.type === "histogram" ? { values, counts: new Array(m.buckets.length).fill(0), count: 0, sum: 0 } : { values, value: 0 });

  const handle = (m) => {
    if (m.type === "counter") {
      return {
        name: m.name,
        inc(labels = {}, v = 1) {
          const n = Number(v);
          if (!Number.isFinite(n) || n < 0) throw new RangeError(`${m.name}: counter increments must be finite and >= 0`);
          seriesFor(m, labels).value += n;
        },
      };
    }
    if (m.type === "gauge") {
      return {
        name: m.name,
        set(labels = {}, v) {
          seriesFor(m, labels).value = Number(v);
        },
        inc(labels = {}, v = 1) {
          seriesFor(m, labels).value += Number(v);
        },
      };
    }
    return {
      name: m.name,
      observe(labels = {}, v) {
        const n = Number(v);
        if (Number.isNaN(n)) throw new RangeError(`${m.name}: cannot observe NaN`);
        const s = seriesFor(m, labels);
        for (let i = 0; i < m.buckets.length; i++) if (n <= m.buckets[i]) s.counts[i]++;
        s.count++;
        s.sum += n;
      },
    };
  };

  const labelStr = (names, values, extra) => {
    const parts = names.map((n, i) => `${n}="${escapeLabelValue(values[i])}"`);
    if (extra) parts.push(extra);
    return parts.length ? `{${parts.join(",")}}` : "";
  };

  /** Serialize as "prometheus" (text 0.0.4) or "openmetrics" (1.0, terminated by "# EOF"). */
  const serialize = ({ format = "prometheus" } = {}) => {
    if (format !== "prometheus" && format !== "openmetrics") throw new RangeError('format must be "prometheus" or "openmetrics"');
    const om = format === "openmetrics";
    const lines = [];
    const all = [...metrics.values()];
    if (overflow.size) {
      all.push({
        type: "counter",
        name: `${prefix}usagehub_exporter_series_overflow`,
        help: "Metric updates folded into the overflow series by the cardinality limit",
        labelNames: ["metric"],
        series: new Map([...overflow].map(([k, v]) => [k, { values: [k], value: v }])),
        unit: "",
      });
    }
    for (const m of all.sort((a, b) => a.name.localeCompare(b.name))) {
      const family = m.type === "counter" && !om ? `${m.name}_total` : m.name;
      lines.push(`# HELP ${family} ${escapeHelp(m.help, om)}`);
      lines.push(`# TYPE ${family} ${m.type}`);
      if (om && m.unit) lines.push(`# UNIT ${family} ${m.unit}`);
      const series = [...m.series.values()].sort((a, b) => a.values.join("\u0000").localeCompare(b.values.join("\u0000")));
      for (const s of series) {
        if (m.type === "counter") lines.push(`${m.name}_total${labelStr(m.labelNames, s.values)} ${formatSampleValue(s.value)}`);
        else if (m.type === "gauge") lines.push(`${m.name}${labelStr(m.labelNames, s.values)} ${formatSampleValue(s.value)}`);
        else {
          for (let i = 0; i < m.buckets.length; i++) {
            lines.push(`${m.name}_bucket${labelStr(m.labelNames, s.values, `le="${formatSampleValue(m.buckets[i])}"`)} ${s.counts[i]}`);
          }
          lines.push(`${m.name}_bucket${labelStr(m.labelNames, s.values, 'le="+Inf"')} ${s.count}`);
          lines.push(`${m.name}_count${labelStr(m.labelNames, s.values)} ${s.count}`);
          lines.push(`${m.name}_sum${labelStr(m.labelNames, s.values)} ${formatSampleValue(s.sum)}`);
        }
      }
    }
    if (om) lines.push("# EOF");
    return `${lines.join("\n")}\n`;
  };

  return {
    counter: (name, help, labelNames, extra) => define("counter", name, help, labelNames, extra),
    gauge: (name, help, labelNames, extra) => define("gauge", name, help, labelNames, extra),
    histogram: (name, help, labelNames, extra) => define("histogram", name, help, labelNames, extra),
    serialize,
    seriesCount: (name) => (metrics.get(name) ? metrics.get(name).series.size : 0),
    overflowCount: (name) => overflow.get(name) || 0,
    contentType: (format = "prometheus") => (format === "openmetrics" ? "application/openmetrics-text; version=1.0.0; charset=utf-8" : "text/plain; version=0.0.4; charset=utf-8"),
  };
}

/**
 * Standard UsageHub metric set from events. Labels default to low-cardinality dimensions
 * (provider, model, client); add "account", "project" or "device" via `labels` when the fleet is
 * small. Session / request ids are never allowed as labels.
 */
export function usageMetrics(events, { labels = ["provider", "model", "client"], maxSeriesPerMetric = 1000, format = "prometheus", costBuckets } = {}) {
  const map = { provider: "provider", model: "canonical_model", client: "client", account: "account_id", project: "project", device: "device_id", source: "source_type" };
  for (const l of labels) if (!(l in map)) throw new Error(`unsupported label "${l}" (allowed: ${Object.keys(map).join(", ")})`);
  const reg = createMetricRegistry({ maxSeriesPerMetric });
  const tokens = reg.counter("usagehub_tokens_total", "Tokens processed by type", [...labels, "token_type"]);
  const cost = reg.counter("usagehub_cost_usd_total", "Estimated list-price cost in USD", labels);
  const requests = reg.counter("usagehub_requests_total", "Model requests", labels);
  const reqCost = reg.histogram("usagehub_request_cost_usd", "Per-request cost distribution in USD", labels, { buckets: costBuckets });
  const lastSeen = reg.gauge("usagehub_last_event_timestamp_seconds", "Unix time of the newest event", labels);
  for (const ev of events || []) {
    if (!ev || typeof ev !== "object") continue;
    const lv = {};
    for (const l of labels) lv[l] = cleanText(ev[map[l]], 120) || "unknown";
    for (const [type, field] of TOKEN_TYPES) {
      const q = int(ev[field]);
      if (q) tokens.inc({ ...lv, token_type: type }, q);
    }
    const c = num(ev.cost_usd);
    cost.inc(lv, c);
    requests.inc(lv, 1);
    reqCost.observe(lv, c);
    const ts = Number(ev.ts);
    if (Number.isFinite(ts)) lastSeen.set(lv, Math.max(ts / 1000, 0));
  }
  return { registry: reg, text: reg.serialize({ format }), contentType: reg.contentType(format) };
}

// ---------------------------------------------------------------------------
// BI NDJSON
// ---------------------------------------------------------------------------

/** Strongly typed flat schema (column -> type); types: string | integer | number | timestamp | date | boolean. */
export const BI_SCHEMA = Object.freeze({
  event_key: "string",
  event_time: "timestamp",
  event_date: "date",
  day_cst: "date",
  device_id: "string",
  device_name: "string",
  source_type: "string",
  client: "string",
  account_id: "string",
  project: "string",
  session_id: "string",
  request_id: "string",
  raw_model: "string",
  canonical_model: "string",
  provider: "string",
  input_tokens: "integer",
  output_tokens: "integer",
  cache_read_tokens: "integer",
  cache_create_5m_tokens: "integer",
  cache_create_1h_tokens: "integer",
  thinking_tokens: "integer",
  total_tokens: "integer",
  prompt_tokens: "integer",
  cache_hit_ratio: "number",
  cost_usd: "number",
  cost_center: "string",
  business_line: "string",
});

const BI_STRING_MAX = { event_key: 64, device_id: 80, device_name: 80, source_type: 32, client: 32, account_id: 120, project: 80, session_id: 80, request_id: 80, raw_model: 120, canonical_model: 80, provider: 32, cost_center: 80, business_line: 80 };

/** Event -> typed BI record (whitelist only; null for unusable events). */
export function toBiRecord(ev, { attribution = null } = {}) {
  if (!ev || typeof ev !== "object") return null;
  const ts = Number(ev.ts);
  if (!Number.isFinite(ts) || Math.abs(ts) > 8.64e15) return null;
  const iso = new Date(ts).toISOString();
  const input = int(ev.input_tokens);
  const output = int(ev.output_tokens);
  const cr = int(ev.cache_read_tokens);
  const cw5 = int(ev.cache_create_5m_tokens);
  const cw1 = int(ev.cache_create_1h_tokens);
  const prompt = input + cr + cw5 + cw1;
  const attr = attribution && typeof attribution.resolve === "function" ? attribution.resolve(ev) : null;
  const dayCst = /^\d{4}-\d{2}-\d{2}$/.test(String(ev.day_cst || "")) ? ev.day_cst : new Date(ts + 8 * MS_HOUR).toISOString().slice(0, 10);
  const rec = {
    event_key: ev.event_key,
    event_time: iso,
    event_date: iso.slice(0, 10),
    day_cst: dayCst,
    device_id: ev.device_id,
    device_name: ev.device_name,
    source_type: ev.source_type,
    client: ev.client,
    account_id: ev.account_id,
    project: ev.project,
    session_id: ev.session_id,
    request_id: ev.request_id,
    raw_model: ev.raw_model,
    canonical_model: ev.canonical_model,
    provider: ev.provider,
    input_tokens: input,
    output_tokens: output,
    cache_read_tokens: cr,
    cache_create_5m_tokens: cw5,
    cache_create_1h_tokens: cw1,
    thinking_tokens: int(ev.thinking_tokens),
    total_tokens: prompt + output,
    prompt_tokens: prompt,
    cache_hit_ratio: prompt > 0 ? round8(cr / prompt) : 0,
    cost_usd: round8(num(ev.cost_usd)),
    cost_center: attr ? attr.cost_center : "",
    business_line: attr ? attr.business_line : "",
  };
  for (const [k, max] of Object.entries(BI_STRING_MAX)) rec[k] = cleanText(rec[k], max);
  return rec;
}

/** Validate a BI record against BI_SCHEMA; returns error strings (empty = valid). */
export function validateBiRecord(rec) {
  const errors = [];
  if (!rec || typeof rec !== "object" || Array.isArray(rec)) return ["record must be an object"];
  for (const k of Object.keys(rec)) if (!(k in BI_SCHEMA)) errors.push(`${k}: not in schema`);
  for (const [k, type] of Object.entries(BI_SCHEMA)) {
    const v = rec[k];
    if (v === undefined) {
      errors.push(`${k}: missing`);
      continue;
    }
    const ok =
      type === "string"
        ? typeof v === "string"
        : type === "integer"
          ? Number.isSafeInteger(v) && v >= 0
          : type === "number"
            ? typeof v === "number" && Number.isFinite(v)
            : type === "boolean"
              ? typeof v === "boolean"
              : type === "date"
                ? typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v)
                : typeof v === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(v);
    if (!ok) errors.push(`${k}: expected ${type}`);
  }
  return errors;
}

/** Events -> BI NDJSON text (invalid events skipped). */
export function toBiNdjson(events, opts = {}) {
  let out = "";
  for (const ev of events || []) {
    const r = toBiRecord(ev, opts);
    if (r) out += `${JSON.stringify(r)}\n`;
  }
  return out;
}

/** BI_SCHEMA as a BigQuery-style schema array (name / type / mode). */
export function biSchemaFields() {
  const bq = { string: "STRING", integer: "INT64", number: "FLOAT64", timestamp: "TIMESTAMP", date: "DATE", boolean: "BOOL" };
  return Object.entries(BI_SCHEMA).map(([name, type]) => ({ name, type: bq[type], mode: "REQUIRED" }));
}
