// Billing reconciliation engine tests (src/reconcile.mjs).
import assert from "node:assert/strict";
import test from "node:test";

import { calculateCostUsd } from "../src/pricing.mjs";
import {
  BILL_SOURCES,
  REASONS,
  billCellToDay,
  csvToObjects,
  dayInTimeZone,
  detectBillSource,
  gcpSkuToModel,
  normalizeHeader,
  parseBillExport,
  parseCsv,
  reconcile,
  reconcileModelKey,
  reconcileToMarkdown,
  reconcileWithExport,
  resolveTimeZone,
  tokenBucketFromLabel,
} from "../src/reconcile.mjs";

function ev(ts, model, { i = 0, o = 0, cr = 0, cw5 = 0, cw1 = 0, provider = "" } = {}) {
  const c = calculateCostUsd({ model, providerHint: provider, inputTokens: i, outputTokens: o, cacheReadTokens: cr, cacheCreate5mTokens: cw5, cacheCreate1hTokens: cw1 });
  return {
    ts: Date.parse(ts),
    raw_model: model,
    canonical_model: c.canonicalModel,
    provider: c.provider,
    input_tokens: i,
    output_tokens: o,
    cache_read_tokens: cr,
    cache_create_5m_tokens: cw5,
    cache_create_1h_tokens: cw1,
    cost_usd: c.costUsd,
  };
}
const byKey = (rep, day, model) => rep.rows.find((r) => r.day === day && r.model === model);

// ---------------- CSV ----------------

test("csv: quoted fields, escaped quotes, embedded newlines and commas", () => {
  assert.deepEqual(parseCsv('a,b,c\n"x, y","say ""hi""","multi\nline"\n'), [
    ["a", "b", "c"],
    ["x, y", 'say "hi"', "multi\nline"],
  ]);
});

test("csv: CRLF, CR and LF line endings plus BOM", () => {
  assert.deepEqual(parseCsv("﻿a,b\r\n1,2\r3,4\n5,6"), [["a", "b"], ["1", "2"], ["3", "4"], ["5", "6"]]);
});

test("csv: empty lines skipped, empty fields preserved, trailing comma", () => {
  assert.deepEqual(parseCsv("a,b,c\n\n1,,3\n4,5,\n"), [["a", "b", "c"], ["1", "", "3"], ["4", "5", ""]]);
});

test("csv: unterminated quote consumes to EOF without throwing", () => {
  assert.deepEqual(parseCsv('a\n"unterminated,x'), [["a"], ["unterminated,x"]]);
});

test("csv: headers are normalized", () => {
  assert.equal(normalizeHeader("Cost ($)"), "cost");
  assert.equal(normalizeHeader(" Usage start date "), "usage_start_date");
  assert.equal(normalizeHeader("SKU Description"), "sku_description");
  assert.equal(normalizeHeader("cost (USD)"), "cost");
  assert.deepEqual(csvToObjects("Model,Cost ($)\nx,1"), [{ model: "x", cost: "1" }]);
});

// ---------------- time zones ----------------

test("tz: aliases resolve to IANA zones", () => {
  assert.equal(resolveTimeZone("CST"), "Asia/Shanghai");
  assert.equal(resolveTimeZone("utc"), "UTC");
  assert.equal(resolveTimeZone("PT"), "America/Los_Angeles");
  assert.equal(resolveTimeZone("Europe/Berlin"), "Europe/Berlin");
});

test("tz: the same instant falls on different days in UTC, CST and Pacific time", () => {
  const t = Date.parse("2026-12-14T20:00:00Z");
  assert.equal(dayInTimeZone(t, "UTC"), "2026-12-14");
  assert.equal(dayInTimeZone(t, "CST"), "2026-12-15");
  assert.equal(dayInTimeZone(Date.parse("2026-12-15T05:00:00Z"), "PT"), "2026-12-14");
});

