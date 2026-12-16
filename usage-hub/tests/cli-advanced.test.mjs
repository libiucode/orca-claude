// Node 4/5 soak, round 2: async orca + quota-bridge singleflight, spool compaction engine and
// `cusage spool`, `cusage doctor`, systemd --user units, credential-free installers, and a
// 50,000-event offline spool replay stress test. Deterministic: every test uses its own /tmp
// sandbox, local mock Hubs or the real Hub, and mock orca processes.

import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { after, describe, test } from "node:test";
import {
  buildSystemdUnits,
  collectLocalQuotas,
  collectLocalQuotasAsync,
  compactSpoolEvents,
  createQuotaBridge,
  parseSecretsInput,
  retryDelayMs,
  runOrcaAccountListAsync,
} from "../plugin/scripts/usage-reporter.mjs";
import {
  CHAOS_ORCA,
  IS_ROOT,
  REPO,
  TOKEN,
  claudeLines,
  cleanupSandboxes,
  counterPids,
  deadUrl,
  freePort,
  makeSandbox,
  pidAlive,
  runCli,
  runCliJson,
  sleep,
  spoolEvent,
  startMockHub,
  startRealHub,
  tmpDir,
  waitFor,
  writeSpoolFile,
} from "./fixtures/cli-harness.mjs";

after(() => cleanupSandboxes());

