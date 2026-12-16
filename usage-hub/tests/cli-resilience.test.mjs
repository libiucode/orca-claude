// Node 4/5 soak: end-to-end `cusage` CLI, offline spool, cursor/rotation and multi-process
// fault-injection tests. Every test uses an isolated /tmp USAGE_HUB_HOME + config dir and
// local HTTP servers (mock or the real Hub), and cleans up after itself.

import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  createQuotaBridge,
  displayWidth,
  fmtMoney,
  fmtNum,
  padL,
  padR,
  parseOrcaAccountList,
  parseOrcaJsonOutput,
  scanLocalUsage,
} from "../plugin/scripts/usage-reporter.mjs";
import { createUsageHubServer } from "../src/server.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPORTER = path.resolve(__dirname, "..", "plugin", "scripts", "usage-reporter.mjs");
const HOOK = path.resolve(__dirname, "..", "plugin", "scripts", "hook-sync.mjs");
const CHAOS_ORCA = path.resolve(__dirname, "fixtures", "mock-orca-chaos.mjs");
const TOKEN = "cli-resilience-token-0123456789";
const IS_ROOT = typeof process.getuid === "function" && process.getuid() === 0;

const ISOLATED_ENV_KEYS = ["CLAUDE_CONFIG_DIR", "CODEX_HOME", "GEMINI_CLI_HOME"];
const SAVED_ENV = Object.fromEntries(ISOLATED_ENV_KEYS.filter((k) => k in process.env).map((k) => [k, process.env[k]]));
for (const k of ISOLATED_ENV_KEYS) delete process.env[k];

const tmpRoots = [];
after(() => {
  for (const [k, v] of Object.entries(SAVED_ENV)) process.env[k] = v;
  for (const d of tmpRoots) fs.rmSync(d, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, timeoutMs = 10000, stepMs = 50) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await fn()) return true;
    await sleep(stepMs);
  }
  return false;
}

function claudeLine(tag, i, extra = {}) {
  return JSON.stringify({
    type: "assistant",
    requestId: `req_${tag}_${i}`,
    timestamp: new Date().toISOString(),
    cwd: "/home/coder/orca/projects/demo",
    message: {
      id: `msg_${tag}_${i}`,
      model: "claude-opus-5-5",
      usage: { input_tokens: 10 + i, output_tokens: 20 + i, cache_read_input_tokens: 5 },
    },
    ...extra,
  });
}

function claudeLines(tag, from, to) {
  const out = [];
  for (let i = from; i < to; i++) out.push(claudeLine(tag, i));
  return out.join("\n") + "\n";
}

/** Isolated sandbox: fake home with a Claude projects dir, config dir, and env for the CLI. */
function makeSandbox({ hubUrl = "", fallbackHubUrl = "", extraCfg = {}, writeConfig = true } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cuh-node4-"));
  tmpRoots.push(root);
  const home = path.join(root, "home");
  const cfgDir = path.join(root, "cfg");
  const projDir = path.join(home, ".claude", "projects", "-Users-dev-orca-projects-demo");
  fs.mkdirSync(projDir, { recursive: true });
  fs.mkdirSync(cfgDir, { recursive: true });
  const env = { ...process.env };
  for (const k of ["CLAUDE_CONFIG_DIR", "CODEX_HOME", "GEMINI_CLI_HOME", "QUOTA_REFRESH_SECRET", "USAGE_HUB_HOOK_DISABLE"]) delete env[k];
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
    deviceId: "node4-test-device",
    deviceName: "Node4Mac",
    sourceType: "darwin_plugin",
    scanDirs: [path.join(home, ".claude")],
    includeMagpie: false,
    ...extraCfg,
  };
  if (writeConfig) fs.writeFileSync(path.join(cfgDir, "config.json"), JSON.stringify(cfg, null, 2));
  const sb = {
    root,
    home,
    cfgDir,
    projDir,
    env,
    cfg,
    file: (name = "s1.jsonl") => path.join(projDir, name),
    spoolPath: path.join(cfgDir, "spool.jsonl"),
    lockPath: path.join(cfgDir, "sync.lock"),
    cursorsPath: path.join(cfgDir, "cursors.json"),
    setConfig(patch) {
      Object.assign(cfg, patch);
      fs.writeFileSync(path.join(cfgDir, "config.json"), JSON.stringify(cfg, null, 2));
    },
    spoolCount() {
      try {
        return fs.readFileSync(sb.spoolPath, "utf8").split("\n").filter(Boolean).length;
      } catch {
        return 0;
      }
    },
  };
  return sb;
}

function runCli(args, env, { timeout = 30000, script = REPORTER } = {}) {
  return new Promise((resolve) => {
    const started = Date.now();
    execFile(process.execPath, [script, ...args], { env, encoding: "utf8", timeout }, (err, stdout, stderr) => {
      resolve({
        code: err ? (typeof err.code === "number" ? err.code : 1) : 0,
        signal: err?.signal || null,
        stdout,
        stderr,
        ms: Date.now() - started,
      });
    });
  });
}

/** Programmable mock Hub that records every ingested event_key. */
async function startMockHub({ mode = "ok", delayMs = 0, handler = null } = {}) {
  const hub = { mode, delayMs, received: [], requests: 0, ingestCalls: 0, sockets: new Set(), handler };
  const server = http.createServer((req, res) => {
    hub.requests += 1;
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", async () => {
      let buf = Buffer.concat(chunks);
      if (/gzip/i.test(String(req.headers["content-encoding"] || ""))) buf = zlib.gunzipSync(buf);
      const body = buf.toString("utf8");
      if (hub.handler && (await hub.handler(req, res, body, hub))) return;
      if (hub.mode === "hang") return; // never answer
      if (hub.delayMs) await sleep(hub.delayMs);
      if (hub.mode === "503") {
        res.writeHead(503, { "Content-Type": "text/plain" });
        return res.end("maintenance");
      }
      if (hub.mode === "401") {
        res.writeHead(401, { "Content-Type": "application/json" });
        return res.end('{"ok":false,"error":"unauthorized"}');
      }
      if (hub.mode === "html") {
        res.writeHead(200, { "Content-Type": "text/html" });
        return res.end("<html>captive portal</html>");
      }
      if (hub.mode === "stall-body") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.write('{"ok":');
        return; // headers sent, body never finishes
      }
      if (req.url.startsWith("/api/v1/ingest")) {
        hub.ingestCalls += 1;
        const parsed = JSON.parse(body || "{}");
        const evs = Array.isArray(parsed.events) ? parsed.events : [];
        for (const e of evs) hub.received.push(e.event_key);
        res.writeHead(200, { "Content-Type": "application/json" });
        return res.end(JSON.stringify({ ok: true, accepted: evs.length }));
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, accepted: 0, summary: {} }));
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

async function freePort() {
  const srv = net.createServer();
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const { port } = srv.address();
  await new Promise((r) => srv.close(r));
  return port;
}

/** A URL that refuses connections (port bound then released). */
async function deadUrl() {
  return `http://127.0.0.1:${await freePort()}`;
}

