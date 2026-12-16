// Differential fuzz: streaming byte scanner (src/stream-parser.mjs) vs whole-file decode+split
// must produce field-for-field identical events and dedup keys for every vendor parser,
// at every chunk size, on 10,000 seeded adversarial multi-vendor samples.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  DEFAULT_CHUNK_BYTES,
  JsonlByteSplitter,
  STREAM_VENDORS,
  createVendorLineParser,
  parseJsonlFileStream,
  parseJsonlWhole,
  scanJsonlFile,
  scanJsonlFileSync,
  splitJsonlText,
} from "../src/stream-parser.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC_DIR = path.resolve(__dirname, "..", "src");
const SEED = 0x5eed2026;
const SAMPLES = 10_000;
const MAX_LINE = 4096; // normal samples are < 1300 raw bytes, oversize ones > 4096 raw bytes
const CTX = { deviceId: "diff", deviceName: "diff", fallbackTs: Date.parse("2026-12-15T00:00:00Z"), conversationId: "conv", sessionId: "sess" };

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

const NUMS = [0, 1, 7, 123, 4096, -1, -99999, 1.5, 1e6, 1e11, 1e12, 1e308, "42", "1e3", "x", true, null, [5], { n: 1 }];
const IDS = ["a", "b", "c", "__proto__", "constructor", "toString", "hasOwnProperty", "é😀", 0, 12, { x: 1 }, [], null];
const TEXT = ["ascii", "多字节中文", "emoji 😀🚀", "mixé", "\u2028sep", "tab\tq\"uote\\", "\uFFFD"];
const TERMS = ["\n", "\r\n", "\r", "\n\n", "\r\r\n"];

