// Shared sandbox / mock-Hub / subprocess helpers for the CLI end-to-end suites.
// Every sandbox lives under os.tmpdir() and is removed by cleanupSandboxes().

import { execFile } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";
import { createUsageHubServer } from "../../src/server.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
export const REPO = path.resolve(here, "..", "..");
export const REPORTER = path.join(REPO, "plugin", "scripts", "usage-reporter.mjs");
export const CHAOS_ORCA = path.join(here, "mock-orca-chaos.mjs");
export const TOKEN = "cli-advanced-token-0123456789";
export const IS_ROOT = typeof process.getuid === "function" && process.getuid() === 0;

const roots = [];
export function tmpDir(prefix = "cuh-adv-") {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  roots.push(d);
  return d;
}
export function cleanupSandboxes() {
  for (const d of roots.splice(0)) {
    try {
      fs.chmodSync(d, 0o700);
    } catch {}
    fs.rmSync(d, { recursive: true, force: true });
  }
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function waitFor(fn, timeoutMs = 10000, stepMs = 25) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await fn()) return true;
    await sleep(stepMs);
  }
  return false;
}

export function claudeLine(tag, i) {
  return JSON.stringify({
    type: "assistant",
    requestId: `req_${tag}_${i}`,
    timestamp: new Date().toISOString(),
    cwd: "/home/coder/orca/projects/demo",
    message: { id: `msg_${tag}_${i}`, model: "claude-opus-5-5", usage: { input_tokens: 10 + (i % 50), output_tokens: 20, cache_read_input_tokens: 5 } },
  });
}

export function claudeLines(tag, from, to) {
  const out = [];
  for (let i = from; i < to; i++) out.push(claudeLine(tag, i));
  return out.join("\n") + "\n";
}

/** A sanitized spool event exactly like the reporter writes (accepted by the real Hub). */
export function spoolEvent(i, { ts = Date.now() - 3600_000 + i, out = 20, key = `evk_${i}` } = {}) {
  return {
    event_key: key,
    ts,
    device_id: "adv-device",
    device_name: "AdvMac",
    source_type: "linux_plugin",
    client: "claude-code",
    provider: "claude",
    account_id: "dev@example.com",
    project: "demo",
    session_id: "s1",
    request_id: `r_${key}`,
    message_id: `m_${key}`,
    raw_model: "claude-opus-5-5",
    input_tokens: 10,
    output_tokens: out,
    cache_read_tokens: 0,
    cache_create_5m_tokens: 0,
    cache_create_1h_tokens: 0,
    thinking_tokens: 0,
  };
}

export function writeSpoolFile(file, events, extraLines = []) {
  fs.writeFileSync(file, [...events.map((e) => JSON.stringify(e)), ...extraLines].join("\n") + "\n", { mode: 0o600 });
}

export function makeSandbox({ hubUrl = "", fallbackHubUrl = "", extraCfg = {}, writeConfig = true, claudeDir = true } = {}) {
  const root = tmpDir();
  const home = path.join(root, "home");
  const cfgDir = path.join(root, "cfg");
  const projDir = path.join(home, ".claude", "projects", "-Users-dev-orca-projects-demo");
  fs.mkdirSync(claudeDir ? projDir : home, { recursive: true });
  fs.mkdirSync(cfgDir, { recursive: true, mode: 0o700 });
  const env = { ...process.env };
  for (const k of Object.keys(env)) {
    if (k.startsWith("USAGE_HUB_") || k.startsWith("MOCK_ORCA_")) delete env[k];
  }
  for (const k of ["CLAUDE_CONFIG_DIR", "CODEX_HOME", "GEMINI_CLI_HOME", "QUOTA_REFRESH_SECRET", "XDG_CONFIG_HOME", "WSL_DISTRO_NAME"]) delete env[k];
  Object.assign(env, {
    USAGE_HUB_HOME: home,
    USAGE_HUB_CONFIG_DIR: cfgDir,
    ORCA_CLI_COMMAND: `${process.execPath} ${CHAOS_ORCA}`,
    MOCK_ORCA_MODE: "ok",
  });
  const cfg = {
    hubUrl,
    fallbackHubUrl,
    token: TOKEN,
    deviceId: "adv-device",
    deviceName: "AdvMac",
    sourceType: "linux_plugin",
    scanDirs: [path.join(home, ".claude")],
    includeMagpie: false,
    ...extraCfg,
  };
  const configPath = path.join(cfgDir, "config.json");
  if (writeConfig) fs.writeFileSync(configPath, JSON.stringify(cfg, null, 2), { mode: 0o600 });
  const sb = {
    root,
    home,
    cfgDir,
    projDir,
    env,
    cfg,
    configPath,
    file: (name = "s1.jsonl") => path.join(projDir, name),
    spoolPath: path.join(cfgDir, "spool.jsonl"),
    lockPath: path.join(cfgDir, "sync.lock"),
    statsPath: path.join(cfgDir, "spool-stats.json"),
    unitDir: path.join(home, ".config", "systemd", "user"),
    setConfig(patch) {
      Object.assign(cfg, patch);
      fs.writeFileSync(configPath, JSON.stringify(cfg, null, 2), { mode: 0o600 });
    },
    spoolLines() {
      try {
        return fs.readFileSync(sb.spoolPath, "utf8").split("\n").filter(Boolean);
      } catch {
        return [];
      }
    },
  };
  return sb;
}

