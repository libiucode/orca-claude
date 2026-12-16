// Multi-horizon cost forecasting and 5H / 7D quota exhaustion prediction (zero dependencies).
//
//   dailyCostSeries(events, opts)     events -> gap-filled per-day cost series in a fixed UTC offset
//   fitEts(series, opts)              damped-trend exponential smoothing, ETS(A,Ad,N), on a
//                                     weekday/weekend de-seasonalized series (grid-searched params)
//   forecastCost(input, opts)         7 / 30 day (any horizons) point forecasts + 80% / 95% intervals
//                                     per day and for horizon totals (analytic ETS error propagation)
//   quotaBurnRates(snapshots, opts)   per-account 5H / 7D utilisation burn over the last 15 min / 1 h
//   quotaEta(snapshots, opts)         per-account time-to-100%, pool exhaustion ETA (simulated with
//                                     window resets) and a load-balancing split across accounts
//
// Model notes
//   Level/trend recursion (Hyndman et al., "Forecasting with Exponential Smoothing", ETS(A,Ad,N)):
//     e_t = y_t - (l_{t-1} + phi b_{t-1});  l_t = l_{t-1} + phi b_{t-1} + alpha e_t;  b_t = phi b_{t-1} + beta e_t
//   h-step forecast l_T + (phi + ... + phi^h) b_T; h-step error = sum_k c_k eps_{T+h-k} with c_0 = 1,
//   c_k = alpha + beta (phi + ... + phi^k). Horizon-total variance sums the coefficients of each future
//   eps across days (errors of different days are correlated through the level), times the seasonal
//   factor of each day. Lower bounds are clamped at $0 (cost cannot be negative).

const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const Z = { 50: 0.6744897501960817, 80: 1.2815515655446004, 90: 1.6448536269514722, 95: 1.959963984540054, 99: 2.5758293035489004 };

const num = (v) => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : 0;
};

export function round6(n) {
  const v = Number(n);
  if (!Number.isFinite(v)) return 0;
  const r = Math.round(v * 1e6) / 1e6;
  return r === 0 ? 0 : r;
}

/** Two-sided normal quantile for a central interval level in percent (80 -> 1.2816). */
export function zForLevel(level) {
  const l = Number(level);
  if (Z[l] !== undefined) return Z[l];
  if (!(l > 0 && l < 100)) throw new RangeError(`interval level must be in (0, 100): ${level}`);
  return normInv(0.5 + l / 200);
}