async function startRealHub() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cuh-node4-hub-"));
  tmpRoots.push(dir);
  const hub = createUsageHubServer({ dbPath: path.join(dir, "hub.db"), ingestToken: TOKEN, dashboardToken: TOKEN, scanIntervalMs: 0 });
  await new Promise((r) => hub.server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${hub.server.address().port}`;
  return {
    url,
    async requests() {
      const res = await fetch(`${url}/api/v1/summary?range=all`, { headers: { Authorization: `Bearer ${TOKEN}` } });
      const j = await res.json();
      return Number(j.summary.requests);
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

function scanCfg(sb) {
  return { deviceId: "node4-test-device", deviceName: "Node4Mac", scanDirs: [path.join(sb.home, ".claude")] };
}

async function scan(sb, cursors) {
  // Isolate from host CLAUDE_CONFIG_DIR / CODEX_HOME / GEMINI_CLI_HOME during in-process scans.
  const saved = {};
  for (const k of ["CLAUDE_CONFIG_DIR", "CODEX_HOME", "GEMINI_CLI_HOME"]) {
    if (k in process.env) {
      saved[k] = process.env[k];
      delete process.env[k];
    }
  }
  try {
    return await scanLocalUsage(scanCfg(sb), { home: sb.home, cursors });
  } finally {
    for (const [k, v] of Object.entries(saved)) process.env[k] = v;
  }
}

const keysOf = (events) => events.map((e) => e.request_id).sort();

// ---------------------------------------------------------------------------
// A. CLI table rendering & number formatting
// ---------------------------------------------------------------------------

describe("A. table rendering & formatting", () => {
  test("fmtNum covers zero, K/M/B boundaries, 10B+, trillions, negatives and NaN", () => {
    assert.equal(fmtNum(0), "0");
    assert.equal(fmtNum(999), "999");
    assert.equal(fmtNum(1000), "1.0K");
    assert.equal(fmtNum(1_500_000), "1.50M");
    assert.equal(fmtNum(12_345_678_901), "12.35B");
    assert.equal(fmtNum(2.5e12), "2.50T");
    assert.equal(fmtNum(-2500), "-2.5K");
    assert.equal(fmtNum("not-a-number"), "0");
    assert.equal(fmtNum(undefined), "0");
    assert.equal(fmtNum(Infinity), "0");
  });

  test("fmtMoney groups $10,000+ with thousands separators, CNY conversion and bad inputs", () => {
    assert.equal(fmtMoney(0.1234, false, 7.25), "$0.123");
    assert.equal(fmtMoney(99.5, false, 7.25), "$99.500");
    assert.equal(fmtMoney(12345.678, false, 7.25), "$12,345.68");
    assert.equal(fmtMoney(1234567.891, false, 7.25), "$1,234,567.89");
    assert.equal(fmtMoney(10000, true, 7.25), "¥72,500.00");
    assert.equal(fmtMoney(1, true, 0), "¥7.25", "a missing/zero rate falls back to the default");
    assert.equal(fmtMoney(NaN, false, 7.25), "$0.000");
    assert.equal(fmtMoney(-5, false, 7.25), "-$5.000");
  });

  test("displayWidth counts CJK / fullwidth / emoji as 2 columns and combining marks as 0", () => {
    assert.equal(displayWidth("abc"), 3);
    assert.equal(displayWidth("项目"), 4);
    assert.equal(displayWidth("ｆｕｌｌ"), 8);
    assert.equal(displayWidth("🚀x"), 3);
    assert.equal(displayWidth("é"), 1);
    assert.equal(displayWidth(""), 0);
  });

  test("padR truncates over-long CJK / emoji names to the exact column width with an ellipsis", () => {
    const longCjk = "超长的中文项目名称用于测试终端对齐是否正确".repeat(2);
    const cell = padR(longCjk, 32);
    assert.equal(displayWidth(cell), 32);
    assert.ok(cell.trimEnd().endsWith("…"));
    const emoji = padR("🚀".repeat(40), 11);
    assert.ok(displayWidth(emoji) <= 11 && displayWidth(emoji) >= 10);
    assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(emoji), "never splits a surrogate pair");
    assert.equal(padR("short", 8), "short   ");
    assert.equal(padR("中文", 6), "中文  ");
  });

  test("padL right-aligns and never truncates numbers (a cut amount would be a wrong value)", () => {
    assert.equal(padL("$1.000", 10), "    $1.000");
    assert.equal(padL("$12,345.67", 10), "$12,345.67");
    const big = padL("$1,234,567.89", 10);
    assert.ok(big.includes("$1,234,567.89"));
    assert.ok(big.startsWith(" "), "overflowing cells keep a separating space");
  });

  test("control characters in labels never break table rows", () => {
    const cell = padR("evil\nname\twith\u001b[31mcolor", 20);
    assert.ok(!/[\n\t\u001b]/.test(cell));
    assert.equal(displayWidth(cell), 20);
  });
});

// ---------------------------------------------------------------------------
// B. `orca account list --json` parsing resilience
// ---------------------------------------------------------------------------

describe("B. quotas parsing resilience", () => {
  test("parseOrcaJsonOutput tolerates banner lines, BOM and pretty JSON", () => {
    const doc = parseOrcaJsonOutput('﻿warning: update available\n{\n  "ok": true,\n  "result": {}\n}\n');
    assert.equal(doc.ok, true);
  });

  test("parseOrcaJsonOutput rejects empty, HTML, null and scalar output with clear errors", () => {
    assert.throws(() => parseOrcaJsonOutput(""), /empty/);
    assert.throws(() => parseOrcaJsonOutput("   \n"), /empty/);
    assert.throws(() => parseOrcaJsonOutput("<html>502</html>"), /non-JSON|malformed/);
    assert.throws(() => parseOrcaJsonOutput("null"), /non-object/);
    assert.throws(() => parseOrcaJsonOutput("42"), /non-object/);
  });

  test("parseOrcaAccountList returns [] for empty lists, null, arrays and missing rateLimits", () => {
    assert.deepEqual(parseOrcaAccountList({ ok: true, result: { rateLimits: {} } }), []);
    assert.deepEqual(parseOrcaAccountList(null), []);
    assert.deepEqual(parseOrcaAccountList([]), []);
    assert.deepEqual(parseOrcaAccountList({ ok: true, result: null }), []);
  });

  test("partial provider errors / expired accounts map to error status without leaking secrets", () => {
    const recs = parseOrcaAccountList(
      {
        result: {
          rateLimits: {
            claude: { status: "expired", error: "token " + "sk-ant-" + "oat01-ABCDEFGHIJKLMNOP expired" },
            codex: { status: "ok", session: { usedPercent: 50, windowMinutes: 300 } },
            inactiveClaudeAccounts: [{ accountId: "old", rateLimits: { status: "error", error: "refresh failed" } }],
          },
          claude: { activeAccountId: "acct-c" },
          codex: { activeAccountId: "acct-x" },
        },
      },
      { deviceId: "d1", deviceName: "Mac" },
    );
    const claude = recs.find((r) => r.provider === "claude" && r.account_id === "acct-c");
    assert.equal(claude.status, "error");
    assert.equal(claude.error_message, "", "secret-looking error text is dropped entirely");
    assert.equal(recs.find((r) => r.provider === "codex").status, "ok");
    assert.equal(recs.find((r) => r.account_id === "old").error_message, "refresh failed");
    assert.ok(!JSON.stringify(recs).includes("sk-ant"));
  });

  test("unknown provider keys are slug-sanitized and __proto__ cannot pollute or crash", () => {
    const raw = JSON.parse(
      '{"result":{"rateLimits":{"__proto__":{"status":"ok","session":{"usedPercent":1}},"weird key/with spaces!":{"status":"ok","session":{"usedPercent":9}},"' +
        "x".repeat(200) +
        '":{"status":"ok"}}}}',
    );
    const recs = parseOrcaAccountList(raw, { deviceId: "d", deviceName: "Mac" });
    assert.ok(!recs.some((r) => r.provider === "__proto__"));
    const weird = recs.find((r) => r.provider.startsWith("weird"));
    assert.equal(weird.provider, "weird-key-with-spaces");
    assert.equal(weird.group_label, "其他可调用账号");
    assert.ok(recs.every((r) => r.provider.length <= 40));
    assert.equal({}.status, undefined, "Object.prototype untouched");
  });

  test("oversized output: buckets capped at 16 and long labels clipped", () => {
    const buckets = Array.from({ length: 500 }, (_, i) => ({ label: `bucket-${i}-${"y".repeat(100)}`, usedPercent: i % 101 }));
    const recs = parseOrcaAccountList({ result: { rateLimits: { antigravityAccounts: [{ email: "a@b.c", rateLimits: { status: "ok", buckets } }] } } });
    assert.equal(recs.length, 1);
    assert.equal(recs[0].buckets.length, 16);
    assert.ok(recs[0].buckets.every((b) => b.label.length <= 60));
  });

  test("cusage quotas survives an orca CLI that hangs (timeout) and still exits 0", async () => {
    const sb = makeSandbox();
    const r = await runCli(["quotas", "--json"], { ...sb.env, MOCK_ORCA_MODE: "hang", USAGE_HUB_ORCA_TIMEOUT_MS: "400" });
    assert.equal(r.code, 0);
    const j = JSON.parse(r.stdout);
    assert.match(j.orcaError, /timed out after 400ms/);
    assert.deepEqual(j.accounts, []);
    assert.ok(r.ms < 10000);
  });

  test("cusage quotas handles banner-prefixed, garbage, empty, ok:false and crashing orca output", async () => {
    const sb = makeSandbox();
    const banner = await runCli(["quotas", "--json"], { ...sb.env, MOCK_ORCA_MODE: "banner" });
    assert.equal(banner.code, 0);
    const bj = JSON.parse(banner.stdout);
    assert.equal(bj.orcaError, null);
    assert.ok(bj.accounts.some((a) => a.provider === "codex" && a.five_hour_pct === 42));
    assert.ok(bj.accounts.some((a) => a.provider === "futureProvider"), "unknown providers are kept");

    for (const [mode, re] of [
      ["garbage", /non-JSON|malformed/],
      ["empty", /empty output/],
      ["okfalse", /session expired/],
      ["crash", /Command failed|exit/i],
    ]) {
      const r = await runCli(["quotas"], { ...sb.env, MOCK_ORCA_MODE: mode });
      assert.equal(r.code, 0, `${mode} exit code`);
      assert.match(r.stderr, /ORCA_WARN/);
      assert.match(r.stderr, re, mode);
      assert.match(r.stdout, /\(no callable accounts found\)/);
    }
  });

  test("cusage quotas table renders empty list and multiple accounts with aligned columns", async () => {
    const sb = makeSandbox();
    const empty = await runCli(["quotas"], { ...sb.env, MOCK_ORCA_MODE: "empty-list" });
    assert.equal(empty.code, 0);
    assert.match(empty.stdout, /no callable accounts found/);
    const ok = await runCli(["quotas"], sb.env);
    const lines = ok.stdout.split("\n").filter(Boolean);
    assert.match(lines[0], /^GROUP\s+ACCOUNT\s+5H\s+7D\s+MONTH\s+STATUS/);
    assert.ok(lines.some((l) => /dev@example\.com\s+42%\s+7%/.test(l)));
  });
});

// ---------------------------------------------------------------------------
// C. quota-bridge: coalescing, debounce, auth, graceful exit
// ---------------------------------------------------------------------------

describe("C. quota-bridge", () => {
  async function listen(server) {
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    return `http://127.0.0.1:${server.address().port}`;
  }

  test("concurrent refreshes are coalesced into one orca call, then debounced", async () => {
    let collects = 0;
    const { server, refresh } = createQuotaBridge({
      cfg: {},
      minIntervalMs: 60000,
      collect: async () => {
        collects += 1;
        await sleep(100);
        return { records: [{}, {}], orcaError: "" };
      },
      push: async () => ({ accepted: 2 }),
    });
    const results = await Promise.all(Array.from({ length: 8 }, () => refresh()));
    assert.equal(collects, 1);
    assert.equal(results.filter((r) => r.coalesced).length, 7);
    const again = await refresh();
    assert.equal(again.debounced, true);
    assert.equal(collects, 1);
    await refresh({ force: true });
    assert.equal(collects, 2, "?force=1 bypasses the debounce");
    server.close();
  });

  test("auth: missing/wrong secret 401, right secret 200, unknown route 404, healthz 200", async () => {
    const { server } = createQuotaBridge({
      cfg: {},
      secret: "s3cret-value",
      minIntervalMs: 0,
      collect: () => ({ records: [], orcaError: "" }),
      push: async () => ({ accepted: 0 }),
    });
    const base = await listen(server);
    assert.equal((await fetch(`${base}/refresh`, { method: "POST" })).status, 401);
    assert.equal((await fetch(`${base}/refresh`, { method: "POST", headers: { "X-Refresh-Secret": "nope" } })).status, 401);
    assert.equal((await fetch(`${base}/refresh`, { method: "POST", headers: { "X-Refresh-Secret": "s3cret-value" } })).status, 200);
    assert.equal((await fetch(`${base}/nope`)).status, 404);
    assert.equal((await fetch(`${base}/refresh`)).status, 404, "GET /refresh is not allowed");
    assert.equal((await fetch(`${base}/healthz`)).status, 200);
    server.close();
  });

  test("push failures return 502 with a redacted error and are not cached", async () => {
    let calls = 0;
    const { server } = createQuotaBridge({
      cfg: {},
      minIntervalMs: 60000,
      collect: () => ({ records: [], orcaError: "" }),
      push: async () => {
        calls += 1;
        throw new Error("HTTP 503 Authorization: Bearer abcdefSECRET");
      },
    });
    const base = await listen(server);
    const r1 = await fetch(`${base}/refresh`, { method: "POST" });
    assert.equal(r1.status, 502);
    const j = await r1.json();
    assert.ok(!j.error.includes("abcdefSECRET"));
    await fetch(`${base}/refresh`, { method: "POST" });
    assert.equal(calls, 2, "a failed refresh is retried, not debounced");
    server.close();
  });

  test("cusage quota-bridge shuts down gracefully on SIGTERM with exit 0", async () => {
    const sb = makeSandbox({ hubUrl: "http://127.0.0.1:9" });
    const port = await freePort();
    const child = spawn(process.execPath, [REPORTER, "quota-bridge", "--port", String(port)], { env: sb.env });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    assert.ok(await waitFor(() => out.includes("listening"), 8000), out);
    const health = await fetch(`http://127.0.0.1:${port}/healthz`);
    assert.equal(health.status, 200);
    child.kill("SIGTERM");
    const code = await new Promise((r) => child.on("exit", (c) => r(c)));
    assert.equal(code, 0);
    assert.match(out, /SIGTERM received, shutting down/);
  });

  test("cusage quota-bridge reports EADDRINUSE cleanly with exit 1 (no stack trace)", async () => {
    const sb = makeSandbox({ hubUrl: "http://127.0.0.1:9" });
    const blocker = net.createServer();
    await new Promise((r) => blocker.listen(0, "127.0.0.1", r));
    const port = blocker.address().port;
    try {
      const r = await runCli(["quota-bridge", "--port", String(port)], sb.env, { timeout: 10000 });
      assert.equal(r.code, 1);
      assert.match(r.stderr, /QUOTA_BRIDGE_ERROR: cannot listen .*EADDRINUSE/);
      assert.ok(!r.stderr.includes("    at "), "no raw stack trace");
    } finally {
      blocker.close();
    }
  });
});

