// End-to-end usage pipeline: mixed-format lines -> sanitized events -> anomaly detection, session
// attribution / cache analysis, cost forecast, FOCUS rows and Prometheus metrics.
//
// Streaming stages (memory bounded by active sessions / aggregation keys, not stream length):
//   parse (fast single-pass router), session + cost-center accumulator, FOCUS aggregator,
//   metrics registry, daily cost series.
// Batch stage: analyzeUsage() needs every event; the pipeline keeps a lean projection holding only
// the fields the detectors read, with repeated strings interned (~170 B / event on V8).
import { analyzeUsage } from "./anomaly.mjs";
import { compileAttributionRules, createSessionAccumulator, publicSession, summarizeSessions } from "./cost-attribution.mjs";
import { createFocusAggregator, createMetricRegistry } from "./export-formats.mjs";
import { forecastCost } from "./forecast.mjs";
import { createAutoLineParser } from "./parsers/index.mjs";
import { scanJsonlFileSync } from "./stream-parser.mjs";

const now = () => process.hrtime.bigint();
const ms = (ns) => Number(ns) / 1e6;

// Lean anomaly-input record: fixed shape, interned strings.
class LeanEvent {
  constructor(ev, intern) {
    this.ts = ev.ts;
    this.cost_usd = ev.cost_usd;
    this.input_tokens = ev.input_tokens;
    this.output_tokens = ev.output_tokens;
    this.cache_read_tokens = ev.cache_read_tokens;
    this.cache_create_5m_tokens = ev.cache_create_5m_tokens;
    this.cache_create_1h_tokens = ev.cache_create_1h_tokens;
    this.account_id = intern(ev.account_id);
    this.project = intern(ev.project);
    this.raw_model = intern(ev.raw_model);
    this.canonical_model = intern(ev.canonical_model);
    this.provider = intern(ev.provider);
    this.request_id = ev.request_id || "";
  }
}

/**
 * Create a pipeline. Options:
 *   context            parser context (deviceId, fallbackTs, ...)
 *   router             "fast" (default) | "legacy"
 *   rules / attribution cost-center rules (compileAttributionRules input) or a compiled resolver
 *   sessions           createSessionAccumulator options (idleMs, turnGapMs, ...)
 *   anomaly            false to skip the batch anomaly stage; or analyzeUsage options
 *   focus              false to skip; or createFocusAggregator options
 *   metrics            false to skip; or { labels, maxSeriesPerMetric }
 *   forecast           false to skip; or forecastCost options
 *   timings            true to measure per-stage time (adds ~4 hrtime calls per event)
 */
