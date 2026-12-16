import assert from "node:assert/strict";
import test from "node:test";
import {
  QUOTA_WINDOWS,
  dailyCostSeries,
  dayIndex,
  dayLabel,
  fitEts,
  forecastCost,
  forecastToMarkdown,
  groupSnapshots,
  isWeekend,
  quotaBurnRates,
  quotaEta,
  weekdayOf,
  weekendFactors,
  zForLevel,
} from "../src/forecast.mjs";

const DAY = 86_400_000;
const MIN = 60_000;
const HOUR = 3_600_000;

function lcg(seed) {
  let s = seed >>> 0 || 1;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return (s + 0.5) / 4294967296;
  };
}

function gauss(rnd) {
  return Math.sqrt(-2 * Math.log(rnd())) * Math.cos(2 * Math.PI * rnd());
}

// N consecutive days ending 2026-12-14 with cost = f(dayIndex, i)
function series(n, f, end = "2026-12-14") {
  const endIdx = Date.parse(`${end}T00:00:00Z`) / DAY;
  const out = [];
  for (let i = 0; i < n; i++) {
    const idx = endIdx - n + 1 + i;
    out.push({ day: dayLabel(idx), cost: f(idx, i) });
  }
  return out;
}

const noNaN = (obj) => assert.ok(!/NaN|Infinity/.test(JSON.stringify(obj)), "contains NaN/Infinity");

// ---------------------------------------------------------------------------
// basics
// ---------------------------------------------------------------------------

test("zForLevel: table values", () => {
  assert.ok(Math.abs(zForLevel(80) - 1.2815515655) < 1e-9);
  assert.ok(Math.abs(zForLevel(95) - 1.9599639845) < 1e-9);
});

test("zForLevel: arbitrary levels via inverse normal", () => {
  assert.ok(Math.abs(zForLevel(68.2689492) - 1) < 1e-6);
  assert.ok(Math.abs(zForLevel(99.9) - 3.2905267) < 1e-6);
  assert.ok(Math.abs(zForLevel(10) - 0.12566135) < 1e-6);
});

test("zForLevel: invalid levels throw", () => {
  for (const l of [0, 100, -5, 150, NaN, "x"]) assert.throws(() => zForLevel(l), RangeError);
});

test("dayIndex / dayLabel: UTC+8 bucketing", () => {
  assert.equal(dayLabel(dayIndex(Date.parse("2026-12-01T15:59:59Z"))), "2026-12-01");
  assert.equal(dayLabel(dayIndex(Date.parse("2026-12-01T16:00:00Z"))), "2026-12-02");
  assert.equal(dayLabel(dayIndex(Date.parse("2026-12-01T16:00:00Z"), 0)), "2026-12-01");
  assert.equal(dayLabel(dayIndex(Date.parse("2026-12-01T07:00:00Z"), -480)), "2026-11-30");
});

test("weekdayOf / isWeekend agree with Date#getUTCDay", () => {
  for (let i = 20000; i < 20030; i++) {
    const wd = new Date(i * DAY).getUTCDay();
    assert.equal(weekdayOf(i), wd);
    assert.equal(isWeekend(i), wd === 0 || wd === 6);
  }
  assert.equal(weekdayOf(-1), 3);
});

// ---------------------------------------------------------------------------
// daily series
// ---------------------------------------------------------------------------

test("dailyCostSeries: sums per day and fills gaps with zero", () => {
  const t = Date.parse("2026-12-01T02:00:00Z");
  const s = dailyCostSeries([{ ts: t, cost_usd: 1 }, { ts: t + 1000, cost_usd: 2 }, { ts: t + 3 * DAY, cost_usd: 4 }]);
  assert.deepEqual(s.map((p) => [p.day, p.cost]), [["2026-12-01", 3], ["2026-12-02", 0], ["2026-12-03", 0], ["2026-12-04", 4]]);
});