/** Temporarily set env vars for in-process module calls (spawned orca inherits process.env). */
async function withEnv(vars, fn) {
  const prev = {};
  for (const [k, v] of Object.entries(vars)) {
    prev[k] = process.env[k];
    if (v == null) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

const ORCA_ENV = { ORCA_CLI_COMMAND: `${process.execPath} ${CHAOS_ORCA}`, MOCK_ORCA_MODE: "ok", MOCK_ORCA_DELAY_MS: null, MOCK_ORCA_COUNTER: null };

// ---------------------------------------------------------------------------
// A. Non-blocking orca collection
// ---------------------------------------------------------------------------

describe("A. async orca collection", () => {
  test("runOrcaAccountListAsync returns the parsed orca document", async () => {
    const doc = await withEnv(ORCA_ENV, () => runOrcaAccountListAsync({}));
    assert.equal(doc.ok, true);
    assert.ok(doc.result.rateLimits.codex);
  });

  test("timeout: SIGKILLs the wedged orca, reaps it and reports 'timed out after Nms'", async () => {
    const counter = path.join(tmpDir(), "count");
    const started = Date.now();
    await assert.rejects(
      withEnv({ ...ORCA_ENV, MOCK_ORCA_MODE: "hang", MOCK_ORCA_COUNTER: counter }, () => runOrcaAccountListAsync({}, 1500)),
      /timed out after 1500ms/,
    );
    assert.ok(Date.now() - started < 5000);
    // Under heavy parallel load (e.g. the 100k benchmark) node may not even reach the pid write
    // before the SIGKILL; in that case there is nothing left to reap. Otherwise it must be gone.
    const [pid] = counterPids(counter);
    if (pid > 0) assert.equal(pidAlive(pid), false, "child killed and reaped (no zombie)");
  });

  test("output over 16MB is cut off, the child killed and reaped", async () => {
    const counter = path.join(tmpDir(), "count");
    await assert.rejects(
      withEnv({ ...ORCA_ENV, MOCK_ORCA_MODE: "huge", MOCK_ORCA_COUNTER: counter }, () => runOrcaAccountListAsync({}, 20000)),
      /exceeded 16MB/,
    );
    assert.ok(await waitFor(() => !pidAlive(counterPids(counter)[0]), 3000));
  });

  test("missing binary -> 'orca CLI not found'", async () => {
    await assert.rejects(
      withEnv({ ...ORCA_ENV, ORCA_CLI_COMMAND: path.join(os.tmpdir(), "definitely-not-orca-xyz") }, () => runOrcaAccountListAsync({})),
      /orca CLI not found/,
    );
  });

  test("non-zero exit with {ok:false} keeps orca's own message; plain crashes report the exit code", async () => {
    await assert.rejects(withEnv({ ...ORCA_ENV, MOCK_ORCA_MODE: "okfalse-exit" }, () => runOrcaAccountListAsync({})), /account locked/);
    await assert.rejects(withEnv({ ...ORCA_ENV, MOCK_ORCA_MODE: "crash" }, () => runOrcaAccountListAsync({})), /exit 3/);
  });

  test("banner-prefixed output parses asynchronously too", async () => {
    const doc = await withEnv({ ...ORCA_ENV, MOCK_ORCA_MODE: "banner" }, () => runOrcaAccountListAsync({}));
    assert.equal(doc.result.rateLimits.codex.status, "ok");
  });

  test("a 2s orca never blocks the event loop (max timer lag < 100ms)", async () => {
    let maxLag = 0;
    let last = performance.now();
    const iv = setInterval(() => {
      const now = performance.now();
      maxLag = Math.max(maxLag, now - last - 10);
      last = now;
    }, 10);
    const started = performance.now();
    const res = await withEnv({ ...ORCA_ENV, MOCK_ORCA_DELAY_MS: "2000" }, () => collectLocalQuotasAsync({ deviceId: "d", deviceName: "Mac" }, { home: tmpDir() }));
    clearInterval(iv);
    assert.ok(performance.now() - started >= 1900);
    assert.equal(res.orcaError, "");
    assert.ok(maxLag < 100, `event loop lag ${maxLag.toFixed(1)}ms`);
  });

  test("async and sync collectors produce identical sanitized records", async () => {
    const home = tmpDir();
    const strip = (rs) => rs.map(({ updated_at_ms, ...r }) => r);
    const a = await withEnv(ORCA_ENV, () => collectLocalQuotasAsync({ deviceId: "d", deviceName: "Mac" }, { home }));
    const s = await withEnv(ORCA_ENV, () => collectLocalQuotas({ deviceId: "d", deviceName: "Mac" }, { home }));
    assert.deepEqual(strip(a.records), strip(s.records));
    assert.ok(a.records.length >= 2);
  });

  test("cusage quotas with a slow orca and a short timeout returns quickly and leaves no orphan", async () => {
    const sb = makeSandbox();
    const counter = path.join(sb.root, "count");
    const r = await runCliJson(["quotas", "--json"], { ...sb.env, MOCK_ORCA_MODE: "hang", MOCK_ORCA_COUNTER: counter, USAGE_HUB_ORCA_TIMEOUT_MS: "300" });
    assert.equal(r.code, 0);
    assert.match(r.json.orcaError, /timed out after 300ms/);
    assert.ok(r.ms < 5000);
    assert.equal(pidAlive(counterPids(counter)[0]), false);
  });
});

// ---------------------------------------------------------------------------
// B. quota-bridge singleflight under a slow orca (real subprocess)
// ---------------------------------------------------------------------------

describe("B. quota-bridge singleflight & responsiveness", () => {
  async function startBridge(sb, extraEnv = {}) {
    const port = await freePort();
    const child = spawn(process.execPath, [REPORTER_PATH, "quota-bridge", "--port", String(port)], { env: { ...sb.env, ...extraEnv } });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (out += d));
    const ok = await waitFor(() => out.includes("listening"), 8000);
    assert.ok(ok, out);
    return {
      child,
      base: `http://127.0.0.1:${port}`,
      output: () => out,
      async stop() {
        if (child.exitCode == null) {
          child.kill("SIGTERM");
          await new Promise((r) => child.on("exit", r));
        }
      },
    };
  }
  const REPORTER_PATH = path.join(REPO, "plugin", "scripts", "usage-reporter.mjs");

  test("/healthz stays < 50ms (and reports inFlight) while a 2s orca refresh is running", async (t) => {
    const hub = await startMockHub();
    const sb = makeSandbox({ hubUrl: hub.url });
    const br = await startBridge(sb, { MOCK_ORCA_DELAY_MS: "2000" });
    try {
      await fetch(`${br.base}/healthz?resetLoop=1`);
      const pending = fetch(`${br.base}/refresh`, { method: "POST" });
      await sleep(150);
      const lat = [];
      let sawInFlight = false;
      for (let i = 0; i < 25; i++) {
        const t = performance.now();
        const j = await (await fetch(`${br.base}/healthz`)).json();
        lat.push(performance.now() - t);
        sawInFlight ||= j.inFlight === true;
        await sleep(40);
      }
      const res = await pending;
      assert.equal(res.status, 200);
      assert.ok(sawInFlight, "healthz exposes the in-flight refresh");
      // Server-side truth: the bridge's own event loop never stalled while orca ran 2s.
      const loop = (await (await fetch(`${br.base}/healthz`)).json()).eventLoop;
      t.diagnostic(`bridge event-loop delay during refresh: max ${loop.maxMs}ms p99 ${loop.p99Ms}ms`);
      // A synchronous orca call would show up as a ~2000ms stall. p99 < 50ms is the contract; the max
      // bound tolerates OS de-scheduling on a shared, loaded CI host (it measures wall-clock delay).
      assert.ok(loop.p99Ms < 50, `bridge event loop p99 ${loop.p99Ms}ms`);
      assert.ok(loop.maxMs < 250, `bridge event loop max ${loop.maxMs}ms`);
      const max = Math.max(...lat);
      lat.sort((a, b) => a - b);
      const p50 = lat[12];
      const p95 = lat[23];
      const msg = `healthz p50 ${p50.toFixed(1)}ms p95 ${p95.toFixed(1)}ms max ${max.toFixed(1)}ms`;
      t.diagnostic(msg);
      // A blocked event loop would show ~2000ms here. p95 < 50ms is the contract; max < 250ms
      // tolerates a single client-side GC/scheduler hiccup when test files run in parallel.
      assert.ok(p95 < 50, msg);
      assert.ok(max < 250, msg);
    } finally {
      await br.stop();
      await hub.close();
    }
  });

  test("20 concurrent POST /refresh -> exactly 1 orca run, 19 coalesced, 1 quota push", async () => {
    const hub = await startMockHub();
    const sb = makeSandbox({ hubUrl: hub.url });
    const counter = path.join(sb.root, "count");
    const br = await startBridge(sb, { MOCK_ORCA_DELAY_MS: "2000", MOCK_ORCA_COUNTER: counter });
    try {
      const results = await Promise.all(Array.from({ length: 20 }, () => fetch(`${br.base}/refresh`, { method: "POST" }).then((r) => r.json())));
      assert.equal(counterPids(counter).length, 1);
      assert.ok(results.every((r) => r.ok));
      assert.equal(results.filter((r) => r.coalesced).length, 19);
      assert.equal(hub.quotaPushes, 1);
      const h = await (await fetch(`${br.base}/healthz`)).json();
      assert.equal(h.stats.orcaRuns, 1);
      assert.equal(h.stats.coalesced, 19);
      assert.equal(h.inFlight, false);
    } finally {
      await br.stop();
      await hub.close();
    }
  });

  test("debounce within TTL, then ?force=1 runs orca again", async () => {
    const hub = await startMockHub();
    const sb = makeSandbox({ hubUrl: hub.url });
    const counter = path.join(sb.root, "count");
    const br = await startBridge(sb, { MOCK_ORCA_COUNTER: counter, QUOTA_BRIDGE_TTL_MS: "60000" });
    try {
      await fetch(`${br.base}/refresh`, { method: "POST" });
      const d = await (await fetch(`${br.base}/refresh`, { method: "POST" })).json();
      assert.equal(d.debounced, true);
      assert.equal(counterPids(counter).length, 1);
      await fetch(`${br.base}/refresh?force=1`, { method: "POST" });
      assert.equal(counterPids(counter).length, 2);
      const h = await (await fetch(`${br.base}/healthz`)).json();
      assert.deepEqual([h.stats.orcaRuns, h.stats.debounced], [2, 1]);
    } finally {
      await br.stop();
      await hub.close();
    }
  });

  test("unauthorized refresh storms never spawn orca", async () => {
    const hub = await startMockHub();
    const sb = makeSandbox({ hubUrl: hub.url });
    const counter = path.join(sb.root, "count");
    const br = await startBridge(sb, { MOCK_ORCA_COUNTER: counter, QUOTA_REFRESH_SECRET: "bridge-secret-1" });
    try {
      const codes = await Promise.all(Array.from({ length: 20 }, () => fetch(`${br.base}/refresh`, { method: "POST", headers: { "X-Refresh-Secret": "wrong" } }).then((r) => r.status)));
      assert.ok(codes.every((c) => c === 401));
      assert.equal(counterPids(counter).length, 0);
    } finally {
      await br.stop();
      await hub.close();
    }
  });

  test("SIGTERM while a slow refresh is in flight exits 0 within the 5s grace window", async () => {
    const hub = await startMockHub();
    const sb = makeSandbox({ hubUrl: hub.url });
    const br = await startBridge(sb, { MOCK_ORCA_DELAY_MS: "1500" });
    try {
      const pending = fetch(`${br.base}/refresh`, { method: "POST" }).catch(() => null);
      await sleep(200);
      const t = Date.now();
      br.child.kill("SIGTERM");
      const code = await new Promise((r) => br.child.on("exit", (c) => r(c)));
      assert.equal(code, 0);
      assert.ok(Date.now() - t < 6000);
      await pending;
    } finally {
      await hub.close();
    }
  });

  test("module bridge: a failed refresh is counted and not cached; health() is synchronous", async () => {
    let n = 0;
    const { refresh, health, server } = createQuotaBridge({
      cfg: {},
      minIntervalMs: 60000,
      collect: async () => ({ records: [], orcaError: "" }),
      push: async () => {
        n += 1;
        if (n === 1) throw new Error("down");
        return { accepted: 1 };
      },
    });
    assert.equal((await refresh()).ok, false);
    assert.equal((await refresh()).ok, true);
    assert.equal(health().stats.failures, 1);
    assert.equal(health().stats.orcaRuns, 2);
    server.close();
  });
});

// ---------------------------------------------------------------------------
// C. Spool compaction engine & `cusage spool`
// ---------------------------------------------------------------------------

describe("C. spool engine & cusage spool", () => {
  test("compactSpoolEvents keeps one copy per event_key (highest output_tokens) in first-seen order", () => {
    const evs = [spoolEvent(1, { out: 5 }), spoolEvent(2), spoolEvent(1, { out: 50 }), spoolEvent(3), spoolEvent(2, { out: 1 })];
    const c = compactSpoolEvents(evs);
    assert.deepEqual(c.events.map((e) => e.event_key), ["evk_1", "evk_2", "evk_3"]);
    assert.equal(c.events[0].output_tokens, 50);
    assert.equal(c.events[1].output_tokens, 20);
    assert.equal(c.duplicatesRemoved, 2);
  });

  test("compactSpoolEvents drops invalid entries and reports them", () => {
    const c = compactSpoolEvents([null, 1, [], { a: 1 }, { event_key: "" }, spoolEvent(9)]);
    assert.equal(c.events.length, 1);
    assert.equal(c.invalid, 5);
  });

  test("offline sync compacts duplicates BEFORE evicting: no eviction when dedup fits the cap", async () => {
    const sb = makeSandbox({ hubUrl: await deadUrl() });
    const base = Array.from({ length: 5 }, (_, i) => spoolEvent(i));
    writeSpoolFile(sb.spoolPath, [...base, ...base, ...base]);
    const r = await runCli(["sync", "--no-quotas"], { ...sb.env, USAGE_HUB_SPOOL_MAX_EVENTS: "5" });
    assert.equal(r.code, 1);
    assert.doesNotMatch(r.stderr, /dropped/);
    assert.equal(sb.spoolLines().length, 5);
    const stats = JSON.parse(fs.readFileSync(sb.statsPath, "utf8"));
    assert.equal(stats.duplicatesRemoved, 10);
    assert.equal(stats.dropped || 0, 0);
  });

  test("when still over the cap after compaction, the oldest events by ts are evicted", async () => {
    const sb = makeSandbox({ hubUrl: await deadUrl() });
    const now = Date.now();
    // File order is NOT ts order: evk_0 is newest, evk_3 oldest.
    const evs = [spoolEvent(0, { ts: now - 1000 }), spoolEvent(1, { ts: now - 4000 }), spoolEvent(2, { ts: now - 3000 }), spoolEvent(3, { ts: now - 9000 })];
    writeSpoolFile(sb.spoolPath, [...evs, evs[0]]);
    const r = await runCli(["sync", "--no-quotas"], { ...sb.env, USAGE_HUB_SPOOL_MAX_EVENTS: "2" });
    assert.match(r.stderr, /dropped 2 oldest/);
    const kept = sb.spoolLines().map((l) => JSON.parse(l).event_key);
    assert.deepEqual(kept, ["evk_0", "evk_2"]);
    const st = (await runCliJson(["spool", "status", "--json"], sb.env)).json;
    assert.equal(st.stats.dropped, 2);
    assert.equal(st.stats.duplicatesRemoved, 1);
  });

  test("spool status --json on an empty queue", async () => {
    const sb = makeSandbox();
    const r = await runCliJson(["spool", "status", "--json"], sb.env);
    assert.equal(r.code, 0);
    assert.equal(r.json.exists, false);
    assert.equal(r.json.events, 0);
    assert.equal(r.json.lock.held, false);
  });

  test("spool status counts duplicates, invalid lines, cap usage and ts range", async () => {
    const sb = makeSandbox();
    writeSpoolFile(sb.spoolPath, [spoolEvent(1, { ts: 1000 }), spoolEvent(2, { ts: 5000 }), spoolEvent(1, { ts: 1000 })], ["null", "{torn"]);
    const j = (await runCliJson(["spool", "status", "--json"], { ...sb.env, USAGE_HUB_SPOOL_MAX_EVENTS: "100" })).json;
    assert.deepEqual([j.events, j.uniqueKeys, j.duplicates, j.invalidLines, j.lines], [3, 2, 1, 2, 5]);
    assert.equal(j.usagePct, 3);
    assert.deepEqual([j.oldestTs, j.newestTs], [1000, 5000]);
  });

  test("spool status text output (default action)", async () => {
    const sb = makeSandbox();
    writeSpoolFile(sb.spoolPath, [spoolEvent(1)]);
    const r = await runCli(["spool"], sb.env);
    assert.equal(r.code, 0);
    assert.match(r.stdout, /Pending:\s+1 event\(s\), 1 unique, 0 duplicate/);
    assert.match(r.stdout, /Lock:\s+free/);
  });

  test("spool compact --json rewrites the queue atomically with 0600 and records metrics", async () => {
    const sb = makeSandbox();
    writeSpoolFile(sb.spoolPath, [spoolEvent(1), spoolEvent(2), spoolEvent(1), spoolEvent(2)], ["garbage", "[]"]);
    fs.chmodSync(sb.spoolPath, 0o644);
    const r = await runCliJson(["spool", "compact", "--json"], sb.env);
    assert.equal(r.code, 0);
    assert.deepEqual([r.json.before, r.json.after, r.json.duplicatesRemoved, r.json.invalidRemoved, r.json.dropped], [6, 2, 2, 2, 0]);
    assert.equal(sb.spoolLines().length, 2);
    assert.equal((fs.statSync(sb.spoolPath).mode & 0o777).toString(8), "600");
    assert.deepEqual(fs.readdirSync(sb.cfgDir).filter((f) => f.endsWith(".tmp")), []);
    const st = JSON.parse(fs.readFileSync(sb.statsPath, "utf8"));
    assert.equal(st.compactions, 1);
    assert.equal(st.invalidSkipped, 2);
  });

  test("spool compact on an empty queue is a no-op with exit 0", async () => {
    const sb = makeSandbox();
    const r = await runCli(["spool", "compact"], sb.env);
    assert.equal(r.code, 0);
    assert.match(r.stdout, /SPOOL_COMPACTED: 0 -> 0/);
  });

  test("spool compact/flush refuse to run while a live sync holds the lock (exit 2, file untouched)", async () => {
    const sb = makeSandbox({ hubUrl: "http://127.0.0.1:9" });
    writeSpoolFile(sb.spoolPath, [spoolEvent(1), spoolEvent(1)]);
    const before = fs.readFileSync(sb.spoolPath, "utf8");
    fs.writeFileSync(sb.lockPath, `${process.pid}\ntok\n${os.hostname()}\n`);
    for (const action of ["compact", "flush"]) {
      const r = await runCli(["spool", action], sb.env);
      assert.equal(r.code, 2, action);
      assert.match(r.stderr, /SPOOL_BUSY/);
    }
    assert.equal(fs.readFileSync(sb.spoolPath, "utf8"), before);
    assert.ok(fs.existsSync(sb.lockPath));
  });

  test("spool flush uploads only the spool (no log scan) and clears it", async () => {
    const hub = await startMockHub();
    const sb = makeSandbox({ hubUrl: hub.url });
    try {
      fs.writeFileSync(sb.file(), claudeLines("notscanned", 0, 3));
      writeSpoolFile(sb.spoolPath, [spoolEvent(1), spoolEvent(2), spoolEvent(2)]);
      const r = await runCliJson(["spool", "flush", "--json"], sb.env);
      assert.equal(r.code, 0, r.stderr);
      assert.deepEqual([r.json.sent, r.json.remaining, r.json.duplicatesRemoved], [2, 0, 1]);
      assert.deepEqual(hub.received.sort(), ["evk_1", "evk_2"]);
      assert.equal(fs.existsSync(sb.spoolPath), false);
      assert.equal(typeof r.json.maxRssMB, "number");
    } finally {
      await hub.close();
    }
  });

  test("spool flush with the Hub down exits 1 and keeps the (compacted) queue", async () => {
    const sb = makeSandbox({ hubUrl: await deadUrl() });
    writeSpoolFile(sb.spoolPath, [spoolEvent(1), spoolEvent(2), spoolEvent(1)]);
    const r = await runCli(["spool", "flush"], sb.env);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /SPOOL_FLUSH_PARTIAL: sent 0\/2, 2 event\(s\) kept for retry \(ECONNREFUSED/);
    assert.equal(sb.spoolLines().length, 2);
  });

  test("spool flush partial failure keeps only the unsent tail; the retry delivers each event once", async () => {
    let calls = 0;
    const hub = await startMockHub({
      handler: async (req, res, body, h) => {
        if (!req.url.startsWith("/api/v1/ingest")) return false;
        calls += 1;
        if (calls === 3) {
          res.writeHead(503);
          res.end("x");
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
      writeSpoolFile(sb.spoolPath, Array.from({ length: 45 }, (_, i) => spoolEvent(i)));
      const env = { ...sb.env, USAGE_HUB_BATCH_SIZE: "10" };
      const r1 = await runCliJson(["spool", "flush", "--json"], env);
      assert.equal(r1.code, 1);
      assert.deepEqual([r1.json.sent, r1.json.remaining, r1.json.batches], [20, 25, 2]);
      const r2 = await runCliJson(["spool", "flush", "--json"], env);
      assert.equal(r2.code, 0);
      assert.equal(hub.received.length, 45);
      assert.equal(hub.uniqueReceived(), 45);
    } finally {
      await hub.close();
    }
  });

  test("spool flush fails over to the fallback Hub", async () => {
    const primary = await startMockHub({ mode: "503" });
    const fb = await startMockHub();
    const sb = makeSandbox({ hubUrl: primary.url, fallbackHubUrl: fb.url });
    try {
      writeSpoolFile(sb.spoolPath, [spoolEvent(1), spoolEvent(2)]);
      const r = await runCli(["spool", "flush"], sb.env);
      assert.equal(r.code, 0, r.stderr);
      assert.match(r.stdout, /SPOOL_FLUSHED: sent 2 event\(s\)/);
      assert.equal(fb.uniqueReceived(), 2);
    } finally {
      await primary.close();
      await fb.close();
    }
  });

  test("spool flush without config exits 1; unknown spool action exits 1 with usage", async () => {
    const sb = makeSandbox({ writeConfig: false });
    const r = await runCli(["spool", "flush"], sb.env);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /Not configured/);
    const u = await runCli(["spool", "explode"], sb.env);
    assert.equal(u.code, 1);
    assert.match(u.stderr, /Usage: cusage spool <status\|compact\|flush>/);
  });

  test("flushing the same events twice into the real Hub is idempotent", async () => {
    const real = await startRealHub();
    const sb = makeSandbox({ hubUrl: real.url });
    try {
      const evs = Array.from({ length: 30 }, (_, i) => spoolEvent(i));
      writeSpoolFile(sb.spoolPath, evs);
      assert.equal((await runCli(["spool", "flush"], sb.env)).code, 0);
      writeSpoolFile(sb.spoolPath, evs);
      assert.equal((await runCli(["spool", "flush"], sb.env)).code, 0);
      assert.equal(await real.requests(), 30);
      const st = (await runCliJson(["spool", "status", "--json"], sb.env)).json;
      assert.deepEqual([st.stats.flushes, st.stats.flushedEvents], [2, 60]);
    } finally {
      await real.close();
    }
  });

  test("after a flush, a normal sync uploads only new log lines", async () => {
    const hub = await startMockHub();
    const sb = makeSandbox({ hubUrl: hub.url });
    try {
      writeSpoolFile(sb.spoolPath, [spoolEvent(1)]);
      await runCli(["spool", "flush"], sb.env);
      fs.writeFileSync(sb.file(), claudeLines("after", 0, 2));
      const r = await runCli(["sync", "--no-quotas"], sb.env);
      assert.match(r.stdout, /SYNC_OK: uploaded 2/);
      assert.equal(hub.received.length, 3);
    } finally {
      await hub.close();
    }
  });
});

describe("C2. Hub rate limiting (429)", () => {
  test("retryDelayMs honours Retry-After seconds / HTTP dates, else exponential backoff, always capped", () => {
    assert.equal(retryDelayMs("2", 0), 2000);
    assert.equal(retryDelayMs(null, 0), 1000);
    assert.equal(retryDelayMs(undefined, 3), 8000);
    assert.equal(retryDelayMs("9999", 0), 30000);
    const d = retryDelayMs(new Date(Date.now() + 3000).toUTCString(), 0);
    assert.ok(d > 1000 && d <= 3000);
  });

  test("a 429 with Retry-After is retried on the same Hub (no failover) and nothing is lost", async () => {
    let n = 0;
    const fb = await startMockHub();
    const hub = await startMockHub({
      handler: async (req, res, body, h) => {
        if (!req.url.startsWith("/api/v1/ingest")) return false;
        n += 1;
        if (n <= 2) {
          res.writeHead(429, { "Retry-After": "0" });
          res.end('{"ok":false,"error":"rate_limited"}');
          return true;
        }
        const evs = JSON.parse(body).events;
        for (const e of evs) h.received.push(e.event_key);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, accepted: evs.length }));
        return true;
      },
    });
    const sb = makeSandbox({ hubUrl: hub.url, fallbackHubUrl: fb.url });
    try {
      writeSpoolFile(sb.spoolPath, Array.from({ length: 5 }, (_, i) => spoolEvent(i)));
      const r = await runCli(["spool", "flush"], sb.env);
      assert.equal(r.code, 0, r.stderr);
      assert.equal(n, 3);
      assert.equal(hub.uniqueReceived(), 5);
      assert.equal(fb.requests, 0, "rate limiting is not an outage: no failover");
    } finally {
      await hub.close();
      await fb.close();
    }
  });

  test("a Hub that keeps returning 429 gives up after USAGE_HUB_429_RETRIES and spools", async () => {
    const hub = await startMockHub({
      handler: async (req, res) => {
        res.writeHead(429, { "Retry-After": "0" });
        res.end("{}");
        return true;
      },
    });
    const sb = makeSandbox({ hubUrl: hub.url });
    try {
      fs.writeFileSync(sb.file(), claudeLines("rl", 0, 2));
      const r = await runCli(["sync", "--no-quotas"], { ...sb.env, USAGE_HUB_429_RETRIES: "2" });
      assert.equal(r.code, 1);
      assert.match(r.stderr, /SYNC_SPOOLED: .*HTTP 429/);
      assert.equal(hub.requests, 3);
      assert.equal(sb.spoolLines().length, 2);
    } finally {
      await hub.close();
    }
  });

  test("the real Hub sends Retry-After on rate-limited ingest and the CLI waits it out", { timeout: 120000 }, async () => {
    const real = await startRealHub();
    try {
      // Burn the 180/min ingest budget with empty batches, then a real flush must still succeed.
      await Promise.all(
        Array.from({ length: 180 }, () =>
          fetch(`${real.url}/api/v1/ingest`, { method: "POST", headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" }, body: '{"events":[]}' }),
        ),
      );
      const probe = await fetch(`${real.url}/api/v1/ingest`, { method: "POST", headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" }, body: '{"events":[]}' });
      assert.equal(probe.status, 429);
      const ra = Number(probe.headers.get("retry-after"));
      assert.ok(ra >= 1 && ra <= 60, `Retry-After ${ra}`);
      const sb = makeSandbox({ hubUrl: real.url });
      writeSpoolFile(sb.spoolPath, [spoolEvent(1)]);
      const r = await runCli(["spool", "flush"], { ...sb.env, USAGE_HUB_429_MAX_WAIT_MS: "1000", USAGE_HUB_429_RETRIES: "1" });
      assert.equal(r.code, 1, "still limited after a short bounded wait");
      assert.match(r.stderr, /HTTP 429/);
      assert.equal(sb.spoolLines().length, 1, "event kept for retry");
    } finally {
      await real.close();
    }
  });
});

// ---------------------------------------------------------------------------
// D. cusage doctor
// ---------------------------------------------------------------------------

describe("D. cusage doctor", () => {
  const byId = (j, id) => j.checks.filter((c) => c.id === id);
  const status = (j, id) => byId(j, id).map((c) => c.status);

  async function healthySandbox(hub) {
    const sb = makeSandbox({ hubUrl: hub.url });
    sb.env.USAGE_HUB_DAEMON_PLATFORM = "linux";
    await runCli(["daemon", "install", "--no-systemctl"], sb.env);
    return sb;
  }

  test("healthy machine: every check PASSes, exit 0, --json ok:true", async () => {
    const hub = await startMockHub();
    try {
      const sb = await healthySandbox(hub);
      const r = await runCliJson(["doctor", "--json"], sb.env);
      assert.equal(r.code, 0, r.stdout);
      assert.equal(r.json.ok, true);
      assert.deepEqual(r.json.summary.warn + r.json.summary.fail, 0, JSON.stringify(r.json.checks.filter((c) => c.status !== "PASS")));
      for (const id of ["runtime.node", "config.file", "config.permissions", "config.dir_permissions", "config.required", "hub.primary", "sources.claude", "spool.backlog", "sync.lock", "orca.cli", "daemon"]) {
        assert.deepEqual(status(r.json, id), ["PASS"], id);
      }
    } finally {
      await hub.close();
    }
  });

  test("text output uses [PASS]/[WARN]/[FAIL] lines, hints and a summary", async () => {
    const hub = await startMockHub();
    try {
      const sb = makeSandbox({ hubUrl: hub.url });
      const r = await runCli(["doctor"], { ...sb.env, USAGE_HUB_DAEMON_PLATFORM: "linux" });
      assert.equal(r.code, 0);
      assert.match(r.stdout, /^\[PASS\] config\.permissions\s+config\.json is 0600$/m);
      assert.match(r.stdout, /^\[WARN\] daemon\s+no systemd --user sync timer installed$/m);
      assert.match(r.stdout, /-> cusage daemon install/);
      assert.match(r.stdout, /^Summary: \d+ pass, 1 warn, 0 fail$/m);
    } finally {
      await hub.close();
    }
  });

  test("--strict turns warnings into exit 2", async () => {
    const hub = await startMockHub();
    try {
      const sb = makeSandbox({ hubUrl: hub.url });
      const r = await runCliJson(["doctor", "--json", "--strict"], { ...sb.env, USAGE_HUB_DAEMON_PLATFORM: "linux" });
      assert.equal(r.code, 2);
      assert.equal(r.json.exitCode, 2);
    } finally {
      await hub.close();
    }
  });

  test("not configured -> FAIL config.file, exit 1", async () => {
    const sb = makeSandbox({ writeConfig: false });
    const r = await runCliJson(["doctor", "--json"], sb.env);
    assert.equal(r.code, 1);
    assert.deepEqual(status(r.json, "config.file"), ["FAIL"]);
    assert.equal(byId(r.json, "hub.primary").length, 0);
  });

  test("config.json 0644 (world-readable token) FAILs; 0640 WARNs; dir 0755 WARNs", { skip: IS_ROOT && "root" }, async () => {
    const hub = await startMockHub();
    try {
      const sb = makeSandbox({ hubUrl: hub.url });
      fs.chmodSync(sb.configPath, 0o644);
      let j = (await runCliJson(["doctor", "--json"], sb.env)).json;
      assert.deepEqual(status(j, "config.permissions"), ["FAIL"]);
      assert.match(byId(j, "config.permissions")[0].hint, /chmod 600/);
      fs.chmodSync(sb.configPath, 0o640);
      fs.chmodSync(sb.cfgDir, 0o755);
      const r = await runCliJson(["doctor", "--json"], sb.env);
      j = r.json;
      assert.deepEqual(status(j, "config.permissions"), ["WARN"]);
      assert.deepEqual(status(j, "config.dir_permissions"), ["WARN"]);
    } finally {
      await hub.close();
    }
  });

  test("missing hubUrl/token -> FAIL config.required", async () => {
    const sb = makeSandbox({ extraCfg: { token: "" } });
    const j = (await runCliJson(["doctor", "--json"], sb.env)).json;
    assert.deepEqual(status(j, "config.required"), ["FAIL"]);
  });

  test("primary down + fallback up -> WARN primary, PASS fallback, exit 0", async () => {
    const fb = await startMockHub();
    try {
      const sb = makeSandbox({ hubUrl: await deadUrl(), fallbackHubUrl: fb.url });
      const r = await runCliJson(["doctor", "--json"], sb.env);
      assert.equal(r.code, 0);
      assert.deepEqual(status(r.json, "hub.primary"), ["WARN"]);
      assert.match(byId(r.json, "hub.primary")[0].message, /ECONNREFUSED.*fallback is serving/);
      assert.deepEqual(status(r.json, "hub.fallback"), ["PASS"]);
    } finally {
      await fb.close();
    }
  });

  test("both Hubs down -> FAIL primary + WARN fallback, exit 1", async () => {
    const sb = makeSandbox({ hubUrl: await deadUrl(), fallbackHubUrl: await deadUrl() });
    const r = await runCliJson(["doctor", "--json"], sb.env);
    assert.equal(r.code, 1);
    assert.deepEqual(status(r.json, "hub.primary"), ["FAIL"]);
    assert.deepEqual(status(r.json, "hub.fallback"), ["WARN"]);
  });

  test("Hub that hangs is bounded by USAGE_HUB_DOCTOR_TIMEOUT_MS", async () => {
    const hub = await startMockHub({ mode: "hang" });
    try {
      const sb = makeSandbox({ hubUrl: hub.url });
      const r = await runCliJson(["doctor", "--json"], { ...sb.env, USAGE_HUB_DOCTOR_TIMEOUT_MS: "400" });
      assert.equal(r.code, 1);
      assert.match(byId(r.json, "hub.primary")[0].message, /Timeout after 400ms/);
      assert.ok(r.ms < 8000);
    } finally {
      await hub.close();
    }
  });

  test("token rejected (401) -> FAIL with hint and no token in the output", async () => {
    const hub = await startMockHub({ mode: "401" });
    try {
      const sb = makeSandbox({ hubUrl: hub.url });
      const r = await runCliJson(["doctor", "--json"], sb.env);
      assert.equal(r.code, 1);
      assert.match(byId(r.json, "hub.primary")[0].message, /rejected the token/);
      assert.ok(!r.stdout.includes(TOKEN));
    } finally {
      await hub.close();
    }
  });

  test("unreadable projects/ dir -> FAIL sources.claude", { skip: IS_ROOT && "root" }, async () => {
    const hub = await startMockHub();
    const sb = makeSandbox({ hubUrl: hub.url });
    const proj = path.join(sb.home, ".claude", "projects");
    fs.chmodSync(proj, 0o000);
    try {
      const r = await runCliJson(["doctor", "--json"], sb.env);
      assert.equal(r.code, 1);
      assert.deepEqual(status(r.json, "sources.claude"), ["FAIL"]);
      assert.match(byId(r.json, "sources.claude")[0].message, /EACCES/);
    } finally {
      fs.chmodSync(proj, 0o700);
      await hub.close();
    }
  });

  test("configured scan dir without projects/ -> WARN; no sources at all -> WARN sources", async () => {
    const hub = await startMockHub();
    try {
      const sb = makeSandbox({ hubUrl: hub.url, claudeDir: false });
      const j = (await runCliJson(["doctor", "--json"], sb.env)).json;
      assert.deepEqual(status(j, "sources.claude"), ["WARN"]);
      assert.deepEqual(status(j, "sources"), ["WARN"]);
    } finally {
      await hub.close();
    }
  });

  test("spool backlog WARNs, >= 90% of the cap FAILs, invalid lines WARN integrity", async () => {
    const hub = await startMockHub();
    try {
      const sb = makeSandbox({ hubUrl: hub.url });
      writeSpoolFile(sb.spoolPath, [spoolEvent(1)], ["null"]);
      let j = (await runCliJson(["doctor", "--json"], sb.env)).json;
      assert.deepEqual(status(j, "spool.backlog"), ["WARN"]);
      assert.deepEqual(status(j, "spool.integrity"), ["WARN"]);
      writeSpoolFile(sb.spoolPath, Array.from({ length: 9 }, (_, i) => spoolEvent(i)));
      const r = await runCliJson(["doctor", "--json"], { ...sb.env, USAGE_HUB_SPOOL_MAX_EVENTS: "10" });
      assert.equal(r.code, 1);
      assert.deepEqual(status(r.json, "spool.backlog"), ["FAIL"]);
    } finally {
      await hub.close();
    }
  });

  test("lock states: dead-pid lock WARNs (stale), live lock PASSes as 'sync in progress'", async () => {
    const hub = await startMockHub();
    try {
      const sb = makeSandbox({ hubUrl: hub.url });
      const dead = spawn(process.execPath, ["-e", "0"]);
      await new Promise((r) => dead.on("exit", r));
      fs.writeFileSync(sb.lockPath, `${dead.pid}\nt\n${os.hostname()}\n`);
      let j = (await runCliJson(["doctor", "--json"], sb.env)).json;
      assert.deepEqual(status(j, "sync.lock"), ["WARN"]);
      fs.writeFileSync(sb.lockPath, `${process.pid}\nt\n${os.hostname()}\n`);
      j = (await runCliJson(["doctor", "--json"], sb.env)).json;
      assert.deepEqual(status(j, "sync.lock"), ["PASS"]);
      assert.match(byId(j, "sync.lock")[0].message, /sync in progress/);
    } finally {
      await hub.close();
    }
  });

  test("orca missing or hanging only WARNs and is time-bounded", async () => {
    const hub = await startMockHub();
    try {
      const sb = makeSandbox({ hubUrl: hub.url });
      let r = await runCliJson(["doctor", "--json"], { ...sb.env, ORCA_CLI_COMMAND: "/nonexistent/orca-cli" });
      assert.deepEqual(status(r.json, "orca.cli"), ["WARN"]);
      assert.match(byId(r.json, "orca.cli")[0].message, /orca CLI not found/);
      r = await runCliJson(["doctor", "--json"], { ...sb.env, MOCK_ORCA_MODE: "hang", USAGE_HUB_DOCTOR_ORCA_TIMEOUT_MS: "400" });
      assert.deepEqual(status(r.json, "orca.cli"), ["WARN"]);
      assert.ok(r.ms < 8000);
      assert.equal(r.code, 0);
    } finally {
      await hub.close();
    }
  });

  test("daemon check per platform: macOS LaunchAgent present PASSes, Windows WARNs with installer hint", async () => {
    const hub = await startMockHub();
    try {
      const sb = makeSandbox({ hubUrl: hub.url });
      const la = path.join(sb.home, "Library", "LaunchAgents");
      fs.mkdirSync(la, { recursive: true });
      fs.writeFileSync(path.join(la, "com.usagehub.cusage-sync.plist"), "<plist/>");
      let j = (await runCliJson(["doctor", "--json"], { ...sb.env, USAGE_HUB_DAEMON_PLATFORM: "darwin" })).json;
      assert.deepEqual(status(j, "daemon"), ["PASS"]);
      j = (await runCliJson(["doctor", "--json"], { ...sb.env, USAGE_HUB_DAEMON_PLATFORM: "win32" })).json;
      assert.deepEqual(status(j, "daemon"), ["WARN"]);
      assert.match(byId(j, "daemon")[0].hint, /install-client\.ps1/);
    } finally {
      await hub.close();
    }
  });
});

// ---------------------------------------------------------------------------
// E. systemd --user units
// ---------------------------------------------------------------------------

describe("E. systemd --user daemon", () => {
  const units = (o = {}) => buildSystemdUnits({ nodeBin: "/usr/bin/node", scriptPath: "/opt/cusage/usage-reporter.mjs", ...o });

  test("unit templates: oneshot service, timer interval, bridge port, install targets", () => {
    const u = units({ intervalMinutes: 15, port: 19001 });
    assert.deepEqual(Object.keys(u).sort(), ["usagehub-quota-bridge.service", "usagehub-sync.service", "usagehub-sync.timer"]);
    assert.match(u["usagehub-sync.service"], /^Type=oneshot$/m);
    assert.match(u["usagehub-sync.service"], /^ExecStart="\/usr\/bin\/node" "\/opt\/cusage\/usage-reporter\.mjs" "sync" "--quiet"$/m);
    assert.match(u["usagehub-sync.timer"], /^OnUnitActiveSec=15min$/m);
    assert.match(u["usagehub-sync.timer"], /^Unit=usagehub-sync\.service$/m);
    assert.match(u["usagehub-sync.timer"], /^WantedBy=timers\.target$/m);
    assert.match(u["usagehub-quota-bridge.service"], /"quota-bridge" "--host" "127\.0\.0\.1" "--port" "19001"/);
    assert.match(u["usagehub-quota-bridge.service"], /^Restart=on-failure$/m);
    assert.match(u["usagehub-quota-bridge.service"], /^WantedBy=default\.target$/m);
  });

  test("systemd quoting escapes spaces, quotes, backslashes, % specifiers and $ expansion", () => {
    const u = buildSystemdUnits({ nodeBin: "/opt/my node/bin/node", scriptPath: '/h/a "b"\\c%d$e.mjs' });
    const line = u["usagehub-sync.service"].split("\n").find((l) => l.startsWith("ExecStart="));
    assert.equal(line, 'ExecStart="/opt/my node/bin/node" "/h/a \\"b\\"\\\\c%%d$$e.mjs" "sync" "--quiet"');
  });

  test("newlines in paths are rejected (no unit-file injection)", () => {
    assert.throws(() => buildSystemdUnits({ nodeBin: "/usr/bin/node\nExecStartPre=/bin/evil", scriptPath: "/x" }), /newlines/);
  });

  test("interval is clamped to >= 1 minute and defaults to 5", () => {
    assert.match(units({ intervalMinutes: 0 })["usagehub-sync.timer"], /OnUnitActiveSec=5min/);
    assert.match(units({ intervalMinutes: 0.2 })["usagehub-sync.timer"], /OnUnitActiveSec=1min/);
  });

  test("only well-formed env var names are passed through as Environment=", () => {
    const u = units({ env: { USAGE_HUB_HOME: "/tmp/h", "bad-name": "x", EMPTY: "" } });
    assert.match(u["usagehub-sync.service"], /^Environment="USAGE_HUB_HOME=\/tmp\/h"$/m);
    assert.doesNotMatch(u["usagehub-sync.service"], /bad-name|EMPTY/);
  });

  test("daemon install --no-systemctl writes service + timer (0644) and never embeds secrets", async () => {
    const sb = makeSandbox({ hubUrl: "http://127.0.0.1:9", extraCfg: { quotaRefreshSecret: "bridge-secret-zzz" } });
    const env = { ...sb.env, USAGE_HUB_DAEMON_PLATFORM: "linux" };
    const r = await runCli(["daemon", "install", "--interval", "7", "--no-systemctl"], env);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /DAEMON_INSTALLED: .*usagehub-sync\.timer \(systemd --user timer, every 7m\)/);
    assert.match(r.stdout, /SYSTEMCTL_SKIPPED/);
    for (const f of ["usagehub-sync.service", "usagehub-sync.timer"]) {
      const p = path.join(sb.unitDir, f);
      assert.equal((fs.statSync(p).mode & 0o777).toString(8), "644");
      const txt = fs.readFileSync(p, "utf8");
      assert.ok(!txt.includes(TOKEN) && !txt.includes("bridge-secret-zzz"));
    }
    assert.match(fs.readFileSync(path.join(sb.unitDir, "usagehub-sync.service"), "utf8"), new RegExp(`Environment="USAGE_HUB_CONFIG_DIR=${sb.cfgDir.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}"`));
  });

  test("--unit-dir targets an arbitrary /tmp path; re-install is idempotent with no temp leftovers", async () => {
    const sb = makeSandbox();
    const dir = path.join(sb.root, "custom-units");
    const env = { ...sb.env, USAGE_HUB_DAEMON_PLATFORM: "linux" };
    await runCli(["daemon", "install", "--no-systemctl", "--unit-dir", dir], env);
    await runCli(["daemon", "install", "--no-systemctl", "--unit-dir", dir, "--interval", "9"], env);
    assert.deepEqual(fs.readdirSync(dir).sort(), ["usagehub-sync.service", "usagehub-sync.timer"]);
    assert.match(fs.readFileSync(path.join(dir, "usagehub-sync.timer"), "utf8"), /OnUnitActiveSec=9min/);
  });

  test("install-bridge / status --json / uninstall-bridge / uninstall lifecycle", async () => {
    const sb = makeSandbox();
    const env = { ...sb.env, USAGE_HUB_DAEMON_PLATFORM: "linux" };
    await runCli(["daemon", "install", "--no-systemctl"], env);
    const b = await runCli(["daemon", "install-bridge", "--port", "19999", "--no-systemctl"], env);
    assert.match(b.stdout, /BRIDGE_INSTALLED: .*usagehub-quota-bridge\.service \(http:\/\/127\.0\.0\.1:19999\/refresh\)/);
    let st = (await runCliJson(["daemon", "status", "--json", "--no-systemctl"], env)).json;
    assert.deepEqual([st.manager, st.syncInstalled, st.bridgeInstalled], ["systemd-user", true, true]);
    await runCli(["daemon", "uninstall-bridge", "--no-systemctl"], env);
    st = (await runCliJson(["daemon", "status", "--json", "--no-systemctl"], env)).json;
    assert.deepEqual([st.syncInstalled, st.bridgeInstalled], [true, false]);
    const u = await runCli(["daemon", "uninstall", "--no-systemctl"], env);
    assert.match(u.stdout, /DAEMON_REMOVED: .*usagehub-sync\.timer/);
    assert.deepEqual(fs.readdirSync(sb.unitDir), []);
    const again = await runCli(["daemon", "uninstall", "--no-systemctl"], env);
    assert.match(again.stdout, /nothing installed/);
  });

  test("--print-only prints all units and writes nothing", async () => {
    const sb = makeSandbox();
    const env = { ...sb.env, USAGE_HUB_DAEMON_PLATFORM: "linux" };
    const r = await runCli(["daemon", "install", "--print-only"], env);
    assert.match(r.stdout, /# ---- usagehub-sync\.service ----/);
    assert.match(r.stdout, /# ---- usagehub-sync\.timer ----/);
    assert.equal(fs.existsSync(sb.unitDir), false);
  });

  test("with systemctl available it runs daemon-reload + enable --now (fake systemctl on PATH)", async () => {
    const sb = makeSandbox();
    const bin = path.join(sb.root, "bin");
    fs.mkdirSync(bin);
    const log = path.join(sb.root, "systemctl.log");
    fs.writeFileSync(path.join(bin, "systemctl"), `#!/bin/sh\necho "$@" >> "${log}"\ncase "$2" in is-active) echo active;; is-enabled) echo enabled;; esac\nexit 0\n`, { mode: 0o755 });
    const env = { ...sb.env, USAGE_HUB_DAEMON_PLATFORM: "linux", PATH: `${bin}:${process.env.PATH}` };
    const r = await runCli(["daemon", "install"], env);
    assert.equal(r.code, 0);
    assert.doesNotMatch(r.stdout + r.stderr, /SYSTEMCTL_(SKIPPED|WARN)/);
    assert.deepEqual(fs.readFileSync(log, "utf8").trim().split("\n"), ["--user daemon-reload", "--user enable --now usagehub-sync.timer"]);
    const st = (await runCliJson(["daemon", "status", "--json"], env)).json;
    assert.equal(st.units["usagehub-sync.timer"].active, "active");
    await runCli(["daemon", "uninstall"], env);
    assert.match(fs.readFileSync(log, "utf8"), /--user disable --now usagehub-sync\.timer/);
  });

  test("a failing systemctl only warns; the unit files are still written", async () => {
    const sb = makeSandbox();
    const bin = path.join(sb.root, "bin");
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, "systemctl"), "#!/bin/sh\necho 'Failed to connect to bus' >&2\nexit 1\n", { mode: 0o755 });
    const env = { ...sb.env, USAGE_HUB_DAEMON_PLATFORM: "linux", PATH: `${bin}:${process.env.PATH}` };
    const r = await runCli(["daemon", "install"], env);
    assert.equal(r.code, 0);
    assert.match(r.stderr, /SYSTEMCTL_WARN: systemctl --user daemon-reload failed/);
    assert.ok(fs.existsSync(path.join(sb.unitDir, "usagehub-sync.timer")));
  });

  test("--cron keeps the legacy crontab hint; darwin --print-only still emits the LaunchAgent plist", async () => {
    const sb = makeSandbox();
    const cron = await runCli(["daemon", "install", "--cron", "--interval", "10"], { ...sb.env, USAGE_HUB_DAEMON_PLATFORM: "linux" });
    assert.match(cron.stdout, /\*\/10 \* \* \* \* .* sync --quiet/);
    const mac = await runCli(["daemon", "install", "--print-only"], { ...sb.env, USAGE_HUB_DAEMON_PLATFORM: "darwin" });
    assert.match(mac.stdout, /<key>Label<\/key>\s*<string>com\.usagehub\.cusage-sync<\/string>/);
  });

  test("unknown daemon action on Linux exits 1 with usage", async () => {
    const sb = makeSandbox();
    const r = await runCli(["daemon", "frob"], { ...sb.env, USAGE_HUB_DAEMON_PLATFORM: "linux" });
    assert.equal(r.code, 1);
    assert.match(r.stderr, /Usage: cusage daemon/);
  });
});

// ---------------------------------------------------------------------------
// F. Credential-free config & installers
// ---------------------------------------------------------------------------

describe("F. credential-free config & installers", () => {
  test("parseSecretsInput handles JSON, token/secret lines, CRLF, BOM and garbage", () => {
    assert.deepEqual(parseSecretsInput('{"token":" t1 ","quotaRefreshSecret":"s1"}'), { token: "t1", quotaRefreshSecret: "s1" });
    assert.deepEqual(parseSecretsInput("﻿tok\r\nsec\r\n"), { token: "tok", quotaRefreshSecret: "sec" });
    assert.deepEqual(parseSecretsInput("tok-only\n"), { token: "tok-only", quotaRefreshSecret: "" });
    assert.deepEqual(parseSecretsInput("{not json"), { token: "", quotaRefreshSecret: "" });
    assert.deepEqual(parseSecretsInput(""), { token: "", quotaRefreshSecret: "" });
  });

  test("cusage config --secrets-stdin stores token + secret (0600) without them in argv", async () => {
    const sb = makeSandbox({ writeConfig: false });
    const r = await runCli(["config", "--url", "http://hub.local", "--secrets-stdin"], sb.env, { input: "stdin-token-abcdef123456\nstdin-secret\n" });
    assert.equal(r.code, 0, r.stderr);
    const cfg = JSON.parse(fs.readFileSync(sb.configPath, "utf8"));
    assert.deepEqual([cfg.token, cfg.quotaRefreshSecret], ["stdin-token-abcdef123456", "stdin-secret"]);
    assert.equal((fs.statSync(sb.configPath).mode & 0o777).toString(8), "600");
    assert.ok(!r.stdout.includes("stdin-token"));
  });

  test("--secrets-stdin with an empty second line keeps the existing refresh secret", async () => {
    const sb = makeSandbox({ extraCfg: { quotaRefreshSecret: "keep-me" }, hubUrl: "http://h" });
    await runCli(["config", "--secrets-stdin"], sb.env, { input: "new-token-1234567890\n\n" });
    const cfg = JSON.parse(fs.readFileSync(sb.configPath, "utf8"));
    assert.deepEqual([cfg.token, cfg.quotaRefreshSecret], ["new-token-1234567890", "keep-me"]);
  });

  test("--secrets-stdin with malformed input and no prior token fails with usage (exit 1)", async () => {
    const sb = makeSandbox({ writeConfig: false });
    const r = await runCli(["config", "--url", "http://h", "--secrets-stdin"], sb.env, { input: "{broken" });
    assert.equal(r.code, 1);
    assert.match(r.stderr, /Usage: cusage config/);
  });

  test("install-client.sh end-to-end against the real Hub: token never in argv, config 0600, backfill uploaded", { timeout: 120000 }, async () => {
    const real = await startRealHub();
    try {
      const root = tmpDir();
      const home = path.join(root, "home");
      const proj = path.join(home, ".claude", "projects", "-Users-dev-demo");
      fs.mkdirSync(proj, { recursive: true });
      fs.writeFileSync(path.join(proj, "s.jsonl"), claudeLines("inst", 0, 4));
      const env = { PATH: process.env.PATH, HOME: home, ORCA_CLI_COMMAND: `${process.execPath} ${CHAOS_ORCA}` };
      const r = await new Promise((resolve) =>
        execFile("bash", [path.join(REPO, "scripts", "install-client.sh"), "--url", real.url, "--token", TOKEN, "--device", "InstallBox"], { env, encoding: "utf8", timeout: 100000 }, (err, stdout, stderr) =>
          resolve({ code: err ? err.code : 0, stdout, stderr }),
        ),
      );
      assert.equal(r.code, 0, r.stderr + r.stdout);
      const cfgPath = path.join(home, ".config", "claude-usage-hub", "config.json");
      const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
      assert.equal(cfg.token, TOKEN);
      assert.equal((fs.statSync(cfgPath).mode & 0o777).toString(8), "600");
      assert.ok(fs.lstatSync(path.join(home, ".local", "bin", "cusage")).isSymbolicLink());
      assert.ok(fs.existsSync(path.join(home, ".claude", "skills", "usage-hub", "scripts", "usage-reporter.mjs")));
      assert.equal(await real.requests(), 4);
      assert.ok(!(r.stdout + r.stderr).includes(TOKEN));
      const sh = fs.readFileSync(path.join(REPO, "scripts", "install-client.sh"), "utf8");
      assert.doesNotMatch(sh, /config --url "\$\{HUB_BASE\}" --token/);
    } finally {
      await real.close();
    }
  });

  test("install-client.ps1: no credential parameters, SecureString prompt, stdin secrets, owner-only ACL, task", () => {
    const ps = fs.readFileSync(path.join(REPO, "scripts", "install-client.ps1"), "utf8");
    const params = ps.slice(ps.indexOf("param("), ps.indexOf(")\n\nSet-StrictMode"));
    assert.doesNotMatch(params, /\$Token|\$Secret|\$QuotaSecret|Password/i);
    for (const needle of ["Read-Host -AsSecureString", "ZeroFreeBSTR", "--secrets-stdin", "SetAccessRuleProtection($true, $false)", "Register-ScheduledTask", "Set-StrictMode -Version Latest", "$env:USAGE_HUB_TOKEN"]) {
      assert.ok(ps.includes(needle), needle);
    }
    assert.doesNotMatch(ps, /'--token'|"--token"/, "token never passed to cusage on argv");
    const count = (re) => (ps.match(re) || []).length;
    assert.equal(count(/\{/g), count(/\}/g), "balanced braces");
    assert.equal(count(/\(/g), count(/\)/g), "balanced parens");
  });

  test("install-client.ps1 parses cleanly with PowerShell when available", async (t) => {
    const pwsh = ["pwsh", "powershell"].find((b) => {
      try {
        return Boolean(fs.statSync(path.join("/usr/bin", b)));
      } catch {
        return false;
      }
    });
    if (!pwsh) return t.skip("PowerShell not installed on this host");
    const script = `$e=$null; [void][System.Management.Automation.Language.Parser]::ParseFile('${path.join(REPO, "scripts", "install-client.ps1")}', [ref]$null, [ref]$e); if ($e.Count) { $e | % { $_.Message }; exit 1 }`;
    const r = await new Promise((resolve) => execFile(pwsh, ["-NoProfile", "-Command", script], (err, so, se) => resolve({ code: err ? err.code : 0, out: so + se })));
    assert.equal(r.code, 0, r.out);
  });

  test("Hub serves /install.ps1 publicly and advertises installCommandWindows", async () => {
    const real = await startRealHub();
    try {
      const res = await fetch(`${real.url}/install.ps1`);
      assert.equal(res.status, 200);
      assert.equal(await res.text(), fs.readFileSync(path.join(REPO, "scripts", "install-client.ps1"), "utf8"));
      const ob = await (await fetch(`${real.url}/api/v1/onboarding`, { headers: { Authorization: `Bearer ${TOKEN}` } })).json();
      assert.match(ob.installCommandWindows, /install\.ps1/);
      assert.ok(!ob.installCommandWindows.includes(TOKEN));
    } finally {
      await real.close();
    }
  });
});

// ---------------------------------------------------------------------------
// G. 50,000-event offline spool replay stress
// ---------------------------------------------------------------------------

describe("G. 50k spool replay stress", () => {
  test("50,000 spooled events (+5,000 duplicates) flush into the real Hub: zero loss, zero duplicates, bounded RSS", { timeout: 180000 }, async (t) => {
    const real = await startRealHub();
    try {
      const sb = makeSandbox({ hubUrl: real.url });
      const evs = Array.from({ length: 50000 }, (_, i) => spoolEvent(i, { ts: Date.now() - 86_400_000 + i }));
      writeSpoolFile(sb.spoolPath, [...evs, ...evs.slice(0, 5000)]);
      const r = await runCliJson(["spool", "flush", "--json"], sb.env, { timeout: 170000 });
      assert.equal(r.code, 0, r.stderr);
      assert.deepEqual([r.json.pending, r.json.duplicatesRemoved, r.json.sent, r.json.accepted, r.json.remaining], [50000, 5000, 50000, 50000, 0]);
      assert.equal(r.json.batches, 125);
      assert.equal(await real.requests(), 50000, "zero loss, zero duplicates in the Hub");
      assert.equal(fs.existsSync(sb.spoolPath), false);
      assert.ok(r.json.maxRssMB < 512, `peak RSS ${r.json.maxRssMB}MB`);
      t.diagnostic(`50k flush: ${r.json.ms}ms, ${r.json.eventsPerSec} ev/s, peak RSS ${r.json.maxRssMB}MB`);
    } finally {
      await real.close();
    }
  });

  test("50,000 log lines: offline sync spools all, recovery sync replays all exactly once, replay is idempotent", { timeout: 240000 }, async (t) => {
    const real = await startRealHub();
    try {
      const sb = makeSandbox({ hubUrl: await deadUrl() });
      fs.writeFileSync(sb.file(), claudeLines("big", 0, 50000));
      const off = await runCli(["sync", "--no-quotas"], sb.env, { timeout: 120000 });
      assert.equal(off.code, 1);
      assert.match(off.stderr, /saved 50000 event\(s\) for retry/);
      assert.equal(sb.spoolLines().length, 50000);
      const spoolCopy = fs.readFileSync(sb.spoolPath, "utf8");

      sb.setConfig({ hubUrl: real.url });
      const on = await runCli(["sync", "--no-quotas"], sb.env, { timeout: 170000 });
      assert.equal(on.code, 0, on.stderr);
      assert.match(on.stdout, /SYNC_OK: uploaded 50000/);
      assert.equal(await real.requests(), 50000);
      assert.equal(fs.existsSync(sb.spoolPath), false);

      // Crash-replay of the whole spool must not create a single duplicate.
      fs.writeFileSync(sb.spoolPath, spoolCopy, { mode: 0o600 });
      // Bigger batches keep the replay under the Hub's 180 req/min ingest limit (125 + 25 requests).
      const re = await runCliJson(["spool", "flush", "--json"], { ...sb.env, USAGE_HUB_BATCH_SIZE: "2000" }, { timeout: 170000 });
      assert.equal(re.code, 0);
      assert.equal(await real.requests(), 50000);
      const again = await runCli(["sync", "--no-quotas"], sb.env);
      assert.match(again.stdout, /SYNC_OK: 0 new events/);
      t.diagnostic(`50k sync replay: offline ${off.ms}ms, online ${on.ms}ms, idempotent re-flush ${re.json.ms}ms (${re.json.maxRssMB}MB RSS)`);
    } finally {
      await real.close();
    }
  });

  test("compacting a 100,000-line spool with 50% duplicates is fast and exact", { timeout: 120000 }, async (t) => {
    const sb = makeSandbox();
    const evs = Array.from({ length: 50000 }, (_, i) => spoolEvent(i));
    writeSpoolFile(sb.spoolPath, [...evs, ...evs]);
    const r = await runCliJson(["spool", "compact", "--json"], sb.env, { timeout: 110000 });
    assert.equal(r.code, 0);
    assert.deepEqual([r.json.before, r.json.after, r.json.duplicatesRemoved], [100000, 50000, 50000]);
    assert.ok(r.json.ms < 30000);
    assert.equal(new Set(sb.spoolLines().map((l) => JSON.parse(l).event_key)).size, 50000);
    t.diagnostic(`100k -> 50k compaction in ${r.json.ms}ms`);
  });
});
