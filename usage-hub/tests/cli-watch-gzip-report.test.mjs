// Node 4/5 soak, round 3: gzip uploads + decompression-bomb-safe Hub ingest, `cusage watch`,
// `cusage report` (Hub and --local), `cusage diff`, `cusage export-bundle` / `verify-bundle`
// tamper detection, and a 100k-event gzip vs plain bandwidth benchmark.
// Deterministic: isolated /tmp sandboxes, mock Hubs or the real Hub, no network beyond loopback.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { after, describe, test } from "node:test";
import zlib from "node:zlib";
import {
  BUNDLE_ERRORS,
  aggregateEvents,
  asciiBar,
  buildBundle,
  cstDay,
  decodeBundle,
  diffPeriods,
  diffWindows,
  encodeBundle,
  pctChange,
  rangeBounds,
  renderReport,
  renderWatchFrame,
  sanitizeBundleEvent,
  stableStringify,
  verifyBundleDoc,
} from "../plugin/scripts/usage-reporter.mjs";
import { readJsonBody } from "../src/server.mjs";
import {
  REPORTER,
  TOKEN,
  claudeLines,
  cleanupSandboxes,
  deadUrl,
  makeSandbox,
  runCli,
  runCliJson,
  sleep,
  spoolEvent,
  startMockHub,
  startRealHub,
  waitFor,
  writeSpoolFile,
} from "./fixtures/cli-harness.mjs";

after(() => cleanupSandboxes());

const DAY = 86400000;
const ESC = "\u001b";

function lineAt(tag, i, ts, { model = "claude-opus-5-5", input = 100, output = 50, cacheRead = 0, cwd = "/home/coder/orca/projects/demo" } = {}) {
  return JSON.stringify({
    type: "assistant",
    requestId: `req_${tag}_${i}`,
    timestamp: new Date(ts).toISOString(),
    cwd,
    message: { id: `msg_${tag}_${i}`, model, usage: { input_tokens: input, output_tokens: output, cache_read_input_tokens: cacheRead } },
  });
}

function writeLines(file, lines) {
  fs.writeFileSync(file, lines.join("\n") + "\n");
}

