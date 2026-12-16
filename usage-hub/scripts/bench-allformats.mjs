#!/usr/bin/env node
// 500,000-line mixed all-format streaming benchmark (registry auto-detection).
//
//   node scripts/bench-allformats.mjs [--lines 500000] [--passes 3] [--router fast|legacy] [--json]
//                                     [--mode parse|detect] [--profile <cpu-prof dir>] [--max-semi-space-mb N]
//
// --router legacy,fast alternates routers pass by pass in one process (fair A/B on a noisy host);
// --mode detect only routes each line (no parsing) to isolate the format-sniffing cost.
//
// Writes one synthetic file to a fresh /tmp dir that interleaves every line-oriented format the
// registry knows: Claude Code, Codex rollout, Antigravity, Magpie, OpenCode, OpenAI-compatible /
// DeepSeek / OpenRouter logs, usagehub.v1 / Copilot NDJSON and Aider history lines (plus ~5%
// non-usage noise). A child process streams it `--passes` times through scanJsonlFileSync +
// createAutoLineParser (64 KiB chunks), forcing GC between passes, and reports wall time,
// lines/s, events, peak RSS and post-GC heap per pass (leak check). The temp dir is removed.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const self = fileURLToPath(import.meta.url);
const SRC = path.resolve(path.dirname(self), "..", "src");

function arg(name, def) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : def;
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const FORMATS = ["claude", "codex", "antigravity", "magpie", "opencode", "openai", "ndjson", "aider", "noise"];
const WEIGHTS = [0.3, 0.14, 0.1, 0.07, 0.1, 0.12, 0.07, 0.05, 0.05];

export function makeLine(fmt, i, rnd) {
  const ts = new Date(Date.parse("2026-12-01T00:00:00Z") + i * 2000).toISOString();
  const n = (m) => Math.floor(rnd() * m);
  switch (fmt) {
    case "claude":
      return JSON.stringify({ type: "assistant", timestamp: ts, sessionId: `s${i >> 12}`, requestId: `req_${i}`, cwd: "/home/coder/workspaces/bench", message: { id: `msg_${i}`, model: "claude-sonnet-4-5-20250929", content: [{ type: "text", text: "synthetic reply text ".repeat(8) }], usage: { input_tokens: n(500), output_tokens: n(3000), cache_read_input_tokens: n(150000), cache_creation_input_tokens: n(4000) } } });
    case "codex":
      return i % 7 === 0
        ? JSON.stringify({ timestamp: ts, type: "turn_context", payload: { turn_id: `t${i}`, model: "gpt-5.4" } })
        : JSON.stringify({ timestamp: ts, type: "token_usage_record", payload: { response_id: `resp_${i}`, turn_id: `t${i - (i % 7)}`, usage: { input_tokens: 20000 + n(80000), cached_input_tokens: n(20000), output_tokens: n(4000), reasoning_output_tokens: n(1000) } } });
    case "antigravity":
      return JSON.stringify({ type: "PLANNER_RESPONSE", step_index: i, created_at: ts, model: "gemini-3-pro", input_tokens: n(20000), cache_read_tokens: n(50000), output_tokens: n(3000), content: "synthetic step text" });
    case "magpie":
      return JSON.stringify({ t: ts, agent: "kimi-cli", provider: "moonshot", model: "kimi-k2", in: n(20000), out: n(3000), cache_read: n(9000) });
    case "opencode":
      return JSON.stringify({ id: `msg_${i}`, sessionID: `ses_${i >> 10}`, role: "assistant", modelID: "claude-opus-4-5", providerID: "anthropic", time: { created: Date.parse(ts) }, path: { cwd: "/home/dev/oc", root: "/home/dev/oc" }, tokens: { input: n(3000), output: n(2000), reasoning: n(300), cache: { read: n(80000), write: n(3000) } } });
    case "openai":
      return JSON.stringify({ id: `chatcmpl-${i}`, object: "chat.completion", created: Math.floor(Date.parse(ts) / 1000), model: i % 2 ? "deepseek-chat" : "openrouter/anthropic/claude-3.5-sonnet", choices: [{ message: { role: "assistant", content: "synthetic completion" } }], usage: { prompt_tokens: 5000 + n(20000), completion_tokens: n(2000), prompt_tokens_details: { cached_tokens: n(5000) }, completion_tokens_details: { reasoning_tokens: n(300) } } });
    case "ndjson":
      return JSON.stringify({ schema: "usagehub.v1", ts, model: "gpt-4.1", client: "copilot", input_tokens: n(4000), output_tokens: n(800), cache_read_tokens: n(8000), request_id: `cp-${i}` });
    case "aider":
      if (i % 50 === 0) return `# aider chat started at 2026-12-${String(1 + ((i / 50) % 28)).padStart(2, "0")} 10:00:00`;
      if (i % 50 === 1) return "> Main model: claude-3-5-sonnet-20241022 with diff edit format";
      return `> Tokens: ${(5 + n(20)).toFixed(0)}k sent, ${(1 + n(3)).toFixed(0)}.${n(10)}k cache hit, ${n(900)} received. Cost: $0.01 message, $0.10 session.`;
    default:
      return n(2) ? "#### user prompt text that must never be stored" : JSON.stringify({ type: "user", message: { role: "user", content: "noise" } });
  }
}

