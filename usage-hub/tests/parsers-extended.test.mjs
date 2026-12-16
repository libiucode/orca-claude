// Parser registry + OpenCode / Aider / OpenAI-compatible / NDJSON (Copilot) format tests.
import assert from "node:assert/strict";
import test from "node:test";

import * as legacy from "../src/parser.mjs";
import {
  NDJSON_SCHEMA,
  createAiderParserState,
  createAutoLineParser,
  createLineParser,
  detectLineFormat,
  detectParserForFile,
  getParser,
  listParsers,
  normalizeOpenAiUsage,
  parseAiderHistory,
  parseAiderLine,
  parseDocument,
  parseOpenAiCompatLine,
  parseOpenCodeDocument,
  parseOpenCodeLine,
  parseUsageNdjsonLine,
  providerFromModel,
  registerParser,
  unregisterParser,
  validateUsageRecord,
} from "../src/parsers/index.mjs";
import { parseAiderCount } from "../src/parsers/aider.mjs";
import { sanitizeModelName } from "../src/parsers/common.mjs";
import { calculateCostUsd, getModelRate, validatePricingTable } from "../src/pricing.mjs";

const SECRET = "TOP_SECRET_CONVERSATION_TEXT";
const TS = Date.parse("2026-12-15T02:00:00Z");
const CTX = { deviceId: "dev", deviceName: "Dev", fallbackTs: TS, aiderUtcOffsetMinutes: 480 };
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

function invariants(ev, label = "") {
  assert.ok(ev, `${label}: event`);
  assert.match(ev.event_key, /^[a-f0-9]{32}$/);
  assert.match(ev.day_cst, DAY_RE);
  for (const f of ["input_tokens", "output_tokens", "cache_read_tokens", "cache_create_5m_tokens", "cache_create_1h_tokens", "thinking_tokens", "total_tokens"]) {
    assert.ok(Number.isSafeInteger(ev[f]) && ev[f] >= 0, `${label}: ${f}=${ev[f]}`);
  }
  assert.equal(ev.total_tokens, ev.input_tokens + ev.output_tokens + ev.cache_read_tokens + ev.cache_create_5m_tokens + ev.cache_create_1h_tokens);
  assert.ok(Number.isFinite(ev.cost_usd) && ev.cost_usd >= 0);
  const blob = JSON.stringify(ev);
  assert.ok(!blob.includes(SECRET), `${label}: content leaked`);
  assert.ok(!blob.includes("[object Object]"), `${label}: object stringified`);
}

// ---------------- registry ----------------

test("registry: built-ins registered with expected kinds and ids", () => {
  const ids = listParsers().map((p) => p.id);
  for (const id of ["claude-code", "codex", "antigravity", "magpie", "gemini-cli", "opencode", "aider", "openai-compat", "usagehub-ndjson", "opencode-export", "aider-history"]) {
    assert.ok(ids.includes(id), id);
  }
  assert.equal(getParser("gemini-cli").kind, "document");
  assert.equal(getParser("aider").kind, "line");
  assert.equal(getParser("nope"), null);
});

test("registry: src/parser.mjs public exports are unchanged (backward compatibility)", () => {
  for (const name of [
    "formatDayCst",
    "normalizeProjectName",
    "normalizeWorkspaceUrisToProject",
    "buildEventKey",
    "nonNegInt",
    "inferClient",
    "parseClaudeJsonlLine",
    "createCodexParserState",
    "parseCodexJsonlLine",
    "createAntigravityParserState",
    "parseAntigravityTranscriptLine",
    "parseGeminiCliSessionJson",
    "parseMagpieUsageLine",
    "sanitizeIngestedEvent",
    "isScratchOrTempPath",
    "parseTimestampMs",
  ]) {
    assert.equal(typeof legacy[name], "function", name);
  }
});

test("registry: built-in wrappers produce exactly the legacy parser output", () => {
  const line = JSON.stringify({ type: "assistant", requestId: "r1", timestamp: "2026-12-15T01:00:00Z", message: { id: "m1", model: "claude-opus-4-5", usage: { input_tokens: 10, output_tokens: 5 } } });
  assert.deepEqual(createLineParser("claude-code", CTX)(line), [legacy.parseClaudeJsonlLine(line, CTX)]);
  const gem = JSON.stringify({ sessionId: "g", messages: [{ id: "x", tokens: { input: 5, output: 1 } }] });
  assert.deepEqual(parseDocument("gemini-cli", gem, CTX), legacy.parseGeminiCliSessionJson(gem, CTX));
});

