#!/usr/bin/env node
// UsageHub cross-device multi-provider usage reporter & `cusage` CLI.
// Supports Claude Code, OpenAI Codex, Google Gemini CLI & Antigravity (plus optional Magpie).
// Pure Node.js ESM (zero external dependencies). Works on macOS, Linux, Windows.
// Privacy guarantee: NEVER reads or transmits prompt text, assistant text, code,
// file contents, API keys, cookies, or OAuth tokens. Only numeric token counts + sanitized metadata.

import { execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import dns from "node:dns";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import zlib from "node:zlib";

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
  const tmp = `${cursorsPath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(cursors, null, 2) + "\n", { mode: 0o600 });
  fs.renameSync(tmp, cursorsPath);
}

const LOCK_STALE_MS = 10 * 60 * 1000; // foreign-host / pid-less locks
const LOCK_HARD_MS = 60 * 60 * 1000; // even a "live" pid is presumed reused after this
let heldLockToken = "";
let lastLockError = "";

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err && err.code === "EPERM";
  }
}

function readLockInfo(p) {
  try {
    const st = fs.statSync(p);
    const [pidLine = "", token = "", host = ""] = fs.readFileSync(p, "utf8").split("\n");
    return { pid: Number(pidLine.trim()), token: token.trim(), host: host.trim(), mtimeMs: st.mtimeMs };
  } catch {
    return null;
  }
}

function isLockStale(info) {
  const staleMs = Number(process.env.USAGE_HUB_LOCK_STALE_MS || LOCK_STALE_MS);
  const age = Date.now() - info.mtimeMs;
  const sameHost = !info.host || info.host === os.hostname();
  if (sameHost && Number.isInteger(info.pid) && info.pid > 0) {
    // A dead owner (crash / SIGKILL / reboot) is reclaimed immediately; a live owner keeps the lock.
    if (!pidAlive(info.pid)) return true;
    return age > Math.max(staleMs, LOCK_HARD_MS);
  }
  return age > staleMs;
}

/**
 * Exclusive sync lock (O_EXCL create). Stale locks (dead pid, or too old) are taken over
 * via an atomic rename to a private name, then verified, so two contenders can never both
 * "win" the takeover and a fresh lock is never deleted by a slower contender.
 */
function acquireLock() {
  lastLockError = "";
  try {
    ensureConfigDir();
  } catch (err) {
    lastLockError = err?.code || String(err);
    return false;
  }
  const { lockPath } = getConfigPaths();
  const token = `${process.pid}-${crypto.randomBytes(6).toString("hex")}`;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const fd = fs.openSync(lockPath, "wx", 0o600);
      try {
        fs.writeSync(fd, `${process.pid}\n${token}\n${os.hostname()}\n`);
      } finally {
        fs.closeSync(fd);
      }
      heldLockToken = token;
      return true;
    } catch (err) {
      if (!err || err.code !== "EEXIST") {
        lastLockError = err?.code || String(err);
        return false;
      }
    }
    const info = readLockInfo(lockPath);
    if (!info) continue; // vanished between open and read: retry
    if (!isLockStale(info)) {
      lastLockError = "EBUSY";
      return false;
    }
    const grave = `${lockPath}.stale-${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
    try {
      fs.renameSync(lockPath, grave);
    } catch {
      continue; // someone else took it over first
    }
    const moved = readLockInfo(grave);
    if (moved && moved.token !== info.token) {
      // We raced and moved a *fresh* lock: put it back (link fails if a new lock appeared).
      try {
        fs.linkSync(grave, lockPath);
      } catch {}
      try {
        fs.unlinkSync(grave);
      } catch {}
      lastLockError = "EBUSY";
      return false;
    }
    try {
      fs.unlinkSync(grave);
    } catch {}
  }
  lastLockError = "EBUSY";
  return false;
}

function releaseLock() {
  if (!heldLockToken) return;
  const { lockPath } = getConfigPaths();
  const info = readLockInfo(lockPath);
  // Never delete a lock we no longer own (e.g. taken over after we were presumed dead).
  if (info && info.token === heldLockToken) {
    try {
      fs.unlinkSync(lockPath);
    } catch {}
  }
  heldLockToken = "";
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

const HEAD_FP_BYTES = 256;
const DEFAULT_MAX_READ_BYTES = 256 * 1024 * 1024;

function readRange(fd, start, len) {
  const buf = Buffer.allocUnsafe(len);
  let got = 0;
  while (got < len) {
    const n = fs.readSync(fd, buf, got, len - got, start + got);
    if (n <= 0) break;
    got += n;
  }
  return got === len ? buf : buf.subarray(0, got);
}

function headFingerprint(fd, len) {
  if (len <= 0) return "";
  const b = readRange(fd, 0, len);
  return crypto.createHash("sha256").update(b).digest("hex").slice(0, 16);
}

function splitLines(buf) {
  return buf.toString("utf8").split("\n").map((l) => (l.endsWith("\r") ? l.slice(0, -1) : l)).filter(Boolean);
}

/** Locate a rotated predecessor (same dir, same inode as the old cursor), e.g. usage.jsonl -> usage.jsonl.1 */
function findRotatedSibling(filePath, ino) {
  if (!ino) return null;
  const dir = path.dirname(filePath);
  const base = path.basename(filePath);
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch {
    return null;
  }
  for (const name of names) {
    if (name === base || !name.startsWith(base.replace(/\.jsonl?$/, ""))) continue;
    const full = path.join(dir, name);
    try {
      const st = fs.statSync(full);
      if (st.isFile() && st.ino === ino) return { file: full, size: st.size };
    } catch {}
  }
  return null;
}

/**
 * Byte-accurate incremental JSONL reader.
 * `prev` is a cursor `{offset, ino, headLen, head}` (or a legacy bare offset number).
 * Detects truncation (size < offset), replacement/rotation (inode change) and in-place
 * rewrites (head fingerprint change). On rotation the unread tail of the rotated file is
 * recovered so nothing is lost and nothing is re-sent.
 */
function readIncremental(filePath, prev) {
  const cur = typeof prev === "object" && prev ? prev : { offset: Number(prev || 0) };
  const maxRead = Math.max(1024, Number(process.env.USAGE_HUB_MAX_READ_BYTES || DEFAULT_MAX_READ_BYTES));
  const fd = fs.openSync(filePath, "r");
  try {
    const st = fs.fstatSync(fd);
    let off = Math.max(0, Number(cur.offset || 0)) || 0;
    let reset = false;
    let rotated = false;
    const preLines = [];
    if (off > 0 && cur.ino && st.ino && Number(cur.ino) !== st.ino) {
      reset = true;
      rotated = true;
      const sib = findRotatedSibling(filePath, Number(cur.ino));
      if (sib && sib.size > off) {
        try {
          const sfd = fs.openSync(sib.file, "r");
          try {
            preLines.push(...splitLines(readRange(sfd, off, Math.min(sib.size - off, maxRead))));
          } finally {
            fs.closeSync(sfd);
          }
        } catch {}
      }
    } else if (st.size < off) {
      reset = true;
    } else if (off > 0 && cur.head && Number(cur.headLen) > 0 && st.size >= Number(cur.headLen)) {
      if (headFingerprint(fd, Number(cur.headLen)) !== cur.head) reset = true;
    }
    if (reset) off = 0;

    let lines = preLines;
    let nextOffset = off;
    if (st.size > off) {
      const len = Math.min(st.size - off, maxRead);
      const buf = readRange(fd, off, len);
      const lastNl = buf.lastIndexOf(0x0a);
      if (lastNl !== -1) {
        lines = lines.concat(splitLines(buf.subarray(0, lastNl + 1)));
        nextOffset = off + lastNl + 1;
      } else if (len >= maxRead) {
        // A single "line" larger than the read cap can never be parsed: skip it instead of stalling forever.
        nextOffset = off + len;
      }
    }
    const headLen = Math.min(HEAD_FP_BYTES, nextOffset);
    return {
      lines,
      nextOffset,
      mtimeMs: st.mtimeMs,
      size: st.size,
      reset,
      rotated,
      ino: st.ino || 0,
      headLen,
      head: headLen > 0 ? headFingerprint(fd, headLen) : "",
    };
  } finally {
    fs.closeSync(fd);
  }
}

/** Cheap pre-check: true when the file is byte-for-byte where the cursor left it. */
function cursorUnchanged(prev, st) {
  if (!prev) return false;
  if (prev.offset !== st.size || Math.floor(st.mtimeMs) !== prev.mtimeMs) return false;
  if (prev.ino && st.ino && Number(prev.ino) !== st.ino) return false;
  return true;
}

function cursorRecord(r, extra = {}) {
  return { offset: r.nextOffset, mtimeMs: Math.floor(r.mtimeMs), size: r.size, ino: r.ino, headLen: r.headLen, head: r.head, ...extra };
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
        if (cursorUnchanged(prev, st)) continue;
        stats.filesScanned += 1;
        stats.bySource.claude.files += 1;
        let rd;
        try {
          rd = readIncremental(realFile, prev);
        } catch {
          continue;
        }
        const { lines, mtimeMs } = rd;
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
        cursors[realFile] = cursorRecord(rd);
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
        if (cursorUnchanged(prev, st)) continue;
        stats.filesScanned += 1;
        stats.bySource.codex.files += 1;
        let rd;
        try {
          rd = readIncremental(realFile, prev);
        } catch {
          continue;
        }
        const { lines, mtimeMs, reset } = rd;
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
        cursors[realFile] = cursorRecord(rd, { state });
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
        if (cursorUnchanged(prev, st)) continue;
        pendingFiles.push({ file: realFile, convId: ent.name, prev });
      }
      if (pendingFiles.length === 0) continue;

      const projectMap = await loadAntigravityProjectMap(rootDir);
      for (const { file: tf, convId, prev } of pendingFiles) {
        stats.filesScanned += 1;
        stats.bySource.antigravity.files += 1;
        let rd;
        try {
          rd = readIncremental(tf, prev);
        } catch {
          continue;
        }
        const { lines, mtimeMs, reset } = rd;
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
        cursors[tf] = cursorRecord(rd, { state });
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
    if (cursorUnchanged(prev, st)) continue;
    stats.filesScanned += 1;
    stats.bySource.magpie.files += 1;
    let rd;
    try {
      rd = readIncremental(mf, prev);
    } catch {
      continue;
    }
    const { lines, mtimeMs } = rd;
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
    cursors[mf] = cursorRecord(rd);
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

const DEFAULT_SPOOL_MAX_EVENTS = 200000;

function spoolMaxEvents() {
  const n = Number(process.env.USAGE_HUB_SPOOL_MAX_EVENTS || DEFAULT_SPOOL_MAX_EVENTS);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : DEFAULT_SPOOL_MAX_EVENTS;
}

function isSpoolEvent(e) {
  return Boolean(e && typeof e === "object" && !Array.isArray(e) && typeof e.event_key === "string" && e.event_key);
}

function appendSpool(events) {
  const valid = (events || []).filter(isSpoolEvent);
  if (!valid.length) return;
  ensureConfigDir();
  const payload = valid.map((e) => JSON.stringify(e)).join("\n") + "\n";
  fs.appendFileSync(getConfigPaths().spoolPath, payload, { mode: 0o600 });
}

function spoolStatsPath() {
  return path.join(getConfigPaths().configDir, "spool-stats.json");
}

function loadSpoolStats() {
  try {
    const s = JSON.parse(fs.readFileSync(spoolStatsPath(), "utf8"));
    return s && typeof s === "object" ? s : {};
  } catch {
    return {};
  }
}

/** Cumulative spool metrics (compactions, duplicates removed, evictions, flushes). Best effort. */
function recordSpoolStats(delta = {}, set = {}) {
  try {
    const s = loadSpoolStats();
    for (const [k, v] of Object.entries(delta)) s[k] = Number(s[k] || 0) + Number(v || 0);
    Object.assign(s, set);
    ensureConfigDir();
    const p = spoolStatsPath();
    const tmp = `${p}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(s) + "\n", { mode: 0o600 });
    fs.renameSync(tmp, p);
  } catch {}
}

/**
 * Idempotent compaction: one entry per event_key (the most complete copy, i.e. the highest
 * output_tokens, matching the Hub's own upsert rule), first-seen order preserved.
 */
export function compactSpoolEvents(events) {
  const valid = [];
  let invalid = 0;
  for (const e of events || []) {
    if (isSpoolEvent(e)) valid.push(e);
    else invalid += 1;
  }
  const map = new Map();
  for (const ev of valid) {
    const prev = map.get(ev.event_key);
    if (!prev || Number(ev.output_tokens || 0) >= Number(prev.output_tokens || 0)) map.set(ev.event_key, ev);
  }
  const out = [...map.values()];
  return { events: out, duplicatesRemoved: valid.length - out.length, invalid };
}

/** Evict the oldest events (by event ts, ties keep queue order) down to `max`. */
function evictOldest(events, max) {
  if (events.length <= max) return { events, dropped: 0 };
  const dropped = events.length - max;
  const order = events.map((e, i) => [Number(e.ts) || 0, i]).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const drop = new Set(order.slice(0, dropped).map(([, i]) => i));
  return { events: events.filter((_, i) => !drop.has(i)), dropped };
}

/**
 * Atomically replace the spool (tmp + rename) so a crash can never leave it half-written
 * or empty while cursors have already advanced. Compacts by event_key first, then (only
 * if still over the cap) evicts the oldest events. Returns
 * `{ kept, duplicatesRemoved, dropped, invalid }` and records cumulative metrics.
 */
function writeSpool(events, { invalid = 0 } = {}) {
  const { spoolPath } = getConfigPaths();
  const c = compactSpoolEvents(events);
  c.invalid += Number(invalid) || 0;
  const { events: kept, dropped } = evictOldest(c.events, spoolMaxEvents());
  if (!kept.length) {
    clearSpool();
  } else {
    ensureConfigDir();
    const tmp = `${spoolPath}.${process.pid}.tmp`;
    const fd = fs.openSync(tmp, "w", 0o600);
    try {
      // Chunked writes: a 50k+ event spool never needs one giant joined string.
      let buf = [];
      for (const e of kept) {
        buf.push(JSON.stringify(e));
        if (buf.length >= 2000) {
          fs.writeSync(fd, buf.join("\n") + "\n");
          buf = [];
        }
      }
      if (buf.length) fs.writeSync(fd, buf.join("\n") + "\n");
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, spoolPath);
  }
  const now = Date.now();
  if (c.duplicatesRemoved || dropped || c.invalid) {
    recordSpoolStats(
      { compactions: 1, duplicatesRemoved: c.duplicatesRemoved, dropped, invalidSkipped: c.invalid },
      { lastCompactAt: now, ...(dropped ? { lastDropAt: now } : {}) },
    );
  }
  return { kept: kept.length, duplicatesRemoved: c.duplicatesRemoved, dropped, invalid: c.invalid };
}

function readSpoolDetailed() {
  const { spoolPath } = getConfigPaths();
  let text;
  try {
    text = fs.readFileSync(spoolPath, "utf8");
  } catch {
    return { exists: false, events: [], invalid: 0, lines: 0, bytes: 0 };
  }
  const events = [];
  let invalid = 0;
  let lines = 0;
  for (const l of text.split("\n")) {
    if (!l.trim()) continue;
    lines += 1;
    try {
      const ev = JSON.parse(l);
      // Corrupt / foreign lines (e.g. `null`, a torn half-line) are skipped instead of crashing every future sync.
      if (isSpoolEvent(ev)) events.push(ev);
      else invalid += 1;
    } catch {
      invalid += 1;
    }
  }
  return { exists: true, events, invalid, lines, bytes: Buffer.byteLength(text, "utf8") };
}

function readSpool() {
  return readSpoolDetailed().events;
}

function clearSpool() {
  try {
    fs.unlinkSync(getConfigPaths().spoolPath);
  } catch {}
}

/** Drop cursors of files that no longer exist so cursors.json cannot grow without bound. */
function pruneCursors(cursors) {
  const out = {};
  for (const [k, v] of Object.entries(cursors || {})) {
    try {
      if (fs.existsSync(k)) out[k] = v;
    } catch {}
  }
  return out;
}

function hubTimeoutMs(opts = {}) {
  const n = Number(opts.timeoutMs || process.env.USAGE_HUB_HTTP_TIMEOUT_MS || 15000);
  return Number.isFinite(n) && n > 0 ? n : 15000;
}

const gzipAsync = promisify(zlib.gzip);
let gzipDisabledByFlag = false;
const gzipRejectedBases = new Set();
/** Process-wide wire statistics (exposed by `spool flush --json`). */
export const netStats = { requests: 0, rawBytes: 0, wireBytes: 0, gzipRequests: 0, gzipFallbacks: 0, gzipMs: 0 };

export function setGzipDisabled(v) {
  gzipDisabledByFlag = Boolean(v);
}

function gzipEnabled(cfg) {
  if (gzipDisabledByFlag) return false;
  if (String(process.env.USAGE_HUB_GZIP ?? "").trim() === "0") return false;
  if (cfg && cfg.gzip === false) return false;
  return true;
}

function gzipMinBytes() {
  const n = Number(process.env.USAGE_HUB_GZIP_MIN_BYTES ?? 32 * 1024);
  return Number.isFinite(n) && n >= 0 ? n : 32 * 1024;
}

async function hubFetch(cfg, apiPath, opts = {}) {
  const isWrite = ["/api/v1/ingest", "/api/v1/events/ingest", "/api/v1/quotas/ingest"].includes(apiPath.split("?")[0]);
  const bearer = !isWrite && cfg.readToken ? cfg.readToken : cfg.token;
  const urls = [cfg.hubUrl, cfg.fallbackHubUrl].filter((u) => typeof u === "string" && u.trim());
  let lastErr = new Error("No hubUrl configured");
  // Serialize once; transparently gzip large bodies (>= 32KB by default).
  const rawBody = opts.body ? Buffer.from(JSON.stringify(opts.body), "utf8") : null;
  let gzBody = null;
  if (rawBody && opts.gzip !== false && gzipEnabled(cfg) && rawBody.length >= gzipMinBytes()) {
    const t = Date.now();
    gzBody = await gzipAsync(rawBody, { level: 6 });
    netStats.gzipMs += Date.now() - t;
  }
  for (const base of urls) {
    if (cfg.readToken) {
      const dest = new URL(base);
      if (dest.protocol !== "https:" && !["127.0.0.1","[::1]","localhost"].includes(dest.hostname)) continue;
    }
    const url = `${base.trim().replace(/\/+$/, "")}${apiPath}`;
    let useGzip = Boolean(gzBody) && !gzipRejectedBases.has(base);
    for (let attempt = 0; ; attempt++) {
      const ctrl = new AbortController();
      const timeoutMs = hubTimeoutMs(opts);
      const timer = setTimeout(() => ctrl.abort(), timeoutMs);
      const payload = useGzip ? gzBody : rawBody;
      try {
        if (payload) {
          netStats.requests += 1;
          netStats.rawBytes += rawBody.length;
          netStats.wireBytes += payload.length;
          if (useGzip) netStats.gzipRequests += 1;
        }
        const res = await fetch(url, {
          method: opts.method || "GET",
          headers: {
            Authorization: `Bearer ${bearer}`,
            "Content-Type": "application/json",
            ...(useGzip ? { "Content-Encoding": "gzip" } : {}),
            ...(opts.headers || {}),
          },
          body: payload || undefined,
          signal: ctrl.signal,
        });
        if (useGzip && (res.status === 415 || res.status === 400)) {
          // Hub can't take gzip (415, or an older Hub failing to JSON.parse it with 400):
          // retry this request uncompressed right away and remember the Hub for the process.
          await res.text().catch(() => "");
          useGzip = false;
          gzipRejectedBases.add(base);
          netStats.gzipFallbacks += 1;
          attempt -= 1;
          continue;
        }
        if (res.status === 429 && attempt < (opts.rateLimitRetries ?? rateLimitRetries())) {
          // Rate limited: honour Retry-After (bounded) and retry the SAME Hub before failing over.
          await res.text().catch(() => "");
          clearTimeout(timer);
          await sleepMs(retryDelayMs(res.headers.get("retry-after"), attempt));
          continue;
        }
        if (!res.ok) {
          const txt = await res.text().catch(() => "");
          const err = new Error(`HTTP ${res.status} from ${redactSecrets(base, 120)}: ${redactSecrets(txt, 160)}`);
          err.statusCode = res.status;
          if (res.status === 401 || res.status === 403) throw err;
          lastErr = err;
          break;
        }
        // The timeout also covers the body: a Hub that sends headers then stalls must not hang the CLI.
        const data = await res.json();
        if (!data || typeof data !== "object") throw new Error(`Invalid JSON body from ${redactSecrets(base, 120)}`);
        return data;
      } catch (err) {
        if (err && (err.statusCode === 401 || err.statusCode === 403)) throw err;
        const causeCode = err?.cause?.code || err?.cause?.errors?.[0]?.code;
        lastErr =
          err && err.name === "AbortError"
            ? new Error(`Timeout after ${timeoutMs}ms from ${redactSecrets(base, 120)}`)
            : err && err.message === "fetch failed" && causeCode
              ? new Error(`${causeCode} from ${redactSecrets(base, 120)}`)
              : err;
        break;
      } finally {
        clearTimeout(timer);
      }
    }
  }
  throw lastErr;
}

function rateLimitRetries() {
  const n = Number(process.env.USAGE_HUB_429_RETRIES ?? 4);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 4;
}

/** Retry-After (seconds or HTTP date), else exponential 1s/2s/4s/8s; capped by USAGE_HUB_429_MAX_WAIT_MS. */
export function retryDelayMs(retryAfter, attempt = 0) {
  const cap = Math.max(0, Number(process.env.USAGE_HUB_429_MAX_WAIT_MS ?? 30000));
  let ms = 1000 * 2 ** attempt;
  const raw = String(retryAfter ?? "").trim();
  if (/^\d+(\.\d+)?$/.test(raw)) ms = Number(raw) * 1000;
  else if (raw) {
    const t = Date.parse(raw);
    if (Number.isFinite(t)) ms = Math.max(0, t - Date.now());
  }
  return Math.min(ms, cap);
}

function sleepMs(ms) {
  return new Promise((r) => setTimeout(r, ms));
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
      group_label: (Object.hasOwn(QUOTA_GROUP_LABEL, provider) && QUOTA_GROUP_LABEL[provider]) || "其他可调用账号",
      account_id: identity.email || identity.id || ident,
      account_label: identity.email || identity.label || `${(Object.hasOwn(PROVIDER_DISPLAY, provider) && PROVIDER_DISPLAY[provider]) || provider} · ${identity.id || "当前账号"}`,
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
    // Unknown provider keys come straight from Orca: keep them short, slug-safe and prototype-safe.
    const safeKey = String(key).replace(/[^A-Za-z0-9_.-]/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);
    if (!safeKey || safeKey === "__proto__" || safeKey === "constructor" || safeKey === "prototype") continue;
    const meta = reading.usageMetadata && typeof reading.usageMetadata === "object" ? reading.usageMetadata : {};
    const signedIn = reading.status === "ok" || (meta.apiKeyBilling === true && meta.failureKind !== "missing-credentials");
    if (!signedIn) continue;
    const provider = safeKey;
    const display = Object.hasOwn(PROVIDER_DISPLAY, safeKey) ? PROVIDER_DISPLAY[safeKey] : safeKey;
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

/**
 * Parse `orca account list --json` stdout. Tolerates banner / warning lines printed before
 * the JSON document (some CLI wrappers do this) and rejects empty or non-object output.
 */
export function parseOrcaJsonOutput(out) {
  const text = String(out ?? "").replace(/^\uFEFF/, "").trim();
  if (!text) throw new Error("orca returned empty output");
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    const start = text.search(/^[\[{]/m);
    const end = Math.max(text.lastIndexOf("}"), text.lastIndexOf("]"));
    if (start === -1 || end <= start) throw new Error("orca returned non-JSON output");
    try {
      json = JSON.parse(text.slice(start, end + 1));
    } catch {
      throw new Error("orca returned malformed JSON output");
    }
  }
  if (!json || typeof json !== "object") throw new Error("orca returned a non-object JSON document");
  return json;
}

const ORCA_MAX_BUFFER = 16 * 1024 * 1024;

function orcaTimeoutMs(timeoutMs) {
  const envTimeout = Number(process.env.USAGE_HUB_ORCA_TIMEOUT_MS || 0);
  return Number(timeoutMs) > 0 ? Number(timeoutMs) : envTimeout > 0 ? envTimeout : 25000;
}

function orcaResultFromOutput(out) {
  const json = parseOrcaJsonOutput(out);
  if (json && json.ok === false) {
    const e = new Error(qStr(json.error?.message || json.error, 160) || "orca returned ok=false");
    e.orcaOkFalse = true;
    throw e;
  }
  return json;
}

function orcaError(lastErr, timeoutMs) {
  if (lastErr && lastErr.orcaOkFalse) return lastErr;
  if (lastErr && (lastErr.code === "ETIMEDOUT" || lastErr.killedByTimeout || (lastErr.killed && !lastErr.code))) {
    return new Error(`orca account list timed out after ${timeoutMs}ms`);
  }
  if (lastErr && (lastErr.code === "ENOBUFS" || lastErr.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER")) {
    return new Error("orca account list output exceeded 16MB");
  }
  const msg =
    lastErr && lastErr.code === "ENOENT"
      ? "orca CLI not found (set ORCA_CLI_COMMAND or `cusage config --orca-cli <path>`)"
      : String(lastErr?.message || lastErr || "orca failed").split("\n")[0];
  return new Error(msg.slice(0, 200));
}

/** Synchronous variant (kept for API compatibility; prefer runOrcaAccountListAsync). */
function runOrcaAccountList(cfg = {}, timeoutMs) {
  timeoutMs = orcaTimeoutMs(timeoutMs);
  let lastErr = null;
  for (const c of resolveOrcaCommand(cfg)) {
    try {
      const out = execFileSync(c.cmd, [...c.pre, "account", "list", "--json"], {
        encoding: "utf8",
        timeout: timeoutMs,
        killSignal: "SIGKILL",
        maxBuffer: ORCA_MAX_BUFFER,
        stdio: ["ignore", "pipe", "ignore"],
        windowsHide: true,
      });
      return orcaResultFromOutput(out);
    } catch (err) {
      lastErr = err;
      if (err && err.code !== "ENOENT") break;
    }
  }
  throw orcaError(lastErr, timeoutMs);
}

/**
 * Run one orca candidate without blocking the event loop. Strict timeout (SIGKILL, so a
 * wedged orca cannot ignore it), bounded stdout, stderr discarded, and the child is always
 * reaped: on timeout / overflow we kill it and wait for its `close` before settling.
 */
function execOrcaOnce(cmd, args, timeoutMs) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(cmd, args, { stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
    } catch (err) {
      reject(err);
      return;
    }
    const chunks = [];
    let bytes = 0;
    let failure = null;
    const kill = (err) => {
      if (!failure) failure = err;
      try {
        child.kill("SIGKILL");
      } catch {}
    };
    const timer = setTimeout(() => {
      const e = new Error("timeout");
      e.killedByTimeout = true;
      kill(e);
    }, timeoutMs);
    child.stdout.on("data", (d) => {
      bytes += d.length;
      if (bytes > ORCA_MAX_BUFFER) {
        const e = new Error("maxBuffer");
        e.code = "ENOBUFS";
        kill(e);
        return;
      }
      chunks.push(d);
    });
    child.stdout.on("error", () => {});
    child.on("error", (err) => {
      if (!failure) failure = err;
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      if (failure) return reject(failure);
      const out = Buffer.concat(chunks).toString("utf8");
      if (code !== 0) {
        // Some orca builds print {"ok":false,...} and exit non-zero: keep their message.
        try {
          resolve(orcaResultFromOutput(out));
        } catch (err) {
          if (err.orcaOkFalse) return reject(err);
          const e = new Error(`Command failed: ${cmd} account list --json (exit ${code ?? signal})`);
          e.code = code;
          reject(e);
        }
        return;
      }
      try {
        resolve(orcaResultFromOutput(out));
      } catch (err) {
        reject(err);
      }
    });
  });
}

export async function runOrcaAccountListAsync(cfg = {}, timeoutMs) {
  timeoutMs = orcaTimeoutMs(timeoutMs);
  let lastErr = null;
  for (const c of resolveOrcaCommand(cfg)) {
    try {
      return await execOrcaOnce(c.cmd, [...c.pre, "account", "list", "--json"], timeoutMs);
    } catch (err) {
      lastErr = err;
      if (err && err.code !== "ENOENT") break;
    }
  }
  throw orcaError(lastErr, timeoutMs);
}

function quotaContext(cfg, opts) {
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
  return ctx;
}

function finishQuotaCollect(cfg, ctx, records, orcaErrorMsg) {
  const gateways = detectGatewayAccounts(cfg, ctx);
  return { records: [...records, ...gateways], orcaError: orcaErrorMsg, deviceMeta: { device_id: ctx.deviceId, device_name: ctx.deviceName } };
}

/** Synchronous collector (kept for API compatibility; blocks the event loop while orca runs). */
export function collectLocalQuotas(cfg = {}, opts = {}) {
  const ctx = quotaContext(cfg, opts);
  let records = [];
  let orcaErrorMsg = "";
  try {
    records = parseOrcaAccountList(runOrcaAccountList(cfg, opts.timeoutMs), ctx);
  } catch (err) {
    orcaErrorMsg = err.message || String(err);
  }
  return finishQuotaCollect(cfg, ctx, records, orcaErrorMsg);
}

/** Non-blocking collector used by `cusage quotas`, `sync` and `quota-bridge`. */
export async function collectLocalQuotasAsync(cfg = {}, opts = {}) {
  const ctx = quotaContext(cfg, opts);
  let records = [];
  let orcaErrorMsg = "";
  try {
    records = parseOrcaAccountList(await runOrcaAccountListAsync(cfg, opts.timeoutMs), ctx);
  } catch (err) {
    orcaErrorMsg = err.message || String(err);
  }
  return finishQuotaCollect(cfg, ctx, records, orcaErrorMsg);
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

function finiteNum(n) {
  const v = Number(n);
  return Number.isFinite(v) ? v : 0;
}

export function fmtNum(n) {
  const v = finiteNum(n);
  const a = Math.abs(v);
  const sign = v < 0 ? "-" : "";
  if (a >= 1e12) return sign + (a / 1e12).toFixed(2) + "T";
  if (a >= 1e9) return sign + (a / 1e9).toFixed(2) + "B";
  if (a >= 1e6) return sign + (a / 1e6).toFixed(2) + "M";
  if (a >= 1e3) return sign + (a / 1e3).toFixed(1) + "K";
  return String(Math.round(v));
}

function groupThousands(fixed) {
  const [int, frac] = fixed.split(".");
  const g = int.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return frac != null ? `${g}.${frac}` : g;
}

export function fmtMoney(usd, useCny, rate) {
  const v = finiteNum(usd);
  const sign = v < 0 ? "-" : "";
  const a = Math.abs(v);
  if (useCny) {
    const r = finiteNum(rate) > 0 ? finiteNum(rate) : 7.25;
    return sign + "¥" + groupThousands((a * r).toFixed(2));
  }
  return sign + "$" + groupThousands(a >= 100 ? a.toFixed(2) : a.toFixed(3));
}

/** Terminal display width: CJK / fullwidth / emoji = 2 columns, combining marks & ZWJ = 0. */
function charWidth(cp) {
  if (cp === 0x200d || (cp >= 0x300 && cp <= 0x36f) || (cp >= 0xfe00 && cp <= 0xfe0f) || (cp >= 0x20d0 && cp <= 0x20ff)) return 0;
  if (cp < 0x1100) return 1;
  if (
    cp <= 0x115f ||
    (cp >= 0x2e80 && cp <= 0x303e) ||
    (cp >= 0x3041 && cp <= 0x33ff) ||
    (cp >= 0x3400 && cp <= 0x4dbf) ||
    (cp >= 0x4e00 && cp <= 0x9fff) ||
    (cp >= 0xa000 && cp <= 0xa4cf) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe30 && cp <= 0xfe4f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1f6ff) ||
    (cp >= 0x1f900 && cp <= 0x1faff) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  ) {
    return 2;
  }
  return 1;
}

export function displayWidth(s) {
  let w = 0;
  for (const ch of String(s ?? "")) w += charWidth(ch.codePointAt(0));
  return w;
}

function cleanCell(s) {
  return String(s ?? "").replace(/[\u0000-\u001f\u007f]/g, " ");
}

/** Truncate to `w` display columns (never splitting a surrogate pair), adding "…" when cut. */
function truncateDisplay(str, w) {
  if (displayWidth(str) <= w) return str;
  let out = "";
  let used = 0;
  for (const ch of str) {
    const cw = charWidth(ch.codePointAt(0));
    if (used + cw > w - 1) break;
    out += ch;
    used += cw;
  }
  return out + "…";
}

export function padR(s, w) {
  const str = truncateDisplay(cleanCell(s), w);
  const dw = displayWidth(str);
  return dw >= w ? str : str + " ".repeat(w - dw);
}

/** Right-align. Numbers are never truncated (a cut "$1234567.8" would be a wrong value). */
export function padL(s, w) {
  const str = cleanCell(s);
  const dw = displayWidth(str);
  if (dw === w) return str;
  return dw > w ? " " + str : " ".repeat(w - dw) + str;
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
    if (!quiet) {
      if (lastLockError === "EBUSY") console.error("Another sync is already running.");
      else {
        console.error(`SYNC_LOCK_ERROR: cannot create sync lock in ${getConfigPaths().configDir} (${lastLockError}).`);
        process.exitCode = 1;
      }
    }
    return;
  }
  const onSignal = (sig) => {
    releaseLock();
    process.exit(sig === "SIGINT" ? 130 : 143);
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  let post = null;
  try {
    const prevCursors = full ? {} : loadCursors();
    const spooled = readSpool();
    const scan = await scanLocalUsage(cfg, {
      full,
      provider,
      cursors: prevCursors,
      includeMagpie: includeMagpie || cfg.includeMagpie,
    });
    const nextCursors = pruneCursors(scan.cursors);

    const deduped = dedupInMemory([...spooled, ...scan.events]);
    const spoolDupes = spooled.length + scan.events.length - deduped.length;
    if (spooled.length && spoolDupes > 0) {
      recordSpoolStats({ compactions: 1, duplicatesRemoved: spoolDupes }, { lastCompactAt: Date.now() });
    }
    const totalSources =
      scan.stats.bySource.claude.dirs +
      scan.stats.bySource.codex.dirs +
      scan.stats.bySource.antigravity.dirs +
      scan.stats.bySource.gemini_cli.dirs +
      scan.stats.bySource.magpie.dirs;

    post = { events: scan.events, deviceMeta: scan.deviceMeta, primaryOk: false, uploaded: 0, quiet };
    if (deduped.length === 0) {
      post.primaryOk = quiet;
      if (!quiet) {
        try {
          await hubFetch(cfg, "/api/v1/ingest", {
            method: "POST",
            body: { device: scan.deviceMeta, events: [] },
          });
          post.primaryOk = true;
          console.log(
            `SYNC_OK: 0 new events (scanned ${totalSources} source dir(s), ${scan.stats.filesScanned} changed file(s)).`,
          );
        } catch (err) {
          console.error(`SYNC_WARN: Hub unreachable (${redactSecrets(err?.message || err, 200)})`);
          process.exitCode = 1;
        }
      }
      saveCursors(nextCursors);
      return;
    }

    let totalAccepted = 0;
    let sent = 0;
    try {
      for (let i = 0; i < deduped.length; i += BATCH_SIZE) {
        const chunk = deduped.slice(i, i + BATCH_SIZE);
        const res = await hubFetch(cfg, "/api/v1/ingest", {
          method: "POST",
          body: { device: scan.deviceMeta, events: chunk },
        });
        totalAccepted += Number(res.accepted || 0);
        sent = i + chunk.length;
      }
      // Cursors first: a crash before clearSpool only re-sends already-ingested (idempotent) events.
      saveCursors(nextCursors);
      clearSpool();
      post.primaryOk = true;
      post.uploaded = totalAccepted || sent;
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
      // Spool (atomically) BEFORE advancing cursors so a crash can never lose events.
      const pending = deduped.slice(sent);
      let dropped = 0;
      try {
        dropped = writeSpool(pending).dropped;
      } catch (spoolErr) {
        // Cannot persist the spool: keep old cursors so the next run rescans these lines.
        if (!quiet) console.error(`SYNC_ERROR: cannot write spool (${redactSecrets(spoolErr?.message || spoolErr, 160)}); cursors not advanced.`);
        process.exitCode = 1;
        return;
      }
      saveCursors(nextCursors);
      if (!quiet) {
        const partial = sent ? ` (${sent} event(s) already uploaded)` : "";
        const capped = dropped ? ` Spool cap reached: dropped ${dropped} oldest event(s).` : "";
        console.error(
          `SYNC_SPOOLED: Hub unreachable (${redactSecrets(err?.message || err, 200)}); saved ${pending.length - dropped} event(s) for retry${partial}.${capped}`,
        );
        process.exitCode = 1;
      }
    }
  } finally {
    if (post) await afterPrimarySync(cfg, post);
    process.removeListener("SIGINT", onSignal);
    process.removeListener("SIGTERM", onSignal);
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
    const collected = await collectLocalQuotasAsync(cfg);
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

function deviceMetaFromCfg(cfg) {
  return {
    device_id: cfg.deviceId || defaultDeviceId(),
    device_name: cfg.deviceName || os.hostname(),
    source_type: cfg.sourceType || `${os.platform()}_plugin`,
    platform: `${os.platform()}-${os.arch()}`,
  };
}

function batchSize() {
  const n = Number(process.env.USAGE_HUB_BATCH_SIZE || BATCH_SIZE);
  return Number.isFinite(n) && n >= 1 ? Math.min(5000, Math.floor(n)) : BATCH_SIZE;
}

/** Upload in batches; stops at the first failing batch. Returns how far it got. */
async function uploadInBatches(cfg, deviceMeta, events) {
  const size = batchSize();
  let sent = 0;
  let accepted = 0;
  let batches = 0;
  try {
    for (let i = 0; i < events.length; i += size) {
      const chunk = events.slice(i, i + size);
      const res = await hubFetch(cfg, "/api/v1/ingest", { method: "POST", body: { device: deviceMeta, events: chunk } });
      accepted += Number(res.accepted || 0);
      sent = i + chunk.length;
      batches += 1;
    }
    return { sent, accepted, batches, error: null };
  } catch (err) {
    return { sent, accepted, batches, error: err };
  }
}

function lockStatus() {
  const { lockPath } = getConfigPaths();
  const info = readLockInfo(lockPath);
  if (!info) return { held: false };
  const sameHost = !info.host || info.host === os.hostname();
  return {
    held: true,
    pid: Number.isInteger(info.pid) ? info.pid : null,
    host: info.host || null,
    ageMs: Math.max(0, Math.round(Date.now() - info.mtimeMs)),
    ownerAlive: sameHost ? pidAlive(info.pid) : null,
    stale: isLockStale(info),
  };
}

function spoolStatus() {
  const { spoolPath } = getConfigPaths();
  const d = readSpoolDetailed();
  const unique = new Set(d.events.map((e) => e.event_key)).size;
  let oldest = 0;
  let newest = 0;
  for (const e of d.events) {
    const t = Number(e.ts) || 0;
    if (t && (!oldest || t < oldest)) oldest = t;
    if (t > newest) newest = t;
  }
  const max = spoolMaxEvents();
  return {
    path: spoolPath,
    exists: d.exists,
    bytes: d.bytes,
    lines: d.lines,
    events: d.events.length,
    uniqueKeys: unique,
    duplicates: d.events.length - unique,
    invalidLines: d.invalid,
    oldestTs: oldest || null,
    newestTs: newest || null,
    maxEvents: max,
    usagePct: Math.round((d.events.length / max) * 1000) / 10,
    stats: loadSpoolStats(),
    lock: lockStatus(),
  };
}

function maxRssMB() {
  try {
    return Math.round((process.resourceUsage().maxRSS / 1024) * 10) / 10;
  } catch {
    return null;
  }
}

async function cmdSpool(args) {
  const action = args[0] && !args[0].startsWith("--") ? args[0] : "status";
  const jsonMode = args.includes("--json");
  const out = (obj, text) => {
    if (jsonMode) console.log(JSON.stringify(obj, null, 2));
    else console.log(text);
  };

  if (action === "status") {
    const st = spoolStatus();
    const fmtTs = (t) => (t ? new Date(t).toISOString() : "-");
    out(
      { ok: true, ...st },
      [
        `Spool:          ${st.path}${st.exists ? "" : " (empty)"}`,
        `Pending:        ${st.events} event(s), ${st.uniqueKeys} unique, ${st.duplicates} duplicate(s), ${st.invalidLines} invalid line(s)`,
        `Size:           ${fmtNum(st.bytes)}B / cap ${st.maxEvents} events (${st.usagePct}%)`,
        `Range:          ${fmtTs(st.oldestTs)} .. ${fmtTs(st.newestTs)}`,
        `Lifetime:       compactions=${st.stats.compactions || 0} duplicatesRemoved=${st.stats.duplicatesRemoved || 0} dropped=${st.stats.dropped || 0} flushes=${st.stats.flushes || 0} flushedEvents=${st.stats.flushedEvents || 0}`,
        `Lock:           ${st.lock.held ? `held by pid ${st.lock.pid ?? "?"}${st.lock.stale ? " (stale, will be reclaimed)" : ""}` : "free"}`,
      ].join("\n"),
    );
    return;
  }

  if (action !== "compact" && action !== "flush") {
    console.error("Usage: cusage spool <status|compact|flush> [--json]");
    process.exit(1);
  }

  let cfg = null;
  if (action === "flush") {
    cfg = loadConfig() || {};
    if (!cfg.hubUrl || !cfg.token) {
      console.error("Not configured. Run `cusage config --url <hub-url> --token <token>` first.");
      process.exit(1);
    }
  }
  if (!acquireLock()) {
    const msg = lastLockError === "EBUSY" ? "Another sync is already running." : `cannot create sync lock (${lastLockError})`;
    if (jsonMode) console.log(JSON.stringify({ ok: false, error: msg }));
    else console.error(`SPOOL_BUSY: ${msg}`);
    process.exitCode = lastLockError === "EBUSY" ? 2 : 1;
    return;
  }
  try {
    const started = Date.now();
    const before = readSpoolDetailed();
    if (action === "compact") {
      const w = writeSpool(before.events, { invalid: before.invalid });
      const res = {
        ok: true,
        before: before.lines,
        after: w.kept,
        duplicatesRemoved: w.duplicatesRemoved,
        invalidRemoved: before.invalid,
        dropped: w.dropped,
        ms: Date.now() - started,
      };
      out(res, `SPOOL_COMPACTED: ${res.before} -> ${res.after} event(s) (duplicates=${res.duplicatesRemoved}, invalid=${res.invalidRemoved}, dropped=${res.dropped}) in ${res.ms}ms`);
      return;
    }

    // flush: upload only what is spooled (no log scan), keep whatever is not acknowledged.
    const c = compactSpoolEvents(before.events);
    const up = uploadInBatches(cfg, deviceMetaFromCfg(cfg), c.events);
    const r = await up;
    const remaining = c.events.slice(r.sent);
    const w = writeSpool(remaining, { invalid: before.invalid });
    recordSpoolStats({ flushes: 1, flushedEvents: r.sent }, { lastFlushAt: Date.now() });
    const res = {
      ok: !r.error,
      pending: c.events.length,
      duplicatesRemoved: c.duplicatesRemoved,
      invalidRemoved: before.invalid,
      sent: r.sent,
      accepted: r.accepted,
      batches: r.batches,
      remaining: w.kept,
      ms: Date.now() - started,
      eventsPerSec: r.sent ? Math.round((r.sent / Math.max(1, Date.now() - started)) * 1000) : 0,
      maxRssMB: maxRssMB(),
      network: { ...netStats, compressionRatio: netStats.wireBytes ? Math.round((netStats.rawBytes / netStats.wireBytes) * 100) / 100 : null },
      error: r.error ? redactSecrets(r.error.message || r.error, 200) : null,
    };
    if (r.error) process.exitCode = 1;
    if (jsonMode) console.log(JSON.stringify(res, null, 2));
    else if (r.error) console.error(`SPOOL_FLUSH_PARTIAL: sent ${res.sent}/${res.pending}, ${res.remaining} event(s) kept for retry (${res.error})`);
    else console.log(`SPOOL_FLUSHED: sent ${res.sent} event(s) in ${res.batches} batch(es), accepted=${res.accepted}, remaining=0 (${res.ms}ms, ${res.eventsPerSec} ev/s, maxRSS ${res.maxRssMB}MB)`);
  } finally {
    releaseLock();
  }
}

function fmtQuotaPct(v) {
  return v == null || v === "" || !Number.isFinite(Number(v)) ? "—" : `${Math.round(Number(v))}%`;
}

async function cmdQuotas(args) {
  const jsonMode = args.includes("--json");
  const doSync = args.includes("--sync");
  const cfg = loadConfig() || {};
  const collected = await collectLocalQuotasAsync(cfg);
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
    for (const b of Array.isArray(r.buckets) ? r.buckets : []) console.log(`${" ".repeat(28)}· ${padR(b.label, 34)}${padL(fmtQuotaPct(b.pct), 6)}`);
  }
  if (!collected.records.length) console.log("(no callable accounts found)");
  if (pushed) console.log(`QUOTAS_SYNCED: accepted=${pushed.accepted} removed=${pushed.removed || 0}`);
}

/**
 * Loopback-only HTTP bridge so the Hub's "刷新额度" button can trigger a live
 * `orca account list --json` on this Mac (reached via an SSH reverse tunnel).
 */
export function createQuotaBridge({ cfg = loadConfig() || {}, secret = "", minIntervalMs = 15000, collect, push } = {}) {
  // Default collector is fully async: the event loop (and /healthz) stays responsive while orca runs.
  const doCollect = collect || (() => collectLocalQuotasAsync(cfg));
  const doPush = push || ((c) => pushLocalQuotas(cfg, c));
  let inFlight = null;
  let inFlightSince = 0;
  let last = null;
  const stats = { requests: 0, orcaRuns: 0, coalesced: 0, debounced: 0, failures: 0, lastRefreshAt: 0, lastMs: 0 };
  /** Singleflight: every caller arriving while a refresh is running shares that one orca run. */
  async function refresh({ force = false } = {}) {
    stats.requests += 1;
    if (inFlight) {
      stats.coalesced += 1;
      return { ...(await inFlight), coalesced: true };
    }
    if (!force && minIntervalMs > 0 && last && Date.now() - last.at < minIntervalMs) {
      stats.debounced += 1;
      return { ...last.result, debounced: true };
    }
    stats.orcaRuns += 1;
    inFlightSince = Date.now();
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
      stats.lastRefreshAt = result.refreshedAt;
      stats.lastMs = result.ms;
      if (result.ok) last = { at: Date.now(), result };
      else stats.failures += 1;
      return result;
    } finally {
      inFlight = null;
      inFlightSince = 0;
    }
  }
  // Event-loop delay histogram: proves the bridge stays responsive while orca runs.
  let loop = null;
  try {
    loop = monitorEventLoopDelay({ resolution: 10 });
    loop.enable();
  } catch {}
  function health({ resetLoop = false } = {}) {
    const ms = (ns) => Math.round((Number(ns) / 1e6) * 10) / 10;
    const eventLoop = loop ? { maxMs: ms(loop.max), p99Ms: ms(loop.percentile(99)), meanMs: ms(loop.mean) } : null;
    if (resetLoop && loop) loop.reset();
    return {
      ok: true,
      ttlMs: minIntervalMs,
      inFlight: Boolean(inFlight),
      inFlightMs: inFlight ? Date.now() - inFlightSince : 0,
      stats: { ...stats },
      eventLoop,
    };
  }
  const server = http.createServer(async (req, res) => {
    req.on("error", () => {});
    res.on("error", () => {});
    const send = (status, body) => {
      if (res.headersSent || res.destroyed) return;
      res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
      res.end(JSON.stringify(body));
    };
    let urlObj;
    try {
      urlObj = new URL(req.url || "/", "http://localhost");
    } catch {
      return send(400, { ok: false, error: "bad_request" });
    }
    const pathname = urlObj.pathname;
    const force = urlObj.searchParams.get("force") === "1";
    if (req.method === "GET" && pathname === "/healthz") return send(200, health({ resetLoop: urlObj.searchParams.get("resetLoop") === "1" }));
    if (req.method !== "POST" || pathname !== "/refresh") return send(404, { ok: false, error: "not_found" });
    if (secret) {
      if (!safeEqual(req.headers["x-refresh-secret"], secret)) return send(401, { ok: false, error: "unauthorized" });
    }
    req.resume();
    const result = await refresh({ force });
    return send(result.ok ? 200 : 502, result);
  });
  server.on("close", () => loop?.disable());
  return { server, refresh, health, stats };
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
  const { server } = createQuotaBridge({ cfg, secret, minIntervalMs: Number.isFinite(ttlMs) && ttlMs >= 0 ? ttlMs : 15000 });
  await new Promise((resolve) => {
    let closing = false;
    const shutdown = (sig) => {
      if (closing) return;
      closing = true;
      console.log(`QUOTA_BRIDGE: ${sig} received, shutting down.`);
      // Stop accepting, let in-flight refreshes finish, but never hang longer than 5s.
      const hard = setTimeout(() => process.exit(0), 5000);
      hard.unref();
      server.close(() => {
        clearTimeout(hard);
        resolve();
      });
      server.closeIdleConnections?.();
    };
    process.once("SIGINT", () => shutdown("SIGINT"));
    process.once("SIGTERM", () => shutdown("SIGTERM"));
    server.once("error", (err) => {
      console.error(`QUOTA_BRIDGE_ERROR: cannot listen on ${host}:${port} (${redactSecrets(err?.code || err?.message || err, 120)})`);
      process.exitCode = 1;
      resolve();
    });
    server.listen(port, host, async () => {
      // Warm up fetch (undici is compiled lazily, ~100ms of sync work) before advertising
      // readiness, so the first real refresh never stalls the event loop / healthz.
      try {
        await fetch(`http://${host.includes(":") ? `[${host}]` : host}:${port}/healthz`, { signal: AbortSignal.timeout(2000) }).then((r) => r.text());
      } catch {}
      console.log(`QUOTA_BRIDGE: listening on http://${host}:${port}/refresh${secret ? " (X-Refresh-Secret required)" : ""}`);
    });
  });
}

