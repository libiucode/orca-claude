# UsageHub API security and load audit (soak node 3)

> Round 1: the sections below up to "Round 2". Round 2 and Round 3 (read-path performance) follow.

Branch: `soak/node3-api-security-e2e` · Date: 2026-12-15 · Node v22.24.0

Files audited line by line: `src/server.mjs`, `src/quotas.mjs`, `src/fleet-collector.mjs`,
`scripts/fleet-quota-bridge.mjs`. Spot checks on `src/db.mjs` (SQL construction) and `src/pricing.mjs` (lookups).

## Findings and fixes

| # | Severity | Area | Issue | Fix |
|---|----------|------|-------|-----|
| 1 | Medium | Input / DoS | `?by=__proto__` on `/api/v1/breakdown` (and dashboard paths) resolved `dimMap["__proto__"]` to `Object.prototype`, which built invalid SQL and returned **500**. Found by the new fuzzer. | `Object.hasOwn` lookup in `db.getBreakdown`; same guard on `PLUGIN_FILES`. |
| 2 | Medium | CSV injection | `csvCell` only quoted `, " \n`. Cells starting with `= + - @ TAB CR` (or the fullwidth `＝＋－＠`) ran as formulas or DDE in Excel, LibreOffice and Sheets. A bare `\r` was not quoted, which split rows. | Formula leads get a `'` prefix and the cell is quoted. CR, leading and trailing whitespace are quoted. Numbers pass through unchanged. |
| 3 | Medium | Body limits | On an oversized body, `readJsonBody` called `req.destroy()` before the 413 was written, so clients got `ECONNRESET` instead of 413. | Rejects early on `Content-Length`. While streaming it stops buffering and sends a real 413 with `Connection: close`. |
| 4 | Medium | Robustness | JSON bodies `null`, `42`, `"x"` and `[]` reached handlers that do `body.token` and similar, which threw `TypeError` and returned **500**. | Bodies must be JSON objects; anything else is a 400. |
| 5 | Medium | Robustness | A malformed percent escape in any `Cookie` header (`cuh_session=%E0%A4%A`) threw `URIError`, so **every** route returned 500 for that client. | `decodeURIComponent` is wrapped in try/catch, the header is capped at 8 KiB, and the cookie map has a null prototype. |
| 6 | Medium | Host header | `new URL(req.url, "http://" + Host)` could throw on a hostile Host, giving 500. `/api/v1/onboarding` copied Host straight into a copy-paste `curl … \| bash` command, so the command itself could be injected. | The URL is parsed against a fixed base. Host goes into the onboarding command only if it matches a strict host[:port] regex. Request targets that are absolute-form or start with `//` get a 400. |
| 7 | Medium | Slow clients | Node defaults: `headersTimeout` 60s, `requestTimeout` 300s, timeout checks only every 30s. Slowloris clients could hold sockets for minutes. | `headersTimeout` 15s, `requestTimeout` 30s, `keepAliveTimeout` 5s, `connectionsCheckingInterval` 2s, `maxHeaderSize` 16 KiB. All can be overridden through options. A `clientError` handler answers 400/408/431. |
| 8 | Low | Memory | The rate-limit `Map` kept one entry per IP and bucket forever, so it grew without bound under address spray. | Swept every 60s and hard-capped at 10k keys (oldest evicted). |
| 9 | Low | Shutdown | On SIGTERM, `server.close()` waited on idle keep-alive sockets and any hung request, possibly forever. | New `close(graceMs)` calls `closeIdleConnections()` and then `closeAllConnections()` after the grace period (`SHUTDOWN_GRACE_MS`, default 5s). |
| 10 | Low | Refresh bridge | `fetch().text()` buffered the whole upstream body before slicing to 256 KiB, so a hostile bridge could exhaust memory. | `readCappedText` streams and stops at 256 KiB. The unix transport likewise stops buffering at the cap. |
| 11 | Low | Bridge server | Bridge handler had no try/catch, no request-size cap and no slow-client timeouts. | Handler is wrapped and returns a generic 500. Bodies over 64 KiB get 413. Timeouts and a `clientError` handler are added. Responses send `nosniff`. |
| 12 | Low | Headers | Non-HTML responses (JSON, CSV, JS, CSS) had no CSP. | `default-src 'none'; frame-ancestors 'none'` on every non-HTML response. HTML adds `base-uri`/`form-action 'self'`, and `Cross-Origin-Opener-Policy: same-origin` is set everywhere. |
| 13 | Low | Semantics | Known routes called with the wrong method returned 404. | 405 with an `Allow` header. Unauthenticated `/api/v1/*` requests still get 401 first, so routes can't be probed. |
| 14 | Low | Export redaction | The JSON and CSV exports passed free-text fields through as-is. | Credential patterns (`sk-ant-…`, Bearer, JWT, URL userinfo, and so on) are redacted, without changing whitespace or newlines. |
| 15 | Info | Collector | `quota.json` was read with `readFileSync`, which follows symlinks. | Read with `O_NOFOLLOW` and a size cap, matching the other collector reads. |

