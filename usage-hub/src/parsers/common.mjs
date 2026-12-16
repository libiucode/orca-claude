// Shared helpers for pluggable usage parsers. Every parser funnels through `buildUsageEvent()`
// so the emitted event shape, truncation limits, dedup keys and cost formula are identical to
// the built-in parsers in src/parser.mjs.
import { buildEventKey, clip, formatDayCst, inferClient, nonNegInt, parseTimestampMs, scalarId } from "../parser.mjs";
import { calculateCostUsd } from "../pricing.mjs";

export { clip, nonNegInt, scalarId, parseTimestampMs };

/** Safe JSON.parse for a single line / document: returns a plain object or null. */
export function parseJsonObject(text) {
  if (typeof text !== "string") return text && typeof text === "object" && !Array.isArray(text) ? text : null;
  let s = text.trim();
  if (s.charCodeAt(0) === 0xfeff) s = s.slice(1);
  if (!s || (s[0] !== "{" && s[0] !== "[")) return null;
  try {
    const v = JSON.parse(s);
    return v && typeof v === "object" ? v : null;
  } catch {
    return null;
  }
}

/** Plain-object guard (rejects arrays and null). */
export function obj(v) {
  return v && typeof v === "object" && !Array.isArray(v) ? v : null;
}

const MODEL_SAFE_RE = /[^\w.\-/:@[\] ]/g;

/** Model identifiers are free text in some formats: keep only identifier characters. */
export function sanitizeModelName(raw) {
  return clip(scalarId(raw).replace(MODEL_SAFE_RE, "").trim(), 120);
}

/**
 * Build a sanitized usage event. Token counts must already follow the hub convention:
 * `input` = UNCACHED input, `cacheRead` / `cacheWrite5m` / `cacheWrite1h` separate, `output`
 * includes reasoning (billed at output rate), `thinking` informational.
 * Returns null when every billable counter is zero.
 */
export function buildUsageEvent({
  keyMaterial,
  rawTs,
  context = {},
  sourceType,
  client,
  accountId,
  project = "(workspace)",
  sessionId = "",
  requestId = "",
  messageId = "",
  rawModel,
  providerHint = "",
  input = 0,
  output = 0,
  cacheRead = 0,
  cacheWrite5m = 0,
  cacheWrite1h = 0,
  thinking = 0,
}) {
  const inputTokens = nonNegInt(input);
  const outputTokens = nonNegInt(output);
  const cacheReadTokens = nonNegInt(cacheRead);
  const cw5 = nonNegInt(cacheWrite5m);
  const cw1 = nonNegInt(cacheWrite1h);
  const totalTokens = inputTokens + outputTokens + cacheReadTokens + cw5 + cw1;
  if (totalTokens === 0) return null;

  const ts = parseTimestampMs(rawTs, context.fallbackTs);
  const dayCst = formatDayCst(ts);
  const deviceId = String(context.deviceId || "unknown").trim();
  const deviceName = String(context.deviceName || deviceId).trim();
  const st = String(context.sourceType || sourceType || "import").trim();
  const model = sanitizeModelName(rawModel) || "unknown";
  const { canonicalModel, provider, costUsd } = calculateCostUsd({
    model,
    providerHint,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheCreate5mTokens: cw5,
    cacheCreate1hTokens: cw1,
  });
  const cl = inferClient(context.client || client, st, provider);
  return {
    event_key: buildEventKey({ material: keyMaterial }),
    ts,
    day_cst: dayCst,
    month_cst: dayCst.slice(0, 7),
    device_id: clip(deviceId, 80),
    device_name: clip(deviceName, 80),
    source_type: clip(st, 32),
    client: clip(cl, 32),
    account_id: clip(String(context.accountId || accountId || `${cl}@${deviceName}`).trim(), 120),
    project: clip(String(context.project || project || "(workspace)").trim() || "(workspace)", 80),
    session_id: clip(scalarId(sessionId), 80),
    request_id: clip(scalarId(requestId), 80),
    message_id: clip(scalarId(messageId), 80),
    raw_model: clip(model, 120),
    canonical_model: clip(canonicalModel, 80),
    provider: clip(provider, 32),
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    cache_read_tokens: cacheReadTokens,
    cache_create_5m_tokens: cw5,
    cache_create_1h_tokens: cw1,
    thinking_tokens: nonNegInt(thinking),
    total_tokens: totalTokens,
    cost_usd: costUsd,
  };
}
