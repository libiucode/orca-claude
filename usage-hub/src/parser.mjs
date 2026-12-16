import crypto from "node:crypto";
import path from "node:path";
import { calculateCostUsd, normalizeModel, normalizeProvider } from "./pricing.mjs";

const CST_OFFSET_MS = 8 * 3600 * 1000;

// Plausible usage-event time window: 2000-01-01T00:00:00Z .. 2100-01-01T00:00:00Z.
export const MIN_VALID_TS_MS = 946684800000;
export const MAX_VALID_TS_MS = 4102444800000;
// No single API call can legitimately report more than 100B tokens in one counter.
// Anything above is corrupt / adversarial and is treated as 0 (never billed, never overflows sums).
export const MAX_TOKENS_PER_FIELD = 100_000_000_000;

const NUMERIC_STRING_RE = /^\+?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;

/**
 * Truncate to at most `max` UTF-16 code units without splitting a surrogate pair
 * (a dangling high surrogate would become U+FFFD / invalid UTF-8 downstream).
 */
export function clip(value, max) {
  const s = String(value ?? "");
  if (s.length <= max) return s;
  const code = s.charCodeAt(max - 1);
  return code >= 0xd800 && code <= 0xdbff ? s.slice(0, max - 1) : s.slice(0, max);
}

/**
 * Coerce an identifier-like JSON value to a trimmed string.
 * Only strings and finite numbers are accepted: objects/arrays/booleans would otherwise
 * stringify to "[object Object]" / "true" and collide across unrelated events in dedup keys.
 */
export function scalarId(v) {
  if (typeof v === "string") return v.trim();
  if (typeof v === "number" && Number.isFinite(v)) return String(v);
  if (typeof v === "bigint") return String(v);
  return "";
}

