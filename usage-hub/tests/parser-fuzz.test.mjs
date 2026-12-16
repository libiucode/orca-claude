// Boundary, property and fuzz tests for src/parser.mjs (all vendor parsers).
// Deterministic: every random input comes from a seeded PRNG so failures are reproducible.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import test from "node:test";

import {
  MAX_TOKENS_PER_FIELD,
  buildEventKey,
  clip,
  createAntigravityParserState,
  createCodexParserState,
  formatDayCst,
  inferClient,
  isScratchOrTempPath,
  nonNegInt,
  normalizeProjectName,
  normalizeWorkspaceUrisToProject,
  parseAntigravityTranscriptLine,
  parseClaudeJsonlLine,
  parseCodexJsonlLine,
  parseGeminiCliSessionJson,
  parseMagpieUsageLine,
  parseTimestampMs,
  sanitizeIngestedEvent,
  scalarId,
  splitPathSegments,
} from "../src/parser.mjs";

// ---------- helpers ----------

const SECRET = "TOP_SECRET_PROMPT_TEXT_42";
const SECRET_CRED = "sk-ant-" + "oat01-NEVER-LEAK";
const TS = "2026-12-15T04:00:00.000Z";
const TS_MS = Date.parse(TS);
const CTX = { deviceId: "dev-1", deviceName: "Dev One", fallbackTs: TS_MS };
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const TOKEN_FIELDS = [
  "input_tokens",
  "output_tokens",
  "cache_read_tokens",
  "cache_create_5m_tokens",
  "cache_create_1h_tokens",
  "thinking_tokens",
  "total_tokens",
];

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

function claudeLine(over = {}, usage = {}) {
  return JSON.stringify({
    type: "assistant",
    requestId: "req_1",
    sessionId: "sess_1",
    uuid: "uuid_1",
    timestamp: TS,
    cwd: "/home/coder/workspaces/demo",
    message: {
      id: "msg_1",
      model: "claude-opus-4-5-20251101",
      content: [{ type: "text", text: SECRET }],
      usage: { input_tokens: 100, output_tokens: 50, cache_read_input_tokens: 1000, ...usage },
    },
    ...over,
  });
}

function codexRecord(over = {}, usage = {}) {
  return JSON.stringify({
    type: "token_usage_record",
    timestamp: TS,
    payload: {
      response_id: "resp_1",
      turn_id: "turn_1",
      session_id: "cx_sess",
      usage: { input_tokens: 1000, cached_input_tokens: 400, output_tokens: 200, reasoning_output_tokens: 50, ...usage },
      ...over,
    },
  });
}

function codexTokenCount(total, last, model) {
  return JSON.stringify({
    type: "event_msg",
    timestamp: TS,
    payload: { type: "token_count", info: { total_token_usage: total, last_token_usage: last, model } },
  });
}

function agyLine(over = {}) {
  return JSON.stringify({
    type: "PLANNER_RESPONSE",
    step_index: 3,
    created_at: TS,
    model: "gemini-3-pro",
    input_tokens: 500,
    cache_read_tokens: 100,
    output_tokens: 80,
    content: SECRET,
    thinking: SECRET,
    ...over,
  });
}

function geminiSession(messages, over = {}) {
  return JSON.stringify({ sessionId: "g_sess", startTime: TS, messages, ...over });
}

function magpieLine(over = {}) {
  return JSON.stringify({ t: TS, agent: "kimi-cli", provider: "moonshot", model: "kimi-k2", in: 100, out: 20, ...over });
}

function assertEventInvariants(ev, label = "") {
  assert.ok(ev && typeof ev === "object", `${label}: event object`);
  assert.match(ev.event_key, /^[a-f0-9]{32}$/, `${label}: event_key`);
  assert.ok(Number.isSafeInteger(ev.ts) && ev.ts > 0, `${label}: ts ${ev.ts}`);
  assert.match(ev.day_cst, DAY_RE, `${label}: day_cst ${ev.day_cst}`);
  assert.equal(ev.month_cst, ev.day_cst.slice(0, 7));
  for (const f of TOKEN_FIELDS) {
    assert.ok(Number.isSafeInteger(ev[f]) && ev[f] >= 0, `${label}: ${f}=${ev[f]}`);
  }
  assert.ok(ev.total_tokens > 0, `${label}: total > 0`);
  assert.equal(
    ev.total_tokens >= ev.input_tokens + ev.output_tokens + ev.cache_read_tokens,
    true,
    `${label}: total covers parts`,
  );
  assert.ok(Number.isFinite(ev.cost_usd) && ev.cost_usd >= 0, `${label}: cost ${ev.cost_usd}`);
  for (const [k, v] of Object.entries(ev)) {
    if (typeof v !== "string") continue;
    assert.ok(!v.includes("[object Object]"), `${label}: ${k} stringified object`);
    assert.ok(!v.includes("native code"), `${label}: ${k} leaked function source`);
    assert.ok(!/[\uD800-\uDBFF]$/.test(v), `${label}: ${k} ends in lone high surrogate`);
  }
  const blob = JSON.stringify(ev);
  assert.ok(!blob.includes(SECRET), `${label}: prompt content leaked`);
  assert.ok(!blob.includes(SECRET_CRED), `${label}: credential leaked`);
}

