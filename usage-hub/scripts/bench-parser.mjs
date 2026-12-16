#!/usr/bin/env node
// Reproducible parser throughput micro-benchmark.
//
//   node scripts/bench-parser.mjs [--lines 100000] [--runs 5] [--seed 1] [--src <dir containing parser.mjs>]
//
// Generates a deterministic mixed multi-vendor JSONL corpus (Claude Code, Codex rollout,
// Antigravity transcript, Magpie usage, plus Gemini CLI session JSON) in a fresh /tmp dir,
// parses it `--runs` times, reports median wall time, lines/sec, events and peak heap,
// then deletes the temp dir. Synthetic data only: no real transcripts are read.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";

function arg(name, def) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : def;
}

const LINES = Number(arg("lines", 100_000));
const RUNS = Number(arg("runs", 5));
const SEED = Number(arg("seed", 1));
const SRC = path.resolve(arg("src", path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src")));
const JSON_OUT = process.argv.includes("--json");

const P = await import(pathToFileURL(path.join(SRC, "parser.mjs")).href);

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

const CLAUDE_MODELS = ["claude-opus-4-5-20251101", "claude-sonnet-4-5-20250929", "claude-haiku-4-5-20251001", "claude-opus-5-5", "claude-sonnet-4-5-20250929[1m]"];
const CODEX_MODELS = ["gpt-5.4", "gpt-5.1-codex-max", "gpt-5.4-mini", "gpt-6.2-sol"];
const AGY_MODELS = ["gemini-3-pro", "gemini-3-flash", "gemini-4-neon"];
const MAGPIE_MODELS = ["kimi-k2", "glm-4.6", "deepseek-chat", "grok-4", "minimax-m2"];
const FILLER = "lorem ipsum dolor sit amet ".repeat(40);

function generateCorpus(dir, total, seed) {
  const rnd = mulberry32(seed);
  const pick = (arr) => arr[Math.floor(rnd() * arr.length)];
  const int = (n) => Math.floor(rnd() * n);
  const files = { claude: [], codex: [], agy: [], magpie: [] };
  const baseTs = Date.parse("2026-12-01T00:00:00Z");
  let codexTurn = 0;
  const jsonlTotal = total - Math.floor(total * 0.05);
  for (let i = 0; i < jsonlTotal; i++) {
    const ts = new Date(baseTs + i * 1000).toISOString();
    const r = rnd();
    if (r < 0.4) {
      // Claude assistant usage row; ~30% are streaming duplicates of the previous request
      const req = rnd() < 0.3 ? Math.max(0, i - 1) : i;
      files.claude.push(
        JSON.stringify({
          parentUuid: `p${i}`,
          isSidechain: false,
          userType: "external",
          cwd: "/home/coder/workspaces/bench-proj",
          sessionId: `sess-${i >> 10}`,
          version: "2.1.347",
          type: "assistant",
          uuid: `u${i}`,
          timestamp: ts,
          requestId: `req_${req}`,
          message: {
            id: `msg_${req}`,
            type: "message",
            role: "assistant",
            model: pick(CLAUDE_MODELS),
            content: [{ type: "text", text: FILLER.slice(0, 200 + int(800)) }],
            usage: {
              input_tokens: int(50),
              cache_creation_input_tokens: int(5000),
              cache_read_input_tokens: int(150000),
              cache_creation: { ephemeral_5m_input_tokens: int(2000), ephemeral_1h_input_tokens: int(3000) },
              output_tokens: int(4000),
              service_tier: "standard",
            },
          },
        }),
      );
    } else if (r < 0.55) {
      // Claude user / tool_result rows with no usage (the common non-usage case)
      files.claude.push(
        JSON.stringify({
          type: "user",
          uuid: `u${i}`,
          timestamp: ts,
          sessionId: `sess-${i >> 10}`,
          message: { role: "user", content: [{ type: "tool_result", content: FILLER.repeat(1 + int(6)) }] },
        }),
      );
    } else if (r < 0.75) {
      const k = rnd();
      if (k < 0.1) {
        codexTurn++;
        files.codex.push(JSON.stringify({ timestamp: ts, type: "turn_context", payload: { turn_id: `t${codexTurn}`, model: pick(CODEX_MODELS), cwd: "/srv/bench-codex" } }));
      } else if (k < 0.5) {
        files.codex.push(JSON.stringify({ timestamp: ts, type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: FILLER }] } }));
      } else {
        const inp = 1000 + int(100000);
        files.codex.push(
          JSON.stringify({
            timestamp: ts,
            type: "token_usage_record",
            payload: {
              response_id: `resp_${i}`,
              turn_id: `t${codexTurn}`,
              usage: { input_tokens: inp, cached_input_tokens: int(inp), output_tokens: int(5000), reasoning_output_tokens: int(1000), total_tokens: inp + 5000 },
            },
          }),
        );
      }
    } else if (r < 0.9) {
      files.agy.push(
        JSON.stringify({
          type: rnd() < 0.5 ? "PLANNER_RESPONSE" : "USER_INPUT",
          step_index: i,
          created_at: ts,
          model: pick(AGY_MODELS),
          input_tokens: int(20000),
          cache_read_tokens: int(50000),
          output_tokens: int(3000),
          content: FILLER.slice(0, 300),
        }),
      );
    } else {
      // 2% malformed / truncated lines sprinkled in the Magpie stream
      if (rnd() < 0.2) {
        files.magpie.push('{"t":"' + ts + '","agent":"kimi-cli","in":12');
      } else {
        files.magpie.push(JSON.stringify({ t: ts, agent: pick(["kimi-cli", "opencode", "claude", "aider"]), provider: "gw", model: pick(MAGPIE_MODELS), in: int(20000), out: int(3000), cache_read: int(10000), cache_write: int(1000) }));
      }
    }
  }
  const paths = {};
  for (const [k, lines] of Object.entries(files)) {
    paths[k] = path.join(dir, `${k}.jsonl`);
    fs.writeFileSync(paths[k], lines.join("\n") + "\n");
  }
  // Gemini CLI sessions: 1 session file per 100 messages, ~5% of total line volume
  const gemDir = path.join(dir, "gemini");
  fs.mkdirSync(gemDir);
  const gemMsgs = Math.floor(total * 0.05);
  paths.gemini = [];
  for (let s = 0; s * 100 < gemMsgs; s++) {
    const messages = [];
    for (let j = 0; j < 100 && s * 100 + j < gemMsgs; j++) {
      messages.push({ id: `g${s}-${j}`, type: j % 2 ? "gemini" : "user", content: FILLER.slice(0, 200), model: "gemini-2.5-pro", timestamp: new Date(baseTs + j * 1000).toISOString(), tokens: j % 2 ? { input: int(300000), cached: int(1000), output: int(2000), thoughts: int(500), tool: 0 } : undefined });
    }
    const fp = path.join(gemDir, `session-${s}.json`);
    fs.writeFileSync(fp, JSON.stringify({ sessionId: `gs${s}`, startTime: new Date(baseTs).toISOString(), messages }));
    paths.gemini.push(fp);
  }
  const lineCounts = Object.fromEntries(Object.entries(files).map(([k, v]) => [k, v.length]));
  lineCounts.gemini = gemMsgs;
  return { paths, lineCounts };
}