// ---------------------------------------------------------------------------
// D. Incremental cursors, truncation, rotation (module level)
// ---------------------------------------------------------------------------

describe("D. incremental cursors, truncation & rotation", () => {
  test("incremental scan only returns newly appended lines", async () => {
    const sb = makeSandbox({ writeConfig: false });
    fs.writeFileSync(sb.file(), claudeLines("inc", 0, 3));
    const s1 = await scan(sb, {});
    assert.equal(s1.events.length, 3);
    fs.appendFileSync(sb.file(), claudeLines("inc", 3, 5));
    const s2 = await scan(sb, s1.cursors);
    assert.deepEqual(keysOf(s2.events), ["req_inc_3", "req_inc_4"]);
    const s3 = await scan(sb, s2.cursors);
    assert.equal(s3.events.length, 0);
    assert.equal(s3.stats.filesScanned, 0, "unchanged files are skipped by the cheap pre-check");
  });

  test("a partially written last line is not consumed until its newline arrives", async () => {
    const sb = makeSandbox({ writeConfig: false });
    const line = claudeLine("part", 1);
    fs.writeFileSync(sb.file(), claudeLines("part", 0, 1) + line.slice(0, 40));
    const s1 = await scan(sb, {});
    assert.deepEqual(keysOf(s1.events), ["req_part_0"]);
    fs.appendFileSync(sb.file(), line.slice(40) + "\n");
    const s2 = await scan(sb, s1.cursors);
    assert.deepEqual(keysOf(s2.events), ["req_part_1"]);
  });

  test("file truncation (size < offset) triggers a rescan from offset 0", async () => {
    const sb = makeSandbox({ writeConfig: false });
    fs.writeFileSync(sb.file(), claudeLines("tr", 0, 5));
    const s1 = await scan(sb, {});
    fs.writeFileSync(sb.file(), claudeLines("tr2", 0, 1));
    const s2 = await scan(sb, s1.cursors);
    assert.deepEqual(keysOf(s2.events), ["req_tr2_0"]);
  });

  test("in-place rewrite to a larger file (same inode) is detected by the head fingerprint", async () => {
    const sb = makeSandbox({ writeConfig: false });
    fs.writeFileSync(sb.file(), claudeLines("rw", 0, 2));
    const s1 = await scan(sb, {});
    const fd = fs.openSync(sb.file(), "r+");
    fs.ftruncateSync(fd, 0);
    fs.writeSync(fd, claudeLines("rwnew", 0, 4), 0);
    fs.closeSync(fd);
    const s2 = await scan(sb, s1.cursors);
    assert.deepEqual(keysOf(s2.events), ["req_rwnew_0", "req_rwnew_1", "req_rwnew_2", "req_rwnew_3"]);
  });

  test("log rotation (rename + new bigger file) loses nothing and duplicates nothing", async () => {
    const sb = makeSandbox({ writeConfig: false });
    fs.writeFileSync(sb.file(), claudeLines("rot", 0, 3));
    const s1 = await scan(sb, {});
    assert.equal(s1.events.length, 3);
    // Writer appends two more lines, then the file is rotated before the next scan.
    fs.appendFileSync(sb.file(), claudeLines("rot", 3, 5));
    fs.renameSync(sb.file(), sb.file() + ".1");
    fs.writeFileSync(sb.file(), claudeLines("rotnew", 0, 6));
    const s2 = await scan(sb, s1.cursors);
    assert.deepEqual(keysOf(s2.events), [
      "req_rot_3",
      "req_rot_4",
      "req_rotnew_0",
      "req_rotnew_1",
      "req_rotnew_2",
      "req_rotnew_3",
      "req_rotnew_4",
      "req_rotnew_5",
    ]);
    const s3 = await scan(sb, s2.cursors);
    assert.equal(s3.events.length, 0);
  });

  test("rotation to a new empty file then growth is picked up from 0", async () => {
    const sb = makeSandbox({ writeConfig: false });
    fs.writeFileSync(sb.file(), claudeLines("rz", 0, 2));
    const s1 = await scan(sb, {});
    fs.renameSync(sb.file(), sb.file() + ".old");
    fs.writeFileSync(sb.file(), "");
    const s2 = await scan(sb, s1.cursors);
    assert.equal(s2.events.length, 0);
    fs.appendFileSync(sb.file(), claudeLines("rz2", 0, 2));
    const s3 = await scan(sb, s2.cursors);
    assert.deepEqual(keysOf(s3.events), ["req_rz2_0", "req_rz2_1"]);
  });

  test("invalid UTF-8 bytes and CRLF line endings never make the byte offset drift", async () => {
    const sb = makeSandbox({ writeConfig: false });
    const junk = Buffer.from([0x7b, 0xff, 0xfe, 0xc3, 0x0a]); // "{" + invalid bytes + "\n"
    fs.writeFileSync(sb.file(), Buffer.concat([junk, Buffer.from(claudeLine("u8", 0) + "\r\n")]));
    const s1 = await scan(sb, {});
    assert.deepEqual(keysOf(s1.events), ["req_u8_0"]);
    assert.equal(Object.values(s1.cursors)[0].offset, fs.statSync(sb.file()).size);
    fs.appendFileSync(sb.file(), claudeLine("u8", 1) + "\r\n");
    const s2 = await scan(sb, s1.cursors);
    assert.deepEqual(keysOf(s2.events), ["req_u8_1"]);
  });

  test("legacy cursors ({offset, mtimeMs, size} without inode) are honored without re-sending", async () => {
    const sb = makeSandbox({ writeConfig: false });
    fs.writeFileSync(sb.file(), claudeLines("leg", 0, 2));
    const s1 = await scan(sb, {});
    const legacy = {};
    for (const [k, v] of Object.entries(s1.cursors)) legacy[k] = { offset: v.offset, mtimeMs: v.mtimeMs, size: v.size };
    fs.appendFileSync(sb.file(), claudeLines("leg", 2, 3));
    const s2 = await scan(sb, legacy);
    assert.deepEqual(keysOf(s2.events), ["req_leg_2"]);
    assert.ok(Object.values(s2.cursors)[0].ino > 0, "cursor upgraded with inode");
  });

  test("a single line larger than the read cap is skipped instead of stalling forever", async () => {
    const sb = makeSandbox({ writeConfig: false });
    const prev = process.env.USAGE_HUB_MAX_READ_BYTES;
    process.env.USAGE_HUB_MAX_READ_BYTES = "4096";
    try {
      fs.writeFileSync(sb.file(), "{" + "x".repeat(10000));
      const s1 = await scan(sb, {});
      assert.equal(s1.events.length, 0);
      assert.ok(Object.values(s1.cursors)[0].offset > 0, "cursor moves past the giant line");
      fs.appendFileSync(sb.file(), "\n" + claudeLines("cap", 0, 1));
      let cursors = s1.cursors;
      const got = [];
      for (let i = 0; i < 6; i++) {
        const s = await scan(sb, cursors);
        got.push(...keysOf(s.events));
        cursors = s.cursors;
      }
      assert.deepEqual(got, ["req_cap_0"]);
    } finally {
      if (prev === undefined) delete process.env.USAGE_HUB_MAX_READ_BYTES;
      else process.env.USAGE_HUB_MAX_READ_BYTES = prev;
    }
  });

  test("an unreadable log file is skipped while other files are still scanned", { skip: IS_ROOT && "root ignores file modes" }, async () => {
    const sb = makeSandbox({ writeConfig: false });
    fs.writeFileSync(sb.file("a.jsonl"), claudeLines("ra", 0, 1));
    fs.writeFileSync(sb.file("b.jsonl"), claudeLines("rb", 0, 1));
    fs.chmodSync(sb.file("a.jsonl"), 0o000);
    try {
      const s = await scan(sb, {});
      assert.deepEqual(keysOf(s.events), ["req_rb_0"]);
    } finally {
      fs.chmodSync(sb.file("a.jsonl"), 0o600);
    }
  });

  test("magpie proxy log rotation (usage.jsonl -> usage.jsonl.1) recovers the unread tail", async () => {
    const sb = makeSandbox({ writeConfig: false });
    const mdir = path.join(sb.home, ".config", "magpie");
    fs.mkdirSync(mdir, { recursive: true });
    const mf = path.join(mdir, "usage.jsonl");
    const mline = (i) => JSON.stringify({ t: `2026-12-15T00:00:${String(i).padStart(2, "0")}Z`, agent: "kimi", model: "kimi-k3", in: 100 + i, out: 10 });
    fs.writeFileSync(mf, [0, 1].map(mline).join("\n") + "\n");
    const s1 = await scanLocalUsage(scanCfg(sb), { home: sb.home, includeMagpie: true, cursors: {} });
    assert.equal(s1.events.length, 2);
    fs.appendFileSync(mf, mline(2) + "\n");
    fs.renameSync(mf, mf + ".1");
    fs.writeFileSync(mf, [3, 4, 5].map(mline).join("\n") + "\n");
    const s2 = await scanLocalUsage(scanCfg(sb), { home: sb.home, includeMagpie: true, cursors: s1.cursors });
    assert.deepEqual(s2.events.map((e) => e.input_tokens).sort(), [102, 103, 104, 105]);
  });
});

