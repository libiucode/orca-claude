// Official-bill reconciliation engine (zero dependencies).
//
// Compares locally collected usage events with provider billing exports, day by day and model by
// model, in the BILL's time zone:
//   * Anthropic Console usage / cost CSV          (UTC days)
//   * OpenAI usage CSV and cost CSV ("line_item")  (UTC days)
//   * Google Cloud Billing CSV / BigQuery JSON(L)  (Pacific-time days, per GCP billing convention)
// Column names are matched through alias lists after header normalization, so minor export
// variations (renamed columns, wide vs long token layouts) are tolerated.
//
// Output: a structured report (per day+model local vs bill cost and tokens, absolute and percent
// difference, classified reasons, top reasons by $ impact) and a paste-ready Markdown table.
import { getModelRate, normalizeModel, round8 } from "./pricing.mjs";

// ---------------------------------------------------------------------------
// CSV
// ---------------------------------------------------------------------------

/** RFC 4180 CSV parser: quoted fields, escaped quotes, embedded newlines, CRLF/LF/CR, BOM. */
export function parseCsv(text) {
  let s = String(text ?? "");
  if (s.charCodeAt(0) === 0xfeff) s = s.slice(1);
  const rows = [];
  let row = [];
  let field = "";
  let i = 0;
  let inQuotes = false;
  let fieldStarted = false;
  while (i < s.length) {
    const c = s[i];
    if (inQuotes) {
      if (c === '"') {
        if (s[i + 1] === '"') {
          field += '"';
          i += 2;
          continue;
        }
        inQuotes = false;
        i++;
        continue;
      }
      field += c;
      i++;
      continue;
    }
    if (c === '"' && !fieldStarted) {
      inQuotes = true;
      fieldStarted = true;
      i++;
      continue;
    }
    if (c === ",") {
      row.push(field);
      field = "";
      fieldStarted = false;
      i++;
      continue;
    }
    if (c === "\r" || c === "\n") {
      row.push(field);
      if (row.length > 1 || row[0] !== "") rows.push(row);
      row = [];
      field = "";
      fieldStarted = false;
      i += c === "\r" && s[i + 1] === "\n" ? 2 : 1;
      continue;
    }
    field += c;
    fieldStarted = true;
    i++;
  }
  if (fieldStarted || field !== "" || row.length) {
    row.push(field);
    if (row.length > 1 || row[0] !== "") rows.push(row);
  }
  return rows;
}

