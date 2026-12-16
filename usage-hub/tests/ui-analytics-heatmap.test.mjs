// Round-3 suite: period comparison, projection + budgets, zero-filled series, 90-day heatmap,
// bar/line chart + legend isolation, Markdown / text ledger summary, print, and view presets.
// Deterministic: fixed server time (2026-12-15 09:30 CST), fake clock, scripted fetch, DOM shim.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Event } from "./fixtures/mini-dom.mjs";
import { SERVER_TIME, UI, XSS, assertNoInjected, defaultSeries, flush, hourly, makeDashboard, pstat, res, row, withApp, withDom } from "./fixtures/ui-harness.mjs";

const A = await import("../src/ui/analytics.js");
const HM = await import("../src/ui/heatmap.js");
const C = await import("../src/ui/chart.js");
const R = await import("../src/ui/report.js");
const P = await import("../src/ui/presets.js");
const { createUsageHubServer } = await import("../src/server.mjs");

const H = 3600000;
const D = 86400000;
/** Epoch ms for a CST wall-clock time. */
const cst = (y, mo, d, h = 0, mi = 0) => Date.UTC(y, mo - 1, d, h - 8, mi);

// ===========================================================================
// analytics.js — calendar math
// ===========================================================================

test("analytics: cstDay switches at 16:00 UTC (midnight CST)", () => {
  assert.equal(A.cstDay(Date.UTC(2026, 11, 14, 15, 59, 59)), "2026-12-14");
  assert.equal(A.cstDay(Date.UTC(2026, 11, 14, 16, 0, 0)), "2026-12-15");
  assert.equal(A.cstDay(SERVER_TIME), "2026-12-15");
});

test("analytics: dayStartMs is 00:00 CST and rejects impossible dates", () => {
  assert.equal(A.dayStartMs("2026-12-15"), cst(2026, 12, 15));
  for (const bad of ["2026-02-30", "2026-13-01", "2026-00-10", "2026-1-1", "", null, "<script>", "2026-12-15T00:00"]) assert.ok(Number.isNaN(A.dayStartMs(bad)), String(bad));
});

test("analytics: leap-year validity (2024, 2000 yes; 2025, 1900 no)", () => {
  assert.equal(A.isValidDay("2024-02-29"), true);
  assert.equal(A.isValidDay("2000-02-29"), true);
  assert.equal(A.isValidDay("2025-02-29"), false);
  assert.equal(A.isValidDay("1900-02-29"), false);
});

test("analytics: addDays crosses month, year and leap boundaries", () => {
  assert.equal(A.addDays("2026-12-31", 1), "2027-01-01");
  assert.equal(A.addDays("2027-01-01", -1), "2026-12-31");
  assert.equal(A.addDays("2028-02-28", 1), "2028-02-29");
  assert.equal(A.addDays("2027-02-28", 1), "2027-03-01");
  assert.equal(A.addDays("2026-12-15", -89), "2026-09-17");
  assert.equal(A.addDays("bad", 1), "");
});

test("analytics: daysInMonth incl. February in leap / non-leap years", () => {
  assert.deepEqual([1, 2, 4, 12].map((m) => A.daysInMonth(2028, m)), [31, 29, 30, 31]);
  assert.equal(A.daysInMonth(2027, 2), 28);
});

test("analytics: weekStart is the Monday on or before (Mondays map to themselves)", () => {
  assert.equal(A.weekStart("2026-12-14"), "2026-12-14"); // Monday
  assert.equal(A.weekStart("2026-12-15"), "2026-12-14");
  assert.equal(A.weekStart("2026-12-20"), "2026-12-14"); // Sunday
  assert.equal(A.weekStart("2027-01-01"), "2026-12-28"); // across the year
  assert.equal(A.weekStart("x"), "");
});

test("analytics: weekdayIndex is Monday=0 … Sunday=6", () => {
  assert.deepEqual(["2026-12-14", "2026-12-15", "2026-12-20"].map(A.weekdayIndex), [0, 1, 6]);
  assert.equal(A.weekdayIndex("nope"), -1);
});

test("analytics: rangeStartMs per range, null for all", () => {
  assert.equal(A.rangeStartMs("today", SERVER_TIME), cst(2026, 12, 15));
  assert.equal(A.rangeStartMs("7d", SERVER_TIME), cst(2026, 12, 9));
  assert.equal(A.rangeStartMs("30d", SERVER_TIME), cst(2026, 11, 16));
  assert.equal(A.rangeStartMs("90d", SERVER_TIME), cst(2026, 9, 17));
  assert.equal(A.rangeStartMs("month", SERVER_TIME), cst(2026, 12, 1));
  assert.equal(A.rangeStartMs("all", SERVER_TIME), null);
});

// ===========================================================================
// analytics.js — previous period
// ===========================================================================

test("analytics: today compares with yesterday up to the same clock time", () => {
  const p = A.previousPeriod("today", SERVER_TIME);
  assert.equal(p.fromTs, cst(2026, 12, 14));
  assert.equal(p.toTs, SERVER_TIME - D);
  assert.equal(p.label, "昨天同时段");
  assert.equal(p.curFromTs, cst(2026, 12, 15));
});

test("analytics: N-day ranges compare with the adjacent equal-length window", () => {
  for (const [r, n] of [
    ["7d", 7],
    ["30d", 30],
    ["90d", 90],
  ]) {
    const p = A.previousPeriod(r, SERVER_TIME);
    assert.equal(p.curFromTs - p.fromTs, n * D, r);
    assert.equal(p.curToTs - p.toTs, n * D, r);
    assert.equal(p.label, `上 ${n} 天`);
  }
});

test("analytics: month compares with the first N days of last month", () => {
  const p = A.previousPeriod("month", SERVER_TIME);
  assert.equal(p.fromTs, cst(2026, 11, 1));
  assert.equal(p.toTs, cst(2026, 11, 15, 9, 30));
  assert.equal(p.label, "上月同期");
});

test("analytics: month comparison clamps to a short February (leap and non-leap)", () => {
  const leap = A.previousPeriod("month", cst(2028, 3, 31, 12));
  assert.equal(leap.fromTs, cst(2028, 2, 1));
  assert.equal(leap.toTs, cst(2028, 3, 1) - 1, "ends at the last ms of Feb 29");
  const plain = A.previousPeriod("month", cst(2027, 3, 30, 12));
  assert.equal(plain.toTs, cst(2027, 3, 1) - 1, "ends at the last ms of Feb 28");
});

test("analytics: January compares with December of the previous year", () => {
  const p = A.previousPeriod("month", cst(2027, 1, 10, 8));
  assert.equal(p.fromTs, cst(2026, 12, 1));
  assert.equal(p.toTs, cst(2026, 12, 10, 8));
  const t = A.previousPeriod("today", cst(2027, 1, 1, 0, 30));
  assert.equal(A.cstDay(t.fromTs), "2026-12-31");
});

test("analytics: no previous period for all / unknown / invalid time", () => {
  assert.equal(A.previousPeriod("all", SERVER_TIME), null);
  assert.equal(A.previousPeriod("1y", SERVER_TIME), null);
  assert.equal(A.previousPeriod("today", NaN), null);
});

// ===========================================================================
// analytics.js — changes, projection, budgets
// ===========================================================================

test("analytics: pctChange up / down / flat", () => {
  assert.deepEqual(A.pctChange(120, 100), { pct: 20, dir: "up", delta: 20 });
  assert.equal(A.pctChange(80, 100).dir, "down");
  assert.equal(A.pctChange(80, 100).pct, -20);
  assert.equal(A.pctChange(100.01, 100).dir, "flat");
});

test("analytics: pctChange never divides by zero", () => {
  assert.deepEqual(A.pctChange(0, 0), { pct: 0, dir: "flat", delta: 0 });
  assert.deepEqual(A.pctChange(5, 0), { pct: null, dir: "new", delta: 5 });
  assert.equal(A.pctChange(-5, 0).dir, "down");
});

test("analytics: pctChange uses |prev| for negative baselines; garbage is 'none'", () => {
  assert.equal(A.pctChange(-50, -100).pct, 50);
  assert.equal(A.pctChange("x", 1).dir, "none");
  assert.equal(A.pctChange(1, undefined).dir, "none");
  assert.equal(A.pctChange(Infinity, 1).dir, "none");
});

test("analytics: compareSummaries incl. cache-hit percentage points and empty previous", () => {
  const c = A.compareSummaries({ cost_usd: 1.95, total_tokens: 195000, requests: 4, cache_hit_rate_pct: 42.5 }, { cost_usd: 1.5, total_tokens: 200000, requests: 4, cache_hit_rate_pct: 40 });
  assert.ok(Math.abs(c.cost.pct - 30) < 1e-9);
  assert.equal(c.tokens.dir, "down");
  assert.equal(c.requests.dir, "flat");
  assert.deepEqual(c.cacheHit, { pp: 2.5, dir: "up" });
  const empty = A.compareSummaries({ cost_usd: 1, requests: 1 }, {});
  assert.equal(empty.cost.dir, "none");
  assert.equal(empty.cacheHit.dir, "none");
  const fromZero = A.compareSummaries({ cost_usd: 1, requests: 1 }, { cost_usd: 0, requests: 0 });
  assert.equal(fromZero.cost.dir, "new");
});

test("analytics: fmtChange wording for every direction", () => {
  assert.equal(A.fmtChange(A.pctChange(112.3, 100)), "+12.3%");
  assert.equal(A.fmtChange(A.pctChange(96, 100)), "-4.0%");
  assert.equal(A.fmtChange(A.pctChange(1, 1)), "持平");
  assert.equal(A.fmtChange(A.pctChange(1, 0)), "新增");
  assert.equal(A.fmtChange(A.pctChange("x", 0)), "—");
  assert.equal(A.fmtChange({ pp: -1.25, dir: "down" }), "-1.3 个百分点");
  assert.equal(A.fmtChange(A.pctChange(5100, 100)), "+5k%");
  assert.equal(A.fmtChange(null), "—");
});

