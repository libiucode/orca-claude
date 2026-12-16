# Parser throughput benchmark

Reproduce:

```sh
node --expose-gc scripts/bench-parser.mjs                 # current src/
node --expose-gc scripts/bench-parser.mjs --src <dir>     # any dir holding parser.mjs + pricing.mjs
node --expose-gc scripts/bench-parser.mjs --lines 100000 --runs 5 --seed 1 --json
```

The script generates a deterministic (seeded) synthetic corpus in a fresh `/tmp/cuh-bench-*` directory,
does one warm-up pass, runs the parsers `--runs` times, reports the median, and then deletes the directory.
It never reads real transcripts.

## Corpus (seed 1, 100,000 lines, 117.6 MB)

| Source | Lines | Contents |
|---|---:|---|
| Claude Code JSONL | 51,965 | ~73% assistant rows with usage (30% of those are streaming duplicates of the previous request), ~27% user/tool_result rows with no usage and 1–7 KB of filler |
| Codex rollout JSONL | 19,294 | `turn_context`, `response_item` (non-usage) and `token_usage_record` rows |
| Antigravity transcript | 14,412 | step rows with token counters and content |
| Magpie usage.jsonl | 9,329 | gateway rows, including native-agent rows that get skipped and ~2% truncated lines |
| Gemini CLI session JSON | 5,000 messages | 50 session files with 100 messages each |

Each measured run covers file reads, `split("\n")`, parsing, cost calculation and event-key hashing. It also inserts each key into a `Set` to check exact dedup.

## Results

Environment: Node v22.24.0, Linux 5.4, 8 vCPU (shared host, so noisy). Each version ran 3 times, interleaved round-robin
(origin/main → pre-opt → post-opt, ×3), with 5 measured runs per invocation. The table reports the median of the 3 invocation medians.

| Version | Median wall time | Throughput | Peak heap | Events / unique keys |
|---|---:|---:|---:|---:|
| `origin/main` (`524a907`) | 3962 ms | 25,239 lines/s | 152.1 MB | 70,145 / 66,927 |
| Hardened, pre-opt (`644837d`) | 4633 ms | 21,585 lines/s | 159.4 MB | 70,145 / 66,927 |
| **Hardened + optimized (this commit)** | **2501 ms** | **39,979 lines/s** | 154.6 MB | 70,145 / 66,927 |

Per-vendor median (ms):

| Version | Claude | Codex | Antigravity | Magpie | Gemini CLI |
|---|---:|---:|---:|---:|---:|
| origin/main | 2535.5 | 457.2 | 483.3 | 266.3 | 95.8 |
| pre-opt | 2958.1 | 624.0 | 606.1 | 330.7 | 107.0 |
| post-opt | 1681.7 | 328.9 | 231.5 | 180.0 | 68.4 |

Compared with pre-opt, the optimized version is **1.85× faster**. Compared with `origin/main` it is **1.58× faster**, even with all the new validation in place.
All three versions produce identical event counts and unique-key counts, so dedup is exactly preserved.
Individual invocation medians: origin/main 3720/3962/3972, pre-opt 4633/4658/4552, post-opt 2650/2501/2358 ms.

## Hotspots and optimizations

The `--cpu-prof` self-time profile of the pre-opt build showed these hotspots, excluding corpus generation and I/O:

| Hotspot (pre-opt) | Self time | Fix |
|---|---:|---|
| `round8` → `shiftDecimal` (decimal-string rounding) | 5.9% | Fast path `Math.round(x)/1e8` unless the scaled value is within 1e-6 of a .5 tie. That result is bit-identical because both forms are the correctly rounded value of k·10⁻⁸. Only near-ties fall back to the exact string path. |
| `getModelRate` + `normalizeModel` (6 regexes plus a linear rule scan for every event) | 8.6% | Bounded memo (512 entries, cleared when full) keyed by `(providerHint, rawModel)`. Cached rate objects are frozen. |
| SHA-256 via `createHash().update().digest()` | ~9% | One-shot `crypto.hash("sha256", s, "hex")` (Node ≥ 21.7) with a fallback. The output is byte-identical, and a test pins the key format. |
| `normalizeProjectName` / `splitPathSegments` | 2.6% | Bounded memo (256 entries) keyed by `(cwd, fallbackDir)`. Every line in a session repeats the same cwd. |
| `formatDayCst` (`Date` + `padStart` for each event) | 1.6% | Single-entry memo keyed by the CST day index. |