/** "Cost ($)" -> "cost", "Usage start date" -> "usage_start_date", "SKU Description" -> "sku_description". */
export function normalizeHeader(h) {
  return String(h ?? "")
    .trim()
    .toLowerCase()
    .replace(/\(\s*(?:\$|usd)\s*\)/g, "")
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

/** CSV text -> array of objects keyed by normalized header. */
export function csvToObjects(text) {
  const rows = parseCsv(text);
  if (!rows.length) return [];
  const headers = rows[0].map(normalizeHeader);
  return rows.slice(1).map((r) => {
    const o = {};
    headers.forEach((h, idx) => {
      if (h && o[h] === undefined) o[h] = r[idx] ?? "";
    });
    return o;
  });
}

// ---------------------------------------------------------------------------
// Time zones
// ---------------------------------------------------------------------------

const TZ_ALIASES = {
  utc: "UTC",
  gmt: "UTC",
  z: "UTC",
  cst: "Asia/Shanghai",
  "utc+8": "Asia/Shanghai",
  beijing: "Asia/Shanghai",
  pt: "America/Los_Angeles",
  pst: "America/Los_Angeles",
  pdt: "America/Los_Angeles",
  pacific: "America/Los_Angeles",
};
const dayFormatters = new Map();

export function resolveTimeZone(tz) {
  const raw = String(tz || "UTC").trim();
  return TZ_ALIASES[raw.toLowerCase()] || raw;
}

/** Calendar day (YYYY-MM-DD) of an epoch-ms instant in an IANA time zone. */
export function dayInTimeZone(tsMs, timeZone = "UTC") {
  const zone = resolveTimeZone(timeZone);
  let f = dayFormatters.get(zone);
  if (!f) {
    f = new Intl.DateTimeFormat("en-CA", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit" });
    dayFormatters.set(zone, f);
  }
  return f.format(new Date(Number(tsMs)));
}

const DATE_ONLY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const SLASH_DATE_RE = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/;

/**
 * Bill date cell -> day in the bill time zone. Plain dates are already bill-zone days; instants
 * (ISO with time / offset, epoch seconds or ms) are converted.
 */
export function billCellToDay(cell, timeZone) {
  const s = String(cell ?? "").trim();
  if (!s) return "";
  if (DATE_ONLY_RE.test(s)) return s;
  const sl = SLASH_DATE_RE.exec(s);
  if (sl) return `${sl[3]}-${sl[1].padStart(2, "0")}-${sl[2].padStart(2, "0")}`;
  if (/^\d+(\.\d+)?$/.test(s)) {
    const n = Number(s);
    const ms = n < 1e12 ? n * 1000 : n;
    return dayInTimeZone(ms, timeZone);
  }
  // "2026-12-14 00:00:00 UTC" style
  const iso = s.replace(/ UTC$/i, "Z").replace(/^(\d{4}-\d{2}-\d{2}) (\d)/, "$1T$2");
  const ms = Date.parse(/[zZ]|[+-]\d{2}:?\d{2}$/.test(iso) ? iso : `${iso}Z`);
  return Number.isFinite(ms) ? dayInTimeZone(ms, /[zZ]|[+-]\d{2}:?\d{2}$/.test(iso) ? timeZone : "UTC") : "";
}

// ---------------------------------------------------------------------------
// Model keys
// ---------------------------------------------------------------------------

/**
 * Canonical reconciliation key for a model id or a human-readable billing name:
 * "Claude Sonnet 4" -> "claude-sonnet-4", "claude-3-5-sonnet-20241022" -> "claude-3-5-sonnet",
 * "Gemini 2.5 Pro" -> "gemini-2.5-pro", "gemini-2.0-flash-001" -> "gemini-2.0-flash",
 * "gpt-4o-2024-08-06" -> "gpt-4o", "models/gemini-2.5-flash-preview-05-20" -> "gemini-2.5-flash".
 */
export function reconcileModelKey(raw) {
  let s = String(raw ?? "").trim().toLowerCase();
  if (!s) return "unknown";
  s = s.replace(/\s+/g, "-");
  s = normalizeModel(s);
  s = s
    .replace(/-latest$/, "")
    .replace(/-preview(?:-\d{2}-\d{2})?$/, "")
    .replace(/-exp(?:-\d{2}-\d{2})?$/, "")
    .replace(/-\d{3}$/, "");
  return s || "unknown";
}

function familyOf(key) {
  return getModelRate(key).display;
}

// ---------------------------------------------------------------------------
// Bill parsing
// ---------------------------------------------------------------------------

export const BILL_SOURCES = {
  anthropic: { label: "Anthropic Console", timeZone: "UTC" },
  openai: { label: "OpenAI Usage", timeZone: "UTC" },
  gcp: { label: "Google Cloud Billing", timeZone: "America/Los_Angeles" },
};

const COL = {
  date: ["usage_date_utc", "usage_date", "date", "day", "start_time", "starting_at", "bucket_start_time", "usage_start_time", "usage_start_date", "interval_start", "start_date"],
  model: ["model", "model_version", "model_name", "model_id"],
  lineItem: ["line_item", "lineitem"],
  sku: ["sku_description", "sku", "sku_name"],
  service: ["service_description", "service", "service_name"],
  cost: ["cost_usd", "cost", "amount_value", "amount_usd", "amount", "cost_in_usd", "total_cost", "usd"],
  currency: ["currency", "amount_currency", "cost_currency"],
  tokenType: ["token_type", "usage_type_detail", "type"],
  quantity: ["usage_quantity", "quantity", "tokens", "usage_amount", "usage", "token_count"],
  unit: ["usage_unit", "unit", "usage_amount_unit"],
  input: ["uncached_input_tokens", "input_uncached_tokens", "input_tokens", "prompt_tokens", "n_context_tokens_total"],
  cacheRead: ["cache_read_input_tokens", "input_cached_tokens", "cached_input_tokens", "cache_read_tokens", "n_cached_context_tokens_total"],
  cacheWrite5m: ["cache_creation_5m_input_tokens", "cache_write_5m_tokens", "ephemeral_5m_input_tokens", "cache_creation_input_tokens", "cache_write_tokens"],
  cacheWrite1h: ["cache_creation_1h_input_tokens", "cache_write_1h_tokens", "ephemeral_1h_input_tokens"],
  output: ["output_tokens", "completion_tokens", "n_generated_tokens_total"],
};

function pick(row, names) {
  for (const n of names) if (row[n] !== undefined && row[n] !== "") return row[n];
  return undefined;
}

function num(v) {
  if (v === undefined || v === null || v === "") return 0;
  const n = Number(String(v).replace(/[$,\s]/g, ""));
  return Number.isFinite(n) ? n : 0;
}

/** Map a free-text token-type label to a hub bucket. */
export function tokenBucketFromLabel(label) {
  const s = String(label ?? "").toLowerCase();
  if (!s) return null;
  if (/output|completion|generated/.test(s)) return "output";
  if (/uncached|non[\s_-]*cached|cache[\s_-]*miss/.test(s)) return "input";
  if (/cache[\s_-]*(?:read|hit)|cached|cache[\s_-]*content/.test(s)) return "cacheRead";
  if (/(?:cache[\s_-]*(?:write|creation)).*(?:1h|1[\s_-]*hour|60)/.test(s)) return "cacheWrite1h";
  if (/cache[\s_-]*(?:write|creation)/.test(s)) return "cacheWrite5m";
  if (/input|prompt|context/.test(s)) return "input";
  return null;
}

const GCP_MODEL_RE = /gemini[\s-]*(\d+(?:\.\d+)?)[\s-]*(pro|flash[\s-]*lite|flash|ultra|nano)?/i;

/** "Gemini 2.5 Pro Input token count" -> "gemini-2.5-pro". */
export function gcpSkuToModel(sku) {
  const m = GCP_MODEL_RE.exec(String(sku ?? ""));
  if (!m) return "";
  const tier = (m[2] || "").toLowerCase().replace(/[\s-]+/g, "-");
  return `gemini-${m[1]}${tier ? `-${tier}` : ""}`;
}

function emptyTokens() {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0 };
}

export function detectBillSource(rows) {
  const keys = new Set(rows.slice(0, 5).flatMap((r) => Object.keys(r)));
  if (keys.has("sku_description") || keys.has("service_description")) return "gcp";
  if (keys.has("line_item") || keys.has("input_cached_tokens") || keys.has("num_model_requests") || keys.has("amount_value")) return "openai";
  return "anthropic";
}

function flattenGcpJson(o) {
  const service = o.service && typeof o.service === "object" ? o.service.description : o.service_description;
  const sku = o.sku && typeof o.sku === "object" ? o.sku.description : o.sku_description;
  const usage = o.usage && typeof o.usage === "object" ? o.usage : {};
  return {
    service_description: service ?? "",
    sku_description: sku ?? "",
    usage_start_time: o.usage_start_time ?? o.usage_start_date ?? "",
    cost: o.cost ?? "",
    currency: o.currency ?? "",
    usage_amount: usage.amount ?? o.usage_amount ?? "",
    usage_unit: usage.unit ?? o.usage_unit ?? "",
  };
}

function textToRows(input) {
  if (Array.isArray(input)) return input.map((o) => (o && typeof o === "object" ? normalizeKeys(o) : {}));
  const s = String(input ?? "").trim().replace(/^\uFEFF/, "");
  if (s.startsWith("[")) {
    try {
      return JSON.parse(s).map((o) => normalizeKeys(o));
    } catch {
      return [];
    }
  }
  if (s.startsWith("{")) {
    const out = [];
    for (const line of s.split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        out.push(normalizeKeys(JSON.parse(line)));
      } catch {
        // skip malformed JSONL rows
      }
    }
    return out;
  }
  return csvToObjects(s);
}

