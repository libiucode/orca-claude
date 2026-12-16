import assert from "node:assert/strict";
import test from "node:test";
import { compileAttributionRules } from "../src/cost-attribution.mjs";
import {
  BI_SCHEMA,
  FOCUS_COLUMNS,
  FOCUS_CUSTOM_COLUMNS,
  FOCUS_VERSION,
  HIGH_CARDINALITY_LABELS,
  OVERFLOW_LABEL_VALUE,
  biSchemaFields,
  buildFocusRows,
  cleanText,
  createFocusAggregator,
  createMetricRegistry,
  csvField,
  escapeLabelValue,
  focusToCsv,
  focusToNdjson,
  formatSampleValue,
  guardCsvFormula,
  isoSeconds,
  toBiNdjson,
  toBiRecord,
  toCsv,
  usageMetrics,
  validateBiRecord,
  validateFocusRows,
} from "../src/export-formats.mjs";
import { calculateCostUsd } from "../src/pricing.mjs";

const T0 = Date.parse("2026-12-01T05:00:00Z");

function ev(o = {}) {
  const e = {
    event_key: "k".repeat(32),
    ts: T0,
    day_cst: "2026-12-01",
    device_id: "dev-1",
    device_name: "mac-mini",
    source_type: "claude_code_jsonl",
    client: "claude-code",
    account_id: "acct-a",
    project: "infra-api",
    session_id: "s1",
    request_id: "req_1",
    raw_model: "claude-sonnet-4-5",
    canonical_model: "claude-sonnet-4-5",
    provider: "anthropic",
    input_tokens: 1000,
    output_tokens: 2000,
    cache_read_tokens: 30000,
    cache_create_5m_tokens: 500,
    cache_create_1h_tokens: 0,
    thinking_tokens: 0,
    ...o,
  };
  if (o.cost_usd === undefined) {
    e.cost_usd = calculateCostUsd({
      model: e.raw_model,
      providerHint: e.provider,
      inputTokens: e.input_tokens,
      outputTokens: e.output_tokens,
      cacheReadTokens: e.cache_read_tokens,
      cacheCreate5mTokens: e.cache_create_5m_tokens,
      cacheCreate1hTokens: e.cache_create_1h_tokens,
    }).costUsd;
  }
  e.total_tokens = e.input_tokens + e.output_tokens + e.cache_read_tokens + e.cache_create_5m_tokens + e.cache_create_1h_tokens;
  return e;
}

// Minimal RFC 4180 parser for round-trip checks.
function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = "";
  let q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"' && text[i + 1] === '"') {
        field += '"';
        i++;
      } else if (c === '"') q = false;
      else field += c;
    } else if (c === '"') q = true;
    else if (c === ",") {
      row.push(field);
      field = "";
    } else if (c === "\r" && text[i + 1] === "\n") {
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
      i++;
    } else field += c;
  }
  if (field || row.length) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

test("cleanText: strips control chars, line separators and lone surrogates; clips", () => {
  assert.equal(cleanText("a\u0000b\nc\u2028d"), "a b c d");
  assert.equal(cleanText("x\ud800y"), "x\ufffdy");
  assert.equal(cleanText("abcdef", 3), "abc");
  assert.equal(cleanText(null), "");
  assert.equal(cleanText(undefined), "");
});

test("isoSeconds: second-precision UTC", () => {
  assert.equal(isoSeconds(Date.parse("2026-12-01T05:06:07.890Z")), "2026-12-01T05:06:07Z");
});

// ---------------------------------------------------------------------------
// CSV
// ---------------------------------------------------------------------------

test("guardCsvFormula: dangerous leading characters are neutralised", () => {
  for (const s of ["=1+1", "+1", "-2", "@SUM(A1)", "\tcmd", "\rcmd", "＝1", "＋1", "－1", "＠x"]) assert.equal(guardCsvFormula(s), `'${s}`);
});

test("guardCsvFormula: safe strings and non-strings untouched", () => {
  for (const s of ["abc", "1+1", " =x", "a=b", ""]) assert.equal(guardCsvFormula(s), s);
  assert.equal(guardCsvFormula(-5), -5);
  assert.equal(guardCsvFormula(null), null);
});

