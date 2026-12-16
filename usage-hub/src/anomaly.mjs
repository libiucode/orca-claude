// Usage anomaly & runaway-agent detection (zero dependencies).
//
// Detectors (all pure functions over sanitized usage events):
//   detectCostSpikes        rolling median / MAD modified z-score on per-day or per-hour cost
//   detectCacheHitDrop      cache hit-rate collapse vs a rolling baseline (e.g. >90% -> <50%)
//   detectRunawayLoops      high-frequency, high-cost bursts per account/project in a short window
//   detectFallbackPricing   share of cost estimated with fallback (unpriced) rates
//   detectOversizedRequests single requests far outside their model's normal size / cost
//   analyzeUsage            runs everything and returns one sorted alert list
//
// Robust statistics: modified z = 0.6745 * (x - median) / MAD (Iglewicz & Hoaglin); when MAD is 0
// the mean absolute deviation (scaled by 1.2533) is used, and when both are 0 any increase above
// the baseline is treated as infinitely anomalous (still subject to the absolute minimums).
import { getModelRate } from "./pricing.mjs";

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const SEVERITY_RANK = { critical: 0, warn: 1, info: 2 };

// ---------------------------------------------------------------------------
// statistics
// ---------------------------------------------------------------------------

export function median(values) {
  const a = values.filter((v) => Number.isFinite(v)).sort((x, y) => x - y);
  if (!a.length) return NaN;
  const m = a.length >> 1;
  return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
}

/** Median absolute deviation (unscaled). */
export function mad(values, med = median(values)) {
  return median(values.map((v) => Math.abs(v - med)));
}

/** Robust (modified) z-score of x against a sample. */
export function robustZ(x, sample) {
  const med = median(sample);
  if (!Number.isFinite(med)) return { z: 0, median: NaN, mad: NaN };
  const m = mad(sample, med);
  let z;
  if (m > 0) {
    z = (0.6745 * (x - med)) / m;
  } else {
    const meanAd = sample.reduce((s, v) => s + Math.abs(v - med), 0) / sample.length;
    if (meanAd > 0) z = (x - med) / (1.2533 * meanAd);
    else z = x > med ? Infinity : x < med ? -Infinity : 0;
  }
  return { z, median: med, mad: m };
}

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

const num = (v) => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : 0;
};

export function promptTokensOf(ev) {
  return num(ev.input_tokens) + num(ev.cache_read_tokens) + num(ev.cache_create_5m_tokens) + num(ev.cache_create_1h_tokens);
}

export function totalTokensOf(ev) {
  return promptTokensOf(ev) + num(ev.output_tokens);
}

function validEvents(events) {
  const out = [];
  for (const ev of events || []) {
    if (!ev || typeof ev !== "object") continue;
    const ts = Number(ev.ts);
    if (!Number.isFinite(ts)) continue;
    out.push(ev);
  }
  return out;
}

function groupKeyFn(groupBy) {
  if (!groupBy || (Array.isArray(groupBy) && !groupBy.length)) return () => "all";
  const fields = Array.isArray(groupBy) ? groupBy : [groupBy];
  return (ev) => fields.map((f) => String(ev[f] ?? "")).join(" / ");
}

function groupEvents(events, groupBy) {
  const key = groupKeyFn(groupBy);
  const groups = new Map();
  for (const ev of events) {
    const k = key(ev);
    let g = groups.get(k);
    if (!g) groups.set(k, (g = []));
    g.push(ev);
  }
  return groups;
}

function bucketSize(bucket) {
  if (bucket === "hour") return HOUR_MS;
  if (bucket === "day") return DAY_MS;
  throw new Error(`bucket must be "day" or "hour", got ${bucket}`);
}

/** Human label of a bucket in a fixed UTC offset (default CST, +480 minutes). */
export function bucketLabel(index, bucket, offsetMinutes = 480) {
  const size = bucketSize(bucket);
  const iso = new Date(index * size).toISOString();
  if (bucket === "day") return iso.slice(0, 10);
  const sign = offsetMinutes >= 0 ? "+" : "-";
  const abs = Math.abs(offsetMinutes);
  return `${iso.slice(0, 13)}:00${sign}${String(Math.floor(abs / 60)).padStart(2, "0")}:${String(abs % 60).padStart(2, "0")}`;
}

