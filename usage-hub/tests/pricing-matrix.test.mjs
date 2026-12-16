// Pricing matrix: per-model list rates, long-context tiers, cache write buckets,
// float precision, numeric stability and fallback matching for src/pricing.mjs.
import assert from "node:assert/strict";
import test from "node:test";

import {
  PROVIDER_META,
  calculateCostUsd,
  getModelRate,
  getProviderLabel,
  normalizeModel,
  normalizeProvider,
  round8,
} from "../src/pricing.mjs";

const M = 1_000_000;

// [rawModel, canonical, provider, input, output, cacheRead, cacheWrite5m, cacheWrite1h, isFallback]
const MATRIX = [
  // --- Anthropic Claude ---
  ["claude-fable-5-2", "claude-fable-5-2", "claude", 8, 40, 0.2, 10, 16, false],
  ["claude-opus-5-5", "claude-opus-5-5", "claude", 4, 20, 0.2, 5, 8, false],
  ["claude-opus-5.5", "claude-opus-5-5", "claude", 4, 20, 0.2, 5, 8, false],
  ["claude-sonnet-5-5-20261101", "claude-sonnet-5-5", "claude", 2, 10, 0.1, 2.5, 4, false],
  ["claude-opus-4-7", "claude-opus-4-7", "claude", 5, 25, 0.5, 6.25, 10, false],
  ["claude-opus-4-6", "claude-opus-4-6", "claude", 5, 25, 0.5, 6.25, 10, false],
  ["claude-opus-4-5-20251101", "claude-opus-4-5", "claude", 5, 25, 0.5, 6.25, 10, false],
  ["claude-opus-4.5", "claude-opus-4-5", "claude", 5, 25, 0.5, 6.25, 10, false],
  ["claude-opus-4-1-20250805", "claude-opus-4-1", "claude", 15, 75, 1.5, 18.75, 30, false],
  ["claude-opus-4-20250514", "claude-opus-4", "claude", 15, 75, 1.5, 18.75, 30, false],
  ["claude-3-opus-20240229", "claude-3-opus", "claude", 15, 75, 1.5, 18.75, 30, false],
  ["claude-sonnet-4-6", "claude-sonnet-4-6", "claude", 3, 15, 0.3, 3.75, 6, false],
  ["claude-sonnet-4-5-20250929", "claude-sonnet-4-5", "claude", 3, 15, 0.3, 3.75, 6, false],
  ["claude-sonnet-4-20250514", "claude-sonnet-4", "claude", 3, 15, 0.3, 3.75, 6, false],
  ["claude-3-7-sonnet-20250219", "claude-3-7-sonnet", "claude", 3, 15, 0.3, 3.75, 6, false],
  ["claude-3-5-sonnet-20241022", "claude-3-5-sonnet", "claude", 3, 15, 0.3, 3.75, 6, false],
  ["claude-3.5-sonnet", "claude-3-5-sonnet", "claude", 3, 15, 0.3, 3.75, 6, false],
  ["claude-haiku-4-5-20251001", "claude-haiku-4-5", "claude", 1, 5, 0.1, 1.25, 2, false],
  ["claude-3-5-haiku-20241022", "claude-3-5-haiku", "claude", 0.8, 4, 0.08, 1, 1.6, false],
  ["claude-3.5-haiku", "claude-3-5-haiku", "claude", 0.8, 4, 0.08, 1, 1.6, false],
  ["claude-3-haiku-20240307", "claude-3-haiku", "claude", 0.25, 1.25, 0.03, 0.3, 0.5, false],
  ["claude-instant-9", "claude-instant-9", "claude", 3, 15, 0.3, 3.75, 6, true],
  // Bedrock / Vertex / OpenRouter / Claude Code [1m] spellings
  ["us.anthropic.claude-opus-4-5-20251101-v1:0", "claude-opus-4-5", "claude", 5, 25, 0.5, 6.25, 10, false],
  ["anthropic.claude-3-haiku-20240307-v1:0", "claude-3-haiku", "claude", 0.25, 1.25, 0.03, 0.3, 0.5, false],
  ["global.anthropic.claude-sonnet-4-5-20250929-v1:0", "claude-sonnet-4-5", "claude", 3, 15, 0.3, 3.75, 6, false],
  ["claude-sonnet-4@20250514", "claude-sonnet-4", "claude", 3, 15, 0.3, 3.75, 6, false],
  ["anthropic/claude-3.7-sonnet:thinking", "claude-3-7-sonnet", "claude", 3, 15, 0.3, 3.75, 6, false],
  ["claude-sonnet-4-5-20250929[1m]", "claude-sonnet-4-5", "claude", 3, 15, 0.3, 3.75, 6, false],
  ["remote-magpie/claude/claude-opus-5-5", "claude-opus-5-5", "claude", 4, 20, 0.2, 5, 8, false],

  // --- OpenAI ---
  ["gpt-6.3-astra", "gpt-6.3-astra", "openai", 2, 10, 0.1, 0, 0, false],
  ["codex/gpt-6.2-sol", "gpt-6.2-sol", "openai", 2, 10, 0.1, 0, 0, false],
  ["gpt-5.4", "gpt-5.4", "openai", 2.5, 15, 0.25, 0, 0, false],
  ["gpt-5.4-mini", "gpt-5.4-mini", "openai", 0.75, 4.5, 0.075, 0, 0, false],
  ["gpt-5.4-nano", "gpt-5.4-nano", "openai", 0.2, 1.25, 0.02, 0, 0, false],
  ["gpt-5.3-codex", "gpt-5.3-codex", "openai", 1.75, 14, 0.18, 0, 0, false],
  ["gpt-5.2", "gpt-5.2", "openai", 1.75, 14, 0.18, 0, 0, false],
  ["gpt-5.2-pro", "gpt-5.2-pro", "openai", 21, 168, 21, 0, 0, false],
  ["gpt-5-pro-2025-10-06", "gpt-5-pro", "openai", 15, 120, 15, 0, 0, false],
  ["gpt-5.1-codex-max", "gpt-5.1-codex-max", "openai", 1.25, 10, 0.125, 0, 0, false],
  ["gpt-5.1-codex-mini", "gpt-5.1-codex-mini", "openai", 0.25, 2, 0.025, 0, 0, false],
  ["gpt-5-codex", "gpt-5-codex", "openai", 1.25, 10, 0.125, 0, 0, false],
  ["gpt-5", "gpt-5", "openai", 1.25, 10, 0.125, 0, 0, false],
  ["gpt-5-mini-2025-08-07", "gpt-5-mini", "openai", 0.25, 2, 0.025, 0, 0, false],
  ["gpt-5-nano", "gpt-5-nano", "openai", 0.05, 0.4, 0.005, 0, 0, false],
  ["codex-mini-latest", "codex-mini-latest", "openai", 1.5, 6, 0.375, 0, 0, false],
  ["gpt-4.1-2025-04-14", "gpt-4.1", "openai", 2, 8, 0.5, 0, 0, false],
  ["gpt-4.1-mini", "gpt-4.1-mini", "openai", 0.4, 1.6, 0.1, 0, 0, false],
  ["gpt-4.1-nano", "gpt-4.1-nano", "openai", 0.1, 0.4, 0.025, 0, 0, false],
  ["gpt-4o-2024-08-06", "gpt-4o", "openai", 2.5, 10, 1.25, 0, 0, false],
  ["gpt-4o-mini", "gpt-4o-mini", "openai", 0.15, 0.6, 0.075, 0, 0, false],
  ["chatgpt-4o-latest", "chatgpt-4o-latest", "openai", 5, 15, 5, 0, 0, false],
  ["gpt-4-turbo-2024-04-09", "gpt-4-turbo", "openai", 10, 30, 10, 0, 0, false],
  ["gpt-4-0613", "gpt-4-0613", "openai", 30, 60, 30, 0, 0, false],
  ["gpt-3.5-turbo-0125", "gpt-3.5-turbo-0125", "openai", 0.5, 1.5, 0.5, 0, 0, false],
  ["o4-mini", "o4-mini", "openai", 1.1, 4.4, 0.275, 0, 0, false],
  ["o3-mini", "o3-mini", "openai", 1.1, 4.4, 0.55, 0, 0, false],
  ["o1-mini", "o1-mini", "openai", 1.1, 4.4, 0.55, 0, 0, false],
  ["o3-pro", "o3-pro", "openai", 20, 80, 20, 0, 0, false],
  ["o3", "o3", "openai", 2, 8, 0.5, 0, 0, false],
  ["o1-pro", "o1-pro", "openai", 150, 600, 150, 0, 0, false],
  ["o1-2024-12-17", "o1", "openai", 15, 60, 7.5, 0, 0, false],
  ["gpt-oss-120b", "gpt-oss-120b", "openai", 2, 10, 0.2, 0, 0, true],

  // --- Google Gemini / Antigravity ---
  ["gemini-4-neon-xhigh", "gemini-4-neon-xhigh", "gemini", 2.5, 15, 0.25, 0, 0, false],
  ["gemini-4-hydrogen", "gemini-4-hydrogen", "gemini", 0.5, 3, 0.05, 0, 0, false],
  ["gemini-4-ultra", "gemini-4-ultra", "gemini", 2, 12, 0.2, 0, 0, false],
  ["antigravity/gemini-3.8-flash", "gemini-3.8-flash", "gemini", 0.5, 3, 0.05, 0, 0, false],
  ["gemini-3-pro-preview", "gemini-3-pro-preview", "gemini", 2, 12, 0.2, 0, 0, false],
  ["models/gemini-2.5-pro", "gemini-2.5-pro", "gemini", 1.25, 10, 0.125, 0, 0, false],
  ["gemini-2.5-flash", "gemini-2.5-flash", "gemini", 0.3, 2.5, 0.03, 0, 0, false],
  ["gemini-2.5-flash-lite", "gemini-2.5-flash-lite", "gemini", 0.1, 0.4, 0.01, 0, 0, false],
  ["gemini-2.0-flash-lite", "gemini-2.0-flash-lite", "gemini", 0.075, 0.3, 0.01875, 0, 0, false],
  ["gemini-2.0-flash-001", "gemini-2.0-flash-001", "gemini", 0.1, 0.4, 0.025, 0, 0, false],
  ["gemini-1.5-pro-002", "gemini-1.5-pro-002", "gemini", 1.25, 5, 0.3125, 0, 0, false],
  ["gemini-1.5-flash", "gemini-1.5-flash", "gemini", 0.075, 0.3, 0.01875, 0, 0, false],
  ["gemini-exp-1206", "gemini-exp-1206", "gemini", 1.25, 10, 0.125, 0, 0, true],
  ["gemini-antigravity", "gemini-antigravity", "gemini", 1.25, 10, 0.125, 0, 0, true],

  // --- Third-party ---
  ["kimi-k2", "kimi-k2", "moonshot", 0.6, 2.5, 0.15, 0, 0, false],
  ["k3.1", "k3.1", "moonshot", 0.6, 2.5, 0.15, 0, 0, false],
  ["grok-4", "grok-4", "xai", 3, 15, 0.75, 0, 0, false],
  ["minimax-m2", "minimax-m2", "minimax", 0.3, 1.2, 0.03, 0, 0, false],
  ["glm-4.6", "glm-4.6", "zhipu", 0.5, 2, 0.1, 0, 0, false],
  ["deepseek-chat", "deepseek-chat", "deepseek", 0.28, 0.42, 0.028, 0, 0, false],
  ["openrouter/deepseek/deepseek-reasoner:free", "deepseek-reasoner", "deepseek", 0.28, 0.42, 0.028, 0, 0, false],

  // --- system / unknown ---
  ["<synthetic>", "<synthetic>", "system", 0, 0, 0, 0, 0, false],
  ["unknown", "unknown", "system", 0, 0, 0, 0, 0, false],
  ["", "unknown", "system", 0, 0, 0, 0, 0, false],
  ["mystery-9-mega", "mystery-9-mega", "other", 3, 15, 0.3, 3.75, 6, true],
];

