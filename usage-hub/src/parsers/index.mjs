// Pluggable usage-parser registry.
//
// Each parser definition:
//   {
//     id: "claude-code",                  // unique
//     label: "Claude Code JSONL",
//     kind: "line" | "document",          // per-line JSONL/transcript, or whole-file JSON
//     filePatterns: [RegExp],             // optional: file path detection
//     sniff(line) -> boolean,             // optional: cheap string test for mixed streams (line kind)
//     createState(initial) -> state,      // optional: per-file JSON-serializable state
//     parseLine(line, state, context) -> event | event[] | null      (kind "line")
//     parseDocument(text, context) -> event[]                        (kind "document")
//   }
// The original exports of src/parser.mjs are untouched; the built-in entries below only wrap them.
import {
  createAntigravityParserState,
  createCodexParserState,
  parseAntigravityTranscriptLine,
  parseAntigravityTranscriptObject,
  parseClaudeJsonlLine,
  parseClaudeJsonlObject,
  parseCodexJsonlLine,
  parseCodexJsonlObject,
  parseGeminiCliSessionJson,
  parseMagpieUsageLine,
  parseMagpieUsageObject,
} from "../parser.mjs";
import { AIDER_ID, createAiderParserState, parseAiderHistory, parseAiderLine, sniffAider } from "./aider.mjs";
import { NDJSON_ID, NDJSON_SCHEMA, parseUsageNdjsonLine, sniffUsageNdjson } from "./ndjson.mjs";
import { OPENAI_COMPAT_ID, parseOpenAiCompatLine, sniffOpenAiCompat } from "./openai-compat.mjs";
import { OPENCODE_ID, parseOpenCodeDocument, parseOpenCodeLine, sniffOpenCode } from "./opencode.mjs";

const registry = new Map();
// Sniff order for mixed streams: most specific markers first
let sniffOrder = [];
// Built-in fast-path descriptors, keyed by parser id. Only honoured while the registered entry is
// the built-in one (a user `registerParser({ id: "codex", ... }, { replace: true })` disables it).
const builtinFast = new Map();

function assertDef(def) {
  if (!def || typeof def !== "object") throw new TypeError("parser definition must be an object");
  if (typeof def.id !== "string" || !/^[a-z0-9][a-z0-9._-]{0,47}$/.test(def.id)) throw new TypeError(`invalid parser id: ${def.id}`);
  if (def.kind !== "line" && def.kind !== "document") throw new TypeError(`${def.id}: kind must be "line" or "document"`);
  if (def.kind === "line" && typeof def.parseLine !== "function") throw new TypeError(`${def.id}: parseLine required`);
  if (def.kind === "document" && typeof def.parseDocument !== "function") throw new TypeError(`${def.id}: parseDocument required`);
  if (def.sniff !== undefined && typeof def.sniff !== "function") throw new TypeError(`${def.id}: sniff must be a function`);
  if (def.filePatterns !== undefined && (!Array.isArray(def.filePatterns) || !def.filePatterns.every((r) => r instanceof RegExp))) {
    throw new TypeError(`${def.id}: filePatterns must be RegExp[]`);
  }
}

/**
 * Register a parser. `priority` (lower = sniffed earlier, default 100) orders mixed-stream detection.
 * Re-registering an id requires `{ replace: true }`.
 */
export function registerParser(def, { replace = false, priority = 100 } = {}) {
  assertDef(def);
  if (registry.has(def.id) && !replace) throw new Error(`parser already registered: ${def.id}`);
  const entry = Object.freeze({ label: def.id, filePatterns: [], ...def, priority });
  registry.set(def.id, entry);
  if (builtinFast.has(def.id) && builtinFast.get(def.id).entry !== entry) builtinFast.delete(def.id);
  sniffOrder = [...registry.values()].filter((d) => d.kind === "line" && d.sniff).sort((a, b) => a.priority - b.priority);
  return entry;
}

export function unregisterParser(id) {
  const ok = registry.delete(id);
  builtinFast.delete(id);
  sniffOrder = sniffOrder.filter((d) => d.id !== id);
  return ok;
}

export function getParser(id) {
  return registry.get(id) || null;
}

export function listParsers() {
  return [...registry.values()].map(({ id, label, kind, priority, filePatterns }) => ({
    id,
    label,
    kind,
    priority,
    filePatterns: filePatterns.map(String),
  }));
}

