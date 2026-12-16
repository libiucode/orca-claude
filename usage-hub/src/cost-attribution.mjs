// Session / turn reconstruction, cost-center attribution and cache warm-up efficiency analysis
// over sanitized usage events (zero dependencies, zero conversation text).
//
//   compileAttributionRules(rules)   declarative project/device/provider/model/account/client rules
//                                    (exact, list, prefix or regex) -> cost center, business line, tags
//   cacheEconomics(ev)               $ saved by cache reads vs uncached input, $ premium paid for writes
//   createSessionAccumulator(opts)   streaming sessionizer: idle-gap session split, short-gap turn split,
//                                    bounded memory (idle sessions are finalized against a watermark)
//   summarizeSessions(sessions)      P50/P90/P99 session cost, warm-up curve, cold vs warm, diagnostics
//   attributeCosts(events, opts)     batch convenience: sort + accumulate + summarize
//   attributionToMarkdown(report)    human-readable report
//
// Definitions
//   session  consecutive requests with the same (account, device, client, session id | project) whose
//            gap is <= idleMs (default 30 min). A resumed session id after a long pause is a new session.
//   turn     inside a session, a new turn starts when the gap to the previous request is > turnGapMs
//            (default 60 s): agent tool loops fire back-to-back, a human reply takes longer.
//   savings  cache_read_tokens * (input rate - cache read rate): what reads would have cost uncached.
//   premium  cache writes * (write rate - input rate): the surcharge for populating the cache.
import { getModelRate } from "./pricing.mjs";

const MINUTE_MS = 60_000;
const MATCH_FIELDS = ["project", "device", "provider", "model", "account", "client", "source"];
const MAX_PATTERN_LENGTH = 256;
const MAX_RULES = 1000;

// ---------------------------------------------------------------------------
// numeric helpers
// ---------------------------------------------------------------------------

const num = (v) => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : 0;
};

/** Neumaier-compensated accumulator: stable sums over millions of tiny dollar amounts. */
export class StableSum {
  constructor() {
    this.sum = 0;
    this.c = 0;
  }
  add(x) {
    const v = Number(x);
    if (!Number.isFinite(v)) return this;
    const t = this.sum + v;
    if (Math.abs(this.sum) >= Math.abs(v)) this.c += this.sum - t + v;
    else this.c += v - t + this.sum;
    this.sum = t;
    return this;
  }
  get value() {
    return this.sum + this.c;
  }
}

export function round6(n) {
  const v = Number(n);
  if (!Number.isFinite(v)) return 0;
  const r = Math.round(v * 1e6) / 1e6;
  return r === 0 ? 0 : r;
}

const ratio = (a, b) => (b > 0 ? a / b : 0);

/**
 * Percentile with linear interpolation between closest ranks (Hyndman & Fan type 7, the
 * spreadsheet/numpy default). `p` in [0, 100]. Non-finite values are ignored; empty -> null.
 */
export function percentile(values, p, { sorted = false } = {}) {
  const a = sorted ? values : values.filter((v) => Number.isFinite(v)).sort((x, y) => x - y);
  if (!a.length) return null;
  const q = Math.min(100, Math.max(0, Number(p) || 0)) / 100;
  const h = (a.length - 1) * q;
  const lo = Math.floor(h);
  const hi = Math.min(a.length - 1, lo + 1);
  return a[lo] + (h - lo) * (a[hi] - a[lo]);
}

/** Summary distribution: count, sum, mean, min, max and the requested percentiles. */
export function distribution(values, ps = [50, 90, 99]) {
  const a = values.filter((v) => Number.isFinite(v)).sort((x, y) => x - y);
  const sum = a.reduce((s, v) => s.add(v), new StableSum()).value;
  const out = { count: a.length, sum: round6(sum), mean: a.length ? round6(sum / a.length) : null, min: a.length ? round6(a[0]) : null, max: a.length ? round6(a[a.length - 1]) : null };
  for (const p of ps) {
    const v = percentile(a, p, { sorted: true });
    out[`p${p}`] = v === null ? null : round6(v);
  }
  return out;
}

// ---------------------------------------------------------------------------
// attribution rules
// ---------------------------------------------------------------------------

function clipStr(v, max) {
  const s = typeof v === "string" ? v : v === undefined || v === null ? "" : String(v);
  return s.length > max ? s.slice(0, max) : s;
}