function readLines(fp) {
  return fs.readFileSync(fp, "utf8").split("\n");
}

function runOnce(paths) {
  const ctx = { deviceId: "bench", deviceName: "bench", fallbackTs: Date.parse("2026-12-01T00:00:00Z") };
  const keys = new Set();
  const perVendorMs = {};
  let events = 0;
  let peakHeap = process.memoryUsage().heapUsed;
  const sample = () => {
    const h = process.memoryUsage().heapUsed;
    if (h > peakHeap) peakHeap = h;
  };
  const time = (name, fn) => {
    const t0 = process.hrtime.bigint();
    fn();
    perVendorMs[name] = Number(process.hrtime.bigint() - t0) / 1e6;
    sample();
  };
  const push = (ev) => {
    if (!ev) return;
    events++;
    keys.add(ev.event_key);
  };
  const t0 = process.hrtime.bigint();
  time("claude", () => {
    const lines = readLines(paths.claude);
    for (let i = 0; i < lines.length; i++) {
      push(P.parseClaudeJsonlLine(lines[i], { ...ctx, projectDirName: "-home-coder-workspaces-bench-proj" }));
      if ((i & 8191) === 0) sample();
    }
  });
  time("codex", () => {
    const st = P.createCodexParserState();
    const lines = readLines(paths.codex);
    for (let i = 0; i < lines.length; i++) {
      push(P.parseCodexJsonlLine(lines[i], st, ctx));
      if ((i & 8191) === 0) sample();
    }
  });
  time("antigravity", () => {
    const st = P.createAntigravityParserState();
    const lines = readLines(paths.agy);
    for (let i = 0; i < lines.length; i++) {
      push(P.parseAntigravityTranscriptLine(lines[i], st, { ...ctx, conversationId: "conv-bench" }));
      if ((i & 8191) === 0) sample();
    }
  });
  time("magpie", () => {
    const lines = readLines(paths.magpie);
    for (let i = 0; i < lines.length; i++) push(P.parseMagpieUsageLine(lines[i], ctx));
  });
  time("gemini", () => {
    for (const fp of paths.gemini) for (const ev of P.parseGeminiCliSessionJson(fs.readFileSync(fp, "utf8"), ctx)) push(ev);
  });
  const totalMs = Number(process.hrtime.bigint() - t0) / 1e6;
  return { totalMs, perVendorMs, events, uniqueKeys: keys.size, peakHeap };
}

