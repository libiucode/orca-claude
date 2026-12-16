import assert from "node:assert/strict";
import { execFile as execFileCb } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { buildLaunchAgentPlist, scanLocalUsage } from "../plugin/scripts/usage-reporter.mjs";

const execFile = promisify(execFileCb);
import { openUsageDb } from "../src/db.mjs";
import { collectUsFleet } from "../src/fleet-collector.mjs";
import {
  createAntigravityParserState,
  createCodexParserState,
  normalizeProjectName,
  normalizeWorkspaceUrisToProject,
  parseAntigravityTranscriptLine,
  parseClaudeJsonlLine,
  parseCodexJsonlLine,
  parseGeminiCliSessionJson,
  parseMagpieUsageLine,
} from "../src/parser.mjs";
import { calculateCostUsd, getModelRate, normalizeModel, normalizeProvider } from "../src/pricing.mjs";
import { createUsageHubServer } from "../src/server.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPORTER_SCRIPT = path.resolve(__dirname, "..", "plugin", "scripts", "usage-reporter.mjs");
const MOCK_ORCA = path.resolve(__dirname, "fixtures", "mock-orca.mjs");

test("pricing matches native Claude Code opus-5-5 list cost to 7 decimals", () => {
  const res = calculateCostUsd({
    model: "claude-opus-5-5",
    inputTokens: 2,
    outputTokens: 7,
    cacheReadTokens: 9561,
    cacheCreate5mTokens: 0,
    cacheCreate1hTokens: 11583,
  });
  assert.equal(res.canonicalModel, "claude-opus-5-5");
  assert.equal(res.provider, "claude");
  assert.equal(res.costUsd, 0.0947242);
  assert.equal(res.isFallback, false);
});

test("pricing accurately bills OpenAI Codex and Gemini models with clear fallbacks", () => {
  const codex = calculateCostUsd({
    model: "gpt-6.3-astra",
    inputTokens: 500_000,
    outputTokens: 100_000,
    cacheReadTokens: 1_000_000,
  });
  // 0.5 * $2.0 + 0.1 * $10.0 + 1.0 * $0.1 = $2.10
  assert.equal(codex.provider, "openai");
  assert.equal(codex.costUsd, 2.1);
  assert.equal(codex.isFallback, false);

  const neon = calculateCostUsd({
    model: "gemini-4-neon-xhigh",
    inputTokens: 400_000,
    outputTokens: 100_000,
    cacheReadTokens: 2_000_000,
  });
  // 0.4 * $2.5 + 0.1 * $15.0 + 2.0 * $0.25 = $3.00
  assert.equal(neon.provider, "gemini");
  assert.equal(neon.costUsd, 3.0);
  assert.equal(neon.isFallback, false);

  const g25 = calculateCostUsd({
    model: "models/gemini-2.5-flash",
    inputTokens: 1_000_000,
    outputTokens: 1_000_000,
    cacheReadTokens: 1_000_000,
  });
  // $0.30 + $2.50 + $0.03 = $2.83
  assert.equal(g25.canonicalModel, "gemini-2.5-flash");
  assert.equal(g25.provider, "gemini");
  assert.equal(g25.costUsd, 2.83);

  const unknownGemini = getModelRate("gemini-99-experimental");
  assert.equal(unknownGemini.provider, "gemini");
  assert.equal(unknownGemini.isFallback, true);
  assert.equal(unknownGemini.matchedBy, "provider_fallback");

  const hintedUnknown = calculateCostUsd({
    model: "brand-new-model-x",
    providerHint: "openai",
    inputTokens: 1_000_000,
    outputTokens: 0,
  });
  assert.equal(hintedUnknown.provider, "openai");
  assert.equal(hintedUnknown.isFallback, true);
  assert.equal(hintedUnknown.costUsd, 2.0);
});

test("model normalizer and provider aliases handle gateway prefixes and synthetic", () => {
  assert.equal(normalizeModel("remote-magpie/claude/claude-opus-5-5"), "claude-opus-5-5");
  assert.equal(normalizeModel("group/auto-claude-opus-5-5"), "claude-opus-5-5");
  assert.equal(normalizeModel("tablet-usb/claude/claude-sonnet-5-5-20261101"), "claude-sonnet-5-5");
  assert.equal(normalizeModel("codex/gpt-6.2-sol"), "gpt-6.2-sol");
  assert.equal(normalizeModel("antigravity/gemini-3.8-flash"), "gemini-3.8-flash");
  assert.equal(normalizeProvider("all"), "");
  assert.equal(normalizeProvider("gpt"), "openai");
  assert.equal(normalizeProvider("codex"), "openai");
  assert.equal(normalizeProvider("google"), "gemini");
  assert.equal(normalizeProvider("anthropic"), "claude");

  const syn = calculateCostUsd({ model: "<synthetic>", inputTokens: 10000, outputTokens: 5000 });
  assert.equal(syn.costUsd, 0);
  assert.equal(syn.provider, "system");
});