function compileMatcher(field, spec, where) {
  if (spec instanceof RegExp) {
    if (spec.source.length > MAX_PATTERN_LENGTH) throw new Error(`${where}.${field}: regex longer than ${MAX_PATTERN_LENGTH}`);
    const re = new RegExp(spec.source, spec.flags.replace(/[gy]/g, ""));
    return (v) => re.test(v);
  }
  if (typeof spec === "string") return (v) => v === spec;
  if (Array.isArray(spec)) {
    if (!spec.every((x) => typeof x === "string")) throw new Error(`${where}.${field}: list entries must be strings`);
    const set = new Set(spec);
    return (v) => set.has(v);
  }
  if (spec && typeof spec === "object") {
    const keys = Object.keys(spec);
    if (keys.length !== 1 && !(keys.length === 2 && keys.includes("regex") && keys.includes("flags"))) {
      throw new Error(`${where}.${field}: use exactly one of { equals | in | prefix | suffix | contains | regex }`);
    }
    if ("equals" in spec) return compileMatcher(field, String(spec.equals), where);
    if ("in" in spec) return compileMatcher(field, spec.in, where);
    if ("prefix" in spec) {
      const p = String(spec.prefix);
      return (v) => v.startsWith(p);
    }
    if ("suffix" in spec) {
      const p = String(spec.suffix);
      return (v) => v.endsWith(p);
    }
    if ("contains" in spec) {
      const p = String(spec.contains);
      return (v) => v.includes(p);
    }
    if ("regex" in spec) {
      const src = String(spec.regex);
      const flags = String(spec.flags || "");
      if (src.length > MAX_PATTERN_LENGTH) throw new Error(`${where}.${field}: regex longer than ${MAX_PATTERN_LENGTH}`);
      if (!/^[imsu]*$/.test(flags)) throw new Error(`${where}.${field}: unsupported regex flags "${flags}"`);
      let re;
      try {
        re = new RegExp(src, flags);
      } catch (e) {
        throw new Error(`${where}.${field}: invalid regex: ${e.message}`);
      }
      return (v) => re.test(v);
    }
  }
  throw new Error(`${where}.${field}: unsupported matcher`);
}

// Candidate values per match field (a field matches if any candidate does).
function fieldValues(ev, field) {
  switch (field) {
    case "project":
      return [clipStr(ev.project, 120)];
    case "device":
      return [clipStr(ev.device_id, 120), clipStr(ev.device_name, 120)];
    case "provider":
      return [clipStr(ev.provider, 64)];
    case "model":
      return [clipStr(ev.canonical_model, 120), clipStr(ev.raw_model, 120)];
    case "account":
      return [clipStr(ev.account_id, 120)];
    case "client":
      return [clipStr(ev.client, 64)];
    case "source":
      return [clipStr(ev.source_type, 64)];
    default:
      return [""];
  }
}

function sanitizeTags(tags, where) {
  if (tags === undefined || tags === null) return Object.freeze({});
  if (typeof tags !== "object" || Array.isArray(tags)) throw new Error(`${where}.tags must be an object`);
  const out = {};
  for (const [k, v] of Object.entries(tags)) {
    if (!/^[A-Za-z_][\w.-]{0,63}$/.test(k)) throw new Error(`${where}.tags: invalid tag key "${k}"`);
    if (typeof v !== "string" && typeof v !== "number" && typeof v !== "boolean") throw new Error(`${where}.tags.${k} must be a scalar`);
    out[k] = clipStr(v, 120);
  }
  return Object.freeze(out);
}

/**
 * Compile declarative attribution rules. Rules are evaluated in order; the first whose every
 * `match` field matches wins. A rule with an empty / missing `match` is a catch-all.
 *
 *   { costCenter: "platform", businessLine: "infra", tags: { team: "sre" },
 *     match: { project: { prefix: "infra-" }, model: { regex: "^claude-opus", flags: "i" },
 *              provider: "anthropic", device: ["mac-mini", "ci-1"] } }
 *
 * Returns `{ resolve(ev) -> { cost_center, business_line, tags, rule } , rules }`.
 */
export function compileAttributionRules(rules = [], { defaultCostCenter = "unallocated", defaultBusinessLine = "", cacheSize = 4096 } = {}) {
  if (!Array.isArray(rules)) throw new TypeError("rules must be an array");
  if (rules.length > MAX_RULES) throw new Error(`at most ${MAX_RULES} rules`);
  const compiled = rules.map((r, i) => {
    const where = `rules[${i}]`;
    if (!r || typeof r !== "object") throw new Error(`${where} must be an object`);
    const cc = clipStr(r.costCenter, 80).trim();
    if (!cc) throw new Error(`${where}.costCenter is required`);
    const match = r.match ?? {};
    if (typeof match !== "object" || Array.isArray(match)) throw new Error(`${where}.match must be an object`);
    const tests = [];
    for (const [field, spec] of Object.entries(match)) {
      if (!MATCH_FIELDS.includes(field)) throw new Error(`${where}.match: unknown field "${field}" (allowed: ${MATCH_FIELDS.join(", ")})`);
      tests.push([field, compileMatcher(field, spec, `${where}.match`)]);
    }
    return Object.freeze({
      index: i,
      id: clipStr(r.id ?? `rule-${i}`, 64),
      cost_center: cc,
      business_line: clipStr(r.businessLine ?? defaultBusinessLine, 80),
      tags: sanitizeTags(r.tags, where),
      tests,
    });
  });
  const fallback = Object.freeze({ cost_center: clipStr(defaultCostCenter, 80) || "unallocated", business_line: clipStr(defaultBusinessLine, 80), tags: Object.freeze({}), rule: null });
  const memo = new Map();
  const resolve = (ev) => {
    const e = ev && typeof ev === "object" ? ev : {};
    const key = `${e.project}\u0000${e.device_id}\u0000${e.device_name}\u0000${e.provider}\u0000${e.canonical_model}\u0000${e.raw_model}\u0000${e.account_id}\u0000${e.client}\u0000${e.source_type}`;
    const hit = memo.get(key);
    if (hit) return hit;
    let res = fallback;
    for (const r of compiled) {
      if (r.tests.every(([field, t]) => fieldValues(e, field).some((v) => t(v)))) {
        res = Object.freeze({ cost_center: r.cost_center, business_line: r.business_line, tags: r.tags, rule: r.id });
        break;
      }
    }
    if (memo.size >= cacheSize) memo.clear();
    memo.set(key, res);
    return res;
  };
  return { resolve, rules: compiled.map(({ tests, ...r }) => ({ ...r, fields: tests.map(([f]) => f) })) };
}