async function cmdProviders(args) {
  const offline = args.includes("--offline");
  const cfg = loadConfig();
  if (!offline && (!cfg || !cfg.hubUrl || !cfg.token)) {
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

  const data = offline
    ? await offlineQuery("providers", buildHubFilters({ range, device, project, account }))
    : await hubFetch(cfg, `/api/v1/providers?${p.toString()}`);
  if (jsonMode) {
    console.log(JSON.stringify(data, null, 2));
    return;
  }

  const s = data.summary && typeof data.summary === "object" ? data.summary : {};
  const rate = finiteNum(data.usdToCny) > 0 ? finiteNum(data.usdToCny) : 7.25;
  const providers = Array.isArray(data.providers) ? data.providers.filter((r) => r && typeof r === "object") : [];
  console.log(
    `=== UsageHub Providers [${range}] Cost: ${fmtMoney(s.cost_usd, useCny, rate)} | Tokens: ${fmtNum(s.total_tokens)} | Reqs: ${finiteNum(s.requests)} | Providers: ${s.active_providers ?? providers.length} ===`,
  );
  if (providers.length === 0) {
    console.log("(no usage events in this range)");
    if (offline) console.log(offlineFooter(data));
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
  for (const r of providers) {
    console.log(
      padR(r.label || r.provider, 32) +
        padL(finiteNum(r.requests), 7) +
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
  if (offline) console.log(offlineFooter(data));
}

async function cmdReport(defaultBy, args) {
  const offline = args.includes("--offline");
  const cfg = loadConfig();
  if (!offline && (!cfg || !cfg.hubUrl || !cfg.token)) {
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

  const data = offline
    ? await offlineQuery("breakdown", buildHubFilters({ range, account, device, project, model, provider, client }), { by })
    : await hubFetch(cfg, `/api/v1/breakdown?${p.toString()}`);
  if (jsonMode) {
    console.log(JSON.stringify(data, null, 2));
    return;
  }

  const s = data.summary && typeof data.summary === "object" ? data.summary : {};
  const rate = finiteNum(data.usdToCny) > 0 ? finiteNum(data.usdToCny) : 7.25;
  const rows = Array.isArray(data.rows) ? data.rows.filter((r) => r && typeof r === "object") : [];
  const provTag = provider ? ` | provider=${provider}` : "";
  console.log(
    `=== UsageHub [${range} | by=${by}${provTag}] Cost: ${fmtMoney(s.cost_usd, useCny, rate)} | Tokens: ${fmtNum(s.total_tokens)} | Reqs: ${finiteNum(s.requests)} | CacheHit: ${finiteNum(s.cache_hit_rate_pct)}% | ${finiteNum(s.active_accounts)} Accts / ${finiteNum(s.active_devices)} Devices ===`,
  );
  if (rows.length === 0) {
    console.log("(no usage events in this range)");
    if (offline) console.log(offlineFooter(data));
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
  for (const r of rows) {
    let qStr = "";
    if (showQuota && r.quota) {
      const pct = (v) => (v != null && Number.isFinite(Number(v)) ? `${Math.round(Number(v))}%` : "-");
      const fh = pct(r.quota.five_hour_pct);
      const sd = pct(r.quota.seven_day_pct);
      qStr = `  ${fh}/${sd}`;
    }
    console.log(
      padR(r.label ?? "(unknown)", 32) +
        padL(finiteNum(r.requests), 7) +
        padL(fmtNum(r.input_tokens), 8) +
        padL(fmtNum(r.output_tokens), 8) +
        padL(fmtNum(r.cache_read_tokens), 9) +
        padL(fmtNum(r.cache_write_tokens), 9) +
        padL(fmtNum(r.total_tokens), 9) +
        padL(fmtMoney(r.cost_usd, useCny, rate), 10) +
        qStr,
    );
  }
  if (offline) console.log(offlineFooter(data));
}

// === Time windows (Beijing UTC+8, identical to the Hub's resolveTimeBounds) ===

const CST_OFFSET_MS = 8 * 3600 * 1000;
export function cstDay(ts) {
  return new Date(Number(ts) + CST_OFFSET_MS).toISOString().slice(0, 10);
}
function cstDayStart(day) {
  return Date.parse(`${day}T00:00:00+08:00`);
}
function addDays(day, n) {
  return cstDay(cstDayStart(day) + n * 86400000);
}

export function rangeBounds(range = "30d", now = Date.now()) {
  const r = String(range || "30d").toLowerCase();
  const today = cstDay(now);
  const start = cstDayStart(today);
  const end = now + 86400000;
  if (r === "today") return { fromTs: start, toTs: end };
  if (r === "7d") return { fromTs: start - 6 * 86400000, toTs: end };
  if (r === "30d") return { fromTs: start - 29 * 86400000, toTs: end };
  if (r === "90d") return { fromTs: start - 89 * 86400000, toTs: end };
  if (r === "month") return { fromTs: cstDayStart(`${today.slice(0, 7)}-01`), toTs: end };
  return { fromTs: 0, toTs: end };
}

const VALID_RANGES = new Set(["today", "7d", "30d", "month", "90d", "all"]);

function optValue(args, name, def = "") {
  const i = args.indexOf(name);
  return i !== -1 && args[i + 1] != null && !String(args[i + 1]).startsWith("--") ? args[i + 1] : def;
}

function requireHubConfig() {
  const cfg = loadConfig();
  if (!cfg || !cfg.hubUrl || !cfg.token) {
    console.error("Not configured. Run `cusage config --url <hub-url> --token <token>` first.");
    process.exit(1);
  }
  return cfg;
}

// === Aggregation shared by online and offline reports ===

function emptyAgg(key, label = key) {
  return { key, label, requests: 0, input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0, thinking_tokens: 0, total_tokens: 0, cost_usd: null };
}

function addEventToAgg(a, ev) {
  const cw = nonNegInt(ev.cache_create_5m_tokens) + nonNegInt(ev.cache_create_1h_tokens);
  a.requests += 1;
  a.input_tokens += nonNegInt(ev.input_tokens);
  a.output_tokens += nonNegInt(ev.output_tokens);
  a.cache_read_tokens += nonNegInt(ev.cache_read_tokens);
  a.cache_write_tokens += cw;
  a.thinking_tokens += nonNegInt(ev.thinking_tokens);
  a.total_tokens += nonNegInt(ev.input_tokens) + nonNegInt(ev.output_tokens) + nonNegInt(ev.cache_read_tokens) + cw;
  if (Number.isFinite(Number(ev.cost_usd)) && ev.cost_usd != null) a.cost_usd = Math.round(((a.cost_usd || 0) + Number(ev.cost_usd)) * 1e6) / 1e6;
}

function cacheHitPct(a) {
  const denom = a.input_tokens + a.cache_read_tokens + a.cache_write_tokens;
  return denom > 0 ? Math.round((a.cache_read_tokens / denom) * 1000) / 10 : 0;
}

const REPORT_DIMS = ["provider", "model", "project", "day"];

/** Build a report model from sanitized events (offline / bundle path). */
export function aggregateEvents(events, { range = "all", now = Date.now(), dims = REPORT_DIMS } = {}) {
  const { fromTs, toTs } = rangeBounds(range, now);
  const total = emptyAgg("total", "Total");
  const maps = Object.fromEntries(dims.map((d) => [d, new Map()]));
  let count = 0;
  for (const ev of events) {
    if (!ev || typeof ev !== "object") continue;
    const ts = Number(ev.ts) || 0;
    if (ts < fromTs || ts >= toTs) continue;
    if (String(ev.raw_model || "").includes("synthetic")) continue; // the Hub excludes <synthetic> by default
    count += 1;
    addEventToAgg(total, ev);
    const keys = {
      provider: ev.provider || "other",
      model: String(ev.canonical_model || ev.raw_model || "unknown").toLowerCase(),
      project: ev.project || "(unknown)",
      day: cstDay(ts),
      account: ev.account_id || "unknown",
      device: ev.device_name || ev.device_id || "unknown",
      client: ev.client || "unknown",
    };
    for (const d of dims) {
      const k = keys[d];
      if (!maps[d].has(k)) maps[d].set(k, emptyAgg(k));
      addEventToAgg(maps[d].get(k), ev);
    }
  }
  const order = (d) => (a, b) => (d === "day" ? (a.key < b.key ? 1 : -1) : (b.cost_usd || 0) - (a.cost_usd || 0) || b.total_tokens - a.total_tokens || (a.key < b.key ? -1 : 1));
  const breakdowns = {};
  for (const d of dims) breakdowns[d] = [...maps[d].values()].sort(order(d)).map((a) => ({ ...a, cache_hit_rate_pct: cacheHitPct(a) }));
  return { events: count, summary: { ...total, cache_hit_rate_pct: cacheHitPct(total) }, breakdowns };
}

function rowFromHub(r) {
  const cw = Number(r.cache_write_tokens ?? Number(r.cache_create_5m_tokens || 0) + Number(r.cache_create_1h_tokens || 0)) || 0;
  const a = {
    key: String(r.key ?? r.provider ?? r.label ?? ""),
    label: String(r.label ?? r.key ?? ""),
    requests: finiteNum(r.requests),
    input_tokens: finiteNum(r.input_tokens),
    output_tokens: finiteNum(r.output_tokens),
    cache_read_tokens: finiteNum(r.cache_read_tokens),
    cache_write_tokens: cw,
    thinking_tokens: finiteNum(r.thinking_tokens),
    total_tokens: finiteNum(r.total_tokens),
    cost_usd: r.cost_usd == null ? null : Math.round(finiteNum(r.cost_usd) * 1e6) / 1e6,
  };
  return { ...a, cache_hit_rate_pct: cacheHitPct(a) };
}

async function fetchHubReport(cfg, params, dims = REPORT_DIMS) {
  const results = await Promise.all(
    dims.map((by) => hubFetch(cfg, `/api/v1/breakdown?${new URLSearchParams({ ...params, by }).toString()}`)),
  );
  const s = results[0]?.summary && typeof results[0].summary === "object" ? results[0].summary : {};
  const summary = rowFromHub({ ...s, key: "total", label: "Total" });
  const breakdowns = {};
  dims.forEach((d, i) => {
    breakdowns[d] = (Array.isArray(results[i]?.rows) ? results[i].rows : []).filter((r) => r && typeof r === "object").map(rowFromHub);
  });
  return { usdToCny: finiteNum(results[0]?.usdToCny) || 7.25, summary, breakdowns };
}

// === cusage report ===

function csvSafe(v) {
  if (v == null) return "";
  let s = String(v);
  if (/^[=+\-@\t\r]/.test(s) && !/^-?\d+(\.\d+)?$/.test(s)) s = `'${s}`; // spreadsheet formula injection guard
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function mdCell(v) {
  return String(v ?? "").replace(/\|/g, "\\|").replace(/[\r\n]+/g, " ");
}

const REPORT_COLS = ["requests", "input_tokens", "output_tokens", "cache_read_tokens", "cache_write_tokens", "thinking_tokens", "total_tokens", "cost_usd", "cache_hit_rate_pct"];

export function renderReport(model, format = "md", { useCny = false, rate = 7.25 } = {}) {
  if (format === "json") return JSON.stringify(model, null, 2) + "\n";
  if (format === "csv") {
    const lines = [["dimension", "key", ...REPORT_COLS].join(",")];
    lines.push(["total", "total", ...REPORT_COLS.map((c) => model.summary[c])].map(csvSafe).join(","));
    for (const [dim, rows] of Object.entries(model.breakdowns)) {
      for (const r of rows) lines.push([dim, r.key, ...REPORT_COLS.map((c) => r[c])].map(csvSafe).join(","));
    }
    return lines.join("\n") + "\n";
  }
  const money = (v) => (v == null ? "n/a" : fmtMoney(v, useCny, rate));
  const out = [];
  out.push(`# UsageHub usage report — ${model.range}`);
  out.push("");
  out.push(`- Source: **${model.source}**${model.source === "local" ? " (local logs, no pricing: cost n/a)" : ""}`);
  out.push(`- Window: ${model.from} .. ${model.to} (UTC+8)`);
  out.push(`- Generated: ${new Date(model.generatedAt).toISOString()}`);
  out.push("");
  const s = model.summary;
  out.push("| Requests | Total tokens | Input | Output | Cache read | Cache write | Cache hit | Cost |");
  out.push("|---:|---:|---:|---:|---:|---:|---:|---:|");
  out.push(`| ${s.requests} | ${fmtNum(s.total_tokens)} | ${fmtNum(s.input_tokens)} | ${fmtNum(s.output_tokens)} | ${fmtNum(s.cache_read_tokens)} | ${fmtNum(s.cache_write_tokens)} | ${s.cache_hit_rate_pct}% | ${money(s.cost_usd)} |`);
  for (const [dim, rows] of Object.entries(model.breakdowns)) {
    out.push("");
    out.push(`## By ${dim}`);
    out.push("");
    if (!rows.length) {
      out.push("_(no usage in this window)_");
      continue;
    }
    out.push(`| ${dim} | Requests | Total tokens | Cache hit | Cost |`);
    out.push("|---|---:|---:|---:|---:|");
    for (const r of rows) out.push(`| ${mdCell(r.label || r.key)} | ${r.requests} | ${fmtNum(r.total_tokens)} | ${r.cache_hit_rate_pct}% | ${money(r.cost_usd)} |`);
  }
  return out.join("\n") + "\n";
}

async function cmdReportExport(args) {
  const range = optValue(args, "--range", "30d");
  const format = optValue(args, "--format", "md");
  const outFile = optValue(args, "--output", "");
  const local = args.includes("--local");
  const useCny = args.includes("--cny");
  if (!VALID_RANGES.has(range)) {
    console.error(`ERROR: --range must be one of ${[...VALID_RANGES].join("|")}`);
    process.exit(1);
  }
  if (!["md", "csv", "json"].includes(format)) {
    console.error("ERROR: --format must be md, csv or json");
    process.exit(1);
  }
  const now = Date.now();
  const { fromTs } = rangeBounds(range, now);
  const base = { generatedAt: now, range, from: fromTs ? cstDay(fromTs) : "beginning", to: cstDay(now) };
  let model;
  let rate = 7.25;
  if (local) {
    // Offline: scan this machine's logs directly. Sanitized numeric metadata only, no Hub, no token.
    const cfg = loadConfig() || {};
    const scan = await scanLocalUsage(cfg, { full: true, includeMagpie: cfg.includeMagpie });
    model = { ...base, source: "local", device: scan.deviceMeta.device_name, ...aggregateEvents(scan.events, { range, now }) };
  } else {
    const cfg = requireHubConfig();
    const hub = await fetchHubReport(cfg, { range });
    rate = hub.usdToCny;
    model = { ...base, source: "hub", summary: hub.summary, breakdowns: hub.breakdowns };
  }
  const text = renderReport(model, format, { useCny, rate });
  if (outFile) {
    const tmp = `${outFile}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, text, { mode: 0o600 });
    fs.renameSync(tmp, outFile);
    console.error(`REPORT_WRITTEN: ${outFile} (${format}, ${model.source}, ${Buffer.byteLength(text)} bytes)`);
  } else {
    process.stdout.write(text);
  }
}

// === cusage diff (period over period) ===

export function pctChange(cur, prev) {
  const c = finiteNum(cur);
  const p = finiteNum(prev);
  if (p === 0) return c === 0 ? 0 : null; // null = "new" (cannot divide by zero)
  return Math.round(((c - p) / Math.abs(p)) * 1000) / 10;
}

export function diffPeriods(cur, prev, { topModels = 10 } = {}) {
  const metric = (name, c, p, isPct = false) => ({
    metric: name,
    current: c,
    previous: p,
    delta: isPct ? Math.round((c - p) * 10) / 10 : Math.round((c - p) * 1e6) / 1e6,
    pct: isPct ? null : pctChange(c, p),
  });
  const cs = cur?.summary || {};
  const ps = prev?.summary || {};
  const summary = ["cost_usd", "total_tokens", "requests", "cache_hit_rate_pct"].map((k) =>
    metric(k, finiteNum(cs[k]), finiteNum(ps[k]), k === "cache_hit_rate_pct"),
  );
  const joinRows = (a = [], b = []) => {
    const m = new Map();
    for (const r of a) m.set(r.key, { key: r.key, label: r.label || r.key, cur: r, prev: null });
    for (const r of b) {
      const e = m.get(r.key) || { key: r.key, label: r.label || r.key, cur: null, prev: null };
      e.prev = r;
      m.set(r.key, e);
    }
    return [...m.values()].map((e) => {
      const cc = finiteNum(e.cur?.cost_usd);
      const pc = finiteNum(e.prev?.cost_usd);
      const ct = finiteNum(e.cur?.total_tokens);
      const pt = finiteNum(e.prev?.total_tokens);
      return {
        key: e.key,
        label: e.label,
        status: !e.prev ? "new" : !e.cur ? "gone" : "both",
        cost_usd: { current: cc, previous: pc, delta: Math.round((cc - pc) * 1e6) / 1e6, pct: pctChange(cc, pc) },
        total_tokens: { current: ct, previous: pt, delta: ct - pt, pct: pctChange(ct, pt) },
        requests: { current: finiteNum(e.cur?.requests), previous: finiteNum(e.prev?.requests), delta: finiteNum(e.cur?.requests) - finiteNum(e.prev?.requests) },
      };
    });
  };
  const byCostDelta = (a, b) => Math.abs(b.cost_usd.delta) - Math.abs(a.cost_usd.delta) || Math.abs(b.total_tokens.delta) - Math.abs(a.total_tokens.delta);
  const providers = joinRows(cur?.breakdowns?.provider, prev?.breakdowns?.provider).sort(byCostDelta);
  const models = joinRows(cur?.breakdowns?.model, prev?.breakdowns?.model)
    .sort((a, b) => b.cost_usd.current - a.cost_usd.current || b.total_tokens.current - a.total_tokens.current || byCostDelta(a, b))
    .slice(0, topModels);
  return { summary, providers, models };
}

export function diffWindows(range, now = Date.now()) {
  const n = range === "today" ? 1 : range === "7d" ? 7 : range === "30d" ? 30 : 0;
  if (!n) throw new Error("--range must be today, 7d or 30d");
  const today = cstDay(now);
  return {
    current: { from: addDays(today, -(n - 1)), to: today },
    previous: { from: addDays(today, -(2 * n - 1)), to: addDays(today, -n) },
  };
}

function fmtPct(p) {
  if (p == null) return "new";
  if (p === 0) return "0%";
  return `${p > 0 ? "+" : ""}${p}%`;
}

async function cmdDiff(args) {
  const range = optValue(args, "--range", "7d");
  const jsonMode = args.includes("--json");
  const useCny = args.includes("--cny");
  let win;
  try {
    win = diffWindows(range);
  } catch (err) {
    console.error(`ERROR: ${err.message}`);
    process.exit(1);
  }
  const cfg = requireHubConfig();
  const dims = ["provider", "model"];
  const [cur, prev] = await Promise.all([
    fetchHubReport(cfg, { range: "custom", from: win.current.from, to: win.current.to }, dims),
    fetchHubReport(cfg, { range: "custom", from: win.previous.from, to: win.previous.to }, dims),
  ]);
  const d = diffPeriods(cur, prev);
  const rate = cur.usdToCny;
  if (jsonMode) {
    console.log(JSON.stringify({ ok: true, range, windows: win, usdToCny: rate, ...d }, null, 2));
    return;
  }
  const money = (v) => fmtMoney(v, useCny, rate);
  const signed = (v, f) => (v > 0 ? `+${f(v)}` : v < 0 ? `-${f(-v)}` : f(0));
  console.log(`=== UsageHub diff [${range}] ${win.current.from}..${win.current.to} vs ${win.previous.from}..${win.previous.to} (UTC+8) ===`);
  console.log(padR("METRIC", 20) + padL("CURRENT", 14) + padL("PREVIOUS", 14) + padL("DELTA", 15) + padL("CHANGE", 9));
  for (const m of d.summary) {
    const f = m.metric === "cost_usd" ? money : m.metric === "cache_hit_rate_pct" ? (v) => `${v}%` : fmtNum;
    const delta = m.metric === "cache_hit_rate_pct" ? `${m.delta > 0 ? "+" : ""}${m.delta}pp` : signed(m.delta, f);
    console.log(padR(m.metric, 20) + padL(f(m.current), 14) + padL(f(m.previous), 14) + padL(delta, 15) + padL(m.metric === "cache_hit_rate_pct" ? "" : fmtPct(m.pct), 9));
  }
  for (const [title, rows] of [["PROVIDER", d.providers], ["TOP MODEL", d.models]]) {
    console.log("");
    console.log(padR(title, 30) + padL("COST", 12) + padL("Δ COST", 13) + padL("CHANGE", 9) + padL("TOKENS", 10) + padL("Δ TOKENS", 11));
    if (!rows.length) console.log("(no usage in either period)");
    for (const r of rows) {
      console.log(
        padR(`${r.label}${r.status === "new" ? " (new)" : r.status === "gone" ? " (gone)" : ""}`, 30) +
          padL(money(r.cost_usd.current), 12) +
          padL(signed(r.cost_usd.delta, money), 13) +
          padL(fmtPct(r.cost_usd.pct), 9) +
          padL(fmtNum(r.total_tokens.current), 10) +
          padL(signed(r.total_tokens.delta, fmtNum), 11),
      );
    }
  }
}

// === cusage watch (zero-dependency ANSI dashboard) ===

const ANSI = { reset: "\x1b[0m", bold: "\x1b[1m", dim: "\x1b[2m", red: "\x1b[31m", green: "\x1b[32m", yellow: "\x1b[33m", cyan: "\x1b[36m" };

export function asciiBar(pct, width = 20) {
  const p = Math.max(0, Math.min(100, finiteNum(pct)));
  const filled = Math.round((p / 100) * width);
  return "#".repeat(filled) + ".".repeat(width - filled);
}

/** Render one dashboard frame (pure function: easy to test, no I/O). */
export function renderWatchFrame(state, { color = false } = {}) {
  const c = (code, s) => (color ? `${ANSI[code]}${s}${ANSI.reset}` : s);
  const level = (pct) => (pct == null ? "dim" : pct >= 90 ? "red" : pct >= 70 ? "yellow" : "green");
  const money = (v) => fmtMoney(v, state.useCny, state.rate || 7.25);
  const lines = [];
  const provTag = state.provider ? ` · provider=${state.provider}` : "";
  lines.push(c("bold", `UsageHub watch — ${state.range}${provTag} · ${new Date(state.at).toISOString().replace("T", " ").slice(0, 19)}Z`) + c("dim", state.once ? "" : ` (every ${state.intervalSec}s, Ctrl-C to quit)`));
  if (state.hub && state.hub.ok) {
    const s = state.hub.summary;
    lines.push(
      `${c("bold", "Cost")} ${money(s.cost_usd)}   ${c("bold", "Tokens")} ${fmtNum(s.total_tokens)}   ${c("bold", "Reqs")} ${finiteNum(s.requests)}   ${c("bold", "Cache hit")} ${finiteNum(s.cache_hit_rate_pct)}%   ${c("bold", "Accts")} ${finiteNum(s.active_accounts)}   ${c("bold", "Devices")} ${finiteNum(s.active_devices)}`,
    );
    lines.push("");
    lines.push(c("cyan", "Providers (cost share)"));
    const rows = state.hub.providers;
    if (!rows.length) lines.push("  (no usage in this range)");
    const totalCost = rows.reduce((a, r) => a + finiteNum(r.cost_usd), 0);
    const totalTok = rows.reduce((a, r) => a + finiteNum(r.total_tokens), 0);
    for (const r of rows) {
      const share = totalCost > 0 ? (finiteNum(r.cost_usd) / totalCost) * 100 : totalTok > 0 ? (finiteNum(r.total_tokens) / totalTok) * 100 : 0;
      lines.push(`  ${padR(r.label || r.key, 18)} ${asciiBar(share, 24)} ${padL(`${share.toFixed(1)}%`, 6)} ${padL(money(r.cost_usd), 11)} ${padL(fmtNum(r.total_tokens), 8)}`);
    }
    lines.push("");
    lines.push(c("cyan", "Callable accounts (5H / 7D)"));
    const qs = state.hub.quotas;
    if (!qs.length) lines.push("  (no quota data)");
    for (const q of qs) {
      const fh = q.five_hour_pct == null ? null : finiteNum(q.five_hour_pct);
      const sd = q.seven_day_pct == null ? null : finiteNum(q.seven_day_pct);
      const cell = (v) => (v == null ? `${".".repeat(10)}    —` : `${c(level(v), asciiBar(v, 10))} ${padL(`${Math.round(v)}%`, 4)}`);
      lines.push(`  ${padR(q.account_label || q.account_id || "?", 30)} ${padR(q.provider || "", 10)} 5H ${cell(fh)}  7D ${cell(sd)}  ${q.status || q.state || ""}`);
    }
  } else {
    lines.push(c("red", `Hub: UNREACHABLE (${redactSecrets(state.hub?.error || "not configured", 120)})`));
  }
  lines.push("");
  const sp = state.spool;
  const spTxt = `Spool: ${sp.events} pending${sp.events ? ` (${sp.usagePct}% of cap)` : ""} · lock ${sp.lock.held ? `held by pid ${sp.lock.pid ?? "?"}` : "free"}`;
  lines.push(sp.events ? c("yellow", spTxt) : spTxt);
  if (state.hub && state.hub.ok) lines.push(c("dim", `Hub: OK (${state.hub.ms}ms)`));
  return lines.join("\n") + "\n";
}

async function collectWatchState(cfg, { range, provider }) {
  const started = Date.now();
  const hub = { ok: false };
  if (cfg && cfg.hubUrl && cfg.token) {
    try {
      const q = new URLSearchParams({ range, by: "provider" });
      if (provider) q.set("provider", provider);
      const [bd, qt] = await Promise.all([
        hubFetch(cfg, `/api/v1/breakdown?${q.toString()}`, { timeoutMs: 8000 }),
        hubFetch(cfg, "/api/v1/quotas", { timeoutMs: 8000 }).catch(() => ({})),
      ]);
      hub.ok = true;
      hub.summary = bd.summary && typeof bd.summary === "object" ? bd.summary : {};
      hub.providers = (Array.isArray(bd.rows) ? bd.rows : []).filter((r) => r && typeof r === "object");
      const accounts = Array.isArray(qt.accounts) ? qt.accounts : Array.isArray(qt.allQuotas) ? qt.allQuotas : [];
      hub.quotas = accounts
        .filter((a) => a && typeof a === "object")
        .filter((a) => !provider || normalizeProviderArg(a.provider) === provider || a.provider === provider);
      hub.rate = finiteNum(bd.usdToCny) || 7.25;
    } catch (err) {
      hub.error = err?.message || String(err);
    }
  } else {
    hub.error = "not configured";
  }
  hub.ms = Date.now() - started;
  return { hub, spool: spoolStatus() };
}

async function cmdWatch(args) {
  const range = optValue(args, "--range", "today");
  const provider = normalizeProviderArg(optValue(args, "--provider", ""));
  const intervalSec = Math.max(1, Number(optValue(args, "--interval", "15")) || 15);
  const once = args.includes("--once");
  const useCny = args.includes("--cny");
  const isTty = Boolean(process.stdout.isTTY) || process.env.USAGE_HUB_WATCH_FORCE_TTY === "1";
  const color = !args.includes("--no-color") && !process.env.NO_COLOR && (isTty || process.env.FORCE_COLOR === "1");
  if (!VALID_RANGES.has(range)) {
    console.error(`ERROR: --range must be one of ${[...VALID_RANGES].join("|")}`);
    process.exit(1);
  }
  const cfg = loadConfig() || {};
  const live = isTty && !once;
  let timer = null;
  let stopped = false;
  const cleanup = (code) => {
    if (stopped) return;
    stopped = true;
    if (timer) clearTimeout(timer);
    if (live) process.stdout.write("\x1b[?25h\n"); // always restore the cursor
    process.exit(code);
  };
  process.once("SIGINT", () => cleanup(0));
  process.once("SIGTERM", () => cleanup(0));
  if (live) process.stdout.write("\x1b[?25l");
  let frame = 0;
  const tick = async () => {
    const st = await collectWatchState(cfg, { range, provider });
    if (stopped) return st;
    const text = renderWatchFrame({ ...st, range, provider, useCny, rate: st.hub.rate, at: Date.now(), intervalSec, once }, { color });
    if (live) process.stdout.write(`\x1b[H\x1b[2J${text}`);
    else process.stdout.write(`${frame > 0 ? "---\n" : ""}${text}`);
    frame += 1;
    return st;
  };
  if (once) {
    const st = await tick();
    process.exitCode = st.hub.ok ? 0 : 1;
    return;
  }
  const loop = async () => {
    await tick();
    if (!stopped) timer = setTimeout(loop, intervalSec * 1000);
  };
  await loop();
  await new Promise(() => {}); // runs until SIGINT / SIGTERM
}

// === Verifiable, sanitized usage bundles (export-bundle / verify-bundle) ===

export const BUNDLE_FORMAT = "usagehub-usage-bundle";
export const BUNDLE_VERSION = 1;
const BUNDLE_EVENT_FIELDS = [
  "event_key", "ts", "device_id", "device_name", "source_type", "client", "provider", "account_id", "project",
  "session_id", "request_id", "message_id", "raw_model", "canonical_model",
  "input_tokens", "output_tokens", "cache_read_tokens", "cache_create_5m_tokens", "cache_create_1h_tokens",
  "thinking_tokens", "total_tokens", "cost_usd",
];
const BUNDLE_TOKEN_FIELDS = ["input_tokens", "output_tokens", "cache_read_tokens", "cache_create_5m_tokens", "cache_create_1h_tokens", "thinking_tokens", "total_tokens"];
const BUNDLE_MAX_STRING = 300;
/** Exit codes: each tamper class maps to one precise, stable code. */
export const BUNDLE_ERRORS = {
  E_READ: 2,
  E_FORMAT: 10,
  E_VERSION: 11,
  E_MANIFEST: 12,
  E_MISSING_FILE: 13,
  E_HASH: 14,
  E_RECORDS: 15,
  E_SCHEMA: 16,
  E_DUP_KEY: 17,
  E_SUM: 18,
  E_SECRET: 19,
  E_CONTENT: 20,
};
const BUNDLE_SECRET_RE = /(sk-ant-[A-Za-z0-9_-]{8,}|sk-proj-[A-Za-z0-9_-]{8,}|\bsk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16}|ya29\.[A-Za-z0-9._-]{10,}|AIza[0-9A-Za-z_-]{20,}|xox[abp]-[A-Za-z0-9-]{10,}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}|-----BEGIN [A-Z ]*PRIVATE KEY-----|\bBearer\s+[A-Za-z0-9._~+/-]{12,}|\b(?:access_token|refresh_token|api[_-]?key|password|passwd|oauthToken)\b\s*["']?\s*[:=])/i;

function sha256Hex(data) {
  return crypto.createHash("sha256").update(data).digest("hex");
}

/** Deterministic JSON (sorted keys) so the manifest hash is reproducible. */
export function stableStringify(v) {
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(",")}]`;
  if (v && typeof v === "object") return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stableStringify(v[k])}`).join(",")}}`;
  return JSON.stringify(v ?? null);
}

/** Whitelist-only projection of a usage event (anything else, e.g. text fields, is dropped). */
export function sanitizeBundleEvent(ev) {
  const out = {};
  for (const f of BUNDLE_EVENT_FIELDS) {
    if (BUNDLE_TOKEN_FIELDS.includes(f) || f === "ts") continue;
    if (f === "cost_usd") continue;
    const v = ev[f];
    if (v != null && v !== "") out[f] = String(v).replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, BUNDLE_MAX_STRING);
  }
  out.ts = Math.floor(Number(ev.ts) || 0);
  for (const f of BUNDLE_TOKEN_FIELDS) if (f !== "total_tokens") out[f] = nonNegInt(ev[f]);
  out.total_tokens = out.input_tokens + out.output_tokens + out.cache_read_tokens + out.cache_create_5m_tokens + out.cache_create_1h_tokens;
  if (ev.cost_usd != null && Number.isFinite(Number(ev.cost_usd))) out.cost_usd = Math.round(Number(ev.cost_usd) * 1e7) / 1e7;
  return out;
}

function bundleSummary(events) {
  const sum = { events: events.length, requests: events.length, total_tokens: 0, cost_usd: null, byProvider: {} };
  for (const f of BUNDLE_TOKEN_FIELDS) sum[f] = 0;
  for (const e of events) {
    for (const f of BUNDLE_TOKEN_FIELDS) sum[f] += Number(e[f] || 0);
    const p = e.provider || "other";
    const bp = (sum.byProvider[p] ||= { requests: 0, total_tokens: 0, cost_usd: null });
    bp.requests += 1;
    bp.total_tokens += Number(e.total_tokens || 0);
    if (e.cost_usd != null) {
      sum.cost_usd = Math.round(((sum.cost_usd || 0) + Number(e.cost_usd)) * 1e7) / 1e7;
      bp.cost_usd = Math.round(((bp.cost_usd || 0) + Number(e.cost_usd)) * 1e7) / 1e7;
    }
  }
  return sum;
}

export function buildBundle(rawEvents, { source = "local", range = "all", device = "", now = Date.now() } = {}) {
  const seen = new Map();
  for (const ev of rawEvents) {
    const s = sanitizeBundleEvent(ev);
    if (!s.event_key) continue;
    const prev = seen.get(s.event_key);
    if (!prev || s.output_tokens >= prev.output_tokens) seen.set(s.event_key, s);
  }
  const events = [...seen.values()].sort((a, b) => a.ts - b.ts || (a.event_key < b.event_key ? -1 : 1));
  const eventsText = events.map((e) => JSON.stringify(e)).join("\n") + (events.length ? "\n" : "");
  const summaryText = JSON.stringify(bundleSummary(events), null, 2) + "\n";
  const { fromTs } = rangeBounds(range, now);
  const header = {
    createdAt: new Date(now).toISOString(),
    generator: "cusage export-bundle",
    source,
    range,
    from: fromTs ? cstDay(fromTs) : null,
    to: cstDay(now),
    device: String(device || "").slice(0, 120),
    eventCount: events.length,
  };
  const manifest = {
    algorithm: "sha256",
    files: [
      { name: "events.jsonl", sha256: sha256Hex(eventsText), bytes: Buffer.byteLength(eventsText), records: events.length },
      { name: "summary.json", sha256: sha256Hex(summaryText), bytes: Buffer.byteLength(summaryText) },
    ],
  };
  const doc = { format: BUNDLE_FORMAT, version: BUNDLE_VERSION, header, manifest };
  return { ...doc, manifestSha256: sha256Hex(stableStringify(doc)), files: { "events.jsonl": eventsText, "summary.json": summaryText } };
}

/**
 * Offline verification. Returns { ok, errors:[{code, exitCode, message}], stats }.
 * Structural failures stop early (later checks would be meaningless); content checks collect all.
 */
export function verifyBundleDoc(doc) {
  const errors = [];
  const fail = (code, message) => errors.push({ code, exitCode: BUNDLE_ERRORS[code], message: redactSecrets(message, 240) });
  const done = (stats = {}) => ({ ok: errors.length === 0, errors, stats });
  if (!doc || typeof doc !== "object" || Array.isArray(doc) || doc.format !== BUNDLE_FORMAT || !doc.header || !doc.manifest || !doc.files || typeof doc.files !== "object") {
    fail("E_FORMAT", `not a ${BUNDLE_FORMAT} document`);
    return done();
  }
  if (doc.version !== BUNDLE_VERSION) {
    fail("E_VERSION", `unsupported bundle version ${JSON.stringify(doc.version)} (supported: ${BUNDLE_VERSION})`);
    return done();
  }
  const expectManifest = sha256Hex(stableStringify({ format: doc.format, version: doc.version, header: doc.header, manifest: doc.manifest }));
  if (doc.manifestSha256 !== expectManifest) {
    fail("E_MANIFEST", `header/manifest hash mismatch (expected ${expectManifest}, got ${String(doc.manifestSha256).slice(0, 64)})`);
    return done();
  }
  const entries = Array.isArray(doc.manifest.files) ? doc.manifest.files : [];
  const names = new Set(entries.map((f) => f?.name));
  for (const req of ["events.jsonl", "summary.json"]) if (!names.has(req)) fail("E_MISSING_FILE", `manifest does not list ${req}`);
  for (const f of entries) if (typeof doc.files[f?.name] !== "string") fail("E_MISSING_FILE", `${f?.name} is listed in the manifest but missing`);
  for (const name of Object.keys(doc.files)) if (!names.has(name)) fail("E_MISSING_FILE", `${name} is not listed in the manifest`);
  if (errors.length) return done();
  for (const f of entries) {
    const text = doc.files[f.name];
    const got = sha256Hex(text);
    if (got !== f.sha256) fail("E_HASH", `${f.name}: sha256 mismatch (manifest ${String(f.sha256).slice(0, 16)}…, actual ${got.slice(0, 16)}…)`);
    else if (Buffer.byteLength(text) !== Number(f.bytes)) fail("E_HASH", `${f.name}: size mismatch (manifest ${f.bytes}, actual ${Buffer.byteLength(text)})`);
  }
  if (errors.length) return done();

  const evText = doc.files["events.jsonl"];
  const lines = evText.split("\n").filter((l) => l.length);
  const events = [];
  for (let i = 0; i < lines.length; i++) {
    try {
      const e = JSON.parse(lines[i]);
      if (!e || typeof e !== "object" || Array.isArray(e)) throw new Error("not an object");
      events.push(e);
    } catch {
      fail("E_RECORDS", `events.jsonl line ${i + 1} is not a JSON object`);
    }
  }
  const evEntry = entries.find((f) => f.name === "events.jsonl");
  if (events.length !== Number(evEntry.records)) fail("E_RECORDS", `record count ${events.length} != manifest records ${evEntry.records}`);
  if (events.length !== Number(doc.header.eventCount)) fail("E_RECORDS", `record count ${events.length} != header eventCount ${doc.header.eventCount}`);
  let summary;
  try {
    summary = JSON.parse(doc.files["summary.json"]);
  } catch {
    fail("E_RECORDS", "summary.json is not valid JSON");
  }
  if (errors.length) return done();

  const keys = new Set();
  events.forEach((e, i) => {
    const at = `event #${i + 1}`;
    for (const k of Object.keys(e)) if (!BUNDLE_EVENT_FIELDS.includes(k)) fail("E_CONTENT", `${at}: non-whitelisted field "${String(k).slice(0, 40)}"`);
    for (const [k, v] of Object.entries(e)) if (typeof v === "string" && v.length > BUNDLE_MAX_STRING) fail("E_CONTENT", `${at}: field "${k}" is ${v.length} chars (free text is never exported)`);
    if (typeof e.event_key !== "string" || !e.event_key) fail("E_SCHEMA", `${at}: missing event_key`);
    if (!Number.isInteger(e.ts) || e.ts <= 0) fail("E_SCHEMA", `${at}: invalid ts`);
    for (const f of BUNDLE_TOKEN_FIELDS) if (!Number.isInteger(e[f]) || e[f] < 0) fail("E_SCHEMA", `${at}: ${f} must be a non-negative integer`);
    const parts = ["input_tokens", "output_tokens", "cache_read_tokens", "cache_create_5m_tokens", "cache_create_1h_tokens"].reduce((a, f) => a + (Number(e[f]) || 0), 0);
    if (Number.isInteger(e.total_tokens) && e.total_tokens !== parts) fail("E_SCHEMA", `${at}: total_tokens ${e.total_tokens} != sum of parts ${parts}`);
    if (e.cost_usd != null && (!Number.isFinite(e.cost_usd) || e.cost_usd < 0)) fail("E_SCHEMA", `${at}: invalid cost_usd`);
    if (typeof e.event_key === "string") {
      if (keys.has(e.event_key)) fail("E_DUP_KEY", `${at}: duplicate event_key ${e.event_key.slice(0, 40)}`);
      keys.add(e.event_key);
    }
  });
  const re = bundleSummary(events);
  const near = (a, b) => (a == null && b == null) || (a != null && b != null && Math.abs(Number(a) - Number(b)) < 1e-6);
  for (const f of ["events", "requests", ...BUNDLE_TOKEN_FIELDS]) if (Number(summary?.[f]) !== re[f]) fail("E_SUM", `summary.${f} ${summary?.[f]} != recomputed ${re[f]}`);
  if (!near(summary?.cost_usd, re.cost_usd)) fail("E_SUM", `summary.cost_usd ${summary?.cost_usd} != recomputed ${re.cost_usd}`);
  const provs = new Set([...Object.keys(summary?.byProvider || {}), ...Object.keys(re.byProvider)]);
  for (const p of provs) {
    const a = summary?.byProvider?.[p];
    const b = re.byProvider[p];
    if (!a || !b || a.requests !== b.requests || a.total_tokens !== b.total_tokens || !near(a.cost_usd, b.cost_usd)) fail("E_SUM", `summary.byProvider.${p.slice(0, 40)} does not match the events`);
  }
  const all = [JSON.stringify(doc.header), evText, doc.files["summary.json"]].join("\n");
  const m = all.match(BUNDLE_SECRET_RE);
  if (m) fail("E_SECRET", `credential-like material found (${m[0].slice(0, 6)}…)`);
  return done({ events: events.length, cost_usd: re.cost_usd, total_tokens: re.total_tokens, providers: Object.keys(re.byProvider).length });
}

export function encodeBundle(doc) {
  return zlib.gzipSync(Buffer.from(JSON.stringify(doc), "utf8"), { level: 9 });
}

export function decodeBundle(buf) {
  let text;
  try {
    text = (buf[0] === 0x1f && buf[1] === 0x8b ? zlib.gunzipSync(buf, { maxOutputLength: 1024 * 1024 * 1024 }) : buf).toString("utf8");
  } catch {
    return null;
  }
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

async function hubExportEvents(cfg, range) {
  const data = await hubFetch(cfg, `/api/v1/export.json?${new URLSearchParams({ range, limit: "1000000" }).toString()}`, { timeoutMs: 120000 });
  const rows = Array.isArray(data.rows) ? data.rows : [];
  // Hub exports have no event_key: derive a stable one from the row identity.
  return rows.map((r) => ({
    ...r,
    event_key: `hub:${sha256Hex([r.device_id, r.request_id, r.session_id, r.ts, r.canonical_model, r.input_tokens, r.output_tokens].join("|")).slice(0, 40)}`,
  }));
}

async function cmdExportBundle(args) {
  const output = optValue(args, "--output", "");
  const range = optValue(args, "--range", "all");
  const source = optValue(args, "--source", "local");
  if (!output) {
    console.error("Usage: cusage export-bundle --output <file.cuhb> [--range today|7d|30d|month|90d|all] [--source local|hub] [--include-spool]");
    process.exit(1);
  }
  if (!VALID_RANGES.has(range) || !["local", "hub"].includes(source)) {
    console.error("ERROR: invalid --range or --source");
    process.exit(1);
  }
  const cfg = source === "hub" ? requireHubConfig() : loadConfig() || {};
  let raw;
  let device = cfg.deviceName || os.hostname();
  if (source === "hub") {
    raw = await hubExportEvents(cfg, range);
    device = "hub";
  } else {
    const scan = await scanLocalUsage(cfg, { full: true, includeMagpie: cfg.includeMagpie });
    raw = args.includes("--include-spool") ? [...readSpool(), ...scan.events] : scan.events;
    const { fromTs, toTs } = rangeBounds(range);
    raw = raw.filter((e) => Number(e.ts) >= fromTs && Number(e.ts) < toTs);
  }
  const doc = buildBundle(raw, { source, range, device });
  const self = verifyBundleDoc(doc);
  if (!self.ok) {
    // Never write a bundle that would not verify (e.g. a credential-looking project name).
    console.error(`BUNDLE_ABORTED: ${self.errors[0].code} ${self.errors[0].message}`);
    process.exit(self.errors[0].exitCode);
  }
  const buf = encodeBundle(doc);
  const tmp = `${output}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, buf, { mode: 0o600 });
  fs.renameSync(tmp, output);
  const res = { ok: true, output, source, range, events: doc.header.eventCount, bytes: buf.length, sha256: sha256Hex(buf), manifestSha256: doc.manifestSha256 };
  if (args.includes("--json")) console.log(JSON.stringify(res, null, 2));
  else console.log(`BUNDLE_WRITTEN: ${output} (${res.events} event(s), ${res.bytes} bytes, sha256 ${res.sha256})`);
}

async function cmdVerifyBundle(args) {
  const file = args.find((a) => !a.startsWith("--"));
  const jsonMode = args.includes("--json");
  if (!file) {
    console.error("Usage: cusage verify-bundle <file.cuhb> [--json]");
    process.exit(1);
  }
  let res;
  let buf;
  try {
    buf = fs.readFileSync(file);
  } catch (err) {
    res = { ok: false, errors: [{ code: "E_READ", exitCode: BUNDLE_ERRORS.E_READ, message: `cannot read ${file} (${err.code || err.message})` }], stats: {} };
  }
  if (!res) {
    const doc = decodeBundle(buf);
    res = doc ? verifyBundleDoc(doc) : { ok: false, errors: [{ code: "E_FORMAT", exitCode: BUNDLE_ERRORS.E_FORMAT, message: "not a gzip/JSON bundle" }], stats: {} };
    if (doc && res.ok) res.header = doc.header;
  }
  const exitCode = res.ok ? 0 : res.errors[0].exitCode;
  if (jsonMode) console.log(JSON.stringify({ file, ...res, exitCode }, null, 2));
  else if (res.ok) console.log(`BUNDLE_OK: ${file} (${res.stats.events} event(s), ${fmtNum(res.stats.total_tokens)} tokens${res.stats.cost_usd != null ? `, ${fmtMoney(res.stats.cost_usd, false, 7.25)}` : ""}, source=${res.header.source}, range=${res.header.range})`);
  else for (const e of res.errors.slice(0, 20)) console.error(`BUNDLE_INVALID ${e.code}: ${e.message}`);
  process.exitCode = exitCode;
}

export function parseSecretsInput(raw) {
  const text = String(raw ?? "").replace(/^\uFEFF/, "").trim();
  if (!text) return { token: "", quotaRefreshSecret: "" };
  if (text.startsWith("{")) {
    try {
      const j = JSON.parse(text);
      return { token: String(j.token ?? "").trim(), quotaRefreshSecret: String(j.quotaRefreshSecret ?? j.quota_refresh_secret ?? "").trim() };
    } catch {
      return { token: "", quotaRefreshSecret: "" };
    }
  }
  const [token = "", secret = ""] = text.split(/\r?\n/);
  return { token: token.trim(), quotaRefreshSecret: secret.trim() };
}

async function cmdConfig(args) {
  const existing = loadConfig() || {};
  const home = getHomeDir();
  const cfg = {
    hubUrl: existing.hubUrl || "",
    fallbackHubUrl: existing.fallbackHubUrl || "",
    token: existing.token || "",
    ...(existing.readToken ? { readToken: existing.readToken } : {}),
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

  if (args.includes("--secrets-stdin")) {
    // Credentials via stdin so they never appear in argv / `ps` / shell history.
    // Accepts {"token": "...", "quotaRefreshSecret": "..."} or "token\n[quotaRefreshSecret]\n".
    let raw = "";
    try {
      raw = fs.readFileSync(0, "utf8");
    } catch {}
    const parsed = parseSecretsInput(raw);
    if (parsed.token) cfg.token = parsed.token;
    if (parsed.quotaRefreshSecret) cfg.quotaRefreshSecret = parsed.quotaRefreshSecret;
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

const SYSTEMD_SYNC_SERVICE = "usagehub-sync.service";
const SYSTEMD_SYNC_TIMER = "usagehub-sync.timer";
const SYSTEMD_BRIDGE_SERVICE = "usagehub-quota-bridge.service";

function daemonPlatform() {
  const p = String(process.env.USAGE_HUB_DAEMON_PLATFORM || "").trim();
  return p || os.platform();
}

function isWsl() {
  if (process.env.WSL_DISTRO_NAME) return true;
  try {
    return /microsoft/i.test(fs.readFileSync("/proc/version", "utf8"));
  } catch {
    return false;
  }
}

function systemdUserDir(args = []) {
  const i = args.indexOf("--unit-dir");
  if (i !== -1 && args[i + 1]) return path.resolve(expandHome(args[i + 1]));
  if (process.env.USAGE_HUB_SYSTEMD_DIR) return path.resolve(expandHome(process.env.USAGE_HUB_SYSTEMD_DIR));
  if (!process.env.USAGE_HUB_HOME && process.env.XDG_CONFIG_HOME) return path.join(process.env.XDG_CONFIG_HOME, "systemd", "user");
  return path.join(getHomeDir(), ".config", "systemd", "user");
}

/** Quote one ExecStart/Environment word for systemd (quotes, backslashes, % specifiers, $ expansion). */
function systemdQuote(v) {
  const s = String(v);
  if (/[\r\n\0]/.test(s)) throw new Error("systemd unit values cannot contain newlines");
  return `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/%/g, "%%").replace(/\$/g, "$$$$")}"`;
}

/**
 * systemd --user units for Linux / WSL2: a oneshot sync service driven by a persistent timer,
 * and a long-running loopback quota-bridge. No secrets are ever written into unit files
 * (token / refresh secret stay in the chmod-600 config.json).
 */
export function buildSystemdUnits({ nodeBin, scriptPath, intervalMinutes = 5, port = 18791, env = {} } = {}) {
  const interval = Math.max(1, Math.round(Number(intervalMinutes) || 5));
  const p = Number(port) || 18791;
  const envLines = Object.entries(env)
    .filter(([k, v]) => /^[A-Z_][A-Z0-9_]*$/.test(k) && v != null && v !== "")
    .map(([k, v]) => `Environment=${systemdQuote(`${k}=${v}`)}`)
    .join("\n");
  const envBlock = envLines ? `${envLines}\n` : "";
  const exec = (...a) => [nodeBin, scriptPath, ...a].map(systemdQuote).join(" ");
  return {
    [SYSTEMD_SYNC_SERVICE]: `[Unit]
Description=UsageHub cusage incremental usage sync (Claude / Codex / Gemini)
After=network-online.target
Wants=network-online.target

[Service]
Type=oneshot
${envBlock}ExecStart=${exec("sync", "--quiet")}
Nice=10
IOSchedulingClass=idle
TimeoutStartSec=15min
`,
    [SYSTEMD_SYNC_TIMER]: `[Unit]
Description=Run UsageHub cusage sync every ${interval} minute(s)

[Timer]
OnBootSec=2min
OnUnitActiveSec=${interval}min
AccuracySec=30s
RandomizedDelaySec=20s
Unit=${SYSTEMD_SYNC_SERVICE}

[Install]
WantedBy=timers.target
`,
    [SYSTEMD_BRIDGE_SERVICE]: `[Unit]
Description=UsageHub loopback quota-bridge (127.0.0.1:${p}/refresh)
After=network-online.target

[Service]
Type=simple
${envBlock}ExecStart=${exec("quota-bridge", "--host", "127.0.0.1", "--port", String(p))}
Restart=on-failure
RestartSec=10
KillSignal=SIGTERM
TimeoutStopSec=10

[Install]
WantedBy=default.target
`,
  };
}

function systemctlUser(args, useSystemctl) {
  if (!useSystemctl) return { ok: false, skipped: true, out: "" };
  try {
    const out = execFileSync("systemctl", ["--user", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 15000 });
    return { ok: true, out: out.trim() };
  } catch (err) {
    return { ok: false, out: String(err?.stdout || err?.stderr || err?.message || "").trim().split("\n")[0] };
  }
}

function daemonEnvForUnits() {
  const env = {};
  for (const k of ["USAGE_HUB_HOME", "USAGE_HUB_CONFIG_DIR", "ORCA_CLI_COMMAND"]) if (process.env[k]) env[k] = process.env[k];
  return env;
}

/** Inspect installed systemd --user units (file presence + optional is-active / is-enabled). */
export function systemdDaemonState(unitDir, useSystemctl = false) {
  const units = {};
  for (const name of [SYSTEMD_SYNC_SERVICE, SYSTEMD_SYNC_TIMER, SYSTEMD_BRIDGE_SERVICE]) {
    const file = path.join(unitDir, name);
    const installed = fs.existsSync(file);
    const u = { file, installed };
    if (installed && useSystemctl) {
      u.active = systemctlUser(["is-active", name], true).out || "unknown";
      u.enabled = systemctlUser(["is-enabled", name], true).out || "unknown";
    }
    units[name] = u;
  }
  return {
    manager: "systemd-user",
    unitDir,
    syncInstalled: units[SYSTEMD_SYNC_SERVICE].installed && units[SYSTEMD_SYNC_TIMER].installed,
    bridgeInstalled: units[SYSTEMD_BRIDGE_SERVICE].installed,
    units,
  };
}

async function cmdDaemonSystemd(action, args, { nodeBin, scriptPath, intervalMinutes }) {
  const printOnly = args.includes("--print-only");
  const jsonMode = args.includes("--json");
  const useSystemctl = !args.includes("--no-systemctl") && process.env.USAGE_HUB_SYSTEMCTL !== "0";
  const unitDir = systemdUserDir(args);
  let port = 18791;
  for (let i = 1; i < args.length; i++) if (args[i] === "--port") port = Number(args[++i]) || port;
  const units = buildSystemdUnits({ nodeBin, scriptPath, intervalMinutes, port, env: daemonEnvForUnits() });
  const wslHint = () => {
    if (isWsl() && !fs.existsSync("/run/systemd/system")) {
      console.error("WSL_HINT: systemd is not running in this WSL distro. Add `[boot]\\nsystemd=true` to /etc/wsl.conf and run `wsl --shutdown`, or use `cusage daemon install --cron`.");
    }
  };
  const writeUnit = (name) => {
    fs.mkdirSync(unitDir, { recursive: true });
    const file = path.join(unitDir, name);
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, units[name], { mode: 0o644 });
    fs.renameSync(tmp, file);
    return file;
  };
  const removeUnit = (name) => {
    const file = path.join(unitDir, name);
    if (fs.existsSync(file)) {
      fs.unlinkSync(file);
      return true;
    }
    return false;
  };
  const reportSystemctl = (r, what) => {
    if (r.skipped) console.log(`SYSTEMCTL_SKIPPED: run \`systemctl --user ${what}\` to apply.`);
    else if (!r.ok) {
      console.error(`SYSTEMCTL_WARN: systemctl --user ${what} failed (${redactSecrets(r.out, 160)}).`);
      wslHint();
    }
  };

  if (action === "status") {
    const st = systemdDaemonState(unitDir, useSystemctl);
    if (jsonMode) {
      console.log(JSON.stringify({ ok: true, platform: daemonPlatform(), wsl: isWsl(), ...st }, null, 2));
      return;
    }
    const tag = (u) => (u.installed ? `INSTALLED (${u.file})${u.active ? ` [${u.active}/${u.enabled}]` : ""}` : "NOT INSTALLED");
    console.log(`Daemon (systemd --user${isWsl() ? ", WSL" : ""}): ${tag(st.units[SYSTEMD_SYNC_TIMER])}`);
    console.log(`  ${SYSTEMD_SYNC_SERVICE}: ${tag(st.units[SYSTEMD_SYNC_SERVICE])}`);
    console.log(`  ${SYSTEMD_BRIDGE_SERVICE}: ${tag(st.units[SYSTEMD_BRIDGE_SERVICE])}`);
    return;
  }

  if (action === "install" || action === "install-bridge") {
    const names = action === "install" ? [SYSTEMD_SYNC_SERVICE, SYSTEMD_SYNC_TIMER] : [SYSTEMD_BRIDGE_SERVICE];
    if (printOnly) {
      for (const n of names) process.stdout.write(`# ---- ${n} ----\n${units[n]}`);
      return;
    }
    const files = names.map(writeUnit);
    reportSystemctl(systemctlUser(["daemon-reload"], useSystemctl), "daemon-reload");
    const enableTarget = action === "install" ? SYSTEMD_SYNC_TIMER : SYSTEMD_BRIDGE_SERVICE;
    const en = systemctlUser(["enable", "--now", enableTarget], useSystemctl);
    reportSystemctl(en, `enable --now ${enableTarget}`);
    if (action === "install") console.log(`DAEMON_INSTALLED: ${files.join(", ")} (systemd --user timer, every ${Math.max(1, Math.round(intervalMinutes))}m)`);
    else console.log(`BRIDGE_INSTALLED: ${files[0]} (http://127.0.0.1:${port}/refresh)`);
    return;
  }

  if (action === "uninstall" || action === "uninstall-bridge") {
    const names = action === "uninstall" ? [SYSTEMD_SYNC_TIMER, SYSTEMD_SYNC_SERVICE] : [SYSTEMD_BRIDGE_SERVICE];
    systemctlUser(["disable", "--now", names[0]], useSystemctl);
    const removed = names.filter(removeUnit);
    systemctlUser(["daemon-reload"], useSystemctl);
    const label = action === "uninstall" ? "DAEMON_REMOVED" : "BRIDGE_REMOVED";
    console.log(removed.length ? `${label}: ${removed.map((n) => path.join(unitDir, n)).join(", ")}` : `${label}: nothing installed in ${unitDir}`);
    return;
  }

  console.error("Usage: cusage daemon <status|install|uninstall|install-bridge|uninstall-bridge> [--interval <minutes>] [--port <n>] [--unit-dir <dir>] [--print-only] [--no-systemctl] [--cron] [--json]");
  process.exit(1);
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

  // Linux / WSL2: native systemd --user units (use --cron for the legacy crontab hint).
  if (daemonPlatform() === "linux" && !args.includes("--cron")) {
    return cmdDaemonSystemd(action, args, { nodeBin, scriptPath, intervalMinutes });
  }

  if (action === "status") {
    if (daemonPlatform() === "darwin") {
      const installed = fs.existsSync(launchAgentPath);
      console.log(`Daemon (macOS LaunchAgent): ${installed ? `INSTALLED (${launchAgentPath})` : "NOT INSTALLED"}`);
    } else {
      console.log(`Daemon: run \`*/${intervalMinutes} * * * * ${nodeBin} ${scriptPath} sync --quiet\` in crontab.`);
    }
    return;
  }

  if (action === "install") {
    if (daemonPlatform() === "darwin") {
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
    if (daemonPlatform() !== "darwin") {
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
    if (daemonPlatform() === "darwin") {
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

async function probeHub(cfg, base, timeoutMs) {
  const started = Date.now();
  try {
    await hubFetch({ ...cfg, hubUrl: base, fallbackHubUrl: "" }, "/api/v1/summary?range=today", { timeoutMs });
    return { ok: true, ms: Date.now() - started };
  } catch (err) {
    return { ok: false, ms: Date.now() - started, auth: err?.statusCode === 401 || err?.statusCode === 403, error: redactSecrets(err?.message || err, 160) };
  }
}

function modeStr(m) {
  return (m & 0o777).toString(8).padStart(4, "0");
}

/**
 * `cusage doctor`: one-shot health report. Every check yields PASS / WARN / FAIL.
 * Exit code: 1 if any FAIL, 2 with --strict if any WARN, otherwise 0.
 */
export async function runDoctor({ timeoutMs = 5000, orcaTimeoutMs = 8000 } = {}) {
  const checks = [];
  const add = (id, status, message, extra = {}) => checks.push({ id, status, message: redactSecrets(message, 300), ...extra });
  const { configPath, configDir, launchAgentPath } = getConfigPaths();
  const isWin = os.platform() === "win32";

  // 1. Runtime
  const [maj, min] = process.versions.node.split(".").map(Number);
  if (maj > 22 || (maj === 22 && min >= 13)) add("runtime.node", "PASS", `Node.js v${process.versions.node}`);
  else if (maj >= 18) add("runtime.node", "WARN", `Node.js v${process.versions.node} works but >= 22.13 is recommended (node:sqlite for Antigravity projects)`);
  else add("runtime.node", "FAIL", `Node.js v${process.versions.node} is too old (>= 18 required)`);

  // 2. Config file, permissions, required fields
  let cfg = null;
  if (!fs.existsSync(configPath)) {
    add("config.file", "FAIL", `${configPath} not found`, { hint: "cusage config --url <hub-url> --token <token>" });
  } else {
    cfg = loadConfig();
    if (!cfg || typeof cfg !== "object") add("config.file", "FAIL", `${configPath} is not valid JSON`, { hint: "Re-run cusage config" });
    else add("config.file", "PASS", configPath);
    if (isWin) {
      add("config.permissions", "PASS", "POSIX mode not applicable on Windows (ACL locked by install-client.ps1)");
    } else {
      try {
        const m = fs.statSync(configPath).mode & 0o777;
        if (m === 0o600 || m === 0o400) add("config.permissions", "PASS", `config.json is ${modeStr(m)}`);
        else if (m & 0o007) add("config.permissions", "FAIL", `config.json is ${modeStr(m)}: token is readable by other users`, { hint: `chmod 600 ${configPath}` });
        else add("config.permissions", "WARN", `config.json is ${modeStr(m)} (expected 0600)`, { hint: `chmod 600 ${configPath}` });
        const dm = fs.statSync(configDir).mode & 0o777;
        if (dm & 0o077) add("config.dir_permissions", "WARN", `${configDir} is ${modeStr(dm)} (expected 0700)`, { hint: `chmod 700 ${configDir}` });
        else add("config.dir_permissions", "PASS", `${configDir} is ${modeStr(dm)}`);
      } catch (err) {
        add("config.permissions", "WARN", `cannot stat config (${err.code || err.message})`);
      }
    }
    if (cfg && (!cfg.hubUrl || !cfg.token)) add("config.required", "FAIL", "hubUrl and token are required", { hint: "cusage config --url <hub-url> --token <token>" });
    else if (cfg) add("config.required", "PASS", `hub=${cfg.hubUrl} device=${cfg.deviceName || "-"}`);
  }
  const c = cfg && typeof cfg === "object" ? cfg : {};

  // 3. Hub connectivity (primary + fallback) and orca, probed concurrently.
  const hubProbe = c.hubUrl && c.token ? probeHub(c, c.hubUrl, timeoutMs) : null;
  const fbProbe = c.fallbackHubUrl && c.token ? probeHub(c, c.fallbackHubUrl, timeoutMs) : null;
  const orcaStarted = Date.now();
  const orcaProbe = runOrcaAccountListAsync(c, orcaTimeoutMs).then(
    (json) => ({ ok: true, records: parseOrcaAccountList(json, { deviceId: "doctor", deviceName: "doctor" }).length, ms: Date.now() - orcaStarted }),
    (err) => ({ ok: false, error: err?.message || String(err), ms: Date.now() - orcaStarted }),
  );
  const [hub, fb, orca] = await Promise.all([hubProbe, fbProbe, orcaProbe]);
  if (hub) {
    if (hub.ok) add("hub.primary", "PASS", `${c.hubUrl} reachable (${hub.ms}ms)`, { ms: hub.ms });
    else if (hub.auth) add("hub.primary", "FAIL", `${c.hubUrl} rejected the token (${hub.error})`, { hint: "Check INGEST_TOKEN on the Hub and re-run cusage config --token" });
    else add("hub.primary", fb && fb.ok ? "WARN" : "FAIL", `${c.hubUrl} unreachable (${hub.error})${fb && fb.ok ? "; fallback is serving" : ""}`, { ms: hub.ms });
  }
  if (fb) {
    if (fb.ok) add("hub.fallback", "PASS", `${c.fallbackHubUrl} reachable (${fb.ms}ms)`, { ms: fb.ms });
    else add("hub.fallback", fb.auth ? "FAIL" : "WARN", `${c.fallbackHubUrl} ${fb.auth ? "rejected the token" : "unreachable"} (${fb.error})`, { ms: fb.ms });
  }

  // 4. Scan sources readable
  const sources = discoverAllSources(c);
  // Probe the sub-directory that is actually walked (projects/, sessions/, brain/, tmp).
  const pick = (d, subs) => subs.map((x) => path.join(d, x)).find((x) => fs.existsSync(x)) || path.join(d, subs[0]);
  const dirs = [
    ...sources.claudeDirs.map((d) => ["claude", pick(d, ["projects"])]),
    ...sources.codexDirs.map((d) => ["codex", pick(d, ["sessions", "archived_sessions"])]),
    ...sources.antigravityRoots.map((d) => ["antigravity", pick(d, ["brain"])]),
    ...sources.geminiCliTmpDirs.map((d) => ["gemini_cli", d]),
  ];
  for (const d of Array.isArray(c.scanDirs) ? c.scanDirs : []) {
    const full = expandHome(d);
    if (!sources.claudeDirs.includes(full)) {
      add("sources.claude", "WARN", `configured scan dir ${full} has no projects/ directory (skipped)`, { hint: "cusage config --scan-dirs <dir,...>" });
    }
  }
  for (const [kind, d] of dirs) {
    try {
      fs.accessSync(d, fs.constants.R_OK | fs.constants.X_OK);
      fs.readdirSync(d);
      add(`sources.${kind}`, "PASS", `${d} readable`);
    } catch (err) {
      add(`sources.${kind}`, "FAIL", `${d} is not readable (${err.code || err.message}): its usage is silently missed`, { hint: `chmod u+rx ${d}` });
    }
  }
  if (!dirs.length) add("sources", "WARN", "no Claude / Codex / Gemini log directories discovered", { hint: "cusage config --scan-dirs <dir,...>" });

  // 5. Spool backlog
  const sp = spoolStatus();
  if (sp.usagePct >= 90) add("spool.backlog", "FAIL", `${sp.events} event(s) spooled (${sp.usagePct}% of the ${sp.maxEvents} cap): oldest events are about to be evicted`, { hint: "Restore Hub connectivity, then cusage spool flush" });
  else if (sp.events > 0) add("spool.backlog", "WARN", `${sp.events} event(s) waiting for upload (${sp.usagePct}% of cap)`, { hint: "cusage spool flush" });
  else add("spool.backlog", "PASS", "spool is empty");
  if (sp.invalidLines || sp.duplicates) add("spool.integrity", "WARN", `${sp.invalidLines} invalid line(s), ${sp.duplicates} duplicate(s)`, { hint: "cusage spool compact" });

  // 6. Lock
  const lk = sp.lock;
  if (!lk.held) add("sync.lock", "PASS", "no sync lock held");
  else if (lk.stale) add("sync.lock", "WARN", `stale lock from pid ${lk.pid ?? "?"} (${Math.round(lk.ageMs / 1000)}s old); the next sync reclaims it`);
  else add("sync.lock", "PASS", `sync in progress (pid ${lk.pid ?? "?"}, ${Math.round(lk.ageMs / 1000)}s)`);

  // 7. orca CLI (live quotas are optional, so failures are WARN)
  if (orca.ok) add("orca.cli", "PASS", `orca account list OK: ${orca.records} account reading(s) (${orca.ms}ms)`, { ms: orca.ms });
  else add("orca.cli", "WARN", `live quotas unavailable: ${orca.error}`, { hint: "cusage config --orca-cli <path>" });

  // 8. Background daemon
  const plat = daemonPlatform();
  if (plat === "darwin") {
    if (fs.existsSync(launchAgentPath)) add("daemon", "PASS", `LaunchAgent installed (${launchAgentPath})`);
    else add("daemon", "WARN", "no background sync: Codex / Gemini usage only syncs when Claude Code stops", { hint: "cusage daemon install" });
  } else if (plat === "linux") {
    const st = systemdDaemonState(systemdUserDir([]), false);
    if (st.syncInstalled) add("daemon", "PASS", `systemd --user timer installed (${st.unitDir})`);
    else add("daemon", "WARN", "no systemd --user sync timer installed", { hint: "cusage daemon install" });
  } else {
    add("daemon", "WARN", "no background sync daemon detected for this platform", { hint: plat === "win32" ? "install-client.ps1 -InstallDaemon" : "cusage daemon install --cron" });
  }

  const summary = { pass: 0, warn: 0, fail: 0 };
  for (const x of checks) summary[x.status.toLowerCase()] += 1;
  return { ok: summary.fail === 0, summary, checks };
}

async function cmdDoctor(args) {
  const jsonMode = args.includes("--json");
  const strict = args.includes("--strict");
  const timeoutMs = Number(process.env.USAGE_HUB_DOCTOR_TIMEOUT_MS || 5000);
  const orcaTimeoutMs = Number(process.env.USAGE_HUB_DOCTOR_ORCA_TIMEOUT_MS || 8000);
  const report = await runDoctor({ timeoutMs, orcaTimeoutMs });
  const exitCode = report.summary.fail ? 1 : strict && report.summary.warn ? 2 : 0;
  if (jsonMode) {
    console.log(JSON.stringify({ ...report, exitCode }, null, 2));
  } else {
    console.log(`UsageHub doctor — ${os.hostname()} (${os.platform()}-${os.arch()}, node v${process.versions.node})`);
    const w = Math.max(...report.checks.map((x) => x.id.length), 10);
    for (const x of report.checks) {
      console.log(`[${x.status}] ${padR(x.id, w)}  ${x.message}`);
      if (x.hint && x.status !== "PASS") console.log(`       ${" ".repeat(w)}  -> ${x.hint}`);
    }
    console.log(`Summary: ${report.summary.pass} pass, ${report.summary.warn} warn, ${report.summary.fail} fail`);
  }
  process.exitCode = exitCode;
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
    const res = await hubFetch(cfg, "/api/v1/summary?range=30d");
    const s = res.summary && typeof res.summary === "object" ? res.summary : {};
    console.log(
      `Hub Status:     CONNECTED (30d total: $${groupThousands(finiteNum(s.cost_usd).toFixed(2))}, ${fmtNum(s.total_tokens)} tokens, ${finiteNum(s.active_providers) || 1} provider(s), ${finiteNum(s.active_accounts)} accounts / ${finiteNum(s.active_devices)} devices)`,
    );
  } catch (err) {
    console.log(`Hub Status:     UNREACHABLE (${redactSecrets(err?.message || err, 160)})`);
    process.exitCode = 1;
  }
}

// === Round 4: local SQLite offline cache (`--offline`) & independent mirror Hubs ===

// Exact copies of the Hub's provider normalization / labels / ordering (src/pricing.mjs, src/db.mjs)
// so offline answers are byte-for-byte the Hub's.
const HUB_PROVIDER_ALIASES = {
  all: "", claude: "claude", anthropic: "claude", openai: "openai", gpt: "openai", codex: "openai", chatgpt: "openai",
  gemini: "gemini", google: "gemini", antigravity: "gemini", agy: "gemini", moonshot: "moonshot", kimi: "moonshot",
  minimax: "minimax", xai: "xai", grok: "xai", zhipu: "zhipu", glm: "zhipu", system: "system", other: "other",
};
const HUB_PROVIDER_LABELS = {
  claude: "Claude (Anthropic)", openai: "OpenAI (GPT / Codex)", gemini: "Gemini (Google / Antigravity)",
  moonshot: "Moonshot (Kimi)", minimax: "MiniMax", xai: "xAI (Grok)", zhipu: "Zhipu (GLM)",
  system: "Synthetic / System", other: "Other Provider",
};
const HUB_PROVIDER_ORDER = ["claude", "openai", "gemini", "moonshot", "minimax", "xai", "zhipu", "other", "system"];
const HUB_USD_TO_CNY = 7.25;

export function hubNormalizeProvider(raw) {
  const s = String(raw || "").trim().toLowerCase();
  if (!s || s === "all") return "";
  return Object.prototype.hasOwnProperty.call(HUB_PROVIDER_ALIASES, s) ? HUB_PROVIDER_ALIASES[s] : s.slice(0, 32);
}
function hubProviderLabel(p) {
  const k = hubNormalizeProvider(p) || "other";
  return HUB_PROVIDER_LABELS[k] || k;
}
export function hubNormalizeModel(rawModel) {
  const raw = String(rawModel || "").trim();
  if (!raw) return "unknown";
  const lower = raw.toLowerCase();
  if (lower === "<synthetic>" || lower === "synthetic") return "<synthetic>";
  let tail = lower.includes("/") ? lower.slice(lower.lastIndexOf("/") + 1) : lower;
  if (tail.startsWith("auto-")) tail = tail.slice(5);
  tail = tail.replace(/-(20\d{6})$/, "");
  return tail || lower;
}
function hubRoundMoney(v, digits = 6) {
  const f = 10 ** digits;
  const r = Math.round(Number(v || 0) * f) / f;
  return r === 0 ? 0 : r;
}
function hubRoundPct(part, total) {
  if (!total || total <= 0) return 0;
  return Math.round((Number(part || 0) / Number(total)) * 1000) / 10;
}

/** The Hub's resolveTimeBounds, verbatim (UTC+8 days, `to` = now + 1 day). */
export function hubTimeBounds(filters = {}, now = Date.now()) {
  const range = String(filters.range || "30d").toLowerCase();
  const today = cstDay(now);
  const start = cstDayStart(today);
  if (range === "today") return { fromTs: start, toTs: now + 86400000 };
  if (range === "7d") return { fromTs: start - 6 * 86400000, toTs: now + 86400000 };
  if (range === "30d") return { fromTs: start - 29 * 86400000, toTs: now + 86400000 };
  if (range === "90d") return { fromTs: start - 89 * 86400000, toTs: now + 86400000 };
  if (range === "month") return { fromTs: cstDayStart(`${today.slice(0, 7)}-01`), toTs: now + 86400000 };
  if (range === "custom") {
    const fromTs = filters.from ? Date.parse(`${filters.from}T00:00:00+08:00`) : 0;
    const toTs = filters.to ? Date.parse(`${filters.to}T23:59:59.999+08:00`) : now + 86400000;
    return { fromTs: Number.isFinite(fromTs) ? fromTs : 0, toTs: Number.isFinite(toTs) ? toTs : now + 86400000 };
  }
  return { fromTs: 0, toTs: now + 86400000 };
}

/** Mirror of the Hub's parseFilters for CLI options. */
export function buildHubFilters(opts = {}) {
  const client = String(opts.client || "").trim().toLowerCase();
  return {
    range: opts.range || "30d",
    from: opts.from || "",
    to: opts.to || "",
    account: opts.account || "",
    device: opts.device || "",
    project: opts.project || "",
    model: opts.model || "",
    provider: hubNormalizeProvider(opts.provider || ""),
    client: client === "all" ? "" : client,
    excludeSynthetic: opts.includeSynthetic ? false : true,
  };
}

let sqliteModPromise = null;
/** Lazy `node:sqlite` (Node >= 22.5) without its ExperimentalWarning leaking into CLI stderr. */
export function loadSqlite() {
  if (!sqliteModPromise) {
    sqliteModPromise = (async () => {
      const orig = process.emitWarning;
      process.emitWarning = function (warning, ...rest) {
        const msg = typeof warning === "string" ? warning : warning?.message;
        if (/SQLite is an experimental feature/i.test(String(msg || ""))) return undefined;
        return orig.call(this, warning, ...rest);
      };
      try {
        return await import("node:sqlite");
      } catch (err) {
        throw new Error(`node:sqlite is unavailable (Node >= 22.5 required, running ${process.version})`);
      } finally {
        process.emitWarning = orig;
      }
    })();
  }
  return sqliteModPromise;
}

export function localCachePath() {
  return process.env.USAGE_HUB_CACHE_PATH ? path.resolve(process.env.USAGE_HUB_CACHE_PATH) : path.join(getConfigPaths().configDir, "local-cache.db");
}

function cacheAutoEnabled(cfg) {
  if (String(process.env.USAGE_HUB_LOCAL_CACHE ?? "").trim() === "0") return false;
  return !(cfg && cfg.localCache === false);
}

function envMs(name, def) {
  const n = Number(process.env[name] ?? def);
  return Number.isFinite(n) && n >= 0 ? n : def;
}

const CACHE_SUM_COLS = ["input_tokens", "output_tokens", "cache_read_tokens", "cache_create_5m_tokens", "cache_create_1h_tokens", "thinking_tokens", "total_tokens", "cost_usd"];
const CACHE_ROLLUP_KEY = ["day_cst", "provider", "client", "account_id", "device_id", "project", "canonical_model"];
const CACHE_EVENT_COLS = [
  "event_key", "ts", "day_cst", "month_cst", "device_id", "device_name", "source_type", "client", "account_id", "project",
  "session_id", "request_id", "message_id", "raw_model", "canonical_model", "provider",
  "input_tokens", "output_tokens", "cache_read_tokens", "cache_create_5m_tokens", "cache_create_1h_tokens", "thinking_tokens",
  "total_tokens", "cost_usd", "ingested_at", "origin",
];
const HEX_EVENT_KEY = /^[a-f0-9]{16,64}$/;

/** Cache key of a locally scanned event: the Hub keeps hex keys verbatim, anything else is re-keyed by it. */
export function localCacheKey(ev) {
  const k = String(ev?.event_key || "");
  return HEX_EVENT_KEY.test(k) ? k : `local:${k}`;
}

/** Locally scanned event -> a Hub-shaped row (sanitizeIngestedEvent semantics, cost unknown = 0). */
export function toLocalCacheRow(ev, deviceMeta = {}, now = Date.now()) {
  if (!isSpoolEvent(ev)) return null;
  const tok = Object.fromEntries(CACHE_SUM_COLS.slice(0, 6).map((c) => [c, nonNegInt(ev[c])]));
  const total = tok.input_tokens + tok.output_tokens + tok.cache_read_tokens + tok.cache_create_5m_tokens + tok.cache_create_1h_tokens;
  if (total === 0) return null;
  const tsNum = Number(ev.ts);
  const ts = Number.isFinite(tsNum) && tsNum > 946684800000 ? Math.floor(tsNum) : now;
  const day = cstDay(ts);
  const deviceId = String(ev.device_id || deviceMeta.device_id || "unknown").trim().slice(0, 80);
  const rawModel = String(ev.raw_model || ev.model || "unknown").trim().slice(0, 120);
  const provider = (hubNormalizeProvider(ev.provider) || inferProviderFromModel(rawModel, "other")).slice(0, 32);
  const cost = Number(ev.cost_usd);
  return {
    event_key: localCacheKey(ev),
    ts,
    day_cst: day,
    month_cst: day.slice(0, 7),
    device_id: deviceId,
    device_name: String(ev.device_name || deviceMeta.device_name || deviceId).trim().slice(0, 80),
    source_type: String(ev.source_type || deviceMeta.source_type || "plugin").trim().slice(0, 32),
    client: String(ev.client || "").trim().toLowerCase().slice(0, 32),
    account_id: String(ev.account_id || "unknown").trim().slice(0, 120),
    project: String(ev.project || "(workspace)").trim().slice(0, 80) || "(workspace)",
    session_id: String(ev.session_id || "").trim().slice(0, 80),
    request_id: String(ev.request_id || "").trim().slice(0, 80),
    message_id: String(ev.message_id || "").trim().slice(0, 80),
    raw_model: rawModel,
    canonical_model: hubNormalizeModel(rawModel).slice(0, 80),
    provider,
    ...tok,
    total_tokens: total,
    cost_usd: Number.isFinite(cost) && cost > 0 ? cost : 0,
    ingested_at: now,
    origin: "local",
  };
}

function hubRowToCacheRow(r) {
  if (!r || typeof r !== "object" || typeof r.event_key !== "string" || !r.event_key) return null;
  const ts = Math.floor(Number(r.ts) || 0);
  const day = typeof r.day_cst === "string" && r.day_cst ? r.day_cst : cstDay(ts);
  const s = (v, max) => String(v ?? "").slice(0, max);
  return {
    event_key: r.event_key,
    ts,
    day_cst: day,
    month_cst: typeof r.month_cst === "string" && r.month_cst ? r.month_cst : day.slice(0, 7),
    device_id: s(r.device_id, 80),
    device_name: s(r.device_name, 80),
    source_type: s(r.source_type, 32),
    client: s(r.client, 32),
    account_id: s(r.account_id, 120),
    project: s(r.project, 80),
    session_id: s(r.session_id, 80),
    request_id: s(r.request_id, 80),
    message_id: s(r.message_id, 80),
    raw_model: s(r.raw_model, 120),
    canonical_model: s(r.canonical_model, 80),
    provider: s(r.provider, 32),
    input_tokens: nonNegInt(r.input_tokens),
    output_tokens: nonNegInt(r.output_tokens),
    cache_read_tokens: nonNegInt(r.cache_read_tokens),
    cache_create_5m_tokens: nonNegInt(r.cache_create_5m_tokens),
    cache_create_1h_tokens: nonNegInt(r.cache_create_1h_tokens),
    thinking_tokens: nonNegInt(r.thinking_tokens),
    total_tokens: nonNegInt(r.total_tokens),
    cost_usd: Number.isFinite(Number(r.cost_usd)) ? Number(r.cost_usd) : 0,
    ingested_at: Math.floor(Number(r.ingested_at) || 0),
    origin: "hub",
  };
}

const BREAKDOWN_DIMS = {
  account: { col: "account_id", label: "account_id" },
  device: { col: "device_id", label: "MAX(device_name)" },
  project: { col: "project", label: "project" },
  model: { col: "canonical_model", label: "canonical_model" },
  client: { col: "client", label: "client" },
  day: { col: "day_cst", label: "day_cst" },
  month: { col: "month_cst", label: "month_cst" },
};

/**
 * Local offline query cache: the Hub's `usage_events` table (rows pulled incrementally from the
 * Hub's export, plus locally scanned not-yet-acknowledged events) and a per-day rollup that makes
 * every aggregate O(groups) instead of O(events). Days touched by any write are marked dirty by
 * triggers and re-aggregated from the raw rows, so the rollup can never drift.
 */
export class LocalCache {
  constructor(db, file) {
    this.db = db;
    this.file = file;
  }

  static async open(file = localCachePath()) {
    const { DatabaseSync } = await loadSqlite();
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const oldMask = process.umask(0o077);
    let db;
    try {
      db = new DatabaseSync(file);
      db.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = NORMAL;
        PRAGMA busy_timeout = 5000;
        PRAGMA temp_store = MEMORY;
        CREATE TABLE IF NOT EXISTS usage_events (
          event_key TEXT PRIMARY KEY, ts INTEGER NOT NULL, day_cst TEXT NOT NULL, month_cst TEXT NOT NULL,
          device_id TEXT NOT NULL, device_name TEXT NOT NULL, source_type TEXT NOT NULL, client TEXT NOT NULL DEFAULT '',
          account_id TEXT NOT NULL, project TEXT NOT NULL, session_id TEXT NOT NULL DEFAULT '', request_id TEXT NOT NULL DEFAULT '',
          message_id TEXT NOT NULL DEFAULT '', raw_model TEXT NOT NULL, canonical_model TEXT NOT NULL, provider TEXT NOT NULL,
          input_tokens INTEGER NOT NULL DEFAULT 0, output_tokens INTEGER NOT NULL DEFAULT 0, cache_read_tokens INTEGER NOT NULL DEFAULT 0,
          cache_create_5m_tokens INTEGER NOT NULL DEFAULT 0, cache_create_1h_tokens INTEGER NOT NULL DEFAULT 0,
          thinking_tokens INTEGER NOT NULL DEFAULT 0, total_tokens INTEGER NOT NULL DEFAULT 0, cost_usd REAL NOT NULL DEFAULT 0,
          ingested_at INTEGER NOT NULL DEFAULT 0, origin TEXT NOT NULL DEFAULT 'hub'
        );
        CREATE INDEX IF NOT EXISTS idx_ce_ts ON usage_events(ts);
        CREATE INDEX IF NOT EXISTS idx_ce_day ON usage_events(day_cst);
        CREATE INDEX IF NOT EXISTS idx_ce_origin ON usage_events(origin);
        CREATE TABLE IF NOT EXISTS rollup (
          day_cst TEXT NOT NULL, month_cst TEXT NOT NULL, provider TEXT NOT NULL, client TEXT NOT NULL, account_id TEXT NOT NULL,
          device_id TEXT NOT NULL, project TEXT NOT NULL, canonical_model TEXT NOT NULL, device_name TEXT NOT NULL,
          requests INTEGER NOT NULL, input_tokens INTEGER NOT NULL, output_tokens INTEGER NOT NULL, cache_read_tokens INTEGER NOT NULL,
          cache_create_5m_tokens INTEGER NOT NULL, cache_create_1h_tokens INTEGER NOT NULL, thinking_tokens INTEGER NOT NULL,
          total_tokens INTEGER NOT NULL, cost_usd REAL NOT NULL, min_ts INTEGER NOT NULL, max_ts INTEGER NOT NULL,
          PRIMARY KEY (day_cst, provider, client, account_id, device_id, project, canonical_model)
        ) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS dirty_days (day_cst TEXT PRIMARY KEY) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL) WITHOUT ROWID;
        DROP TRIGGER IF EXISTS ce_ai;
        DROP TRIGGER IF EXISTS ce_au;
        DROP TRIGGER IF EXISTS ce_ad;
        -- No OR IGNORE here: an outer UPSERT's conflict policy overrides it inside triggers.
        CREATE TRIGGER IF NOT EXISTS ce2_ai AFTER INSERT ON usage_events BEGIN
          INSERT INTO dirty_days(day_cst) SELECT NEW.day_cst WHERE NOT EXISTS (SELECT 1 FROM dirty_days WHERE day_cst = NEW.day_cst);
        END;
        CREATE TRIGGER IF NOT EXISTS ce2_au AFTER UPDATE ON usage_events BEGIN
          INSERT INTO dirty_days(day_cst) SELECT OLD.day_cst WHERE NOT EXISTS (SELECT 1 FROM dirty_days WHERE day_cst = OLD.day_cst);
          INSERT INTO dirty_days(day_cst) SELECT NEW.day_cst WHERE NOT EXISTS (SELECT 1 FROM dirty_days WHERE day_cst = NEW.day_cst);
        END;
        CREATE TRIGGER IF NOT EXISTS ce2_ad AFTER DELETE ON usage_events BEGIN
          INSERT INTO dirty_days(day_cst) SELECT OLD.day_cst WHERE NOT EXISTS (SELECT 1 FROM dirty_days WHERE day_cst = OLD.day_cst);
        END;
      `);
    } finally {
      process.umask(oldMask);
    }
    for (const f of [file, `${file}-wal`, `${file}-shm`]) {
      try {
        fs.chmodSync(f, 0o600);
      } catch {}
    }
    const c = new LocalCache(db, file);
    if (!c.getMeta("schema")) c.setMeta("schema", "1");
    return c;
  }

  close() {
    try {
      this.db.close();
    } catch {}
  }

  getMeta(k, def = "") {
    const r = this.db.prepare("SELECT v FROM meta WHERE k = ?").get(k);
    return r ? r.v : def;
  }

  setMeta(k, v) {
    this.db.prepare("INSERT INTO meta(k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v").run(k, String(v));
  }

  tx(fn) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const r = fn();
      this.db.exec("COMMIT");
      return r;
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {}
      throw err;
    }
  }

  /** Hub rows are authoritative: insert or fully replace (a local copy of the same key is superseded). */
  upsertHubRows(rows) {
    const cols = CACHE_EVENT_COLS;
    const stmt = this.db.prepare(
      `INSERT INTO usage_events (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})
       ON CONFLICT(event_key) DO UPDATE SET ${cols.slice(1).map((c) => `${c} = excluded.${c}`).join(", ")}`,
    );
    let n = 0;
    this.tx(() => {
      for (const raw of rows) {
        const r = hubRowToCacheRow(raw);
        if (!r) continue;
        stmt.run(...cols.map((c) => r[c]));
        n += 1;
      }
    });
    return n;
  }

  /** Locally scanned events: never overwrite a Hub row; merge local copies like the Hub upsert (MAX). */
  upsertLocalEvents(events, deviceMeta = {}, now = Date.now()) {
    const cols = CACHE_EVENT_COLS;
    const maxCols = ["ts", ...CACHE_SUM_COLS];
    const stmt = this.db.prepare(
      `INSERT INTO usage_events (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})
       ON CONFLICT(event_key) DO UPDATE SET ${maxCols.map((c) => `${c} = MAX(usage_events.${c}, excluded.${c})`).join(", ")}
       WHERE usage_events.origin = 'local'`,
    );
    let n = 0;
    this.tx(() => {
      for (const ev of events || []) {
        const r = toLocalCacheRow(ev, deviceMeta, now);
        if (!r) continue;
        stmt.run(...cols.map((c) => r[c]));
        n += 1;
      }
    });
    return n;
  }

  /** Drop local rows the Hub has acknowledged (everything not still waiting in `keepKeys`). */
  purgeLocal(keepKeys = new Set()) {
    const keys = this.db.prepare("SELECT event_key FROM usage_events WHERE origin = 'local'").all().map((r) => r.event_key);
    const del = this.db.prepare("DELETE FROM usage_events WHERE event_key = ? AND origin = 'local'");
    let n = 0;
    this.tx(() => {
      for (const k of keys) {
        if (keepKeys.has(k)) continue;
        del.run(k);
        n += 1;
      }
    });
    return n;
  }

  resetHubRows() {
    this.tx(() => {
      this.db.exec("DELETE FROM usage_events WHERE origin = 'hub'");
      this.db.exec("DELETE FROM meta WHERE k IN ('since', 'after_key', 'last_refresh_at', 'complete')");
    });
  }

  /** Re-aggregate dirty days from the raw rows (atomic). */
  refreshRollup() {
    const dirty = this.db.prepare("SELECT COUNT(*) AS n FROM dirty_days").get().n;
    if (!dirty) return 0;
    const sums = CACHE_SUM_COLS.map((c) => `COALESCE(SUM(${c}), 0)`).join(", ");
    this.tx(() => {
      this.db.exec("DELETE FROM rollup WHERE day_cst IN (SELECT day_cst FROM dirty_days)");
      this.db.exec(`
        INSERT INTO rollup (day_cst, month_cst, provider, client, account_id, device_id, project, canonical_model, device_name,
          requests, ${CACHE_SUM_COLS.join(", ")}, min_ts, max_ts)
        SELECT day_cst, MAX(month_cst), provider, client, account_id, device_id, project, canonical_model, MAX(device_name),
          COUNT(*), ${sums}, MIN(ts), MAX(ts)
        FROM usage_events WHERE day_cst IN (SELECT day_cst FROM dirty_days)
        GROUP BY ${CACHE_ROLLUP_KEY.join(", ")}
      `);
      this.db.exec("DELETE FROM dirty_days");
    });
    return Number(dirty);
  }

  stats() {
    const c = this.db.prepare(
      "SELECT COUNT(*) AS n, COALESCE(SUM(origin = 'hub'), 0) AS hub, COALESCE(SUM(origin = 'local'), 0) AS local, MIN(ts) AS first_ts, MAX(ts) AS last_ts FROM usage_events",
    ).get();
    let bytes = 0;
    for (const f of [this.file, `${this.file}-wal`]) {
      try {
        bytes += fs.statSync(f).size;
      } catch {}
    }
    const lastRefreshAt = Number(this.getMeta("last_refresh_at", "0")) || 0;
    return {
      events: Number(c.n),
      hubEvents: Number(c.hub),
      localPending: Number(c.local),
      rollupRows: Number(this.db.prepare("SELECT COUNT(*) AS n FROM rollup").get().n),
      dirtyDays: Number(this.db.prepare("SELECT COUNT(*) AS n FROM dirty_days").get().n),
      firstTs: c.first_ts == null ? null : Number(c.first_ts),
      lastTs: c.last_ts == null ? null : Number(c.last_ts),
      bytes,
      lastRefreshAt: lastRefreshAt || null,
      staleSec: lastRefreshAt ? Math.max(0, Math.round((Date.now() - lastRefreshAt) / 1000)) : null,
      complete: this.getMeta("complete") === "1",
      lastError: this.getMeta("last_error") || null,
      quotasAt: Number(this.getMeta("quotas_at", "0")) || null,
    };
  }

  /** Union of full days (rollup) and partial boundary days (raw rows), honouring the Hub's exact bounds. */
  sourceCte(filters = {}, now = Date.now()) {
    const { fromTs, toTs } = hubTimeBounds(filters, now);
    const fc = [];
    const fp = [];
    if (filters.excludeSynthetic !== false) fc.push("canonical_model != '<synthetic>'");
    for (const [k, col] of [["account", "account_id"], ["device", "device_id"], ["project", "project"], ["model", "canonical_model"]]) {
      if (filters[k]) {
        fc.push(`${col} = ?`);
        fp.push(filters[k]);
      }
    }
    const prov = hubNormalizeProvider(filters.provider);
    if (prov) {
      fc.push("provider = ?");
      fp.push(prov);
    }
    const cl = String(filters.client || "").trim().toLowerCase();
    if (cl && cl !== "all") {
      fc.push("client = ?");
      fp.push(cl);
    }
    const lo = fromTs > 0 ? fromTs : null;
    const hi = toTs > 0 ? toTs : null;
    let fullFrom = null;
    let fullTo = null;
    const partialDays = new Set();
    if (lo != null) {
      const d = cstDay(lo);
      if (cstDayStart(d) === lo) fullFrom = d;
      else {
        fullFrom = addDays(d, 1);
        partialDays.add(d);
      }
    }
    if (hi != null) {
      const d = cstDay(hi);
      if (cstDayStart(d) + 86400000 - 1 === hi) fullTo = d;
      else {
        fullTo = addDays(d, -1);
        partialDays.add(d);
      }
    }
    const dims = "day_cst, month_cst, provider, client, account_id, device_id, project, canonical_model, device_name";
    const parts = [];
    const params = [];
    const empty = lo != null && hi != null && lo > hi;
    if (!empty && !(fullFrom && fullTo && fullFrom > fullTo)) {
      const w = [...fc];
      const p = [...fp];
      if (fullFrom) {
        w.unshift("day_cst >= ?");
        p.unshift(fullFrom);
      }
      if (fullTo) {
        w.splice(fullFrom ? 1 : 0, 0, "day_cst <= ?");
        p.splice(fullFrom ? 1 : 0, 0, fullTo);
      }
      parts.push(`SELECT ${dims}, requests, ${CACHE_SUM_COLS.join(", ")}, min_ts, max_ts FROM rollup${w.length ? ` WHERE ${w.join(" AND ")}` : ""}`);
      params.push(...p);
    }
    if (!empty) {
      for (const d of partialDays) {
        const w = ["day_cst = ?", "ts >= ?", "ts <= ?", ...fc];
        parts.push(`SELECT ${dims}, 1 AS requests, ${CACHE_SUM_COLS.join(", ")}, ts AS min_ts, ts AS max_ts FROM usage_events WHERE ${w.join(" AND ")}`);
        params.push(d, lo ?? 0, hi, ...fp);
      }
    }
    if (!parts.length) parts.push(`SELECT ${dims}, requests, ${CACHE_SUM_COLS.join(", ")}, min_ts, max_ts FROM rollup WHERE 0`);
    return { sql: `WITH src AS (${parts.join(" UNION ALL ")})`, params };
  }

  summary(filters = {}, now = Date.now()) {
    const { sql, params } = this.sourceCte(filters, now);
    const row = this.db.prepare(`${sql}
      SELECT COALESCE(SUM(requests), 0) AS requests,
        ${CACHE_SUM_COLS.map((c) => `COALESCE(SUM(${c}), 0) AS ${c}`).join(", ")},
        COUNT(DISTINCT account_id) AS active_accounts, COUNT(DISTINCT device_id) AS active_devices,
        COUNT(DISTINCT project) AS active_projects, COUNT(DISTINCT canonical_model) AS active_models,
        COUNT(DISTINCT provider) AS active_providers, COUNT(DISTINCT client) AS active_clients,
        MIN(min_ts) AS first_ts, MAX(max_ts) AS last_ts
      FROM src`).get(...params);
    const cw = Number(row.cache_create_5m_tokens) + Number(row.cache_create_1h_tokens);
    const inSide = Number(row.input_tokens) + Number(row.cache_read_tokens) + cw;
    const cost = hubRoundMoney(row.cost_usd, 6);
    return {
      requests: Number(row.requests),
      input_tokens: Number(row.input_tokens),
      output_tokens: Number(row.output_tokens),
      cache_read_tokens: Number(row.cache_read_tokens),
      cache_create_5m_tokens: Number(row.cache_create_5m_tokens),
      cache_create_1h_tokens: Number(row.cache_create_1h_tokens),
      cache_write_tokens: cw,
      thinking_tokens: Number(row.thinking_tokens),
      total_tokens: Number(row.total_tokens),
      cost_usd: cost,
      cost_cny: hubRoundMoney(cost * HUB_USD_TO_CNY, 4),
      cache_hit_rate_pct: inSide > 0 ? Math.round((Number(row.cache_read_tokens) / inSide) * 1000) / 10 : 0,
      active_accounts: Number(row.active_accounts),
      active_devices: Number(row.active_devices),
      active_projects: Number(row.active_projects),
      active_models: Number(row.active_models),
      active_providers: Number(row.active_providers),
      active_clients: Number(row.active_clients),
      first_ts: row.first_ts ? Number(row.first_ts) : null,
      last_ts: row.last_ts ? Number(row.last_ts) : null,
    };
  }

  providers(filters = {}, now = Date.now()) {
    const { sql, params } = this.sourceCte(filters, now);
    const rows = this.db.prepare(`${sql}
      SELECT provider AS key, COALESCE(SUM(requests), 0) AS requests,
        COALESCE(SUM(input_tokens), 0) AS input_tokens, COALESCE(SUM(output_tokens), 0) AS output_tokens,
        COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
        COALESCE(SUM(cache_create_5m_tokens + cache_create_1h_tokens), 0) AS cache_write_tokens,
        COALESCE(SUM(cache_create_5m_tokens), 0) AS cache_create_5m_tokens, COALESCE(SUM(cache_create_1h_tokens), 0) AS cache_create_1h_tokens,
        COALESCE(SUM(thinking_tokens), 0) AS thinking_tokens, COALESCE(SUM(total_tokens), 0) AS total_tokens,
        COALESCE(SUM(cost_usd), 0) AS cost_usd,
        COUNT(DISTINCT account_id) AS accounts_count, COUNT(DISTINCT device_id) AS devices_count,
        COUNT(DISTINCT canonical_model) AS models_count, COUNT(DISTINCT project) AS projects_count,
        GROUP_CONCAT(DISTINCT client) AS clients_csv, MAX(max_ts) AS last_ts
      FROM src GROUP BY provider ORDER BY ROUND(cost_usd, 9) DESC, total_tokens DESC, key ASC`).all(...params);
    const gTok = rows.reduce((a, r) => a + Number(r.total_tokens || 0), 0);
    const gCost = rows.reduce((a, r) => a + Number(r.cost_usd || 0), 0);
    return rows.map((r) => {
      const inT = Number(r.input_tokens);
      const crT = Number(r.cache_read_tokens);
      const cwT = Number(r.cache_write_tokens);
      const side = inT + crT + cwT;
      const cost = hubRoundMoney(r.cost_usd, 6);
      return {
        provider: r.key,
        key: r.key,
        label: hubProviderLabel(r.key),
        requests: Number(r.requests),
        input_tokens: inT,
        output_tokens: Number(r.output_tokens),
        cache_read_tokens: crT,
        cache_write_tokens: cwT,
        cache_create_5m_tokens: Number(r.cache_create_5m_tokens),
        cache_create_1h_tokens: Number(r.cache_create_1h_tokens),
        thinking_tokens: Number(r.thinking_tokens),
        total_tokens: Number(r.total_tokens),
        cost_usd: cost,
        cost_cny: hubRoundMoney(cost * HUB_USD_TO_CNY, 4),
        token_share_pct: hubRoundPct(r.total_tokens, gTok),
        cost_share_pct: hubRoundPct(r.cost_usd, gCost),
        cache_hit_rate_pct: side > 0 ? Math.round((crT / side) * 1000) / 10 : 0,
        accounts_count: Number(r.accounts_count),
        devices_count: Number(r.devices_count),
        models_count: Number(r.models_count),
        projects_count: Number(r.projects_count),
        clients: String(r.clients_csv || "").split(",").map((x) => x.trim()).filter(Boolean).sort(),
        last_ts: Number(r.last_ts || 0),
      };
    });
  }

  breakdown(filters = {}, dimension = "account", now = Date.now(), { quotas = null } = {}) {
    if (dimension === "provider") return this.providers(filters, now);
    const spec = BREAKDOWN_DIMS[dimension] || BREAKDOWN_DIMS.account;
    const order = dimension === "day" || dimension === "month" ? `${spec.col} DESC` : "ROUND(cost_usd, 9) DESC, total_tokens DESC, key ASC";
    const { sql, params } = this.sourceCte(filters, now);
    const rows = this.db.prepare(`${sql}
      SELECT ${spec.col} AS key, ${spec.label} AS label, COALESCE(SUM(requests), 0) AS requests,
        COALESCE(SUM(input_tokens), 0) AS input_tokens, COALESCE(SUM(output_tokens), 0) AS output_tokens,
        COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
        COALESCE(SUM(cache_create_5m_tokens + cache_create_1h_tokens), 0) AS cache_write_tokens,
        COALESCE(SUM(cache_create_5m_tokens), 0) AS cache_create_5m_tokens, COALESCE(SUM(cache_create_1h_tokens), 0) AS cache_create_1h_tokens,
        COALESCE(SUM(thinking_tokens), 0) AS thinking_tokens, COALESCE(SUM(total_tokens), 0) AS total_tokens,
        COALESCE(SUM(cost_usd), 0) AS cost_usd,
        COUNT(DISTINCT device_id) AS devices_count, COUNT(DISTINCT account_id) AS accounts_count,
        COUNT(DISTINCT canonical_model) AS models_count, GROUP_CONCAT(DISTINCT provider) AS providers_csv, MAX(max_ts) AS last_ts
      FROM src GROUP BY ${spec.col} ORDER BY ${order} LIMIT 200`).all(...params);
    const gTok = rows.reduce((a, r) => a + Number(r.total_tokens || 0), 0);
    const gCost = rows.reduce((a, r) => a + Number(r.cost_usd || 0), 0);
    const quotaIndex = new Map();
    if (dimension === "account" && Array.isArray(quotas)) {
      for (const q of quotas) {
        const entry = { provider: q.provider || "", five_hour_pct: q.five_hour_pct ?? null, seven_day_pct: q.seven_day_pct ?? null, updated_at: Number(q.updated_at_ms || q.updated_at || 0), cached: true };
        for (const id of new Set([q.account_id, q.account_label, ...(Array.isArray(q.aliases) ? q.aliases : [])].filter(Boolean))) {
          const prev = quotaIndex.get(id);
          if (!prev || prev.updated_at <= entry.updated_at) quotaIndex.set(id, entry);
        }
      }
    }
    return rows.map((r) => {
      const cost = hubRoundMoney(r.cost_usd, 6);
      const providers = String(r.providers_csv || "").split(",").map((x) => x.trim()).filter(Boolean).sort((a, b) => {
        const ia = HUB_PROVIDER_ORDER.indexOf(a);
        const ib = HUB_PROVIDER_ORDER.indexOf(b);
        return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib) || a.localeCompare(b);
      });
      const item = {
        key: r.key,
        label: r.label,
        requests: Number(r.requests),
        input_tokens: Number(r.input_tokens),
        output_tokens: Number(r.output_tokens),
        cache_read_tokens: Number(r.cache_read_tokens),
        cache_write_tokens: Number(r.cache_write_tokens),
        cache_create_5m_tokens: Number(r.cache_create_5m_tokens),
        cache_create_1h_tokens: Number(r.cache_create_1h_tokens),
        thinking_tokens: Number(r.thinking_tokens),
        total_tokens: Number(r.total_tokens),
        cost_usd: cost,
        cost_cny: hubRoundMoney(cost * HUB_USD_TO_CNY, 4),
        token_share_pct: hubRoundPct(r.total_tokens, gTok),
        cost_share_pct: hubRoundPct(r.cost_usd, gCost),
        devices_count: Number(r.devices_count),
        accounts_count: Number(r.accounts_count),
        models_count: Number(r.models_count),
        providers,
        last_ts: Number(r.last_ts || 0),
      };
      if (dimension === "model") item.provider = providers[0] || "other";
      if (dimension === "account" && quotaIndex.has(r.key)) item.quota = quotaIndex.get(r.key);
      return item;
    });
  }

  /** Sum of cost/tokens/requests over an exact [fromTs, toTs] window (raw rows; used by alerts). */
  windowTotals(fromTs, toTs, filters = {}) {
    const w = ["ts >= ?", "ts <= ?", "canonical_model != '<synthetic>'"];
    const p = [fromTs, toTs];
    const prov = hubNormalizeProvider(filters.provider);
    if (prov) {
      w.push("provider = ?");
      p.push(prov);
    }
    if (filters.account) {
      w.push("account_id = ?");
      p.push(filters.account);
    }
    const r = this.db.prepare(`SELECT COUNT(*) AS requests, COALESCE(SUM(total_tokens), 0) AS tokens, COALESCE(SUM(cost_usd), 0) AS cost FROM usage_events WHERE ${w.join(" AND ")}`).get(...p);
    return { requests: Number(r.requests), tokens: Number(r.tokens), cost: hubRoundMoney(r.cost, 6) };
  }

  setQuotas(accounts, at = Date.now()) {
    this.setMeta("quotas_json", JSON.stringify(sanitizeQuotaSnapshot(accounts)));
    this.setMeta("quotas_at", at);
  }

  getQuotas() {
    try {
      const v = JSON.parse(this.getMeta("quotas_json", "[]"));
      return Array.isArray(v) ? v : [];
    } catch {
      return [];
    }
  }
}

/** Keep only the numeric/identity fields alerts & offline account rows need. */
function sanitizeQuotaSnapshot(accounts) {
  const out = [];
  for (const a of Array.isArray(accounts) ? accounts.slice(0, 500) : []) {
    if (!a || typeof a !== "object") continue;
    const pct = (v) => (v == null || v === "" || !Number.isFinite(Number(v)) ? null : Math.round(Number(v) * 10) / 10);
    out.push({
      account_id: qStr(a.account_id, 120),
      account_label: qStr(a.account_label, 160),
      aliases: Array.isArray(a.aliases) ? a.aliases.map((x) => qStr(x, 160)).filter(Boolean).slice(0, 10) : [],
      provider: qStr(a.provider, 32),
      status: qStr(a.status ?? a.state, 32),
      five_hour_pct: pct(a.five_hour_pct),
      seven_day_pct: pct(a.seven_day_pct),
      updated_at_ms: Number(a.updated_at_ms || a.updated_at || 0) || 0,
    });
  }
  return out;
}

/**
 * Pull the Hub's events incrementally ((ingested_at, event_key) cursor, 2s overlap: re-pulled rows
 * are idempotent upserts) until caught up or the time budget runs out.
 */
export async function refreshLocalCache(cfg, cache, { budgetMs = Infinity, pageSize = 5000, quotas = false, timeoutMs } = {}) {
  const started = Date.now();
  const hubId = sha256Hex(String(cfg.hubUrl || "").trim().replace(/\/+$/, "")).slice(0, 16);
  if (cache.getMeta("hub_id") !== hubId) {
    cache.resetHubRows();
    cache.setMeta("hub_id", hubId);
  }
  let since = Math.max(0, (Number(cache.getMeta("since", "0")) || 0) - 2000);
  let afterKey = since > 0 ? "" : cache.getMeta("after_key", "");
  let pulled = 0;
  let pages = 0;
  let complete = false;
  const size = Math.max(1, Math.min(50000, Math.floor(pageSize)));
  try {
    for (;;) {
      const q = new URLSearchParams({ range: "all", includeSynthetic: "1", order: "ingested", since: String(since), after_key: afterKey, limit: String(size) });
      const data = await hubFetch(cfg, `/api/v1/export.json?${q.toString()}`, timeoutMs ? { timeoutMs } : {});
      if (!data || data.incremental !== true || !Array.isArray(data.rows)) {
        throw new Error("Hub does not support incremental export (upgrade the Hub to use the offline cache)");
      }
      const rows = data.rows;
      if (rows.length) {
        cache.upsertHubRows(rows);
        const last = rows[rows.length - 1];
        since = Math.floor(Number(last.ingested_at) || since);
        afterKey = String(last.event_key || "");
        cache.setMeta("since", since);
        cache.setMeta("after_key", afterKey);
      }
      pulled += rows.length;
      pages += 1;
      if (rows.length < size) {
        complete = true;
        break;
      }
      if (Date.now() - started > budgetMs) break;
    }
    if (quotas) {
      try {
        const qd = await hubFetch(cfg, "/api/v1/quotas");
        cache.setQuotas(Array.isArray(qd.accounts) ? qd.accounts : []);
      } catch {}
    }
    cache.setMeta("complete", complete ? "1" : "0");
    if (complete) cache.setMeta("last_refresh_at", Date.now());
    cache.setMeta("last_error", "");
  } catch (err) {
    cache.setMeta("last_error", redactSecrets(err?.message || err, 160));
    throw err;
  } finally {
    cache.refreshRollup();
  }
  return { pulled, pages, complete, ms: Date.now() - started };
}

/** Keys (cache form) of events still waiting for the primary Hub. */
function pendingLocalKeys() {
  return new Set(readSpool().map((e) => localCacheKey(e)));
}

/**
 * Full refresh used by `cusage cache refresh` and alerts: local spool -> cache, Hub -> cache,
 * then drop local rows the Hub has acknowledged.
 */
export async function syncLocalCache(cfg, cache, opts = {}) {
  const spooled = readSpool();
  if (spooled.length) cache.upsertLocalEvents(spooled, deviceMetaFromCfg(cfg));
  const r = await refreshLocalCache(cfg, cache, opts);
  if (r.complete) r.purgedLocal = cache.purgeLocal(pendingLocalKeys());
  cache.refreshRollup();
  return r;
}

async function openCacheForQuery() {
  const file = localCachePath();
  if (!fs.existsSync(file)) {
    const err = new Error("No local cache yet: run `cusage cache refresh` (or `cusage sync`) once while the Hub is reachable");
    err.exitCode = 2;
    throw err;
  }
  return LocalCache.open(file);
}

/** Offline equivalent of GET /api/v1/{summary|providers|breakdown}: same JSON shape + `offline` meta. */
export async function offlineQuery(kind, filters, { by = "account", now = Date.now() } = {}) {
  const t0 = performance.now();
  const cache = await openCacheForQuery();
  try {
    const openMs = performance.now() - t0;
    cache.refreshRollup();
    const t1 = performance.now();
    const summary = cache.summary(filters, now);
    const base = { ok: true, filtersApplied: filters, usdToCny: HUB_USD_TO_CNY, summary };
    let out;
    if (kind === "providers") out = { ...base, providers: cache.providers(filters, now) };
    else if (kind === "breakdown") out = { ok: true, by, filtersApplied: filters, usdToCny: HUB_USD_TO_CNY, summary, rows: cache.breakdown(filters, by, now, { quotas: cache.getQuotas() }) };
    else out = base;
    const queryMs = Math.round((performance.now() - t1) * 100) / 100;
    const st = cache.stats();
    out.offline = { source: "local-cache", queryMs, openMs: Math.round(openMs * 100) / 100, events: st.events, localPending: st.localPending, lastRefreshAt: st.lastRefreshAt, staleSec: st.staleSec, complete: st.complete };
    return out;
  } finally {
    cache.close();
  }
}

function offlineFooter(data) {
  const o = data && data.offline;
  if (!o) return "";
  const when = o.lastRefreshAt ? `${new Date(o.lastRefreshAt).toISOString()} (${fmtAge(o.staleSec)} ago)` : "never";
  const pend = o.localPending ? `, ${o.localPending} local event(s) not yet on the Hub (cost n/a)` : "";
  return `(offline: local cache, ${o.events} event(s), last Hub refresh ${when}${pend}; query ${o.queryMs}ms)`;
}

function fmtAge(sec) {
  if (sec == null) return "?";
  if (sec < 90) return `${sec}s`;
  if (sec < 5400) return `${Math.round(sec / 60)}m`;
  if (sec < 172800) return `${Math.round(sec / 3600)}h`;
  return `${Math.round(sec / 86400)}d`;
}

/** After a sync: keep the cache warm (local rows always; Hub pull when uploaded or stale). Never throws. */
async function maintainCacheAfterSync(cfg, { events, deviceMeta, primaryOk, uploaded }) {
  if (!cacheAutoEnabled(cfg)) return null;
  let cache;
  try {
    cache = await LocalCache.open();
    if (events && events.length) cache.upsertLocalEvents(events, deviceMeta);
    let pull = null;
    if (primaryOk) {
      const last = Number(cache.getMeta("last_refresh_at", "0")) || 0;
      const stale = Date.now() - last > envMs("USAGE_HUB_CACHE_REFRESH_MS", 300000);
      if (uploaded > 0 || stale || cache.getMeta("complete") !== "1") {
        pull = await refreshLocalCache(cfg, cache, { budgetMs: envMs("USAGE_HUB_CACHE_SYNC_BUDGET_MS", 10000), timeoutMs: envMs("USAGE_HUB_CACHE_TIMEOUT_MS", 5000) || 5000 });
        if (pull.complete) cache.purgeLocal(pendingLocalKeys());
      }
    }
    cache.refreshRollup();
    return pull;
  } catch {
    return null;
  } finally {
    if (cache) cache.close();
  }
}

// ---------- Mirror Hubs: independent queues + backoff, never blocking the primary ----------

function normHubUrl(u) {
  return String(u || "").trim().replace(/\/+$/, "");
}

export function mirrorId(url) {
  return `m_${sha256Hex(normHubUrl(url).toLowerCase()).slice(0, 10)}`;
}

/** Display form of a Hub URL: scheme + host + port only (paths/queries/credentials never shown). */
export function displayHubUrl(url) {
  try {
    const u = new URL(String(url));
    return `${u.protocol}//${u.host}`;
  } catch {
    return "(invalid url)";
  }
}

export function listMirrors(cfg = {}) {
  const arr = Array.isArray(cfg?.mirrorHubs) ? cfg.mirrorHubs : [];
  const out = [];
  const seen = new Set([cfg?.hubUrl ? mirrorId(cfg.hubUrl) : ""]);
  for (const m of arr) {
    const url = normHubUrl(typeof m === "string" ? m : m?.url);
    if (!/^https?:\/\/[^\s]+$/i.test(url)) continue;
    const id = mirrorId(url);
    if (seen.has(id)) continue;
    seen.add(id);
    const obj = m && typeof m === "object" ? m : {};
    out.push({ id, url, token: typeof obj.token === "string" && obj.token ? obj.token : cfg.token || "", enabled: obj.enabled !== false });
  }
  return out;
}

function mirrorsDir() {
  return path.join(getConfigPaths().configDir, "mirrors");
}
function mirrorQueuePath(id) {
  return path.join(mirrorsDir(), `${id}.jsonl`);
}
function mirrorStatePath() {
  return path.join(getConfigPaths().configDir, "mirror-state.json");
}
function loadMirrorState() {
  try {
    const s = JSON.parse(fs.readFileSync(mirrorStatePath(), "utf8"));
    return s && typeof s === "object" && !Array.isArray(s) ? s : {};
  } catch {
    return {};
  }
}
function saveMirrorState(s) {
  try {
    ensureConfigDir();
    const p = mirrorStatePath();
    const tmp = `${p}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(s) + "\n", { mode: 0o600 });
    fs.renameSync(tmp, p);
  } catch {}
}

function readEventsFile(p) {
  let text;
  try {
    text = fs.readFileSync(p, "utf8");
  } catch {
    return { exists: false, events: [], invalid: 0, bytes: 0 };
  }
  const events = [];
  let invalid = 0;
  for (const l of text.split("\n")) {
    if (!l.trim()) continue;
    try {
      const ev = JSON.parse(l);
      if (isSpoolEvent(ev)) events.push(ev);
      else invalid += 1;
    } catch {
      invalid += 1;
    }
  }
  return { exists: true, events, invalid, bytes: Buffer.byteLength(text, "utf8") };
}

/** Compact + cap + atomic replace of an arbitrary event queue file (same rules as the spool). */
function writeEventsFileAtomic(p, events) {
  const c = compactSpoolEvents(events);
  const { events: kept, dropped } = evictOldest(c.events, spoolMaxEvents());
  if (!kept.length) {
    try {
      fs.unlinkSync(p);
    } catch {}
    return { kept: 0, duplicatesRemoved: c.duplicatesRemoved, dropped };
  }
  fs.mkdirSync(path.dirname(p), { recursive: true, mode: 0o700 });
  const tmp = `${p}.${process.pid}.tmp`;
  const fd = fs.openSync(tmp, "w", 0o600);
  try {
    let buf = [];
    for (const e of kept) {
      buf.push(JSON.stringify(e));
      if (buf.length >= 2000) {
        fs.writeSync(fd, buf.join("\n") + "\n");
        buf = [];
      }
    }
    if (buf.length) fs.writeSync(fd, buf.join("\n") + "\n");
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, p);
  return { kept: kept.length, duplicatesRemoved: c.duplicatesRemoved, dropped };
}

export function mirrorBackoffMs(failures) {
  const base = envMs("USAGE_HUB_MIRROR_BACKOFF_MS", 30000);
  const max = envMs("USAGE_HUB_MIRROR_BACKOFF_MAX_MS", 3600000);
  const f = Math.max(1, Math.floor(Number(failures) || 1));
  return Math.min(max, base * 2 ** Math.min(f - 1, 20));
}

/** Append new events to every enabled mirror's own queue (cheap append; compacted at flush / over cap). */
function enqueueMirrors(mirrors, events, state) {
  const valid = (events || []).filter(isSpoolEvent);
  if (!valid.length) return;
  const payload = valid.map((e) => JSON.stringify(e)).join("\n") + "\n";
  for (const m of mirrors) {
    if (!m.enabled) continue;
    const p = mirrorQueuePath(m.id);
    fs.mkdirSync(path.dirname(p), { recursive: true, mode: 0o700 });
    fs.appendFileSync(p, payload, { mode: 0o600 });
    const st = (state[m.id] ||= {});
    st.pendingApprox = Number(st.pendingApprox || 0) + valid.length;
    if (st.pendingApprox > spoolMaxEvents()) {
      const w = writeEventsFileAtomic(p, readEventsFile(p).events);
      st.pendingApprox = w.kept;
      st.dropped = Number(st.dropped || 0) + w.dropped;
    }
  }
}

/** Flush one mirror's queue. Honours its backoff window unless `force`. Never throws. */
async function flushMirror(cfg, m, deviceMeta, state, { force = false, now = Date.now() } = {}) {
  const st = (state[m.id] ||= {});
  const p = mirrorQueuePath(m.id);
  const res = { id: m.id, url: displayHubUrl(m.url), pending: 0, sent: 0, remaining: 0, ok: true, skipped: null, error: null };
  if (!m.enabled) return { ...res, skipped: "disabled" };
  const q = readEventsFile(p);
  const c = compactSpoolEvents(q.events);
  res.pending = c.events.length;
  if (!c.events.length) {
    st.pendingApprox = 0;
    return res;
  }
  if (!force && Number(st.nextAttemptAt || 0) > now) {
    res.remaining = c.events.length;
    res.skipped = "backoff";
    res.retryInMs = Number(st.nextAttemptAt) - now;
    return res;
  }
  const mcfg = { hubUrl: m.url, fallbackHubUrl: "", token: m.token, gzip: cfg.gzip };
  const size = batchSize();
  let sent = 0;
  let error = null;
  st.lastAttemptAt = now;
  for (let i = 0; i < c.events.length; i += size) {
    const chunk = c.events.slice(i, i + size);
    try {
      await hubFetch(mcfg, "/api/v1/ingest", {
        method: "POST",
        body: { device: deviceMeta, events: chunk },
        timeoutMs: envMs("USAGE_HUB_MIRROR_TIMEOUT_MS", 5000) || 5000,
        rateLimitRetries: 0,
      });
      sent = i + chunk.length;
    } catch (err) {
      error = err;
      break;
    }
  }
  const remaining = c.events.slice(sent);
  const w = writeEventsFileAtomic(p, remaining);
  st.pendingApprox = w.kept;
  st.sentTotal = Number(st.sentTotal || 0) + sent;
  res.sent = sent;
  res.remaining = w.kept;
  if (error) {
    st.failures = Number(st.failures || 0) + 1;
    st.nextAttemptAt = Date.now() + mirrorBackoffMs(st.failures);
    st.lastError = redactSecrets(error?.message || error, 160);
    st.lastErrorAt = Date.now();
    res.ok = false;
    res.error = st.lastError;
    res.retryInMs = st.nextAttemptAt - Date.now();
  } else {
    st.failures = 0;
    st.nextAttemptAt = 0;
    st.lastOkAt = Date.now();
  }
  return res;
}

/**
 * Mirror phase of a sync: enqueue the newly scanned events for every mirror, then flush all
 * mirrors concurrently (each bounded by its own timeout/backoff). Runs strictly AFTER the primary
 * Hub upload, so a dead or slow mirror can never delay or fail primary reporting.
 */
export async function dispatchMirrors(cfg, deviceMeta, newEvents, { force = false } = {}) {
  const mirrors = listMirrors(cfg);
  if (!mirrors.length) return [];
  const state = loadMirrorState();
  enqueueMirrors(mirrors, newEvents, state);
  const results = await Promise.all(mirrors.map((m) => flushMirror(cfg, m, deviceMeta, state, { force }).catch((err) => ({ id: m.id, ok: false, error: redactSecrets(err?.message || err, 160) }))));
  for (const id of Object.keys(state)) if (!mirrors.some((m) => m.id === id)) delete state[id];
  saveMirrorState(state);
  return results;
}

export function mirrorStatus(cfg = {}) {
  const state = loadMirrorState();
  const now = Date.now();
  return listMirrors(cfg).map((m) => {
    const st = state[m.id] || {};
    const q = readEventsFile(mirrorQueuePath(m.id));
    const pending = new Set(q.events.map((e) => e.event_key)).size;
    return {
      id: m.id,
      url: displayHubUrl(m.url),
      enabled: m.enabled,
      ownToken: m.token !== cfg.token,
      pending,
      queueBytes: q.bytes,
      failures: Number(st.failures || 0),
      backoffActive: Number(st.nextAttemptAt || 0) > now,
      retryInSec: Number(st.nextAttemptAt || 0) > now ? Math.ceil((Number(st.nextAttemptAt) - now) / 1000) : 0,
      lastOkAt: st.lastOkAt || null,
      lastError: st.lastError || null,
      sentTotal: Number(st.sentTotal || 0),
      dropped: Number(st.dropped || 0),
    };
  });
}

function printMirrorWarnings(results) {
  for (const r of results || []) {
    if (r && r.ok === false) {
      console.error(`MIRROR_WARN: ${r.id} ${r.url || ""} unreachable (${r.error}); ${r.remaining ?? "?"} event(s) queued, retry in ${Math.ceil((r.retryInMs || 0) / 1000)}s`);
    }
  }
}

/** Post-primary phase of `cusage sync`: mirrors + local cache, concurrently, never affecting the exit code. */
async function afterPrimarySync(cfg, ctx) {
  const prevExit = process.exitCode;
  try {
    const [mirrorRes] = await Promise.all([
      dispatchMirrors(cfg, ctx.deviceMeta, ctx.events).catch((err) => [{ id: "?", ok: false, error: redactSecrets(err?.message || err, 160) }]),
      maintainCacheAfterSync(cfg, ctx),
    ]);
    if (!ctx.quiet) printMirrorWarnings(mirrorRes);
  } catch {}
  process.exitCode = prevExit;
}

async function readStdinFirstLine() {
  try {
    return String(fs.readFileSync(0, "utf8")).split(/\r?\n/)[0].trim();
  } catch {
    return "";
  }
}

async function cmdMirrors(args) {
  const action = args[0] && !args[0].startsWith("--") ? args[0] : "status";
  const jsonMode = args.includes("--json");
  const cfg = loadConfig();
  if (!cfg) {
    console.error("Not configured. Run `cusage config --url <hub-url> --token <token>` first.");
    process.exit(1);
  }
  if (action === "status") {
    const st = mirrorStatus(cfg);
    if (jsonMode) return console.log(JSON.stringify({ ok: true, mirrors: st }, null, 2));
    if (!st.length) return console.log("No mirror Hubs configured (cusage mirrors add <url>).");
    for (const m of st) {
      console.log(
        `${m.id}  ${m.url}  ${m.enabled ? "enabled" : "disabled"}  pending=${m.pending}  failures=${m.failures}${m.backoffActive ? ` backoff ${m.retryInSec}s` : ""}  sent=${m.sentTotal}${m.lastError ? `  last error: ${m.lastError}` : ""}`,
      );
    }
    return;
  }
  if (action === "add") {
    const url = normHubUrl(args[1]);
    if (!/^https?:\/\/[^\s]+$/i.test(url)) {
      console.error("Usage: cusage mirrors add <http(s)://hub-url> [--token-stdin]");
      process.exit(1);
    }
    try {
      const u = new URL(url);
      if (u.username || u.password) throw new Error("credentials in URL");
    } catch (err) {
      console.error(`Invalid mirror URL (${redactSecrets(err.message, 80)}).`);
      process.exit(1);
    }
    if (mirrorId(url) === mirrorId(cfg.hubUrl || "")) {
      console.error("That URL is the primary Hub.");
      process.exit(1);
    }
    const entry = { url };
    if (args.includes("--token-stdin")) {
      const t = await readStdinFirstLine();
      if (!t) {
        console.error("--token-stdin: no token on stdin.");
        process.exit(1);
      }
      entry.token = t;
    }
    const list = (Array.isArray(cfg.mirrorHubs) ? cfg.mirrorHubs : []).filter((m) => mirrorId(typeof m === "string" ? m : m?.url) !== mirrorId(url));
    list.push(entry);
    cfg.mirrorHubs = list;
    saveConfig(cfg);
    const id = mirrorId(url);
    if (jsonMode) console.log(JSON.stringify({ ok: true, id, url: displayHubUrl(url) }));
    else console.log(`MIRROR_ADDED: ${id} ${displayHubUrl(url)} (new events are dual-written from the next sync)`);
    return;
  }
  if (action === "rm" || action === "remove") {
    const target = String(args[1] || "");
    const before = Array.isArray(cfg.mirrorHubs) ? cfg.mirrorHubs : [];
    const after = before.filter((m) => {
      const u = typeof m === "string" ? m : m?.url;
      return !(mirrorId(u) === target || normHubUrl(u) === normHubUrl(target));
    });
    if (after.length === before.length) {
      console.error(`No such mirror: ${redactSecrets(target, 80)}`);
      process.exit(1);
    }
    cfg.mirrorHubs = after;
    saveConfig(cfg);
    const id = /^m_[a-f0-9]{10}$/.test(target) ? target : mirrorId(target);
    try {
      fs.unlinkSync(mirrorQueuePath(id));
    } catch {}
    const state = loadMirrorState();
    delete state[id];
    saveMirrorState(state);
    if (jsonMode) console.log(JSON.stringify({ ok: true, removed: id }));
    else console.log(`MIRROR_REMOVED: ${id}`);
    return;
  }
  if (action === "flush") {
    if (!acquireLock()) {
      console.error("Another sync is already running.");
      process.exitCode = 2;
      return;
    }
    try {
      const results = await dispatchMirrors(cfg, deviceMetaFromCfg(cfg), [], { force: args.includes("--force") });
      if (jsonMode) console.log(JSON.stringify({ ok: results.every((r) => r.ok), mirrors: results }, null, 2));
      else if (!results.length) console.log("No mirror Hubs configured.");
      else for (const r of results) console.log(`${r.ok ? "MIRROR_FLUSHED" : "MIRROR_WARN"}: ${r.id} ${r.url} sent=${r.sent} remaining=${r.remaining}${r.skipped ? ` (skipped: ${r.skipped}, retry in ${Math.ceil((r.retryInMs || 0) / 1000)}s)` : ""}${r.error ? ` (${r.error})` : ""}`);
      if (results.some((r) => !r.ok)) process.exitCode = 1;
    } finally {
      releaseLock();
    }
    return;
  }
  console.error("Usage: cusage mirrors <status|add|rm|flush> [--json] [--force] [--token-stdin]");
  process.exit(1);
}

async function cmdCache(args) {
  const action = args[0] && !args[0].startsWith("--") ? args[0] : "status";
  const jsonMode = args.includes("--json");
  if (action === "clear") {
    let removed = 0;
    for (const f of [localCachePath(), `${localCachePath()}-wal`, `${localCachePath()}-shm`]) {
      try {
        fs.unlinkSync(f);
        removed += 1;
      } catch {}
    }
    if (jsonMode) console.log(JSON.stringify({ ok: true, removed }));
    else console.log(`CACHE_CLEARED: ${removed} file(s) removed`);
    return;
  }
  if (action === "status") {
    if (!fs.existsSync(localCachePath())) {
      if (jsonMode) console.log(JSON.stringify({ ok: true, exists: false }));
      else console.log("Local cache: (none yet) — run `cusage cache refresh` while online.");
      return;
    }
    const cache = await LocalCache.open();
    try {
      cache.refreshRollup();
      const st = cache.stats();
      if (jsonMode) console.log(JSON.stringify({ ok: true, exists: true, ...st }, null, 2));
      else {
        console.log(`Local cache:    ${st.events} event(s) (${st.hubEvents} from Hub, ${st.localPending} local pending), ${st.rollupRows} rollup row(s), ${fmtNum(st.bytes)}B`);
        console.log(`Last refresh:   ${st.lastRefreshAt ? `${new Date(st.lastRefreshAt).toISOString()} (${fmtAge(st.staleSec)} ago)` : "never"}${st.complete ? "" : " (incomplete)"}`);
        if (st.lastError) console.log(`Last error:     ${st.lastError}`);
      }
    } finally {
      cache.close();
    }
    return;
  }
  if (action !== "refresh" && action !== "rebuild") {
    console.error("Usage: cusage cache <status|refresh|rebuild|clear> [--json]");
    process.exit(1);
  }
  const cfg = requireHubConfig();
  const cache = await LocalCache.open();
  try {
    if (action === "rebuild") {
      cache.tx(() => {
        cache.db.exec("DELETE FROM usage_events");
        cache.db.exec("DELETE FROM meta WHERE k IN ('since', 'after_key', 'last_refresh_at', 'complete', 'hub_id')");
      });
    }
    const r = await syncLocalCache(cfg, cache, { quotas: true });
    const st = cache.stats();
    if (jsonMode) console.log(JSON.stringify({ ok: true, ...r, stats: st }, null, 2));
    else console.log(`CACHE_REFRESHED: pulled ${r.pulled} row(s) in ${r.pages} page(s) (${r.ms}ms); cache holds ${st.events} event(s), ${st.localPending} local pending`);
  } catch (err) {
    if (jsonMode) console.log(JSON.stringify({ ok: false, error: redactSecrets(err?.message || err, 200) }));
    else console.error(`CACHE_ERROR: ${redactSecrets(err?.message || err, 200)}`);
    process.exitCode = 1;
  } finally {
    cache.close();
  }
}

// === Round 4: budget & quota alert engine (`cusage alert`) with SSRF-safe webhooks ===

export const ALERT_TYPES = ["daily-cost", "monthly-cost", "quota-5h", "quota-7d", "hourly-spike"];
const ALERT_MAX_RULES = 100;

function alertsPath() {
  return path.join(getConfigPaths().configDir, "alerts.json");
}
function alertStatePath() {
  return path.join(getConfigPaths().configDir, "alert-state.json");
}
function writeJsonAtomic0600(p, obj) {
  ensureConfigDir();
  const tmp = `${p}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + "\n", { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, p);
}
export function loadAlertRules() {
  try {
    const d = JSON.parse(fs.readFileSync(alertsPath(), "utf8"));
    const rules = Array.isArray(d?.rules) ? d.rules.map((r) => validateAlertRule(r, { keepId: true })).filter((v) => v.ok).map((v) => v.rule) : [];
    return { version: 1, rules };
  } catch {
    return { version: 1, rules: [] };
  }
}
function loadAlertState() {
  try {
    const s = JSON.parse(fs.readFileSync(alertStatePath(), "utf8"));
    return s && typeof s === "object" && s.entries && typeof s.entries === "object" ? s : { version: 1, entries: {} };
  } catch {
    return { version: 1, entries: {} };
  }
}

function cleanLabel(v, max = 60) {
  return String(v ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, max);
}

/** Normalize + validate a rule (from CLI flags or alerts.json). Returns { ok, rule } or { ok:false, error }. */
export function validateAlertRule(input, { keepId = false } = {}) {
  const r = input && typeof input === "object" ? input : {};
  const type = String(r.type || "").trim().toLowerCase();
  if (!ALERT_TYPES.includes(type)) return { ok: false, error: `--type must be one of ${ALERT_TYPES.join(", ")}` };
  const num = (v) => (v === "" || v == null ? NaN : Number(v));
  const rule = { id: "", type, name: cleanLabel(r.name), cooldownMin: 60 };
  const cd = r.cooldownMin ?? r.cooldown;
  if (cd != null && cd !== "") {
    const c = num(cd);
    if (!Number.isFinite(c) || c < 0 || c > 10080) return { ok: false, error: "--cooldown must be 0..10080 minutes" };
    rule.cooldownMin = Math.round(c * 100) / 100;
  }
  if (type === "daily-cost" || type === "monthly-cost") {
    const t = num(r.threshold);
    if (!Number.isFinite(t) || t <= 0 || t > 1e7) return { ok: false, error: "--threshold must be a USD amount > 0" };
    rule.threshold = t;
  } else if (type === "quota-5h" || type === "quota-7d") {
    const t = num(r.threshold);
    if (!Number.isFinite(t) || t <= 0 || t > 100) return { ok: false, error: "--threshold must be a percentage in (0, 100]" };
    rule.threshold = t;
  } else {
    const f = r.factor == null || r.factor === "" ? 3 : num(r.factor);
    if (!Number.isFinite(f) || f < 1.1 || f > 1000) return { ok: false, error: "--factor must be 1.1..1000" };
    const metric = String(r.metric || "cost").toLowerCase();
    if (metric !== "cost" && metric !== "tokens") return { ok: false, error: "--metric must be cost or tokens" };
    const m = r.min == null || r.min === "" ? (metric === "cost" ? 1 : 100000) : num(r.min);
    if (!Number.isFinite(m) || m < 0) return { ok: false, error: "--min must be >= 0" };
    Object.assign(rule, { factor: f, metric, min: m, threshold: f });
  }
  const account = cleanLabel(r.account, 160);
  if (account) rule.account = account;
  const prov = hubNormalizeProvider(r.provider);
  if (prov) rule.provider = prov;
  if (keepId && /^r_[a-f0-9]{6,16}$/.test(String(r.id || ""))) rule.id = r.id;
  else rule.id = `r_${crypto.randomBytes(4).toString("hex")}`;
  if (Number.isFinite(Number(r.createdAt))) rule.createdAt = Number(r.createdAt);
  return { ok: true, rule };
}

function quotaMatches(rule, q) {
  if (rule.provider) {
    const qp = hubNormalizeProvider(q.provider) || String(q.provider || "").toLowerCase();
    if (qp !== rule.provider) return false;
  }
  if (rule.account) {
    const want = rule.account.toLowerCase();
    const ids = [q.account_id, q.account_label, ...(Array.isArray(q.aliases) ? q.aliases : [])].filter(Boolean).map((x) => String(x).toLowerCase());
    if (!ids.includes(want)) return false;
  }
  return true;
}

/**
 * Observations for one rule. `ctx.totals(fromTs, toTs, {provider, account})` -> { cost, tokens, requests }
 * (Hub-identical numbers from the local cache); `ctx.quotas` -> sanitized quota accounts or null.
 */
export function computeAlertObservations(rule, ctx) {
  const now = ctx.now ?? Date.now();
  const filt = { provider: rule.provider || "", account: rule.account || "" };
  if (rule.type === "daily-cost" || rule.type === "monthly-cost") {
    const b = hubTimeBounds({ range: rule.type === "daily-cost" ? "today" : "month" }, now);
    const t = ctx.totals(b.fromTs, b.toTs, filt);
    const scope = [rule.provider, rule.account].filter(Boolean).join("/") || "all";
    return [{ subject: `${rule.type === "daily-cost" ? "today" : "month"}:${scope}`, value: t.cost, unit: "USD" }];
  }
  if (rule.type === "quota-5h" || rule.type === "quota-7d") {
    if (!Array.isArray(ctx.quotas)) return [];
    const field = rule.type === "quota-5h" ? "five_hour_pct" : "seven_day_pct";
    const out = [];
    for (const q of ctx.quotas) {
      if (!q || !quotaMatches(rule, q)) continue;
      const v = q[field];
      if (v == null || !Number.isFinite(Number(v))) continue;
      out.push({ subject: `${q.account_label || q.account_id || "?"}${q.provider ? ` (${q.provider})` : ""}`, value: Number(v), unit: "%" });
    }
    return out;
  }
  // hourly-spike: last 60 min vs the average hour of the 24h before it.
  const last = ctx.totals(now - 3600000 + 1, now, filt);
  const prev = ctx.totals(now - 25 * 3600000 + 1, now - 3600000, filt);
  const pick = (t) => (rule.metric === "tokens" ? t.tokens : t.cost);
  const baseline = Math.round((pick(prev) / 24) * 1e6) / 1e6;
  const value = pick(last);
  return [{
    subject: `last-hour:${[rule.provider, rule.account].filter(Boolean).join("/") || "all"}`,
    value,
    unit: rule.metric === "tokens" ? "tokens" : "USD",
    baselinePerHour: baseline,
    ratio: baseline > 0 ? Math.round((value / baseline) * 100) / 100 : null,
  }];
}

/** Which observations breach the rule (pure). */
export function evaluateAlertRule(rule, observations) {
  const out = [];
  for (const o of observations || []) {
    let breach = false;
    if (rule.type === "hourly-spike") breach = o.value >= rule.min && o.value > 0 && (o.baselinePerHour <= 0 || o.value >= rule.factor * o.baselinePerHour);
    else breach = Number(o.value) >= rule.threshold;
    if (!breach) continue;
    const severity = rule.type.startsWith("quota-") ? (o.value >= 95 ? "critical" : "warning") : rule.type === "hourly-spike" ? "warning" : o.value >= rule.threshold * 1.5 ? "critical" : "warning";
    const fmt = (v) => (o.unit === "USD" ? `$${Number(v) !== 0 && Math.abs(Number(v)) < 1 ? Number(v).toFixed(4) : Number(v).toFixed(2)}` : o.unit === "%" ? `${Math.round(Number(v) * 10) / 10}%` : fmtNum(v));
    const message =
      rule.type === "hourly-spike"
        ? `${o.subject}: ${fmt(o.value)} in the last hour vs ${fmt(o.baselinePerHour)}/h baseline (${o.ratio == null ? "new" : `${o.ratio}x`}, factor ${rule.factor})`
        : `${o.subject}: ${fmt(o.value)} >= ${fmt(rule.threshold)}`;
    out.push({ ruleId: rule.id, type: rule.type, name: rule.name || "", subject: o.subject, value: o.value, threshold: rule.threshold, unit: o.unit, severity, message, ...(rule.type === "hourly-spike" ? { baselinePerHour: o.baselinePerHour, ratio: o.ratio } : {}) });
  }
  return out;
}

/**
 * Rule-level de-duplication: a (rule, subject) pair fires once, then stays quiet for the rule's
 * cooldown even if it flaps. An alert whose webhook delivery failed is retried on the next check.
 */
export function applyAlertCooldown(breaches, state, { now = Date.now(), rules = [] } = {}) {
  const entries = { ...(state?.entries || {}) };
  const byId = new Map(rules.map((r) => [r.id, r]));
  const results = [];
  const seen = new Set();
  for (const b of breaches) {
    const key = `${b.ruleId}|${b.subject}`;
    seen.add(key);
    const rule = byId.get(b.ruleId) || { cooldownMin: 60 };
    const cdMs = Number(rule.cooldownMin ?? 60) * 60000;
    const e = entries[key] ? { ...entries[key] } : null;
    let status;
    if (!e || now - Number(e.lastFiredAt || 0) >= cdMs) {
      status = "fired";
      entries[key] = { ruleId: b.ruleId, subject: b.subject, firstAt: e?.firstAt || now, lastFiredAt: now, fires: Number(e?.fires || 0) + 1, lastValue: b.value, active: true, pendingWebhook: true };
    } else if (e.pendingWebhook) {
      status = "retry";
      entries[key] = { ...e, lastValue: b.value, active: true };
    } else {
      status = "suppressed";
      entries[key] = { ...e, lastValue: b.value, active: true };
    }
    const cooldownLeftMs = Math.max(0, Number(entries[key].lastFiredAt) + cdMs - now);
    results.push({ ...b, status, fires: entries[key].fires, cooldownLeftSec: Math.ceil(cooldownLeftMs / 1000) });
  }
  const resolved = [];
  for (const [key, e] of Object.entries(entries)) {
    if (seen.has(key)) continue;
    const rule = byId.get(e.ruleId);
    if (!rule) {
      delete entries[key];
      continue;
    }
    if (e.active) resolved.push({ ruleId: e.ruleId, subject: e.subject, lastValue: e.lastValue });
    const cdMs = Number(rule.cooldownMin ?? 60) * 60000;
    if (now - Number(e.lastFiredAt || 0) >= cdMs) delete entries[key];
    else entries[key] = { ...e, active: false, pendingWebhook: false };
  }
  return { results, resolved, state: { version: 1, entries } };
}

// ---------- Webhook: scheme/credential/SSRF checks, DNS pinning, sanitized payload ----------

function parseIPv4(s) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(String(s));
  if (!m) return null;
  const b = m.slice(1).map(Number);
  return b.every((x) => x >= 0 && x <= 255) ? b : null;
}
function parseIPv6(s) {
  let str = String(s).replace(/^\[|\]$/g, "").split("%")[0].toLowerCase();
  if (!str.includes(":")) return null;
  let tail = [];
  const lastColon = str.lastIndexOf(":");
  const maybeV4 = str.slice(lastColon + 1);
  if (maybeV4.includes(".")) {
    const v4 = parseIPv4(maybeV4);
    if (!v4) return null;
    tail = [(v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]];
    str = str.slice(0, lastColon) + (str[lastColon - 1] === ":" ? ":" : "");
    if (str.endsWith(":") && !str.endsWith("::")) str = str.slice(0, -1);
  }
  const halves = str.split("::");
  if (halves.length > 2) return null;
  const parse = (h) => (h ? h.split(":").map((x) => (/^[0-9a-f]{1,4}$/.test(x) ? parseInt(x, 16) : NaN)) : []);
  const head = parse(halves[0]);
  const back = halves.length === 2 ? parse(halves[1]) : [];
  const fixed = head.length + back.length + tail.length;
  if ([...head, ...back].some((x) => Number.isNaN(x))) return null;
  let words;
  if (halves.length === 2) {
    if (fixed > 7) return null;
    words = [...head, ...new Array(8 - fixed).fill(0), ...back, ...tail];
  } else {
    words = [...head, ...tail];
  }
  return words.length === 8 ? words : null;
}

function v4Blocked(b) {
  const [a, c] = b;
  return (
    a === 0 || a === 10 || a === 127 || a >= 224 ||
    (a === 100 && c >= 64 && c <= 127) ||
    (a === 169 && c === 254) ||
    (a === 172 && c >= 16 && c <= 31) ||
    (a === 192 && c === 168) ||
    (a === 192 && c === 0 && (b[2] === 0 || b[2] === 2)) ||
    (a === 192 && c === 88 && b[2] === 99) ||
    (a === 198 && (c === 18 || c === 19)) ||
    (a === 198 && c === 51 && b[2] === 100) ||
    (a === 203 && c === 0 && b[2] === 113)
  );
}

/** True for loopback / private / link-local / CGNAT / multicast / reserved / documentation addresses (v4 & v6). */
export function isBlockedIp(ip) {
  const v4 = parseIPv4(ip);
  if (v4) return v4Blocked(v4);
  const w = parseIPv6(ip);
  if (!w) return true; // unparseable: refuse
  const embedded = (hi, lo) => [hi >> 8, hi & 255, lo >> 8, lo & 255];
  if (w.every((x) => x === 0)) return true; // ::
  if (w.slice(0, 7).every((x) => x === 0) && w[7] === 1) return true; // ::1
  if (w.slice(0, 5).every((x) => x === 0) && w[5] === 0xffff) return v4Blocked(embedded(w[6], w[7])); // ::ffff:a.b.c.d
  if (w.slice(0, 6).every((x) => x === 0)) return true; // deprecated IPv4-compatible ::a.b.c.d
  if (w[0] === 0x64 && w[1] === 0xff9b && w.slice(2, 6).every((x) => x === 0)) return v4Blocked(embedded(w[6], w[7])); // NAT64
  if (w[0] === 0x2002) return v4Blocked(embedded(w[1], w[2])); // 6to4
  if ((w[0] & 0xfe00) === 0xfc00) return true; // fc00::/7 ULA
  if ((w[0] & 0xffc0) === 0xfe80 || (w[0] & 0xffc0) === 0xfec0) return true; // link-local / site-local
  if ((w[0] & 0xff00) === 0xff00) return true; // multicast
  if (w[0] === 0x2001 && w[1] === 0x0db8) return true; // documentation
  if (w[0] === 0x0100 && w.slice(1, 4).every((x) => x === 0)) return true; // discard
  return false;
}

const BLOCKED_HOST_SUFFIXES = [".localhost", ".local", ".internal", ".home.arpa", ".lan", ".intranet", ".corp"];

export function webhookAllowlist(cfg = null) {
  const raw = [process.env.USAGE_HUB_ALERT_WEBHOOK_ALLOW || "", ...(Array.isArray(cfg?.alertWebhookAllow) ? cfg.alertWebhookAllow : [])].join(",");
  return new Set(raw.split(",").map((x) => x.trim().toLowerCase()).filter(Boolean));
}

function hostAllowlisted(u, allow) {
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  const port = u.port || (u.protocol === "https:" ? "443" : "80");
  return allow.has(`${host}:${port}`) || allow.has(`[${host}]:${port}`) || allow.has(host);
}

/**
 * Static webhook URL policy: http(s) only, https unless the host:port is explicitly allow-listed,
 * no userinfo, no literal private/loopback/metadata IPs, no internal-only hostnames.
 */
export function validateWebhookUrl(raw, { allow = webhookAllowlist() } = {}) {
  const s = String(raw ?? "").trim();
  if (!s || s.length > 2048) return { ok: false, code: "E_WEBHOOK_URL", error: "webhook URL is empty or too long" };
  let u;
  try {
    u = new URL(s);
  } catch {
    return { ok: false, code: "E_WEBHOOK_URL", error: "webhook URL is not a valid absolute URL" };
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") return { ok: false, code: "E_WEBHOOK_SCHEME", error: `scheme ${u.protocol.replace(/:$/, "")} is not allowed (https only)` };
  if (u.username || u.password) return { ok: false, code: "E_WEBHOOK_CREDENTIALS", error: "credentials in the webhook URL are not allowed" };
  const allowlisted = hostAllowlisted(u, allow);
  if (u.protocol === "http:" && !allowlisted) return { ok: false, code: "E_WEBHOOK_SCHEME", error: "plain http is only allowed for allow-listed hosts (USAGE_HUB_ALERT_WEBHOOK_ALLOW)" };
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (!allowlisted) {
    if (parseIPv4(host) || host.includes(":")) {
      if (isBlockedIp(host)) return { ok: false, code: "E_WEBHOOK_PRIVATE", error: "webhook target is a private, loopback, link-local or reserved address" };
    } else if (host === "localhost" || BLOCKED_HOST_SUFFIXES.some((x) => host.endsWith(x)) || !host.includes(".")) {
      return { ok: false, code: "E_WEBHOOK_PRIVATE", error: "webhook target is an internal-only hostname" };
    }
  }
  return { ok: true, url: u, allowlisted, target: `${u.protocol}//${u.host}` };
}

export function maskEmail(s) {
  return String(s ?? "").replace(/([A-Za-z0-9._%+-])[A-Za-z0-9._%+-]*@([A-Za-z0-9.-]+\.[A-Za-z]{2,})/g, (_, first, dom) => `${first}***@${dom}`);
}
function scrubAlertText(s, max = 200) {
  return maskEmail(redactSecrets(s, max * 2)).slice(0, max);
}

/** Sanitized alert payload: no tokens, no full emails, no paths, no device names. */
export function buildAlertPayload(results, { deviceId = "", now = Date.now() } = {}) {
  return {
    source: "usagehub-cli",
    version: 1,
    sentAt: new Date(now).toISOString(),
    device: deviceId ? sha256Hex(String(deviceId)).slice(0, 12) : "",
    alerts: results.map((r) => ({
      rule: r.ruleId,
      type: r.type,
      name: scrubAlertText(r.name, 60),
      severity: r.severity,
      status: r.status,
      subject: scrubAlertText(r.subject, 120),
      value: Number.isFinite(Number(r.value)) ? Math.round(Number(r.value) * 1e6) / 1e6 : null,
      threshold: Number.isFinite(Number(r.threshold)) ? Number(r.threshold) : null,
      unit: r.unit,
      message: scrubAlertText(r.message, 200),
    })),
  };
}

/**
 * POST JSON to a validated webhook. DNS answers are checked inside the socket's own lookup
 * (pinning: the address that was validated is the one connected to — no DNS-rebinding window).
 * No redirects, bounded time and response size. Never throws.
 */
export async function postWebhook(rawUrl, payload, { timeoutMs = envMs("USAGE_HUB_ALERT_WEBHOOK_TIMEOUT_MS", 5000) || 5000, secret = process.env.USAGE_HUB_ALERT_WEBHOOK_SECRET || "", allow = webhookAllowlist() } = {}) {
  const started = Date.now();
  const v = validateWebhookUrl(rawUrl, { allow });
  if (!v.ok) return { ok: false, code: v.code, error: v.error, ms: 0 };
  const u = v.url;
  const body = Buffer.from(JSON.stringify(payload), "utf8");
  const headers = { "Content-Type": "application/json", "Content-Length": String(body.length), "User-Agent": "usagehub-cli-alerts/1", "X-UsageHub-Event": "alert" };
  if (secret) headers["X-UsageHub-Signature"] = `sha256=${crypto.createHmac("sha256", secret).update(body).digest("hex")}`;
  const lookup = (hostname, options, cb) => {
    dns.lookup(hostname, { all: true, family: options?.family || 0 }, (err, addrs) => {
      if (err) return cb(err);
      const list = Array.isArray(addrs) ? addrs : [];
      if (!list.length) return cb(Object.assign(new Error("no DNS answer"), { code: "ENOTFOUND" }));
      if (!v.allowlisted && list.some((a) => isBlockedIp(a.address))) {
        return cb(Object.assign(new Error("webhook host resolves to a private/loopback/reserved address"), { code: "E_WEBHOOK_PRIVATE" }));
      }
      if (options?.all) return cb(null, list);
      return cb(null, list[0].address, list[0].family);
    });
  };
  const mod = u.protocol === "https:" ? https : http;
  return await new Promise((resolve) => {
    let done = false;
    const finish = (r) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ ms: Date.now() - started, ...r });
    };
    const req = mod.request(
      { protocol: u.protocol, hostname: u.hostname.replace(/^\[|\]$/g, ""), port: u.port || undefined, path: `${u.pathname}${u.search}`, method: "POST", headers, lookup, agent: false, servername: parseIPv4(u.hostname) || u.hostname.includes(":") ? undefined : u.hostname },
      (res) => {
        let seen = 0;
        res.on("data", (c) => {
          seen += c.length;
          if (seen > 16384) res.destroy();
        });
        const status = res.statusCode || 0;
        const end = () => {
          if (status >= 300 && status < 400) finish({ ok: false, status, code: "E_WEBHOOK_REDIRECT", error: `redirect (HTTP ${status}) not followed` });
          else if (status >= 200 && status < 300) finish({ ok: true, status });
          else finish({ ok: false, status, code: "E_WEBHOOK_HTTP", error: `HTTP ${status}` });
        };
        res.on("end", end);
        res.on("close", end);
        res.on("error", end);
      },
    );
    const timer = setTimeout(() => {
      req.destroy(Object.assign(new Error(`timed out after ${timeoutMs}ms`), { code: "E_WEBHOOK_TIMEOUT" }));
    }, timeoutMs);
    req.on("error", (err) => finish({ ok: false, code: err?.code && String(err.code).startsWith("E_WEBHOOK") ? err.code : err?.code === "E_WEBHOOK_TIMEOUT" ? "E_WEBHOOK_TIMEOUT" : "E_WEBHOOK_NETWORK", error: redactSecrets(err?.message || err, 160) }));
    req.end(body);
  });
}

function fmtRuleLine(r) {
  const scope = [r.provider && `provider=${r.provider}`, r.account && `account=${maskEmail(r.account)}`].filter(Boolean).join(" ");
  const cond =
    r.type === "hourly-spike"
      ? `last hour >= ${r.factor}x baseline and >= ${r.metric === "tokens" ? fmtNum(r.min) + " tokens" : `$${r.min}`}`
      : r.type.startsWith("quota-")
        ? `>= ${r.threshold}%`
        : `>= $${r.threshold}`;
  return `${r.id}  ${padR(r.type, 13)} ${cond}  cooldown ${r.cooldownMin}m${scope ? `  ${scope}` : ""}${r.name ? `  "${r.name}"` : ""}`;
}

async function cmdAlert(args) {
  const action = args[0] && !args[0].startsWith("--") ? args[0] : "list";
  const jsonMode = args.includes("--json");
  const doc = loadAlertRules();
  if (action === "list") {
    if (jsonMode) return console.log(JSON.stringify({ ok: true, rules: doc.rules }, null, 2));
    if (!doc.rules.length) return console.log("No alert rules. Example: cusage alert add --type quota-5h --threshold 80");
    for (const r of doc.rules) console.log(fmtRuleLine(r));
    return;
  }
  if (action === "add") {
    const v = validateAlertRule({
      type: optValue(args, "--type"),
      threshold: optValue(args, "--threshold"),
      cooldown: optValue(args, "--cooldown", null),
      account: optValue(args, "--account"),
      provider: optValue(args, "--provider"),
      factor: optValue(args, "--factor"),
      min: optValue(args, "--min"),
      metric: optValue(args, "--metric"),
      name: optValue(args, "--name"),
      createdAt: Date.now(),
    });
    if (!v.ok) {
      console.error(`ALERT_INVALID: ${v.error}`);
      process.exit(1);
    }
    if (doc.rules.length >= ALERT_MAX_RULES) {
      console.error(`ALERT_INVALID: at most ${ALERT_MAX_RULES} rules`);
      process.exit(1);
    }
    doc.rules.push(v.rule);
    writeJsonAtomic0600(alertsPath(), doc);
    if (jsonMode) console.log(JSON.stringify({ ok: true, rule: v.rule }));
    else console.log(`ALERT_ADDED: ${fmtRuleLine(v.rule)}`);
    return;
  }
  if (action === "rm" || action === "remove") {
    const id = args[1] && !args[1].startsWith("--") ? args[1] : "";
    const all = args.includes("--all");
    const keep = all ? [] : doc.rules.filter((r) => r.id !== id);
    if (!all && keep.length === doc.rules.length) {
      console.error(`ALERT_NOT_FOUND: ${cleanLabel(id, 40) || "(missing id)"}`);
      process.exit(1);
    }
    const removed = doc.rules.length - keep.length;
    writeJsonAtomic0600(alertsPath(), { version: 1, rules: keep });
    const st = loadAlertState();
    for (const [k, e] of Object.entries(st.entries)) if (!keep.some((r) => r.id === e.ruleId)) delete st.entries[k];
    writeJsonAtomic0600(alertStatePath(), st);
    if (jsonMode) console.log(JSON.stringify({ ok: true, removed }));
    else console.log(`ALERT_REMOVED: ${removed} rule(s)`);
    return;
  }
  if (action === "reset") {
    writeJsonAtomic0600(alertStatePath(), { version: 1, entries: {} });
    if (jsonMode) console.log(JSON.stringify({ ok: true }));
    else console.log("ALERT_STATE_RESET: cooldowns cleared");
    return;
  }
  if (action !== "check") {
    console.error("Usage: cusage alert <list|add|rm|check|reset> [--json] [--webhook <url>] [--offline] [--dry-run]");
    process.exit(1);
  }
  return cmdAlertCheck(args, doc);
}

async function cmdAlertCheck(args, doc) {
  const jsonMode = args.includes("--json");
  const offline = args.includes("--offline");
  const dryRun = args.includes("--dry-run");
  const now = Date.now();
  const cfg = loadConfig() || {};
  const webhookRaw = optValue(args, "--webhook") || process.env.USAGE_HUB_ALERT_WEBHOOK || cfg.alertWebhookUrl || "";
  let webhookTarget = null;
  if (args.includes("--webhook") && !optValue(args, "--webhook")) {
    console.error("ALERT_WEBHOOK_REJECTED E_WEBHOOK_URL: --webhook needs a URL");
    process.exit(1);
  }
  if (webhookRaw) {
    const v = validateWebhookUrl(webhookRaw, { allow: webhookAllowlist(cfg) });
    if (!v.ok) {
      if (jsonMode) console.log(JSON.stringify({ ok: false, code: v.code, error: v.error }));
      else console.error(`ALERT_WEBHOOK_REJECTED ${v.code}: ${v.error}`);
      process.exit(1);
    }
    webhookTarget = v.target;
  }
  const rules = doc.rules;
  if (!rules.length) {
    if (jsonMode) console.log(JSON.stringify({ ok: true, rules: 0, breaching: 0, fired: [], suppressed: [], resolved: [] }));
    else console.log("ALERT_OK: no alert rules configured");
    return;
  }
  if (offline && !fs.existsSync(localCachePath())) {
    console.error("ERROR: No local cache yet: run `cusage cache refresh` once while the Hub is reachable");
    process.exit(2);
  }
  const cache = await LocalCache.open();
  let source = offline ? "cache" : "hub";
  let hubError = null;
  try {
    if (!offline) {
      if (!cfg.hubUrl || !cfg.token) {
        source = "cache";
        hubError = "not configured";
      } else {
        try {
          await syncLocalCache(cfg, cache, { budgetMs: 30000, quotas: rules.some((r) => r.type.startsWith("quota-")) });
        } catch (err) {
          source = "cache";
          hubError = redactSecrets(err?.message || err, 160);
        }
      }
    }
    cache.refreshRollup();
    const quotas = cache.getMeta("quotas_at") ? cache.getQuotas() : null;
    const ctx = { now, quotas, totals: (a, b, f) => cache.windowTotals(a, b, f) };
    const breaches = [];
    const notes = [];
    for (const r of rules) {
      if (r.type.startsWith("quota-") && !quotas) {
        notes.push(`${r.id}: no quota data yet`);
        continue;
      }
      breaches.push(...evaluateAlertRule(r, computeAlertObservations(r, ctx)));
    }
    const state = loadAlertState();
    const cd = applyAlertCooldown(breaches, state, { now, rules });
    const toSend = cd.results.filter((x) => x.status === "fired" || x.status === "retry");
    let webhook = webhookTarget ? { target: webhookTarget, attempted: false } : null;
    if (webhook && toSend.length && !dryRun) {
      const payload = buildAlertPayload(toSend, { deviceId: cfg.deviceId || "", now });
      const res = await postWebhook(webhookRaw, payload, { allow: webhookAllowlist(cfg) });
      webhook = { target: webhookTarget, attempted: true, ...res, alerts: toSend.length };
      if (res.ok) for (const x of toSend) if (cd.state.entries[`${x.ruleId}|${x.subject}`]) cd.state.entries[`${x.ruleId}|${x.subject}`].pendingWebhook = false;
    } else if (!webhook) {
      // No webhook: delivery == printing.
      for (const x of toSend) if (cd.state.entries[`${x.ruleId}|${x.subject}`]) cd.state.entries[`${x.ruleId}|${x.subject}`].pendingWebhook = false;
    }
    if (!dryRun) writeJsonAtomic0600(alertStatePath(), cd.state);
    const st = cache.stats();
    const out = {
      ok: true,
      source,
      hubError,
      evaluatedAt: new Date(now).toISOString(),
      cacheStaleSec: st.staleSec,
      rules: rules.length,
      breaching: cd.results.length,
      fired: cd.results.filter((x) => x.status === "fired"),
      retried: cd.results.filter((x) => x.status === "retry"),
      suppressed: cd.results.filter((x) => x.status === "suppressed"),
      resolved: cd.resolved,
      notes,
      webhook,
      dryRun,
    };
    if (cd.results.length) process.exitCode = 3;
    if (jsonMode) {
      console.log(JSON.stringify(out, (k, v) => (k === "subject" || k === "message" ? maskEmail(v) : v), 2));
      return;
    }
    if (hubError) console.error(`ALERT_DEGRADED: Hub unavailable (${hubError}); evaluated from the local cache${st.staleSec != null ? ` (${fmtAge(st.staleSec)} old)` : ""}`);
    for (const x of cd.results) {
      const tag = x.status === "fired" ? "ALERT_FIRED" : x.status === "retry" ? "ALERT_RETRY" : "ALERT_SUPPRESSED";
      const extra = x.status === "suppressed" ? ` (cooldown ${fmtAge(x.cooldownLeftSec)} left)` : "";
      console.log(`${tag} [${x.severity}] ${x.type} ${x.ruleId}${x.name ? ` "${x.name}"` : ""}: ${maskEmail(x.message)}${extra}`);
    }
    for (const x of cd.resolved) console.log(`ALERT_RESOLVED ${x.ruleId}: ${maskEmail(x.subject)}`);
    for (const n of notes) console.log(`ALERT_NOTE ${n}`);
    if (!cd.results.length) console.log(`ALERT_OK: ${rules.length} rule(s) checked, none in breach`);
    if (webhook && webhook.attempted) {
      if (webhook.ok) console.log(`ALERT_WEBHOOK_SENT: ${webhook.alerts} alert(s) -> ${webhook.target} (HTTP ${webhook.status}, ${webhook.ms}ms)`);
      else console.error(`ALERT_WEBHOOK_FAILED ${webhook.code}: ${webhook.error} (alerts kept for retry on the next check)`);
    }
  } finally {
    cache.close();
  }
}

// === Round 4: shell completions (bash / zsh / fish / PowerShell) & zero-leak support bundle ===

const REPORT_FLAGS = ["--range", "--provider", "--client", "--by", "--account", "--device", "--project", "--model", "--cny", "--json", "--offline"];
/** Single source of truth for completions (and the support bundle's command list). */
export const CLI_SPEC = {
  sync: { desc: "Incremental scan and upload", flags: ["--full", "--dry-run", "--json", "--provider", "--include-magpie", "--quiet", "--no-quotas"] },
  quotas: { desc: "Live callable-account quotas", flags: ["--sync", "--json"] },
  "quota-bridge": { desc: "Loopback refresh endpoint", flags: ["--port", "--host"] },
  providers: { desc: "Per-provider summary", flags: ["--range", "--device", "--project", "--account", "--cny", "--json", "--offline"] },
  clients: { desc: "Per-client summary", flags: REPORT_FLAGS },
  summary: { desc: "Cross-device summary", flags: REPORT_FLAGS },
  accounts: { desc: "Per-account usage and quotas", flags: REPORT_FLAGS },
  devices: { desc: "Per-device usage", flags: REPORT_FLAGS },
  projects: { desc: "Per-project usage", flags: REPORT_FLAGS },
  models: { desc: "Per-model usage", flags: REPORT_FLAGS },
  daily: { desc: "Daily timeline (UTC+8)", flags: REPORT_FLAGS },
  daemon: { desc: "Background sync service", subs: ["status", "install", "uninstall", "install-bridge", "uninstall-bridge"], flags: ["--interval", "--port", "--cron", "--unit-dir", "--print-only", "--no-systemctl", "--json"] },
  watch: { desc: "Live terminal dashboard", flags: ["--interval", "--range", "--provider", "--cny", "--once", "--no-color"] },
  report: { desc: "Usage report md/csv/json", flags: ["--range", "--format", "--local", "--output", "--cny"] },
  diff: { desc: "Current vs previous period", flags: ["--range", "--cny", "--json"] },
  "export-bundle": { desc: "Sanitized usage archive", flags: ["--output", "--range", "--source", "--include-spool", "--json"] },
  "verify-bundle": { desc: "Verify a usage archive", flags: ["--json"], files: true },
  doctor: { desc: "Health check", flags: ["--json", "--strict"] },
  spool: { desc: "Offline spool queue", subs: ["status", "compact", "flush"], flags: ["--json"] },
  cache: { desc: "Local offline cache", subs: ["status", "refresh", "rebuild", "clear"], flags: ["--json"] },
  mirrors: { desc: "Mirror Hubs", subs: ["status", "add", "rm", "flush"], flags: ["--json", "--force", "--token-stdin"] },
  alert: { desc: "Budget and quota alerts", subs: ["list", "add", "rm", "check", "reset"], flags: ["--json", "--type", "--threshold", "--cooldown", "--account", "--provider", "--factor", "--min", "--metric", "--name", "--all", "--webhook", "--offline", "--dry-run"] },
  completions: { desc: "Shell completion script", subs: ["bash", "zsh", "fish", "powershell"], flags: [] },
  "support-bundle": { desc: "Redacted diagnostics", flags: ["--json", "--output"] },
  status: { desc: "Config, sources and Hub status", flags: [] },
  config: { desc: "Save client config", flags: ["--url", "--token", "--fallback-url", "--device", "--device-id", "--account", "--codex-account", "--gemini-account", "--scan-dirs", "--codex-dirs", "--gemini-dirs", "--include-magpie", "--no-magpie", "--orca-cli", "--quota-refresh-secret", "--secrets-stdin"] },
  help: { desc: "Show help", flags: [] },
};
export const CLI_FLAG_VALUES = {
  "--range": ["today", "7d", "30d", "month", "90d", "all"],
  "--provider": ["all", "claude", "openai", "gemini", "moonshot", "minimax", "xai", "zhipu"],
  "--client": ["claude-code", "codex", "antigravity", "gemini-cli"],
  "--by": ["provider", "client", "account", "device", "project", "model", "day"],
  "--format": ["md", "csv", "json"],
  "--source": ["local", "hub"],
  "--type": ALERT_TYPES,
  "--metric": ["cost", "tokens"],
};
const CLI_FILE_FLAGS = ["--output", "--unit-dir"];
const CLI_GLOBAL_FLAGS = ["--no-gzip", "--help"];

function shWords(list) {
  return list.join(" ");
}

export function completionScript(shell) {
  const cmds = Object.keys(CLI_SPEC);
  const valueCases = Object.entries(CLI_FLAG_VALUES);
  if (shell === "bash") {
    const lines = [
      "# bash completion for cusage (generated by `cusage completions bash`)",
      "# install: cusage completions bash > ~/.local/share/bash-completion/completions/cusage",
      "_cusage() {",
      "  local cur prev cmd i j subs flags has_sub",
      "  COMPREPLY=()",
      '  cur="${COMP_WORDS[COMP_CWORD]}"',
      '  prev="${COMP_WORDS[COMP_CWORD-1]}"',
      '  cmd=""',
      "  for ((i = 1; i < COMP_CWORD; i++)); do",
      '    case "${COMP_WORDS[i]}" in',
      "      -*) ;;",
      '      *) cmd="${COMP_WORDS[i]}"; break ;;',
      "    esac",
      "  done",
      '  case "$prev" in',
      ...valueCases.map(([f, v]) => `    ${f}) COMPREPLY=($(compgen -W "${shWords(v)}" -- "$cur")); return 0 ;;`),
      `    ${CLI_FILE_FLAGS.join("|")}) COMPREPLY=($(compgen -f -- "$cur")); return 0 ;;`,
      "  esac",
      '  if [[ -z "$cmd" ]]; then',
      `    COMPREPLY=($(compgen -W "${shWords([...cmds, ...CLI_GLOBAL_FLAGS])}" -- "$cur"))`,
      "    return 0",
      "  fi",
      '  subs=""',
      '  flags=""',
      '  case "$cmd" in',
      ...cmds.map((c) => `    ${c}) subs="${shWords(CLI_SPEC[c].subs || [])}"; flags="${shWords(CLI_SPEC[c].flags || [])}" ;;`),
      "  esac",
      "  has_sub=0",
      "  for ((j = i + 1; j < COMP_CWORD; j++)); do",
      '    case "${COMP_WORDS[j]}" in',
      "      -*) ;;",
      "      *) has_sub=1; break ;;",
      "    esac",
      "  done",
      '  if [[ -n "$subs" && $has_sub -eq 0 && "$cur" != -* ]]; then',
      '    COMPREPLY=($(compgen -W "$subs" -- "$cur"))',
      "    return 0",
      "  fi",
      '  if [[ "$cmd" == "verify-bundle" && "$cur" != -* ]]; then',
      '    COMPREPLY=($(compgen -f -- "$cur"))',
      "    return 0",
      "  fi",
      '  COMPREPLY=($(compgen -W "$flags --no-gzip" -- "$cur"))',
      "  return 0",
      "}",
      "complete -F _cusage cusage",
      "",
    ];
    return lines.join("\n");
  }
  if (shell === "zsh") {
    const lines = [
      "#compdef cusage",
      "# zsh completion for cusage (generated by `cusage completions zsh`)",
      "# install: cusage completions zsh > \"${fpath[1]}/_cusage\"  (or: source <(cusage completions zsh))",
      "_cusage() {",
      "  local cur prev cmd i j has_sub",
      "  local -a subs flags",
      '  cur="${words[CURRENT]}"',
      '  prev="${words[CURRENT-1]}"',
      '  cmd=""',
      "  for ((i = 2; i < CURRENT; i++)); do",
      '    case "${words[i]}" in',
      "      -*) ;;",
      '      *) cmd="${words[i]}"; break ;;',
      "    esac",
      "  done",
      '  case "$prev" in',
      ...valueCases.map(([f, v]) => `    ${f}) compadd -- ${shWords(v)}; return ;;`),
      `    ${CLI_FILE_FLAGS.join("|")}) _files; return ;;`,
      "  esac",
      '  if [[ -z "$cmd" ]]; then',
      `    compadd -- ${shWords([...cmds, ...CLI_GLOBAL_FLAGS])}`,
      "    return",
      "  fi",
      "  subs=()",
      "  flags=()",
      '  case "$cmd" in',
      ...cmds.map((c) => `    ${c}) subs=(${shWords(CLI_SPEC[c].subs || [])}); flags=(${shWords(CLI_SPEC[c].flags || [])}) ;;`),
      "  esac",
      "  has_sub=0",
      "  for ((j = i + 1; j < CURRENT; j++)); do",
      '    case "${words[j]}" in',
      "      -*) ;;",
      "      *) has_sub=1; break ;;",
      "    esac",
      "  done",
      '  if (( ${#subs[@]} > 0 && has_sub == 0 )) && [[ "$cur" != -* ]]; then',
      '    compadd -- "${subs[@]}"',
      "    return",
      "  fi",
      '  if [[ "$cmd" == "verify-bundle" && "$cur" != -* ]]; then',
      "    _files",
      "    return",
      "  fi",
      '  compadd -- "${flags[@]}" --no-gzip',
      "}",
      'if [[ "${funcstack[1]}" == "_cusage" ]]; then',
      '  _cusage "$@"',
      "else",
      "  compdef _cusage cusage",
      "fi",
      "",
    ];
    return lines.join("\n");
  }
  if (shell === "fish") {
    const q = (s) => `'${String(s).replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;
    const lines = [
      "# fish completion for cusage (generated by `cusage completions fish`)",
      "# install: cusage completions fish > ~/.config/fish/completions/cusage.fish",
      "complete -c cusage -f",
      "complete -c cusage -l no-gzip -d 'Never gzip upload bodies'",
      ...cmds.map((c) => `complete -c cusage -n '__fish_use_subcommand' -a ${q(c)} -d ${q(CLI_SPEC[c].desc)}`),
    ];
    for (const c of cmds) {
      const spec = CLI_SPEC[c];
      if (spec.subs && spec.subs.length) {
        lines.push(`complete -c cusage -n ${q(`__fish_seen_subcommand_from ${c}; and not __fish_seen_subcommand_from ${spec.subs.join(" ")}`)} -a ${q(spec.subs.join(" "))}`);
      }
      if (spec.files) lines.push(`complete -c cusage -n ${q(`__fish_seen_subcommand_from ${c}`)} -F`);
      for (const f of spec.flags || []) {
        const name = f.replace(/^--/, "");
        const vals = CLI_FLAG_VALUES[f];
        let line = `complete -c cusage -n ${q(`__fish_seen_subcommand_from ${c}`)} -l ${name}`;
        if (vals) line += ` -x -a ${q(vals.join(" "))}`;
        else if (CLI_FILE_FLAGS.includes(f)) line += " -r -F";
        lines.push(line);
      }
    }
    lines.push("");
    return lines.join("\n");
  }
  if (shell === "powershell" || shell === "pwsh") {
    const ps = (s) => `'${String(s).replace(/'/g, "''")}'`;
    const arr = (list) => `@(${list.map(ps).join(", ")})`;
    const lines = [
      "# PowerShell completion for cusage (generated by `cusage completions powershell`)",
      "# install: cusage completions powershell | Out-String | Invoke-Expression   (add to $PROFILE)",
      "Register-ArgumentCompleter -Native -CommandName 'cusage', 'cusage.cmd' -ScriptBlock {",
      "    param($wordToComplete, $commandAst, $cursorPosition)",
      "    $commands = @{",
      ...cmds.map((c) => `        ${ps(c)} = @{ subs = ${arr(CLI_SPEC[c].subs || [])}; flags = ${arr(CLI_SPEC[c].flags || [])} }`),
      "    }",
      "    $values = @{",
      ...valueCases.map(([f, v]) => `        ${ps(f)} = ${arr(v)}`),
      "    }",
      "    $elements = @($commandAst.CommandElements | Where-Object { $_.Extent.EndOffset -lt $cursorPosition } | ForEach-Object { $_.ToString() })",
      "    $prev = ''",
      "    if ($elements.Count -gt 1) { $prev = $elements[-1] }",
      "    $cmd = ''",
      "    $cmdIndex = -1",
      "    for ($i = 1; $i -lt $elements.Count; $i++) {",
      "        if (-not $elements[$i].StartsWith('-')) { $cmd = $elements[$i]; $cmdIndex = $i; break }",
      "    }",
      "    $candidates = @()",
      "    if ($values.ContainsKey($prev)) {",
      "        $candidates = $values[$prev]",
      "    } elseif ($cmd -eq '') {",
      `        $candidates = @($commands.Keys) + ${arr(CLI_GLOBAL_FLAGS)}`,
      "    } elseif ($commands.ContainsKey($cmd)) {",
      "        $spec = $commands[$cmd]",
      "        $hasSub = $false",
      "        for ($j = $cmdIndex + 1; $j -lt $elements.Count; $j++) {",
      "            if (-not $elements[$j].StartsWith('-')) { $hasSub = $true; break }",
      "        }",
      "        if ($spec.subs.Count -gt 0 -and -not $hasSub -and -not $wordToComplete.StartsWith('-')) {",
      "            $candidates = $spec.subs",
      "        } else {",
      "            $candidates = @($spec.flags) + @('--no-gzip')",
      "        }",
      "    }",
      "    $candidates | Where-Object { $_ -like \"$wordToComplete*\" } | Sort-Object -Unique | ForEach-Object {",
      "        [System.Management.Automation.CompletionResult]::new($_, $_, 'ParameterValue', $_)",
      "    }",
      "}",
      "",
    ];
    return lines.join("\r\n");
  }
  return null;
}

async function cmdCompletions(args) {
  const shell = String(args[0] || "").toLowerCase();
  const script = completionScript(shell);
  if (!script) {
    console.error("Usage: cusage completions <bash|zsh|fish|powershell>");
    process.exit(1);
  }
  process.stdout.write(script);
}

// ---------- support-bundle: diagnostics with a scrub pass and a self-check ----------

function modeOf(p) {
  try {
    return (fs.statSync(p).mode & 0o777).toString(8).padStart(4, "0");
  } catch {
    return null;
  }
}

function urlShape(raw) {
  if (!raw) return { set: false };
  try {
    const u = new URL(String(raw));
    const host = u.hostname.replace(/^\[|\]$/g, "");
    const kind = parseIPv4(host) || host.includes(":") ? (isBlockedIp(host) ? "private-ip" : "public-ip") : host === "localhost" ? "localhost" : "hostname";
    return { set: true, scheme: u.protocol.replace(/:$/, ""), port: Number(u.port) || (u.protocol === "https:" ? 443 : 80), hostKind: kind, hasPath: u.pathname !== "/" && u.pathname !== "", hasCredentials: Boolean(u.username || u.password) };
  } catch {
    return { set: true, valid: false };
  }
}

const SB_KNOWN_KEYS = new Set(["hubUrl", "fallbackHubUrl", "token", "readToken", "deviceId", "deviceName", "sourceType", "scanDirs", "codexDirs", "geminiDirs", "includeMagpie", "accountId", "codexAccount", "geminiAccount", "orcaCli", "quotaRefreshSecret", "mirrorHubs", "gzip", "localCache", "alertWebhookUrl", "alertWebhookAllow"]);

/** Config skeleton: which keys are set and their shape — never a value that could identify or authenticate. */
function configSkeleton(cfg) {
  if (!cfg) return { present: false };
  const out = { present: true, keys: {} };
  for (const [k, v] of Object.entries(cfg)) {
    const name = SB_KNOWN_KEYS.has(k) ? k : "(unknown key)";
    let shape;
    if (k === "hubUrl" || k === "fallbackHubUrl" || k === "alertWebhookUrl") shape = urlShape(v);
    else if (k === "token" || k === "readToken" || k === "quotaRefreshSecret") shape = { set: Boolean(v), length: v ? (String(v).length >= 32 ? ">=32" : String(v).length >= 16 ? "16-31" : "<16") : 0 };
    else if (k === "mirrorHubs") shape = { count: Array.isArray(v) ? v.length : 0, withOwnToken: Array.isArray(v) ? v.filter((m) => m && typeof m === "object" && m.token).length : 0, shapes: Array.isArray(v) ? v.slice(0, 10).map((m) => urlShape(typeof m === "string" ? m : m?.url)) : [] };
    else if (Array.isArray(v)) shape = { type: "array", count: v.length };
    else if (typeof v === "boolean") shape = { type: "boolean", value: v };
    else if (v == null) shape = { type: "null" };
    else shape = { type: typeof v, set: v !== "" };
    if (name === "(unknown key)") {
      out.unknownKeys = (out.unknownKeys || 0) + 1;
      continue;
    }
    out.keys[name] = shape;
  }
  return out;
}

/** Literal values that must never appear in a support bundle (secrets + identity strings). */
function sensitiveNeedles(cfg) {
  const needles = [];
  const add = (v, min = 3) => {
    const s = String(v ?? "").trim();
    if (s.length < min || /^\d+$/.test(s)) return;
    needles.push(s);
    const escaped = JSON.stringify(s).slice(1, -1);
    if (escaped !== s) needles.push(escaped);
  };
  if (cfg) {
    add(cfg.token, 6);
    add(cfg.quotaRefreshSecret, 6);
    add(cfg.readToken, 6);
    add(cfg.hubUrl);
    add(cfg.fallbackHubUrl);
    add(cfg.alertWebhookUrl);
    add(cfg.deviceName);
    add(cfg.deviceId);
    for (const m of Array.isArray(cfg.mirrorHubs) ? cfg.mirrorHubs : []) {
      add(typeof m === "string" ? m : m?.url);
      if (m && typeof m === "object") add(m.token, 6);
    }
    for (const u of [cfg.hubUrl, cfg.fallbackHubUrl]) {
      try {
        add(new URL(String(u)).hostname, 4);
      } catch {}
    }
  }
  try {
    add(os.userInfo().username, 3);
  } catch {}
  add(os.hostname(), 3);
  add(getHomeDir(), 2);
  add(process.env.USAGE_HUB_ALERT_WEBHOOK_SECRET, 6);
  add(process.env.QUOTA_REFRESH_SECRET, 6);
  return [...new Set(needles)].sort((a, b) => b.length - a.length);
}

const SB_PATTERNS = [
  ["email", /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g],
  ["ipv4", /\b(?:\d{1,3}\.){3}\d{1,3}\b/g],
  ["ipv6", /\b(?:[0-9a-f]{1,4}:){3,7}[0-9a-f]{1,4}\b|\b[0-9a-f]{1,4}::(?:[0-9a-f]{1,4}:?){0,6}\b|::ffff:[0-9a-f.:]+/gi],
  ["secret", /\b(?:sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16}|ya29\.[A-Za-z0-9._-]+|AIza[0-9A-Za-z_-]{20,}|xox[abp]-[A-Za-z0-9-]+|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})\b/g],
  ["bearer", /\bBearer\s+\S+/gi],
  ["home-path", /(?:\/Users\/|\/home\/|[A-Za-z]:\\\\?Users\\\\?)[^\s"'/\\]+/g],
];

/** Every leak the bundle text would contain (used for the scrub pass and the final self-check). */
export function findSensitive(text, needles = []) {
  const hits = [];
  for (const n of needles) if (n && text.includes(n)) hits.push({ kind: "literal", length: n.length });
  for (const [kind, re] of SB_PATTERNS) {
    re.lastIndex = 0;
    const m = text.match(re);
    if (m) hits.push({ kind, count: m.length });
  }
  return hits;
}

function scrubText(text, needles) {
  let out = text;
  let n = 0;
  for (const s of needles) {
    if (!s) continue;
    const parts = out.split(s);
    if (parts.length > 1) {
      n += parts.length - 1;
      out = parts.join("<redacted>");
    }
  }
  for (const [kind, re] of SB_PATTERNS) {
    out = out.replace(re, () => {
      n += 1;
      return `<redacted:${kind}>`;
    });
  }
  return { text: out, scrubbed: n };
}

export async function buildSupportBundle({ now = Date.now() } = {}) {
  const cfg = loadConfig();
  const paths = getConfigPaths();
  let sqlite = { available: false };
  try {
    const { DatabaseSync } = await loadSqlite();
    const mem = new DatabaseSync(":memory:");
    sqlite = { available: true, version: mem.prepare("SELECT sqlite_version() AS v").get().v };
    mem.close();
  } catch {}
  let scriptHash = null;
  try {
    scriptHash = sha256Hex(fs.readFileSync(fileURLToPath(import.meta.url))).slice(0, 16);
  } catch {}
  const perm = (item, p, want) => {
    const mode = modeOf(p);
    return { item, exists: mode != null, mode, ok: mode == null ? null : (parseInt(mode, 8) & 0o077) === 0, expected: want };
  };
  const sp = spoolStatus();
  let cache = { exists: fs.existsSync(localCachePath()) };
  if (cache.exists) {
    let c;
    try {
      c = await LocalCache.open();
      c.refreshRollup();
      const st = c.stats();
      cache = { exists: true, events: st.events, hubEvents: st.hubEvents, localPending: st.localPending, rollupRows: st.rollupRows, bytes: st.bytes, complete: st.complete, lastRefreshAgeSec: st.staleSec, lastErrorKind: st.lastError ? st.lastError.replace(/ from .*$/, "").slice(0, 40) : null };
    } catch (err) {
      cache = { exists: true, error: "unreadable" };
    } finally {
      if (c) c.close();
    }
  }
  let sources = null;
  try {
    const s = discoverAllSources(cfg || {});
    sources = { claudeDirs: s.claudeDirs.length, codexDirs: s.codexDirs.length, antigravityRoots: s.antigravityRoots.length, geminiCliDirs: s.geminiCliTmpDirs.length, magpieFiles: s.magpieFiles.length };
  } catch {
    sources = { error: "discovery failed" };
  }
  const rules = loadAlertRules().rules;
  const byType = {};
  for (const r of rules) byType[r.type] = (byType[r.type] || 0) + 1;
  const alertState = loadAlertState();
  const unitDir = path.join(getHomeDir(), ".config", "systemd", "user");
  let systemdUnits = 0;
  try {
    systemdUnits = fs.readdirSync(unitDir).filter((f) => f.startsWith("usagehub-")).length;
  } catch {}
  const lk = lockStatus();
  const doc = {
    format: "usagehub-support-bundle",
    version: 1,
    generatedAt: new Date(now).toISOString(),
    runtime: {
      node: process.version,
      sqlite,
      platform: os.platform(),
      release: os.release(),
      arch: os.arch(),
      cpus: os.cpus().length,
      totalMemMB: Math.round(os.totalmem() / 1048576),
      freeMemMB: Math.round(os.freemem() / 1048576),
      utcOffsetMin: -new Date(now).getTimezoneOffset(),
      wsl: Boolean(process.env.WSL_DISTRO_NAME),
    },
    cli: { scriptSha256: scriptHash, commands: Object.keys(CLI_SPEC).length, bundleVersion: BUNDLE_VERSION },
    config: configSkeleton(cfg),
    permissions: [
      perm("configDir", paths.configDir, "0700"),
      perm("config.json", paths.configPath, "0600"),
      perm("spool.jsonl", paths.spoolPath, "0600"),
      perm("cursors.json", paths.cursorsPath, "0600"),
      perm("local-cache.db", localCachePath(), "0600"),
      perm("alerts.json", alertsPath(), "0600"),
      perm("mirror-state.json", mirrorStatePath(), "0600"),
    ],
    spool: {
      events: sp.events,
      uniqueKeys: sp.uniqueKeys,
      duplicates: sp.duplicates,
      invalidLines: sp.invalidLines,
      bytes: sp.bytes,
      maxEvents: sp.maxEvents,
      usagePct: sp.usagePct,
      oldestAgeH: sp.oldestTs ? Math.round(((now - sp.oldestTs) / 3600000) * 10) / 10 : null,
      lifetime: Object.fromEntries(Object.entries(sp.stats || {}).filter(([, v]) => typeof v === "number")),
    },
    lock: { held: lk.held, stale: lk.stale ?? null, ageSec: lk.ageMs != null ? Math.round(lk.ageMs / 1000) : null, ownerAlive: lk.ownerAlive ?? null },
    mirrors: mirrorStatus(cfg || {}).map((m) => ({ id: m.id, enabled: m.enabled, ownToken: m.ownToken, pending: m.pending, failures: m.failures, backoffActive: m.backoffActive, sentTotal: m.sentTotal, dropped: m.dropped, lastOkAgeSec: m.lastOkAt ? Math.round((now - m.lastOkAt) / 1000) : null, lastErrorKind: m.lastError ? (/^HTTP (\d+)/.exec(m.lastError)?.[0] || /^(E[A-Z]+|Timeout)/.exec(m.lastError)?.[0] || "error") : null })),
    cache,
    alerts: { rules: rules.length, byType, trackedEntries: Object.keys(alertState.entries || {}).length, webhookConfigured: Boolean(cfg?.alertWebhookUrl || process.env.USAGE_HUB_ALERT_WEBHOOK) },
    sources,
    daemon: { launchAgentInstalled: os.platform() === "darwin" ? fs.existsSync(paths.launchAgentPath) : null, systemdUnits },
    env: Object.keys(process.env).filter((k) => k.startsWith("USAGE_HUB_")).sort(),
  };
  const needles = sensitiveNeedles(cfg);
  const raw = JSON.stringify(doc, null, 2);
  const { text, scrubbed } = scrubText(raw, needles);
  const final = JSON.parse(text);
  final.privacy = { scrubbed, checks: ["token", "secrets", "email", "ipv4", "ipv6", "username", "hostname", "home-path", "hub-host", "device-name"] };
  const out = JSON.stringify(final, null, 2);
  const leaks = findSensitive(out, needles);
  if (leaks.length) {
    const err = new Error(`support bundle self-check failed (${leaks.map((l) => l.kind).join(", ")})`);
    err.exitCode = 3;
    throw err;
  }
  return final;
}

async function cmdSupportBundle(args) {
  const jsonMode = args.includes("--json");
  const output = optValue(args, "--output");
  const doc = await buildSupportBundle();
  const text = JSON.stringify(doc, null, 2) + "\n";
  if (output) {
    const outFile = path.resolve(output);
    const tmp = `${outFile}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, text, { mode: 0o600 });
    fs.renameSync(tmp, outFile);
    console.error(`SUPPORT_BUNDLE_WRITTEN: ${path.basename(outFile)} (${Buffer.byteLength(text)} bytes, ${doc.privacy.scrubbed} value(s) scrubbed, self-check passed)`);
    return;
  }
  if (jsonMode) {
    process.stdout.write(text);
    return;
  }
  const bad = doc.permissions.filter((p) => p.exists && p.ok === false).map((p) => `${p.item} ${p.mode}`);
  console.log(`UsageHub support bundle (redacted; share freely) — ${doc.generatedAt}`);
  console.log(`Runtime:      node ${doc.runtime.node}, sqlite ${doc.runtime.sqlite.version || "n/a"}, ${doc.runtime.platform} ${doc.runtime.release} ${doc.runtime.arch}, ${doc.runtime.cpus} CPU, ${doc.runtime.totalMemMB}MB RAM`);
  console.log(`Config:       ${doc.config.present ? `${Object.keys(doc.config.keys).length} key(s); hub ${doc.config.keys.hubUrl?.scheme || "-"} (${doc.config.keys.hubUrl?.hostKind || "-"}), token ${doc.config.keys.token?.set ? "set" : "missing"}, mirrors ${doc.config.keys.mirrorHubs?.count || 0}` : "not configured"}`);
  console.log(`Permissions:  ${bad.length ? `TOO OPEN: ${bad.join(", ")}` : "ok (owner-only)"}`);
  console.log(`Spool:        ${doc.spool.events} event(s), ${doc.spool.duplicates} dup, ${doc.spool.invalidLines} invalid, ${doc.spool.usagePct}% of cap`);
  console.log(`Cache:        ${doc.cache.exists ? `${doc.cache.events ?? "?"} event(s), ${doc.cache.localPending ?? 0} local pending, refreshed ${fmtAge(doc.cache.lastRefreshAgeSec)} ago` : "none"}`);
  console.log(`Mirrors:      ${doc.mirrors.length ? doc.mirrors.map((m) => `${m.id} pending=${m.pending} failures=${m.failures}`).join("; ") : "none"}`);
  console.log(`Alerts:       ${doc.alerts.rules} rule(s)`);
  console.log(`Privacy:      ${doc.privacy.scrubbed} value(s) scrubbed; self-check passed (no token, email, IP, username, hostname or paths)`);
  console.log("Full JSON:    cusage support-bundle --json  (or --output <file>)");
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
                                  Manage background periodic sync for non-Claude tools (Codex/Gemini):
                                  macOS LaunchAgent, Linux/WSL2 systemd --user timer (--cron for crontab)
                                  [--unit-dir <dir>] [--print-only] [--no-systemctl] [--json]
  daemon <install-bridge|uninstall-bridge> [--port 18791]
                                  macOS LaunchAgent that keeps \`cusage quota-bridge\` running
  watch [--interval 15] [--range today] [--provider all] [--cny] [--once] [--no-color]
                                  Live ANSI terminal dashboard (totals, provider share bars, 5H/7D quotas, spool)
  report --range <r> --format md|csv|json [--local] [--output <file>] [--cny]
                                  Usage report from the Hub, or --local straight from this machine's logs
  diff [--range today|7d|30d] [--cny] [--json]
                                  Current vs previous period: cost, tokens, cache hit, providers, top models
  export-bundle --output <f> [--range r] [--source local|hub] [--include-spool] [--json]
                                  Sanitized usage archive (gzip) with SHA-256 manifest + version header
  verify-bundle <f> [--json]      Offline check: hashes, unique keys, sums, zero secrets / free text
                                  (exit 0 ok; 10 format 11 version 12 manifest 13 missing 14 hash
                                   15 records 16 schema 17 dup key 18 sum 19 secret 20 content)
  doctor [--json] [--strict]       Health check: config 0600, Hub + fallback, log dirs, spool, lock, orca, daemon
                                  ([PASS]/[WARN]/[FAIL]; exit 1 on any FAIL, 2 on WARN with --strict)
  spool <status|compact|flush> [--json]
                                  Inspect / dedup-compact / upload the offline spool queue
  cache <status|refresh|rebuild|clear> [--json]
                                  Local SQLite offline cache (local-cache.db, WAL): incremental Hub pull + local
                                  pending events; powers --offline on summary/providers/accounts/models/projects/daily
  mirrors <status|add <url> [--token-stdin]|rm <id|url>|flush [--force]> [--json]
                                  Optional mirror Hubs (dual-write): own queue + backoff each, never block the primary
  alert list|add|rm|check|reset [--json]
                                  Budget / quota alerts: add --type daily-cost|monthly-cost --threshold <usd>,
                                  --type quota-5h|quota-7d --threshold <pct> [--account a] [--provider p],
                                  --type hourly-spike [--factor 3] [--min 1] [--metric cost|tokens]; [--cooldown <min>]
                                  check [--offline] [--dry-run] [--webhook <https-url>]  (exit 3 = alerts in breach;
                                  webhook: https only, no private/loopback targets, sanitized JSON, HMAC if
                                  USAGE_HUB_ALERT_WEBHOOK_SECRET is set)
  completions <bash|zsh|fish|powershell>
                                  Print a shell completion script (all commands, subcommands, flags and values)
  support-bundle [--json] [--output <file>]
                                  Redacted diagnostics for bug reports: runtime, permission checks, spool/cache/
                                  mirror metrics, config skeleton — never tokens, emails, IPs, usernames or paths
  status                          Check local config, discovered sources, spool & Hub connectivity
  config --url <u..> --token <t>  Save client config (~/.config/claude-usage-hub/config.json)
                                  [--orca-cli <path>] [--quota-refresh-secret <s>]
                                  [--secrets-stdin]  read token (+ refresh secret) from stdin instead of argv

Global options:
  --no-gzip                              Never gzip upload bodies (default: gzip bodies >= 32KB,
                                         auto-fallback to plain JSON on 415 / old Hubs)

Report options:
  --range <today|7d|30d|month|90d|all>   Time window (default: 30d)
  --provider <all|claude|openai|gemini>  Filter by provider
  --client <name>                        Filter by client (claude-code|codex|antigravity|gemini-cli)
  --by <provider|client|account|device|project|model|day>
  --account <id> | --device <id> | --project <name> | --model <name>
  --cny                                  Display cost in CNY
  --json                                 Output raw JSON
  --offline                              Answer from the local cache (no network; same numbers as the Hub)`);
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
  const argv = process.argv.slice(2);
  if (argv.includes("--no-gzip")) setGzipDisabled(true);
  const [cmd = "summary", ...rest] = argv.filter((a) => a !== "--no-gzip");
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
    else if (cmd === "spool") await cmdSpool(rest);
    else if (cmd === "doctor") await cmdDoctor(rest);
    else if (cmd === "watch") await cmdWatch(rest);
    else if (cmd === "report") await cmdReportExport(rest);
    else if (cmd === "diff") await cmdDiff(rest);
    else if (cmd === "export-bundle") await cmdExportBundle(rest);
    else if (cmd === "verify-bundle") await cmdVerifyBundle(rest);
    else if (cmd === "cache") await cmdCache(rest);
    else if (cmd === "completions" || cmd === "completion") await cmdCompletions(rest);
    else if (cmd === "support-bundle") await cmdSupportBundle(rest);
    else if (cmd === "alert" || cmd === "alerts") await cmdAlert(rest);
    else if (cmd === "mirrors") await cmdMirrors(rest);
    else if (cmd === "config") await cmdConfig(rest);
    else if (cmd === "-h" || cmd === "--help" || cmd === "help") printHelp();
    else {
      console.error(`Unknown command: ${cmd}`);
      printHelp();
      process.exit(1);
    }
  } catch (err) {
    console.error(`ERROR: ${redactSecrets(err?.message || err, 200)}`);
    process.exit(Number.isInteger(err?.exitCode) ? err.exitCode : 1);
  }
}