test("analytics: periodProgress for day and month", () => {
  const d = A.periodProgress("day", SERVER_TIME);
  assert.equal(d.elapsedMs, 9.5 * H);
  assert.equal(d.periodMs, D);
  const m = A.periodProgress("month", SERVER_TIME);
  assert.equal(m.periodMs, 31 * D);
  assert.equal(m.elapsedMs, 14 * D + 9.5 * H);
});

test("analytics: projectSpend is a linear run rate with a reliability flag", () => {
  assert.deepEqual(A.projectSpend(2, 12 * H, D), { projected: 4, reliable: true, fraction: 0.5 });
  const early = A.projectSpend(1, 0.5 * H, D);
  assert.equal(early.reliable, false);
  assert.equal(early.projected, 48);
  assert.equal(A.projectSpend(3, 0, D).projected, 3);
  assert.equal(A.projectSpend(3, 5 * D, D).projected, 3, "past the end = actual");
  assert.equal(A.projectSpend(-5, H, D).projected, 0);
  assert.equal(A.projectSpend(1, H, 0).reliable, false);
});

test("analytics: projectByProvider splits by cost share, falls back to tokens", () => {
  const split = A.projectByProvider(
    [
      { provider: "openai", cost_usd: 1, total_tokens: 9 },
      { provider: "claude", cost_usd: 3, total_tokens: 1 },
      { provider: "gemini", cost_usd: 0, total_tokens: 0 },
    ],
    8,
  );
  assert.deepEqual(split.map((x) => [x.provider, x.projected, x.share]), [
    ["claude", 6, 75],
    ["openai", 2, 25],
  ]);
  const tok = A.projectByProvider([{ provider: "a", cost_usd: 0, total_tokens: 1 }, { provider: "b", cost_usd: 0, total_tokens: 3 }], 4);
  assert.equal(tok[0].provider, "b");
  assert.deepEqual(A.projectByProvider(null, 5), []);
});

test("analytics: sanitizeBudget accepts only positive finite amounts within range", () => {
  assert.deepEqual(A.sanitizeBudget({ daily: 10, monthly: "200" }), { daily: 10, monthly: 200 });
  for (const bad of [-1, 0, NaN, Infinity, 1e8, "abc", {}, [], true, null]) assert.equal(A.sanitizeBudget({ daily: bad }).daily, null, String(bad));
  assert.deepEqual(A.sanitizeBudget("x"), { daily: null, monthly: null });
  assert.deepEqual(A.sanitizeBudget([1, 2]), { daily: null, monthly: null });
});

test("analytics: parseBudgetInput handles symbols, separators and CNY conversion", () => {
  assert.equal(A.parseBudgetInput("1,200.5", "USD"), 1200.5);
  assert.equal(A.parseBudgetInput("$ 20", "USD"), 20);
  assert.equal(A.parseBudgetInput("¥72.5", "CNY", 7.25), 10);
  assert.equal(A.parseBudgetInput("100", "CNY", 0), 100 / 7.25, "bad rate falls back");
  for (const bad of ["", "abc", "-5", "1e3", "0", "1.2.3", "99999999999"]) assert.equal(A.parseBudgetInput(bad, "USD"), null, bad);
});

test("analytics: budgetLevel thresholds at 80% and 100%", () => {
  assert.equal(A.budgetLevel(7.99, 10).level, "ok");
  assert.equal(A.budgetLevel(8, 10).level, "warn");
  assert.equal(A.budgetLevel(9.999, 10).level, "warn");
  assert.equal(A.budgetLevel(10, 10).level, "over");
  assert.equal(A.budgetLevel(25, 10).ratio, 2.5);
  assert.deepEqual(A.budgetLevel(5, null), { ratio: null, level: "none" });
  assert.equal(A.budgetLevel(5, 0).level, "none");
  assert.equal(A.budgetLevel(-3, 10).ratio, 0);
});

// ===========================================================================
// analytics.js — zero-filled series
// ===========================================================================

test("series: hour buckets are 00:00…23:00", () => {
  const k = A.expectedBuckets("today", SERVER_TIME, "hour");
  assert.equal(k.length, 24);
  assert.equal(k[0], "00:00");
  assert.equal(k[23], "23:00");
});

test("series: day buckets per range, oldest first, ending today (CST)", () => {
  assert.deepEqual(A.expectedBuckets("7d", SERVER_TIME, "day"), ["2026-12-09", "2026-12-10", "2026-12-11", "2026-12-12", "2026-12-13", "2026-12-14", "2026-12-15"]);
  assert.equal(A.expectedBuckets("30d", SERVER_TIME, "day").length, 30);
  assert.equal(A.expectedBuckets("month", SERVER_TIME, "day").length, 15);
  assert.deepEqual(A.expectedBuckets("today", SERVER_TIME, "day"), ["2026-12-15"]);
});

test("series: week buckets are consecutive Mondays covering the range", () => {
  const k = A.expectedBuckets("90d", SERVER_TIME, "week");
  assert.equal(k[0], "2026-09-14");
  assert.equal(k.at(-1), "2026-12-14");
  assert.equal(k.length, 14);
  assert.ok(k.every((d) => A.weekdayIndex(d) === 0));
});

test("series: 'all' needs a start day; otherwise no expectations", () => {
  assert.deepEqual(A.expectedBuckets("all", SERVER_TIME, "week"), []);
  assert.equal(A.expectedBuckets("all", SERVER_TIME, "week", { fromDay: "2026-11-30" }).length, 3);
  assert.deepEqual(A.expectedBuckets("all", SERVER_TIME, "day", { fromDay: "2027-01-01" }), [], "start after end");
});

test("series: CST alignment just after local midnight", () => {
  const justAfter = Date.UTC(2026, 11, 14, 16, 30); // 2026-12-15 00:30 CST
  assert.equal(A.expectedBuckets("7d", justAfter, "day").at(-1), "2026-12-15");
  const justBefore = Date.UTC(2026, 11, 14, 15, 30); // 2026-12-14 23:30 CST
  assert.equal(A.expectedBuckets("7d", justBefore, "day").at(-1), "2026-12-14");
});

test("series: fillSeries inserts zero rows, keeps unexpected rows, never mutates", () => {
  const rows = [
    { bucket: "2026-12-10", cost_usd: 2, total_tokens: 5, requests: 1 },
    { bucket: "2026-12-01", cost_usd: 9, total_tokens: 1, requests: 1 },
  ];
  const copy = JSON.stringify(rows);
  const out = A.fillSeries(rows, ["2026-12-09", "2026-12-10", "2026-12-11"]);
  assert.deepEqual(out.map((r) => r.bucket), ["2026-12-01", "2026-12-09", "2026-12-10", "2026-12-11"]);
  assert.deepEqual(out[1], { bucket: "2026-12-09", filled: true, cost_usd: 0, total_tokens: 0, requests: 0 });
  assert.equal(out[2], rows[0]);
  assert.equal(JSON.stringify(rows), copy);
  assert.deepEqual(A.fillSeries(null, ["a"]).map((r) => r.bucket), ["a"]);
  assert.deepEqual(A.fillSeries(rows, []), rows);
});

// ===========================================================================
// Server: comparison, forecast, week buckets, single-day hourly
// ===========================================================================

