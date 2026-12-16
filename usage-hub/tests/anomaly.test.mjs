// Anomaly & runaway-loop detection tests (src/anomaly.mjs).
import assert from "node:assert/strict";
import test from "node:test";

import {
  analyzeUsage,
  bucketLabel,
  detectCacheHitDrop,
  detectCostSpikes,
  detectFallbackPricing,
  detectOversizedRequests,
  detectRunawayLoops,
  mad,
  median,
  promptTokensOf,
  robustZ,
  totalTokensOf,
} from "../src/anomaly.mjs";

const T0 = Date.parse("2026-12-01T04:00:00Z"); // 12:00 CST
const H = 3_600_000;
const D = 86_400_000;

function e(ts, cost, over = {}) {
  return {
    ts,
    cost_usd: cost,
    account_id: "acct-a",
    project: "proj",
    canonical_model: "claude-sonnet-4-5",
    raw_model: "claude-sonnet-4-5",
    provider: "claude",
    input_tokens: 1000,
    output_tokens: 200,
    cache_read_tokens: 9000,
    cache_create_5m_tokens: 0,
    cache_create_1h_tokens: 0,
    ...over,
  };
}

function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** n days of ~$base/day spread over 10 requests, with noise. */
function dailyHistory(days, base, seed = 1, over = {}) {
  const r = rng(seed);
  const out = [];
  for (let d = 0; d < days; d++) {
    const dayCost = base * (0.8 + 0.4 * r());
    for (let k = 0; k < 10; k++) out.push(e(T0 + d * D + k * H, dayCost / 10, over));
  }
  return out;
}

// ---------------- statistics ----------------

test("stats: median of odd/even/empty/non-finite samples", () => {
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([4, 1, 3, 2]), 2.5);
  assert.ok(Number.isNaN(median([])));
  assert.equal(median([NaN, 5, Infinity, 1]), 3);
});

test("stats: MAD is robust to a single outlier", () => {
  assert.equal(mad([1, 2, 3, 4, 100]), 1);
  assert.equal(mad([5, 5, 5]), 0);
});

test("stats: robust z-score uses MAD, then mean absolute deviation, then infinity", () => {
  assert.ok(Math.abs(robustZ(10, [1, 2, 3, 4, 5]).z - (0.6745 * 7) / 1) < 1e-9);
  // MAD 0 but some spread -> mean absolute deviation fallback
  const z2 = robustZ(10, [1, 1, 1, 1, 5]).z;
  assert.ok(Number.isFinite(z2) && z2 > 3);
  assert.equal(robustZ(2, [1, 1, 1]).z, Infinity);
  assert.equal(robustZ(1, [1, 1, 1]).z, 0);
  assert.equal(robustZ(0, [1, 1, 1]).z, -Infinity);
  assert.equal(robustZ(5, []).z, 0);
});

test("stats: prompt / total token helpers ignore junk values", () => {
  assert.equal(promptTokensOf({ input_tokens: 10, cache_read_tokens: 5, cache_create_5m_tokens: 2, cache_create_1h_tokens: 1 }), 18);
  assert.equal(totalTokensOf({ input_tokens: "x", output_tokens: -5, cache_read_tokens: NaN }), 0);
});

test("stats: bucket labels for day and hour in fixed offsets", () => {
  const idxDay = Math.floor((Date.parse("2026-12-14T20:00:00Z") + 8 * H) / D);
  assert.equal(bucketLabel(idxDay, "day", 480), "2026-12-15");
  const idxHour = Math.floor((Date.parse("2026-12-14T20:30:00Z") + 8 * H) / H);
  assert.equal(bucketLabel(idxHour, "hour", 480), "2026-12-15T04:00+08:00");
  assert.equal(bucketLabel(0, "hour", -300), "1970-01-01T00:00-05:00");
  assert.throws(() => bucketLabel(0, "week"), /bucket must be/);
});

// ---------------- cost spikes ----------------