test("registry: stateful parsers get independent state per instance", () => {
  const a = createLineParser("codex", CTX);
  const b = createLineParser("codex", CTX);
  a(JSON.stringify({ type: "turn_context", payload: { turn_id: "t", model: "gpt-5.4" } }));
  assert.equal(a.state.currentModel, "gpt-5.4");
  assert.equal(b.state.currentModel, "");
});

test("registry: register / replace / unregister custom parsers", () => {
  const def = { id: "custom-x", kind: "line", sniff: (l) => l.includes('"custom_x"'), parseLine: () => null };
  registerParser(def, { priority: 1 });
  try {
    assert.throws(() => registerParser(def), /already registered/);
    registerParser({ ...def, label: "Custom X" }, { replace: true, priority: 1 });
    assert.equal(getParser("custom-x").label, "Custom X");
    assert.equal(detectLineFormat('{"custom_x":1,"prompt_tokens":1}'), "custom-x", "priority wins");
  } finally {
    assert.equal(unregisterParser("custom-x"), true);
  }
  assert.equal(detectLineFormat('{"custom_x":1}'), null);
});

test("registry: invalid definitions are rejected", () => {
  for (const bad of [null, {}, { id: "Bad Id", kind: "line", parseLine() {} }, { id: "x1", kind: "stream", parseLine() {} }, { id: "x2", kind: "line" }, { id: "x3", kind: "document" }, { id: "x4", kind: "line", parseLine() {}, sniff: 5 }, { id: "x5", kind: "line", parseLine() {}, filePatterns: ["*.json"] }]) {
    assert.throws(() => registerParser(bad), TypeError);
  }
});

test("registry: file path detection", () => {
  const cases = [
    ["/home/u/.claude/projects/-home-u-p/abc.jsonl", "claude-code"],
    ["/home/u/.codex/sessions/2026/12/15/rollout-1.jsonl", "codex"],
    ["/x/brain/c1/.system_generated/logs/transcript.jsonl", "antigravity"],
    ["/home/u/.config/magpie/usage.jsonl", "magpie"],
    ["/home/u/.gemini/tmp/h/chats/session-1.json", "gemini-cli"],
    ["/home/u/.local/share/opencode/storage/message/ses_1/msg_1.json", "opencode"],
    ["/repo/.aider.chat.history.md", "aider"],
    ["C:\\logs\\openrouter-2026.jsonl", "openai-compat"],
    ["/exports/team.usage.ndjson", "usagehub-ndjson"],
    ["/x/unknown.txt", null],
  ];
  for (const [p, id] of cases) assert.equal(detectParserForFile(p), id, p);
});

test("registry: per-line format sniffing across all line formats", () => {
  const cases = [
    ['{"type":"token_usage_record","payload":{"usage":{"input_tokens":1}}}', "codex"],
    [`{"schema":"${NDJSON_SCHEMA}","model":"x"}`, "usagehub-ndjson"],
    ['{"promptTokens":1,"completionTokens":2}', "usagehub-ndjson"],
    ['{"modelID":"m","tokens":{"input":1}}', "opencode"],
    ['{"object":"chat.completion","usage":{"prompt_tokens":1}}', "openai-compat"],
    ['{"object":"response","usage":{"input_tokens":1,"input_tokens_details":{}}}', "openai-compat"],
    ['{"type":"assistant","message":{"usage":{"input_tokens":1}}}', "claude-code"],
    ['{"step_index":1,"input_tokens":1}', "antigravity"],
    ['{"agent":"kimi","in":1}', "magpie"],
    ["> Tokens: 1k sent, 2 received.", "aider"],
    ["# aider chat started at 2026-12-15 10:00:00", "aider"],
    ["plain text", null],
    ["", null],
  ];
  for (const [line, id] of cases) assert.equal(detectLineFormat(line), id, line);
});