function normalizeKeys(o) {
  if (!o || typeof o !== "object") return {};
  if (o.sku && typeof o.sku === "object") return flattenGcpJson(o);
  const out = {};
  for (const [k, v] of Object.entries(o)) out[normalizeHeader(k)] = v;
  return out;
}

/**
 * Parse a billing export into normalized rows:
 *   { day, model, rawModel, costUsd, tokens: {input, output, cacheRead, cacheWrite5m, cacheWrite1h} | null }
 * aggregated per (day, model). `source` "auto" detects Anthropic / OpenAI / GCP from columns.
 */
export function parseBillExport(input, { source = "auto", timeZone } = {}) {
  const rows = textToRows(input);
  const src = source === "auto" ? detectBillSource(rows) : source;
  if (!BILL_SOURCES[src]) throw new Error(`unknown bill source: ${source}`);
  const tz = resolveTimeZone(timeZone || BILL_SOURCES[src].timeZone);
  const warnings = [];
  const agg = new Map();
  let skipped = 0;
  rows.forEach((r, idx) => {
    const dateCell = pick(r, COL.date);
    const day = billCellToDay(dateCell, tz);
    let model = pick(r, COL.model) ?? "";
    let bucketHint = null;
    if (src === "openai" && !model && pick(r, COL.lineItem) !== undefined) {
      // cost export: "gpt-4o-2024-08-06, cached input"
      const [m, kind] = String(pick(r, COL.lineItem)).split(/,\s*/);
      model = m;
      bucketHint = tokenBucketFromLabel(kind || "");
    }
    if (src === "gcp") {
      const service = String(pick(r, COL.service) ?? "");
      const sku = String(pick(r, COL.sku) ?? "");
      if (service && !/gemini|vertex|generative/i.test(service) && !/gemini/i.test(sku)) {
        skipped++;
        return;
      }
      model = model || gcpSkuToModel(sku);
      bucketHint = tokenBucketFromLabel(sku.replace(GCP_MODEL_RE, ""));
    }
    if (!day || !model) {
      skipped++;
      if (warnings.length < 20) warnings.push(`row ${idx + 2}: missing ${day ? "model" : "date"}`);
      return;
    }
    const currency = String(pick(r, COL.currency) ?? "").trim().toUpperCase();
    if (currency && currency !== "USD") {
      skipped++;
      if (warnings.length < 20) warnings.push(`row ${idx + 2}: non-USD currency ${currency} skipped`);
      return;
    }
    const key = reconcileModelKey(model);
    const k = `${day}\u0000${key}`;
    let a = agg.get(k);
    if (!a) {
      a = { day, model: key, rawModel: String(model).trim(), costUsd: 0, tokens: emptyTokens(), hasTokens: false };
      agg.set(k, a);
    }
    a.costUsd += num(pick(r, COL.cost));

    const tokenTypeLabel = pick(r, COL.tokenType);
    const bucket = bucketHint || (tokenTypeLabel !== undefined ? tokenBucketFromLabel(tokenTypeLabel) : null);
    if (bucket) {
      // long format: one row per token type with a quantity column
      let qty = num(pick(r, COL.quantity));
      const unit = String(pick(r, COL.unit) ?? "").toLowerCase();
      if (/million|1m\b|mtok/.test(unit)) qty *= 1e6;
      else if (/thousand|1k\b|ktok/.test(unit)) qty *= 1e3;
      if (qty > 0) {
        a.tokens[bucket] += Math.round(qty);
        a.hasTokens = true;
      }
    } else {
      const wide = {
        input: num(pick(r, COL.input)),
        cacheRead: num(pick(r, COL.cacheRead)),
        cacheWrite5m: num(pick(r, COL.cacheWrite5m)),
        cacheWrite1h: num(pick(r, COL.cacheWrite1h)),
        output: num(pick(r, COL.output)),
      };
      // OpenAI usage exports report input_tokens INCLUDING input_cached_tokens
      if (src === "openai") wide.input = Math.max(0, wide.input - wide.cacheRead);
      if (Object.values(wide).some((v) => v > 0)) {
        for (const [b, v] of Object.entries(wide)) a.tokens[b] += Math.round(v);
        a.hasTokens = true;
      }
    }
  });
  const out = [...agg.values()].map((a) => ({
    day: a.day,
    model: a.model,
    rawModel: a.rawModel,
    costUsd: round8(a.costUsd),
    tokens: a.hasTokens ? a.tokens : null,
  }));
  out.sort((x, y) => (x.day === y.day ? x.model.localeCompare(y.model) : x.day.localeCompare(y.day)));
  return { source: src, timeZone: tz, rows: out, skippedRows: skipped, warnings };
}