test("spikes: a 10x day after steady history is flagged critical", () => {
  const evs = [...dailyHistory(14, 10), ...Array.from({ length: 10 }, (_, k) => e(T0 + 14 * D + k * H, 10))];
  const a = detectCostSpikes(evs);
  assert.equal(a.length, 1);
  assert.equal(a[0].type, "cost_spike");
  assert.equal(a[0].severity, "critical");
  assert.ok(a[0].ratio > 8);
  assert.equal(a[0].bucket_start, "2026-12-15");
});

test("spikes: steady noisy history produces no alerts", () => {
  assert.deepEqual(detectCostSpikes(dailyHistory(30, 10, 7)), []);
});

test("spikes: a moderate 3x day is flagged warn, not critical", () => {
  const evs = [...dailyHistory(14, 10, 3), ...Array.from({ length: 10 }, (_, k) => e(T0 + 14 * D + k * H, 3))];
  const a = detectCostSpikes(evs);
  assert.equal(a.length, 1);
  assert.equal(a[0].severity, "warn");
});

test("spikes: minCostUsd suppresses tiny absolute spikes", () => {
  const evs = [...dailyHistory(14, 0.01), e(T0 + 14 * D, 0.5)];
  assert.deepEqual(detectCostSpikes(evs), []);
  assert.equal(detectCostSpikes(evs, { minCostUsd: 0.1 }).length, 1);
});

test("spikes: not enough history -> no verdict", () => {
  const evs = [...dailyHistory(3, 10), e(T0 + 3 * D, 500)];
  assert.deepEqual(detectCostSpikes(evs), []);
  assert.equal(detectCostSpikes(evs, { minHistory: 3 }).length, 1);
});

test("spikes: zero baseline with a large first spend is flagged (infinite z)", () => {
  const evs = [e(T0, 0), e(T0 + 6 * D, 50)];
  const a = detectCostSpikes(evs);
  assert.equal(a.length, 1);
  assert.equal(a[0].z, null);
  assert.equal(a[0].baseline_median_usd, 0);
});

test("spikes: gaps count as zero-cost days (continuous series)", () => {
  const evs = [...dailyHistory(7, 10), e(T0 + 20 * D, 12)];
  // after 12 idle days the median of the window is 0 -> $12 counts as a spike
  assert.equal(detectCostSpikes(evs).length, 1);
});

test("spikes: hourly buckets catch an intra-day burst", () => {
  const evs = [];
  for (let h = 0; h < 48; h++) evs.push(e(T0 + h * H, 1 + (h % 3) * 0.1));
  evs.push(e(T0 + 48 * H, 30));
  const a = detectCostSpikes(evs, { bucket: "hour", window: 24, minHistory: 12 });
  assert.equal(a.length, 1);
  assert.match(a[0].bucket_start, /T\d{2}:00\+08:00$/);
});

test("spikes: groupBy isolates per-account spikes hidden in the total", () => {
  const evs = [
    ...dailyHistory(14, 100, 5, { account_id: "big" }),
    ...dailyHistory(14, 1, 6, { account_id: "small" }),
    ...Array.from({ length: 10 }, (_, k) => e(T0 + 14 * D + k * H, 10, { account_id: "big" })),
    ...Array.from({ length: 10 }, (_, k) => e(T0 + 14 * D + k * H, 2, { account_id: "small" })),
  ];
  assert.equal(detectCostSpikes(evs).length, 0, "total barely moves");
  const per = detectCostSpikes(evs, { groupBy: "account_id" });
  assert.deepEqual(per.map((a) => a.group), ["small"]);
});

test("spikes: zThreshold and minRatio tune sensitivity", () => {
  const evs = [...dailyHistory(14, 10, 3), ...Array.from({ length: 10 }, (_, k) => e(T0 + 14 * D + k * H, 3))];
  assert.equal(detectCostSpikes(evs, { minRatio: 5 }).length, 0);
  assert.equal(detectCostSpikes(evs, { zThreshold: 1000 }).length, 0);
});

test("spikes: invalid events are ignored", () => {
  assert.deepEqual(detectCostSpikes([null, 1, "x", { ts: "nope", cost_usd: 99 }]), []);
  assert.deepEqual(detectCostSpikes([]), []);
});

