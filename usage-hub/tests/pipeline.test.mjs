import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { FORMATS, makeLine } from "../scripts/bench-allformats.mjs";
import { analyzeUsage } from "../src/anomaly.mjs";
import { createAutoLineParser } from "../src/parsers/index.mjs";
import { createUsagePipeline, runPipelineOnFile } from "../src/pipeline.mjs";

const CTX = { deviceId: "pipe", deviceName: "pipe", fallbackTs: Date.parse("2026-12-01T00:00:00Z"), aiderUtcOffsetMinutes: 480 };
const RULES = [{ costCenter: "platform", match: { project: "bench" } }, { costCenter: "research", match: { provider: ["openai", "deepseek"] } }];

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

function corpus(n, seed = 11) {
  const rnd = mulberry32(seed);
  return Array.from({ length: n }, (_, i) => makeLine(FORMATS[i % FORMATS.length], i * 3, rnd));
}

function run(lines, opts = {}) {
  const p = createUsagePipeline({ context: CTX, rules: RULES, ...opts });
  for (const l of lines) p.pushLine(l);
  return p.finish();
}

const strip = (r) => {
  const { timings_ms, ...rest } = r;
  return rest;
};

test("pipeline: anomaly results on the lean projection equal the full-event results", () => {
  const lines = corpus(6000);
  const auto = createAutoLineParser(CTX);
  const events = lines.flatMap((l) => auto(l));
  const r = run(lines);
  assert.deepEqual(r.anomalies, analyzeUsage(events));
  assert.equal(r.stats.anomaly_events, events.length);
});

test("pipeline: stage totals agree (events, cost centers, FOCUS, metrics)", () => {
  const r = run(corpus(5000));
  const total = r.stats.cost_usd;
  const cc = r.attribution.cost_centers.reduce((s, c) => s + c.cost_usd, 0);
  assert.ok(Math.abs(cc - total) < 1e-4, `${cc} vs ${total}`);
  assert.equal(r.attribution.cost_centers.reduce((s, c) => s + c.events, 0), r.stats.events);
  const focus = r.focusRows.reduce((s, x) => s + x.BilledCost, 0);
  assert.ok(Math.abs(focus - total) / total < 1e-6, `${focus} vs ${total}`);
  const reqs = [...r.metrics.matchAll(/^usagehub_requests_total\{[^}]*\} (\d+)$/gm)].reduce((s, m) => s + Number(m[1]), 0);
  assert.equal(reqs, r.stats.events);
  assert.equal(r.attribution.summary.sessions, r.sessions);
  assert.ok(Math.abs(r.attribution.summary.total_cost_usd - total) < 1e-3);
});

test("pipeline: format stats match the standalone auto parser", () => {
  const lines = corpus(3000);
  const auto = createAutoLineParser(CTX);
  for (const l of lines) auto(l);
  assert.deepEqual(run(lines).stats.formats, auto.stats);
});

test("pipeline: fast and legacy routers produce identical outputs", () => {
  const lines = corpus(3000, 5);
  assert.deepEqual(strip(run(lines, { router: "fast" })), strip(run(lines, { router: "legacy" })));
});

test("pipeline: stages can be disabled", () => {
  const r = run(corpus(500), { anomaly: false, focus: false, metrics: false, forecast: false });
  assert.equal(r.anomalies, null);
  assert.equal(r.focus, null);
  assert.equal(r.metrics, null);
  assert.equal(r.forecast, null);
  assert.ok(r.attribution.summary.sessions > 0);
});

test("pipeline: per-stage timings when requested", () => {
  const r = run(corpus(300), { timings: true });
  for (const k of ["parse_ms", "sessions_ms", "focus_ms", "metrics_ms", "anomaly_ms", "forecast_ms"]) assert.ok(r.timings_ms[k] >= 0, k);
});

test("pipeline: runPipelineOnFile streams a file and matches in-memory lines", () => {
  const lines = corpus(2000, 9);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cuh-pipe-test-"));
  try {
    const fp = path.join(dir, "mixed.jsonl");
    fs.writeFileSync(fp, `${lines.join("\n")}\n`);
    assert.deepEqual(strip(runPipelineOnFile(fp, { context: CTX, rules: RULES })), strip(run(lines)));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("pipeline: empty input", () => {
  const r = run([]);
  assert.equal(r.stats.events, 0);
  assert.deepEqual(r.anomalies.alerts, []);
  assert.equal(r.forecast, null);
  assert.equal(r.attribution.summary.sessions, 0);
});

test("pipeline: privacy — conversation text never reaches any output", () => {
  const secret = "ULTRA-SECRET-PROMPT-TEXT";
  const lines = corpus(1000).map((l) => (l.startsWith("{") ? `${l.slice(0, -1)},"content":"${secret}","text":"${secret}"}` : l));
  lines.push(`#### ${secret}`);
  const r = run(lines);
  assert.ok(r.stats.events > 0);
  assert.ok(!JSON.stringify(r).includes(secret));
});