export function runCli(args, env, { timeout = 60000, script = REPORTER, input } = {}) {
  return new Promise((resolve) => {
    const started = Date.now();
    const child = execFile(process.execPath, [script, ...args], { env, encoding: "utf8", timeout, maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({ code: err ? (typeof err.code === "number" ? err.code : 1) : 0, signal: err?.signal || null, stdout, stderr, ms: Date.now() - started });
    });
    if (input != null) child.stdin.end(input);
    else child.stdin.end();
  });
}

export function runCliJson(args, env, opts) {
  return runCli(args, env, opts).then((r) => {
    let json = null;
    try {
      json = JSON.parse(r.stdout);
    } catch {}
    return { ...r, json };
  });
}

/** Programmable mock Hub recording every ingested event_key. */
export async function startMockHub({ mode = "ok", delayMs = 0, handler = null, rejectGzip = 0 } = {}) {
  const hub = { rejectGzip, mode, delayMs, received: [], requests: 0, ingestCalls: 0, quotaPushes: 0, sockets: new Set(), handler };
  const server = http.createServer((req, res) => {
    hub.requests += 1;
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", async () => {
      let buf = Buffer.concat(chunks);
      hub.wireBytes = (hub.wireBytes || 0) + buf.length;
      const gz = /gzip/i.test(String(req.headers["content-encoding"] || ""));
      if (gz) {
        hub.gzipRequests = (hub.gzipRequests || 0) + 1;
        if (hub.rejectGzip) {
          res.writeHead(hub.rejectGzip, { "Content-Type": "application/json" });
          return res.end('{"ok":false,"error":"unsupported_encoding"}');
        }
        buf = zlib.gunzipSync(buf);
      }
      const body = buf.toString("utf8");
      if (hub.handler && (await hub.handler(req, res, body, hub))) return;
      if (hub.mode === "hang") return;
      if (hub.delayMs) await sleep(hub.delayMs);
      if (hub.mode === "503") {
        res.writeHead(503);
        return res.end("maintenance");
      }
      if (hub.mode === "401") {
        res.writeHead(401, { "Content-Type": "application/json" });
        return res.end('{"ok":false,"error":"unauthorized"}');
      }
      if (req.url.startsWith("/api/v1/ingest")) {
        hub.ingestCalls += 1;
        const evs = JSON.parse(body || "{}").events || [];
        for (const e of evs) hub.received.push(e.event_key);
        res.writeHead(200, { "Content-Type": "application/json" });
        return res.end(JSON.stringify({ ok: true, accepted: evs.length }));
      }
      if (req.url.startsWith("/api/v1/quotas/ingest")) hub.quotaPushes += 1;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, accepted: 0, summary: { requests: 0 } }));
    });
  });
  server.on("connection", (s) => {
    hub.sockets.add(s);
    s.on("close", () => hub.sockets.delete(s));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  hub.url = `http://127.0.0.1:${server.address().port}`;
  hub.uniqueReceived = () => new Set(hub.received).size;
  hub.close = () =>
    new Promise((r) => {
      for (const s of hub.sockets) s.destroy();
      server.close(() => r());
    });
  return hub;
}

export async function startRealHub() {
  const dir = tmpDir("cuh-adv-hub-");
  const hub = createUsageHubServer({ dbPath: path.join(dir, "hub.db"), ingestToken: TOKEN, dashboardToken: TOKEN, scanIntervalMs: 0 });
  await new Promise((r) => hub.server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${hub.server.address().port}`;
  return {
    url,
    async requests() {
      const res = await fetch(`${url}/api/v1/summary?range=all`, { headers: { Authorization: `Bearer ${TOKEN}` } });
      return Number((await res.json()).summary.requests);
    },
    close: () =>
      new Promise((r) => {
        hub.server.closeAllConnections?.();
        hub.server.close(() => {
          hub.shutdown?.();
          r();
        });
      }),
  };
}

export async function freePort() {
  const srv = net.createServer();
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const { port } = srv.address();
  await new Promise((r) => srv.close(r));
  return port;
}

export async function deadUrl() {
  return `http://127.0.0.1:${await freePort()}`;
}

export function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === "EPERM";
  }
}

export function counterPids(file) {
  try {
    return fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map(Number);
  } catch {
    return [];
  }
}