// ---------- primitive helpers ----------

test("nonNegInt accepts finite non-negative numbers and numeric strings, floors floats", () => {
  assert.equal(nonNegInt(0), 0);
  assert.equal(nonNegInt(42), 42);
  assert.equal(nonNegInt(42.9), 42);
  assert.equal(nonNegInt("17"), 17);
  assert.equal(nonNegInt(" 17 "), 17);
  assert.equal(nonNegInt("1e3"), 1000);
  assert.equal(nonNegInt(5n), 5);
});

test("nonNegInt rejects negatives, NaN, Infinity, booleans, arrays, objects, garbage strings", () => {
  for (const v of [-1, -0, NaN, Infinity, -Infinity, true, false, [7], ["7"], { a: 1 }, null, undefined, "", "abc", "0x10", "12px", "-5", "Infinity"]) {
    assert.equal(nonNegInt(v), 0, `value ${String(v)}`);
  }
});

test("nonNegInt rejects absurd counters above MAX_TOKENS_PER_FIELD (no overflow to Infinity)", () => {
  assert.equal(nonNegInt(MAX_TOKENS_PER_FIELD), MAX_TOKENS_PER_FIELD);
  assert.equal(nonNegInt(MAX_TOKENS_PER_FIELD + 1), 0);
  assert.equal(nonNegInt(1e308), 0);
  assert.equal(nonNegInt(Number.MAX_SAFE_INTEGER), 0);
  assert.equal(nonNegInt("9".repeat(400)), 0);
});

test("scalarId only stringifies strings and finite numbers", () => {
  assert.equal(scalarId("  abc "), "abc");
  assert.equal(scalarId(12), "12");
  assert.equal(scalarId(0), "0");
  for (const v of [{}, [], [1], true, null, undefined, NaN, Infinity, () => 1]) assert.equal(scalarId(v), "");
});

test("clip never splits a surrogate pair", () => {
  const s = "a".repeat(79) + "😀tail";
  const c = clip(s, 80);
  assert.equal(c, "a".repeat(79));
  assert.equal(clip("short", 80), "short");
  assert.equal(clip("😀😀", 2), "😀");
  assert.equal(clip(null, 5), "");
});

test("parseTimestampMs handles ISO, epoch ms, epoch seconds and numeric strings", () => {
  assert.equal(parseTimestampMs(TS), TS_MS);
  assert.equal(parseTimestampMs(TS_MS), TS_MS);
  assert.equal(parseTimestampMs(TS_MS / 1000), TS_MS);
  assert.equal(parseTimestampMs(String(TS_MS)), TS_MS);
  assert.equal(parseTimestampMs(String(TS_MS / 1000)), TS_MS);
  assert.equal(parseTimestampMs(TS_MS + 0.7), TS_MS);
});

test("parseTimestampMs falls back on missing / out-of-range / malformed values and never returns NaN", () => {
  const fb = Date.parse("2025-01-01T00:00:00Z");
  for (const bad of [undefined, null, "", "not-a-date", 0, -1, 1e20, -1e20, NaN, Infinity, {}, [], true, "9999999999999999", "+275760-09-13T00:00:00Z"]) {
    assert.equal(parseTimestampMs(bad, fb), fb, `value ${String(bad)}`);
  }
  const now = Date.now();
  const got = parseTimestampMs("garbage", "also garbage");
  assert.ok(got >= now && got <= Date.now() + 1000);
});

test("formatDayCst uses UTC+8 boundaries and never renders NaN", () => {
  assert.equal(formatDayCst(Date.parse("2026-12-14T15:59:59.999Z")), "2026-12-14");
  assert.equal(formatDayCst(Date.parse("2026-12-14T16:00:00.000Z")), "2026-12-15");
  for (const bad of [NaN, Infinity, 1e20, "x", undefined]) assert.match(formatDayCst(bad), DAY_RE);
});

test("buildEventKey is deterministic, trims ids and separates key namespaces", () => {
  const a = buildEventKey({ requestId: "r", messageId: "m" });
  assert.equal(a, buildEventKey({ requestId: " r ", messageId: "m ", deviceId: "other", sessionId: "x" }));
  assert.notEqual(a, buildEventKey({ requestId: "r", sessionId: "m" }));
  assert.notEqual(buildEventKey({ requestId: "r" }), buildEventKey({ messageId: "r" }));
  assert.match(buildEventKey({ material: "x" }), /^[a-f0-9]{32}$/);
});

test("buildEventKey format is frozen: sha256(material) hex prefix (cross-device dedup compatibility)", () => {
  const h = (s) => crypto.createHash("sha256").update(s).digest("hex").slice(0, 32);
  assert.equal(buildEventKey({ requestId: "r", messageId: "m" }), h("req:r|msg:m"));
  assert.equal(buildEventKey({ requestId: "r", sessionId: "s" }), h("req:r|sess:s"));
  assert.equal(buildEventKey({ messageId: "m", sessionId: "s" }), h("msg:m|sess:s"));
  assert.equal(buildEventKey({ deviceId: "d", sessionId: "s", uuid: "u" }), h("dev:d|sess:s|uuid:u"));
  assert.equal(buildEventKey({ material: "codex|resp:é😀" }), h("codex|resp:é😀"));
});

