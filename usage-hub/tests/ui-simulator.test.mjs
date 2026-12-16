// Round 4: what-if model switch cost simulator — maths, price-table parity, server route, UI.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as S from "../src/ui/simulator.js";
import { calculateCostUsd, getModelRate, pricingCatalog, pricingFor, pricingId } from "../src/pricing.mjs";
import { setLang } from "../src/ui/i18n.js";
import { PAIRS } from "../scripts/check-contrast.mjs";
import { SERVER_TIME, XSS, flush, makeDashboard, pricingBody, res, row, withApp } from "./fixtures/ui-harness.mjs";
import { Document, installGlobals } from "./fixtures/mini-dom.mjs";

const { createUsageHubServer } = await import("../src/server.mjs");

const CJK = /[　-〿㐀-鿿＀-￯]/;
const OPUS = pricingFor("claude-opus-5-5", "claude");
const HAIKU = pricingCatalog().find((c) => c.id === "claude-haiku-3.5");
const close = (a, b, eps = 1e-6) => assert.ok(Math.abs(a - b) <= eps, `${a} ≈ ${b}`);
const MIX = { input: 200_000, output: 50_000, cacheRead: 1_000_000, cacheWrite5m: 40_000, cacheWrite1h: 10_000, reasoning: 20_000 };

function inLang(lang, fn) {
  setLang(lang);
  try {
    return fn();
  } finally {
    setLang("zh-CN");
  }
}

// ================================================================ pure maths

test("sim: nonNeg turns negatives, NaN, Infinity and junk into 0", () => {
  for (const v of [-1, -0.5, NaN, Infinity, -Infinity, "abc", null, undefined, {}, [1, 2]]) assert.equal(S.nonNeg(v), 0, String(v));
  assert.equal(S.nonNeg("12.5"), 12.5);
  assert.equal(S.nonNeg(3), 3);
});

test("sim: tokenMix reads every component from a breakdown row", () => {
  const m = S.tokenMix({ input_tokens: 10, output_tokens: 20, cache_read_tokens: 30, cache_create_5m_tokens: 4, cache_create_1h_tokens: 6, cache_write_tokens: 10, thinking_tokens: 5 });
  assert.deepEqual(m, { input: 10, output: 20, cacheRead: 30, cacheWrite5m: 4, cacheWrite1h: 6, reasoning: 5 });
  assert.equal(S.mixTotal(m), 70, "reasoning is part of output, not added");
});

test("sim: tokenMix treats an unsplit cache-write total as 5-minute writes", () => {
  assert.deepEqual(S.tokenMix({ cache_write_tokens: 100 }), { input: 0, output: 0, cacheRead: 0, cacheWrite5m: 100, cacheWrite1h: 0, reasoning: 0 });
  assert.equal(S.tokenMix({ cache_write_tokens: 100, cache_create_1h_tokens: 30 }).cacheWrite5m, 70);
});

test("sim: tokenMix guards negatives, junk rows and reasoning larger than output", () => {
  assert.deepEqual(S.tokenMix({ input_tokens: -5, output_tokens: "x", cache_read_tokens: Infinity, thinking_tokens: 9 }), { input: 0, output: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, reasoning: 0 });
  for (const junk of [null, undefined, 42, "row", []]) assert.equal(S.mixTotal(S.tokenMix(junk)), 0);
  assert.equal(S.tokenMix({ output_tokens: 10, thinking_tokens: 50 }).reasoning, 10);
  assert.equal(S.tokenMix({ input_tokens: 2.6 }).input, 3, "whole tokens");
});

test("sim: sanitizeRate keeps the five rate fields, clamped to ≥ 0", () => {
  assert.deepEqual(S.sanitizeRate({ input: -3, output: "15", cacheRead: NaN, extra: 9 }), { input: 0, output: 15, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0 });
  assert.deepEqual(S.sanitizeRate(null), { input: 0, output: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0 });
});

test("sim: costFor prices one million tokens of each kind at the list rate", () => {
  const M = 1_000_000;
  assert.equal(S.costFor({ input: M }, OPUS), OPUS.input);
  assert.equal(S.costFor({ output: M }, OPUS), OPUS.output);
  assert.equal(S.costFor({ cacheRead: M }, OPUS), OPUS.cacheRead);
  assert.equal(S.costFor({ cacheWrite5m: M }, OPUS), OPUS.cacheWrite5m);
  assert.equal(S.costFor({ cacheWrite1h: M }, OPUS), OPUS.cacheWrite1h);
  assert.equal(S.costFor({ reasoning: M }, OPUS), 0, "reasoning alone is never billed twice");
  const parts = S.costParts(MIX, OPUS);
  close(Object.values(parts).reduce((a, b) => a + b, 0), S.costFor(MIX, OPUS));
});

// ---------------------------------------------------------------- price-table parity