test("dailyCostSeries: startDay / endDay extend the range", () => {
  const t = Date.parse("2026-12-05T02:00:00Z");
  const s = dailyCostSeries([{ ts: t, cost_usd: 1 }], { startDay: "2026-12-03", endDay: "2026-12-08" });
  assert.equal(s.length, 6);
  assert.equal(s[0].day, "2026-12-03");
  assert.equal(s[5].cost, 0);
});

test("dailyCostSeries: invalid start / end day throws", () => {
  assert.throws(() => dailyCostSeries([], { endDay: "2026-13-01" }), RangeError);
  assert.throws(() => dailyCostSeries([], { startDay: "yesterday" }), RangeError);
  assert.throws(() => dailyCostSeries([], { endDay: "2026-02-30" }), RangeError);
});

test("dailyCostSeries: ignores malformed events and negative / NaN costs", () => {
  const t = Date.parse("2026-12-01T02:00:00Z");
  const s = dailyCostSeries([null, 1, { ts: "x" }, { ts: t, cost_usd: -5 }, { ts: t, cost_usd: "NaN" }, { ts: t, cost_usd: 2 }]);
  assert.deepEqual(s.map((p) => p.cost), [2]);
});

test("dailyCostSeries: empty input -> []", () => {
  assert.deepEqual(dailyCostSeries([]), []);
  assert.deepEqual(dailyCostSeries(null), []);
});

test("dailyCostSeries: maxDays keeps the most recent window", () => {
  const t = Date.parse("2020-01-01T02:00:00Z");
  const s = dailyCostSeries([{ ts: t, cost_usd: 1 }, { ts: t + 500 * DAY, cost_usd: 1 }], { maxDays: 100 });
  assert.equal(s.length, 100);
  assert.equal(s[99].cost, 1);
});

test("forecastCost: accepts { day, cost } points (unsorted, duplicate days summed)", () => {
  const pts = [{ day: "2026-12-03", cost: 1 }, { day: "2026-12-01", cost: 1 }, { day: "2026-12-01", cost: 2 }, { day: "2026-12-05", cost_usd: 4 }];
  const fc = forecastCost(pts, { seasonality: false });
  assert.equal(fc.history.days, 5);
  assert.equal(fc.history.total_cost_usd, 8);
  assert.equal(fc.history.first_day, "2026-12-01");
});

test("forecastCost: invalid day labels throw", () => {
  assert.throws(() => forecastCost([{ day: "12/01/2026", cost: 1 }]), RangeError);
});

test("forecastCost: non-array input throws", () => {
  assert.throws(() => forecastCost("nope"), TypeError);
});

// ---------------------------------------------------------------------------
// seasonality + ETS
// ---------------------------------------------------------------------------

test("weekendFactors: normalised so a 5+2 week averages to 1", () => {
  const s = dailyCostSeries([]).concat(series(56, (idx) => (isWeekend(idx) ? 20 : 100)).map((p) => ({ ...p, weekend: isWeekend(Date.parse(`${p.day}T00:00:00Z`) / DAY) })));
  const f = weekendFactors(s);
  assert.ok(f.applied);
  assert.ok(Math.abs(5 * f.weekday + 2 * f.weekend - 7) < 1e-9);
  assert.ok(Math.abs(f.weekend / f.weekday - 0.2) < 1e-9);
});

test("weekendFactors: too little data or all-zero -> neutral", () => {
  const mk = (n, c) => Array.from({ length: n }, (_, i) => ({ weekend: i % 7 >= 5, cost: c }));
  assert.deepEqual(weekendFactors(mk(4, 10)), { weekday: 1, weekend: 1, applied: false });
  assert.deepEqual(weekendFactors(mk(30, 0)), { weekday: 1, weekend: 1, applied: false });
});

test("weekendFactors: zero weekend usage is floored (never 0)", () => {
  const s = Array.from({ length: 28 }, (_, i) => ({ weekend: i % 7 >= 5, cost: i % 7 >= 5 ? 0 : 50 }));
  const f = weekendFactors(s);
  assert.equal(f.weekend, 0.02);
});

test("fitEts: empty series", () => {
  const m = fitEts([]);
  assert.equal(m.n, 0);
  assert.equal(m.sigma, 0);
});