// ---------------------------------------------------------------------------
// Reconciliation
// ---------------------------------------------------------------------------

export const REASONS = {
  within_tolerance: "Within tolerance",
  missing_local: "Billed but not collected locally (missing device / source / account)",
  missing_bill: "Collected locally but absent from bill (other account / key, or free usage)",
  timezone_shift: "Usage shifted across a day boundary (time-zone misalignment)",
  model_alias: "Matched through model family alias (different id spelling)",
  fallback_pricing: "Local cost uses a fallback (unpriced) rate",
  cache_split_mismatch: "Same prompt volume, different cache read/write split",
  token_mismatch: "Token volume differs (missing or duplicated local events)",
  rate_mismatch: "Same tokens, different price (local price table vs billed rate)",
};

function aggregateLocal(events, timeZone) {
  const agg = new Map();
  for (const ev of events || []) {
    if (!ev || typeof ev !== "object") continue;
    const ts = Number(ev.ts);
    if (!Number.isFinite(ts)) continue;
    const day = dayInTimeZone(ts, timeZone);
    const rawModel = ev.raw_model || ev.canonical_model || "unknown";
    if (rawModel === "<synthetic>" || ev.canonical_model === "<synthetic>") continue;
    const key = reconcileModelKey(rawModel);
    const k = `${day}\u0000${key}`;
    let a = agg.get(k);
    if (!a) {
      a = { day, model: key, costUsd: 0, fallbackCostUsd: 0, events: 0, tokens: emptyTokens() };
      agg.set(k, a);
    }
    const cost = Number(ev.cost_usd) || 0;
    a.costUsd += cost;
    a.events += 1;
    a.tokens.input += Number(ev.input_tokens) || 0;
    a.tokens.output += Number(ev.output_tokens) || 0;
    a.tokens.cacheRead += Number(ev.cache_read_tokens) || 0;
    a.tokens.cacheWrite5m += Number(ev.cache_create_5m_tokens) || 0;
    a.tokens.cacheWrite1h += Number(ev.cache_create_1h_tokens) || 0;
    if (getModelRate(rawModel, ev.provider || "").isFallback) a.fallbackCostUsd += cost;
  }
  return agg;
}