for (const [raw, canonical, provider, input, output, cacheRead, cw5, cw1, isFallback] of MATRIX) {
  test(`matrix: ${raw || "(empty)"} -> ${canonical} @ ${provider}`, () => {
    // Prompt-side probes use 100k tokens so long-context models stay below their tier threshold
    const P = 100_000;
    const base = calculateCostUsd({ model: raw, inputTokens: P });
    assert.equal(base.canonicalModel, canonical);
    assert.equal(base.provider, provider);
    assert.equal(base.isFallback, isFallback);
    assert.equal(base.pricingTier, "standard");
    assert.equal(base.costUsd, round8(input / 10), "input $/M");
    assert.equal(calculateCostUsd({ model: raw, outputTokens: M }).costUsd, output, "output $/M");
    assert.equal(calculateCostUsd({ model: raw, cacheReadTokens: P }).costUsd, round8(cacheRead / 10), "cache read $/M");
    assert.equal(calculateCostUsd({ model: raw, cacheCreate5mTokens: 100_000 }).costUsd, round8(cw5 / 10), "5m write");
    assert.equal(calculateCostUsd({ model: raw, cacheCreate1hTokens: 100_000 }).costUsd, round8(cw1 / 10), "1h write");
    assert.ok(PROVIDER_META[provider], `provider ${provider} has metadata`);
  });
}