test("fitEts: constant series has zero error and flat trend", () => {
  const m = fitEts(Array(40).fill(50));
  assert.ok(Math.abs(m.level - 50) < 1e-9);
  assert.ok(Math.abs(m.trend) < 1e-9);
  assert.ok(m.sigma < 1e-9);
  assert.ok(m.fitted);
});

test("fitEts: rising series yields a positive trend", () => {
  const m = fitEts(Array.from({ length: 60 }, (_, i) => 10 + 2 * i));
  assert.ok(m.trend > 0.5, `trend ${m.trend}`);
  assert.ok(m.level > 100);
});

test("fitEts: fit:false uses the given parameters", () => {
  const m = fitEts(Array.from({ length: 30 }, (_, i) => i), { fit: false, alpha: 0.7, beta: 0.1, phi: 0.95 });
  assert.equal(m.alpha, 0.7);
  assert.equal(m.beta, 0.1);
  assert.equal(m.phi, 0.95);
  assert.equal(m.fitted, false);
});

test("fitEts: trend:false is plain EWMA (beta 0, phi 1)", () => {
  const m = fitEts(Array.from({ length: 30 }, (_, i) => i), { trend: false });
  assert.equal(m.beta, 0);
  assert.equal(m.phi, 1);
});

test("fitEts: short series are not grid-fitted by default", () => {
  assert.equal(fitEts([1, 2, 3, 4, 5]).fitted, false);
  assert.equal(fitEts(Array(14).fill(1)).fitted, true);
});

test("fitEts: non-numeric values are treated as 0", () => {
  const m = fitEts([1, "x", null, 3, NaN, 5], { fit: false });
  assert.ok(Number.isFinite(m.level));
});

// ---------------------------------------------------------------------------
// forecastCost
// ---------------------------------------------------------------------------

test("forecastCost: too little history -> ok:false with reason", () => {
  const fc = forecastCost(series(2, () => 5));
  assert.equal(fc.ok, false);
  assert.match(fc.reason, /at least 3 days/);
  assert.deepEqual(fc.daily, []);
});

test("forecastCost: constant spend forecasts the constant with collapsed intervals", () => {
  const fc = forecastCost(series(60, () => 100), { seasonality: false });
  assert.ok(fc.ok);
  for (const d of fc.daily) assert.ok(Math.abs(d.point - 100) < 1e-6);
  assert.ok(Math.abs(fc.totals[7].point - 700) < 1e-4);
  assert.ok(Math.abs(fc.totals[30].point - 3000) < 1e-3);
  assert.ok(fc.totals[30].hi95 - fc.totals[30].lo95 < 1e-3);
});

test("forecastCost: default horizons are 7 and 30 days with 80% / 95% bands", () => {
  const fc = forecastCost(series(30, (i) => 10 + (i % 3)));
  assert.deepEqual(Object.keys(fc.totals), ["7", "30"]);
  assert.equal(fc.daily.length, 30);
  for (const k of ["lo80", "hi80", "lo95", "hi95"]) assert.ok(k in fc.daily[0] && k in fc.totals[7]);
});

test("forecastCost: custom horizons and levels", () => {
  const fc = forecastCost(series(30, () => 10), { horizons: [1, 14, 90], levels: [50, 99] });
  assert.deepEqual(Object.keys(fc.totals), ["1", "14", "90"]);
  assert.equal(fc.daily.length, 90);
  assert.ok("lo50" in fc.daily[0] && "hi99" in fc.totals[90]);
});

test("forecastCost: horizon validation", () => {
  const s = series(10, () => 1);
  for (const h of [[], [0], [1.5], [400], "7"]) assert.throws(() => forecastCost(s, { horizons: h }), RangeError);
});

test("forecastCost: interval ordering lo95 <= lo80 <= point <= hi80 <= hi95", () => {
  const rnd = lcg(3);
  const fc = forecastCost(series(90, () => 50 + 10 * gauss(rnd)));
  for (const r of [...fc.daily, ...Object.values(fc.totals)]) {
    assert.ok(r.lo95 <= r.lo80 && r.lo80 <= r.point && r.point <= r.hi80 && r.hi80 <= r.hi95, JSON.stringify(r));
  }
});

