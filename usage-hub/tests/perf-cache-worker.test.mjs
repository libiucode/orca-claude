// Versioned response cache + ETag/304, worker_threads read pool (self-healing, backpressure,
// timeouts), main-loop responsiveness under heavy cold reads, and the SSE version stream.

import assert from "node:assert/strict";
import { fork } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createReadPool } from "../src/read-pool.mjs";
import { createResponseCache } from "../src/response-cache.mjs";
import { createUsageHubServer } from "../src/server.mjs";
import { createSseHub } from "../src/sse.mjs";
import { createValidator } from "./helpers/schema-validate.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SPEC = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "docs", "openapi.json"), "utf8"));
const V = createValidator(SPEC);
const TOKEN = "perf-cache-worker-token-0123456789";
const AUTH = { Authorization: `Bearer ${TOKEN}` };
const JAUTH = { ...AUTH, "Content-Type": "application/json" };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const uncaught = [];
process.on("uncaughtException", (e) => uncaught.push(e));
process.on("unhandledRejection", (e) => uncaught.push(e));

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
  const dir = mkTmp("cuh-pcw-");
  const hub = createUsageHubServer({ dbPath: path.join(dir, "hub.db"), ingestToken: TOKEN, scanIntervalMs: 0, refreshEnv: {}, trustProxy: "loopback",
    // Pin the quota time bucket so a 10 s boundary can never fall between two requests of one test
    // (the rollover test overrides this explicitly).
    cacheTimeBucketMs: 1e12, ...opts });
  await new Promise((r) => hub.server.listen(0, "127.0.0.1", r));
  const port = hub.server.address().port;
  return { ...hub, dir, dbPath: path.join(dir, "hub.db"), port, base: `http://127.0.0.1:${port}`, stop: () => hub.close(500) };
}

let evSeq = 0;
const ev = (extra = {}) => ({ input_tokens: 50, output_tokens: 5, raw_model: "claude-opus-5-5", request_id: `pcw-${++evSeq}`, account_id: "acct@example.com", ...extra });
// Each write uses its own synthetic client IP so per-IP rate limits never interfere.
let ipSeq = 0;
const xff = () => ({ "X-Forwarded-For": `10.9.${(++ipSeq >> 8) & 255}.${ipSeq & 255}` });
async function ingest(hub, events) {
  const r = await fetch(`${hub.base}/api/v1/ingest`, { method: "POST", headers: { ...JAUTH, ...xff() }, body: JSON.stringify({ events, device: { device_id: "dev-pcw" } }) });
  assert.equal(r.status, 200);
  return r.json();
}
async function quotaIngest(hub, pct = 10) {
  const r = await fetch(`${hub.base}/api/v1/quotas/ingest`, { method: "POST", headers: { ...JAUTH, ...xff() }, body: JSON.stringify({ quotas: [{ provider: "codex", account_id: "q@example.com", five_hour_pct: pct }] }) });
  assert.equal(r.status, 200);
}
const get = (hub, p, headers = {}) => fetch(hub.base + p, { headers: { ...AUTH, ...headers } });

// ---------------------------------------------------------------------------------------------
describe("unit: response cache (LRU + singleflight)", () => {
  test("miss then hit returns the same value", async () => {
    const c = createResponseCache();
    let n = 0;
    const a = await c.getOrCompute("k", async () => `v${++n}`);
    const b = await c.getOrCompute("k", async () => `v${++n}`);
    assert.deepEqual([a.value, a.hit, b.value, b.hit, n], ["v1", false, "v1", true, 1]);
  });

  test("100 concurrent misses on one key run compute exactly once", async () => {
    const c = createResponseCache();
    let n = 0;
    const res = await Promise.all(Array.from({ length: 100 }, () => c.getOrCompute("k", async () => (await sleep(30), `v${++n}`))));
    assert.equal(n, 1);
    assert.equal(res.filter((r) => r.coalesced).length, 99);
    assert.equal(c.stats().coalesced, 99);
  });

  test("LRU evicts least-recently-used beyond maxEntries", async () => {
    const c = createResponseCache({ maxEntries: 3 });
    for (const k of ["a", "b", "c"]) await c.getOrCompute(k, async () => k);
    await c.getOrCompute("a", async () => "x"); // touch a
    await c.getOrCompute("d", async () => "d"); // evicts b
    assert.equal((await c.getOrCompute("a", async () => "NEW")).hit, true);
    assert.equal((await c.getOrCompute("b", async () => "NEW")).hit, false);
    assert.ok(c.stats().entries <= 3);
  });

  test("byte budget is enforced and oversize values are never stored", async () => {
    const c = createResponseCache({ maxBytes: 1000, maxEntryBytes: 600 });
    await c.getOrCompute("big", async () => "x".repeat(400)); // 800 bytes (UTF-16 estimate) > 600
    assert.equal(c.stats().oversize, 1);
    assert.equal(c.stats().entries, 0);
    for (const k of ["a", "b", "c"]) await c.getOrCompute(k, async () => "y".repeat(200));
    assert.ok(c.stats().bytes <= 1000);
    assert.ok(c.stats().evictions >= 1);
  });

  test("errors are not cached and the in-flight slot is released", async () => {
    const c = createResponseCache();
    await assert.rejects(c.getOrCompute("k", async () => Promise.reject(new Error("boom"))), /boom/);
    assert.equal(c.stats().inflight, 0);
    assert.equal((await c.getOrCompute("k", async () => "ok")).value, "ok");
  });

  test("concurrent waiters all receive the same rejection", async () => {
    const c = createResponseCache();
    const ps = Array.from({ length: 5 }, () => c.getOrCompute("k", async () => (await sleep(10), Promise.reject(new Error("e1")))));
    const out = await Promise.allSettled(ps);
    assert.ok(out.every((o) => o.status === "rejected" && /e1/.test(o.reason.message)));
  });

  test("disabled mode never stores but still coalesces concurrent identical work", async () => {
    const c = createResponseCache({ disabled: true });
    let n = 0;
    await Promise.all(Array.from({ length: 10 }, () => c.getOrCompute("k", async () => (await sleep(10), `v${++n}`))));
    await c.getOrCompute("k", async () => `v${++n}`);
    assert.equal(n, 2);
    assert.equal(c.stats().entries, 0);
    assert.equal(c.stats().hits, 0);
  });

  test("clear() drops entries and byte accounting", async () => {
    const c = createResponseCache();
    await c.getOrCompute("a", async () => "aaaa");
    c.clear();
    assert.deepEqual([c.stats().entries, c.stats().bytes], [0, 0]);
  });
});

