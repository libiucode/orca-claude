#!/usr/bin/env node
// Mixed-traffic load test for the UsageHub HTTP server.
//
//   node scripts/load-test-server.mjs [--requests 10000] [--concurrency 50] [--sample-every 2000]
//                                     [--profile mixed|coldhot] [--json out.json]
//
// Profiles:
//   mixed    (default) the round-2 mix: ~25% writes, so most reads hit a freshly bumped data version.
//   coldhot  read-heavy dashboard traffic in alternating phases of PHASE requests: "cold" phases
//            carry ~6% writes (every write bumps the data version, so reads recompute and coalesce),
//            "hot" phases are write-free (reads are cache hits, polling clients revalidating with
//            If-None-Match get 304). Latency is reported per phase as well as overall.
//
// The hub runs in a forked child (`--expose-gc`, throwaway /tmp DB, mock refresh bridge with
// 40 ms latency) so its RSS/heap is measured without the load generator's own allocations.
// The child trusts the loopback proxy; each synthetic client gets its own X-Forwarded-For
// address so per-IP rate limits behave like a real multi-client fleet.
// Exit code 1 if any response is unexpected (5xx, or a status not expected for that kind).

import { fork } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SELF = fileURLToPath(import.meta.url);
const TOKEN = "loadtest-token-0123456789abcdef";

// ---------------------------------------------------------------- child: hub server
async function runChild() {
  const { createUsageHubServer } = await import("../src/server.mjs");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cuh-load-"));
  const bridge = http.createServer((req, res) => {
    req.resume();
    setTimeout(() => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end('{"ok":true,"accounts":5}');
    }, 40);
  });
  await new Promise((r) => bridge.listen(0, "127.0.0.1", r));
  const hub = createUsageHubServer({
    dbPath: path.join(tmp, "hub.db"),
    ingestToken: TOKEN,
    scanIntervalMs: 0,
    trustProxy: "loopback",
    refreshEnv: { FLEET_QUOTA_REFRESH_URL: `http://127.0.0.1:${bridge.address().port}/refresh` },
    quotaRefreshMinIntervalMs: 15000,
  });
  await new Promise((r) => hub.server.listen(0, "127.0.0.1", r));
  const mem = () => {
    global.gc?.();
    const m = process.memoryUsage();
    return { rss: m.rss, heapUsed: m.heapUsed, heapTotal: m.heapTotal, external: m.external, stats: hub.stats() };
  };
  process.on("message", async (msg) => {
    if (msg?.cmd === "mem") process.send({ id: msg.id, mem: mem() });
    if (msg?.cmd === "stop") {
      await hub.close(2000);
      bridge.closeAllConnections();
      bridge.close();
      fs.rmSync(tmp, { recursive: true, force: true });
      process.send({ id: msg.id, stopped: true });
      process.exit(0);
    }
  });
  process.send({ ready: true, port: hub.server.address().port, mem: mem() });
}

// ---------------------------------------------------------------- parent: load generator
function pct(sorted, p) {
  if (!sorted.length) return 0;
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
}

function summarize(lat) {
  const s = [...lat].sort((a, b) => a - b);
  const avg = s.reduce((a, b) => a + b, 0) / (s.length || 1);
  return { n: s.length, p50: pct(s, 50), p90: pct(s, 90), p95: pct(s, 95), p99: pct(s, 99), max: s[s.length - 1] || 0, avg };
}