test("parser deduplicates Claude streaming rows and unifies cross-device & worktree project names", () => {
  assert.equal(normalizeProjectName("/Users" + "/dev/orca/workspaces/miaopin/feature-x"), "miaopin");
  assert.equal(normalizeProjectName("file:///Users" + "/dev/.orca/bots/bot-8"), "bot-8");
  assert.equal(
    normalizeWorkspaceUrisToProject([
      "file:///Users" + "/dev/Library/Application%20Support/orca/chat-scratch/abc",
      "file:///Users" + "/dev/orca/workspaces/claude-usage-hub/multi-provider-usage",
    ]),
    "claude-usage-hub",
  );

  const line1 = JSON.stringify({
    type: "assistant",
    uuid: "u1",
    requestId: "req_abc",
    timestamp: "2026-12-15T06:50:45.000Z",
    sessionId: "sess1",
    cwd: "/Users" + "/dev/orca/projects/codecove",
    message: {
      id: "msg_xyz",
      model: "claude-opus-5-5",
      usage: {
        input_tokens: 10,
        output_tokens: 40,
        cache_read_input_tokens: 5000,
        cache_creation_input_tokens: 1000,
        cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 1000 },
      },
    },
  });
  const line2 = JSON.stringify({
    type: "assistant",
    uuid: "u2",
    requestId: "req_abc",
    timestamp: "2026-12-15T06:50:46.000Z",
    sessionId: "sess1",
    cwd: "/home/coder/workspaces/codecove",
    message: {
      id: "msg_xyz",
      model: "claude-opus-5-5",
      usage: {
        input_tokens: 10,
        output_tokens: 194,
        cache_read_input_tokens: 5000,
        cache_creation_input_tokens: 1000,
        cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 1000 },
      },
    },
  });

  const e1 = parseClaudeJsonlLine(line1, { deviceId: "mac", deviceName: "Mac", accountId: "a@example.com" });
  const e2 = parseClaudeJsonlLine(line2, { deviceId: "us-claude-1", deviceName: "US us-claude-1", accountId: "a@example.com" });
  assert.equal(e1.event_key, e2.event_key);
  assert.equal(e1.project, "codecove");
  assert.equal(e2.project, "codecove");
  assert.equal(e1.client, "claude-code");

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cuh-db-"));
  try {
    const store = openUsageDb(path.join(tmpDir, "test.db"));
    store.ingestBatch([e1, e2], { device_id: "mac", device_name: "Mac" });
    const summary = store.getSummary({ range: "all" });
    assert.equal(summary.requests, 1);
    assert.equal(summary.output_tokens, 194);
    assert.equal(summary.cache_create_1h_tokens, 1000);
    store.close();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Codex parser handles token_usage_record primary path and token_count fallback without double-counting", () => {
  // 1. Primary path: token_usage_record + duplicate token_count in same file
  const state1 = createCodexParserState();
  const lines1 = [
    JSON.stringify({
      timestamp: "2026-12-12T09:48:21.000Z",
      type: "session_meta",
      payload: { id: "sess-codex-1", cwd: "/Users" + "/dev/orca/workspaces/codecove/fix-1", model_provider: "openai" },
    }),
    JSON.stringify({
      timestamp: "2026-12-12T09:48:22.000Z",
      type: "turn_context",
      payload: { turn_id: "turn-1", model: "gpt-6.3-astra", cwd: "/Users" + "/dev/orca/workspaces/codecove/fix-1" },
    }),
    JSON.stringify({
      timestamp: "2026-12-12T09:48:32.000Z",
      type: "token_usage_record",
      payload: {
        session_id: "sess-codex-1",
        turn_id: "turn-1",
        response_id: "resp_unique_001",
        usage: {
          input_tokens: 26673,
          cached_input_tokens: 26496,
          cache_write_input_tokens: 0,
          output_tokens: 255,
          reasoning_output_tokens: 209,
          total_tokens: 26928,
        },
      },
    }),
    // Companion token_count for the same call MUST be ignored once token_usage_record is seen
    JSON.stringify({
      timestamp: "2026-12-12T09:48:32.100Z",
      type: "event_msg",
      payload: {
        type: "token_count",
        info: {
          total_token_usage: { input_tokens: 26673, cached_input_tokens: 26496, output_tokens: 255, reasoning_output_tokens: 209, total_tokens: 26928 },
          last_token_usage: { input_tokens: 26673, cached_input_tokens: 26496, output_tokens: 255, reasoning_output_tokens: 209, total_tokens: 26928 },
        },
      },
    }),
  ];
  const evs1 = lines1.map((l) => parseCodexJsonlLine(l, state1, { deviceId: "mac", deviceName: "Mac" })).filter(Boolean);
  assert.equal(evs1.length, 1);
  assert.equal(evs1[0].provider, "openai");
  assert.equal(evs1[0].client, "codex");
  assert.equal(evs1[0].canonical_model, "gpt-6.3-astra");
  assert.equal(evs1[0].project, "codecove");
  assert.equal(evs1[0].input_tokens, 177); // 26673 - 26496
  assert.equal(evs1[0].cache_read_tokens, 26496);
  assert.equal(evs1[0].output_tokens, 255);
  assert.equal(evs1[0].thinking_tokens, 209);
  assert.equal(evs1[0].total_tokens, 26928);

  // 2. Fallback path: older Codex file with ONLY event_msg:token_count (including duplicate heartbeat)
  const state2 = createCodexParserState();
  const lines2 = [
    JSON.stringify({ timestamp: "2026-12-01T10:00:00Z", type: "session_meta", payload: { id: "sess-old", cwd: "/Users" + "/dev/myrepo" } }),
    JSON.stringify({ timestamp: "2026-12-01T10:00:01Z", type: "turn_context", payload: { model: "gpt-5.4" } }),
    JSON.stringify({
      timestamp: "2026-12-01T10:00:05Z",
      type: "event_msg",
      payload: {
        type: "token_count",
        info: {
          total_token_usage: { input_tokens: 1000, cached_input_tokens: 200, output_tokens: 50, total_tokens: 1050 },
          last_token_usage: { input_tokens: 1000, cached_input_tokens: 200, output_tokens: 50, total_tokens: 1050 },
        },
      },
    }),
    // Duplicate heartbeat with identical total_token_usage -> must be skipped
    JSON.stringify({
      timestamp: "2026-12-01T10:00:06Z",
      type: "event_msg",
      payload: {
        type: "token_count",
        info: {
          total_token_usage: { input_tokens: 1000, cached_input_tokens: 200, output_tokens: 50, total_tokens: 1050 },
          last_token_usage: { input_tokens: 1000, cached_input_tokens: 200, output_tokens: 50, total_tokens: 1050 },
        },
      },
    }),
  ];
  const evs2 = lines2.map((l) => parseCodexJsonlLine(l, state2, { deviceId: "mac", deviceName: "Mac" })).filter(Boolean);
  assert.equal(evs2.length, 1);
  assert.equal(evs2[0].input_tokens, 800);
  assert.equal(evs2[0].cache_read_tokens, 200);
  assert.equal(evs2[0].output_tokens, 50);
  assert.equal(evs2[0].canonical_model, "gpt-5.4");
});

