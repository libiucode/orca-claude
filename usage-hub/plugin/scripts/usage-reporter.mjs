#!/usr/bin/env node
// UsageHub cross-device multi-provider usage reporter & `cusage` CLI.
// Supports Claude Code, OpenAI Codex, Google Gemini CLI & Antigravity (plus optional Magpie).
// Pure Node.js ESM (zero external dependencies). Works on macOS, Linux, Windows.
// Privacy guarantee: NEVER reads or transmits prompt text, assistant text, code,
// file contents, API keys, cookies, or OAuth tokens. Only numeric token counts + sanitized metadata.

import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const BATCH_SIZE = 400;
const LAUNCH_AGENT_LABEL = "com.usagehub.cusage-sync";
const BRIDGE_AGENT_LABEL = "com.usagehub.cusage-quota-bridge";

function getHomeDir() {
  return process.env.USAGE_HUB_HOME ? path.resolve(process.env.USAGE_HUB_HOME) : os.homedir();
}

function getConfigPaths() {
  const home = getHomeDir();
  const configDir = process.env.USAGE_HUB_CONFIG_DIR
    ? path.resolve(process.env.USAGE_HUB_CONFIG_DIR)
    : path.join(home, ".config", "claude-usage-hub");
  return {
    home,
    configDir,
    configPath: path.join(configDir, "config.json"),
    cursorsPath: path.join(configDir, "cursors.json"),
    spoolPath: path.join(configDir, "spool.jsonl"),
    lockPath: path.join(configDir, "sync.lock"),
    launchAgentPath: path.join(home, "Library", "LaunchAgents", `${LAUNCH_AGENT_LABEL}.plist`),
  };
}

function ensureConfigDir() {
  const { configDir } = getConfigPaths();
  fs.mkdirSync(configDir, { recursive: true, mode: 0o700 });
}

function expandHome(p, home = getHomeDir()) {
  if (!p) return "";
  if (p === "~") return home;
  if (p.startsWith("~/")) return path.join(home, p.slice(2));
  return p;
}

function defaultDeviceId() {
  const raw = `${os.hostname()}|${os.platform()}|${os.arch()}|${os.userInfo().username}`;
  const hash = crypto.createHash("sha256").update(raw).digest("hex").slice(0, 8);
  const host = os.hostname().replace(/[^A-Za-z0-9._-]/g, "-").slice(0, 32) || "device";
  return `${host}-${hash}`.toLowerCase();
}

function loadConfig() {
  try {
    return JSON.parse(fs.readFileSync(getConfigPaths().configPath, "utf8"));
  } catch {
    return null;
  }
}

function saveConfig(cfg) {
  ensureConfigDir();
  const { configPath } = getConfigPaths();
  const tmp = `${configPath}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2) + "\n", { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, configPath);
}

function loadCursors() {
  try {
    return JSON.parse(fs.readFileSync(getConfigPaths().cursorsPath, "utf8"));
  } catch {
    return {};
  }
}

function saveCursors(cursors) {
  ensureConfigDir();
  const { cursorsPath } = getConfigPaths();
  const tmp = `${cursorsPath}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(cursors, null, 2) + "\n", { mode: 0o600 });
  fs.renameSync(tmp, cursorsPath);
}

function acquireLock() {
  ensureConfigDir();
  const { lockPath } = getConfigPaths();
  try {
    if (fs.existsSync(lockPath)) {
      const st = fs.statSync(lockPath);
      if (Date.now() - st.mtimeMs > 5 * 60 * 1000) {
        fs.unlinkSync(lockPath);
      }
    }
    const fd = fs.openSync(lockPath, "wx", 0o600);
    fs.writeSync(fd, `${process.pid}\n`);
    fs.closeSync(fd);
    return true;
  } catch {
    return false;
  }
}

function releaseLock() {
  try {
    fs.unlinkSync(getConfigPaths().lockPath);
  } catch {}
}

// === Shared sanitization & normalization helpers ===

const PROVIDER_ALIASES = {
  all: "",
  claude: "claude",
  anthropic: "claude",
  openai: "openai",
  gpt: "openai",
  codex: "openai",
  gemini: "gemini",
  google: "gemini",
  antigravity: "gemini",
  agy: "gemini",
  moonshot: "moonshot",
  kimi: "moonshot",
  minimax: "minimax",
  xai: "xai",
  grok: "xai",
  zhipu: "zhipu",
  glm: "zhipu",
};

export function normalizeProviderArg(raw) {
  const s = String(raw || "").trim().toLowerCase();
  if (!s || s === "all") return "";
  return Object.prototype.hasOwnProperty.call(PROVIDER_ALIASES, s) ? PROVIDER_ALIASES[s] : s;
}

function inferProviderFromModel(rawModel, fallback = "other") {
  const raw = String(rawModel || "").trim().toLowerCase();
  const tail = raw.includes("/") ? raw.slice(raw.lastIndexOf("/") + 1) : raw;
  if (!tail || tail === "<synthetic>" || tail === "synthetic" || tail === "unknown") return "system";
  if (tail.includes("claude")) return "claude";
  if (tail.includes("gemini") || tail.includes("antigravity")) return "gemini";
  if (
    tail.startsWith("gpt-") ||
    tail.startsWith("o1") ||
    tail.startsWith("o3") ||
    tail.startsWith("o4") ||
    tail.includes("codex")
  ) {
    return "openai";
  }
  if (tail.startsWith("kimi") || tail.startsWith("k3.") || tail === "k3") return "moonshot";
  if (tail.startsWith("minimax")) return "minimax";
  if (tail.startsWith("grok")) return "xai";
  if (tail.startsWith("glm-")) return "zhipu";
  return fallback;
}