// ---------------------------------------------------------------------------
// cache economics
// ---------------------------------------------------------------------------

/**
 * Cache economics of one event at list price (long-context tier aware):
 *   savings_usd       cache reads priced as uncached input minus their actual cache-read price
 *   write_premium_usd cache writes minus the same tokens priced as uncached input
 *   net_usd           savings - premium
 *   uncached_cost_usd what the request would have cost with no prompt caching at all
 */
export function cacheEconomics(ev) {
  const e = ev && typeof ev === "object" ? ev : {};
  const inp = num(e.input_tokens);
  const cr = num(e.cache_read_tokens);
  const cw5 = num(e.cache_create_5m_tokens);
  const cw1 = num(e.cache_create_1h_tokens);
  const out = num(e.output_tokens);
  const rate = getModelRate(String(e.raw_model || e.canonical_model || "unknown"), String(e.provider || ""));
  const prompt = inp + cr + cw5 + cw1;
  const r = rate.longContext && prompt > rate.longContext.threshold ? rate.longContext : rate;
  const savings = (cr * (r.input - r.cacheRead)) / 1e6;
  const premium = (cw5 * (r.cacheWrite5m - r.input) + cw1 * (r.cacheWrite1h - r.input)) / 1e6;
  const uncached = (prompt * r.input + out * r.output) / 1e6;
  return { savings_usd: savings, write_premium_usd: premium, net_usd: savings - premium, uncached_cost_usd: uncached, prompt_tokens: prompt };
}

// ---------------------------------------------------------------------------
// streaming sessionizer
// ---------------------------------------------------------------------------

export const ATTRIBUTION_DEFAULTS = Object.freeze({
  idleMs: 30 * MINUTE_MS,
  turnGapMs: 60_000,
  curveMaxTurns: 20,
  cacheTtlMs: 5 * MINUTE_MS,
  // diagnostics
  rewriteMinTokens: 2_000, // a "rewrite" writes >= this many cache tokens...
  rewriteMaxHitRatio: 0.3, // ...while reading < 30% of the prompt from cache (on a warm request)
  thrashMinRewrites: 3,
  thrashMinShare: 0.3,
  oscillationMinChange: 0.3, // prompt size change >= 30% counts as a swing
  oscillationMinReversals: 4,
  oscillationMinShare: 0.25,
  sweepEvery: 4096, // finalize idle sessions every N events (bounded memory)
  keepTurns: false, // keep per-turn detail on session summaries
  maxTurnsDetail: 200,
});

function sessionKeyOf(ev) {
  const sid = ev.session_id ? `s:${ev.session_id}` : `p:${ev.project || "(workspace)"}`;
  return `${ev.account_id || ""}\u0000${ev.device_id || ""}\u0000${ev.client || ""}\u0000${sid}`;
}

function newTurn(index, ts) {
  return { turn: index, start_ts: ts, end_ts: ts, requests: 0, cost: 0, prompt: 0, output: 0, cache_read: 0, cache_write: 0, savings: 0, premium: 0 };
}

/**
 * Streaming session accumulator. Feed events (ideally in timestamp order; late events within a
 * session are folded in and counted as `out_of_order`). Sessions idle for longer than
 * `idleMs + latenessMs` relative to the newest timestamp seen are finalized and handed to
 * `onSession` (or kept for `finish()`), so memory is bounded by the number of concurrently active
 * sessions, not by the stream length.
 */