test("forecastCost: daily uncertainty grows with the horizon (no seasonality)", () => {
  const rnd = lcg(5);
  const fc = forecastCost(series(90, () => 50 + 10 * gauss(rnd)), { seasonality: false });
  for (let i = 1; i < fc.daily.length; i++) assert.ok(fc.daily[i].sd >= fc.daily[i - 1].sd - 1e-9);
  assert.ok(fc.totals[30].sd > fc.totals[7].sd);
});

test("forecastCost: horizon total = sum of daily points; total variance >= sum of daily variances", () => {
  const rnd = lcg(9);
  const fc = forecastCost(series(80, () => 40 + 8 * gauss(rnd)));
  for (const h of [7, 30]) {
    const pts = fc.daily.slice(0, h);
    assert.ok(Math.abs(pts.reduce((s, d) => s + d.point, 0) - fc.totals[h].point) < 1e-4);
    const sumVar = pts.reduce((s, d) => s + d.sd * d.sd, 0);
    assert.ok(fc.totals[h].sd ** 2 >= sumVar - 1e-6);
  }
});

test("forecastCost: lower bounds never go below $0", () => {
  const rnd = lcg(11);
  const fc = forecastCost(series(60, () => Math.max(0, 1 + 5 * gauss(rnd))));
  for (const r of [...fc.daily, ...Object.values(fc.totals)]) {
    assert.ok(r.lo95 >= 0 && r.lo80 >= 0 && r.point >= 0);
  }
});

test("forecastCost: weekday / weekend seasonality is captured", () => {
  const rnd = lcg(13);
  const s = series(84, (idx) => (isWeekend(idx) ? 20 : 100) * (1 + 0.05 * gauss(rnd)));
  const fc = forecastCost(s);
  assert.ok(fc.model.seasonal.applied);
  const we = fc.daily.filter((d) => d.weekend);
  const wd = fc.daily.filter((d) => !d.weekend);
  const avg = (a) => a.reduce((x, d) => x + d.point, 0) / a.length;
  assert.ok(Math.abs(avg(wd) - 100) < 10, `weekday ${avg(wd)}`);
  assert.ok(Math.abs(avg(we) - 20) < 5, `weekend ${avg(we)}`);
  assert.ok(Math.abs(fc.totals[7].point - 540) < 40);
});

test("forecastCost: seasonality:false gives flat weekly forecasts", () => {
  const s = series(84, (idx) => (isWeekend(idx) ? 20 : 100));
  const fc = forecastCost(s, { seasonality: false });
  assert.equal(fc.model.seasonal.applied, false);
  const pts = fc.daily.slice(0, 7).map((d) => d.point);
  assert.ok(Math.max(...pts) - Math.min(...pts) < 30);
});

test("forecastCost: upward trend is extrapolated but damped", () => {
  const fc = forecastCost(series(60, (_idx, i) => 10 + i), { seasonality: false });
  assert.ok(fc.model.trend > 0);
  const d = fc.daily;
  assert.ok(d[29].point > d[0].point);
  assert.ok(d[29].point - d[28].point < d[1].point - d[0].point + 1e-9, "damped increments");
  assert.ok(d[29].point < 10 + 59 + 30 + 1e-6, "below linear extrapolation");
});

test("forecastCost: 80% / 95% one-step intervals are calibrated on iid noise", () => {
  let hit80 = 0;
  let hit95 = 0;
  const trials = 300;
  for (let t = 0; t < trials; t++) {
    const rnd = lcg(1000 + t);
    const vals = Array.from({ length: 61 }, () => 100 + 10 * gauss(rnd));
    const fc = forecastCost(series(60, (_idx, i) => vals[i]), { seasonality: false, horizons: [1] });
    const actual = vals[60];
    const d = fc.daily[0];
    if (actual >= d.lo80 && actual <= d.hi80) hit80++;
    if (actual >= d.lo95 && actual <= d.hi95) hit95++;
  }
  assert.ok(hit80 / trials > 0.7 && hit80 / trials < 0.9, `80% coverage ${hit80 / trials}`);
  assert.ok(hit95 / trials > 0.88 && hit95 / trials <= 1, `95% coverage ${hit95 / trials}`);
});