/** Continuous bucket series (missing buckets are zero) of per-bucket aggregates. */
function buildSeries(events, bucket, offsetMinutes, reducer, init) {
  const size = bucketSize(bucket);
  const off = offsetMinutes * 60_000;
  const map = new Map();
  let lo = Infinity;
  let hi = -Infinity;
  for (const ev of events) {
    const idx = Math.floor((Number(ev.ts) + off) / size);
    let acc = map.get(idx);
    if (!acc) map.set(idx, (acc = init()));
    reducer(acc, ev);
    if (idx < lo) lo = idx;
    if (idx > hi) hi = idx;
  }
  const series = [];
  if (lo === Infinity) return series;
  // Guard against absurd spans (bad timestamps): cap to 20k buckets ending at the latest
  const start = Math.max(lo, hi - 20_000);
  for (let i = start; i <= hi; i++) series.push({ index: i, ...(map.get(i) || init()) });
  return series;
}

function severityRank(a) {
  return SEVERITY_RANK[a.severity] ?? 9;
}

// ---------------------------------------------------------------------------
// detectors
// ---------------------------------------------------------------------------

/**
 * Cost spikes per bucket vs the trailing `window` buckets (robust z-score).
 * Options: bucket "day"|"hour", window 14, minHistory 5, zThreshold 3.5, minCostUsd 1,
 * minRatio 2 (spike must also be >= minRatio x baseline median), groupBy, offsetMinutes 480.
 */
export function detectCostSpikes(events, opts = {}) {
  const { bucket = "day", window = 14, minHistory = 5, zThreshold = 3.5, minCostUsd = 1, minRatio = 2, groupBy = null, offsetMinutes = 480 } = opts;
  const alerts = [];
  for (const [group, evs] of groupEvents(validEvents(events), groupBy)) {
    const series = buildSeries(evs, bucket, offsetMinutes, (a, ev) => {
      a.cost += num(ev.cost_usd);
      a.requests += 1;
    }, () => ({ cost: 0, requests: 0 }));
    for (let i = minHistory; i < series.length; i++) {
      const x = series[i].cost;
      if (x < minCostUsd) continue;
      const hist = series.slice(Math.max(0, i - window), i).map((b) => b.cost);
      const { z, median: med, mad: m } = robustZ(x, hist);
      const ratio = med > 0 ? x / med : Infinity;
      if (z < zThreshold || ratio < minRatio) continue;
      alerts.push({
        type: "cost_spike",
        severity: z >= 2 * zThreshold && ratio >= 5 ? "critical" : "warn",
        group,
        bucket,
        bucket_start: bucketLabel(series[i].index, bucket, offsetMinutes),
        cost_usd: round6(x),
        requests: series[i].requests,
        baseline_median_usd: round6(med),
        baseline_mad_usd: round6(m),
        z: Number.isFinite(z) ? round6(z) : null,
        ratio: Number.isFinite(ratio) ? round6(ratio) : null,
        message: `${bucket === "day" ? "Daily" : "Hourly"} cost $${x.toFixed(2)} is ${Number.isFinite(ratio) ? `${ratio.toFixed(1)}x` : "far above"} the trailing median $${med.toFixed(2)}`,
      });
    }
  }
  return alerts;
}

/**
 * Cache hit-rate collapse: hit = cache_read / (input + cache_read + cache_writes).
 * Alerts when the trailing median hit rate (>= minBaselinePoints buckets with enough volume)
 * is >= `high` and the current bucket drops below `low`.
 */
export function detectCacheHitDrop(events, opts = {}) {
  const {
    bucket = "hour",
    window = 6,
    minBaselinePoints = 2,
    high = 0.9,
    low = 0.5,
    minPromptTokens = 100_000,
    groupBy = ["account_id"],
    offsetMinutes = 480,
  } = opts;
  const alerts = [];
  for (const [group, evs] of groupEvents(validEvents(events), groupBy)) {
    const series = buildSeries(evs, bucket, offsetMinutes, (a, ev) => {
      a.read += num(ev.cache_read_tokens);
      a.prompt += promptTokensOf(ev);
      a.cost += num(ev.cost_usd);
    }, () => ({ read: 0, prompt: 0, cost: 0 }));
    const rated = series.map((b) => ({ ...b, rate: b.prompt >= minPromptTokens ? b.read / b.prompt : null }));
    for (let i = 0; i < rated.length; i++) {
      const cur = rated[i];
      if (cur.rate === null || cur.rate >= low) continue;
      const base = [];
      for (let j = i - 1; j >= 0 && base.length < window; j--) if (rated[j].rate !== null) base.push(rated[j].rate);
      if (base.length < minBaselinePoints) continue;
      const baseline = median(base);
      if (baseline < high) continue;
      alerts.push({
        type: "cache_hit_drop",
        severity: cur.rate < low / 2 ? "critical" : "warn",
        group,
        bucket,
        bucket_start: bucketLabel(cur.index, bucket, offsetMinutes),
        hit_rate: round6(cur.rate),
        baseline_hit_rate: round6(baseline),
        prompt_tokens: cur.prompt,
        cost_usd: round6(cur.cost),
        message: `Cache hit rate fell to ${(cur.rate * 100).toFixed(1)}% from a ${(baseline * 100).toFixed(1)}% baseline`,
      });
    }
  }
  return alerts;
}