test("sim parity: browser maths equals calculateCostUsd for every catalogue model", () => {
  const cat = pricingCatalog();
  assert.ok(cat.length >= 30);
  for (const c of cat) {
    const server = calculateCostUsd({ model: c.display, inputTokens: MIX.input, outputTokens: MIX.output, cacheReadTokens: MIX.cacheRead, cacheCreate5mTokens: MIX.cacheWrite5m, cacheCreate1hTokens: MIX.cacheWrite1h });
    const viaRate = pricingFor(c.display);
    close(S.costFor(MIX, viaRate), server.costUsd, 1e-8);
  }
});

test("sim parity: pricingFor reproduces the ingest lookup for real model ids (with provider hints)", () => {
  const ids = [
    ["claude-opus-5-5", "claude"],
    ["claude-sonnet-5-5-20261001", "claude"],
    ["remote-magpie/claude/claude-opus-5-5", ""],
    ["gpt-6.3-astra", "openai"],
    ["models/gemini-2.5-pro", ""],
    ["kimi-k3", "moonshot"],
    ["totally-unknown", "gemini"],
    ["totally-unknown", ""],
  ];
  for (const [m, hint] of ids) {
    const a = pricingFor(m, hint);
    const b = getModelRate(m, hint);
    for (const k of S.RATE_FIELDS) assert.equal(a[k], b[k], `${m} ${k}`);
    assert.equal(a.isFallback, Boolean(b.isFallback));
    const server = calculateCostUsd({ model: m, providerHint: hint, inputTokens: 1234, outputTokens: 567, cacheReadTokens: 8910, cacheCreate5mTokens: 11, cacheCreate1hTokens: 12 });
    close(S.costFor({ input: 1234, output: 567, cacheRead: 8910, cacheWrite5m: 11, cacheWrite1h: 12 }, a), server.costUsd, 1e-8);
  }
});

test("sim parity: catalogue ids are unique stable slugs with sane, non-negative rates", () => {
  const cat = pricingCatalog();
  const ids = cat.map((c) => c.id);
  assert.equal(new Set(ids).size, ids.length);
  for (const c of cat) {
    assert.equal(c.id, pricingId(c.display));
    assert.match(c.id, /^[a-z0-9.]+(-[a-z0-9.]+)*$/);
    assert.doesNotMatch(c.display, /fallback/i);
    assert.notEqual(c.provider, "system");
    for (const k of S.RATE_FIELDS) assert.ok(Number.isFinite(c[k]) && c[k] >= 0, `${c.id} ${k}`);
    assert.ok(c.output >= c.input, `${c.id}: output is never cheaper than input`);
  }
  assert.equal(pricingId("Claude Opus 5.5"), "claude-opus-5.5");
  assert.equal(pricingId("GPT-5.2 / 5.3"), "gpt-5.2-5.3");
  assert.equal(pricingId(""), "");
});

test("sim parity: catalogue covers every major provider", () => {
  const provs = new Set(pricingCatalog().map((c) => c.provider));
  for (const p of ["claude", "openai", "gemini", "moonshot", "xai", "minimax", "zhipu"]) assert.ok(provs.has(p), p);
});

// ---------------------------------------------------------------- ratio + scenarios

test("sim: clampRatio keeps 10–100 whole percent; junk means 100", () => {
  const cases = [[0, 10], [5, 10], [-20, 10], [10, 10], [55.4, 55], [55.5, 56], [100, 100], [150, 100], ["40", 40], [NaN, 100], ["abc", 100], [undefined, 100], [Infinity, 100]];
  for (const [i, o] of cases) assert.equal(S.clampRatio(i), o, String(i));
});

test("sim: 100% switch costs exactly the target price of the whole mix", () => {
  const before = S.costFor(MIX, OPUS);
  const r = S.simulate({ mix: MIX, actualCost: before, sourceRate: OPUS, targetRate: HAIKU, ratio: 100 });
  close(r.after, S.costFor(MIX, HAIKU));
  close(r.saving, before - S.costFor(MIX, HAIKU));
  assert.equal(r.ratio, 100);
  assert.ok(r.saving > 0 && r.savingPct > 0 && r.savingPct < 100);
});

test("sim: 10% switch blends 90% current spend with 10% target price", () => {
  const before = 12.5;
  const r = S.simulate({ mix: MIX, actualCost: before, sourceRate: OPUS, targetRate: HAIKU, ratio: 10 });
  close(r.after, 0.9 * before + 0.1 * S.costFor(MIX, HAIKU));
  assert.equal(r.ratio, 10);
});

test("sim: 0% is clamped to the 10% minimum, 250% to 100%", () => {
  const base = { mix: MIX, actualCost: 5, sourceRate: OPUS, targetRate: HAIKU };
  assert.equal(S.simulate({ ...base, ratio: 0 }).ratio, 10);
  assert.deepEqual(S.simulate({ ...base, ratio: 0 }), S.simulate({ ...base, ratio: 10 }));
  assert.deepEqual(S.simulate({ ...base, ratio: 250 }), S.simulate({ ...base, ratio: 100 }));
});

