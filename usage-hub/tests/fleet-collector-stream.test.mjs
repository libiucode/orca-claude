// Regression tests: byte-exact fleet collector, streaming JSONL splitter/scanner and
// pricing-table integrity metadata.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";

import { openUsageDb } from "../src/db.mjs";
import {
  HEAD_SIG_BYTES,
  collectUsFleet,
  computeHeadSig,
  fileIdentity,
  isPathInside,
  planResume,
  readIncrementalLines,
  resolveInsideRoot,
} from "../src/fleet-collector.mjs";
import {
  PRICING_VERSION,
  calculateCostUsd,
  getModelRate,
  listPricingRules,
  validatePricingTable,
} from "../src/pricing.mjs";
import { JsonlByteSplitter, scanJsonlFileSync, splitJsonlText } from "../src/stream-parser.mjs";

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "cuh-fcs-"));
test.after(() => fs.rmSync(ROOT, { recursive: true, force: true }));
let seq = 0;
function tmp(name = "t") {
  const d = path.join(ROOT, `${name}-${++seq}`);
  fs.mkdirSync(d, { recursive: true });
  return d;
}

function split(chunks, opts = {}) {
  const sp = new JsonlByteSplitter(opts);
  const out = [];
  const on = (text, s, e) => out.push({ text, s, e });
  for (const c of chunks) sp.push(Buffer.isBuffer(c) ? c : Buffer.from(c, "latin1"), on);
  return { sp, out, on };
}
const texts = (out) => out.map((o) => o.text);
const U = (s) => Buffer.from(s, "utf8");

// ======================================================================
// Pricing integrity
// ======================================================================

test("pricing: PRICING_VERSION is a dated version string", () => {
  assert.match(PRICING_VERSION, /^\d{4}-\d{2}-\d{2}\.\d+$/);
});

test("pricing: validatePricingTable() reports no issues for the shipped table", () => {
  assert.deepEqual(validatePricingTable(), []);
});

test("pricing: every rule's probe model resolves to that rule (no dead / shadowed rules)", () => {
  for (const r of listPricingRules()) {
    assert.equal(getModelRate(r.probe).display, r.display, `${r.display} probe ${r.probe}`);
  }
});

test("pricing: listPricingRules is a detached snapshot without matcher functions", () => {
  const rules = listPricingRules();
  assert.ok(rules.length >= 50);
  for (const r of rules) assert.equal(r.match, undefined);
  rules[1].input = 999;
  assert.notEqual(listPricingRules()[1].input, 999);
});

test("pricing: all rates finite, non-negative, cache read <= input", () => {
  for (const r of listPricingRules()) {
    for (const f of ["input", "output", "cacheRead", "cacheWrite5m", "cacheWrite1h"]) {
      assert.ok(Number.isFinite(r[f]) && r[f] >= 0, `${r.display}.${f}`);
    }
    assert.ok(r.cacheRead <= r.input, r.display);
  }
});

const goodRule = (over = {}) => ({
  match: (m) => m.startsWith("zz-"),
  provider: "other",
  display: "ZZ",
  probe: "zz-1",
  input: 1,
  output: 2,
  cacheRead: 0.1,
  cacheWrite5m: 0,
  cacheWrite1h: 0,
  isFallback: false,
  ...over,
});

test("pricing: validator flags NaN, negative and missing rates", () => {
  const issues = validatePricingTable({ rules: [goodRule({ input: NaN, output: -1, cacheRead: undefined })] });
  assert.ok(issues.some((s) => s.includes("input is not a finite number")));
  assert.ok(issues.some((s) => s.includes("output is negative")));
  assert.ok(issues.some((s) => s.includes("cacheRead is not a finite number")));
});

test("pricing: validator flags dead (shadowed) rules", () => {
  const issues = validatePricingTable({
    rules: [goodRule({ display: "broad", match: (m) => m.startsWith("zz") }), goodRule({ display: "narrow", probe: "zz-narrow" })],
  });
  assert.ok(issues.some((s) => s.includes('"narrow": dead rule')), issues.join("\n"));
});

test("pricing: validator flags duplicate displays, unknown providers, missing probes and bad tiers", () => {
  const issues = validatePricingTable({
    rules: [
      goodRule(),
      goodRule({ match: (m) => m === "zz2", probe: "zz2" }),
      goodRule({ display: "P", provider: "nope", match: (m) => m === "p", probe: "p" }),
      goodRule({ display: "NoProbe", probe: "", match: () => false }),
      goodRule({ display: "Tier", match: (m) => m === "t", probe: "t", longContext: { threshold: 0, input: 0.5, output: 2, cacheRead: 0.1, cacheWrite5m: 0, cacheWrite1h: 0 } }),
    ],
  });
  for (const needle of ["duplicate display", 'unknown provider "nope"', "missing probe", "threshold invalid", "long-context input cheaper"]) {
    assert.ok(issues.some((s) => s.includes(needle)), needle);
  }
});

