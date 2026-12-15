import crypto from "node:crypto";
import path from "node:path";
import { calculateCostUsd, normalizeModel, normalizeProvider } from "./pricing.mjs";

const CST_OFFSET_MS = 8 * 3600 * 1000;

export function formatDayCst(tsMs) {
  const d = new Date(Number(tsMs) + CST_OFFSET_MS);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function cleanPathLike(raw) {
  let s = String(raw || "").trim();
  if (!s) return "";
  if (s.startsWith("file://")) {
    s = s.slice(7);
    try {
      s = decodeURIComponent(s);
    } catch {
      // keep raw decoded string
    }
  }
  return s;
}

const IGNORED_PATH_MARKERS = [
  "/chat-scratch/",
  "/acp-listing-sessions/",
  "/acp-tool-free/",
  "/var/folders/",
  "/private/var/folders/",
  "/tmp/",
  "/private/tmp/",
];

export function isScratchOrTempPath(rawPath) {
  const s = cleanPathLike(rawPath);
  if (!s) return true;
  if (s === "/" || s === "~") return true;
  for (const m of IGNORED_PATH_MARKERS) {
    if (s.includes(m)) return true;
  }
  // Ignore bare user home directory like /Users/foo or /home/foo
  const parts = s.replace(/[/\\]+$/, "").split(/[/\\]/).filter(Boolean);
  if (parts.length === 2 && (parts[0] === "Users" || parts[0] === "home")) return true;
  return false;
}

export function normalizeProjectName(cwd, fallbackDirName = "") {
  const rawCwd = cleanPathLike(cwd);
  if (rawCwd && rawCwd !== "/" && rawCwd !== "~") {
    const cleaned = rawCwd.replace(/[/\\]+$/, "");
    const parts = cleaned.split(/[/\\]/).filter(Boolean);
    // Unify Orca worktrees: /.../orca/workspaces/<repo>/<branch> -> <repo>
    const orcaWsIdx = parts.lastIndexOf("workspaces");
    if (
      orcaWsIdx >= 1 &&
      parts[orcaWsIdx - 1] === "orca" &&
      parts.length >= orcaWsIdx + 3
    ) {
      const repo = parts[orcaWsIdx + 1];
      if (repo) return repo.slice(0, 80);
    }
    const last = parts[parts.length - 1] || "";
    if (last && !["workspaces", "projects", "coder", "home", "Users", "root"].includes(last)) {
      // Avoid leaking bare OS username when cwd is user home dir
      if (parts.length === 2 && (parts[0] === "Users" || parts[0] === "home")) {
        return "(workspace)";
      }
      return last.slice(0, 80);
    }
    if (last === "workspaces" || last === "projects") {
      return "(workspace)";
    }
  }
  const fb = String(fallbackDirName || "").trim();
  if (!fb || fb === "-" || fb === "-home-coder-workspaces") return "(workspace)";
  // Claude encodes "/home/coder/workspaces/demo-app" as "-home-coder-workspaces-demo-app"
  const prefixes = [
    "-home-coder-workspaces-",
    "-Users-",
    "-root-",
  ];
  for (const pfx of prefixes) {
    if (fb.startsWith(pfx)) {
      const rest = fb.slice(pfx.length);
      if (pfx === "-home-coder-workspaces-") return rest.slice(0, 80) || "(workspace)";
      // Take last meaningful dash segment for macOS encoded paths
      const segs = rest.split("-").filter(Boolean);
      if (segs.length >= 2 && segs[segs.length - 2] === "bot") {
        return `bot-${segs[segs.length - 1]}`;
      }
      return (segs[segs.length - 1] || rest).slice(0, 80);
    }
  }
  return path.basename(fb).slice(0, 80) || "(workspace)";
}

export function normalizeWorkspaceUrisToProject(workspaceUris) {
  let uris = [];
  if (Array.isArray(workspaceUris)) {
    uris = workspaceUris;
  } else if (typeof workspaceUris === "string" && workspaceUris.trim()) {
    try {
      const parsed = JSON.parse(workspaceUris);
      if (Array.isArray(parsed)) uris = parsed;
    } catch {
      uris = [workspaceUris];
    }
  }
  // Prefer non-scratch workspace URIs first
  for (const u of uris) {
    if (!isScratchOrTempPath(u)) {
      const name = normalizeProjectName(u);
      if (name && name !== "(workspace)") return name;
    }
  }
  return "(workspace)";
}

export function buildEventKey({ requestId, messageId, deviceId, sessionId, uuid, material }) {
  if (material) {
    return crypto.createHash("sha256").update(String(material)).digest("hex").slice(0, 32);
  }
  const req = String(requestId || "").trim();
  const msg = String(messageId || "").trim();
  let mat = "";
  if (req && msg) {
    mat = `req:${req}|msg:${msg}`;
  } else if (req) {
    mat = `req:${req}|sess:${sessionId || ""}`;
  } else if (msg) {
    mat = `msg:${msg}|sess:${sessionId || ""}`;
  } else {
    mat = `dev:${deviceId || ""}|sess:${sessionId || ""}|uuid:${uuid || ""}`;
  }
  return crypto.createHash("sha256").update(mat).digest("hex").slice(0, 32);
}

export function nonNegInt(v) {
  const n = Math.floor(Number(v));
  return Number.isFinite(n) && n > 0 ? n : 0;
}

export function inferClient(rawClient, sourceType = "", provider = "") {
  const c = String(rawClient || "").trim().toLowerCase();
  if (c) return c.slice(0, 32);
  const st = String(sourceType || "").toLowerCase();
  if (st.includes("codex")) return "codex";
  if (st.includes("antigravity") || st.includes("agy")) return "antigravity";
  if (st.includes("gemini")) return "gemini-cli";
  if (st.includes("magpie")) return "magpie";
  if (st === "us_fleet" || st.includes("claude")) return "claude-code";
  const p = normalizeProvider(provider);
  if (p === "openai") return "codex";
  if (p === "gemini") return "antigravity";
  return "claude-code";
}

function parseTimestampMs(rawTs, fallbackTs) {
  if (typeof rawTs === "number" && Number.isFinite(rawTs) && rawTs > 946684800000) {
    return Math.floor(rawTs);
  }
  if (typeof rawTs === "string" && rawTs.trim()) {
    const parsed = Date.parse(rawTs);
    if (Number.isFinite(parsed) && parsed > 946684800000) return Math.floor(parsed);
  }
  const fb = Number(fallbackTs);
  return Number.isFinite(fb) && fb > 946684800000 ? Math.floor(fb) : Date.now();
}

/**
 * Parse a single JSONL line from Claude Code `~/.claude/projects/<dir>/<session>.jsonl`.
 * Returns a strictly sanitized usage event (zero prompt/code text, zero secrets),
 * or null if the line does not carry token usage.
 */
export function parseClaudeJsonlLine(line, context = {}) {
  const trimmed = String(line || "").trim();
  if (!trimmed || trimmed[0] !== "{") return null;
  if (!trimmed.includes('"usage"')) return null;

  let obj;
  try {
    obj = JSON.parse(trimmed);
  } catch {
    return null;
  }

  const msg = obj && typeof obj.message === "object" ? obj.message : null;
  const usage = msg && typeof msg.usage === "object" ? msg.usage : null;
  if (!usage) return null;

  const inputTokens = nonNegInt(usage.input_tokens);
  const outputTokens = nonNegInt(usage.output_tokens);
  const cacheReadTokens = nonNegInt(usage.cache_read_input_tokens);
  const totalCacheCreate = nonNegInt(usage.cache_creation_input_tokens);

  const cc = usage.cache_creation && typeof usage.cache_creation === "object" ? usage.cache_creation : {};
  let cacheCreate5mTokens = nonNegInt(cc.ephemeral_5m_input_tokens);
  let cacheCreate1hTokens = nonNegInt(cc.ephemeral_1h_input_tokens);
  const splitSum = cacheCreate5mTokens + cacheCreate1hTokens;
  if (totalCacheCreate > splitSum) {
    cacheCreate5mTokens += totalCacheCreate - splitSum;
  }

  const thinkingTokens = nonNegInt(usage.output_tokens_details && usage.output_tokens_details.thinking_tokens);
  const totalTokens = inputTokens + outputTokens + cacheReadTokens + cacheCreate5mTokens + cacheCreate1hTokens;
  if (totalTokens === 0) return null;

  const rawModel = String(msg.model || obj.model || "unknown").trim();
  const ts = parseTimestampMs(obj.timestamp, context.fallbackTs);
  const dayCst = formatDayCst(ts);
  const monthCst = dayCst.slice(0, 7);

  const requestId = String(obj.requestId || obj.request_id || "").trim();
  const messageId = String(msg.id || "").trim();
  const sessionId = String(obj.sessionId || obj.session_id || context.sessionId || "").trim();
  const uuid = String(obj.uuid || "").trim();
  const deviceId = String(context.deviceId || "unknown").trim();
  const deviceName = String(context.deviceName || deviceId).trim();
  const sourceType = String(context.sourceType || "plugin").trim();
  const client = inferClient(context.client || "claude-code", sourceType, "claude");
  const accountId = String(context.accountId || "unknown").trim();
  const project = normalizeProjectName(obj.cwd, context.projectDirName);

  const eventKey = buildEventKey({ requestId, messageId, deviceId, sessionId, uuid });
  const { canonicalModel, provider, costUsd } = calculateCostUsd({
    model: rawModel,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheCreate5mTokens,
    cacheCreate1hTokens,
  });

  return {
    event_key: eventKey,
    ts,
    day_cst: dayCst,
    month_cst: monthCst,
    device_id: deviceId.slice(0, 80),
    device_name: deviceName.slice(0, 80),
    source_type: sourceType.slice(0, 32),
    client: client.slice(0, 32),
    account_id: accountId.slice(0, 120),
    project: project.slice(0, 80),
    session_id: sessionId.slice(0, 80),
    request_id: requestId.slice(0, 80),
    message_id: messageId.slice(0, 80),
    raw_model: rawModel.slice(0, 120),
    canonical_model: canonicalModel.slice(0, 80),
    provider: provider.slice(0, 32),
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    cache_read_tokens: cacheReadTokens,
    cache_create_5m_tokens: cacheCreate5mTokens,
    cache_create_1h_tokens: cacheCreate1hTokens,
    thinking_tokens: thinkingTokens,
    total_tokens: totalTokens,
    cost_usd: costUsd,
  };
}

/**
 * Create stateful parser context for Codex rollout JSONL files
 * (`~/.codex/sessions/.../rollout-*.jsonl`, `~/.ccpool-codex/sessions/...`).
 * State is small JSON-serializable metadata safe to persist in file cursors.
 */
export function createCodexParserState(initial = {}) {
  return {
    sessionId: String(initial.sessionId || ""),
    cwd: String(initial.cwd || ""),
    modelProvider: String(initial.modelProvider || ""),
    originator: String(initial.originator || ""),
    currentModel: String(initial.currentModel || ""),
    turnModels: initial.turnModels && typeof initial.turnModels === "object" ? { ...initial.turnModels } : {},
    hasUsageRecord: Boolean(initial.hasUsageRecord),
    lastTotalTokens: Number(initial.lastTotalTokens || 0),
    lastTotalOutput: Number(initial.lastTotalOutput || 0),
    fallbackSeq: Number(initial.fallbackSeq || 0),
  };
}

/**
 * Parse a single JSONL line from OpenAI Codex rollout logs.
 * Primary source: `token_usage_record` (exact per-API-call usage with unique `response_id`).
 * Fallback source (older Codex builds without `token_usage_record`): `event_msg` with `payload.type === "token_count"`.
 * Strictly sanitized: NEVER reads messages, prompts, reasoning text, or tool call arguments.
 */
export function parseCodexJsonlLine(line, state, context = {}) {
  const trimmed = String(line || "").trim();
  if (!trimmed || trimmed[0] !== "{") return null;
  if (
    !trimmed.includes('"session_meta"') &&
    !trimmed.includes('"turn_context"') &&
    !trimmed.includes('"token_usage_record"') &&
    !trimmed.includes('"token_count"')
  ) {
    return null;
  }

  let obj;
  try {
    obj = JSON.parse(trimmed);
  } catch {
    return null;
  }

  const p = obj && typeof obj.payload === "object" ? obj.payload : null;
  if (!p) return null;

  if (obj.type === "session_meta") {
    if (p.id || p.session_id) state.sessionId = String(p.id || p.session_id).trim();
    if (p.cwd) state.cwd = String(p.cwd).trim();
    if (p.model_provider) state.modelProvider = String(p.model_provider).trim();
    if (p.originator) state.originator = String(p.originator).trim();
    if (p.model) state.currentModel = String(p.model).trim();
    return null;
  }

  if (obj.type === "turn_context") {
    if (p.model) {
      state.currentModel = String(p.model).trim();
      if (p.turn_id) {
        // Keep turnModels bounded for cursor serialization
        const keys = Object.keys(state.turnModels);
        if (keys.length > 64) {
          delete state.turnModels[keys[0]];
        }
        state.turnModels[String(p.turn_id)] = state.currentModel;
      }
    }
    if (p.cwd) state.cwd = String(p.cwd).trim();
    return null;
  }

  let usage = null;
  let responseId = "";
  let turnId = "";
  let sessionId = state.sessionId || String(context.sessionId || "");
  let rawModel = "";
  let keyMaterial = "";

  if (obj.type === "token_usage_record" && p.usage && typeof p.usage === "object") {
    state.hasUsageRecord = true;
    usage = p.usage;
    responseId = String(p.response_id || "").trim();
    turnId = String(p.turn_id || "").trim();
    sessionId = String(p.session_id || p.thread_id || sessionId).trim();
    rawModel = String(p.model || (turnId && state.turnModels[turnId]) || state.currentModel || context.defaultModel || "gpt-5").trim();
    keyMaterial = responseId
      ? `codex|resp:${responseId}`
      : `codex|sess:${sessionId}|turn:${turnId}|ord:${obj.ordinal ?? ""}|ts:${obj.timestamp || ""}`;
  } else if (
    obj.type === "event_msg" &&
    p.type === "token_count" &&
    !state.hasUsageRecord &&
    p.info &&
    typeof p.info === "object"
  ) {
    const tot = p.info.total_token_usage;
    const last = p.info.last_token_usage;
    if (!tot && !last) return null;
    const totTokens = nonNegInt(tot?.total_tokens);
    const totOut = nonNegInt(tot?.output_tokens);
    // Codex emits duplicate token_count heartbeats with unchanged total_token_usage — skip them
    if (tot && totTokens === state.lastTotalTokens && totOut === state.lastTotalOutput) {
      return null;
    }
    if (tot) {
      state.lastTotalTokens = totTokens;
      state.lastTotalOutput = totOut;
    }
    usage = last || tot;
    state.fallbackSeq += 1;
    rawModel = String(p.info.model || state.currentModel || context.defaultModel || "gpt-5").trim();
    keyMaterial = `codex|tc|sess:${sessionId}|tot:${totTokens}|out:${totOut}|seq:${state.fallbackSeq}`;
  } else {
    return null;
  }

  // OpenAI / Codex convention:
  // `input_tokens` INCLUDES `cached_input_tokens`
  // `output_tokens` INCLUDES `reasoning_output_tokens` (billed at output rate)
  const rawInput = nonNegInt(usage.input_tokens);
  const cacheReadTokens = nonNegInt(usage.cached_input_tokens);
  const cacheCreate5mTokens = nonNegInt(usage.cache_write_input_tokens);
  const uncachedInputTokens = Math.max(0, rawInput - cacheReadTokens);
  const outputTokens = nonNegInt(usage.output_tokens);
  const thinkingTokens = nonNegInt(usage.reasoning_output_tokens);

  const totalTokens = uncachedInputTokens + cacheReadTokens + cacheCreate5mTokens + outputTokens;
  if (totalTokens === 0) return null;

  const ts = parseTimestampMs(obj.timestamp, context.fallbackTs);
  const dayCst = formatDayCst(ts);
  const monthCst = dayCst.slice(0, 7);

  const deviceId = String(context.deviceId || "unknown").trim();
  const deviceName = String(context.deviceName || deviceId).trim();
  const sourceType = String(context.sourceType || "codex_local").trim();
  const client = inferClient(context.client || "codex", sourceType, "openai");
  const profileLabel = String(context.profileName || state.modelProvider || "openai").trim();
  const accountId = String(context.accountId || `codex:${profileLabel}`).trim();
  const project = isScratchOrTempPath(state.cwd)
    ? "(workspace)"
    : normalizeProjectName(state.cwd, context.projectDirName);

  const { canonicalModel, provider, costUsd } = calculateCostUsd({
    model: rawModel,
    providerHint: "openai",
    inputTokens: uncachedInputTokens,
    outputTokens,
    cacheReadTokens,
    cacheCreate5mTokens,
    cacheCreate1hTokens: 0,
  });

  return {
    event_key: buildEventKey({ material: keyMaterial }),
    ts,
    day_cst: dayCst,
    month_cst: monthCst,
    device_id: deviceId.slice(0, 80),
    device_name: deviceName.slice(0, 80),
    source_type: sourceType.slice(0, 32),
    client: client.slice(0, 32),
    account_id: accountId.slice(0, 120),
    project: project.slice(0, 80),
    session_id: sessionId.slice(0, 80),
    request_id: responseId.slice(0, 80),
    message_id: turnId.slice(0, 80),
    raw_model: rawModel.slice(0, 120),
    canonical_model: canonicalModel.slice(0, 80),
    provider: provider.slice(0, 32),
    input_tokens: uncachedInputTokens,
    output_tokens: outputTokens,
    cache_read_tokens: cacheReadTokens,
    cache_create_5m_tokens: cacheCreate5mTokens,
    cache_create_1h_tokens: 0,
    thinking_tokens: thinkingTokens,
    total_tokens: totalTokens,
    cost_usd: costUsd,
  };
}

export function createAntigravityParserState(initial = {}) {
  return {
    lastModel: String(initial.lastModel || ""),
  };
}

/**
 * Parse a single JSONL line from Antigravity `transcript.jsonl`
 * (`~/.gemini/antigravity-cli/brain/<convId>/.system_generated/logs/transcript.jsonl`
 * and `~/Library/Application Support/orca/agy-sessions/<hash>/brain/<convId>/.system_generated/logs/transcript.jsonl`).
 * Strictly sanitized: ignores `content`, `thinking`, `tool_calls`, and `error`.
 */
export function parseAntigravityTranscriptLine(line, state, context = {}) {
  const trimmed = String(line || "").trim();
  if (!trimmed || trimmed[0] !== "{") return null;
  if (!trimmed.includes('"input_tokens"') && !trimmed.includes('"output_tokens"')) return null;

  let obj;
  try {
    obj = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (!obj || typeof obj !== "object") return null;

  // Antigravity transcript.jsonl records uncached `input_tokens`, `cache_read_tokens`, `output_tokens` separately.
  const inputTokens = nonNegInt(obj.input_tokens);
  const cacheReadTokens = nonNegInt(obj.cache_read_tokens);
  const outputTokens = nonNegInt(obj.output_tokens);
  const thinkingTokens = nonNegInt(obj.thinking_tokens || obj.thoughts_tokens);
  const totalTokens = inputTokens + outputTokens + cacheReadTokens;
  if (totalTokens === 0) return null;

  const modelFromLine = String(obj.model || "").trim();
  if (modelFromLine) {
    state.lastModel = modelFromLine;
  }
  const rawModel = modelFromLine || state.lastModel || String(context.defaultModel || "gemini-antigravity");

  const conversationId = String(context.conversationId || context.sessionId || "").trim();
  const stepIndex = obj.step_index != null ? String(obj.step_index) : "";
  const ts = parseTimestampMs(obj.created_at || obj.timestamp, context.fallbackTs);
  const dayCst = formatDayCst(ts);
  const monthCst = dayCst.slice(0, 7);

  const deviceId = String(context.deviceId || "unknown").trim();
  const deviceName = String(context.deviceName || deviceId).trim();
  const sourceType = String(context.sourceType || "antigravity_local").trim();
  const client = inferClient(context.client || "antigravity", sourceType, "gemini");
  const accountId = String(context.accountId || `antigravity@${deviceName}`).trim();
  const project = String(context.project || "(workspace)").trim() || "(workspace)";

  const keyMaterial = conversationId && stepIndex !== ""
    ? `agy|conv:${conversationId}|step:${stepIndex}`
    : `agy|dev:${deviceId}|conv:${conversationId}|ts:${ts}|in:${inputTokens}|out:${outputTokens}`;

  const { canonicalModel, provider, costUsd } = calculateCostUsd({
    model: rawModel,
    providerHint: "gemini",
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheCreate5mTokens: 0,
    cacheCreate1hTokens: 0,
  });

  return {
    event_key: buildEventKey({ material: keyMaterial }),
    ts,
    day_cst: dayCst,
    month_cst: monthCst,
    device_id: deviceId.slice(0, 80),
    device_name: deviceName.slice(0, 80),
    source_type: sourceType.slice(0, 32),
    client: client.slice(0, 32),
    account_id: accountId.slice(0, 120),
    project: project.slice(0, 80),
    session_id: conversationId.slice(0, 80),
    request_id: stepIndex ? `step:${stepIndex}`.slice(0, 80) : "",
    message_id: String(obj.type || "").slice(0, 80),
    raw_model: rawModel.slice(0, 120),
    canonical_model: canonicalModel.slice(0, 80),
    provider: provider.slice(0, 32),
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    cache_read_tokens: cacheReadTokens,
    cache_create_5m_tokens: 0,
    cache_create_1h_tokens: 0,
    thinking_tokens: thinkingTokens,
    total_tokens: totalTokens,
    cost_usd: costUsd,
  };
}

/**
 * Parse an official `@google/gemini-cli` session JSON file (`~/.gemini/tmp/<project>/chats/session-*.json`).
 * Extracts ONLY numeric `tokens` counters + model/timestamp/session metadata (zero message text).
 */
export function parseGeminiCliSessionJson(jsonText, context = {}) {
  let obj;
  try {
    obj = typeof jsonText === "string" ? JSON.parse(jsonText) : jsonText;
  } catch {
    return [];
  }
  if (!obj || typeof obj !== "object" || !Array.isArray(obj.messages)) return [];

  const sessionId = String(obj.sessionId || obj.session_id || context.sessionId || "").trim();
  const deviceId = String(context.deviceId || "unknown").trim();
  const deviceName = String(context.deviceName || deviceId).trim();
  const sourceType = String(context.sourceType || "gemini_cli_local").trim();
  const client = inferClient(context.client || "gemini-cli", sourceType, "gemini");
  const accountId = String(context.accountId || `gemini-cli@${deviceName}`).trim();
  const project = String(context.project || normalizeProjectName(obj.cwd || "", context.projectDirName || "")).trim() || "(workspace)";

  const events = [];
  for (let i = 0; i < obj.messages.length; i++) {
    const m = obj.messages[i];
    if (!m || typeof m !== "object" || !m.tokens || typeof m.tokens !== "object") continue;
    const t = m.tokens;

    const rawInput = nonNegInt(t.input);
    const cacheReadTokens = nonNegInt(t.cached);
    const rawOutput = nonNegInt(t.output);
    const thoughtsTokens = nonNegInt(t.thoughts);
    const toolTokens = nonNegInt(t.tool);
    // Gemini API promptTokenCount (`input`) includes cached tokens when `input >= cached`
    const uncachedInputTokens = rawInput >= cacheReadTokens ? rawInput - cacheReadTokens : rawInput;
    // Gemini CLI reports `thoughts` separately from `output` (billed at output rate)
    const outputTokens = rawOutput + thoughtsTokens;
    const totalTokens = uncachedInputTokens + cacheReadTokens + outputTokens + toolTokens;
    if (totalTokens === 0) continue;

    const rawModel = String(m.model || obj.model || "gemini-2.5-pro").trim();
    const msgId = String(m.id || `idx:${i}`).trim();
    const ts = parseTimestampMs(m.timestamp || obj.lastUpdated || obj.startTime, context.fallbackTs);
    const dayCst = formatDayCst(ts);
    const monthCst = dayCst.slice(0, 7);

    const { canonicalModel, provider, costUsd } = calculateCostUsd({
      model: rawModel,
      providerHint: "gemini",
      inputTokens: uncachedInputTokens + toolTokens,
      outputTokens,
      cacheReadTokens,
      cacheCreate5mTokens: 0,
      cacheCreate1hTokens: 0,
    });

    const keyMaterial = sessionId
      ? `gcli|sess:${sessionId}|msg:${msgId}`
      : `gcli|dev:${deviceId}|idx:${i}|ts:${ts}|tot:${totalTokens}`;

    events.push({
      event_key: buildEventKey({ material: keyMaterial }),
      ts,
      day_cst: dayCst,
      month_cst: monthCst,
      device_id: deviceId.slice(0, 80),
      device_name: deviceName.slice(0, 80),
      source_type: sourceType.slice(0, 32),
      client: client.slice(0, 32),
      account_id: accountId.slice(0, 120),
      project: project.slice(0, 80),
      session_id: sessionId.slice(0, 80),
      request_id: msgId.slice(0, 80),
      message_id: msgId.slice(0, 80),
      raw_model: rawModel.slice(0, 120),
      canonical_model: canonicalModel.slice(0, 80),
      provider: provider.slice(0, 32),
      input_tokens: uncachedInputTokens + toolTokens,
      output_tokens: outputTokens,
      cache_read_tokens: cacheReadTokens,
      cache_create_5m_tokens: 0,
      cache_create_1h_tokens: 0,
      thinking_tokens: thoughtsTokens,
      total_tokens: totalTokens,
      cost_usd: costUsd,
    });
  }
  return events;
}

/**
 * Optional parser for local Magpie gateway `~/.config/magpie/usage.jsonl`.
 * Skips probe rows (zero tokens) and by default skips `claude`/`codex` agents to prevent double-counting.
 */
export function parseMagpieUsageLine(line, context = {}) {
  const trimmed = String(line || "").trim();
  if (!trimmed || trimmed[0] !== "{") return null;
  let obj;
  try {
    obj = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (!obj || typeof obj !== "object") return null;

  const agent = String(obj.agent || "").trim().toLowerCase();
  if (context.skipNativeAgents !== false && (agent === "claude" || agent === "codex")) {
    return null;
  }

  const inputTokens = nonNegInt(obj.in);
  const outputTokens = nonNegInt(obj.out);
  const cacheReadTokens = nonNegInt(obj.cache_read);
  const cacheCreate5mTokens = nonNegInt(obj.cache_write);
  const totalTokens = inputTokens + outputTokens + cacheReadTokens + cacheCreate5mTokens;
  if (totalTokens === 0) return null;

  const rawModel = String(obj.model || "unknown").trim();
  const ts = parseTimestampMs(obj.t, context.fallbackTs);
  const dayCst = formatDayCst(ts);
  const monthCst = dayCst.slice(0, 7);

  const deviceId = String(context.deviceId || "unknown").trim();
  const deviceName = String(context.deviceName || deviceId).trim();
  const sourceType = String(context.sourceType || "magpie_local").trim();
  const client = inferClient(context.client || (agent ? `magpie:${agent}` : "magpie"), sourceType, "");
  const routeProvider = String(obj.provider || "magpie").trim();
  const accountId = String(context.accountId || `magpie:${routeProvider}`).trim();
  const project = String(context.project || (agent || "magpie")).trim().slice(0, 80);

  const { canonicalModel, provider, costUsd } = calculateCostUsd({
    model: rawModel,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheCreate5mTokens,
    cacheCreate1hTokens: 0,
  });

  const keyMaterial = `magpie|dev:${deviceId}|t:${obj.t || ts}|agent:${agent}|m:${rawModel}|in:${inputTokens}|out:${outputTokens}|cr:${cacheReadTokens}|cw:${cacheCreate5mTokens}`;

  return {
    event_key: buildEventKey({ material: keyMaterial }),
    ts,
    day_cst: dayCst,
    month_cst: monthCst,
    device_id: deviceId.slice(0, 80),
    device_name: deviceName.slice(0, 80),
    source_type: sourceType.slice(0, 32),
    client: client.slice(0, 32),
    account_id: accountId.slice(0, 120),
    project,
    session_id: "",
    request_id: "",
    message_id: "",
    raw_model: rawModel.slice(0, 120),
    canonical_model: canonicalModel.slice(0, 80),
    provider: provider.slice(0, 32),
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    cache_read_tokens: cacheReadTokens,
    cache_create_5m_tokens: cacheCreate5mTokens,
    cache_create_1h_tokens: 0,
    thinking_tokens: 0,
    total_tokens: totalTokens,
    cost_usd: costUsd,
  };
}

/**
 * Normalize & recompute authoritative pricing for an ingested event payload
 * so all devices share the exact same dedup key and cost formula.
 */
export function sanitizeIngestedEvent(raw, deviceDefaults = {}) {
  if (!raw || typeof raw !== "object") return null;

  const inputTokens = nonNegInt(raw.input_tokens);
  const outputTokens = nonNegInt(raw.output_tokens);
  const cacheReadTokens = nonNegInt(raw.cache_read_tokens);
  const cacheCreate5mTokens = nonNegInt(raw.cache_create_5m_tokens);
  const cacheCreate1hTokens = nonNegInt(raw.cache_create_1h_tokens);
  const thinkingTokens = nonNegInt(raw.thinking_tokens);
  const totalTokens = inputTokens + outputTokens + cacheReadTokens + cacheCreate5mTokens + cacheCreate1hTokens;
  if (totalTokens === 0) return null;

  const tsNum = Number(raw.ts);
  const ts = Number.isFinite(tsNum) && tsNum > 946684800000 ? Math.floor(tsNum) : Date.now();
  const dayCst = formatDayCst(ts);
  const monthCst = dayCst.slice(0, 7);

  const deviceId = String(raw.device_id || deviceDefaults.device_id || "unknown").trim().slice(0, 80);
  const deviceName = String(raw.device_name || deviceDefaults.device_name || deviceId).trim().slice(0, 80);
  const sourceType = String(raw.source_type || deviceDefaults.source_type || "plugin").trim().slice(0, 32);
  const accountId = String(raw.account_id || deviceDefaults.account_id || "unknown").trim().slice(0, 120);
  const project = String(raw.project || "(workspace)").trim().slice(0, 80) || "(workspace)";
  const sessionId = String(raw.session_id || "").trim().slice(0, 80);
  const requestId = String(raw.request_id || "").trim().slice(0, 80);
  const messageId = String(raw.message_id || "").trim().slice(0, 80);
  const rawModel = String(raw.raw_model || raw.model || "unknown").trim().slice(0, 120);

  const eventKey =
    typeof raw.event_key === "string" && /^[a-f0-9]{16,64}$/.test(raw.event_key)
      ? raw.event_key
      : buildEventKey({ requestId, messageId, deviceId, sessionId, uuid: raw.uuid || "" });

  const providerHint = normalizeProvider(raw.provider || "");
  const { canonicalModel, provider, costUsd } = calculateCostUsd({
    model: rawModel,
    providerHint,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheCreate5mTokens,
    cacheCreate1hTokens,
  });

  const client = inferClient(raw.client || deviceDefaults.client || "", sourceType, provider);

  return {
    event_key: eventKey,
    ts,
    day_cst: dayCst,
    month_cst: monthCst,
    device_id: deviceId,
    device_name: deviceName,
    source_type: sourceType,
    client,
    account_id: accountId,
    project,
    session_id: sessionId,
    request_id: requestId,
    message_id: messageId,
    raw_model: rawModel,
    canonical_model: normalizeModel(canonicalModel).slice(0, 80),
    provider: provider.slice(0, 32),
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    cache_read_tokens: cacheReadTokens,
    cache_create_5m_tokens: cacheCreate5mTokens,
    cache_create_1h_tokens: cacheCreate1hTokens,
    thinking_tokens: thinkingTokens,
    total_tokens: totalTokens,
    cost_usd: costUsd,
  };
}