### Verified as sound (no change)
- **Bearer and refresh-secret checks**: `safeEqual` compares SHA-256 digests with `timingSafeEqual`, so the comparison takes constant time and leaks no length. Empty values are always rejected.
- **Session cookie**: HMAC-SHA256 over `v1.<exp>`, checked in constant time, expiry enforced, `HttpOnly; SameSite=Lax`, and the raw token never goes in the cookie. Lax blocks cross-site POSTs carrying the cookie, which covers CSRF on refresh and rescan.
- **Path traversal**: WHATWG URL normalization (it handles `..`, `%2e%2e` and `\`) plus the `startsWith(UI_DIR + sep)` check blocks all 15 payloads tested. `%2f` stays literal.
- **SQL**: every value is bound, and the dimension and bucket come from allow-lists (now own-key only).
- **Error bodies**: 500 always becomes `internal_error`. 4xx messages go through `redactSecrets`. No stack traces anywhere.
- **Refresh singleflight**: concurrent callers share one in-flight promise, the TTL debounce works, and `?force=1` bypasses it. The bridge does the same with a 15s TTL.

## Test suite `tests/api-security-load.test.mjs`

49 new tests in 8 suites. Each one starts a server on a random loopback port with a throwaway `/tmp` database and deletes it afterwards. They use no external network and no real credentials.

| Suite | Tests | Covers |
|-------|------:|--------|
| auth boundaries | 9 | 401 on all 13 protected GETs and 5 POSTs; wrong-token variants; forged, expired and garbage session cookies; malformed cookie escapes; login cookie flags; non-object login bodies; onboarding token hint |
| login brute-force limiter | 1 | 15 failures, then 429 |
| methods, payloads and input boundaries | 12 | 405 with Allow; no route probing when unauthenticated; malformed JSON; prototype-pollution shapes; batch caps; 413 via Content-Length, chunked body and per-route caps; 14 hostile query strings × 6 endpoints; absurd request targets, Host and 431; CRLF header injection; onboarding Host injection |
| static assets, traversal and headers | 5 | 15 traversal payloads; MIME, nosniff, CSP and no-store; HTML CSP; JSON headers; `/plugin/` whitelist |
| CSV / JSON export | 4 | `csvCell` unit cases; round-trip parse of an exported CSV containing `= + - @ TAB CR ＝`, comma, quote, newline and Unicode; secret scrubbing; limit clamping |
| refresh degradation | 6 | slow upstream (timeout, bounded latency); dropped connection (offline); redacted upstream errors; 401 shown as unauthorized; missing unix socket; 8 MiB hostile body capped; non-http(s) schemes refused |
| fleet bridge hardening | 4 | secret, method and path checks; 413; 15s TTL and force; `/local` returns 503; healthz has no secret |
| concurrency and soak | 8 | 50-way mixed burst; refresh limiter; 2000-request soak; slowloris; stalled body; graceful close (idle and hung); global zero uncaught exceptions |

### Load and concurrency results (one sandbox node, `npm test`, 4 runs)

| Metric | Result |
|--------|--------|
| 50 concurrent mixed requests (15 refresh, 15 ingest, 20 read) | 50/50 HTTP 200, **1** upstream bridge call (singleflight), at least 14/15 refreshes marked `coalesced` |
| Burst latency (upstream bridge has a deliberate 400 ms delay) | p50 167–227 ms, p95 494–571 ms |
| TTL debounce | the next call returns `debounced: true` with no new upstream call; `?force=1` makes exactly one more |
| Sustained soak | 2000 requests over 50 keep-alive sockets: 689–962 rps, **0** 5xx, **0** internal errors |
| Heap growth over 2000 requests | 0.3 MiB with `--expose-gc` (–5 to +10 MiB without forced GC); limit is 40 MiB |
| Sockets after soak / rate-limit keys | ≤1 open / ≤5 keys |
| Slowloris (headers never finished) | cut off in under 4 s with `headersTimeout` 600 ms in the test (15 s in production) |
| Graceful close with an idle keep-alive / a hung request | < 1.5 s / < 2 s, with a 300 ms grace in the test |
| Uncaught exceptions / unhandled rejections | 0 |
| Leak scan of every response body | no stack frames, ingest token, refresh secret, `/home/`, `/tmp/`, `node:internal` or error class names |

## Compatibility notes
- All existing routes, payload shapes and success responses are unchanged. All 20 existing tests still pass.
- Behaviour changes only on inputs that used to fail or misbehave:
  - a wrong method gets 405 instead of 404;
  - a non-object JSON body gets 400 instead of 500 (or silent acceptance);
  - an oversized refresh body gets 413 instead of being ignored;
  - formula-like CSV cells are prefixed with `'`.
- New additive API surface: `createUsageHubServer()` also returns `close(graceMs)` and `stats()`, and accepts the options `headersTimeoutMs`, `requestTimeoutMs`, `keepAliveTimeoutMs` and `connectionsCheckingIntervalMs`. `quotas.mjs` exports `redactSecretTokens` and `readCappedText`, and `server.mjs` exports `csvCell`.

## Round 1 residuals
All three were closed in round 2 (see below): `TRUST_PROXY`, `COOKIE_SECURE`, and the nonce CSP without `'unsafe-inline'`.

---

# Round 2 (commits `7ad8b3a`…)

## Changes

| # | Area | Change |
|---|------|--------|
| R2-1 | Client IP | `TRUST_PROXY` (new `src/net-trust.mjs`). It is **off by default**, so `X-Forwarded-For` is ignored and can't be spoofed to dodge rate limits. `1`/`loopback` trusts loopback proxies only. A CIDR / IP / preset list (`loopback`, `uniquelocal`, `linklocal`) is matched with `net.BlockList`. A number `n` trusts exactly n hops. The chain is walked right to left, skipping trusted proxies; a malformed entry stops the walk at the last trusted hop. Invalid config throws at startup. |
| R2-2 | Cookie | `COOKIE_SECURE=auto\|1\|0`. `auto` adds `Secure` only over real TLS or when a **trusted** proxy sends `X-Forwarded-Proto: https`; a client-sent XFP is ignored. Plain `http://127.0.0.1` keeps working. The logout cookie uses the same attributes. |
| R2-3 | CSP | `'unsafe-inline'` is removed from `script-src` and `style-src`. Each HTML response gets a fresh 144-bit nonce, stamped on every `<script>` and stylesheet `<link>`. Also set: `object-src 'none'`, `base-uri 'none'`, and no third-party CDN origins. The inline theme bootstrap moved to `/ui/theme-init.js`. The one string `style=""` write (an SVG bar fill) now goes through CSSOM, which CSP allows. A static audit test keeps HTML and JS free of inline script, style, handlers, `innerHTML`, `eval` and the like. |
| R2-4 | API | Added the OpenAPI 3.1 contract `docs/openapi.json`, generated by `scripts/gen-openapi.mjs`: 28 paths, 44 schemas, strict `additionalProperties: false`. It is served publicly at `GET /api/v1/openapi.json`. Added aliases `/health` and `/api/v1/events/ingest`. |
| R2-5 | DB | SQLite `SQLITE_BUSY`/`LOCKED` beyond `busy_timeout` now returns **503 `database_busy` + `Retry-After: 1`** (was a 500 `internal_error`). `busy_timeout` is configurable (`DB_BUSY_TIMEOUT_MS`, default 5000). |
| R2-6 | Ops | `PORT=0` logs the real bound port. The Dockerfile ships `docs/`. |

## New tests (round 2: +133, suite total 202, all passing)

| File | Tests | Covers |
|------|------:|--------|
| `tests/proxy-cookie-csp.test.mjs` | 23 | trust parsing (off/loopback/CIDR/hops/invalid); IP normalisation; spoof resistance; right-to-left walk; malformed chains; limiter per real client; `COOKIE_SECURE` auto/1/0; trusted vs spoofed XFP; real TLS via a self-signed cert; static inline-code audit; nonce uniqueness, entropy and stamping |
| `tests/openapi-conformance.test.mjs` | 76 | spec integrity (all $refs resolve, unique operationIds, every server route documented, 401 declared on secured ops, generator `--check`); validator self-tests; every operation called live and its response validated recursively (types, required, enums, `additionalProperties`, content type, documented headers); error envelopes for 400/401/404/405/413/429 |
| `tests/chaos-resilience.test.mjs` | 34 | see below |

Chaos coverage:
- **Connection abuse:**
  - 30 concurrent slowloris sockets, while `healthz` stays under 500 ms;
  - header and body drip cut by the total timeout budget;
  - silent TCP connection reclaimed;
  - half-open FIN still gets its response;
  - 200-socket reset storm.
- **Request smuggling and pipelining:** CL+TE, duplicate CL, bad chunk and `chunked, identity` all get 400; 20 pipelined requests come back in order; an oversized pipelined body gets 413 and the request after it is not executed.
- **Client aborts:** mid-body abort ingests nothing; 50 aborted + 50 complete ingests land exactly 50; abort during a CSV stream; abort during a refresh (singleflight completes and resets).
- **WAL contention:**
  - 20 × 500-event batches interleaved with 40 reads give exactly 10,000 rows and 0 busy errors;
  - a writer in another process holding the lock for 600 ms makes ingest wait, then succeed;
  - holding the lock past the timeout gives 503 and then recovery;
  - readers are not blocked by a foreign writer;
  - `integrity_check` returns ok.
- **SIGTERM on a real process:**
  - 8 in-flight refreshes all return 200 and exit code is 0;
  - the listener is closed to new connections;
  - idle keep-alives don't delay exit (under 1.5 s);
  - a hung request is force-closed at `SHUTDOWN_GRACE_MS`;
  - repeated signals are idempotent;
  - acknowledged writes are durable across restart, with the WAL checkpointed.
- **Refresh bridges:**
  - hung + malformed + healthy bridges give a partial result in about one timeout, because they run in parallel;
  - a 500 with an HTML body, and a 200 with `ok:false`, both map to `error`;
  - a stalled body times out;
  - a hung unix socket times out;
  - a reset mid-body maps to `offline`;
  - 30x redirects are refused (no SSRF pivot);
  - 20 concurrent refreshes with every bridge hung make 1 upstream call per bridge;
  - a flapping bridge is picked up by the next forced refresh;
  - a 2 MiB garbage reply is survived.

## 10,000-request mixed load test (`node scripts/load-test-server.mjs`)

Setup:
- 50 concurrent keep-alive clients behind a trusted loopback proxy, with 1024 synthetic client IPs via XFF.
- Mix: ingest 20%, dashboard 12%, bad-auth 10%, providers 8%, quotas 8%, summary 6%, breakdown 6%, export json 5%, export csv 5%, refresh 5%, quota-ingest 5%, health 5%, 404 5%.
- The hub runs in a forked `--expose-gc` child and its memory is sampled after GC. The database grows from 0 to about 10k events during the run.

| Result | Value |
|---|---|
| Statuses | 200 × 8500, 401 × 1000, 404 × 500. **0 unexpected, 0 5xx, 0 internal errors, 0 busy errors** |
| Duration / throughput | 335 s / **30 req/s** (single sandbox core, sync SQLite) |
| Latency, all requests (ms) | P50 1516 · P90 2705 · P95 3352 · P99 5079 · max 17174 |
| `refresh` (ms) | P50 1693 · P90 7284 · P99 13384 (waits behind the queue plus the bridge) |
| Other endpoints (ms) | P50 1.4–1.6 s, P99 3.7–4.4 s; essentially queueing |

Server memory after GC (MiB):

| Requests | RSS | heapUsed | heapTotal |
|---:|---:|---:|---:|
| 0 | 59.3 | 7.0 | 12.3 |
| 2,000 | 117.3 | 9.4 | 45.5 |
| 4,000 | 134.4 | 10.1 | 50.0 |
| 6,000 | 127.0 | 10.4 | 51.3 |
| 8,000 | 127.1 | 9.7 | 51.5 |
| 10,000 | 129.1 | 9.9 | 52.3 |

The heap stays flat at about 10 MiB, and RSS plateaus at about 130 MiB (SQLite page cache plus allocator), so **no leak**. Rate-limit keys peaked at 1964, under the 10k cap.

### Finding: synchronous aggregate scans bound throughput (steps 2 and 3 done in round 3; step 1 open)
Latency here is queueing, not per-request cost. By Little's law, 50 in flight ÷ 30 rps ≈ 1.6 s, so even `/healthz` waits about 1.4 s at P50.

Per-call profile at 9k rows:
- `GET /api/v1/dashboard` takes about 280–360 ms. It runs 13 full aggregate scans (summary, 2 timeseries, providers, 6 breakdowns, filter options, quota join) at about 15–35 ms each.
- `node:sqlite` is synchronous, so that time blocks the event loop for every other request.
- Query plans were checked and use `idx_ue_ts`; this is linear scan cost, not a missing index.

Cost grows linearly with history. At 100k+ events, one dashboard would block the loop for seconds and could fail liveness probes.

Recommended next steps, in order:
1. Maintain a per-day rollup table (`day × provider × account × device × project × model`) during ingest and aggregate from that.
2. Cache the dashboard payload, keyed by a write-version counter, so that polling viewers share one computation.
3. Move aggregate reads to a `worker_threads` reader connection (WAL allows concurrent readers), so ingest and `healthz` never wait behind them.

Correctness, isolation and memory held at every load level.

## Round 2 residuals
- The throughput limit above (design-level; needs a schema or architecture change).
- A 2xx bridge reply whose body isn't JSON is counted as `refreshed` with `accounts: null`. This keeps existing behaviour; a stricter option would mark it `error: invalid_json`.
- The CSP nonce is only meaningful while the HTML shell stays inline-free. The static audit test enforces this.

# Round 3: removing the dashboard bottleneck (commits `dea3f4c`, `c0022ef`, …)

## Architecture

| # | Area | Change |
|---|------|--------|
| R3-1 | Data versions | `eventsVersion` / `quotasVersion` are monotonic counters with a per-boot `bootId`. They are bumped once per committed write: ingest (after the last chunk), quota ingest, quota refresh, quota rescan and fleet sync (in `finally`, so a partial sync still invalidates). |
| R3-2 | Response cache | `src/response-cache.mjs` is a bounded LRU (`CACHE_MAX_ENTRIES` 256 / `CACHE_MAX_BYTES` 64 MiB, per-entry cap 16 MiB) with a singleflight in-flight map. Errors are never cached. Each key embeds the bootId, the endpoint, the normalised query, the CST day and only the versions that endpoint reads. Quota-bearing reads also embed a time bucket (`CACHE_TIME_BUCKET_MS`, 10 s), so "stale" flags age correctly. A write changes the key, so **read-after-write is strongly consistent by construction**; nothing is invalidated in place. `CACHE_DISABLED=1` turns caching off; ETags still work. |
| R3-3 | ETag / 304 | The ETag is a SHA-256 of the key: weak `W/"…"` for JSON (which carries `serverTime`) and strong `"…"` for exports. `If-None-Match` (weak comparison, `*`) returns **304 with no body** without touching SQLite. Headers are `Cache-Control: private, no-cache` and `Vary: Authorization, Cookie, X-Usage-Token`, plus `X-Cache: miss\|hit\|coalesced`. |
| R3-4 | Read pool | `src/read-pool.mjs` + `src/read-worker.mjs` use `node:worker_threads`. Each worker holds a **read-only** WAL connection (`readOnly` + `PRAGMA query_only=1`). Each plan (the 13 dashboard aggregates, providers, timeseries, breakdown, quotas, CSV/JSON export) runs in one read transaction, which gives one consistent snapshot. Workers return pre-serialised JSON that the main thread splices without re-parsing. The pool is bounded: `DB_READ_WORKERS` (default `min(4, CPU-1)`; 0 = inline), with a queue of `DB_READ_QUEUE_MAX` (128). A full queue gets **503 `server_busy` + `Retry-After: 1`**. A task timeout (`DB_READ_TIMEOUT_MS`) terminates the worker and returns 503 `query_timeout`. A worker crash returns 503 `worker_crashed` for the in-flight task only, and the worker is respawned with crash-loop backoff. On SIGTERM the pool drains, refuses new work (`shutting_down`) and terminates after the grace period. |
| R3-5 | Chunked ingest | Writes stay on the single main-thread writer. Ingest commits in `INGEST_CHUNK_SIZE` (64) event transactions and yields to the event loop between them. Profiling showed about 190 µs per event (12 indexes), so a 5,000-event batch used to block the loop for its whole ~1 s duration. |
| R3-6 | SSE | `GET /api/v1/events/stream` requires the same auth as `/api/v1`. It sends `hello`, then `version` frames carrying only `{eventsVersion, quotasVersion, reasons[], ts}` (no usage data, accounts or tokens), coalesced over 100 ms. There is a `: ping` heartbeat every `SSE_HEARTBEAT_MS` (15 s). Limits: `SSE_MAX_CLIENTS` 64 and `SSE_MAX_PER_IP` 8, both returning 503 `too_many_streams` + `Retry-After: 5`. A slow consumer with more than 256 KiB buffered is dropped. On close or abort the client is removed. Graceful shutdown sends a `shutdown` frame. The route is documented in `docs/openapi.json` (29 paths, 47 schemas, including 304 and ETag on every cached GET). |

## Bugs found while building and testing round 3 (fixed)

1. **Unawaited `serveRead()` hung requests.** Route handlers did `return serveRead(...)` inside `try`, so a rejected read (for example 503 `server_busy`) bypassed the `catch` and became an unhandled rejection, and the socket never got a response. Fixed with `return await` at all 9 sites. Covered by the backpressure and crash tests, which previously timed out.
2. **Idle-unref'd workers let the process exit mid-await.** Workers were `unref()`'d unconditionally, so a process with a pending task could exit. A worker is now `ref()`'d while starting or busy and only unref'd when idle.
3. **The main thread spent about 1 s on a 5k-event ingest.** Fixed by chunked ingest (R3-5). The test proves it: with chunking disabled the `/healthz` max is about 85% of the ingest time and the test fails; with chunking the test passes.
4. **`close()` resolved before the workers had exited.** Graceful shutdown could report done while worker threads (and their SQLite handles) were still alive; this was found by a flaky `workers === 0` assertion under full-suite load. `close()` now awaits each worker's exit, bounded at 1 s. Closing workers stay `ref()`'d, because otherwise an idle, unref'd worker let the loop drain mid-await.

## New tests (round 3: +99 in `tests/perf-cache-worker.test.mjs`, suite total 302, all passing)

- **Unit tests:** response cache (8), read pool (12: lazy spawn, inline/pool parity, read-only enforcement, crash self-heal, crash loop, timeout, bounded queue, drain, grace), SSE hub (6).
- **ETag per endpoint:** 11 endpoints × (200 + ETag + 304 / ingest invalidates / quota write invalidates or not), plus weak comparison, per-query ETags, miss→hit, schema conformance of cached bodies, ETag changing across restarts, and 304 accounting.
- **Read-your-writes:** 200 sequential write→read rounds, concurrent writers and readers, exports, rescan, refresh, time-bucket rollover, `CACHE_DISABLED`, LRU bound.
- **Concurrency:** 100 identical cold dashboards → exactly 1 plan and 99 coalesced; 100 distinct queries; HTTP 503 + `Retry-After` on a full queue while cache hits are still served; worker crash → 503 then 200; query timeout; no leftover workers after close.
- **Event loop:** `/healthz` P95 < 50 ms with all workers spinning and during 100 cold dashboards on 6k events, measured by a separate prober process; inline mode must be more than 3× worse. A 5,000-event ingest keeps `/healthz` responsive.
- **SSE:** 401/405, headers and `hello` schema, cookie auth, `version` on ingest and quota ingest, coalescing, no data leakage, increasing ids, heartbeat, 50 connect/abort cycles → 0 clients, per-IP and global 503, graceful shutdown frame.

## Load tests: before and after

Same host (8 cores, shared, load average 5–10 from other tenants during the runs), same script and the same 50 concurrent keep-alive clients. 4 read workers.

### 10,000 mixed requests (`--profile mixed`, identical to the round-2 run)

25% writes means nearly every read sees a new data version, so this is the **worst case for the cache** (0 hits). The gain comes from the worker pool and coalescing.

| Metric | Round 2 | Round 3 | Change |
|---|---:|---:|---:|
| Duration / throughput | 335 s / 30 req/s | 143 s / **70 req/s** | ×2.3 |
| All requests P50 / P95 / P99 / max (ms) | 1516 / 3352 / 5079 / 17174 | **542 / 2068 / 2812 / 3810** | P50 −64%, P99 −45%, max −78% |
| `/healthz` P50 / P95 / P99 (ms) | ~1370 / – / – | **1.7 / 69 / 166** | P50 ×800 better |
| `ingest` P50 / P99 (ms) | 1400–1600 / 3700–4400 (round-2 "other endpoints") | **7.0 / 427** | |
| Dashboard P50 / P99 (ms) | 1400–1600 / 3700–4400 | 1378 / 3260 | bounded by 4 workers × 13 aggregates per cold dashboard |
| Errors | 0 unexpected | 0 unexpected, 0 5xx, 0 busy, 0 timeouts, 0 crashes | |

### 25,000 mixed cold/hot requests (`--profile coldhot`, new)

Read-heavy dashboard traffic in alternating 2,500-request phases. Cold phases have ~6% writes. Hot phases have none, and polling clients revalidate with `If-None-Match`.

| Metric | Value |
|---|---|
| Duration / throughput | 60 s / **414 req/s** (×14 vs round 2) |
| Statuses | 200 × 20095, **304 × 2777**, 401 × 1330, 404 × 798; 0 unexpected |
| Read outcomes | hit 7007, 304 2777, coalesced 5771, miss (SQLite plans) 3859: **85% of reads never reached SQLite** |
| All requests P50 / P95 / P99 / max (ms) | **45 / 409 / 902 / 1545** |
| Cold phase, all (ms) | P50 167 · P95 672 · P99 1150 |
| Hot phase, all (ms) | P50 **27** · P95 148 · P99 299 · max 467 |
| `/healthz` cold / hot P50 / P99 (ms) | 5.5 / 132 · 26 / 250 |

A first 25k run with writes spread uniformly at ~6% produced only 7 hits and 0 × 304. At 186 req/s a write lands roughly every 90 ms, which is shorter than one cold read, so every entry is stale before reuse. Singleflight still saved 59% of plans (11157 coalesced vs 7719 computed), at 186 req/s with P50/P99 230/1214 ms. This is the deliberate cost of strict read-after-write. The phased run shows the cache doing its job once writes pause, which matches real fleets where devices push about once per minute.

### Server memory after GC (MiB)

| Requests | R2 10k RSS | R3 10k RSS | R3 10k heapUsed | R3 25k RSS | R3 25k heapUsed |
|---:|---:|---:|---:|---:|---:|
| 0 | 59.3 | 64.0 | 7.2 | 66.0 | 7.2 |
| 2,000 / 2,500 | 117.3 | 330.3 | 25.0 | 249.1 | 23.4 |
| 4,000 / 5,000 | 134.4 | 353.0 | 24.4 | 252.4 | 24.2 |
| 6,000 / 10,000 | 127.0 | 377.0 | 24.7 | 333.5 | 25.3 |
| 8,000 / 15,000 | 127.1 | 382.4 | 25.0 | 348.8 | 23.6 |
| 10,000 / 20,000 | 129.1 | 386.5 | 25.1 | 362.7 | 24.3 |
| – / 25,000 | – | – | – | 371.6 | 23.9 |

The heap stays flat at about 25 MiB; the +15 MiB over round 2 is the full 64-MiB-capped LRU, which holds about 24 MB of strings. RSS growth flattens. The extra RSS over round 2 is **about 50 MiB per read worker** (V8 isolate, its JSON buffers and its own SQLite connection), measured at 3k requests: 0 workers 141.5, 1 worker 195.0, 2 workers 245.8, 4 workers ~350 MiB. It is not glibc arena fragmentation: `MALLOC_ARENA_MAX=2` made no difference (351.5 vs 346.3). **No leak.** On memory-constrained hosts, use `DB_READ_WORKERS=1–2`.

### `/healthz` during concurrent cold queries (dedicated prober, 100 distinct cold dashboards on 10k events)

| Mode | Burst duration | `/healthz` P50 / P95 / P99 / max (ms) | Server event-loop delay P99 / max (ms) |
|---|---:|---|---|
| Inline (`DB_READ_WORKERS=0`, round-2 behaviour) | 6.2 s | 8.4 / 92.9 / **4071** / 4071; probes also hit `ECONNRESET` while the loop was blocked | 78 / **5121** |
| 4 workers | 2.4 s | **3.7 / 19.3–23.8 / 42–58** / 115–123 | **12–16** / 67–69 |

The server's own event loop meets the **P99 < 20 ms** goal (12–16 ms). End-to-end probe P99 is 42–58 ms. The difference is host CPU contention: prober, load generator, 4 workers and other tenants share 8 cores at load average 6–10. A CPU profile of the burst window shows the main thread about 99% idle. The test-suite gate is therefore set at P95 < 50 ms, which is stable on this host.

## Round 3 residuals

- Cold dashboard cost is still linear in history: 13 aggregates per plan. Under write-heavy load, throughput is capped by `workers × 1/plan-time`. The per-day rollup table (round-2 recommendation 1) remains the next step; it would make cold plans O(days) and is orthogonal to the cache and pool.
- Cache entries for superseded versions are only removed by LRU pressure, never proactively. This is harmless (bounded by entries and bytes) but wastes up to 64 MiB under continuous writes. Purging on version bump would be a cheap follow-up.
- About 50 MiB RSS per read worker. The default of `min(4, CPU-1)` suits a server, so containers with ≤512 MiB should set `DB_READ_WORKERS`.