const PROFILES = {
  mixed: [
    // [kind, weight, expected statuses]
    ["ingest", 20, [200]],
    ["dashboard", 12, [200]],
    ["providers", 8, [200]],
    ["quotas", 8, [200]],
    ["summary", 6, [200]],
    ["breakdown", 6, [200]],
    ["export_json", 5, [200]],
    ["export_csv", 5, [200]],
    ["refresh", 5, [200]],
    ["quota_ingest", 5, [200]],
    ["bad_auth", 10, [401]],
    ["health", 5, [200]],
    ["not_found", 5, [404]],
  ],
  coldhot: [
    ["ingest", 4, [200]],
    ["quota_ingest", 1, [200]],
    ["refresh", 1, [200]],
    ["dashboard", 18, [200]],
    ["dashboard_cond", 16, [200, 304]],
    ["providers", 8, [200]],
    ["quotas", 8, [200]],
    ["summary", 6, [200]],
    ["breakdown", 8, [200]],
    ["export_json", 3, [200]],
    ["export_csv", 3, [200]],
    ["bad_auth", 5, [401]],
    ["health", 10, [200]],
    ["not_found", 3, [404]],
  ],
};
const WRITE_KINDS = new Set(["ingest", "quota_ingest", "refresh"]);
const PHASE = 2500;
let KINDS = PROFILES.mixed;
let phased = false;
const phaseOf = (i) => (phased && Math.floor(i / PHASE) % 2 === 1 ? "hot" : "cold");
// Last ETag seen per dashboard path, replayed by `dashboard_cond` like a polling browser tab.
const lastEtag = new Map();

function pickKinds(n) {
  const total = KINDS.reduce((a, k) => a + k[1], 0);
  const out = [];
  for (let i = 0; i < n; i++) {
    let r = (i * 7919) % total; // deterministic, evenly spread mix
    for (const k of KINDS) {
      if (r < k[1]) {
        out.push(phaseOf(i) === "hot" && WRITE_KINDS.has(k[0]) ? "dashboard_cond" : k[0]);
        break;
      }
      r -= k[1];
    }
  }
  return out;
}

function buildRequest(kind, i) {
  const client = `10.0.${(i % 1024) >> 8}.${i % 256}`; // 1024 distinct synthetic clients
  const auth = { Authorization: `Bearer ${TOKEN}`, "X-Forwarded-For": client };
  const j = { ...auth, "Content-Type": "application/json" };
  switch (kind) {
    case "ingest": {
      const events = Array.from({ length: 5 }, (_, k) => ({
        ts: Date.now() - k * 1000,
        input_tokens: 100 + k,
        output_tokens: 10,
        raw_model: ["claude-opus-5-5", "gpt-6.3-astra", "gemini-4-neon-xhigh"][(i + k) % 3],
        account_id: `acct-${i % 17}@example.com`,
        project: `proj-${i % 9}`,
        request_id: `load-${i}-${k}`,
      }));
      return { method: "POST", path: "/api/v1/ingest", headers: j, body: JSON.stringify({ device: { device_id: `dev-${i % 11}` }, events }) };
    }
    case "dashboard":
      return { method: "GET", path: `/api/v1/dashboard?range=${["today", "7d", "30d", "all"][i % 4]}`, headers: auth };
    case "dashboard_cond": {
      const p = `/api/v1/dashboard?range=${["today", "7d", "30d", "all"][i % 4]}`;
      const et = lastEtag.get(p);
      return { method: "GET", path: p, headers: et ? { ...auth, "If-None-Match": et } : auth };
    }
    case "providers":
      return { method: "GET", path: "/api/v1/providers?range=30d", headers: auth };
    case "quotas":
      return { method: "GET", path: "/api/v1/quotas", headers: auth };
    case "summary":
      return { method: "GET", path: "/api/v1/summary?range=7d", headers: auth };
    case "breakdown":
      return { method: "GET", path: `/api/v1/breakdown?by=${["account", "model", "project", "device", "provider"][i % 5]}&range=all`, headers: auth };
    case "export_json":
      return { method: "GET", path: "/api/v1/export.json?range=all&limit=500", headers: auth };
    case "export_csv":
      return { method: "GET", path: "/api/v1/export.csv?range=all&limit=500", headers: auth };
    case "refresh":
      return { method: "POST", path: `/api/v1/quotas/refresh${i % 25 === 0 ? "?force=1" : ""}`, headers: j, body: "{}" };
    case "quota_ingest":
      return {
        method: "POST",
        path: "/api/v1/quotas/ingest",
        headers: j,
        body: JSON.stringify({ device: { device_id: `mac-${i % 5}` }, quotas: [{ provider: "codex", account_id: `q${i % 23}@example.com`, five_hour_pct: i % 100 }] }),
      };
    case "bad_auth":
      return { method: "GET", path: "/api/v1/summary", headers: { Authorization: `Bearer wrong-${i}-xxxxxxxxxxxx`, "X-Forwarded-For": client } };
    case "health":
      return { method: "GET", path: "/healthz", headers: {} };
    default:
      return { method: "GET", path: `/no/such/route/${i}`, headers: auth };
  }
}