test("csvField: RFC 4180 quoting", () => {
  assert.equal(csvField("plain"), "plain");
  assert.equal(csvField("a,b"), '"a,b"');
  assert.equal(csvField('say "hi"'), '"say ""hi"""');
  assert.equal(csvField("line\nbreak"), '"line\nbreak"');
  assert.equal(csvField("cr\rx"), '"cr\rx"');
  assert.equal(csvField(" lead"), '" lead"');
  assert.equal(csvField("trail "), '"trail "');
});

test("csvField: numbers, booleans, null and objects", () => {
  assert.equal(csvField(-1.5), "-1.5");
  assert.equal(csvField(0), "0");
  assert.equal(csvField(NaN), "");
  assert.equal(csvField(Infinity), "");
  assert.equal(csvField(true), "true");
  assert.equal(csvField(null), "");
  assert.equal(csvField(undefined), "");
  assert.equal(csvField({ a: 1 }), '"{""a"":1}"');
});

test("csvField: formula guard can be disabled", () => {
  assert.equal(csvField("=1", { guard: false }), "=1");
  assert.equal(csvField("=1"), "'=1");
});

test("csvField: guarded value that also needs quoting", () => {
  assert.equal(csvField('=HYPERLINK("http://x","y")'), `"'=HYPERLINK(""http://x"",""y"")"`);
});

test("toCsv: header + rows, CRLF, round-trips through an RFC 4180 parser", () => {
  const rows = [{ a: "x,y", b: 'q"q', c: 3 }, { a: "multi\nline", b: null, c: -0.5 }];
  const csv = toCsv(rows, ["a", "b", { key: "c", header: "C col" }]);
  assert.ok(csv.endsWith("\r\n"));
  assert.deepEqual(parseCsv(csv), [["a", "b", "C col"], ["x,y", 'q"q', "3"], ["multi\nline", "", "-0.5"]]);
});

test("toCsv: requires columns; tolerates junk rows", () => {
  assert.throws(() => toCsv([], []), TypeError);
  assert.equal(toCsv([null, 5], ["a"]), "a\r\n\r\n\r\n");
  assert.equal(toCsv([], ["a"], { header: false }), "");
});

test("toCsv: header cells are guarded too", () => {
  assert.equal(toCsv([], [{ key: "a", header: "=evil" }]), "'=evil\r\n");
});

// ---------------------------------------------------------------------------
// FOCUS 1.0
// ---------------------------------------------------------------------------

test("FOCUS: version and column set", () => {
  assert.equal(FOCUS_VERSION, "1.0");
  assert.equal(FOCUS_COLUMNS.length, 43);
  assert.equal(new Set(FOCUS_COLUMNS).size, 43);
  for (const c of ["BilledCost", "EffectiveCost", "ListCost", "ContractedCost", "ChargePeriodStart", "BillingPeriodStart", "ServiceCategory", "SkuPriceId", "Tags"]) assert.ok(FOCUS_COLUMNS.includes(c), c);
  assert.ok(FOCUS_CUSTOM_COLUMNS.every((c) => c.startsWith("x_")));
});

test("FOCUS: one row per token type with list unit prices", () => {
  const rows = buildFocusRows([ev()]);
  assert.deepEqual(rows.map((r) => r.x_TokenType).sort(), ["cache_read", "cache_write_5m", "input", "output"]);
  const byType = Object.fromEntries(rows.map((r) => [r.x_TokenType, r]));
  assert.equal(byType.input.ListUnitPrice, 3);
  assert.equal(byType.output.ListUnitPrice, 15);
  assert.equal(byType.cache_read.ListUnitPrice, 0.3);
  assert.equal(byType.cache_write_5m.ListUnitPrice, 3.75);
  assert.equal(byType.input.ConsumedQuantity, 1000);
  assert.equal(byType.input.PricingQuantity, 0.001);
  assert.equal(byType.input.PricingUnit, "1M Tokens");
  assert.equal(byType.input.ConsumedUnit, "Tokens");
});

test("FOCUS: row costs sum to the event costs", () => {
  const evs = [ev(), ev({ ts: T0 + 1000, input_tokens: 77, output_tokens: 12345 }), ev({ raw_model: "gpt-4.1", canonical_model: "gpt-4.1", provider: "openai", cache_create_5m_tokens: 0 })];
  const rows = buildFocusRows(evs);
  const focus = rows.reduce((s, r) => s + r.BilledCost, 0);
  const events = evs.reduce((s, e) => s + e.cost_usd, 0);
  assert.ok(Math.abs(focus - events) < 1e-6, `${focus} vs ${events}`);
});