function codexRollout(file, ts, { model = "gpt-6.2-sol", n = 2, tag = "cx" } = {}) {
  const iso = new Date(ts).toISOString();
  const lines = [
    JSON.stringify({ timestamp: iso, type: "session_meta", payload: { id: `${tag}-s`, cwd: "/home/coder/orca/projects/demo" } }),
    JSON.stringify({ timestamp: iso, type: "turn_context", payload: { turn_id: "t1", model } }),
  ];
  for (let i = 0; i < n; i++) {
    lines.push(
      JSON.stringify({
        timestamp: iso,
        type: "token_usage_record",
        payload: { session_id: `${tag}-s`, turn_id: `t${i}`, response_id: `resp_${tag}_${i}`, usage: { input_tokens: 1000, cached_input_tokens: 400, output_tokens: 80, total_tokens: 1080 } },
      }),
    );
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeLines(file, lines);
}

async function post(url, body, headers = {}) {
  const res = await fetch(url, { method: "POST", headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json", ...headers }, body });
  return { status: res.status, json: await res.json().catch(() => null) };
}

function fakeReq(buf, headers = {}) {
  const r = Readable.from([buf]);
  r.headers = headers;
  return r;
}

// ---------------------------------------------------------------------------
// A. Hub: gzip ingest & decompression-bomb protection
// ---------------------------------------------------------------------------

describe("A. Hub gzip ingest & bomb protection", () => {
  let real;
  const ingest = () => `${real.url}/api/v1/ingest`;
  const body = (n, off = 0) => JSON.stringify({ device: { device_id: "gz-dev", device_name: "Gz" }, events: Array.from({ length: n }, (_, i) => spoolEvent(i + off)) });

  test("setup real Hub", async () => {
    real = await startRealHub();
  });

  test("gzip-encoded ingest is decoded and stored", async () => {
    const r = await post(ingest(), zlib.gzipSync(body(50)), { "Content-Encoding": "gzip" });
    assert.equal(r.status, 200);
    assert.equal(r.json.accepted, 50);
  });

  test("x-gzip alias is accepted", async () => {
    const r = await post(ingest(), zlib.gzipSync(body(5, 1000)), { "Content-Encoding": "x-gzip" });
    assert.equal(r.status, 200);
    assert.equal(r.json.accepted, 5);
  });

  test("identity / uncompressed ingest still works (backward compatible)", async () => {
    const r = await post(ingest(), body(5, 2000));
    assert.equal(r.status, 200);
    assert.equal(r.json.accepted, 5);
  });

  test("gzip bomb (64MB of zeros in ~64KB) is cut off with 413 quickly", async () => {
    const bomb = zlib.gzipSync(Buffer.alloc(64 * 1024 * 1024, 0x20));
    assert.ok(bomb.length < 200 * 1024);
    const heapBefore = process.memoryUsage().rss;
    const t = Date.now();
    const r = await post(ingest(), bomb, { "Content-Encoding": "gzip" });
    assert.equal(r.status, 413);
    assert.match(r.json.error, /Decompressed payload too large/);
    assert.ok(Date.now() - t < 5000);
    assert.ok(process.memoryUsage().rss - heapBefore < 64 * 1024 * 1024, "never inflated the whole bomb");
  });

  test("gzip bomb on /api/v1/quotas/ingest (1MB cap) is rejected with 413", async () => {
    const r = await post(`${real.url}/api/v1/quotas/ingest`, zlib.gzipSync(Buffer.alloc(8 * 1024 * 1024, 0x20)), { "Content-Encoding": "gzip" });
    assert.equal(r.status, 413);
  });

  test("corrupt gzip stream -> 400 Invalid gzip body", async () => {
    const bad = Buffer.concat([Buffer.from([0x1f, 0x8b, 0x08, 0x00]), crypto.randomBytes(512)]);
    const r = await post(ingest(), bad, { "Content-Encoding": "gzip" });
    assert.equal(r.status, 400);
    assert.match(r.json.error, /Invalid gzip body/);
  });

  test("truncated gzip stream -> 400", async () => {
    const gz = zlib.gzipSync(body(20, 3000));
    const r = await post(ingest(), gz.subarray(0, Math.floor(gz.length / 2)), { "Content-Encoding": "gzip" });
    assert.equal(r.status, 400);
  });

  test("Content-Encoding: gzip on a plain JSON body -> 400", async () => {
    const r = await post(ingest(), body(1, 4000), { "Content-Encoding": "gzip" });
    assert.equal(r.status, 400);
  });

  test("valid gzip of non-JSON -> 400 Invalid JSON body", async () => {
    const r = await post(ingest(), zlib.gzipSync("this is not json"), { "Content-Encoding": "gzip" });
    assert.equal(r.status, 400);
    assert.match(r.json.error, /Invalid JSON body/);
  });

  for (const enc of ["br", "deflate", "compress", "zstd"]) {
    test(`unsupported Content-Encoding ${enc} -> 415`, async () => {
      const r = await post(ingest(), body(1, 5000), { "Content-Encoding": enc });
      assert.equal(r.status, 415);
      assert.match(r.json.error, /Unsupported Content-Encoding/);
    });
  }

  test("Hub keeps serving normally after bombs and corrupt streams", async () => {
    const r = await post(ingest(), zlib.gzipSync(body(3, 6000)), { "Content-Encoding": "gzip" });
    assert.equal(r.status, 200);
    assert.equal(await real.requests(), 50 + 5 + 5 + 3);
  });

  test("teardown real Hub", async () => {
    await real.close();
  });

  test("readJsonBody: decompressed size exactly at the cap is accepted, one byte over is 413", async () => {
    const cap = 4096;
    const mk = (n) => {
      const base = '{"pad":""}';
      return `{"pad":"${"x".repeat(n - base.length)}"}`;
    };
    assert.equal(mk(cap).length, cap);
    const ok = await readJsonBody(fakeReq(zlib.gzipSync(mk(cap)), { "content-encoding": "gzip" }), 1 << 20, { maxDecompressedBytes: cap });
    assert.equal(ok.pad.length, cap - 10);
    await assert.rejects(readJsonBody(fakeReq(zlib.gzipSync(mk(cap + 1)), { "content-encoding": "gzip" }), 1 << 20, { maxDecompressedBytes: cap }), (e) => e.statusCode === 413);
  });

  test("readJsonBody: identity body over the raw cap is 413", async () => {
    await assert.rejects(readJsonBody(fakeReq(Buffer.alloc(2048, 0x20)), 1024), (e) => e.statusCode === 413);
  });

  test("readJsonBody: empty gzip-declared body is a 400, empty identity body is {}", async () => {
    await assert.rejects(readJsonBody(fakeReq(Buffer.alloc(0), { "content-encoding": "gzip" }), 1024), (e) => e.statusCode === 400);
    assert.deepEqual(await readJsonBody(fakeReq(Buffer.alloc(0)), 1024), {});
  });

  test("readJsonBody: the decompressed cap defaults to the raw cap", async () => {
    await assert.rejects(readJsonBody(fakeReq(zlib.gzipSync(Buffer.alloc(10000, 0x20)), { "content-encoding": "gzip" }), 5000), (e) => e.statusCode === 413);
  });
});

// ---------------------------------------------------------------------------
// B. Client: transparent gzip, opt-outs and 415 / 400 fallback
// ---------------------------------------------------------------------------

describe("B. client gzip uploads", () => {
  test("large batches (>= 32KB) are gzipped and decode to the same events", async () => {
    const hub = await startMockHub();
    const sb = makeSandbox({ hubUrl: hub.url });
    try {
      writeSpoolFile(sb.spoolPath, Array.from({ length: 300 }, (_, i) => spoolEvent(i)));
      const r = await runCliJson(["spool", "flush", "--json"], sb.env);
      assert.equal(r.code, 0, r.stderr);
      assert.equal(hub.gzipRequests, 1);
      assert.equal(hub.uniqueReceived(), 300);
      assert.equal(r.json.network.gzipRequests, 1);
      assert.ok(r.json.network.compressionRatio > 3, `ratio ${r.json.network.compressionRatio}`);
    } finally {
      await hub.close();
    }
  });

  test("small batches below the threshold are sent uncompressed", async () => {
    const hub = await startMockHub();
    const sb = makeSandbox({ hubUrl: hub.url });
    try {
      writeSpoolFile(sb.spoolPath, [spoolEvent(1), spoolEvent(2)]);
      await runCli(["spool", "flush"], sb.env);
      assert.equal(hub.gzipRequests || 0, 0);
      assert.equal(hub.uniqueReceived(), 2);
    } finally {
      await hub.close();
    }
  });

  test("USAGE_HUB_GZIP_MIN_BYTES=0 gzips even tiny bodies", async () => {
    const hub = await startMockHub();
    const sb = makeSandbox({ hubUrl: hub.url });
    try {
      writeSpoolFile(sb.spoolPath, [spoolEvent(1)]);
      await runCli(["spool", "flush"], { ...sb.env, USAGE_HUB_GZIP_MIN_BYTES: "0" });
      assert.equal(hub.gzipRequests, 1);
    } finally {
      await hub.close();
    }
  });

  for (const [name, mod] of [
    ["--no-gzip flag (before the command)", (sb) => ({ args: ["--no-gzip", "spool", "flush"], env: sb.env })],
    ["--no-gzip flag (after the command)", (sb) => ({ args: ["spool", "flush", "--no-gzip"], env: sb.env })],
    ["USAGE_HUB_GZIP=0", (sb) => ({ args: ["spool", "flush"], env: { ...sb.env, USAGE_HUB_GZIP: "0" } })],
    ["config gzip:false", (sb) => (sb.setConfig({ gzip: false }), { args: ["spool", "flush"], env: sb.env })],
  ]) {
    test(`${name} disables compression`, async () => {
      const hub = await startMockHub();
      const sb = makeSandbox({ hubUrl: hub.url });
      try {
        writeSpoolFile(sb.spoolPath, Array.from({ length: 300 }, (_, i) => spoolEvent(i)));
        const { args, env } = mod(sb);
        const r = await runCli(args, env);
        assert.equal(r.code, 0, r.stderr);
        assert.equal(hub.gzipRequests || 0, 0);
        assert.equal(hub.uniqueReceived(), 300);
      } finally {
        await hub.close();
      }
    });
  }

  for (const status of [415, 400]) {
    test(`Hub answering ${status} to gzip -> immediate plain retry, remembered for later batches`, async () => {
      const hub = await startMockHub({ rejectGzip: status });
      const sb = makeSandbox({ hubUrl: hub.url });
      try {
        writeSpoolFile(sb.spoolPath, Array.from({ length: 900 }, (_, i) => spoolEvent(i)));
        const r = await runCliJson(["spool", "flush", "--json"], sb.env);
        assert.equal(r.code, 0, r.stderr);
        assert.equal(hub.gzipRequests, 1, "only the first batch tried gzip");
        assert.equal(r.json.network.gzipFallbacks, 1);
        assert.equal(hub.received.length, 900);
        assert.equal(hub.uniqueReceived(), 900);
      } finally {
        await hub.close();
      }
    });
  }

  test("gzip + 429 Retry-After: the compressed body is retried intact", async () => {
    let n = 0;
    const hub = await startMockHub({
      handler: async (req, res) => {
        if (!req.url.startsWith("/api/v1/ingest")) return false;
        n += 1;
        if (n === 1) {
          res.writeHead(429, { "Retry-After": "0" });
          res.end("{}");
          return true;
        }
        return false;
      },
    });
    const sb = makeSandbox({ hubUrl: hub.url });
    try {
      writeSpoolFile(sb.spoolPath, Array.from({ length: 300 }, (_, i) => spoolEvent(i)));
      const r = await runCli(["spool", "flush"], sb.env);
      assert.equal(r.code, 0, r.stderr);
      assert.equal(hub.gzipRequests, 2);
      assert.equal(hub.uniqueReceived(), 300);
    } finally {
      await hub.close();
    }
  });

  test("gzip upload through `cusage sync` into the real Hub stores every event", async () => {
    const real = await startRealHub();
    const sb = makeSandbox({ hubUrl: real.url });
    try {
      fs.writeFileSync(sb.file(), claudeLines("gzs", 0, 380));
      const r = await runCli(["sync", "--no-quotas"], sb.env);
      assert.equal(r.code, 0, r.stderr);
      assert.equal(await real.requests(), 380);
    } finally {
      await real.close();
    }
  });

  test("primary rejects gzip with 415 and is down for plain -> fallback still gets gzip", async () => {
    const primary = await startMockHub({ rejectGzip: 415, mode: "503" });
    const fb = await startMockHub();
    const sb = makeSandbox({ hubUrl: primary.url, fallbackHubUrl: fb.url });
    try {
      writeSpoolFile(sb.spoolPath, Array.from({ length: 300 }, (_, i) => spoolEvent(i)));
      const r = await runCli(["spool", "flush"], sb.env);
      assert.equal(r.code, 0, r.stderr);
      assert.equal(fb.gzipRequests, 1);
      assert.equal(fb.uniqueReceived(), 300);
    } finally {
      await primary.close();
      await fb.close();
    }
  });
});

// ---------------------------------------------------------------------------
// C. 100k gzip vs plain benchmark
// ---------------------------------------------------------------------------

describe("C. 100k-event gzip vs plain benchmark", () => {
  const results = {};
  for (const mode of ["gzip", "plain"]) {
    test(`100,000 events flushed ${mode} into the real Hub: zero loss`, { timeout: 240000 }, async (t) => {
      const real = await startRealHub();
      const sb = makeSandbox({ hubUrl: real.url });
      try {
        const now = Date.now();
        writeSpoolFile(sb.spoolPath, Array.from({ length: 100000 }, (_, i) => spoolEvent(i, { ts: now - DAY + i })));
        const args = ["spool", "flush", "--json", ...(mode === "plain" ? ["--no-gzip"] : [])];
        const r = await runCliJson(args, { ...sb.env, USAGE_HUB_BATCH_SIZE: "2000" }, { timeout: 230000 });
        assert.equal(r.code, 0, r.stderr);
        assert.deepEqual([r.json.sent, r.json.remaining, r.json.batches], [100000, 0, 50]);
        assert.equal(await real.requests(), 100000);
        results[mode] = r.json;
        t.diagnostic(`${mode}: wire ${(r.json.network.wireBytes / 1048576).toFixed(2)}MB raw ${(r.json.network.rawBytes / 1048576).toFixed(2)}MB ratio ${r.json.network.compressionRatio} in ${r.json.ms}ms (${r.json.eventsPerSec} ev/s, gzip cpu ${r.json.network.gzipMs}ms, RSS ${r.json.maxRssMB}MB)`);
      } finally {
        await real.close();
      }
    });
  }

  test("gzip cuts wire bytes by > 75% for the same 100k events", () => {
    assert.ok(results.gzip && results.plain, "benchmarks ran");
    assert.equal(results.gzip.network.rawBytes, results.plain.network.rawBytes, "identical payloads");
    assert.equal(results.plain.network.wireBytes, results.plain.network.rawBytes);
    const reduction = 1 - results.gzip.network.wireBytes / results.plain.network.wireBytes;
    assert.ok(reduction > 0.75, `reduction ${(reduction * 100).toFixed(1)}%`);
    assert.equal(results.gzip.network.gzipRequests, 50);
    assert.equal(results.plain.network.gzipRequests, 0);
  });
});

// ---------------------------------------------------------------------------
// D. cusage watch
// ---------------------------------------------------------------------------

describe("D. cusage watch", () => {
  const baseState = (over = {}) => ({
    range: "today",
    provider: "",
    useCny: false,
    rate: 7.25,
    at: Date.UTC(2026, 11, 15, 6, 0, 0),
    intervalSec: 15,
    once: false,
    hub: {
      ok: true,
      ms: 12,
      summary: { cost_usd: 12.5, total_tokens: 2_500_000, requests: 42, cache_hit_rate_pct: 80.5, active_accounts: 2, active_devices: 1 },
      providers: [
        { key: "claude", label: "Claude", cost_usd: 10, total_tokens: 2_000_000 },
        { key: "openai", label: "OpenAI", cost_usd: 2.5, total_tokens: 500_000 },
      ],
      quotas: [
        { account_label: "dev@example.com", provider: "codex", five_hour_pct: 95, seven_day_pct: 20, status: "ok" },
        { account_label: "长名字的账号@example.com", provider: "claude", five_hour_pct: null, seven_day_pct: 75, status: "ok" },
      ],
    },
    spool: { events: 0, usagePct: 0, lock: { held: false } },
    ...over,
  });

  for (const [pct, bar] of [
    [0, ".........."],
    [50, "#####....."],
    [100, "##########"],
    [-5, ".........."],
    [150, "##########"],
    ["NaN", ".........."],
  ]) {
    test(`asciiBar(${pct}) -> ${bar}`, () => assert.equal(asciiBar(pct, 10), bar));
  }

  test("frame without colour contains no ANSI escapes and the key figures", () => {
    const f = renderWatchFrame(baseState());
    assert.ok(!f.includes(ESC));
    assert.match(f, /Cost \$12\.500 {3}Tokens 2\.50M {3}Reqs 42 {3}Cache hit 80\.5%/);
    assert.match(f, /Claude\s+#{19}\.{5}\s+80\.0%/);
    assert.match(f, /OpenAI\s+#{5}\.{19}\s+20\.0%/);
  });

  test("colour frame marks 5H >= 90% red, >= 70% yellow, below green", () => {
    const f = renderWatchFrame(baseState(), { color: true });
    assert.ok(f.includes(`${ESC}[31m##########`), "95% red");
    assert.ok(f.includes(`${ESC}[32m##........`), "20% green");
    assert.ok(f.includes(`${ESC}[33m########..`), "75% yellow");
  });

  test("null quota percentages render as an em dash, never NaN", () => {
    const f = renderWatchFrame(baseState());
    assert.match(f, /5H \.{10} {4}—/);
    assert.ok(!f.includes("NaN"));
  });

  test("provider share falls back to token share when cost is zero", () => {
    const st = baseState();
    st.hub.providers = [
      { key: "a", label: "A", cost_usd: 0, total_tokens: 300 },
      { key: "b", label: "B", cost_usd: 0, total_tokens: 100 },
    ];
    assert.match(renderWatchFrame(st), /A\s+#{18}\.{6}\s+75\.0%/);
  });

  test("Hub unreachable frame still shows the spool backlog", () => {
    const f = renderWatchFrame(baseState({ hub: { ok: false, error: "ECONNREFUSED from http://x" }, spool: { events: 7, usagePct: 0.1, lock: { held: true, pid: 99 } } }));
    assert.match(f, /Hub: UNREACHABLE \(ECONNREFUSED/);
    assert.match(f, /Spool: 7 pending \(0\.1% of cap\) · lock held by pid 99/);
  });

  test("--cny and empty provider/quota lists render cleanly", () => {
    const st = baseState({ useCny: true });
    st.hub.providers = [];
    st.hub.quotas = [];
    const f = renderWatchFrame(st);
    assert.match(f, /Cost ¥90\.63/);
    assert.match(f, /\(no usage in this range\)/);
    assert.match(f, /\(no quota data\)/);
  });

  test("--once header omits the refresh hint; live header shows it", () => {
    assert.doesNotMatch(renderWatchFrame(baseState({ once: true })), /Ctrl-C/);
    assert.match(renderWatchFrame(baseState()), /every 15s, Ctrl-C to quit/);
  });

  function quotaHub() {
    return startMockHub({
      handler: async (req, res) => {
        const u = new URL(req.url, "http://x");
        res.writeHead(200, { "Content-Type": "application/json" });
        if (u.pathname === "/api/v1/quotas") {
          res.end(JSON.stringify({ ok: true, accounts: [
            { account_label: "codex-acct", provider: "codex", five_hour_pct: 42, seven_day_pct: 7, status: "ok" },
            { account_label: "claude-acct", provider: "claude", five_hour_pct: 91, seven_day_pct: 50, status: "ok" },
          ] }));
        } else {
          const prov = u.searchParams.get("provider");
          const rows = [
            { key: "claude", label: "Claude", cost_usd: 3, total_tokens: 3000, requests: 3 },
            { key: "openai", label: "OpenAI", cost_usd: 1, total_tokens: 1000, requests: 1 },
          ].filter((r) => !prov || r.key === prov);
          res.end(JSON.stringify({ ok: true, usdToCny: 7, summary: { cost_usd: rows.reduce((a, r) => a + r.cost_usd, 0), total_tokens: 4000, requests: 4 }, rows }));
        }
        return true;
      },
    });
  }

  test("cusage watch --once (non-TTY): one plain frame, exit 0", async () => {
    const hub = await quotaHub();
    const sb = makeSandbox({ hubUrl: hub.url });
    try {
      const r = await runCli(["watch", "--once"], sb.env);
      assert.equal(r.code, 0, r.stderr);
      assert.ok(!r.stdout.includes(ESC));
      assert.match(r.stdout, /codex-acct\s+codex\s+5H #{4}\.{6}\s+42%\s+7D #\.{9}\s+7%/);
      assert.match(r.stdout, /Hub: OK/);
    } finally {
      await hub.close();
    }
  });

  test("--provider openai filters provider rows and quota accounts (codex -> openai alias)", async () => {
    const hub = await quotaHub();
    const sb = makeSandbox({ hubUrl: hub.url });
    try {
      const r = await runCli(["watch", "--once", "--provider", "openai"], sb.env);
      assert.match(r.stdout, /provider=openai/);
      assert.match(r.stdout, /OpenAI/);
      assert.doesNotMatch(r.stdout, /Claude|claude-acct/);
      assert.match(r.stdout, /codex-acct/);
    } finally {
      await hub.close();
    }
  });

  test("--cny uses the Hub's exchange rate", async () => {
    const hub = await quotaHub();
    const sb = makeSandbox({ hubUrl: hub.url });
    try {
      const r = await runCli(["watch", "--once", "--cny"], sb.env);
      assert.match(r.stdout, /Cost ¥28\.00/);
    } finally {
      await hub.close();
    }
  });

  test("--once with the Hub down: exit 1, UNREACHABLE, spool still shown", async () => {
    const sb = makeSandbox({ hubUrl: await deadUrl() });
    writeSpoolFile(sb.spoolPath, [spoolEvent(1)]);
    const r = await runCli(["watch", "--once"], sb.env);
    assert.equal(r.code, 1);
    assert.match(r.stdout, /Hub: UNREACHABLE \(ECONNREFUSED/);
    assert.match(r.stdout, /Spool: 1 pending/);
  });

  test("--once unconfigured: exit 1 with 'not configured'", async () => {
    const sb = makeSandbox({ writeConfig: false });
    const r = await runCli(["watch", "--once"], sb.env);
    assert.equal(r.code, 1);
    assert.match(r.stdout, /UNREACHABLE \(not configured\)/);
  });

  test("invalid --range exits 1", async () => {
    const sb = makeSandbox();
    const r = await runCli(["watch", "--once", "--range", "fortnight"], sb.env);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /--range must be one of/);
  });

  test("non-TTY live mode prints successive plain frames and exits 0 on SIGTERM", async () => {
    const hub = await quotaHub();
    const sb = makeSandbox({ hubUrl: hub.url });
    try {
      const child = spawn(process.execPath, [REPORTER, "watch", "--interval", "1"], { env: sb.env });
      let out = "";
      child.stdout.on("data", (d) => (out += d));
      assert.ok(await waitFor(() => (out.match(/UsageHub watch/g) || []).length >= 2, 8000), out);
      child.kill("SIGTERM");
      const code = await new Promise((r) => child.on("exit", (c) => r(c)));
      assert.equal(code, 0);
      assert.ok(out.includes("\n---\n"));
      assert.ok(!out.includes(ESC));
    } finally {
      await hub.close();
    }
  });

  test("TTY mode hides the cursor, clears per frame and restores the cursor on SIGINT", async () => {
    const hub = await quotaHub();
    const sb = makeSandbox({ hubUrl: hub.url });
    try {
      const child = spawn(process.execPath, [REPORTER, "watch", "--interval", "1"], { env: { ...sb.env, USAGE_HUB_WATCH_FORCE_TTY: "1" } });
      let out = "";
      child.stdout.on("data", (d) => (out += d));
      assert.ok(await waitFor(() => out.includes("Hub: OK"), 8000));
      child.kill("SIGINT");
      const code = await new Promise((r) => child.on("exit", (c) => r(c)));
      assert.equal(code, 0);
      assert.ok(out.startsWith(`${ESC}[?25l`), "cursor hidden");
      assert.ok(out.includes(`${ESC}[H${ESC}[2J`), "screen cleared per frame");
      assert.ok(out.endsWith(`${ESC}[?25h\n`), "cursor restored last");
      assert.ok(out.includes(`${ESC}[1m`), "colour on a TTY");
    } finally {
      await hub.close();
    }
  });

  test("TTY mode honours --no-color and NO_COLOR", async () => {
    const hub = await quotaHub();
    const sb = makeSandbox({ hubUrl: hub.url });
    try {
      for (const extra of [{ args: ["--no-color"], env: {} }, { args: [], env: { NO_COLOR: "1" } }]) {
        const child = spawn(process.execPath, [REPORTER, "watch", "--interval", "1", ...extra.args], { env: { ...sb.env, USAGE_HUB_WATCH_FORCE_TTY: "1", ...extra.env } });
        let out = "";
        child.stdout.on("data", (d) => (out += d));
        assert.ok(await waitFor(() => out.includes("Hub: OK"), 8000));
        child.kill("SIGTERM");
        await new Promise((r) => child.on("exit", r));
        assert.ok(!out.includes(`${ESC}[1m`) && !out.includes(`${ESC}[3`), "no colour codes");
        assert.ok(out.endsWith(`${ESC}[?25h\n`));
      }
    } finally {
      await hub.close();
    }
  });
});

// ---------------------------------------------------------------------------
// E. cusage report (Hub vs --local)
// ---------------------------------------------------------------------------

describe("E. cusage report", () => {
  let real;
  let sb;
  const now = Date.now();
  test("setup: Claude + Codex history (today, 3 days ago, 40 days ago) synced to the real Hub", async () => {
    real = await startRealHub();
    sb = makeSandbox({ hubUrl: real.url });
    writeLines(sb.file("a.jsonl"), [
      ...Array.from({ length: 4 }, (_, i) => lineAt("today", i, now - 60_000 * (i + 1), { cacheRead: 300 })),
      ...Array.from({ length: 3 }, (_, i) => lineAt("d3", i, now - 3 * DAY, { model: "claude-sonnet-5-5" })),
      ...Array.from({ length: 2 }, (_, i) => lineAt("d40", i, now - 40 * DAY, { cwd: "/home/coder/orca/projects/legacy" })),
    ]);
    codexRollout(path.join(sb.home, ".codex", "sessions", "2026", "12", "r.jsonl"), now - 2 * DAY, { n: 2 });
    const r = await runCli(["sync", "--no-quotas"], sb.env);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(await real.requests(), 11);
  });

  for (const range of ["today", "7d", "30d", "all"]) {
    test(`--range ${range}: Hub and --local reports agree on requests/tokens for every provider, model, project and day`, async () => {
      const hub = (await runCliJson(["report", "--range", range, "--format", "json"], sb.env)).json;
      const loc = (await runCliJson(["report", "--range", range, "--format", "json", "--local"], sb.env)).json;
      assert.equal(hub.source, "hub");
      assert.equal(loc.source, "local");
      const pick = (r) => [r.requests, r.input_tokens, r.output_tokens, r.cache_read_tokens, r.total_tokens];
      assert.deepEqual(pick(loc.summary), pick(hub.summary));
      for (const dim of ["provider", "model", "project", "day"]) {
        const m = (rows) => Object.fromEntries(rows.map((r) => [r.key, pick(r)]));
        assert.deepEqual(m(loc.breakdowns[dim]), m(hub.breakdowns[dim]), `${range}/${dim}`);
      }
    });
  }

  test("window sizes: today=4, 7d=9, 30d=9, all=11 requests", async () => {
    const counts = {};
    for (const range of ["today", "7d", "30d", "all"]) counts[range] = (await runCliJson(["report", "--range", range, "--format", "json", "--local"], sb.env)).json.summary.requests;
    assert.deepEqual(counts, { today: 4, "7d": 9, "30d": 9, all: 11 });
  });

  test("Hub report carries cost; local report marks cost n/a", async () => {
    const hub = (await runCliJson(["report", "--range", "all", "--format", "json"], sb.env)).json;
    assert.ok(hub.summary.cost_usd > 0);
    const md = (await runCli(["report", "--range", "all", "--format", "md", "--local"], sb.env)).stdout;
    assert.match(md, /no pricing: cost n\/a/);
    assert.match(md, /\| n\/a \|/);
  });

  test("markdown: title, summary table and one section per dimension", async () => {
    const r = await runCli(["report", "--range", "7d", "--format", "md"], sb.env);
    assert.equal(r.code, 0);
    assert.match(r.stdout, /^# UsageHub usage report — 7d/m);
    for (const d of ["provider", "model", "project", "day"]) assert.match(r.stdout, new RegExp(`^## By ${d}$`, "m"));
  });

  test("csv: header + total row + per-dimension rows with consistent columns", async () => {
    const r = await runCli(["report", "--range", "all", "--format", "csv"], sb.env);
    const lines = r.stdout.trim().split("\n");
    assert.equal(lines[0], "dimension,key,requests,input_tokens,output_tokens,cache_read_tokens,cache_write_tokens,thinking_tokens,total_tokens,cost_usd,cache_hit_rate_pct");
    assert.match(lines[1], /^total,total,11,/);
    assert.ok(lines.every((l) => l.split(",").length === 11));
    assert.ok(lines.some((l) => l.startsWith("provider,openai,2,")));
  });

  test("--output writes the report atomically with 0600", async () => {
    const out = path.join(sb.root, "rep.md");
    const r = await runCli(["report", "--range", "all", "--format", "md", "--output", out], sb.env);
    assert.equal(r.code, 0);
    assert.match(r.stderr, /REPORT_WRITTEN: .*rep\.md \(md, hub/);
    assert.equal(r.stdout, "");
    assert.equal((fs.statSync(out).mode & 0o777).toString(8), "600");
    assert.match(fs.readFileSync(out, "utf8"), /^# UsageHub usage report/);
  });

  test("--cny renders yuan in markdown", async () => {
    const r = await runCli(["report", "--range", "all", "--format", "md", "--cny"], sb.env);
    assert.match(r.stdout, /¥\d/);
  });

  test("teardown", async () => {
    await real.close();
  });

  test("--local works with no config, no Hub and no token at all", async () => {
    const s2 = makeSandbox({ writeConfig: false });
    writeLines(s2.file(), [lineAt("nocfg", 0, Date.now())]);
    const r = await runCliJson(["report", "--range", "today", "--format", "json", "--local"], s2.env);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.json.summary.requests, 1);
    assert.ok(!r.stdout.includes(TOKEN));
  });

  test("online report with the Hub down exits 1 with ERROR", async () => {
    const s2 = makeSandbox({ hubUrl: await deadUrl() });
    const r = await runCli(["report", "--range", "today"], s2.env);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /^ERROR: .*ECONNREFUSED/);
  });

  for (const [args, re] of [
    [["--format", "xml"], /--format must be md, csv or json/],
    [["--range", "1y"], /--range must be one of/],
  ]) {
    test(`invalid option ${args.join(" ")} exits 1`, async () => {
      const r = await runCli(["report", ...args, "--local"], makeSandbox().env);
      assert.equal(r.code, 1);
      assert.match(r.stderr, re);
    });
  }

  test("empty window renders the empty state in every format", async () => {
    const s2 = makeSandbox({ writeConfig: false });
    const md = await runCli(["report", "--range", "today", "--format", "md", "--local"], s2.env);
    assert.match(md.stdout, /_\(no usage in this window\)_/);
    const csv = await runCli(["report", "--range", "today", "--format", "csv", "--local"], s2.env);
    assert.equal(csv.stdout.trim().split("\n").length, 2);
  });

  test("renderReport csv guards against spreadsheet formula injection and quotes commas", () => {
    const model = { range: "all", source: "hub", from: "x", to: "y", generatedAt: 0, summary: { requests: 1 }, breakdowns: { project: [{ key: "=HYPERLINK(\"http://evil\")", requests: 1 }, { key: "a,b", requests: 2 }, { key: "-12.5", requests: 3 }] } };
    const csv = renderReport(model, "csv");
    assert.match(csv, /project,"'=HYPERLINK\(""http:\/\/evil""\)",1/);
    assert.match(csv, /project,"a,b",2/);
    assert.match(csv, /project,-12\.5,3/, "plain negative numbers are not mangled");
  });

  test("renderReport markdown escapes pipes and newlines in labels", () => {
    const model = { range: "all", source: "hub", from: "x", to: "y", generatedAt: 0, summary: { requests: 1, total_tokens: 1, input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0, cache_hit_rate_pct: 0, cost_usd: 0 }, breakdowns: { project: [{ key: "a|b\nc", label: "a|b\nc", requests: 1, total_tokens: 1, cache_hit_rate_pct: 0, cost_usd: 0 }] } };
    assert.match(renderReport(model, "md"), /\| a\\\|b c \| 1 \|/);
  });

  test("aggregateEvents excludes <synthetic>, sums cache writes and computes cache hit rate", () => {
    const now2 = Date.now();
    const evs = [
      { ts: now2, provider: "claude", raw_model: "claude-opus-5-5", input_tokens: 100, cache_read_tokens: 300, cache_create_5m_tokens: 50, cache_create_1h_tokens: 50, output_tokens: 10 },
      { ts: now2, provider: "claude", raw_model: "<synthetic>", input_tokens: 999 },
    ];
    const m = aggregateEvents(evs, { range: "today", now: now2 });
    assert.equal(m.summary.requests, 1);
    assert.equal(m.summary.cache_write_tokens, 100);
    assert.equal(m.summary.total_tokens, 510);
    assert.equal(m.summary.cache_hit_rate_pct, 60);
  });

  test("rangeBounds uses Beijing (UTC+8) day boundaries like the Hub", () => {
    const t = Date.parse("2026-12-15T17:30:00Z"); // 01:30 on Dec 16 in UTC+8
    assert.equal(cstDay(t), "2026-12-16");
    assert.equal(rangeBounds("today", t).fromTs, Date.parse("2026-12-15T16:00:00Z"));
    assert.equal(rangeBounds("7d", t).fromTs, Date.parse("2026-12-09T16:00:00Z"));
    assert.equal(rangeBounds("month", t).fromTs, Date.parse("2026-11-30T16:00:00Z"));
    assert.equal(rangeBounds("all", t).fromTs, 0);
  });
});

// ---------------------------------------------------------------------------
// F. cusage diff
// ---------------------------------------------------------------------------

describe("F. cusage diff", () => {
  for (const [cur, prev, want] of [
    [0, 0, 0],
    [5, 0, null],
    [0, 5, -100],
    [15, 10, 50],
    [5, 10, -50],
    [10, 10, 0],
    [1, 3, -66.7],
    [-2, -4, 50],
    ["x", 0, 0],
  ]) {
    test(`pctChange(${cur}, ${prev}) = ${want}`, () => assert.equal(pctChange(cur, prev), want));
  }

  test("diffWindows: contiguous, equal-length, non-overlapping UTC+8 windows", () => {
    const t = Date.parse("2026-12-15T06:00:00Z");
    assert.deepEqual(diffWindows("today", t), { current: { from: "2026-12-15", to: "2026-12-15" }, previous: { from: "2026-12-14", to: "2026-12-14" } });
    assert.deepEqual(diffWindows("7d", t), { current: { from: "2026-12-09", to: "2026-12-15" }, previous: { from: "2026-12-02", to: "2026-12-08" } });
    assert.deepEqual(diffWindows("30d", t), { current: { from: "2026-11-16", to: "2026-12-15" }, previous: { from: "2026-10-17", to: "2026-11-15" } });
    assert.throws(() => diffWindows("month", t), /today, 7d or 30d/);
  });

  const period = (summary, provider = [], model = []) => ({ summary, breakdowns: { provider, model } });
  const row = (key, cost, tokens, requests = 1) => ({ key, label: key, cost_usd: cost, total_tokens: tokens, requests });

  test("diffPeriods: new / gone / both statuses, signed deltas and sort by |Δcost|", () => {
    const d = diffPeriods(
      period({ cost_usd: 10, total_tokens: 100, requests: 5, cache_hit_rate_pct: 60 }, [row("claude", 8, 80), row("gemini", 2, 20)]),
      period({ cost_usd: 20, total_tokens: 300, requests: 10, cache_hit_rate_pct: 70.5 }, [row("claude", 5, 50), row("openai", 15, 250)]),
    );
    const s = Object.fromEntries(d.summary.map((m) => [m.metric, m]));
    assert.deepEqual([s.cost_usd.delta, s.cost_usd.pct], [-10, -50]);
    assert.deepEqual([s.total_tokens.delta, s.total_tokens.pct], [-200, -66.7]);
    assert.deepEqual([s.cache_hit_rate_pct.delta, s.cache_hit_rate_pct.pct], [-10.5, null]);
    assert.deepEqual(d.providers.map((p) => [p.key, p.status]), [["openai", "gone"], ["claude", "both"], ["gemini", "new"]]);
    assert.equal(d.providers[2].cost_usd.pct, null);
    assert.equal(d.providers[0].cost_usd.pct, -100);
  });

  test("diffPeriods: both periods empty -> zero deltas, no NaN/Infinity anywhere", () => {
    const d = diffPeriods(period({}), period({}));
    const txt = JSON.stringify(d);
    assert.ok(!/NaN|Infinity/.test(txt));
    assert.ok(d.summary.every((m) => m.delta === 0));
  });

  test("diffPeriods: top models limited and ordered by current cost", () => {
    const models = Array.from({ length: 15 }, (_, i) => row(`m${i}`, i, i * 10));
    const d = diffPeriods(period({}, [], models), period({}, [], []), { topModels: 10 });
    assert.equal(d.models.length, 10);
    assert.equal(d.models[0].key, "m14");
  });

  let real;
  let sb;
  test("setup: 3 requests in the current 7d window, 6 in the previous one", async () => {
    real = await startRealHub();
    sb = makeSandbox({ hubUrl: real.url });
    const now = Date.now();
    writeLines(sb.file(), [
      ...Array.from({ length: 3 }, (_, i) => lineAt("cur", i, now - 60_000 * (i + 1))),
      ...Array.from({ length: 6 }, (_, i) => lineAt("prev", i, now - 9 * DAY, { model: "claude-sonnet-5-5" })),
    ]);
    assert.equal((await runCli(["sync", "--no-quotas"], sb.env)).code, 0);
  });

  test("diff --range 7d --json: negative growth, model gone/new, windows reported", async () => {
    const r = await runCliJson(["diff", "--range", "7d", "--json"], sb.env);
    assert.equal(r.code, 0, r.stderr);
    const req = r.json.summary.find((m) => m.metric === "requests");
    assert.deepEqual([req.current, req.previous, req.delta, req.pct], [3, 6, -3, -50]);
    const models = Object.fromEntries(r.json.models.map((m) => [m.key, m.status]));
    assert.equal(models["claude-opus-5-5"], "new");
    assert.ok(r.json.windows.current.to > r.json.windows.previous.to);
  });

  test("diff --range today: previous day empty -> 'new' with no division by zero", async () => {
    const r = await runCli(["diff", "--range", "today"], sb.env);
    assert.equal(r.code, 0);
    assert.match(r.stdout, /^requests\s+3\s+0\s+\+3\s+new$/m);
    assert.match(r.stdout, /claude-opus-5-5 \(new\)/);
    assert.ok(!/NaN|Infinity/.test(r.stdout));
  });

  test("diff text shows negative deltas with a minus sign", async () => {
    const r = await runCli(["diff", "--range", "7d"], sb.env);
    assert.match(r.stdout, /^requests\s+3\s+6\s+-3\s+-50%$/m);
    assert.match(r.stdout, /claude-sonnet-5-5 \(gone\)/);
  });

  test("diff --cny", async () => {
    const r = await runCli(["diff", "--range", "7d", "--cny"], sb.env);
    assert.match(r.stdout, /^cost_usd\s+¥/m);
  });

  test("teardown", async () => {
    await real.close();
  });

  test("diff with an invalid range or no config exits 1", async () => {
    const r1 = await runCli(["diff", "--range", "month"], makeSandbox().env);
    assert.equal(r1.code, 1);
    assert.match(r1.stderr, /today, 7d or 30d/);
    const r2 = await runCli(["diff"], makeSandbox({ writeConfig: false }).env);
    assert.equal(r2.code, 1);
    assert.match(r2.stderr, /Not configured/);
  });
});

// ---------------------------------------------------------------------------
// G. export-bundle / verify-bundle
// ---------------------------------------------------------------------------

describe("G. export-bundle / verify-bundle", () => {
  const sha = (s) => crypto.createHash("sha256").update(s).digest("hex");
  const evs = (n = 5) => Array.from({ length: n }, (_, i) => ({ ...spoolEvent(i), cost_usd: 0.01 * (i + 1) }));
  /** Re-seal a doc like a sophisticated attacker: recompute file hashes, counts and the manifest hash. */
  function reseal(doc, { summary = false } = {}) {
    const lines = doc.files["events.jsonl"].split("\n").filter(Boolean);
    if (summary) {
      const rebuilt = buildBundle([], {}).files["summary.json"];
      const events = lines.map((l) => JSON.parse(l));
      const fresh = JSON.parse(rebuilt);
      fresh.events = fresh.requests = events.length;
      fresh.byProvider = {};
      fresh.cost_usd = null;
      for (const k of ["input_tokens", "output_tokens", "cache_read_tokens", "cache_create_5m_tokens", "cache_create_1h_tokens", "thinking_tokens", "total_tokens"]) fresh[k] = events.reduce((a, e) => a + (Number(e[k]) || 0), 0);
      for (const e of events) {
        const p = (fresh.byProvider[e.provider || "other"] ||= { requests: 0, total_tokens: 0, cost_usd: null });
        p.requests += 1;
        p.total_tokens += Number(e.total_tokens) || 0;
        if (e.cost_usd != null) {
          p.cost_usd = Math.round(((p.cost_usd || 0) + e.cost_usd) * 1e7) / 1e7;
          fresh.cost_usd = Math.round(((fresh.cost_usd || 0) + e.cost_usd) * 1e7) / 1e7;
        }
      }
      doc.files["summary.json"] = JSON.stringify(fresh, null, 2) + "\n";
    }
    for (const f of doc.manifest.files) {
      if (typeof doc.files[f.name] !== "string") continue;
      f.sha256 = sha(doc.files[f.name]);
      f.bytes = Buffer.byteLength(doc.files[f.name]);
      if (f.name === "events.jsonl") f.records = lines.length;
    }
    doc.header.eventCount = lines.length;
    doc.manifestSha256 = sha(stableStringify({ format: doc.format, version: doc.version, header: doc.header, manifest: doc.manifest }));
    return doc;
  }
  const mutateEvents = (doc, fn) => {
    const lines = doc.files["events.jsonl"].split("\n").filter(Boolean).map((l) => JSON.parse(l));
    const out = fn(lines) || lines;
    doc.files["events.jsonl"] = out.map((e) => (typeof e === "string" ? e : JSON.stringify(e))).join("\n") + "\n";
    return doc;
  };
  const fresh = () => JSON.parse(JSON.stringify(buildBundle(evs(), { source: "hub", range: "all", device: "t" })));
  const firstCode = (doc) => verifyBundleDoc(doc).errors[0]?.code;

  test("a freshly built bundle verifies, with stats", () => {
    const r = verifyBundleDoc(fresh());
    assert.equal(r.ok, true, JSON.stringify(r.errors));
    assert.deepEqual([r.stats.events, r.stats.cost_usd, r.stats.providers], [5, 0.15, 1]);
  });

  test("an empty bundle (0 events) verifies", () => {
    assert.equal(verifyBundleDoc(buildBundle([])).ok, true);
  });

  test("buildBundle dedups by event_key and whitelists fields (free text dropped)", () => {
    const b = buildBundle([{ ...spoolEvent(1), content: "secret prompt", message: { text: "x" } }, { ...spoolEvent(1), output_tokens: 99 }, { foo: 1 }]);
    const lines = b.files["events.jsonl"].trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(lines.length, 1);
    assert.equal(lines[0].output_tokens, 99);
    assert.ok(!("content" in lines[0]) && !("message" in lines[0]));
  });

  test("sanitizeBundleEvent recomputes total_tokens and clamps negatives / control chars", () => {
    const e = sanitizeBundleEvent({ event_key: "k", ts: 5, input_tokens: -3, output_tokens: 2, cache_read_tokens: 4, total_tokens: 999, project: "a\nb" });
    assert.deepEqual([e.input_tokens, e.total_tokens, e.project], [0, 6, "a b"]);
  });

  test("stableStringify is key-order independent", () => {
    assert.equal(stableStringify({ b: 1, a: { d: [1, { z: 1, y: 2 }], c: null } }), stableStringify({ a: { c: null, d: [1, { y: 2, z: 1 }] }, b: 1 }));
  });

  test("encode/decode round-trip; decode rejects garbage", () => {
    const b = fresh();
    assert.deepEqual(decodeBundle(encodeBundle(b)), b);
    assert.equal(decodeBundle(Buffer.from("garbage")), null);
    assert.equal(decodeBundle(Buffer.from([0x1f, 0x8b, 1, 2, 3])), null);
  });

  const tamper = [
    ["E_FORMAT", "not a bundle object", () => ({ hello: "world" })],
    ["E_FORMAT", "wrong format tag", () => ({ ...fresh(), format: "zip" })],
    ["E_VERSION", "future version", () => ({ ...fresh(), version: 2 })],
    ["E_MANIFEST", "header edited without re-hashing", () => Object.assign(fresh(), {}).header && ((d) => ((d.header.range = "7d"), d))(fresh())],
    ["E_MANIFEST", "manifest sha256 edited", () => ((d) => ((d.manifest.files[0].sha256 = "0".repeat(64)), d))(fresh())],
    ["E_MISSING_FILE", "summary.json removed", () => ((d) => (delete d.files["summary.json"], d))(fresh())],
    ["E_MISSING_FILE", "extra unlisted file smuggled in", () => ((d) => ((d.files["notes.txt"] = "hi"), d))(fresh())],
    ["E_HASH", "one token count changed", () => mutateEvents(fresh(), (l) => void (l[0].output_tokens += 1))],
    ["E_HASH", "summary.json edited", () => ((d) => ((d.files["summary.json"] = d.files["summary.json"].replace('"requests": 5', '"requests": 6')), d))(fresh())],
    ["E_HASH", "size field forged (with manifest re-hashed)", () => ((d) => ((d.manifest.files[0].bytes += 1), (d.manifestSha256 = sha(stableStringify({ format: d.format, version: d.version, header: d.header, manifest: d.manifest }))), d))(fresh())],
    ["E_RECORDS", "line that is not JSON (resealed)", () => reseal(mutateEvents(fresh(), (l) => [...l, "{not json"]))],
    ["E_RECORDS", "record count forged", () => ((d) => { reseal(d); d.manifest.files[0].records = 4; d.manifestSha256 = sha(stableStringify({ format: d.format, version: d.version, header: d.header, manifest: d.manifest })); return d; })(fresh())],
    ["E_SCHEMA", "negative token count (resealed)", () => reseal(mutateEvents(fresh(), (l) => void (l[0].input_tokens = -10)), { summary: true })],
    ["E_SCHEMA", "total_tokens inflated (resealed)", () => reseal(mutateEvents(fresh(), (l) => void (l[1].total_tokens += 1000)), { summary: true })],
    ["E_SCHEMA", "missing event_key (resealed)", () => reseal(mutateEvents(fresh(), (l) => void delete l[2].event_key), { summary: true })],
    ["E_DUP_KEY", "duplicated event (resealed, sums consistent)", () => reseal(mutateEvents(fresh(), (l) => [...l, l[0]]), { summary: true })],
    ["E_SUM", "summary cost forged (resealed)", () => reseal(((d) => ((d.files["summary.json"] = d.files["summary.json"].replace('"cost_usd": 0.15', '"cost_usd": 1.5')), d))(fresh()))],
    ["E_SUM", "events added without fixing summary (resealed)", () => reseal(mutateEvents(fresh(), (l) => [...l, { ...l[0], event_key: "evk_new" }]))],
    ["E_SECRET", "token smuggled into a project name (resealed)", () => reseal(mutateEvents(fresh(), (l) => void (l[0].project = "sk-ant-" + "oat01-ABCDEFGHIJKLMNOP")), { summary: true })],
    ["E_SECRET", "JWT in device_name (resealed)", () => reseal(mutateEvents(fresh(), (l) => void (l[0].device_name = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijklmnop")), { summary: true })],
    ["E_CONTENT", "prompt text field (resealed)", () => reseal(mutateEvents(fresh(), (l) => void (l[0].content = "please refactor my code")), { summary: true })],
    ["E_CONTENT", "oversized free-text value (resealed)", () => reseal(mutateEvents(fresh(), (l) => void (l[0].project = "x".repeat(500))), { summary: true })],
  ];
  for (const [code, what, make] of tamper) {
    test(`tamper: ${what} -> ${code} (exit ${BUNDLE_ERRORS[code]})`, () => {
      const r = verifyBundleDoc(make());
      assert.equal(r.ok, false);
      assert.equal(r.errors[0].code, code, JSON.stringify(r.errors));
      assert.equal(r.errors[0].exitCode, BUNDLE_ERRORS[code]);
    });
  }

  test("error codes are unique and stable", () => {
    const vals = Object.values(BUNDLE_ERRORS);
    assert.equal(new Set(vals).size, vals.length);
    assert.equal(firstCode(fresh()), undefined);
  });

  test("secret error messages never echo the secret", () => {
    const r = verifyBundleDoc(reseal(mutateEvents(fresh(), (l) => void (l[0].project = "sk-ant-" + "oat01-ABCDEFGHIJKLMNOPQRS")), { summary: true }));
    assert.ok(!JSON.stringify(r.errors).includes("ABCDEFGHIJKLMNOPQRS"));
  });

  let real;
  let sb;
  test("setup: real Hub with synced local usage", async () => {
    real = await startRealHub();
    sb = makeSandbox({ hubUrl: real.url });
    writeLines(sb.file(), [...Array.from({ length: 5 }, (_, i) => lineAt("bd", i, Date.now() - 1000 * i)), lineAt("old", 0, Date.now() - 40 * DAY)]);
    assert.equal((await runCli(["sync", "--no-quotas"], sb.env)).code, 0);
  });

  test("CLI local export -> 0600 gzip file -> verify-bundle exit 0", async () => {
    const f = path.join(sb.root, "local.cuhb");
    const e = await runCliJson(["export-bundle", "--output", f, "--json"], sb.env);
    assert.equal(e.code, 0, e.stderr);
    assert.equal(e.json.events, 6);
    assert.equal((fs.statSync(f).mode & 0o777).toString(8), "600");
    const buf = fs.readFileSync(f);
    assert.deepEqual([buf[0], buf[1]], [0x1f, 0x8b]);
    assert.equal(crypto.createHash("sha256").update(buf).digest("hex"), e.json.sha256);
    const v = await runCli(["verify-bundle", f], sb.env);
    assert.equal(v.code, 0, v.stderr);
    assert.match(v.stdout, /BUNDLE_OK: .*6 event\(s\).*source=local, range=all/);
  });

  test("CLI hub export carries cost and verifies the cost sum", async () => {
    const f = path.join(sb.root, "hub.cuhb");
    assert.equal((await runCli(["export-bundle", "--output", f, "--source", "hub"], sb.env)).code, 0);
    const v = await runCliJson(["verify-bundle", f, "--json"], sb.env);
    assert.equal(v.code, 0);
    assert.ok(v.json.stats.cost_usd > 0);
    assert.equal(v.json.header.source, "hub");
  });

  test("--range filters the export (30d excludes the 40-day-old event)", async () => {
    const f = path.join(sb.root, "r30.cuhb");
    const e = await runCliJson(["export-bundle", "--output", f, "--range", "30d", "--json"], sb.env);
    assert.equal(e.json.events, 5);
  });

  test("--include-spool merges (and dedups) spooled events", async () => {
    writeSpoolFile(sb.spoolPath, [spoolEvent(1), spoolEvent(1), spoolEvent(2)]);
    const f = path.join(sb.root, "sp.cuhb");
    const e = await runCliJson(["export-bundle", "--output", f, "--include-spool", "--json"], sb.env);
    assert.equal(e.json.events, 8);
    fs.unlinkSync(sb.spoolPath);
  });

  test("CLI verify-bundle on a tampered file exits with the precise code (14 = E_HASH)", async () => {
    const src = path.join(sb.root, "local.cuhb");
    const doc = decodeBundle(fs.readFileSync(src));
    doc.files["events.jsonl"] = doc.files["events.jsonl"].replace(/"output_tokens":50/, '"output_tokens":51');
    const f = path.join(sb.root, "t.cuhb");
    fs.writeFileSync(f, encodeBundle(doc));
    const v = await runCli(["verify-bundle", f], sb.env);
    assert.equal(v.code, 14);
    assert.match(v.stderr, /BUNDLE_INVALID E_HASH: events\.jsonl: sha256 mismatch/);
  });

  test("CLI verify-bundle --json lists every error with codes", async () => {
    const doc = reseal(mutateEvents(fresh(), (l) => [...l, l[0], { ...l[1], content: "hi" }]));
    const f = path.join(sb.root, "multi.cuhb");
    fs.writeFileSync(f, encodeBundle(doc));
    const v = await runCliJson(["verify-bundle", f, "--json"], sb.env);
    const codes = new Set(v.json.errors.map((e) => e.code));
    assert.ok(codes.has("E_DUP_KEY") && codes.has("E_CONTENT") && codes.has("E_SUM"), [...codes].join(","));
    assert.equal(v.code, v.json.exitCode);
  });

  test("CLI verify-bundle: unreadable path exits 2 (E_READ), plain-text junk exits 10 (E_FORMAT)", async () => {
    assert.equal((await runCli(["verify-bundle", path.join(sb.root, "nope.cuhb")], sb.env)).code, 2);
    const junk = path.join(sb.root, "junk.cuhb");
    fs.writeFileSync(junk, "hello");
    assert.equal((await runCli(["verify-bundle", junk], sb.env)).code, 10);
  });

  test("uncompressed (plain JSON) bundles are also accepted by verify-bundle", async () => {
    const f = path.join(sb.root, "plain.cuhb");
    fs.writeFileSync(f, JSON.stringify(fresh()));
    assert.equal((await runCli(["verify-bundle", f], sb.env)).code, 0);
  });

  test("export refuses to write a bundle that would not verify (credential-like project name)", async () => {
    const s2 = makeSandbox({ writeConfig: false });
    writeLines(s2.file(), [lineAt("sec", 0, Date.now(), { cwd: "/home/coder/" + "ghp_" + "ABCDEFGHIJKLMNOPQRSTUVWXYZ012345" })]);
    const f = path.join(s2.root, "x.cuhb");
    const r = await runCli(["export-bundle", "--output", f], s2.env);
    if (r.code === 0) {
      // The project normalizer already stripped it: the bundle must then verify clean.
      assert.equal((await runCli(["verify-bundle", f], s2.env)).code, 0);
    } else {
      assert.equal(r.code, 19);
      assert.match(r.stderr, /BUNDLE_ABORTED: E_SECRET/);
      assert.equal(fs.existsSync(f), false);
    }
  });

  test("export-bundle usage errors exit 1", async () => {
    assert.equal((await runCli(["export-bundle"], sb.env)).code, 1);
    assert.equal((await runCli(["export-bundle", "--output", "/tmp/x", "--source", "cloud"], sb.env)).code, 1);
    assert.equal((await runCli(["verify-bundle"], sb.env)).code, 1);
  });

  test("teardown", async () => {
    await real.close();
    await sleep(10);
  });
});
