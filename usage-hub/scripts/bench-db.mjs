#!/usr/bin/env node
/**
 * Large-dataset benchmark for src/db.mjs (zero dependencies, node:sqlite only).
 *
 *   node scripts/bench-db.mjs                          # 200k events, human-readable tables
 *   node scripts/bench-db.mjs --events 20000 --iters 5 # quick run
 *   node scripts/bench-db.mjs --json /tmp/out.json     # also dump raw numbers
 *   node scripts/bench-db.mjs --module /path/db.mjs    # benchmark another revision of db.mjs
 *   node scripts/bench-db.mjs --explain                # print EXPLAIN QUERY PLAN of every statement
 *
 * Slow cells stop early: after --budget ms (default 2500) a cell ends as soon as it has 5 samples.
 * Everything lives in a fresh mkdtemp() directory which is removed on exit, error, SIGINT and SIGTERM.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { DatabaseSync, StatementSync } from "node:sqlite";
import { pathToFileURL, fileURLToPath } from "node:url";
import { sanitizeIngestedEvent } from "../src/parser.mjs";

const DAY_MS = 86400000;
const HERE = path.dirname(fileURLToPath(import.meta.url));

export const BENCH_PROVIDERS = {
  claude: { client: "claude-code", source: "claude_local", models: ["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5", "claude-fable-5-2"] },
  openai: { client: "codex", source: "codex_local", models: ["gpt-5.5", "gpt-5.4", "gpt-5.3-codex"] },
  gemini: { client: "antigravity", source: "antigravity_local", models: ["gemini-3.5-flash", "gemini-3.1-pro", "gemini-2.5-flash"] },
};

/** Small deterministic PRNG so two runs (and two revisions) see the same dataset. */
export function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Unique synthetic events: 3 providers / 15 accounts / 8 devices / 40 projects / `days` days,
 * in roughly chronological order (which is how a real hub receives them).
 */
export function generateEvents(count, { days = 90, now = Date.now(), seed = 20261215 } = {}) {
  const rnd = mulberry32(seed);
  const pick = (arr) => arr[Math.floor(rnd() * arr.length)];
  const provKeys = Object.keys(BENCH_PROVIDERS);
  const span = days * DAY_MS - DAY_MS; // stay strictly inside the N-day window
  const out = new Array(count);
  for (let i = 0; i < count; i++) {
    const provider = provKeys[rnd() < 0.6 ? 0 : rnd() < 0.6 ? 1 : 2];
    const meta = BENCH_PROVIDERS[provider];
    const dev = Math.floor(rnd() * 8);
    const jitter = Math.floor(rnd() * 600000);
    out[i] = sanitizeIngestedEvent({
      event_key: crypto.createHash("sha256").update(`bench:${seed}:${i}`).digest("hex").slice(0, 40),
      ts: now - span + Math.floor((i / count) * span) - jitter,
      device_id: `dev-${dev}`,
      device_name: `Device ${dev}`,
      source_type: meta.source,
      client: meta.client,
      account_id: `${provider}-user${Math.floor(rnd() * 5)}@example.com`,
      project: `project-${String(Math.floor(rnd() * rnd() * 40)).padStart(2, "0")}`,
      session_id: `sess-${Math.floor(i / 50)}`,
      request_id: `req_${i.toString(36)}`,
      message_id: `msg_${i.toString(36)}`,
      raw_model: pick(meta.models),
      provider,
      input_tokens: Math.floor(rnd() * 4000),
      output_tokens: 1 + Math.floor(rnd() * 3000),
      cache_read_tokens: Math.floor(rnd() * 120000),
      cache_create_5m_tokens: Math.floor(rnd() * 6000),
      cache_create_1h_tokens: rnd() < 0.2 ? Math.floor(rnd() * 9000) : 0,
      thinking_tokens: Math.floor(rnd() * 800),
    });
  }
  return out;
}

export function percentile(samples, p) {
  if (!samples.length) return 0;
  const s = [...samples].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1))];
}

/** Every read path used by the HTTP server, keyed by the name shown in the report. */
export function queryMatrix(store) {
  const bucket = (f) => (f.range === "all" || f.range === "90d" ? "week" : "day");
  const q = {
    summary: (f) => store.getSummary(f),
    providers: (f) => store.getProvidersSummary(f),
    accounts: (f) => store.getBreakdown(f, "account"),
    models: (f) => store.getBreakdown(f, "model"),
    devices: (f) => store.getBreakdown(f, "device"),
    projects: (f) => store.getBreakdown(f, "project"),
    clients: (f) => store.getBreakdown(f, "client"),
    days: (f) => store.getBreakdown(f, "day"),
    timeseries: (f) => store.getTimeseries(f, bucket(f)),
    timeseriesByProvider: (f) => store.getTimeseriesByProvider(f, bucket(f)),
    "export(10k)": (f) => store.exportEvents(f, 10000),
  };
  // Same statements, same order as GET /api/v1/dashboard.
  q["dashboard (total)"] = (f) => [
    q.summary(f), q.timeseries(f), q.timeseriesByProvider(f), q.providers(f), q.clients(f), q.accounts(f),
    q.devices(f), q.projects(f), q.models(f), q.days(f), store.getFilterOptions(), store.getFleetQuotas(), store.getAllQuotas(),
  ];
  return q;
}

