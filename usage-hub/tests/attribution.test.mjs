import assert from "node:assert/strict";
import test from "node:test";
import {
  ATTRIBUTION_DEFAULTS,
  StableSum,
  attributeCosts,
  attributionToMarkdown,
  cacheEconomics,
  compileAttributionRules,
  createSessionAccumulator,
  distribution,
  percentile,
  publicSession,
  round6,
  summarizeSessions,
} from "../src/cost-attribution.mjs";
import { calculateCostUsd } from "../src/pricing.mjs";

const T0 = Date.parse("2026-12-01T01:00:00Z");
const MIN = 60_000;

function ev(minutes, o = {}) {
  const e = {
    ts: T0 + minutes * MIN,
    account_id: "acct-a",
    device_id: "dev-1",
    device_name: "mac-mini",
    client: "claude-code",
    source_type: "claude_code_jsonl",
    project: "infra-api",
    session_id: "s1",
    raw_model: "claude-sonnet-4-5",
    canonical_model: "claude-sonnet-4-5",
    provider: "anthropic",
    input_tokens: 100,
    output_tokens: 500,
    cache_read_tokens: 0,
    cache_create_5m_tokens: 0,
    cache_create_1h_tokens: 0,
    ...o,
  };
  e.total_tokens = e.input_tokens + e.output_tokens + e.cache_read_tokens + e.cache_create_5m_tokens + e.cache_create_1h_tokens;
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
  return e;
}

// A typical agent session: cold write, then warm reads in later turns.
function warmSession(startMin = 0, o = {}) {
  return [
    ev(startMin, { cache_create_5m_tokens: 20_000, ...o }),
    ev(startMin + 0.2, { cache_read_tokens: 20_000, cache_create_5m_tokens: 1_000, ...o }),
    ev(startMin + 2, { cache_read_tokens: 21_000, cache_create_5m_tokens: 500, ...o }),
    ev(startMin + 4, { cache_read_tokens: 21_500, ...o }),
  ];
}

const noNaN = (obj) => assert.ok(!/NaN|Infinity/.test(JSON.stringify(obj)), "report contains NaN/Infinity");

// ---------------------------------------------------------------------------
// statistics
// ---------------------------------------------------------------------------

test("percentile: empty -> null", () => {
  assert.equal(percentile([], 50), null);
  assert.equal(percentile([NaN, Infinity], 50), null);
});

test("percentile: single value is every percentile", () => {
  for (const p of [0, 1, 50, 99, 100]) assert.equal(percentile([7], p), 7);
});

test("percentile: linear interpolation (type 7)", () => {
  assert.equal(percentile([1, 2, 3, 4], 50), 2.5);
  assert.ok(Math.abs(percentile([1, 2, 3, 4], 90) - 3.7) < 1e-12);
  assert.equal(percentile([4, 1, 3, 2], 0), 1);
  assert.equal(percentile([4, 1, 3, 2], 100), 4);
});

test("percentile: p is clamped and NaN p means 0", () => {
  assert.equal(percentile([1, 2, 3], -10), 1);
  assert.equal(percentile([1, 2, 3], 1000), 3);
  assert.equal(percentile([1, 2, 3], NaN), 1);
});

test("percentile: ignores non-finite values", () => {
  assert.equal(percentile([1, NaN, 3, Infinity, -Infinity], 50), 2);
});

test("distribution: count / sum / mean / min / max / percentiles", () => {
  const d = distribution([3, 1, 2, 4, 10]);
  assert.equal(d.count, 5);
  assert.equal(d.sum, 20);
  assert.equal(d.mean, 4);
  assert.equal(d.min, 1);
  assert.equal(d.max, 10);
  assert.equal(d.p50, 3);
  assert.ok(d.p90 > 4 && d.p90 <= 10);
  assert.ok(d.p99 >= d.p90);
});

test("distribution: empty sample has nulls and zero count", () => {
  const d = distribution([]);
  assert.deepEqual(d, { count: 0, sum: 0, mean: null, min: null, max: null, p50: null, p90: null, p99: null });
});