function send(agent, port, req) {
  return new Promise((resolve) => {
    const t0 = process.hrtime.bigint();
    const r = http.request({ host: "127.0.0.1", port, method: req.method, path: req.path, headers: req.headers, agent }, (res) => {
      let bytes = 0;
      res.on("data", (c) => (bytes += c.length));
      res.on("end", () => {
        if (res.headers.etag && req.path.startsWith("/api/v1/dashboard")) lastEtag.set(req.path, res.headers.etag);
        resolve({ status: res.statusCode, ms: Number(process.hrtime.bigint() - t0) / 1e6, bytes, cache: res.statusCode === 304 ? "304" : res.headers["x-cache"] });
      });
    });
    r.on("error", (err) => resolve({ status: 0, ms: Number(process.hrtime.bigint() - t0) / 1e6, error: err.code || "error" }));
    r.end(req.body);
  });
}

export async function runLoadTest({ requests = 10000, concurrency = 50, sampleEvery = 2000, profile = "mixed", log = console.log } = {}) {
  if (!PROFILES[profile]) throw new Error(`unknown profile ${profile}`);
  KINDS = PROFILES[profile];
  phased = profile === "coldhot";
  lastEtag.clear();
  const child = fork(SELF, ["--child"], { execArgv: ["--expose-gc", "--no-warnings"], stdio: ["ignore", "ignore", "inherit", "ipc"] });
  let seq = 0;
  const pending = new Map();
  let readyResolve;
  const ready = new Promise((r) => (readyResolve = r));
  child.on("message", (m) => {
    if (m.ready) readyResolve(m);
    else if (pending.has(m.id)) {
      pending.get(m.id)(m);
      pending.delete(m.id);
    }
  });
  const ask = (cmd) => new Promise((r) => pending.set(++seq, r) && child.send({ cmd, id: seq }));
  const { port, mem: mem0 } = await ready;

  const kinds = pickKinds(requests);
  const agent = new http.Agent({ keepAlive: true, maxSockets: concurrency });
  const byKind = new Map();
  const all = [];
  const statuses = {};
  const cacheOutcomes = {};
  const byPhase = new Map();
  const unexpected = [];
  const curve = [{ done: 0, rss: mem0.rss, heapUsed: mem0.heapUsed, heapTotal: mem0.heapTotal }];
  let next = 0;
  let done = 0;
  let sampling = Promise.resolve();
  const t0 = performance.now();

  async function worker() {
    while (next < kinds.length) {
      const i = next++;
      const kind = kinds[i];
      const r = await send(agent, port, buildRequest(kind, i));
      all.push(r.ms);
      if (phased) {
        const key = `${phaseOf(i)}${kind === "health" ? ":health" : ""}`;
        if (!byPhase.has(key)) byPhase.set(key, { lat: [], cache: {} });
        const ph = byPhase.get(key);
        ph.lat.push(r.ms);
        if (r.cache) ph.cache[r.cache] = (ph.cache[r.cache] || 0) + 1;
      }
      if (!byKind.has(kind)) byKind.set(kind, []);
      byKind.get(kind).push(r.ms);
      statuses[r.status] = (statuses[r.status] || 0) + 1;
      if (r.cache) cacheOutcomes[r.cache] = (cacheOutcomes[r.cache] || 0) + 1;
      const expected = KINDS.find((k) => k[0] === kind)[2];
      if (!expected.includes(r.status)) unexpected.push({ kind, status: r.status, error: r.error });
      done += 1;
      if (done % sampleEvery === 0) {
        const at = done;
        sampling = sampling.then(async () => {
          const { mem } = await ask("mem");
          curve.push({ done: at, rss: mem.rss, heapUsed: mem.heapUsed, heapTotal: mem.heapTotal });
        });
      }
    }
  }
  await Promise.all(Array.from({ length: concurrency }, worker));
  await sampling;
  const elapsed = (performance.now() - t0) / 1000;
  const { mem: memEnd } = await ask("mem");
  agent.destroy();
  await ask("stop");

  const result = {
    requests,
    concurrency,
    profile,
    elapsed_s: Number(elapsed.toFixed(2)),
    rps: Math.round(requests / elapsed),
    statuses,
    cache_outcomes: cacheOutcomes,
    unexpected: unexpected.length,
    unexpected_sample: unexpected.slice(0, 10),
    latency_ms: summarize(all),
    by_phase: Object.fromEntries([...byPhase].map(([k, v]) => [k, { ...summarize(v.lat), cache: v.cache }])),
    by_kind: Object.fromEntries([...byKind].map(([k, v]) => [k, summarize(v)])),
    memory_curve: curve,
    server_stats: memEnd.stats,
  };
  if (log) printReport(result, log);
  return result;
}