test("memoized helpers return stable results across repeated and interleaved calls", () => {
  const a = normalizeProjectName("/home/coder/workspaces/alpha");
  const b = normalizeProjectName("/home/coder/workspaces/beta");
  for (let i = 0; i < 600; i++) normalizeProjectName(`/srv/p${i}`);
  assert.equal(normalizeProjectName("/home/coder/workspaces/alpha"), a);
  assert.equal(normalizeProjectName("/home/coder/workspaces/beta"), b);
  const d1 = formatDayCst(Date.parse("2026-12-14T15:00:00Z"));
  const d2 = formatDayCst(Date.parse("2026-12-14T17:00:00Z"));
  assert.equal(formatDayCst(Date.parse("2026-12-14T15:30:00Z")), d1);
  assert.notEqual(d1, d2);
  assert.equal(formatDayCst(Date.parse("1999-12-31T16:00:00Z")), "2000-01-01");
  assert.equal(formatDayCst(Date.parse("1969-12-31T15:00:00Z")), "1969-12-31");
});

// ---------- path / project normalization ----------

test("splitPathSegments resolves dot segments, collapses separators and drops drive letters", () => {
  assert.deepEqual(splitPathSegments("/a//b/./c/../d/"), ["a", "b", "d"]);
  assert.deepEqual(splitPathSegments(["C:", "Users", "alice", "proj"].join("\\")), ["Users", "alice", "proj"]);
  assert.deepEqual(splitPathSegments("/../../etc"), ["etc"]);
  assert.deepEqual(splitPathSegments(""), []);
});

test("normalizeProjectName never leaks a bare OS username (POSIX, macOS, Windows, encoded dirs)", () => {
  for (const cwd of ["/Users/alice", "/Users" + "/alice/", "/home/bob", "/home/bob/./", ["C:", "Users", "carol"].join("\\"), "/Users" + "/alice/proj/..", "/root"]) {
    assert.equal(normalizeProjectName(cwd), "(workspace)", cwd);
  }
  for (const dir of ["-Users-alice", "-home-bob", "-home-coder", "-root", "-"]) {
    assert.equal(normalizeProjectName("", dir), "(workspace)", dir);
  }
});

test("normalizeProjectName keeps real project names and Orca worktree unification", () => {
  assert.equal(normalizeProjectName("/home/coder/workspaces/demo"), "demo");
  assert.equal(normalizeProjectName("/home/coder/workspaces/demo/sub/.."), "demo");
  assert.equal(normalizeProjectName(["C:", "Users", "carol", "code", "proj"].join("\\")), "proj");
  assert.equal(normalizeProjectName("/Users" + "/dev/orca/workspaces/repo/branch-x"), "repo");
  assert.equal(normalizeProjectName("", "-home-coder-workspaces-codecove"), "codecove");
  assert.equal(normalizeProjectName("", "-Users-dev-orca-projects-demo"), "demo");
  assert.equal(normalizeProjectName("", "-home-bob-src-app"), "app");
  assert.equal(normalizeProjectName("", "-Users-dev-bots-bot-7"), "bot-7");
  assert.equal(normalizeProjectName("file:///Users" + "/dev/My%20Proj"), "My Proj");
});

test("normalizeProjectName tolerates non-string, malformed URI and very long inputs", () => {
  assert.equal(normalizeProjectName({ a: 1 }, ""), "(workspace)");
  assert.equal(normalizeProjectName(12345), "(workspace)");
  assert.equal(normalizeProjectName("file:///Users" + "/dev/%E0%A4%A/proj"), "proj");
  const long = "/srv/" + "x".repeat(5000);
  assert.equal(normalizeProjectName(long).length, 80);
});

test("isScratchOrTempPath and normalizeWorkspaceUrisToProject skip scratch dirs and homes", () => {
  assert.equal(isScratchOrTempPath("/tmp/foo"), true);
  assert.equal(isScratchOrTempPath("/Users/alice"), true);
  assert.equal(isScratchOrTempPath(""), true);
  assert.equal(isScratchOrTempPath("/home/coder/workspaces/demo"), false);
  assert.equal(normalizeWorkspaceUrisToProject('["file:///tmp/x","file:///srv/app"]'), "app");
  assert.equal(normalizeWorkspaceUrisToProject("/srv/plain-path"), "plain-path");
  assert.equal(normalizeWorkspaceUrisToProject("[not json"), "[not json");
  assert.equal(normalizeWorkspaceUrisToProject(null), "(workspace)");
});

test("inferClient prefers explicit client, then source type, then provider", () => {
  assert.equal(inferClient("Codex"), "codex");
  assert.equal(inferClient("", "codex_local"), "codex");
  assert.equal(inferClient("", "gemini_cli_local"), "gemini-cli");
  assert.equal(inferClient("", "", "openai"), "codex");
  assert.equal(inferClient("", "", ""), "claude-code");
  assert.equal(inferClient("x".repeat(100)).length, 32);
});

