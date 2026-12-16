#!/usr/bin/env node
// Streaming vs whole-file JSONL parsing: wall time, throughput and peak RSS on large session files.
//
//   node scripts/bench-stream-parser.mjs [--mb 50,100,200] [--json]
//
// For each size, writes a synthetic Claude Code session JSONL (~75% usage rows, multi-byte text,
// CRLF endings on some rows) to a fresh /tmp dir, then measures each mode in its own child process
// (so peak RSS is per mode). The temp dir is deleted at the end.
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

function writeCorpus(fp, targetBytes) {
  const fd = fs.openSync(fp, "w");
  let size = 0;
  let i = 0;
  try {
    while (size < targetBytes) {
      const parts = [];
      for (let k = 0; k < 256; k++, i++) {
        const usage = i % 4 !== 3;
        const line = JSON.stringify(
          usage
            ? {
                type: "assistant",
                timestamp: new Date(Date.parse("2026-12-01T00:00:00Z") + i * 1000).toISOString(),
                requestId: `req_${i >> 1}`,
                sessionId: "bench",
                cwd: "/home/coder/workspaces/stream-bench",
                message: { id: `msg_${i >> 1}`, model: "claude-sonnet-4-5", content: [{ type: "text", text: "流式解析 benchmark 😀 ".repeat(20) }], usage: { input_tokens: 10, output_tokens: i % 500, cache_read_input_tokens: 9000 } },
              }
            : { type: "user", message: { content: [{ type: "tool_result", content: "tool output ".repeat(150) }] } },
        );
        parts.push(line + (i % 5 === 0 ? "\r\n" : "\n"));
      }
      const buf = Buffer.from(parts.join(""));
      fs.writeSync(fd, buf);
      size += buf.length;
    }
  } finally {
    fs.closeSync(fd);
  }
  return size;
}

async function child() {
  const fp = arg("file", "");
  const mode = arg("mode", "stream");
  const sp = await import(pathToFileURL(path.join(SRC, "stream-parser.mjs")).href);
  const ctx = { deviceId: "bench", fallbackTs: Date.parse("2026-12-01T00:00:00Z") };
  const t0 = process.hrtime.bigint();
  let events = 0;
  let lines = 0;
  if (mode === "whole") {
    const text = fs.readFileSync(fp, "utf8");
    const parse = sp.createVendorLineParser("claude", ctx);
    for (const l of sp.splitJsonlText(text)) {
      lines++;
      if (parse(l)) events++;
    }
  } else {
    const parse = sp.createVendorLineParser("claude", ctx);
    sp.scanJsonlFileSync(fp, {
      final: true,
      onLine: (l) => {
        lines++;
        if (parse(l)) events++;
      },
    });
  }
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  console.log(JSON.stringify({ mode, ms: +ms.toFixed(1), lines, events, peak_rss_mb: +(process.resourceUsage().maxRSS / 1024).toFixed(1) }));
}

async function main() {
  const sizes = String(arg("mb", "50,100,200")).split(",").map(Number).filter((n) => n > 0);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cuh-stream-"));
  const out = [];
  try {
    for (const mb of sizes) {
      const fp = path.join(dir, `s${mb}.jsonl`);
      const bytes = writeCorpus(fp, mb * 1024 * 1024);
      const row = { mb: +(bytes / 1048576).toFixed(1) };
      for (const mode of ["whole", "stream"]) {
        const r = JSON.parse(execFileSync(process.execPath, [self, "--child", "--file", fp, "--mode", mode], { encoding: "utf8" }).trim());
        row[mode] = { ...r, mb_per_sec: +(bytes / 1048576 / (r.ms / 1000)).toFixed(1), lines_per_sec: Math.round(r.lines / (r.ms / 1000)) };
      }
      out.push(row);
      fs.rmSync(fp);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  if (process.argv.includes("--json")) {
    console.log(JSON.stringify({ node: process.version, results: out }));
    return;
  }
  console.log(`stream vs whole-file  node ${process.version}`);
  for (const r of out) {
    for (const mode of ["whole", "stream"]) {
      const m = r[mode];
      console.log(
        `  ${String(r.mb).padStart(6)} MB  ${mode.padEnd(6)} ${String(m.ms).padStart(8)} ms  ${String(m.mb_per_sec).padStart(6)} MB/s  ${String(m.lines_per_sec).padStart(7)} lines/s  peak RSS ${String(m.peak_rss_mb).padStart(7)} MB  events ${m.events}`,
      );
    }
  }
}

if (process.argv.includes("--child")) await child();
else await main();