// ---------------------------------------------------------------------------
// E. `cusage sync` offline spool, replay, fallback, locks (real subprocesses)
// ---------------------------------------------------------------------------

describe("E. sync / spool / fallback / lock fault injection", () => {
  test("Hub down -> events spooled; Hub back -> replayed, spool cleared, 100% idempotent", async () => {
    const real = await startRealHub();
    const sb = makeSandbox({ hubUrl: await deadUrl() });
    try {
      fs.writeFileSync(sb.file(), claudeLines("off", 0, 7));
      const r1 = await runCli(["sync", "--no-quotas"], sb.env);
      assert.equal(r1.code, 1);
      assert.match(r1.stderr, /SYNC_SPOOLED: .*saved 7 event\(s\) for retry/);
      assert.equal(sb.spoolCount(), 7);
      assert.ok(fs.existsSync(sb.cursorsPath), "cursors advance only after the spool is durable");

      // More usage while still offline accumulates (deduplicated) in the spool.
      fs.appendFileSync(sb.file(), claudeLines("off", 7, 9));
      const r2 = await runCli(["sync", "--no-quotas"], sb.env);
      assert.equal(r2.code, 1);
      assert.equal(sb.spoolCount(), 9);

      sb.setConfig({ hubUrl: real.url });
      const r3 = await runCli(["sync", "--no-quotas"], sb.env);
      assert.equal(r3.code, 0, r3.stderr);
      assert.match(r3.stdout, /SYNC_OK: uploaded 9/);
      assert.equal(fs.existsSync(sb.spoolPath), false);
      assert.equal(await real.requests(), 9);

      // Simulated crash-replay: re-inject an old spool; the Hub must not double count.
      const scanAll = await scanLocalUsage(scanCfg(sb), { home: sb.home, cursors: {} });
      fs.writeFileSync(sb.spoolPath, scanAll.events.map((e) => JSON.stringify(e)).join("\n") + "\n");
      const r4 = await runCli(["sync", "--no-quotas"], sb.env);
      assert.equal(r4.code, 0);
      assert.equal(await real.requests(), 9, "replaying the same events is idempotent");
      const r5 = await runCli(["sync", "--no-quotas"], sb.env);
      assert.match(r5.stdout, /SYNC_OK: 0 new events/);
    } finally {
      await real.close();
    }
  });

  test("primary Hub 503 -> fallback Hub receives everything", async () => {
    const primary = await startMockHub({ mode: "503" });
    const fallback = await startMockHub();
    const sb = makeSandbox({ hubUrl: primary.url, fallbackHubUrl: fallback.url });
    try {
      fs.writeFileSync(sb.file(), claudeLines("fb", 0, 4));
      const r = await runCli(["sync", "--no-quotas"], sb.env);
      assert.equal(r.code, 0, r.stderr);
      assert.ok(primary.requests >= 1);
      assert.equal(fallback.uniqueReceived(), 4);
      assert.equal(sb.spoolCount(), 0);
    } finally {
      await primary.close();
      await fallback.close();
    }
  });

  test("primary Hub that never answers times out quickly and fails over", async () => {
    const primary = await startMockHub({ mode: "hang" });
    const fallback = await startMockHub();
    const sb = makeSandbox({ hubUrl: primary.url, fallbackHubUrl: fallback.url });
    try {
      fs.writeFileSync(sb.file(), claudeLines("hang", 0, 3));
      const r = await runCli(["sync", "--no-quotas"], { ...sb.env, USAGE_HUB_HTTP_TIMEOUT_MS: "400" });
      assert.equal(r.code, 0, r.stderr);
      assert.equal(fallback.uniqueReceived(), 3);
      assert.ok(r.ms < 8000, `took ${r.ms}ms`);
    } finally {
      await primary.close();
      await fallback.close();
    }
  });

  test("primary sends headers then stalls the body -> body timeout -> fallback", async () => {
    const primary = await startMockHub({ mode: "stall-body" });
    const fallback = await startMockHub();
    const sb = makeSandbox({ hubUrl: primary.url, fallbackHubUrl: fallback.url });
    try {
      fs.writeFileSync(sb.file(), claudeLines("stall", 0, 2));
      const r = await runCli(["sync", "--no-quotas"], { ...sb.env, USAGE_HUB_HTTP_TIMEOUT_MS: "400" });
      assert.equal(r.code, 0, r.stderr);
      assert.equal(fallback.uniqueReceived(), 2);
      assert.ok(r.ms < 8000);
    } finally {
      await primary.close();
      await fallback.close();
    }
  });

  test("primary returns a 200 HTML captive portal -> treated as failure -> fallback", async () => {
    const primary = await startMockHub({ mode: "html" });
    const fallback = await startMockHub();
    const sb = makeSandbox({ hubUrl: primary.url, fallbackHubUrl: fallback.url });
    try {
      fs.writeFileSync(sb.file(), claudeLines("html", 0, 2));
      const r = await runCli(["sync", "--no-quotas"], sb.env);
      assert.equal(r.code, 0, r.stderr);
      assert.equal(fallback.uniqueReceived(), 2);
    } finally {
      await primary.close();
      await fallback.close();
    }
  });

  test("401 from primary does NOT fail over (token problem) and events are spooled", async () => {
    const primary = await startMockHub({ mode: "401" });
    const fallback = await startMockHub();
    const sb = makeSandbox({ hubUrl: primary.url, fallbackHubUrl: fallback.url });
    try {
      fs.writeFileSync(sb.file(), claudeLines("auth", 0, 2));
      const r = await runCli(["sync", "--no-quotas"], sb.env);
      assert.equal(r.code, 1);
      assert.match(r.stderr, /HTTP 401/);
      assert.equal(fallback.requests, 0);
      assert.equal(sb.spoolCount(), 2);
      assert.ok(!r.stderr.includes(TOKEN));
    } finally {
      await primary.close();
      await fallback.close();
    }
  });

  test("both Hubs down -> SYNC_SPOOLED with exit 1; --quiet stays exit 0", async () => {
    const sb = makeSandbox({ hubUrl: await deadUrl(), fallbackHubUrl: await deadUrl() });
    fs.writeFileSync(sb.file(), claudeLines("both", 0, 2));
    const r = await runCli(["sync", "--no-quotas"], sb.env);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /SYNC_SPOOLED/);
    fs.appendFileSync(sb.file(), claudeLines("both", 2, 3));
    const q = await runCli(["sync", "--quiet", "--no-quotas"], sb.env);
    assert.equal(q.code, 0);
    assert.equal(q.stdout + q.stderr, "");
    assert.equal(sb.spoolCount(), 3);
  });

  test("partial batch failure re-spools only the unsent tail (no re-upload of accepted batches)", async () => {
    let calls = 0;
    const hub = await startMockHub({
      handler: async (req, res, body, h) => {
        if (!req.url.startsWith("/api/v1/ingest")) return false;
        calls += 1;
        if (calls === 2) {
          res.writeHead(503);
          res.end("down");
          return true;
        }
        const evs = JSON.parse(body).events;
        for (const e of evs) h.received.push(e.event_key);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, accepted: evs.length }));
        return true;
      },
    });
    const sb = makeSandbox({ hubUrl: hub.url });
    try {
      fs.writeFileSync(sb.file(), claudeLines("batch", 0, 650));
      const r1 = await runCli(["sync", "--no-quotas"], sb.env);
      assert.equal(r1.code, 1);
      assert.match(r1.stderr, /saved 250 event\(s\) for retry \(400 event\(s\) already uploaded\)/);
      assert.equal(sb.spoolCount(), 250);
      const r2 = await runCli(["sync", "--no-quotas"], sb.env);
      assert.equal(r2.code, 0, r2.stderr);
      assert.equal(hub.received.length, 650, "every event delivered exactly once");
      assert.equal(hub.uniqueReceived(), 650);
    } finally {
      await hub.close();
    }
  });

  test("corrupt spool lines (null, arrays, torn JSON, missing event_key) never wedge sync", async () => {
    const hub = await startMockHub();
    const sb = makeSandbox({ hubUrl: hub.url });
    try {
      const good = (await scanLocalUsage(scanCfg(sb), { home: sb.home })).events; // none yet
      assert.equal(good.length, 0);
      fs.writeFileSync(sb.file(), claudeLines("sp", 0, 2));
      const evs = (await scanLocalUsage(scanCfg(sb), { home: sb.home })).events;
      fs.writeFileSync(sb.file(), "");
      fs.writeFileSync(
        sb.spoolPath,
        ["null", "[1,2]", '{"event_key":', "42", '{"no_key":true}', JSON.stringify(evs[0]), "", JSON.stringify(evs[1])].join("\n") + "\n",
      );
      const r = await runCli(["sync", "--no-quotas"], sb.env);
      assert.equal(r.code, 0, r.stderr);
      assert.equal(hub.uniqueReceived(), 2);
      assert.equal(fs.existsSync(sb.spoolPath), false);
    } finally {
      await hub.close();
    }
  });

  test("spool is bounded by USAGE_HUB_SPOOL_MAX_EVENTS and keeps the newest events", async () => {
    const sb = makeSandbox({ hubUrl: await deadUrl() });
    fs.writeFileSync(sb.file(), claudeLines("cap", 0, 5));
    const r = await runCli(["sync", "--no-quotas"], { ...sb.env, USAGE_HUB_SPOOL_MAX_EVENTS: "3" });
    assert.equal(r.code, 1);
    assert.match(r.stderr, /saved 3 event\(s\).*dropped 2 oldest/);
    const kept = fs.readFileSync(sb.spoolPath, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l).request_id);
    assert.deepEqual(kept.sort(), ["req_cap_2", "req_cap_3", "req_cap_4"]);
    assert.equal((fs.statSync(sb.spoolPath).mode & 0o777).toString(8), "600");
  });

  test("not configured: sync exits 1 with guidance, --quiet exits 0 silently", async () => {
    const sb = makeSandbox({ writeConfig: false });
    const r = await runCli(["sync"], sb.env);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /Not configured/);
    const q = await runCli(["sync", "--quiet"], sb.env);
    assert.equal(q.code, 0);
    assert.equal(q.stderr, "");
  });

  test("6 concurrent `cusage sync` processes: lock is mutually exclusive, every event uploaded exactly once", async () => {
    const hub = await startMockHub({ delayMs: 300 });
    const sb = makeSandbox({ hubUrl: hub.url });
    try {
      fs.writeFileSync(sb.file(), claudeLines("conc", 0, 30));
      const results = await Promise.all(Array.from({ length: 6 }, () => runCli(["sync", "--no-quotas"], sb.env)));
      assert.ok(results.every((r) => r.code === 0), results.map((r) => r.stderr).join("|"));
      const busy = results.filter((r) => /Another sync is already running/.test(r.stderr)).length;
      assert.ok(busy >= 1, "at least one process observed the held lock");
      assert.equal(hub.received.length, 30, "no duplicate uploads");
      assert.equal(hub.uniqueReceived(), 30);
      assert.equal(fs.existsSync(sb.lockPath), false, "lock released");
    } finally {
      await hub.close();
    }
  });

  test("a lock left by a dead process (crash / SIGKILL) is taken over immediately", async () => {
    const hub = await startMockHub();
    const sb = makeSandbox({ hubUrl: hub.url });
    try {
      const dead = spawn(process.execPath, ["-e", "0"]);
      await new Promise((r) => dead.on("exit", r));
      fs.writeFileSync(sb.lockPath, `${dead.pid}\nold-token\n${os.hostname()}\n`);
      fs.writeFileSync(sb.file(), claudeLines("dead", 0, 2));
      const r = await runCli(["sync", "--no-quotas"], sb.env);
      assert.equal(r.code, 0, r.stderr);
      assert.equal(hub.uniqueReceived(), 2);
      assert.equal(fs.existsSync(sb.lockPath), false);
    } finally {
      await hub.close();
    }
  });

  test("a legacy pid-only lock held by a live process is respected and left untouched", async () => {
    const hub = await startMockHub();
    const sb = makeSandbox({ hubUrl: hub.url });
    try {
      fs.writeFileSync(sb.lockPath, `${process.pid}\n`);
      const old = Date.now() / 1000 - 7 * 60; // older than the legacy 5-minute rule
      fs.utimesSync(sb.lockPath, old, old);
      fs.writeFileSync(sb.file(), claudeLines("live", 0, 1));
      const r = await runCli(["sync", "--no-quotas"], sb.env);
      assert.equal(r.code, 0);
      assert.match(r.stderr, /Another sync is already running/);
      assert.equal(fs.readFileSync(sb.lockPath, "utf8"), `${process.pid}\n`);
      assert.equal(hub.received.length, 0);
    } finally {
      await hub.close();
    }
  });

  test("foreign-host locks: fresh ones are respected, stale ones (> USAGE_HUB_LOCK_STALE_MS) are reclaimed", async () => {
    const hub = await startMockHub();
    const sb = makeSandbox({ hubUrl: hub.url });
    try {
      fs.writeFileSync(sb.file(), claudeLines("fh", 0, 1));
      fs.writeFileSync(sb.lockPath, "4242\nforeign-token\nsome-other-host\n");
      const r1 = await runCli(["sync", "--no-quotas"], sb.env);
      assert.match(r1.stderr, /Another sync is already running/);
      const old = Date.now() / 1000 - 3600;
      fs.utimesSync(sb.lockPath, old, old);
      const r2 = await runCli(["sync", "--no-quotas"], { ...sb.env, USAGE_HUB_LOCK_STALE_MS: "60000" });
      assert.equal(r2.code, 0, r2.stderr);
      assert.equal(hub.uniqueReceived(), 1);
      assert.equal(fs.existsSync(sb.lockPath), false);
    } finally {
      await hub.close();
    }
  });

  test("SIGTERM during an upload releases the lock and loses nothing (next run re-sends)", async () => {
    const hub = await startMockHub({ mode: "hang" });
    const sb = makeSandbox({ hubUrl: hub.url });
    try {
      fs.writeFileSync(sb.file(), claudeLines("sig", 0, 3));
      const child = spawn(process.execPath, [REPORTER, "sync", "--no-quotas"], { env: { ...sb.env, USAGE_HUB_HTTP_TIMEOUT_MS: "30000" } });
      assert.ok(await waitFor(() => fs.existsSync(sb.lockPath) && hub.requests > 0, 8000));
      child.kill("SIGTERM");
      const code = await new Promise((r) => child.on("exit", (c) => r(c)));
      assert.equal(code, 143);
      assert.equal(fs.existsSync(sb.lockPath), false, "lock released on SIGTERM");
      hub.mode = "ok";
      const r = await runCli(["sync", "--no-quotas"], sb.env);
      assert.equal(r.code, 0, r.stderr);
      assert.equal(hub.uniqueReceived(), 3);
    } finally {
      await hub.close();
    }
  });

  test("an unwritable config dir reports SYNC_LOCK_ERROR instead of a misleading 'already running'", { skip: IS_ROOT && "root ignores file modes" }, async () => {
    const sb = makeSandbox({ hubUrl: "http://127.0.0.1:9" });
    fs.chmodSync(sb.cfgDir, 0o500);
    try {
      const r = await runCli(["sync", "--no-quotas"], sb.env);
      assert.equal(r.code, 1);
      assert.match(r.stderr, /SYNC_LOCK_ERROR: .*EACCES/);
    } finally {
      fs.chmodSync(sb.cfgDir, 0o700);
    }
  });

  test("cursors of deleted log files are pruned so cursors.json cannot grow forever", async () => {
    const hub = await startMockHub();
    const sb = makeSandbox({ hubUrl: hub.url });
    try {
      fs.writeFileSync(sb.file("a.jsonl"), claudeLines("pa", 0, 1));
      fs.writeFileSync(sb.file("b.jsonl"), claudeLines("pb", 0, 1));
      await runCli(["sync", "--no-quotas"], sb.env);
      assert.equal(Object.keys(JSON.parse(fs.readFileSync(sb.cursorsPath, "utf8"))).length, 2);
      fs.unlinkSync(sb.file("a.jsonl"));
      fs.appendFileSync(sb.file("b.jsonl"), claudeLines("pb", 1, 2));
      await runCli(["sync", "--no-quotas"], sb.env);
      const keys = Object.keys(JSON.parse(fs.readFileSync(sb.cursorsPath, "utf8")));
      assert.equal(keys.length, 1);
      assert.ok(keys[0].endsWith("b.jsonl"));
      assert.equal(hub.uniqueReceived(), 3);
    } finally {
      await hub.close();
    }
  });

  test("sync piggy-backs a quota push but its failure never changes the sync exit code", async () => {
    const hub = await startMockHub();
    const sb = makeSandbox({ hubUrl: hub.url });
    try {
      fs.writeFileSync(sb.file(), claudeLines("pq", 0, 1));
      const r = await runCli(["sync"], { ...sb.env, MOCK_ORCA_MODE: "crash" });
      assert.equal(r.code, 0, r.stderr);
      assert.match(r.stdout, /SYNC_OK: uploaded 1/);
      assert.match(r.stdout, /QUOTAS_OK: synced 0 callable account\(s\) \(orca:/);
    } finally {
      await hub.close();
    }
  });
});