export function createUsagePipeline(opts = {}) {
  const timings = Boolean(opts.timings);
  const t = { parse_ms: 0, sessions_ms: 0, focus_ms: 0, metrics_ms: 0, anomaly_collect_ms: 0, anomaly_ms: 0, summarize_ms: 0, forecast_ms: 0 };
  const auto = createAutoLineParser(opts.context || {}, { router: opts.router || "fast" });
  const attribution = opts.attribution && typeof opts.attribution.resolve === "function" ? opts.attribution : compileAttributionRules(opts.rules || []);
  const sessionsDone = [];
  const acc = createSessionAccumulator({ ...(opts.sessions || {}), attribution, onSession: (s) => sessionsDone.push(slimSession(s)) });
  const focus = opts.focus === false ? null : createFocusAggregator({ ...(opts.focus || {}), attribution });
  const metricsOpts = opts.metrics === false ? null : { labels: ["provider", "model", "client"], maxSeriesPerMetric: 1000, ...(opts.metrics || {}) };
  const reg = metricsOpts ? createMetricRegistry({ maxSeriesPerMetric: metricsOpts.maxSeriesPerMetric }) : null;
  const labelField = { provider: "provider", model: "canonical_model", client: "client", account: "account_id", project: "project", device: "device_id" };
  const m = reg
    ? {
        tokens: reg.counter("usagehub_tokens_total", "Tokens processed by type", [...metricsOpts.labels, "token_type"]),
        cost: reg.counter("usagehub_cost_usd_total", "Estimated list-price cost in USD", metricsOpts.labels),
        requests: reg.counter("usagehub_requests_total", "Model requests", metricsOpts.labels),
      }
    : null;
  const labelFields = metricsOpts ? metricsOpts.labels.map((l) => labelField[l]) : [];
  const labelValues = (ev) => Object.fromEntries(metricsOpts.labels.map((l) => [l, ev[labelField[l]] || "unknown"]));
  const metricAgg = new Map();
  const flushMetrics = () => {
    for (const a of metricAgg.values()) {
      for (const type of ["input", "output", "cache_read", "cache_write"]) if (a[type]) m.tokens.inc({ ...a.ev, token_type: type }, a[type]);
      m.cost.inc(a.ev, a.cost);
      m.requests.inc(a.ev, a.requests);
    }
    metricAgg.clear();
  };
  const anomalyOn = opts.anomaly !== false;
  const lean = [];
  const internTable = new Map();
  const intern = (s) => {
    const v = s || "";
    const hit = internTable.get(v);
    if (hit !== undefined) return hit;
    internTable.set(v, v);
    return v;
  };
  const daily = new Map();
  const stats = { lines: 0, events: 0, cost_usd: 0, tokens: 0 };

  const pushEvent = (ev) => {
    stats.events++;
    stats.cost_usd += ev.cost_usd;
    stats.tokens += ev.total_tokens;
    let t0 = timings ? now() : 0n;
    const attr = attribution.resolve(ev);
    acc.add(ev, attr);
    if (timings) {
      const t1 = now();
      t.sessions_ms += ms(t1 - t0);
      t0 = t1;
    }
    if (focus) {
      focus.add(ev, attr);
      if (timings) {
        const t1 = now();
        t.focus_ms += ms(t1 - t0);
        t0 = t1;
      }
    }
    if (m) {
      // pre-aggregate per label tuple; flushed into the registry once in finish()
      let k = "";
      for (const f of labelFields) k += `${ev[f] || "unknown"}\u0000`;
      let a = metricAgg.get(k);
      if (!a) metricAgg.set(k, (a = { ev: labelValues(ev), input: 0, output: 0, cache_read: 0, cache_write: 0, cost: 0, requests: 0 }));
      a.input += ev.input_tokens;
      a.output += ev.output_tokens;
      a.cache_read += ev.cache_read_tokens;
      a.cache_write += ev.cache_create_5m_tokens + ev.cache_create_1h_tokens;
      a.cost += ev.cost_usd;
      a.requests++;
      if (timings) {
        const t1 = now();
        t.metrics_ms += ms(t1 - t0);
        t0 = t1;
      }
    }
    daily.set(ev.day_cst, (daily.get(ev.day_cst) || 0) + ev.cost_usd);
    if (anomalyOn) {
      lean.push(new LeanEvent(ev, intern));
      if (timings) t.anomaly_collect_ms += ms(now() - t0);
    }
  };

  const pushLine = (line) => {
    stats.lines++;
    const t0 = timings ? now() : 0n;
    const evs = auto(line);
    if (timings) t.parse_ms += ms(now() - t0);
    for (const ev of evs) pushEvent(ev);
  };

  const finish = () => {
    let t0 = now();
    const anomalies = anomalyOn ? analyzeUsage(lean, opts.anomaly === true ? {} : opts.anomaly || {}) : null;
    t.anomaly_ms = ms(now() - t0);
    const leanCount = lean.length;
    lean.length = 0;
    t0 = now();
    const { cost_centers, stats: sessStats } = acc.finish();
    const summary = summarizeSessions(sessionsDone, { curveMaxTurns: acc.options.curveMaxTurns });
    t.summarize_ms = ms(now() - t0);
    t0 = now();
    const series = [...daily].map(([day, cost]) => ({ day, cost })).filter((p) => /^\d{4}-\d{2}-\d{2}$/.test(p.day));
    const forecast = opts.forecast === false || !series.length ? null : forecastCost(series, opts.forecast || {});
    t.forecast_ms = ms(now() - t0);
    const focusRows = focus ? focus.rows() : null;
    return {
      stats: { ...stats, cost_usd: Math.round(stats.cost_usd * 1e6) / 1e6, anomaly_events: leanCount, interned_strings: internTable.size, formats: { ...auto.stats } },
      anomalies,
      attribution: { cost_centers, summary, session_stats: sessStats },
      forecast,
      focus: focusRows ? { rows: focusRows.length, stats: { ...focus.stats }, sample: focusRows.slice(0, 3) } : null,
      metrics: reg ? (flushMetrics(), reg.serialize()) : null,
      timings_ms: timings ? Object.fromEntries(Object.entries(t).map(([k, v]) => [k, Math.round(v * 10) / 10])) : { anomaly_ms: Math.round(t.anomaly_ms * 10) / 10, summarize_ms: Math.round(t.summarize_ms * 10) / 10, forecast_ms: Math.round(t.forecast_ms * 10) / 10 },
      sessions: sessionsDone.length,
      focusRows,
    };
  };

  return { pushLine, pushEvent, finish, stats };
}

// Keep only what summarizeSessions() reads (+ public identifiers) for finalized sessions.
function slimSession(s) {
  const p = publicSession(s);
  return { ...p, _curve: s._curve };
}

/** Stream a JSONL / mixed-format file through the pipeline. */
export function runPipelineOnFile(filePath, opts = {}) {
  const pipe = createUsagePipeline(opts);
  scanJsonlFileSync(filePath, { final: true, onLine: (line) => pipe.pushLine(line) });
  return pipe.finish();
}