function promptSizeBucket(ev) {
  const p = promptTokensOf(ev);
  return p > 0 ? Math.round(Math.log(p) / Math.log(1.1)) : -1;
}

/**
 * Runaway agent loops: within any `windowMs` sliding window a group issues >= minRequests requests
 * costing >= minCostUsd. Overlapping qualifying windows merge into one episode.
 * `repetition` = share of requests whose prompt size falls in the most common ~10% size band
 * (tight, repeating prompts are typical of retry / tool loops).
 */
export function detectRunawayLoops(events, opts = {}) {
  const { windowMs = 10 * 60_000, minRequests = 40, minCostUsd = 5, groupBy = ["account_id", "project"] } = opts;
  const alerts = [];
  for (const [group, evsRaw] of groupEvents(validEvents(events), groupBy)) {
    const evs = [...evsRaw].sort((a, b) => Number(a.ts) - Number(b.ts));
    const episodes = [];
    let j = 0;
    let cost = 0;
    for (let i = 0; i < evs.length; i++) {
      cost += num(evs[i].cost_usd);
      const ti = Number(evs[i].ts);
      while (ti - Number(evs[j].ts) > windowMs) {
        cost -= num(evs[j].cost_usd);
        j++;
      }
      const count = i - j + 1;
      if (count >= minRequests && cost >= minCostUsd - 1e-9) {
        const last = episodes[episodes.length - 1];
        if (last && j <= last.endIdx) last.endIdx = i;
        else episodes.push({ startIdx: j, endIdx: i });
      }
    }
    for (const ep of episodes) {
      const slice = evs.slice(ep.startIdx, ep.endIdx + 1);
      const start = Number(slice[0].ts);
      const end = Number(slice[slice.length - 1].ts);
      const epCost = slice.reduce((s, e) => s + num(e.cost_usd), 0);
      const minutes = Math.max((end - start) / 60_000, 1 / 60);
      const models = new Map();
      const sizes = new Map();
      for (const e of slice) {
        const m = String(e.canonical_model || e.raw_model || "unknown");
        models.set(m, (models.get(m) || 0) + 1);
        const b = promptSizeBucket(e);
        sizes.set(b, (sizes.get(b) || 0) + 1);
      }
      const topModel = [...models].sort((a, b) => b[1] - a[1])[0][0];
      let repeat = 0;
      for (const [b, c] of sizes) repeat = Math.max(repeat, c + (sizes.get(b - 1) || 0) + (sizes.get(b + 1) || 0));
      const repetition = Math.min(1, repeat / slice.length);
      alerts.push({
        type: "runaway_loop",
        severity: epCost >= 4 * minCostUsd || (slice.length >= 4 * minRequests && repetition >= 0.8) ? "critical" : "warn",
        group,
        start_ts: start,
        end_ts: end,
        start: new Date(start).toISOString(),
        end: new Date(end).toISOString(),
        requests: slice.length,
        cost_usd: round6(epCost),
        requests_per_min: round6(slice.length / minutes),
        top_model: topModel,
        repetition: round6(repetition),
        message: `${slice.length} requests ($${epCost.toFixed(2)}) in ${minutes.toFixed(1)} min for ${group}${repetition >= 0.8 ? ", near-identical prompt sizes (likely loop)" : ""}`,
      });
    }
  }
  return alerts;
}

/** Cost share priced with fallback rates (unknown / unpriced models). */
export function detectFallbackPricing(events, opts = {}) {
  const { maxCostShare = 0.05, minFallbackCostUsd = 1, topN = 10 } = opts;
  let total = 0;
  let fb = 0;
  let fbEvents = 0;
  const byModel = new Map();
  const memo = new Map();
  for (const ev of validEvents(events)) {
    const cost = num(ev.cost_usd);
    total += cost;
    const model = String(ev.raw_model || ev.canonical_model || "unknown");
    const mk = `${ev.provider || ""}\u0000${model}`;
    let isFb = memo.get(mk);
    if (isFb === undefined) memo.set(mk, (isFb = getModelRate(model, ev.provider || "").isFallback));
    if (!isFb) continue;
    fb += cost;
    fbEvents++;
    const m = byModel.get(model) || { model, events: 0, cost_usd: 0 };
    m.events++;
    m.cost_usd += cost;
    byModel.set(model, m);
  }
  const share = total > 0 ? fb / total : 0;
  const models = [...byModel.values()].sort((a, b) => b.cost_usd - a.cost_usd).slice(0, topN).map((m) => ({ ...m, cost_usd: round6(m.cost_usd) }));
  const stats = { total_cost_usd: round6(total), fallback_cost_usd: round6(fb), fallback_events: fbEvents, fallback_share: round6(share), models };
  if (share <= maxCostShare || fb < minFallbackCostUsd) return { alerts: [], stats };
  return {
    alerts: [
      {
        type: "fallback_pricing",
        severity: share >= 0.25 ? "critical" : "warn",
        group: "all",
        fallback_share: round6(share),
        fallback_cost_usd: round6(fb),
        models,
        message: `${(share * 100).toFixed(1)}% of cost ($${fb.toFixed(2)}) uses fallback estimates; add pricing for: ${models.map((m) => m.model).join(", ")}`,
      },
    ],
    stats,
  };
}