test("FOCUS: Billed = Effective = Contracted = List cost (no commitments)", () => {
  for (const r of buildFocusRows([ev()])) {
    assert.equal(r.BilledCost, r.ListCost);
    assert.equal(r.EffectiveCost, r.ListCost);
    assert.equal(r.ContractedCost, r.ListCost);
    assert.equal(r.CommitmentDiscountId, null);
    assert.equal(r.PricingCategory, "Standard");
  }
});

test("FOCUS: aggregates identical keys and counts events", () => {
  const rows = buildFocusRows([ev(), ev({ ts: T0 + 60_000 }), ev({ ts: T0 + 120_000 })]);
  const input = rows.find((r) => r.x_TokenType === "input");
  assert.equal(input.ConsumedQuantity, 3000);
  assert.equal(input.x_EventCount, 3);
  assert.equal(rows.length, 4);
});

test("FOCUS: daily charge periods and monthly billing periods (UTC)", () => {
  const rows = buildFocusRows([ev({ ts: Date.parse("2026-12-31T23:30:00Z") })]);
  const r = rows[0];
  assert.equal(r.ChargePeriodStart, "2026-12-31T00:00:00Z");
  assert.equal(r.ChargePeriodEnd, "2027-01-01T00:00:00Z");
  assert.equal(r.BillingPeriodStart, "2026-12-01T00:00:00Z");
  assert.equal(r.BillingPeriodEnd, "2027-01-01T00:00:00Z");
});

test("FOCUS: hourly granularity", () => {
  const rows = buildFocusRows([ev({ ts: Date.parse("2026-12-01T05:59:59Z") }), ev({ ts: Date.parse("2026-12-01T06:00:00Z") })], { granularity: "hour" });
  assert.deepEqual([...new Set(rows.map((r) => r.ChargePeriodStart))], ["2026-12-01T05:00:00Z", "2026-12-01T06:00:00Z"]);
  assert.throws(() => createFocusAggregator({ granularity: "week" }), RangeError);
});

test("FOCUS: long-context tier is its own SKU price", () => {
  const rows = buildFocusRows([ev(), ev({ cache_read_tokens: 300_000 })]);
  const tiers = rows.filter((r) => r.x_TokenType === "cache_read").map((r) => [r.x_PricingTier, r.ListUnitPrice, r.SkuPriceId]);
  assert.deepEqual(tiers.sort(), [
    ["long_context", 0.6, "claude-sonnet-4-5:cache_read:long_context"],
    ["standard", 0.3, "claude-sonnet-4-5:cache_read:standard"],
  ]);
});

test("FOCUS: provider / service names and category", () => {
  const rows = buildFocusRows([ev(), ev({ provider: "openai", raw_model: "gpt-4.1", canonical_model: "gpt-4.1" }), ev({ provider: "weirdco", raw_model: "x-1", canonical_model: "x-1" })]);
  const names = [...new Set(rows.map((r) => `${r.ProviderName}/${r.ServiceName}`))].sort();
  assert.deepEqual(names, ["Anthropic/Claude API", "OpenAI/OpenAI API", "weirdco/weirdco API"]);
  assert.ok(rows.every((r) => r.ServiceCategory === "AI and Machine Learning" && r.ChargeCategory === "Usage" && r.ChargeFrequency === "Usage-Based"));
});

test("FOCUS: fallback-priced models are flagged", () => {
  const rows = buildFocusRows([ev({ raw_model: "mystery-9", canonical_model: "mystery-9", provider: "" })]);
  assert.ok(rows.every((r) => r.x_FallbackPricing === true));
});

test("FOCUS: tags carry project / client / device and attribution", () => {
  const attribution = compileAttributionRules([{ costCenter: "platform", businessLine: "infra", tags: { team: "sre", project: "ignored" } }]);
  const [r] = buildFocusRows([ev()], { attribution });
  assert.deepEqual(r.Tags, { project: "infra-api", client: "claude-code", device: "dev-1", cost_center: "platform", business_line: "infra", team: "sre" });
  assert.equal(r.x_CostCenter, "platform");
  assert.equal(r.x_BusinessLine, "infra");
});