export function createSessionAccumulator(opts = {}) {
  const o = { ...ATTRIBUTION_DEFAULTS, ...opts };
  for (const k of ["idleMs", "turnGapMs", "cacheTtlMs"]) {
    if (!(Number.isFinite(o[k]) && o[k] > 0)) throw new RangeError(`${k} must be a positive number`);
  }
  if (!(Number.isInteger(o.curveMaxTurns) && o.curveMaxTurns >= 1)) throw new RangeError("curveMaxTurns must be a positive integer");
  const latenessMs = Number.isFinite(opts.latenessMs) && opts.latenessMs >= 0 ? opts.latenessMs : o.idleMs;
  const attribution = opts.attribution && typeof opts.attribution.resolve === "function" ? opts.attribution : compileAttributionRules(opts.rules || [], opts);
  const onSession = typeof opts.onSession === "function" ? opts.onSession : null;
  const open = new Map();
  const done = [];
  const centers = new Map();
  const stats = { events: 0, skipped: 0, sessions: 0, out_of_order: 0, max_open_sessions: 0 };
  let watermark = -Infinity;
  let sinceSweep = 0;
  let seq = 0;

  const centerOf = (attr) => {
    let c = centers.get(attr.cost_center);
    if (!c) {
      c = { cost_center: attr.cost_center, business_lines: new Map(), tags: new Map(), events: 0, sessions: 0, cost: new StableSum(), tokens: 0, savings: new StableSum(), premium: new StableSum() };
      centers.set(attr.cost_center, c);
    }
    return c;
  };

  const finalize = (s) => {
    open.delete(s.key);
    const summary = finalizeSession(s, o);
    stats.sessions++;
    const c = centers.get(summary.cost_center);
    if (c) c.sessions++;
    if (onSession) onSession(summary);
    else done.push(summary);
  };

  const sweep = () => {
    const cutoff = watermark - o.idleMs - latenessMs;
    for (const s of open.values()) if (s.last_ts < cutoff) finalize(s);
  };

  // `resolved` (optional): attribution.resolve(ev) already computed by the caller
  const add = (ev, resolved) => {
    if (!ev || typeof ev !== "object" || !Number.isFinite(Number(ev.ts))) {
      stats.skipped++;
      return;
    }
    const ts = Number(ev.ts);
    stats.events++;
    if (ts > watermark) watermark = ts;
    const key = sessionKeyOf(ev);
    let s = open.get(key);
    if (s && ts - s.last_ts > o.idleMs) {
      finalize(s);
      s = null;
    }
    const attr = resolved || attribution.resolve(ev);
    if (!s) {
      s = {
        key,
        seq: seq++,
        session_id: clipStr(ev.session_id, 80),
        account_id: clipStr(ev.account_id, 120),
        device_id: clipStr(ev.device_id, 80),
        client: clipStr(ev.client, 32),
        project: clipStr(ev.project, 80),
        start_ts: ts,
        last_ts: ts,
        requests: 0,
        out_of_order: 0,
        models: new Map(),
        centers: new Map(),
        attrs: new Map(),
        turns: [],
        cur: null,
        cost: new StableSum(),
        uncached: new StableSum(),
        prev_prompt: -1,
        prev_dir: 0,
        reversals: 0,
        swings: 0,
        rewrites: 0,
        warm_requests: 0,
        ttl_gaps: 0,
        ttl_rewrite_premium: 0,
      };
      open.set(key, s);
      if (open.size > stats.max_open_sessions) stats.max_open_sessions = open.size;
    }
    const gap = ts - s.last_ts;
    if (gap < 0) {
      s.out_of_order++;
      stats.out_of_order++;
    }
    const cost = num(ev.cost_usd);
    const mk = `${ev.raw_model || ev.canonical_model || "unknown"}\u0000${ev.provider || ""}`;
    const econ = cacheEconomics(ev); // getModelRate() is memoized per (model, provider)
    const cr = num(ev.cache_read_tokens);
    const cw = num(ev.cache_create_5m_tokens) + num(ev.cache_create_1h_tokens);
    const prompt = econ.prompt_tokens;

    // turn split
    if (!s.cur || gap > o.turnGapMs) {
      s.cur = newTurn(s.turns.length + 1, ts);
      s.turns.push(s.cur);
    }
    const t = s.cur;
    t.requests++;
    t.cost += cost;
    t.prompt += prompt;
    t.output += num(ev.output_tokens);
    t.cache_read += cr;
    t.cache_write += cw;
    t.savings += econ.savings_usd;
    t.premium += econ.write_premium_usd;
    if (ts > t.end_ts) t.end_ts = ts;

    // diagnostics
    if (s.requests > 0) {
      s.warm_requests++;
      if (cw >= o.rewriteMinTokens && ratio(cr, prompt) < o.rewriteMaxHitRatio) {
        s.rewrites++;
        if (gap > o.cacheTtlMs) {
          s.ttl_gaps++;
          s.ttl_rewrite_premium += econ.write_premium_usd;
        }
      }
      if (s.prev_prompt > 0 && prompt > 0) {
        const change = (prompt - s.prev_prompt) / s.prev_prompt;
        if (Math.abs(change) >= o.oscillationMinChange) {
          const dir = change > 0 ? 1 : -1;
          s.swings++;
          if (s.prev_dir !== 0 && dir !== s.prev_dir) s.reversals++;
          s.prev_dir = dir;
        }
      }
    }
    if (prompt > 0) s.prev_prompt = prompt;

    s.requests++;
    if (ts > s.last_ts) s.last_ts = ts;
    s.cost.add(cost);
    s.uncached.add(econ.uncached_cost_usd);
    s.models.set(mk, (s.models.get(mk) || 0) + cost);
    s.centers.set(attr.cost_center, (s.centers.get(attr.cost_center) || 0) + cost);
    s.attrs.set(attr.cost_center, attr);

    const c = centerOf(attr);
    c.events++;
    c.cost.add(cost);
    c.tokens += num(ev.total_tokens) || prompt + num(ev.output_tokens);
    c.savings.add(econ.savings_usd);
    c.premium.add(econ.write_premium_usd);
    if (attr.business_line) c.business_lines.set(attr.business_line, (c.business_lines.get(attr.business_line) || 0) + cost);
    for (const tk of tagKeysOf(attr)) c.tags.set(tk, (c.tags.get(tk) || 0) + cost);

    if (++sinceSweep >= o.sweepEvery) {
      sinceSweep = 0;
      sweep();
    }
  };

  const finish = () => {
    for (const s of [...open.values()]) finalize(s);
    const sessions = done.sort((a, b) => a.start_ts - b.start_ts || a.seq - b.seq);
    const costCenters = [...centers.values()]
      .map((c) => ({
        cost_center: c.cost_center,
        events: c.events,
        sessions: c.sessions,
        cost_usd: round6(c.cost.value),
        tokens: c.tokens,
        cache_savings_usd: round6(c.savings.value),
        cache_write_premium_usd: round6(c.premium.value),
        business_lines: Object.fromEntries([...c.business_lines].map(([k, v]) => [k, round6(v)])),
        tags: Object.fromEntries([...c.tags].map(([k, v]) => [k, round6(v)])),
      }))
      .sort((a, b) => b.cost_usd - a.cost_usd || a.cost_center.localeCompare(b.cost_center));
    return { sessions, cost_centers: costCenters, stats: { ...stats, open_sessions: open.size } };
  };

  return { add, finish, sweep, stats, get openSessions() { return open.size; }, options: Object.freeze({ ...o, latenessMs }) };
}