test("tz: Pacific daylight-saving boundaries are honoured", () => {
  assert.equal(dayInTimeZone(Date.parse("2026-07-01T06:30:00Z"), "America/Los_Angeles"), "2026-06-30");
  assert.equal(dayInTimeZone(Date.parse("2026-07-01T07:30:00Z"), "America/Los_Angeles"), "2026-07-01");
});

test("tz: billCellToDay handles plain dates, US dates, ISO with offsets and epochs", () => {
  assert.equal(billCellToDay("2026-12-14", "UTC"), "2026-12-14");
  assert.equal(billCellToDay("12/4/2026", "UTC"), "2026-12-04");
  assert.equal(billCellToDay("2026-12-14T00:00:00-08:00", "America/Los_Angeles"), "2026-12-14");
  assert.equal(billCellToDay("2026-12-14T00:00:00-08:00", "UTC"), "2026-12-14");
  assert.equal(billCellToDay("2026-12-14T20:00:00Z", "CST"), "2026-12-15");
  assert.equal(billCellToDay("2026-12-14 23:00:00 UTC", "UTC"), "2026-12-14");
  assert.equal(billCellToDay(String(Date.parse("2026-12-14T12:00:00Z") / 1000), "UTC"), "2026-12-14");
  assert.equal(billCellToDay(String(Date.parse("2026-12-14T12:00:00Z")), "UTC"), "2026-12-14");
  assert.equal(billCellToDay("garbage", "UTC"), "");
  assert.equal(billCellToDay("", "UTC"), "");
});

// ---------------- model keys ----------------

test("model keys: ids and human-readable bill names converge", () => {
  const cases = [
    ["claude-3-5-sonnet-20241022", "claude-3-5-sonnet"],
    ["Claude Sonnet 4.5", "claude-sonnet-4-5"],
    ["claude-sonnet-4-5-20250929[1m]", "claude-sonnet-4-5"],
    ["us.anthropic.claude-opus-4-5-20251101-v1:0", "claude-opus-4-5"],
    ["Gemini 2.5 Pro", "gemini-2.5-pro"],
    ["gemini-2.0-flash-001", "gemini-2.0-flash"],
    ["models/gemini-2.5-flash-preview-05-20", "gemini-2.5-flash"],
    ["gpt-4o-2024-08-06", "gpt-4o"],
    ["chatgpt-4o-latest", "chatgpt-4o"],
    ["", "unknown"],
  ];
  for (const [raw, key] of cases) assert.equal(reconcileModelKey(raw), key, raw);
});

test("gcp sku -> model", () => {
  assert.equal(gcpSkuToModel("Gemini 2.5 Pro Input token count"), "gemini-2.5-pro");
  assert.equal(gcpSkuToModel("Generate content input token count Gemini 2.5 Flash Lite short input text"), "gemini-2.5-flash-lite");
  assert.equal(gcpSkuToModel("Gemini 3 Flash Output tokens"), "gemini-3-flash");
  assert.equal(gcpSkuToModel("N1 Predefined Instance Core"), "");
});

test("token bucket labels", () => {
  assert.equal(tokenBucketFromLabel("output"), "output");
  assert.equal(tokenBucketFromLabel("Input (cache read)"), "cacheRead");
  assert.equal(tokenBucketFromLabel("cached input"), "cacheRead");
  assert.equal(tokenBucketFromLabel("cache_creation_1h"), "cacheWrite1h");
  assert.equal(tokenBucketFromLabel("cache write"), "cacheWrite5m");
  assert.equal(tokenBucketFromLabel("uncached input"), "input");
  assert.equal(tokenBucketFromLabel("Cached content storage"), "cacheRead");
  assert.equal(tokenBucketFromLabel("web search"), null);
});

// ---------------- bill parsing ----------------

