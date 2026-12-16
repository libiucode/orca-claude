// Single-pass marker router vs legacy per-parser sniff chain: routing and emitted events must be
// identical field for field, including on adversarial text (shared quotes, escaped quotes,
// whitespace variants of composite markers, BOM, broken JSON, custom parsers in the chain).
import assert from "node:assert/strict";
import test from "node:test";
import {
  parseAntigravityTranscriptLine,
  parseAntigravityTranscriptObject,
  parseClaudeJsonlLine,
  parseClaudeJsonlObject,
  parseCodexJsonlLine,
  parseCodexJsonlObject,
  parseMagpieUsageLine,
  parseMagpieUsageObject,
  createAntigravityParserState,
  createCodexParserState,
} from "../src/parser.mjs";
import {
  MARKER_BITS,
  createAutoLineParser,
  detectLineFormat,
  detectLineFormatLegacy,
  registerBuiltinParsers,
  registerParser,
  scanLineMarkers,
  unregisterParser,
} from "../src/parsers/index.mjs";

const CTX = { deviceId: "router-test", fallbackTs: Date.parse("2026-12-01T00:00:00Z"), aiderUtcOffsetMinutes: 480 };

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const TS = "2026-12-03T04:05:06.000Z";
const SAMPLES = [
  JSON.stringify({ type: "assistant", timestamp: TS, sessionId: "s1", requestId: "req_1", cwd: "/home/u/proj", message: { id: "msg_1", model: "claude-sonnet-4-5", usage: { input_tokens: 10, output_tokens: 20, cache_read_input_tokens: 300, cache_creation_input_tokens: 40 } } }),
  JSON.stringify({ timestamp: TS, type: "turn_context", payload: { turn_id: "t1", model: "gpt-5.4" } }),
  JSON.stringify({ timestamp: TS, type: "token_usage_record", payload: { response_id: "r1", turn_id: "t1", usage: { input_tokens: 2000, cached_input_tokens: 500, output_tokens: 70, reasoning_output_tokens: 9 } } }),
  JSON.stringify({ type: "PLANNER_RESPONSE", step_index: 3, created_at: TS, model: "gemini-3-pro", input_tokens: 100, cache_read_tokens: 50, output_tokens: 30 }),
  JSON.stringify({ t: TS, agent: "kimi-cli", provider: "moonshot", model: "kimi-k2", in: 100, out: 30, cache_read: 9 }),
  JSON.stringify({ id: "m1", sessionID: "ses1", role: "assistant", modelID: "claude-opus-4-5", providerID: "anthropic", time: { created: Date.parse(TS) }, tokens: { input: 3, output: 2, reasoning: 1, cache: { read: 80, write: 3 } } }),
  JSON.stringify({ id: "chatcmpl-1", object: "chat.completion", created: 1764734706, model: "deepseek-chat", usage: { prompt_tokens: 500, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 100 } } }),
  JSON.stringify({ id: "resp_1", object: "response", created_at: 1764734706, model: "gpt-4.1", usage: { input_tokens: 50, output_tokens: 5, input_tokens_details: { cached_tokens: 10 } } }),
  JSON.stringify({ schema: "usagehub.v1", ts: TS, model: "gpt-4.1", client: "copilot", input_tokens: 40, output_tokens: 8, request_id: "cp-1" }),
  JSON.stringify({ timestamp: TS, model: "gpt-4.1", promptTokens: 400, completionTokens: 50, cachedTokens: 100 }),
  "# aider chat started at 2026-12-01 10:00:00",
  "> Main model: claude-3-5-sonnet-20241022 with diff edit format",
  "> Tokens: 12k sent, 2.5k cache hit, 300 received. Cost: $0.01 message, $0.10 session.",
  JSON.stringify({ type: "user", message: { role: "user", content: "noise" } }),
  "#### plain markdown noise",
];