// ---------------------------------------------------------------------------------------------
describe("unit: worker_threads read pool", () => {
  let dbPath;
  before(async () => {
    const hub = await startHub({ readWorkers: 0 });
    await ingest(hub, [ev(), ev(), ev()]);
    dbPath = path.join(mkTmp("cuh-pool-"), "copy.db");
    await hub.stop();
    fs.copyFileSync(hub.dbPath, dbPath);
  });

  test("spawns lazily, runs a multi-op plan in workers and returns JSON strings", async () => {
    const pool = createReadPool({ dbPath, size: 2 });
    try {
      assert.equal(pool.stats().workers, 0, "no workers before first task");
      const [sum, rows] = await pool.run([["getSummary", { range: "all" }], ["getBreakdown", { range: "all" }, "model"]]);
      assert.equal(typeof sum, "string");
      assert.equal(JSON.parse(sum).requests, 3);
      assert.ok(Array.isArray(JSON.parse(rows)));
      assert.ok(pool.stats().workers >= 1);
    } finally {
      await pool.close(500);
    }
  });

  test("inline mode (size 0) yields identical results", async () => {
    const { openUsageDb } = await import("../src/db.mjs");
    const store = openUsageDb(dbPath, { readOnly: true });
    const inline = createReadPool({ dbPath, size: 0, inlineStore: store });
    const pooled = createReadPool({ dbPath, size: 1 });
    try {
      const plan = [["getSummary", { range: "all" }], ["exportCsv", { range: "all" }, 100]];
      const a = await inline.run(plan);
      const b = await pooled.run(plan);
      assert.deepEqual(JSON.parse(a[0]), JSON.parse(b[0]));
      assert.equal(a[1], b[1]);
      assert.match(a[1], /^day_cst,ts,/);
    } finally {
      await pooled.close(500);
      store.close();
    }
  });

  test("read-only workers cannot write (query_only)", async () => {
    const { openUsageDb } = await import("../src/db.mjs");
    const ro = openUsageDb(dbPath, { readOnly: true });
    try {
      assert.throws(() => ro.ingestBatch([{ event_key: "x", ts: 1 }]));
    } finally {
      ro.close();
    }
  });

  test("unknown op is rejected with 500 and test hooks are off by default", async () => {
    const pool = createReadPool({ dbPath, size: 1 });
    try {
      await assert.rejects(pool.run([["dropEverything"]]), (e) => e.statusCode === 500);
      await assert.rejects(pool.run([["__crash"]]), (e) => e.statusCode === 500 && /unknown_read_op/.test(e.message));
      assert.equal(pool.stats().crashes, 0);
    } finally {
      await pool.close(500);
    }
  });

  test("worker errors propagate message + statusCode", async () => {
    const pool = createReadPool({ dbPath, size: 1, testHooks: true });
    try {
      await assert.rejects(pool.run([["__throw", "nope", 418]]), (e) => e.message === "nope" && e.statusCode === 418);
      assert.equal(pool.stats().failed, 1);
    } finally {
      await pool.close(500);
    }
  });

  test("crashed worker -> 503 worker_crashed, then automatic respawn serves the next task", async () => {
    const pool = createReadPool({ dbPath, size: 1, testHooks: true });
    try {
      await assert.rejects(pool.run([["__crash", 9]]), (e) => e.statusCode === 503 && e.message === "worker_crashed");
      const [s] = await pool.run([["getSummary", { range: "all" }]]);
      assert.equal(JSON.parse(s).requests, 3);
      const st = pool.stats();
      assert.deepEqual([st.crashes, st.restarts >= 1, st.workers], [1, true, 1]);
    } finally {
      await pool.close(500);
    }
  });

  test("crash loop (8 consecutive crashes) still self-heals", async () => {
    const pool = createReadPool({ dbPath, size: 2, testHooks: true });
    try {
      for (let i = 0; i < 8; i++) await assert.rejects(pool.run([["__crash"]]));
      const [s] = await pool.run([["getSummary", { range: "all" }]]);
      assert.equal(JSON.parse(s).requests, 3);
      assert.equal(pool.stats().crashes, 8);
    } finally {
      await pool.close(500);
    }
  });

  test("task timeout -> 503 query_timeout, worker terminated and replaced", async () => {
    const pool = createReadPool({ dbPath, size: 1, testHooks: true, taskTimeoutMs: 200 });
    try {
      const t0 = Date.now();
      await assert.rejects(pool.run([["__hang"]]), (e) => e.statusCode === 503 && e.message === "query_timeout" && e.retryAfter === 2);
      assert.ok(Date.now() - t0 < 2000);
      const [s] = await pool.run([["getSummary", { range: "all" }]]);
      assert.equal(JSON.parse(s).requests, 3);
      assert.equal(pool.stats().timeouts, 1);
    } finally {
      await pool.close(500);
    }
  });

  test("bounded queue: overflow is rejected immediately with 503 server_busy", async () => {
    const pool = createReadPool({ dbPath, size: 1, queueMax: 3, testHooks: true });
    try {
      await pool.run([["getSummary", {}]]); // worker spawned + ready
      const running = [pool.run([["__spin", 300]])];
      await sleep(50);
      for (let i = 0; i < 3; i++) running.push(pool.run([["__spin", 10]]));
      const t0 = Date.now();
      await assert.rejects(pool.run([["getSummary", {}]]), (e) => e.statusCode === 503 && e.message === "server_busy" && e.retryAfter === 1);
      assert.ok(Date.now() - t0 < 50, "rejection is immediate, not queued");
      await Promise.all(running);
      assert.equal(pool.stats().rejected, 1);
    } finally {
      await pool.close(500);
    }
  });

  test("tasks run in parallel across workers (4 × 300 ms spin ≈ 300 ms, not 1200 ms)", async () => {
    const pool = createReadPool({ dbPath, size: 4, testHooks: true });
    try {
      await Promise.all(Array.from({ length: 4 }, () => pool.run([["getSummary", {}]]))); // warm all 4
      const t0 = Date.now();
      await Promise.all(Array.from({ length: 4 }, () => pool.run([["__spin", 300]])));
      assert.ok(Date.now() - t0 < 900, `took ${Date.now() - t0}ms`);
    } finally {
      await pool.close(500);
    }
  });

  test("close() drains in-flight work, rejects new work, then terminates workers", async () => {
    const pool = createReadPool({ dbPath, size: 1, testHooks: true });
    const inflight = pool.run([["__spin", 200]]);
    await sleep(30);
    const closing = pool.close(2000);
    await assert.rejects(pool.run([["getSummary", {}]]), (e) => e.message === "shutting_down");
    assert.equal(await inflight.then((r) => r[0]), "null");
    await closing;
    assert.equal(pool.stats().workers, 0, "close() resolves only after the workers have exited");
  });

  test("close() past its grace period rejects stuck work with shutting_down", async () => {
    const pool = createReadPool({ dbPath, size: 1, testHooks: true, taskTimeoutMs: 60000 });
    const stuck = pool.run([["__hang"]]);
    await sleep(50);
    const stuckRejected = assert.rejects(stuck, (e) => e.message === "shutting_down");
    const t0 = Date.now();
    await pool.close(200);
    await stuckRejected;
    assert.ok(Date.now() - t0 < 1500);
    assert.equal(pool.stats().workers, 0);
  });
});

