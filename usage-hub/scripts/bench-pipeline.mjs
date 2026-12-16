#!/usr/bin/env node
// Full-pipeline benchmark: N mixed-format lines -> fast-router streaming parse -> session / cost
// center attribution + FOCUS aggregation + Prometheus metrics (streaming) -> anomaly detection,
// session summary and 7/30-day forecast (batch at the end).
//
//   node scripts/bench-pipeline.mjs [--lines 1000000] [--no-baseline] [--no-anomaly] [--json] [--max-semi-space-mb N]
//
// --no-anomaly skips the batch anomaly stage, leaving only bounded-memory streaming stages.
//
// The corpus generator is shared with bench-allformats.mjs (same seed => same 8-format mix). A
// child process first runs a parse-only pass (baseline), then the full pipeline with per-stage
// timings, and reports wall / CPU time, peak RSS after each phase and the pipeline's outputs.
// The temp dir is removed afterwards.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { writeCorpus } from "./bench-allformats.mjs";

const self = fileURLToPath(import.meta.url);
const SRC = path.resolve(path.dirname(self), "..", "src");

function arg(name, def) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : def;
}

const RULES = [
  { id: "bench-platform", costCenter: "platform", businessLine: "engineering", tags: { team: "infra" }, match: { project: "bench" } },
  { id: "api-research", costCenter: "research", businessLine: "r-and-d", match: { provider: ["openai", "deepseek"] } },
  { id: "oss-tools", costCenter: "tools", businessLine: "engineering", match: { client: { in: ["aider", "opencode", "copilot"] } } },
  { id: "gemini", costCenter: "research", businessLine: "r-and-d", match: { model: { prefix: "gemini" } } },
];

async function child() {
  const fp = arg("file", "");
  const { scanJsonlFileSync } = await import(pathToFileURL(path.join(SRC, "stream-parser.mjs")).href);
  const { createAutoLineParser } = await import(pathToFileURL(path.join(SRC, "parsers", "index.mjs")).href);
  const { runPipelineOnFile } = await import(pathToFileURL(path.join(SRC, "pipeline.mjs")).href);
  const ctx = { deviceId: "bench", deviceName: "bench", fallbackTs: Date.parse("2026-12-01T00:00:00Z"), aiderUtcOffsetMinutes: 480 };
  const peak = () => +(process.resourceUsage().maxRSS / 1024).toFixed(1);
  const out = { node: process.version };
  global.gc();
  if (!process.argv.includes("--no-baseline")) {
    const auto = createAutoLineParser(ctx);
    let events = 0;
    let lines = 0;
    const c0 = process.cpuUsage();
    const t0 = process.hrtime.bigint();
    scanJsonlFileSync(fp, { final: true, onLine: (l) => { lines++; events += auto(l).length; } });
    const cpu = process.cpuUsage(c0);
    out.baseline = { lines, events, ms: +(Number(process.hrtime.bigint() - t0) / 1e6).toFixed(1), cpu_ms: +((cpu.user + cpu.system) / 1000).toFixed(1), peak_rss_mb: peak() };
    global.gc();
  }
  const c0 = process.cpuUsage();
  const t0 = process.hrtime.bigint();
  const anomalyOn = !process.argv.includes("--no-anomaly");
  const r = runPipelineOnFile(fp, { context: ctx, rules: RULES, timings: true, anomaly: anomalyOn });
  const cpu = process.cpuUsage(c0);
  const wall = Number(process.hrtime.bigint() - t0) / 1e6;
  const mu = process.memoryUsage();
  out.pipeline = {
    ms: +wall.toFixed(1),
    cpu_ms: +((cpu.user + cpu.system) / 1000).toFixed(1),
    peak_rss_mb: peak(),
    heap_used_end_mb: +(mu.heapUsed / 1048576).toFixed(1),
    stats: r.stats,
    timings_ms: r.timings_ms,
    anomalies: r.anomalies ? { total: r.anomalies.alerts.length, counts: r.anomalies.counts, fallback_share: r.anomalies.stats.fallback.fallback_share } : null,
    attribution: {
      sessions: r.attribution.summary.sessions,
      max_open_sessions: r.attribution.session_stats.max_open_sessions,
      cost_centers: r.attribution.cost_centers.map((c) => ({ cost_center: c.cost_center, events: c.events, sessions: c.sessions, cost_usd: c.cost_usd })),
      session_cost: r.attribution.summary.session_cost,
      cold_vs_warm: r.attribution.summary.cold_vs_warm,
      flags: r.attribution.summary.diagnostics.flags,
    },
    forecast: r.forecast && r.forecast.ok ? { model: r.forecast.model.kind, history_days: r.forecast.history.days, d7: r.forecast.totals[7], d30: r.forecast.totals[30] } : r.forecast,
    focus_rows: r.focus.rows,
    metrics_bytes: Buffer.byteLength(r.metrics),
  };
  global.gc();
  out.pipeline.heap_after_gc_mb = +(process.memoryUsage().heapUsed / 1048576).toFixed(1);
  console.log(JSON.stringify(out));
}