function cleanPathLike(raw) {
  let s = String(raw || "").trim();
  if (!s) return "";
  if (s.startsWith("file://")) {
    s = s.slice(7);
    try {
      s = decodeURIComponent(s);
    } catch {}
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

function isScratchOrTempPath(rawPath) {
  const s = cleanPathLike(rawPath);
  if (!s || s === "/" || s === "~") return true;
  for (const m of IGNORED_PATH_MARKERS) {
    if (s.includes(m)) return true;
  }
  const parts = s.replace(/[/\\]+$/, "").split(/[/\\]/).filter(Boolean);
  if (parts.length === 2 && (parts[0] === "Users" || parts[0] === "home")) return true;
  return false;
}

export function normalizeProjectName(cwd, fallbackDirName = "") {
  const rawCwd = cleanPathLike(cwd);
  if (rawCwd && rawCwd !== "/" && rawCwd !== "~") {
    const cleaned = rawCwd.replace(/[/\\]+$/, "");
    const parts = cleaned.split(/[/\\]/).filter(Boolean);
    const orcaWsIdx = parts.lastIndexOf("workspaces");
    if (orcaWsIdx >= 1 && parts[orcaWsIdx - 1] === "orca" && parts.length >= orcaWsIdx + 3) {
      const repo = parts[orcaWsIdx + 1];
      if (repo) return repo.slice(0, 80);
    }
    const last = parts[parts.length - 1] || "";
    if (last && !["workspaces", "projects", "coder", "home", "Users", "root"].includes(last)) {
      if (parts.length === 2 && (parts[0] === "Users" || parts[0] === "home")) return "(workspace)";
      return last.slice(0, 80);
    }
    if (last === "workspaces" || last === "projects") return "(workspace)";
  }
  const fb = String(fallbackDirName || "").trim();
  if (!fb || fb === "-") return "(workspace)";
  const segs = fb.split("-").filter(Boolean);
  if (segs.length >= 2 && segs[segs.length - 2] === "bot") {
    return `bot-${segs[segs.length - 1]}`;
  }
  return (segs[segs.length - 1] || fb).slice(0, 80);
}

function normalizeWorkspaceUrisToProject(workspaceUris) {
  let uris = [];
  if (Array.isArray(workspaceUris)) uris = workspaceUris;
  else if (typeof workspaceUris === "string" && workspaceUris.trim()) {
    try {
      const parsed = JSON.parse(workspaceUris);
      if (Array.isArray(parsed)) uris = parsed;
    } catch {
      uris = [workspaceUris];
    }
  }
  for (const u of uris) {
    if (!isScratchOrTempPath(u)) {
      const name = normalizeProjectName(u);
      if (name && name !== "(workspace)") return name;
    }
  }
  return "(workspace)";
}

function nonNegInt(v) {
  const n = Math.floor(Number(v));
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function parseTsMs(rawTs, fallbackTs) {
  if (typeof rawTs === "number" && Number.isFinite(rawTs) && rawTs > 946684800000) return Math.floor(rawTs);
  if (typeof rawTs === "string" && rawTs.trim()) {
    const p = Date.parse(rawTs);
    if (Number.isFinite(p) && p > 946684800000) return Math.floor(p);
  }
  const fb = Number(fallbackTs);
  return Number.isFinite(fb) && fb > 946684800000 ? Math.floor(fb) : Date.now();
}

function buildEventKey({ requestId, messageId, deviceId, sessionId, uuid, material }) {
  if (material) {
    return crypto.createHash("sha256").update(String(material)).digest("hex").slice(0, 32);
  }
  const req = String(requestId || "").trim();
  const msg = String(messageId || "").trim();
  let mat = "";
  if (req && msg) mat = `req:${req}|msg:${msg}`;
  else if (req) mat = `req:${req}|sess:${sessionId || ""}`;
  else if (msg) mat = `msg:${msg}|sess:${sessionId || ""}`;
  else mat = `dev:${deviceId || ""}|sess:${sessionId || ""}|uuid:${uuid || ""}`;
  return crypto.createHash("sha256").update(mat).digest("hex").slice(0, 32);
}

// === Multi-provider source discovery ===

export function discoverAllSources(cfg = {}, opts = {}) {
  const home = opts.home ? path.resolve(opts.home) : getHomeDir();

  // 1. Claude Code dirs (backward-compatible with cfg.scanDirs)
  const claudeSet = new Set();
  if (Array.isArray(cfg?.scanDirs) && cfg.scanDirs.length > 0) {
    for (const d of cfg.scanDirs) claudeSet.add(expandHome(d, home));
  } else {
    claudeSet.add(path.join(home, ".claude"));
    claudeSet.add(path.join(home, ".ccpool-claude"));
  }
  if (process.env.CLAUDE_CONFIG_DIR) {
    claudeSet.add(expandHome(process.env.CLAUDE_CONFIG_DIR, home));
  }
  const claudeDirs = [...claudeSet].filter((d) => d && fs.existsSync(path.join(d, "projects")));

  // 2. OpenAI Codex dirs
  const codexSet = new Set();
  if (Array.isArray(cfg?.codexDirs) && cfg.codexDirs.length > 0) {
    for (const d of cfg.codexDirs) codexSet.add(expandHome(d, home));
  } else {
    codexSet.add(path.join(home, ".codex"));
    codexSet.add(path.join(home, ".ccpool-codex"));
    // Also check ~/.ccpool-codex-profiles/* in case any profile holds sessions/
    const profilesRoot = path.join(home, ".ccpool-codex-profiles");
    if (fs.existsSync(profilesRoot)) {
      try {
        for (const ent of fs.readdirSync(profilesRoot, { withFileTypes: true })) {
          if (ent.isDirectory()) codexSet.add(path.join(profilesRoot, ent.name));
        }
      } catch {}
    }
  }
  if (process.env.CODEX_HOME) {
    codexSet.add(expandHome(process.env.CODEX_HOME, home));
  }
  const codexDirs = [...codexSet].filter(
    (d) =>
      d &&
      (fs.existsSync(path.join(d, "sessions")) || fs.existsSync(path.join(d, "archived_sessions"))),
  );

  // 3. Gemini / Antigravity dirs
  const antigravityRoots = new Set();
  const geminiCliTmpDirs = new Set();

  if (Array.isArray(cfg?.geminiDirs) && cfg.geminiDirs.length > 0) {
    for (const rawD of cfg.geminiDirs) {
      const d = expandHome(rawD, home);
      if (!d || !fs.existsSync(d)) continue;
      if (fs.existsSync(path.join(d, "brain"))) antigravityRoots.add(d);
      if (fs.existsSync(path.join(d, "tmp"))) geminiCliTmpDirs.add(path.join(d, "tmp"));
      // Also allow passing parent agy-sessions directory directly
      try {
        for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
          if (ent.isDirectory() && fs.existsSync(path.join(d, ent.name, "brain"))) {
            antigravityRoots.add(path.join(d, ent.name));
          }
        }
      } catch {}
    }
  } else {
    const cliAgy = path.join(home, ".gemini", "antigravity-cli");
    if (fs.existsSync(path.join(cliAgy, "brain"))) antigravityRoots.add(cliAgy);

    const orcaAgyContainers = [
      path.join(home, "Library", "Application Support", "orca", "agy-sessions"),
      path.join(home, ".config", "orca", "agy-sessions"),
    ];
    for (const container of orcaAgyContainers) {
      if (!fs.existsSync(container)) continue;
      try {
        for (const ent of fs.readdirSync(container, { withFileTypes: true })) {
          if (!ent.isDirectory()) continue;
          const sub = path.join(container, ent.name);
          if (fs.existsSync(path.join(sub, "brain"))) antigravityRoots.add(sub);
        }
      } catch {}
    }

    const gTmp = path.join(home, ".gemini", "tmp");
    if (fs.existsSync(gTmp)) geminiCliTmpDirs.add(gTmp);
  }
  if (process.env.GEMINI_CLI_HOME) {
    const envTmp = path.join(expandHome(process.env.GEMINI_CLI_HOME, home), "tmp");
    if (fs.existsSync(envTmp)) geminiCliTmpDirs.add(envTmp);
  }

  // 4. Optional Magpie gateway usage.jsonl (opt-in only)
  const includeMagpie = Boolean(opts.includeMagpie ?? cfg?.includeMagpie);
  const magpieCandidate = expandHome(cfg?.magpieUsagePath || path.join(home, ".config", "magpie", "usage.jsonl"), home);
  const magpieFiles = includeMagpie && fs.existsSync(magpieCandidate) ? [magpieCandidate] : [];

  return {
    claudeDirs,
    codexDirs,
    antigravityRoots: [...antigravityRoots],
    geminiCliTmpDirs: [...geminiCliTmpDirs],
    magpieFiles,
  };
}

// === Account helpers (strictly non-secret) ===

function detectClaudeDirAccount(configDir, deviceName, accountOverride, home = getHomeDir()) {
  if (accountOverride) return accountOverride;
  const jsonPaths = [path.join(configDir, ".claude.json")];
  if (path.resolve(configDir) === path.resolve(path.join(home, ".claude"))) {
    jsonPaths.push(path.join(home, ".claude.json"));
  }
  for (const jp of jsonPaths) {
    try {
      const obj = JSON.parse(fs.readFileSync(jp, "utf8"));
      const email = obj && obj.oauthAccount && obj.oauthAccount.emailAddress;
      if (email) return String(email).trim();
    } catch {}
  }
  try {
    const settings = JSON.parse(fs.readFileSync(path.join(configDir, "settings.json"), "utf8"));
    const baseUrl = settings && settings.env && settings.env.ANTHROPIC_BASE_URL;
    if (baseUrl) {
      const u = new URL(baseUrl);
      if (u.host) return `gateway:${u.host}`;
    }
  } catch {}
  const dirBase = path.basename(configDir).replace(/^\./, "");
  return `${dirBase}@${deviceName}`;
}

function inferClaudeAccountFromModel(rawModel, dirAccount) {
  const s = String(rawModel || "").trim().toLowerCase();
  if (dirAccount.includes("@") && !dirAccount.startsWith("claude@") && !dirAccount.startsWith("ccpool-claude@")) {
    return dirAccount;
  }
  if (s.includes("/")) {
    const prefix = s.split("/")[0];
    if (prefix && !["group", "auto"].includes(prefix)) {
      return `route:${prefix}`;
    }
  }
  return dirAccount;
}

// === Per-provider parsers (strictly zero prompts/secrets) ===

export function parseClaudeLine(line, ctx) {
  const trimmed = String(line || "").trim();
  if (!trimmed || trimmed[0] !== "{" || !trimmed.includes('"usage"')) return null;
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
  let cacheCreate5m = nonNegInt(cc.ephemeral_5m_input_tokens);
  let cacheCreate1h = nonNegInt(cc.ephemeral_1h_input_tokens);
  if (totalCacheCreate > cacheCreate5m + cacheCreate1h) {
    cacheCreate5m += totalCacheCreate - (cacheCreate5m + cacheCreate1h);
  }
  const thinkingTokens = nonNegInt(usage.output_tokens_details && usage.output_tokens_details.thinking_tokens);
  const total = inputTokens + outputTokens + cacheReadTokens + cacheCreate5m + cacheCreate1h;
  if (total === 0) return null;

  const rawModel = String(msg.model || obj.model || "unknown").trim();
  const ts = parseTsMs(obj.timestamp, ctx.fallbackTs);
  const requestId = String(obj.requestId || obj.request_id || "").trim();
  const messageId = String(msg.id || "").trim();
  const sessionId = String(obj.sessionId || obj.session_id || ctx.sessionId || "").trim();
  const uuid = String(obj.uuid || "").trim();

  return {
    event_key: buildEventKey({ requestId, messageId, deviceId: ctx.deviceId, sessionId, uuid }),
    ts,
    device_id: ctx.deviceId,
    device_name: ctx.deviceName,
    source_type: ctx.sourceType,
    client: "claude-code",
    provider: inferProviderFromModel(rawModel, "claude"),
    account_id: inferClaudeAccountFromModel(rawModel, ctx.dirAccount),
    project: normalizeProjectName(obj.cwd, ctx.projectDirName),
    session_id: sessionId,
    request_id: requestId,
    message_id: messageId,
    raw_model: rawModel,
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    cache_read_tokens: cacheReadTokens,
    cache_create_5m_tokens: cacheCreate5m,
    cache_create_1h_tokens: cacheCreate1h,
    thinking_tokens: thinkingTokens,
  };
}

export function createCodexState(initial = {}) {
  return {
    sessionId: String(initial.sessionId || ""),
    cwd: String(initial.cwd || ""),
    modelProvider: String(initial.modelProvider || ""),
    currentModel: String(initial.currentModel || ""),
    turnModels: initial.turnModels && typeof initial.turnModels === "object" ? { ...initial.turnModels } : {},
    hasUsageRecord: Boolean(initial.hasUsageRecord),
    lastTotalTokens: Number(initial.lastTotalTokens || 0),
    lastTotalOutput: Number(initial.lastTotalOutput || 0),
    fallbackSeq: Number(initial.fallbackSeq || 0),
  };
}

export function parseCodexLine(line, state, ctx) {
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
    if (p.model) state.currentModel = String(p.model).trim();
    return null;
  }

  if (obj.type === "turn_context") {
    if (p.model) {
      state.currentModel = String(p.model).trim();
      if (p.turn_id) {
        const keys = Object.keys(state.turnModels);
        if (keys.length > 64) delete state.turnModels[keys[0]];
        state.turnModels[String(p.turn_id)] = state.currentModel;
      }
    }
    if (p.cwd) state.cwd = String(p.cwd).trim();
    return null;
  }

  let usage = null;
  let responseId = "";
  let turnId = "";
  let sessionId = state.sessionId || String(ctx.sessionId || "");
  let rawModel = "";
  let keyMaterial = "";

  if (obj.type === "token_usage_record" && p.usage && typeof p.usage === "object") {
    state.hasUsageRecord = true;
    usage = p.usage;
    responseId = String(p.response_id || "").trim();
    turnId = String(p.turn_id || "").trim();
    sessionId = String(p.session_id || p.thread_id || sessionId).trim();
    rawModel = String(p.model || (turnId && state.turnModels[turnId]) || state.currentModel || "gpt-5").trim();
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
    if (tot && totTokens === state.lastTotalTokens && totOut === state.lastTotalOutput) return null;
    if (tot) {
      state.lastTotalTokens = totTokens;
      state.lastTotalOutput = totOut;
    }
    usage = last || tot;
    state.fallbackSeq += 1;
    rawModel = String(p.info.model || state.currentModel || "gpt-5").trim();
    keyMaterial = `codex|tc|sess:${sessionId}|tot:${totTokens}|out:${totOut}|seq:${state.fallbackSeq}`;
  } else {
    return null;
  }

  const rawInput = nonNegInt(usage.input_tokens);
  const cacheReadTokens = nonNegInt(usage.cached_input_tokens);
  const cacheCreate5m = nonNegInt(usage.cache_write_input_tokens);
  const uncachedInput = Math.max(0, rawInput - cacheReadTokens);
  const outputTokens = nonNegInt(usage.output_tokens);
  const thinkingTokens = nonNegInt(usage.reasoning_output_tokens);
  const total = uncachedInput + cacheReadTokens + cacheCreate5m + outputTokens;
  if (total === 0) return null;

  const ts = parseTsMs(obj.timestamp, ctx.fallbackTs);
  const profileLabel = ctx.dirProfile && ctx.dirProfile !== "codex"
    ? ctx.dirProfile
    : (state.modelProvider || "openai");
  const accountId = ctx.codexAccount || `codex:${profileLabel}`;
  const project = isScratchOrTempPath(state.cwd) ? "(workspace)" : normalizeProjectName(state.cwd, "");

  return {
    event_key: buildEventKey({ material: keyMaterial }),
    ts,
    device_id: ctx.deviceId,
    device_name: ctx.deviceName,
    source_type: ctx.sourceType,
    client: "codex",
    provider: inferProviderFromModel(rawModel, "openai"),
    account_id: accountId,
    project,
    session_id: sessionId,
    request_id: responseId,
    message_id: turnId,
    raw_model: rawModel,
    input_tokens: uncachedInput,
    output_tokens: outputTokens,
    cache_read_tokens: cacheReadTokens,
    cache_create_5m_tokens: cacheCreate5m,
    cache_create_1h_tokens: 0,
    thinking_tokens: thinkingTokens,
  };
}

export function createAntigravityState(initial = {}) {
  return {
    lastModel: String(initial.lastModel || ""),
  };
}

export function parseAntigravityLine(line, state, ctx) {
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

  const inputTokens = nonNegInt(obj.input_tokens);
  const cacheReadTokens = nonNegInt(obj.cache_read_tokens);
  const outputTokens = nonNegInt(obj.output_tokens);
  const thinkingTokens = nonNegInt(obj.thinking_tokens || obj.thoughts_tokens);
  const total = inputTokens + outputTokens + cacheReadTokens;
  if (total === 0) return null;

  const modelFromLine = String(obj.model || "").trim();
  if (modelFromLine) state.lastModel = modelFromLine;
  const rawModel = modelFromLine || state.lastModel || "gemini-antigravity";

  const convId = String(ctx.conversationId || "").trim();
  const stepIndex = obj.step_index != null ? String(obj.step_index) : "";
  const ts = parseTsMs(obj.created_at || obj.timestamp, ctx.fallbackTs);
  const keyMaterial = convId && stepIndex !== ""
    ? `agy|conv:${convId}|step:${stepIndex}`
    : `agy|dev:${ctx.deviceId}|conv:${convId}|ts:${ts}|in:${inputTokens}|out:${outputTokens}`;

  return {
    event_key: buildEventKey({ material: keyMaterial }),
    ts,
    device_id: ctx.deviceId,
    device_name: ctx.deviceName,
    source_type: ctx.sourceType,
    client: "antigravity",
    provider: inferProviderFromModel(rawModel, "gemini"),
    account_id: ctx.geminiAccount || `antigravity@${ctx.deviceName}`,
    project: ctx.project || "(workspace)",
    session_id: convId,
    request_id: stepIndex ? `step:${stepIndex}` : "",
    message_id: String(obj.type || "").slice(0, 80),
    raw_model: rawModel,
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    cache_read_tokens: cacheReadTokens,
    cache_create_5m_tokens: 0,
    cache_create_1h_tokens: 0,
    thinking_tokens: thinkingTokens,
  };
}

export function parseGeminiCliFile(jsonText, ctx) {
  let obj;
  try {
    obj = JSON.parse(jsonText);
  } catch {
    return [];
  }
  if (!obj || typeof obj !== "object" || !Array.isArray(obj.messages)) return [];

  const sessionId = String(obj.sessionId || obj.session_id || ctx.sessionId || "").trim();
  const project = ctx.project || normalizeProjectName(obj.cwd || "", ctx.projectDirName || "");
  const out = [];

  for (let i = 0; i < obj.messages.length; i++) {
    const m = obj.messages[i];
    if (!m || typeof m !== "object" || !m.tokens || typeof m.tokens !== "object") continue;
    const t = m.tokens;
    const rawInput = nonNegInt(t.input);
    const cacheReadTokens = nonNegInt(t.cached);
    const rawOutput = nonNegInt(t.output);
    const thoughtsTokens = nonNegInt(t.thoughts);
    const toolTokens = nonNegInt(t.tool);
    const uncachedInput = rawInput >= cacheReadTokens ? rawInput - cacheReadTokens : rawInput;
    const outputTokens = rawOutput + thoughtsTokens;
    const total = uncachedInput + cacheReadTokens + outputTokens + toolTokens;
    if (total === 0) continue;

    const rawModel = String(m.model || obj.model || "gemini-2.5-pro").trim();
    const msgId = String(m.id || `idx:${i}`).trim();
    const ts = parseTsMs(m.timestamp || obj.lastUpdated || obj.startTime, ctx.fallbackTs);
    const keyMaterial = sessionId
      ? `gcli|sess:${sessionId}|msg:${msgId}`
      : `gcli|dev:${ctx.deviceId}|idx:${i}|ts:${ts}|tot:${total}`;

    out.push({
      event_key: buildEventKey({ material: keyMaterial }),
      ts,
      device_id: ctx.deviceId,
      device_name: ctx.deviceName,
      source_type: ctx.sourceType,
      client: "gemini-cli",
      provider: inferProviderFromModel(rawModel, "gemini"),
      account_id: ctx.geminiAccount || `gemini-cli@${ctx.deviceName}`,
      project,
      session_id: sessionId,
      request_id: msgId,
      message_id: msgId,
      raw_model: rawModel,
      input_tokens: uncachedInput + toolTokens,
      output_tokens: outputTokens,
      cache_read_tokens: cacheReadTokens,
      cache_create_5m_tokens: 0,
      cache_create_1h_tokens: 0,
      thinking_tokens: thoughtsTokens,
    });
  }
  return out;
}

export function parseMagpieLine(line, ctx) {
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
  if (agent === "claude" || agent === "codex") return null;

  const inputTokens = nonNegInt(obj.in);
  const outputTokens = nonNegInt(obj.out);
  const cacheReadTokens = nonNegInt(obj.cache_read);
  const cacheCreate5m = nonNegInt(obj.cache_write);
  const total = inputTokens + outputTokens + cacheReadTokens + cacheCreate5m;
  if (total === 0) return null;

  const rawModel = String(obj.model || "unknown").trim();
  const ts = parseTsMs(obj.t, ctx.fallbackTs);
  const routeProvider = String(obj.provider || "magpie").trim();
  const keyMaterial = `magpie|dev:${ctx.deviceId}|t:${obj.t || ts}|agent:${agent}|m:${rawModel}|in:${inputTokens}|out:${outputTokens}|cr:${cacheReadTokens}|cw:${cacheCreate5m}`;

  return {
    event_key: buildEventKey({ material: keyMaterial }),
    ts,
    device_id: ctx.deviceId,
    device_name: ctx.deviceName,
    source_type: ctx.sourceType,
    client: agent ? `magpie:${agent}` : "magpie",
    provider: inferProviderFromModel(rawModel, "other"),
    account_id: `magpie:${routeProvider}`,
    project: agent || "magpie",
    session_id: "",
    request_id: "",
    message_id: "",
    raw_model: rawModel,
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    cache_read_tokens: cacheReadTokens,
    cache_create_5m_tokens: cacheCreate5m,
    cache_create_1h_tokens: 0,
    thinking_tokens: 0,
  };
}

// === File walking, SQLite workspace metadata lookup, and incremental scanning ===

function walkFiles(dir, predicate, out = []) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const ent of entries) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) walkFiles(full, predicate, out);
    else if (ent.isFile() && predicate(ent.name, full)) out.push(full);
  }
  return out;
}