/** Pick a parser by file path (first registered pattern match). */
export function detectParserForFile(filePath) {
  const p = String(filePath || "").replace(/\\/g, "/");
  for (const def of registry.values()) {
    if (def.filePatterns.some((re) => re.test(p))) return def.id;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Single-pass marker scan (fast router)
// ---------------------------------------------------------------------------
//
// Every built-in sniff is a conjunction/disjunction of literal `"marker"` substring tests. Instead
// of ~20 String#includes scans per line, one sticky-free global regex walks the line once and sets
// one bit per marker found. The lookahead `(?=")` leaves each closing quote unconsumed, so markers
// that share a quote (`"a""b"`) are still all seen; composite markers (`"object":"response"`) are
// tried first at a position and contain no quote that could start another marker. The resulting
// bitmask reproduces the legacy substring semantics exactly (see tests/parsers-router.test.mjs).

const MARKERS = [
  // composites / prefixes first: at one position the regex alternation tries left to right
  ['object":"response', "OBJ_RESPONSE"],
  [`schema":"${NDJSON_SCHEMA}`, "SCHEMA"],
  [`schema": "${NDJSON_SCHEMA}`, "SCHEMA"],
  ["token_usage_record", "CODEX"],
  ["turn_context", "CODEX"],
  ["session_meta", "CODEX"],
  ["token_count", "CODEX"],
  ["promptTokens", "PROMPT_TOKENS_CC"],
  ["completionTokens", "COMPLETION_TOKENS_CC"],
  ["modelID", "MODEL_ID"],
  ["tokens", "TOKENS"],
  ["prompt_tokens", "PROMPT_TOKENS"],
  ["input_tokens_details", "INPUT_TOKENS_DETAILS"],
  ["prompt_cache_hit_tokens", "PROMPT_CACHE_HIT"],
  ["usage", "USAGE"],
  ["message", "MESSAGE"],
  ["step_index", "STEP_INDEX"],
  ["input_tokens", "INPUT_TOKENS"],
  ["output_tokens", "OUTPUT_TOKENS"],
  ["created_at", "CREATED_AT"],
  ["agent", "AGENT"],
  ["in", "IN"],
];
const CHAT_COMPLETION_PREFIX = "chat.completion"; // legacy test has no closing quote

/** Bit values per marker name (exported for tests / custom fast sniffs). */
export const MARKER_BITS = Object.freeze(
  Object.fromEntries([...new Set([...MARKERS.map(([, n]) => n), "CHAT_COMPLETION"])].map((n, i) => [n, 2 ** i])),
);
const B = MARKER_BITS;
const reEscape = (x) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const MARKER_RE = new RegExp(
  `"(?:(?:${MARKERS.map(([m]) => reEscape(m)).join("|")})(?=")|${reEscape(CHAT_COMPLETION_PREFIX)})`,
  "g",
);
const MARKER_LOOKUP = new Map([...MARKERS.map(([m, n]) => [`"${m}`, B[n]]), [`"${CHAT_COMPLETION_PREFIX}`, B.CHAT_COMPLETION]]);

/** One pass over the line: bitmask of every built-in marker it contains. */
export function scanLineMarkers(line) {
  const s = String(line ?? "");
  if (s.indexOf('"') === -1) return 0;
  MARKER_RE.lastIndex = 0;
  let mask = 0;
  let m;
  while ((m = MARKER_RE.exec(s)) !== null) mask |= MARKER_LOOKUP.get(m[0]);
  return mask;
}

const has = (mask, bits) => (mask & bits) === bits;
const any = (mask, bits) => (mask & bits) !== 0;

/** Legacy detection: every registered sniff() evaluated in priority order (reference semantics). */
export function detectLineFormatLegacy(line) {
  const s = String(line ?? "");
  if (!s.trim()) return null;
  for (const def of sniffOrder) {
    if (def.sniff(s)) return def.id;
  }
  return null;
}

// Route with the marker mask; returns the parser entry (or null). `out.mask` receives the mask.
function routeFast(s, out) {
  let mask = -1;
  for (const def of sniffOrder) {
    const fast = builtinFast.get(def.id);
    if (fast && fast.entry === def) {
      if (mask === -1) mask = scanLineMarkers(s);
      if (fast.sniff(mask, s)) {
        out.mask = mask;
        return def;
      }
    } else if (def.sniff(s)) {
      out.mask = mask;
      return def;
    }
  }
  return null;
}

/** Detect the format of a single line in a mixed stream (null when no parser claims it). */
export function detectLineFormat(line) {
  const s = String(line ?? "");
  if (!s.trim()) return null;
  const def = routeFast(s, {});
  return def ? def.id : null;
}

function toArray(r) {
  if (!r) return [];
  return Array.isArray(r) ? r : [r];
}

/** Bind a line parser with fresh per-file state: returns `(line) => event[]` (+ `.state`). */
export function createLineParser(id, context = {}, initialState) {
  const def = registry.get(id);
  if (!def) throw new Error(`unknown parser: ${id}`);
  if (def.kind !== "line") throw new Error(`${id} is a document parser`);
  const state = def.createState ? def.createState(initialState || {}) : null;
  const fn = (line) => toArray(def.parseLine(line, state, context));
  fn.state = state;
  fn.id = id;
  return fn;
}

/** Parse a whole document (document parsers) or every line of a text (line parsers). */
export function parseDocument(id, text, context = {}) {
  const def = registry.get(id);
  if (!def) throw new Error(`unknown parser: ${id}`);
  if (def.kind === "document") return toArray(def.parseDocument(text, context));
  const parse = createLineParser(id, context);
  const out = [];
  for (const line of String(text ?? "").split(/\r\n|\r|\n/)) for (const ev of parse(line)) out.push(ev);
  return out;
}

/**
 * Auto-detecting parser for mixed multi-tool streams: each line is sniffed and routed to a lazily
 * created per-format parser (so stateful formats keep their own state). Returns `(line) => event[]`.
 * `stats` counts lines per detected format plus `unknown`.
 */
export function createAutoLineParser(context = {}, { router = "fast" } = {}) {
  if (router !== "fast" && router !== "legacy") throw new TypeError(`router must be "fast" or "legacy"`);
  const parsers = new Map();
  const stats = { unknown: 0 };
  const getParser = (id) => {
    let p = parsers.get(id);
    if (!p) {
      p = createLineParser(id, context);
      parsers.set(id, p);
    }
    return p;
  };
  let fn;
  if (router === "legacy") {
    fn = (line) => {
      const id = detectLineFormatLegacy(line);
      if (!id) {
        stats.unknown++;
        return [];
      }
      stats[id] = (stats[id] || 0) + 1;
      return getParser(id)(line);
    };
  } else {
    const route = { mask: -1 };
    fn = (line) => {
      const s = String(line ?? "");
      const def = s.trim() ? routeFast(s, route) : null;
      if (!def) {
        stats.unknown++;
        return [];
      }
      const id = def.id;
      stats[id] = (stats[id] || 0) + 1;
      const p = getParser(id);
      const fast = builtinFast.get(id);
      if (!fast || fast.entry !== def || !fast.parseObject) return p(s);
      // Single JSON.parse: same trim / "{" / pre-check / parse-failure semantics as the line parser.
      if (fast.pre && !fast.pre(route.mask)) return [];
      const t = s.trim();
      if (t.charCodeAt(0) !== 0x7b) return [];
      let o;
      try {
        o = JSON.parse(t);
      } catch {
        return [];
      }
      return toArray(fast.parseObject(o, p.state, context));
    };
  }
  fn.router = router;
  fn.stats = stats;
  fn.states = () => Object.fromEntries([...parsers].map(([k, p]) => [k, p.state]));
  return fn;
}

// ---------------------------------------------------------------------------
// Built-in parsers
// ---------------------------------------------------------------------------

const CODEX_MARKERS = ['"token_usage_record"', '"turn_context"', '"session_meta"', '"token_count"'];

export function registerBuiltinParsers() {
  const defs = [
    [
      {
        id: "codex",
        label: "OpenAI Codex rollout JSONL",
        kind: "line",
        filePatterns: [/\/\.(?:codex|ccpool-codex)\/sessions\/.*rollout-[^/]*\.jsonl$/],
        sniff: (l) => CODEX_MARKERS.some((m) => l.includes(m)),
        fast: { sniff: (m) => any(m, B.CODEX), parseObject: (o, st, ctx) => parseCodexJsonlObject(o, st, ctx) },
        createState: (init) => createCodexParserState(init),
        parseLine: (line, st, ctx) => parseCodexJsonlLine(line, st, ctx),
      },
      10,
    ],
    [
      {
        id: NDJSON_ID,
        label: "UsageHub / Copilot NDJSON import",
        kind: "line",
        filePatterns: [/\.usage\.ndjson$/, /\/copilot[^/]*\.ndjson$/i],
        sniff: sniffUsageNdjson,
        fast: { sniff: (m) => any(m, B.SCHEMA) || has(m, B.PROMPT_TOKENS_CC | B.COMPLETION_TOKENS_CC), parseObject: (o, _st, ctx) => parseUsageNdjsonLine(o, ctx) },
        parseLine: (line, _st, ctx) => parseUsageNdjsonLine(line, ctx),
      },
      20,
    ],
    [
      {
        id: OPENCODE_ID,
        label: "OpenCode message JSON / JSONL",
        kind: "line",
        filePatterns: [/\/opencode\/storage\/message\/[^/]+\/[^/]+\.json$/],
        sniff: sniffOpenCode,
        fast: { sniff: (m) => has(m, B.MODEL_ID | B.TOKENS), parseObject: (o, _st, ctx) => parseOpenCodeLine(o, ctx) },
        parseLine: (line, _st, ctx) => parseOpenCodeLine(line, ctx),
      },
      30,
    ],
    [
      {
        id: OPENAI_COMPAT_ID,
        label: "OpenAI-compatible response log (OpenAI / DeepSeek / OpenRouter)",
        kind: "line",
        filePatterns: [/\/(?:openai|deepseek|openrouter|litellm)[^/]*\.jsonl$/i],
        sniff: sniffOpenAiCompat,
        fast: {
          sniff: (m) => any(m, B.PROMPT_TOKENS | B.CHAT_COMPLETION | B.INPUT_TOKENS_DETAILS | B.PROMPT_CACHE_HIT) || has(m, B.OBJ_RESPONSE | B.USAGE),
          parseObject: (o, _st, ctx) => parseOpenAiCompatLine(o, ctx),
        },
        parseLine: (line, _st, ctx) => parseOpenAiCompatLine(line, ctx),
      },
      40,
    ],
    [
      {
        id: "claude-code",
        label: "Claude Code JSONL",
        kind: "line",
        filePatterns: [/\/\.claude\/projects\/[^/]+\/[^/]+\.jsonl$/],
        sniff: (l) => l.includes('"message"') && l.includes('"usage"'),
        fast: { sniff: (m) => has(m, B.MESSAGE | B.USAGE), parseObject: (o, _st, ctx) => parseClaudeJsonlObject(o, ctx) },
        parseLine: (line, _st, ctx) => parseClaudeJsonlLine(line, ctx),
      },
      50,
    ],
    [
      {
        id: "antigravity",
        label: "Antigravity transcript.jsonl",
        kind: "line",
        filePatterns: [/\/\.system_generated\/logs\/transcript\.jsonl$/],
        sniff: (l) => l.includes('"step_index"') || (l.includes('"input_tokens"') && l.includes('"created_at"')),
        fast: {
          sniff: (m) => any(m, B.STEP_INDEX) || has(m, B.INPUT_TOKENS | B.CREATED_AT),
          pre: (m) => any(m, B.INPUT_TOKENS | B.OUTPUT_TOKENS),
          parseObject: (o, st, ctx) => parseAntigravityTranscriptObject(o, st, ctx),
        },
        createState: (init) => createAntigravityParserState(init),
        parseLine: (line, st, ctx) => parseAntigravityTranscriptLine(line, st, ctx),
      },
      60,
    ],
    [
      {
        id: "magpie",
        label: "Magpie gateway usage.jsonl",
        kind: "line",
        filePatterns: [/\/magpie\/usage\.jsonl$/],
        sniff: (l) => l.includes('"agent"') && l.includes('"in"'),
        fast: { sniff: (m) => has(m, B.AGENT | B.IN), parseObject: (o, _st, ctx) => parseMagpieUsageObject(o, ctx) },
        parseLine: (line, _st, ctx) => parseMagpieUsageLine(line, ctx),
      },
      70,
    ],
    [
      {
        id: AIDER_ID,
        label: "Aider chat history (.aider.chat.history.md)",
        kind: "line",
        filePatterns: [/\.aider\.chat\.history\.md$/],
        sniff: sniffAider,
        fast: { sniff: (_m, l) => sniffAider(l) },
        createState: (init) => createAiderParserState(init),
        parseLine: (line, st, ctx) => parseAiderLine(line, st, ctx),
      },
      80,
    ],
    [
      {
        id: "gemini-cli",
        label: "Gemini CLI session-*.json",
        kind: "document",
        filePatterns: [/\/\.gemini\/tmp\/[^/]+\/chats\/session-[^/]*\.json$/],
        parseDocument: (text, ctx) => parseGeminiCliSessionJson(text, ctx),
      },
      200,
    ],
    [
      {
        id: "opencode-export",
        label: "OpenCode export document",
        kind: "document",
        filePatterns: [/opencode[^/]*export[^/]*\.json$/i],
        parseDocument: (text, ctx) => parseOpenCodeDocument(text, ctx),
      },
      210,
    ],
    [
      {
        id: "aider-history",
        label: "Aider chat history (whole file)",
        kind: "document",
        parseDocument: (text, ctx) => parseAiderHistory(text, ctx),
      },
      220,
    ],
  ];
  for (const [{ fast, ...def }, priority] of defs) {
    builtinFast.delete(def.id);
    const entry = registerParser(def, { replace: true, priority });
    if (fast) builtinFast.set(def.id, { ...fast, entry });
  }
}

registerBuiltinParsers();

export { parseAiderHistory, parseAiderLine, createAiderParserState } from "./aider.mjs";
export { parseOpenCodeDocument, parseOpenCodeLine } from "./opencode.mjs";
export { normalizeOpenAiUsage, parseOpenAiCompatLine, providerFromModel } from "./openai-compat.mjs";
export { NDJSON_SCHEMA, parseUsageNdjsonLine, validateUsageRecord } from "./ndjson.mjs";