test("forecastCost: 7-day total interval is calibrated on iid noise", () => {
  let hit = 0;
  const trials = 200;
  for (let t = 0; t < trials; t++) {
    const rnd = lcg(5000 + t);
    const vals = Array.from({ length: 67 }, () => 100 + 10 * gauss(rnd));
    const fc = forecastCost(series(60, (_idx, i) => vals[i]), { seasonality: false, horizons: [7] });
    const actual = vals.slice(60).reduce((s, v) => s + v, 0);
    if (actual >= fc.totals[7].lo95 && actual <= fc.totals[7].hi95) hit++;
  }
  // correlated-error sum is conservative for iid data: coverage at least nominal-ish
  assert.ok(hit / trials >= 0.9, `coverage ${hit / trials}`);
});

test("forecastCost: all-zero history forecasts zero without NaN", () => {
  const fc = forecastCost(series(30, () => 0));
  assert.ok(fc.ok);
  assert.equal(fc.totals[30].point, 0);
  noNaN(fc);
});

test("forecastCost: extreme magnitudes stay finite", () => {
  const fc = forecastCost(series(30, (_idx, i) => 1e12 * (1 + (i % 2))));
  noNaN(fc);
  assert.ok(fc.totals[7].point > 1e12);
});

test("forecastCost: 10 years of history is fast and finite", () => {
  const rnd = lcg(17);
  const t0 = Date.now();
  const fc = forecastCost(series(3650, (idx) => (isWeekend(idx) ? 5 : 30) + 3 * gauss(rnd)), { horizons: [7, 30, 365] });
  assert.ok(Date.now() - t0 < 5000);
  assert.equal(fc.history.days, 3650);
  noNaN(fc);
});

test("forecastCost: works directly on usage events", () => {
  const evs = [];
  const start = Date.parse("2026-11-01T03:00:00Z");
  for (let d = 0; d < 30; d++) for (let k = 0; k < 4; k++) evs.push({ ts: start + d * DAY + k * HOUR, cost_usd: 2.5 });
  const fc = forecastCost(evs, { seasonality: false });
  assert.equal(fc.history.days, 30);
  assert.ok(Math.abs(fc.totals[7].point - 70) < 1e-3);
});

test("forecastCost: endDay with trailing idle days pulls the level down", () => {
  const evs = [];
  const start = Date.parse("2026-11-01T03:00:00Z");
  for (let d = 0; d < 20; d++) evs.push({ ts: start + d * DAY, cost_usd: 10 });
  const a = forecastCost(evs, { seasonality: false });
  const b = forecastCost(evs, { seasonality: false, endDay: "2026-12-01" });
  assert.ok(b.totals[7].point < a.totals[7].point);
});

test("forecastCost: model metadata", () => {
  const fc = forecastCost(series(40, (_idx, i) => 5 + (i % 5)));
  assert.match(fc.model.kind, /^(ETS\(A,Ad,N\)|EWMA)$/);
  for (const k of ["alpha", "beta", "phi", "sigma", "level", "trend"]) assert.ok(Number.isFinite(fc.model[k]), k);
});

// ---------------------------------------------------------------------------
// quota burn / ETA
// ---------------------------------------------------------------------------

const NOW = Date.parse("2026-12-15T12:00:00Z");

function snaps(key, { from = 60, every = 5, p5 = (m) => 40 + m * 0.5, p7 = () => 20, r5 = NOW + 90 * MIN, r7 = NOW + 2 * DAY, extra = {} } = {}) {
  const out = [];
  for (let m = 0; m <= from; m += every) {
    out.push({
      quota_key: key,
      account_label: key.toUpperCase(),
      updated_at_ms: NOW - (from - m) * MIN,
      five_hour_pct: p5(m),
      five_hour_resets_at: Math.floor(r5 / 1000),
      seven_day_pct: p7(m),
      seven_day_resets_at: Math.floor(r7 / 1000),
      ...extra,
    });
  }
  return out;
}