test("pricing: validator flags Claude cache-write ordering violations", () => {
  const issues = validatePricingTable({ rules: [goodRule({ provider: "claude", cacheWrite5m: 0.5, cacheWrite1h: 0.4 })] });
  assert.ok(issues.some((s) => s.includes("input <= 5m <= 1h")));
});

test("pricing: long-context tiers are never cheaper than base and cost is monotonic across threshold", () => {
  for (const r of listPricingRules()) {
    if (!r.longContext) continue;
    const below = calculateCostUsd({ model: r.probe, inputTokens: r.longContext.threshold }).costUsd;
    const above = calculateCostUsd({ model: r.probe, inputTokens: r.longContext.threshold + 1 }).costUsd;
    assert.ok(above > below, r.display);
  }
});

// ======================================================================
// JsonlByteSplitter
// ======================================================================

test("splitter: LF, CRLF, CR and mixed terminators are equivalent", () => {
  assert.deepEqual(texts(split(["a\nb\r\nc\rd\n"]).out), ["a", "b", "c", "d"]);
});

test("splitter: CR at chunk end followed by LF in next chunk yields no phantom line", () => {
  assert.deepEqual(texts(split(["a\r", "\nb\n"]).out), ["a", "b"]);
});

test("splitter: empty lines and lone terminators are dropped and counted", () => {
  const { out, sp } = split(["\n\n\r\n\r", "x\n\n"]);
  assert.deepEqual(texts(out), ["x"]);
  assert.ok(sp.stats.emptyLines >= 4);
});

test("splitter: a 4-byte emoji split at every byte position decodes intact", () => {
  const line = U('{"e":"😀"}\n');
  for (let cut = 1; cut < line.length; cut++) {
    assert.deepEqual(texts(split([line.subarray(0, cut), line.subarray(cut)]).out), ['{"e":"😀"}'], `cut ${cut}`);
  }
});

test("splitter: CJK text pushed one byte at a time decodes intact", () => {
  const b = U("中文字符测试\n第二行\n");
  const sp = new JsonlByteSplitter();
  const out = [];
  for (let i = 0; i < b.length; i++) sp.push(b.subarray(i, i + 1), (t) => out.push(t));
  assert.deepEqual(out, ["中文字符测试", "第二行"]);
});

test("splitter: BOM at offset 0 stripped even when split across chunks", () => {
  assert.deepEqual(texts(split([Buffer.from([0xef]), Buffer.from([0xbb, 0xbf]), "a\n"]).out), ["a"]);
});

test("splitter: BOM not at file start is preserved (only offset-0 BOM is a BOM)", () => {
  const { out } = split([U("x\n﻿y\n")]);
  assert.deepEqual(texts(out), ["x", "﻿y"]);
});

test("splitter: resuming at a non-zero offset does not strip a leading U+FEFF", () => {
  const { out } = split([U("﻿z\n")], { startOffset: 10 });
  assert.deepEqual(texts(out), ["﻿z"]);
});

test("splitter: reported offsets are exact raw-byte positions", () => {
  const { out } = split([U("ab\r\nµ\n"), U("xyz")]);
  assert.deepEqual(out.map(({ s, e }) => [s, e]), [[0, 2], [4, 6]]);
});

test("splitter: startOffset shifts every reported offset", () => {
  const { out, sp } = split(["a\nbb\n"], { startOffset: 100 });
  assert.deepEqual(out.map(({ s, e }) => [s, e]), [[100, 101], [102, 104]]);
  assert.equal(sp.committedOffset, 105);
});

test("splitter: invalid UTF-8 becomes U+FFFD in text while offsets stay raw", () => {
  const { out, sp } = split([Buffer.from([0x61, 0xff, 0x62, 0x0a, 0x63, 0x0a])]);
  assert.deepEqual(texts(out), ["a�b", "c"]);
  assert.equal(sp.committedOffset, 6);
  assert.deepEqual(out.map(({ s, e }) => [s, e]), [[0, 3], [4, 5]]);
});

test("splitter: truncated multi-byte sequence right before a terminator does not eat the terminator", () => {
  const { out } = split([Buffer.from([0x61, 0xe2, 0x82, 0x0a, 0x62, 0x0a])]);
  assert.deepEqual(texts(out), ["a�", "b"]);
});

test("splitter: partial tail is held, not emitted, until terminator arrives", () => {
  const { sp, out, on } = split(['{"a":', "1"]);
  assert.equal(out.length, 0);
  assert.equal(sp.committedOffset, 0);
  assert.ok(sp.hasPartialLine);
  sp.push(Buffer.from("}\n"), on);
  assert.deepEqual(texts(out), ['{"a":1}']);
  assert.equal(sp.committedOffset, 8);
});