test("Antigravity, Gemini CLI, and optional Magpie parsers extract sanitized usage accurately", () => {
  // 1. Antigravity transcript.jsonl (PLANNER_RESPONSE + CHECKPOINT inheriting model + privacy check)
  const agyState = createAntigravityParserState();
  const agyLines = [
    JSON.stringify({
      step_index: 1,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      status: "DONE",
      created_at: "2026-12-15T06:00:00Z",
      model: "gemini-4-neon-xhigh",
      input_tokens: 3531,
      cache_read_tokens: 14510,
      output_tokens: 273,
      content: "TOP_SECRET_PROMPT_CONTENT_NEVER_STORE",
      thinking: "SECRET_REASONING_TEXT_sk-live-123456",
    }),
    JSON.stringify({
      step_index: 2,
      type: "CHECKPOINT",
      status: "DONE",
      created_at: "2026-12-15T06:05:00Z",
      input_tokens: 1000,
      cache_read_tokens: 50000,
      output_tokens: 500,
    }),
  ];
  const agyEvs = agyLines
    .map((l) =>
      parseAntigravityTranscriptLine(l, agyState, {
        deviceId: "mac",
        deviceName: "Mac",
        conversationId: "conv-123",
        project: "claude-usage-hub",
      }),
    )
    .filter(Boolean);
  assert.equal(agyEvs.length, 2);
  assert.equal(agyEvs[0].provider, "gemini");
  assert.equal(agyEvs[0].client, "antigravity");
  assert.equal(agyEvs[0].total_tokens, 3531 + 14510 + 273);
  assert.equal(agyEvs[1].canonical_model, "gemini-4-neon-xhigh"); // inherited from step 1
  assert.equal(JSON.stringify(agyEvs).includes("TOP_SECRET"), false);
  assert.equal(JSON.stringify(agyEvs).includes("sk-live"), false);

  // 2. Official Gemini CLI session JSON
  const gcliJson = JSON.stringify({
    sessionId: "gcli-sess-1",
    cwd: "/Users" + "/dev/projects/demo-app",
    messages: [
      { id: "m1", type: "user", content: "SECRET_USER_MESSAGE" },
      {
        id: "m2",
        type: "gemini",
        timestamp: "2026-12-15T07:00:00Z",
        model: "gemini-2.5-pro",
        content: "SECRET_ASSISTANT_REPLY",
        tokens: { input: 5000, cached: 4000, output: 300, thoughts: 200, tool: 50, total: 5550 },
      },
    ],
  });
  const gcliEvs = parseGeminiCliSessionJson(gcliJson, { deviceId: "mac", deviceName: "Mac" });
  assert.equal(gcliEvs.length, 1);
  assert.equal(gcliEvs[0].provider, "gemini");
  assert.equal(gcliEvs[0].client, "gemini-cli");
  assert.equal(gcliEvs[0].input_tokens, 1050); // (5000 - 4000) + 50 tool
  assert.equal(gcliEvs[0].cache_read_tokens, 4000);
  assert.equal(gcliEvs[0].output_tokens, 500); // 300 + 200 thoughts
  assert.equal(gcliEvs[0].thinking_tokens, 200);
  assert.equal(gcliEvs[0].total_tokens, 5550);
  assert.equal(gcliEvs[0].project, "demo-app");
  assert.equal(JSON.stringify(gcliEvs).includes("SECRET_"), false);

  // 3. Optional Magpie parser skips claude/codex agents and zero-token probes
  assert.equal(
    parseMagpieUsageLine(JSON.stringify({ t: "2026-12-15T07:00:00Z", agent: "claude", model: "claude-opus-5-5", in: 100, out: 50 })),
    null,
  );
  assert.equal(
    parseMagpieUsageLine(JSON.stringify({ t: "2026-12-15T07:00:00Z", agent: "magpie", model: "", in: 0, out: 0 })),
    null,
  );
  const magEv = parseMagpieUsageLine(
    JSON.stringify({
      t: "2026-12-15T07:00:00Z",
      agent: "cindy",
      provider: "remote-magpie",
      model: "antigravity/gemini-3.8-flash",
      in: 1200,
      out: 300,
      cache_read: 5000,
      cache_write: 0,
    }),
    { deviceId: "mac", deviceName: "Mac" },
  );
  assert.ok(magEv);
  assert.equal(magEv.provider, "gemini");
  assert.equal(magEv.client, "magpie:cindy");
});

