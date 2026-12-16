// Standard NDJSON usage import (`usagehub.v1`) with strict schema validation and privacy stripping.
// Also accepts GitHub Copilot-style camelCase records exported by editor extensions / proxies.
//
// usagehub.v1 record (one JSON object per line):
//   { "schema": "usagehub.v1", "ts": "2026-12-15T01:02:03Z" | 1765760523000,
//     "model": "gpt-4.1", "provider": "openai", "client": "copilot",
//     "input_tokens": 1200,            // UNCACHED input
//     "output_tokens": 300,            // includes reasoning
//     "cache_read_tokens": 4000, "cache_write_tokens": 0, "cache_write_1h_tokens": 0,
//     "reasoning_tokens": 120,
//     "request_id": "...", "session_id": "...", "project": "/abs/or/name", "account_id": "..." }
// Copilot-style aliases: timestamp, promptTokens (INCLUDES cachedTokens), completionTokens,
//   cachedTokens, reasoningTokens, requestId, conversationId|sessionId, modelId|model.
//
// Strict: counters must be JSON numbers (non-negative, finite, <= 1e11); ids must be short
// printable strings. Unknown keys are dropped; keys that could carry conversation content
// (prompt, messages, content, completion, choices, ...) are dropped AND reported.
import { MAX_TOKENS_PER_FIELD, normalizeProjectName, tryParseTimestampMs } from "../parser.mjs";
import { buildUsageEvent, obj, parseJsonObject } from "./common.mjs";

export const NDJSON_ID = "usagehub-ndjson";
export const NDJSON_SCHEMA = "usagehub.v1";

const COUNTER_KEYS = {
  input_tokens: "input",
  output_tokens: "output",
  cache_read_tokens: "cacheRead",
  cache_write_tokens: "cacheWrite5m",
  cache_write_5m_tokens: "cacheWrite5m",
  cache_write_1h_tokens: "cacheWrite1h",
  reasoning_tokens: "thinking",
  // Copilot-style
  promptTokens: "prompt",
  completionTokens: "output",
  cachedTokens: "cacheRead",
  reasoningTokens: "thinking",
};
const STRING_KEYS = {
  schema: "schema",
  model: "model",
  modelId: "model",
  provider: "provider",
  client: "client",
  tool: "client",
  request_id: "requestId",
  requestId: "requestId",
  session_id: "sessionId",
  sessionId: "sessionId",
  conversationId: "sessionId",
  project: "project",
  account_id: "accountId",
};
const TS_KEYS = ["ts", "timestamp", "time", "created_at"];
export const CONTENT_KEYS = new Set([
  "prompt",
  "prompts",
  "messages",
  "message",
  "content",
  "contents",
  "completion",
  "completions",
  "choices",
  "response",
  "request",
  "text",
  "input",
  "output",
  "suggestion",
  "suggestions",
  "code",
  "diff",
  "query",
  "system",
  "instructions",
  "tool_calls",
  "arguments",
]);

const ID_RE = /^[\x20-\x7e -￿]{1,128}$/;
const MODEL_RE = /^[\w.\-/:@[\] ]{1,120}$/;

/**
 * Validate and sanitize one record. Returns { ok, errors, warnings, stripped, record } where
 * `record` contains only whitelisted, typed fields (never content).
 */