test("splitter: finish() flushes an unterminated final line", () => {
  const { sp, out, on } = split(["a\nlast"]);
  sp.finish(on);
  assert.deepEqual(texts(out), ["a", "last"]);
  assert.equal(sp.committedOffset, 6);
});

test("splitter: oversize line within one chunk is skipped; neighbours survive", () => {
  const { out, sp } = split(["ok1\n" + "x".repeat(50) + "\nok2\n"], { maxLineBytes: 10 });
  assert.deepEqual(texts(out), ["ok1", "ok2"]);
  assert.equal(sp.stats.oversizeLines, 1);
});

test("splitter: oversize line spanning many chunks is never buffered past the limit", () => {
  const sp = new JsonlByteSplitter({ maxLineBytes: 16 });
  const out = [];
  for (let i = 0; i < 100; i++) {
    sp.push(Buffer.from("y".repeat(7)), (t) => out.push(t));
    assert.ok(sp.pendingBytes <= 16);
  }
  sp.push(Buffer.from("\nfine\n"), (t) => out.push(t));
  assert.deepEqual(out, ["fine"]);
  assert.equal(sp.stats.oversizeLines, 1);
});

test("splitter: line of exactly maxLineBytes is kept; one more byte is dropped", () => {
  assert.deepEqual(texts(split(["abcd\nabcde\n"], { maxLineBytes: 4 }).out), ["abcd"]);
  assert.deepEqual(texts(split(["ab", "cd\nab", "cde\n"], { maxLineBytes: 4 }).out), ["abcd"]);
});

test("splitter: skipFirstPartial drops bytes up to the first terminator only", () => {
  const { out, sp } = split(['tail-of-previous"}\n{"x":1}\n'], { skipFirstPartial: true });
  assert.deepEqual(texts(out), ['{"x":1}']);
  assert.ok(sp.stats.skippedPartialBytes > 0);
});

test("splitter: resumeOffset advances past an unterminated oversize line", () => {
  const { sp } = split(["ok\n" + "z".repeat(40)], { maxLineBytes: 8 });
  assert.equal(sp.committedOffset, 3);
  assert.equal(sp.resumeOffset, 43);
});

test("splitter: finish() while skipping an oversize tail emits nothing", () => {
  const { sp, out, on } = split(["z".repeat(40)], { maxLineBytes: 8 });
  sp.finish(on);
  assert.equal(out.length, 0);
});

test("splitter: empty input and empty chunks are no-ops", () => {
  const { sp, out } = split(["", "", ""]);
  assert.equal(out.length, 0);
  assert.equal(sp.committedOffset, 0);
});

test("splitter: matches splitJsonlText on a mixed-terminator multi-byte document", () => {
  const doc = U("﻿{\"a\":\"é\"}\r\n\r\n{\"b\":\"😀\"}\r{\"c\":1}\n\n{\"d\":\"中\"}");
  const { sp, out, on } = split([doc.subarray(0, 5), doc.subarray(5, 17), doc.subarray(17)]);
  sp.finish(on);
  assert.deepEqual(texts(out), splitJsonlText(doc.toString("utf8")));
});

// ======================================================================
// scanJsonlFileSync
// ======================================================================

function writeFile(name, data) {
  const fp = path.join(tmp("scan"), name);
  fs.writeFileSync(fp, data);
  return fp;
}

test("scan: incremental mode leaves a half-written tail for the next pass", () => {
  const fp = writeFile("a.jsonl", '{"a":1}\n{"b":');
  const lines = [];
  const r = scanJsonlFileSync(fp, { onLine: (l) => lines.push(l) });
  assert.deepEqual(lines, ['{"a":1}']);
  assert.equal(r.resumeOffset, 8);
  assert.equal(r.partialTailBytes, 5);
  fs.appendFileSync(fp, "2}\n");
  const more = [];
  scanJsonlFileSync(fp, { start: r.resumeOffset, onLine: (l) => more.push(l) });
  assert.deepEqual(more, ['{"b":2}']);
});

test("scan: final mode emits the trailing unterminated line", () => {
  const fp = writeFile("b.jsonl", "x\ny");
  const lines = [];
  const r = scanJsonlFileSync(fp, { final: true, onLine: (l) => lines.push(l) });
  assert.deepEqual(lines, ["x", "y"]);
  assert.equal(r.resumeOffset, 3);
});

test("scan: resuming mid-line skips the torn fragment instead of parsing it", () => {
  const fp = writeFile("c.jsonl", '{"outer":{"usage":{"input_tokens":5}}}\n{"ok":1}\n');
  const lines = [];
  const r = scanJsonlFileSync(fp, { start: 9, onLine: (l) => lines.push(l) });
  assert.equal(r.skippedFirstPartial, true);
  assert.deepEqual(lines, ['{"ok":1}']);
});