// ---------- Claude Code ----------

test("Claude: valid line yields sanitized event with no prompt content", () => {
  const ev = parseClaudeJsonlLine(claudeLine(), CTX);
  assertEventInvariants(ev, "claude");
  assert.equal(ev.input_tokens, 100);
  assert.equal(ev.cache_read_tokens, 1000);
  assert.equal(ev.project, "demo");
  assert.equal(ev.canonical_model, "claude-opus-4-5");
  assert.equal(ev.ts, TS_MS);
});

test("Claude: streaming duplicates (same requestId + message.id) share one event_key; different ids do not", () => {
  const a = parseClaudeJsonlLine(claudeLine({ uuid: "u1" }), CTX);
  const b = parseClaudeJsonlLine(claudeLine({ uuid: "u2" }, { output_tokens: 99 }), CTX);
  const c = parseClaudeJsonlLine(claudeLine({ requestId: "req_2" }), CTX);
  assert.equal(a.event_key, b.event_key);
  assert.notEqual(a.event_key, c.event_key);
});

test("Claude: parsing is idempotent and pure (same line -> identical event)", () => {
  const line = claudeLine();
  assert.deepEqual(parseClaudeJsonlLine(line, CTX), parseClaudeJsonlLine(line, CTX));
});

test("Claude: malformed requestId / message.id objects do not collide into '[object Object]' keys", () => {
  const a = parseClaudeJsonlLine(claudeLine({ requestId: { x: 1 }, uuid: "ua" }), CTX);
  const b = parseClaudeJsonlLine(claudeLine({ requestId: { y: 2 }, uuid: "ub" }), CTX);
  assert.equal(a.request_id, "");
  // falls back to message.id + session -> both share msg_1/sess_1 legitimately
  assert.equal(a.event_key, b.event_key);
  const c = parseClaudeJsonlLine(claudeLine({ requestId: [], uuid: "uc", message: { id: { z: 1 }, usage: { input_tokens: 5 } } }), CTX);
  const d = parseClaudeJsonlLine(claudeLine({ requestId: [], uuid: "ud", message: { id: { z: 2 }, usage: { input_tokens: 5 } } }), CTX);
  assertEventInvariants(c, "claude-obj-ids");
  assert.notEqual(c.event_key, d.event_key, "distinct uuids must not collapse");
});

test("Claude: numeric ids are accepted as strings", () => {
  const ev = parseClaudeJsonlLine(claudeLine({ requestId: 12345 }), CTX);
  assert.equal(ev.request_id, "12345");
});

test("Claude: negative, float, string, boolean, array and huge token values are coerced safely", () => {
  const ev = parseClaudeJsonlLine(
    claudeLine({}, { input_tokens: -5, output_tokens: 10.9, cache_read_input_tokens: "20", cache_creation_input_tokens: true }),
    CTX,
  );
  assertEventInvariants(ev, "claude-coerce");
  assert.equal(ev.input_tokens, 0);
  assert.equal(ev.output_tokens, 10);
  assert.equal(ev.cache_read_tokens, 20);
  assert.equal(ev.cache_create_5m_tokens, 0);
  assert.equal(parseClaudeJsonlLine(claudeLine({}, { input_tokens: 1e308, output_tokens: 1e308, cache_read_input_tokens: 0 }), CTX), null);
  assert.equal(parseClaudeJsonlLine(claudeLine({}, { input_tokens: [7], output_tokens: false, cache_read_input_tokens: 0 }), CTX), null);
});

test("Claude: cache_creation split; total larger than split goes to 5m bucket", () => {
  const ev = parseClaudeJsonlLine(
    claudeLine({}, { cache_creation_input_tokens: 1000, cache_creation: { ephemeral_5m_input_tokens: 100, ephemeral_1h_input_tokens: 600 } }),
    CTX,
  );
  assert.equal(ev.cache_create_5m_tokens, 400);
  assert.equal(ev.cache_create_1h_tokens, 600);
  const ev2 = parseClaudeJsonlLine(claudeLine({}, { cache_creation: { ephemeral_1h_input_tokens: 50 } }), CTX);
  assert.equal(ev2.cache_create_1h_tokens, 50);
  assert.equal(ev2.cache_create_5m_tokens, 0);
});

test("Claude: BOM-prefixed, CRLF and whitespace-padded lines parse; non-usage / zero rows are skipped", () => {
  assert.ok(parseClaudeJsonlLine("\uFEFF" + claudeLine(), CTX));
  assert.ok(parseClaudeJsonlLine("  " + claudeLine() + "\r\n", CTX));
  assert.equal(parseClaudeJsonlLine(JSON.stringify({ type: "user", message: { content: SECRET } }), CTX), null);
  assert.equal(parseClaudeJsonlLine(claudeLine({}, { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0 }), CTX), null);
  assert.equal(parseClaudeJsonlLine(JSON.stringify({ usage: { input_tokens: 5 } }), CTX), null, "top-level usage is not Claude format");
});