function readIncremental(filePath, prevOffset) {
  const st = fs.statSync(filePath);
  let off = Number(prevOffset || 0);
  const reset = st.size < off;
  if (reset) off = 0;
  if (st.size === off) return { lines: [], nextOffset: off, mtimeMs: st.mtimeMs, size: st.size, reset };
  const len = st.size - off;
  const buf = Buffer.allocUnsafe(len);
  const fd = fs.openSync(filePath, "r");
  try {
    fs.readSync(fd, buf, 0, len, off);
  } finally {
    fs.closeSync(fd);
  }
  const text = buf.toString("utf8");
  const lastNl = text.lastIndexOf("\n");
  if (lastNl === -1) return { lines: [], nextOffset: off, mtimeMs: st.mtimeMs, size: st.size, reset };
  const chunk = text.slice(0, lastNl + 1);
  return {
    lines: chunk.split("\n").filter(Boolean),
    nextOffset: off + Buffer.byteLength(chunk, "utf8"),
    mtimeMs: st.mtimeMs,
    size: st.size,
    reset,
  };
}

let sqliteModulePromise = null;
async function getSqliteModule() {
  if (!sqliteModulePromise) {
    sqliteModulePromise = import("node:sqlite").catch(() => null);
  }
  return sqliteModulePromise;
}

/**
 * Load ONLY `conversation_id` -> sanitized project name from Antigravity's `conversation_summaries.db`.
 * NEVER reads title, preview, or FTS text. Read-only, gracefully returns empty Map if unavailable.
 */
async function loadAntigravityProjectMap(rootDir) {
  const map = new Map();
  const dbPath = path.join(rootDir, "conversation_summaries.db");
  if (!fs.existsSync(dbPath)) return map;
  const sqlite = await getSqliteModule();
  if (!sqlite || !sqlite.DatabaseSync) return map;
  let db;
  try {
    db = new sqlite.DatabaseSync(dbPath, { open: true, readOnly: true });
    const rows = db.prepare("SELECT conversation_id, workspace_uris FROM conversation_summaries").all();
    for (const r of rows) {
      if (r.conversation_id) {
        map.set(String(r.conversation_id), normalizeWorkspaceUrisToProject(r.workspace_uris));
      }
    }
  } catch {
    // Ignore locked/corrupt/old schema
  } finally {
    try {
      if (db) db.close();
    } catch {}
  }
  return map;
}

function dedupInMemory(events) {
  const map = new Map();
  for (const ev of events) {
    const prev = map.get(ev.event_key);
    if (!prev || ev.output_tokens >= prev.output_tokens) {
      map.set(ev.event_key, ev);
    }
  }
  return [...map.values()];
}

export async function scanLocalUsage(cfg = {}, opts = {}) {
  const full = Boolean(opts.full);
  const providerFilter = normalizeProviderArg(opts.provider || "");
  const home = opts.home ? path.resolve(opts.home) : getHomeDir();
  const cursors = full ? {} : { ...(opts.cursors || {}) };
  const deviceId = cfg.deviceId || defaultDeviceId();
  const deviceName = cfg.deviceName || os.hostname();
  const sourceType = cfg.sourceType || `${os.platform()}_plugin`;

  const sources = discoverAllSources(cfg, { home, includeMagpie: opts.includeMagpie });
  const collected = [];
  const stats = {
    filesScanned: 0,
    bySource: {
      claude: { dirs: sources.claudeDirs.length, files: 0, events: 0 },
      codex: { dirs: sources.codexDirs.length, files: 0, events: 0 },
      antigravity: { dirs: sources.antigravityRoots.length, files: 0, events: 0 },
      gemini_cli: { dirs: sources.geminiCliTmpDirs.length, files: 0, events: 0 },
      magpie: { dirs: sources.magpieFiles.length, files: 0, events: 0 },
    },
  };

  const seenRealFiles = new Set();
  function markRealFile(fp) {
    let rp = fp;
    try {
      rp = fs.realpathSync(fp);
    } catch {}
    if (seenRealFiles.has(rp)) return null;
    seenRealFiles.add(rp);
    return rp;
  }

  // 1. Scan Claude Code directories
  if (!providerFilter || providerFilter === "claude") {
    for (const dir of sources.claudeDirs) {
      const projectsDir = path.join(dir, "projects");
      const dirAccount = detectClaudeDirAccount(dir, deviceName, cfg.accountOverride, home);
      const files = walkFiles(projectsDir, (name) => name.endsWith(".jsonl"));
      for (const f of files) {
        const realFile = markRealFile(f);
        if (!realFile) continue;
        let st;
        try {
          st = fs.statSync(realFile);
        } catch {
          continue;
        }
        const prev = cursors[realFile] || cursors[f];
        if (prev && prev.offset === st.size && Math.floor(st.mtimeMs) === prev.mtimeMs) continue;
        stats.filesScanned += 1;
        stats.bySource.claude.files += 1;
        const { lines, nextOffset, mtimeMs, size } = readIncremental(realFile, prev ? prev.offset : 0);
        const rel = path.relative(projectsDir, f);
        const projectDirName = rel.split(path.sep)[0] || "";
        const sessionId = path.basename(f, ".jsonl");
        for (const line of lines) {
          const ev = parseClaudeLine(line, {
            deviceId,
            deviceName,
            sourceType,
            dirAccount,
            projectDirName,
            sessionId,
            fallbackTs: Math.floor(mtimeMs),
          });
          if (ev) {
            collected.push(ev);
            stats.bySource.claude.events += 1;
          }
        }
        cursors[realFile] = { offset: nextOffset, mtimeMs: Math.floor(mtimeMs), size };
      }
    }
  }

  // 2. Scan OpenAI Codex directories
  if (!providerFilter || providerFilter === "openai") {
    for (const dir of sources.codexDirs) {
      const dirProfile = path.basename(dir).replace(/^\./, "");
      const subDirs = [path.join(dir, "sessions"), path.join(dir, "archived_sessions")].filter((d) =>
        fs.existsSync(d),
      );
      const files = subDirs.flatMap((sd) => walkFiles(sd, (name) => name.endsWith(".jsonl")));
      for (const f of files) {
        const realFile = markRealFile(f);
        if (!realFile) continue;
        let st;
        try {
          st = fs.statSync(realFile);
        } catch {
          continue;
        }
        const prev = cursors[realFile] || cursors[f];
        if (prev && prev.offset === st.size && Math.floor(st.mtimeMs) === prev.mtimeMs) continue;
        stats.filesScanned += 1;
        stats.bySource.codex.files += 1;
        const { lines, nextOffset, mtimeMs, size, reset } = readIncremental(realFile, prev ? prev.offset : 0);
        const state = createCodexState(!reset && prev && prev.state ? prev.state : {});
        const sessionId = path.basename(f, ".jsonl");
        for (const line of lines) {
          const ev = parseCodexLine(line, state, {
            deviceId,
            deviceName,
            sourceType: "codex_local",
            dirProfile,
            codexAccount: cfg.codexAccount || "",
            sessionId,
            fallbackTs: Math.floor(mtimeMs),
          });
          if (ev) {
            collected.push(ev);
            stats.bySource.codex.events += 1;
          }
        }
        cursors[realFile] = { offset: nextOffset, mtimeMs: Math.floor(mtimeMs), size, state };
      }
    }
  }

  // 3. Scan Antigravity / Gemini transcript.jsonl roots
  if (!providerFilter || providerFilter === "gemini") {
    for (const rootDir of sources.antigravityRoots) {
      const brainDir = path.join(rootDir, "brain");
      let convEntries;
      try {
        convEntries = fs.readdirSync(brainDir, { withFileTypes: true });
      } catch {
        continue;
      }

      // Check if any transcript in this root actually needs scanning before opening SQLite
      const pendingFiles = [];
      for (const ent of convEntries) {
        if (!ent.isDirectory()) continue;
        const tf = path.join(brainDir, ent.name, ".system_generated", "logs", "transcript.jsonl");
        if (!fs.existsSync(tf)) continue;
        const realFile = markRealFile(tf);
        if (!realFile) continue;
        let st;
        try {
          st = fs.statSync(realFile);
        } catch {
          continue;
        }
        const prev = cursors[realFile] || cursors[tf];
        if (prev && prev.offset === st.size && Math.floor(st.mtimeMs) === prev.mtimeMs) continue;
        pendingFiles.push({ file: realFile, convId: ent.name, prev });
      }
      if (pendingFiles.length === 0) continue;

      const projectMap = await loadAntigravityProjectMap(rootDir);
      for (const { file: tf, convId, prev } of pendingFiles) {
        stats.filesScanned += 1;
        stats.bySource.antigravity.files += 1;
        const { lines, nextOffset, mtimeMs, size, reset } = readIncremental(tf, prev ? prev.offset : 0);
        const state = createAntigravityState(!reset && prev && prev.state ? prev.state : {});
        const project = projectMap.get(convId) || "(workspace)";
        for (const line of lines) {
          const ev = parseAntigravityLine(line, state, {
            deviceId,
            deviceName,
            sourceType: "antigravity_local",
            geminiAccount: cfg.geminiAccount || "",
            conversationId: convId,
            project,
            fallbackTs: Math.floor(mtimeMs),
          });
          if (ev) {
            collected.push(ev);
            stats.bySource.antigravity.events += 1;
          }
        }
        cursors[tf] = { offset: nextOffset, mtimeMs: Math.floor(mtimeMs), size, state };
      }
    }

    // 4. Scan official @google/gemini-cli JSON sessions (`~/.gemini/tmp/<project>/chats/session-*.json`)
    for (const tmpDir of sources.geminiCliTmpDirs) {
      const files = walkFiles(tmpDir, (name, full) => {
        const norm = full.split(path.sep);
        return name.startsWith("session-") && name.endsWith(".json") && norm.includes("chats");
      });
      for (const f of files) {
        let st;
        try {
          st = fs.statSync(f);
        } catch {
          continue;
        }
        const prev = cursors[f];
        if (prev && prev.size === st.size && Math.floor(st.mtimeMs) === prev.mtimeMs) continue;
        stats.filesScanned += 1;
        stats.bySource.gemini_cli.files += 1;
        let text;
        try {
          text = fs.readFileSync(f, "utf8");
        } catch {
          continue;
        }
        const rel = path.relative(tmpDir, f);
        const projectDirName = rel.split(path.sep)[0] || "";
        const evs = parseGeminiCliFile(text, {
          deviceId,
          deviceName,
          sourceType: "gemini_cli_local",
          geminiAccount: cfg.geminiAccount || "",
          projectDirName,
          sessionId: path.basename(f, ".json"),
          fallbackTs: Math.floor(st.mtimeMs),
        });
        for (const ev of evs) {
          collected.push(ev);
          stats.bySource.gemini_cli.events += 1;
        }
        cursors[f] = { offset: st.size, mtimeMs: Math.floor(st.mtimeMs), size: st.size };
      }
    }
  }

  // 5. Optional Magpie local proxy log
  for (const mf of sources.magpieFiles) {
    let st;
    try {
      st = fs.statSync(mf);
    } catch {
      continue;
    }
    const prev = cursors[mf];
    if (prev && prev.offset === st.size && Math.floor(st.mtimeMs) === prev.mtimeMs) continue;
    stats.filesScanned += 1;
    stats.bySource.magpie.files += 1;
    const { lines, nextOffset, mtimeMs, size } = readIncremental(mf, prev ? prev.offset : 0);
    for (const line of lines) {
      const ev = parseMagpieLine(line, {
        deviceId,
        deviceName,
        sourceType: "magpie_local",
        fallbackTs: Math.floor(mtimeMs),
      });
      if (ev && (!providerFilter || ev.provider === providerFilter)) {
        collected.push(ev);
        stats.bySource.magpie.events += 1;
      }
    }
    cursors[mf] = { offset: nextOffset, mtimeMs: Math.floor(mtimeMs), size };
  }

  return {
    events: dedupInMemory(collected),
    cursors,
    sources,
    stats,
    deviceMeta: {
      device_id: deviceId,
      device_name: deviceName,
      source_type: sourceType,
      platform: `${os.platform()}-${os.arch()}`,
    },
  };
}