// ---------------------------------------------------------------------------
// F. hook-sync.mjs must never block or fail Claude Code
// ---------------------------------------------------------------------------

describe("F. hook-sync safety", () => {
  test("hook returns {} with exit 0 in well under a second and the background sync still uploads", async () => {
    const hub = await startMockHub();
    const sb = makeSandbox({ hubUrl: hub.url });
    try {
      fs.writeFileSync(sb.file(), claudeLines("hook", 0, 3));
      const r = await runCli([], sb.env, { script: HOOK });
      assert.equal(r.code, 0);
      assert.equal(r.stdout, "{}\n");
      assert.ok(r.ms < 1500, `hook took ${r.ms}ms`);
      assert.ok(await waitFor(() => hub.uniqueReceived() === 3, 15000), "background sync delivered events");
      assert.ok(await waitFor(() => !fs.existsSync(sb.lockPath), 15000));
    } finally {
      await hub.close();
    }
  });

  test("hook stays fast when the Hub hangs; the detached sync spools after its timeout", async () => {
    const hub = await startMockHub({ mode: "hang" });
    const sb = makeSandbox({ hubUrl: hub.url });
    try {
      fs.writeFileSync(sb.file(), claudeLines("hookhang", 0, 2));
      const r = await runCli([], { ...sb.env, USAGE_HUB_HTTP_TIMEOUT_MS: "500", USAGE_HUB_ORCA_TIMEOUT_MS: "500" }, { script: HOOK });
      assert.equal(r.code, 0);
      assert.ok(r.ms < 1500, `hook took ${r.ms}ms`);
      assert.ok(await waitFor(() => sb.spoolCount() === 2, 15000), "events spooled for retry");
      assert.ok(await waitFor(() => !fs.existsSync(sb.lockPath), 15000));
    } finally {
      await hub.close();
    }
  });

  test("hook exits 0 even when the reporter script is missing or the client is unconfigured", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cuh-node4-hook-"));
    tmpRoots.push(dir);
    const lone = path.join(dir, "hook-sync.mjs");
    fs.copyFileSync(HOOK, lone);
    const sb = makeSandbox({ writeConfig: false });
    const r1 = await runCli([], sb.env, { script: lone });
    assert.equal(r1.code, 0);
    assert.equal(r1.stdout, "{}\n");
    const r2 = await runCli([], sb.env, { script: HOOK });
    assert.equal(r2.code, 0);
    assert.equal(r2.stdout, "{}\n");
  });

  test("USAGE_HUB_HOOK_DISABLE=1 short-circuits without spawning a sync", async () => {
    const hub = await startMockHub();
    const sb = makeSandbox({ hubUrl: hub.url });
    try {
      fs.writeFileSync(sb.file(), claudeLines("hookoff", 0, 1));
      const r = await runCli([], { ...sb.env, USAGE_HUB_HOOK_DISABLE: "1" }, { script: HOOK });
      assert.equal(r.code, 0);
      await sleep(1200);
      assert.equal(hub.requests, 0);
    } finally {
      await hub.close();
    }
  });

  test("hook ignores a huge stdin payload and a closed stdout pipe", async () => {
    const sb = makeSandbox({ writeConfig: false });
    const child = spawn(process.execPath, [HOOK], { env: sb.env, stdio: ["pipe", "pipe", "pipe"] });
    child.stdin.on("error", () => {});
    child.stdout.destroy();
    child.stdin.end("x".repeat(2 * 1024 * 1024));
    const started = Date.now();
    const code = await new Promise((r) => child.on("exit", (c) => r(c)));
    assert.equal(code, 0);
    assert.ok(Date.now() - started < 3000);
  });
});