// ---------------------------------------------------------------------------------------------
describe("unit: SSE hub", () => {
  function fakeClient(ip = "1.1.1.1") {
    const chunks = [];
    const handlers = {};
    const res = {
      destroyed: false,
      writableEnded: false,
      writableLength: 0,
      write: (c) => chunks.push(c),
      end: () => (res.writableEnded = true),
      destroy: () => (res.destroyed = true),
      on: (e, f) => (handlers[e] = f),
    };
    const req = { socket: { setNoDelay() {}, setKeepAlive() {} }, on: (e, f) => (handlers["req:" + e] = f) };
    return { req, res, chunks, handlers, ip };
  }

  test("hello frame first, then broadcast frames with monotonic ids", () => {
    const hub = createSseHub({ heartbeatMs: 60000 });
    const c = fakeClient();
    hub.add(c.req, c.res, c.ip, { eventsVersion: 1, quotasVersion: 2, heartbeatMs: 60000 });
    hub.broadcast("version", { eventsVersion: 2 });
    assert.equal(c.chunks[0], "retry: 3000\n\n");
    assert.match(c.chunks[1], /^id: 1\nevent: hello\ndata: \{"eventsVersion":1/);
    assert.match(c.chunks[2], /^id: 2\nevent: version\n/);
    hub.close();
  });

  test("global and per-IP limits", () => {
    const hub = createSseHub({ maxClients: 3, maxPerIp: 2, heartbeatMs: 60000 });
    for (const ip of ["a", "a"]) {
      const c = fakeClient(ip);
      hub.add(c.req, c.res, ip, {});
    }
    assert.equal(hub.canAccept("a"), "too_many_streams");
    assert.equal(hub.canAccept("b"), "");
    const c = fakeClient("b");
    hub.add(c.req, c.res, "b", {});
    assert.equal(hub.canAccept("c"), "too_many_streams");
    hub.close();
    assert.equal(hub.canAccept("z"), "shutting_down");
  });

  test("disconnect removes the client (no leak)", () => {
    const hub = createSseHub({ heartbeatMs: 60000 });
    const c = fakeClient();
    hub.add(c.req, c.res, c.ip, {});
    assert.equal(hub.stats().clients, 1);
    c.handlers["req:close"]();
    c.handlers["close"]?.();
    assert.deepEqual([hub.stats().clients, hub.stats().closed], [0, 1]);
    hub.close();
  });

  test("slow consumer over the buffer cap is dropped", () => {
    const hub = createSseHub({ heartbeatMs: 60000, maxBufferedBytes: 10 });
    const c = fakeClient();
    hub.add(c.req, c.res, c.ip, {});
    c.res.writableLength = 11;
    hub.broadcast("version", {});
    assert.equal(c.res.destroyed, true);
    assert.deepEqual([hub.stats().clients, hub.stats().dropped], [0, 1]);
    hub.close();
  });

  test("heartbeat comments are emitted on the interval", async () => {
    const hub = createSseHub({ heartbeatMs: 50 });
    const c = fakeClient();
    hub.add(c.req, c.res, c.ip, {});
    const pings = () => c.chunks.filter((x) => x.startsWith(": ping ")).length;
    const deadline = Date.now() + 3000;
    while (pings() < 2 && Date.now() < deadline) await sleep(20);
    assert.ok(pings() >= 2, `expected >=2 pings, got ${pings()}`);
    hub.close();
  });

  test("close() sends a shutdown frame and ends every stream", () => {
    const hub = createSseHub({ heartbeatMs: 60000 });
    const cs = [fakeClient(), fakeClient()];
    for (const c of cs) hub.add(c.req, c.res, c.ip, {});
    hub.close();
    for (const c of cs) {
      assert.match(c.chunks.at(-1), /event: shutdown/);
      assert.equal(c.res.writableEnded, true);
    }
    assert.equal(hub.stats().clients, 0);
  });
});

// ---------------------------------------------------------------------------------------------
describe("ETag / 304 / invalidation per endpoint", () => {
  let hub;
  before(async () => {
    hub = await startHub();
    await ingest(hub, [ev(), ev({ raw_model: "gpt-6.3-astra" })]);
    await quotaIngest(hub, 5);
  });
  after(async () => hub.stop());

  // [path, invalidated by quota writes?, strong etag?]
  const ENDPOINTS = [
    ["/api/v1/dashboard?range=all", true, false],
    ["/api/dashboard?range=all", true, false],
    ["/api/v1/providers?range=all", false, false],
    ["/api/providers?range=all", false, false],
    ["/api/v1/summary?range=all", false, false],
    ["/api/v1/breakdown?range=all&by=account", true, false],
    ["/api/v1/timeseries?range=all&groupBy=provider", false, false],
    ["/api/v1/devices?range=all", false, false],
    ["/api/v1/quotas", true, false],
    ["/api/v1/export.json?range=all", false, true],
    ["/api/v1/export.csv?range=all", false, true],
  ];

  for (const [p, quotaDep, strong] of ENDPOINTS) {
    test(`${p}: 200 with ${strong ? "strong" : "weak"} ETag + private no-cache, then 304 with empty body`, async () => {
      const r1 = await get(hub, p);
      assert.equal(r1.status, 200);
      const etag = r1.headers.get("etag");
      assert.match(etag, strong ? /^"[A-Za-z0-9_-]{32}"$/ : /^W\/"[A-Za-z0-9_-]{32}"$/);
      assert.equal(r1.headers.get("cache-control"), "private, no-cache");
      assert.match(r1.headers.get("vary"), /Authorization/);
      await r1.arrayBuffer();
      const r2 = await get(hub, p, { "If-None-Match": etag });
      assert.equal(r2.status, 304);
      assert.equal(r2.headers.get("etag"), etag);
      assert.equal((await r2.text()).length, 0);
      assert.equal(r2.headers.get("x-content-type-options"), "nosniff");
    });

    test(`${p}: ingest invalidates (new ETag, fresh body, old ETag -> 200)`, async () => {
      const r1 = await get(hub, p);
      const etag = r1.headers.get("etag");
      await r1.arrayBuffer();
      await ingest(hub, [ev({ project: `inv-${evSeq}` })]);
      const r2 = await get(hub, p, { "If-None-Match": etag });
      assert.equal(r2.status, 200);
      assert.notEqual(r2.headers.get("etag"), etag);
      await r2.arrayBuffer();
    });

    test(`${p}: quota write ${quotaDep ? "invalidates" : "does NOT invalidate"} the ETag`, async () => {
      const r1 = await get(hub, p);
      const etag = r1.headers.get("etag");
      await r1.arrayBuffer();
      await quotaIngest(hub, 10 + (evSeq % 80));
      const r2 = await get(hub, p, { "If-None-Match": etag });
      assert.equal(r2.status, quotaDep ? 200 : 304);
      await r2.arrayBuffer();
    });
  }

  test("If-None-Match weak comparison: W/ prefix, lists and * all match", async () => {
    const r = await get(hub, "/api/v1/summary?range=all");
    const etag = r.headers.get("etag");
    await r.arrayBuffer();
    const bare = etag.replace(/^W\//, "");
    for (const h of [bare, `"nope", ${etag}`, `W/"x",${bare}`, "*"]) {
      const r2 = await get(hub, "/api/v1/summary?range=all", { "If-None-Match": h });
      assert.equal(r2.status, 304, h);
    }
    const miss = await get(hub, "/api/v1/summary?range=all", { "If-None-Match": '"different"' });
    assert.equal(miss.status, 200);
  });

  test("ETag depends on query: different filters never share an ETag", async () => {
    const tags = new Set();
    for (const q of ["range=all", "range=7d", "range=all&provider=codex", "range=all&account=acct@example.com"]) {
      const r = await get(hub, `/api/v1/summary?${q}`);
      tags.add(r.headers.get("etag"));
      await r.arrayBuffer();
    }
    assert.equal(tags.size, 4);
  });

  test("X-Cache: miss, then hit, with identical bodies apart from serverTime", async () => {
    await ingest(hub, [ev()]);
    const a = await get(hub, "/api/v1/dashboard?range=all");
    const b = await get(hub, "/api/v1/dashboard?range=all");
    assert.equal(a.headers.get("x-cache"), "miss");
    assert.equal(b.headers.get("x-cache"), "hit");
    const ja = await a.json();
    const jb = await b.json();
    delete ja.serverTime;
    delete jb.serverTime;
    assert.deepEqual(ja, jb);
  });

  test("cached responses still conform to the OpenAPI schema", async () => {
    const r = await (await get(hub, "/api/v1/dashboard?range=all")).json();
    assert.deepEqual(V.validate({ $ref: "#/components/schemas/DashboardResponse" }, r), []);
    const q = await (await get(hub, "/api/v1/quotas")).json();
    assert.deepEqual(V.validate({ $ref: "#/components/schemas/QuotasResponse" }, q), []);
  });

  test("ETags never survive a server restart (boot id in the key)", async () => {
    const other = await startHub();
    try {
      const a = await get(hub, "/api/v1/summary?range=all");
      const b = await get(other, "/api/v1/summary?range=all");
      assert.notEqual(a.headers.get("etag"), b.headers.get("etag"));
      await a.arrayBuffer();
      await b.arrayBuffer();
    } finally {
      await other.stop();
    }
  });

  test("304 responses are counted and carry no Content-Type body", async () => {
    const before = hub.stats().notModified;
    const r = await get(hub, "/api/v1/devices?range=all");
    const etag = r.headers.get("etag");
    await r.arrayBuffer();
    const n = await get(hub, "/api/v1/devices?range=all", { "If-None-Match": etag });
    assert.equal(n.status, 304);
    assert.equal(hub.stats().notModified, before + 1);
  });
});

// ---------------------------------------------------------------------------------------------
describe("read-your-writes consistency (zero stale cache)", () => {
  let hub;
  before(async () => {
    hub = await startHub();
  });
  after(async () => hub.stop());

  test("200 sequential ingest-then-read rounds: every read reflects the write just acknowledged", async () => {
    for (let i = 1; i <= 200; i++) {
      await ingest(hub, [ev({ device_id: "seq" })]);
      // alternate warm reads so the cache is always populated before the next write
      const s = await (await get(hub, "/api/v1/summary?range=all")).json();
      assert.equal(s.summary.requests, i, `round ${i}`);
    }
    assert.ok(hub.stats().cache.misses >= 200);
  });

  test("quota ingest is immediately visible in /quotas, /dashboard and /breakdown", async () => {
    for (const pct of [11, 42, 77]) {
      await quotaIngest(hub, pct);
      const q = await (await get(hub, "/api/v1/quotas")).json();
      assert.equal(q.accounts.find((a) => a.account_id === "q@example.com").five_hour_pct, pct);
      const d = await (await get(hub, "/api/v1/dashboard?range=all")).json();
      assert.equal(d.allQuotas.find((a) => a.account_id === "q@example.com").five_hour_pct, pct);
    }
  });

  test("concurrent writers + readers: no read started after an acked write misses it", async () => {
    const acked = [];
    const violations = [];
    await Promise.all(
      Array.from({ length: 30 }, async (_, i) => {
        await ingest(hub, [ev({ project: `cc-${i}` })]);
        acked.push(i);
        const snapshot = acked.length;
        const before = (await (await get(hub, "/api/v1/summary?range=all")).json()).summary.requests;
        // `before` counts all events; it must include at least everything acked before the read began.
        if (before < 200 + snapshot) violations.push({ i, before, snapshot });
      }),
    );
    assert.deepEqual(violations, []);
  });

  test("export.csv right after ingest contains the new row (strong ETag rolls)", async () => {
    const r1 = await get(hub, "/api/v1/export.csv?range=all&limit=50000");
    const etag = r1.headers.get("etag");
    await r1.text();
    await ingest(hub, [ev({ project: "fresh-row-marker" })]);
    const r2 = await get(hub, "/api/v1/export.csv?range=all&limit=50000", { "If-None-Match": etag });
    assert.equal(r2.status, 200);
    assert.ok((await r2.text()).includes("fresh-row-marker"));
  });

  test("rescan with a fleet dir bumps both versions (dashboard ETag rolls); without one it is a no-op", async () => {
    const r0 = await get(hub, "/api/v1/dashboard?range=all");
    const tag0 = r0.headers.get("etag");
    await r0.arrayBuffer();
    await fetch(`${hub.base}/api/v1/rescan`, { method: "POST", headers: JAUTH, body: "{}" });
    assert.equal((await get(hub, "/api/v1/dashboard?range=all", { "If-None-Match": tag0 })).status, 304, "skipped rescan changes nothing");
    const fleetDir = mkTmp("cuh-fleet-");
    fs.mkdirSync(path.join(fleetDir, "instances"));
    const h2 = await startHub({ fleetInstancesDir: path.join(fleetDir, "instances"), fleetStateDir: fleetDir });
    try {
      const r1 = await get(h2, "/api/v1/dashboard?range=all");
      const etag = r1.headers.get("etag");
      await r1.arrayBuffer();
      const v0 = h2.stats().versions;
      await fetch(`${h2.base}/api/v1/rescan`, { method: "POST", headers: JAUTH, body: "{}" });
      const v1 = h2.stats().versions;
      assert.ok(v1.eventsVersion > v0.eventsVersion && v1.quotasVersion > v0.quotasVersion);
      assert.equal((await get(h2, "/api/v1/dashboard?range=all", { "If-None-Match": etag })).status, 200);
    } finally {
      await h2.stop();
    }
  });

  test("quota refresh bumps the quota version and returns the fresh view", async () => {
    const v0 = hub.stats().versions.quotasVersion;
    const j = await (await fetch(`${hub.base}/api/v1/quotas/refresh?force=1`, { method: "POST", headers: AUTH })).json();
    assert.ok(hub.stats().versions.quotasVersion > v0);
    assert.deepEqual(V.validate({ $ref: "#/components/schemas/RefreshResponse" }, j), []);
  });

  test("quota-bearing reads roll over with the time bucket even without writes", async () => {
    const h2 = await startHub({ cacheTimeBucketMs: 1000 });
    try {
      const a = await get(h2, "/api/v1/quotas");
      const etag = a.headers.get("etag");
      await a.arrayBuffer();
      const s = await get(h2, "/api/v1/summary?range=all");
      const sTag = s.headers.get("etag");
      await s.arrayBuffer();
      await sleep(1100);
      assert.equal((await get(h2, "/api/v1/quotas", { "If-None-Match": etag })).status, 200, "quota view re-evaluated");
      assert.equal((await get(h2, "/api/v1/summary?range=all", { "If-None-Match": sTag })).status, 304, "event-only view unaffected");
    } finally {
      await h2.stop();
    }
  });

  test("CACHE_DISABLED: never serves from cache, still correct, still answers 304", async () => {
    const h2 = await startHub({ cacheDisabled: "1" });
    try {
      await ingest(h2, [ev()]);
      const a = await get(h2, "/api/v1/summary?range=all");
      const b = await get(h2, "/api/v1/summary?range=all");
      assert.deepEqual([a.headers.get("x-cache"), b.headers.get("x-cache")], ["miss", "miss"]);
      assert.equal(h2.stats().cache.entries, 0);
      assert.equal((await get(h2, "/api/v1/summary?range=all", { "If-None-Match": b.headers.get("etag") })).status, 304);
      await ingest(h2, [ev()]);
      assert.equal((await (await get(h2, "/api/v1/summary?range=all")).json()).summary.requests, 2);
    } finally {
      await h2.stop();
    }
  });

  test("LRU stays bounded under 300 distinct queries", async () => {
    const h2 = await startHub({ cacheMaxEntries: 50 });
    try {
      for (let i = 0; i < 300; i++) await (await get(h2, `/api/v1/summary?range=all&project=p${i}`)).arrayBuffer();
      assert.ok(h2.stats().cache.entries <= 50);
      assert.ok(h2.stats().cache.evictions >= 250);
    } finally {
      await h2.stop();
    }
  });
});

// ---------------------------------------------------------------------------------------------
describe("concurrency: cold-cache singleflight, backpressure, self-healing", () => {
  test("100 identical concurrent cold dashboards -> exactly 1 worker plan", async () => {
    const hub = await startHub();
    try {
      await ingest(hub, Array.from({ length: 200 }, () => ev()));
      const before = hub.readPool.stats().completed;
      const res = await Promise.all(Array.from({ length: 100 }, () => get(hub, "/api/v1/dashboard?range=all").then(async (r) => [r.status, r.headers.get("x-cache"), (await r.json()).summary.requests])));
      assert.ok(res.every(([s, , n]) => s === 200 && n === 200));
      assert.equal(hub.readPool.stats().completed - before, 1);
      assert.equal(res.filter(([, c]) => c === "coalesced").length, 99);
    } finally {
      await hub.stop();
    }
  });

  test("100 distinct concurrent cold queries all succeed through the bounded pool", async () => {
    const hub = await startHub({ readWorkers: 2, readQueueMax: 200 });
    try {
      await ingest(hub, Array.from({ length: 100 }, (_, i) => ev({ project: `p${i % 10}` })));
      const st = await Promise.all(Array.from({ length: 100 }, (_, i) => get(hub, `/api/v1/breakdown?range=all&by=project&project=p${i % 10}&account=a${i}`).then((r) => r.status)));
      assert.deepEqual([...new Set(st)], [200]);
      assert.ok(hub.readPool.stats().maxQueued > 2, "work actually queued");
      assert.equal(hub.stats().internalErrors, 0);
    } finally {
      await hub.stop();
    }
  });

  test("queue saturation -> HTTP 503 server_busy + Retry-After, Error envelope", async () => {
    const hub = await startHub({ readWorkers: 1, readQueueMax: 2, readPoolTestHooks: true });
    try {
      await hub.readPool.run([["getSummary", {}]]); // worker ready: 1 running + 2 queued = saturated
      const blockers = [hub.readPool.run([["__spin", 400]]), hub.readPool.run([["__spin", 10]]), hub.readPool.run([["__spin", 10]])];
      await sleep(50);
      const r = await get(hub, "/api/v1/summary?range=all&project=cold");
      assert.equal(r.status, 503);
      assert.equal(r.headers.get("retry-after"), "1");
      const body = await r.json();
      assert.deepEqual(body, { ok: false, error: "server_busy" });
      assert.deepEqual(V.validate({ $ref: "#/components/schemas/Error" }, body), []);
      await Promise.all(blockers);
      assert.equal((await get(hub, "/api/v1/summary?range=all&project=cold")).status, 200, "recovers once drained");
    } finally {
      await hub.stop();
    }
  });

  test("a cached hit is still served while the pool is saturated", async () => {
    const hub = await startHub({ readWorkers: 1, readQueueMax: 1, readPoolTestHooks: true });
    try {
      await (await get(hub, "/api/v1/summary?range=all")).arrayBuffer(); // warms worker + cache
      const blockers = [hub.readPool.run([["__spin", 300]]), hub.readPool.run([["__spin", 10]])];
      await sleep(30);
      const r = await get(hub, "/api/v1/summary?range=all");
      assert.equal(r.status, 200);
      assert.equal(r.headers.get("x-cache"), "hit");
      await Promise.all(blockers);
    } finally {
      await hub.stop();
    }
  });

  test("worker crash during service: request gets 503 worker_crashed, the next one 200", async () => {
    const hub = await startHub({ readWorkers: 1, readPoolTestHooks: true });
    try {
      await (await get(hub, "/api/v1/summary?range=7d")).arrayBuffer(); // warm worker
      await assert.rejects(hub.readPool.run([["__crash", 3]]), /worker_crashed/);
      const r = await get(hub, "/api/v1/dashboard?range=all");
      assert.equal(r.status, 200);
      assert.equal(hub.stats().readPool.crashes, 1);
      assert.ok(hub.stats().readPool.restarts >= 1);
    } finally {
      await hub.stop();
    }
  });

  test("query timeout surfaces as 503 query_timeout with Retry-After 2", async () => {
    const hub = await startHub({ readWorkers: 1, readTimeoutMs: 200, readPoolTestHooks: true });
    try {
      await assert.rejects(hub.readPool.run([["__hang"]]), (e) => e.message === "query_timeout");
      assert.equal((await get(hub, "/api/v1/summary?range=all")).status, 200);
    } finally {
      await hub.stop();
    }
  });

  test("inline mode (DB_READ_WORKERS=0) serves every cached endpoint identically", async () => {
    const a = await startHub({ readWorkers: 0 });
    try {
      await ingest(a, [ev(), ev()]);
      for (const p of ["/api/v1/dashboard?range=all", "/api/v1/summary?range=all", "/api/v1/export.csv?range=all", "/api/v1/quotas"]) {
        const r = await get(a, p);
        assert.equal(r.status, 200, p);
        assert.ok(r.headers.get("etag"));
        await r.arrayBuffer();
      }
      assert.equal(a.readPool.stats().workers, 0);
    } finally {
      await a.stop();
    }
  });

  test("hub.close() with workers running leaves no worker threads behind", async () => {
    const hub = await startHub({ readWorkers: 3 });
    await Promise.all(Array.from({ length: 6 }, (_, i) => get(hub, `/api/v1/summary?range=all&project=x${i}`).then((r) => r.arrayBuffer())));
    assert.ok(hub.readPool.stats().workers >= 1);
    await hub.stop();
    await sleep(50);
    assert.equal(hub.readPool.stats().workers, 0);
    assert.equal(hub.readPool.stats().closing, true);
  });
});

// ---------------------------------------------------------------------------------------------
describe("main event loop stays responsive under heavy cold reads", () => {
  /** Forks the prober and resolves once its warm-up is done; stop() returns its percentiles. */
  function startProber(base) {
    const child = fork(path.join(__dirname, "helpers", "healthz-prober.mjs"), [base], { stdio: ["ignore", "ignore", "inherit", "ipc"] });
    let report;
    const done = new Promise((resolve) => (report = resolve));
    return new Promise((ready) => {
      child.on("message", (m) => (m && m.ready ? ready(api) : report(m)));
      const api = {
        stop: () => {
          child.send("stop");
          return done;
        },
      };
    });
  }

  test("4 workers burning CPU for 800 ms: /healthz P95 < 50 ms (out-of-process prober)", async () => {
    const hub = await startHub({ readWorkers: 4, readPoolTestHooks: true });
    try {
      await Promise.all(Array.from({ length: 4 }, () => hub.readPool.run([["getSummary", {}]])));
      const prober = await startProber(hub.base);
      await Promise.all(Array.from({ length: 8 }, () => hub.readPool.run([["__spin", 400]])));
      const r = await prober.stop();
      assert.ok(r.n >= 20, `probes ${r.n}`);
      assert.ok(r.p95 < 50, `healthz p95 ${r.p95}ms (p50 ${r.p50}, max ${r.max})`);
    } finally {
      await hub.stop();
    }
  });

  test("100 distinct cold dashboards + heavy cold CSV exports on 6k events: /healthz P95 < 50 ms; inline mode is measurably worse", async () => {
    const run = async (readWorkers) => {
      const hub = await startHub({ readWorkers });
      try {
        for (let k = 0; k < 6; k++) await ingest(hub, Array.from({ length: 1000 }, (_, i) => ev({ project: `p${i % 9}`, device_id: `d${i % 7}`, ts: Date.now() - i * 60000 })));
        const prober = await startProber(hub.base);
        const reads = [
          ...Array.from({ length: 100 }, (_, i) => get(hub, `/api/v1/dashboard?range=all&project=p${i % 9}&device=d${i % 7}&model=${i % 2 ? "" : "m"}`).then((r) => r.arrayBuffer())),
          ...Array.from({ length: 16 }, (_, i) => get(hub, `/api/v1/export.csv?range=all&limit=${5000 + i}`).then((r) => r.arrayBuffer())),
        ];
        await Promise.all(reads);
        return await prober.stop();
      } finally {
        await hub.stop();
      }
    };
    const pooled = await run(4);
    const inline = await run(0);
    assert.ok(pooled.p95 < 50, `pooled healthz p95 ${pooled.p95}ms`);
    assert.ok(inline.max > pooled.p95 * 2, `inline max ${inline.max}ms vs pooled p95 ${pooled.p95}ms`);
  });

  test("a 5000-event ingest batch is chunked: /healthz stays responsive during the write", async () => {
    const hub = await startHub();
    try {
      const prober = await startProber(hub.base);
      const t0 = performance.now();
      const r = await ingest(hub, Array.from({ length: 5000 }, () => ev()));
      const ingestMs = performance.now() - t0;
      const pr = await prober.stop();
      assert.equal(r.accepted, 5000);
      // An unchunked write would stall every probe for the whole batch (max ~= ingestMs). Chunked, the
      // worst probe is a small slice of it; the relative bound stays meaningful on a contended host.
      assert.ok(pr.max < Math.max(250, ingestMs / 2), `healthz max ${pr.max}ms vs ingest ${ingestMs.toFixed(0)}ms`);
      assert.ok(pr.p50 < 50, `healthz p50 during write ${pr.p50}ms`);
    } finally {
      await hub.stop();
    }
  });
});

// ---------------------------------------------------------------------------------------------
describe("SSE /api/v1/events/stream", () => {
  /** Opens a stream; returns { status, headers, frames[], close(), waitFor(pred) }. */
  function openStream(hub, headers = AUTH) {
    return new Promise((resolve, reject) => {
      const req = http.get({ host: "127.0.0.1", port: hub.port, path: "/api/v1/events/stream", headers, agent: false }, (res) => {
        const frames = [];
        const waiters = [];
        let buf = "";
        res.setEncoding("utf8");
        res.on("data", (d) => {
          buf += d;
          let i;
          while ((i = buf.indexOf("\n\n")) >= 0) {
            const raw = buf.slice(0, i);
            buf = buf.slice(i + 2);
            const f = { raw };
            for (const line of raw.split("\n")) {
              if (line.startsWith(":")) f.comment = line.slice(1).trim();
              else {
                const k = line.slice(0, line.indexOf(":"));
                f[k] = line.slice(line.indexOf(":") + 1).trim();
              }
            }
            if (f.data) f.json = JSON.parse(f.data);
            frames.push(f);
            for (const w of [...waiters]) if (w.pred(f)) waiters.splice(waiters.indexOf(w), 1) && w.resolve(f);
          }
        });
        let ended = false;
        res.on("end", () => (ended = true));
        resolve({
          status: res.statusCode,
          headers: res.headers,
          frames,
          res,
          ended: () => ended,
          close: () => req.destroy(),
          waitFor: (pred, ms = 3000) =>
            new Promise((ok, fail) => {
              const hit = frames.find(pred);
              if (hit) return ok(hit);
              const w = { pred, resolve: ok };
              waiters.push(w);
              setTimeout(() => fail(new Error("timeout waiting for SSE frame")), ms).unref();
            }),
        });
      });
      req.on("error", reject);
    });
  }

  let hub;
  before(async () => {
    hub = await startHub({ sseHeartbeatMs: 200, sseCoalesceMs: 50 });
  });
  after(async () => hub.stop());

  test("401 without credentials, 405 for POST", async () => {
    const s = await openStream(hub, {});
    assert.equal(s.status, 401);
    s.close();
    const r = await fetch(`${hub.base}/api/v1/events/stream`, { method: "POST", headers: AUTH });
    assert.equal(r.status, 405);
  });

  test("bearer auth: event-stream headers, retry hint, hello frame matching SseHello", async () => {
    const s = await openStream(hub);
    try {
      assert.equal(s.status, 200);
      assert.match(s.headers["content-type"], /^text\/event-stream/);
      assert.equal(s.headers["cache-control"], "no-store, no-transform");
      assert.equal(s.headers["x-accel-buffering"], "no");
      const hello = await s.waitFor((f) => f.event === "hello");
      assert.deepEqual(V.validate({ $ref: "#/components/schemas/SseHello" }, hello.json), []);
      assert.equal(s.frames[0].retry, "3000");
    } finally {
      s.close();
    }
  });

  test("session-cookie auth works (EventSource cannot send headers)", async () => {
    const login = await fetch(`${hub.base}/api/auth/login`, { method: "POST", headers: { "Content-Type": "application/json", ...xff() }, body: JSON.stringify({ token: TOKEN }) });
    const cookie = login.headers.get("set-cookie").split(";")[0];
    const s = await openStream(hub, { Cookie: cookie });
    try {
      assert.equal(s.status, 200);
      await s.waitFor((f) => f.event === "hello");
    } finally {
      s.close();
    }
  });

  test("ingest triggers a version frame (SseVersion schema, reason ingest, new eventsVersion)", async () => {
    const s = await openStream(hub);
    try {
      const hello = await s.waitFor((f) => f.event === "hello");
      await ingest(hub, [ev()]);
      const v = await s.waitFor((f) => f.event === "version");
      assert.deepEqual(V.validate({ $ref: "#/components/schemas/SseVersion" }, v.json), []);
      assert.ok(v.json.eventsVersion > hello.json.eventsVersion);
      assert.ok(v.json.reasons.includes("ingest"));
    } finally {
      s.close();
    }
  });

  test("quota ingest -> reason quota_ingest; quotasVersion advances", async () => {
    const s = await openStream(hub);
    try {
      const hello = await s.waitFor((f) => f.event === "hello");
      await quotaIngest(hub, 33);
      const v = await s.waitFor((f) => f.event === "version" && f.json.reasons.includes("quota_ingest"));
      assert.ok(v.json.quotasVersion > hello.json.quotasVersion);
    } finally {
      s.close();
    }
  });

  test("bursts are coalesced: 10 rapid writes -> at most 3 version frames, final versions exact", async () => {
    const s = await openStream(hub);
    try {
      await s.waitFor((f) => f.event === "hello");
      await Promise.all(Array.from({ length: 10 }, () => ingest(hub, [ev()])));
      await sleep(200);
      const vs = s.frames.filter((f) => f.event === "version");
      assert.ok(vs.length >= 1 && vs.length <= 3, `${vs.length} frames`);
      assert.equal(vs.at(-1).json.eventsVersion, hub.stats().versions.eventsVersion);
    } finally {
      s.close();
    }
  });

  test("frames carry only counters: no tokens, emails, projects or usage data", async () => {
    const s = await openStream(hub);
    try {
      await s.waitFor((f) => f.event === "hello");
      await ingest(hub, [ev({ project: "secret-project-xyz", account_id: "leak@example.com" })]);
      await s.waitFor((f) => f.event === "version");
      const all = s.frames.map((f) => f.raw).join("\n");
      for (const leak of [TOKEN, "secret-project-xyz", "leak@example.com", "input_tokens"]) assert.equal(all.includes(leak), false, leak);
    } finally {
      s.close();
    }
  });

  test("event ids are strictly increasing", async () => {
    const s = await openStream(hub);
    try {
      await s.waitFor((f) => f.event === "hello");
      await ingest(hub, [ev()]);
      await s.waitFor((f) => f.event === "version");
      const ids = s.frames.filter((f) => f.id).map((f) => Number(f.id));
      assert.ok(ids.every((x, i) => i === 0 || x > ids[i - 1]), String(ids));
    } finally {
      s.close();
    }
  });

  test("heartbeat comments keep idle streams alive", async () => {
    const s = await openStream(hub);
    try {
      await s.waitFor((f) => f.comment && f.comment.startsWith("ping"), 1500);
    } finally {
      s.close();
    }
  });

  test("50 connect/abort cycles leave zero registered clients (no leak)", async () => {
    for (let i = 0; i < 50; i++) {
      const s = await openStream(hub, { ...AUTH, ...xff() });
      if (i % 2) await s.waitFor((f) => f.event === "hello");
      s.close();
    }
    await sleep(100);
    assert.equal(hub.sse.stats().clients, 0);
    assert.ok(hub.sse.stats().closed >= 50);
  });

  test("per-IP limit -> 503 too_many_streams with Retry-After", async () => {
    const h2 = await startHub({ sseMaxPerIp: 2 });
    const streams = [];
    try {
      for (let i = 0; i < 2; i++) streams.push(await openStream(h2, { ...AUTH, "X-Forwarded-For": "10.77.0.1" }));
      const r = await fetch(`${h2.base}/api/v1/events/stream`, { headers: { ...AUTH, "X-Forwarded-For": "10.77.0.1" } });
      assert.equal(r.status, 503);
      assert.equal(r.headers.get("retry-after"), "5");
      assert.deepEqual(await r.json(), { ok: false, error: "too_many_streams" });
      const other = await openStream(h2, { ...AUTH, "X-Forwarded-For": "10.77.0.2" });
      assert.equal(other.status, 200);
      streams.push(other);
    } finally {
      streams.forEach((s) => s.close());
      await h2.stop();
    }
  });

  test("global limit -> 503 once SSE_MAX_CLIENTS streams are open", async () => {
    const h2 = await startHub({ sseMaxClients: 3, sseMaxPerIp: 10 });
    const streams = [];
    try {
      for (let i = 0; i < 3; i++) streams.push(await openStream(h2, { ...AUTH, ...xff() }));
      const r = await fetch(`${h2.base}/api/v1/events/stream`, { headers: { ...AUTH, ...xff() } });
      assert.equal(r.status, 503);
    } finally {
      streams.forEach((s) => s.close());
      await h2.stop();
    }
  });

  test("graceful close(): open streams receive a shutdown frame and close() is not blocked", async () => {
    const h2 = await startHub();
    const s = await openStream(h2);
    await s.waitFor((f) => f.event === "hello");
    const t0 = Date.now();
    await h2.stop();
    assert.ok(Date.now() - t0 < 1500, `close took ${Date.now() - t0}ms`);
    const sd = await s.waitFor((f) => f.event === "shutdown");
    assert.deepEqual(V.validate({ $ref: "#/components/schemas/SseShutdown" }, sd.json), []);
    await sleep(50);
    assert.equal(s.ended(), true);
  });
});

describe("suite hygiene", () => {
  test("no uncaught exceptions or unhandled rejections", () => {
    assert.deepEqual(uncaught.map((e) => String(e?.message || e)), []);
  });
});