// ---------------- cache hit drop ----------------

function cacheHour(h, readShare, over = {}) {
  const prompt = 200_000;
  return e(T0 + h * H, 1, { input_tokens: Math.round(prompt * (1 - readShare)), cache_read_tokens: Math.round(prompt * readShare), ...over });
}

test("cache: hit rate dropping from 95% to 20% is critical", () => {
  const evs = [...Array.from({ length: 6 }, (_, h) => cacheHour(h, 0.95)), cacheHour(6, 0.2)];
  const a = detectCacheHitDrop(evs);
  assert.equal(a.length, 1);
  assert.equal(a[0].severity, "critical");
  assert.ok(Math.abs(a[0].hit_rate - 0.2) < 1e-6);
  assert.ok(a[0].baseline_hit_rate >= 0.95 - 1e-6);
});

test("cache: drop to 40% is warn", () => {
  const evs = [...Array.from({ length: 4 }, (_, h) => cacheHour(h, 0.93)), cacheHour(4, 0.4)];
  assert.equal(detectCacheHitDrop(evs)[0].severity, "warn");
});

test("cache: low baseline (<90%) never alerts", () => {
  const evs = [...Array.from({ length: 6 }, (_, h) => cacheHour(h, 0.7)), cacheHour(6, 0.1)];
  assert.deepEqual(detectCacheHitDrop(evs), []);
});

test("cache: low-volume buckets are ignored on both sides", () => {
  const tiny = (h, s) => e(T0 + h * H, 0.01, { input_tokens: Math.round(1000 * (1 - s)), cache_read_tokens: Math.round(1000 * s) });
  assert.deepEqual(detectCacheHitDrop([...Array.from({ length: 6 }, (_, h) => cacheHour(h, 0.95)), tiny(6, 0)]), []);
  assert.deepEqual(detectCacheHitDrop([...Array.from({ length: 6 }, (_, h) => tiny(h, 0.95)), cacheHour(6, 0)]), []);
});

test("cache: requires minBaselinePoints history buckets", () => {
  assert.deepEqual(detectCacheHitDrop([cacheHour(0, 0.95), cacheHour(1, 0.1)]), []);
  assert.equal(detectCacheHitDrop([cacheHour(0, 0.95), cacheHour(1, 0.1)], { minBaselinePoints: 1 }).length, 1);
});

test("cache: per-account grouping and cache writes count as prompt", () => {
  const evs = [
    ...Array.from({ length: 5 }, (_, h) => cacheHour(h, 0.95, { account_id: "a" })),
    ...Array.from({ length: 5 }, (_, h) => cacheHour(h, 0.95, { account_id: "b" })),
    e(T0 + 5 * H, 1, { account_id: "b", input_tokens: 0, cache_read_tokens: 10_000, cache_create_5m_tokens: 190_000 }),
  ];
  const a = detectCacheHitDrop(evs);
  assert.deepEqual(a.map((x) => x.group), ["b"]);
});

test("cache: thresholds configurable", () => {
  const evs = [...Array.from({ length: 6 }, (_, h) => cacheHour(h, 0.8)), cacheHour(6, 0.3)];
  assert.equal(detectCacheHitDrop(evs, { high: 0.75, low: 0.5 }).length, 1);
});

// ---------------- runaway loops ----------------

function burst(start, n, gapMs, cost, over = {}) {
  return Array.from({ length: n }, (_, k) => e(start + k * gapMs, cost, over));
}

test("loops: 60 requests in 5 minutes costing $12 is a runaway episode", () => {
  const a = detectRunawayLoops(burst(T0, 60, 5000, 0.2));
  assert.equal(a.length, 1);
  assert.equal(a[0].requests, 60);
  assert.ok(Math.abs(a[0].cost_usd - 12) < 1e-6);
  assert.ok(a[0].requests_per_min > 10);
  assert.equal(a[0].top_model, "claude-sonnet-4-5");
});