async function main() {
  const lines = Number(arg("lines", 1_000_000));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cuh-pipeline-"));
  try {
    const fp = path.join(dir, "mixed.jsonl");
    const { bytes } = writeCorpus(fp, lines, 2026);
    const semi = arg("max-semi-space-mb", "");
    const flags = ["--expose-gc", ...(semi ? [`--max-semi-space-size=${Number(semi)}`] : [])];
    const extra = ["--no-baseline", "--no-anomaly"].filter((f) => process.argv.includes(f));
    const raw = execFileSync(process.execPath, [...flags, self, "--child", "--file", fp, ...extra], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
    const r = JSON.parse(raw.trim().split("\n").pop());
    r.lines = lines;
    r.corpus_mb = +(bytes / 1048576).toFixed(1);
    if (process.argv.includes("--json")) {
      console.log(JSON.stringify(r));
      return;
    }
    const p = r.pipeline;
    console.log(`full pipeline bench  node ${r.node}  ${lines.toLocaleString("en-US")} lines / ${r.corpus_mb} MB`);
    if (r.baseline) console.log(`  parse only   ${r.baseline.ms} ms wall, ${r.baseline.cpu_ms} ms CPU (${Math.round(lines / (r.baseline.ms / 1000)).toLocaleString("en-US")} lines/s), ${r.baseline.events} events, peak RSS ${r.baseline.peak_rss_mb} MB`);
    console.log(`  pipeline     ${p.ms} ms wall, ${p.cpu_ms} ms CPU (${Math.round(lines / (p.ms / 1000)).toLocaleString("en-US")} lines/s), peak RSS ${p.peak_rss_mb} MB, heap after GC ${p.heap_after_gc_mb} MB`);
    console.log(`  stages (ms)  ${JSON.stringify(p.timings_ms)}`);
    console.log(`  events       ${p.stats.events} ($${p.stats.cost_usd}), anomaly inputs ${p.stats.anomaly_events}, interned strings ${p.stats.interned_strings}`);
    console.log(`  anomalies    ${p.anomalies ? `${p.anomalies.total} ${JSON.stringify(p.anomalies.counts)}` : "skipped (--no-anomaly)"}`);
    console.log(`  sessions     ${p.attribution.sessions} (max open ${p.attribution.max_open_sessions}); P50/P90/P99 $${p.attribution.session_cost.p50} / $${p.attribution.session_cost.p90} / $${p.attribution.session_cost.p99}`);
    console.log(`  cost centers ${p.attribution.cost_centers.map((c) => `${c.cost_center}=$${c.cost_usd}`).join(", ")}`);
    if (p.forecast && p.forecast.d7) console.log(`  forecast     7d $${p.forecast.d7.point} [95% ${p.forecast.d7.lo95}–${p.forecast.d7.hi95}], 30d $${p.forecast.d30.point} (${p.forecast.model}, ${p.forecast.history_days} days history)`);
    console.log(`  exports      ${p.focus_rows} FOCUS rows, ${p.metrics_bytes} bytes of metrics`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv.includes("--child")) await child();
else await main();