test("registry: auto parser routes a mixed stream and keeps per-format state", () => {
  const auto = createAutoLineParser(CTX);
  const lines = [
    JSON.stringify({ type: "turn_context", payload: { turn_id: "t1", model: "gpt-5.4" } }),
    JSON.stringify({ type: "token_usage_record", payload: { response_id: "r", turn_id: "t1", usage: { input_tokens: 100, output_tokens: 5 } } }),
    "# aider chat started at 2026-12-15 10:00:00",
    "> Main model: deepseek/deepseek-chat with diff edit format",
    "> Tokens: 2.5k sent, 120 received. Cost: $0.00 message, $0.00 session.",
    JSON.stringify({ id: "chatcmpl-1", object: "chat.completion", model: "gpt-4o-mini", usage: { prompt_tokens: 10, completion_tokens: 2 } }),
    "random noise",
  ];
  const evs = lines.flatMap((l) => auto(l));
  assert.deepEqual(evs.map((e) => e.client), ["codex", "aider", "openai-compat"]);
  assert.equal(evs[0].raw_model, "gpt-5.4");
  assert.equal(evs[1].raw_model, "deepseek/deepseek-chat");
  assert.equal(auto.stats.unknown, 1);
  assert.equal(auto.stats.aider, 3);
  assert.equal(auto.states().aider.seq, 1);
});

test("registry: parseDocument over a line parser splits on any newline style", () => {
  const text = ["> Model: gpt-4o", "> Tokens: 1,000 sent, 10 received.", "> Tokens: 2,000 sent, 20 received."].join("\r\n");
  assert.equal(parseDocument("aider", text, CTX).length, 2);
  assert.throws(() => parseDocument("missing", "", CTX), /unknown parser/);
  assert.throws(() => createLineParser("gemini-cli", CTX), /document parser/);
});

// ---------------- OpenCode ----------------

function ocMsg(over = {}) {
  return {
    id: "msg_01",
    sessionID: "ses_01",
    role: "assistant",
    modelID: "claude-sonnet-4-20250514",
    providerID: "anthropic",
    time: { created: TS, completed: TS + 5000 },
    path: { cwd: "/home/dev/work/opencode-proj/src", root: "/home/dev/work/opencode-proj" },
    cost: 0.123,
    tokens: { input: 1200, output: 340, reasoning: 40, cache: { read: 5000, write: 800 } },
    parts: [{ type: "text", text: SECRET }],
    system: [SECRET],
    ...over,
  };
}

test("opencode: storage message maps buckets, project root and provider", () => {
  const ev = parseOpenCodeLine(JSON.stringify(ocMsg()), CTX);
  invariants(ev, "opencode");
  assert.deepEqual([ev.input_tokens, ev.output_tokens, ev.cache_read_tokens, ev.cache_create_5m_tokens, ev.thinking_tokens], [1200, 340, 5000, 800, 40]);
  assert.equal(ev.project, "opencode-proj");
  assert.equal(ev.provider, "claude");
  assert.equal(ev.account_id, "opencode:anthropic");
  assert.equal(ev.ts, TS + 5000);
  assert.equal(ev.client, "opencode");
});

test("opencode: user messages and token-less objects are ignored", () => {
  assert.equal(parseOpenCodeLine(JSON.stringify(ocMsg({ role: "user" })), CTX), null);
  assert.equal(parseOpenCodeLine(JSON.stringify(ocMsg({ tokens: undefined })), CTX), null);
  assert.equal(parseOpenCodeLine(JSON.stringify(ocMsg({ tokens: { input: 0, output: 0, cache: { read: 0, write: 0 } } })), CTX), null);
  assert.equal(parseOpenCodeLine("{broken", CTX), null);
  assert.equal(parseOpenCodeLine("[1,2]", CTX), null);
});

test("opencode: dedup by session + message id; re-parse identical", () => {
  const a = parseOpenCodeLine(JSON.stringify(ocMsg()), CTX);
  const b = parseOpenCodeLine(JSON.stringify(ocMsg({ cost: 9 })), CTX);
  const c = parseOpenCodeLine(JSON.stringify(ocMsg({ id: "msg_02" })), CTX);
  assert.equal(a.event_key, b.event_key);
  assert.notEqual(a.event_key, c.event_key);
});