export function validateUsageRecord(input, { strict = false } = {}) {
  const errors = [];
  const warnings = [];
  const stripped = [];
  const o = obj(input);
  if (!o) return { ok: false, errors: ["record must be a JSON object"], warnings, stripped, record: null };

  const rec = { input: 0, output: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, thinking: 0, prompt: null };
  let tsRaw;
  let hasCounter = false;
  for (const key of Object.keys(o)) {
    const v = o[key];
    if (Object.prototype.hasOwnProperty.call(COUNTER_KEYS, key)) {
      if (typeof v !== "number" || !Number.isFinite(v) || v < 0 || v > MAX_TOKENS_PER_FIELD) {
        errors.push(`${key}: must be a finite number in [0, ${MAX_TOKENS_PER_FIELD}]`);
        continue;
      }
      if (!Number.isInteger(v)) warnings.push(`${key}: non-integer value floored`);
      rec[COUNTER_KEYS[key]] = Math.floor(v);
      hasCounter = true;
    } else if (Object.prototype.hasOwnProperty.call(STRING_KEYS, key)) {
      if (typeof v !== "string") {
        errors.push(`${key}: must be a string`);
        continue;
      }
      const s = v.trim();
      const field = STRING_KEYS[key];
      if (field === "model" ? !MODEL_RE.test(s) : !ID_RE.test(s) || /[\u0000-\u001f\u007f]/.test(s)) {
        errors.push(`${key}: invalid or too long`);
        continue;
      }
      rec[field] = s;
    } else if (TS_KEYS.includes(key)) {
      tsRaw = v;
    } else if (CONTENT_KEYS.has(key)) {
      stripped.push(key);
    } else {
      (strict ? errors : warnings).push(`${key}: unknown field dropped`);
    }
  }
  if (stripped.length) warnings.push(`privacy: dropped content-bearing field(s) ${stripped.join(", ")}`);
  if (rec.schema !== undefined && rec.schema !== NDJSON_SCHEMA) errors.push(`schema: unsupported "${rec.schema}"`);
  if (!rec.model) errors.push("model: required");
  if (!hasCounter) errors.push("at least one token counter is required");
  if (tsRaw === undefined) {
    errors.push("ts: required");
  } else {
    const ms = tryParseTimestampMs(tsRaw);
    if (!Number.isFinite(ms)) errors.push("ts: invalid or out of range (2000..2100)");
    else rec.ts = ms;
  }
  if (rec.prompt !== null) {
    // Copilot promptTokens include cached tokens
    if (rec.cacheRead > rec.prompt) errors.push("cachedTokens: exceeds promptTokens");
    else rec.input += rec.prompt - rec.cacheRead;
  }
  delete rec.prompt;
  if (hasCounter && rec.input + rec.output + rec.cacheRead + rec.cacheWrite5m + rec.cacheWrite1h === 0) {
    errors.push("all billable token counters are zero");
  }
  return { ok: errors.length === 0, errors, warnings, stripped, record: errors.length ? null : rec };
}

/** Parse one NDJSON line into a usage event (null when invalid; use validateUsageRecord for diagnostics). */
export function parseUsageNdjsonLine(line, context = {}) {
  const o = parseJsonObject(line);
  if (!o || Array.isArray(o)) return null;
  const { ok, record } = validateUsageRecord(o, { strict: Boolean(context.strict) });
  if (!ok) return null;
  const client = (record.client || context.client || "import").toLowerCase();
  const keyMaterial = record.requestId
    ? `ndjson|client:${client}|req:${record.requestId}`
    : `ndjson|client:${client}|dev:${context.deviceId || ""}|sess:${record.sessionId || ""}|ts:${record.ts}|m:${record.model}|i:${record.input}|o:${record.output}|c:${record.cacheRead}`;
  return buildUsageEvent({
    keyMaterial,
    rawTs: record.ts,
    context: { ...context, client },
    sourceType: client === "copilot" ? "copilot_import" : "ndjson_import",
    client,
    accountId: record.accountId || `${client}:import`,
    project: record.project ? normalizeProjectName(record.project) : "(workspace)",
    sessionId: record.sessionId || "",
    requestId: record.requestId || "",
    messageId: record.requestId || "",
    rawModel: record.model,
    providerHint: record.provider || "",
    input: record.input,
    output: record.output,
    cacheRead: record.cacheRead,
    cacheWrite5m: record.cacheWrite5m,
    cacheWrite1h: record.cacheWrite1h,
    thinking: record.thinking,
  });
}

export function sniffUsageNdjson(line) {
  return line.includes(`"schema":"${NDJSON_SCHEMA}"`) || line.includes(`"schema": "${NDJSON_SCHEMA}"`) || (line.includes('"promptTokens"') && line.includes('"completionTokens"'));
}