function stripBom(text) {
  return typeof text === "string" && text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

// Single-entry memo: consecutive log lines almost always fall on the same CST day.
let lastDayIndex = NaN;
let lastDayStr = "";

export function formatDayCst(tsMs) {
  let n = Number(tsMs);
  // Date supports +-8.64e15 ms; anything beyond would render "NaN-NaN-NaN"
  if (!Number.isFinite(n) || Math.abs(n) > 8.64e15 - CST_OFFSET_MS) n = Date.now();
  const dayIndex = Math.floor((n + CST_OFFSET_MS) / 86_400_000);
  if (dayIndex === lastDayIndex) return lastDayStr;
  const d = new Date(dayIndex * 86_400_000);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  lastDayIndex = dayIndex;
  lastDayStr = `${y}-${m}-${day}`;
  return lastDayStr;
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

/**
 * Split a POSIX / Windows path into segments, dropping a leading drive letter and
 * resolving "." / ".." lexically (no filesystem access, so symlinks are never followed).
 */
export function splitPathSegments(rawPath) {
  const out = [];
  const segs = String(rawPath || "").split(/[/\\]+/);
  for (let i = 0; i < segs.length; i++) {
    const seg = segs[i];
    if (!seg || seg === ".") continue;
    if (i === 0 && /^[A-Za-z]:$/.test(seg)) continue;
    if (seg === "..") {
      out.pop();
      continue;
    }
    out.push(seg);
  }
  return out;
}

const HOME_ROOTS = new Set(["Users", "home"]);

function isBareHome(parts) {
  return (parts.length === 2 && HOME_ROOTS.has(parts[0])) || (parts.length === 1 && parts[0] === "root");
}

// Memo for normalizeProjectName: every line of a session repeats the same cwd / project dir.
const PROJECT_CACHE_MAX = 256;
const projectCache = new Map();

export function normalizeProjectName(cwd, fallbackDirName = "") {
  if (typeof cwd !== "string" && cwd != null) cwd = "";
  if (typeof fallbackDirName !== "string") fallbackDirName = "";
  const key = `${cwd ?? ""}\u0000${fallbackDirName}`;
  const hit = projectCache.get(key);
  if (hit !== undefined) return hit;
  const name = computeProjectName(cwd, fallbackDirName);
  if (projectCache.size >= PROJECT_CACHE_MAX) projectCache.clear();
  projectCache.set(key, name);
  return name;
}

function computeProjectName(cwd, fallbackDirName) {
  const rawCwd = typeof cwd === "string" ? cleanPathLike(cwd) : "";
  if (rawCwd && rawCwd !== "/" && rawCwd !== "~") {
    const parts = splitPathSegments(rawCwd);
    // Unify Orca worktrees: /.../orca/workspaces/<repo>/<branch> -> <repo>
    const orcaWsIdx = parts.lastIndexOf("workspaces");
    if (
      orcaWsIdx >= 1 &&
      parts[orcaWsIdx - 1] === "orca" &&
      parts.length >= orcaWsIdx + 3
    ) {
      const repo = parts[orcaWsIdx + 1];
      if (repo) return clip(repo, 80);
    }
    const last = parts[parts.length - 1] || "";
    if (last && !["workspaces", "projects", "coder", "home", "Users", "root"].includes(last)) {
      // Avoid leaking bare OS username when cwd is user home dir
      if (isBareHome(parts)) return "(workspace)";
      return clip(last, 80);
    }
    if (last === "workspaces" || last === "projects" || isBareHome(parts)) {
      return "(workspace)";
    }
  }
  const fb = (typeof fallbackDirName === "string" ? fallbackDirName : "").trim();
  if (!fb || fb === "-" || fb === "-home-coder-workspaces" || fb === "-home-coder" || fb === "-root") {
    return "(workspace)";
  }
  // Claude encodes "/home/coder/workspaces/codecove" as "-home-coder-workspaces-codecove"
  const prefixes = [
    "-home-coder-workspaces-",
    "-Users-",
    "-home-",
    "-root-",
  ];
  for (const pfx of prefixes) {
    if (fb.startsWith(pfx)) {
      const rest = fb.slice(pfx.length);
      if (pfx === "-home-coder-workspaces-") return clip(rest, 80) || "(workspace)";
      // Take last meaningful dash segment for macOS encoded paths
      const segs = rest.split("-").filter(Boolean);
      // "-Users-alice" / "-home-bob" encode a bare home dir: never surface the OS username
      if (pfx !== "-root-" && segs.length <= 1) return "(workspace)";
      if (segs.length >= 2 && segs[segs.length - 2] === "bot") {
        return `bot-${segs[segs.length - 1]}`;
      }
      return clip(segs[segs.length - 1] || rest, 80) || "(workspace)";
    }
  }
  return clip(path.basename(fb), 80) || "(workspace)";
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

// One-shot crypto.hash (Node >= 21.7) avoids the Hash object allocation; output is byte-identical.
const sha256Hex =
  typeof crypto.hash === "function"
    ? (s) => crypto.hash("sha256", s, "hex")
    : (s) => crypto.createHash("sha256").update(s).digest("hex");

export function buildEventKey({ requestId, messageId, deviceId, sessionId, uuid, material }) {
  if (material) {
    return sha256Hex(String(material)).slice(0, 32);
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
  return sha256Hex(mat).slice(0, 32);
}

/**
 * Strict token counter coercion. Accepts finite non-negative numbers and plain numeric strings;
 * rejects booleans, arrays ([7] -> 7 via Number()), objects, hex/garbage strings, NaN/Infinity,
 * negatives and absurd values above MAX_TOKENS_PER_FIELD. Floats are floored.
 */
export function nonNegInt(v) {
  let n;
  if (typeof v === "number") {
    n = v;
  } else if (typeof v === "string") {
    const t = v.trim();
    if (!NUMERIC_STRING_RE.test(t)) return 0;
    n = Number(t);
  } else if (typeof v === "bigint") {
    n = Number(v);
  } else {
    return 0;
  }
  if (!Number.isFinite(n) || n <= 0 || n > MAX_TOKENS_PER_FIELD) return 0;
  return Math.floor(n);
}

export function inferClient(rawClient, sourceType = "", provider = "") {
  const c = String(rawClient || "").trim().toLowerCase();
  if (c) return clip(c, 32);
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

function coerceEpochMs(n) {
  if (typeof n !== "number" || !Number.isFinite(n)) return NaN;
  // Unix seconds (e.g. Magpie `t`, some gateways) -> milliseconds
  if (n >= MIN_VALID_TS_MS / 1000 && n < MAX_VALID_TS_MS / 1000) n *= 1000;
  return n > MIN_VALID_TS_MS && n <= MAX_VALID_TS_MS ? Math.floor(n) : NaN;
}

function rawTsToMs(rawTs) {
  if (typeof rawTs === "number") return coerceEpochMs(rawTs);
  if (typeof rawTs === "string") {
    const t = rawTs.trim();
    if (!t) return NaN;
    if (NUMERIC_STRING_RE.test(t)) return coerceEpochMs(Number(t));
    return coerceEpochMs(Date.parse(t));
  }
  return NaN;
}

/** Strict variant: returns NaN (never a fallback) for missing / malformed / out-of-window values. */
export function tryParseTimestampMs(rawTs) {
  return rawTsToMs(rawTs);
}

/**
 * Parse a usage timestamp (ISO string, epoch ms, epoch seconds, numeric string).
 * Out-of-window / malformed values fall back to `fallbackTs`, then to now — never NaN.
 */
export function parseTimestampMs(rawTs, fallbackTs) {
  const ms = rawTsToMs(rawTs);
  if (Number.isFinite(ms)) return ms;
  const fb = rawTsToMs(typeof fallbackTs === "string" ? fallbackTs : Number(fallbackTs));
  return Number.isFinite(fb) ? fb : Date.now();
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
  return parseClaudeJsonlObject(obj, context);
}

/**
 * Object-level variant of parseClaudeJsonlLine() for an already JSON-parsed line (single-parse mixed-stream
 * router). Callers must apply the same textual pre-checks as the line variant.
 */
export function parseClaudeJsonlObject(obj, context = {}) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return null;

  if (!obj || typeof obj !== "object") return null;
  const msg = obj.message && typeof obj.message === "object" ? obj.message : null;
  const usage = msg && msg.usage && typeof msg.usage === "object" ? msg.usage : null;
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

  const rawModel = scalarId(msg.model) || scalarId(obj.model) || "unknown";
  const ts = parseTimestampMs(obj.timestamp, context.fallbackTs);
  const dayCst = formatDayCst(ts);
  const monthCst = dayCst.slice(0, 7);

  const requestId = scalarId(obj.requestId) || scalarId(obj.request_id);
  const messageId = scalarId(msg.id);
  const sessionId = scalarId(obj.sessionId) || scalarId(obj.session_id) || scalarId(context.sessionId);
  const uuid = scalarId(obj.uuid);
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
    device_id: clip(deviceId, 80),
    device_name: clip(deviceName, 80),
    source_type: clip(sourceType, 32),
    client: clip(client, 32),
    account_id: clip(accountId, 120),
    project: clip(project, 80),
    session_id: clip(sessionId, 80),
    request_id: clip(requestId, 80),
    message_id: clip(messageId, 80),
    raw_model: clip(rawModel, 120),
    canonical_model: clip(canonicalModel, 80),
    provider: clip(provider, 32),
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
    // Null-prototype map: turn ids like "toString" / "__proto__" must never resolve to Object.prototype members
    turnModels: copyTurnModels(initial.turnModels),
    hasUsageRecord: Boolean(initial.hasUsageRecord),
    lastTotalTokens: nonNegInt(initial.lastTotalTokens),
    lastTotalOutput: nonNegInt(initial.lastTotalOutput),
    fallbackSeq: nonNegInt(initial.fallbackSeq),
  };
}

const MAX_TURN_MODELS = 64;

function copyTurnModels(src) {
  const out = Object.create(null);
  if (!src || typeof src !== "object" || Array.isArray(src)) return out;
  for (const k of Object.keys(src)) {
    const v = scalarId(src[k]);
    if (v) out[k] = v;
  }
  return out;
}

function lookupTurnModel(state, turnId) {
  if (!turnId || !state.turnModels) return "";
  return Object.prototype.hasOwnProperty.call(state.turnModels, turnId) ? scalarId(state.turnModels[turnId]) : "";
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
  return parseCodexJsonlObject(obj, state, context);
}

/**
 * Object-level variant of parseCodexJsonlLine() for an already JSON-parsed line (single-parse mixed-stream
 * router). Callers must apply the same textual pre-checks as the line variant.
 */
export function parseCodexJsonlObject(obj, state, context = {}) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return null;

  const p = obj && obj.payload && typeof obj.payload === "object" ? obj.payload : null;
  if (!p) return null;
  if (!state.turnModels || Object.getPrototypeOf(state.turnModels) !== null) {
    state.turnModels = copyTurnModels(state.turnModels);
  }

  if (obj.type === "session_meta") {
    const sid = scalarId(p.id) || scalarId(p.session_id);
    if (sid) state.sessionId = sid;
    if (scalarId(p.cwd)) state.cwd = scalarId(p.cwd);
    if (scalarId(p.model_provider)) state.modelProvider = scalarId(p.model_provider);
    if (scalarId(p.originator)) state.originator = scalarId(p.originator);
    if (scalarId(p.model)) state.currentModel = scalarId(p.model);
    return null;
  }

  if (obj.type === "turn_context") {
    const model = scalarId(p.model);
    if (model) {
      state.currentModel = model;
      const turnId = scalarId(p.turn_id);
      if (turnId) {
        // Keep turnModels bounded (FIFO) for cursor serialization
        if (!Object.prototype.hasOwnProperty.call(state.turnModels, turnId)) {
          const keys = Object.keys(state.turnModels);
          for (let i = 0; i <= keys.length - MAX_TURN_MODELS; i++) delete state.turnModels[keys[i]];
        }
        state.turnModels[turnId] = model;
      }
    }
    if (scalarId(p.cwd)) state.cwd = scalarId(p.cwd);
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
    responseId = scalarId(p.response_id);
    turnId = scalarId(p.turn_id);
    sessionId = scalarId(p.session_id) || scalarId(p.thread_id) || scalarId(sessionId);
    rawModel =
      scalarId(p.model) ||
      lookupTurnModel(state, turnId) ||
      scalarId(state.currentModel) ||
      scalarId(context.defaultModel) ||
      "gpt-5";
    keyMaterial = responseId
      ? `codex|resp:${responseId}`
      : `codex|sess:${sessionId}|turn:${turnId}|ord:${scalarId(obj.ordinal)}|ts:${scalarId(obj.timestamp)}`;
  } else if (
    obj.type === "event_msg" &&
    p.type === "token_count" &&
    !state.hasUsageRecord &&
    p.info &&
    typeof p.info === "object"
  ) {
    const tot = p.info.total_token_usage && typeof p.info.total_token_usage === "object" ? p.info.total_token_usage : null;
    const last = p.info.last_token_usage && typeof p.info.last_token_usage === "object" ? p.info.last_token_usage : null;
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
    rawModel = scalarId(p.info.model) || scalarId(state.currentModel) || scalarId(context.defaultModel) || "gpt-5";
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
    device_id: clip(deviceId, 80),
    device_name: clip(deviceName, 80),
    source_type: clip(sourceType, 32),
    client: clip(client, 32),
    account_id: clip(accountId, 120),
    project: clip(project, 80),
    session_id: clip(sessionId, 80),
    request_id: clip(responseId, 80),
    message_id: clip(turnId, 80),
    raw_model: clip(rawModel, 120),
    canonical_model: clip(canonicalModel, 80),
    provider: clip(provider, 32),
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
  return parseAntigravityTranscriptObject(obj, state, context);
}

/**
 * Object-level variant of parseAntigravityTranscriptLine() for an already JSON-parsed line (single-parse mixed-stream
 * router). Callers must apply the same textual pre-checks as the line variant.
 */
export function parseAntigravityTranscriptObject(obj, state, context = {}) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return null;
  if (!obj || typeof obj !== "object") return null;

  // Antigravity transcript.jsonl records uncached `input_tokens`, `cache_read_tokens`, `output_tokens` separately.
  const inputTokens = nonNegInt(obj.input_tokens);
  const cacheReadTokens = nonNegInt(obj.cache_read_tokens);
  const outputTokens = nonNegInt(obj.output_tokens);
  const thinkingTokens = nonNegInt(obj.thinking_tokens || obj.thoughts_tokens);
  const totalTokens = inputTokens + outputTokens + cacheReadTokens;
  if (totalTokens === 0) return null;

  const modelFromLine = scalarId(obj.model);
  if (modelFromLine) {
    state.lastModel = modelFromLine;
  }
  const rawModel = modelFromLine || scalarId(state.lastModel) || scalarId(context.defaultModel) || "gemini-antigravity";

  const conversationId = scalarId(context.conversationId) || scalarId(context.sessionId);
  const stepIndex = scalarId(obj.step_index);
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
    device_id: clip(deviceId, 80),
    device_name: clip(deviceName, 80),
    source_type: clip(sourceType, 32),
    client: clip(client, 32),
    account_id: clip(accountId, 120),
    project: clip(project, 80),
    session_id: clip(conversationId, 80),
    request_id: stepIndex ? clip(`step:${stepIndex}`, 80) : "",
    message_id: clip(scalarId(obj.type), 80),
    raw_model: clip(rawModel, 120),
    canonical_model: clip(canonicalModel, 80),
    provider: clip(provider, 32),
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
    obj = typeof jsonText === "string" ? JSON.parse(stripBom(jsonText)) : jsonText;
  } catch {
    return [];
  }
  if (!obj || typeof obj !== "object" || !Array.isArray(obj.messages)) return [];

  const sessionId = scalarId(obj.sessionId) || scalarId(obj.session_id) || scalarId(context.sessionId);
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

    const rawModel = scalarId(m.model) || scalarId(obj.model) || "gemini-2.5-pro";
    const msgId = scalarId(m.id) || `idx:${i}`;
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
      device_id: clip(deviceId, 80),
      device_name: clip(deviceName, 80),
      source_type: clip(sourceType, 32),
      client: clip(client, 32),
      account_id: clip(accountId, 120),
      project: clip(project, 80),
      session_id: clip(sessionId, 80),
      request_id: clip(msgId, 80),
      message_id: clip(msgId, 80),
      raw_model: clip(rawModel, 120),
      canonical_model: clip(canonicalModel, 80),
      provider: clip(provider, 32),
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
  return parseMagpieUsageObject(obj, context);
}

/**
 * Object-level variant of parseMagpieUsageLine() for an already JSON-parsed line (single-parse mixed-stream
 * router). Callers must apply the same textual pre-checks as the line variant.
 */
export function parseMagpieUsageObject(obj, context = {}) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return null;
  if (!obj || typeof obj !== "object") return null;

  const agent = scalarId(obj.agent).toLowerCase();
  if (context.skipNativeAgents !== false && (agent === "claude" || agent === "codex")) {
    return null;
  }

  const inputTokens = nonNegInt(obj.in);
  const outputTokens = nonNegInt(obj.out);
  const cacheReadTokens = nonNegInt(obj.cache_read);
  const cacheCreate5mTokens = nonNegInt(obj.cache_write);
  const totalTokens = inputTokens + outputTokens + cacheReadTokens + cacheCreate5mTokens;
  if (totalTokens === 0) return null;

  const rawModel = scalarId(obj.model) || "unknown";
  const ts = parseTimestampMs(obj.t, context.fallbackTs);
  const dayCst = formatDayCst(ts);
  const monthCst = dayCst.slice(0, 7);

  const deviceId = String(context.deviceId || "unknown").trim();
  const deviceName = String(context.deviceName || deviceId).trim();
  const sourceType = String(context.sourceType || "magpie_local").trim();
  const client = inferClient(context.client || (agent ? `magpie:${agent}` : "magpie"), sourceType, "");
  const routeProvider = scalarId(obj.provider) || "magpie";
  const accountId = String(context.accountId || `magpie:${routeProvider}`).trim();
  const project = clip(String(context.project || (agent || "magpie")).trim(), 80);

  const { canonicalModel, provider, costUsd } = calculateCostUsd({
    model: rawModel,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheCreate5mTokens,
    cacheCreate1hTokens: 0,
  });

  const keyMaterial = `magpie|dev:${deviceId}|t:${scalarId(obj.t) || ts}|agent:${agent}|m:${rawModel}|in:${inputTokens}|out:${outputTokens}|cr:${cacheReadTokens}|cw:${cacheCreate5mTokens}`;

  return {
    event_key: buildEventKey({ material: keyMaterial }),
    ts,
    day_cst: dayCst,
    month_cst: monthCst,
    device_id: clip(deviceId, 80),
    device_name: clip(deviceName, 80),
    source_type: clip(sourceType, 32),
    client: clip(client, 32),
    account_id: clip(accountId, 120),
    project,
    session_id: "",
    request_id: "",
    message_id: "",
    raw_model: clip(rawModel, 120),
    canonical_model: clip(canonicalModel, 80),
    provider: clip(provider, 32),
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

  const ts = parseTimestampMs(raw.ts);
  const dayCst = formatDayCst(ts);
  const monthCst = dayCst.slice(0, 7);

  const deviceId = clip(String(raw.device_id || deviceDefaults.device_id || "unknown").trim(), 80);
  const deviceName = clip(String(raw.device_name || deviceDefaults.device_name || deviceId).trim(), 80);
  const sourceType = clip(String(raw.source_type || deviceDefaults.source_type || "plugin").trim(), 32);
  const accountId = clip(String(raw.account_id || deviceDefaults.account_id || "unknown").trim(), 120);
  const project = clip(String(raw.project || "(workspace)").trim(), 80) || "(workspace)";
  const sessionId = clip(scalarId(raw.session_id), 80);
  const requestId = clip(scalarId(raw.request_id), 80);
  const messageId = clip(scalarId(raw.message_id), 80);
  const rawModel = clip(scalarId(raw.raw_model) || scalarId(raw.model) || "unknown", 120);

  const eventKey =
    typeof raw.event_key === "string" && /^[a-f0-9]{16,64}$/.test(raw.event_key)
      ? raw.event_key
      : buildEventKey({ requestId, messageId, deviceId, sessionId, uuid: scalarId(raw.uuid) });

  const providerHint = normalizeProvider(scalarId(raw.provider));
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
    canonical_model: clip(normalizeModel(canonicalModel), 80),
    provider: clip(provider, 32),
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