test("matrix covers at least 50 distinct model spellings", () => {
  assert.ok(MATRIX.length >= 50, `${MATRIX.length}`);
});

// ---------- cache write buckets ----------

test("ephemeral 1h cache writes cost 2x base input, 5m writes 1.25x, reads <= 0.1x for every Claude rule", () => {
  for (const [raw, , provider, input, , cacheRead, cw5, cw1, isFallback] of MATRIX) {
    if (provider !== "claude" || isFallback) continue;
    // Claude 3 Haiku is a published exception: $0.30 5m write / $0.03 read on a $0.25 base
    if (raw.includes("claude-3-haiku")) continue;
    assert.equal(round8(cw5), round8(input * 1.25), `${raw} 5m`);
    assert.equal(round8(cw1), round8(input * 2), `${raw} 1h`);
    assert.ok(cacheRead > 0 && cacheRead <= input * 0.1 + 1e-9, `${raw} read <= 10% of input`);
  }
});

test("native Claude Code list cost reproduces mixed 5m+1h+read usage", () => {
  const r = calculateCostUsd({
    model: "claude-opus-4-5",
    inputTokens: 12,
    outputTokens: 3456,
    cacheReadTokens: 45_678,
    cacheCreate5mTokens: 1234,
    cacheCreate1hTokens: 5678,
  });
  // (12*5 + 3456*25 + 45678*0.5 + 1234*6.25 + 5678*10) / 1e6
  assert.equal(r.costUsd, 0.1737915);
});