const FRAGMENTS = [
  '"in"', '"agent"', '"usage"', '"message"', '"object":"response"', '"object": "response"', '"chat.completion',
  '"schema":"usagehub.v1"', '"schema": "usagehub.v1"', '"schema":"usagehub.v2"', '"tokens"', '"modelID"', '"step_index"',
  '"input_tokens"', '"output_tokens"', '"created_at"', '"prompt_tokens"', '"promptTokens"', '"completionTokens"',
  '"token_count"', '"session_meta"', '"turn_context"', '"token_usage_record"', '"input_tokens_details"',
  '"prompt_cache_hit_tokens"', '\\"', '"', '""', '{', '}', '[', ':', ',', ' ', '\t', '﻿', ' ', 'é', '😀',
  '> Tokens: 1k sent, 2 received.', '# aider chat started at 2026-12-01 10:00:00', 'Model: gpt-4o', '\\u0022in\\u0022',
];

function adversarial(seed, n) {
  const rnd = mulberry32(seed);
  const out = [];
  for (let i = 0; i < n; i++) {
    let s = rnd() < 0.6 ? SAMPLES[Math.floor(rnd() * SAMPLES.length)] : "";
    const k = 1 + Math.floor(rnd() * 6);
    for (let j = 0; j < k; j++) {
      const f = FRAGMENTS[Math.floor(rnd() * FRAGMENTS.length)];
      const p = Math.floor(rnd() * (s.length + 1));
      s = s.slice(0, p) + f + s.slice(p);
    }
    out.push(s);
  }
  return out;
}

function assertSameRun(lines, ctx = CTX) {
  const fast = createAutoLineParser(ctx);
  const legacy = createAutoLineParser(ctx, { router: "legacy" });
  let events = 0;
  for (const l of lines) {
    const a = fast(l);
    const b = legacy(l);
    assert.deepEqual(a, b, `events differ for line ${JSON.stringify(String(l)).slice(0, 200)}`);
    events += a.length;
  }
  assert.deepEqual(fast.stats, legacy.stats);
  assert.deepEqual(fast.states(), legacy.states());
  return { events, stats: fast.stats };
}

test("router: fast is the default, legacy is selectable, invalid router rejected", () => {
  assert.equal(createAutoLineParser(CTX).router, "fast");
  assert.equal(createAutoLineParser(CTX, { router: "legacy" }).router, "legacy");
  assert.throws(() => createAutoLineParser(CTX, { router: "turbo" }), TypeError);
});

test("router: every canonical sample routes identically and emits identical events", () => {
  for (const l of SAMPLES) assert.equal(detectLineFormat(l), detectLineFormatLegacy(l), l);
  const { events } = assertSameRun(SAMPLES);
  assert.ok(events >= 10);
});

test("router: expected ids for canonical samples", () => {
  const ids = SAMPLES.map((l) => detectLineFormat(l));
  assert.deepEqual(ids, [
    "claude-code", "codex", "codex", "antigravity", "magpie", "opencode", "openai-compat", "openai-compat",
    "usagehub-ndjson", "usagehub-ndjson", "aider", "aider", "aider", null, null,
  ]);
});

for (const seed of [1, 2, 3, 4, 5, 6, 7, 8]) {
  test(`router: 2,500 adversarial lines (seed ${seed}) route and parse identically`, () => {
    const lines = adversarial(seed, 2500);
    for (const l of lines) assert.equal(detectLineFormat(l), detectLineFormatLegacy(l), JSON.stringify(l));
    assertSameRun(lines);
  });
}

test("scanLineMarkers: each marker sets exactly its bit", () => {
  const cases = {
    OBJ_RESPONSE: '"object":"response"', SCHEMA: '"schema":"usagehub.v1"', CODEX: '"token_count"',
    PROMPT_TOKENS_CC: '"promptTokens"', COMPLETION_TOKENS_CC: '"completionTokens"', MODEL_ID: '"modelID"',
    TOKENS: '"tokens"', PROMPT_TOKENS: '"prompt_tokens"', INPUT_TOKENS_DETAILS: '"input_tokens_details"',
    PROMPT_CACHE_HIT: '"prompt_cache_hit_tokens"', USAGE: '"usage"', MESSAGE: '"message"', STEP_INDEX: '"step_index"',
    INPUT_TOKENS: '"input_tokens"', OUTPUT_TOKENS: '"output_tokens"', CREATED_AT: '"created_at"', AGENT: '"agent"',
    IN: '"in"', CHAT_COMPLETION: '"chat.completion',
  };
  for (const [name, text] of Object.entries(cases)) assert.equal(scanLineMarkers(text), MARKER_BITS[name], name);
  assert.equal(Object.keys(MARKER_BITS).length, Object.keys(cases).length);
});