test("FOCUS: resource columns from client@device", () => {
  const [r] = buildFocusRows([ev()]);
  assert.equal(r.ResourceId, "claude-code@dev-1");
  assert.equal(r.ResourceName, "mac-mini");
  assert.equal(r.ResourceType, "AI Coding Agent");
  const [n] = buildFocusRows([ev({ device_id: "" })]);
  assert.equal(n.ResourceId, null);
  assert.equal(n.ResourceType, null);
});

test("FOCUS: validateFocusRows passes generated rows", () => {
  const evs = [];
  for (let i = 0; i < 200; i++) evs.push(ev({ ts: T0 + i * 3_600_000, cache_read_tokens: i * 2000, project: `p${i % 5}` }));
  const rows = buildFocusRows(evs);
  assert.deepEqual(validateFocusRows(rows), []);
});

test("FOCUS: validateFocusRows catches violations", () => {
  const [r] = buildFocusRows([ev()]);
  const bad = { ...r, BilledCost: -1, ChargeCategory: "Fee", BillingCurrency: "usd", ChargePeriodStart: "2026-12-01", custom: 1, ListCost: 999 };
  delete bad.Tags;
  const cols = validateFocusRows([bad]).map((p) => p.column);
  for (const c of ["BilledCost", "ChargeCategory", "BillingCurrency", "ChargePeriodStart", "custom", "ListCost", "Tags"]) assert.ok(cols.includes(c), c);
  assert.deepEqual(validateFocusRows([null]).map((p) => p.message), ["row is not an object"]);
});

test("FOCUS: CSV has all columns in order and round-trips", () => {
  const rows = buildFocusRows([ev(), ev({ project: "web, frontend" })]);
  const parsed = parseCsv(focusToCsv(rows));
  assert.deepEqual(parsed[0], [...FOCUS_COLUMNS, ...FOCUS_CUSTOM_COLUMNS]);
  assert.equal(parsed.length, rows.length + 1);
  const tagsIdx = parsed[0].indexOf("Tags");
  assert.deepEqual(JSON.parse(parsed[1][tagsIdx]), rows[0].Tags);
  assert.ok(parsed.some((r) => r.includes("web, frontend")));
});

test("FOCUS: CSV without custom columns", () => {
  const parsed = parseCsv(focusToCsv(buildFocusRows([ev()]), { customColumns: false }));
  assert.equal(parsed[0].length, 43);
});

test("FOCUS: CSV formula injection guarded in string columns, numbers intact", () => {
  const rows = buildFocusRows([ev({ account_id: "=cmd|' /C calc'!A0", project: "+SUM(1)", device_id: "@evil" })]);
  const parsed = parseCsv(focusToCsv(rows));
  const h = parsed[0];
  const row = parsed[1];
  assert.equal(row[h.indexOf("BillingAccountId")], "'=cmd|' /C calc'!A0");
  assert.equal(row[h.indexOf("SubAccountId")], "'+SUM(1)");
  assert.ok(!/^[=+\-@]/.test(row[h.indexOf("ResourceId")]));
  assert.ok(Number.isFinite(Number(row[h.indexOf("BilledCost")])));
  for (const cell of row) assert.ok(!/^[=+@\t\r]/.test(cell), cell);
});

test("FOCUS: NDJSON — one object per line, typed values, nulls preserved", () => {
  const rows = buildFocusRows([ev()]);
  const lines = focusToNdjson(rows).trimEnd().split("\n");
  assert.equal(lines.length, rows.length);
  const o = JSON.parse(lines[0]);
  assert.equal(Object.keys(o).length, 43 + FOCUS_CUSTOM_COLUMNS.length);
  assert.equal(typeof o.BilledCost, "number");
  assert.equal(o.AvailabilityZone, null);
  assert.equal(typeof o.Tags, "object");
});

test("FOCUS: NDJSON escapes newlines / separators inside values", () => {
  const text = focusToNdjson(buildFocusRows([ev({ project: "a\nb\u2028c" })]));
  for (const line of text.trimEnd().split("\n")) assert.doesNotThrow(() => JSON.parse(line));
});