// ---------- long-context tiers ----------

test("Sonnet 4.x prompt > 200k switches the whole request to long-context rates", () => {
  const below = calculateCostUsd({ model: "claude-sonnet-4-5", inputTokens: 200_000, outputTokens: 1000 });
  assert.equal(below.pricingTier, "standard");
  assert.equal(below.costUsd, 0.615);
  const above = calculateCostUsd({ model: "claude-sonnet-4-5", inputTokens: 200_001, outputTokens: 1000 });
  assert.equal(above.pricingTier, "long_context");
  assert.equal(above.costUsd, round8((200_001 * 6 + 1000 * 22.5) / M));
  assert.match(above.pricingDisplay, />200k context/);
});

test("long-context threshold counts cache reads and cache writes as prompt tokens", () => {
  const r = calculateCostUsd({
    model: "claude-sonnet-4-6",
    inputTokens: 10,
    cacheReadTokens: 180_000,
    cacheCreate5mTokens: 10_000,
    cacheCreate1hTokens: 10_000,
    outputTokens: 100,
  });
  assert.equal(r.pricingTier, "long_context");
  assert.equal(r.costUsd, round8((10 * 6 + 180_000 * 0.6 + 10_000 * 7.5 + 10_000 * 12 + 100 * 22.5) / M));
});