/**
 * Single requests far outside their model's distribution (robust z on total tokens and on cost),
 * plus hard absolute limits. Returns at most `topN` alerts, most expensive first.
 */
export function detectOversizedRequests(events, opts = {}) {
  const { zThreshold = 8, minSamples = 30, minRatio = 5, absTokens = 2_000_000, absCostUsd = 20, topN = 50 } = opts;
  const alerts = [];
  for (const [model, evs] of groupEvents(validEvents(events), ["canonical_model"])) {
    const sizes = evs.map(totalTokensOf);
    const costs = evs.map((e) => num(e.cost_usd));
    const medSize = median(sizes);
    const madSize = mad(sizes, medSize);
    const medCost = median(costs);
    const madCost = mad(costs, medCost);
    const enough = evs.length >= minSamples;
    evs.forEach((ev, i) => {
      const size = sizes[i];
      const cost = costs[i];
      const reasons = [];
      if (size >= absTokens) reasons.push("abs_tokens");
      if (cost >= absCostUsd) reasons.push("abs_cost");
      let zs = 0;
      let zc = 0;
      if (enough) {
        zs = madSize > 0 ? (0.6745 * (size - medSize)) / madSize : size > medSize * minRatio ? Infinity : 0;
        zc = madCost > 0 ? (0.6745 * (cost - medCost)) / madCost : cost > medCost * minRatio && cost > 0 ? Infinity : 0;
        if (zs >= zThreshold && size >= minRatio * medSize) reasons.push("size_outlier");
        if (zc >= zThreshold && cost >= minRatio * medCost && cost > 0) reasons.push("cost_outlier");
      }
      if (!reasons.length) return;
      alerts.push({
        type: "oversized_request",
        severity: reasons.includes("abs_cost") || reasons.includes("abs_tokens") ? "critical" : "warn",
        group: model,
        ts: Number(ev.ts),
        at: new Date(Number(ev.ts)).toISOString(),
        request_id: ev.request_id || "",
        account_id: ev.account_id || "",
        project: ev.project || "",
        total_tokens: size,
        cost_usd: round6(cost),
        model_median_tokens: medSize,
        model_median_cost_usd: round6(medCost),
        size_z: Number.isFinite(zs) ? round6(zs) : null,
        reasons,
        message: `Request of ${size.toLocaleString("en-US")} tokens ($${cost.toFixed(2)}) on ${model} vs median ${Math.round(medSize).toLocaleString("en-US")} tokens`,
      });
    });
  }
  alerts.sort((a, b) => b.cost_usd - a.cost_usd || b.total_tokens - a.total_tokens);
  return alerts.slice(0, topN);
}

/** Run every detector; options are passed per detector name (`{ costSpikes: {...}, ... }`). */
export function analyzeUsage(events, opts = {}) {
  const evs = validEvents(events);
  const fallback = detectFallbackPricing(evs, opts.fallbackPricing);
  const alerts = [
    ...detectCostSpikes(evs, { bucket: "day", ...opts.costSpikes }),
    ...detectCostSpikes(evs, { bucket: "hour", window: 48, minHistory: 12, minCostUsd: 2, ...opts.hourlySpikes }),
    ...detectCacheHitDrop(evs, opts.cacheHitDrop),
    ...detectRunawayLoops(evs, opts.runawayLoops),
    ...fallback.alerts,
    ...detectOversizedRequests(evs, opts.oversizedRequests),
  ];
  const tsOf = (a) => a.ts ?? a.start_ts ?? 0;
  alerts.sort((a, b) => severityRank(a) - severityRank(b) || tsOf(b) - tsOf(a));
  const counts = {};
  for (const a of alerts) counts[a.type] = (counts[a.type] || 0) + 1;
  return {
    alerts,
    counts,
    stats: {
      events: evs.length,
      total_cost_usd: fallback.stats.total_cost_usd,
      fallback: fallback.stats,
    },
  };
}

function round6(n) {
  return Number.isFinite(n) ? Math.round(n * 1e6) / 1e6 : n;
}