const MiB = (b) => (b / 1048576).toFixed(1);
const f = (x) => x.toFixed(1).padStart(7);

function printReport(r, log) {
  log(`\nUsageHub load test [${r.profile}]: ${r.requests} requests, concurrency ${r.concurrency}, ${r.elapsed_s}s, ${r.rps} req/s`);
  log(`statuses ${JSON.stringify(r.statuses)}  unexpected=${r.unexpected}`);
  log(`read cache outcomes ${JSON.stringify(r.cache_outcomes)}`);
  const L = r.latency_ms;
  log(`\nlatency (ms)        n      p50     p90     p95     p99     max`);
  log(`ALL           ${String(L.n).padStart(6)} ${f(L.p50)} ${f(L.p90)} ${f(L.p95)} ${f(L.p99)} ${f(L.max)}`);
  for (const [k, v] of Object.entries(r.by_kind).sort()) log(`${k.padEnd(13)} ${String(v.n).padStart(6)} ${f(v.p50)} ${f(v.p90)} ${f(v.p95)} ${f(v.p99)} ${f(v.max)}`);
  if (Object.keys(r.by_phase).length) {
    log(`\nby phase (${PHASE}-request blocks)`);
    for (const [k, v] of Object.entries(r.by_phase).sort()) log(`${k.padEnd(13)} ${String(v.n).padStart(6)} ${f(v.p50)} ${f(v.p90)} ${f(v.p95)} ${f(v.p99)} ${f(v.max)}  ${JSON.stringify(v.cache)}`);
  }
  log(`\nserver memory (after GC)   done    rss MiB  heapUsed MiB  heapTotal MiB`);
  for (const c of r.memory_curve) log(`                         ${String(c.done).padStart(6)}  ${MiB(c.rss).padStart(8)}  ${MiB(c.heapUsed).padStart(12)}  ${MiB(c.heapTotal).padStart(13)}`);
  log(`\nserver stats ${JSON.stringify(r.server_stats)}`);
}

if (process.argv.includes("--child")) {
  runChild();
} else if (process.argv[1] && path.resolve(process.argv[1]) === SELF) {
  const arg = (name, def) => {
    const i = process.argv.indexOf(name);
    return i > 0 ? process.argv[i + 1] : def;
  };
  const res = await runLoadTest({
    requests: Number(arg("--requests", 10000)),
    concurrency: Number(arg("--concurrency", 50)),
    sampleEvery: Number(arg("--sample-every", 2000)),
    profile: arg("--profile", "mixed"),
  });
  const out = arg("--json", "");
  if (out) fs.writeFileSync(out, JSON.stringify(res, null, 2));
  process.exit(res.unexpected === 0 ? 0 : 1);
}