test("Claude: non-object JSON and wrong shapes return null without throwing", () => {
  for (const l of [
    null,
    undefined,
    123,
    "",
    "null",
    '"usage"',
    '[{"usage":1}]',
    '{"usage":1}',
    '{"message":null,"usage":1}',
    '{"message":{"usage":null}}',
    '{"message":{"usage":"x"}}',
    '{"message":"usage"}',
  ]) {
    assert.equal(parseClaudeJsonlLine(l, CTX), null, String(l));
  }
});

test("Claude: missing / invalid / far-future timestamp falls back to context.fallbackTs", () => {
  for (const ts of [undefined, "", "yesterday", 1e20, -5, { t: 1 }]) {
    const ev = parseClaudeJsonlLine(claudeLine({ timestamp: ts }), CTX);
    assert.equal(ev.ts, TS_MS, String(ts));
    assert.equal(ev.day_cst, "2026-12-15");
  }
});

test("Claude: invalid UTF-8 (U+FFFD after decoding) and lone surrogates in ids stay well-formed", () => {
  const raw = Buffer.concat([Buffer.from('{"requestId":"r\xff', "latin1"), Buffer.from('x","message":{"id":"m","usage":{"input_tokens":3}}}')]);
  const ev = parseClaudeJsonlLine(raw.toString("utf8"), CTX);
  assertEventInvariants(ev, "claude-utf8");
  assert.ok(ev.request_id.includes("\uFFFD"));
  const longId = "q".repeat(79) + "😀";
  const ev2 = parseClaudeJsonlLine(claudeLine({ requestId: longId }), CTX);
  assert.equal(ev2.request_id, "q".repeat(79));
});

test("Claude: very long single line (multi-MB tool output) is parsed and content not retained", () => {
  const big = claudeLine({ toolUseResult: { stdout: SECRET.repeat(200_000) } });
  assert.ok(big.length > 4_000_000);
  const ev = parseClaudeJsonlLine(big, CTX);
  assertEventInvariants(ev, "claude-big");
});

// ---------- Codex ----------

test("Codex: token_usage_record subtracts cached input from input and dedups by response_id", () => {
  const st = createCodexParserState();
  parseCodexJsonlLine(JSON.stringify({ type: "session_meta", payload: { id: "cx_sess", cwd: "/srv/app", model_provider: "openai" } }), st, CTX);
  const ev = parseCodexJsonlLine(codexRecord(), st, CTX);
  assertEventInvariants(ev, "codex");
  assert.equal(ev.input_tokens, 600);
  assert.equal(ev.cache_read_tokens, 400);
  assert.equal(ev.output_tokens, 200);
  assert.equal(ev.thinking_tokens, 50);
  assert.equal(ev.project, "app");
  const again = parseCodexJsonlLine(codexRecord(), createCodexParserState(), CTX);
  assert.equal(ev.event_key, again.event_key);
});

test("Codex: turn ids that shadow Object.prototype members never resolve to function source", () => {
  for (const tid of ["toString", "constructor", "__proto__", "hasOwnProperty", "valueOf"]) {
    const st = createCodexParserState();
    const ev = parseCodexJsonlLine(codexRecord({ turn_id: tid }), st, CTX);
    assert.equal(ev.raw_model, "gpt-5", tid);
    assertEventInvariants(ev, `codex-${tid}`);
  }
  const st = createCodexParserState();
  parseCodexJsonlLine(JSON.stringify({ type: "turn_context", payload: { turn_id: "__proto__", model: "gpt-5.4" } }), st, CTX);
  assert.equal(parseCodexJsonlLine(codexRecord({ turn_id: "__proto__" }), st, CTX).raw_model, "gpt-5.4");
  assert.equal(Object.getPrototypeOf(st.turnModels), null);
});

test("Codex: per-turn model mapping is bounded and survives JSON round-trip of cursor state", () => {
  const st = createCodexParserState();
  for (let i = 0; i < 200; i++) {
    parseCodexJsonlLine(JSON.stringify({ type: "turn_context", payload: { turn_id: `t${i}`, model: `gpt-5.${i % 5}` } }), st, CTX);
  }
  assert.ok(Object.keys(st.turnModels).length <= 64);
  assert.equal(st.turnModels.t199, "gpt-5.4");
  const restored = createCodexParserState(JSON.parse(JSON.stringify(st)));
  const ev = parseCodexJsonlLine(codexRecord({ turn_id: "t198" }), restored, CTX);
  assert.equal(ev.raw_model, "gpt-5.3");
});

test("Codex: fallback token_count path skips heartbeats and is disabled once token_usage_record seen", () => {
  const st = createCodexParserState();
  const t1 = { input_tokens: 100, output_tokens: 10, total_tokens: 110 };
  const l1 = { input_tokens: 100, output_tokens: 10 };
  const e1 = parseCodexJsonlLine(codexTokenCount(t1, l1), st, CTX);
  assert.ok(e1);
  assert.equal(parseCodexJsonlLine(codexTokenCount(t1, l1), st, CTX), null, "heartbeat");
  const t2 = { input_tokens: 300, output_tokens: 30, total_tokens: 330 };
  const e2 = parseCodexJsonlLine(codexTokenCount(t2, { input_tokens: 200, output_tokens: 20 }), st, CTX);
  assert.equal(e2.input_tokens, 200);
  assert.notEqual(e1.event_key, e2.event_key);
  parseCodexJsonlLine(codexRecord(), st, CTX);
  const t3 = { input_tokens: 999, output_tokens: 99, total_tokens: 1098 };
  assert.equal(parseCodexJsonlLine(codexTokenCount(t3, t3), st, CTX), null);
});