function genSamples(n, seed) {
  const rnd = mulberry32(seed);
  const pick = (a) => a[Math.floor(rnd() * a.length)];
  const kinds = { claude: 0, codex: 0, agy: 0, magpie: 0, junk: 0, dup: 0, truncated: 0, invalidUtf8: 0, oversize: 0, proto: 0 };
  const lines = [];
  for (let i = 0; i < n; i++) {
    const r = rnd();
    let obj;
    if (r < 0.32) {
      kinds.claude++;
      obj = {
        type: "assistant",
        requestId: pick(IDS),
        sessionId: pick(IDS),
        uuid: `u${i}`,
        timestamp: rnd() < 0.8 ? new Date(Date.parse("2026-12-01T00:00:00Z") + Math.floor(rnd() * 1e9)).toISOString() : pick(NUMS),
        cwd: pick(["/home/coder/workspaces/p", "/Users/alice", "C:\\Users\\bob\\x", "/tmp/s", null]),
        message: {
          id: pick(IDS),
          model: pick(["claude-opus-4-5", "claude-sonnet-4-5[1m]", "us.anthropic.claude-3-haiku-20240307-v1:0", "unknown", 5]),
          content: [{ type: "text", text: pick(TEXT) }],
          usage: {
            input_tokens: pick(NUMS),
            output_tokens: pick(NUMS),
            cache_read_input_tokens: pick(NUMS),
            cache_creation_input_tokens: pick(NUMS),
            cache_creation: { ephemeral_5m_input_tokens: pick(NUMS), ephemeral_1h_input_tokens: pick(NUMS) },
          },
        },
      };
    } else if (r < 0.55) {
      kinds.codex++;
      const t = rnd();
      if (t < 0.15) obj = { type: "session_meta", payload: { id: pick(IDS), cwd: pick(["/srv/x", "/tmp/y"]), model: "gpt-5.4" } };
      else if (t < 0.3) obj = { type: "turn_context", payload: { turn_id: pick(IDS), model: pick(["gpt-5.4", "o3-pro", { m: 1 }]) } };
      else if (t < 0.75)
        obj = {
          type: "token_usage_record",
          timestamp: pick(["2026-12-15T01:00:00Z", 1734000000, "bad"]),
          payload: { response_id: pick([`r${i}`, `r${i % 50}`, ...IDS]), turn_id: pick(IDS), usage: { input_tokens: pick(NUMS), cached_input_tokens: pick(NUMS), output_tokens: pick(NUMS) } },
        };
      else
        obj = {
          type: "event_msg",
          payload: { type: "token_count", info: { total_token_usage: { total_tokens: pick(NUMS), output_tokens: pick(NUMS) }, last_token_usage: { input_tokens: pick(NUMS), output_tokens: pick(NUMS) } } },
        };
    } else if (r < 0.72) {
      kinds.agy++;
      obj = { type: pick(IDS), step_index: pick([i, i % 40, ...IDS]), created_at: "2026-12-15T02:00:00Z", model: pick(["gemini-3-pro", "", { a: 1 }]), input_tokens: pick(NUMS), output_tokens: pick(NUMS), cache_read_tokens: pick(NUMS), content: pick(TEXT) };
    } else if (r < 0.84) {
      kinds.magpie++;
      obj = { t: pick(["2026-12-15T03:00:00Z", 1734000000, 1734000000000, "x"]), agent: pick(["kimi", "claude", "opencode", { a: 1 }]), model: pick(["kimi-k2", "glm-4.6"]), in: pick(NUMS), out: pick(NUMS), cache_read: pick(NUMS) };
    } else if (r < 0.88) {
      kinds.proto++;
      // prototype-pollution shaped payloads
      lines.push(Buffer.from(pick([
        '{"__proto__":{"polluted":1},"message":{"usage":{"input_tokens":5},"id":"pp"},"requestId":"pp"}',
        '{"type":"turn_context","payload":{"turn_id":"__proto__","model":"gpt-5.4"}}',
        '{"type":"token_usage_record","payload":{"turn_id":"constructor","usage":{"input_tokens":9}}}',
        '{"constructor":{"prototype":{"x":1}},"input_tokens":3,"step_index":"__proto__"}',
      ])));
      continue;
    } else if (r < 0.91) {
      kinds.junk++;
      lines.push(Buffer.from(pick(["", "   ", "null", "[]", "{", "}", '{"usage"', "not json", '"usage"', "{}", "\t{\"in\":1}"])));
      continue;
    } else if (r < 0.94 && lines.length) {
      kinds.dup++;
      lines.push(lines[Math.floor(rnd() * lines.length)]);
      continue;
    } else if (r < 0.995) {
      kinds.truncated++;
      const src = Buffer.from(JSON.stringify({ type: "assistant", requestId: `t${i}`, message: { id: `t${i}`, usage: { input_tokens: 10, output_tokens: 3 }, content: pick(TEXT) } }));
      lines.push(src.subarray(0, 1 + Math.floor(rnd() * (src.length - 1))));
      continue;
    } else {
      kinds.oversize++;
      lines.push(Buffer.from(JSON.stringify({ type: "assistant", requestId: `big${i}`, message: { id: `big${i}`, usage: { input_tokens: 1 }, content: "多".repeat(2000 + Math.floor(rnd() * 3000)) } })));
      continue;
    }
    let buf = Buffer.from(JSON.stringify(obj));
    if (rnd() < 0.06) {
      kinds.invalidUtf8++;
      // inject invalid / truncated UTF-8 sequences at a random position
      const bad = pick([[0xff], [0xc3], [0xe2, 0x82], [0xf0, 0x9f, 0x98], [0xed, 0xa0, 0x80], [0xc0, 0xaf]]);
      const at = Math.floor(rnd() * buf.length);
      buf = Buffer.concat([buf.subarray(0, at), Buffer.from(bad), buf.subarray(at)]);
    }
    lines.push(buf);
  }
  return { lines, kinds };
}

function assemble(lines, seed, { bom = true } = {}) {
  const rnd = mulberry32(seed ^ 0xabc);
  const parts = bom ? [Buffer.from([0xef, 0xbb, 0xbf])] : [];
  for (const l of lines) {
    parts.push(l);
    parts.push(Buffer.from(TERMS[Math.floor(rnd() * TERMS.length)]));
  }
  // final line without terminator
  parts.push(Buffer.from('{"type":"assistant","requestId":"tail","message":{"id":"tail","usage":{"input_tokens":77}}}'));
  return Buffer.concat(parts);
}

function streamEventsFromBuffer(buf, vendor, chunkSizer) {
  const parse = createVendorLineParser(vendor, { ...CTX });
  const sp = new JsonlByteSplitter({ maxLineBytes: MAX_LINE });
  const events = [];
  const onLine = (line) => {
    const ev = parse(line);
    if (ev) events.push(ev);
  };
  let i = 0;
  while (i < buf.length) {
    const n = Math.max(1, chunkSizer());
    sp.push(buf.subarray(i, i + n), onLine);
    i += n;
  }
  sp.finish(onLine);
  return { events, stats: sp.stats };
}

const corpus = genSamples(SAMPLES, SEED);
const BUF = assemble(corpus.lines, SEED);
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cuh-diff-"));
const FILE = path.join(tmpDir, "mixed.jsonl");
fs.writeFileSync(FILE, BUF);
test.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