test("sim: a mix with zero cache tokens is priced on input/output only", () => {
  const mix = { input: 100_000, output: 10_000, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, reasoning: 0 };
  const r = S.simulate({ mix, actualCost: S.costFor(mix, OPUS), sourceRate: OPUS, targetRate: HAIKU });
  close(r.before, (100_000 * OPUS.input + 10_000 * OPUS.output) / 1e6);
  close(r.after, (100_000 * HAIKU.input + 10_000 * HAIKU.output) / 1e6);
});

test("sim: pure-reasoning traffic is billed once, at the output rate", () => {
  const mix = S.tokenMix({ output_tokens: 300_000, thinking_tokens: 300_000 });
  assert.equal(mix.reasoning, 300_000);
  const r = S.simulate({ mix, actualCost: null, sourceRate: OPUS, targetRate: HAIKU });
  close(r.before, 0.3 * OPUS.output);
  close(r.after, 0.3 * HAIKU.output);
  assert.equal(r.tokens, 300_000);
});

test("sim: switching across providers (Claude → Gemini) uses the Gemini table", () => {
  const gem = pricingCatalog().find((c) => c.provider === "gemini");
  const r = S.simulate({ mix: MIX, actualCost: S.costFor(MIX, OPUS), sourceRate: OPUS, targetRate: gem });
  close(r.after, S.costFor(MIX, gem));
  assert.equal(r.same, false);
});

test("sim: negative tokens, costs and rates never produce negative spend", () => {
  const evil = { input: -1e9, output: -5, cacheRead: -1, cacheWrite5m: NaN, cacheWrite1h: -Infinity, reasoning: -3 };
  const r = S.simulate({ mix: evil, actualCost: -100, sourceRate: { input: -4 }, targetRate: { output: -9, input: "-2" }, ratio: -50 });
  assert.equal(r.before, 0, "negative recorded cost falls back to re-pricing");
  assert.equal(r.after, 0);
  assert.equal(r.saving, 0);
  assert.equal(r.savingPct, 0);
  assert.equal(r.ratio, 10);
});

test("sim: zero usage is a no-op (no division by zero)", () => {
  const r = S.simulate({ mix: {}, actualCost: 0, sourceRate: OPUS, targetRate: HAIKU, periodDays: 7 });
  assert.deepEqual([r.before, r.after, r.saving, r.savingPct, r.annual], [0, 0, 0, 0, 0]);
});

test("sim: when recorded spend is zero but the target costs money, the % change is undefined", () => {
  const r = S.simulate({ mix: { input: 1_000_000 }, actualCost: 0, sourceRate: { input: 0 }, targetRate: OPUS });
  assert.equal(r.before, 0);
  assert.equal(r.after, OPUS.input);
  assert.equal(r.saving, -OPUS.input);
  assert.equal(r.savingPct, null);
  assert.equal(S.fmtSavingPct(r.savingPct), "—");
});

test("sim: a pricier target reports a negative saving (extra cost)", () => {
  const r = S.simulate({ mix: MIX, actualCost: S.costFor(MIX, HAIKU), sourceRate: HAIKU, targetRate: OPUS, periodDays: 30 });
  assert.ok(r.saving < 0 && r.savingPct < 0 && r.annual < 0);
  assert.match(S.fmtSavingPct(r.savingPct), /^\+\d/);
});

test("sim: the same model on both sides changes nothing", () => {
  const r = S.simulate({ mix: MIX, actualCost: S.costFor(MIX, OPUS), sourceRate: OPUS, targetRate: OPUS });
  assert.equal(r.same, true);
  assert.equal(r.saving, 0);
  assert.equal(S.fmtSavingPct(r.savingPct), "0.0%");
});

test("sim: the recorded spend is the baseline even if list prices changed since", () => {
  const r = S.simulate({ mix: MIX, actualCost: 99, sourceRate: OPUS, targetRate: OPUS });
  assert.equal(r.before, 99);
  close(r.after, S.costFor(MIX, OPUS));
});

test("sim: annualisation scales the period saving to 365 days", () => {
  const base = { mix: MIX, actualCost: 10, sourceRate: OPUS, targetRate: HAIKU };
  const week = S.simulate({ ...base, periodDays: 7 });
  close(week.annual, (week.saving * 365) / 7, 1e-5);
  assert.equal(S.simulate({ ...base, periodDays: null }).annual, null);
  assert.equal(S.simulate({ ...base, periodDays: 0 }).annual, null);
  assert.equal(S.simulate({ ...base, periodDays: -3 }).annual, null);
});

test("sim: spanDays for each range, single days, partial days and bad input", () => {
  const D = 86400000;
  assert.equal(S.spanDays({ day: "2026-12-01", range: "90d" }), 1);
  assert.equal(S.spanDays({ range: "7d" }), 7);
  assert.equal(S.spanDays({ range: "30d" }), 30);
  assert.equal(S.spanDays({ range: "90d" }), 90);
  close(S.spanDays({ range: "today", now: 1000 + D / 2, fromMs: 1000 }), 0.5);
  close(S.spanDays({ range: "month", now: 15 * D, fromMs: 0 }), 15);
  close(S.spanDays({ range: "today", now: 1001, fromMs: 1000 }), 1 / 24, 1e-9);
  assert.equal(S.spanDays({ range: "all", now: 5, fromMs: 10 }), null);
  assert.equal(S.spanDays({ range: "all" }), null);
});