What remains is mostly `JSON.parse` of assistant rows (about 7 µs per 1 KB row on this host) and file I/O.
Both are left alone on purpose: getting past `JSON.parse` would need a hand-written partial JSON scanner, which would cost too much readability and robustness.

---

# Round 2: streaming scanner and byte-exact fleet collector

## Streaming vs whole-file parsing (`scripts/bench-stream-parser.mjs`)

```sh
node scripts/bench-stream-parser.mjs --mb 50,100,200
```

The corpus is a synthetic Claude Code session: 75% usage rows with multi-byte text, 25% tool_result rows, and 20% of lines ending in CRLF.
Each mode runs in its own child process, so peak RSS is measured per mode. Environment: Node v22.24.0, Linux, 8 vCPU (shared).

- **whole**: `readFileSync(utf8)`, then `splitJsonlText`, then parse.
- **stream**: `scanJsonlFileSync` with a 64 KiB reused chunk, then parse.

| File | Mode | Wall time | MB/s | Lines/s | Peak RSS | Events |
|---:|---|---:|---:|---:|---:|---:|
| 50.2 MB | whole | 1637 ms | 30.7 | 28,455 | 185.4 MB | 34,944 |
| 50.2 MB | **stream** | **1231 ms** | **40.8** | **37,864** | **61.3 MB** | 34,944 |
| 100.2 MB | whole | 3148 ms | 31.8 | 29,517 | 322.1 MB | 69,696 |
| 100.2 MB | **stream** | **1874 ms** | **53.4** | **49,583** | **60.6 MB** | 69,696 |
| 200.1 MB | whole | 6183 ms | 32.4 | 30,018 | 595.1 MB | 139,200 |
| 200.1 MB | **stream** | **4481 ms** | **44.7** | **41,422** | **60.9 MB** | 139,200 |

Streaming memory stays flat at about 61 MB RSS, which is the Node baseline plus one chunk plus one line, whatever the file size.
Whole-file memory grows to roughly 3× the file size (raw buffer, decoded string and split array). At 200 MB, streaming uses **9.8× less** memory and is **1.38× faster**.
Event counts are identical in every case. `tests/parser-differential.test.mjs` asserts that the two modes agree field for field on 10,000 adversarial samples,
across 4 vendors and 9 chunkings. It also asserts that streaming peak RSS is under 50% of the whole-file peak for an 80 MB file: in the test run that was 57.6 MB against 312.7 MB.

## Fleet collector incremental scan (`scripts/bench-fleet-collector.mjs`)

```sh
node scripts/bench-fleet-collector.mjs                       # current src/
node scripts/bench-fleet-collector.mjs --src <old src dir>   # e.g. `git archive 7c6068f src`
```

The setup is 1,000 session files × 120 rows spread over 5 simulated containers (`instances/claude-{1..5}`), 63.3 MB in total.
About 1% of rows contain an invalid UTF-8 byte. Each phase runs in a fresh child process against the same SQLite database:

| Phase | 7c6068f (decoded-length cursor) | This branch (byte-exact streaming) |
|---|---|---|
| full: first scan | 28,816 ms · 172.5 MB RSS · 1000 files · +120,000 | 31,248 ms · 166.3 MB · 1000 files · +120,000 |
| noop: nothing changed | **20,813 ms · 708 files re-read · 84,960 events re-ingested** | **280 ms · 0 files** |
| append10: 10% of files +20 rows, 5% half-written tails | 18,919 ms · 755 files · total **121,934 (66 events lost)** | 1,783 ms · 150 files · total **122,000 (exact)** |
| rotate: 2% rename+recreate, 2% truncated | 20,454 ms · 686 files · total **121,969 (51 lost)** | 366 ms · 90 files · total **122,020 (exact)** |