function dbBytes(dbPath) {
  let n = 0;
  for (const suffix of ["", "-wal"]) {
    try {
      n += fs.statSync(dbPath + suffix).size;
    } catch {}
  }
  return n;
}

export async function runBench({ events = 200000, batch = 2000, iters = 15, budgetMs = 2500, modulePath = "", days = 90, log = () => {}, explain = false } = {}) {
  const modFile = path.resolve(modulePath || path.join(HERE, "..", "src", "db.mjs"));
  const { openUsageDb } = await import(pathToFileURL(modFile).href);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "usage-hub-bench-"));
  const dbPath = path.join(tmpDir, "bench.db");
  let store = null;
  const cleanup = () => fs.rmSync(tmpDir, { recursive: true, force: true });
  const onSignal = () => process.exit(130); // runs the "exit" hook below
  process.once("exit", cleanup);
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  // Everything measured is synchronous; yield between steps so signals are actually delivered.
  const breathe = () => new Promise((resolve) => setImmediate(resolve));
  const sample = (fn) => {
    const samples = [];
    const start = performance.now();
    while (samples.length < iters && (samples.length < Math.min(5, iters) || performance.now() - start < budgetMs)) {
      samples.push(time(fn).ms);
    }
    return samples;
  };
  const time = (fn) => {
    const t0 = performance.now();
    const value = fn();
    return { ms: performance.now() - t0, value };
  };
  try {
    log(`generating ${events} events ...`);
    const rows = generateEvents(events, { days });
    store = openUsageDb(dbPath);
    const sqlite = store.db.prepare("SELECT sqlite_version() AS v").get().v;

    const ingestAll = (list) => {
      const lat = [];
      const { ms } = time(() => {
        for (let i = 0; i < list.length; i += batch) {
          const chunk = list.slice(i, i + batch);
          lat.push(time(() => store.ingestBatch(chunk, { device_id: "dev-0", device_name: "Device 0" })).ms);
        }
      });
      return { ms, rowsPerSec: Math.round((list.length / ms) * 1000), batchP50: percentile(lat, 50), batchP95: percentile(lat, 95) };
    };
    const walOf = () => {
      try {
        return fs.statSync(`${dbPath}-wal`).size;
      } catch {
        return 0;
      }
    };

    log("bulk insert ...");
    const insert = ingestAll(rows);
    store.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    const sizeAfterInsert = dbBytes(dbPath);
    await breathe();
    log("idempotent re-import ...");
    const reimport = ingestAll(rows);
    const reimportWalBytes = walOf();
    const count = Number(store.db.prepare("SELECT COUNT(*) AS n FROM usage_events").get().n);
    if (count !== rows.length) throw new Error(`idempotency violated: ${count} rows, expected ${rows.length}`);
    store.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    const sizeAfterReimport = dbBytes(dbPath);

    // Reopen: startup cost of schema check + migrations on a full-size DB.
    store.close();
    const reopen = [];
    for (let i = 0; i < 5; i++) {
      const r = time(() => openUsageDb(dbPath));
      reopen.push(r.ms);
      store = r.value;
      if (i < 4) store.close();
    }

    if (explain) {
      for (const line of explainStore(store)) log(line);
    }

    log("queries ...");
    const queries = queryMatrix(store);
    const results = [];
    for (const provider of ["", ...Object.keys(BENCH_PROVIDERS)]) {
      for (const range of ["today", "7d", "30d", "90d", "all"]) {
        for (const [name, fn] of Object.entries(queries)) {
          const filters = { range, provider };
          await breathe();
          const samples = sample(() => fn(filters));
          results.push({
            query: name, range, provider: provider || "(all)",
            p50: percentile(samples, 50), p95: percentile(samples, 95), n: samples.length,
          });
        }
      }
    }
    const fo = sample(() => store.getFilterOptions());
    results.push({ query: "filterOptions", range: "-", provider: "-", p50: percentile(fo, 50), p95: percentile(fo, 95), n: fo.length });

    return {
      module: modFile, node: process.version, sqlite, cpus: os.cpus().length, cpu: os.cpus()[0]?.model || "",
      events, batch, iters, insert, reimport, reimportWalBytes, sizeAfterInsert, sizeAfterReimport,
      reopenP50: percentile(reopen, 50), reopenMax: Math.max(...reopen), results,
    };
  } finally {
    try {
      store?.close();
    } catch {}
    cleanup();
    process.removeListener("exit", cleanup);
    process.removeListener("SIGINT", onSignal);
    process.removeListener("SIGTERM", onSignal);
  }
}

/**
 * Capture every SELECT the store really issues (not a hand-copied list) and return its query plan.
 * Returns printable lines: "## label", SQL head, plan rows.
 */
export function explainStore(store, filterSets = [{ range: "30d" }, { range: "30d", provider: "claude" }, { range: "all" }]) {
  return capturePlans(store, filterSets).flatMap((p) => [`## ${p.label}`, ...p.plan.map((l) => `   ${l}`)]);
}