test("scan: resuming right after CR treats the next byte as a line start", () => {
  const fp = writeFile("d.jsonl", "a\r\nb\n");
  const lines = [];
  const r = scanJsonlFileSync(fp, { start: 2, onLine: (l) => lines.push(l) });
  assert.equal(r.skippedFirstPartial, false);
  assert.deepEqual(lines, ["b"]);
});

test("scan: start beyond EOF clamps and reads nothing", () => {
  const fp = writeFile("e.jsonl", "a\n");
  const r = scanJsonlFileSync(fp, { start: 999 });
  assert.equal(r.bytesRead, 0);
  assert.equal(r.resumeOffset, 2);
});

test("scan: maxBytes window commits only through the last terminator inside it", () => {
  const fp = writeFile("f.jsonl", "aaaa\nbbbb\ncccc\n");
  const lines = [];
  const r = scanJsonlFileSync(fp, { maxBytes: 12, onLine: (l) => lines.push(l) });
  assert.deepEqual(lines, ["aaaa", "bbbb"]);
  assert.equal(r.resumeOffset, 10);
  assert.equal(r.eof, false);
});

test("scan: tiny chunk sizes produce identical lines", () => {
  const data = U("第一\r\n😀😀\n�\rlast\n");
  const fp = writeFile("g.jsonl", data);
  for (const chunkBytes of [1, 2, 3, 5, 64]) {
    const lines = [];
    scanJsonlFileSync(fp, { chunkBytes, onLine: (l) => lines.push(l) });
    assert.deepEqual(lines, ["第一", "😀😀", "�", "last"], `chunk ${chunkBytes}`);
  }
});

test("scan: refuses to follow a symlink path (O_NOFOLLOW)", () => {
  const real = writeFile("real.jsonl", "a\n");
  const link = path.join(path.dirname(real), "link.jsonl");
  fs.symlinkSync(real, link);
  assert.throws(() => scanJsonlFileSync(link), (e) => e.code === "ELOOP" || e.code === "EMLINK");
});

test("scan: accepts an already-open fd and leaves it open", () => {
  const fp = writeFile("h.jsonl", "a\nb\n");
  const fd = fs.openSync(fp, "r");
  try {
    const lines = [];
    scanJsonlFileSync(fd, { onLine: (l) => lines.push(l) });
    assert.deepEqual(lines, ["a", "b"]);
    assert.ok(fs.fstatSync(fd).isFile());
  } finally {
    fs.closeSync(fd);
  }
});

test("scan: oversize unterminated tail advances resumeOffset; next resume skips the rest", () => {
  const fp = writeFile("i.jsonl", "ok\n" + "q".repeat(100));
  const r1 = scanJsonlFileSync(fp, { maxLineBytes: 10 });
  assert.equal(r1.resumeOffset, 103);
  fs.appendFileSync(fp, "qqq\nafter\n");
  const lines = [];
  const r2 = scanJsonlFileSync(fp, { start: r1.resumeOffset, maxLineBytes: 10, onLine: (l) => lines.push(l) });
  assert.equal(r2.skippedFirstPartial, true);
  assert.deepEqual(lines, ["after"]);
});

// ======================================================================
// fleet-collector helpers
// ======================================================================

test("helpers: isPathInside handles equal, nested, sibling-prefix and parent paths", () => {
  assert.equal(isPathInside("/a/b", "/a/b"), true);
  assert.equal(isPathInside("/a/b/c", "/a/b"), true);
  assert.equal(isPathInside("/a/bc", "/a/b"), false);
  assert.equal(isPathInside("/a", "/a/b"), false);
  assert.equal(isPathInside("/a/b/../../etc", "/a/b"), false);
});

test("helpers: resolveInsideRoot rejects symlinks escaping the root and missing paths", () => {
  const root = tmp("root");
  const outside = tmp("outside");
  fs.writeFileSync(path.join(outside, "secret"), "x");
  fs.symlinkSync(outside, path.join(root, "esc"));
  fs.mkdirSync(path.join(root, "in"));
  const rootReal = fs.realpathSync(root);
  assert.equal(resolveInsideRoot(path.join(root, "esc", "secret"), rootReal), null);
  assert.equal(resolveInsideRoot(path.join(root, "missing"), rootReal), null);
  assert.equal(resolveInsideRoot(path.join(root, "in"), rootReal), path.join(rootReal, "in"));
});

test("helpers: fileIdentity is dev:ino and changes on recreate", () => {
  const fp = writeFile("id.jsonl", "a\n");
  const a = fileIdentity(fs.statSync(fp));
  assert.match(a, /^\d+:\d+$/);
  fs.renameSync(fp, `${fp}.1`);
  fs.writeFileSync(fp, "a\n");
  assert.notEqual(fileIdentity(fs.statSync(fp)), a);
});