test("opencode: export document reads message info and falls back to step-finish parts", () => {
  const doc = {
    info: { id: "ses_9", title: SECRET },
    messages: [
      { info: ocMsg({ id: "m1", sessionID: undefined }), parts: [{ type: "text", text: SECRET }] },
      { info: { id: "m2", role: "user" }, parts: [{ type: "text", text: SECRET }] },
      {
        info: { id: "m3", role: "assistant", modelID: "gpt-5.4", providerID: "openai", time: { created: TS } },
        parts: [
          { type: "step-finish", id: "p1", messageID: "m3", tokens: { input: 100, output: 10, cache: { read: 50, write: 0 } } },
          { type: "step-finish", id: "p2", messageID: "m3", tokens: { input: 200, output: 20, cache: { read: 0, write: 0 } } },
          { type: "text", text: SECRET },
        ],
      },
    ],
  };
  const evs = parseOpenCodeDocument(JSON.stringify(doc), CTX);
  assert.equal(evs.length, 3);
  evs.forEach((e) => invariants(e, "oc-doc"));
  assert.equal(evs[0].session_id, "ses_9");
  assert.deepEqual(evs.slice(1).map((e) => e.input_tokens), [100, 200]);
  assert.equal(evs[1].provider, "openai");
});

test("opencode: document variants (array, single object, garbage)", () => {
  assert.equal(parseOpenCodeDocument(JSON.stringify([ocMsg(), ocMsg({ id: "m9" })]), CTX).length, 2);
  assert.equal(parseOpenCodeDocument(JSON.stringify(ocMsg()), CTX).length, 1);
  assert.deepEqual(parseOpenCodeDocument("nope", CTX), []);
  assert.deepEqual(parseOpenCodeDocument('{"messages":"x"}', CTX), []);
});

test("opencode: malformed counters coerced safely; object ids never stringify", () => {
  const ev = parseOpenCodeLine(JSON.stringify(ocMsg({ id: { a: 1 }, tokens: { input: -5, output: "12", reasoning: [1], cache: { read: 1e308, write: true } } })), CTX);
  invariants(ev, "oc-malformed");
  assert.deepEqual([ev.input_tokens, ev.output_tokens, ev.cache_read_tokens, ev.cache_create_5m_tokens], [0, 12, 0, 0]);
  assert.equal(ev.request_id, "");
});

// ---------------- Aider ----------------

test("aider: rounded counts expand to integers", () => {
  assert.equal(parseAiderCount("314"), 314);
  assert.equal(parseAiderCount("2,345"), 2345);
  assert.equal(parseAiderCount("2.5k"), 2500);
  assert.equal(parseAiderCount("12k"), 12000);
  assert.equal(parseAiderCount("1.2M"), 1200000);
  assert.equal(parseAiderCount("abc"), 0);
  assert.equal(parseAiderCount(""), 0);
});

const AIDER_LOG = `# aider chat started at 2026-12-15 10:23:45

> Aider v0.86.1
> Main model: claude-3-5-sonnet-20241022 with diff edit format, infinite output
> Weak model: claude-3-5-haiku-20241022
> Git repo: .git with 120 files

#### ${SECRET} please refactor the parser

Sure, here is the change ${SECRET}

> Tokens: 12k sent, 9.2k cache write, 1.5k cache hit, 314 received. Cost: $0.04 message, $0.04 session.

#### another ${SECRET}

> Tokens: 12,345 sent, 11k cache hit, 1.1k received. Cost: $0.02 message, $0.06 session.
> Model: gpt-4o with diff edit format
> Tokens: 3.4k sent, 250 received. Cost: $0.01 message, $0.07 session.
`;

test("aider: history yields one event per Tokens line with model switching and cache split", () => {
  const evs = parseAiderHistory(AIDER_LOG, CTX);
  assert.equal(evs.length, 3);
  evs.forEach((e) => invariants(e, "aider"));
  // sent (12k) includes cache write (9.2k) and cache hit (1.5k)
  assert.deepEqual([evs[0].input_tokens, evs[0].cache_create_5m_tokens, evs[0].cache_read_tokens, evs[0].output_tokens], [1300, 9200, 1500, 314]);
  assert.deepEqual([evs[1].input_tokens, evs[1].cache_read_tokens, evs[1].output_tokens], [1345, 11000, 1100]);
  assert.equal(evs[0].canonical_model, "claude-3-5-sonnet");
  assert.equal(evs[2].raw_model, "gpt-4o");
  assert.equal(evs[2].provider, "openai");
});

test("aider: session start time with explicit UTC offset, sequence-ordered timestamps", () => {
  const evs = parseAiderHistory(AIDER_LOG, CTX);
  assert.equal(evs[0].ts, Date.parse("2026-12-15T02:23:45Z") + 1);
  assert.equal(evs[2].ts, evs[0].ts + 2);
  assert.equal(evs[0].day_cst, "2026-12-15");
});