test("sim: fmtSavingPct shows the cost change direction", () => {
  assert.equal(S.fmtSavingPct(25), "-25.0%");
  assert.equal(S.fmtSavingPct(-12.34), "+12.3%");
  assert.equal(S.fmtSavingPct(0), "0.0%");
  assert.equal(S.fmtSavingPct(null), "—");
  assert.equal(S.fmtSavingPct(NaN), "—");
});

// ---------------------------------------------------------------- Markdown + SVG

const RESULT = S.simulate({ mix: MIX, actualCost: 10, sourceRate: OPUS, targetRate: HAIKU, ratio: 50, periodDays: 7 });

test("sim markdown: Chinese conclusion with every figure", () => {
  const md = S.simMarkdown({ scope: "近 7 天", from: "claude-opus-5-5", to: "Claude Haiku 3.5", result: RESULT, money: (v) => `$${v.toFixed(2)}` });
  assert.match(md, /^## 模型切换成本模拟\n\n- 范围：近 7 天\n- 切换：claude-opus-5-5 → Claude Haiku 3\.5（50% 流量）/);
  assert.match(md, /- 当前费用：\$10\.00\n- 切换后费用：\$\d+\.\d\d\n- 差额：节省 \$\d+\.\d\d（-\d+\.\d%）\n- 年化估算：节省 \$/);
  assert.match(md, /_由 UsageHub 成本模拟生成，价格来自服务端价目表。_$/);
});

test("sim markdown: English conclusion and the extra-cost wording", () => {
  inLang("en-US", () => {
    const worse = S.simulate({ mix: MIX, actualCost: 1, sourceRate: HAIKU, targetRate: OPUS, periodDays: 30 });
    const md = S.simMarkdown({ scope: "Last 30 days", from: "haiku", to: "opus", result: worse, money: (v) => `$${v.toFixed(2)}` });
    assert.match(md, /^## Model switch cost simulation/);
    assert.match(md, /- Switch: haiku → opus \(100% of traffic\)/);
    assert.match(md, /- Difference: Extra cost \$\d+\.\d\d \(\+\d/);
    assert.match(md, /- Annualised estimate: Extra cost \$/);
    assert.doesNotMatch(md, CJK);
  });
});

test("sim markdown: hostile model names are escaped", () => {
  const md = S.simMarkdown({ scope: "x", from: `${XSS}[click](javascript:alert(1))`, to: "**bold** `code` | pipe", result: RESULT });
  assert.doesNotMatch(md, /(^|[^\\])<img/);
  assert.doesNotMatch(md, /(^|[^\\])<script/);
  assert.doesNotMatch(md, /(^|[^\\])\[click\]/);
  assert.match(md, /\\\*\\\*bold\\\*\\\* \\`code\\` \\\| pipe/);
  assert.equal(md.split("\n").filter((l) => l.startsWith("- ")).length, 6, "no injected list lines");
});

function svgDoc() {
  const doc = new Document();
  const g = installGlobals(doc);
  return { svg: doc.createElementNS("http://www.w3.org/2000/svg", "svg"), restore: g.restore };
}

test("sim chart: two bars scaled to the larger value with values as text", () => {
  const { svg, restore } = svgDoc();
  try {
    S.renderCompareBars(svg, { before: 10, after: 2.5, fmt: (v) => `$${v.toFixed(2)}` });
    const bars = svg.querySelectorAll("rect.sim-bar");
    assert.deepEqual(bars.map((b) => b.getAttribute("data-bar")), ["before", "after"]);
    const w = bars.map((b) => Number(b.getAttribute("width")));
    const track = Number(svg.querySelector("rect.sim-track").getAttribute("width"));
    assert.equal(w[0], track);
    close(w[1] / w[0], 0.25, 0.01);
    assert.deepEqual(svg.querySelectorAll("text.sim-bar-value").map((x) => x.textContent), ["$10.00", "$2.50"]);
    assert.equal(svg.getAttribute("role"), "img");
    assert.equal(svg.getAttribute("aria-label"), "费用对比：当前 $10.00，切换后 $2.50");
  } finally {
    restore();
  }
});

test("sim chart: zero, negative and missing values draw empty bars without NaN", () => {
  const { svg, restore } = svgDoc();
  try {
    S.renderCompareBars(svg, { before: 0, after: -4, fmt: (v) => String(v) });
    for (const b of svg.querySelectorAll("rect")) for (const a of ["x", "y", "width", "height"]) assert.ok(Number.isFinite(Number(b.getAttribute(a))), a);
    assert.deepEqual(svg.querySelectorAll("rect.sim-bar").map((b) => b.getAttribute("width")), ["0", "0"]);
    S.renderCompareBars(svg, { before: 1, after: 1e-9, fmt: String });
    assert.equal(svg.querySelectorAll("rect.sim-bar")[1].getAttribute("width"), "2", "tiny but non-zero stays visible");
    assert.equal(svg.querySelectorAll("rect").length, 4, "re-render replaces, never appends");
  } finally {
    restore();
  }
});

test("sim chart: comparison bar colours are part of the WCAG audit", () => {
  const sim = PAIRS.filter((p) => p.where === "成本模拟对比条");
  assert.deepEqual(sim.map((p) => `${p.fg}/${p.bg}`).sort(), ["focus/sheet", "focus/wash", "graphite/sheet", "graphite/wash"]);
});

// ================================================================ server route

async function withServer(fn) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cuh-r4-"));
  const token = "r4-test-token-0123456789abcdef";
  const { server, shutdown } = createUsageHubServer({ dbPath: path.join(tmp, "db.sqlite"), ingestToken: token, dashboardToken: token, scanIntervalMs: 0 });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const headers = { Authorization: `Bearer ${token}` };
  try {
    await fn({
      base,
      get: async (p, h = headers) => {
        const r = await fetch(`${base}${p}`, { headers: h });
        return { status: r.status, body: await r.json() };
      },
      ingest: async (events) => {
        const r = await fetch(`${base}/api/v1/ingest`, { method: "POST", headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify({ device: { device_id: "d1", device_name: "Mac" }, events }) });
        assert.equal(r.status, 200);
      },
    });
  } finally {
    await new Promise((r) => server.close(r));
    shutdown();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

test("server pricing: requires authentication", async () => {
  await withServer(async ({ get }) => {
    const r = await get("/api/v1/pricing", {});
    assert.equal(r.status, 401);
    assert.equal(r.body.ok, false);
  });
});

test("server pricing: returns the catalogue and exact per-model rates", async () => {
  await withServer(async ({ get }) => {
    const r = await get(`/api/v1/pricing?models=${encodeURIComponent("claude-opus-5-5@claude,mystery@gemini,mystery2")}`);
    assert.equal(r.status, 200);
    assert.equal(r.body.unit, "usd_per_1m_tokens");
    assert.deepEqual(r.body.catalog, pricingCatalog());
    assert.deepEqual(r.body.models["claude-opus-5-5"], pricingFor("claude-opus-5-5", "claude"));
    assert.equal(r.body.models.mystery.display, "Gemini (Fallback)", "provider hint honoured");
    assert.equal(r.body.models.mystery2.matchedBy, "global_fallback");
  });
});

test("server pricing: caps the list, truncates names and tolerates hostile input", async () => {
  await withServer(async ({ get }) => {
    const many = Array.from({ length: 260 }, (_, i) => `m${i}`).join(",");
    assert.equal(Object.keys((await get(`/api/v1/pricing?models=${many}`)).body.models).length, 200);
    const long = "x".repeat(500);
    const r = await get(`/api/v1/pricing?models=${encodeURIComponent(`${long},<script>@evil,,@,__proto__,constructor`)}`);
    assert.equal(r.status, 200);
    assert.ok(Object.keys(r.body.models).every((k) => k.length <= 128));
    assert.ok(r.body.models["<script>"]);
    assert.equal(r.body.models["<script>"].provider, "other");
    assert.equal(Object.getPrototypeOf(r.body.models), Object.prototype, "JSON stays a plain object");
    assert.equal((await get("/api/v1/pricing")).body.catalog.length, pricingCatalog().length);
  });
});

test("server pricing: re-pricing a model's recorded tokens reproduces its billed cost", async () => {
  const now = Date.now();
  const ev = (id, model, extra) => ({ request_id: id, message_id: id, ts: now - 60000, account_id: "a@x", client: "claude-code", project: "p", raw_model: model, ...extra });
  await withServer(async ({ get, ingest }) => {
    await ingest([
      ev("1", "claude-opus-5-5", { input_tokens: 12000, output_tokens: 3400, cache_read_tokens: 90000, cache_create_5m_tokens: 1500, cache_create_1h_tokens: 700, thinking_tokens: 900 }),
      ev("2", "claude-opus-5-5", { input_tokens: 800, output_tokens: 100 }),
      ev("3", "gemini-2.5-pro", { input_tokens: 5000, output_tokens: 2000, cache_read_tokens: 3000, provider: "gemini", client: "gemini-cli" }),
    ]);
    const dash = (await get("/api/v1/dashboard?range=today")).body;
    const models = dash.byModel.map((r) => `${r.key}@${r.provider}`).join(",");
    const pricing = (await get(`/api/v1/pricing?models=${encodeURIComponent(models)}`)).body;
    assert.equal(dash.byModel.length, 2);
    for (const r of dash.byModel) {
      close(S.costFor(S.tokenMix(r), pricing.models[r.key]), r.cost_usd, 1e-7);
      const same = S.simulate({ mix: S.tokenMix(r), actualCost: r.cost_usd, sourceRate: pricing.models[r.key], targetRate: pricing.models[r.key] });
      close(same.saving, 0, 1e-7);
    }
  });
});

// ================================================================ the running app

const MODELS = {
  byModel: [
    row("claude-opus-5-5", { provider: "claude", providers: ["claude"], input_tokens: 200000, output_tokens: 50000, cache_read_tokens: 1000000, cache_write_tokens: 50000, cache_create_5m_tokens: 40000, cache_create_1h_tokens: 10000, thinking_tokens: 20000, total_tokens: 1300000, cost_usd: 3.62 }),
    row("gpt-6.3-astra", { provider: "openai", providers: ["openai"], input_tokens: 10000, output_tokens: 2000, cache_read_tokens: 0, cache_write_tokens: 0, total_tokens: 12000, cost_usd: 0.05 }),
  ],
};

async function openSim(app) {
  app.$("simBtn").click();
  await flush(10);
}

test("app sim: the button opens a modal, loads prices once and focuses the source picker", async () => {
  await withApp({ over: MODELS, prefs: { currency: "USD" } }, async (app) => {
    await openSim(app);
    assert.equal(app.$("simDialogWrap").hidden, false);
    assert.equal(app.doc.activeElement, app.$("simSource"));
    const calls = app.calls.filter((c) => c.path === "/api/v1/pricing");
    assert.equal(calls.length, 1);
    assert.equal(calls[0].q.get("models"), "claude-opus-5-5@claude,gpt-6.3-astra@openai");
    assert.equal(app.$("simResult").hidden, false);
    assert.equal(app.$("simCopy").disabled, false);
    app.$("simClose").click();
    await openSim(app);
    assert.equal(app.calls.filter((c) => c.path === "/api/v1/pricing").length, 1, "cached while the model set is unchanged");
  });
});

test("app sim: defaults to the priciest model and the cheapest same-provider alternative", async () => {
  await withApp({ over: MODELS, prefs: { currency: "USD" } }, async (app) => {
    await openSim(app);
    assert.equal(app.$("simSource").value, "claude-opus-5-5");
    assert.deepEqual(app.$("simSource").options.map((o) => o.textContent), ["claude-opus-5-5 · $3.62", "gpt-6.3-astra · $0.050"]);
    const mix = S.tokenMix(MODELS.byModel[0]);
    const cheapest = pricingCatalog()
      .filter((c) => c.provider === "claude" && c.id !== "claude-opus-5.5")
      .sort((a, b) => S.costFor(mix, a) - S.costFor(mix, b))[0];
    assert.equal(app.$("simTarget").value, cheapest.id);
    const groups = app.$("simTarget").querySelectorAll("optgroup").map((g) => g.getAttribute("label"));
    assert.ok(groups.includes("Claude (Anthropic)") && groups.includes("Gemini (Google / Antigravity)"));
  });
});

test("app sim: figures match the pure simulation for the chosen scenario", async () => {
  await withApp({ over: MODELS, prefs: { currency: "USD" } }, async (app) => {
    await openSim(app);
    const sc = app.mod.simScenario();
    const expected = S.simulate({ mix: S.tokenMix(MODELS.byModel[0]), actualCost: 3.62, sourceRate: pricingFor("claude-opus-5-5", "claude"), targetRate: sc.target, ratio: 100, periodDays: sc.days });
    assert.deepEqual(sc.result, expected);
    const dd = app.$("simFacts").querySelectorAll("dd");
    assert.equal(dd[0].textContent, "$3.62");
    assert.equal(app.$("simFacts").querySelector("[data-tone=good]") != null, expected.saving > 0);
    assert.equal(app.$("simChart").getAttribute("aria-label"), `费用对比：当前 $3.62，切换后 ${dd[1].textContent}`);
    assert.match(app.$("simMix").textContent, /^参与模拟的 Token：输入 20 万，输出 5 万，缓存读取 100 万，缓存写入 5 万，推理 2 万$/);
  });
});

test("app sim: the ratio slider re-prices live and is clamped to 10–100", async () => {
  await withApp({ over: MODELS, prefs: { currency: "USD" } }, async (app) => {
    await openSim(app);
    const slider = app.$("simRatio");
    assert.deepEqual([slider.getAttribute("min"), slider.getAttribute("max"), slider.getAttribute("step")], ["10", "100", "5"]);
    slider.value = "40";
    slider.dispatchEvent(new (await import("./fixtures/mini-dom.mjs")).Event("input"));
    assert.equal(app.$("simRatioOut").textContent, "40%");
    assert.equal(app.$("simRatioHelp").textContent, "把源模型 40% 的流量换成目标模型");
    assert.equal(app.mod.simScenario().result.ratio, 40);
    slider.value = "3";
    slider.dispatchEvent(new (await import("./fixtures/mini-dom.mjs")).Event("input"));
    assert.equal(app.$("simRatioOut").textContent, "10%");
  });
});

test("app sim: picking a cross-provider target and another source recalculates", async () => {
  const { Event } = await import("./fixtures/mini-dom.mjs");
  await withApp({ over: MODELS, prefs: { currency: "USD" } }, async (app) => {
    await openSim(app);
    const gem = pricingCatalog().find((c) => c.id === "gemini-2.5-flash");
    app.$("simTarget").value = gem.id;
    app.$("simTarget").dispatchEvent(new Event("change"));
    close(app.mod.simScenario().result.after, S.costFor(S.tokenMix(MODELS.byModel[0]), gem), 1e-6);
    assert.match(app.$("simRates").textContent, /^Gemini 2\.5 Flash 单价（每百万 Token）：输入 \$/);
    app.$("simSource").value = "gpt-6.3-astra";
    app.$("simSource").dispatchEvent(new Event("change"));
    assert.equal(app.mod.simScenario().row.key, "gpt-6.3-astra");
    assert.equal(app.$("simTarget").value, gem.id, "the chosen target is kept");
  });
});

test("app sim: zero-cache rows and reasoning are explained, not double counted", async () => {
  await withApp({ over: { byModel: [row("o-reasoner", { provider: "openai", input_tokens: 0, output_tokens: 40000, cache_read_tokens: 0, cache_write_tokens: 0, thinking_tokens: 40000, total_tokens: 40000, cost_usd: 0.4 })] } }, async (app) => {
    await openSim(app);
    assert.match(app.$("simMix").textContent, /缓存读取 0，缓存写入 0，推理 4 万/);
    assert.ok(app.$("simResult").textContent.includes("推理 Token 已包含在输出 Token 中"));
  });
});

test("app sim: Esc and the backdrop close it, restore focus and other shortcuts are suspended", async () => {
  await withApp({ over: MODELS }, async (app) => {
    app.$("simBtn").focus();
    await openSim(app);
    const tab = app.$("drillTabs").querySelector("[aria-selected=true]").id;
    app.press("2");
    assert.equal(app.$("drillTabs").querySelector("[aria-selected=true]").id, tab, "shortcuts are off while modal");
    app.press("Escape");
    assert.equal(app.$("simDialogWrap").hidden, true);
    assert.equal(app.doc.activeElement, app.$("simBtn"));
    await openSim(app);
    app.$("simDialogWrap").click();
    assert.equal(app.$("simDialogWrap").hidden, true);
  });
});

test("app sim: the m shortcut opens it; Tab stays inside the dialog", async () => {
  await withApp({ over: MODELS }, async (app) => {
    app.press("m", {}, app.doc.body);
    await flush(10);
    assert.equal(app.$("simDialogWrap").hidden, false);
    app.$("simCopy").focus();
    app.press("Tab", {}, app.$("simCopy"));
    assert.equal(app.doc.activeElement, app.$("simClose"), "wraps to the first control");
    app.press("Tab", { shiftKey: true }, app.$("simClose"));
    assert.equal(app.doc.activeElement, app.$("simCopy"));
  });
});

test("app sim: copy puts a Markdown conclusion on the clipboard", async () => {
  const copied = [];
  await withApp({ over: MODELS, prefs: { currency: "USD" }, clipboard: { writeText: async (s) => copied.push(s) } }, async (app) => {
    await openSim(app);
    app.$("simCopy").click();
    await flush();
    assert.equal(copied.length, 1);
    assert.match(copied[0], /^## 模型切换成本模拟\n\n- 范围：今天（2026-12-15）\n- 切换：claude-opus-5-5 → /);
    assert.equal(app.$("simMsg").textContent, "已复制模拟结论");
    assert.equal(app.$("simMd").hidden, true);
  });
});

test("app sim: without clipboard access the conclusion is shown selected", async () => {
  await withApp({ over: MODELS, clipboard: { writeText: async () => Promise.reject(new Error("denied")) } }, async (app) => {
    await openSim(app);
    app.$("simCopy").click();
    await flush();
    assert.equal(app.$("simMd").hidden, false);
    assert.equal(app.doc.activeElement, app.$("simMd"));
    assert.match(app.$("simMd").value, /^## 模型切换成本模拟/);
    assert.equal(app.$("simMsg").textContent, "浏览器没有允许自动复制，已选中结论文本。");
  });
});

test("app sim: a failing price table degrades to a message", async () => {
  await withApp({ over: MODELS, pricing: () => res(500, { ok: false, error: "boom" }) }, async (app) => {
    await openSim(app);
    assert.equal(app.$("simStatus").textContent, "价目表暂不可用，稍后再试。");
    assert.equal(app.$("simResult").hidden, true);
    assert.equal(app.$("simCopy").disabled, true);
  });
});

test("app sim: an expired session on the price table returns to the login screen", async () => {
  await withApp({ over: MODELS, pricing: () => res(401, { ok: false }) }, async (app) => {
    await openSim(app);
    assert.equal(app.$("loginView").hidden, false);
  });
});

test("app sim: no model usage in range shows an explanation", async () => {
  await withApp({ over: { byModel: [] } }, async (app) => {
    await openSim(app);
    assert.equal(app.$("simStatus").textContent, "当前范围没有可模拟的模型用量。");
    assert.equal(app.$("simResult").hidden, true);
    assert.equal(app.calls.filter((c) => c.path === "/api/v1/pricing").length, 0);
  });
});

test("app sim: hostile model names and catalogue entries stay inert text", async () => {
  const evilRow = row(XSS, { label: `${XSS}[x](javascript:1)`, provider: "other", cost_usd: 9 });
  await withApp(
    {
      over: { byModel: [evilRow] },
      pricing: (q) => {
        const b = pricingBody(q);
        b.catalog = [{ id: "evil", display: `<b onmouseover=alert(1)>evil</b>`, provider: "claude", input: 1, output: 2, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0 }, ...b.catalog];
        return b;
      },
      clipboard: { writeText: async () => {} },
    },
    async (app) => {
      await openSim(app);
      assert.equal(app.doc.querySelectorAll("img").length, 0);
      assert.equal(app.doc.querySelectorAll("script").length, 0);
      assert.equal(app.doc.querySelectorAll("#simDialog b").length, 0);
      assert.ok(app.$("simSource").options[0].textContent.startsWith(XSS));
      app.$("simTarget").value = "evil";
      app.$("simTarget").dispatchEvent(new (await import("./fixtures/mini-dom.mjs")).Event("change"));
      const md = app.$("simMd").value;
      assert.doesNotMatch(md, /(^|[^\\])<(img|script|b )/);
      assert.doesNotMatch(md, /(^|[^\\])\[x\]\(/);
    },
  );
});

test("app sim: reloading with a different model set refetches prices and re-renders", async () => {
  await withApp({ over: MODELS }, async (app) => {
    await openSim(app);
    app.pick("rangeSeg", "7 天");
    await flush(10);
    const calls = app.calls.filter((c) => c.path === "/api/v1/pricing");
    assert.equal(calls.length, 1, "same models → same price request");
    assert.equal(app.$("simResult").hidden, false);
  });
  let n = 0;
  await withApp({ dashboard: (q) => makeDashboard(q, n++ ? { byModel: [MODELS.byModel[1]] } : MODELS) }, async (app) => {
    await openSim(app);
    app.$("refreshBtn").click();
    await flush(10);
    assert.equal(app.calls.filter((c) => c.path === "/api/v1/pricing").length, 2);
    assert.equal(app.$("simSource").value, "gpt-6.3-astra");
  });
});

test("app sim: annualisation uses the view span (7 days → ×365/7)", async () => {
  await withApp({ over: MODELS, search: "?range=7d" }, async (app) => {
    await openSim(app);
    const sc = app.mod.simScenario();
    assert.equal(sc.days, 7);
    close(sc.result.annual, (sc.result.saving * 365) / 7, 1e-5);
    assert.match(app.$("simFacts").textContent, /按当前范围 7 天的用量线性外推到 365 天/);
  });
  await withApp({ over: MODELS, search: "?day=2026-12-10" }, async (app) => {
    await openSim(app);
    assert.equal(app.mod.simScenario().days, 1);
  });
});

test("app sim: fully English after switching language, with no Chinese left", async () => {
  await withApp({ over: MODELS, prefs: { currency: "USD" } }, async (app) => {
    await openSim(app);
    app.$("langSeg").querySelectorAll("button")[1].click();
    await flush();
    const dlg = app.$("simDialogWrap");
    const texts = [];
    (function walk(n) {
      if (n.nodeType === 3) texts.push(n.textContent);
      for (const a of ["aria-label", "title", "label"]) if (n.getAttribute?.(a)) texts.push(n.getAttribute(a));
      for (const c of n.childNodes || []) walk(c);
    })(dlg);
    texts.push(app.$("simMd").value);
    assert.deepEqual(texts.filter((x) => CJK.test(x)), []);
    assert.equal(app.$("simTitle").textContent, "Model switch cost simulator");
    assert.equal(app.$("simFacts").querySelector("dt").textContent, "Current cost");
    assert.match(app.$("simMd").value, /^## Model switch cost simulation\n\n- Range: Today \(2026-12-15\)/);
  });
});

test("app sim: listed in keyboard help and opens only when data is loaded", async () => {
  await withApp({ over: MODELS }, async (app) => {
    assert.ok(app.$("shortcutList").textContent.includes("打开成本模拟"));
    assert.equal(app.$("simBtn").getAttribute("aria-keyshortcuts"), "m");
  });
  await withApp({ status: { authenticated: false } }, async (app) => {
    app.$("simBtn").click();
    await flush();
    assert.equal(app.$("simDialogWrap").hidden, true);
  });
});

test("server time fixture sanity", () => {
  assert.equal(new Date(SERVER_TIME).toISOString(), "2026-12-15T01:30:00.000Z");
});