async function withServer(fn) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cuh-r3-"));
  const token = "r3-test-token-0123456789abcdef";
  const { server, shutdown } = createUsageHubServer({ dbPath: path.join(tmp, "db.sqlite"), ingestToken: token, dashboardToken: token, scanIntervalMs: 0 });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const headers = { Authorization: `Bearer ${token}` };
  const get = async (p) => (await fetch(`${base}${p}`, { headers })).json();
  const ingest = async (events) => {
    const r = await fetch(`${base}/api/v1/ingest`, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({ device: { device_id: "d1", device_name: "Mac" }, events }),
    });
    assert.equal(r.status, 200);
  };
  try {
    await fn({ get, ingest });
  } finally {
    await new Promise((r) => server.close(r));
    shutdown();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

const ev = (id, ts, extra = {}) => ({ request_id: id, message_id: id, ts, account_id: "a@x", client: "claude-code", project: "p", raw_model: "claude-opus-5-5", input_tokens: 1000, output_tokens: 100, ...extra });

test("server: compare=1 returns the previous window's summary; omitted otherwise", async () => {
  const now = Date.now();
  await withServer(async ({ get, ingest }) => {
    await ingest([ev("today1", now - 60000), ev("yday1", now - D - 60000), ev("yday2", now - D - 120000), ev("yday-late", now - D + 3 * 60000)]);
    const dash = await get("/api/v1/dashboard?range=today&compare=1");
    assert.equal(dash.comparison.label, "昨天同时段");
    assert.equal(dash.comparison.summary.requests, 2, "only yesterday up to the same clock time");
    assert.ok(dash.comparison.toTs - dash.comparison.fromTs <= D);
    assert.equal((await get("/api/v1/dashboard?range=today")).comparison, undefined);
    assert.equal((await get("/api/v1/dashboard?range=all&compare=1")).comparison, null);
    const alias = await get("/api/dashboard?range=7d&compare=1");
    assert.equal(alias.comparison.label, "上 7 天");
  });
});

test("server: forecast carries day and month run-rate inputs scoped by provider", async () => {
  const now = Date.now();
  await withServer(async ({ get, ingest }) => {
    await ingest([ev("c1", now - 1000), ev("o1", now - 2000, { raw_model: "gpt-6.3-astra", client: "codex" })]);
    const dash = await get("/api/v1/dashboard?range=7d");
    for (const k of ["day", "month"]) {
      const f = dash.forecast[k];
      assert.ok(f.cost_usd > 0 && f.elapsed_ms > 0 && f.period_ms >= f.elapsed_ms, k);
      assert.equal(f.byProvider.length, 2);
    }
    const only = await get("/api/v1/dashboard?range=7d&provider=openai");
    assert.equal(only.forecast.day.byProvider.length, 1);
    assert.equal(only.forecast.day.byProvider[0].provider, "openai");
  });
});

test("server: week buckets key every day to the Monday on or before it", async () => {
  const now = Date.now();
  const mondayTs = A.dayStartMs(A.weekStart(A.cstDay(now - 14 * D))) + 12 * H; // a Monday noon
  await withServer(async ({ get, ingest }) => {
    await ingest([ev("mon", mondayTs), ev("sun", mondayTs + 6 * D)]);
    const ts = await get("/api/v1/timeseries?range=all&bucket=week");
    assert.deepEqual(ts.rows.map((r) => [r.bucket, r.requests]), [[A.cstDay(mondayTs), 2]]);
  });
});

test("server: a single-day custom range gets the 24h hourly series", async () => {
  const now = Date.now();
  const day = A.cstDay(now - 3 * D);
  const noon = A.dayStartMs(day) + 12 * H + 5 * 60000;
  await withServer(async ({ get, ingest }) => {
    await ingest([ev("n1", noon)]);
    const dash = await get(`/api/v1/dashboard?range=custom&from=${day}&to=${day}`);
    assert.equal(dash.summary.requests, 1);
    assert.equal(dash.hourlyByProvider.length, 24);
    assert.equal(dash.hourlyByProvider[12].requests, 1);
    const span = await get(`/api/v1/dashboard?range=custom&from=${A.addDays(day, -1)}&to=${day}`);
    assert.equal(span.hourlyByProvider, null);
  });
});

// ===========================================================================
// Sparkline + trend zero-fill in the app
// ===========================================================================

const sparse7 = (q) =>
  q.get("bucket") === "day" && !q.get("groupBy")
    ? { ok: true, rows: [{ bucket: "2026-12-10", cost_usd: 1, total_tokens: 10 }, { bucket: "2026-12-14", cost_usd: 2, total_tokens: 20 }] }
    : { ok: true, rows: defaultSeries(q), byProvider: [] };

test("app fill: 7-day sparkline is zero-filled to 7 points", async () => {
  await withApp({ search: "?range=7d", timeseries: sparse7 }, async (app) => {
    app.$("tab-account").click();
    app.$("drillPanel").querySelector("button.row-toggle").click();
    await flush();
    const pts = app.$("drillPanel").querySelector("svg.spark polyline").getAttribute("points").split(" ");
    assert.equal(pts.length, 7);
    const ys = pts.map((p) => Number(p.split(",")[1]));
    assert.deepEqual(ys.map((y) => y === 33), [true, false, true, true, true, false, true], "zeros sit on the baseline");
  });
});

test("app fill: month sparkline has one point per elapsed day", async () => {
  await withApp({ search: "?range=month", timeseries: sparse7 }, async (app) => {
    app.$("tab-model").click();
    app.$("drillPanel").querySelector("button.row-toggle").click();
    await flush();
    assert.match(app.$("drillPanel").querySelector("svg.spark").getAttribute("aria-label"), /15 个天/);
  });
});

test("app fill: the main 7-day chart shows every day even when the server skips some", async () => {
  const over = { timeseriesByProvider: [{ bucket: "2026-12-12", providers: { claude: pstat(1, 10) } }] };
  await withApp({ search: "?range=7d", over }, async (app) => {
    assert.equal(app.$("trendChart").querySelectorAll("rect.hit").length, 7);
    assert.match(app.$("trendChart").getAttribute("aria-label"), /共 7 个时间点/);
  });
});

test("app fill: hourly sparklines stay 24 points", async () => {
  await withApp(async (app) => {
    app.$("tab-account").click();
    app.$("drillPanel").querySelector("button.row-toggle").click();
    await flush();
    assert.equal(app.$("drillPanel").querySelector("svg.spark polyline").getAttribute("points").split(" ").length, 24);
  });
});

// ===========================================================================
// heatmap.js — pure
// ===========================================================================

test("heatmap: buildDays returns 90 zero-filled days ending today, oldest first", () => {
  const days = HM.buildDays([{ bucket: "2026-12-10", providers: { claude: pstat(3, 100) } }], "2026-12-15");
  assert.equal(days.length, 90);
  assert.equal(days[0].day, "2026-09-17");
  assert.equal(days.at(-1).day, "2026-12-15");
  const d10 = days.find((d) => d.day === "2026-12-10");
  assert.equal(d10.cost, 3);
  assert.equal(d10.top, "claude");
  assert.equal(days.filter((d) => d.cost > 0).length, 1);
});

test("heatmap: main provider is decided by cost, tokens only break zero-cost days", () => {
  const [a, b] = HM.buildDays(
    [
      { bucket: "2026-12-14", providers: { claude: pstat(1, 9e9), openai: pstat(2, 1) } },
      { bucket: "2026-12-15", providers: { claude: pstat(0, 5), gemini: pstat(0, 50) } },
    ],
    "2026-12-15",
    2,
  );
  assert.equal(a.top, "openai");
  assert.equal(a.cost, 3);
  assert.equal(b.top, "gemini");
});

test("heatmap: flat rows and garbage values are tolerated", () => {
  const [d] = HM.buildDays([{ bucket: "2026-12-15", cost_usd: "2", total_tokens: -5, requests: "x" }], "2026-12-15", 1);
  assert.deepEqual([d.cost, d.tokens, d.requests, d.top], [2, 0, 0, null]);
  assert.equal(HM.buildDays(null, "2026-12-15").length, 90);
  assert.equal(HM.buildDays([], "bad").length, 0);
});

test("heatmap: the window crosses a leap day correctly", () => {
  const days = HM.buildDays([], "2028-03-01", 3);
  assert.deepEqual(days.map((d) => d.day), ["2028-02-28", "2028-02-29", "2028-03-01"]);
});

test("heatmap: levelScale uses quartiles of positive values; zero is level 0", () => {
  const sc = HM.levelScale([0, 1, 2, 3, 4, 5, 6, 7, 8]);
  assert.deepEqual(sc.thresholds, [2, 4, 6]);
  assert.deepEqual([0, 1, 2, 3, 4, 5, 6, 7, 8].map(sc.levelOf), [0, 1, 1, 2, 2, 3, 3, 4, 4]);
  assert.equal(sc.levelOf(-1), 0);
  assert.equal(HM.levelScale([]).levelOf(5), 0);
  assert.equal(HM.levelScale([0, NaN]).levelOf(1), 0);
});

test("heatmap: layout puts weekdays in rows (Mon=0) and weeks in columns", () => {
  const days = HM.buildDays([], "2026-12-15", 10); // 12-06 (Sun) … 12-15 (Tue)
  const geo = HM.layoutDays(days);
  assert.equal(geo.cells[0].day, "2026-12-06");
  assert.deepEqual([geo.cells[0].col, geo.cells[0].row], [0, 6]);
  assert.deepEqual([geo.cells[1].col, geo.cells[1].row], [1, 0], "Monday starts a new column");
  assert.deepEqual([geo.cells.at(-1).col, geo.cells.at(-1).row], [2, 1]);
  assert.equal(geo.cols, 3);
  assert.equal(geo.cells[1].x, 22 + 15);
  assert.equal(geo.cells[1].y, 16);
  assert.deepEqual(HM.layoutDays([]).cells, []);
});

test("heatmap: month labels never crowd (≥3 columns apart)", () => {
  const geo = HM.layoutDays(HM.buildDays([], "2026-12-15"));
  assert.ok(geo.months.length >= 3);
  for (let i = 1; i < geo.months.length; i++) assert.ok(geo.months[i].col - geo.months[i - 1].col >= 3);
  assert.ok(geo.months.some((m) => m.label === "12月"));
});

// ===========================================================================
// heatmap.js — rendered SVG + interaction
// ===========================================================================

function mkHeat(doc, picks = []) {
  const svg = doc.createElementNS("http://www.w3.org/2000/svg", "svg");
  const tip = doc.createElement("div");
  const legend = doc.createElement("ul");
  doc.body.append(svg, tip, legend);
  const heat = HM.createHeatmap({ svg, tip, legend, onPick: (day) => picks.push(day) });
  return { svg, tip, legend, heat, picks };
}

const SAMPLE = [
  { bucket: "2026-12-01", providers: { claude: pstat(1, 1000) } },
  { bucket: "2026-12-10", providers: { claude: pstat(4, 5000), openai: pstat(2, 100) } },
  { bucket: "2026-12-15", providers: { gemini: pstat(0.5, 20000) } },
];

test("heatmap DOM: 90 cells with day data, levels and a summary label", () => {
  withDom((doc) => {
    const { svg, heat } = mkHeat(doc);
    heat.render({ days: HM.buildDays(SAMPLE, "2026-12-15"), metric: "cost", cur: "USD", rate: 7.25 });
    const cells = svg.querySelectorAll("rect.hm-cell");
    assert.equal(cells.length, 90);
    assert.equal(cells.at(-1).getAttribute("data-day"), "2026-12-15");
    assert.equal(cells.filter((c) => c.getAttribute("data-level") !== "0").length, 3);
    assert.equal(cells.find((c) => c.getAttribute("data-day") === "2026-12-10").getAttribute("data-level"), "4");
    assert.match(svg.getAttribute("aria-label"), /近 90 天花费热力日历，3 天有用量，合计 \$7\.50/);
    assert.ok(svg.querySelectorAll("text.hm-month").length >= 3);
    assert.equal(svg.querySelectorAll("text.hm-wd").length, 3);
    const w = Number(svg.getAttribute("width"));
    const h = Number(svg.getAttribute("height"));
    assert.ok(w >= 260 && w <= 380, `heatmap intrinsic width stays compact (got ${w})`);
    assert.ok(h >= 130 && h <= 200, `heatmap intrinsic height stays compact (got ${h})`);
  });
});

test("heatmap DOM: legend has 少 + 5 swatches + 多", () => {
  withDom((doc) => {
    const { legend, heat } = mkHeat(doc);
    heat.render({ days: HM.buildDays([], "2026-12-15") });
    assert.equal(legend.querySelectorAll("i.hm-swatch").length, 5);
    assert.equal(legend.children[0].textContent, "少");
    assert.equal(legend.children.at(-1).textContent, "多");
  });
});

test("heatmap DOM: hover shows date, cost, tokens and main provider", () => {
  withDom((doc) => {
    const { svg, tip, heat } = mkHeat(doc);
    heat.render({ days: HM.buildDays(SAMPLE, "2026-12-15"), cur: "USD", rate: 7.25 });
    svg.querySelectorAll("rect.hm-cell").find((c) => c.getAttribute("data-day") === "2026-12-10").dispatchEvent(new Event("pointerenter"));
    assert.equal(tip.hidden, false);
    assert.match(tip.textContent, /2026-12-10 周四/);
    assert.match(tip.textContent, /花费\$6\.00/);
    assert.match(tip.textContent, /Token5,100/);
    assert.match(tip.textContent, /主要厂商Claude/);
  });
});

test("heatmap DOM: keyboard ←/→ by day, ↑/↓ by week, Home/End, clamped", () => {
  withDom((doc) => {
    const { svg, tip, heat } = mkHeat(doc);
    heat.render({ days: HM.buildDays(SAMPLE, "2026-12-15") });
    svg.focus();
    assert.equal(heat.activeIndex, 89);
    const key = (k) => {
      const e = new Event("keydown", { key: k });
      svg.dispatchEvent(e);
      return e;
    };
    assert.ok(key("ArrowLeft").defaultPrevented);
    assert.equal(heat.activeIndex, 88);
    key("ArrowUp");
    assert.equal(heat.activeIndex, 81);
    key("ArrowDown");
    key("ArrowRight");
    assert.equal(heat.activeIndex, 89);
    key("ArrowRight");
    key("ArrowDown");
    assert.equal(heat.activeIndex, 89, "clamped at the last day");
    key("Home");
    assert.equal(heat.activeIndex, 0);
    assert.match(tip.textContent, /2026-09-17/);
    key("ArrowUp");
    assert.equal(heat.activeIndex, 0);
    key("End");
    assert.equal(heat.activeIndex, 89);
    assert.equal(key("x").defaultPrevented, false);
  });
});

test("heatmap DOM: Enter / Space / click pick a day; Esc hides the tip", () => {
  withDom((doc) => {
    const picks = [];
    const { svg, tip, heat } = mkHeat(doc, picks);
    heat.render({ days: HM.buildDays(SAMPLE, "2026-12-15") });
    svg.focus();
    svg.dispatchEvent(new Event("keydown", { key: "Enter" }));
    svg.dispatchEvent(new Event("keydown", { key: "ArrowLeft" }));
    svg.dispatchEvent(new Event("keydown", { key: " " }));
    svg.querySelectorAll("rect.hm-cell")[0].dispatchEvent(new Event("click"));
    assert.deepEqual(picks, ["2026-12-15", "2026-12-14", "2026-09-17"]);
    svg.dispatchEvent(new Event("keydown", { key: "Escape" }));
    assert.equal(tip.hidden, true);
  });
});

test("heatmap DOM: token metric re-levels cells; selected day is outlined", () => {
  withDom((doc) => {
    const { svg, heat } = mkHeat(doc);
    heat.render({ days: HM.buildDays(SAMPLE, "2026-12-15"), metric: "tokens", selected: "2026-12-01" });
    const lv = (d) => svg.querySelectorAll("rect.hm-cell").find((c) => c.getAttribute("data-day") === d);
    assert.equal(lv("2026-12-15").getAttribute("data-level"), "4", "most tokens");
    assert.ok(lv("2026-12-01").classList.contains("sel"));
    assert.match(svg.getAttribute("aria-label"), /Token/);
  });
});

test("heatmap DOM: no data → all level 0; no days → empty label", () => {
  withDom((doc) => {
    const { svg, heat } = mkHeat(doc);
    heat.render({ days: HM.buildDays([], "2026-12-15") });
    assert.ok(svg.querySelectorAll("rect.hm-cell").every((c) => c.getAttribute("data-level") === "0"));
    assert.match(svg.getAttribute("aria-label"), /0 天有用量/);
    heat.render({ days: [] });
    assert.match(svg.getAttribute("aria-label"), /暂无数据/);
    assert.equal(heat.cellCount, 0);
  });
});

test("heatmap DOM: hostile provider keys stay text in the tooltip", () => {
  withDom((doc) => {
    doc.created.length = 0;
    const { svg, tip, heat } = mkHeat(doc);
    heat.render({ days: HM.buildDays([{ bucket: "2026-12-15", providers: { [XSS]: pstat(1, 1) } }], "2026-12-15") });
    svg.focus();
    assert.ok(tip.textContent.includes(XSS));
    assertNoInjected(doc);
  });
});

// ===========================================================================
// Heatmap in the app: load, summary, day drill
// ===========================================================================

const heatSeries = (q) =>
  q.get("groupBy") === "provider" && q.get("range") === "90d"
    ? { ok: true, rows: [], byProvider: [{ bucket: "2026-12-10", providers: { claude: pstat(3, 100) } }, { bucket: "2026-12-15", providers: { openai: pstat(1, 50) } }] }
    : { ok: true, rows: defaultSeries(q) };

const heatCalls = (app) => app.tsCalls().filter((c) => c.q.get("groupBy") === "provider");

test("app heat: loads 90 days by provider with the page's provider/client filters", async () => {
  await withApp({ search: "?provider=claude&client=codex", timeseries: heatSeries }, async (app) => {
    const q = heatCalls(app).at(-1).q;
    assert.equal(q.get("range"), "90d");
    assert.equal(q.get("bucket"), "day");
    assert.equal(q.get("provider"), "claude");
    assert.equal(q.get("client"), "codex");
    assert.equal(app.$("heatmap").querySelectorAll("rect.hm-cell").length, 90);
  });
});

test("app heat: sub-heading summarises active days, total and peak", async () => {
  await withApp({ timeseries: heatSeries, prefs: { currency: "USD" } }, async (app) => {
    assert.equal(app.$("heatSub").textContent, "2 天有用量 · 合计 $4.00 · 峰值 2026-12-10 $3.00");
  });
});

test("app heat: picking a day drills the whole page into that day", async () => {
  await withApp({ timeseries: heatSeries }, async (app) => {
    app.$("heatmap").querySelectorAll("rect.hm-cell").find((c) => c.getAttribute("data-day") === "2026-12-10").dispatchEvent(new Event("click"));
    await flush();
    const q = app.dashCalls().at(-1).q;
    assert.deepEqual([q.get("range"), q.get("from"), q.get("to")], ["custom", "2026-12-10", "2026-12-10"]);
    assert.equal(app.$("ledgerTitle").textContent, "2026-12-10 花费");
    assert.equal(app.$("dayChip").hidden, false);
    assert.equal(app.$("dayChipText").textContent, "仅看 2026-12-10");
    assert.equal(app.$("rangeSeg").dataset.overridden, "true");
    assert.match(globalThis.history.lastUrl, /day=2026-12-10/);
    assert.equal(app.$("trendTitle").textContent, "2026-12-10 分时走势");
    assert.equal(app.$("trendChart").querySelectorAll("rect.now").length, 0, "no 'now' marker on a past day");
    assert.ok(app.$("heatmap").querySelectorAll("rect.sel").length === 1);
    assert.match(app.$("liveStatus").textContent, /2026-12-10/);
  });
});

test("app heat: the chip × and re-picking the same day both clear the drill", async () => {
  await withApp({ search: "?day=2026-12-10", timeseries: heatSeries }, async (app) => {
    assert.equal(app.dashCalls()[0].q.get("from"), "2026-12-10");
    app.$("dayChipClear").click();
    await flush();
    assert.equal(app.dashCalls().at(-1).q.get("range"), "today");
    assert.equal(app.$("dayChip").hidden, true);
    assert.equal(app.doc.activeElement, app.$("heatmap"));
    const cell = () => app.$("heatmap").querySelectorAll("rect.hm-cell").find((c) => c.getAttribute("data-day") === "2026-12-10");
    cell().dispatchEvent(new Event("click"));
    await flush();
    assert.equal(app.dashCalls().at(-1).q.get("from"), "2026-12-10");
    cell().dispatchEvent(new Event("click"));
    await flush();
    assert.equal(app.dashCalls().at(-1).q.get("range"), "today");
  });
});

test("app heat: choosing any range (even the current one) leaves day mode", async () => {
  await withApp({ search: "?day=2026-12-03" }, async (app) => {
    app.pick("rangeSeg", "今天");
    await flush();
    assert.equal(app.dashCalls().at(-1).q.get("range"), "today");
    assert.doesNotMatch(globalThis.history.lastUrl, /day=/);
  });
});

test("app heat: invalid ?day= values are ignored", async () => {
  for (const bad of ["2026-02-30", "yesterday", "<b>", "2026-12-1"]) {
    await withApp({ search: `?day=${encodeURIComponent(bad)}` }, async (app) => {
      assert.equal(app.dashCalls()[0].q.get("range"), "today", bad);
      assert.equal(app.$("dayChip").hidden, true);
    });
  }
});

test("app heat: keyboard Enter on the focused day drills; failure degrades to a notice", async () => {
  await withApp({ timeseries: heatSeries }, async (app) => {
    const svg = app.$("heatmap");
    svg.focus();
    app.press("ArrowLeft", {}, svg);
    app.press("Enter", {}, svg);
    await flush();
    assert.equal(app.dashCalls().at(-1).q.get("from"), "2026-12-14");
  });
  await withApp({ timeseries: (q) => (q.get("groupBy") ? res(500, { ok: false }) : { ok: true, rows: [] }) }, async (app) => {
    assert.equal(app.$("heatSub").textContent, "热力日历暂不可用");
  });
});

// ===========================================================================
// Trend chart: bar / line toggle and legend isolation
// ===========================================================================

function mkChart(doc) {
  const svg = doc.createElementNS("http://www.w3.org/2000/svg", "svg");
  const tip = doc.createElement("div");
  const legend = doc.createElement("ul");
  const wrap = doc.createElement("div");
  wrap.append(svg, tip);
  doc.body.append(wrap, legend);
  return { svg, legend, chart: C.createTrendChart({ svg, tip, legend, wrap }) };
}

const TWO_DAYS = [
  { bucket: "2026-12-14", providers: { claude: pstat(4, 10), openai: pstat(1, 10) } },
  { bucket: "2026-12-15", providers: { claude: pstat(2, 10), openai: pstat(3, 10) } },
];

test("chart: line mode draws one polyline per provider and no stacked bars", () => {
  withDom((doc) => {
    const { svg, chart } = mkChart(doc);
    chart.render({ rows: TWO_DAYS, metric: "cost", cur: "USD", rate: 1, bucket: "day", type: "line" });
    assert.equal(svg.querySelectorAll("polyline.line").length, 2);
    assert.equal(svg.querySelectorAll("rect.bar").length, 0);
    assert.equal(svg.querySelectorAll("circle.pt").length, 4);
    assert.equal(svg.querySelectorAll("polyline.line")[0].getAttribute("points").split(" ").length, 2);
    const labels = svg.querySelectorAll("g.axis text").filter((t) => t.getAttribute("text-anchor") === "end").map((t) => t.textContent);
    assert.equal(labels.at(-1), "$4", "axis tops at the largest single value, not the stack");
    assert.match(svg.getAttribute("aria-label"), /^按厂商分线的/);
  });
});

test("chart: bar mode stacks rects tagged by provider", () => {
  withDom((doc) => {
    const { svg, chart } = mkChart(doc);
    chart.render({ rows: TWO_DAYS, metric: "cost", cur: "USD", rate: 1, bucket: "day", type: "bar" });
    assert.equal(svg.querySelectorAll("rect.bar").length, 4);
    assert.deepEqual([...new Set(svg.querySelectorAll("rect.bar").map((r) => r.getAttribute("data-p")))].sort(), ["claude", "openai"]);
    assert.match(svg.getAttribute("aria-label"), /^按厂商堆叠的/);
  });
});

test("chart: legend buttons isolate one provider and dim the rest (bars)", () => {
  withDom((doc) => {
    const { svg, legend, chart } = mkChart(doc);
    const seen = [];
    chart.render({ rows: TWO_DAYS, metric: "cost", cur: "USD", rate: 1, bucket: "day", onIsolate: (p) => seen.push(p) });
    const btn = (p) => legend.querySelectorAll("button.legend-btn").find((b) => b.dataset.provider === p);
    assert.equal(btn("openai").getAttribute("aria-pressed"), "false");
    btn("openai").click();
    assert.equal(chart.isolated, "openai");
    assert.equal(btn("openai").getAttribute("aria-pressed"), "true");
    assert.ok(svg.querySelectorAll("rect.bar").filter((r) => r.getAttribute("data-p") === "claude").every((r) => r.classList.contains("dim")));
    assert.ok(svg.querySelectorAll("rect.bar").filter((r) => r.getAttribute("data-p") === "openai").every((r) => !r.classList.contains("dim")));
    assert.equal(doc.activeElement, btn("openai"), "focus survives the re-render");
    assert.match(svg.getAttribute("aria-label"), /突出显示 OpenAI/);
    btn("openai").click();
    assert.equal(chart.isolated, null);
    assert.equal(svg.querySelectorAll("rect.dim").length, 0);
    assert.equal(doc.activeElement, btn("openai"));
    assert.deepEqual(seen, ["openai", null]);
  });
});

test("chart: isolation in line mode dims other lines and draws the chosen one last", () => {
  withDom((doc) => {
    const { svg, chart } = mkChart(doc);
    chart.render({ rows: TWO_DAYS, metric: "cost", cur: "USD", rate: 1, bucket: "day", type: "line" });
    chart.isolate("claude");
    const lines = svg.querySelectorAll("polyline.line");
    assert.equal(lines.at(-1).getAttribute("data-p"), "claude");
    assert.ok(lines[0].classList.contains("dim"));
    assert.ok(!lines.at(-1).classList.contains("dim"));
  });
});

test("chart: isolation persists across renders and resets when the provider disappears", () => {
  withDom((doc) => {
    const { svg, chart } = mkChart(doc);
    chart.render({ rows: TWO_DAYS, metric: "cost", cur: "USD", rate: 1, bucket: "day" });
    chart.isolate("claude");
    chart.render({ rows: TWO_DAYS, metric: "tokens", cur: "USD", rate: 1, bucket: "day" });
    assert.equal(chart.isolated, "claude");
    chart.render({ rows: [{ bucket: "2026-12-15", providers: { gemini: pstat(1, 1) } }], metric: "cost", cur: "USD", rate: 1, bucket: "day" });
    assert.equal(chart.isolated, null);
    assert.equal(svg.querySelectorAll("rect.dim").length, 0);
  });
});

test("app chart: 柱状/折线 toggle persists and isolation is announced", async () => {
  await withApp(async (app) => {
    assert.equal(app.$("chartTypeSeg").getAttribute("aria-label"), "图表类型");
    app.pick("chartTypeSeg", "折线");
    assert.ok(app.$("trendChart").querySelectorAll("polyline.line").length >= 1);
    assert.equal(JSON.parse(globalThis.localStorage.getItem("cuh.prefs.v2")).chartType, "line");
    app.$("chartLegend").querySelector("button.legend-btn").click();
    assert.match(app.$("liveStatus").textContent, /趋势图突出显示 Claude/);
  });
  await withApp({ prefs: { chartType: "zigzag" } }, async (app) => {
    assert.ok(app.$("trendChart").querySelectorAll("rect.bar").length > 0, "unknown saved type falls back to bars");
  });
});

// ===========================================================================
// Comparison mode in the app
// ===========================================================================

const CMP = { comparison: { label: "昨天同时段", fromTs: 0, toTs: 1, summary: { cost_usd: 1.5, total_tokens: 200000, requests: 4, cache_hit_rate_pct: 40 } } };

test("app compare: off by default; toggling requests compare=1 and mirrors cmp=1", async () => {
  await withApp({ over: CMP }, async (app) => {
    assert.equal(app.dashCalls()[0].q.get("compare"), null);
    assert.equal(app.$("compareBtn").getAttribute("aria-pressed"), "false");
    assert.equal(app.$("compareLine").hidden, true);
    app.$("compareBtn").click();
    await flush();
    assert.equal(app.dashCalls().at(-1).q.get("compare"), "1");
    assert.equal(app.$("compareBtn").getAttribute("aria-pressed"), "true");
    assert.match(globalThis.history.lastUrl, /cmp=1/);
    assert.match(app.$("liveStatus").textContent, /已刷新|已开启环比对比/);
  });
});

test("app compare: hero line and facts show signed deltas with tones", async () => {
  await withApp({ over: CMP, search: "?cmp=1&currency=USD" }, async (app) => {
    const line = app.$("compareLine");
    assert.equal(line.hidden, false);
    assert.equal(line.textContent, "较昨天同时段 ▲ +30.0%（$1.50 → $1.95）");
    assert.equal(line.querySelector("b").dataset.tone, "bad", "more spend is flagged");
    const d = (k) => app.doc.querySelector(`[data-delta="${k}"]`);
    assert.equal(d("tokens").textContent, "▼ -2.5%");
    assert.equal(d("tokens").dataset.tone, "neutral");
    assert.equal(d("requests").textContent, "= 持平");
    assert.equal(d("cacheHit").textContent, "▲ +2.5 个百分点");
    assert.equal(d("cacheHit").dataset.tone, "good");
    assert.match(d("tokens").title, /昨天同时段：20 万/);
  });
});

test("app compare: 'all' range explains there is nothing to compare", async () => {
  await withApp({ over: { comparison: null }, search: "?cmp=1&range=all" }, async (app) => {
    assert.equal(app.$("compareLine").textContent, "这个范围没有可对比的上一周期");
    assert.ok(app.doc.querySelectorAll("[data-delta]").every((d) => d.hidden));
  });
});

test("app compare: switching off hides every delta and drops compare=1", async () => {
  await withApp({ over: CMP, search: "?cmp=1" }, async (app) => {
    app.$("compareBtn").click();
    await flush();
    assert.equal(app.dashCalls().at(-1).q.get("compare"), null);
    assert.equal(app.$("compareLine").hidden, true);
    assert.ok(app.doc.querySelectorAll("[data-delta]").every((d) => d.hidden && d.textContent === ""));
    assert.doesNotMatch(globalThis.history.lastUrl, /cmp=/);
  });
});

test("app compare: a hostile comparison label is rendered as text", async () => {
  await withApp({ over: { comparison: { ...CMP.comparison, label: XSS } }, search: "?cmp=1" }, async (app) => {
    assert.ok(app.$("compareLine").textContent.includes(XSS));
    assertNoInjected(app.doc);
  });
});

// ===========================================================================
// Projection + budgets in the app
// ===========================================================================

const FC = {
  forecast: {
    day: { cost_usd: 2, elapsed_ms: 12 * H, period_ms: D, byProvider: [{ provider: "claude", cost_usd: 1.5, total_tokens: 1 }, { provider: "openai", cost_usd: 0.5, total_tokens: 1 }] },
    month: { cost_usd: 30, elapsed_ms: 15 * D, period_ms: 30 * D, byProvider: [{ provider: "claude", cost_usd: 30, total_tokens: 1 }] },
  },
};
const BUDGET = "cuh.budget.v1";

test("app forecast: cards show run-rate projection, progress and provider split", async () => {
  await withApp({ over: FC, prefs: { currency: "USD" } }, async (app) => {
    const day = app.$("forecastDay");
    assert.equal(app.$("forecastBlock").hidden, false);
    assert.match(day.textContent, /今日预计\$4\.00/);
    assert.match(day.textContent, /已花 \$2\.00 · 今天已过 50%/);
    assert.match(day.textContent, /Claude \$3\.00（75%） · OpenAI \$1\.00（25%）/);
    assert.match(day.textContent, /未设置预算/);
    assert.match(app.$("forecastMonth").textContent, /本月预计\$60\.00/);
    assert.equal(day.dataset.level, "none");
  });
});

test("app forecast: early-period projections are flagged as low confidence", async () => {
  const early = { forecast: { ...FC.forecast, day: { ...FC.forecast.day, elapsed_ms: 0.5 * H } } };
  await withApp({ over: early }, async (app) => {
    assert.match(app.$("forecastDay").textContent, /数据较少，仅供参考/);
    assert.doesNotMatch(app.$("forecastMonth").textContent, /仅供参考/);
  });
});

test("app forecast: hidden when the server sends no forecast", async () => {
  await withApp(async (app) => assert.equal(app.$("forecastBlock").hidden, true));
});

test("app budget: saving in CNY stores USD and re-renders with a meter", async () => {
  await withApp({ over: FC }, async (app) => {
    app.$("budgetEdit").open = true;
    app.$("budgetDaily").value = "29";
    app.$("budgetMonthly").value = "";
    app.$("budgetForm").dispatchEvent(new Event("submit"));
    const saved = JSON.parse(globalThis.localStorage.getItem(BUDGET));
    assert.equal(saved.daily, 4);
    assert.equal(saved.monthly, null);
    const meter = app.$("forecastDay").querySelector("[role=meter]");
    assert.equal(meter.getAttribute("aria-valuenow"), "50");
    assert.match(app.$("forecastDay").textContent, /预算 ¥29\.00 · 已用 50%/);
    assert.equal(app.$("forecastDay").dataset.level, "ok");
    assert.match(app.$("liveStatus").textContent, /预算已保存/);
    assert.equal(app.$("budgetEdit").open, false);
  });
});

test("app budget: ≥80% warns once; re-renders do not repeat the announcement", async () => {
  await withApp({ over: FC, storage: { [BUDGET]: { daily: 2.4 } }, prefs: { currency: "USD" } }, async (app) => {
    assert.equal(app.$("forecastDay").dataset.level, "warn");
    assert.equal(app.$("forecastBlock").dataset.alert, "warn");
    assert.match(app.$("forecastDay").textContent, /已用 83% · 按当前速度将超出/);
    assert.match(app.$("liveStatus").textContent, /今日花费已达预算的 83%/);
    app.$("liveStatus").textContent = "marker";
    app.pick("currencySeg", "¥ 人民币");
    app.$("refreshBtn").click();
    await flush();
    assert.doesNotMatch(app.$("liveStatus").textContent, /预算/);
  });
});

test("app budget: ≥100% is 'over' with a meter capped at 100", async () => {
  await withApp({ over: FC, storage: { [BUDGET]: { daily: 1.5, monthly: 1000 } }, prefs: { currency: "USD" } }, async (app) => {
    const day = app.$("forecastDay");
    assert.equal(day.dataset.level, "over");
    assert.match(day.textContent, /已用 133% · 已超出/);
    assert.equal(day.querySelector("[role=meter]").getAttribute("aria-valuenow"), "100");
    assert.equal(day.querySelector("[role=meter] span").style.width, "100%");
    assert.equal(app.$("forecastMonth").dataset.level, "ok");
    assert.equal(app.$("forecastBlock").dataset.alert, "over");
    assert.match(app.$("liveStatus").textContent, /已超出预算/);
  });
});

test("app budget: invalid input shows an error and keeps the old budget", async () => {
  await withApp({ over: FC, storage: { [BUDGET]: { daily: 5 } } }, async (app) => {
    app.$("budgetDaily").value = "-3";
    app.$("budgetForm").dispatchEvent(new Event("submit"));
    assert.match(app.$("budgetError").textContent, /日预算需要是大于 0 的数字/);
    assert.equal(JSON.parse(globalThis.localStorage.getItem(BUDGET)).daily, 5);
    assert.equal(app.doc.activeElement, app.$("budgetDaily"));
  });
});

test("app budget: clear removes the stored budget", async () => {
  await withApp({ over: FC, storage: { [BUDGET]: { daily: 5, monthly: 50 } } }, async (app) => {
    app.$("budgetClear").click();
    assert.equal(globalThis.localStorage.getItem(BUDGET), null);
    assert.equal(app.$("budgetDaily").value, "");
    assert.match(app.$("forecastDay").textContent, /未设置预算/);
  });
});

test("app budget: corrupt or hostile stored budgets are ignored", async () => {
  for (const raw of ["{not json", JSON.stringify({ daily: "<img>", monthly: -1 }), JSON.stringify([1])]) {
    await withApp({ over: FC, storage: { [BUDGET]: raw } }, async (app) => {
      assert.match(app.$("forecastDay").textContent, /未设置预算/);
      assert.equal(app.$("forecastDay").dataset.level, "none");
    });
  }
});

test("app budget: the form shows amounts in the display currency", async () => {
  await withApp({ over: FC, storage: { [BUDGET]: { daily: 10 } } }, async (app) => {
    app.$("budgetEdit").dispatchEvent(new Event("toggle"));
    assert.equal(app.$("budgetDaily").value, "72.5");
    assert.ok(app.doc.querySelectorAll("[data-cur-sym]").every((e) => e.textContent === "¥"));
  });
});

// ===========================================================================
// report.js — escaping + layout
// ===========================================================================

test("report: escapeMarkdown neutralises links, images, HTML, emphasis, code and pipes", () => {
  const e = R.escapeMarkdown("![x](http://e) [l](javascript:alert(1)) <img src=x> **b** _i_ `c` a|b ~~s~~ &lt;");
  assert.doesNotMatch(e, /(^|[^\\])\[/);
  assert.doesNotMatch(e, /(^|[^\\])</);
  assert.doesNotMatch(e, /(^|[^\\])\|/);
  assert.doesNotMatch(e, /(^|[^\\])`/);
  assert.doesNotMatch(e, /(^|[^\\])\*/);
  assert.match(e, /\\&lt;/);
  assert.equal(R.escapeMarkdown("¥14.14 - 1. ok"), "¥14.14 - 1. ok", "numbers stay readable");
});

test("report: cleanText strips control chars, newlines and line separators", () => {
  assert.equal(R.cleanText("a\nb\r\nc\td\u0007e f  g"), "a b c de f g");
  assert.equal(R.cleanText(null), "");
});

test("report: displayWidth counts CJK as 2 columns", () => {
  assert.equal(R.displayWidth("abc"), 3);
  assert.equal(R.displayWidth("账号"), 4);
  assert.equal(R.displayWidth("¥1"), 2);
  assert.equal(R.displayWidth("（）"), 4);
});

const MODEL = {
  title: "UsageHub 用量账单",
  period: "今天（2026-12-15）",
  generated: "2026-12-15 09:30（UTC+8）",
  filters: ["厂商：Claude"],
  totals: [
    ["花费", "$1.95"],
    ["Token", "19.5 万"],
  ],
  comparison: "较昨天同时段：费用 +30.0%",
  forecast: ["今日预计 $4.00"],
  sections: [{ title: "账号（前 2 项）", columns: ["名称", "花费"], rows: [["owner@example.com", "$1.50"], ["备用账号", "$0.45"]] }],
};

test("report: Markdown has headings, bullets and a well-formed table", () => {
  const md = R.buildReport(MODEL, "markdown");
  assert.match(md, /^# UsageHub 用量账单\n/);
  assert.match(md, /\n- 范围：今天（2026-12-15）\n/);
  assert.match(md, /\n- \*\*花费\*\*：\$1\.95\n/);
  assert.match(md, /\n- \*\*环比\*\*：较昨天同时段：费用 \+30\.0%\n/);
  assert.match(md, /## 预计与预算\n- 今日预计 \$4\.00/);
  const table = md.split("\n").filter((l) => l.startsWith("|"));
  assert.equal(table.length, 4);
  assert.ok(table.every((l) => l.split("|").length === 4));
  assert.equal(table[1], "| --- | --- |");
});

test("report: plain text aligns columns using display width", () => {
  const txt = R.buildReport(MODEL, "text");
  assert.match(txt, /^UsageHub 用量账单\n=+\n/);
  assert.doesNotMatch(txt, /[#*|]/);
  const lines = txt.split("\n");
  const head = lines.findIndex((l) => l.startsWith("名称"));
  const body = lines.slice(head + 2).filter((l) => l.includes("$")).slice(0, 2);
  assert.equal(body.length, 2);
  const at = body.map((l) => R.displayWidth(l.slice(0, l.indexOf("$"))));
  assert.equal(at[0], at[1], "money column starts at the same display column");
});

test("report: hostile names cannot break out of the table or inject markup", () => {
  const evil = { ...MODEL, filters: [XSS], sections: [{ title: XSS, columns: ["名称", "花费"], rows: [[`${XSS}\n| injected | row |`, "$1"]] }] };
  const md = R.buildReport(evil, "markdown");
  const rows = md.split("\n").filter((l) => l.startsWith("|"));
  assert.equal(rows.length, 3, "newline in a name did not add a row");
  assert.ok(rows.every((l) => l.split(/(?<!\\)\|/).length === 4), "no unescaped pipes inside cells");
  assert.doesNotMatch(md, /(^|[^\\])<img/);
  assert.doesNotMatch(md, /(^|[^\\])<script/);
  const txt = R.buildReport(evil, "text");
  const tl = txt.split("\n");
  assert.ok(!tl.some((l) => /^\s*\| injected/.test(l)), "newline did not start a new line");
  const sep = tl.findIndex((l) => /^-+  -+$/.test(l));
  assert.ok(sep > 0);
  assert.match(tl[sep + 1], /…\s+\$1$/, "long hostile name is truncated on one row");
  assert.equal(tl[sep + 2], "");
});

test("report: empty sections and missing fields degrade gracefully", () => {
  const md = R.buildReport({ sections: [{ title: "空", columns: ["a"], rows: [] }, null, { title: "bad" }] }, "markdown");
  assert.match(md, /## 空\n_无记录_/);
  assert.match(R.buildReport({}, "text"), /^UsageHub 用量账单/);
  assert.match(R.buildReport({}, "markdown"), /由 UsageHub 生成/);
});

// ===========================================================================
// Report dialog + print in the app
// ===========================================================================

test("app report: button opens a modal with a Markdown summary of the current view", async () => {
  await withApp({ over: { ...FC, ...CMP }, search: "?cmp=1&provider=claude&currency=USD" }, async (app) => {
    app.$("reportBtn").click();
    assert.equal(app.$("reportDialogWrap").hidden, false);
    assert.equal(app.$("reportDialog").getAttribute("aria-modal"), "true");
    assert.equal(app.doc.activeElement, app.$("reportCopy"));
    const text = app.$("reportText").value;
    assert.match(text, /^# UsageHub 用量账单/);
    assert.match(text, /范围：今天（2026-12-15）/);
    assert.match(text, /厂商：Claude/);
    assert.match(text, /\*\*花费\*\*：\$1\.95（约合 ¥14\.14）/);
    assert.match(text, /\*\*环比\*\*：较昨天同时段：费用 \+30\.0%/);
    assert.match(text, /今日预计 \$4\.00（已花 \$2\.00）/);
    assert.match(text, /## 按厂商\n\| 厂商 \| 花费 \| 占比 \| Token \|/);
    assert.match(text, /生成时间：2026-12-15 09:30（UTC\+8）/);
  });
});

test("app report: plain-text toggle, current tab + search are reflected", async () => {
  await withApp(async (app) => {
    app.$("tab-account").click();
    app.$("drillSearch").value = "owner";
    app.$("drillSearch").dispatchEvent(new Event("input"));
    app.press("s");
    app.pick("reportFormatSeg", "纯文本");
    const text = app.$("reportText").value;
    assert.match(text, /^UsageHub 用量账单\n=/);
    assert.match(text, /\[账号（前 1 项）\]/);
    assert.match(text, /明细搜索：owner/);
    assert.match(text, /owner@example\.com/);
    assert.equal(JSON.parse(globalThis.localStorage.getItem("cuh.prefs.v2")).reportFormat, "text");
  });
});

test("app report: copy uses the clipboard API", async () => {
  const copied = [];
  await withApp({ clipboard: { writeText: async (t) => copied.push(t) } }, async (app) => {
    app.$("reportBtn").click();
    app.$("reportCopy").click();
    await flush();
    assert.equal(copied.length, 1);
    assert.equal(copied[0], app.$("reportText").value);
    assert.match(app.$("reportMsg").textContent, /已复制 Markdown 摘要/);
  });
});

test("app report: without clipboard access the text is selected for manual copy", async () => {
  await withApp({ clipboard: { writeText: async () => Promise.reject(new Error("denied")) } }, async (app) => {
    app.$("reportBtn").click();
    let selected = false;
    app.$("reportText").select = () => (selected = true);
    app.$("reportCopy").click();
    await flush();
    assert.equal(selected, true);
    assert.equal(app.doc.activeElement, app.$("reportText"));
    assert.match(app.$("reportMsg").textContent, /请按 Ctrl\+C/);
  });
});

test("app report: Esc closes and restores focus; other shortcuts are suspended while open", async () => {
  await withApp({ theme: "light" }, async (app) => {
    app.$("reportBtn").focus();
    app.$("reportBtn").click();
    const n = app.dashCalls().length;
    app.press("r", {}, app.$("reportCopy"));
    app.press("t", {}, app.$("reportCopy"));
    app.press("?", {}, app.$("reportCopy"));
    await flush();
    assert.equal(app.dashCalls().length, n);
    assert.equal(app.doc.documentElement.dataset.theme, "light");
    assert.equal(app.$("shortcutHelp").hidden, true);
    assert.ok(app.press("Escape", {}, app.$("reportCopy")).defaultPrevented);
    assert.equal(app.$("reportDialogWrap").hidden, true);
    assert.equal(app.doc.activeElement, app.$("reportBtn"));
  });
});

test("app report: Tab and Shift+Tab cycle inside the dialog; backdrop closes", async () => {
  await withApp(async (app) => {
    app.$("reportBtn").click();
    const dlg = app.$("reportDialog");
    const order = dlg.querySelectorAll("button, textarea, select, input").filter((el) => el.getAttribute("tabindex") !== "-1");
    app.$(order.at(-1).id || "reportPrint").focus();
    app.press("Tab", {}, app.doc.activeElement);
    assert.equal(app.doc.activeElement, order[0], "wraps to the first control");
    app.press("Tab", { shiftKey: true }, app.doc.activeElement);
    assert.equal(app.doc.activeElement, order.at(-1), "wraps back to the last control");
    app.$("reportDialogWrap").dispatchEvent(new Event("click"));
    assert.equal(app.$("reportDialogWrap").hidden, true);
  });
});

test("app print: button and p shortcut call window.print with a print header", async () => {
  await withApp(async (app) => {
    let printed = 0;
    app.win.print = () => printed++;
    app.$("reportBtn").click();
    app.$("reportPrint").click();
    app.press("Escape", {}, app.$("reportPrint"));
    app.press("p");
    assert.equal(printed, 2);
    assert.match(app.$("printMeta").textContent, /^UsageHub 用量账单 · 今天（2026-12-15） · 生成于 2026-12-15 09:30/);
  });
});

test("app report: hostile row names are escaped in the Markdown summary", async () => {
  await withApp({ over: { byAccount: [row(`${XSS}](javascript:alert(1))|x`)] } }, async (app) => {
    app.$("tab-account").click();
    app.$("reportBtn").click();
    const md = app.$("reportText").value;
    const line = md.split("\n").find((l) => l.includes("javascript"));
    assert.doesNotMatch(line, /(^|[^\\])[<\]]/);
    assert.equal(line.split(/(?<!\\)\|/).length, 7);
    assertNoInjected(app.doc);
  });
});

test("print CSS: hides controls and keeps the ledger, forecast and active table", () => {
  const css = fs.readFileSync(path.join(UI, "styles.css"), "utf8");
  const print = css.slice(css.indexOf("@media print"));
  for (const sel of [".controls", ".masthead-actions", ".fleet", ".drill-tools", ".overlay", ".row-toggle"]) assert.ok(print.includes(sel), sel);
  assert.match(print, /\.tabs \.tab:not\(\[aria-selected="true"\]\)/);
  assert.match(print, /print-color-adjust: exact/);
  assert.doesNotMatch(print.slice(0, print.indexOf("}") + 1), /\.forecast\s*\{\s*display:\s*none/);
});

// ===========================================================================
// presets.js
// ===========================================================================

function memStore(init = {}) {
  const m = new Map(Object.entries(init));
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), _m: m };
}

test("presets: three built-ins that survive sanitising unchanged", () => {
  assert.equal(P.BUILTIN_PRESETS.length, 3);
  for (const b of P.BUILTIN_PRESETS) assert.deepEqual(P.sanitizeState(b.state), b.state, b.name);
  assert.ok(Object.isFrozen(P.BUILTIN_PRESETS));
});

test("presets: sanitizeState applies the URL allow-list", () => {
  assert.deepEqual(P.sanitizeState({ range: "1y", provider: XSS, client: "<b>", tab: "admin", q: `  ${"x".repeat(200)}`, currency: "BTC" }), {
    range: "today",
    provider: "",
    client: "",
    tab: "provider",
    q: "x".repeat(80),
  });
  assert.deepEqual(P.sanitizeState(null), { range: "today", provider: "", client: "", tab: "provider", q: "" });
  assert.equal(P.sanitizeState({ currency: "USD" }).currency, "USD");
});

test("presets: corrupt / foreign storage degrades safely", () => {
  assert.deepEqual(P.loadPresets(memStore({ [P.PRESET_KEY]: "{oops" })), []);
  assert.deepEqual(P.loadPresets(memStore({ [P.PRESET_KEY]: '{"a":1}' })), []);
  assert.deepEqual(P.loadPresets(memStore()), []);
  assert.deepEqual(P.loadPresets(null), []);
  const mixed = [
    { id: "p1", name: "ok", state: { range: "7d" } },
    { id: "p1", name: "dup id", state: {} },
    { id: "evil<", name: "bad id", state: {} },
    { id: "p2", name: "   ", state: {} },
    null,
    "str",
    { id: "p3", name: XSS, state: { provider: "nope" } },
  ];
  const out = P.loadPresets(memStore({ [P.PRESET_KEY]: JSON.stringify(mixed) }));
  assert.deepEqual(out.map((p) => p.id), ["p1", "p3"]);
  assert.equal(out[1].state.provider, "");
  assert.equal(out[1].name.length <= P.NAME_MAX, true);
});

test("presets: loading caps at MAX_PRESETS", () => {
  const many = Array.from({ length: 30 }, (_, i) => ({ id: `p${i + 1}`, name: `n${i}`, state: {} }));
  assert.equal(P.loadPresets(memStore({ [P.PRESET_KEY]: JSON.stringify(many) })).length, P.MAX_PRESETS);
});

test("presets: upsert adds, overwrites by name, and validates", () => {
  let r = P.upsertPreset([], "  本机 Codex  ", { range: "7d", provider: "openai", client: "codex", tab: "model", q: "" });
  assert.equal(r.preset.id, "p1");
  assert.equal(r.preset.name, "本机 Codex");
  assert.equal(r.updated, false);
  const list = r.list;
  r = P.upsertPreset(list, "本机 Codex", { range: "30d" });
  assert.equal(r.updated, true);
  assert.equal(r.list.length, 1);
  assert.equal(r.list[0].state.range, "30d");
  r = P.upsertPreset(r.list, "另一个", {});
  assert.equal(r.preset.id, "p2");
  assert.match(P.upsertPreset([], "", {}).error, /名字/);
  assert.match(P.upsertPreset([], "近 7 天全部模型", {}).error, /内置/);
  const full = Array.from({ length: P.MAX_PRESETS }, (_, i) => ({ id: `p${i + 1}`, name: `n${i}`, state: {} }));
  assert.match(P.upsertPreset(full, "one more", {}).error, /最多/);
});

test("presets: rename and remove", () => {
  const list = [
    { id: "p1", name: "a", state: {} },
    { id: "p2", name: "b", state: {} },
  ];
  assert.equal(P.renamePreset(list, "p1", "c").list[0].name, "c");
  assert.match(P.renamePreset(list, "p1", "b").error, /同名/);
  assert.match(P.renamePreset(list, "p9", "z").error, /不存在/);
  assert.match(P.renamePreset(list, "p1", " ").error, /不能为空/);
  assert.deepEqual(P.removePreset(list, "p1").map((p) => p.id), ["p2"]);
  assert.deepEqual(P.removePreset(list, "nope").length, 2);
});

test("presets: save round-trips custom presets only; storage errors are reported", () => {
  const st = memStore();
  const list = [...P.BUILTIN_PRESETS, { id: "p1", name: "x", builtin: false, state: P.sanitizeState({ range: "7d" }) }];
  assert.equal(P.savePresets(st, list), true);
  assert.deepEqual(JSON.parse(st.getItem(P.PRESET_KEY)).map((p) => p.id), ["p1"]);
  assert.deepEqual(P.loadPresets(st)[0].state.range, "7d");
  assert.equal(P.savePresets({ setItem: () => { throw new Error("quota"); } }, list), false);
});

test("presets: matchPreset finds the exact view (currency only if pinned)", () => {
  const all = P.allPresets([{ id: "p1", name: "usd", state: { range: "7d", provider: "", client: "", tab: "model", q: "", currency: "USD" } }]);
  assert.equal(P.matchPreset(all, { range: "7d", tab: "model" }), "builtin-7d-models");
  assert.equal(P.matchPreset(all, { range: "month", provider: "claude", tab: "device", q: "us_fleet" }), "builtin-us5-claude-month");
  assert.equal(P.matchPreset(all, { range: "30d" }), "");
  assert.equal(P.allPresets(null).length, 3);
});

// ===========================================================================
// Presets in the app
// ===========================================================================

test("app presets: the select lists built-ins and applies one", async () => {
  await withApp(async (app) => {
    const sel = app.$("presetSelect");
    assert.deepEqual(sel.options.map((o) => o.textContent), ["视图预设…", "美国 5 号 Claude 本月", "本机 Gemini 今日", "近 7 天全部模型"]);
    sel.value = "builtin-us5-claude-month";
    sel.dispatchEvent(new Event("change"));
    await flush();
    const q = app.dashCalls().at(-1).q;
    assert.equal(q.get("range"), "month");
    assert.equal(q.get("provider"), "claude");
    assert.equal(app.$("tab-device").getAttribute("aria-selected"), "true");
    assert.equal(app.$("drillSearch").value, "us_fleet");
    assert.match(globalThis.history.lastUrl, /range=month&provider=claude&tab=device&q=/);
    assert.match(app.$("liveStatus").textContent, /美国 5 号 Claude 本月|已刷新/);
    assert.equal(sel.value, "builtin-us5-claude-month", "select reflects the active preset");
  });
});

test("app presets: save the current view, apply it later, then delete it", async () => {
  await withApp(async (app) => {
    app.pick("rangeSeg", "30 天");
    app.pick("providerSeg", "OpenAI");
    app.$("tab-model").click();
    app.$("presetName").value = "我的 OpenAI 月报";
    app.$("presetForm").dispatchEvent(new Event("submit"));
    assert.match(app.$("presetMsg").textContent, /已保存「我的 OpenAI 月报」/);
    const stored = JSON.parse(globalThis.localStorage.getItem(P.PRESET_KEY));
    assert.deepEqual(stored[0].state, { range: "30d", provider: "openai", client: "", tab: "model", q: "" });
    assert.equal(app.$("presetSelect").value, "p1");
    app.pick("rangeSeg", "今天");
    assert.equal(app.$("presetSelect").value, "");
    app.$("presetList").querySelector("button").click();
    await flush();
    assert.equal(app.dashCalls().at(-1).q.get("range"), "30d");
    app.$("presetList").querySelectorAll("button")[1].click();
    assert.deepEqual(JSON.parse(globalThis.localStorage.getItem(P.PRESET_KEY)), []);
    assert.match(app.$("presetList").textContent, /还没有自定义预设/);
    assert.match(app.$("presetMsg").textContent, /已删除/);
  });
});

test("app presets: validation errors are shown and nothing is stored", async () => {
  await withApp(async (app) => {
    app.$("presetName").value = "   ";
    app.$("presetForm").dispatchEvent(new Event("submit"));
    assert.match(app.$("presetMsg").textContent, /起个名字/);
    app.$("presetName").value = "本机 Gemini 今日";
    app.$("presetForm").dispatchEvent(new Event("submit"));
    assert.match(app.$("presetMsg").textContent, /内置预设/);
    assert.equal(globalThis.localStorage.getItem(P.PRESET_KEY), null);
  });
});

test("app presets: corrupt stored presets do not break the page; hostile names stay text", async () => {
  await withApp({ storage: { [P.PRESET_KEY]: "[[[" } }, async (app) => {
    assert.equal(app.$("presetSelect").options.length, 4);
  });
  await withApp({ storage: { [P.PRESET_KEY]: [{ id: "p1", name: XSS, state: { range: "7d" } }] } }, async (app) => {
    assert.ok(app.$("presetList").textContent.includes(XSS.slice(0, 20)));
    assert.ok(app.$("presetSelect").options.some((o) => o.textContent.startsWith("<img")));
    assertNoInjected(app.doc);
  });
});

test("app presets: a failing localStorage reports that the preset is session-only", async () => {
  await withApp(async (app) => {
    globalThis.localStorage.setItem = () => {
      throw new Error("QuotaExceeded");
    };
    app.$("presetName").value = "临时";
    app.$("presetForm").dispatchEvent(new Event("submit"));
    assert.match(app.$("presetMsg").textContent, /只在本次打开期间有效/);
    assert.ok(app.$("presetSelect").options.some((o) => o.textContent === "临时"));
  });
});

// ===========================================================================
// Shortcuts + source hygiene for the new modules
// ===========================================================================

test("shortcuts: s opens the summary and p prints; both listed in help", async () => {
  const SC = await import("../src/ui/shortcuts.js");
  assert.equal(SC.shortcutFor({ key: "s", target: null }), "report");
  assert.equal(SC.shortcutFor({ key: "P", target: null }), "print");
  const keys = SC.SHORTCUTS.flatMap((x) => x.keys);
  assert.ok(keys.includes("s") && keys.includes("p"));
});

test("source: new modules use no HTML sinks, eval or remote URLs", () => {
  for (const f of ["analytics.js", "heatmap.js", "report.js", "presets.js", "sparkline.js", "chart.js", "app.js"]) {
    const src = fs.readFileSync(path.join(UI, f), "utf8");
    assert.doesNotMatch(src, /\.innerHTML\s*=|outerHTML|insertAdjacentHTML|document\.write|\beval\(|new Function\(|execCommand/, f);
    assert.doesNotMatch(src, /https?:\/\/(?!www\.w3\.org)/, f);
  }
  assert.doesNotMatch(fs.readFileSync(path.join(UI, "analytics.js"), "utf8"), /\b(document|window|navigator|localStorage)\./, "analytics stays DOM-free for the server");
});

test("server shares the previous-period math with the browser", () => {
  const src = fs.readFileSync(path.join(UI, "..", "server.mjs"), "utf8");
  assert.match(src, /from "\.\/ui\/analytics\.js"/);
  assert.equal(typeof hourly, "function");
  assert.equal(typeof makeDashboard, "function");
});