test("StableSum: compensated sum of 1e6 x 0.1 is exact to 1e-9", () => {
  const s = new StableSum();
  let naive = 0;
  for (let i = 0; i < 1_000_000; i++) {
    s.add(0.1);
    naive += 0.1;
  }
  assert.ok(Math.abs(s.value - 100000) < 1e-9);
  assert.ok(Math.abs(naive - 100000) > Math.abs(s.value - 100000));
});

test("StableSum: big + tiny + -big keeps the tiny part", () => {
  const s = new StableSum().add(1e16).add(1).add(-1e16);
  assert.equal(s.value, 1);
});

test("StableSum: ignores NaN / Infinity / non-numeric", () => {
  const s = new StableSum().add(1).add(NaN).add(Infinity).add("x").add(2);
  assert.equal(s.value, 3);
});

test("round6: NaN -> 0, -0 -> 0, rounds to 6 places", () => {
  assert.equal(round6(NaN), 0);
  assert.ok(Object.is(round6(-0.0000001), 0));
  assert.equal(round6(1.23456789), 1.234568);
});

// ---------------------------------------------------------------------------
// attribution rules
// ---------------------------------------------------------------------------

test("rules: exact string match", () => {
  const { resolve } = compileAttributionRules([{ costCenter: "cc", match: { provider: "anthropic" } }]);
  assert.equal(resolve(ev(0)).cost_center, "cc");
  assert.equal(resolve(ev(0, { provider: "openai" })).cost_center, "unallocated");
});

test("rules: prefix / suffix / contains", () => {
  const { resolve } = compileAttributionRules([
    { costCenter: "pre", match: { project: { prefix: "infra-" } } },
    { costCenter: "suf", match: { project: { suffix: "-web" } } },
    { costCenter: "con", match: { project: { contains: "data" } } },
  ]);
  assert.equal(resolve(ev(0, { project: "infra-db" })).cost_center, "pre");
  assert.equal(resolve(ev(0, { project: "shop-web" })).cost_center, "suf");
  assert.equal(resolve(ev(0, { project: "bigdata-etl" })).cost_center, "con");
  assert.equal(resolve(ev(0, { project: "misc" })).cost_center, "unallocated");
});

test("rules: regex with flags", () => {
  const { resolve } = compileAttributionRules([{ costCenter: "opus", match: { model: { regex: "^CLAUDE-OPUS", flags: "i" } } }]);
  assert.equal(resolve(ev(0, { canonical_model: "claude-opus-4-5", raw_model: "claude-opus-4-5" })).cost_center, "opus");
  assert.equal(resolve(ev(0)).cost_center, "unallocated");
});

test("rules: RegExp instance with g flag is stateless across calls", () => {
  const { resolve } = compileAttributionRules([{ costCenter: "x", match: { project: /infra/g } }], { cacheSize: 1 });
  for (let i = 0; i < 4; i++) {
    assert.equal(resolve(ev(0, { project: `infra-${i}` })).cost_center, "x");
  }
});

test("rules: list matchers (array and { in })", () => {
  const { resolve } = compileAttributionRules([
    { costCenter: "a", match: { device: ["ci-1", "ci-2"] } },
    { costCenter: "b", match: { client: { in: ["codex", "gemini-cli"] } } },
  ]);
  assert.equal(resolve(ev(0, { device_id: "ci-2" })).cost_center, "a");
  assert.equal(resolve(ev(0, { client: "codex" })).cost_center, "b");
});

test("rules: every match field must match (AND)", () => {
  const { resolve } = compileAttributionRules([{ costCenter: "both", match: { provider: "anthropic", project: { prefix: "infra-" } } }]);
  assert.equal(resolve(ev(0)).cost_center, "both");
  assert.equal(resolve(ev(0, { project: "web" })).cost_center, "unallocated");
});

test("rules: first matching rule wins", () => {
  const { resolve } = compileAttributionRules([
    { costCenter: "first", match: { project: { prefix: "infra" } } },
    { costCenter: "second", match: { project: { prefix: "infra-api" } } },
  ]);
  const r = resolve(ev(0));
  assert.equal(r.cost_center, "first");
  assert.equal(r.rule, "rule-0");
});

test("rules: empty match is a catch-all", () => {
  const { resolve } = compileAttributionRules([{ costCenter: "special", match: { project: "x" } }, { costCenter: "everything-else" }]);
  assert.equal(resolve(ev(0)).cost_center, "everything-else");
});