export function writeCorpus(fp, lines, seed) {
  const rnd = mulberry32(seed);
  const cum = [];
  WEIGHTS.reduce((s, w, k) => (cum[k] = s + w), 0);
  const fd = fs.openSync(fp, "w");
  const mix = Object.fromEntries(FORMATS.map((f) => [f, 0]));
  let bytes = 0;
  try {
    let buf = [];
    for (let i = 0; i < lines; i++) {
      const r = rnd();
      const fmt = FORMATS[cum.findIndex((c) => r < c)] || "noise";
      mix[fmt]++;
      buf.push(makeLine(fmt, i, rnd));
      if (buf.length === 4096 || i === lines - 1) {
        const b = Buffer.from(buf.join("\n") + "\n");
        fs.writeSync(fd, b);
        bytes += b.length;
        buf = [];
      }
    }
  } finally {
    fs.closeSync(fd);
  }
  return { bytes, mix };
}

async function child() {
  const fp = arg("file", "");
  const passes = Number(arg("passes", 3));
  // "--router legacy,fast" alternates routers per pass inside one process (fair A/B on a noisy host)
  const routers = arg("router", "fast").split(",");
  const detectOnly = arg("mode", "parse") === "detect";
  const { scanJsonlFileSync } = await import(pathToFileURL(path.join(SRC, "stream-parser.mjs")).href);
  const { createAutoLineParser, detectLineFormat, detectLineFormatLegacy } = await import(pathToFileURL(path.join(SRC, "parsers", "index.mjs")).href);
  const ctx = { deviceId: "bench", deviceName: "bench", fallbackTs: Date.parse("2026-12-01T00:00:00Z"), aiderUtcOffsetMinutes: 480 };
  const results = [];
  global.gc();
  const heapStart = process.memoryUsage().heapUsed;
  for (let p = 0; p < passes; p++) {
    const router = routers[p % routers.length];
    const auto = createAutoLineParser(ctx, { router });
    let events = 0;
    let tokens = 0;
    let cost = 0;
    let lines = 0;
    const c0 = process.cpuUsage();
    const t0 = process.hrtime.bigint();
    scanJsonlFileSync(fp, {
      final: true,
      onLine: (line) => {
        lines++;
        if (detectOnly) {
          const id = (router === "legacy" ? detectLineFormatLegacy : detectLineFormat)(line) || "unknown";
          auto.stats[id] = (auto.stats[id] || 0) + 1;
          return;
        }
        for (const ev of auto(line)) {
          events++;
          tokens += ev.total_tokens;
          cost += ev.cost_usd;
        }
      },
    });
    const ms = Number(process.hrtime.bigint() - t0) / 1e6;
    const cpu = process.cpuUsage(c0);
    global.gc();
    const mu = process.memoryUsage();
    results.push({
      pass: p + 1,
      router,
      ms: +ms.toFixed(1),
      cpu_ms: +((cpu.user + cpu.system) / 1000).toFixed(1),
      lines,
      events,
      tokens,
      cost_usd: +cost.toFixed(4),
      heap_after_gc_mb: +(mu.heapUsed / 1048576).toFixed(2),
      heap_total_mb: +(mu.heapTotal / 1048576).toFixed(2),
      rss_after_gc_mb: +(mu.rss / 1048576).toFixed(1),
      peak_rss_so_far_mb: +(process.resourceUsage().maxRSS / 1024).toFixed(1),
      external_mb: +((mu.external + mu.arrayBuffers) / 1048576).toFixed(2),
      formats: { ...auto.stats },
    });
  }
  console.log(JSON.stringify({ heap_start_mb: +(heapStart / 1048576).toFixed(2), peak_rss_mb: +(process.resourceUsage().maxRSS / 1024).toFixed(1), passes: results }));
}

const med = (xs) => {
  const a = [...xs].sort((x, y) => x - y);
  return a.length ? a[Math.floor(a.length / 2)] : 0;
};