test("scanLineMarkers: markers sharing one quote are all detected", () => {
  const m = scanLineMarkers('"tokens"in"usage"message"');
  for (const n of ["TOKENS", "IN", "USAGE", "MESSAGE"]) assert.ok(m & MARKER_BITS[n], n);
});

test("scanLineMarkers: marker prefixes need the closing quote (input_tokens_details ≠ input_tokens)", () => {
  assert.equal(scanLineMarkers('"input_tokens_details"'), MARKER_BITS.INPUT_TOKENS_DETAILS);
  assert.equal(scanLineMarkers('"input_tokens_x"'), 0);
  assert.equal(scanLineMarkers('"inx"'), 0);
  assert.equal(scanLineMarkers('"chat.completion.chunk"'), MARKER_BITS.CHAT_COMPLETION);
});

test("scanLineMarkers: composite schema marker accepts exactly zero or one space", () => {
  assert.equal(scanLineMarkers('"schema":"usagehub.v1"'), MARKER_BITS.SCHEMA);
  assert.equal(scanLineMarkers('"schema": "usagehub.v1"'), MARKER_BITS.SCHEMA);
  assert.equal(scanLineMarkers('"schema":  "usagehub.v1"'), 0);
  assert.equal(scanLineMarkers('"object" : "response"'), 0);
});

test("scanLineMarkers: escaped quote can open a marker, exactly as String#includes sees it", () => {
  const line = String.raw`{"agent":"\"in","n":1}`;
  assert.equal(line.includes('"in"'), true);
  assert.ok(scanLineMarkers(line) & MARKER_BITS.IN);
  assert.equal(detectLineFormat(line), detectLineFormatLegacy(line));
});

test("scanLineMarkers: non-string / quote-free input is 0", () => {
  assert.equal(scanLineMarkers(null), 0);
  assert.equal(scanLineMarkers(undefined), 0);
  assert.equal(scanLineMarkers(""), 0);
  assert.equal(scanLineMarkers("tokens usage message"), 0);
});

test("router: whitespace-only, empty and nullish lines are unknown in both routers", () => {
  assertSameRun(["", "   ", "\t", null, undefined, "﻿"]);
  assert.equal(detectLineFormat("  "), null);
});

test("router: BOM-prefixed JSON parses identically", () => {
  const { events } = assertSameRun(SAMPLES.slice(0, 10).map((l) => `﻿${l}`));
  assert.ok(events >= 8);
});

test("router: non-object lines routed to JSON parsers emit nothing in both routers", () => {
  const lines = ['["usage","message"]', 'x "usage" "message"', '"in" "agent"', '  [{"modelID":1,"tokens":2}]'];
  const { events, stats } = assertSameRun(lines);
  assert.equal(events, 0);
  assert.equal(stats["claude-code"], 2);
});

test("router: truncated JSON emits nothing and keeps parser state intact", () => {
  const lines = [SAMPLES[1], SAMPLES[2].slice(0, 60), SAMPLES[2]];
  const { events } = assertSameRun(lines);
  assert.equal(events, 1);
});

test("router: antigravity pre-check (step_index without token fields) emits nothing", () => {
  const { events, stats } = assertSameRun([JSON.stringify({ step_index: 1, created_at: TS, content: "x" })]);
  assert.equal(events, 0);
  assert.equal(stats.antigravity, 1);
});

test("router: codex turn context carries across lines in both routers", () => {
  const { events } = assertSameRun([SAMPLES[1], SAMPLES[2], SAMPLES[2].replace('"r1"', '"r2"')]);
  assert.equal(events, 2);
});