test("loops: identical prompt sizes give repetition 1 and a 'likely loop' message", () => {
  const a = detectRunawayLoops(burst(T0, 200, 1000, 0.2));
  assert.equal(a[0].repetition, 1);
  assert.equal(a[0].severity, "critical");
  assert.match(a[0].message, /likely loop/);
});

test("loops: varied prompt sizes lower the repetition score", () => {
  const r = rng(9);
  const evs = Array.from({ length: 60 }, (_, k) => e(T0 + k * 5000, 0.2, { input_tokens: Math.round(1000 + r() * 200000), cache_read_tokens: 0 }));
  assert.ok(detectRunawayLoops(evs)[0].repetition < 0.5);
});

test("loops: many cheap requests or few expensive ones are not loops", () => {
  assert.deepEqual(detectRunawayLoops(burst(T0, 200, 1000, 0.001)), []);
  assert.deepEqual(detectRunawayLoops(burst(T0, 10, 1000, 10)), []);
});

test("loops: the same volume spread over hours is not a loop", () => {
  assert.deepEqual(detectRunawayLoops(burst(T0, 60, 10 * 60_000, 0.2)), []);
});

test("loops: overlapping windows merge into one episode; separate bursts stay separate", () => {
  const evs = [...burst(T0, 120, 3000, 0.2), ...burst(T0 + 5 * H, 50, 3000, 0.2)];
  const a = detectRunawayLoops(evs);
  assert.equal(a.length, 2);
  assert.equal(a[0].requests, 120);
  assert.equal(a[1].requests, 50);
});

test("loops: grouped per account+project, unsorted input handled", () => {
  const evs = [...burst(T0, 50, 2000, 0.2, { project: "x" }), ...burst(T0, 30, 2000, 0.2, { project: "y" })].reverse();
  const a = detectRunawayLoops(evs);
  assert.deepEqual(a.map((x) => x.group), ["acct-a / x"]);
  assert.equal(detectRunawayLoops(evs, { groupBy: ["account_id"] })[0].requests, 80);
});

test("loops: thresholds configurable", () => {
  const evs = burst(T0, 20, 1000, 0.5);
  assert.deepEqual(detectRunawayLoops(evs), []);
  assert.equal(detectRunawayLoops(evs, { minRequests: 20, minCostUsd: 10 }).length, 1);
});

// ---------------- fallback pricing ----------------

test("fallback: high fallback share is flagged with the models to price", () => {
  const evs = [...burst(T0, 10, H, 1), ...burst(T0, 5, H, 2, { raw_model: "mystery-model", canonical_model: "mystery-model", provider: "" })];
  const { alerts, stats } = detectFallbackPricing(evs);
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].severity, "critical");
  assert.ok(Math.abs(stats.fallback_share - 0.5) < 1e-9);
  assert.equal(stats.models[0].model, "mystery-model");
  assert.match(alerts[0].message, /mystery-model/);
});

test("fallback: small share or small absolute cost does not alert", () => {
  const priced = burst(T0, 100, H, 1);
  assert.equal(detectFallbackPricing([...priced, e(T0, 2, { raw_model: "mystery", canonical_model: "mystery" })]).alerts.length, 0);
  assert.equal(detectFallbackPricing([e(T0, 0.5, { raw_model: "mystery", canonical_model: "mystery" })]).alerts.length, 0);
});

test("fallback: provider-hinted unknown models count as fallback; known models do not", () => {
  const { stats } = detectFallbackPricing([e(T0, 5, { raw_model: "brand-new", provider: "openai" }), e(T0, 5, { raw_model: "gpt-5.4", provider: "openai" })]);
  assert.equal(stats.fallback_events, 1);
});

test("fallback: empty input yields zero share", () => {
  const r = detectFallbackPricing([]);
  assert.equal(r.stats.fallback_share, 0);
  assert.deepEqual(r.alerts, []);
});

// ---------------- oversized requests ----------------

function population(n, seed = 2) {
  const r = rng(seed);
  return Array.from({ length: n }, (_, k) => e(T0 + k * 60_000, 0.05 + r() * 0.02, { input_tokens: 5000 + Math.round(r() * 2000), cache_read_tokens: 20000 + Math.round(r() * 5000), request_id: `r${k}` }));
}