const ANTHROPIC_WIDE = `usage_date_utc,model,workspace,uncached_input_tokens,cache_read_input_tokens,cache_creation_5m_input_tokens,cache_creation_1h_input_tokens,output_tokens,cost_usd
2026-12-14,claude-haiku-4-5-20251001,Default,1000000,2000000,100000,50000,200000,2.425
2026-12-14,claude-haiku-4-5-20251001,Other,0,0,0,0,0,0.5
2026-12-15,claude-opus-4-5-20251101,Default,100000,0,0,0,10000,0.75
`;

test("bill: Anthropic wide CSV aggregates workspaces per day+model", () => {
  const b = parseBillExport(ANTHROPIC_WIDE);
  assert.equal(b.source, "anthropic");
  assert.equal(b.timeZone, "UTC");
  assert.equal(b.rows.length, 2);
  const r = b.rows[0];
  assert.deepEqual([r.day, r.model, r.costUsd], ["2026-12-14", "claude-haiku-4-5", 2.925]);
  assert.deepEqual(r.tokens, { input: 1000000, output: 200000, cacheRead: 2000000, cacheWrite5m: 100000, cacheWrite1h: 50000 });
});

test("bill: Anthropic long format (token_type + quantity) pivots into buckets", () => {
  const csv = `date,model,token_type,usage_quantity,cost_usd
2026-12-14,claude-haiku-4-5,input,1000000,1
2026-12-14,claude-haiku-4-5,output,100000,0.5
2026-12-14,claude-haiku-4-5,cache_read,500000,0.05
2026-12-14,claude-haiku-4-5,cache_creation_1h,10000,0.02
`;
  const b = parseBillExport(csv, { source: "anthropic" });
  assert.equal(b.rows.length, 1);
  assert.deepEqual(b.rows[0].tokens, { input: 1000000, output: 100000, cacheRead: 500000, cacheWrite5m: 0, cacheWrite1h: 10000 });
  assert.equal(b.rows[0].costUsd, 1.57);
});

test("bill: OpenAI usage CSV subtracts cached tokens from input and converts epoch start_time", () => {
  const start = Date.parse("2026-12-14T00:00:00Z") / 1000;
  const b = parseBillExport(`start_time,end_time,model,input_tokens,input_cached_tokens,output_tokens,num_model_requests\n${start},${start + 86400},gpt-4o-2024-08-06,1000,400,50,3\n`);
  assert.equal(b.source, "openai");
  assert.deepEqual(b.rows[0].tokens, { input: 600, output: 50, cacheRead: 400, cacheWrite5m: 0, cacheWrite1h: 0 });
  assert.equal(b.rows[0].day, "2026-12-14");
});

test("bill: OpenAI cost CSV line_item rows sum into the model; non-USD rows skipped", () => {
  const start = Date.parse("2026-12-14T00:00:00Z") / 1000;
  const b = parseBillExport(
    `start_time,end_time,amount_value,amount_currency,line_item\n${start},0,1.25,usd,"gpt-5, input"\n${start},0,0.5,usd,"gpt-5, cached input"\n${start},0,3,usd,"gpt-5, output"\n${start},0,9,eur,"gpt-5, output"\n`,
  );
  assert.equal(b.rows.length, 1);
  assert.equal(b.rows[0].costUsd, 4.75);
  assert.equal(b.skippedRows, 1);
  assert.match(b.warnings[0], /non-USD/);
});

const GCP_CSV = `Service description,SKU description,Usage start date,Cost ($),Usage amount,Usage unit
Vertex AI,Gemini 2.5 Pro Input token count,2026-12-14T00:00:00-08:00,1.25,1000000,count
Vertex AI,Gemini 2.5 Pro Output token count,2026-12-14T00:00:00-08:00,10,1000000,count
Vertex AI,Gemini 2.5 Pro Cached input token count,2026-12-14T00:00:00-08:00,0.125,1000000,count
Compute Engine,N1 Predefined Instance Core,2026-12-14T00:00:00-08:00,5,24,hour
`;