// Acklam's rational approximation of the standard normal inverse CDF (|rel err| < 1.15e-9).
function normInv(p) {
  const a = [-39.69683028665376, 220.9460984245205, -275.9285104469687, 138.357751867269, -30.66479806614716, 2.506628277459239];
  const b = [-54.47609879822406, 161.5858368580409, -155.6989798598866, 66.80131188771972, -13.28068155288572];
  const c = [-0.007784894002430293, -0.3223964580411365, -2.400758277161838, -2.549732539343734, 4.374664141464968, 2.938163982698783];
  const d = [0.007784695709041462, 0.3224671290700398, 2.445134137142996, 3.754408661907416];
  const pl = 0.02425;
  if (p < pl) {
    const q = Math.sqrt(-2 * Math.log(p));
    return (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
  }
  if (p > 1 - pl) return -normInv(1 - p);
  const q = p - 0.5;
  const r = q * q;
  return ((((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q) / (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1);
}

// ---------------------------------------------------------------------------
// daily series
// ---------------------------------------------------------------------------

/** Day index (days since 1970-01-01 in the given UTC offset). */
export function dayIndex(tsMs, offsetMinutes = 480) {
  return Math.floor((Number(tsMs) + offsetMinutes * MINUTE_MS) / DAY_MS);
}

export function dayLabel(index) {
  return new Date(index * DAY_MS).toISOString().slice(0, 10);
}

/** 0 = Sunday ... 6 = Saturday (1970-01-01 was a Thursday). */
export function weekdayOf(index) {
  return (((index + 4) % 7) + 7) % 7;
}

export const isWeekend = (index) => {
  const w = weekdayOf(index);
  return w === 0 || w === 6;
};

function parseDayLabel(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(s || ""));
  if (!m) return null;
  const t = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === s ? t / DAY_MS : null;
}

/**
 * Gap-filled daily cost series. `events` need `ts` (ms) and `cost_usd`. Days without events are 0.
 * `endDay` / `startDay` ("YYYY-MM-DD") pin the range (e.g. extend to today so trailing idle days count).
 * Returns `[{ day, index, weekend, cost }]` (cost rounded to 1e-6).
 */
export function dailyCostSeries(events, { offsetMinutes = 480, startDay, endDay, maxDays = 3660 } = {}) {
  const sums = new Map();
  let lo = Infinity;
  let hi = -Infinity;
  for (const ev of events || []) {
    if (!ev || typeof ev !== "object") continue;
    const ts = Number(ev.ts);
    if (!Number.isFinite(ts)) continue;
    const d = dayIndex(ts, offsetMinutes);
    sums.set(d, (sums.get(d) || 0) + num(ev.cost_usd));
    if (d < lo) lo = d;
    if (d > hi) hi = d;
  }
  const s = startDay !== undefined ? parseDayLabel(startDay) : null;
  const e = endDay !== undefined ? parseDayLabel(endDay) : null;
  if (startDay !== undefined && s === null) throw new RangeError(`invalid startDay: ${startDay}`);
  if (endDay !== undefined && e === null) throw new RangeError(`invalid endDay: ${endDay}`);
  if (s !== null) lo = s;
  if (e !== null) hi = e;
  if (!Number.isFinite(lo) || !Number.isFinite(hi) || hi < lo) return [];
  if (hi - lo + 1 > maxDays) lo = hi - maxDays + 1;
  const out = [];
  for (let d = lo; d <= hi; d++) out.push({ day: dayLabel(d), index: d, weekend: isWeekend(d), cost: round6(sums.get(d) || 0) });
  return out;
}

function normalizeSeries(input, opts) {
  if (!Array.isArray(input)) throw new TypeError("input must be an array of events or { day, cost } points");
  if (!input.length) return [];
  const first = input.find((x) => x && typeof x === "object");
  if (first && "day" in first && ("cost" in first || "cost_usd" in first) && !("ts" in first)) {
    const pts = [];
    for (const p of input) {
      if (!p || typeof p !== "object") continue;
      const idx = parseDayLabel(p.day);
      if (idx === null) throw new RangeError(`invalid day: ${p.day}`);
      pts.push([idx, num(p.cost ?? p.cost_usd)]);
    }
    pts.sort((a, b) => a[0] - b[0]);
    if (!pts.length) return [];
    const m = new Map();
    for (const [i, c] of pts) m.set(i, (m.get(i) || 0) + c);
    const out = [];
    for (let d = pts[0][0]; d <= pts[pts.length - 1][0]; d++) out.push({ day: dayLabel(d), index: d, weekend: isWeekend(d), cost: round6(m.get(d) || 0) });
    return out;
  }
  return dailyCostSeries(input, opts);
}

// ---------------------------------------------------------------------------
// seasonality + ETS
// ---------------------------------------------------------------------------

/**
 * Weekday / weekend multiplicative factors normalised so a 5+2 week averages to 1. Needs at least
 * `minWeekdays` weekday and `minWeekendDays` weekend observations in the last `windowDays`;
 * otherwise (or for an all-zero window) both factors are 1.
 */
export function weekendFactors(series, { windowDays = 56, minWeekdays = 5, minWeekendDays = 2, floor = 0.02 } = {}) {
  const tail = series.slice(-windowDays);
  let wd = 0;
  let we = 0;
  let nWd = 0;
  let nWe = 0;
  for (const p of tail) {
    if (p.weekend) {
      we += p.cost;
      nWe++;
    } else {
      wd += p.cost;
      nWd++;
    }
  }
  if (nWd < minWeekdays || nWe < minWeekendDays) return { weekday: 1, weekend: 1, applied: false };
  const mWd = wd / nWd;
  const mWe = we / nWe;
  const week = 5 * mWd + 2 * mWe;
  if (!(week > 0)) return { weekday: 1, weekend: 1, applied: false };
  const fWd = Math.max(floor, (7 * mWd) / week);
  const fWe = Math.max(floor, (7 * mWe) / week);
  return { weekday: fWd, weekend: fWe, applied: true };
}

function runEts(y, alpha, beta, phi) {
  const n = y.length;
  const k = Math.min(7, n);
  let l = 0;
  for (let i = 0; i < k; i++) l += y[i];
  l /= k || 1;
  let b = 0;
  let sse = 0;
  let count = 0;
  for (let t = 0; t < n; t++) {
    const yhat = l + phi * b;
    const e = y[t] - yhat;
    if (t >= 1) {
      sse += e * e;
      count++;
    }
    const lNew = yhat + alpha * e;
    b = phi * b + beta * e;
    l = lNew;
  }
  return { level: l, trend: b, sse, count };
}

const ALPHAS = [0.05, 0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.8];
const BETA_RATIOS = [0, 0.05, 0.1, 0.2];
const PHIS = [0.8, 0.9, 0.98];

/**
 * Fit ETS(A,Ad,N) on a numeric (de-seasonalized) series. With `fit` (default when n >= 14) a small
 * grid over alpha / beta / phi minimises one-step-ahead SSE; otherwise the given defaults are used.
 * `trend: false` forces beta = 0 (simple exponential smoothing / EWMA).
 */
export function fitEts(values, { alpha = 0.3, beta = 0.02, phi = 0.9, trend = true, fit } = {}) {
  const y = (values || []).map((v) => (Number.isFinite(Number(v)) ? Number(v) : 0));
  const n = y.length;
  if (!n) return { alpha, beta: 0, phi, level: 0, trend: 0, sigma: 0, n: 0, fitted: false };
  const doFit = fit === undefined ? n >= 14 : Boolean(fit);
  let best = null;
  const tryParams = (a, bt, ph) => {
    const r = runEts(y, a, bt, ph);
    if (!best || r.sse < best.r.sse - 1e-12) best = { a, bt, ph, r };
  };
  if (doFit) {
    for (const a of ALPHAS) for (const br of trend ? BETA_RATIOS : [0]) for (const ph of trend ? PHIS : [1]) tryParams(a, a * br, ph);
  } else {
    tryParams(alpha, trend ? beta : 0, trend ? phi : 1);
  }
  const { a, bt, ph, r } = best;
  const params = doFit ? (trend ? 3 : 1) : 0;
  const dof = Math.max(1, r.count - params);
  const sigma = r.count > 0 ? Math.sqrt(r.sse / dof) : 0;
  return { alpha: a, beta: bt, phi: ph, level: r.level, trend: r.trend, sigma, n, fitted: doFit };
}

/**
 * Forecast future daily cost. `input` is either usage events (`ts`, `cost_usd`) or `{ day, cost }`
 * points. Returns per-day forecasts and horizon totals with central intervals (default 80% / 95%).
 */
export function forecastCost(input, opts = {}) {
  const { horizons = [7, 30], levels = [80, 95], seasonality = true, offsetMinutes = 480, minHistoryDays = 3 } = opts;
  if (!Array.isArray(horizons) || !horizons.length || !horizons.every((h) => Number.isInteger(h) && h >= 1 && h <= 366)) {
    throw new RangeError("horizons must be integers in [1, 366]");
  }
  const zs = levels.map((l) => [l, zForLevel(l)]);
  const series = normalizeSeries(input, { offsetMinutes, startDay: opts.startDay, endDay: opts.endDay });
  const H = Math.max(...horizons);
  const n = series.length;
  const history = {
    days: n,
    first_day: n ? series[0].day : null,
    last_day: n ? series[n - 1].day : null,
    total_cost_usd: round6(series.reduce((s, p) => s + p.cost, 0)),
    mean_daily_usd: n ? round6(series.reduce((s, p) => s + p.cost, 0) / n) : 0,
    last7_usd: round6(series.slice(-7).reduce((s, p) => s + p.cost, 0)),
  };
  if (n < minHistoryDays) {
    return { ok: false, reason: `need at least ${minHistoryDays} days of history (have ${n})`, history, model: null, daily: [], totals: {} };
  }
  const sf = seasonality ? weekendFactors(series, opts) : { weekday: 1, weekend: 1, applied: false };
  const factor = (weekend) => (weekend ? sf.weekend : sf.weekday);
  const y = series.map((p) => p.cost / factor(p.weekend));
  const m = fitEts(y, opts);

  // c_k coefficients: c_0 = 1, c_k = alpha + beta * (phi + ... + phi^k)
  const c = new Float64Array(H);
  c[0] = 1;
  let phiSum = 0;
  let phiPow = 1;
  for (let k = 1; k < H; k++) {
    phiPow *= m.phi;
    phiSum += phiPow;
    c[k] = m.alpha + m.beta * phiSum;
  }
  const lastIdx = series[n - 1].index;
  const daily = [];
  const f = new Float64Array(H);
  let damp = 0;
  phiPow = 1;
  let cumC2 = 0;
  for (let h = 1; h <= H; h++) {
    phiPow *= m.phi;
    damp += phiPow;
    const idx = lastIdx + h;
    const we = isWeekend(idx);
    f[h - 1] = factor(we);
    const point = Math.max(0, (m.level + damp * m.trend) * f[h - 1]);
    cumC2 += c[h - 1] * c[h - 1];
    const sd = m.sigma * Math.sqrt(cumC2) * f[h - 1];
    const row = { day: dayLabel(idx), horizon: h, weekend: we, point: round6(point), sd: round6(sd) };
    for (const [l, z] of zs) {
      row[`lo${l}`] = round6(Math.max(0, point - z * sd));
      row[`hi${l}`] = round6(point + z * sd);
    }
    daily.push(row);
  }
  const totals = {};
  for (const h of [...new Set(horizons)].sort((a, b) => a - b)) {
    // total = sum_d f_d * yhat_d; coefficient of future eps_j (j = 1..h): f_j + sum_{d>j} f_d c_{d-j}
    let v = 0;
    for (let j = 1; j <= h; j++) {
      let coef = f[j - 1];
      for (let d = j + 1; d <= h; d++) coef += f[d - 1] * c[d - j];
      v += coef * coef;
    }
    const sd = m.sigma * Math.sqrt(v);
    let point = 0;
    for (let d = 0; d < h; d++) point += daily[d].point;
    const row = { days: h, point: round6(point), sd: round6(sd) };
    for (const [l, z] of zs) {
      row[`lo${l}`] = round6(Math.max(0, point - z * sd));
      row[`hi${l}`] = round6(point + z * sd);
    }
    totals[h] = row;
  }
  return {
    ok: true,
    history,
    model: {
      kind: m.beta > 0 ? "ETS(A,Ad,N)" : "EWMA",
      alpha: m.alpha,
      beta: round6(m.beta),
      phi: m.phi,
      fitted: m.fitted,
      level: round6(m.level),
      trend: round6(m.trend),
      sigma: round6(m.sigma),
      seasonal: { applied: sf.applied, weekday: round6(sf.weekday), weekend: round6(sf.weekend) },
    },
    daily,
    totals,
  };
}

// ---------------------------------------------------------------------------
// quota burn + ETA
// ---------------------------------------------------------------------------

export const QUOTA_WINDOWS = Object.freeze({
  five_hour: { pct: "five_hour_pct", reset: "five_hour_resets_at", lengthMs: 5 * HOUR_MS },
  seven_day: { pct: "seven_day_pct", reset: "seven_day_resets_at", lengthMs: 7 * DAY_MS },
});

const toMs = (v) => {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return n > 1e11 ? n : n * 1000;
};

const pctOf = (v) => {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? Math.max(0, Math.min(100, n)) : null;
};

function accountKey(s) {
  return String(s.quota_key || s.account_id || s.account_label || "").slice(0, 200);
}

/** Group snapshots per account, sorted by time, dropping malformed rows. */
export function groupSnapshots(snapshots) {
  const by = new Map();
  for (const s of snapshots || []) {
    if (!s || typeof s !== "object") continue;
    const key = accountKey(s);
    const t = toMs(s.updated_at_ms ?? s.ts);
    if (!key || !t) continue;
    const a = by.get(key) || [];
    a.push({ ...s, _t: t });
    by.set(key, a);
  }
  for (const a of by.values()) a.sort((x, y) => x._t - y._t);
  return by;
}

// Utilisation points of one window within the current reset period (a drop in % = reset boundary).
function periodPoints(rows, win, nowMs) {
  const pts = [];
  for (const r of rows) {
    if (r._t > nowMs) continue;
    const p = pctOf(r[win.pct]);
    if (p === null) continue;
    pts.push({ t: r._t, p, reset: toMs(r[win.reset]) });
  }
  let start = 0;
  for (let i = 1; i < pts.length; i++) {
    const resetChanged = pts[i].reset && pts[i - 1].reset && pts[i].reset !== pts[i - 1].reset;
    if (pts[i].p + 0.05 < pts[i - 1].p || resetChanged) start = i;
  }
  return pts.slice(start);
}

// Utilisation-% per minute over the trailing lookback, from the earliest point inside the lookback
// (or the last point before it, interpolated) to the latest point. null when undeterminable.
function rateOver(pts, nowMs, lookbackMs) {
  if (pts.length < 2) return null;
  const last = pts[pts.length - 1];
  const from = nowMs - lookbackMs;
  let i = pts.findIndex((p) => p.t >= from);
  if (i === -1) return null;
  let t0 = pts[i].t;
  let p0 = pts[i].p;
  if (i > 0 && pts[i].t > from) {
    const a = pts[i - 1];
    const b = pts[i];
    const w = (from - a.t) / (b.t - a.t);
    t0 = from;
    p0 = a.p + w * (b.p - a.p);
  }
  const dt = last.t - t0;
  if (dt < Math.min(lookbackMs / 3, 5 * MINUTE_MS)) return null;
  return Math.max(0, ((last.p - p0) / dt) * MINUTE_MS);
}

/**
 * Per-account burn rates (utilisation % per minute) for the 5H and 7D windows over the trailing
 * 15 minutes and 1 hour, plus the blended rate used for ETAs (0.6 * r15m + 0.4 * r1h, falling back
 * to whichever exists).
 */
export function quotaBurnRates(snapshots, { nowMs = Date.now(), lookbacksMs = { r15m: 15 * MINUTE_MS, r1h: HOUR_MS } } = {}) {
  const out = [];
  for (const [key, rows] of groupSnapshots(snapshots)) {
    const latest = [...rows].reverse().find((r) => r._t <= nowMs) || null;
    if (!latest) continue;
    const acct = { quota_key: key, account_label: String(latest.account_label || latest.account_id || key).slice(0, 160), updated_at_ms: latest._t, weight: num(latest.weight) || 1, status: String(latest.status || "ok"), windows: {} };
    for (const [w, win] of Object.entries(QUOTA_WINDOWS)) {
      const pts = periodPoints(rows, win, nowMs);
      if (!pts.length) continue;
      const cur = pts[pts.length - 1];
      let resetMs = cur.reset;
      const resetPassed = resetMs && resetMs <= nowMs;
      const r15 = rateOver(pts, nowMs, lookbacksMs.r15m);
      const r1h = rateOver(pts, nowMs, lookbacksMs.r1h);
      const blended = r15 !== null && r1h !== null ? 0.6 * r15 + 0.4 * r1h : r15 ?? r1h;
      acct.windows[w] = {
        pct: resetPassed ? 0 : cur.p,
        resets_at_ms: resetPassed ? 0 : resetMs,
        samples: pts.length,
        rate_15m: r15 === null ? null : round6(r15),
        rate_1h: r1h === null ? null : round6(r1h),
        rate: blended === null || resetPassed ? null : round6(blended),
      };
    }
    out.push(acct);
  }
  return out;
}

/**
 * Exhaustion ETAs for every account and for the pool, plus a load-balancing split.
 *
 *   account.windows[w].eta_ms     when that window would reach 100% at the blended burn rate
 *                                 (null = not burning / no data); `outcome`: "exhausts" | "resets_first"
 *                                 | "idle" | "exhausted" | "unknown"
 *   pool[w]                       simulated in 1-minute steps (or coarser for 7D): total burn is
 *                                 drawn from accounts with headroom and a window regains 100% at its
 *                                 reset, so `eta_ms` is when no account has headroom left
 *   balance                       recommended share of new load per account, proportional to the
 *                                 sustainable rate weight * min over windows of headroom / time-to-reset
 */
export function quotaEta(snapshots, opts = {}) {
  const nowMs = Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();
  const rates = quotaBurnRates(snapshots, { nowMs, lookbacksMs: opts.lookbacksMs });
  const accounts = [];
  for (const a of rates) {
    const unavailable = ["cooldown", "error", "unavailable"].includes(a.status);
    const acc = { ...a, callable: !unavailable, windows: {} };
    for (const [w, x] of Object.entries(a.windows)) {
      let outcome = "unknown";
      let eta = null;
      if (x.pct >= 100) {
        outcome = "exhausted";
        eta = nowMs;
      } else if (x.rate === null) outcome = "unknown";
      else if (x.rate <= 0) outcome = "idle";
      else {
        eta = Math.round(nowMs + ((100 - x.pct) / x.rate) * MINUTE_MS);
        outcome = x.resets_at_ms && x.resets_at_ms <= eta ? "resets_first" : "exhausts";
      }
      acc.windows[w] = { ...x, eta_ms: eta, eta_minutes: eta === null ? null : round6((eta - nowMs) / MINUTE_MS), outcome };
      if (x.pct >= 100) acc.callable = false;
    }
    accounts.push(acc);
  }
  const pool = {};
  for (const [w, win] of Object.entries(QUOTA_WINDOWS)) pool[w] = simulatePool(accounts, w, win, nowMs, opts);
  const balance = loadBalance(accounts, nowMs);
  return { now_ms: nowMs, accounts, pool, balance };
}

function simulatePool(accounts, w, win, nowMs, { horizonMs, stepMs } = {}) {
  const horizon = Number.isFinite(horizonMs) && horizonMs > 0 ? horizonMs : win.lengthMs;
  const step = Number.isFinite(stepMs) && stepMs > 0 ? stepMs : win.lengthMs <= 6 * HOUR_MS ? MINUTE_MS : 10 * MINUTE_MS;
  const members = accounts
    .filter((a) => a.windows[w])
    .map((a) => {
      const x = a.windows[w];
      return { weight: a.weight, head: a.callable ? (100 - x.pct) * a.weight : 0, reset: x.resets_at_ms || 0, rate: (x.rate || 0) * a.weight, callable: a.callable };
    });
  const burnPerMin = members.reduce((s, m) => s + m.rate, 0);
  const capacity = members.reduce((s, m) => s + m.head, 0);
  const res = { accounts: members.length, headroom_units: round6(capacity), burn_units_per_min: round6(burnPerMin), eta_ms: null, eta_minutes: null, outcome: "unknown" };
  if (!members.length) return res;
  if (burnPerMin <= 0) {
    res.outcome = capacity > 0 ? "idle" : "exhausted";
    if (capacity <= 0) [res.eta_ms, res.eta_minutes] = [nowMs, 0];
    return res;
  }
  const naive = capacity / burnPerMin;
  res.naive_eta_minutes = round6(naive);
  let t = nowMs;
  const end = nowMs + horizon;
  const stepMin = step / MINUTE_MS;
  while (t < end) {
    for (const m of members) {
      if (m.reset && m.reset <= t) {
        if (m.callable) m.head = 100 * m.weight;
        m.reset = m.reset + win.lengthMs;
      }
    }
    let need = burnPerMin * stepMin;
    const avail = members.reduce((s, m) => s + m.head, 0);
    if (avail <= need) {
      const frac = avail / need;
      const eta = Math.round(t + frac * step);
      return { ...res, eta_ms: eta, eta_minutes: round6((eta - nowMs) / MINUTE_MS), outcome: "exhausts" };
    }
    // draw proportionally to headroom (an ideal balancer drains accounts evenly)
    for (const m of members) {
      if (m.head <= 0) continue;
      const take = need * (m.head / avail);
      m.head -= take;
    }
    need = 0;
    t += step;
  }
  return { ...res, outcome: "survives_horizon", horizon_minutes: round6(horizon / MINUTE_MS) };
}

function loadBalance(accounts, nowMs) {
  const rows = [];
  for (const a of accounts) {
    let sustainable = Infinity;
    let binding = null;
    for (const [w, x] of Object.entries(a.windows)) {
      const minutesLeft = x.resets_at_ms > nowMs ? (x.resets_at_ms - nowMs) / MINUTE_MS : QUOTA_WINDOWS[w].lengthMs / MINUTE_MS;
      const s = (Math.max(0, 100 - x.pct) * a.weight) / Math.max(1, minutesLeft);
      if (s < sustainable) [sustainable, binding] = [s, w];
    }
    if (!Number.isFinite(sustainable) || !a.callable) sustainable = 0;
    let rate = 0;
    for (const x of Object.values(a.windows)) if (x.rate) rate = Math.max(rate, x.rate * a.weight);
    rows.push({ quota_key: a.quota_key, account_label: a.account_label, callable: a.callable, binding_window: binding, sustainable_units_per_min: round6(sustainable), current_units_per_min: round6(rate) });
  }
  const totS = rows.reduce((s, r) => s + r.sustainable_units_per_min, 0);
  const totR = rows.reduce((s, r) => s + r.current_units_per_min, 0);
  for (const r of rows) {
    r.recommended_share = round6(totS > 0 ? r.sustainable_units_per_min / totS : 0);
    r.current_share = round6(totR > 0 ? r.current_units_per_min / totR : 0);
    r.shift = round6(r.recommended_share - r.current_share);
  }
  rows.sort((a, b) => b.recommended_share - a.recommended_share || String(a.quota_key).localeCompare(String(b.quota_key)));
  return {
    accounts: rows,
    pool_sustainable_units_per_min: round6(totS),
    pool_current_units_per_min: round6(totR),
    // > 1: the fleet burns faster than it can sustain until the binding resets
    pressure: round6(totS > 0 ? totR / totS : totR > 0 ? Infinity : 0),
  };
}

/** Markdown summary for a forecastCost() + quotaEta() pair (either may be null). */
export function forecastToMarkdown(fc, eta) {
  const lines = ["# Cost forecast & quota outlook", ""];
  const usd = (v) => `$${Number(v || 0).toFixed(2)}`;
  if (fc && fc.ok) {
    const m = fc.model;
    lines.push(`Model ${m.kind} (α=${m.alpha}, β=${m.beta}, φ=${m.phi}, σ=${usd(m.sigma)}/day); weekday×${m.seasonal.weekday.toFixed(2)} weekend×${m.seasonal.weekend.toFixed(2)}; history ${fc.history.days} days.`, "");
    lines.push("| Horizon | Forecast | 80% interval | 95% interval |", "|---|---:|---|---|");
    for (const t of Object.values(fc.totals)) lines.push(`| ${t.days} d | ${usd(t.point)} | ${usd(t.lo80)} – ${usd(t.hi80)} | ${usd(t.lo95)} – ${usd(t.hi95)} |`);
  } else if (fc) lines.push(`Forecast unavailable: ${fc.reason}`);
  if (eta) {
    const fmt = (ms) => (ms ? new Date(ms).toISOString().replace("T", " ").slice(0, 16) + "Z" : "—");
    lines.push("", "| Account | 5H % | 5H ETA | 7D % | 7D ETA | Recommended share |", "|---|---:|---|---:|---|---:|");
    const share = new Map(eta.balance.accounts.map((r) => [r.quota_key, r.recommended_share]));
    for (const a of eta.accounts) {
      const f = a.windows.five_hour;
      const s = a.windows.seven_day;
      const cell = (x) => (!x ? "—" : x.outcome === "exhausts" ? fmt(x.eta_ms) : x.outcome);
      lines.push(`| ${String(a.account_label).replace(/\|/g, "\\|")} | ${f ? f.pct : "—"} | ${cell(f)} | ${s ? s.pct : "—"} | ${cell(s)} | ${((share.get(a.quota_key) || 0) * 100).toFixed(1)}% |`);
    }
    for (const [w, p] of Object.entries(eta.pool)) lines.push("", `Pool ${w}: ${p.outcome}${p.eta_ms ? ` at ${fmt(p.eta_ms)}` : ""} (headroom ${p.headroom_units} units, burn ${p.burn_units_per_min}/min)`);
  }
  return `${lines.join("\n")}\n`;
}