function byRouter(passes, lines) {
  const out = {};
  for (const id of [...new Set(passes.map((p) => p.router))]) {
    const ps = passes.filter((p) => p.router === id);
    const ms = med(ps.map((p) => p.ms));
    const cpu = med(ps.map((p) => p.cpu_ms));
    out[id] = { passes: ps.length, median_ms: ms, median_cpu_ms: cpu, lines_per_sec: Math.round(lines / (ms / 1000)), lines_per_cpu_sec: Math.round(lines / (cpu / 1000)), events: ps[0].events, cost_usd: ps[0].cost_usd, tokens: ps[0].tokens };
  }
  return out;
}

async function main() {
  const lines = Number(arg("lines", 500_000));
  const passes = Number(arg("passes", 3));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cuh-allfmt-"));
  try {
    const fp = path.join(dir, "mixed.jsonl");
    const { bytes, mix } = writeCorpus(fp, lines, 2026);
    const profDir = arg("profile", "");
    const semi = arg("max-semi-space-mb", "");
    const nodeFlags = [
      "--expose-gc",
      ...(semi ? [`--max-semi-space-size=${Number(semi)}`] : []),
      ...(profDir ? ["--cpu-prof", `--cpu-prof-dir=${path.resolve(profDir)}`] : []),
    ];
    const out = execFileSync(process.execPath, [...nodeFlags, self, "--child", "--file", fp, "--passes", String(passes), "--router", arg("router", "fast"), "--mode", arg("mode", "parse")], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
    const r = JSON.parse(out.trim().split("\n").pop());
    const msSorted = r.passes.map((p) => p.ms).sort((a, b) => a - b);
    const median = msSorted[Math.floor(msSorted.length / 2)];
    const summary = {
      node: process.version,
      router: arg("router", "fast"),
      mode: arg("mode", "parse"),
      lines,
      corpus_mb: +(bytes / 1048576).toFixed(1),
      mix,
      median_ms: median,
      lines_per_sec: Math.round(lines / (median / 1000)),
      mb_per_sec: +(bytes / 1048576 / (median / 1000)).toFixed(1),
      events: r.passes[0].events,
      peak_rss_mb: r.peak_rss_mb,
      heap_start_mb: r.heap_start_mb,
      heap_after_gc_mb: r.passes.map((p) => p.heap_after_gc_mb),
      heap_total_mb: r.passes.map((p) => p.heap_total_mb),
      rss_after_gc_mb: r.passes.map((p) => p.rss_after_gc_mb),
      peak_rss_by_pass_mb: r.passes.map((p) => p.peak_rss_so_far_mb),
      external_mb: r.passes.map((p) => p.external_mb),
      heap_growth_mb: +(r.passes[r.passes.length - 1].heap_after_gc_mb - r.passes[0].heap_after_gc_mb).toFixed(2),
      identical_passes: r.passes.every((p) => p.events === r.passes[0].events && p.tokens === r.passes[0].tokens && p.cost_usd === r.passes[0].cost_usd),
      formats: r.passes[0].formats,
      pass_ms: r.passes.map((p) => p.ms),
      pass_cpu_ms: r.passes.map((p) => p.cpu_ms),
      by_router: byRouter(r.passes, lines),
    };
    if (process.argv.includes("--json")) console.log(JSON.stringify(summary));
    else {
      console.log(`all-format streaming bench  node ${summary.node}  router=${summary.router}`);
      console.log(`  corpus      ${lines.toLocaleString("en-US")} lines, ${summary.corpus_mb} MB  mix=${JSON.stringify(mix)}`);
      console.log(`  detected    ${JSON.stringify(summary.formats)}`);
      console.log(`  passes      ${summary.pass_ms.join(" / ")} ms  (median ${median} ms; CPU ${summary.pass_cpu_ms.join(" / ")} ms)`);
      for (const [id, b] of Object.entries(summary.by_router)) console.log(`  router ${id.padEnd(6)} median ${b.median_ms} ms wall / ${b.median_cpu_ms} ms CPU = ${b.lines_per_cpu_sec.toLocaleString("en-US")} lines per CPU-s, events ${b.events}`);
      console.log(`  throughput  ${summary.lines_per_sec.toLocaleString("en-US")} lines/s, ${summary.mb_per_sec} MB/s`);
      console.log(`  events      ${summary.events.toLocaleString("en-US")} per pass, identical across passes: ${summary.identical_passes}`);
      console.log(`  peak RSS    ${summary.peak_rss_mb} MB (RSS after each pass + GC: ${summary.rss_after_gc_mb.join(" / ")} MB)`);
      console.log(`  heap (GC)   start ${summary.heap_start_mb} MB, after passes ${summary.heap_after_gc_mb.join(" / ")} MB, growth ${summary.heap_growth_mb} MB`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// Only run when executed directly (the corpus generator is shared with bench-pipeline.mjs)
if (process.argv[1] && path.resolve(process.argv[1]) === self) {
  if (process.argv.includes("--child")) await child();
  else await main();
}