test("bill: GCP CSV maps SKUs to models and buckets in Pacific time; skips non-AI services", () => {
  const b = parseBillExport(GCP_CSV);
  assert.equal(b.source, "gcp");
  assert.equal(b.timeZone, "America/Los_Angeles");
  assert.equal(b.rows.length, 1);
  assert.equal(b.rows[0].model, "gemini-2.5-pro");
  assert.equal(b.rows[0].costUsd, 11.375);
  assert.deepEqual(b.rows[0].tokens, { input: 1000000, output: 1000000, cacheRead: 1000000, cacheWrite5m: 0, cacheWrite1h: 0 });
  assert.equal(b.skippedRows, 1);
});

test("bill: GCP BigQuery JSON array and NDJSON exports", () => {
  const recs = [
    { service: { description: "Vertex AI" }, sku: { description: "Gemini 3 Pro Input token count" }, usage_start_time: "2026-12-14T08:00:00Z", cost: 2, currency: "USD", usage: { amount: 1, unit: "1 million tokens" } },
    { service: { description: "Vertex AI" }, sku: { description: "Gemini 3 Pro Output token count" }, usage_start_time: "2026-12-14T08:00:00Z", cost: 1.2, currency: "USD", usage: { amount: 100000, unit: "count" } },
  ];
  for (const input of [JSON.stringify(recs), recs.map((r) => JSON.stringify(r)).join("\n")]) {
    const b = parseBillExport(input, { source: "gcp" });
    assert.equal(b.rows.length, 1);
    assert.equal(b.rows[0].day, "2026-12-14");
    assert.equal(b.rows[0].tokens.input, 1000000);
    assert.equal(b.rows[0].tokens.output, 100000);
    assert.equal(b.rows[0].costUsd, 3.2);
  }
});

test("bill: auto-detection by columns", () => {
  assert.equal(detectBillSource([{ sku_description: "x" }]), "gcp");
  assert.equal(detectBillSource([{ line_item: "x" }]), "openai");
  assert.equal(detectBillSource([{ usage_date_utc: "x" }]), "anthropic");
  assert.deepEqual(Object.keys(BILL_SOURCES).sort(), ["anthropic", "gcp", "openai"]);
});

test("bill: rows missing date or model are skipped with warnings; unknown source throws", () => {
  const b = parseBillExport("date,model,cost_usd\n,claude-opus-4-5,1\n2026-12-14,,1\n2026-12-14,claude-opus-4-5,1\n", { source: "anthropic" });
  assert.equal(b.rows.length, 1);
  assert.equal(b.skippedRows, 2);
  assert.equal(b.warnings.length, 2);
  assert.throws(() => parseBillExport("a\n1", { source: "azure" }), /unknown bill source/);
});

test("bill: explicit timeZone override converts instants into that zone", () => {
  const b = parseBillExport("start_time,model,cost_usd\n2026-12-14T20:00:00Z,claude-opus-4-5,1\n", { source: "anthropic", timeZone: "CST" });
  assert.equal(b.rows[0].day, "2026-12-15");
});

test("bill: empty or garbage input yields no rows", () => {
  for (const x of ["", "   ", "[", "{bad json", "only_header\n"]) assert.deepEqual(parseBillExport(x, { source: "anthropic" }).rows, []);
});

// ---------------- reconciliation ----------------

function exactBill(events, tz = "UTC") {
  // bill = exactly what local pricing computes, grouped like a provider would
  const rows = new Map();
  for (const e of events) {
    const day = dayInTimeZone(e.ts, tz);
    const model = reconcileModelKey(e.raw_model);
    const k = `${day}|${model}`;
    const r = rows.get(k) || { day, model, rawModel: e.raw_model, costUsd: 0, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0 } };
    r.costUsd += e.cost_usd;
    r.tokens.input += e.input_tokens;
    r.tokens.output += e.output_tokens;
    r.tokens.cacheRead += e.cache_read_tokens;
    r.tokens.cacheWrite5m += e.cache_create_5m_tokens;
    r.tokens.cacheWrite1h += e.cache_create_1h_tokens;
    rows.set(k, r);
  }
  return { timeZone: tz, rows: [...rows.values()] };
}

