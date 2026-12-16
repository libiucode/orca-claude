// Chaos / fault-injection suite: slow and half-open clients, mid-body aborts, request
// smuggling shapes, SQLite WAL lock contention (cross-process), SIGTERM drain of a real
// server process, and partially hung / malformed refresh bridges. Every server uses a random
// loopback port and a throwaway /tmp directory that is removed afterwards.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createUsageHubServer } from "../src/server.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER_ENTRY = path.resolve(__dirname, "..", "src", "server.mjs");
const TOKEN = "chaos-token-0123456789abcdefghij";
const AUTH = { Authorization: `Bearer ${TOKEN}` };
const JAUTH = { ...AUTH, "Content-Type": "application/json" };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const uncaught = [];
const onUncaught = (e) => uncaught.push(e);
process.on("uncaughtException", onUncaught);
process.on("unhandledRejection", onUncaught);

const tmpRoots = [];
function mkTmp(prefix) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpRoots.push(d);
  return d;
}
after(() => {
  for (const d of tmpRoots) fs.rmSync(d, { recursive: true, force: true });
});

async function startHub(opts = {}) {
  const tmpDir = mkTmp("cuh-chaos-");
  const dbPath = path.join(tmpDir, "hub.db");
  const hub = createUsageHubServer({ dbPath, ingestToken: TOKEN, scanIntervalMs: 0, refreshEnv: {}, ...opts });
  await new Promise((r) => hub.server.listen(0, "127.0.0.1", r));
  const port = hub.server.address().port;
  return { ...hub, port, dbPath, base: `http://127.0.0.1:${port}`, stop: () => hub.close(500) };
}

const FAST_TIMEOUTS = { headersTimeoutMs: 800, requestTimeoutMs: 1500, connectionsCheckingIntervalMs: 100 };

function connect(port) {
  return new Promise((resolve, reject) => {
    const s = net.connect(port, "127.0.0.1", () => resolve(s));
    s.on("error", reject);
  });
}

/** Resolves when the server closes the socket; returns {ms, data}. */
function waitClosed(sock, limitMs = 8000) {
  const t0 = Date.now();
  const chunks = [];
  sock.on("data", (c) => chunks.push(c));
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve({ ms: Infinity, data: Buffer.concat(chunks).toString() }), limitMs);
    sock.on("close", () => {
      clearTimeout(timer);
      resolve({ ms: Date.now() - t0, data: Buffer.concat(chunks).toString() });
    });
    sock.on("error", () => {});
  });
}

async function timedHealth(base) {
  const t0 = performance.now();
  const r = await fetch(`${base}/healthz`);
  await r.arrayBuffer();
  return { status: r.status, ms: performance.now() - t0 };
}

function countEvents(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return db.prepare("SELECT COUNT(*) AS n FROM usage_events").get().n;
  } finally {
    db.close();
  }
}

const ev = (id, n = 1) => ({ input_tokens: 10 * n, output_tokens: 1, raw_model: "claude-opus-5-5", request_id: id, device_id: "chaos" });

