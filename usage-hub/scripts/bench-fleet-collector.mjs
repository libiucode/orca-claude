#!/usr/bin/env node
// Fleet collector incremental-scan benchmark.
//
//   node scripts/bench-fleet-collector.mjs [--files 1000] [--containers 5] [--lines 120] [--src <dir>] [--json]
//
// Builds /tmp/cuh-fleet-*/instances/claude-{1..N}/home/.claude/projects/<proj>/<sess>.jsonl
// (synthetic Claude Code rows, ~25% with multi-byte text and 1% with invalid UTF-8 bytes), then runs
// each phase in a fresh child process so peak RSS is per phase:
//   full        first full scan (empty DB)
//   noop        incremental scan with nothing changed
//   append10    incremental scan after appending 20 lines to 10% of files (+ 5% half-written tails)
//   rotate      incremental scan after rotating 2% (rename+recreate) and truncating 2% of files
// The temp tree is removed at the end. `--src` points at an alternative src/ dir (e.g. an older commit).
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const self = fileURLToPath(import.meta.url);

function arg(name, def) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : def;
}

const SRC = path.resolve(arg("src", path.join(path.dirname(self), "..", "src")));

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

function claudeRow(rnd, i, sess) {
  const text = rnd() < 0.25 ? "多字节内容 🚀 émoji ".repeat(10) : "plain ascii text ".repeat(12);
  const row = JSON.stringify({
    type: "assistant",
    timestamp: new Date(Date.parse("2026-12-10T00:00:00Z") + i * 1000).toISOString(),
    sessionId: sess,
    requestId: `req_${sess}_${i}`,
    cwd: "/home/coder/workspaces/fleet-proj",
    message: {
      id: `msg_${sess}_${i}`,
      model: "claude-opus-4-5-20251101",
      content: [{ type: "text", text }],
      usage: { input_tokens: 10 + (i % 50), output_tokens: 100 + (i % 300), cache_read_input_tokens: 5000 },
    },
  });
  const buf = Buffer.from(row + "\n");
  if (rnd() < 0.01) {
    // splice an invalid UTF-8 byte into the text field (old collector drifted its offset on these)
    const at = buf.indexOf("text") + 8;
    buf[at] = 0xff;
  }
  return buf;
}

function build(root, files, containers, linesPerFile) {
  const rnd = mulberry32(7);
  const list = [];
  for (let c = 1; c <= containers; c++) {
    const home = path.join(root, "instances", `claude-${c}`, "home");
    fs.mkdirSync(home, { recursive: true });
    fs.writeFileSync(path.join(home, ".claude.json"), JSON.stringify({ oauthAccount: { emailAddress: `node${c}@example.invalid` } }));
  }
  for (let f = 0; f < files; f++) {
    const c = (f % containers) + 1;
    const dir = path.join(root, "instances", `claude-${c}`, "home", ".claude", "projects", `-home-coder-workspaces-proj${f % 17}`);
    fs.mkdirSync(dir, { recursive: true });
    const sess = `s${f}`;
    const fp = path.join(dir, `${sess}.jsonl`);
    const bufs = [];
    for (let i = 0; i < linesPerFile; i++) bufs.push(claudeRow(rnd, i, sess));
    fs.writeFileSync(fp, Buffer.concat(bufs));
    list.push(fp);
  }
  fs.writeFileSync(path.join(root, "files.json"), JSON.stringify(list));
}

function mutate(root, phase) {
  const list = JSON.parse(fs.readFileSync(path.join(root, "files.json"), "utf8"));
  const rnd = mulberry32(phase === "append10" ? 11 : 13);
  if (phase === "append10") {
    for (let k = 0; k < list.length; k += 10) {
      const sess = path.basename(list[k], ".jsonl");
      const bufs = [];
      for (let i = 0; i < 20; i++) bufs.push(claudeRow(rnd, 10_000 + i, sess));
      fs.appendFileSync(list[k], Buffer.concat(bufs));
    }
    for (let k = 5; k < list.length; k += 20) {
      // half-written tail: must be left for the next pass, not torn
      fs.appendFileSync(list[k], claudeRow(rnd, 20_000, path.basename(list[k], ".jsonl")).subarray(0, 77));
    }
  } else if (phase === "rotate") {
    for (let k = 1; k < list.length; k += 50) {
      fs.renameSync(list[k], `${list[k]}.1`);
      fs.writeFileSync(list[k], claudeRow(rnd, 30_000, `rot${k}`));
    }
    for (let k = 3; k < list.length; k += 50) fs.truncateSync(list[k], 0);
  }
}

async function child() {
  const root = arg("root", "");
  const phase = arg("phase", "full");
  const { openUsageDb } = await import(pathToFileURL(path.join(SRC, "db.mjs")).href);
  const { collectUsFleet } = await import(pathToFileURL(path.join(SRC, "fleet-collector.mjs")).href);
  if (phase !== "full" && phase !== "noop") mutate(root, phase);
  const store = openUsageDb(path.join(root, "bench.db"));
  const rssBefore = process.memoryUsage().rss;
  const t0 = process.hrtime.bigint();
  const rep = collectUsFleet(store, { instancesDir: path.join(root, "instances"), stateDir: path.join(root, "state") });
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  const total = store.db.prepare("SELECT COUNT(*) AS n FROM usage_events").get().n;
  store.close();
  console.log(
    JSON.stringify({
      phase,
      ms: +ms.toFixed(1),
      peak_rss_mb: +(process.resourceUsage().maxRSS / 1024).toFixed(1),
      rss_before_mb: +(rssBefore / 1048576).toFixed(1),
      files_scanned: rep.files_scanned,
      events_ingested: rep.events_ingested,
      total_events: total,
      rotated: rep.files_rotated ?? null,
      truncated: rep.files_truncated ?? null,
      bytes_read: rep.bytes_read ?? null,
    }),
  );
}

async function main() {
  const files = Number(arg("files", 1000));
  const containers = Number(arg("containers", 5));
  const lines = Number(arg("lines", 120));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cuh-fleet-"));
  try {
    build(root, files, containers, lines);
    let bytes = 0;
    for (const f of JSON.parse(fs.readFileSync(path.join(root, "files.json"), "utf8"))) bytes += fs.statSync(f).size;
    const results = [];
    for (const phase of ["full", "noop", "append10", "rotate"]) {
      const out = execFileSync(process.execPath, [self, "--child", "--root", root, "--phase", phase, "--src", SRC], { encoding: "utf8" });
      results.push(JSON.parse(out.trim().split("\n").pop()));
    }
    const summary = { node: process.version, files, containers, lines_per_file: lines, corpus_mb: +(bytes / 1048576).toFixed(1), phases: results };
    if (process.argv.includes("--json")) {
      console.log(JSON.stringify(summary));
    } else {
      console.log(`fleet collector bench  ${files} files x ${lines} lines in ${containers} containers (${summary.corpus_mb} MB)  src=${SRC}`);
      for (const r of results) {
        console.log(
          `  ${r.phase.padEnd(9)} ${String(r.ms).padStart(9)} ms  peak RSS ${String(r.peak_rss_mb).padStart(6)} MB  files ${String(r.files_scanned).padStart(5)}  +events ${String(r.events_ingested).padStart(7)}  total ${r.total_events}`,
        );
      }
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

if (process.argv.includes("--child")) await child();
else await main();
