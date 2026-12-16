// Zero-dependency OpenMetrics 1.0 exposition + event-loop lag monitoring.
//
// Cardinality is bounded by construction: the route label is a known route or OpenAPI template
// (never a raw path), methods and status codes come from fixed sets, and a hard series cap
// folds anything beyond it into one `overflow` series.

import { monitorEventLoopDelay } from "node:perf_hooks";

export const OPENMETRICS_CONTENT_TYPE = "application/openmetrics-text; version=1.0.0; charset=utf-8";
export const DURATION_BUCKETS = Object.freeze([0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10]);
const METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]);
const STATUSES = new Set([200, 201, 202, 204, 206, 301, 302, 304, 400, 401, 403, 404, 405, 408, 409, 413, 415, 422, 429, 431, 500, 502, 503, 504]);

export function escapeLabel(v) {
  return String(v).replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n");
}

export function fmtNum(v) {
  const n = Number(v);
  if (Number.isNaN(n)) return "NaN";
  if (n === Infinity) return "+Inf";
  if (n === -Infinity) return "-Inf";
  return Number.isInteger(n) ? String(n) : String(Number(n.toPrecision(15)));
}

function labelStr(labels) {
  const keys = labels ? Object.keys(labels) : [];
  return keys.length ? `{${keys.map((k) => `${k}="${escapeLabel(labels[k])}"`).join(",")}}` : "";
}

/**
 * Render metric families. Each family: { name, type: counter|gauge|histogram, help, unit?,
 * samples: [{ labels?, value }] } (counters get the `_total` suffix; histograms are
 * pre-expanded by `histogramSamples`).
 */
export function renderOpenMetrics(families) {
  const out = [];
  for (const f of families) {
    out.push(`# TYPE ${f.name} ${f.type}`);
    if (f.unit) out.push(`# UNIT ${f.name} ${f.unit}`);
    out.push(`# HELP ${f.name} ${escapeLabel(f.help)}`);
    for (const s of f.samples) {
      const name = s.name || (f.type === "counter" ? `${f.name}_total` : f.name);
      out.push(`${name}${labelStr(s.labels)} ${fmtNum(s.value)}`);
    }
  }
  out.push("# EOF");
  return out.join("\n") + "\n";
}

/** Per-request HTTP metrics with a hard cap on series. */
export function createHttpMetrics({ maxSeries = 1000, buckets = DURATION_BUCKETS } = {}) {
  const counts = new Map(); // "route method status" -> { labels, n }
  const hist = new Map(); // route -> { counts[], sum, n }
  let overflowed = 0;

  function observe(route, method, status, seconds, timed = true) {
    const m = METHODS.has(method) ? method : "OTHER";
    const st = status === "aborted" ? "aborted" : STATUSES.has(Number(status)) ? String(status) : "other";
    let r = String(route);
    let key = `${r} ${m} ${st}`;
    let e = counts.get(key);
    if (!e) {
      if (counts.size >= maxSeries) {
        overflowed += 1;
        r = "overflow";
        key = "overflow";
        e = counts.get(key);
      }
      if (!e) {
        e = { labels: key === "overflow" ? { route: "overflow", method: "OTHER", status: "other" } : { route: r, method: m, status: st }, n: 0 };
        counts.set(key, e);
      }
    }
    e.n += 1;
    if (!timed) return;
    let h = hist.get(r);
    if (!h) {
      if (hist.size >= maxSeries) r = "overflow";
      h = hist.get(r);
      if (!h) {
        h = { counts: new Array(buckets.length).fill(0), sum: 0, n: 0 };
        hist.set(r, h);
      }
    }
    h.n += 1;
    h.sum += seconds;
    for (let i = 0; i < buckets.length; i++) if (seconds <= buckets[i]) h.counts[i] += 1;
  }

  function families() {
    const reqSamples = [...counts.values()].map((e) => ({ labels: e.labels, value: e.n }));
    const histSamples = [];
    for (const [route, h] of hist) {
      buckets.forEach((le, i) => histSamples.push({ name: "usagehub_http_request_duration_seconds_bucket", labels: { route, le: fmtNum(le) }, value: h.counts[i] }));
      histSamples.push({ name: "usagehub_http_request_duration_seconds_bucket", labels: { route, le: "+Inf" }, value: h.n });
      histSamples.push({ name: "usagehub_http_request_duration_seconds_count", labels: { route }, value: h.n });
      histSamples.push({ name: "usagehub_http_request_duration_seconds_sum", labels: { route }, value: h.sum });
    }
    return [
      { name: "usagehub_http_requests", type: "counter", help: "HTTP requests by route template, method and status.", samples: reqSamples },
      { name: "usagehub_http_request_duration_seconds", type: "histogram", unit: "seconds", help: "HTTP request latency by route template (SSE streams excluded).", samples: histSamples },
      { name: "usagehub_metrics_series_overflow", type: "counter", help: "Observations folded into the overflow series by the cardinality cap.", samples: [{ value: overflowed }] },
    ];
  }

  return { observe, families, get series() {
    return counts.size;
  } };
}

/**
 * Event-loop lag from `monitorEventLoopDelay`. The histogram records full timer intervals, so
 * lag = value - resolution (clamped at 0). Windows rotate every `windowMs`; `current` covers
 * the open window, `previous` the last closed one.
 */
export function createLoopMonitor({ resolutionMs = 10, windowMs = 60000 } = {}) {
  const res = Math.max(1, Math.floor(resolutionMs));
  const h = monitorEventLoopDelay({ resolution: res });
  h.enable();
  let windowStart = Date.now();
  let previous = null;
  const r3 = (x) => Math.round(x * 1000) / 1000;
  const lag = (ns) => r3(Math.max(0, ns / 1e6 - res));

  function snapshot() {
    if (!h.count) return null;
    return {
      samples: h.count,
      p50Ms: lag(h.percentile(50)),
      p90Ms: lag(h.percentile(90)),
      p99Ms: lag(h.percentile(99)),
      maxMs: lag(h.max),
      meanMs: lag(h.mean),
      stddevMs: r3(h.stddev / 1e6),
      windowStart,
      windowMs: Date.now() - windowStart,
    };
  }

  function rotate() {
    previous = snapshot() || previous;
    h.reset();
    windowStart = Date.now();
  }

  const timer = setInterval(rotate, Math.max(1000, windowMs));
  timer.unref();
  return {
    resolutionMs: res,
    current: snapshot,
    previous: () => previous,
    /** Most informative recent view: the open window once it has samples, else the last one. */
    recent: () => {
      const c = snapshot();
      return c && c.samples >= 10 ? c : previous || c;
    },
    rotate,
    stop() {
      clearInterval(timer);
      h.disable();
    },
  };
}