const wholeByVendor = Object.fromEntries(STREAM_VENDORS.map((v) => [v, parseJsonlWhole(BUF, v, { ...CTX }, { maxLineBytes: MAX_LINE })]));

test("corpus: 10,000 seeded adversarial samples cover every adversarial class", () => {
  assert.equal(corpus.lines.length, SAMPLES);
  for (const [k, v] of Object.entries(corpus.kinds)) assert.ok(v > 0, `class ${k} present (${v})`);
  assert.ok(corpus.kinds.invalidUtf8 >= 100, `invalid utf8 ${corpus.kinds.invalidUtf8}`);
  assert.ok(corpus.kinds.oversize >= 20, `oversize ${corpus.kinds.oversize}`);
  assert.ok(BUF.length > 64 * 1024 * 10, "spans many 64 KiB chunks");
});

test("whole-file reference produces events for every vendor (non-vacuous differential)", () => {
  for (const v of STREAM_VENDORS) assert.ok(wholeByVendor[v].length > 100, `${v}: ${wholeByVendor[v].length}`);
});

const CHUNKINGS = {
  "64KiB file reads": null,
  "1 byte": () => 1,
  "2 bytes": () => 2,
  "3 bytes": () => 3,
  "7 bytes": () => 7,
  "4093 bytes (prime)": () => 4093,
  "65535 bytes": () => 65535,
  "65537 bytes": () => 65537,
  "seeded random 1..9000": (() => {
    const r = mulberry32(99);
    return () => 1 + Math.floor(r() * 9000);
  })(),
};

for (const vendor of STREAM_VENDORS) {
  for (const [name, sizer] of Object.entries(CHUNKINGS)) {
    test(`differential ${vendor} @ ${name}: stream == whole, field for field`, () => {
      let events;
      if (sizer === null) {
        events = parseJsonlFileStream(FILE, vendor, { ...CTX }, { maxLineBytes: MAX_LINE, chunkBytes: DEFAULT_CHUNK_BYTES }).events;
      } else if (name === "1 byte" || name === "2 bytes" || name === "3 bytes") {
        // byte-granular chunking is slow on the full corpus: use the first ~400 KiB prefix (cut at a terminator)
        const cut = BUF.indexOf(0x0a, 400 * 1024) + 1;
        const prefix = BUF.subarray(0, cut);
        events = streamEventsFromBuffer(prefix, vendor, sizer).events;
        assert.deepStrictEqual(events, parseJsonlWhole(prefix, vendor, { ...CTX }, { maxLineBytes: MAX_LINE }));
        return;
      } else {
        events = streamEventsFromBuffer(BUF, vendor, sizer).events;
      }
      const whole = wholeByVendor[vendor];
      assert.equal(events.length, whole.length);
      assert.deepStrictEqual(
        events.map((e) => e.event_key),
        whole.map((e) => e.event_key),
      );
      assert.deepStrictEqual(events, whole);
    });
  }
}

test("differential: dedup key sets are identical and duplicates actually collapse", () => {
  for (const v of STREAM_VENDORS) {
    const s = new Set(parseJsonlFileStream(FILE, v, { ...CTX }, { maxLineBytes: MAX_LINE }).events.map((e) => e.event_key));
    const w = new Set(wholeByVendor[v].map((e) => e.event_key));
    assert.deepStrictEqual([...s].sort(), [...w].sort());
    assert.ok(s.size < wholeByVendor[v].length, `${v}: duplicate rows collapse (${s.size} unique of ${wholeByVendor[v].length})`);
  }
});

test("differential: line text sequence identical to splitJsonlText at random chunkings", () => {
  const ref = splitJsonlText(BUF.toString("utf8"), { maxLineBytes: MAX_LINE });
  const r = mulberry32(5);
  for (let round = 0; round < 5; round++) {
    const got = [];
    const sp = new JsonlByteSplitter({ maxLineBytes: MAX_LINE });
    let i = 0;
    while (i < BUF.length) {
      const n = 1 + Math.floor(r() * 20000);
      sp.push(BUF.subarray(i, i + n), (l) => got.push(l));
      i += n;
    }
    sp.finish((l) => got.push(l));
    assert.equal(got.length, ref.length);
    assert.deepStrictEqual(got, ref);
  }
});

test("differential: oversize lines are skipped identically and counted", () => {
  const { stats } = streamEventsFromBuffer(BUF, "claude", () => 65536);
  assert.equal(stats.oversizeLines, corpus.kinds.oversize);
});