function median(xs) {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cuh-bench-"));
try {
  // 95% JSONL lines + 5% Gemini CLI session messages = LINES total
  const { paths, lineCounts } = generateCorpus(dir, LINES, SEED);
  const totalLines = Object.values(lineCounts).reduce((a, b) => a + b, 0);
  const bytes = fs.readdirSync(dir, { recursive: true }).reduce((a, f) => {
    const st = fs.statSync(path.join(dir, String(f)));
    return st.isFile() ? a + st.size : a;
  }, 0);
  // warm-up (JIT) then measured runs
  runOnce(paths);
  const results = [];
  for (let r = 0; r < RUNS; r++) {
    if (global.gc) global.gc();
    results.push(runOnce(paths));
  }
  const med = median(results.map((r) => r.totalMs));
  const best = results.find((r) => r.totalMs === med);
  const vendors = Object.fromEntries(Object.keys(best.perVendorMs).map((k) => [k, +median(results.map((r) => r.perVendorMs[k])).toFixed(1)]));
  const summary = {
    node: process.version,
    src: path.relative(process.cwd(), SRC) || SRC,
    lines: totalLines,
    corpus_mb: +(bytes / 1048576).toFixed(1),
    runs: RUNS,
    median_ms: +med.toFixed(1),
    min_ms: +Math.min(...results.map((r) => r.totalMs)).toFixed(1),
    lines_per_sec: Math.round(totalLines / (med / 1000)),
    events: best.events,
    unique_event_keys: best.uniqueKeys,
    peak_heap_mb: +(Math.max(...results.map((r) => r.peakHeap)) / 1048576).toFixed(1),
    per_vendor_ms: vendors,
    line_mix: lineCounts,
  };
  if (JSON_OUT) {
    console.log(JSON.stringify(summary));
  } else {
    console.log(`parser bench  node ${summary.node}  src=${summary.src}`);
    console.log(`  corpus        ${summary.lines} lines, ${summary.corpus_mb} MB  mix=${JSON.stringify(lineCounts)}`);
    console.log(`  median        ${summary.median_ms} ms (min ${summary.min_ms} ms, ${RUNS} runs)`);
    console.log(`  throughput    ${summary.lines_per_sec.toLocaleString("en-US")} lines/s`);
    console.log(`  events        ${summary.events} (${summary.unique_event_keys} unique keys)`);
    console.log(`  peak heap     ${summary.peak_heap_mb} MB`);
    console.log(`  per vendor ms ${JSON.stringify(vendors)}`);
  }
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}