Why the old cursor failed: it set `nextOffset` from `Buffer.byteLength(decodedText)`. Each invalid byte decodes to U+FFFD, which takes 3 bytes, so the cursor overshot the real offset.
On the next pass, `size < offset` looked like a truncation and the file was re-read from 0, and this happened on every pass. When the file did grow, resuming at the overshot offset started mid-line and dropped events.
The new cursor works on raw bytes (`JsonlByteSplitter`). It also detects inode rotation (`dev:ino`), in-place rewrites (a SHA-256 of the first 4 KiB), and truncation, and it never resumes inside a line.

First-scan time is dominated by SQLite ingest of 120k events in both versions. File reading and parsing take a small share.

---

# Round 3: 500,000-line all-format streaming benchmark (`scripts/bench-allformats.mjs`)

```sh
node scripts/bench-allformats.mjs                              # 500k lines, 3 passes
node scripts/bench-allformats.mjs --max-semi-space-mb 4        # same, with a capped V8 young generation
node scripts/bench-allformats.mjs --profile /tmp/prof          # write a CPU profile
```

The script writes one synthetic file (147.3 MB) that mixes every line-oriented format the parser registry supports.
A child process streams it with `scanJsonlFileSync` (64 KiB chunks) and `createAutoLineParser`, which sniffs each line and routes it to a lazily created parser for that format.
It runs 3 full passes with a forced GC between passes. Environment: Node v22.24.0, Linux, 8 vCPU (shared).

| Format | Lines | Detected as |
|---|---:|---|
| Claude Code | 149,541 | claude-code 149,541 |
| Codex rollout | 70,398 | codex 70,398 |
| OpenAI-compatible (DeepSeek / OpenRouter) | 59,812 | openai-compat 59,812 |
| OpenCode | 50,331 | opencode 50,331 |
| Antigravity | 50,004 | antigravity 50,004 |
| Magpie | 34,976 | magpie 34,976 |
| usagehub.v1 / Copilot NDJSON | 34,944 | usagehub-ndjson 34,944 |
| Aider history lines | 25,012 | aider 25,012 |
| Non-usage noise | 24,982 | unknown 24,982 |

Every line was routed to the correct parser, and each pass produced **464,078 events**. Events, total tokens and total cost are identical across all 3 passes.

| Metric | Default V8 flags | `--max-semi-space-size=4` |
|---|---:|---:|
| Pass wall time (median) | 16,918 ms | 16,824 ms |
| Throughput | 29,554 lines/s · 8.7 MB/s | 29,719 lines/s |
| **Peak RSS, first 500k pass** | **85.8 MB** | **79.3 MB** |
| Peak RSS, whole 3-pass run (1.5M lines) | 106.8 MB | **85.2 MB** |
| Live heap after GC, passes 1 / 2 / 3 | 5.60 / 5.61 / 5.63 MB | 5.47 / 5.50 / 5.49 MB |
| Heap growth from pass 1 to pass 3 | **+0.02 MB (no leak)** | +0.02 MB |
| V8 committed heap (`heapTotal`), passes 1 / 2 / 3 | 27.9 / 28.6 / 45.1 MB | 19.0 / 20.5 / 21.0 MB |

How to read this:
- One 500k-line streaming pass peaks at **85.8 MB RSS**, which meets the < 100 MB target.
- Live heap after GC stays flat at 5.6 MB across 1.5M parsed lines, so nothing is retained between passes.
- The 106.8 MB peak over the full 3-pass run, with default flags, is V8 keeping committed young- and old-generation pages under a high allocation rate. `heapTotal` grows while `heapUsed` does not.
- Capping the semi-space to 4 MB keeps the whole run at 85.2 MB with the same throughput. This is the recommended flag for long-running collector processes on memory-constrained hosts.