export function capturePlans(store, filterSets) {
  const out = [];
  const seen = new Set();
  let label = "";
  const origPrepare = DatabaseSync.prototype.prepare;
  const explainOne = (sql, params) => {
    const key = `${label}|${sql}`;
    if (seen.has(key)) return;
    seen.add(key);
    const plan = origPrepare.call(store.db, `EXPLAIN QUERY PLAN ${sql}`).all(...params).map((r) => r.detail);
    out.push({ label, sql, plan });
  };
  const sqlOf = new WeakMap();
  const orig = { all: StatementSync.prototype.all, get: StatementSync.prototype.get };
  DatabaseSync.prototype.prepare = function (sql) {
    const st = origPrepare.call(this, sql);
    sqlOf.set(st, sql);
    return st;
  };
  let busy = false;
  for (const m of ["all", "get"]) {
    StatementSync.prototype[m] = function (...args) {
      const sql = sqlOf.get(this);
      if (sql && !busy && /^\s*(SELECT|WITH)/i.test(sql)) {
        busy = true;
        try {
          explainOne(sql, args);
        } finally {
          busy = false;
        }
      }
      return orig[m].apply(this, args);
    };
  }
  try {
    for (const f of filterSets) {
      for (const [name, fn] of Object.entries(queryMatrix(store))) {
        if (name.startsWith("dashboard")) continue;
        label = `${name} ${JSON.stringify(f)}`;
        fn(f);
      }
    }
    label = "filterOptions";
    store.getFilterOptions();
    label = "quotas";
    store.getFleetQuotas();
    store.getAllQuotas();
  } finally {
    DatabaseSync.prototype.prepare = origPrepare;
    Object.assign(StatementSync.prototype, orig);
  }
  return out;
}

const f1 = (n) => n.toFixed(n < 10 ? 2 : 1);
const mb = (n) => `${(n / 1048576).toFixed(1)} MB`;

export function formatReport(r) {
  const lines = [
    `node ${r.node} / SQLite ${r.sqlite} / ${r.cpus}x ${r.cpu}`,
    `events=${r.events} batch=${r.batch} iters=${r.iters}`,
    "",
    "| metric | value |",
    "|---|---|",
    `| bulk insert | ${(r.insert.ms / 1000).toFixed(2)} s (${r.insert.rowsPerSec} rows/s, batch P50 ${f1(r.insert.batchP50)} / P95 ${f1(r.insert.batchP95)} ms) |`,
    `| idempotent re-import | ${(r.reimport.ms / 1000).toFixed(2)} s (${r.reimport.rowsPerSec} rows/s, batch P50 ${f1(r.reimport.batchP50)} / P95 ${f1(r.reimport.batchP95)} ms) |`,
    `| WAL size after re-import | ${mb(r.reimportWalBytes)} |`,
    `| DB size after insert / re-import | ${mb(r.sizeAfterInsert)} / ${mb(r.sizeAfterReimport)} |`,
    `| reopen (schema check + migration) P50 / max | ${f1(r.reopenP50)} / ${f1(r.reopenMax)} ms |`,
  ];
  for (const provider of [...new Set(r.results.map((x) => x.provider))].filter((p) => p !== "-")) {
    const ranges = ["today", "7d", "30d", "90d", "all"];
    lines.push("", `provider = ${provider}  (P50 / P95 ms)`, "", `| query | ${ranges.join(" | ")} |`, `|---|${ranges.map(() => "---:").join("|")}|`);
    for (const name of [...new Set(r.results.map((x) => x.query))].filter((q) => q !== "filterOptions")) {
      const cells = ranges.map((range) => {
        const x = r.results.find((y) => y.query === name && y.range === range && y.provider === provider);
        return x ? `${f1(x.p50)} / ${f1(x.p95)}` : "-";
      });
      lines.push(`| ${name} | ${cells.join(" | ")} |`);
    }
  }
  const fo = r.results.find((x) => x.query === "filterOptions");
  lines.push("", `filterOptions: P50 ${f1(fo.p50)} / P95 ${f1(fo.p95)} ms`);
  return lines.join("\n");
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const argOf = (name, fallback) => {
    const i = process.argv.indexOf(`--${name}`);
    return i > 0 && process.argv[i + 1] !== undefined ? process.argv[i + 1] : fallback;
  };
  const intArg = (name, fallback) => {
    const n = Number(argOf(name, fallback));
    if (!Number.isInteger(n) || n <= 0) throw new Error(`--${name} must be a positive integer`);
    return n;
  };
  const report = await runBench({
    events: intArg("events", 200000),
    batch: intArg("batch", 2000),
    iters: intArg("iters", 15),
    budgetMs: intArg("budget", 2500),
    modulePath: argOf("module", ""),
    explain: process.argv.includes("--explain"),
    log: (m) => console.error(m),
  });
  console.log(formatReport(report));
  const jsonPath = argOf("json", "");
  if (jsonPath) fs.writeFileSync(jsonPath, JSON.stringify(report, null, 2));
}