test("aider: event keys are stable across re-parses and distinct within a session", () => {
  const a = parseAiderHistory(AIDER_LOG, CTX).map((e) => e.event_key);
  const b = parseAiderHistory(AIDER_LOG, CTX).map((e) => e.event_key);
  assert.deepEqual(a, b);
  assert.equal(new Set(a).size, 3);
});

test("aider: a new session resets the sequence; sessions do not collide", () => {
  const two = AIDER_LOG + AIDER_LOG.replace("10:23:45", "11:00:00");
  const evs = parseAiderHistory(two, CTX);
  assert.equal(evs.length, 6);
  assert.equal(new Set(evs.map((e) => e.event_key)).size, 6);
  assert.equal(evs[3].request_id, "seq:1");
});

test("aider: stateful line parsing equals whole-history parsing (incremental tailing)", () => {
  const st = createAiderParserState();
  const inc = AIDER_LOG.split("\n").map((l) => parseAiderLine(l, st, CTX)).filter(Boolean);
  assert.deepEqual(inc, parseAiderHistory(AIDER_LOG, CTX));
  const restored = createAiderParserState(JSON.parse(JSON.stringify(st)));
  assert.equal(restored.seq, 3);
  assert.equal(restored.model, "gpt-4o");
});

test("aider: conversation text that merely mentions tokens is not parsed", () => {
  const text = "#### how many Tokens: 10k sent are used?\nThe Tokens: 5k sent line is printed by aider.\n";
  assert.deepEqual(parseAiderHistory(text, CTX), []);
});

test("aider: inconsistent counts (cache > sent) clamp uncached input to zero", () => {
  const [ev] = parseAiderHistory("> Model: gpt-4o\n> Tokens: 1k sent, 2k cache hit, 5 received.", CTX);
  assert.equal(ev.input_tokens, 0);
  assert.equal(ev.cache_read_tokens, 2000);
});

test("aider: malformed Tokens lines and model names are sanitized", () => {
  const st = createAiderParserState();
  parseAiderLine("> Main model: evil<script>model with diff", st, CTX);
  assert.equal(st.model, "evilscriptmodel");
  assert.equal(parseAiderLine("> Tokens: lots sent, many received.", st, CTX), null);
  assert.equal(parseAiderLine("> Tokens: 0 sent, 0 received.", st, CTX), null);
});

test("aider: without a session header the fallback timestamp is used", () => {
  const evs = parseAiderHistory("> Model: gpt-4o\n> Tokens: 1k sent, 1 received.", CTX);
  assert.equal(evs[0].ts, TS);
});

// ---------------- OpenAI-compatible ----------------

test("openai-compat: chat.completion with cached and reasoning token details", () => {
  const ev = parseOpenAiCompatLine(
    JSON.stringify({
      id: "chatcmpl-abc",
      object: "chat.completion",
      created: TS / 1000,
      model: "gpt-4o-2024-08-06",
      choices: [{ message: { role: "assistant", content: SECRET } }],
      usage: { prompt_tokens: 1000, completion_tokens: 300, total_tokens: 1300, prompt_tokens_details: { cached_tokens: 600 }, completion_tokens_details: { reasoning_tokens: 120 } },
    }),
    CTX,
  );
  invariants(ev, "chat");
  assert.deepEqual([ev.input_tokens, ev.cache_read_tokens, ev.output_tokens, ev.thinking_tokens], [400, 600, 300, 120]);
  assert.equal(ev.ts, TS);
  assert.equal(ev.request_id, "chatcmpl-abc");
  assert.equal(ev.provider, "openai");
});

test("openai-compat: DeepSeek prompt_cache_hit / miss tokens", () => {
  const ev = parseOpenAiCompatLine(JSON.stringify({ id: "ds-1", model: "deepseek-reasoner", usage: { prompt_tokens: 1000, completion_tokens: 50, prompt_cache_hit_tokens: 700, prompt_cache_miss_tokens: 300, completion_tokens_details: { reasoning_tokens: 30 } } }), CTX);
  assert.deepEqual([ev.input_tokens, ev.cache_read_tokens, ev.output_tokens], [300, 700, 50]);
  assert.equal(ev.provider, "deepseek");
  assert.equal(ev.cost_usd, calculateCostUsd({ model: "deepseek-reasoner", inputTokens: 300, cacheReadTokens: 700, outputTokens: 50 }).costUsd);
});