test("router: custom parser with higher priority than built-ins wins in both routers", () => {
  registerParser({ id: "custom-early", kind: "line", sniff: (l) => l.includes("CUSTOM"), parseLine: () => null }, { priority: 5 });
  try {
    const line = `${SAMPLES[0].slice(0, -1)},"tag":"CUSTOM"}`;
    assert.equal(detectLineFormat(line), "custom-early");
    assert.equal(detectLineFormatLegacy(line), "custom-early");
    assertSameRun([line, SAMPLES[0]]);
  } finally {
    unregisterParser("custom-early");
  }
});

test("router: custom parser interleaved between built-ins keeps priority order", () => {
  registerParser({ id: "custom-mid", kind: "line", sniff: (l) => l.includes('"usage"'), parseLine: () => ({ marker: true }) }, { priority: 45 });
  try {
    // claude-code (50) loses to custom-mid (45); openai-compat (40) still wins its own lines
    assert.equal(detectLineFormat(SAMPLES[0]), "custom-mid");
    assert.equal(detectLineFormat(SAMPLES[6]), "openai-compat");
    assertSameRun(SAMPLES);
  } finally {
    unregisterParser("custom-mid");
  }
});

test("router: replacing a built-in disables its fast path (custom sniff + parseLine used)", () => {
  const calls = [];
  registerParser(
    { id: "magpie", kind: "line", sniff: (l) => l.includes("kimi"), parseLine: (l) => (calls.push(l), null) },
    { replace: true, priority: 70 },
  );
  try {
    assert.equal(detectLineFormat(SAMPLES[4]), "magpie");
    const auto = createAutoLineParser(CTX);
    assert.deepEqual(auto(SAMPLES[4]), []);
    assert.equal(calls.length, 1);
    assertSameRun(SAMPLES);
  } finally {
    registerBuiltinParsers();
  }
  assert.equal(createAutoLineParser(CTX)(SAMPLES[4]).length, 1);
});

test("router: unregistering a built-in removes it from both routers", () => {
  unregisterParser("magpie");
  try {
    assert.equal(detectLineFormat(SAMPLES[4]), null);
    assert.equal(detectLineFormatLegacy(SAMPLES[4]), null);
  } finally {
    registerBuiltinParsers();
  }
  assert.equal(detectLineFormat(SAMPLES[4]), "magpie");
});

test("object variants equal line variants for parser.mjs formats", () => {
  assert.deepEqual(parseClaudeJsonlObject(JSON.parse(SAMPLES[0]), CTX), parseClaudeJsonlLine(SAMPLES[0], CTX));
  const s1 = createCodexParserState();
  const s2 = createCodexParserState();
  parseCodexJsonlObject(JSON.parse(SAMPLES[1]), s1, CTX);
  parseCodexJsonlLine(SAMPLES[1], s2, CTX);
  assert.deepEqual(parseCodexJsonlObject(JSON.parse(SAMPLES[2]), s1, CTX), parseCodexJsonlLine(SAMPLES[2], s2, CTX));
  assert.deepEqual(
    parseAntigravityTranscriptObject(JSON.parse(SAMPLES[3]), createAntigravityParserState(), CTX),
    parseAntigravityTranscriptLine(SAMPLES[3], createAntigravityParserState(), CTX),
  );
  assert.deepEqual(parseMagpieUsageObject(JSON.parse(SAMPLES[4]), CTX), parseMagpieUsageLine(SAMPLES[4], CTX));
});

test("object variants reject null, arrays and primitives", () => {
  for (const v of [null, undefined, [], [1], 3, "x", true]) {
    assert.equal(parseClaudeJsonlObject(v, CTX), null);
    assert.equal(parseCodexJsonlObject(v, createCodexParserState(), CTX), null);
    assert.equal(parseAntigravityTranscriptObject(v, createAntigravityParserState(), CTX), null);
    assert.equal(parseMagpieUsageObject(v, CTX), null);
  }
});

test("router: privacy — no conversation text survives either router", () => {
  const secret = "TOP-SECRET-PROMPT-TEXT";
  const lines = SAMPLES.map((l) => (l.startsWith("{") ? `${l.slice(0, -1)},"content":"${secret}","text":"${secret}"}` : `${l} ${secret}`));
  const fast = createAutoLineParser(CTX);
  for (const l of lines) for (const ev of fast(l)) assert.ok(!JSON.stringify(ev).includes(secret));
  assertSameRun(lines);
});