test("lossless SQLite migration upgrades legacy v0 and v1 schemas without losing any rows", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cuh-mig-"));
  try {
    // Case A: legacy v1 schema (has `provider`, missing `client`, plus a legacy 'other' gemini row)
    const dbV1Path = path.join(tmpDir, "v1.db");
    const rawV1 = new DatabaseSync(dbV1Path);
    rawV1.exec(`
      CREATE TABLE usage_events (
        event_key TEXT PRIMARY KEY,
        ts INTEGER NOT NULL,
        day_cst TEXT NOT NULL,
        month_cst TEXT NOT NULL,
        device_id TEXT NOT NULL,
        device_name TEXT NOT NULL,
        source_type TEXT NOT NULL,
        account_id TEXT NOT NULL,
        project TEXT NOT NULL,
        session_id TEXT NOT NULL DEFAULT '',
        request_id TEXT NOT NULL DEFAULT '',
        message_id TEXT NOT NULL DEFAULT '',
        raw_model TEXT NOT NULL,
        canonical_model TEXT NOT NULL,
        provider TEXT NOT NULL,
        input_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        cache_read_tokens INTEGER NOT NULL DEFAULT 0,
        cache_create_5m_tokens INTEGER NOT NULL DEFAULT 0,
        cache_create_1h_tokens INTEGER NOT NULL DEFAULT 0,
        thinking_tokens INTEGER NOT NULL DEFAULT 0,
        total_tokens INTEGER NOT NULL DEFAULT 0,
        cost_usd REAL NOT NULL DEFAULT 0,
        ingested_at INTEGER NOT NULL
      );
      INSERT INTO usage_events VALUES (
        'legacy_claude_1', 1797319000000, '2026-12-15', '2026-12',
        'us-claude-1', 'US us-claude-1', 'us_fleet', 'alice@example.com', 'codecove',
        's1', 'r1', 'm1', 'claude-opus-5-5', 'claude-opus-5-5', 'claude',
        100, 200, 1000, 0, 0, 0, 1300, 0.01, 1797319000000
      );
      INSERT INTO usage_events VALUES (
        'legacy_gemini_other', 1797319001000, '2026-12-15', '2026-12',
        'mac-1', 'Mac', 'mac_plugin', 'dev@example.com', 'demo',
        's2', 'r2', 'm2', 'gemini-2.5-pro', 'gemini-2.5-pro', 'other',
        500, 100, 0, 0, 0, 0, 600, 0.002, 1797319001000
      );
    `);
    rawV1.close();

    const storeV1 = openUsageDb(dbV1Path);
    const allSummary = storeV1.getSummary({ range: "all" });
    assert.equal(allSummary.requests, 2);
    const byProv = storeV1.getProvidersSummary({ range: "all" });
    const provMap = Object.fromEntries(byProv.map((p) => [p.provider, p]));
    assert.equal(provMap.claude.requests, 1);
    assert.deepEqual(provMap.claude.clients, ["claude-code"]);
    assert.equal(provMap.gemini.requests, 1);
    assert.deepEqual(provMap.gemini.clients, ["antigravity"]);
    storeV1.close();

    // Case B: ultra-legacy v0 schema (missing BOTH `provider` and `client`)
    const dbV0Path = path.join(tmpDir, "v0.db");
    const rawV0 = new DatabaseSync(dbV0Path);
    rawV0.exec(`
      CREATE TABLE usage_events (
        event_key TEXT PRIMARY KEY,
        ts INTEGER NOT NULL,
        day_cst TEXT NOT NULL,
        month_cst TEXT NOT NULL,
        device_id TEXT NOT NULL,
        device_name TEXT NOT NULL,
        source_type TEXT NOT NULL,
        account_id TEXT NOT NULL,
        project TEXT NOT NULL,
        session_id TEXT NOT NULL DEFAULT '',
        request_id TEXT NOT NULL DEFAULT '',
        message_id TEXT NOT NULL DEFAULT '',
        raw_model TEXT NOT NULL,
        canonical_model TEXT NOT NULL,
        input_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        cache_read_tokens INTEGER NOT NULL DEFAULT 0,
        cache_create_5m_tokens INTEGER NOT NULL DEFAULT 0,
        cache_create_1h_tokens INTEGER NOT NULL DEFAULT 0,
        thinking_tokens INTEGER NOT NULL DEFAULT 0,
        total_tokens INTEGER NOT NULL DEFAULT 0,
        cost_usd REAL NOT NULL DEFAULT 0,
        ingested_at INTEGER NOT NULL
      );
      INSERT INTO usage_events VALUES (
        'v0_row', 1797319000000, '2026-12-15', '2026-12',
        'mac-1', 'Mac', 'mac_plugin', 'alice@example.com', 'codecove',
        's1', 'r1', 'm1', 'claude-sonnet-5-5', 'claude-sonnet-5-5',
        100, 50, 0, 0, 0, 0, 150, 0.001, 1797319000000
      );
    `);
    rawV0.close();

    const storeV0 = openUsageDb(dbV0Path);
    const v0Provs = storeV0.getProvidersSummary({ range: "all" });
    assert.equal(v0Provs.length, 1);
    assert.equal(v0Provs[0].provider, "claude");
    assert.deepEqual(v0Provs[0].clients, ["claude-code"]);
    storeV0.close();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("host fleet collector scans read-only container dirs and is idempotent", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cuh-fleet-"));
  try {
    const home1 = path.join(tmpDir, "instances", "claude-1", "home");
    const proj1 = path.join(home1, ".claude", "projects", "-home-coder-workspaces-codecove");
    fs.mkdirSync(proj1, { recursive: true });
    fs.writeFileSync(
      path.join(home1, ".claude.json"),
      JSON.stringify({ oauthAccount: { emailAddress: "alice@example.com" } }),
    );
    const sample = JSON.stringify({
      type: "assistant",
      requestId: "req_100",
      timestamp: new Date().toISOString(),
      cwd: "/home/coder/workspaces/codecove",
      message: {
        id: "msg_100",
        model: "claude-opus-5-5",
        usage: { input_tokens: 100, output_tokens: 200, cache_read_input_tokens: 1000 },
      },
    });
    fs.writeFileSync(path.join(proj1, "s1.jsonl"), sample + "\n" + sample + "\n");

    const stateDir = path.join(tmpDir, "state");
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(
      path.join(stateDir, "quota.json"),
      JSON.stringify({
        "claude-1": {
          five_hour_pct: 12.0,
          five_hour_resets_at: Math.floor(Date.now() / 1000) + 3600,
          seven_day_pct: 25.0,
          seven_day_resets_at: Math.floor(Date.now() / 1000) + 86400,
        },
      }),
    );

    const store = openUsageDb(path.join(tmpDir, "hub.db"));
    const r1 = collectUsFleet(store, { instancesDir: path.join(tmpDir, "instances"), stateDir });
    assert.equal(r1.instances_scanned, 1);
    assert.equal(r1.events_ingested, 2);
    assert.equal(r1.quotas_updated, 1);

    // Second scan should read 0 new files
    const r2 = collectUsFleet(store, { instancesDir: path.join(tmpDir, "instances"), stateDir });
    assert.equal(r2.files_scanned, 0);
    assert.equal(r2.events_ingested, 0);

    const byAcct = store.getBreakdown({ range: "all" }, "account");
    assert.equal(byAcct.length, 1);
    assert.equal(byAcct[0].key, "alice@example.com");
    assert.equal(byAcct[0].requests, 1);
    assert.equal(byAcct[0].quota.five_hour_pct, 12);
    assert.deepEqual(byAcct[0].providers, ["claude"]);
    store.close();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("HTTP server enforces auth, supports multi-provider ingest, filtering, /api/v1/providers, stacked timeseries, and static UI", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cuh-srv-"));
  const token = "test-secret-token-1234567890";
  const { server, shutdown } = createUsageHubServer({
    dbPath: path.join(tmpDir, "srv.db"),
    ingestToken: token,
    dashboardToken: token,
    scanIntervalMs: 0,
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  const now = Date.now();

  try {
    // 1. Unauthenticated API must fail closed (401)
    assert.equal((await fetch(`${base}/api/v1/dashboard`)).status, 401);
    assert.equal((await fetch(`${base}/api/dashboard`)).status, 401);
    assert.equal((await fetch(`${base}/api/v1/providers`)).status, 401);
    assert.equal((await fetch(`${base}/api/providers`)).status, 401);
    assert.equal((await fetch(`${base}/plugin/plugin.json`)).status, 401);

    // 2. Static UI, favicon (zero 404), and path traversal protection
    assert.equal((await fetch(`${base}/ui/index.html`)).status, 200);
    assert.equal((await fetch(`${base}/ui/styles.css`)).status, 200);
    assert.equal((await fetch(`${base}/ui/app.js`)).status, 200);
    assert.equal((await fetch(`${base}/favicon.ico`)).status, 204);
    assert.equal((await fetch(`${base}/ui/../../package.json`)).status, 404);
    const shell = await (await fetch(`${base}/`)).text();
    assert.ok(shell.includes("/ui/styles.css") && shell.includes("/ui/app.js"), "shell references modular assets");
    for (const asset of ["styles.css", "app.js", "chart.js", "format.js"]) {
      const res = await fetch(`${base}/ui/${asset}`);
      assert.equal(res.status, 200, `/ui/${asset}`);
      assert.match(res.headers.get("content-type"), asset.endsWith(".css") ? /text\/css/ : /javascript/);
    }

    // 3. Authenticated multi-provider ingest (Claude + OpenAI Codex + Gemini Antigravity)
    const batch = [
      {
        request_id: "req_claude_1",
        message_id: "msg_claude_1",
        ts: now,
        account_id: "owner@example.com",
        client: "claude-code",
        project: "codecove",
        raw_model: "claude-opus-5-5",
        input_tokens: 1000,
        output_tokens: 500,
        cache_read_tokens: 10000,
      },
      {
        event_key: "a1b2c3d4e5f60718293a4b5c6d7e8f90",
        request_id: "resp_codex_1",
        ts: now,
        account_id: "codex:openai",
        client: "codex",
        project: "codecove",
        raw_model: "gpt-6.3-astra",
        input_tokens: 2000,
        output_tokens: 400,
        cache_read_tokens: 20000,
        thinking_tokens: 150,
      },
      {
        event_key: "11223344556677889900aabbccddeeff",
        request_id: "step:1",
        ts: now,
        account_id: "antigravity@mac",
        client: "antigravity",
        project: "usage-hub",
        raw_model: "gemini-4-neon-xhigh",
        input_tokens: 3000,
        output_tokens: 600,
        cache_read_tokens: 30000,
      },
    ];

    const ing = await fetch(`${base}/api/v1/ingest`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        device: { device_id: "mac-1", device_name: "Mac mini", source_type: "mac_plugin" },
        events: batch,
      }),
    });
    assert.equal(ing.status, 200);
    assert.equal((await ing.json()).accepted, 3);

    // Re-ingest same batch -> idempotent dedup
    const ing2 = await fetch(`${base}/api/v1/ingest`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        device: { device_id: "mac-1", device_name: "Mac mini", source_type: "mac_plugin" },
        events: batch,
      }),
    });
    assert.equal(ing2.status, 200);

    // 4. Login via cookie and verify /api/v1/dashboard + /api/v1/providers + /api/providers
    const login = await fetch(`${base}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token }),
    });
    assert.equal(login.status, 200);
    const cookie = login.headers.get("set-cookie").split(";")[0];

    const dash = await (await fetch(`${base}/api/v1/dashboard?range=30d`, { headers: { Cookie: cookie } })).json();
    assert.equal(dash.summary.requests, 3);
    assert.equal(dash.summary.active_providers, 3);
    assert.equal(dash.summary.active_clients, 3);
    assert.equal(dash.summary.thinking_tokens, 150);
    assert.equal(dash.byProvider.length, 3);
    assert.equal(dash.byClient.length, 3);
    assert.equal(dash.timeseriesByProvider.length, 1);
    assert.ok(dash.timeseriesByProvider[0].providers.claude);
    assert.ok(dash.timeseriesByProvider[0].providers.openai);
    assert.ok(dash.timeseriesByProvider[0].providers.gemini);
    assert.deepEqual(
      dash.filterOptions.providers.map((p) => p.key),
      ["claude", "openai", "gemini"],
    );

    const provRes = await (await fetch(`${base}/api/v1/providers?range=30d`, { headers: { Cookie: cookie } })).json();
    assert.equal(provRes.providers.length, 3);
    const totalCostShare = provRes.providers.reduce((a, p) => a + p.cost_share_pct, 0);
    assert.ok(totalCostShare >= 99.5 && totalCostShare <= 100.5);

    const aliasRes = await fetch(`${base}/api/providers?range=30d`, { headers: { Cookie: cookie } });
    assert.equal(aliasRes.status, 200);
    const dashAliasRes = await fetch(`${base}/api/dashboard?range=30d`, { headers: { Cookie: cookie } });
    assert.equal(dashAliasRes.status, 200);
    assert.equal((await dashAliasRes.json()).summary.requests, 3);

    // 5. Filter by ?provider=openai, ?provider=gemini, ?provider=all
    const openaiDash = await (
      await fetch(`${base}/api/v1/dashboard?range=30d&provider=openai`, { headers: { Cookie: cookie } })
    ).json();
    assert.equal(openaiDash.summary.requests, 1);
    assert.equal(openaiDash.byModel[0].key, "gpt-6.3-astra");
    assert.equal(openaiDash.byModel[0].provider, "openai");
    assert.equal(openaiDash.byModel[0].thinking_tokens, 150);
    assert.equal(openaiDash.byModel[0].pricing_match, "exact_prefix");

    const tsSplit = await (
      await fetch(`${base}/api/v1/timeseries?range=30d&bucket=day&groupBy=provider`, { headers: { Cookie: cookie } })
    ).json();
    assert.equal(tsSplit.rows.length, 1);
    assert.equal(tsSplit.byProvider.length, 1);
    assert.equal(tsSplit.byProvider[0].providers.gemini.requests, 1);

    // 5b. "today" carries a 24-slot CST hourly series; legacy fields stay intact; other ranges send null.
    const todayDash = await (await fetch(`${base}/api/v1/dashboard?range=today`, { headers: { Cookie: cookie } })).json();
    assert.ok(Array.isArray(todayDash.timeseries) && Array.isArray(todayDash.timeseriesByProvider), "legacy series kept");
    assert.equal(todayDash.hourlyByProvider.length, 24);
    assert.deepEqual(todayDash.hourlyByProvider.map((r) => r.hour), Array.from({ length: 24 }, (_, i) => i));
    assert.equal(todayDash.hourlyByProvider[7].bucket, "07:00");
    const nowHour = Math.floor(((now / 1000 + 8 * 3600) % 86400) / 3600);
    const hourRow = todayDash.hourlyByProvider[nowHour];
    assert.equal(hourRow.requests, 3);
    assert.ok(hourRow.providers.claude && hourRow.providers.openai && hourRow.providers.gemini);
    const hourlyCost = todayDash.hourlyByProvider.reduce((a, r) => a + r.cost_usd, 0);
    assert.ok(Math.abs(hourlyCost - todayDash.summary.cost_usd) < 1e-6, "hourly cost sums to the day's total");
    assert.equal(dash.hourlyByProvider, null);
    const tsHour = await (await fetch(`${base}/api/v1/timeseries?range=today&bucket=hour`, { headers: { Cookie: cookie } })).json();
    assert.equal(tsHour.rows.length, 24);
    assert.equal(tsHour.rows[nowHour].requests, 3);

    // 6. Filtered CSV & JSON export
    const csvText = await (
      await fetch(`${base}/api/v1/export.csv?range=30d&provider=gemini`, {
        headers: { Authorization: `Bearer ${token}` },
      })
    ).text();
    assert.ok(csvText.includes("gemini-4-neon-xhigh"));
    assert.ok(csvText.includes("antigravity"));
    assert.equal(csvText.includes("gpt-6.3-astra"), false);
    assert.equal(csvText.includes("claude-opus-5-5"), false);

    const jsonExp = await (
      await fetch(`${base}/api/v1/export.json?range=30d&provider=all`, {
        headers: { Authorization: `Bearer ${token}` },
      })
    ).json();
    assert.equal(jsonExp.count, 3);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    shutdown();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("end-to-end cusage CLI syncs synthetic Claude + Codex + Gemini sources with symlink dedup and zero secret leakage", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cuh-e2e-"));
  const fakeHome = path.join(tmpDir, "home");
  const fakeConfigDir = path.join(tmpDir, "cfg");
  const token = "e2e-secret-token-1234567890";
  const SECRET_PROMPT = "NEVER_LEAK_PROMPT_CONTENT_999";
  const SECRET_CRED = "sk-ant-" + "oat01-FAKE-SECRET-TOKEN";

  // 1. Setup synthetic Claude, Codex (plus symlinked CODEX_HOME), Antigravity (+ summaries DB), and Gemini CLI
  const claudeProj = path.join(fakeHome, ".claude", "projects", "-Users-dev-orca-projects-demo");
  fs.mkdirSync(claudeProj, { recursive: true });
  fs.writeFileSync(
    path.join(fakeHome, ".claude.json"),
    JSON.stringify({ oauthAccount: { emailAddress: "dev@example.com", oauthToken: SECRET_CRED } }),
  );
  fs.writeFileSync(
    path.join(claudeProj, "s1.jsonl"),
    JSON.stringify({
      type: "assistant",
      requestId: "req_e2e_1",
      timestamp: new Date().toISOString(),
      cwd: "/Users" + "/dev/orca/projects/demo",
      message: {
        id: "msg_e2e_1",
        model: "claude-opus-5-5",
        content: [{ type: "text", text: SECRET_PROMPT }],
        usage: { input_tokens: 100, output_tokens: 200, cache_read_input_tokens: 1000 },
      },
    }) + "\n",
  );

  const codexSess = path.join(fakeHome, ".codex", "sessions", "2026", "12", "15");
  fs.mkdirSync(codexSess, { recursive: true });
  fs.writeFileSync(path.join(fakeHome, ".codex", "auth.json"), JSON.stringify({ access_token: SECRET_CRED }));
  fs.writeFileSync(
    path.join(codexSess, "rollout-1.jsonl"),
    [
      JSON.stringify({ timestamp: new Date().toISOString(), type: "session_meta", payload: { id: "cs1", cwd: "/Users" + "/dev/orca/workspaces/demo/feat-1", model_provider: "openai" } }),
      JSON.stringify({ timestamp: new Date().toISOString(), type: "turn_context", payload: { turn_id: "t1", model: "gpt-6.2-sol" } }),
      JSON.stringify({ timestamp: new Date().toISOString(), type: "response_item", payload: { type: "message", content: SECRET_PROMPT } }),
      JSON.stringify({
        timestamp: new Date().toISOString(),
        type: "token_usage_record",
        payload: {
          session_id: "cs1",
          turn_id: "t1",
          response_id: "resp_e2e_codex_1",
          usage: { input_tokens: 5000, cached_input_tokens: 4000, output_tokens: 300, reasoning_output_tokens: 120, total_tokens: 5300 },
        },
      }),
    ].join("\n") + "\n",
  );

  // Symlinked CODEX_HOME pointing to same sessions/ to verify symlink dedup
  const symlinkCodexHome = path.join(fakeHome, "alt-codex-home");
  fs.mkdirSync(symlinkCodexHome, { recursive: true });
  fs.symlinkSync(path.join(fakeHome, ".codex", "sessions"), path.join(symlinkCodexHome, "sessions"));

  // Antigravity transcript + conversation_summaries.db
  const agyRoot = path.join(fakeHome, ".gemini", "antigravity-cli");
  const agyLogDir = path.join(agyRoot, "brain", "conv-e2e-1", ".system_generated", "logs");
  fs.mkdirSync(agyLogDir, { recursive: true });
  const sumDb = new DatabaseSync(path.join(agyRoot, "conversation_summaries.db"));
  sumDb.exec(`
    CREATE TABLE conversation_summaries (conversation_id TEXT, title TEXT, workspace_uris TEXT);
    INSERT INTO conversation_summaries VALUES ('conv-e2e-1', '${SECRET_PROMPT}', '["file://${"/Users"}/dev/orca/workspaces/demo/worktree-a"]');
  `);
  sumDb.close();
  fs.writeFileSync(
    path.join(agyLogDir, "transcript.jsonl"),
    JSON.stringify({
      step_index: 1,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      status: "DONE",
      created_at: new Date().toISOString(),
      model: "gemini-4-neon-high",
      input_tokens: 2000,
      cache_read_tokens: 10000,
      output_tokens: 400,
      content: SECRET_PROMPT,
    }) + "\n",
  );

  // Official Gemini CLI session
  const gcliChats = path.join(fakeHome, ".gemini", "tmp", "demo-proj", "chats");
  fs.mkdirSync(gcliChats, { recursive: true });
  fs.writeFileSync(
    path.join(gcliChats, "session-2026-12-15.json"),
    JSON.stringify({
      sessionId: "gcli-e2e-1",
      cwd: "/Users" + "/dev/orca/projects/demo",
      messages: [
        {
          id: "gm1",
          type: "gemini",
          timestamp: new Date().toISOString(),
          model: "gemini-2.5-pro",
          content: SECRET_PROMPT,
          tokens: { input: 3000, cached: 1000, output: 200, thoughts: 50, total: 3250 },
        },
      ],
    }),
  );

  const { server, store, shutdown } = createUsageHubServer({
    dbPath: path.join(tmpDir, "e2e.db"),
    ingestToken: token,
    dashboardToken: token,
    scanIntervalMs: 0,
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  const cliEnv = {
    ...process.env,
    USAGE_HUB_HOME: fakeHome,
    USAGE_HUB_CONFIG_DIR: fakeConfigDir,
    CODEX_HOME: symlinkCodexHome,
    CLAUDE_CONFIG_DIR: "",
    ORCA_CLI_COMMAND: `${process.execPath} ${MOCK_ORCA}`,
  };

  try {
    // Configure CLI
    await execFile(process.execPath, [REPORTER_SCRIPT, "config", "--url", base, "--token", token, "--device", "TestMac"], {
      env: cliEnv,
    });

    // Dry-run JSON
    const { stdout: dryOut } = await execFile(process.execPath, [REPORTER_SCRIPT, "sync", "--dry-run", "--json"], {
      env: cliEnv,
      encoding: "utf8",
    });
    const dryJson = JSON.parse(dryOut);
    assert.equal(dryJson.totalEvents, 4);
    assert.equal(dryJson.bySource.codex.files, 1); // symlinked duplicate skipped!
    assert.equal(dryJson.byProvider.claude.events, 1);
    assert.equal(dryJson.byProvider.openai.events, 1);
    assert.equal(dryJson.byProvider.gemini.events, 2);

    // Full sync -> uploads 4 events
    const { stdout: syncOut1 } = await execFile(process.execPath, [REPORTER_SCRIPT, "sync", "--full"], {
      env: cliEnv,
      encoding: "utf8",
    });
    assert.ok(syncOut1.includes("SYNC_OK: uploaded 4"));
    // `cusage sync` piggy-backs a callable-account quota sync (throttled afterwards)
    assert.ok(syncOut1.includes("QUOTAS_OK: synced 6 callable account(s)"), syncOut1);
    const qRows = store.listAccountQuotas();
    assert.equal(qRows.length, 6);
    assert.ok(qRows.some((r) => r.account_label === "dev@example.com" && r.five_hour_pct === 42));
    for (const leak of ["SECRET", "sk-", "ya29.", "session="]) {
      assert.equal(JSON.stringify(qRows).includes(leak), false, `quota rows leak ${leak}`);
    }

    // Incremental second sync -> 0 new events
    const { stdout: syncOut2 } = await execFile(process.execPath, [REPORTER_SCRIPT, "sync"], {
      env: cliEnv,
      encoding: "utf8",
    });
    assert.ok(syncOut2.includes("SYNC_OK: 0 new events"));
    assert.equal(syncOut2.includes("QUOTAS_OK"), false, "quota sync is throttled between runs");

    // CLI providers & filtered models commands
    const { stdout: provOut } = await execFile(process.execPath, [REPORTER_SCRIPT, "providers", "--range", "30d", "--json"], {
      env: cliEnv,
      encoding: "utf8",
    });
    const provCli = JSON.parse(provOut);
    assert.equal(provCli.providers.length, 3);

    const { stdout: gemModelsOut } = await execFile(
      process.execPath,
      [REPORTER_SCRIPT, "models", "--range", "30d", "--provider", "gemini", "--json"],
      { env: cliEnv, encoding: "utf8" },
    );
    const gemModels = JSON.parse(gemModelsOut);
    assert.equal(gemModels.rows.length, 2);
    assert.ok(gemModels.rows.every((r) => r.provider === "gemini"));

    // CLI table rendering check for providers & summary with --provider filter
    const { stdout: provTable } = await execFile(process.execPath, [REPORTER_SCRIPT, "providers", "--range", "30d"], {
      env: cliEnv,
      encoding: "utf8",
    });
    assert.ok(provTable.includes("Claude (Anthropic)"));
    assert.ok(provTable.includes("OpenAI (GPT / Codex)"));
    assert.ok(provTable.includes("Gemini (Google / Antigravity)"));

    const { stdout: sumOpenai } = await execFile(
      process.execPath,
      [REPORTER_SCRIPT, "summary", "--range", "30d", "--provider", "openai"],
      { env: cliEnv, encoding: "utf8" },
    );
    assert.ok(sumOpenai.includes("provider=openai"));

    // Verify LaunchAgent plist generator
    const plist = buildLaunchAgentPlist({
      nodeBin: "/usr/local/bin/node",
      scriptPath: "/path/to/usage-reporter.mjs",
      intervalMinutes: 5,
      logDir: "/tmp/logs",
    });
    assert.ok(plist.includes("<integer>300</integer>"));
    assert.ok(plist.includes("com.usagehub.cusage-sync"));

    // Strict privacy verification: ZERO secrets or prompts stored anywhere in Hub DB
    const exported = store.exportEvents({ range: "all" }, 100);
    assert.equal(exported.length, 4);
    const dump = JSON.stringify(exported);
    assert.equal(dump.includes(SECRET_PROMPT), false);
    assert.equal(dump.includes(SECRET_CRED), false);
    assert.ok(exported.every((r) => r.project === "demo"));
  } finally {
    await new Promise((resolve) => server.close(resolve));
    shutdown();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("real local machine dry-run scan emits strictly sanitized schema with zero credential leakage", async () => {
  const scan = await scanLocalUsage(
    { deviceId: "dry-check", deviceName: "dry-check" },
    { full: true, home: os.homedir() },
  );
  const allowedKeys = new Set([
    "event_key",
    "ts",
    "device_id",
    "device_name",
    "source_type",
    "client",
    "provider",
    "account_id",
    "project",
    "session_id",
    "request_id",
    "message_id",
    "raw_model",
    "input_tokens",
    "output_tokens",
    "cache_read_tokens",
    "cache_create_5m_tokens",
    "cache_create_1h_tokens",
    "thinking_tokens",
  ]);
  const secretRe = /\b(sk-ant-|sk-proj-|AIza[0-9A-Za-z_-]{20}|ghp_[0-9A-Za-z]{20}|Bearer\s+[A-Za-z0-9._-]{16})/i;
  for (const ev of scan.events) {
    for (const k of Object.keys(ev)) {
      assert.ok(allowedKeys.has(k), `Unexpected event key: ${k}`);
    }
    const serialized = JSON.stringify(ev);
    assert.equal(secretRe.test(serialized), false, "Detected secret-like token in sanitized event");
  }
});