test("rules: custom default cost center / business line", () => {
  const { resolve } = compileAttributionRules([], { defaultCostCenter: "shared", defaultBusinessLine: "ops" });
  assert.deepEqual({ ...resolve(ev(0)) }, { cost_center: "shared", business_line: "ops", tags: {}, rule: null });
});

test("rules: device matches id or name, model matches canonical or raw", () => {
  const { resolve } = compileAttributionRules([
    { costCenter: "byname", match: { device: "mac-mini" } },
    { costCenter: "byraw", match: { model: "my-proxy/sonnet" } },
  ]);
  assert.equal(resolve(ev(0)).cost_center, "byname");
  assert.equal(resolve(ev(0, { device_name: "other", raw_model: "my-proxy/sonnet" })).cost_center, "byraw");
});

test("rules: business line and tags propagate", () => {
  const { resolve } = compileAttributionRules([{ costCenter: "plat", businessLine: "infra", tags: { team: "sre", tier: 1 }, match: {} }]);
  const r = resolve(ev(0));
  assert.equal(r.business_line, "infra");
  assert.deepEqual({ ...r.tags }, { team: "sre", tier: "1" });
  assert.ok(Object.isFrozen(r));
});

test("rules: unknown match field throws", () => {
  assert.throws(() => compileAttributionRules([{ costCenter: "x", match: { prompt: "y" } }]), /unknown field "prompt"/);
});

test("rules: invalid regex throws with its location", () => {
  assert.throws(() => compileAttributionRules([{ costCenter: "x" }, { costCenter: "y", match: { project: { regex: "(" } } }]), /rules\[1\]\.match\.project: invalid regex/);
});

test("rules: over-long regex and stateful flags are rejected", () => {
  assert.throws(() => compileAttributionRules([{ costCenter: "x", match: { project: { regex: "a".repeat(300) } } }]), /longer than/);
  assert.throws(() => compileAttributionRules([{ costCenter: "x", match: { project: { regex: "a", flags: "g" } } }]), /unsupported regex flags/);
});

test("rules: matcher objects need exactly one operator", () => {
  assert.throws(() => compileAttributionRules([{ costCenter: "x", match: { project: { prefix: "a", suffix: "b" } } }]), /exactly one/);
  assert.throws(() => compileAttributionRules([{ costCenter: "x", match: { project: 42 } }]), /unsupported matcher/);
  assert.throws(() => compileAttributionRules([{ costCenter: "x", match: { project: ["a", 1] } }]), /list entries/);
});

test("rules: structural validation", () => {
  assert.throws(() => compileAttributionRules("nope"), TypeError);
  assert.throws(() => compileAttributionRules([null]), /must be an object/);
  assert.throws(() => compileAttributionRules([{ match: {} }]), /costCenter is required/);
  assert.throws(() => compileAttributionRules([{ costCenter: "  " }]), /costCenter is required/);
  assert.throws(() => compileAttributionRules([{ costCenter: "x", match: [] }]), /match must be an object/);
  assert.throws(() => compileAttributionRules(Array.from({ length: 1001 }, () => ({ costCenter: "x" }))), /at most/);
});

test("rules: tag validation", () => {
  assert.throws(() => compileAttributionRules([{ costCenter: "x", tags: { "bad key": "v" } }]), /invalid tag key/);
  assert.throws(() => compileAttributionRules([{ costCenter: "x", tags: { k: { nested: 1 } } }]), /must be a scalar/);
  assert.throws(() => compileAttributionRules([{ costCenter: "x", tags: ["a"] }]), /tags must be an object/);
  const { resolve } = compileAttributionRules([{ costCenter: "x", tags: { k: "v".repeat(500) } }]);
  assert.equal(resolve(ev(0)).tags.k.length, 120);
});

test("rules: memoized results are stable and a tiny cache stays correct", () => {
  const { resolve } = compileAttributionRules([{ costCenter: "a", match: { project: "p1" } }, { costCenter: "b" }], { cacheSize: 2 });
  const r1 = resolve(ev(0, { project: "p1" }));
  assert.equal(resolve(ev(0, { project: "p1" })), r1);
  for (let i = 0; i < 50; i++) assert.equal(resolve(ev(0, { project: i % 2 ? "p1" : `q${i}` })).cost_center, i % 2 ? "a" : "b");
});