test("Opus 4.6 long-context tier; Opus 4.5 has none", () => {
  const o46 = calculateCostUsd({ model: "claude-opus-4-6", inputTokens: 300_000, outputTokens: 10_000 });
  assert.equal(o46.costUsd, round8((300_000 * 10 + 10_000 * 37.5) / M));
  const o45 = calculateCostUsd({ model: "claude-opus-4-5", inputTokens: 300_000, outputTokens: 10_000 });
  assert.equal(o45.pricingTier, "standard");
  assert.equal(o45.costUsd, 1.75);
});

test("Gemini 2.5 Pro / 3 Pro / 1.5 Pro long-context tiers", () => {
  assert.equal(calculateCostUsd({ model: "gemini-2.5-pro", inputTokens: 250_000, outputTokens: 1000 }).costUsd, round8((250_000 * 2.5 + 1000 * 15) / M));
  assert.equal(calculateCostUsd({ model: "gemini-3-pro-preview", inputTokens: 250_000, cacheReadTokens: 50_000 }).costUsd, round8((250_000 * 4 + 50_000 * 0.4) / M));
  assert.equal(calculateCostUsd({ model: "gemini-1.5-pro", inputTokens: 128_001 }).costUsd, round8((128_001 * 2.5) / M));
  assert.equal(calculateCostUsd({ model: "gemini-2.5-flash", inputTokens: 900_000 }).pricingTier, "standard");
  assert.equal(calculateCostUsd({ model: "gemini-3-flash", inputTokens: 900_000 }).pricingTier, "standard");
});

// ---------- precision & stability ----------

test("round8 rounds binary-float ties correctly and handles exponent notation", () => {
  assert.equal(round8(1.5e-8), 2e-8);
  assert.equal(round8(7.5e-8), 8e-8);
  assert.equal(round8(2.675e-6), 0.00000268);
  assert.equal(round8(0.1 + 0.2), 0.3);
  assert.equal(round8(1e-320), 0);
  assert.equal(round8(-0), 0);
  assert.ok(Object.is(round8(-1e-12), 0));
  assert.equal(round8(1e21), 1e21);
  for (const bad of [NaN, Infinity, -Infinity, "x", undefined, {}]) assert.equal(round8(bad), 0);
});

test("cost of a single token is exact to 1e-8 for sub-cent rates", () => {
  assert.equal(calculateCostUsd({ model: "gpt-5-nano", cacheReadTokens: 3 }).costUsd, round8(0.015 / M));
  assert.equal(calculateCostUsd({ model: "gemini-1.5-flash", cacheReadTokens: 4 }).costUsd, 8e-8);
  assert.equal(calculateCostUsd({ model: "claude-3-haiku", inputTokens: 1 }).costUsd, 2.5e-7);
});

test("summing per-event costs matches aggregate cost within 1e-8 per event (no drift)", () => {
  let sum = 0;
  let inp = 0;
  let out = 0;
  for (let i = 1; i <= 1000; i++) {
    const a = 37 * i;
    const b = 11 * i;
    inp += a;
    out += b;
    sum += calculateCostUsd({ model: "gpt-4o-mini", inputTokens: a, outputTokens: b }).costUsd;
  }
  const agg = calculateCostUsd({ model: "gpt-4o-mini", inputTokens: inp, outputTokens: out }).costUsd;
  assert.ok(Math.abs(sum - agg) <= 1000 * 1e-8, `${sum} vs ${agg}`);
});