// === Offline spool & Hub HTTP client ===

function appendSpool(events) {
  if (!events.length) return;
  ensureConfigDir();
  const payload = events.map((e) => JSON.stringify(e)).join("\n") + "\n";
  fs.appendFileSync(getConfigPaths().spoolPath, payload, { mode: 0o600 });
}

function readSpool() {
  const { spoolPath } = getConfigPaths();
  if (!fs.existsSync(spoolPath)) return [];
  const lines = fs.readFileSync(spoolPath, "utf8").split("\n").filter(Boolean);
  const out = [];
  for (const l of lines) {
    try {
      out.push(JSON.parse(l));
    } catch {}
  }
  return out;
}

function clearSpool() {
  try {
    const { spoolPath } = getConfigPaths();
    if (fs.existsSync(spoolPath)) fs.unlinkSync(spoolPath);
  } catch {}
}

async function hubFetch(cfg, apiPath, opts = {}) {
  const urls = [cfg.hubUrl, cfg.fallbackHubUrl].filter(Boolean);
  let lastErr = new Error("No hubUrl configured");
  for (const base of urls) {
    const url = `${base.replace(/\/+$/, "")}${apiPath}`;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), opts.timeoutMs || 15000);
    try {
      const res = await fetch(url, {
        method: opts.method || "GET",
        headers: {
          Authorization: `Bearer ${cfg.token}`,
          "Content-Type": "application/json",
          ...(opts.headers || {}),
        },
        body: opts.body ? JSON.stringify(opts.body) : undefined,
        signal: ctrl.signal,
      });
      clearTimeout(timer);
      if (!res.ok) {
        const txt = await res.text().catch(() => "");
        const err = new Error(`HTTP ${res.status} from ${redactSecrets(base, 120)}: ${redactSecrets(txt, 160)}`);
        err.statusCode = res.status;
        if (res.status === 401 || res.status === 403) throw err;
        lastErr = err;
        continue;
      }
      return await res.json();
    } catch (err) {
      clearTimeout(timer);
      lastErr = err;
      if (err && (err.statusCode === 401 || err.statusCode === 403)) throw err;
    }
  }
  throw lastErr;
}

// === Callable-account quotas via native `orca account list --json` (strictly no secrets) ===

const QUOTA_SECRETISH = /(sk-[A-Za-z0-9_-]{8,}|eyJ[A-Za-z0-9_-]{10,}|bearer\s+\S|ghp_|gho_|github_pat_|ya29\.|AIza[0-9A-Za-z_-]{20,}|xox[abp]-|refresh_token|access_token)/i;
const PROVIDER_DISPLAY = {
  claude: "Claude",
  codex: "OpenAI Codex",
  antigravity: "Antigravity",
  gemini: "Gemini CLI",
  copilot: "GitHub Copilot",
  cursor: "Cursor",
  kimi: "Kimi",
  deepseek: "DeepSeek",
  minimax: "MiniMax",
  grok: "Grok",
  zcode: "ZCode",
  opencodeGo: "OpenCode Go",
  muse: "Muse",
};
const QUOTA_GROUP_LABEL = {
  antigravity: "本机 Antigravity / Gemini",
  gemini: "本机 Antigravity / Gemini",
  codex: "本机 OpenAI / Codex",
  claude: "本机 Claude",
};