test("FOCUS: skips invalid events and zero-token types", () => {
  const agg = createFocusAggregator();
  agg.add(null);
  agg.add({ ts: "nope" });
  agg.add(ev({ input_tokens: 0, cache_create_5m_tokens: 0, cache_read_tokens: 0 }));
  assert.equal(agg.stats.skipped, 2);
  assert.deepEqual(agg.rows().map((r) => r.x_TokenType), ["output"]);
});

test("FOCUS: maxRows bounds memory and counts drops", () => {
  const agg = createFocusAggregator({ maxRows: 3 });
  for (let i = 0; i < 10; i++) agg.add(ev({ project: `p${i}` }));
  assert.equal(agg.size, 3);
  assert.ok(agg.stats.rows_dropped > 0);
});

test("FOCUS: deterministic ordering", () => {
  const evs = [ev({ ts: T0 + 86_400_000 }), ev(), ev({ account_id: "acct-0" })];
  assert.deepEqual(buildFocusRows(evs), buildFocusRows([...evs].reverse()));
});

test("FOCUS: privacy — only whitelisted fields reach the export", () => {
  const secret = "PROMPT-SECRET-123";
  const e = { ...ev(), text: secret, content: secret, prompt: secret, message: { content: secret } };
  const rows = buildFocusRows([e]);
  assert.ok(!focusToCsv(rows).includes(secret));
  assert.ok(!focusToNdjson(rows).includes(secret));
});

// ---------------------------------------------------------------------------
// Prometheus / OpenMetrics
// ---------------------------------------------------------------------------

test("escapeLabelValue: backslash, quote, newline", () => {
  assert.equal(escapeLabelValue('a\\b"c\nd'), 'a\\\\b\\"c\\nd');
  assert.equal(escapeLabelValue(null), "");
  assert.equal(escapeLabelValue("x\ud800"), "x\ufffd");
});

test("formatSampleValue: special values", () => {
  assert.equal(formatSampleValue(NaN), "NaN");
  assert.equal(formatSampleValue(Infinity), "+Inf");
  assert.equal(formatSampleValue(-Infinity), "-Inf");
  assert.equal(formatSampleValue(-0), "0");
  assert.equal(formatSampleValue(1e-7), "1e-7");
  assert.equal(formatSampleValue(42), "42");
});

test("registry: metric name validation", () => {
  const r = createMetricRegistry();
  for (const bad of ["1abc", "a-b", "", "a b", "é"]) assert.throws(() => r.gauge(bad, "h"), /invalid metric name/);
  assert.throws(() => r.gauge("x_bucket", "h"), /reserved suffix/);
  r.gauge("ok:name_1", "h");
  assert.throws(() => r.gauge("ok:name_1", "h"), /already registered/);
});

test("registry: label name validation", () => {
  const r = createMetricRegistry();
  assert.throws(() => r.gauge("g1", "h", ["bad-label"]), /invalid label name/);
  assert.throws(() => r.gauge("g2", "h", ["__reserved"]), /reserved/);
  assert.throws(() => r.gauge("g3", "h", ["a", "a"]), /duplicate/);
  assert.throws(() => r.histogram("h1", "h", ["le"]), /reserved for this metric type/);
  assert.throws(() => r.gauge("g4", "h", "a"), TypeError);
});

test("registry: high-cardinality label names are refused", () => {
  const r = createMetricRegistry();
  for (const l of HIGH_CARDINALITY_LABELS) assert.throws(() => r.counter(`c_${l}`, "h", [l]), /high cardinality/);
});

test("registry: unknown label on update throws", () => {
  const g = createMetricRegistry().gauge("g", "h", ["a"]);
  assert.throws(() => g.set({ b: 1 }, 1), /unknown label "b"/);
});