// ---------------------------------------------------------------------------------------------
describe("slow, half-open and abusive connections", () => {
  test("30 slowloris sockets dripping header bytes are all evicted; healthz stays fast meanwhile", async () => {
    const hub = await startHub(FAST_TIMEOUTS);
    try {
      const socks = await Promise.all(Array.from({ length: 30 }, () => connect(hub.port)));
      const closed = socks.map((s) => waitClosed(s));
      const drip = setInterval(() => {
        for (const s of socks) if (!s.destroyed) s.write("X");
      }, 100);
      for (const s of socks) s.write("GET /healthz HTTP/1.1\r\nHost: a\r\nX-Drip: ");
      const h = await timedHealth(hub.base);
      assert.equal(h.status, 200);
      assert.ok(h.ms < 500, `healthz took ${h.ms}ms under slowloris`);
      const res = await Promise.all(closed);
      clearInterval(drip);
      for (const r of res) assert.ok(r.ms < 3000, `slow socket held ${r.ms}ms`);
      assert.ok(res.filter((r) => /408/.test(r.data)).length >= 1, "at least one 408 was delivered");
    } finally {
      await hub.stop();
    }
  });

  test("headersTimeout is a total budget: steady drips do not extend it", async () => {
    const hub = await startHub(FAST_TIMEOUTS);
    try {
      const s = await connect(hub.port);
      const closed = waitClosed(s);
      s.write("GET /healthz HTTP/1.1\r\n");
      const drip = setInterval(() => !s.destroyed && s.write(`X-${Math.random().toString(36).slice(2, 6)}: 1\r\n`), 150);
      const r = await closed;
      clearInterval(drip);
      assert.ok(r.ms < 2500, `held ${r.ms}ms`);
    } finally {
      await hub.stop();
    }
  });

  test("slow body (declared 100 bytes, drips 1 byte/200ms) is cut by requestTimeout", async () => {
    const hub = await startHub(FAST_TIMEOUTS);
    try {
      const s = await connect(hub.port);
      const closed = waitClosed(s);
      s.write(`POST /api/v1/ingest HTTP/1.1\r\nHost: a\r\nAuthorization: Bearer ${TOKEN}\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\n{`);
      const drip = setInterval(() => !s.destroyed && s.write(" "), 200);
      const r = await closed;
      clearInterval(drip);
      assert.ok(r.ms < 4000, `held ${r.ms}ms`);
      assert.equal(hub.stats().internalErrors, 0);
    } finally {
      await hub.stop();
    }
  });

  test("silent connection (TCP open, zero bytes) is reclaimed", async () => {
    const hub = await startHub(FAST_TIMEOUTS);
    try {
      const s = await connect(hub.port);
      const r = await waitClosed(s, 10000);
      assert.ok(r.ms < 6000, `silent socket held ${r.ms}ms`);
    } finally {
      await hub.stop();
    }
  });

  test("half-open client (request then FIN) still receives a complete response", async () => {
    const hub = await startHub();
    try {
      const s = await connect(hub.port);
      const closed = waitClosed(s);
      s.end("GET /healthz HTTP/1.1\r\nHost: a\r\n\r\n");
      const r = await closed;
      assert.match(r.data, /^HTTP\/1\.1 200/);
      assert.match(r.data, /"ok":true/);
    } finally {
      await hub.stop();
    }
  });

  test("200 connect-and-reset storms leave the server healthy", async () => {
    const hub = await startHub();
    try {
      await Promise.all(
        Array.from({ length: 200 }, async (_, i) => {
          const s = await connect(hub.port);
          if (i % 2) s.write("GET /api/v1/dashboard HTTP/1.1\r\nHost: a\r\n");
          s.resetAndDestroy ? s.resetAndDestroy() : s.destroy();
        }),
      );
      await sleep(50);
      assert.equal((await timedHealth(hub.base)).status, 200);
      assert.equal(hub.stats().internalErrors, 0);
    } finally {
      await hub.stop();
    }
  });

  test("request smuggling shapes are rejected: CL+TE, duplicate CL, bad chunk size", async () => {
    const hub = await startHub();
    try {
      const cases = [
        "POST /api/auth/login HTTP/1.1\r\nHost: a\r\nContent-Length: 4\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\n",
        "POST /api/auth/login HTTP/1.1\r\nHost: a\r\nContent-Length: 4\r\nContent-Length: 40\r\n\r\n{}{}",
        "POST /api/auth/login HTTP/1.1\r\nHost: a\r\nTransfer-Encoding: chunked\r\n\r\nZZ\r\nxx\r\n0\r\n\r\n",
        "POST /api/auth/login HTTP/1.1\r\nHost: a\r\nTransfer-Encoding: chunked, identity\r\n\r\n0\r\n\r\n",
      ];
      for (const c of cases) {
        const s = await connect(hub.port);
        const closed = waitClosed(s);
        s.write(c);
        const r = await closed;
        assert.match(r.data, /^HTTP\/1\.1 400/, JSON.stringify(c.slice(0, 60)));
      }
    } finally {
      await hub.stop();
    }
  });

  test("20 pipelined requests on one socket get 20 in-order responses", async () => {
    const hub = await startHub();
    try {
      const s = await connect(hub.port);
      const closed = waitClosed(s);
      let payload = "";
      for (let i = 0; i < 19; i++) payload += `GET /healthz?i=${i} HTTP/1.1\r\nHost: a\r\n\r\n`;
      payload += "GET /healthz HTTP/1.1\r\nHost: a\r\nConnection: close\r\n\r\n";
      s.write(payload);
      const r = await closed;
      assert.equal((r.data.match(/HTTP\/1\.1 200/g) || []).length, 20);
    } finally {
      await hub.stop();
    }
  });

  test("pipelined oversized body: earlier responses delivered, 413 sent, socket closed (no desync)", async () => {
    const hub = await startHub();
    try {
      const s = await connect(hub.port);
      const closed = waitClosed(s);
      const big = "x".repeat(20 * 1024);
      s.write(`GET /healthz HTTP/1.1\r\nHost: a\r\n\r\nPOST /api/auth/login HTTP/1.1\r\nHost: a\r\nContent-Length: ${big.length}\r\n\r\n${big}GET /api/v1/export.csv HTTP/1.1\r\nHost: a\r\nAuthorization: Bearer ${TOKEN}\r\n\r\n`);
      const r = await closed;
      assert.match(r.data, /^HTTP\/1\.1 200/);
      assert.match(r.data, /HTTP\/1\.1 413/);
      assert.equal(r.data.includes("text/csv"), false, "smuggled request after the oversized body must not run");
    } finally {
      await hub.stop();
    }
  });
});