const BASE = [
  ev("2026-12-14T03:00:00Z", "claude-sonnet-4-5-20250929", { i: 100000, o: 20000, cr: 500000, cw5: 10000 }),
  ev("2026-12-14T09:00:00Z", "claude-sonnet-4-5-20250929", { i: 50000, o: 5000 }),
  ev("2026-12-14T10:00:00Z", "gpt-5.4", { i: 200000, o: 10000, cr: 100000 }),
  ev("2026-12-15T10:00:00Z", "claude-opus-4-5-20251101", { i: 10000, o: 1000, cw1: 20000 }),
];

test("reconcile: identical data reconciles to zero with every row within tolerance", () => {
  const rep = reconcile(BASE, exactBill(BASE));
  assert.equal(rep.summary.diff_usd, 0);
  assert.equal(rep.summary.rows_with_issues, 0);
  assert.equal(rep.summary.rows, 3);
  assert.ok(rep.rows.every((r) => r.primary_reason === "within_tolerance"));
  assert.deepEqual(rep.top_reasons, []);
});

test("reconcile: totals equal the sums of row costs", () => {
  const bill = exactBill(BASE);
  bill.rows[0].costUsd += 1.23;
  const rep = reconcile(BASE, bill);
  const lsum = rep.rows.reduce((s, r) => s + r.local_cost_usd, 0);
  const bsum = rep.rows.reduce((s, r) => s + r.bill_cost_usd, 0);
  assert.ok(Math.abs(rep.summary.local_cost_usd - lsum) < 1e-8);
  assert.ok(Math.abs(rep.summary.bill_cost_usd - bsum) < 1e-8);
  assert.ok(Math.abs(rep.summary.diff_usd + 1.23) < 1e-8);
});

test("reconcile: missing_local and missing_bill rows", () => {
  const bill = exactBill(BASE);
  bill.rows.push({ day: "2026-12-15", model: "gemini-2.5-pro", rawModel: "gemini-2.5-pro", costUsd: 2, tokens: null });
  const rep = reconcile([...BASE, ev("2026-12-15T11:00:00Z", "grok-4", { i: 1000000 })], bill);
  assert.equal(byKey(rep, "2026-12-15", "gemini-2.5-pro").primary_reason, "missing_local");
  assert.equal(byKey(rep, "2026-12-15", "grok-4").primary_reason, "missing_bill");
  assert.equal(byKey(rep, "2026-12-15", "gemini-2.5-pro").diff_pct, -100);
  assert.equal(byKey(rep, "2026-12-15", "grok-4").diff_pct, null);
});

test("reconcile: rate_mismatch when tokens match but billed price differs", () => {
  const bill = exactBill(BASE);
  const row = bill.rows.find((r) => r.model === "gpt-5.4");
  row.costUsd *= 1.2;
  const r = byKey(reconcile(BASE, bill), "2026-12-14", "gpt-5.4");
  assert.equal(r.primary_reason, "rate_mismatch");
  assert.ok(Math.abs(r.diff_pct - (100 / 1.2 - 100)) < 1e-4);
});

test("reconcile: token_mismatch when local is missing events", () => {
  const bill = exactBill(BASE);
  const local = BASE.filter((e, i) => i !== 1);
  assert.equal(byKey(reconcile(local, bill), "2026-12-14", "claude-sonnet-4-5").primary_reason, "token_mismatch");
});

test("reconcile: cache_split_mismatch when prompt volume equal but split differs", () => {
  const local = [ev("2026-12-14T03:00:00Z", "claude-sonnet-4-5", { i: 100000, cr: 900000, o: 1000 })];
  const bill = exactBill([ev("2026-12-14T03:00:00Z", "claude-sonnet-4-5", { i: 100000, cw5: 900000, o: 1000 })]);
  const r = byKey(reconcile(local, bill), "2026-12-14", "claude-sonnet-4-5");
  assert.equal(r.primary_reason, "cache_split_mismatch");
  assert.ok(r.diff_usd < 0);
});