test("helpers: computeHeadSig covers min(len, HEAD_SIG_BYTES) and detects changes", () => {
  const fp = writeFile("sig.jsonl", "x".repeat(HEAD_SIG_BYTES + 100));
  const fd = fs.openSync(fp, "r");
  try {
    assert.equal(computeHeadSig(fd, 0), "");
    assert.match(computeHeadSig(fd, 10), /^10:[0-9a-f]{32}$/);
    assert.match(computeHeadSig(fd, 1e9), new RegExp(`^${HEAD_SIG_BYTES}:`));
    assert.equal(computeHeadSig(fd, 10), computeHeadSig(fd, 10));
  } finally {
    fs.closeSync(fd);
  }
  const fp2 = writeFile("sig2.jsonl", "y" + "x".repeat(20));
  const fd2 = fs.openSync(fp2, "r");
  const fd1 = fs.openSync(fp, "r");
  try {
    assert.notEqual(computeHeadSig(fd1, 10), computeHeadSig(fd2, 10));
  } finally {
    fs.closeSync(fd1);
    fs.closeSync(fd2);
  }
});

test("helpers: planResume distinguishes new / resume / rotated / truncated / rewritten", () => {
  const fp = writeFile("plan.jsonl", "line-one\nline-two\n");
  const fd = fs.openSync(fp, "r");
  try {
    const st = fs.fstatSync(fd);
    const sig = computeHeadSig(fd, 9);
    assert.deepEqual(planResume(fd, st, null), { start: 0, reason: "new" });
    assert.deepEqual(planResume(fd, st, { byte_offset: 9, file_id: fileIdentity(st), head_sig: sig }), { start: 9, reason: "resume" });
    assert.equal(planResume(fd, st, { byte_offset: 9, file_id: "0:0", head_sig: sig }).reason, "rotated");
    assert.equal(planResume(fd, st, { byte_offset: 999, file_id: fileIdentity(st), head_sig: "" }).reason, "truncated");
    assert.equal(planResume(fd, st, { byte_offset: 9, file_id: fileIdentity(st), head_sig: "9:deadbeef" }).reason, "rewritten");
    // legacy cursor without identity columns just resumes
    assert.deepEqual(planResume(fd, st, { byte_offset: 9 }), { start: 9, reason: "resume" });
  } finally {
    fs.closeSync(fd);
  }
});

test("helpers: readIncrementalLines offset is exact with invalid UTF-8 (regression: decoded-length drift)", () => {
  const data = Buffer.concat([Buffer.from('{"a":"'), Buffer.from([0xff, 0xfe, 0xc3]), Buffer.from('"}\n{"b":1}\n{"c":')]);
  const fp = writeFile("bad.jsonl", data);
  const r = readIncrementalLines(fp, 0);
  assert.equal(r.lines.length, 2);
  assert.equal(r.nextOffset, data.lastIndexOf(0x0a) + 1);
  assert.ok(r.nextOffset <= r.size);
});

test("helpers: readIncrementalLines never splits a multi-byte char at the tail", () => {
  const full = U('{"t":"😀"}\n');
  const fp = writeFile("mb.jsonl", Buffer.concat([U('{"a":1}\n'), full.subarray(0, 8)]));
  const r = readIncrementalLines(fp, 0);
  assert.deepEqual(r.lines, ['{"a":1}']);
  fs.appendFileSync(fp, full.subarray(8));
  assert.deepEqual(readIncrementalLines(fp, r.nextOffset).lines, ['{"t":"😀"}']);
});

test("helpers: readIncrementalLines resets to 0 when start exceeds a truncated file", () => {
  const fp = writeFile("tr.jsonl", "a\n");
  assert.deepEqual(readIncrementalLines(fp, 500).lines, ["a"]);
});

// ======================================================================
// collectUsFleet integration
// ======================================================================

function row(id, { text = "hello", input = 10 } = {}) {
  return (
    JSON.stringify({
      type: "assistant",
      timestamp: "2026-12-15T01:00:00Z",
      requestId: `req_${id}`,
      cwd: "/home/coder/workspaces/fleetproj",
      message: { id: `msg_${id}`, model: "claude-opus-4-5", content: [{ type: "text", text }], usage: { input_tokens: input, output_tokens: 5 } },
    }) + "\n"
  );
}

function fleet(nInstances = 1) {
  const root = tmp("fleet");
  const inst = path.join(root, "instances");
  const state = path.join(root, "state");
  fs.mkdirSync(state, { recursive: true });
  const projDirs = [];
  for (let i = 1; i <= nInstances; i++) {
    const home = path.join(inst, `claude-${i}`, "home");
    const pd = path.join(home, ".claude", "projects", "-home-coder-workspaces-fleetproj");
    fs.mkdirSync(pd, { recursive: true });
    fs.writeFileSync(path.join(home, ".claude.json"), JSON.stringify({ oauthAccount: { emailAddress: `n${i}@example.invalid` } }));
    projDirs.push(pd);
  }
  const store = openUsageDb(path.join(root, "u.db"));
  const run = (opts = {}) => collectUsFleet(store, { instancesDir: inst, stateDir: state, ...opts });
  const count = () => store.db.prepare("SELECT COUNT(*) AS n FROM usage_events").get().n;
  return { root, inst, state, projDirs, pd: projDirs[0], store, run, count };
}