The profile shows the remaining time split as follows: `JSON.parse` inside each vendor parser, about 18% for format sniffing (several `includes()` probes per line in a mixed stream), about 9% for SHA-256 dedup keys, and the rest in timestamp parsing and event construction.
Single-format streams skip sniffing entirely: use `createLineParser(id)` when the format is known from `detectParserForFile()`.

---

# Round 4: single-pass router, 1,000,000-line streaming benchmark, full pipeline

## A. Format sniffing hotspot (`src/parsers/index.mjs`)

Before, `createAutoLineParser` called each parser's `sniff()` in priority order. That was ~20 `String#includes` scans per line. The chosen parser then ran its own `includes` pre-checks before calling `JSON.parse`.
Now one global regex pass (`scanLineMarkers`) builds a bitmask of every `"marker"` the built-in sniffs look for. The routed line is trimmed and `JSON.parse`d once, and the object goes to new object-level entry points: `parseClaudeJsonlObject`, `parseCodexJsonlObject`, `parseAntigravityTranscriptObject`, `parseMagpieUsageObject`, and the existing object-accepting OpenCode / OpenAI-compat / NDJSON parsers.
Routing semantics are unchanged byte for byte:
- **Shared quotes:** the regex lookahead `(?=")` leaves closing quotes unconsumed, so `"a""b"` still yields both markers.
- **Composite markers:** `"object":"response"` and `"schema": "usagehub.v1"` (zero or one space) are matched as single markers.
- **Escaped quotes:** `\"in"` contains `"in"`, exactly as `includes` sees it.
- **Custom or replaced parsers** keep their own `sniff()` in priority order.

The legacy chain is still available as `createAutoLineParser(ctx, { router: "legacy" })` / `detectLineFormatLegacy()`. `tests/parsers-router.test.mjs` (30 tests, 20k seeded adversarial lines) asserts identical routes, events, stats and parser states.

```sh
node scripts/bench-allformats.mjs --lines 200000 --passes 6 --router legacy,fast --mode detect   # routing only
node scripts/bench-allformats.mjs --lines 500000 --passes 4 --router legacy,fast                 # A/B, alternating passes
node scripts/bench-allformats.mjs --lines 1000000 --passes 1 --router fast                       # 1M, one process per router
```

The host was shared and heavily loaded (load average ~9 on 8 vCPU), so wall times are noisy. Every comparison below uses CPU time (`process.cpuUsage`), and A/B runs alternate routers pass by pass inside one process.

| Measurement | Legacy sniff chain | Single-pass router | Change |
|---|---:|---:|---:|
| Routing only, 200k lines (CPU, incl. file scan) | 1,867 ms | 957 ms | **2.0× faster** |
| Routing cost per line (microbenchmark, no I/O) | 5.8 µs | 1.4 µs | −75% |
| Profile share of format routing | ~18% (+ per-parser pre-checks) | ~12.6% (regex 5.9 + scan 5.8 + dispatch 0.9) | |
| 500k lines, A/B in one process (median of 2 passes, CPU) | 18,375 ms · 27,211 lines/s | 15,754 ms · 31,738 lines/s | **+16.6%** (paired passes −22% / −14%) |
| 1M lines, A/B in one process (CPU) | 38,163 ms · 26,203 lines/s | 31,709 ms · 31,537 lines/s | **+20%** |
| 1M lines, separate processes (CPU) | 37,087 ms · 26,963 lines/s | 27,921 ms · 35,816 lines/s | **+33%** |
| Peak RSS, single 1M pass (295 MB corpus) | 94.9 MB | 95.6 MB | < 100 MB |
| Live heap after GC (1M pass) | 5.65 MB | 5.65 MB | no leak |