test("reconcile: fallback_pricing flagged for locally unpriced models", () => {
  const local = [ev("2026-12-14T03:00:00Z", "mystery-model-x", { i: 1000000 })];
  const bill = { timeZone: "UTC", rows: [{ day: "2026-12-14", model: "mystery-model-x", rawModel: "mystery-model-x", costUsd: 0.5, tokens: null }] };
  const rep = reconcile(local, bill);
  assert.equal(rep.rows[0].primary_reason, "fallback_pricing");
  assert.deepEqual(rep.summary.fallback_priced_models, ["mystery-model-x"]);
  assert.equal(rep.rows[0].local_fallback_cost_usd, 3);
});

test("reconcile: timezone_shift detected when bill days are offset (CST data vs UTC bill)", () => {
  // usage at 20:00 UTC on 14th + 03:00 UTC on 15th; bill grouped in CST but declared as UTC
  const local = [
    ev("2026-12-14T10:00:00Z", "claude-opus-4-5", { i: 100000 }),
    ev("2026-12-14T20:00:00Z", "claude-opus-4-5", { i: 400000 }),
    ev("2026-12-15T10:00:00Z", "claude-opus-4-5", { i: 100000 }),
  ];
  const cstBill = exactBill(local, "Asia/Shanghai");
  const rep = reconcile(local, { timeZone: "UTC", rows: cstBill.rows });
  const shifted = rep.rows.filter((r) => r.primary_reason === "timezone_shift");
  assert.equal(shifted.length, 2);
  assert.ok(Math.abs(rep.summary.diff_usd) < 1e-8, "total still agrees");
});

test("reconcile: aligning the time zone removes the shift entirely", () => {
  const local = [ev("2026-12-14T20:00:00Z", "claude-opus-4-5", { i: 400000 }), ev("2026-12-15T10:00:00Z", "claude-opus-4-5", { i: 100000 })];
  const rep = reconcile(local, exactBill(local, "Asia/Shanghai"));
  assert.equal(rep.time_zone, "Asia/Shanghai");
  assert.equal(rep.summary.rows_with_issues, 0);
});

test("reconcile: model_alias pairs family-equivalent spellings on the same day", () => {
  // Bill names the family snapshot differently from the locally logged id (same price family)
  const local = [ev("2026-12-14T03:00:00Z", "claude-sonnet-4-5-20250929", { i: 100000 })];
  const bill = { timeZone: "UTC", rows: [{ day: "2026-12-14", model: "claude-sonnet-4-0", rawModel: "claude-sonnet-4-0", costUsd: 0.3, tokens: null }] };
  const rep = reconcile(local, bill);
  assert.equal(rep.rows.length, 1);
  assert.ok(rep.rows[0].reasons.includes("model_alias"));
  assert.equal(rep.rows[0].local_model, "claude-sonnet-4-5");
  assert.equal(rep.rows[0].within_tolerance, true);
});

test("reconcile: tolerance options control classification", () => {
  const bill = exactBill(BASE);
  bill.rows[0].costUsd += 0.004;
  assert.equal(reconcile(BASE, bill).rows.find((r) => r.model === bill.rows[0].model && r.day === bill.rows[0].day).within_tolerance, true);
  assert.equal(reconcile(BASE, bill, { absTolUsd: 0.001, relTol: 0 }).rows.find((r) => r.model === bill.rows[0].model && r.day === bill.rows[0].day).within_tolerance, false);
});

test("reconcile: top_reasons sorted by absolute $ impact", () => {
  const bill = exactBill(BASE);
  bill.rows.push({ day: "2026-12-16", model: "o3", rawModel: "o3", costUsd: 50, tokens: null });
  bill.rows.find((r) => r.model === "gpt-5.4").costUsd += 1;
  const rep = reconcile(BASE, bill);
  assert.equal(rep.top_reasons[0].reason, "missing_local");
  assert.equal(rep.top_reasons[0].abs_diff_usd, 50);
  assert.ok(rep.top_reasons.every((r) => REASONS[r.reason] === r.description));
});