test("rules: resolve tolerates null / non-object events", () => {
  const { resolve } = compileAttributionRules([{ costCenter: "a", match: { project: "x" } }]);
  assert.equal(resolve(null).cost_center, "unallocated");
  assert.equal(resolve(42).cost_center, "unallocated");
});

test("rules: compiled rule listing exposes fields, not functions", () => {
  const { rules } = compileAttributionRules([{ id: "infra", costCenter: "a", match: { project: "x", model: "y" } }]);
  assert.deepEqual(rules[0].fields, ["project", "model"]);
  assert.equal(rules[0].id, "infra");
  assert.ok(!("tests" in rules[0]));
});

// ---------------------------------------------------------------------------
// cache economics
// ---------------------------------------------------------------------------

test("cacheEconomics: no cache activity -> zero savings and premium", () => {
  const c = cacheEconomics(ev(0));
  assert.equal(c.savings_usd, 0);
  assert.equal(c.write_premium_usd, 0);
  assert.ok(Math.abs(c.uncached_cost_usd - ev(0).cost_usd) < 1e-9);
});

test("cacheEconomics: read savings at sonnet list price (3.00 - 0.30 per M)", () => {
  const c = cacheEconomics(ev(0, { cache_read_tokens: 100_000, input_tokens: 0, output_tokens: 0 }));
  assert.ok(Math.abs(c.savings_usd - 0.27) < 1e-9);
});

test("cacheEconomics: 5m and 1h write premiums", () => {
  const c5 = cacheEconomics(ev(0, { cache_create_5m_tokens: 100_000, input_tokens: 0, output_tokens: 0 }));
  const c1 = cacheEconomics(ev(0, { cache_create_1h_tokens: 100_000, input_tokens: 0, output_tokens: 0 }));
  assert.ok(Math.abs(c5.write_premium_usd - 0.075) < 1e-9);
  assert.ok(Math.abs(c1.write_premium_usd - 0.3) < 1e-9);
});

test("cacheEconomics: uncached - actual cost == savings - premium (randomized, incl. long context)", () => {
  let seed = 42;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  for (const model of ["claude-sonnet-4-5", "claude-opus-4-5", "claude-haiku-4-5", "gpt-4.1", "gemini-2.5-pro", "mystery-9"]) {
    for (let i = 0; i < 40; i++) {
      const e = ev(0, {
        raw_model: model,
        canonical_model: model,
        provider: "",
        input_tokens: Math.floor(rnd() * 50_000),
        output_tokens: Math.floor(rnd() * 8_000),
        cache_read_tokens: Math.floor(rnd() * 300_000),
        cache_create_5m_tokens: Math.floor(rnd() * 20_000),
        cache_create_1h_tokens: Math.floor(rnd() * 5_000),
      });
      const c = cacheEconomics(e);
      assert.ok(Math.abs(c.uncached_cost_usd - e.cost_usd - c.net_usd) < 1e-6, `${model} #${i}`);
    }
  }
});

test("cacheEconomics: long-context tier rates apply above the threshold", () => {
  const small = cacheEconomics(ev(0, { cache_read_tokens: 150_000, input_tokens: 0, output_tokens: 0 }));
  const big = cacheEconomics(ev(0, { cache_read_tokens: 300_000, input_tokens: 0, output_tokens: 0 }));
  assert.ok(Math.abs(small.savings_usd - 0.405) < 1e-9);
  assert.ok(Math.abs(big.savings_usd - 300_000 * (6 - 0.6) / 1e6) < 1e-9);
});

test("cacheEconomics: garbage input never throws", () => {
  for (const x of [null, undefined, 1, "x", {}, { input_tokens: "NaN", cache_read_tokens: -5 }]) {
    const c = cacheEconomics(x);
    assert.ok(Number.isFinite(c.savings_usd) && Number.isFinite(c.write_premium_usd));
  }
});

// ---------------------------------------------------------------------------
// sessionizer
// ---------------------------------------------------------------------------

test("sessions: idle gap > 30 min splits, exactly 30 min does not", () => {
  const r = attributeCosts([ev(0), ev(30), ev(60.01)]);
  assert.equal(r.sessions.length, 2);
  assert.equal(r.sessions[0].requests, 2);
  assert.equal(r.sessions[1].requests, 1);
});