test("QUOTA_WINDOWS: 5h and 7d lengths", () => {
  assert.equal(QUOTA_WINDOWS.five_hour.lengthMs, 5 * HOUR);
  assert.equal(QUOTA_WINDOWS.seven_day.lengthMs, 7 * DAY);
});

test("groupSnapshots: per account, sorted, malformed rows dropped", () => {
  const g = groupSnapshots([{ quota_key: "a", updated_at_ms: 2 }, { quota_key: "a", updated_at_ms: 1 }, { updated_at_ms: 3 }, { quota_key: "b" }, null]);
  assert.deepEqual([...g.keys()], ["a"]);
  assert.deepEqual(g.get("a").map((r) => r._t), [1000, 2000]);
});

test("quotaBurnRates: linear burn of 0.5 %/min", () => {
  const [a] = quotaBurnRates(snaps("a"), { nowMs: NOW });
  assert.equal(a.windows.five_hour.pct, 70);
  assert.equal(a.windows.five_hour.rate_15m, 0.5);
  assert.equal(a.windows.five_hour.rate_1h, 0.5);
  assert.equal(a.windows.five_hour.rate, 0.5);
  assert.equal(a.windows.seven_day.rate, 0);
});

test("quotaBurnRates: blended rate = 0.6 * 15m + 0.4 * 1h", () => {
  // slow for 45 min, fast in the last 15 min
  const [a] = quotaBurnRates(snaps("a", { p5: (m) => (m <= 45 ? 10 + m * 0.1 : 14.5 + (m - 45) * 1) }), { nowMs: NOW });
  const w = a.windows.five_hour;
  assert.ok(Math.abs(w.rate_15m - 1) < 1e-9);
  assert.ok(Math.abs(w.rate_1h - (29.5 - 10) / 60) < 1e-9);
  assert.ok(Math.abs(w.rate - (0.6 * w.rate_15m + 0.4 * w.rate_1h)) < 1e-6);
});

test("quotaBurnRates: a single snapshot has no rate", () => {
  const [a] = quotaBurnRates(snaps("a", { from: 0 }), { nowMs: NOW });
  assert.equal(a.windows.five_hour.rate, null);
  assert.equal(a.windows.five_hour.samples, 1);
});

test("quotaBurnRates: only post-reset points count after a utilisation drop", () => {
  const [a] = quotaBurnRates(snaps("a", { p5: (m) => (m < 30 ? 90 + m * 0.3 : (m - 30) * 0.2) }), { nowMs: NOW });
  assert.equal(a.windows.five_hour.samples, 7);
  assert.ok(Math.abs(a.windows.five_hour.rate_15m - 0.2) < 1e-9);
});

test("quotaBurnRates: changed resets_at starts a new period", () => {
  const rows = snaps("a").map((r, i) => (i < 6 ? { ...r, five_hour_resets_at: r.five_hour_resets_at - 5 * 3600 } : r));
  const [a] = quotaBurnRates(rows, { nowMs: NOW });
  assert.equal(a.windows.five_hour.samples, 7);
});

test("quotaBurnRates: a reset already in the past zeroes the window", () => {
  const [a] = quotaBurnRates(snaps("a", { r5: NOW - MIN }), { nowMs: NOW });
  assert.equal(a.windows.five_hour.pct, 0);
  assert.equal(a.windows.five_hour.rate, null);
});

test("quotaBurnRates: snapshots after nowMs are ignored; pct clamped to [0, 100]", () => {
  const rows = [...snaps("a", { p5: (m) => 150 - m * 0 }), { quota_key: "a", updated_at_ms: NOW + HOUR, five_hour_pct: 1 }];
  const [a] = quotaBurnRates(rows, { nowMs: NOW });
  assert.equal(a.windows.five_hour.pct, 100);
});