function withFleet(n, fn) {
  const f = fleet(n);
  try {
    fn(f);
  } finally {
    f.store.close();
  }
}

const rows = (from, to, opts) => Array.from({ length: to - from }, (_, k) => row(from + k, opts)).join("");

test("collector: full ingest stores exact cursor plus file identity and head signature", () => {
  withFleet(1, ({ pd, run, count, store }) => {
    const fp = path.join(pd, "s1.jsonl");
    fs.writeFileSync(fp, rows(0, 5));
    const rep = run();
    assert.equal(rep.events_ingested, 5);
    assert.equal(count(), 5);
    const cur = store.getFileCursor(fp);
    assert.equal(cur.byte_offset, fs.statSync(fp).size);
    assert.equal(cur.file_id, fileIdentity(fs.statSync(fp)));
    assert.match(cur.head_sig, /^\d+:[0-9a-f]{32}$/);
  });
});

test("collector: unchanged second pass scans zero files", () => {
  withFleet(1, ({ pd, run }) => {
    fs.writeFileSync(path.join(pd, "s.jsonl"), rows(0, 3));
    run();
    const rep = run();
    assert.equal(rep.files_scanned, 0);
    assert.equal(rep.events_ingested, 0);
  });
});

test("collector: invalid UTF-8 no longer makes every pass re-read the file (regression)", () => {
  withFleet(1, ({ pd, run, store }) => {
    const fp = path.join(pd, "bad.jsonl");
    const bad = Buffer.from(row(1, { text: "BADBYTE" }));
    bad[bad.indexOf("BADBYTE")] = 0xff;
    fs.writeFileSync(fp, Buffer.concat([bad, Buffer.from(rows(2, 6))]));
    run();
    assert.equal(store.getFileCursor(fp).byte_offset, fs.statSync(fp).size);
    for (let i = 0; i < 3; i++) {
      const rep = run();
      assert.equal(rep.files_scanned, 0, `pass ${i}`);
      assert.equal(rep.files_truncated, 0);
    }
  });
});

test("collector: appends after invalid UTF-8 rows are ingested exactly (no lost events)", () => {
  withFleet(1, ({ pd, run, count }) => {
    const fp = path.join(pd, "bad2.jsonl");
    const bads = [];
    for (let i = 0; i < 10; i++) {
      const b = Buffer.from(row(i, { text: "XXXX" }));
      b[b.indexOf("XXXX")] = 0xc3;
      bads.push(b);
    }
    fs.writeFileSync(fp, Buffer.concat(bads));
    run();
    fs.appendFileSync(fp, rows(10, 15));
    const rep = run();
    assert.equal(rep.events_ingested, 5);
    assert.equal(count(), 15);
  });
});

test("collector: half-written trailing line is ingested exactly once after completion", () => {
  withFleet(1, ({ pd, run, count }) => {
    const fp = path.join(pd, "tail.jsonl");
    const r3 = row(3);
    fs.writeFileSync(fp, rows(0, 3) + r3.slice(0, 40));
    assert.equal(run().events_ingested, 3);
    fs.appendFileSync(fp, r3.slice(40));
    assert.equal(run().events_ingested, 1);
    assert.equal(run().files_scanned, 0);
    assert.equal(count(), 4);
  });
});

test("collector: multi-byte character split by the writer is never torn", () => {
  withFleet(1, ({ pd, run, store }) => {
    const fp = path.join(pd, "mb.jsonl");
    const full = Buffer.from(row(1, { text: "中文😀" }));
    const cut = full.indexOf(Buffer.from("😀")) + 2;
    fs.writeFileSync(fp, full.subarray(0, cut));
    assert.equal(run().events_ingested, 0);
    fs.appendFileSync(fp, full.subarray(cut));
    assert.equal(run().events_ingested, 1);
    assert.equal(store.getFileCursor(fp).byte_offset, full.length);
  });
});

test("collector: truncation resets the cursor and ingests the new content", () => {
  withFleet(1, ({ pd, run, count }) => {
    const fp = path.join(pd, "t.jsonl");
    fs.writeFileSync(fp, rows(0, 10));
    run();
    fs.writeFileSync(fp, rows(100, 102));
    const rep = run();
    assert.equal(rep.files_truncated + rep.files_rewritten, 1);
    assert.equal(rep.events_ingested, 2);
    assert.equal(count(), 12);
  });
});

test("collector: inode rotation (rename + recreate larger) is detected and read from 0", () => {
  withFleet(1, ({ pd, run, count }) => {
    const fp = path.join(pd, "r.jsonl");
    fs.writeFileSync(fp, rows(0, 2));
    run();
    fs.renameSync(fp, path.join(pd, "r.jsonl.1"));
    fs.writeFileSync(fp, rows(50, 60));
    const rep = run();
    assert.equal(rep.files_rotated, 1);
    assert.equal(rep.events_ingested, 10);
    assert.equal(count(), 12);
  });
});