test("openai-compat: Responses API usage", () => {
  const ev = parseOpenAiCompatLine(JSON.stringify({ id: "resp_1", object: "response", created_at: TS / 1000, model: "gpt-5.4", output: [{ content: [{ text: SECRET }] }], usage: { input_tokens: 5000, input_tokens_details: { cached_tokens: 4000 }, output_tokens: 800, output_tokens_details: { reasoning_tokens: 500 } } }), CTX);
  assert.deepEqual([ev.input_tokens, ev.cache_read_tokens, ev.output_tokens, ev.thinking_tokens], [1000, 4000, 800, 500]);
});

test("openai-compat: OpenRouter routed model resolves family pricing and provider", () => {
  const ev = parseOpenAiCompatLine(JSON.stringify({ id: "gen-1", model: "anthropic/claude-3.5-sonnet", provider: "Anthropic", usage: { prompt_tokens: 2000, completion_tokens: 100, prompt_tokens_details: { cached_tokens: 0, cache_write_tokens: 1500 } } }), CTX);
  assert.equal(ev.canonical_model, "claude-3-5-sonnet");
  assert.equal(ev.provider, "claude");
  assert.deepEqual([ev.input_tokens, ev.cache_create_5m_tokens], [500, 1500]);
  assert.equal(ev.account_id, "api:Anthropic");
});

test("openai-compat: proxy wrappers (response/body/data) and request ids", () => {
  for (const k of ["response", "body", "data"]) {
    const ev = parseOpenAiCompatLine(JSON.stringify({ timestamp: "2026-12-15T02:00:00Z", request_id: "req-9", [k]: { model: "gpt-4.1", usage: { prompt_tokens: 10, completion_tokens: 1 } }, request: { messages: [{ content: SECRET }] } }), CTX);
    invariants(ev, k);
    assert.equal(ev.request_id, "req-9");
    assert.equal(ev.ts, TS);
  }
});

test("openai-compat: streaming chunks without usage are skipped; final chunk counted once", () => {
  const chunk = (usage) => JSON.stringify({ id: "chatcmpl-s", object: "chat.completion.chunk", model: "gpt-4o", choices: [{ delta: { content: SECRET } }], usage });
  assert.equal(parseOpenAiCompatLine(chunk(null), CTX), null);
  const a = parseOpenAiCompatLine(chunk({ prompt_tokens: 10, completion_tokens: 3 }), CTX);
  const b = parseOpenAiCompatLine(chunk({ prompt_tokens: 10, completion_tokens: 3 }), CTX);
  assert.equal(a.event_key, b.event_key);
});

test("openai-compat: cached > prompt is clamped; no id falls back to a content-free composite key", () => {
  assert.deepEqual(normalizeOpenAiUsage({ prompt_tokens: 100, prompt_tokens_details: { cached_tokens: 500 } }), { input: 0, cacheRead: 100, cacheWrite5m: 0, output: 0, thinking: 0 });
  const ev = parseOpenAiCompatLine(JSON.stringify({ model: "gpt-4o", created: TS / 1000, usage: { prompt_tokens: 7, completion_tokens: 1 } }), CTX);
  invariants(ev, "noid");
  assert.equal(ev.request_id, "");
});

test("openai-compat: provider inference from model prefix", () => {
  assert.equal(providerFromModel("anthropic/claude-x"), "claude");
  assert.equal(providerFromModel("google/gemini-2.5-pro"), "gemini");
  assert.equal(providerFromModel("mistralai/codestral-2501"), "mistral");
  assert.equal(providerFromModel("gpt-4o"), "");
  assert.equal(providerFromModel("x", "DeepSeek"), "deepseek");
});

test("openai-compat: garbage / non-usage lines return null", () => {
  for (const l of ["", "{", "[]", '{"usage":5}', '{"model":"x"}', '{"usage":{"prompt_tokens":0,"completion_tokens":0}}', "null"]) {
    assert.equal(parseOpenAiCompatLine(l, CTX), null, l);
  }
});

// ---------------- NDJSON / Copilot ----------------

const NDJ = (over = {}) => ({ schema: NDJSON_SCHEMA, ts: "2026-12-15T02:00:00Z", model: "gpt-4.1", client: "copilot", input_tokens: 1200, output_tokens: 300, cache_read_tokens: 4000, reasoning_tokens: 0, request_id: "cp-1", session_id: "s-1", project: "/home/dev/repos/copilot-proj", ...over });