// "key=value" labels per resolved attribution (resolve() returns shared frozen objects).
const tagKeyCache = new WeakMap();
function tagKeysOf(attr) {
  let keys = tagKeyCache.get(attr);
  if (!keys) {
    keys = Object.entries(attr.tags || {}).map(([k, v]) => `${k}=${v}`);
    tagKeyCache.set(attr, keys);
  }
  return keys;
}

function finalizeSession(s, o) {
  const cost = s.cost.value;
  let topCenter = null;
  let topCost = -1;
  for (const [cc, v] of s.centers) if (v > topCost) [topCenter, topCost] = [cc, v];
  const attr = s.attrs.get(topCenter);
  let topModel = "unknown";
  let topModelCost = -1;
  for (const [mk, v] of s.models) if (v > topModelCost) [topModel, topModelCost] = [mk.split("\u0000")[0], v];
  let prompt = 0;
  let cr = 0;
  let cw = 0;
  let savings = 0;
  let premium = 0;
  let cum = 0;
  let payback = null;
  const curve = [];
  for (const t of s.turns) {
    prompt += t.prompt;
    cr += t.cache_read;
    cw += t.cache_write;
    savings += t.savings;
    premium += t.premium;
    cum += t.savings - t.premium;
    if (payback === null && t.turn > 1 && cum >= 0 && savings > 0) payback = t.turn;
    if (t.turn <= o.curveMaxTurns) curve.push(t);
    else {
      const last = curve[curve.length - 1];
      if (last.turn !== o.curveMaxTurns + 1 || !last.overflow) {
        curve.push({ ...newTurn(o.curveMaxTurns + 1, t.start_ts), overflow: true });
      }
      const b = curve[curve.length - 1];
      for (const f of ["requests", "cost", "prompt", "output", "cache_read", "cache_write", "savings", "premium"]) b[f] += t[f];
    }
  }
  const flags = [];
  const thrashShare = ratio(s.rewrites, s.warm_requests);
  if (s.rewrites >= o.thrashMinRewrites && thrashShare >= o.thrashMinShare) flags.push("cache_thrash");
  const oscShare = ratio(s.reversals, s.warm_requests);
  if (s.reversals >= o.oscillationMinReversals && oscShare >= o.oscillationMinShare) flags.push("context_oscillation");
  if (s.ttl_gaps >= 2) flags.push("cache_ttl_expiry");
  if (s.turns.length === 1 && premium > 0 && savings < premium) flags.push("unpaid_cache_warmup");
  const summary = {
    session_key_hash: hashKey(s.key),
    seq: s.seq,
    session_id: s.session_id,
    account_id: s.account_id,
    device_id: s.device_id,
    client: s.client,
    project: s.project,
    primary_model: topModel,
    models: s.models.size,
    cost_center: topCenter || "unallocated",
    business_line: attr ? attr.business_line : "",
    tags: attr ? attr.tags : {},
    start_ts: s.start_ts,
    end_ts: s.last_ts,
    duration_ms: s.last_ts - s.start_ts,
    requests: s.requests,
    turns: s.turns.length,
    out_of_order: s.out_of_order,
    cost_usd: round6(cost),
    uncached_cost_usd: round6(s.uncached.value),
    prompt_tokens: prompt,
    cache_read_tokens: cr,
    cache_write_tokens: cw,
    cache_hit_ratio: round6(ratio(cr, prompt)),
    cache_savings_usd: round6(savings),
    cache_write_premium_usd: round6(premium),
    cache_net_savings_usd: round6(savings - premium),
    payback_turn: payback,
    diagnostics: {
      warm_requests: s.warm_requests,
      rewrites: s.rewrites,
      rewrite_share: round6(thrashShare),
      prompt_swings: s.swings,
      prompt_reversals: s.reversals,
      reversal_share: round6(oscShare),
      ttl_gaps: s.ttl_gaps,
      ttl_rewrite_premium_usd: round6(s.ttl_rewrite_premium),
      flags,
    },
    _curve: curve.map((t) => ({ turn: t.turn, requests: t.requests, cost: t.cost, prompt: t.prompt, cache_read: t.cache_read, cache_write: t.cache_write, savings: t.savings, premium: t.premium, overflow: Boolean(t.overflow) })),
  };
  if (o.keepTurns) {
    summary.turn_detail = s.turns.slice(0, o.maxTurnsDetail).map((t) => ({
      turn: t.turn,
      start_ts: t.start_ts,
      end_ts: t.end_ts,
      requests: t.requests,
      cost_usd: round6(t.cost),
      prompt_tokens: t.prompt,
      cache_read_tokens: t.cache_read,
      cache_write_tokens: t.cache_write,
      cache_hit_ratio: round6(ratio(t.cache_read, t.prompt)),
      cache_savings_usd: round6(t.savings),
      cache_write_premium_usd: round6(t.premium),
    }));
  }
  return summary;
}