test("collector: copy-truncate rewrite in place (same inode, longer, different head) is detected", () => {
  withFleet(1, ({ pd, run, count }) => {
    const fp = path.join(pd, "ct.jsonl");
    fs.writeFileSync(fp, rows(0, 2));
    run();
    const ino = fs.statSync(fp).ino;
    fs.writeFileSync(fp, rows(200, 210));
    assert.equal(fs.statSync(fp).ino, ino);
    const rep = run();
    assert.equal(rep.files_rewritten, 1);
    assert.equal(rep.events_ingested, 10);
    assert.equal(count(), 12);
  });
});

test("collector: symlinked .jsonl file is never read", () => {
  withFleet(1, ({ root, pd, run, count }) => {
    const outside = path.join(root, "host-secret.jsonl");
    fs.writeFileSync(outside, rows(0, 3));
    fs.symlinkSync(outside, path.join(pd, "evil.jsonl"));
    run();
    assert.equal(count(), 0);
  });
});

test("collector: symlinked project subdirectory pointing outside is not walked", () => {
  withFleet(1, ({ root, pd, run, count }) => {
    const outsideDir = tmp("outside-proj");
    fs.writeFileSync(path.join(outsideDir, "x.jsonl"), rows(0, 3));
    fs.symlinkSync(outsideDir, path.join(path.dirname(pd), "linked-proj"));
    run();
    assert.equal(count(), 0);
  });
});

test("collector: symlinked home/.claude/projects escaping the instance is refused", () => {
  withFleet(1, ({ inst, run, count }) => {
    const outsideDir = tmp("outside-projects");
    fs.mkdirSync(path.join(outsideDir, "p"));
    fs.writeFileSync(path.join(outsideDir, "p", "x.jsonl"), rows(0, 3));
    const home = path.join(inst, "claude-1", "home");
    fs.rmSync(path.join(home, ".claude", "projects"), { recursive: true });
    fs.symlinkSync(outsideDir, path.join(home, ".claude", "projects"));
    const rep = run();
    assert.equal(count(), 0);
    assert.equal(rep.files_unsafe, 1);
  });
});

test("collector: symlinked instance home is refused", () => {
  withFleet(1, ({ inst, run, count }) => {
    const outsideHome = tmp("outside-home");
    fs.mkdirSync(path.join(outsideHome, ".claude", "projects", "p"), { recursive: true });
    fs.writeFileSync(path.join(outsideHome, ".claude", "projects", "p", "x.jsonl"), rows(0, 3));
    fs.mkdirSync(path.join(inst, "claude-2"));
    fs.symlinkSync(outsideHome, path.join(inst, "claude-2", "home"));
    run();
    assert.equal(count(), 0);
  });
});

test("collector: files above maxFileBytes are skipped and reported", () => {
  withFleet(1, ({ pd, run, count }) => {
    fs.writeFileSync(path.join(pd, "huge.jsonl"), rows(0, 50));
    fs.writeFileSync(path.join(pd, "small.jsonl"), rows(100, 101));
    const rep = run({ limits: { maxFileBytes: 2000 } });
    assert.equal(rep.files_oversize, 1);
    assert.equal(count(), 1);
  });
});

test("collector: small maxIncrementBytes needs several passes but loses and duplicates nothing", () => {
  withFleet(1, ({ pd, run, count }) => {
    fs.writeFileSync(path.join(pd, "big.jsonl"), rows(0, 40));
    let passes = 0;
    while (passes < 100) {
      passes++;
      const rep = run({ limits: { maxIncrementBytes: 1500 } });
      if (rep.files_scanned === 0) break;
    }
    assert.ok(passes > 5);
    assert.equal(count(), 40);
  });
});

test("collector: oversize lines are skipped and counted; following lines ingested", () => {
  withFleet(1, ({ pd, run, count }) => {
    fs.writeFileSync(path.join(pd, "o.jsonl"), row(0) + row(1, { text: "w".repeat(5000) }) + row(2));
    const rep = run({ limits: { maxLineBytes: 2000 } });
    assert.equal(rep.oversize_lines, 1);
    assert.equal(count(), 2);
  });
});

test("collector: CRLF and CR-terminated files ingest every row", () => {
  withFleet(1, ({ pd, run, count }) => {
    fs.writeFileSync(path.join(pd, "crlf.jsonl"), rows(0, 3).replace(/\n/g, "\r\n"));
    fs.writeFileSync(path.join(pd, "cr.jsonl"), rows(10, 13).replace(/\n/g, "\r"));
    run();
    assert.equal(count(), 6);
  });
});