test("Codex: fallback replay from fresh state is idempotent (same keys in same order)", () => {
  const lines = [];
  for (let i = 1; i <= 20; i++) {
    const tot = { input_tokens: i * 100, output_tokens: i * 10, total_tokens: i * 110 };
    lines.push(codexTokenCount(tot, { input_tokens: 100, output_tokens: 10 }));
    if (i % 3 === 0) lines.push(codexTokenCount(tot, { input_tokens: 100, output_tokens: 10 }));
  }
  const run = () => {
    const st = createCodexParserState();
    return lines.map((l) => parseCodexJsonlLine(l, st, CTX)).filter(Boolean).map((e) => e.event_key);
  };
  const a = run();
  assert.equal(a.length, 20);
  assert.equal(new Set(a).size, 20);
  assert.deepEqual(a, run());
});

test("Codex: malformed payloads, non-object usage and corrupt cursor state are tolerated", () => {
  const st = createCodexParserState({ lastTotalTokens: "abc", fallbackSeq: -3, turnModels: [1, 2] });
  assert.equal(st.lastTotalTokens, 0);
  assert.equal(st.fallbackSeq, 0);
  for (const l of [
    '{"type":"token_usage_record"}',
    '{"type":"token_usage_record","payload":null}',
    '{"type":"token_usage_record","payload":{"usage":"x"}}',
    '{"type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":5}}}',
    '{"type":"event_msg","payload":{"type":"token_count","info":null}}',
    '{"type":"session_meta","payload":{"id":{"x":1},"cwd":["/a"]}}',
  ]) {
    assert.equal(parseCodexJsonlLine(l, st, CTX), null, l);
  }
  assert.equal(st.sessionId, "");
  assert.equal(st.cwd, "");
});

test("Codex: scratch / temp cwd maps to (workspace) and response_id object falls back to composite key", () => {
  const st = createCodexParserState({ cwd: "/tmp/abc" });
  const ev = parseCodexJsonlLine(codexRecord({ response_id: { bad: true } }), st, CTX);
  assert.equal(ev.project, "(workspace)");
  assert.equal(ev.request_id, "");
  assertEventInvariants(ev, "codex-objresp");
});

// ---------- Antigravity ----------

test("Antigravity: valid transcript line, step-based dedup and sticky last model", () => {
  const st = createAntigravityParserState();
  const ctx = { ...CTX, conversationId: "conv-1" };
  const a = parseAntigravityTranscriptLine(agyLine(), st, ctx);
  assertEventInvariants(a, "agy");
  assert.equal(a.request_id, "step:3");
  const b = parseAntigravityTranscriptLine(agyLine({ model: undefined, step_index: 4 }), st, ctx);
  assert.equal(b.raw_model, "gemini-3-pro");
  assert.notEqual(a.event_key, b.event_key);
  assert.equal(parseAntigravityTranscriptLine(agyLine(), createAntigravityParserState(), ctx).event_key, a.event_key);
});

test("Antigravity: step_index 0 is a valid id; object step_index does not collide", () => {
  const ctx = { ...CTX, conversationId: "conv-1" };
  const z = parseAntigravityTranscriptLine(agyLine({ step_index: 0 }), createAntigravityParserState(), ctx);
  assert.equal(z.request_id, "step:0");
  const o1 = parseAntigravityTranscriptLine(agyLine({ step_index: { a: 1 }, input_tokens: 11 }), createAntigravityParserState(), ctx);
  const o2 = parseAntigravityTranscriptLine(agyLine({ step_index: { a: 2 }, input_tokens: 12 }), createAntigravityParserState(), ctx);
  assert.equal(o1.request_id, "");
  assert.notEqual(o1.event_key, o2.event_key);
});

test("Antigravity: object type/model fields and garbage lines are ignored safely", () => {
  const ev = parseAntigravityTranscriptLine(agyLine({ type: { x: 1 }, model: ["m"] }), createAntigravityParserState(), CTX);
  assertEventInvariants(ev, "agy-garbage");
  assert.equal(ev.message_id, "");
  assert.equal(ev.raw_model, "gemini-antigravity");
  for (const l of ["", "{", '{"input_tokens":', '{"input_tokens":0,"output_tokens":0}', "[1]"]) {
    assert.equal(parseAntigravityTranscriptLine(l, createAntigravityParserState(), CTX), null, l);
  }
});

// ---------- Gemini CLI ----------

test("Gemini CLI: per-message events, cached subtraction, thoughts billed as output", () => {
  const evs = parseGeminiCliSessionJson(
    geminiSession([
      { id: "u1", type: "user", content: SECRET },
      { id: "m1", type: "gemini", model: "gemini-2.5-pro", content: SECRET, tokens: { input: 1000, cached: 400, output: 100, thoughts: 50, tool: 10 } },
    ]),
    CTX,
  );
  assert.equal(evs.length, 1);
  assertEventInvariants(evs[0], "gemini");
  assert.equal(evs[0].input_tokens, 610);
  assert.equal(evs[0].cache_read_tokens, 400);
  assert.equal(evs[0].output_tokens, 150);
  assert.equal(evs[0].thinking_tokens, 50);
});

