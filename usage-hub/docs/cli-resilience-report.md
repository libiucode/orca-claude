# cusage CLI / Spool / Cursor Resilience Report (Soak Node 4/5)

Branch: `soak/node4-cli-sync-resilience` · Scope: `plugin/scripts/usage-reporter.mjs`,
`plugin/scripts/hook-sync.mjs`, `scripts/install-client.sh` · Zero new dependencies.

## 1. Bugs found and fixed

The CLI contract is unchanged: same commands, flags, output prefixes (`SYNC_OK`,
`SYNC_SPOOLED`, `SYNC_WARN`, `QUOTAS_OK`, `ORCA_WARN`, ...) and file layout. Old
`cursors.json` and `sync.lock` formats are still read.

### Sync lock (`sync.lock`)
| # | Bug | Impact | Fix |
|---|-----|--------|-----|
| L1 | A lock was treated as stale only by age (5 min), with no check on whether its pid was alive | A crashed or SIGKILLed sync blocked every sync for 5 minutes; a live sync running longer than 5 minutes had its lock stolen, so two syncs ran at once | Lock file holds `pid / token / hostname`. A dead pid on the same host is reclaimed at once. A live pid keeps the lock for up to 60 min. Locks from another host (or with no pid) expire after `USAGE_HUB_LOCK_STALE_MS` (default 10 min) |
| L2 | Stale takeover did `exists → stat → unlink → open(wx)` | Two contenders could both unlink and both acquire, or a slow contender could delete a fresh lock | Takeover renames the lock atomically to a private name, then checks the token. If it moved a fresh lock by mistake, it puts it back |
| L3 | `releaseLock()` deleted the lock without checking who owned it | After a takeover, the old owner deleted the new owner's lock | Release deletes the lock only if its token matches ours |
| L4 | Any `open()` error (EACCES, EROFS, ENOSPC) was reported as "Another sync is already running." and exited 0 | Permission problems were silently hidden | Now prints `SYNC_LOCK_ERROR: ... (EACCES)` and exits 1 |
| L5 | SIGINT/SIGTERM left the lock behind | Blocked the next sync | Signal handlers release the lock and exit with 130/143 |

### Incremental cursors (`cursors.json`)
| # | Bug | Impact | Fix |
|---|-----|--------|-----|
| C1 | Offsets were computed by decoding to a UTF-8 string and re-encoding with `Buffer.byteLength` | Invalid UTF-8 bytes (decoded to U+FFFD, 3 bytes) made the cursor drift, causing torn lines and lost events | Newline search and offsets now work on raw bytes. CRLF is handled too |
| C2 | Truncation was detected only when `size < offset` | Rotation or replacement with an equal-or-larger file was read from the old offset: data lost and lines torn | The cursor stores `ino` and a fingerprint of the first ≤256 bytes. A new inode or a changed head means rescan from 0 |
| C3 | When a log was rotated, lines written after the last scan but before the rename were lost | Usage was silently dropped (Magpie / proxy logs) | `readIncremental` looks for a sibling file with the old inode (`usage.jsonl.1`) and reads its unread tail first. Nothing is lost and nothing is sent twice |
| C4 | One unreadable or vanished file (`EACCES`, race with delete) threw out of `scanLocalUsage` | The whole sync aborted for every source | Each file read is wrapped; that file is skipped and the rest are scanned |
| C5 | A partial last line that never got a newline and was larger than memory | Unbounded `Buffer.allocUnsafe(size - offset)` | Reads are capped per file at `USAGE_HUB_MAX_READ_BYTES` (default 256 MB). A single line larger than the cap is skipped instead of stalling forever |
| C6 | Cursors of deleted files were kept forever | `cursors.json` grew without bound | Cursors of missing files are pruned on every real sync |
| C7 | `cursors.json.tmp` had a fixed name | Two processes could interleave writes (dry-run / tests) | Temp name now includes the pid |