const sumTokens = (t) => (t ? t.input + t.output + t.cacheRead + t.cacheWrite5m + t.cacheWrite1h : 0);
const promptTokens = (t) => (t ? t.input + t.cacheRead + t.cacheWrite5m + t.cacheWrite1h : 0);

function within(a, b, rel, abs) {
  return Math.abs(a - b) <= Math.max(abs, rel * Math.max(Math.abs(a), Math.abs(b)));
}

/**
 * Reconcile local events against parsed bill rows.
 * Options: timeZone (bill zone; default from bill), absTolUsd (0.01), relTol (0.01), tokenRelTol (0.01).
 */
export function reconcile(events, bill, opts = {}) {
  const billRows = Array.isArray(bill) ? bill : bill?.rows || [];
  const timeZone = resolveTimeZone(opts.timeZone || (Array.isArray(bill) ? "UTC" : bill?.timeZone) || "UTC");
  const absTol = opts.absTolUsd ?? 0.01;
  const relTol = opts.relTol ?? 0.01;
  const tokTol = opts.tokenRelTol ?? 0.01;

  const local = aggregateLocal(events, timeZone);
  const billMap = new Map(billRows.map((r) => [`${r.day}\u0000${r.model}`, r]));
  const keys = new Set([...local.keys(), ...billMap.keys()]);
  const rows = [];
  const used = new Set();

  for (const k of keys) {
    if (used.has(k)) continue;
    const l = local.get(k);
    const b = billMap.get(k);
    if (l && b) {
      rows.push({ day: l.day, model: l.model, local: l, bill: b, aliasOf: null });
      used.add(k);
    }
  }
  // Second pass: pair leftovers on the same day by pricing family (e.g. "claude-3-7-sonnet" vs bill "claude-sonnet-3-7")
  const leftoverLocal = [...local.entries()].filter(([k]) => !used.has(k));
  const leftoverBill = [...billMap.entries()].filter(([k]) => !used.has(k));
  for (const [bk, b] of leftoverBill) {
    const fam = familyOf(b.model);
    const match = leftoverLocal.find(([lk, l]) => !used.has(lk) && l.day === b.day && familyOf(l.model) === fam && !getModelRate(b.model).isFallback);
    if (match) {
      const [lk, l] = match;
      used.add(lk);
      used.add(bk);
      rows.push({ day: b.day, model: b.model, local: l, bill: b, aliasOf: l.model });
    }
  }
  for (const [k, l] of local) if (!used.has(k)) rows.push({ day: l.day, model: l.model, local: l, bill: null, aliasOf: null });
  for (const [k, b] of billMap) if (!used.has(k)) rows.push({ day: b.day, model: b.model, local: null, bill: b, aliasOf: null });

  const out = rows.map(({ day, model, local: l, bill: b, aliasOf }) => {
    const localCost = round8(l ? l.costUsd : 0);
    const billCost = round8(b ? b.costUsd : 0);
    const diff = round8(localCost - billCost);
    const pct = billCost !== 0 ? round8((diff / billCost) * 100) : localCost === 0 ? 0 : null;
    const ok = within(localCost, billCost, relTol, absTol);
    const reasons = [];
    if (!l) reasons.push("missing_local");
    else if (!b) {
      reasons.push("missing_bill");
      if (l.fallbackCostUsd > 0) reasons.push("fallback_pricing");
    }
    else {
      if (aliasOf) reasons.push("model_alias");
      if (!ok) {
        if (l.fallbackCostUsd > 0) reasons.push("fallback_pricing");
        if (b.tokens) {
          const sameTotal = within(sumTokens(l.tokens), sumTokens(b.tokens), tokTol, 0);
          const samePrompt = within(promptTokens(l.tokens), promptTokens(b.tokens), tokTol, 0);
          const sameSplit =
            within(l.tokens.input, b.tokens.input, tokTol, 0) &&
            within(l.tokens.cacheRead, b.tokens.cacheRead, tokTol, 0) &&
            within(l.tokens.cacheWrite5m + l.tokens.cacheWrite1h, b.tokens.cacheWrite5m + b.tokens.cacheWrite1h, tokTol, 0);
          if (samePrompt && !sameSplit) reasons.push("cache_split_mismatch");
          else if (!sameTotal || !samePrompt) reasons.push("token_mismatch");
          else if (l.fallbackCostUsd === 0) reasons.push("rate_mismatch");
        } else if (l.fallbackCostUsd === 0) {
          reasons.push("rate_mismatch");
        }
      }
    }
    if (ok && l && b && !reasons.length) reasons.push("within_tolerance");
    return {
      day,
      model,
      local_model: aliasOf || (l ? l.model : null),
      local_cost_usd: localCost,
      bill_cost_usd: billCost,
      diff_usd: diff,
      diff_pct: pct,
      within_tolerance: ok,
      local_events: l ? l.events : 0,
      local_fallback_cost_usd: round8(l ? l.fallbackCostUsd : 0),
      local_tokens: l ? { ...l.tokens } : null,
      bill_tokens: b && b.tokens ? { ...b.tokens } : null,
      reasons,
      primary_reason: reasons.find((r) => r !== "model_alias") || reasons[0],
    };
  });

  // Time-zone shift: opposite-signed differences on adjacent days for the same model largely cancel
  const byModel = new Map();
  for (const r of out) {
    if (!byModel.has(r.model)) byModel.set(r.model, []);
    byModel.get(r.model).push(r);
  }
  const nextDay = (d) => new Date(Date.parse(`${d}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
  for (const list of byModel.values()) {
    const byDay = new Map(list.map((r) => [r.day, r]));
    for (const r of list) {
      const n = byDay.get(nextDay(r.day));
      if (!n || r.within_tolerance || n.within_tolerance) continue;
      if (Math.sign(r.diff_usd) === Math.sign(n.diff_usd)) continue;
      const big = Math.max(Math.abs(r.diff_usd), Math.abs(n.diff_usd));
      if (Math.abs(r.diff_usd + n.diff_usd) <= 0.25 * big) {
        for (const x of [r, n]) {
          if (!x.reasons.includes("timezone_shift")) x.reasons.unshift("timezone_shift");
          x.primary_reason = "timezone_shift";
        }
      }
    }
  }

  out.sort((a, b) => (a.day === b.day ? Math.abs(b.diff_usd) - Math.abs(a.diff_usd) || a.model.localeCompare(b.model) : a.day.localeCompare(b.day)));
  const localTotal = round8(out.reduce((s, r) => s + r.local_cost_usd, 0));
  const billTotal = round8(out.reduce((s, r) => s + r.bill_cost_usd, 0));
  const reasonAgg = new Map();
  for (const r of out) {
    if (r.primary_reason === "within_tolerance") continue;
    const a = reasonAgg.get(r.primary_reason) || { reason: r.primary_reason, rows: 0, abs_diff_usd: 0 };
    a.rows += 1;
    a.abs_diff_usd = round8(a.abs_diff_usd + Math.abs(r.diff_usd));
    reasonAgg.set(r.primary_reason, a);
  }
  const topReasons = [...reasonAgg.values()]
    .sort((a, b) => b.abs_diff_usd - a.abs_diff_usd || b.rows - a.rows)
    .map((a) => ({ ...a, description: REASONS[a.reason] || a.reason }));
  const fallbackModels = [...new Set(out.filter((r) => r.local_fallback_cost_usd > 0).map((r) => r.local_model))];

  return {
    time_zone: timeZone,
    summary: {
      local_cost_usd: localTotal,
      bill_cost_usd: billTotal,
      diff_usd: round8(localTotal - billTotal),
      diff_pct: billTotal ? round8(((localTotal - billTotal) / billTotal) * 100) : null,
      rows: out.length,
      rows_within_tolerance: out.filter((r) => r.within_tolerance && r.primary_reason === "within_tolerance").length,
      rows_with_issues: out.filter((r) => r.primary_reason !== "within_tolerance").length,
      fallback_priced_models: fallbackModels,
    },
    top_reasons: topReasons,
    rows: out,
  };
}

/** Parse a bill export and reconcile in one call. */
export function reconcileWithExport(events, billInput, opts = {}) {
  const bill = parseBillExport(billInput, opts);
  const report = reconcile(events, bill, { ...opts, timeZone: opts.timeZone || bill.timeZone });
  report.bill_source = bill.source;
  report.bill_warnings = bill.warnings;
  report.bill_skipped_rows = bill.skippedRows;
  return report;
}

// ---------------------------------------------------------------------------
// Markdown
// ---------------------------------------------------------------------------

const mdEscape = (s) => String(s ?? "").replace(/\|/g, "\\|").replace(/[\r\n]+/g, " ");
const usd = (n) => (n < 0 ? "-$" : "$") + Math.abs(n).toFixed(4);
const pctStr = (p) => (p === null || p === undefined ? "n/a" : `${p > 0 ? "+" : ""}${p.toFixed(2)}%`);

/** Paste-ready Markdown reconciliation table. */
export function reconcileToMarkdown(report, { maxRows = 200, title = "Billing reconciliation" } = {}) {
  const s = report.summary;
  const lines = [];
  lines.push(`### ${mdEscape(title)}`, "");
  lines.push(`Time zone: \`${mdEscape(report.time_zone)}\`${report.bill_source ? ` · Bill source: \`${mdEscape(report.bill_source)}\`` : ""}`, "");
  lines.push("| Local | Bill | Δ | Δ % | Rows | Issues |", "|---:|---:|---:|---:|---:|---:|");
  lines.push(`| ${usd(s.local_cost_usd)} | ${usd(s.bill_cost_usd)} | ${usd(s.diff_usd)} | ${pctStr(s.diff_pct)} | ${s.rows} | ${s.rows_with_issues} |`, "");
  if (report.top_reasons.length) {
    lines.push("| Top reason | Rows | Abs Δ $ |", "|---|---:|---:|");
    for (const r of report.top_reasons) lines.push(`| ${mdEscape(r.description)} | ${r.rows} | ${usd(r.abs_diff_usd)} |`);
    lines.push("");
  }
  lines.push("| Day | Model | Local $ | Bill $ | Δ $ | Δ % | Reason |", "|---|---|---:|---:|---:|---:|---|");
  for (const r of report.rows.slice(0, maxRows)) {
    const model = r.local_model && r.local_model !== r.model ? `${r.model} ← ${r.local_model}` : r.model;
    lines.push(
      `| ${mdEscape(r.day)} | ${mdEscape(model)} | ${usd(r.local_cost_usd)} | ${usd(r.bill_cost_usd)} | ${usd(r.diff_usd)} | ${pctStr(r.diff_pct)} | ${mdEscape(r.reasons.join(", "))} |`,
    );
  }
  if (report.rows.length > maxRows) lines.push("", `_${report.rows.length - maxRows} more rows omitted._`);
  return lines.join("\n") + "\n";
}