test("Gemini CLI: BOM-prefixed file parses (was silently dropped)", () => {
  const evs = parseGeminiCliSessionJson("\uFEFF" + geminiSession([{ id: "m1", tokens: { input: 5 } }]), CTX);
  assert.equal(evs.length, 1);
});

test("Gemini CLI: truncated / non-object / missing messages return [] without throwing", () => {
  const full = geminiSession([{ id: "m1", tokens: { input: 5 } }]);
  for (let cut = 0; cut < full.length; cut += 7) assert.deepEqual(parseGeminiCliSessionJson(full.slice(0, cut), CTX), []);
  for (const v of [null, 5, "null", "[]", '{"messages":{}}', { messages: "x" }]) assert.deepEqual(parseGeminiCliSessionJson(v, CTX), []);
});

test("Gemini CLI: object ids fall back to index ids; re-parse is idempotent", () => {
  const text = geminiSession([
    { id: { a: 1 }, tokens: { input: 5 } },
    { id: { a: 2 }, tokens: { input: 6 } },
    null,
    { tokens: "x" },
  ]);
  const a = parseGeminiCliSessionJson(text, CTX);
  assert.deepEqual(a.map((e) => e.message_id), ["idx:0", "idx:1"]);
  assert.notEqual(a[0].event_key, a[1].event_key);
  assert.deepEqual(a, parseGeminiCliSessionJson(text, CTX));
});

test("Gemini CLI: cached > input treats input as already-uncached", () => {
  const [ev] = parseGeminiCliSessionJson(geminiSession([{ id: "m", tokens: { input: 100, cached: 400 } }]), CTX);
  assert.equal(ev.input_tokens, 100);
  assert.equal(ev.cache_read_tokens, 400);
});

// ---------- Magpie ----------

test("Magpie: skips native claude/codex agents by default and probe rows", () => {
  assert.equal(parseMagpieUsageLine(magpieLine({ agent: "Claude" }), CTX), null);
  assert.equal(parseMagpieUsageLine(magpieLine({ agent: "codex" }), CTX), null);
  assert.ok(parseMagpieUsageLine(magpieLine({ agent: "codex" }), { ...CTX, skipNativeAgents: false }));
  assert.equal(parseMagpieUsageLine(magpieLine({ in: 0, out: 0 }), CTX), null);
});

test("Magpie: epoch-seconds `t` is converted, not replaced by fallback", () => {
  const ev = parseMagpieUsageLine(magpieLine({ t: TS_MS / 1000 }), { ...CTX, fallbackTs: Date.parse("2020-01-01") });
  assert.equal(ev.ts, TS_MS);
  assertEventInvariants(ev, "magpie-sec");
});

test("Magpie: identical rows dedup; object fields do not stringify into keys", () => {
  const a = parseMagpieUsageLine(magpieLine(), CTX);
  assert.equal(a.event_key, parseMagpieUsageLine(magpieLine(), CTX).event_key);
  const o = parseMagpieUsageLine(magpieLine({ agent: { x: 1 }, model: { y: 2 }, provider: [] }), CTX);
  assertEventInvariants(o, "magpie-obj");
  assert.equal(o.raw_model, "unknown");
  assert.equal(o.client, "magpie");
});

// ---------- sanitizeIngestedEvent ----------

test("sanitizeIngestedEvent recomputes cost, clamps ts and rejects bogus event_key", () => {
  const ev = sanitizeIngestedEvent({
    ts: 1e19,
    input_tokens: 1000,
    output_tokens: "50",
    raw_model: "claude-sonnet-4-5",
    cost_usd: 99999,
    event_key: "NOT-HEX",
    request_id: { a: 1 },
    message_id: "m",
    prompt: SECRET,
  });
  assertEventInvariants(ev, "ingest");
  assert.ok(ev.cost_usd < 1);
  assert.equal(ev.request_id, "");
  assert.equal(sanitizeIngestedEvent({ input_tokens: 1e300 }), null);
  assert.equal(sanitizeIngestedEvent(null), null);
  assert.equal(sanitizeIngestedEvent("x"), null);
  const keep = sanitizeIngestedEvent({ ts: TS_MS, input_tokens: 1, event_key: "a".repeat(32) });
  assert.equal(keep.event_key, "a".repeat(32));
  assert.equal(sanitizeIngestedEvent({ ts: TS_MS / 1000, input_tokens: 1 }).ts, TS_MS);
});

// ---------- fuzz / property ----------

const VALID_LINES = {
  claude: () => claudeLine(),
  codex: () => codexRecord(),
  agy: () => agyLine(),
  magpie: () => magpieLine(),
};

function runAll(line) {
  return [
    parseClaudeJsonlLine(line, CTX),
    parseCodexJsonlLine(line, createCodexParserState(), CTX),
    parseAntigravityTranscriptLine(line, createAntigravityParserState(), { ...CTX, conversationId: "c" }),
    parseMagpieUsageLine(line, CTX),
  ].filter(Boolean);
}