test("quotaBurnRates: ms and seconds timestamps are both accepted", () => {
  const rows = snaps("a").map((r) => ({ ...r, updated_at_ms: Math.floor(r.updated_at_ms / 1000), five_hour_resets_at: r.five_hour_resets_at * 1000 }));
  const [a] = quotaBurnRates(rows, { nowMs: NOW });
  assert.equal(a.windows.five_hour.rate, 0.5);
});

test("quotaEta: exhausts at (100 - pct) / rate", () => {
  const e = quotaEta(snaps("a", { r5: NOW + 5 * HOUR }), { nowMs: NOW });
  const w = e.accounts[0].windows.five_hour;
  assert.equal(w.outcome, "exhausts");
  assert.equal(w.eta_minutes, 60);
  assert.equal(w.eta_ms, NOW + 60 * MIN);
});

test("quotaEta: resets_first when the window resets before the ETA", () => {
  const e = quotaEta(snaps("a", { r5: NOW + 30 * MIN }), { nowMs: NOW });
  assert.equal(e.accounts[0].windows.five_hour.outcome, "resets_first");
});

test("quotaEta: idle / unknown / exhausted outcomes", () => {
  const e = quotaEta([...snaps("idle", { p5: () => 30 }), ...snaps("one", { from: 0 }), ...snaps("full", { p5: () => 100 })], { nowMs: NOW });
  const by = Object.fromEntries(e.accounts.map((a) => [a.quota_key, a]));
  assert.equal(by.idle.windows.five_hour.outcome, "idle");
  assert.equal(by.one.windows.five_hour.outcome, "unknown");
  assert.equal(by.full.windows.five_hour.outcome, "exhausted");
  assert.equal(by.full.callable, false);
});

test("quotaEta: cooldown / error accounts are not callable and add no pool headroom", () => {
  const e = quotaEta([...snaps("a"), ...snaps("b", { extra: { status: "cooldown" } })], { nowMs: NOW });
  const b = e.accounts.find((a) => a.quota_key === "b");
  assert.equal(b.callable, false);
  assert.equal(e.pool.five_hour.headroom_units, 30);
  assert.equal(e.balance.accounts.find((r) => r.quota_key === "b").recommended_share, 0);
});

test("quotaEta: pool ETA without resets in the horizon = headroom / burn", () => {
  const far = NOW + 10 * HOUR;
  const e = quotaEta([...snaps("a", { r5: far }), ...snaps("b", { r5: far, p5: (m) => 10 + m * 0.5 })], { nowMs: NOW });
  const p = e.pool.five_hour;
  assert.equal(p.headroom_units, 30 + 60);
  assert.equal(p.burn_units_per_min, 1);
  assert.equal(p.outcome, "exhausts");
  assert.ok(Math.abs(p.eta_minutes - 90) < 1.01);
  assert.ok(Math.abs(p.naive_eta_minutes - 90) < 1e-9);
});

test("quotaEta: a reset inside the horizon restores pool headroom", () => {
  const e1 = quotaEta([...snaps("a", { r5: NOW + 10 * HOUR })], { nowMs: NOW });
  const e2 = quotaEta([...snaps("a", { r5: NOW + 30 * MIN })], { nowMs: NOW });
  assert.equal(e1.pool.five_hour.outcome, "exhausts");
  assert.ok(e2.pool.five_hour.outcome === "survives_horizon" || e2.pool.five_hour.eta_minutes > e1.pool.five_hour.eta_minutes);
});

test("quotaEta: empty pool and zero-burn pool", () => {
  assert.equal(quotaEta([], { nowMs: NOW }).pool.five_hour.outcome, "unknown");
  assert.equal(quotaEta(snaps("a", { p5: () => 20 }), { nowMs: NOW }).pool.five_hour.outcome, "idle");
  const full = quotaEta(snaps("a", { p5: () => 100, p7: () => 100 }), { nowMs: NOW });
  assert.equal(full.pool.five_hour.outcome, "exhausted");
});