test("differential: async scanJsonlFile yields the same lines as sync scan and reference", async () => {
  const a = [];
  const b = [];
  await scanJsonlFile(FILE, { maxLineBytes: MAX_LINE, final: true, onLine: (l) => a.push(l) });
  scanJsonlFileSync(FILE, { maxLineBytes: MAX_LINE, final: true, onLine: (l) => b.push(l) });
  assert.deepStrictEqual(a, b);
  assert.deepStrictEqual(a, splitJsonlText(BUF.toString("utf8"), { maxLineBytes: MAX_LINE }));
});

test("differential: incremental resume at every committed offset reproduces the whole-file stream", () => {
  // Tail the file in random-sized appends, persisting only resumeOffset between passes
  const dir = fs.mkdtempSync(path.join(tmpDir, "inc-"));
  const fp = path.join(dir, "grow.jsonl");
  fs.writeFileSync(fp, "");
  const r = mulberry32(17);
  const lines = [];
  let off = 0;
  let written = 0;
  const target = Math.min(BUF.length, 600 * 1024);
  while (written < target) {
    const n = 1 + Math.floor(r() * 30000);
    fs.appendFileSync(fp, BUF.subarray(written, Math.min(target, written + n)));
    written = Math.min(target, written + n);
    const scan = scanJsonlFileSync(fp, { start: off, maxLineBytes: MAX_LINE, final: false, onLine: (l) => lines.push(l) });
    off = scan.resumeOffset;
  }
  scanJsonlFileSync(fp, { start: off, maxLineBytes: MAX_LINE, final: true, onLine: (l) => lines.push(l) });
  assert.deepStrictEqual(lines, splitJsonlText(BUF.subarray(0, target).toString("utf8"), { maxLineBytes: MAX_LINE }));
});

test("differential: other seeds also agree (3 extra corpora x 4 vendors)", () => {
  for (const seed of [1, 2, 3]) {
    const c = genSamples(1500, seed);
    const buf = assemble(c.lines, seed, { bom: seed !== 2 });
    for (const v of STREAM_VENDORS) {
      const r = mulberry32(seed * 31);
      const s = streamEventsFromBuffer(buf, v, () => 1 + Math.floor(r() * 3000)).events;
      assert.deepStrictEqual(s, parseJsonlWhole(buf, v, { ...CTX }, { maxLineBytes: MAX_LINE }), `seed ${seed} ${v}`);
    }
  }
});

test("memory: streaming a large JSONL file peaks far below whole-file read", () => {
  const big = path.join(tmpDir, "big.jsonl");
  const fd = fs.openSync(big, "w");
  const row = Buffer.from(
    JSON.stringify({ type: "assistant", requestId: "r", message: { id: "m", model: "claude-opus-4-5", content: "多字节 payload ".repeat(60), usage: { input_tokens: 5, output_tokens: 5 } } }) + "\n",
  );
  const block = Buffer.concat(Array.from({ length: 512 }, () => row));
  let size = 0;
  while (size < 80 * 1024 * 1024) {
    fs.writeSync(fd, block);
    size += block.length;
  }
  fs.closeSync(fd);
  const probe = (mode) => {
    const code = `
      const fs = await import("node:fs");
      const sp = await import(${JSON.stringify(path.join(SRC_DIR, "stream-parser.mjs"))});
      const ctx = { deviceId: "m", fallbackTs: 1765000000000 };
      let n = 0;
      if (${JSON.stringify(mode)} === "whole") n = sp.parseJsonlWhole(fs.readFileSync(${JSON.stringify(big)}), "claude", ctx).length;
      else { const parse = sp.createVendorLineParser("claude", ctx); sp.scanJsonlFileSync(${JSON.stringify(big)}, { final: true, onLine: (l) => { if (parse(l)) n++; } }); }
      const v8 = await import("node:v8");
      console.log(JSON.stringify({ n, maxRss: process.resourceUsage().maxRSS * 1024 }));
    `;
    return JSON.parse(execFileSync(process.execPath, ["--input-type=module", "-e", code], { encoding: "utf8" }).trim());
  };
  const whole = probe("whole");
  const stream = probe("stream");
  assert.equal(stream.n, whole.n);
  assert.ok(stream.n > 50_000);
  assert.ok(stream.maxRss < whole.maxRss * 0.5, `stream peak RSS ${stream.maxRss} vs whole ${whole.maxRss}`);
  console.log(`# memory: file ${size} B, whole peak RSS ${whole.maxRss} B, stream peak RSS ${stream.maxRss} B`);
  assert.ok(whole.maxRss - stream.maxRss > size, `whole-file must cost at least the file size more (${whole.maxRss - stream.maxRss} vs ${size})`);
});
