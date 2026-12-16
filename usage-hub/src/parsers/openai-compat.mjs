// Generic OpenAI-compatible response-log parser: OpenAI Chat Completions & Responses API,
// DeepSeek, OpenRouter, LiteLLM / proxy logs, vLLM, etc.
//
// Accepted line shapes (only `usage`, `model`, `id`, `created` and wrapper metadata are read —
// `choices`, `output`, `messages`, `input` and any request body are never touched):
//   { id, object: "chat.completion" | "chat.completion.chunk", created, model, usage: {...} }
//   { id, object: "response", created_at, model, usage: { input_tokens, output_tokens, ... } }
//   wrappers: { timestamp, request_id, provider, response | body | data: <one of the above> }
//
// Token conventions handled:
//   prompt_tokens / input_tokens INCLUDE cached tokens
//   prompt_tokens_details.cached_tokens / input_tokens_details.cached_tokens  -> cache read
//   prompt_cache_hit_tokens / prompt_cache_miss_tokens (DeepSeek)              -> cache read / uncached
//   prompt_tokens_details.cache_write_tokens | cache_creation_input_tokens      -> cache write (5m)
//   completion_tokens / output_tokens INCLUDE reasoning tokens (billed as output)
//   completion_tokens_details.reasoning_tokens / output_tokens_details.reasoning_tokens -> thinking
import { buildUsageEvent, nonNegInt, obj, parseJsonObject, scalarId } from "./common.mjs";

export const OPENAI_COMPAT_ID = "openai-compat";

const PROVIDER_FROM_PREFIX = {
  anthropic: "claude",
  openai: "openai",
  google: "gemini",
  "google-ai-studio": "gemini",
  deepseek: "deepseek",
  "x-ai": "xai",
  moonshotai: "moonshot",
  mistralai: "mistral",
  qwen: "qwen",
  "meta-llama": "meta",
  "z-ai": "zhipu",
  minimax: "minimax",
};

function findResponse(o) {
  for (const k of ["response", "body", "data", "result"]) {
    const inner = obj(o[k]);
    if (inner && obj(inner.usage)) return inner;
  }
  return obj(o.usage) ? o : null;
}

/** Normalize an OpenAI-style usage block to hub token buckets. */
export function normalizeOpenAiUsage(u) {
  const usage = obj(u) || {};
  const pd = obj(usage.prompt_tokens_details) || obj(usage.input_tokens_details) || {};
  const cd = obj(usage.completion_tokens_details) || obj(usage.output_tokens_details) || {};
  const prompt = nonNegInt(usage.prompt_tokens ?? usage.input_tokens);
  const completion = nonNegInt(usage.completion_tokens ?? usage.output_tokens);
  let cached = nonNegInt(pd.cached_tokens);
  let uncachedFromProvider = null;
  if (usage.prompt_cache_hit_tokens !== undefined || usage.prompt_cache_miss_tokens !== undefined) {
    cached = nonNegInt(usage.prompt_cache_hit_tokens);
    uncachedFromProvider = nonNegInt(usage.prompt_cache_miss_tokens);
  }
  const cacheWrite = nonNegInt(pd.cache_write_tokens ?? pd.cache_creation_tokens ?? usage.cache_creation_input_tokens);
  // Clamp malformed logs where the cached part exceeds the prompt total
  if (prompt > 0 && cached > prompt) cached = prompt;
  const input = uncachedFromProvider !== null ? uncachedFromProvider : Math.max(0, prompt - cached - cacheWrite);
  return {
    input,
    cacheRead: cached,
    cacheWrite5m: cacheWrite,
    output: completion,
    thinking: nonNegInt(cd.reasoning_tokens),
  };
}

export function providerFromModel(model, explicitProvider = "") {
  const p = scalarId(explicitProvider).toLowerCase();
  if (p) return PROVIDER_FROM_PREFIX[p] || p;
  const m = scalarId(model).toLowerCase();
  const slash = m.indexOf("/");
  if (slash > 0) return PROVIDER_FROM_PREFIX[m.slice(0, slash)] || "";
  return "";
}

/** Parse one OpenAI-compatible response log line. */
export function parseOpenAiCompatLine(line, context = {}) {
  const o = parseJsonObject(line);
  if (!o || Array.isArray(o)) return null;
  const r = findResponse(o);
  if (!r) return null;
  const tokens = normalizeOpenAiUsage(r.usage);
  const responseId = scalarId(r.id) || scalarId(o.request_id) || scalarId(o.id);
  const model = scalarId(r.model) || scalarId(o.model) || "unknown";
  // OpenRouter's `provider` names the upstream host ("Anthropic"), not the model family
  const providerHint = providerFromModel(model, "") || providerFromModel("", context.providerHint || "");
  const rawTs = o.timestamp ?? r.created_at ?? r.created ?? o.created;
  const keyMaterial = responseId
    ? `oai|resp:${responseId}`
    : `oai|dev:${context.deviceId || ""}|ts:${scalarId(rawTs)}|m:${model}|p:${tokens.input}|c:${tokens.cacheRead}|o:${tokens.output}`;
  return buildUsageEvent({
    keyMaterial,
    rawTs,
    context,
    sourceType: "openai_compat_log",
    client: context.client || "openai-compat",
    accountId: context.accountId || `api:${scalarId(o.provider) || providerHint || "openai-compat"}`,
    project: context.project || "(workspace)",
    sessionId: scalarId(o.session_id) || scalarId(context.sessionId),
    requestId: responseId,
    messageId: responseId,
    rawModel: model,
    providerHint,
    ...tokens,
  });
}

export function sniffOpenAiCompat(line) {
  return (
    line.includes('"prompt_tokens"') ||
    line.includes('"chat.completion') ||
    line.includes('"input_tokens_details"') ||
    line.includes('"prompt_cache_hit_tokens"') ||
    (line.includes('"object":"response"') && line.includes('"usage"'))
  );
}