test("ndjson: valid usagehub.v1 record parses into a copilot event", () => {
  const ev = parseUsageNdjsonLine(JSON.stringify(NDJ()), CTX);
  invariants(ev, "ndjson");
  assert.equal(ev.source_type, "copilot_import");
  assert.equal(ev.client, "copilot");
  assert.equal(ev.project, "copilot-proj");
  assert.deepEqual([ev.input_tokens, ev.output_tokens, ev.cache_read_tokens], [1200, 300, 4000]);
  assert.equal(ev.ts, TS);
});

test("ndjson: content-bearing fields are stripped and reported; event never contains them", () => {
  const rec = NDJ({ prompt: SECRET, messages: [{ content: SECRET }], completion: SECRET, choices: [SECRET], suggestion: SECRET });
  const v = validateUsageRecord(rec);
  assert.equal(v.ok, true);
  assert.deepEqual(v.stripped.sort(), ["choices", "completion", "messages", "prompt", "suggestion"]);
  assert.match(v.warnings.join(" "), /privacy/);
  assert.ok(!JSON.stringify(v.record).includes(SECRET));
  invariants(parseUsageNdjsonLine(JSON.stringify(rec), CTX), "strip");
});

test("ndjson: strict type validation rejects string counters, negatives, huge and non-finite values", () => {
  for (const bad of [{ input_tokens: "1200" }, { output_tokens: -1 }, { cache_read_tokens: 1e12 }, { input_tokens: null }]) {
    const v = validateUsageRecord(NDJ(bad));
    assert.equal(v.ok, false, JSON.stringify(bad));
    assert.equal(parseUsageNdjsonLine(JSON.stringify(NDJ(bad)), CTX), null);
  }
});

test("ndjson: required fields and schema version", () => {
  assert.match(validateUsageRecord(NDJ({ model: undefined })).errors.join(), /model: required/);
  assert.match(validateUsageRecord({ schema: NDJSON_SCHEMA, ts: "2026-12-15T00:00:00Z", model: "x" }).errors.join(), /token counter/);
  assert.match(validateUsageRecord(NDJ({ ts: undefined })).errors.join(), /ts: required/);
  assert.match(validateUsageRecord(NDJ({ ts: "yesterday" })).errors.join(), /ts: invalid/);
  assert.match(validateUsageRecord(NDJ({ ts: 1e20 })).errors.join(), /ts: invalid/);
  assert.match(validateUsageRecord(NDJ({ schema: "usagehub.v9" })).errors.join(), /unsupported/);
  assert.match(validateUsageRecord(NDJ({ input_tokens: 0, output_tokens: 0, cache_read_tokens: 0 })).errors.join(), /zero/);
  assert.equal(validateUsageRecord("x").ok, false);
  assert.equal(validateUsageRecord([1]).ok, false);
});

test("ndjson: id / model strings are validated (no control chars, bounded length)", () => {
  assert.equal(validateUsageRecord(NDJ({ request_id: "a\nb" })).ok, false);
  assert.equal(validateUsageRecord(NDJ({ request_id: "x".repeat(200) })).ok, false);
  assert.equal(validateUsageRecord(NDJ({ model: "gpt<script>" })).ok, false);
  assert.equal(validateUsageRecord(NDJ({ session_id: 5 })).ok, false);
});

test("ndjson: unknown fields are warnings by default and errors in strict mode", () => {
  const v = validateUsageRecord(NDJ({ editor: "vscode" }));
  assert.equal(v.ok, true);
  assert.match(v.warnings.join(), /editor: unknown field/);
  assert.equal(validateUsageRecord(NDJ({ editor: "vscode" }), { strict: true }).ok, false);
  assert.equal(parseUsageNdjsonLine(JSON.stringify(NDJ({ editor: "vscode" })), { ...CTX, strict: true }), null);
});

test("ndjson: Copilot camelCase aliases (promptTokens include cachedTokens)", () => {
  const ev = parseUsageNdjsonLine(JSON.stringify({ timestamp: TS, modelId: "claude-sonnet-4", promptTokens: 5000, cachedTokens: 3000, completionTokens: 200, requestId: "c1", conversationId: "conv", tool: "copilot" }), CTX);
  assert.deepEqual([ev.input_tokens, ev.cache_read_tokens, ev.output_tokens], [2000, 3000, 200]);
  assert.equal(ev.session_id, "conv");
  assert.equal(ev.provider, "claude");
  assert.match(validateUsageRecord({ timestamp: TS, model: "x", promptTokens: 10, cachedTokens: 20 }).errors.join(), /exceeds/);
});