test("sessions: custom idle window", () => {
  assert.equal(attributeCosts([ev(0), ev(10)], { idleMs: 5 * MIN }).sessions.length, 2);
  assert.equal(attributeCosts([ev(0), ev(10)], { idleMs: 15 * MIN }).sessions.length, 1);
});

test("turns: gap > turnGapMs starts a new turn", () => {
  const r = attributeCosts([ev(0), ev(0.5), ev(1), ev(3), ev(3.2), ev(10)], { keepTurns: true });
  const s = r.sessions[0];
  assert.equal(s.turns, 3);
  assert.deepEqual(s.turn_detail.map((t) => t.requests), [3, 2, 1]);
});

test("sessions: interleaved session ids stay separate", () => {
  const evs = [];
  for (let i = 0; i < 10; i++) evs.push(ev(i, { session_id: i % 2 ? "odd" : "even" }));
  const r = attributeCosts(evs);
  assert.equal(r.sessions.length, 2);
  assert.deepEqual(r.sessions.map((s) => s.requests).sort(), [5, 5]);
});

test("sessions: missing session id groups by project", () => {
  const r = attributeCosts([ev(0, { session_id: "" }), ev(1, { session_id: "" }), ev(2, { session_id: "", project: "other" })]);
  assert.equal(r.sessions.length, 2);
});

test("sessions: same session id on different accounts / devices / clients is separate", () => {
  const r = attributeCosts([ev(0), ev(1, { account_id: "acct-b" }), ev(2, { device_id: "dev-2" }), ev(3, { client: "codex" })]);
  assert.equal(r.sessions.length, 4);
});

test("sessions: late events are folded in and counted as out_of_order", () => {
  const acc = createSessionAccumulator();
  acc.add(ev(0));
  acc.add(ev(5));
  acc.add(ev(2));
  const { sessions, stats } = acc.finish();
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].out_of_order, 1);
  assert.equal(stats.out_of_order, 1);
  assert.equal(sessions[0].end_ts, T0 + 5 * MIN);
});

test("sessions: invalid events are skipped and counted", () => {
  const r = attributeCosts([null, 5, { ts: "x" }, { ts: NaN }, ev(0), undefined]);
  assert.equal(r.stats.events, 1);
  assert.equal(r.stats.skipped, 5);
});

test("sessions: option validation", () => {
  assert.throws(() => createSessionAccumulator({ idleMs: 0 }), RangeError);
  assert.throws(() => createSessionAccumulator({ turnGapMs: -1 }), RangeError);
  assert.throws(() => createSessionAccumulator({ cacheTtlMs: NaN }), RangeError);
  assert.throws(() => createSessionAccumulator({ curveMaxTurns: 0 }), RangeError);
  assert.throws(() => createSessionAccumulator({ curveMaxTurns: 2.5 }), RangeError);
});

test("sessions: defaults are 30 min idle / 60 s turn gap / 20-turn curve", () => {
  assert.equal(ATTRIBUTION_DEFAULTS.idleMs, 30 * MIN);
  assert.equal(ATTRIBUTION_DEFAULTS.turnGapMs, 60_000);
  assert.equal(ATTRIBUTION_DEFAULTS.curveMaxTurns, 20);
  assert.ok(Object.isFrozen(ATTRIBUTION_DEFAULTS));
});

test("sessions: bounded memory — idle sessions are finalized while streaming", () => {
  const seen = [];
  const acc = createSessionAccumulator({ sweepEvery: 100, onSession: (s) => seen.push(s) });
  for (let i = 0; i < 5000; i++) acc.add(ev(i * 40, { session_id: `s${i}` }));
  assert.ok(acc.stats.max_open_sessions < 300, `max open ${acc.stats.max_open_sessions}`);
  const out = acc.finish();
  assert.equal(seen.length, 5000);
  assert.equal(out.sessions.length, 0);
  assert.equal(out.stats.sessions, 5000);
});