// ---------------------------------------------------------------------------------------------
describe("client aborts mid-request", () => {
  test("ingest body cut off mid-JSON + socket.destroy(): nothing ingested, no internal error", async () => {
    const hub = await startHub();
    try {
      const body = JSON.stringify({ events: [ev("half-1"), ev("half-2")] });
      const s = await connect(hub.port);
      s.on("error", () => {});
      s.write(`POST /api/v1/ingest HTTP/1.1\r\nHost: a\r\nAuthorization: Bearer ${TOKEN}\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\n\r\n${body.slice(0, body.length >> 1)}`);
      await sleep(50);
      s.destroy();
      await sleep(100);
      assert.equal(countEvents(hub.dbPath), 0);
      assert.equal(hub.stats().internalErrors, 0);
      assert.equal((await timedHealth(hub.base)).status, 200);
    } finally {
      await hub.stop();
    }
  });

  test("50 aborted + 50 complete concurrent ingests -> exactly the 50 complete batches land", async () => {
    const hub = await startHub();
    try {
      const jobs = [];
      for (let i = 0; i < 50; i++) {
        jobs.push(
          fetch(`${hub.base}/api/v1/ingest`, { method: "POST", headers: JAUTH, body: JSON.stringify({ events: [ev(`ok-${i}`)] }) }).then((r) => assert.equal(r.status, 200)),
        );
        jobs.push(
          (async () => {
            const body = JSON.stringify({ events: [ev(`bad-${i}`)] });
            const s = await connect(hub.port);
            s.on("error", () => {});
            s.write(`POST /api/v1/ingest HTTP/1.1\r\nHost: a\r\nAuthorization: Bearer ${TOKEN}\r\nContent-Length: ${body.length}\r\n\r\n${body.slice(0, 10)}`);
            await sleep(5 + (i % 10));
            s.destroy();
          })(),
        );
      }
      await Promise.all(jobs);
      await sleep(100);
      assert.equal(countEvents(hub.dbPath), 50);
      assert.equal(hub.stats().internalErrors, 0);
    } finally {
      await hub.stop();
    }
  });

  test("client aborts while a large CSV export streams: server unaffected", async () => {
    const hub = await startHub();
    try {
      const events = Array.from({ length: 3000 }, (_, i) => ev(`big-${i}`));
      assert.equal((await fetch(`${hub.base}/api/v1/ingest`, { method: "POST", headers: JAUTH, body: JSON.stringify({ events }) })).status, 200);
      await Promise.all(
        Array.from({ length: 10 }, async () => {
          const ctrl = new AbortController();
          const r = await fetch(`${hub.base}/api/v1/export.csv?range=all`, { headers: AUTH, signal: ctrl.signal });
          const reader = r.body.getReader();
          await reader.read();
          ctrl.abort();
        }).map((p) => p.catch(() => {})),
      );
      assert.equal((await timedHealth(hub.base)).status, 200);
      assert.equal(hub.stats().internalErrors, 0);
    } finally {
      await hub.stop();
    }
  });

  test("client aborts mid-refresh: singleflight completes and resets; next refresh works", async () => {
    let hits = 0;
    const br = http.createServer((req, res) => {
      hits += 1;
      req.resume();
      setTimeout(() => res.end('{"ok":true}'), 400);
    });
    await new Promise((r) => br.listen(0, "127.0.0.1", r));
    const hub = await startHub({ refreshEnv: { FLEET_QUOTA_REFRESH_URL: `http://127.0.0.1:${br.address().port}/` }, quotaRefreshMinIntervalMs: 0 });
    try {
      const ctrls = Array.from({ length: 5 }, () => new AbortController());
      const ps = ctrls.map((c) => fetch(`${hub.base}/api/v1/quotas/refresh`, { method: "POST", headers: AUTH, signal: c.signal }).catch(() => null));
      await sleep(100);
      ctrls.forEach((c) => c.abort());
      await Promise.all(ps);
      await sleep(450);
      assert.equal(hub.stats().refreshInFlight, false);
      assert.equal(hits, 1);
      const j = await (await fetch(`${hub.base}/api/v1/quotas/refresh`, { method: "POST", headers: AUTH })).json();
      assert.equal(j.sources.find((s) => s.kind === "fleet").status, "refreshed");
      assert.equal(hits, 2);
    } finally {
      await hub.stop();
      br.closeAllConnections();
      br.close();
    }
  });
});