test("reconcile: synthetic and malformed events are ignored", () => {
  const rep = reconcile([null, 5, { ts: "x" }, { ...BASE[0], raw_model: "<synthetic>", canonical_model: "<synthetic>" }], { timeZone: "UTC", rows: [] });
  assert.equal(rep.rows.length, 0);
});

test("reconcile: accepts a plain bill row array (UTC)", () => {
  const rep = reconcile(BASE, exactBill(BASE).rows);
  assert.equal(rep.time_zone, "UTC");
  assert.equal(rep.summary.rows_with_issues, 0);
});

test("reconcile: rows sorted by day then |diff| desc", () => {
  const bill = exactBill(BASE);
  bill.rows.find((r) => r.model === "gpt-5.4").costUsd += 5;
  const rep = reconcile(BASE, bill);
  const days = rep.rows.map((r) => r.day);
  assert.deepEqual(days, [...days].sort());
  assert.equal(rep.rows[0].model, "gpt-5.4");
});

test("reconcileWithExport: end-to-end Anthropic CSV", () => {
  const local = [
    ev("2026-12-14T12:00:00Z", "claude-haiku-4-5-20251001", { i: 1000000, cr: 2000000, cw5: 100000, cw1: 50000, o: 200000 }),
    ev("2026-12-15T12:00:00Z", "claude-opus-4-5-20251101", { i: 100000, o: 10000 }),
  ];
  const rep = reconcileWithExport(local, ANTHROPIC_WIDE);
  assert.equal(rep.bill_source, "anthropic");
  const r = byKey(rep, "2026-12-14", "claude-haiku-4-5");
  assert.equal(r.local_cost_usd, 2.425);
  assert.equal(r.bill_cost_usd, 2.925);
  assert.equal(r.primary_reason, "rate_mismatch");
  assert.equal(byKey(rep, "2026-12-15", "claude-opus-4-5").within_tolerance, true);
});

test("reconcileWithExport: GCP bill uses Pacific days for local events", () => {
  // 2026-12-15T05:00Z is still Dec 14 in Pacific time
  // 10 requests of 100k each stay below the 200k long-context threshold
  const local = Array.from({ length: 10 }, () => ev("2026-12-15T05:00:00Z", "gemini-2.5-pro", { i: 100000, o: 100000, cr: 100000 }));
  const rep = reconcileWithExport(local, GCP_CSV);
  assert.equal(rep.time_zone, "America/Los_Angeles");
  assert.equal(rep.rows.length, 1);
  assert.equal(rep.rows[0].day, "2026-12-14");
  assert.equal(rep.rows[0].within_tolerance, true);
});

// ---------------- Markdown ----------------

test("markdown: summary, reasons and row tables with escaped pipes", () => {
  const bill = exactBill(BASE);
  bill.rows.push({ day: "2026-12-16", model: "weird|model", rawModel: "weird|model", costUsd: 1, tokens: null });
  const md = reconcileToMarkdown(reconcile(BASE, bill), { title: "Dec | bill" });
  assert.match(md, /^### Dec \\\| bill/);
  assert.match(md, /\| Day \| Model \| Local \$ \| Bill \$ \| Δ \$ \| Δ % \| Reason \|/);
  assert.ok(md.includes("weird\\|model"));
  for (const line of md.split("\n").filter((l) => l.startsWith("| 2026-"))) {
    assert.equal(line.replace(/\\\|/g, "").split("|").length - 2, 7, line);
  }
});

test("markdown: maxRows truncates with a note; negative diffs render with a minus", () => {
  const bill = exactBill(BASE);
  bill.rows[0].costUsd += 2;
  const md = reconcileToMarkdown(reconcile(BASE, bill), { maxRows: 1 });
  assert.match(md, /more rows omitted/);
  assert.match(md, /-\$2\.0000/);
});