function qStr(v, max = 120) {
  if (v == null || typeof v === "object") return "";
  const s = String(v).replace(/[\u0000-\u001f\u007f]/g, " ").trim();
  if (!s || QUOTA_SECRETISH.test(s)) return "";
  return s.slice(0, max);
}
function qSec(v) {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) {
    const t = Date.parse(String(v || ""));
    return Number.isFinite(t) ? Math.floor(t / 1000) : 0;
  }
  return Math.floor(n > 1e11 ? n / 1000 : n);
}
function qPct(v) {
  if (v == null || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? Math.round(Math.max(0, Math.min(100, n)) * 10) / 10 : null;
}
function qWindow(w) {
  if (!w || typeof w !== "object") return { pct: null, resets_at: 0, window_minutes: 0 };
  return {
    pct: qPct(w.usedPercent ?? w.used_percent ?? w.percent),
    resets_at: qSec(w.resetsAt ?? w.resets_at),
    window_minutes: Number(w.windowMinutes ?? w.window_minutes ?? 0) || 0,
  };
}
function qBuckets(arr) {
  if (!Array.isArray(arr)) return [];
  const out = [];
  for (const b of arr.slice(0, 16)) {
    if (!b || typeof b !== "object") continue;
    const label = qStr(b.label ?? b.name ?? b.title ?? b.displayName ?? b.id, 60);
    const pct = qPct(b.usedPercent ?? b.used_percent ?? b.percent ?? b.session?.usedPercent);
    if (!label && pct == null) continue;
    out.push({
      label: label || "额度",
      pct,
      resets_at: qSec(b.resetsAt ?? b.resets_at ?? b.session?.resetsAt),
      window_minutes: Number(b.windowMinutes ?? b.window_minutes ?? 0) || 0,
    });
  }
  return out;
}
function qCredits(reading) {
  const c = reading && reading.rateLimitResetCredits;
  const out = {};
  if (c && typeof c === "object" && Number.isFinite(Number(c.availableCount))) {
    out.available_count = Math.max(0, Math.floor(Number(c.availableCount)));
    if (Number.isFinite(Number(c.totalEarnedCount))) out.total_earned_count = Math.floor(Number(c.totalEarnedCount));
    const nx = qSec(c.nextExpiresAt);
    if (nx) out.next_expires_at = nx;
  }
  const pb = reading && reading.prepaidBalance;
  if (pb != null) {
    const amt = typeof pb === "object" ? Number(pb.amount ?? pb.total ?? pb.balance) : Number(pb);
    if (Number.isFinite(amt)) out.prepaid_balance = Math.round(amt * 100) / 100;
    if (typeof pb === "object" && qStr(pb.currency, 8)) out.currency = qStr(pb.currency, 8);
  }
  return Object.keys(out).length ? out : null;
}
function qKey(v) {
  return String(v || "").trim().replace(/[^A-Za-z0-9@._:+\-/]/g, "-").slice(0, 160);
}

/** Pick only non-secret identity fields from an Orca account entry. */
function qIdentity(entry) {
  if (!entry || typeof entry !== "object") return { id: "", email: "", label: "" };
  const email = qStr(entry.email ?? entry.emailAddress ?? entry.accountEmail ?? entry.userEmail, 160);
  const label = qStr(entry.displayName ?? entry.label ?? entry.name ?? entry.workspaceLabel, 120);
  const id = qStr(entry.accountId ?? entry.id ?? entry.providerAccountId, 120);
  return { id, email, label };
}

/**
 * Generic parser for `orca account list --json` (wrapped `{ok,result}` or bare).
 * Returns sanitized quota records ready for POST /api/v1/quotas/ingest.
 */
export function parseOrcaAccountList(json, ctx = {}) {
  const deviceId = ctx.deviceId || "local";
  const deviceName = ctx.deviceName || os.hostname();
  const nowMs = Date.now();
  const root = json && typeof json === "object" && json.result && typeof json.result === "object" ? json.result : json || {};
  const rl = root.rateLimits && typeof root.rateLimits === "object" ? root.rateLimits : {};
  const records = [];
  const seen = new Set();

  const directory = (prov) => {
    const map = new Map();
    const list = root[prov] && Array.isArray(root[prov].accounts) ? root[prov].accounts : [];
    for (const a of list) {
      const idn = qIdentity(a);
      if (idn.id) map.set(idn.id, idn);
    }
    return map;
  };

  function push(provider, reading, identity, extra = {}) {
    if (!reading || typeof reading !== "object") return;
    const ident = identity.email || identity.id || identity.label || `${provider}-active`;
    const quotaKey = qKey(`${deviceId}:${provider}:${ident}`);
    if (seen.has(quotaKey)) return;
    seen.add(quotaKey);
    let s = qWindow(reading.session);
    let w = qWindow(reading.weekly);
    let m = qWindow(reading.monthly);
    // Real Orca free/system-default readings may put a 30d (43200m) or 7d (10080m) window in `session`.
    if (s.pct != null && s.window_minutes >= 20000 && m.pct == null) {
      m = s;
      s = { pct: null, resets_at: 0, window_minutes: 0 };
    } else if (s.pct != null && s.window_minutes >= 8000 && w.pct == null) {
      w = s;
      s = { pct: null, resets_at: 0, window_minutes: 0 };
    }
    const buckets = qBuckets(reading.buckets);
    const hasWindow = s.pct != null || w.pct != null || m.pct != null || buckets.length > 0;
    const meta = reading.usageMetadata && typeof reading.usageMetadata === "object" ? reading.usageMetadata : {};
    let status = String(reading.status || "").toLowerCase();
    if ((extra.metered || meta.apiKeyBilling === true) && !(status === "ok" && hasWindow)) status = "metered";
    else if (status === "ok") status = "ok";
    else if (status === "fetching" || status === "idle") status = "pending";
    else status = "error";
    records.push({
      quota_key: quotaKey,
      provider,
      source: "local_orca",
      group_label: QUOTA_GROUP_LABEL[provider] || "其他可调用账号",
      account_id: identity.email || identity.id || ident,
      account_label: identity.email || identity.label || `${PROVIDER_DISPLAY[provider] || provider} · ${identity.id || "当前账号"}`,
      node_name: deviceName,
      device_id: deviceId,
      plan_type: qStr(reading.planType ?? extra.planType, 40),
      status,
      five_hour_pct: s.pct,
      five_hour_resets_at: s.resets_at,
      seven_day_pct: w.pct,
      seven_day_resets_at: w.resets_at,
      monthly_pct: m.pct,
      monthly_resets_at: m.resets_at,
      buckets,
      credits: qCredits(reading),
      cooldown_until: 0,
      cooldown_reason: "",
      error_message: status === "error" ? qStr(reading.error, 200) : "",
      aliases: (extra.aliases || []).map((a) => qStr(a, 160)).filter(Boolean),
      updated_at_ms: Number(reading.updatedAt) > 0 ? Math.floor(Number(reading.updatedAt)) : nowMs,
    });
  }

  // --- Antigravity / Gemini (multi-account + multi-bucket) ---
  const agDir = directory("antigravity");
  const agAccounts = Array.isArray(rl.antigravityAccounts) ? rl.antigravityAccounts : [];
  for (const a of agAccounts) {
    if (!a || typeof a !== "object") continue;
    const reading = a.rateLimits ?? a.usage ?? a.reading ?? a;
    const idn = qIdentity(a);
    const dirIdn = idn.id ? agDir.get(idn.id) : null;
    push("antigravity", reading, { ...idn, email: idn.email || dirIdn?.email || "" });
  }
  if (rl.antigravity && typeof rl.antigravity === "object") {
    const agRoot = root.antigravity && typeof root.antigravity === "object" ? root.antigravity : {};
    const usageAlias = ctx.geminiAccount || `antigravity@${deviceName}`;
    const cur = agRoot.currentAccount;
    const activeId = qStr(agRoot.activeAccountId ?? agRoot.selectedAccountId ?? (typeof cur === "object" ? cur?.accountId ?? cur?.id : cur), 120);
    const agRecords = records.filter((r) => r.provider === "antigravity");
    if (agRecords.length) {
      // The active reading duplicates one listed account: just tag that one with the local usage alias.
      const activeEmail = activeId ? agDir.get(activeId)?.email : "";
      const hit = agRecords.find((r) => r.account_id === activeEmail || r.account_id === activeId) || agRecords[0];
      hit.aliases = [...new Set([...hit.aliases, usageAlias])];
    } else if (rl.antigravity.status === "ok" || activeId) {
      const idn = (activeId && agDir.get(activeId)) || (typeof cur === "object" ? qIdentity(cur) : { id: activeId || "active", email: "", label: "" });
      push("antigravity", rl.antigravity, idn, { aliases: [usageAlias] });
    }
  }

  // --- OpenAI Codex (active + inactive + system default) ---
  const cx = root.codex && typeof root.codex === "object" ? root.codex : {};
  const cxDir = directory("codex");
  const sysDef = cx.systemDefault && typeof cx.systemDefault === "object" ? cx.systemDefault : {};
  const sysIdn = { id: "codex-system-default", email: qStr(sysDef.email, 160), label: qStr(sysDef.workspaceLabel, 120) };
  const cxIdentity = (accountId) => {
    if (!accountId || accountId === "codex-system-default") return sysIdn;
    return cxDir.get(accountId) || { id: qStr(accountId, 120), email: "", label: "" };
  };
  const sysMetered = /api.?key/i.test(String(sysDef.authKind || ""));
  if (rl.codex && typeof rl.codex === "object") {
    const activeId = cx.activeAccountId || (sysDef.hasAuth ? "codex-system-default" : "");
    if (activeId || rl.codex.status === "ok") {
      push("codex", rl.codex, cxIdentity(activeId), {
        metered: !cx.activeAccountId && sysMetered,
        aliases: [ctx.codexAccount || "codex:openai"],
      });
    }
  }
  for (const ia of Array.isArray(rl.inactiveCodexAccounts) ? rl.inactiveCodexAccounts : []) {
    if (!ia || typeof ia !== "object") continue;
    push("codex", ia.rateLimits ?? ia, cxIdentity(ia.accountId), {
      metered: ia.accountId === "codex-system-default" && sysMetered,
    });
  }

  // --- Claude on this machine (active + inactive) ---
  const clDir = directory("claude");
  const cl = root.claude && typeof root.claude === "object" ? root.claude : {};
  if (rl.claude && typeof rl.claude === "object" && (rl.claude.status === "ok" || cl.activeAccountId)) {
    const sysEmail = ctx.claudeEmail || "";
    push(
      "claude",
      rl.claude,
      cl.activeAccountId
        ? clDir.get(cl.activeAccountId) || { id: qStr(cl.activeAccountId, 120), email: "", label: "" }
        : { id: "claude-system-default", email: sysEmail, label: sysEmail ? "" : "Claude（本机默认账号）" },
    );
  }
  for (const ia of Array.isArray(rl.inactiveClaudeAccounts) ? rl.inactiveClaudeAccounts : []) {
    if (!ia || typeof ia !== "object") continue;
    push("claude", ia.rateLimits ?? ia, clDir.get(ia.accountId) || { id: qStr(ia.accountId, 120), email: "", label: "" });
  }

  // --- Every other provider Orca knows about (Copilot, Gemini CLI, Cursor, Kimi, DeepSeek, ...) ---
  for (const [key, reading] of Object.entries(rl)) {
    if (["claude", "codex", "antigravity"].includes(key)) continue;
    if (!reading || typeof reading !== "object" || Array.isArray(reading) || typeof reading.status !== "string") continue;
    const meta = reading.usageMetadata && typeof reading.usageMetadata === "object" ? reading.usageMetadata : {};
    const signedIn = reading.status === "ok" || (meta.apiKeyBilling === true && meta.failureKind !== "missing-credentials");
    if (!signedIn) continue;
    const provider = key === "gemini" ? "gemini" : key;
    const display = PROVIDER_DISPLAY[key] || key;
    const acct = meta.account && typeof meta.account === "object" ? qIdentity(meta.account) : { id: "", email: "", label: "" };
    const id = acct.email || acct.id || display;
    const label = acct.email || (acct.id ? `${display} · ${acct.id}` : display);
    push(provider, reading, { id, email: acct.email, label });
  }

  return records;
}

/** Local pay-as-you-go gateways (ccpool etc.): flagged as metered, never reads keys. */
export function detectGatewayAccounts(cfg = {}, ctx = {}) {
  const home = ctx.home || getHomeDir();
  const deviceId = ctx.deviceId || "local";
  const deviceName = ctx.deviceName || os.hostname();
  const out = [];
  const claudeGw = path.join(home, ".ccpool-claude");
  if (fs.existsSync(claudeGw)) {
    const acct = detectClaudeDirAccount(claudeGw, deviceName, "", home);
    out.push({ provider: "claude", dir: ".ccpool-claude", account: acct, label: acct.startsWith("gateway:") ? `Claude 网关 · ${acct.slice(8)}` : "Claude 网关（ccpool）" });
  }
  const codexGw = path.join(home, ".ccpool-codex");
  if (fs.existsSync(codexGw)) {
    let host = "";
    try {
      const toml = fs.readFileSync(path.join(codexGw, "config.toml"), "utf8");
      const m = /^\s*base_url\s*=\s*"([^"]+)"/m.exec(toml);
      if (m) host = new URL(m[1]).host;
    } catch {}
    out.push({ provider: "codex", dir: ".ccpool-codex", account: "codex:ccpool-codex", label: host ? `Codex 网关 · ${host}` : "Codex 网关（ccpool）" });
  }
  return out.map((g) => ({
    quota_key: qKey(`${deviceId}:gateway:${g.dir}`),
    provider: g.provider,
    source: "local_orca",
    group_label: QUOTA_GROUP_LABEL[g.provider] || "其他可调用账号",
    account_id: qStr(g.account, 160),
    account_label: qStr(g.label, 160),
    node_name: deviceName,
    device_id: deviceId,
    plan_type: "按量 / 网关",
    status: "metered",
    five_hour_pct: null,
    five_hour_resets_at: 0,
    seven_day_pct: null,
    seven_day_resets_at: 0,
    monthly_pct: null,
    monthly_resets_at: 0,
    buckets: [],
    credits: null,
    cooldown_until: 0,
    cooldown_reason: "",
    error_message: "",
    aliases: [],
    updated_at_ms: Date.now(),
  }));
}