// ---------------------------------------------------------------------------
// G. Every `cusage` report subcommand against the real Hub (+ edge-case mock Hub)
// ---------------------------------------------------------------------------

describe("G. report subcommands", () => {
  let real;
  let sb;
  before(async () => {
    real = await startRealHub();
    sb = makeSandbox({ hubUrl: real.url });
    fs.writeFileSync(sb.file(), claudeLines("rep", 0, 5));
    const codexSess = path.join(sb.home, ".codex", "sessions", "2026", "12", "15");
    fs.mkdirSync(codexSess, { recursive: true });
    const ts = new Date().toISOString();
    fs.writeFileSync(
      path.join(codexSess, "rollout-1.jsonl"),
      [
        JSON.stringify({ timestamp: ts, type: "session_meta", payload: { id: "cs1", cwd: "/home/coder/orca/projects/demo" } }),
        JSON.stringify({ timestamp: ts, type: "turn_context", payload: { turn_id: "t1", model: "gpt-6.2-sol" } }),
        JSON.stringify({
          timestamp: ts,
          type: "token_usage_record",
          payload: { session_id: "cs1", turn_id: "t1", response_id: "resp_rep_1", usage: { input_tokens: 5000, cached_input_tokens: 1000, output_tokens: 300, total_tokens: 5300 } },
        }),
      ].join("\n") + "\n",
    );
    const r = await runCli(["sync", "--no-quotas"], sb.env);
    assert.equal(r.code, 0, r.stderr);
  });
  after(async () => {
    await real.close();
  });

  const tableCases = [
    ["summary", /^ACCOUNT\s+REQS/m],
    ["accounts", /^ACCOUNT\s+REQS.*QUOTA\(5H\/7D\)/m],
    ["devices", /^DEVICE\s+REQS/m],
    ["projects", /^PROJECT\s+REQS/m],
    ["models", /^MODEL\s+REQS/m],
    ["daily", /^DAY\s+REQS/m],
    ["clients", /^CLIENT\s+REQS/m],
    ["providers", /^PROVIDER\s+REQS/m],
  ];
  for (const [cmd, hdrRe] of tableCases) {
    test(`cusage ${cmd}: table, --json, --cny and --range all exit 0 with consistent totals`, async () => {
      const t = await runCli([cmd, "--range", "all"], sb.env);
      assert.equal(t.code, 0, t.stderr);
      assert.match(t.stdout, /^=== UsageHub/);
      assert.match(t.stdout, hdrRe);
      assert.match(t.stdout, /Reqs: 6/);
      const j = await runCli([cmd, "--range", "all", "--json"], sb.env);
      assert.equal(j.code, 0);
      const data = JSON.parse(j.stdout);
      assert.equal(Number(data.summary.requests), 6);
      const c = await runCli([cmd, "--range", "all", "--cny"], sb.env);
      assert.match(c.stdout, /Cost: ¥[\d,]+\.\d{2}/);
      assert.ok(!c.stdout.includes("$"), "CNY mode shows no USD amounts");
    });
  }

  test("filters: --provider / --client / --model / --project / --device narrow the result", async () => {
    const byProv = JSON.parse((await runCli(["summary", "--range", "all", "--provider", "openai", "--json"], sb.env)).stdout);
    assert.equal(Number(byProv.summary.requests), 1);
    const byClient = JSON.parse((await runCli(["clients", "--range", "all", "--client", "claude-code", "--json"], sb.env)).stdout);
    assert.equal(Number(byClient.summary.requests), 5);
    const byModel = JSON.parse((await runCli(["models", "--range", "all", "--model", "claude-opus-5-5", "--json"], sb.env)).stdout);
    assert.equal(Number(byModel.summary.requests), 5);
    const none = await runCli(["devices", "--range", "all", "--device", "no-such-device"], sb.env);
    assert.equal(none.code, 0);
    assert.match(none.stdout, /\(no usage events in this range\)/);
    const prov = JSON.parse((await runCli(["providers", "--range", "all", "--project", "demo", "--json"], sb.env)).stdout);
    assert.ok(Array.isArray(prov.providers));
  });

  test("cusage status: CONNECTED with spool count; UNREACHABLE exits 1 without leaking the token", async () => {
    const ok = await runCli(["status"], sb.env);
    assert.equal(ok.code, 0, ok.stderr);
    assert.match(ok.stdout, /Spool Queue:\s+0 pending/);
    assert.match(ok.stdout, /Hub Status:\s+CONNECTED \(30d total: \$[\d,]+\.\d{2}/);
    const down = makeSandbox({ hubUrl: await deadUrl() });
    fs.writeFileSync(down.spoolPath, JSON.stringify({ event_key: "k1" }) + "\nnull\n");
    const bad = await runCli(["status"], down.env);
    assert.equal(bad.code, 1);
    assert.match(bad.stdout, /Spool Queue:\s+1 pending/);
    assert.match(bad.stdout, /Hub Status:\s+UNREACHABLE/);
    assert.ok(!bad.stdout.includes(TOKEN));
    const unconf = await runCli(["status"], makeSandbox({ writeConfig: false }).env);
    assert.equal(unconf.code, 0);
    assert.match(unconf.stdout, /not configured/);
  });

  test("report commands exit 1 with a clean ERROR when the Hub is down or unconfigured", async () => {
    const down = makeSandbox({ hubUrl: await deadUrl() });
    const r = await runCli(["summary"], { ...down.env, USAGE_HUB_HTTP_TIMEOUT_MS: "1000" });
    assert.equal(r.code, 1);
    assert.match(r.stderr, /^ERROR: /);
    assert.ok(!r.stderr.includes("    at "));
    const unconf = await runCli(["models"], makeSandbox({ writeConfig: false }).env);
    assert.equal(unconf.code, 1);
    assert.match(unconf.stderr, /Not configured/);
  });

  test("huge amounts, 10B+ tokens and long CJK labels stay column-aligned", async () => {
    const hub = await startMockHub({
      handler: async (req, res) => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            usdToCny: 7.25,
            summary: { cost_usd: 123456.789, total_tokens: 12_345_678_901, requests: 3, cache_hit_rate_pct: 88.8, active_accounts: 2, active_devices: 1 },
            rows: [
              { label: "非常非常长的中文项目名称-用于测试终端宽字符对齐的情况", requests: 1, input_tokens: 1e10, output_tokens: 5e6, cache_read_tokens: 2e12, cache_write_tokens: 0, total_tokens: 2.01e12, cost_usd: 12345.67 },
              { label: "🚀 emoji-model-name-that-is-way-too-long-for-the-column", requests: 2, input_tokens: 1, output_tokens: 2, cache_read_tokens: 0, cache_write_tokens: 0, total_tokens: 3, cost_usd: 0.001 },
              { label: null, requests: null, cost_usd: "NaN" },
            ],
          }),
        );
        return true;
      },
    });
    const s2 = makeSandbox({ hubUrl: hub.url });
    try {
      const r = await runCli(["projects"], s2.env);
      assert.equal(r.code, 0, r.stderr);
      assert.match(r.stdout, /Cost: \$123,456\.79 \| Tokens: 12\.35B/);
      const lines = r.stdout.split("\n").filter(Boolean);
      const hdrIdx = lines.findIndex((l) => l.startsWith("PROJECT"));
      const width = displayWidth(lines[hdrIdx]);
      const rows = lines.slice(hdrIdx + 2);
      assert.equal(rows.length, 3);
      for (const row of rows) assert.equal(displayWidth(row), width, `misaligned row: ${row}`);
      assert.ok(rows[0].includes("…") && rows[0].includes("$12,345.67") && rows[0].includes("2.00T"));
      assert.match(rows[2], /^\(unknown\)/);
    } finally {
      await hub.close();
    }
  });

  test("malformed Hub payloads (no summary / rows not an array) degrade to the empty state", async () => {
    const hub = await startMockHub({
      handler: async (req, res) => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(req.url.includes("providers") ? { providers: "oops" } : { rows: { not: "array" } }));
        return true;
      },
    });
    const s2 = makeSandbox({ hubUrl: hub.url });
    try {
      for (const cmd of ["summary", "providers", "daily"]) {
        const r = await runCli([cmd], s2.env);
        assert.equal(r.code, 0, `${cmd}: ${r.stderr}`);
        assert.match(r.stdout, /\(no usage events in this range\)/);
        assert.ok(!r.stdout.includes("undefined") && !r.stdout.includes("NaN"), r.stdout);
      }
    } finally {
      await hub.close();
    }
  });

  test("unknown command exits 1 with help; help exits 0", async () => {
    const bad = await runCli(["frobnicate"], sb.env);
    assert.equal(bad.code, 1);
    assert.match(bad.stderr, /Unknown command: frobnicate/);
    const help = await runCli(["--help"], sb.env);
    assert.equal(help.code, 0);
    assert.match(help.stdout, /Usage: cusage <command>/);
  });
});