// FNV-1a 32-bit: stable, short, non-reversible-enough label for session keys in reports.
function hashKey(s) {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, "0");
}

// ---------------------------------------------------------------------------
// summary
// ---------------------------------------------------------------------------

/**
 * Aggregate finalized sessions: cost percentiles (overall and per cost center), the cache warm-up
 * curve by turn index, cold-start vs warm comparison, payback distribution and diagnostics.
 */
export function summarizeSessions(sessions, { curveMaxTurns = ATTRIBUTION_DEFAULTS.curveMaxTurns, topN = 20, percentiles = [50, 90, 99] } = {}) {
  const list = (sessions || []).filter((s) => s && typeof s === "object");
  const costs = list.map((s) => s.cost_usd);
  const byCenter = new Map();
  for (const s of list) {
    const a = byCenter.get(s.cost_center) || [];
    a.push(s.cost_usd);
    byCenter.set(s.cost_center, a);
  }
  const curveAcc = new Map();
  for (const s of list) {
    for (const t of s._curve || []) {
      const k = t.turn;
      const c = curveAcc.get(k) || { turn: k, overflow: false, sessions: 0, requests: 0, cost: new StableSum(), prompt: 0, cache_read: 0, cache_write: 0, savings: new StableSum(), premium: new StableSum() };
      c.sessions++;
      c.overflow = c.overflow || t.overflow;
      c.requests += t.requests;
      c.cost.add(t.cost);
      c.prompt += t.prompt;
      c.cache_read += t.cache_read;
      c.cache_write += t.cache_write;
      c.savings.add(t.savings);
      c.premium.add(t.premium);
      curveAcc.set(k, c);
    }
  }
  const curve = [...curveAcc.values()]
    .sort((a, b) => a.turn - b.turn)
    .map((c) => ({
      turn: c.overflow ? `${curveMaxTurns + 1}+` : c.turn,
      sessions: c.sessions,
      requests: c.requests,
      avg_cost_usd: round6(ratio(c.cost.value, c.sessions)),
      cache_hit_ratio: round6(ratio(c.cache_read, c.prompt)),
      avg_cache_savings_usd: round6(ratio(c.savings.value, c.sessions)),
      avg_cache_write_premium_usd: round6(ratio(c.premium.value, c.sessions)),
      net_savings_usd: round6(c.savings.value - c.premium.value),
    }));
  const cold = { turns: 0, cost: new StableSum(), prompt: 0, cache_read: 0, cache_write: 0, savings: new StableSum(), premium: new StableSum() };
  const warm = { turns: 0, cost: new StableSum(), prompt: 0, cache_read: 0, cache_write: 0, savings: new StableSum(), premium: new StableSum() };
  for (const c of curveAcc.values()) {
    const tgt = c.turn === 1 ? cold : warm;
    tgt.turns += c.sessions;
    tgt.cost.add(c.cost.value);
    tgt.prompt += c.prompt;
    tgt.cache_read += c.cache_read;
    tgt.cache_write += c.cache_write;
    tgt.savings.add(c.savings.value);
    tgt.premium.add(c.premium.value);
  }
  const side = (x) => ({
    turns: x.turns,
    cost_usd: round6(x.cost.value),
    avg_cost_per_turn_usd: round6(ratio(x.cost.value, x.turns)),
    cache_hit_ratio: round6(ratio(x.cache_read, x.prompt)),
    cache_write_tokens: x.cache_write,
    cache_savings_usd: round6(x.savings.value),
    cache_write_premium_usd: round6(x.premium.value),
    net_savings_usd: round6(x.savings.value - x.premium.value),
  });
  const multi = list.filter((s) => s.turns > 1);
  const paybacks = multi.map((s) => s.payback_turn).filter((v) => v !== null);
  const flagged = list.filter((s) => s.diagnostics && s.diagnostics.flags.length);
  const flagCounts = {};
  for (const s of flagged) for (const f of s.diagnostics.flags) flagCounts[f] = (flagCounts[f] || 0) + 1;
  const wasted = (s) => {
    const f = s.diagnostics.flags;
    if (f.includes("cache_thrash")) return s.cache_write_premium_usd;
    let w = s.diagnostics.ttl_rewrite_premium_usd;
    if (f.includes("unpaid_cache_warmup")) w += Math.max(0, s.cache_write_premium_usd - s.cache_savings_usd);
    return w;
  };
  const totalCost = list.reduce((acc, s) => acc.add(s.cost_usd), new StableSum()).value;
  const totalUncached = list.reduce((acc, s) => acc.add(s.uncached_cost_usd), new StableSum()).value;
  return {
    sessions: list.length,
    total_cost_usd: round6(totalCost),
    uncached_cost_usd: round6(totalUncached),
    caching_saved_usd: round6(totalUncached - totalCost),
    session_cost: distribution(costs, percentiles),
    session_cost_by_center: Object.fromEntries([...byCenter].sort((a, b) => a[0].localeCompare(b[0])).map(([k, v]) => [k, distribution(v, percentiles)])),
    session_turns: distribution(list.map((s) => s.turns), percentiles),
    session_duration_min: distribution(list.map((s) => s.duration_ms / MINUTE_MS), percentiles),
    warmup_curve: curve,
    cold_vs_warm: {
      cold_start: side(cold),
      warm: side(warm),
      warm_cost_reduction: round6(cold.turns && warm.turns ? 1 - ratio(ratio(warm.cost.value, warm.turns), ratio(cold.cost.value, cold.turns)) : 0),
    },
    payback: {
      multi_turn_sessions: multi.length,
      paid_back: paybacks.length,
      never_paid_back: multi.length - paybacks.length,
      payback_turn: distribution(paybacks, [50, 90]),
      single_turn_sessions: list.length - multi.length,
    },
    diagnostics: {
      flagged_sessions: flagged.length,
      flags: flagCounts,
      top: flagged
        .sort((a, b) => wasted(b) - wasted(a) || b.cost_usd - a.cost_usd)
        .slice(0, topN)
        .map((s) => ({
          session_key_hash: s.session_key_hash,
          session_id: s.session_id,
          account_id: s.account_id,
          project: s.project,
          primary_model: s.primary_model,
          cost_usd: s.cost_usd,
          flags: s.diagnostics.flags,
          rewrites: s.diagnostics.rewrites,
          prompt_reversals: s.diagnostics.prompt_reversals,
          ttl_gaps: s.diagnostics.ttl_gaps,
          wasted_premium_usd: round6(wasted(s)),
          advice: adviceFor(s.diagnostics.flags),
        })),
    },
  };
}