function resolveOrcaCommand(cfg = {}) {
  const raw = String(process.env.ORCA_CLI_COMMAND || cfg.orcaCli || "").trim();
  if (raw) {
    // Allow "node /path/to/mock.mjs" style commands without invoking a shell.
    const parts = raw.match(/"[^"]*"|'[^']*'|\S+/g) || [];
    const clean = parts.map((p) => p.replace(/^["']|["']$/g, ""));
    return [{ cmd: clean[0], pre: clean.slice(1) }];
  }
  const home = getHomeDir();
  return [
    { cmd: "orca", pre: [] },
    { cmd: "orca-ide", pre: [] },
    { cmd: path.join(home, ".orca-data", "cli", "bin", "orca"), pre: [] },
    { cmd: "/usr/local/bin/orca", pre: [] },
    { cmd: "/opt/homebrew/bin/orca", pre: [] },
  ];
}

function runOrcaAccountList(cfg = {}, timeoutMs = 25000) {
  let lastErr = null;
  for (const c of resolveOrcaCommand(cfg)) {
    try {
      const out = execFileSync(c.cmd, [...c.pre, "account", "list", "--json"], {
        encoding: "utf8",
        timeout: timeoutMs,
        maxBuffer: 16 * 1024 * 1024,
        stdio: ["ignore", "pipe", "ignore"],
      });
      const json = JSON.parse(out);
      if (json && json.ok === false) throw new Error(qStr(json.error?.message || json.error, 160) || "orca returned ok=false");
      return json;
    } catch (err) {
      lastErr = err;
      if (err && err.code !== "ENOENT") break;
    }
  }
  const msg = lastErr && lastErr.code === "ENOENT" ? "orca CLI not found (set ORCA_CLI_COMMAND or `cusage config --orca-cli <path>`)" : String(lastErr?.message || lastErr || "orca failed").split("\n")[0];
  throw new Error(msg.slice(0, 200));
}

/** Collect sanitized quota records for every callable account on this machine. */
export function collectLocalQuotas(cfg = {}, opts = {}) {
  const ctx = {
    deviceId: cfg.deviceId || defaultDeviceId(),
    deviceName: cfg.deviceName || os.hostname(),
    codexAccount: cfg.codexAccount || "",
    geminiAccount: cfg.geminiAccount || "",
    home: opts.home,
    claudeEmail: "",
  };
  // Email only (oauthAccount.emailAddress) — never touches .credentials.json.
  const home = opts.home || getHomeDir();
  const claudeAcct = detectClaudeDirAccount(path.join(home, ".claude"), ctx.deviceName, "", home);
  if (claudeAcct.includes("@") && !claudeAcct.endsWith(`@${ctx.deviceName}`)) ctx.claudeEmail = claudeAcct;
  let records = [];
  let orcaError = "";
  try {
    records = parseOrcaAccountList(runOrcaAccountList(cfg, opts.timeoutMs), ctx);
  } catch (err) {
    orcaError = err.message || String(err);
  }
  const gateways = detectGatewayAccounts(cfg, ctx);
  return { records: [...records, ...gateways], orcaError, deviceMeta: { device_id: ctx.deviceId, device_name: ctx.deviceName } };
}

async function pushLocalQuotas(cfg, collected) {
  // When orca itself failed we only send gateways and must not wipe the cached Orca accounts.
  return hubFetch(cfg, "/api/v1/quotas/ingest", {
    method: "POST",
    body: {
      source: "local_orca",
      snapshot: !collected.orcaError,
      device: collected.deviceMeta,
      quotas: collected.records,
    },
  });
}

function quotaStatePath() {
  return path.join(getConfigPaths().configDir, "quota-state.json");
}

// === Formatting helpers ===

function fmtNum(n) {
  const v = Number(n || 0);
  if (v >= 1e9) return (v / 1e9).toFixed(2) + "B";
  if (v >= 1e6) return (v / 1e6).toFixed(2) + "M";
  if (v >= 1e3) return (v / 1e3).toFixed(1) + "K";
  return String(Math.round(v));
}

function fmtMoney(usd, useCny, rate) {
  const v = Number(usd || 0);
  if (useCny) return "¥" + (v * rate).toFixed(2);
  return "$" + (v >= 100 ? v.toFixed(2) : v.toFixed(3));
}

function padR(s, w) {
  const str = String(s ?? "");
  return str.length >= w ? str.slice(0, w) : str + " ".repeat(w - str.length);
}
function padL(s, w) {
  const str = String(s ?? "");
  return str.length >= w ? str.slice(0, w) : " ".repeat(w - str.length) + str;
}

function summarizeDryRun(events, stats) {
  const byProvider = {};
  const byClient = {};
  const models = {};
  for (const ev of events) {
    const p = ev.provider || "other";
    const c = ev.client || "unknown";
    const m = ev.raw_model || "unknown";
    const tot =
      (ev.input_tokens || 0) +
      (ev.output_tokens || 0) +
      (ev.cache_read_tokens || 0) +
      (ev.cache_create_5m_tokens || 0) +
      (ev.cache_create_1h_tokens || 0);
    if (!byProvider[p]) {
      byProvider[p] = { events: 0, input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0, thinking_tokens: 0, total_tokens: 0 };
    }
    byProvider[p].events += 1;
    byProvider[p].input_tokens += ev.input_tokens || 0;
    byProvider[p].output_tokens += ev.output_tokens || 0;
    byProvider[p].cache_read_tokens += ev.cache_read_tokens || 0;
    byProvider[p].cache_write_tokens += (ev.cache_create_5m_tokens || 0) + (ev.cache_create_1h_tokens || 0);
    byProvider[p].thinking_tokens += ev.thinking_tokens || 0;
    byProvider[p].total_tokens += tot;

    byClient[c] = (byClient[c] || 0) + 1;
    models[m] = (models[m] || 0) + 1;
  }
  return {
    totalEvents: events.length,
    filesScanned: stats.filesScanned,
    bySource: stats.bySource,
    byProvider,
    byClient,
    models,
  };
}

// === CLI Commands ===

async function cmdSyncEvents(args) {
  const full = args.includes("--full");
  const quiet = args.includes("--quiet");
  const dryRun = args.includes("--dry-run");
  const jsonMode = args.includes("--json");
  const includeMagpie = args.includes("--include-magpie");
  let provider = "";
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--provider") provider = args[++i] || "";
  }

  const cfg = loadConfig() || {};
  if (!dryRun && (!cfg.hubUrl || !cfg.token)) {
    if (!quiet) console.error("Not configured. Run `cusage config --url <hub-url> --token <token>` first.");
    process.exit(quiet ? 0 : 1);
  }

  if (dryRun) {
    const scan = await scanLocalUsage(cfg, {
      full: true,
      provider,
      includeMagpie: includeMagpie || cfg.includeMagpie,
    });
    const summary = summarizeDryRun(scan.events, scan.stats);
    if (jsonMode) {
      console.log(JSON.stringify(summary, null, 2));
      return;
    }
    console.log(
      `DRY_RUN: found ${summary.totalEvents} deduplicated event(s) across ${summary.filesScanned} file(s).`,
    );
    const hdr =
      padR("PROVIDER", 14) +
      padL("EVENTS", 8) +
      padL("IN", 9) +
      padL("OUT", 9) +
      padL("C.READ", 10) +
      padL("C.WRITE", 10) +
      padL("THINK", 9) +
      padL("TOTAL", 10);
    console.log(hdr);
    console.log("-".repeat(hdr.length));
    for (const [p, v] of Object.entries(summary.byProvider).sort((a, b) => b[1].total_tokens - a[1].total_tokens)) {
      console.log(
        padR(p, 14) +
          padL(v.events, 8) +
          padL(fmtNum(v.input_tokens), 9) +
          padL(fmtNum(v.output_tokens), 9) +
          padL(fmtNum(v.cache_read_tokens), 10) +
          padL(fmtNum(v.cache_write_tokens), 10) +
          padL(fmtNum(v.thinking_tokens), 9) +
          padL(fmtNum(v.total_tokens), 10),
      );
    }
    return;
  }

  if (!acquireLock()) {
    if (!quiet) console.error("Another sync is already running.");
    return;
  }
  try {
    const prevCursors = full ? {} : loadCursors();
    const spooled = readSpool();
    const scan = await scanLocalUsage(cfg, {
      full,
      provider,
      cursors: prevCursors,
      includeMagpie: includeMagpie || cfg.includeMagpie,
    });

    const deduped = dedupInMemory([...spooled, ...scan.events]);
    const totalSources =
      scan.stats.bySource.claude.dirs +
      scan.stats.bySource.codex.dirs +
      scan.stats.bySource.antigravity.dirs +
      scan.stats.bySource.gemini_cli.dirs +
      scan.stats.bySource.magpie.dirs;

    if (deduped.length === 0) {
      if (!quiet) {
        try {
          await hubFetch(cfg, "/api/v1/ingest", {
            method: "POST",
            body: { device: scan.deviceMeta, events: [] },
          });
          console.log(
            `SYNC_OK: 0 new events (scanned ${totalSources} source dir(s), ${scan.stats.filesScanned} changed file(s)).`,
          );
        } catch (err) {
          console.error(`SYNC_WARN: Hub unreachable (${err.message})`);
          process.exitCode = 1;
        }
      }
      saveCursors(scan.cursors);
      return;
    }

    let totalAccepted = 0;
    try {
      for (let i = 0; i < deduped.length; i += BATCH_SIZE) {
        const chunk = deduped.slice(i, i + BATCH_SIZE);
        const res = await hubFetch(cfg, "/api/v1/ingest", {
          method: "POST",
          body: { device: scan.deviceMeta, events: chunk },
        });
        totalAccepted += Number(res.accepted || 0);
      }
      clearSpool();
      saveCursors(scan.cursors);
      if (!quiet) {
        const breakdown = Object.entries(scan.stats.bySource)
          .filter(([, v]) => v.events > 0)
          .map(([k, v]) => `${k}=${v.events}`)
          .join(", ");
        console.log(
          `SYNC_OK: uploaded ${totalAccepted} deduplicated event(s) (${breakdown || "spooled"}) from ${scan.stats.filesScanned} file(s) as '${scan.deviceMeta.device_name}'.`,
        );
      }
    } catch (err) {
      saveCursors(scan.cursors);
      clearSpool();
      appendSpool(deduped);
      if (!quiet) {
        console.error(`SYNC_SPOOLED: Hub unreachable (${err.message}); saved ${deduped.length} event(s) for retry.`);
        process.exitCode = 1;
      }
    }
  } finally {
    releaseLock();
  }
}

function redactSecrets(input, max = 240) {
  if (input == null) return "";
  let s = String(input).replace(/[\u0000-\u001f\u007f]/g, " ");
  s = s.replace(/\b((?:https?|socks5h?|socks4a?|ftp|ssh|wss?):\/\/)[^\s/@:"'`]+:[^\s/@"'`]+@/gi, "$1<REDACTED>@");
  s = s.replace(/\b((?:Authorization\s*[:=]\s*(?:Bearer\s+|Basic\s+)?|(?:X-Refresh-Secret|X-Usage-Token)\s*[:=]\s*))[^\s"',;\}]+/gi, "$1<REDACTED>");
  s = s.replace(/\b(Bearer\s+)[^\s"',;\}]+/gi, "$1<REDACTED>");
  s = s.replace(/\b(?:sk-ant-[A-Za-z0-9_-]{8,}|sk-proj-[A-Za-z0-9_-]{8,}|sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16}|ya29\.[A-Za-z0-9._-]+|AIza[0-9A-Za-z_-]{20,}|xox[abp]-[A-Za-z0-9-]+|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})\b/g, "<REDACTED>");
  s = s.replace(/\b((?:access_token|refresh_token|oauth_token|api[_-]?key|refresh_secret|password|passwd|EGRESS_PROXY_URL)\s*[:=]\s*["']?)[^\s"',;\}]+/gi, "$1<REDACTED>");
  s = s.trim();
  return max > 0 ? s.slice(0, max) : s;
}

function safeEqual(a, b) {
  const sa = String(a || "");
  const sb = String(b || "");
  if (!sa || !sb) return false;
  const ha = crypto.createHash("sha256").update(sa, "utf8").digest();
  const hb = crypto.createHash("sha256").update(sb, "utf8").digest();
  return crypto.timingSafeEqual(ha, hb);
}

function saveQuotaStateAtomic(obj) {
  ensureConfigDir();
  const p = quotaStatePath();
  const tmp = `${p}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj) + "\n", { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, p);
}

async function maybeSyncQuotas(cfg, { quiet = false, minIntervalMs = 4 * 60 * 1000 } = {}) {
  let state = {};
  try {
    state = JSON.parse(fs.readFileSync(quotaStatePath(), "utf8"));
  } catch {}
  if (minIntervalMs > 0 && Number(state.lastSyncMs || 0) > Date.now() - minIntervalMs) return null;
  try {
    const collected = collectLocalQuotas(cfg);
    const res = await pushLocalQuotas(cfg, collected);
    saveQuotaStateAtomic({ lastSyncMs: Date.now(), accounts: collected.records.length });
    if (!quiet) {
      console.log(
        `QUOTAS_OK: synced ${collected.records.length} callable account(s)${collected.orcaError ? ` (orca: ${redactSecrets(collected.orcaError, 160)})` : ""}.`,
      );
    }
    return res;
  } catch (err) {
    if (!quiet) console.error(`QUOTAS_WARN: quota sync skipped (${redactSecrets(err?.message || err, 160)})`);
    return null;
  }
}

async function cmdSync(args) {
  await cmdSyncEvents(args);
  if (args.includes("--no-quotas") || args.includes("--dry-run")) return;
  const cfg = loadConfig() || {};
  if (!cfg.hubUrl || !cfg.token) return;
  // Token-event sync result (exit code) is never affected by the quota step.
  const prevExit = process.exitCode;
  await maybeSyncQuotas(cfg, { quiet: args.includes("--quiet") || args.includes("--json") });
  process.exitCode = prevExit;
}

function fmtQuotaPct(v) {
  return v == null ? "—" : `${Math.round(Number(v))}%`;
}

async function cmdQuotas(args) {
  const jsonMode = args.includes("--json");
  const doSync = args.includes("--sync");
  const cfg = loadConfig() || {};
  const collected = collectLocalQuotas(cfg);
  let pushed = null;
  if (doSync) {
    if (!cfg.hubUrl || !cfg.token) {
      console.error("Not configured. Run `cusage config --url <hub-url> --token <token>` first.");
      process.exit(1);
    }
    pushed = await pushLocalQuotas(cfg, collected);
    saveQuotaStateAtomic({ lastSyncMs: Date.now(), accounts: collected.records.length });
  }
  if (jsonMode) {
    console.log(
      JSON.stringify(
        { ok: true, device: collected.deviceMeta, orcaError: collected.orcaError || null, accounts: collected.records, pushed },
        null,
        2,
      ),
    );
    return;
  }
  if (collected.orcaError) console.error(`ORCA_WARN: ${collected.orcaError}`);
  const hdr = padR("GROUP", 26) + padR("ACCOUNT", 34) + padL("5H", 6) + padL("7D", 6) + padL("MONTH", 7) + "  STATUS";
  console.log(hdr);
  console.log("-".repeat(hdr.length + 6));
  for (const r of collected.records) {
    console.log(
      padR(r.group_label, 26) +
        padR(r.account_label, 34) +
        padL(fmtQuotaPct(r.five_hour_pct), 6) +
        padL(fmtQuotaPct(r.seven_day_pct), 6) +
        padL(fmtQuotaPct(r.monthly_pct), 7) +
        `  ${r.status}${r.plan_type ? ` (${r.plan_type})` : ""}`,
    );
    for (const b of r.buckets) console.log(`${" ".repeat(28)}· ${padR(b.label, 34)}${padL(fmtQuotaPct(b.pct), 6)}`);
  }
  if (!collected.records.length) console.log("(no callable accounts found)");
  if (pushed) console.log(`QUOTAS_SYNCED: accepted=${pushed.accepted} removed=${pushed.removed || 0}`);
}

/**
 * Loopback-only HTTP bridge so the Hub's "刷新额度" button can trigger a live
 * `orca account list --json` on this Mac (reached via an SSH reverse tunnel).
 */
export function createQuotaBridge({ cfg = loadConfig() || {}, secret = "", minIntervalMs = 15000, collect, push } = {}) {
  const doCollect = collect || (() => collectLocalQuotas(cfg));
  const doPush = push || ((c) => pushLocalQuotas(cfg, c));
  let inFlight = null;
  let last = null;
  async function refresh({ force = false } = {}) {
    if (inFlight) return { ...(await inFlight), coalesced: true };
    if (!force && minIntervalMs > 0 && last && Date.now() - last.at < minIntervalMs) return { ...last.result, debounced: true };
    inFlight = (async () => {
      const started = Date.now();
      try {
        const c = await doCollect();
        const r = await doPush(c);
        return {
          ok: true,
          accounts: c.records.length,
          accepted: Number(r?.accepted || 0),
          orcaError: c.orcaError ? redactSecrets(c.orcaError, 160) : null,
          refreshedAt: Date.now(),
          ms: Date.now() - started,
        };
      } catch (err) {
        return { ok: false, error: redactSecrets(err?.message || err, 200), refreshedAt: Date.now(), ms: Date.now() - started };
      }
    })();
    try {
      const result = await inFlight;
      if (result.ok) last = { at: Date.now(), result };
      return result;
    } finally {
      inFlight = null;
    }
  }
  const server = http.createServer(async (req, res) => {
    const send = (status, body) => {
      res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
      res.end(JSON.stringify(body));
    };
    const urlObj = new URL(req.url || "/", "http://localhost");
    const pathname = urlObj.pathname;
    const force = urlObj.searchParams.get("force") === "1";
    if (req.method === "GET" && pathname === "/healthz") return send(200, { ok: true, ttlMs: minIntervalMs });
    if (req.method !== "POST" || pathname !== "/refresh") return send(404, { ok: false, error: "not_found" });
    if (secret) {
      if (!safeEqual(req.headers["x-refresh-secret"], secret)) return send(401, { ok: false, error: "unauthorized" });
    }
    req.resume();
    const result = await refresh({ force });
    return send(result.ok ? 200 : 502, result);
  });
  return { server, refresh };
}

async function cmdQuotaBridge(args) {
  let port = 18791;
  let host = "127.0.0.1";
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--port") port = Number(args[++i]) || port;
    else if (args[i] === "--host") host = args[++i] || host;
  }
  if (!["127.0.0.1", "::1", "localhost"].includes(host)) {
    console.error("ERROR: quota-bridge only binds to loopback (127.0.0.1 / ::1). Use an SSH reverse tunnel to reach it.");
    process.exit(1);
  }
  const cfg = loadConfig() || {};
  if (!cfg.hubUrl || !cfg.token) {
    console.error("Not configured. Run `cusage config --url <hub-url> --token <token>` first.");
    process.exit(1);
  }
  const secret = String(process.env.QUOTA_REFRESH_SECRET || cfg.quotaRefreshSecret || "").trim();
  const ttlMs = Number(process.env.QUOTA_BRIDGE_TTL_MS ?? 15000);
  const { server } = createQuotaBridge({ cfg, secret, minIntervalMs: ttlMs });
  server.listen(port, host, () => {
    console.log(`QUOTA_BRIDGE: listening on http://${host}:${port}/refresh${secret ? " (X-Refresh-Secret required)" : ""}`);
  });
  await new Promise(() => {});
}

async function cmdProviders(args) {
  const cfg = loadConfig();
  if (!cfg || !cfg.hubUrl || !cfg.token) {
    console.error("Not configured. Run `cusage config --url <hub-url> --token <token>` first.");
    process.exit(1);
  }
  let range = "30d";
  let useCny = false;
  let jsonMode = false;
  let device = "";
  let project = "";
  let account = "";

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--range") range = args[++i] || "30d";
    else if (a === "--device") device = args[++i] || "";
    else if (a === "--project") project = args[++i] || "";
    else if (a === "--account") account = args[++i] || "";
    else if (a === "--cny") useCny = true;
    else if (a === "--json") jsonMode = true;
  }

  const p = new URLSearchParams({ range });
  if (device) p.set("device", device);
  if (project) p.set("project", project);
  if (account) p.set("account", account);

  const data = await hubFetch(cfg, `/api/v1/providers?${p.toString()}`);
  if (jsonMode) {
    console.log(JSON.stringify(data, null, 2));
    return;
  }

  const s = data.summary;
  const rate = data.usdToCny || 7.25;
  console.log(
    `=== UsageHub Providers [${range}] Cost: ${fmtMoney(s.cost_usd, useCny, rate)} | Tokens: ${fmtNum(s.total_tokens)} | Reqs: ${s.requests} | Providers: ${s.active_providers ?? (data.providers || []).length} ===`,
  );
  if (!data.providers || data.providers.length === 0) {
    console.log("(no usage events in this range)");
    return;
  }

  const hdr =
    padR("PROVIDER", 32) +
    padL("REQS", 7) +
    padL("IN", 8) +
    padL("OUT", 8) +
    padL("C.READ", 9) +
    padL("THINK", 8) +
    padL("TOTAL", 9) +
    padL("COST", 10) +
    padL("SHARE", 7) +
    padL("MODELS", 7);
  console.log(hdr);
  console.log("-".repeat(hdr.length));
  for (const r of data.providers) {
    console.log(
      padR(r.label || r.provider, 32) +
        padL(r.requests, 7) +
        padL(fmtNum(r.input_tokens), 8) +
        padL(fmtNum(r.output_tokens), 8) +
        padL(fmtNum(r.cache_read_tokens), 9) +
        padL(fmtNum(r.thinking_tokens), 8) +
        padL(fmtNum(r.total_tokens), 9) +
        padL(fmtMoney(r.cost_usd, useCny, rate), 10) +
        padL(`${r.cost_share_pct ?? 0}%`, 7) +
        padL(r.models_count ?? 0, 7),
    );
  }
}

async function cmdReport(defaultBy, args) {
  const cfg = loadConfig();
  if (!cfg || !cfg.hubUrl || !cfg.token) {
    console.error("Not configured. Run `cusage config --url <hub-url> --token <token>` first.");
    process.exit(1);
  }
  let range = "30d";
  let by = defaultBy;
  let useCny = false;
  let jsonMode = false;
  let account = "";
  let device = "";
  let project = "";
  let model = "";
  let provider = "";
  let client = "";

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--range") range = args[++i] || "30d";
    else if (a === "--by") by = args[++i] || defaultBy;
    else if (a === "--account") account = args[++i] || "";
    else if (a === "--device") device = args[++i] || "";
    else if (a === "--project") project = args[++i] || "";
    else if (a === "--model") model = args[++i] || "";
    else if (a === "--provider") provider = normalizeProviderArg(args[++i] || "");
    else if (a === "--client") client = args[++i] || "";
    else if (a === "--cny") useCny = true;
    else if (a === "--json") jsonMode = true;
  }

  const p = new URLSearchParams({ range, by });
  if (account) p.set("account", account);
  if (device) p.set("device", device);
  if (project) p.set("project", project);
  if (model) p.set("model", model);
  if (provider) p.set("provider", provider);
  if (client) p.set("client", client);

  const data = await hubFetch(cfg, `/api/v1/breakdown?${p.toString()}`);
  if (jsonMode) {
    console.log(JSON.stringify(data, null, 2));
    return;
  }

  const s = data.summary;
  const rate = data.usdToCny || 7.25;
  const provTag = provider ? ` | provider=${provider}` : "";
  console.log(
    `=== UsageHub [${range} | by=${by}${provTag}] Cost: ${fmtMoney(s.cost_usd, useCny, rate)} | Tokens: ${fmtNum(s.total_tokens)} | Reqs: ${s.requests} | CacheHit: ${s.cache_hit_rate_pct}% | ${s.active_accounts} Accts / ${s.active_devices} Devices ===`,
  );
  if (!data.rows || data.rows.length === 0) {
    console.log("(no usage events in this range)");
    return;
  }

  const showQuota = by === "account";
  const hdr =
    padR(by.toUpperCase(), 32) +
    padL("REQS", 7) +
    padL("IN", 8) +
    padL("OUT", 8) +
    padL("C.READ", 9) +
    padL("C.WRITE", 9) +
    padL("TOTAL", 9) +
    padL("COST", 10) +
    (showQuota ? "  QUOTA(5H/7D)" : "");
  console.log(hdr);
  console.log("-".repeat(hdr.length + (showQuota ? 4 : 0)));
  for (const r of data.rows) {
    let qStr = "";
    if (showQuota && r.quota) {
      const fh = r.quota.five_hour_pct != null ? `${Math.round(r.quota.five_hour_pct)}%` : "-";
      const sd = r.quota.seven_day_pct != null ? `${Math.round(r.quota.seven_day_pct)}%` : "-";
      qStr = `  ${fh}/${sd}`;
    }
    console.log(
      padR(r.label, 32) +
        padL(r.requests, 7) +
        padL(fmtNum(r.input_tokens), 8) +
        padL(fmtNum(r.output_tokens), 8) +
        padL(fmtNum(r.cache_read_tokens), 9) +
        padL(fmtNum(r.cache_write_tokens), 9) +
        padL(fmtNum(r.total_tokens), 9) +
        padL(fmtMoney(r.cost_usd, useCny, rate), 10) +
        qStr,
    );
  }
}

async function cmdConfig(args) {
  const existing = loadConfig() || {};
  const home = getHomeDir();
  const cfg = {
    hubUrl: existing.hubUrl || "",
    fallbackHubUrl: existing.fallbackHubUrl || "",
    token: existing.token || "",
    deviceId: existing.deviceId || defaultDeviceId(),
    deviceName: existing.deviceName || os.hostname(),
    sourceType: existing.sourceType || `${os.platform()}_plugin`,
    accountOverride: existing.accountOverride || "",
    codexAccount: existing.codexAccount || "",
    geminiAccount: existing.geminiAccount || "",
    scanDirs: existing.scanDirs || [path.join(home, ".claude"), path.join(home, ".ccpool-claude")],
    ...(existing.codexDirs ? { codexDirs: existing.codexDirs } : {}),
    ...(existing.geminiDirs ? { geminiDirs: existing.geminiDirs } : {}),
    includeMagpie: Boolean(existing.includeMagpie),
    ...(existing.orcaCli ? { orcaCli: existing.orcaCli } : {}),
    ...(existing.quotaRefreshSecret ? { quotaRefreshSecret: existing.quotaRefreshSecret } : {}),
  };

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--url") cfg.hubUrl = args[++i] || "";
    else if (a === "--fallback-url") cfg.fallbackHubUrl = args[++i] || "";
    else if (a === "--token") cfg.token = args[++i] || "";
    else if (a === "--device") cfg.deviceName = args[++i] || cfg.deviceName;
    else if (a === "--device-id") cfg.deviceId = args[++i] || cfg.deviceId;
    else if (a === "--account") cfg.accountOverride = args[++i] || "";
    else if (a === "--codex-account") cfg.codexAccount = args[++i] || "";
    else if (a === "--gemini-account") cfg.geminiAccount = args[++i] || "";
    else if (a === "--scan-dirs") cfg.scanDirs = (args[++i] || "").split(",").map((s) => s.trim()).filter(Boolean);
    else if (a === "--codex-dirs") cfg.codexDirs = (args[++i] || "").split(",").map((s) => s.trim()).filter(Boolean);
    else if (a === "--gemini-dirs") cfg.geminiDirs = (args[++i] || "").split(",").map((s) => s.trim()).filter(Boolean);
    else if (a === "--include-magpie") cfg.includeMagpie = true;
    else if (a === "--no-magpie") cfg.includeMagpie = false;
    else if (a === "--orca-cli") cfg.orcaCli = args[++i] || "";
    else if (a === "--quota-refresh-secret") cfg.quotaRefreshSecret = args[++i] || "";
  }

  if (!cfg.hubUrl || !cfg.token) {
    console.error("Usage: cusage config --url <hub-url> --token <token> [--device <name>] [--fallback-url <url>]");
    process.exit(1);
  }
  saveConfig(cfg);
  console.log(`CONFIG_SAVED: ${getConfigPaths().configPath} (device=${cfg.deviceName}, hub=${cfg.hubUrl})`);
}

export function buildLaunchAgentPlist({ nodeBin, scriptPath, intervalMinutes = 5, logDir }) {
  const intervalSec = Math.max(60, Math.round(Number(intervalMinutes || 5) * 60));
  const esc = (s) =>
    String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LAUNCH_AGENT_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${esc(nodeBin)}</string>
    <string>${esc(scriptPath)}</string>
    <string>sync</string>
    <string>--quiet</string>
  </array>
  <key>StartInterval</key>
  <integer>${intervalSec}</integer>
  <key>RunAtLoad</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${esc(path.join(logDir, "daemon.out.log"))}</string>
  <key>StandardErrorPath</key>
  <string>${esc(path.join(logDir, "daemon.err.log"))}</string>
</dict>
</plist>
`;
}

export function buildQuotaBridgePlist({ nodeBin, scriptPath, port = 18791, logDir }) {
  const esc = (v) => String(v).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${BRIDGE_AGENT_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${esc(nodeBin)}</string>
    <string>${esc(scriptPath)}</string>
    <string>quota-bridge</string>
    <string>--host</string>
    <string>127.0.0.1</string>
    <string>--port</string>
    <string>${Number(port) || 18791}</string>
  </array>
  <key>KeepAlive</key>
  <true/>
  <key>RunAtLoad</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${esc(path.join(logDir, "quota-bridge.out.log"))}</string>
  <key>StandardErrorPath</key>
  <string>${esc(path.join(logDir, "quota-bridge.err.log"))}</string>
</dict>
</plist>
`;
}

async function cmdDaemon(args) {
  const action = args[0] || "status";
  const printOnly = args.includes("--print-only");
  let intervalMinutes = 5;
  for (let i = 1; i < args.length; i++) {
    if (args[i] === "--interval") intervalMinutes = Math.max(1, Number(args[++i]) || 5);
  }

  const { configDir, launchAgentPath } = getConfigPaths();
  const scriptPath = path.resolve(fileURLToPath(import.meta.url));
  const nodeBin = process.execPath;

  if (action === "status") {
    if (os.platform() === "darwin") {
      const installed = fs.existsSync(launchAgentPath);
      console.log(`Daemon (macOS LaunchAgent): ${installed ? `INSTALLED (${launchAgentPath})` : "NOT INSTALLED"}`);
    } else {
      console.log(`Daemon: run \`*/${intervalMinutes} * * * * ${nodeBin} ${scriptPath} sync --quiet\` in crontab.`);
    }
    return;
  }

  if (action === "install") {
    if (os.platform() === "darwin") {
      const plist = buildLaunchAgentPlist({ nodeBin, scriptPath, intervalMinutes, logDir: configDir });
      if (printOnly) {
        process.stdout.write(plist);
        return;
      }
      fs.mkdirSync(path.dirname(launchAgentPath), { recursive: true });
      ensureConfigDir();
      fs.writeFileSync(launchAgentPath, plist, { mode: 0o644 });
      try {
        execFileSync("launchctl", ["unload", launchAgentPath], { stdio: "ignore" });
      } catch {}
      execFileSync("launchctl", ["load", launchAgentPath], { stdio: "inherit" });
      console.log(`DAEMON_INSTALLED: ${launchAgentPath} (every ${intervalMinutes}m)`);
      return;
    }
    const cronLine = `*/${intervalMinutes} * * * * ${nodeBin} "${scriptPath}" sync --quiet`;
    console.log(`Add to your crontab (\`crontab -e\`):\n${cronLine}`);
    return;
  }

  if (action === "install-bridge" || action === "uninstall-bridge") {
    let port = 18791;
    for (let i = 1; i < args.length; i++) if (args[i] === "--port") port = Number(args[++i]) || port;
    const bridgePath = path.join(path.dirname(launchAgentPath), `${BRIDGE_AGENT_LABEL}.plist`);
    if (os.platform() !== "darwin") {
      console.log(`Run under your service manager: ${nodeBin} "${scriptPath}" quota-bridge --host 127.0.0.1 --port ${port}`);
      return;
    }
    if (action === "uninstall-bridge") {
      if (fs.existsSync(bridgePath)) {
        try {
          execFileSync("launchctl", ["unload", bridgePath], { stdio: "ignore" });
        } catch {}
        fs.unlinkSync(bridgePath);
      }
      console.log(`BRIDGE_REMOVED: ${bridgePath}`);
      return;
    }
    const plist = buildQuotaBridgePlist({ nodeBin, scriptPath, port, logDir: configDir });
    if (printOnly) {
      process.stdout.write(plist);
      return;
    }
    fs.mkdirSync(path.dirname(bridgePath), { recursive: true });
    ensureConfigDir();
    fs.writeFileSync(bridgePath, plist, { mode: 0o644 });
    try {
      execFileSync("launchctl", ["unload", bridgePath], { stdio: "ignore" });
    } catch {}
    execFileSync("launchctl", ["load", bridgePath], { stdio: "inherit" });
    console.log(`BRIDGE_INSTALLED: ${bridgePath} (http://127.0.0.1:${port}/refresh)`);
    return;
  }

  if (action === "uninstall") {
    if (os.platform() === "darwin") {
      if (fs.existsSync(launchAgentPath)) {
        try {
          execFileSync("launchctl", ["unload", launchAgentPath], { stdio: "ignore" });
        } catch {}
        fs.unlinkSync(launchAgentPath);
        console.log(`DAEMON_REMOVED: ${launchAgentPath}`);
      } else {
        console.log("Daemon was not installed.");
      }
      return;
    }
    console.log("Remove the `usage-reporter.mjs sync --quiet` entry from `crontab -e`.");
    return;
  }

  console.error("Usage: cusage daemon <status|install|uninstall|install-bridge|uninstall-bridge> [--interval <minutes>] [--port <n>] [--print-only]");
  process.exit(1);
}

async function cmdStatus() {
  const cfg = loadConfig();
  const { configPath, launchAgentPath } = getConfigPaths();
  if (!cfg) {
    console.log("UsageHub client not configured yet.");
    return;
  }
  const sources = discoverAllSources(cfg);
  const spoolCount = readSpool().length;
  console.log(`Config:         ${configPath}`);
  console.log(`Device:         ${cfg.deviceName} (${cfg.deviceId})`);
  console.log(`Hub URL:        ${cfg.hubUrl}${cfg.fallbackHubUrl ? ` (fallback: ${cfg.fallbackHubUrl})` : ""}`);
  console.log(`Claude Dirs:    ${sources.claudeDirs.join(", ") || "(none)"}`);
  console.log(`Codex Dirs:     ${sources.codexDirs.join(", ") || "(none)"}`);
  console.log(`Antigravity:    ${sources.antigravityRoots.length} root(s)`);
  console.log(`Gemini CLI:     ${sources.geminiCliTmpDirs.join(", ") || "(none)"}`);
  console.log(`Magpie Proxy:   ${cfg.includeMagpie ? (sources.magpieFiles.join(", ") || "(enabled, file missing)") : "(disabled, opt-in via --include-magpie)"}`);
  console.log(`Spool Queue:    ${spoolCount} pending event(s)`);
  if (os.platform() === "darwin") {
    console.log(`Auto-Sync:      ${fs.existsSync(launchAgentPath) ? "LaunchAgent installed" : "Claude Hook only (run `cusage daemon install` for Codex/Gemini background sync)"}`);
  }
  try {
    const s = await hubFetch(cfg, "/api/v1/summary?range=30d");
    console.log(
      `Hub Status:     CONNECTED (30d total: $${Number(s.summary.cost_usd || 0).toFixed(2)}, ${fmtNum(s.summary.total_tokens)} tokens, ${s.summary.active_providers || 1} provider(s), ${s.summary.active_accounts} accounts / ${s.summary.active_devices} devices)`,
    );
  } catch (err) {
    console.log(`Hub Status:     UNREACHABLE (${redactSecrets(err?.message || err, 160)})`);
    process.exitCode = 1;
  }
}

function printHelp() {
  console.log(`Usage: cusage <command> [options]

Commands:
  sync [opts]                     Incremental scan of Claude + Codex + Gemini logs -> UsageHub
    --full                        Ignore saved cursors and rescan all history
    --dry-run [--json]            Scan locally without uploading or updating cursors
    --provider <all|claude|openai|gemini>
    --include-magpie              Also scan optional ~/.config/magpie/usage.jsonl (non-Claude/Codex agents)
    --quiet                       Suppress normal output (used by hooks/daemon)
    --no-quotas                   Skip the piggy-backed callable-account quota sync (throttled to 4 min)
  quotas [--sync] [--json]        Live quotas of every callable account via \`orca account list --json\`
                                  (Antigravity buckets, Codex, Copilot, gateways). --sync pushes to the Hub
  quota-bridge [--port 18791] [--host 127.0.0.1]
                                  Loopback-only POST /refresh endpoint for the Hub "刷新额度" button
                                  (QUOTA_REFRESH_SECRET -> X-Refresh-Secret header; 5s debounce)
  providers [opts]                Per-provider summary (Claude / OpenAI / Gemini / etc.)
  clients [opts]                  Per-client summary (claude-code / codex / antigravity / gemini-cli)
  summary [opts]                  Cross-device summary & breakdown (default: --by account)
  accounts [opts]                 Per-account usage + US fleet live 5H/7D quotas
  devices [opts]                  Per-device usage across Mac, US fleet, and other machines
  projects [opts]                 Per-project aggregated usage across all devices
  models [opts]                   Per-model normalized token & cost breakdown
  daily [opts]                    Daily usage timeline (Beijing UTC+8)
  daemon <status|install|uninstall> [--interval <min>]
                                  Manage background periodic sync for non-Claude tools (Codex/Gemini)
  daemon <install-bridge|uninstall-bridge> [--port 18791]
                                  macOS LaunchAgent that keeps \`cusage quota-bridge\` running
  status                          Check local config, discovered sources, spool & Hub connectivity
  config --url <u..> --token <t>  Save client config (~/.config/claude-usage-hub/config.json)
                                  [--orca-cli <path>] [--quota-refresh-secret <s>]

Report options:
  --range <today|7d|30d|month|90d|all>   Time window (default: 30d)
  --provider <all|claude|openai|gemini>  Filter by provider
  --client <name>                        Filter by client (claude-code|codex|antigravity|gemini-cli)
  --by <provider|client|account|device|project|model|day>
  --account <id> | --device <id> | --project <name> | --model <name>
  --cny                                  Display cost in CNY
  --json                                 Output raw JSON`);
}

function isMainEntry() {
  if (!process.argv[1]) return false;
  const selfPath = fileURLToPath(import.meta.url);
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(selfPath);
  } catch {
    return path.resolve(process.argv[1]) === path.resolve(selfPath);
  }
}

if (isMainEntry()) {
  const [cmd = "summary", ...rest] = process.argv.slice(2);
  try {
    if (cmd === "sync") await cmdSync(rest);
    else if (cmd === "providers") await cmdProviders(rest);
    else if (cmd === "clients") await cmdReport("client", rest);
    else if (cmd === "summary") await cmdReport("account", rest);
    else if (cmd === "accounts") await cmdReport("account", rest);
    else if (cmd === "devices") await cmdReport("device", rest);
    else if (cmd === "projects") await cmdReport("project", rest);
    else if (cmd === "models") await cmdReport("model", rest);
    else if (cmd === "daily") await cmdReport("day", rest);
    else if (cmd === "daemon") await cmdDaemon(rest);
    else if (cmd === "quotas") await cmdQuotas(rest);
    else if (cmd === "quota-bridge") await cmdQuotaBridge(rest);
    else if (cmd === "status") await cmdStatus();
    else if (cmd === "config") await cmdConfig(rest);
    else if (cmd === "-h" || cmd === "--help" || cmd === "help") printHelp();
    else {
      console.error(`Unknown command: ${cmd}`);
      printHelp();
      process.exit(1);
    }
  } catch (err) {
    console.error(`ERROR: ${redactSecrets(err?.message || err, 200)}`);
    process.exit(1);
  }
}