test("fuzz: every truncation prefix of every vendor line is handled without throwing", () => {
  for (const [name, mk] of Object.entries(VALID_LINES)) {
    const line = mk();
    for (let cut = 0; cut <= line.length; cut++) {
      const evs = runAll(line.slice(0, cut));
      for (const ev of evs) assertEventInvariants(ev, `${name}@${cut}`);
      if (cut < line.length - 1) assert.equal(evs.length, 0, `${name}: truncated line must not produce events (cut=${cut})`);
    }
  }
});

test("fuzz: 3000 random byte mutations never throw and always satisfy event invariants", () => {
  const rnd = mulberry32(0xc0ffee);
  const corpus = Object.values(VALID_LINES).map((f) => Buffer.from(f(), "utf8"));
  const junk = [0x00, 0x22, 0x2c, 0x3a, 0x5b, 0x5d, 0x7b, 0x7d, 0x2d, 0x39, 0xff, 0xc3, 0xed, 0xa0, 0x80, 0x5c];
  for (let i = 0; i < 3000; i++) {
    const buf = Buffer.from(corpus[i % corpus.length]);
    const edits = 1 + Math.floor(rnd() * 4);
    for (let e = 0; e < edits; e++) buf[Math.floor(rnd() * buf.length)] = junk[Math.floor(rnd() * junk.length)];
    const line = buf.toString("utf8");
    for (const ev of runAll(line)) assertEventInvariants(ev, `mut#${i}`);
  }
});

test("fuzz: random structured token values (types, magnitudes) always yield bounded safe integers", () => {
  const rnd = mulberry32(42);
  const pool = [0, 1, -1, 0.5, 1e6, 1e11, 1e12, 1e308, -1e308, "12", "1e5", "x", true, null, [], [3], {}, "  7 ", Number.MAX_SAFE_INTEGER];
  const pick = () => pool[Math.floor(rnd() * pool.length)];
  for (let i = 0; i < 1500; i++) {
    const usage = { input_tokens: pick(), output_tokens: pick(), cache_read_input_tokens: pick(), cache_creation_input_tokens: pick() };
    const ev = parseClaudeJsonlLine(claudeLine({}, usage), CTX);
    if (ev) {
      assertEventInvariants(ev, `struct#${i}`);
      assert.ok(ev.total_tokens <= 5 * MAX_TOKENS_PER_FIELD);
    }
    const cx = parseCodexJsonlLine(codexRecord({}, { input_tokens: pick(), cached_input_tokens: pick(), output_tokens: pick() }), createCodexParserState(), CTX);
    if (cx) assertEventInvariants(cx, `cx#${i}`);
  }
});

test("property: mixed multi-vendor stream parsed twice yields identical event_key sets (exact dedup)", () => {
  const rnd = mulberry32(7);
  const lines = [];
  for (let i = 0; i < 400; i++) {
    const r = rnd();
    if (r < 0.3) lines.push(claudeLine({ requestId: `req_${i % 150}`, message: { id: `msg_${i % 150}`, model: "claude-sonnet-4-5", usage: { input_tokens: 10 + i, output_tokens: 1 } } }));
    else if (r < 0.55) lines.push(codexRecord({ response_id: `resp_${i % 120}` }));
    else if (r < 0.8) lines.push(agyLine({ step_index: i % 90 }));
    else lines.push(magpieLine({ t: TS_MS + (i % 70) }));
  }
  const collect = () => {
    const keys = new Set();
    for (const l of lines) for (const ev of runAll(l)) keys.add(ev.event_key);
    return keys;
  };
  const a = collect();
  const b = collect();
  assert.deepEqual([...a].sort(), [...b].sort());
  assert.ok(a.size < lines.length, "duplicates collapsed");
});

test("privacy: secrets embedded in every free-text field never appear in any parser output", () => {
  const evs = [
    parseClaudeJsonlLine(claudeLine({ apiKey: SECRET_CRED, message: { id: "m", model: "claude-opus-5-5", content: SECRET, usage: { input_tokens: 1 } }, summary: SECRET }), CTX),
    parseCodexJsonlLine(JSON.stringify({ type: "token_usage_record", payload: { response_id: "r", usage: { input_tokens: 1 }, instructions: SECRET, auth: SECRET_CRED } }), createCodexParserState(), CTX),
    parseAntigravityTranscriptLine(agyLine({ tool_calls: [{ args: SECRET_CRED }], error: SECRET }), createAntigravityParserState(), CTX),
    ...parseGeminiCliSessionJson(geminiSession([{ id: "m", content: SECRET, thoughts: [SECRET], tokens: { input: 3 } }], { apiKey: SECRET_CRED }), CTX),
    parseMagpieUsageLine(magpieLine({ prompt: SECRET, key: SECRET_CRED }), CTX),
    sanitizeIngestedEvent({ input_tokens: 1, prompt: SECRET, token: SECRET_CRED }),
  ];
  for (const ev of evs) assertEventInvariants(ev, "privacy");
});