// ---------------------------------------------------------------------------
// H. install-client.sh argument hardening (no network needed)
// ---------------------------------------------------------------------------

describe("H. install-client.sh", () => {
  const INSTALL = path.resolve(__dirname, "..", "scripts", "install-client.sh");
  const runSh = (args, env = process.env) =>
    new Promise((resolve) => {
      execFile("bash", [INSTALL, ...args], { env, encoding: "utf8", timeout: 20000 }, (err, stdout, stderr) =>
        resolve({ code: err ? (typeof err.code === "number" ? err.code : 1) : 0, stdout, stderr }),
      );
    });

  test("missing flag values and non-numeric intervals fail loudly with exit 2", async () => {
    const r1 = await runSh(["--url"]);
    assert.equal(r1.code, 2);
    assert.match(r1.stderr, /--url requires a value/);
    const r2 = await runSh(["--url", "--token", "abc"]);
    assert.equal(r2.code, 2, "a flag is never swallowed as the previous flag's value");
    const r3 = await runSh(["--url", "http://x", "--token", "t", "--sync-interval", "5m"]);
    assert.equal(r3.code, 2);
    assert.match(r3.stderr, /--sync-interval must be a positive integer/);
    const r4 = await runSh(["--token", "t"]);
    assert.equal(r4.code, 1);
    assert.match(r4.stderr, /--url and --token are required/);
  });

  test("a failed download aborts before touching an existing install and never leaks the token in argv", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "cuh-node4-inst-"));
    tmpRoots.push(root);
    const home = path.join(root, "home");
    const dest = path.join(home, ".claude-usage-hub", "plugin", ".claude-plugin");
    fs.mkdirSync(dest, { recursive: true });
    fs.writeFileSync(path.join(dest, "plugin.json"), "KEEP-ME");
    const hub = await startMockHub({ mode: "503" });
    try {
      const r = await runSh(["--url", hub.url, "--token", "install-secret-token-xyz"], { ...process.env, HOME: home });
      assert.equal(r.code, 1);
      assert.match(r.stderr, /failed to download plugin\.json/);
      assert.equal(fs.readFileSync(path.join(dest, "plugin.json"), "utf8"), "KEEP-ME");
      assert.deepEqual(fs.readdirSync(dest), ["plugin.json"], "no partial temp files left behind");
      assert.ok(!(r.stdout + r.stderr).includes("install-secret-token-xyz"));
    } finally {
      await hub.close();
    }
  });
});