test("quotaEta: account weights scale capacity units", () => {
  const e = quotaEta([...snaps("a", { extra: { weight: 4 } })], { nowMs: NOW });
  assert.equal(e.pool.five_hour.headroom_units, 120);
  assert.equal(e.pool.five_hour.burn_units_per_min, 2);
});

test("balance: shares sum to 1 and favour headroom", () => {
  // 7D is the binding window for both: "cool" has far more 7D headroom
  const e = quotaEta([...snaps("hot", { p7: () => 70 }), ...snaps("cool", { p5: (m) => 5 + m * 0.05, p7: () => 10 })], { nowMs: NOW });
  const rows = e.balance.accounts;
  assert.ok(Math.abs(rows.reduce((s, r) => s + r.recommended_share, 0) - 1) < 1e-5);
  assert.ok(Math.abs(rows.reduce((s, r) => s + r.current_share, 0) - 1) < 1e-5);
  const by = Object.fromEntries(rows.map((r) => [r.quota_key, r]));
  assert.ok(by.cool.recommended_share > by.hot.recommended_share);
  assert.ok(by.hot.shift < 0 && by.cool.shift > 0);
});

test("balance: equal binding headroom -> equal recommended shares", () => {
  const e = quotaEta([...snaps("hot"), ...snaps("cool", { p5: (m) => 5 + m * 0.05 })], { nowMs: NOW });
  for (const r of e.balance.accounts) assert.equal(r.recommended_share, 0.5);
});

test("balance: a nearly full 5H window becomes the binding constraint", () => {
  const e = quotaEta(snaps("a", { p5: () => 99.5, r5: NOW + 4 * 60 * MIN }), { nowMs: NOW });
  assert.equal(e.balance.accounts[0].binding_window, "five_hour");
});

test("balance: binding window and pressure", () => {
  const e = quotaEta(snaps("a", { p7: () => 99 }), { nowMs: NOW });
  const r = e.balance.accounts[0];
  assert.equal(r.binding_window, "seven_day");
  assert.ok(e.balance.pressure > 1, `pressure ${e.balance.pressure}`);
});

test("balance: nobody burning -> pressure 0 and current shares 0", () => {
  const e = quotaEta(snaps("a", { p5: () => 10 }), { nowMs: NOW });
  assert.equal(e.balance.pressure, 0);
  assert.equal(e.balance.accounts[0].current_share, 0);
  assert.equal(e.balance.accounts[0].recommended_share, 1);
});

test("quotaEta: many accounts and dense snapshots stay fast and finite", () => {
  const rows = [];
  for (let k = 0; k < 50; k++) rows.push(...snaps(`acct${k}`, { every: 1, p5: (m) => (k % 10) + m * 0.01 * (k % 7), p7: (m) => 10 + k + m * 0.001 }));
  const t0 = Date.now();
  const e = quotaEta(rows, { nowMs: NOW });
  assert.ok(Date.now() - t0 < 3000);
  assert.equal(e.accounts.length, 50);
  noNaN(e.accounts);
});

test("quotaEta: never echoes non-whitelisted snapshot fields", () => {
  const e = quotaEta(snaps("a", { extra: { refresh_token: "rt-SECRET", cookie: "c=SECRET" } }), { nowMs: NOW });
  assert.ok(!JSON.stringify(e).includes("SECRET"));
});

test("forecastToMarkdown: forecast + quota tables", () => {
  const md = forecastToMarkdown(forecastCost(series(30, () => 10)), quotaEta([...snaps("a|b")], { nowMs: NOW }));
  assert.match(md, /\| 7 d \|/);
  assert.match(md, /\| 30 d \|/);
  assert.ok(md.includes("A\\|B"));
  assert.match(md, /Pool five_hour/);
});

test("forecastToMarkdown: unavailable forecast and nulls", () => {
  assert.match(forecastToMarkdown(forecastCost(series(1, () => 1)), null), /Forecast unavailable/);
  assert.match(forecastToMarkdown(null, null), /# Cost forecast/);
});