test("counter: Prometheus text uses *_total in TYPE and samples", () => {
  const r = createMetricRegistry();
  const c = r.counter("usagehub_requests_total", "Requests", ["model"]);
  c.inc({ model: "m" });
  c.inc({ model: "m" }, 2);
  const text = r.serialize();
  assert.match(text, /^# HELP usagehub_requests_total Requests$/m);
  assert.match(text, /^# TYPE usagehub_requests_total counter$/m);
  assert.match(text, /^usagehub_requests_total\{model="m"\} 3$/m);
});

test("counter: OpenMetrics uses the family name in TYPE and ends with # EOF", () => {
  const r = createMetricRegistry();
  r.counter("jobs", "Jobs").inc();
  const text = r.serialize({ format: "openmetrics" });
  assert.match(text, /^# TYPE jobs counter$/m);
  assert.match(text, /^jobs_total 1$/m);
  assert.ok(text.endsWith("# EOF\n"));
});

test("counter: negative / NaN increments rejected", () => {
  const c = createMetricRegistry().counter("c", "h");
  assert.throws(() => c.inc({}, -1), RangeError);
  assert.throws(() => c.inc({}, NaN), RangeError);
  assert.throws(() => c.inc({}, Infinity), RangeError);
});

test("gauge: set / inc, negative and NaN allowed", () => {
  const r = createMetricRegistry();
  const g = r.gauge("temp", "t", ["k"]);
  g.set({ k: "a" }, -3);
  g.inc({ k: "a" }, 1);
  g.set({ k: "b" }, NaN);
  const text = r.serialize();
  assert.match(text, /^temp\{k="a"\} -2$/m);
  assert.match(text, /^temp\{k="b"\} NaN$/m);
});

test("histogram: cumulative buckets, +Inf, _count and _sum", () => {
  const r = createMetricRegistry();
  const h = r.histogram("lat", "Latency", [], { buckets: [1, 5] });
  for (const v of [0.5, 2, 7, 5]) h.observe({}, v);
  const text = r.serialize();
  assert.match(text, /^lat_bucket\{le="1"\} 1$/m);
  assert.match(text, /^lat_bucket\{le="5"\} 3$/m);
  assert.match(text, /^lat_bucket\{le="\+Inf"\} 4$/m);
  assert.match(text, /^lat_count 4$/m);
  assert.match(text, /^lat_sum 14.5$/m);
  assert.throws(() => h.observe({}, NaN), RangeError);
});

test("histogram: bucket validation", () => {
  const r = createMetricRegistry();
  assert.throws(() => r.histogram("h1", "h", [], { buckets: [1, 1] }), /strictly increasing/);
  assert.throws(() => r.histogram("h2", "h", [], { buckets: [] }), /finite/);
  assert.throws(() => r.histogram("h3", "h", [], { buckets: [1, Infinity] }), /finite/);
});

test("label values are escaped in output", () => {
  const r = createMetricRegistry();
  r.gauge("g", "h", ["p"]).set({ p: 'a"b\\c\nd' }, 1);
  assert.ok(r.serialize().includes('g{p="a\\"b\\\\c\\nd"} 1'));
});

test("HELP escaping: Prometheus escapes \\ and newline; OpenMetrics also quotes", () => {
  const r = createMetricRegistry();
  r.gauge("g", 'line1\nsay "x" \\ y').set({}, 1);
  assert.ok(r.serialize().includes('# HELP g line1\\nsay "x" \\\\ y'));
  assert.ok(r.serialize({ format: "openmetrics" }).includes('# HELP g line1\\nsay \\"x\\" \\\\ y'));
});

test("OpenMetrics UNIT metadata requires a matching name suffix", () => {
  const r = createMetricRegistry();
  r.gauge("disk_bytes", "Disk", [], { unit: "bytes" }).set({}, 5);
  assert.match(r.serialize({ format: "openmetrics" }), /^# UNIT disk_bytes bytes$/m);
  assert.ok(!r.serialize().includes("# UNIT"));
  assert.throws(() => r.gauge("disk", "Disk", [], { unit: "bytes" }), /_bytes/);
});

test("cardinality cap folds new series into one overflow series", () => {
  const r = createMetricRegistry({ maxSeriesPerMetric: 3 });
  const c = r.counter("hits", "h", ["user"]);
  for (let i = 0; i < 10; i++) c.inc({ user: `u${i}` }, 1);
  assert.equal(r.seriesCount("hits"), 4);
  assert.equal(r.overflowCount("hits"), 7);
  const text = r.serialize();
  assert.match(text, new RegExp(`^hits_total\\{user="${OVERFLOW_LABEL_VALUE}"\\} 7$`, "m"));
  assert.match(text, /^usagehub_exporter_series_overflow_total\{metric="hits"\} 7$/m);
  // totals preserved
  const total = [...text.matchAll(/^hits_total\{[^}]*\} (\d+)$/gm)].reduce((s, m) => s + Number(m[1]), 0);
  assert.equal(total, 10);
});

test("cardinality: label values are clipped", () => {
  const r = createMetricRegistry({ maxLabelValueLength: 5 });
  r.gauge("g", "h", ["v"]).set({ v: "abcdefghij" }, 1);
  assert.match(r.serialize(), /g\{v="abcde"\} 1/);
});

test("registry: invalid options", () => {
  assert.throws(() => createMetricRegistry({ maxSeriesPerMetric: 0 }), RangeError);
  assert.throws(() => createMetricRegistry({ prefix: "bad-prefix" }), /invalid metric prefix/);
  assert.throws(() => createMetricRegistry().serialize({ format: "json" }), RangeError);
});

test("registry: prefix applied to names", () => {
  const r = createMetricRegistry({ prefix: "hub_" });
  r.gauge("up", "h").set({}, 1);
  assert.match(r.serialize(), /^hub_up 1$/m);
});

test("serialization is deterministic and every sample line is well-formed", () => {
  const evs = [ev(), ev({ client: "codex", raw_model: "gpt-4.1", canonical_model: "gpt-4.1", provider: "openai" }), ev()];
  const a = usageMetrics(evs).text;
  const b = usageMetrics([...evs].reverse()).text.replace(/^usagehub_last_event.*$/gm, "");
  assert.equal(a.replace(/^usagehub_last_event.*$/gm, ""), b);
  const sample = /^[a-zA-Z_:][a-zA-Z0-9_:]*(\{([a-zA-Z_][a-zA-Z0-9_]*="([^"\\\n]|\\["\\n])*",?)*\})? (NaN|[+-]Inf|-?\d+(\.\d+)?(e[+-]?\d+)?)$/;
  for (const line of a.trimEnd().split("\n")) if (!line.startsWith("#")) assert.match(line, sample);
});

test("usageMetrics: token / cost / request counters", () => {
  const { text, contentType } = usageMetrics([ev(), ev()]);
  assert.match(text, /^usagehub_tokens_total\{provider="anthropic",model="claude-sonnet-4-5",client="claude-code",token_type="input"\} 2000$/m);
  assert.match(text, /^usagehub_requests_total\{provider="anthropic",model="claude-sonnet-4-5",client="claude-code"\} 2$/m);
  assert.match(text, /^usagehub_request_cost_usd_count\{.*\} 2$/m);
  assert.match(contentType, /^text\/plain; version=0\.0\.4/);
});

test("usageMetrics: OpenMetrics content type and EOF", () => {
  const { text, contentType } = usageMetrics([ev()], { format: "openmetrics" });
  assert.match(contentType, /application\/openmetrics-text; version=1\.0\.0/);
  assert.ok(text.endsWith("# EOF\n"));
});

test("usageMetrics: optional account / project labels; unsupported labels rejected", () => {
  const { text } = usageMetrics([ev()], { labels: ["account", "project"] });
  assert.match(text, /usagehub_requests_total\{account="acct-a",project="infra-api"\} 1/);
  assert.throws(() => usageMetrics([ev()], { labels: ["session"] }), /unsupported label/);
});

test("usageMetrics: 5k distinct projects stay within the series cap", () => {
  const evs = Array.from({ length: 5000 }, (_, i) => ev({ project: `p${i}` }));
  const { registry, text } = usageMetrics(evs, { labels: ["project"], maxSeriesPerMetric: 100 });
  assert.equal(registry.seriesCount("usagehub_requests"), 101);
  assert.match(text, /usagehub_requests_total\{project="__overflow__"\} 4900/);
});

test("usageMetrics: privacy — no session / request ids or content in output", () => {
  const { text } = usageMetrics([{ ...ev(), text: "SECRET-CONTENT" }], { labels: ["provider", "model", "client", "account", "project", "device"] });
  assert.ok(!text.includes("SECRET-CONTENT"));
  assert.ok(!text.includes("req_1"));
  assert.ok(!text.includes('"s1"'));
});

// ---------------------------------------------------------------------------
// BI NDJSON
// ---------------------------------------------------------------------------

test("BI: schema columns and BigQuery field list", () => {
  const fields = biSchemaFields();
  assert.equal(fields.length, Object.keys(BI_SCHEMA).length);
  assert.deepEqual(fields.find((f) => f.name === "event_time"), { name: "event_time", type: "TIMESTAMP", mode: "REQUIRED" });
  assert.equal(fields.find((f) => f.name === "cost_usd").type, "FLOAT64");
  assert.equal(fields.find((f) => f.name === "input_tokens").type, "INT64");
});

test("BI: record is fully typed and valid", () => {
  const r = toBiRecord(ev());
  assert.deepEqual(validateBiRecord(r), []);
  assert.equal(r.event_time, "2026-12-01T05:00:00.000Z");
  assert.equal(r.event_date, "2026-12-01");
  assert.equal(r.prompt_tokens, 31500);
  assert.equal(r.total_tokens, 33500);
  assert.ok(Math.abs(r.cache_hit_ratio - 30000 / 31500) < 1e-8);
});

test("BI: coercion of junk numbers to non-negative integers", () => {
  const r = toBiRecord(ev({ input_tokens: "12.9", output_tokens: -5, cache_read_tokens: NaN, cost_usd: "abc" }));
  assert.equal(r.input_tokens, 12);
  assert.equal(r.output_tokens, 0);
  assert.equal(r.cache_read_tokens, 0);
  assert.equal(r.cost_usd, 0);
  assert.deepEqual(validateBiRecord(r), []);
});

test("BI: day_cst computed when missing or malformed", () => {
  assert.equal(toBiRecord(ev({ day_cst: undefined, ts: Date.parse("2026-12-01T17:00:00Z") })).day_cst, "2026-12-02");
  assert.equal(toBiRecord(ev({ day_cst: "garbage" })).day_cst, "2026-12-01");
});

test("BI: unusable events -> null", () => {
  for (const x of [null, 5, "x", {}, { ts: NaN }, { ts: 1e20 }]) assert.equal(toBiRecord(x), null);
});

test("BI: attribution columns", () => {
  const attribution = compileAttributionRules([{ costCenter: "platform", businessLine: "infra" }]);
  const r = toBiRecord(ev(), { attribution });
  assert.equal(r.cost_center, "platform");
  assert.equal(r.business_line, "infra");
});

test("BI: validateBiRecord catches type errors, extras and missing fields", () => {
  const r = toBiRecord(ev());
  const errs = validateBiRecord({ ...r, input_tokens: 1.5, cost_usd: Infinity, event_time: "2026-12-01", extra: 1, event_date: undefined });
  for (const k of ["input_tokens", "cost_usd", "event_time", "extra", "event_date"]) assert.ok(errs.some((e) => e.startsWith(`${k}:`)), k);
  assert.deepEqual(validateBiRecord([]), ["record must be an object"]);
});

test("BI: NDJSON skips invalid events, one valid JSON record per line", () => {
  const text = toBiNdjson([ev(), null, { ts: "x" }, ev({ project: "line\nbreak" })]);
  const lines = text.trimEnd().split("\n");
  assert.equal(lines.length, 2);
  for (const l of lines) assert.deepEqual(validateBiRecord(JSON.parse(l)), []);
  assert.equal(JSON.parse(lines[1]).project, "line break");
});

test("BI: privacy — content fields never exported, strings clipped", () => {
  const secret = "SECRET-PROMPT";
  const text = toBiNdjson([{ ...ev({ project: "p".repeat(500) }), prompt: secret, completion: secret, text: secret }]);
  assert.ok(!text.includes(secret));
  assert.equal(JSON.parse(text).project.length, 80);
});

test("scale: 200k events -> FOCUS rows + metrics + BI NDJSON stay consistent", () => {
  const evs = [];
  for (let i = 0; i < 200_000; i++) {
    evs.push(ev({ ts: T0 + i * 15_000, project: `p${i % 20}`, account_id: `a${i % 3}`, input_tokens: i % 1000, output_tokens: (i * 7) % 3000, cache_read_tokens: (i * 13) % 50_000 }));
  }
  const rows = buildFocusRows(evs);
  assert.deepEqual(validateFocusRows(rows), []);
  const focus = rows.reduce((s, r) => s + r.BilledCost, 0);
  const total = evs.reduce((s, e) => s + e.cost_usd, 0);
  assert.ok(Math.abs(focus - total) / total < 1e-6, `${focus} vs ${total}`);
  const { text } = usageMetrics(evs);
  assert.match(text, /usagehub_requests_total\{[^}]*\} 200000/);
  const bi = toBiNdjson(evs.slice(0, 1000));
  assert.equal(bi.trimEnd().split("\n").length, 1000);
});