// ---------------------------------------------------------------------------------------------
describe("SQLite WAL lock contention", () => {
  /** Spawn a separate process that holds a write lock (BEGIN IMMEDIATE) for holdMs. */
  function holdWriteLock(dbPath, holdMs) {
    const code = `
      const { DatabaseSync } = require("node:sqlite");
      const db = new DatabaseSync(process.argv[1]);
      db.exec("BEGIN IMMEDIATE");
      db.prepare("CREATE TABLE IF NOT EXISTS _chaos_lock (x)").run();
      process.stdout.write("locked\\n");
      setTimeout(() => { db.exec("COMMIT"); db.close(); process.exit(0); }, Number(process.argv[2]));`;
    const child = spawn(process.execPath, ["--no-warnings", "-e", code, dbPath, String(holdMs)], { stdio: ["ignore", "pipe", "inherit"] });
    const locked = new Promise((r) => child.stdout.once("data", r));
    const exited = new Promise((r) => child.on("exit", r));
    return { locked, exited };
  }

  test("20 concurrent 500-event batches interleaved with exports and dashboards: exact count, no busy errors", async () => {
    const hub = await startHub();
    try {
      const jobs = [];
      for (let b = 0; b < 20; b++) {
        const events = Array.from({ length: 500 }, (_, i) => ev(`wal-${b}-${i}`));
        jobs.push(fetch(`${hub.base}/api/v1/ingest`, { method: "POST", headers: JAUTH, body: JSON.stringify({ events }) }).then((r) => r.status));
        jobs.push(fetch(`${hub.base}/api/v1/export.json?range=all&limit=2000`, { headers: AUTH }).then((r) => r.status));
        jobs.push(fetch(`${hub.base}/api/v1/dashboard?range=all`, { headers: AUTH }).then((r) => r.status));
      }
      const st = await Promise.all(jobs);
      assert.deepEqual([...new Set(st)], [200]);
      assert.equal(countEvents(hub.dbPath), 10000);
      assert.equal(hub.stats().busyErrors, 0);
    } finally {
      await hub.stop();
    }
  });

  test("cross-process writer holds the lock 600 ms: ingest waits (busy_timeout) and succeeds", async () => {
    const hub = await startHub();
    try {
      const lock = holdWriteLock(hub.dbPath, 600);
      await lock.locked;
      const t0 = Date.now();
      const r = await fetch(`${hub.base}/api/v1/ingest`, { method: "POST", headers: JAUTH, body: JSON.stringify({ events: [ev("after-lock")] }) });
      assert.equal(r.status, 200);
      assert.ok(Date.now() - t0 >= 300, "write actually waited for the lock");
      await lock.exited;
      assert.equal(countEvents(hub.dbPath), 1);
    } finally {
      await hub.stop();
    }
  });

  test("lock held beyond busy_timeout -> 503 database_busy + Retry-After (not 500), then recovers", async () => {
    const hub = await startHub({ dbBusyTimeoutMs: 200 });
    try {
      const lock = holdWriteLock(hub.dbPath, 1200);
      await lock.locked;
      const r = await fetch(`${hub.base}/api/v1/ingest`, { method: "POST", headers: JAUTH, body: JSON.stringify({ events: [ev("busy")] }) });
      assert.equal(r.status, 503);
      assert.equal(r.headers.get("retry-after"), "1");
      const body = await r.json();
      assert.deepEqual(body, { ok: false, error: "database_busy" });
      assert.equal(hub.stats().internalErrors, 0);
      assert.equal(hub.stats().busyErrors, 1);
      await lock.exited;
      const ok = await fetch(`${hub.base}/api/v1/ingest`, { method: "POST", headers: JAUTH, body: JSON.stringify({ events: [ev("busy")] }) });
      assert.equal(ok.status, 200);
    } finally {
      await hub.stop();
    }
  });

  test("readers are not blocked by a foreign writer (WAL): dashboard/export stay 200 and fast", async () => {
    const hub = await startHub({ dbBusyTimeoutMs: 200 });
    try {
      await fetch(`${hub.base}/api/v1/ingest`, { method: "POST", headers: JAUTH, body: JSON.stringify({ events: [ev("r1"), ev("r2")] }) });
      const lock = holdWriteLock(hub.dbPath, 800);
      await lock.locked;
      for (const p of ["/api/v1/dashboard?range=all", "/api/v1/export.csv?range=all", "/api/v1/quotas"]) {
        const t0 = performance.now();
        const r = await fetch(hub.base + p, { headers: AUTH });
        assert.equal(r.status, 200, p);
        await r.arrayBuffer();
        assert.ok(performance.now() - t0 < 500, `${p} blocked by writer`);
      }
      await lock.exited;
    } finally {
      await hub.stop();
    }
  });

  test("database passes integrity_check after concurrent writes + aborts", async () => {
    const hub = await startHub();
    const jobs = [];
    for (let i = 0; i < 30; i++) {
      jobs.push(fetch(`${hub.base}/api/v1/ingest`, { method: "POST", headers: JAUTH, body: JSON.stringify({ events: Array.from({ length: 50 }, (_, k) => ev(`ic-${i}-${k}`)) }) }));
      jobs.push(fetch(`${hub.base}/api/v1/quotas/ingest`, { method: "POST", headers: JAUTH, body: JSON.stringify({ device: { device_id: `d${i % 3}` }, snapshot: true, quotas: [{ provider: "codex", account_id: `a${i}@x.com` }] }) }));
    }
    await Promise.all(jobs);
    await hub.stop();
    const db = new DatabaseSync(hub.dbPath, { readOnly: true });
    try {
      assert.equal(db.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
      assert.equal(db.prepare("SELECT COUNT(*) AS n FROM usage_events").get().n, 1500);
    } finally {
      db.close();
    }
  });
});

// ---------------------------------------------------------------------------------------------
describe("SIGTERM graceful drain (real server process)", () => {
  async function spawnServer(extraEnv = {}) {
    const dir = mkTmp("cuh-sig-");
    const env = {
      PATH: process.env.PATH,
      HOME: dir,
      INGEST_TOKEN: TOKEN,
      DB_PATH: path.join(dir, "hub.db"),
      HOST: "127.0.0.1",
      PORT: "0",
      SHUTDOWN_GRACE_MS: "3000",
      ...extraEnv,
    };
    const child = spawn(process.execPath, ["--no-warnings", SERVER_ENTRY], { env, stdio: ["ignore", "pipe", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (c) => (stderr += c));
    const port = await new Promise((resolve, reject) => {
      let buf = "";
      child.stdout.on("data", (c) => {
        buf += c;
        const m = buf.match(/listening on http:\/\/[^:]+:(\d+)/);
        if (m) resolve(Number(m[1]));
      });
      child.on("exit", (code) => reject(new Error(`server exited early ${code}: ${stderr}`)));
    });
    const exited = new Promise((r) => child.on("exit", (code, signal) => r({ code, signal, at: Date.now() })));
    return { child, port, base: `http://127.0.0.1:${port}`, exited, dbPath: env.DB_PATH, stderr: () => stderr };
  }

  function slowBridge(ms) {
    const s = http.createServer((req, res) => {
      req.resume();
      setTimeout(() => res.end('{"ok":true,"accounts":1}'), ms);
    });
    return new Promise((r) => s.listen(0, "127.0.0.1", () => r(s)));
  }

  test("in-flight requests complete with 200 after SIGTERM; exit code 0; zero dropped", async () => {
    const br = await slowBridge(800);
    const srv = await spawnServer({ LOCAL_QUOTA_REFRESH_URLS: `http://127.0.0.1:${br.address().port}/r`, QUOTA_REFRESH_MIN_INTERVAL_MS: "0" });
    try {
      const inflight = Array.from({ length: 8 }, () =>
        fetch(`${srv.base}/api/v1/quotas/refresh`, { method: "POST", headers: AUTH }).then(async (r) => ({ status: r.status, body: await r.json() })),
      );
      await sleep(200);
      srv.child.kill("SIGTERM");
      const results = await Promise.all(inflight);
      for (const r of results) {
        assert.equal(r.status, 200);
        assert.equal(r.body.sources.find((s) => s.kind === "local").status, "refreshed");
      }
      const ex = await srv.exited;
      assert.equal(ex.code, 0, srv.stderr());
    } finally {
      br.closeAllConnections();
      br.close();
    }
  });

  test("after SIGTERM no new connections are accepted", async () => {
    const br = await slowBridge(600);
    const srv = await spawnServer({ LOCAL_QUOTA_REFRESH_URLS: `http://127.0.0.1:${br.address().port}/r` });
    try {
      const inflight = fetch(`${srv.base}/api/v1/quotas/refresh`, { method: "POST", headers: AUTH });
      await sleep(150);
      srv.child.kill("SIGTERM");
      await sleep(100);
      await assert.rejects(fetch(`${srv.base}/healthz`, { headers: { Connection: "close" } }), "listener closed");
      assert.equal((await inflight).status, 200);
      assert.equal((await srv.exited).code, 0);
    } finally {
      br.closeAllConnections();
      br.close();
    }
  });

  test("idle keep-alive sockets do not delay shutdown", async () => {
    const srv = await spawnServer();
    const agent = new http.Agent({ keepAlive: true });
    await Promise.all(
      Array.from({ length: 10 }, () => new Promise((r) => http.get({ host: "127.0.0.1", port: srv.port, path: "/healthz", agent }, (res) => res.resume().on("end", r)))),
    );
    const t0 = Date.now();
    srv.child.kill("SIGTERM");
    const ex = await srv.exited;
    agent.destroy();
    assert.equal(ex.code, 0);
    assert.ok(ex.at - t0 < 1500, `exit took ${ex.at - t0}ms`);
  });

  test("a hung request cannot block exit past SHUTDOWN_GRACE_MS", async () => {
    const srv = await spawnServer({ SHUTDOWN_GRACE_MS: "500" });
    const s = await connect(srv.port);
    s.on("error", () => {});
    s.write(`POST /api/auth/login HTTP/1.1\r\nHost: a\r\nContent-Length: 100\r\n\r\n{`);
    await sleep(100);
    const t0 = Date.now();
    srv.child.kill("SIGTERM");
    const ex = await srv.exited;
    s.destroy();
    assert.equal(ex.code, 0);
    assert.ok(ex.at - t0 < 2000, `forced exit took ${ex.at - t0}ms`);
  });

  test("repeated SIGTERM + SIGINT is idempotent (single clean exit)", async () => {
    const srv = await spawnServer();
    srv.child.kill("SIGTERM");
    srv.child.kill("SIGINT");
    srv.child.kill("SIGTERM");
    const ex = await srv.exited;
    assert.equal(ex.code, 0, srv.stderr());
    assert.equal(srv.stderr().includes("Error"), false, srv.stderr());
  });

  test("writes acknowledged before SIGTERM are durable across restart", async () => {
    const srv = await spawnServer();
    const events = Array.from({ length: 200 }, (_, i) => ev(`durable-${i}`));
    const r = await fetch(`${srv.base}/api/v1/ingest`, { method: "POST", headers: JAUTH, body: JSON.stringify({ events }) });
    assert.equal((await r.json()).accepted, 200);
    srv.child.kill("SIGTERM");
    assert.equal((await srv.exited).code, 0);
    assert.equal(countEvents(srv.dbPath), 200);
    assert.equal(fs.existsSync(`${srv.dbPath}-wal`) ? fs.statSync(`${srv.dbPath}-wal`).size : 0, 0, "WAL checkpointed on close");
  });
});

// ---------------------------------------------------------------------------------------------
describe("refresh bridges: partial hangs, timeouts and malformed replies", () => {
  async function bridge(handler) {
    const hits = { n: 0 };
    const s = http.createServer((req, res) => {
      hits.n += 1;
      req.resume();
      handler(req, res);
    });
    await new Promise((r) => s.listen(0, "127.0.0.1", r));
    return {
      url: `http://127.0.0.1:${s.address().port}/refresh`,
      hits,
      close: () => {
        s.closeAllConnections();
        s.close();
      },
    };
  }
  const refresh = async (hub, q = "") => (await fetch(`${hub.base}/api/v1/quotas/refresh${q}`, { method: "POST", headers: AUTH })).json();
  const byId = (j, id) => j.sources.find((s) => s.id === id);

  test("hung + malformed-200 + healthy bridges: partial result in ~timeout (parallel, not serial)", async () => {
    const hung = await bridge(() => {});
    const bad = await bridge((_q, r) => r.end('{"ok":tru'));
    const good = await bridge((_q, r) => r.end('{"ok":true,"accounts":4}'));
    const hub = await startHub({ refreshEnv: { FLEET_QUOTA_REFRESH_URL: hung.url, LOCAL_QUOTA_REFRESH_URLS: `${bad.url},${good.url}` }, quotaRefreshTimeoutMs: 500 });
    try {
      const t0 = Date.now();
      const j = await refresh(hub);
      const ms = Date.now() - t0;
      assert.ok(ms < 1200, `took ${ms}ms`);
      assert.equal(j.partial, true);
      assert.equal(byId(j, "fleet").status, "timeout");
      assert.equal(byId(j, "local-1").status, "refreshed", "2xx with unparseable body is treated as refreshed (accounts unknown)");
      assert.equal(byId(j, "local-1").accounts, null);
      assert.equal(byId(j, "local-2").accounts, 4);
    } finally {
      await hub.stop();
      [hung, bad, good].forEach((b) => b.close());
    }
  });

  test("500 with malformed JSON -> status error 'HTTP 500'; ok:false with 200 -> error", async () => {
    const e500 = await bridge((_q, r) => {
      r.writeHead(500);
      r.end("<html>oops");
    });
    const okFalse = await bridge((_q, r) => r.end('{"ok":false,"error":"docker exec failed"}'));
    const hub = await startHub({ refreshEnv: { FLEET_QUOTA_REFRESH_URL: e500.url, LOCAL_QUOTA_REFRESH_URLS: okFalse.url } });
    try {
      const j = await refresh(hub);
      assert.deepEqual([byId(j, "fleet").status, byId(j, "fleet").error], ["error", "HTTP 500"]);
      assert.deepEqual([byId(j, "local").status, byId(j, "local").error], ["error", "docker exec failed"]);
    } finally {
      await hub.stop();
      e500.close();
      okFalse.close();
    }
  });

  test("bridge sends headers then stalls the body -> timeout (body read is bounded too)", async () => {
    const stall = await bridge((_q, r) => {
      r.writeHead(200, { "Content-Type": "application/json" });
      r.write('{"ok":');
    });
    const hub = await startHub({ refreshEnv: { FLEET_QUOTA_REFRESH_URL: stall.url }, quotaRefreshTimeoutMs: 400 });
    try {
      const t0 = Date.now();
      const j = await refresh(hub);
      assert.equal(byId(j, "fleet").status, "timeout");
      assert.ok(Date.now() - t0 < 1500);
    } finally {
      await hub.stop();
      stall.close();
    }
  });

  test("unix-socket bridge that accepts but never answers -> timeout", async () => {
    const dir = mkTmp("cuh-sock-");
    const sockPath = path.join(dir, "hang.sock");
    const srv = net.createServer(() => {});
    await new Promise((r) => srv.listen(sockPath, r));
    const hub = await startHub({ refreshEnv: { FLEET_QUOTA_REFRESH_SOCK: sockPath }, quotaRefreshTimeoutMs: 400 });
    try {
      const j = await refresh(hub);
      assert.equal(byId(j, "fleet").status, "timeout");
      assert.equal(byId(j, "fleet").target, "unix:hang.sock");
    } finally {
      await hub.stop();
      srv.close();
    }
  });

  test("bridge resets the connection mid-body -> offline/error, no crash", async () => {
    const reset = await bridge((req, r) => {
      r.writeHead(200, { "Content-Type": "application/json", "Content-Length": 1000 });
      r.write('{"ok":true');
      setTimeout(() => req.socket.destroy(), 20);
    });
    const hub = await startHub({ refreshEnv: { FLEET_QUOTA_REFRESH_URL: reset.url } });
    try {
      const j = await refresh(hub);
      assert.equal(byId(j, "fleet").ok, false);
      assert.ok(["offline", "error"].includes(byId(j, "fleet").status));
      assert.equal(hub.stats().internalErrors, 0);
    } finally {
      await hub.stop();
      reset.close();
    }
  });

  test("bridge redirect is refused (no SSRF pivot via 30x)", async () => {
    let followed = false;
    const target = await bridge((_q, r) => {
      followed = true;
      r.end('{"ok":true}');
    });
    const redir = await bridge((_q, r) => {
      r.writeHead(302, { Location: target.url });
      r.end();
    });
    const hub = await startHub({ refreshEnv: { FLEET_QUOTA_REFRESH_URL: redir.url } });
    try {
      const j = await refresh(hub);
      assert.equal(byId(j, "fleet").ok, false);
      assert.equal(followed, false);
    } finally {
      await hub.stop();
      target.close();
      redir.close();
    }
  });

  test("20 concurrent refreshes while every bridge hangs: one upstream call each, all answered after one timeout", async () => {
    const a = await bridge(() => {});
    const b = await bridge(() => {});
    const hub = await startHub({ refreshEnv: { FLEET_QUOTA_REFRESH_URL: a.url, LOCAL_QUOTA_REFRESH_URLS: b.url }, quotaRefreshTimeoutMs: 400 });
    try {
      const t0 = Date.now();
      const all = await Promise.all(Array.from({ length: 20 }, () => fetch(`${hub.base}/api/v1/quotas/refresh`, { method: "POST", headers: AUTH }).then((r) => r.status)));
      assert.deepEqual([...new Set(all)], [200]);
      assert.ok(Date.now() - t0 < 1500);
      assert.equal(a.hits.n, 1);
      assert.equal(b.hits.n, 1);
    } finally {
      await hub.stop();
      a.close();
      b.close();
    }
  });

  test("flapping bridge: failure, then recovery picked up by the next forced refresh", async () => {
    let up = false;
    const flap = await bridge((req, r) => {
      if (!up) return req.socket.destroy();
      r.end('{"ok":true,"accounts":2}');
    });
    const hub = await startHub({ refreshEnv: { FLEET_QUOTA_REFRESH_URL: flap.url }, quotaRefreshMinIntervalMs: 60000 });
    try {
      assert.equal(byId(await refresh(hub), "fleet").status, "offline");
      up = true;
      assert.equal((await refresh(hub)).debounced, true, "debounced within TTL");
      const j = await refresh(hub, "?force=1");
      assert.equal(byId(j, "fleet").status, "refreshed");
      assert.equal(j.partial, true, "local not configured still counts as partial");
    } finally {
      await hub.stop();
      flap.close();
    }
  });

  test("bridge flood: 2 MiB of garbage headers/body never crashes the hub", async () => {
    const flood = await bridge((_q, r) => {
      r.writeHead(200, { "X-Junk": "j".repeat(8000) });
      r.end(Buffer.alloc(2 * 1024 * 1024, 0xff));
    });
    const hub = await startHub({ refreshEnv: { FLEET_QUOTA_REFRESH_URL: flood.url } });
    try {
      const j = await refresh(hub);
      assert.equal(j.ok, true);
      assert.equal(hub.stats().internalErrors, 0);
    } finally {
      await hub.stop();
      flood.close();
    }
  });
});

describe("suite hygiene", () => {
  test("no uncaught exceptions / unhandled rejections during chaos", () => {
    assert.deepEqual(uncaught.map((e) => String(e?.message || e)), []);
  });
});