test("collector: BOM-prefixed file ingests its first row", () => {
  withFleet(1, ({ pd, run, count }) => {
    fs.writeFileSync(path.join(pd, "bom.jsonl"), "﻿" + rows(0, 2));
    run();
    assert.equal(count(), 2);
  });
});

test("collector: legacy cursor without identity columns continues from its offset", () => {
  withFleet(1, ({ pd, run, count, store }) => {
    const fp = path.join(pd, "legacy.jsonl");
    const first = rows(0, 3);
    fs.writeFileSync(fp, first + rows(3, 5));
    store.setFileCursor(fp, Buffer.byteLength(first), 0, Buffer.byteLength(first));
    const rep = run();
    assert.equal(rep.events_ingested, 2);
    assert.equal(count(), 2);
    assert.ok(store.getFileCursor(fp).file_id);
  });
});

test("collector: legacy cursor pointing mid-line skips the fragment safely", () => {
  withFleet(1, ({ pd, run, count, store }) => {
    const fp = path.join(pd, "mid.jsonl");
    fs.writeFileSync(fp, rows(0, 4));
    store.setFileCursor(fp, 20, 0, 0);
    run();
    assert.equal(count(), 3);
  });
});

test("collector: fullRescan re-reads everything; dedup keeps totals stable", () => {
  withFleet(1, ({ pd, run, count }) => {
    fs.writeFileSync(path.join(pd, "f.jsonl"), rows(0, 7));
    run();
    const rep = run({ fullRescan: true });
    assert.equal(rep.files_scanned, 1);
    assert.equal(count(), 7);
  });
});

test("collector: duplicate streaming rows across files dedupe to one event", () => {
  withFleet(1, ({ pd, run, count }) => {
    fs.writeFileSync(path.join(pd, "a.jsonl"), row(1) + row(1) + row(2));
    fs.writeFileSync(path.join(pd, "b.jsonl"), row(2));
    run();
    assert.equal(count(), 2);
  });
});

test("collector: multiple instances each attribute events to their own device", () => {
  withFleet(3, ({ projDirs, run, store }) => {
    projDirs.forEach((pd, i) => fs.writeFileSync(path.join(pd, "s.jsonl"), rows(i * 100, i * 100 + 2)));
    run();
    const devs = store.db.prepare("SELECT device_id, COUNT(*) AS n FROM usage_events GROUP BY device_id ORDER BY device_id").all();
    assert.deepEqual(devs.map((d) => [d.device_id, d.n]), [["us-claude-1", 2], ["us-claude-2", 2], ["us-claude-3", 2]]);
  });
});

test("collector: missing instancesDir is reported as skipped", () => {
  withFleet(1, ({ store }) => {
    const rep = collectUsFleet(store, { instancesDir: path.join(ROOT, "does-not-exist") });
    assert.equal(rep.skipped, true);
  });
});

test("collector: report exposes byte and safety counters", () => {
  withFleet(1, ({ pd, run }) => {
    fs.writeFileSync(path.join(pd, "s.jsonl"), rows(0, 2));
    const rep = run();
    for (const k of ["files_rotated", "files_truncated", "files_rewritten", "files_unsafe", "files_oversize", "oversize_lines", "bytes_read"]) {
      assert.equal(typeof rep[k], "number", k);
    }
    assert.ok(rep.bytes_read > 0);
  });
});

test("collector: prompt text in rows never reaches the database", () => {
  withFleet(1, ({ pd, run, store }) => {
    fs.writeFileSync(path.join(pd, "p.jsonl"), row(1, { text: "SECRET_PROMPT_DO_NOT_STORE" }));
    run();
    const dump = JSON.stringify(store.db.prepare("SELECT * FROM usage_events").all());
    assert.equal(dump.includes("SECRET_PROMPT_DO_NOT_STORE"), false);
  });
});

test("db: opening a pre-migration database adds cursor identity columns and keeps rows", () => {
  const dir = tmp("mig");
  const dbPath = path.join(dir, "old.db");
  const raw = new DatabaseSync(dbPath);
  raw.exec(`CREATE TABLE file_cursors (file_path TEXT PRIMARY KEY, byte_offset INTEGER NOT NULL DEFAULT 0, mtime_ms INTEGER NOT NULL DEFAULT 0, size_bytes INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL)`);
  raw.prepare("INSERT INTO file_cursors VALUES (?, ?, ?, ?, ?)").run("/x.jsonl", 42, 1, 42, 1);
  raw.close();
  const store = openUsageDb(dbPath);
  try {
    const cur = store.getFileCursor("/x.jsonl");
    assert.equal(cur.byte_offset, 42);
    assert.equal(cur.file_id, "");
    assert.equal(cur.head_sig, "");
    store.setFileCursor("/x.jsonl", 50, 2, 50, { fileId: "1:2", headSig: "3:abc" });
    assert.equal(store.getFileCursor("/x.jsonl").file_id, "1:2");
  } finally {
    store.close();
  }
});