### Offline spool (`spool.jsonl`)
| # | Bug | Impact | Fix |
|---|-----|--------|-----|
| S1 | A spool line of `null` (or any line that wasn't an object) made `dedupInMemory` throw `TypeError` | **Every future sync crashed forever** and the spool was never cleared | Spool entries are validated (object with a string `event_key`). Corrupt lines are skipped |
| S2 | On failure the order was `saveCursors → clearSpool → appendSpool` | A crash between those steps advanced the cursors while the spool was empty: **events lost for good** | The spool is written atomically (tmp + rename) **before** cursors advance. If the spool can't be written, cursors are not advanced |
| S3 | A failure partway through a batched upload re-spooled **all** events | Batches already accepted were uploaded again (idempotent server-side, but wasted bandwidth and spool space) | Only the unsent tail is spooled. The message reports `(N event(s) already uploaded)` |
| S4 | The spool had no size limit | A Hub outage lasting weeks gave an unbounded file and memory use | Capped at `USAGE_HUB_SPOOL_MAX_EVENTS` (default 200 000), keeping the newest. Dropped events are reported |

### Hub client (`hubFetch`)
| # | Bug | Impact | Fix |
|---|-----|--------|-----|
| H1 | The timeout was cleared as soon as headers arrived | A Hub that sent headers then stalled the body hung the CLI (and the background hook) forever, with no fallback | The timeout now covers the body; the request then falls back to the next URL |
| H2 | A 200 with a non-object JSON body was accepted | Misleading results | Treated as a failure, so the fallback is tried |
| H3 | Timeouts surfaced as `This operation was aborted` | Hard to diagnose | Message is now `Timeout after Nms from <hub>` (redacted). Timeout is configurable with `USAGE_HUB_HTTP_TIMEOUT_MS` |

401/403 still never falls back to the other Hub (a token problem shouldn't send the token to the fallback); events are spooled.

### `cusage quotas` / `quota-bridge`
| # | Bug | Impact | Fix |
|---|-----|--------|-----|
| Q1 | `JSON.parse(stdout)` failed on banner or warning lines printed before the JSON | Quotas showed nothing | New `parseOrcaJsonOutput` skips leading noise and a BOM. Empty, HTML, `null` or scalar output gives a clear error |
| Q2 | Timeouts and `ENOBUFS` produced raw `spawnSync ... ETIMEDOUT` text | Unclear errors | Messages are now `orca account list timed out after Nms` and `output exceeded 16MB`. Timeout is configurable with `USAGE_HUB_ORCA_TIMEOUT_MS` |
| Q3 | Unknown provider keys were used raw; `PROVIDER_DISPLAY[key]` hit the prototype chain (`__proto__`, `constructor`) | Labels like `[object Object]`, junk provider ids, arbitrarily long keys | Keys are slugged (`[A-Za-z0-9_.-]`, max 40), prototype keys are rejected, and lookups use `Object.hasOwn` |
| Q4 | `quota-bridge` had no `error` handler on the server | `EADDRINUSE` crashed with a stack trace | Now prints `QUOTA_BRIDGE_ERROR: cannot listen ... (EADDRINUSE)` and exits 1 |
| Q5 | `quota-bridge` had no SIGINT/SIGTERM handling | launchd stop or Ctrl-C killed in-flight refreshes | Graceful `server.close()` with a 5 s hard limit, exit 0 |
| Q6 | A malformed request URL threw inside the handler | Unhandled rejection | Now returns 400 |
| Q7 | Records without `buckets` crashed the table renderer | `TypeError` | Guarded |

### Table rendering
| # | Bug | Impact | Fix |
|---|-----|--------|-----|
| T1 | `padL` truncated values wider than the column | **Wrong numbers shown**: `$1234567.89` became `$1234567.8` | Numbers are never truncated. An overflowing cell keeps a separating space |
| T2 | `padR` used `.length` | CJK and emoji names broke alignment, and truncation could split surrogate pairs | Padding now measures display width (CJK, fullwidth and emoji count as 2 columns; combining marks and ZWJ as 0). Truncation never splits a pair and adds `…` |
| T3 | No thousands separators; `1e12` rendered as `1000.00B` | Large values were hard to read | `$12,345.68`, `¥72,500.00`, `2.50T`. NaN and Infinity are shown as 0 |
| T4 | A missing `summary` or `rows` (or `null` fields) crashed the command or printed `undefined%` / `$NaN` | Bad output or a crash | Payloads that aren't objects or arrays fall back to the empty state |
| T5 | Control characters in labels (`\n`, ESC) | Broke rows and could inject terminal escapes | Replaced with spaces |
| T6 | `status` crashed on a missing `summary` and then wrongly reported `UNREACHABLE` | Misleading status | Guarded |

### `hook-sync.mjs`
| # | Bug | Impact | Fix |
|---|-----|--------|-----|
| K1 | Spawn errors (`EAGAIN`, `EMFILE`) arrive asynchronously as an `error` event that nothing listened for | The hook crashed with a non-zero exit, which Claude Code shows as a hook failure | Error listener added. Uncaught errors and rejections exit 0 |
| K2 | Writing `{}` to a closed stdout raised EPIPE | Same as K1 | stdout errors are swallowed |
| K3 | Nothing bounded the hook's runtime | Risk of blocking Claude Code | A 1.5 s watchdog (`unref`'d, so it never delays a normal exit) forces exit 0. Also added: a missing-reporter guard and `USAGE_HUB_HOOK_DISABLE=1` |

### `install-client.sh`
| # | Bug | Impact | Fix |
|---|-----|--------|-----|
| I1 | A flag with no value hit `shift 2` under `set -e`, and `--url --token x` took `--token` as the URL | The script exited 1 with no message, or misconfigured silently | `need_value` checks every value flag: exit 2 with a message |
| I2 | If the Hub was down during `sync --full`, the whole install aborted under `set -e` | Daemon and bridge were never installed, although events were already safely spooled | The initial sync failure is now a warning only |
| I3 | The token was passed in curl's argv | Visible in `ps` | Passed on stdin with `curl --config -` (quotes and backslashes escaped) |
| I4 | Downloads wrote straight into the install dir | A failed or partial download overwrote a working install | Each file downloads to a temp file, then `mv`. Also added: `--retry 2`, connect/max timeouts, a check that curl exists, numeric checks for `--sync-interval` and `--bridge-port`, and a warning for unknown arguments |

## 2. Fault-injection test suite

`tests/cli-resilience.test.mjs`: **71 tests** in 8 groups. Every test uses its own
`/tmp` `USAGE_HUB_HOME` and config dir, plus local mock Hubs or the real `createUsageHubServer`;
all of them are cleaned up afterwards. `tests/fixtures/mock-orca-chaos.mjs` stands in for the
orca CLI in these modes: banner, garbage, empty, empty-list, ok:false, crash, hang.

| Group | Tests | Covers |
|-------|------:|--------|
| A. Formatting | 6 | K/M/B/T boundaries, `$10,000+` / `¥`, display width, CJK/emoji ellipsis, no number truncation, control characters |
| B. Quotas parsing | 9 | Banner/BOM/empty/HTML/`null`, empty lists, partial provider errors, expired accounts, `__proto__`/odd keys, 500 buckets, orca hang, 4 chaos modes as subprocesses, table empty state |
| C. quota-bridge | 5 | 8 concurrent requests → 1 orca call, debounce, `?force=1`, 401/404/healthz, 502 not cached, SIGTERM → exit 0, EADDRINUSE → exit 1 |
| D. Cursors | 11 | Append-only increments, partial lines, truncation, same-inode rewrite, rotation into a bigger file (0 lost / 0 dup), rotation to empty, invalid UTF-8 + CRLF, legacy cursors, read cap, unreadable file, Magpie rotation tail recovery |
| E. Sync / spool / lock | 19 | Hub down → spool → recover → replay → re-replay idempotent (real Hub row count), 503/hang/stalled-body/HTML → fallback, 401 doesn't fall back, both down, partial batch (650 events, 2nd batch 503 → 250 spooled, each delivered once), corrupt spool, spool cap, unconfigured, **6 concurrent processes**, dead-pid / live-pid / foreign-host locks, SIGTERM mid-upload, EACCES config dir, cursor pruning, quota piggyback doesn't affect the exit code |
| F. hook-sync | 5 | `{}` + exit 0 in under 1.5 s and the background upload still lands, hung Hub (the background job spools), missing reporter or no config, disable flag, 2 MB stdin + closed stdout |
| G. Report subcommands | 14 | `summary` `accounts` `devices` `projects` `models` `daily` `clients` `providers` × (table, `--json`, `--cny`, `--range`) against the real Hub, `--provider/--client/--model/--device/--project` filters, `status` (connected, unreachable, unconfigured), Hub down → `ERROR:` exit 1, 10B+/`$123,456.79`/CJK alignment, malformed payloads, unknown command / help |
| H. install-client.sh | 2 | Missing values / non-numeric interval → exit 2; a failed download keeps the existing install, leaves no temp files and never prints the token |

**Regression proof:** run against the original `main` scripts (with export shims so the
module imports resolve), **38 of the 71 tests fail**. With the fixes, all 71 pass, and
`npm test` passes 91/91 (20 existing + 71 new). All 91 passed on 3 back-to-back runs (≈40 s each).

## 3. New environment variables

All are optional. The defaults keep the previous behaviour, except the spool cap and the lock
rules described above.

| Variable | Default | Purpose |
|----------|---------|---------|
| `USAGE_HUB_HTTP_TIMEOUT_MS` | 15000 | Per-Hub request timeout, covering headers and body |
| `USAGE_HUB_SPOOL_MAX_EVENTS` | 200000 | Upper limit on the offline spool (newest events kept) |
| `USAGE_HUB_LOCK_STALE_MS` | 600000 | Expiry for locks from another host or without a pid |
| `USAGE_HUB_MAX_READ_BYTES` | 268435456 | Maximum bytes read from one log file per sync |
| `USAGE_HUB_ORCA_TIMEOUT_MS` | 25000 | Timeout for `orca account list --json` |
| `USAGE_HUB_HOOK_DISABLE` | unset | `1` turns the Stop/SessionEnd hook into a no-op |
| `USAGE_HUB_BATCH_SIZE` | 400 | Events per ingest request (max 5000) *(round 2)* |
| `USAGE_HUB_429_RETRIES` | 4 | Retries on HTTP 429 against the same Hub before failing over *(round 2)* |
| `USAGE_HUB_429_MAX_WAIT_MS` | 30000 | Longest single wait for `Retry-After` / backoff *(round 2)* |
| `USAGE_HUB_DOCTOR_TIMEOUT_MS` | 5000 | `cusage doctor` Hub probe timeout *(round 2)* |
| `USAGE_HUB_DOCTOR_ORCA_TIMEOUT_MS` | 8000 | `cusage doctor` orca probe timeout *(round 2)* |
| `USAGE_HUB_SYSTEMD_DIR` | `~/.config/systemd/user` | Where `cusage daemon` writes systemd units (`--unit-dir` overrides) *(round 2)* |
| `USAGE_HUB_SYSTEMCTL` | unset | `0` skips every `systemctl --user` call (same as `--no-systemctl`) *(round 2)* |
| `USAGE_HUB_DAEMON_PLATFORM` | `os.platform()` | Forces darwin / linux / win32 daemon behaviour (tests) *(round 2)* |

## 4. Known limitations / follow-ups

- ~~`collectLocalQuotas` blocks the quota-bridge event loop~~. **Resolved in round 2**: see §6.1.
- When a Codex rollout file is rotated, the Codex parser state is reset, so the recovered tail
  is parsed with fresh state. Codex doesn't rotate its rollout files in practice; Claude and
  Magpie are line-independent and unaffected.
- The spool cap evicts the **oldest events by `ts`**, but only after an idempotent `event_key`
  compaction (round 2), so duplicates never cost real events. If a Hub outage outlasts the cap,
  the dropped count is reported on stderr and in `cusage spool status`, but the events aren't
  recovered (the source logs still hold them; `cusage sync --full` re-reads them).
- Windows: inode values from `fs.stat` are used when non-zero. If they're unavailable, detection
  falls back to size and the head fingerprint.

## 5. Verification commands

```sh
node --check plugin/scripts/usage-reporter.mjs
node --check plugin/scripts/hook-sync.mjs
node --check tests/cli-resilience.test.mjs
bash -n scripts/install-client.sh
node --check tests/cli-advanced.test.mjs
npm test            # 167 tests: 166 pass, 1 skipped (PowerShell parse check, no pwsh on Linux)
```

## 6. Round 2: async quotas, spool engine, doctor, systemd, Windows installer

Commits on `soak/node4-cli-sync-resilience`: `13bfcfd` async orca, `ef49bb0` spool engine,
`1b98d0d` systemd, `1107918` doctor, `1936f0b` PowerShell installer, `3e6dc99` advanced
suite + 429 backoff. Docs are in the final commit.

### 6.1 Non-blocking quota collection and quota-bridge singleflight
- `runOrcaAccountListAsync` / `collectLocalQuotasAsync` use `spawn` instead of `execFileSync`:
  - a strict timeout that SIGKILLs the child, so a wedged orca can't ignore it;
  - a 16 MB stdout cap; stderr is discarded;
  - the child is always reaped (the promise settles only on `close`, so no zombies).
  
  `cusage quotas`, the quota step of `sync`, and `quota-bridge` all use it. The synchronous
  `collectLocalQuotas` export is kept for API compatibility and returns identical records (tested).
- `quota-bridge` singleflight: every request that arrives during a refresh shares the same orca
  run. `/healthz` now reports `inFlight`, `inFlightMs`,
  `stats{requests, orcaRuns, coalesced, debounced, failures}`, and the bridge's own
  `eventLoop{maxMs,p99Ms,meanMs}` (`?resetLoop=1` resets it). `fetch` is warmed up before
  "listening" is printed, so the first refresh doesn't pay undici's lazy compile.
- Measured with a mock orca that takes 2 s:
  - `/healthz` p50 4–6 ms, p95 8–16 ms;
  - bridge event-loop p99 about 22 ms;
  - previously `/healthz` blocked for the full 2 s.
  
  20 concurrent `POST /refresh` give exactly 1 orca run, 19 coalesced, and 1 Hub push.

### 6.2 Spool engine and `cusage spool status|compact|flush`
- `writeSpool` first **compacts** by `event_key`, keeping the most complete copy (highest
  `output_tokens`, the same rule as the Hub's upsert). Only if the queue is still over the cap does
  it **evict the oldest events by `ts`**. Writes are chunked and fsync'd, then committed with an
  atomic rename.
- Lifetime metrics are kept in `spool-stats.json`: `compactions`, `duplicatesRemoved`,
  `dropped`, `invalidSkipped`, `flushes`, `flushedEvents`, and the `last*At` timestamps.
- `cusage spool status [--json]` shows:
  - events, unique keys, duplicates and invalid lines;
  - bytes, cap usage %, and the oldest/newest `ts`;
  - lifetime metrics and lock state.
- `cusage spool compact [--json]` runs under the sync lock and rewrites the queue in place.
- `cusage spool flush [--json]` runs under the sync lock and uploads the spool only, without
  scanning logs. Upload is batched, and after a partial failure only the unsent tail is kept.
  It reports `sent`, `accepted`, `batches`, `remaining`, `ms`, `eventsPerSec` and `maxRssMB`.
  If the lock is held it exits 2 with `SPOOL_BUSY`; if the Hub fails it exits 1.

### 6.3 HTTP 429 handling (bug found by the 50k replay test)
Replaying a large spool hit the Hub's 180 requests/min ingest limit. The client treated 429 as an
outage: it failed over to the fallback Hub, then spooled, and the replay never finished in one run.
- **Client fix:** `hubFetch` retries 429 on the *same* Hub, honouring `Retry-After` (seconds or an
  HTTP date, otherwise backoff of 1/2/4/8 s, each wait capped). It only gives up after
  `USAGE_HUB_429_RETRIES`.
- **Server fix:** the Hub now sends `Retry-After` on rate-limited `/api/v1/ingest` and
  `/api/v1/quotas/ingest`, computed from the sliding window.

### 6.4 `cusage doctor [--json] [--strict]`
Each check prints `[PASS]`, `[WARN]` or `[FAIL]`, plus a fix hint.

| Check | What it verifies |
|-------|------------------|
| `runtime.node` | Node.js version |
| `config.file` | config.json exists and is valid |
| `config.permissions` | 0600 expected: WARN for group-readable, FAIL for world-readable |
| `config.dir_permissions` | 0700 expected |
| `config.required` | hubUrl and token are set |
| `hub.primary` / `hub.fallback` | Probed concurrently. 401 means the token was rejected (FAIL). If the primary is down but the fallback works, the primary is a WARN |
| `sources.*` | Each `projects/`, `sessions/` or `brain/` dir that actually gets walked is readable. A configured dir with no `projects/` is a WARN |
| `spool.backlog` / `spool.integrity` | A backlog is a WARN; at 90% of the cap or more it's a FAIL |
| `sync.lock` | A live owner is a PASS; a stale lock is a WARN |
| `orca.cli` | Live quotas are optional, so failures are a WARN (time-bounded) |
| `daemon` | LaunchAgent / systemd timer / Scheduled Task hint |

Exit code: 1 if any check FAILs; 2 if any check WARNs and `--strict` is set; otherwise 0.
Output never contains the token.

### 6.5 Linux / WSL2 `systemd --user`
`cusage daemon install|uninstall|install-bridge|uninstall-bridge|status [--json]` generates
three units:
- `usagehub-sync.service`: oneshot, `Nice=10`, idle I/O;
- `usagehub-sync.timer`: `OnBootSec=2min`, `OnUnitActiveSec=<N>min`, with jitter;
- `usagehub-quota-bridge.service`: `Restart=on-failure`, graceful SIGTERM.

It then runs `systemctl --user daemon-reload` and `enable --now`.
- ExecStart quoting is systemd-correct: quotes, `\`, `%%` and `$$` are escaped. Newlines are
  rejected, so nothing can be injected into a unit file.
- No secrets are ever written into a unit.
- Options:
  - `--unit-dir` / `USAGE_HUB_SYSTEMD_DIR` and `--no-systemctl` allow fully offline `/tmp` testing;
  - `--print-only` prints the units without writing them;
  - `--cron` keeps the old crontab hint.
- A failing `systemctl` (for example WSL without systemd) only produces a warning, plus a
  `wsl.conf [boot] systemd=true` hint, and the units are still written.

### 6.6 Credential-free installers
- `cusage config --secrets-stdin` reads the token (and optional refresh secret) from stdin, as
  JSON or as lines. `install-client.sh` now pipes credentials into it instead of passing
  `--token` in argv.
- `scripts/install-client.ps1` (served publicly at `/install.ps1`; `/api/v1/onboarding` now
  includes `installCommandWindows`):
  - **credentials:** the token comes from `$env:USAGE_HUB_TOKEN` or a `Read-Host -AsSecureString`
    prompt (BSTR zeroed afterwards); there are **no credential parameters**;
  - **downloads:** the token is sent only in an in-process header; each file is downloaded
    atomically;
  - **local setup:** a junction into `~\.claude\skills`, a `cusage.cmd` shim added to the user
    PATH, and secrets piped to `cusage config --secrets-stdin`;
  - **ACL lock:** the config dir and files get a protected **owner-only ACL**
    (`SetAccessRuleProtection($true,$false)`, current-user SID, FullControl);
  - **sync:** the initial sync failure is non-fatal, and `-InstallDaemon` registers a Scheduled
    Task (`IgnoreNew`, 15-minute limit, no credentials in the task).
  
  It hasn't been run on Windows from here (there's no PowerShell on this Linux host). The tests
  check its structure, and the real parser check runs wherever `pwsh` is installed.

### 6.7 `tests/cli-advanced.test.mjs`: 76 tests
Helpers are shared in `tests/fixtures/cli-harness.mjs`. The mock orca gained a delay mode, an
invocation counter, and okfalse-exit and >16 MB modes.

| Group | Tests | Covers |
|-------|------:|--------|
| A. Async orca | 9 | Parse, SIGKILL timeout + reap (pid checked dead), >16 MB, ENOENT, okfalse-exit, crash exit code, banner, **event-loop lag < 100 ms during a 2 s orca**, async and sync results identical, `cusage quotas` doesn't leave orphans |
| B. Bridge | 6 | **/healthz p95 < 50 ms while a 2 s refresh runs**, bridge loop p99 < 50 ms, **20 concurrent /refresh give 1 orca run**, debounce and `?force=1`, 401 storms never spawn orca, SIGTERM mid-refresh exits 0, failure counting |
| C. Spool | 17 | Compaction rules, compact before evict, evict by `ts`, `status`/`compact`/`flush` (JSON and text), 0600 + no tmp leftovers, lock busy gives exit 2, flush that skips scanning, Hub down, partial batches, fallback, unconfigured, real-Hub idempotency, a normal sync after flush |
| C2. 429 | 4 | `Retry-After` parsing, retry on the same Hub with no failover, retries exhausted means spooled, the real Hub sends `Retry-After` |
| D. Doctor | 16 | Healthy all-PASS, text format, `--strict` exit 2, unconfigured, 0644/0640/0755, required fields, primary down with fallback up, both down, hanging Hub, 401 with no token leak, EACCES sources, missing dirs, backlog/cap/integrity, stale and live locks, orca missing or hanging, darwin and win32 daemon checks |
| E. systemd | 13 | Templates, quoting, newline rejection, interval clamp, env passthrough, install with no secrets, `--unit-dir` idempotency, bridge lifecycle and status JSON, `--print-only`, **fake `systemctl` on PATH** (reload/enable/disable/is-active), a failing `systemctl`, `--cron` and darwin, usage |
| F. Installers | 8 | `parseSecretsInput`, `--secrets-stdin` (keeping an existing secret, malformed input), **full `install-client.sh` end-to-end against the real Hub** (config 0600, links, backfill uploaded, token never printed), ps1 static checks, pwsh parse (skipped without pwsh), `/install.ps1` + onboarding |
| G. Stress | 3 | **50k spool flush**, **50k log lines: offline → spool → recovery → idempotent re-replay**, compacting 100k lines down to 50k |

### 6.8 50k spool replay performance
Measured against the real Hub (in-process SQLite) on `us-claude-4` (8 vCPU, a shared host) during
the full `npm test` run:

| Scenario | Result |
|----------|--------|
| `cusage spool flush`: 55,000 lines (50,000 unique + 5,000 duplicates) | **50,000 sent / 50,000 accepted / 0 remaining**, 125 batches, **4.2k–6.5k events/s (7.7–13.2 s)**, peak RSS **180–183 MB**. The Hub shows exactly 50,000 requests |
| `cusage sync`: 50,000 log lines, Hub down | Spooled in about 2.0–2.3 s |
| `cusage sync`: same lines, Hub back | 50,000 uploaded in 7–18 s; spool cleared |
| Re-injecting the entire spool and flushing again (crash replay) | Hub count stays **50,000**: zero duplicates. RSS about 182 MB |
| `cusage spool compact`: 100,000 lines with 50% duplicates | 50,000 kept in **1.5–2.1 s** |

### 6.9 Verification
Two consecutive full `npm test` runs: **167 tests, 166 pass, 1 skipped, 0 fail** both times, about
80 s each. `node --check` is clean on every `.mjs` file, and `bash -n scripts/install-client.sh` is
clean. No `/tmp/cuh-*` sandboxes are left behind.

## 7. Round 3: gzip transport, `watch` / `report` / `diff`, verifiable bundles

### 7.1 Transparent gzip uploads (client) and bomb-safe gzip ingest (Hub)
- **Client (`hubFetch`):** the JSON body is serialized once. When it is **≥ 32 KB**
  (`USAGE_HUB_GZIP_MIN_BYTES`), it is gzipped and sent with `Content-Encoding: gzip`. The same
  compressed buffer is reused on 429/5xx retries and failover. Opt-outs: the global flag `--no-gzip`
  (accepted before or after the subcommand), `USAGE_HUB_GZIP=0`, or `"gzip": false` in
  `config.json`.
- **Compatibility fallback:** an older Hub or proxy may answer a gzip request with **415** or
  **400**. The client then resends the same batch **uncompressed straight away**, without using a
  retry attempt, and remembers that Hub URL as plain-only for the rest of the process.
  `spool flush --json` reports a `network` block: `requests`, `rawBytes`, `wireBytes`,
  `gzipRequests`, `gzipFallbacks`, `gzipMs` and `compressionRatio`.
- **Hub (`readJsonBody`):**
  - `identity` / `gzip` / `x-gzip` are accepted; any other encoding gets **415**.
  - gzip is inflated as a *stream* (`req → createGunzip`), and the inflated size is capped at the
    same 4 MB limit (1 MB for `/quotas/ingest`). Past the cap, it unpipes and destroys the
    decompressor and returns **413 "Decompressed payload too large"**. A 64 MB-of-zeros bomb (about
    64 KB on the wire) is therefore rejected without inflating it: memory does not grow by 64 MB.
  - A corrupt, truncated, or plain-text body labelled gzip gets **400 "Invalid gzip body"**.
  - The wire-size cap still applies before decompression.

### 7.2 100k-event benchmark: gzip vs plain
Measured with the real Hub (in-process SQLite), `USAGE_HUB_BATCH_SIZE=2000` (50 batches), during
the full parallel `npm test` on `us-claude-4`:

| Mode | Wire bytes | Raw JSON | Ratio | Time (100k events) | Throughput | gzip CPU | Peak RSS |
|------|-----------|----------|-------|--------------------|------------|----------|----------|
| gzip (default) | **1.14 MB** | 42.70 MB | **37.5×** | 17.9–22.9 s | 4.4k–5.6k ev/s | 0.97–1.22 s | 202–230 MB |
| `--no-gzip` | 42.70 MB | 42.70 MB | 1× | 18.0–25.0 s | 4.0k–5.6k ev/s | 0 | 239–259 MB |

- gzip saves **41.56 MB, 97.3% of upload bytes**, costing about 1 s of CPU per 100k events. On loopback, wall-clock time is dominated by SQLite inserts and varies run to run (three runs), so gzip pays off on real, bandwidth-limited links.
- Both modes ended with exactly **100,000 events on the Hub and 0 remaining**.
- Spool events are very repetitive, so real logs compress less well. The test only asserts a
  reduction of more than 75%.

### 7.3 `cusage watch`
`cusage watch [--interval 15] [--range today] [--provider all|claude|openai|…] [--cny] [--once] [--no-color]`

- The frame shows:
  - cost, tokens, requests and cache-hit rate;
  - provider share bars;
  - per-account 5H/7D quota bars: red ≥ 90%, yellow ≥ 70%, otherwise green; a missing value shows
    `—`;
  - Hub latency, or `UNREACHABLE (reason)`;
  - spool backlog and lock holder.
- **TTY:** hides the cursor and redraws each frame in place (`ESC[H ESC[2J`). On **SIGINT/SIGTERM**
  it restores the cursor (`ESC[?25h`) and exits 0.
- **Not a TTY** (pipes, logs, CI): plain frames separated by `---`, never any escape codes.
- `--once` prints a single frame. It exits 0 when the Hub answered and 1 otherwise, so it can be
  used as a health probe.
- Colour is off with `--no-color` or `NO_COLOR`, and forced on with `FORCE_COLOR=1`.
  `USAGE_HUB_WATCH_FORCE_TTY=1` is for tests.
- The minimum interval is 1 s.

### 7.4 `cusage report` and `cusage diff`
- `cusage report --range today|7d|30d|90d|month|all --format md|csv|json [--local] [--cny] [--output FILE]`
  - Breaks usage down by provider, model, project and day.
  - **Online** mode reads `/api/v1/breakdown`. **`--local`** aggregates the local Claude/Codex/Gemini
    logs plus the spool, with no Hub, token or config needed. It uses the same UTC+8 day boundaries,
    the same `<synthetic>` exclusion and the same model canonicalization, so request and token totals
    **match the Hub exactly** for every dimension (tested for today, 7d, 30d and all). Cost shows as
    `n/a` locally because pricing lives on the Hub.
  - CSV output guards against formula injection (`'=…`) and quotes RFC-4180 fields; Markdown escapes
    `|` and newlines. `--output` writes atomically with mode 0600.
- `cusage diff [--range today|7d|30d] [--cny] [--json]`
  - Compares the current window with the equal-length window just before it.
  - Covers summary metrics (cache-hit rate as a percentage-point delta), providers, and the top 10
    models, each marked `new`, `gone` or both periods.
  - Division by zero is handled: 0→0 is 0%, 0→x is shown as `new` (`pct: null`), x→0 is -100%.
    Negative growth is shown with a sign. Neither text nor JSON ever contains `NaN` or `Infinity`.
  - *Bug fixed by the tests:* `diffPeriods` used to emit `delta: null` when a period had no summary
    fields. It now treats them as 0.

### 7.5 `cusage export-bundle` / `cusage verify-bundle`
- **Export:** `cusage export-bundle --output FILE [--source local|hub] [--range …] [--include-spool] [--json]`
  - Writes a gzip JSON bundle (`usagehub-usage-bundle`, `version: 1`) holding `events.jsonl` and
    `summary.json`.
  - The manifest records the SHA-256, byte size and record count of every file. A `manifestSha256`
    is computed over the canonical (key-sorted) header plus manifest.
  - Events are reduced to a **field whitelist** (token counts, model, provider, project,
    device/session ids, cost), deduplicated by `event_key`, and have control characters stripped.
    **No prompts or response text are ever written.**
  - The exporter verifies its own output before writing. It aborts with `BUNDLE_ABORTED <code>`
    rather than write an invalid or leaky bundle, then writes atomically with mode 0600.
- **Verify:** `cusage verify-bundle FILE [--json]` prints `BUNDLE_OK` or `BUNDLE_INVALID <code>: …`.
  The exit code is that of the first error:

| Code | Exit | Meaning |
|------|------|---------|
| `E_READ` | 2 | Unreadable file |
| `E_FORMAT` | 10 | Not a bundle |
| `E_VERSION` | 11 | Unsupported version |
| `E_MANIFEST` | 12 | Header or manifest edited (manifestSha256 mismatch) |
| `E_MISSING_FILE` | 13 | A listed file is missing, or an unlisted file was added |
| `E_HASH` | 14 | A file's SHA-256 or size does not match |
| `E_RECORDS` | 15 | Line count or eventCount mismatch, or invalid JSON |
| `E_SCHEMA` | 16 | Negative or non-integer tokens, `total_tokens` that do not add up, missing key or ts |
| `E_DUP_KEY` | 17 | Duplicate `event_key` |
| `E_SUM` | 18 | `summary.json` totals or per-provider sums (requests, tokens, cost) do not match the events |
| `E_SECRET` | 19 | Credential-like value (`sk-…`, `ghp_…`, JWT, `Bearer …`, private key) |
| `E_CONTENT` | 20 | Non-whitelisted field or oversized free text (possible prompt/body leak) |

- The tests also cover an attacker who **re-seals** every hash after tampering. Such edits are still
  caught by the semantic checks: schema, duplicate keys, sums, the secret scan and the content
  whitelist.

### 7.6 `tests/cli-watch-gzip-report.test.mjs`: 140 tests

| Group | Tests | Covers |
|-------|-------|--------|
| A. Hub gzip & bombs | 20 | gzip, x-gzip, identity; 64 MB bomb gets 413 without RSS growth; 413 on quotas; corrupt, truncated or mislabelled bodies get 400; non-JSON gets 400; br/deflate/compress/zstd get 415; Hub healthy afterwards; exact cap ±1 byte |
| B. Client gzip | 12 | Threshold; `MIN_BYTES=0`; four opt-outs; 415 and 400 fallback is remembered (one gzip attempt, then plain); 429 retry keeps gzip; real Hub end to end; per-Hub fallback during failover |
| C. 100k benchmark | 3 | gzip vs plain, zero loss, more than 75% byte reduction |
| D. watch | 22 | `asciiBar`, frame rendering, colour thresholds, null quotas, token-share fallback, UNREACHABLE plus spool, `--cny`, `--provider` alias, `--once` exit codes, non-TTY frames plus SIGTERM, TTY escape codes plus SIGINT cursor restore, `--no-color`/`NO_COLOR` |
| E. report | 20 | Hub and `--local` agree in 4 ranges × 4 dimensions; window sizes; md/csv/json; `--output` mode 0600; `--cny`; no-config local; Hub down; invalid arguments; empty window; CSV injection; md escaping; synthetic exclusion; UTC+8 range bounds |
| F. diff | 19 | 9 `pctChange` cases (0/0, x/0, 0/x, negatives); window arithmetic; new/gone/both; empty periods; top-N; negative growth on the real Hub; `--cny`; errors |
| G. bundles | 44 | Build, dedup, whitelist, round-trip; **22 tamper scenarios across all 11 verify codes**, including re-sealed attacks; secrets never echoed; CLI local/hub/range/spool export; file permissions plus SHA; CLI exit codes 0/2/10/14; multi-error JSON; export self-abort |

### 7.7 Verification
- `node --check` passes on every `.mjs` file, and `bash -n scripts/install-client.sh` passes.
- Two consecutive full `npm test` runs: **307 tests, 306 pass, 1 skipped, 0 fail** both times
  (99–107 s each).
- A round-2 timing flake was fixed: the orca hang-timeout test now allows for node not starting
  within the timeout while the 100k benchmark loads the CPU.
- No `/tmp/cuh-*` sandboxes are left behind.