test("sessions: cost-center totals equal the sum of event costs", () => {
  const evs = [];
  for (let i = 0; i < 300; i++) evs.push(ev(i, { project: i % 3 ? "infra-x" : "web", session_id: `s${i % 7}`, cache_read_tokens: 1000 * i }));
  const r = attributeCosts(evs, { rules: [{ costCenter: "platform", match: { project: { prefix: "infra-" } } }] });
  const sum = r.cost_centers.reduce((s, c) => s + c.cost_usd, 0);
  const expected = evs.reduce((s, e) => s + e.cost_usd, 0);
  assert.ok(Math.abs(sum - expected) < 1e-5);
  assert.equal(r.cost_centers.reduce((s, c) => s + c.events, 0), 300);
  assert.deepEqual(r.cost_centers.map((c) => c.cost_center).sort(), ["platform", "unallocated"]);
});

test("sessions: session cost center is the dominant one by cost", () => {
  const rules = [{ costCenter: "opus-team", match: { model: { prefix: "claude-opus" } } }, { costCenter: "default-team" }];
  const r = attributeCosts(
    [ev(0), ev(0.5, { raw_model: "claude-opus-4-5", canonical_model: "claude-opus-4-5", output_tokens: 50_000 }), ev(1)],
    { rules },
  );
  assert.equal(r.sessions.length, 1);
  assert.equal(r.sessions[0].cost_center, "opus-team");
  assert.equal(r.sessions[0].models, 2);
  assert.equal(r.sessions[0].primary_model, "claude-opus-4-5");
});

test("sessions: business lines and tags are aggregated per cost center", () => {
  const r = attributeCosts(warmSession(), { rules: [{ costCenter: "plat", businessLine: "infra", tags: { team: "sre" } }] });
  const c = r.cost_centers[0];
  assert.ok(c.business_lines.infra > 0);
  assert.ok(c.tags["team=sre"] > 0);
  assert.equal(r.sessions[0].business_line, "infra");
});

test("sessions: keepTurns detail is capped at maxTurnsDetail", () => {
  const evs = Array.from({ length: 30 }, (_, i) => ev(i * 2));
  const r = attributeCosts(evs, { keepTurns: true, maxTurnsDetail: 5, idleMs: 60 * MIN });
  assert.equal(r.sessions[0].turns, 30);
  assert.equal(r.sessions[0].turn_detail.length, 5);
  assert.equal(attributeCosts(evs, { idleMs: 60 * MIN }).sessions[0].turn_detail, undefined);
});

test("warm-up curve: turns beyond curveMaxTurns fold into one overflow bucket", () => {
  const evs = Array.from({ length: 25 }, (_, i) => ev(i * 2));
  const r = attributeCosts(evs, { curveMaxTurns: 20, idleMs: 60 * MIN });
  const curve = r.summary.warmup_curve;
  assert.equal(curve.length, 21);
  assert.equal(curve[20].turn, "21+");
  assert.equal(curve[20].requests, 5);
});

// ---------------------------------------------------------------------------
// summary / diagnostics
// ---------------------------------------------------------------------------

test("summary: cold start vs warm turns", () => {
  const r = attributeCosts(warmSession());
  const cw = r.summary.cold_vs_warm;
  assert.equal(cw.cold_start.turns, 1);
  assert.equal(cw.warm.turns, 2);
  assert.ok(cw.cold_start.cache_write_premium_usd > 0);
  assert.ok(cw.warm.cache_hit_ratio > 0.95);
  assert.ok(cw.warm.avg_cost_per_turn_usd < cw.cold_start.avg_cost_per_turn_usd);
  assert.ok(cw.warm_cost_reduction > 0.5 && cw.warm_cost_reduction < 1);
});

test("summary: warm-up curve hit ratio rises after turn 1", () => {
  const evs = [...warmSession(0), ...warmSession(100, { session_id: "s2" }), ...warmSession(200, { session_id: "s3" })];
  const curve = attributeCosts(evs).summary.warmup_curve;
  assert.equal(curve[0].sessions, 3);
  assert.ok(curve[0].cache_hit_ratio < 0.5);
  assert.ok(curve[1].cache_hit_ratio > 0.9);
  assert.ok(curve[1].avg_cache_savings_usd > curve[0].avg_cache_savings_usd);
});