test("ndjson: dedup by client+request id; fallback key without id is stable", () => {
  const a = parseUsageNdjsonLine(JSON.stringify(NDJ()), CTX);
  assert.equal(a.event_key, parseUsageNdjsonLine(JSON.stringify(NDJ({ output_tokens: 999 })), CTX).event_key);
  assert.notEqual(a.event_key, parseUsageNdjsonLine(JSON.stringify(NDJ({ client: "cursor" })), CTX).event_key);
  const n1 = parseUsageNdjsonLine(JSON.stringify(NDJ({ request_id: undefined })), CTX);
  const n2 = parseUsageNdjsonLine(JSON.stringify(NDJ({ request_id: undefined })), CTX);
  assert.equal(n1.event_key, n2.event_key);
});

test("ndjson: project paths are reduced to a project name (no home path leak)", () => {
  assert.equal(parseUsageNdjsonLine(JSON.stringify(NDJ({ project: "/Users/alice" })), CTX).project, "(workspace)");
  assert.equal(parseUsageNdjsonLine(JSON.stringify(NDJ({ project: "C:\\Users\\bob\\code\\app" })), CTX).project, "app");
});

test("ndjson: prototype-pollution keys are inert", () => {
  const line = `{"schema":"${NDJSON_SCHEMA}","ts":"2026-12-15T00:00:00Z","model":"gpt-4.1","input_tokens":5,"__proto__":{"polluted":true},"constructor":{"prototype":{"x":1}}}`;
  const ev = parseUsageNdjsonLine(line, CTX);
  invariants(ev, "proto");
  assert.equal({}.polluted, undefined);
});

// ---------------- shared / pricing ----------------

test("common: model names are sanitized to identifier characters", () => {
  assert.equal(sanitizeModelName("gpt-4o <img src=x>"), "gpt-4o img srcx");
  assert.equal(sanitizeModelName({ a: 1 }), "");
  assert.equal(sanitizeModelName("anthropic/claude-sonnet-4-5[1m]"), "anthropic/claude-sonnet-4-5[1m]");
});

test("pricing: models surfaced by the new tools resolve to non-fallback rules", () => {
  for (const m of ["codestral-2501", "mistralai/devstral-small-2507", "devstral-medium-2507", "mistral-large-2411", "qwen/qwen3-coder-plus", "qwen3-235b-a22b", "meta-llama/llama-3.3-70b-instruct", "deepseek/deepseek-chat", "openrouter/anthropic/claude-3.5-sonnet"]) {
    assert.equal(getModelRate(m).isFallback, false, m);
  }
  assert.deepEqual(validatePricingTable(), []);
});

test("privacy: fuzzed records with secrets in every free-text slot never leak through any new parser", () => {
  let seed = 7;
  const r = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
  const keys = ["prompt", "content", "text", "messages", "title", "summary", "note", "parts", "choices", "output", "input", "system"];
  for (let i = 0; i < 300; i++) {
    const extra = {};
    for (const k of keys) if (r() < 0.5) extra[k] = r() < 0.5 ? SECRET : [{ text: SECRET }];
    const lines = [
      JSON.stringify(ocMsg({ ...extra, id: `m${i}` })),
      JSON.stringify({ id: `c${i}`, model: "gpt-4o", usage: { prompt_tokens: 10 + i, completion_tokens: 1 }, ...extra }),
      JSON.stringify(NDJ({ ...Object.fromEntries(Object.entries(extra).filter(([k]) => k !== "input" && k !== "output")), request_id: `n${i}` })),
    ];
    const evs = [parseOpenCodeLine(lines[0], CTX), parseOpenAiCompatLine(lines[1], CTX), parseUsageNdjsonLine(lines[2], CTX)];
    evs.forEach((e, k) => {
      if (e) invariants(e, `fuzz${i}.${k}`);
    });
  }
  // Aider: only the first whitespace-free token after "Model:" is kept, so prose never follows it
  const [aiderEv] = parseAiderHistory(`> Model: gpt-4o ${SECRET} with diff\n#### ${SECRET}\n> Tokens: 1k sent, 1 received.`, CTX);
  invariants(aiderEv, "aider-privacy");
  assert.equal(aiderEv.raw_model, "gpt-4o");
});