test("oversized: a 50x request stands out against its model's distribution", () => {
  const evs = [...population(100), e(T0 + 1e7, 3, { input_tokens: 1_200_000, cache_read_tokens: 0, request_id: "huge" })];
  const a = detectOversizedRequests(evs);
  assert.equal(a.length, 1);
  assert.equal(a[0].request_id, "huge");
  assert.ok(a[0].reasons.includes("size_outlier"));
  assert.ok(a[0].reasons.includes("cost_outlier"));
  assert.equal(a[0].severity, "warn");
});

test("oversized: normal population yields nothing", () => {
  assert.deepEqual(detectOversizedRequests(population(200, 4)), []);
});

test("oversized: absolute token / cost limits apply even with few samples", () => {
  const a = detectOversizedRequests([e(T0, 25, { input_tokens: 10 }), e(T0, 0.1, { input_tokens: 2_500_000, cache_read_tokens: 0 })]);
  assert.equal(a.length, 2);
  assert.ok(a.every((x) => x.severity === "critical"));
  assert.deepEqual(a.map((x) => x.reasons[0]).sort(), ["abs_cost", "abs_tokens"]);
});

test("oversized: distributions are per model", () => {
  const evs = [...population(50), ...Array.from({ length: 50 }, (_, k) => e(T0 + k, 1, { canonical_model: "big-ctx", input_tokens: 900_000, cache_read_tokens: 0 }))];
  assert.deepEqual(detectOversizedRequests(evs), []);
});

test("oversized: topN keeps the most expensive", () => {
  const evs = Array.from({ length: 10 }, (_, k) => e(T0 + k, 30 + k));
  const a = detectOversizedRequests(evs, { topN: 3 });
  assert.equal(a.length, 3);
  assert.equal(a[0].cost_usd, 39);
});

// ---------------- analyzeUsage ----------------

test("analyze: combines detectors, sorts critical first and counts by type", () => {
  const evs = [
    ...dailyHistory(14, 10),
    ...burst(T0 + 14 * D, 300, 1000, 0.5),
    ...burst(T0, 20, H, 3, { raw_model: "mystery", canonical_model: "mystery", provider: "" }),
  ];
  const r = analyzeUsage(evs);
  assert.ok(r.counts.runaway_loop >= 1);
  assert.ok(r.counts.cost_spike >= 1);
  assert.equal(r.counts.fallback_pricing, 1);
  assert.equal(r.alerts[0].severity, "critical");
  const ranks = r.alerts.map((a) => ({ critical: 0, warn: 1, info: 2 })[a.severity]);
  assert.deepEqual(ranks, [...ranks].sort((a, b) => a - b));
  assert.equal(r.stats.events, evs.length);
});

test("analyze: per-detector options are forwarded", () => {
  const evs = burst(T0, 20, 1000, 0.5);
  assert.equal(analyzeUsage(evs).counts.runaway_loop, undefined);
  assert.equal(analyzeUsage(evs, { runawayLoops: { minRequests: 10, minCostUsd: 1 } }).counts.runaway_loop, 1);
});

test("analyze: clean usage produces no alerts", () => {
  assert.deepEqual(analyzeUsage(dailyHistory(30, 10, 11)).alerts, []);
});

test("analyze: alerts never contain content-bearing fields", () => {
  const evs = [...dailyHistory(14, 10), ...burst(T0 + 14 * D, 300, 1000, 0.5, { prompt: "SECRET_PROMPT" })];
  assert.equal(JSON.stringify(analyzeUsage(evs)).includes("SECRET_PROMPT"), false);
});

test("analyze: 50k events complete quickly (linear-ish detectors)", () => {
  const r = rng(3);
  const evs = Array.from({ length: 50_000 }, (_, k) => e(T0 + k * 30_000, r() * 0.1, { account_id: `a${k % 7}`, project: `p${k % 5}` }));
  const t = Date.now();
  analyzeUsage(evs);
  assert.ok(Date.now() - t < 5000, `${Date.now() - t} ms`);
});