test("summary: payback turn is the first turn where cumulative net savings >= 0", () => {
  const r = attributeCosts(warmSession());
  assert.equal(r.sessions[0].payback_turn, 2);
  assert.equal(r.summary.payback.paid_back, 1);
  assert.equal(r.summary.payback.payback_turn.p50, 2);
});

test("diagnostics: single-turn cache write without reuse -> unpaid_cache_warmup", () => {
  const r = attributeCosts([ev(0, { cache_create_5m_tokens: 50_000 })]);
  assert.deepEqual(r.sessions[0].diagnostics.flags, ["unpaid_cache_warmup"]);
  assert.equal(r.summary.payback.single_turn_sessions, 1);
  assert.ok(r.summary.diagnostics.top[0].wasted_premium_usd > 0);
  assert.match(r.summary.diagnostics.top[0].advice[0], /one-shot/);
});

test("diagnostics: repeated prefix rewrites -> cache_thrash", () => {
  const evs = Array.from({ length: 8 }, (_, i) => ev(i * 0.5, { cache_create_5m_tokens: 30_000, cache_read_tokens: 1_000 }));
  const r = attributeCosts(evs);
  const d = r.sessions[0].diagnostics;
  assert.ok(d.flags.includes("cache_thrash"));
  assert.equal(d.rewrites, 7);
  assert.equal(d.rewrite_share, 1);
});

test("diagnostics: alternating context sizes -> context_oscillation", () => {
  const evs = Array.from({ length: 12 }, (_, i) => ev(i * 0.5, { cache_read_tokens: i % 2 ? 100_000 : 40_000 }));
  const d = attributeCosts(evs).sessions[0].diagnostics;
  assert.ok(d.flags.includes("context_oscillation"));
  assert.ok(d.prompt_reversals >= 9);
  assert.ok(!d.flags.includes("cache_thrash"));
});

test("diagnostics: steady growth is not oscillation", () => {
  const evs = Array.from({ length: 12 }, (_, i) => ev(i * 0.5, { cache_read_tokens: 10_000 * 1.5 ** i }));
  assert.equal(attributeCosts(evs).sessions[0].diagnostics.prompt_reversals, 0);
});

test("diagnostics: pauses beyond the 5-minute cache TTL followed by rewrites -> cache_ttl_expiry", () => {
  const evs = [
    ev(0, { cache_create_5m_tokens: 40_000 }),
    ev(7, { cache_create_5m_tokens: 40_000 }),
    ev(14, { cache_create_5m_tokens: 40_000 }),
    ev(21, { cache_create_5m_tokens: 40_000 }),
  ];
  const r = attributeCosts(evs);
  const d = r.sessions[0].diagnostics;
  assert.ok(d.flags.includes("cache_ttl_expiry"));
  assert.equal(d.ttl_gaps, 3);
  assert.ok(d.ttl_rewrite_premium_usd > 0);
  assert.ok(r.summary.diagnostics.top[0].advice.some((a) => /1h cache/.test(a)));
});

test("summary: session cost percentiles overall and per cost center", () => {
  const evs = [];
  for (let s = 0; s < 50; s++) for (let i = 0; i < 1 + (s % 5); i++) evs.push(ev(s * 100 + i, { session_id: `s${s}`, project: s % 2 ? "infra-a" : "web", output_tokens: 1000 * (s + 1) }));
  const r = attributeCosts(evs, { rules: [{ costCenter: "infra", match: { project: { prefix: "infra-" } } }] });
  const d = r.summary.session_cost;
  assert.equal(d.count, 50);
  assert.ok(d.p50 <= d.p90 && d.p90 <= d.p99 && d.p99 <= d.max);
  assert.equal(r.summary.session_cost_by_center.infra.count, 25);
  assert.equal(r.summary.session_cost_by_center.unallocated.count, 25);
});

test("summary: caching_saved_usd = uncached - actual", () => {
  const r = attributeCosts(warmSession());
  const s = r.summary;
  assert.ok(Math.abs(s.caching_saved_usd - (s.uncached_cost_usd - s.total_cost_usd)) < 1e-6);
  assert.ok(s.caching_saved_usd > 0);
});

test("summary: empty input is well-formed with no NaN", () => {
  const r = attributeCosts([]);
  assert.equal(r.summary.sessions, 0);
  assert.equal(r.summary.session_cost.p50, null);
  assert.equal(r.summary.cold_vs_warm.warm_cost_reduction, 0);
  assert.deepEqual(r.cost_centers, []);
  noNaN(r);
  noNaN(summarizeSessions(null));
});