Outputs are identical in every run:
- 500k lines: **464,078 events**, 21,614,161,900 tokens, $26,185.2492.
- 1M lines: **928,287 events**, 43,300,810,827 tokens, $52,347.3273.

The 1M per-format routing counts are claude-code 299,718, codex 139,993, openai-compat 119,902, opencode 100,702, antigravity 99,640, usagehub-ndjson 70,144, magpie 69,813 and aider 50,118, with 49,970 unknown (noise).
`JSON.parse` (~19%) is now the largest single item. It runs once per line and cannot be avoided.

## B–E. 1,000,000-line full pipeline (`src/pipeline.mjs`, `scripts/bench-pipeline.mjs`)

```sh
node scripts/bench-pipeline.mjs --lines 1000000                 # baseline parse pass + full pipeline
node scripts/bench-pipeline.mjs --lines 1000000 --no-anomaly    # streaming stages only
```

Stages, all fed from one streaming parse with the fast router:
- **Streaming:**
  - session / turn reconstruction + cost-center attribution (`createSessionAccumulator`, 4 declarative rules)
  - FOCUS 1.0 aggregation (`createFocusAggregator`, daily)
  - Prometheus metrics (pre-aggregated per label tuple, flushed once)
  - daily cost series
- **Batch:**
  - `analyzeUsage()` over a lean per-event projection with interned strings
  - `summarizeSessions()`
  - 7/30-day `forecastCost()`

| 1M lines, 295 MB, 928,287 events | Parse only | Streaming stages (`--no-anomaly`) | Full pipeline |
|---|---:|---:|---:|
| Wall time | 30.1 s | 59.3 s | 84.9 s |
| Peak RSS | 95.8 MB | **123.5 MB** | 551 MB |
| Heap after GC at the end | — | 7.4 MB | 8.4 MB |

Per-stage time, full run (ms): parse 38,512, sessions 11,195, FOCUS 11,259, metrics 2,290, anomaly collection 2,113, `analyzeUsage` 12,812, session summary 142, forecast 7.
Per-stage timing adds ~4 `hrtime` calls per event. The host was loaded, so parse time is higher here than in the router table.

Outputs:
- **Attribution:**
  - 3,913 sessions; at most 24 were open at once, so session memory stays bounded.
  - Session cost P50 / P90 / P99 = $5.37 / $43.55 / $87.45.
  - Cost centers: research $24,153.85, platform $15,938.72, tools $8,325.45, unallocated $3,929.31. Their sum equals the parsed total of $52,347.33.
- **Cache warm-up:**
  - Cold-start turns average $5.57; warm turns average $1.38, i.e. 75.3% cheaper.
  - `context_oscillation` was flagged on 3,679 sessions. The synthetic corpus draws prompt sizes at random, so this is expected.
- **Anomalies:** 1,663 alerts (1,656 runaway loops, 7 cost spikes). The corpus fires ~1 request every 2 s per account, which trips the runaway rule.
- **Exports:** 720 FOCUS rows, 6.2 KB of Prometheus text.
- **Forecast:** ETS(A,Ad,N) on 28 days.
  - The 7-day point forecast is $0, with a 95% upper bound of $8,952.
  - **Cause:** the synthetic corpus's final days contain only the sparse Aider tail, so the level decays to zero. This is a property of the test data, not of the model; on real history the forecast tests check interval coverage (80% / 95%).

Memory, read honestly:
- **Streaming stages:** they stay bounded. At 1M lines they peak at 123.5 MB, and live heap after GC is 7.4 MB.
- **Batch anomaly stage:** `analyzeUsage()` needs every event. The lean projection costs ~190 B/event, about 177 MB at 1M events. The detectors' grouped and sorted copies roughly double that while they run, which gives the 551 MB peak.
- **For very large backfills:** run anomaly detection per time window (it needs at most 14 days of history), or disable it in the pipeline (`anomaly: false`).