function adviceFor(flags) {
  const a = [];
  if (flags.includes("cache_ttl_expiry")) a.push("pauses exceed the 5-minute cache TTL: use 1h cache writes or keep-alive for long-thinking sessions");
  if (flags.includes("cache_thrash")) a.push("cache prefix keeps changing: move volatile content (timestamps, tool output) after the cached prefix");
  if (flags.includes("context_oscillation")) a.push("context size swings repeatedly: check compaction / context reset loops");
  if (flags.includes("unpaid_cache_warmup")) a.push("single-turn session paid cache-write premium without reuse: skip cache_control for one-shot calls");
  return a;
}

/** Strip internal fields from a session summary (for export). */
export function publicSession(s) {
  const { _curve, seq, ...rest } = s;
  return rest;
}

/**
 * Batch convenience: sort events by timestamp, sessionize, attribute and summarize.
 * Returns `{ cost_centers, summary, sessions (public), stats, options }`.
 */
export function attributeCosts(events, opts = {}) {
  const list = [];
  let skipped = 0;
  for (const ev of events || []) {
    if (ev && typeof ev === "object" && Number.isFinite(Number(ev.ts))) list.push(ev);
    else skipped++;
  }
  list.sort((a, b) => Number(a.ts) - Number(b.ts));
  const acc = createSessionAccumulator(opts);
  for (const ev of list) acc.add(ev);
  const { sessions, cost_centers, stats } = acc.finish();
  stats.skipped += skipped;
  return {
    cost_centers,
    summary: summarizeSessions(sessions, { curveMaxTurns: acc.options.curveMaxTurns, topN: opts.topN, percentiles: opts.percentiles }),
    sessions: sessions.map(publicSession),
    stats,
    options: { idleMs: acc.options.idleMs, turnGapMs: acc.options.turnGapMs, curveMaxTurns: acc.options.curveMaxTurns },
  };
}