test("zero, negative, NaN, Infinity and string token inputs never produce NaN/negative/Infinity", () => {
  for (const v of [0, -1, -Infinity, NaN, Infinity, "abc", null, undefined, {}]) {
    const r = calculateCostUsd({ model: "claude-opus-4-5", inputTokens: v, outputTokens: v, cacheReadTokens: v, cacheCreate5mTokens: v, cacheCreate1hTokens: v });
    assert.equal(r.costUsd, 0, String(v));
  }
  // Infinity in one field must not zero the others (it used to collapse the whole cost to 0)
  assert.equal(calculateCostUsd({ model: "claude-opus-4-5", inputTokens: Infinity, outputTokens: M }).costUsd, 25);
  assert.equal(calculateCostUsd({ model: "claude-opus-4-5", outputTokens: "1000000" }).costUsd, 25);
});

test("very large token counts stay finite and linear", () => {
  const big = 100_000_000_000;
  const r = calculateCostUsd({ model: "claude-fable-5-2", outputTokens: big });
  assert.equal(r.costUsd, 4_000_000);
  const r2 = calculateCostUsd({ model: "o1-pro", inputTokens: big, outputTokens: big, cacheReadTokens: big });
  assert.ok(Number.isFinite(r2.costUsd));
  assert.equal(r2.costUsd, (150 + 600 + 150) * 100_000);
});

test("calculateCostUsd is deterministic and does not depend on argument object identity", () => {
  const args = { model: "gpt-5.4", inputTokens: 12345, outputTokens: 678, cacheReadTokens: 9 };
  assert.deepEqual(calculateCostUsd(args), calculateCostUsd({ ...args }));
});

// ---------- fallback matching ----------

test("unknown models use provider hint fallback, then global fallback", () => {
  const hinted = getModelRate("brand-new-xyz", "anthropic");
  assert.equal(hinted.provider, "claude");
  assert.equal(hinted.matchedBy, "provider_fallback");
  assert.equal(getModelRate("brand-new-xyz", "google").provider, "gemini");
  assert.equal(getModelRate("brand-new-xyz", "codex").provider, "openai");
  const global = getModelRate("brand-new-xyz", "nonexistent-provider");
  assert.equal(global.provider, "other");
  assert.equal(global.matchedBy, "global_fallback");
  assert.equal(getModelRate("claude-opus-4-5").matchedBy, "exact_prefix");
  assert.equal(getModelRate("claude-mystery").matchedBy, "provider_fallback");
});

test("model name match beats a conflicting provider hint", () => {
  const r = calculateCostUsd({ model: "claude-haiku-4-5", providerHint: "openai", inputTokens: M });
  assert.equal(r.provider, "claude");
  assert.equal(r.costUsd, 1);
});

test("normalizeModel is idempotent and case-insensitive", () => {
  for (const [raw] of MATRIX) {
    const once = normalizeModel(raw);
    assert.equal(normalizeModel(once), once, raw);
    assert.equal(normalizeModel(String(raw).toUpperCase()), once, `upper ${raw}`);
  }
  assert.equal(normalizeModel(null), "unknown");
  assert.equal(normalizeModel("  "), "unknown");
  assert.equal(normalizeModel("SYNTHETIC"), "<synthetic>");
  assert.equal(normalizeModel("group/auto-claude-opus-5-5"), "claude-opus-5-5");
});

test("normalizeModel keeps non-Claude dotted versions intact", () => {
  assert.equal(normalizeModel("gpt-5.4-mini"), "gpt-5.4-mini");
  assert.equal(normalizeModel("gemini-2.5-pro"), "gemini-2.5-pro");
  assert.equal(normalizeModel("glm-4.6"), "glm-4.6");
});

test("normalizeProvider aliases, case folding and labels", () => {
  assert.equal(normalizeProvider("Anthropic"), "claude");
  assert.equal(normalizeProvider(" GLM "), "zhipu");
  assert.equal(normalizeProvider("DeepSeek"), "deepseek");
  assert.equal(normalizeProvider("all"), "");
  assert.equal(normalizeProvider(null), "");
  assert.equal(normalizeProvider("x".repeat(50)).length, 32);
  assert.equal(normalizeProvider("toString"), "tostring");
  assert.equal(getProviderLabel("kimi"), "Moonshot (Kimi)");
  assert.equal(getProviderLabel(""), "Other Provider");
});