test("summary: zero-cost / zero-token events do not divide by zero", () => {
  const r = attributeCosts([ev(0, { input_tokens: 0, output_tokens: 0, cost_usd: 0 }), ev(0.1, { input_tokens: 0, output_tokens: 0, cost_usd: 0 })]);
  noNaN(r);
  assert.equal(r.sessions[0].cache_hit_ratio, 0);
});

test("attributeCosts: input order does not matter", () => {
  const evs = [...warmSession(0), ...warmSession(50, { session_id: "s2" }), ...warmSession(120)];
  const shuffled = [...evs].reverse();
  assert.deepEqual(attributeCosts(shuffled), attributeCosts(evs));
});

test("attributeCosts: streaming accumulator matches the batch result", () => {
  const evs = [...warmSession(0), ...warmSession(50, { session_id: "s2" }), ...warmSession(120)];
  const acc = createSessionAccumulator({ sweepEvery: 1 });
  for (const e of evs) acc.add(e);
  const { sessions, cost_centers } = acc.finish();
  const batch = attributeCosts(evs);
  assert.deepEqual(sessions.map(publicSession), batch.sessions);
  assert.deepEqual(cost_centers, batch.cost_centers);
});

test("publicSession: strips internal fields", () => {
  const acc = createSessionAccumulator();
  acc.add(ev(0));
  const s = acc.finish().sessions[0];
  assert.ok("_curve" in s);
  const p = publicSession(s);
  assert.ok(!("_curve" in p) && !("seq" in p));
  assert.match(p.session_key_hash, /^[0-9a-f]{8}$/);
});

test("privacy: content-bearing fields never reach the report", () => {
  const secret = "SECRET-PROMPT-BODY";
  const evs = warmSession().map((e) => ({ ...e, text: secret, prompt: secret, content: [secret] }));
  const r = attributeCosts(evs, { keepTurns: true });
  assert.ok(!JSON.stringify(r).includes(secret));
  assert.ok(!attributionToMarkdown(r).includes(secret));
});

test("markdown: headings present and table cells escaped", () => {
  const r = attributeCosts(warmSession(0, { project: "a|b" }), { rules: [{ costCenter: "cc|x" }] });
  r.summary.diagnostics.top.push({ session_id: "s|1", project: "a|b", primary_model: "m", cost_usd: 1, flags: ["cache_thrash"], wasted_premium_usd: 0, advice: ["x|y"] });
  const md = attributionToMarkdown(r);
  for (const h of ["# Cost attribution", "## Cost centers", "## Session cost", "## Cache warm-up curve"]) assert.ok(md.includes(h), h);
  assert.ok(md.includes("cc\\|x"));
  assert.ok(md.includes("a\\|b"));
  assert.ok(md.includes("x\\|y"));
});

test("markdown: tolerates an empty / missing report", () => {
  assert.match(attributionToMarkdown(null), /Sessions: 0/);
  assert.match(attributionToMarkdown(attributeCosts([])), /Cost centers/);
});

test("scale: 100k events across 2k sessions — finite, consistent totals", () => {
  const evs = [];
  let seed = 7;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  for (let i = 0; i < 100_000; i++) {
    const s = i % 2000;
    evs.push(ev(Math.floor(i / 2000) * 0.7 + s * 0.001, { session_id: `s${s}`, project: s % 4 ? "infra-x" : "web", cache_read_tokens: Math.floor(rnd() * 100_000), cache_create_5m_tokens: Math.floor(rnd() * 3000) }));
  }
  const r = attributeCosts(evs, { rules: [{ costCenter: "infra", match: { project: { prefix: "infra-" } } }] });
  assert.equal(r.stats.events, 100_000);
  assert.equal(r.summary.sessions, 2000);
  noNaN(r.summary);
  const total = evs.reduce((s, e) => s + e.cost_usd, 0);
  assert.ok(Math.abs(r.summary.total_cost_usd - total) < 1e-3);
  assert.ok(Math.abs(r.cost_centers.reduce((s, c) => s + c.cost_usd, 0) - total) < 1e-3);
});