const mdCell = (v) => String(v ?? "").replace(/\|/g, "\\|").replace(/[\r\n]+/g, " ");
const usd = (v) => (v === null || v === undefined ? "—" : `$${Number(v).toFixed(4)}`);
const pct = (v) => `${(Number(v || 0) * 100).toFixed(1)}%`;

/** Markdown rendering of an attributeCosts() report. */
export function attributionToMarkdown(report) {
  const r = report || {};
  const s = r.summary || {};
  const lines = ["# Cost attribution & cache efficiency", ""];
  lines.push(`Sessions: ${s.sessions ?? 0} · total ${usd(s.total_cost_usd)} · without caching ${usd(s.uncached_cost_usd)} · caching saved ${usd(s.caching_saved_usd)}`, "");
  lines.push("## Cost centers", "", "| Cost center | Events | Sessions | Cost | Cache savings | Write premium |", "|---|---:|---:|---:|---:|---:|");
  for (const c of r.cost_centers || []) lines.push(`| ${mdCell(c.cost_center)} | ${c.events} | ${c.sessions} | ${usd(c.cost_usd)} | ${usd(c.cache_savings_usd)} | ${usd(c.cache_write_premium_usd)} |`);
  const d = s.session_cost || {};
  lines.push("", "## Session cost", "", "| Scope | Sessions | P50 | P90 | P99 | Max |", "|---|---:|---:|---:|---:|---:|");
  lines.push(`| all | ${d.count ?? 0} | ${usd(d.p50)} | ${usd(d.p90)} | ${usd(d.p99)} | ${usd(d.max)} |`);
  for (const [k, v] of Object.entries(s.session_cost_by_center || {})) lines.push(`| ${mdCell(k)} | ${v.count} | ${usd(v.p50)} | ${usd(v.p90)} | ${usd(v.p99)} | ${usd(v.max)} |`);
  lines.push("", "## Cache warm-up curve", "", "| Turn | Sessions | Avg cost | Hit ratio | Avg savings | Avg write premium |", "|---|---:|---:|---:|---:|---:|");
  for (const t of s.warmup_curve || []) lines.push(`| ${t.turn} | ${t.sessions} | ${usd(t.avg_cost_usd)} | ${pct(t.cache_hit_ratio)} | ${usd(t.avg_cache_savings_usd)} | ${usd(t.avg_cache_write_premium_usd)} |`);
  const cw = s.cold_vs_warm;
  if (cw) {
    lines.push("", `Cold start (turn 1): ${usd(cw.cold_start.avg_cost_per_turn_usd)}/turn at ${pct(cw.cold_start.cache_hit_ratio)} hit · warm (turn 2+): ${usd(cw.warm.avg_cost_per_turn_usd)}/turn at ${pct(cw.warm.cache_hit_ratio)} hit · warm turns are ${pct(cw.warm_cost_reduction)} cheaper.`);
  }
  const dg = s.diagnostics;
  if (dg && dg.top.length) {
    lines.push("", "## Cache thrash / context oscillation", "", "| Session | Project | Model | Cost | Flags | Wasted premium | Advice |", "|---|---|---|---:|---|---:|---|");
    for (const x of dg.top) lines.push(`| ${mdCell(x.session_id || x.session_key_hash)} | ${mdCell(x.project)} | ${mdCell(x.primary_model)} | ${usd(x.cost_usd)} | ${mdCell(x.flags.join(", "))} | ${usd(x.wasted_premium_usd)} | ${mdCell(x.advice.join("; "))} |`);
  }
  return `${lines.join("\n")}\n`;
}
