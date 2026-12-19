import assert from "node:assert/strict";
import { execFile as execFileCb } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createQuotaBridge, parseOrcaAccountList } from "../plugin/scripts/usage-reporter.mjs";
import {
  claudeReadingToQuotaEntry,
  claudeStreamJsonToQuotaEntry,
  createFleetBridge,
  refreshFleetQuotas,
  scrubExecArgv,
  splitExecTemplate,
} from "../scripts/fleet-quota-bridge.mjs";
import { openUsageDb } from "../src/db.mjs";
import { collectUsFleet } from "../src/fleet-collector.mjs";
import { readCooldowns, redactSecrets, sanitizeQuotaRecord } from "../src/quotas.mjs";
import { createUsageHubServer } from "../src/server.mjs";

const execFile = promisify(execFileCb);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE = path.join(__dirname, "fixtures", "orca-account-list.json");
const MOCK_ORCA = path.join(__dirname, "fixtures", "mock-orca.mjs");
const MOCK_FLEET = path.join(__dirname, "fixtures", "mock-orca-fleet.mjs");
const REPORTER = path.resolve(__dirname, "..", "plugin", "scripts", "usage-reporter.mjs");
const TOKEN = "quota-test-token-1234567890";
const SECRET_MARKERS = ["SECRET", "sk-", "ya29.", "session=", "rt-", "oauthToken", "accessToken", "refreshToken", "apiKey"];

function loadFixture() {
  return JSON.parse(fs.readFileSync(FIXTURE, "utf8"));
}

async function startHub(opts = {}) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cuh-q-"));
  const hub = createUsageHubServer({
    dbPath: path.join(tmpDir, "hub.db"),
    ingestToken: TOKEN,
    dashboardToken: TOKEN,
    scanIntervalMs: 0,
    refreshEnv: {},
    ...opts,
  });
  await new Promise((r) => hub.server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${hub.server.address().port}`;
  const auth = { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" };
  const close = async () => {
    await new Promise((r) => hub.server.close(r));
    hub.shutdown();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  };
  return { ...hub, base, auth, tmpDir, close };
}

function makeFleet(tmpDir) {
  const instances = path.join(tmpDir, "instances");
  const stateDir = path.join(tmpDir, "state");
  fs.mkdirSync(stateDir, { recursive: true });
  for (let i = 1; i <= 5; i++) {
    const home = path.join(instances, `claude-${i}`, "home");
    fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
    fs.writeFileSync(
      path.join(home, ".claude.json"),
      JSON.stringify({
        oauthAccount: { emailAddress: `node${i}@example.com`, organizationType: "claude_pro", oauthToken: "sk-ant-" + "oat01-SECRET-NODE" },
      }),
    );
    fs.writeFileSync(path.join(home, ".claude", ".credentials.json"), JSON.stringify({ accessToken: "sk-ant-" + "SECRET-CRED" }));
  }
  const nowSec = Math.floor(Date.now() / 1000);
  fs.writeFileSync(
    path.join(stateDir, "quota.json"),
    JSON.stringify({
      "claude-1": { five_hour_pct: 12, five_hour_resets_at: nowSec + 3600, seven_day_pct: 30, seven_day_resets_at: nowSec + 86400, updated_at: nowSec - 60 },
      "claude-2": { five_hour_pct: 85, five_hour_resets_at: nowSec + 3600, seven_day_pct: 40, seven_day_resets_at: nowSec + 86400, updated_at: nowSec - 60 },
    }),
  );
  fs.writeFileSync(path.join(stateDir, "cooldown.json"), JSON.stringify({ "claude-4": { until: nowSec + 1800, reason: "5h limit" } }));
  return { instances, stateDir };
}

test("account_quotas migration is lossless on legacy DBs (and repairs a partial table)", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cuh-mig-"));
  try {
    const dbPath = path.join(tmpDir, "legacy.db");
    const raw = new DatabaseSync(dbPath);
    raw.exec(`
      CREATE TABLE usage_events (event_key TEXT PRIMARY KEY, ts INTEGER NOT NULL, day_cst TEXT NOT NULL, month_cst TEXT NOT NULL,
        device_id TEXT NOT NULL, device_name TEXT NOT NULL, source_type TEXT NOT NULL, account_id TEXT NOT NULL, project TEXT NOT NULL,
        session_id TEXT NOT NULL DEFAULT '', request_id TEXT NOT NULL DEFAULT '', message_id TEXT NOT NULL DEFAULT '',
        raw_model TEXT NOT NULL, canonical_model TEXT NOT NULL, input_tokens INTEGER NOT NULL DEFAULT 0, output_tokens INTEGER NOT NULL DEFAULT 0,
        cache_read_tokens INTEGER NOT NULL DEFAULT 0, cache_create_5m_tokens INTEGER NOT NULL DEFAULT 0, cache_create_1h_tokens INTEGER NOT NULL DEFAULT 0,
        thinking_tokens INTEGER NOT NULL DEFAULT 0, total_tokens INTEGER NOT NULL DEFAULT 0, cost_usd REAL NOT NULL DEFAULT 0, ingested_at INTEGER NOT NULL);
      CREATE TABLE fleet_quotas (instance TEXT PRIMARY KEY, env_name TEXT NOT NULL, account_id TEXT NOT NULL, five_hour_pct REAL,
        five_hour_resets_at INTEGER DEFAULT 0, five_hour_status TEXT DEFAULT '', seven_day_pct REAL, seven_day_resets_at INTEGER DEFAULT 0,
        seven_day_status TEXT DEFAULT '', updated_at INTEGER NOT NULL);
      CREATE TABLE account_quotas (quota_key TEXT PRIMARY KEY, provider TEXT, account_id TEXT);
    `);
    raw.prepare(`INSERT INTO usage_events VALUES ('k1', ?, '2026-12-15', '2026-12', 'd', 'D', 'mac', 'a@example.com', 'p', '', '', '', 'claude-opus-5-5', 'claude-opus-5-5', 1, 2, 3, 0, 0, 0, 6, 0.5, ?)`).run(Date.now(), Date.now());
    raw.prepare(`INSERT INTO fleet_quotas VALUES ('claude-1', 'us-claude-1', 'n1@example.com', 33, 0, '', 44, 0, '', ?)`).run(Date.now());
    raw.prepare(`INSERT INTO account_quotas VALUES ('legacy:key', 'codex', 'keep@example.com')`).run();
    raw.close();

    const store = openUsageDb(dbPath);
    const cols = new Set(store.db.prepare("PRAGMA table_info(account_quotas)").all().map((c) => c.name));
    for (const c of ["quota_key", "provider", "source", "group_label", "account_id", "account_label", "node_name", "plan_type", "status",
      "five_hour_pct", "five_hour_resets_at", "seven_day_pct", "seven_day_resets_at", "monthly_pct", "monthly_resets_at",
      "buckets_json", "credits_json", "cooldown_until", "cooldown_reason", "error_message", "updated_at_ms"]) {
      assert.ok(cols.has(c), `column ${c}`);
    }
    assert.equal(store.exportEvents({ range: "all" }).length, 1);
    const rows = store.listAccountQuotas();
    assert.ok(rows.find((r) => r.quota_key === "legacy:key" && r.account_id === "keep@example.com"), "pre-existing row kept");
    const seeded = rows.find((r) => r.quota_key === "us_fleet:claude-1");
    assert.equal(seeded.five_hour_pct, 33);
    assert.equal(seeded.account_id, "n1@example.com");
    store.close();
    // Re-open is idempotent
    const again = openUsageDb(dbPath);
    assert.equal(again.listAccountQuotas().length, 2);
    again.close();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("US fleet: all 5 nodes discovered from instances/quota/cooldown, never reading credentials", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cuh-fl5-"));
  try {
    const { instances, stateDir } = makeFleet(tmpDir);
    const store = openUsageDb(path.join(tmpDir, "hub.db"));
    const rep = collectUsFleet(store, { instancesDir: instances, stateDir });
    assert.equal(rep.nodes_discovered, 5);
    assert.equal(rep.quotas_updated, 2);
    const { accounts, summary } = store.getAllQuotas({ expectedFleetNodes: ["claude-1", "claude-2", "claude-3", "claude-4", "claude-5"] });
    const fleet = accounts.filter((a) => a.group_key === "us_fleet");
    assert.deepEqual(fleet.map((a) => a.node_name), ["claude-1", "claude-2", "claude-3", "claude-4", "claude-5"]);
    assert.equal(summary.fleet_nodes, 5);
    assert.equal(fleet[0].account_label, "node1@example.com");
    assert.equal(fleet[0].plan_type, "pro");
    assert.equal(fleet[0].state, "ok");
    assert.equal(fleet[1].state, "warn");
    assert.equal(fleet[2].state, "pending");
    assert.equal(fleet[3].state, "cooldown");
    assert.equal(fleet[3].cooldown_reason, "5h limit");
    assert.equal(JSON.stringify(accounts).includes("SECRET"), false);

    // Newest updated_at wins: a fresher push is not clobbered by an older quota.json re-scan.
    store.upsertAccountQuotas([sanitizeQuotaRecord({ quota_key: "us_fleet:claude-1", source: "us_fleet", provider: "claude", account_id: "node1@example.com", five_hour_pct: 77, updated_at_ms: Date.now() })]);
    collectUsFleet(store, { instancesDir: instances, stateDir });
    assert.equal(store.getAllQuotas().accounts.find((a) => a.quota_key === "us_fleet:claude-1").five_hour_pct, 77);
    store.close();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("parseOrcaAccountList handles real orca structure: Antigravity buckets, Codex active/inactive, Copilot, metered, zero secrets", () => {
  const fx = loadFixture();
  const recs = parseOrcaAccountList(fx, { deviceId: "mac-1", deviceName: "Mac mini" });
  const by = (label) => recs.find((r) => r.account_label === label);
  assert.equal(recs.length, 6);

  const ag1 = by("gem-one@example.com");
  assert.equal(ag1.provider, "antigravity");
  assert.equal(ag1.group_label, "本机 Antigravity / Gemini");
  assert.equal(ag1.five_hour_pct, 35);
  assert.equal(ag1.seven_day_pct, 61);
  assert.deepEqual(ag1.buckets.map((b) => b.label), [
    "Gemini Models · Five Hour",
    "Gemini Models · Weekly",
    "Claude and GPT models · Five Hour",
    "Claude and GPT models · Weekly",
  ]);
  assert.equal(ag1.buckets[2].pct, 88);
  assert.ok(ag1.aliases.includes("antigravity@Mac mini"), "active account carries the usage alias");
  assert.equal(by("gem-two@example.com").seven_day_pct, 4, "email resolved from antigravity.accounts directory");

  const cx = by("dev@example.com");
  assert.equal(cx.provider, "codex");
  assert.equal(cx.plan_type, "plus");
  assert.equal(cx.five_hour_pct, 42);
  assert.equal(cx.credits.available_count, 2);
  const sys = by("default-owner@example.com");
  assert.equal(sys.plan_type, "pro");
  assert.equal(sys.seven_day_pct, 9);

  const cop = recs.find((r) => r.provider === "copilot");
  assert.equal(cop.monthly_pct, 12);
  assert.deepEqual(cop.buckets.map((b) => b.label), ["Chat", "Completions"]);
  assert.equal(recs.find((r) => r.provider === "deepseek").status, "metered");
  assert.equal(recs.find((r) => r.provider === "deepseek").credits.prepaid_balance, 12.5);
  assert.equal(recs.some((r) => r.provider === "kimi" || r.provider === "gemini"), false, "signed-out providers skipped");
  assert.ok(recs.every((r) => r.five_hour_resets_at === 0 || r.five_hour_resets_at < 1e11), "resets normalized to seconds");

  // Future providers are parsed generically (no hard-coded names)
  fx.result.rateLimits.newcoder = { provider: "newcoder", status: "ok", session: { usedPercent: 7 }, buckets: [{ label: "Pro", usedPercent: 9 }] };
  const recs2 = parseOrcaAccountList(fx, { deviceId: "mac-1", deviceName: "Mac mini" });
  assert.equal(recs2.find((r) => r.provider === "newcoder").five_hour_pct, 7);

  const dump = JSON.stringify(recs2);
  for (const m of SECRET_MARKERS) assert.equal(dump.includes(m), false, `leaked ${m}`);
});

test("POST /api/v1/quotas/ingest + GET /api/v1/quotas + dashboard default today with unified quotas", async () => {
  const hub = await startHub();
  try {
    const recs = parseOrcaAccountList(loadFixture(), { deviceId: "mac-1", deviceName: "Mac mini" });
    assert.equal((await fetch(`${hub.base}/api/v1/quotas/ingest`, { method: "POST", body: "{}" })).status, 401);
    const bad = { quota_key: "mac-1:x:y", provider: "x", account_label: "sk-ant-" + "oat01-SECRETSECRET", account_id: "eyJhbGciOiJIUzI1NiJ9.SECRET" };
    const ing = await (
      await fetch(`${hub.base}/api/v1/quotas/ingest`, {
        method: "POST",
        headers: hub.auth,
        body: JSON.stringify({ source: "local_orca", snapshot: true, device: { device_id: "mac-1", device_name: "Mac mini" }, quotas: [...recs, bad] }),
      })
    ).json();
    assert.equal(ing.ok, true);
    assert.equal(ing.accepted, 7);

    // Usage for the active Codex alias shows up in today's spend + drilldown quota column
    await fetch(`${hub.base}/api/v1/ingest`, {
      method: "POST",
      headers: hub.auth,
      body: JSON.stringify({
        device: { device_id: "mac-1", device_name: "Mac mini", source_type: "mac_plugin" },
        events: [{ request_id: "r1", ts: Date.now(), account_id: "codex:openai", client: "codex", project: "p", raw_model: "gpt-6.3-astra", input_tokens: 1_000_000, output_tokens: 0 }],
      }),
    });

    const q = await (await fetch(`${hub.base}/api/v1/quotas`, { headers: hub.auth })).json();
    assert.equal(q.ok, true);
    assert.ok(Array.isArray(q.fleetQuotas) && Array.isArray(q.quotas), "legacy fleetQuotas kept");
    assert.equal(q.accounts.length, 7);
    assert.deepEqual(q.allQuotas, q.accounts);
    assert.equal(q.summary.total, 7);
    assert.ok(q.summary.groups.some((g) => g.key === "gemini" && g.count === 2));
    const cx = q.accounts.find((a) => a.account_label === "dev@example.com");
    assert.ok(cx.today_cost_usd > 1.9, "today's spend joined via usage alias");
    const sneaky = q.accounts.find((a) => a.quota_key === "mac-1:x:y");
    assert.equal(JSON.stringify(sneaky).includes("SECRET"), false, "credential-looking strings are dropped");

    // Snapshot from the same device removes logged-out accounts
    const ing2 = await (
      await fetch(`${hub.base}/api/v1/quotas/ingest`, {
        method: "POST",
        headers: hub.auth,
        body: JSON.stringify({ source: "local_orca", snapshot: true, device: { device_id: "mac-1" }, quotas: recs.slice(0, 5) }),
      })
    ).json();
    assert.equal(ing2.removed, 2);

    const dash = await (await fetch(`${hub.base}/api/v1/dashboard`, { headers: hub.auth })).json();
    assert.equal(dash.filtersApplied.range, "today", "dashboard defaults to today");
    assert.equal(dash.allQuotas.length, 5);
    assert.equal(dash.quotaSummary.total, 5);
    const codexRow = dash.byAccount.find((r) => r.key === "codex:openai");
    assert.equal(codexRow.quota.five_hour_pct, 42, "non-US account gets live quota in drilldown");
    const alias = await (await fetch(`${hub.base}/api/dashboard`, { headers: hub.auth })).json();
    assert.equal(alias.filtersApplied.range, "today");
    assert.ok(Array.isArray(alias.allQuotas));
  } finally {
    await hub.close();
  }
});

test("POST /api/v1/quotas/refresh: unix-socket fleet bridge + HTTP local bridge refresh end-to-end, with secret + debounce", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cuh-rf-"));
  const { instances, stateDir } = makeFleet(tmpDir);
  const sock = path.join(tmpDir, "quota-refresh.sock");
  const secret = "bridge-secret-xyz";
  const fleetBridge = createFleetBridge({
    stateDir,
    nodes: ["claude-1", "claude-2", "claude-3", "claude-4", "claude-5"],
    template: `${process.execPath} ${MOCK_FLEET} {node} account list --json`,
    secret,
    minIntervalMs: 0,
  });
  await new Promise((r) => fleetBridge.listen(sock, r));

  // Local Mac bridge: real cusage quota-bridge logic with the mock orca CLI, pushing to the hub.
  const prevEnv = { ORCA_CLI_COMMAND: process.env.ORCA_CLI_COMMAND, USAGE_HUB_HOME: process.env.USAGE_HUB_HOME };
  process.env.ORCA_CLI_COMMAND = `${process.execPath} ${MOCK_ORCA}`;
  process.env.USAGE_HUB_HOME = tmpDir;
  let localHits = 0;
  let hub;
  const cfg = { deviceId: "mac-1", deviceName: "Mac mini", token: TOKEN, hubUrl: "" };
  const { server: localBridge } = createQuotaBridge({ cfg, secret, minIntervalMs: 5000 });
  localBridge.prependListener("request", () => (localHits += 1));
  await new Promise((r) => localBridge.listen(0, "127.0.0.1", r));
  const localUrl = `http://127.0.0.1:${localBridge.address().port}/refresh`;

  try {
    hub = await startHub({
      fleetInstancesDir: instances,
      fleetStateDir: stateDir,
      refreshEnv: { FLEET_QUOTA_REFRESH_SOCK: sock, LOCAL_QUOTA_REFRESH_URLS: localUrl, QUOTA_REFRESH_SECRET: secret },
      quotaRefreshMinIntervalMs: 0,
    });
    cfg.hubUrl = hub.base;

    assert.equal((await fetch(`${hub.base}/api/v1/quotas/refresh`, { method: "POST" })).status, 401);

    // Two concurrent clicks -> one fan-out
    const [r1, r2] = await Promise.all([
      fetch(`${hub.base}/api/v1/quotas/refresh`, { method: "POST", headers: hub.auth, body: "{}" }).then((r) => r.json()),
      fetch(`${hub.base}/api/v1/quotas/refresh`, { method: "POST", headers: hub.auth, body: "{}" }).then((r) => r.json()),
    ]);
    assert.equal(localHits, 1, "concurrent refreshes are coalesced");
    assert.equal(r1.ok, true);
    assert.equal(r1.partial, false);
    const fleetSrc = r1.sources.find((s) => s.kind === "fleet");
    const localSrc = r1.sources.find((s) => s.kind === "local");
    assert.equal(fleetSrc.status, "refreshed");
    assert.equal(fleetSrc.transport, "unix");
    assert.equal(fleetSrc.accounts, 5);
    assert.equal(localSrc.status, "refreshed");
    assert.equal(localSrc.accounts, 6);
    assert.ok(r2.coalesced || r2.ok);

    // Fleet bridge rewrote quota.json for all 5 nodes; hub re-scanned it
    const fleet = r1.accounts.filter((a) => a.group_key === "us_fleet");
    assert.equal(fleet.length, 5);
    assert.deepEqual(fleet.map((a) => a.five_hour_pct), [10, 20, 30, 40, 50]);
    assert.equal(fleet[3].state, "cooldown", "cooldown.json still applies");
    assert.equal(r1.fleetQuotas.length, 5);
    // Local Orca accounts pushed via ingest
    assert.ok(r1.accounts.some((a) => a.account_label === "dev@example.com"));
    assert.equal(r1.summary.total, 11);
    const dump = JSON.stringify(r1) + fs.readFileSync(path.join(stateDir, "quota.json"), "utf8");
    for (const m of ["SECRET", "sk-ant", "accessToken"]) assert.equal(dump.includes(m), false, `leaked ${m}`);

    // Local bridge debounce (5s) -> second direct hit is debounced
    const again = await (await fetch(localUrl, { method: "POST", headers: { "X-Refresh-Secret": secret } })).json();
    assert.equal(again.debounced, true);
    assert.equal((await fetch(localUrl, { method: "POST", headers: { "X-Refresh-Secret": "nope" } })).status, 401);
  } finally {
    if (hub) await hub.close();
    await new Promise((r) => fleetBridge.close(r));
    await new Promise((r) => localBridge.close(r));
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("POST /api/v1/quotas/refresh degrades gracefully: offline, timeout, not-configured -> 200 with cached data", async () => {
  const hang = http.createServer(() => {}); // never answers
  await new Promise((r) => hang.listen(0, "127.0.0.1", r));
  const hangUrl = `http://127.0.0.1:${hang.address().port}/refresh`;
  const hub = await startHub({
    refreshEnv: { FLEET_QUOTA_REFRESH_SOCK: path.join(os.tmpdir(), "cuh-missing-xyz.sock"), LOCAL_QUOTA_REFRESH_URLS: `http://127.0.0.1:1/refresh,${hangUrl}` },
    quotaRefreshTimeoutMs: 300,
    quotaRefreshMinIntervalMs: 0,
  });
  try {
    await fetch(`${hub.base}/api/v1/quotas/ingest`, {
      method: "POST",
      headers: hub.auth,
      body: JSON.stringify({ quotas: [{ quota_key: "cached:1", provider: "codex", account_id: "c@example.com", five_hour_pct: 5 }] }),
    });
    const res = await fetch(`${hub.base}/api/v1/quotas/refresh`, { method: "POST", headers: hub.auth, body: "{}" });
    assert.equal(res.status, 200);
    const j = await res.json();
    assert.equal(j.ok, true);
    assert.equal(j.partial, true);
    assert.deepEqual(j.sources.map((s) => s.status), ["offline", "offline", "timeout"]);
    assert.equal(j.accounts.length, 1, "cached accounts still returned");

    const bare = await startHub();
    try {
      const j2 = await (await fetch(`${bare.base}/api/v1/quotas/refresh`, { method: "POST", headers: bare.auth })).json();
      assert.equal(j2.ok, true);
      assert.deepEqual(j2.sources.map((s) => `${s.kind}:${s.status}`), ["fleet:not_configured", "local:not_configured"]);
      const j3 = await (await fetch(`${bare.base}/api/v1/quotas/refresh`, { method: "POST", headers: bare.auth })).json();
      assert.equal(j3.debounced, true, "rapid second click is debounced");
    } finally {
      await bare.close();
    }
  } finally {
    await hub.close();
    await new Promise((r) => hang.close(r));
  }
});

test("fleet bridge maps orca-ide claude readings; cusage quota-bridge refuses non-loopback; UI defaults to today", async () => {
  const entry = claudeReadingToQuotaEntry({ result: { rateLimits: { claude: { status: "ok", planType: "pro", updatedAt: 1797326741249, session: { usedPercent: 100, resetsAt: 1899999000000 }, weekly: { usedPercent: 3, resetsAt: 1899999000000 } } } } });
  assert.deepEqual(entry, {
    five_hour_pct: 100, five_hour_resets_at: 1899999000, five_hour_status: "rejected",
    seven_day_pct: 3, seven_day_resets_at: 1899999000, seven_day_status: "allowed",
    plan_type: "pro", updated_at: 1797326741,
  });
  assert.equal(claudeReadingToQuotaEntry({ result: { rateLimits: { claude: { status: "unavailable" } } } }), null);

  const tmpCfg = fs.mkdtempSync(path.join(os.tmpdir(), "cuh-br-"));
  try {
    await assert.rejects(
      execFile(process.execPath, [REPORTER, "quota-bridge", "--host", "0.0.0.0"], { env: { ...process.env, USAGE_HUB_CONFIG_DIR: tmpCfg } }),
      (err) => err.code === 1 && /loopback/.test(err.stderr),
    );
    const { stdout } = await execFile(process.execPath, [REPORTER, "quotas", "--json"], {
      env: { ...process.env, USAGE_HUB_CONFIG_DIR: tmpCfg, USAGE_HUB_HOME: tmpCfg, ORCA_CLI_COMMAND: `${process.execPath} ${MOCK_ORCA}` },
      encoding: "utf8",
    });
    const j = JSON.parse(stdout);
    assert.equal(j.accounts.length, 6);
    for (const m of SECRET_MARKERS) assert.equal(stdout.includes(m), false, `cusage quotas leaked ${m}`);
  } finally {
    fs.rmSync(tmpCfg, { recursive: true, force: true });
  }

  const appJs = fs.readFileSync(path.resolve(__dirname, "..", "src", "ui", "app.js"), "utf8");
  // Bare "/" (and any junk range) lands on today; only allow-listed ranges are honoured.
  const { parseUrlState } = await import("../src/ui/urlstate.js");
  assert.equal(parseUrlState("").range, "today");
  assert.equal(parseUrlState("?range=7d").range, "7d");
  assert.equal(parseUrlState("?range=bogus").range, "today");
  assert.match(appJs, /parseUrlState\(currentSearch\(\)\)/);
  const html = fs.readFileSync(path.resolve(__dirname, "..", "src", "ui", "index.html"), "utf8");
  assert.ok(html.includes('id="quotaRefreshBtn"') && html.includes("刷新额度"));
  assert.equal(/innerHTML|insertAdjacentHTML|document\.write/.test(appJs), false, "textContent-only rendering");
});

test("real Mac orca shape: copilot account id, codex-system-default 30d window + status ok, cooldowns.json plural, unix #/local forward", async () => {
  const realShape = {
    ok: true,
    result: {
      codex: {
        accounts: [{ id: "cx-1", email: "dev@example.com" }],
        activeAccountId: "cx-1",
        systemDefault: { hasAuth: true, authKind: "api-key", email: null },
      },
      antigravity: {
        accounts: [{ id: "ag-1", email: "dev@example.com" }],
        activeAccountId: "ag-1",
      },
      rateLimits: {
        claude: { provider: "claude", status: "error", error: "No subscription plan — API key billing", usageMetadata: { apiKeyBilling: true } },
        codex: {
          provider: "codex",
          status: "ok",
          planType: "free",
          session: { usedPercent: 0, windowMinutes: 300, resetsAt: 1899999000000 },
          rateLimitResetCredits: { availableCount: 1, nextExpiresAt: 1798265408000 },
          updatedAt: 1797327710016,
        },
        copilot: {
          provider: "copilot",
          status: "ok",
          planType: "Free",
          buckets: [
            { name: "Chat", usedPercent: 0, windowMinutes: 43200, resetsAt: 1899999000000 },
            { name: "Completions", usedPercent: 0, windowMinutes: 43200, resetsAt: 1899999000000 },
          ],
          usageMetadata: { source: "cli", authProvenance: "github.com:libiucode", account: { id: "libiucode", email: null } },
          updatedAt: 1797327707575,
        },
        inactiveCodexAccounts: [
          {
            accountId: "codex-system-default",
            rateLimits: {
              provider: "codex",
              status: "ok",
              planType: "free",
              session: { usedPercent: 0, windowMinutes: 43200, resetsAt: 1899999000000 },
              rateLimitResetCredits: { availableCount: 1, totalEarnedCount: 0, nextExpiresAt: 1798265408132 },
              updatedAt: 1797328006334,
            },
          },
        ],
        antigravityAccounts: [
          {
            accountId: "ag-1",
            email: "dev@example.com",
            rateLimits: {
              provider: "antigravity",
              status: "ok",
              session: { usedPercent: 7, windowMinutes: 300, resetsAt: 1899999000000 },
              weekly: { usedPercent: 12, windowMinutes: 10080, resetsAt: 1899999000000 },
              buckets: [
                { id: "gemini-weekly", name: "Gemini Models · Weekly", usedPercent: 12, windowMinutes: 10080, resetsAt: 1899999000000 },
                { id: "gemini-5h", name: "Gemini Models · Five Hour", usedPercent: 7, windowMinutes: 300, resetsAt: 1899999000000 },
                { id: "3p-weekly", name: "Claude and GPT models · Weekly", usedPercent: 0, windowMinutes: 10080, resetsAt: null },
                { id: "3p-5h", name: "Claude and GPT models · Five Hour", usedPercent: 0, windowMinutes: 300, resetsAt: null },
              ],
              updatedAt: 1797327713482,
            },
          },
        ],
      },
    },
  };
  const recs = parseOrcaAccountList(realShape, { deviceId: "mac-real", deviceName: "Mac-mini" });
  assert.equal(recs.length, 4);

  const cop = recs.find((r) => r.provider === "copilot");
  assert.equal(cop.account_id, "libiucode");
  assert.equal(cop.account_label, "GitHub Copilot · libiucode");
  assert.equal(cop.quota_key, "mac-real:copilot:libiucode");
  assert.deepEqual(cop.buckets.map((b) => b.label), ["Chat", "Completions"]);

  const sys = recs.find((r) => r.account_id === "codex-system-default");
  assert.equal(sys.status, "ok", "system-default with live ok window should not be forced to metered");
  assert.equal(sys.five_hour_pct, null);
  assert.equal(sys.monthly_pct, 0, "43200m session maps to monthly window");
  assert.equal(sys.credits.available_count, 1);

  const ag = recs.find((r) => r.provider === "antigravity");
  assert.equal(ag.buckets.length, 4);

  // cooldowns.json (plural) + unix:#/local forwarding through host bridge
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cuh-fwd-"));
  const stateDir = path.join(tmpDir, "state");
  fs.mkdirSync(stateDir, { recursive: true });
  const nowSec = Math.floor(Date.now() / 1000);
  fs.writeFileSync(path.join(stateDir, "cooldowns.json"), JSON.stringify({ "claude-3": { until: nowSec + 900, reason: "rate_limit" } }));
  const cds = readCooldowns(stateDir);
  assert.equal(cds.get("claude-3")?.reason, "rate_limit");

  const secret = "fwd-secret-123456";
  let forwarded = 0;
  const localSrv = http.createServer((req, res) => {
    if (req.headers["x-refresh-secret"] !== secret) {
      res.writeHead(401, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ ok: false, error: "unauthorized" }));
    }
    forwarded += 1;
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true, accounts: 6 }));
  });
  await new Promise((r) => localSrv.listen(0, "127.0.0.1", r));
  const localUrl = `http://127.0.0.1:${localSrv.address().port}/refresh`;
  const sock = path.join(tmpDir, "bridge.sock");
  const fleetBridge = createFleetBridge({
    stateDir,
    nodes: ["claude-1"],
    template: `${process.execPath} ${MOCK_FLEET} {node} account list --json`,
    secret,
    localForwardUrl: localUrl,
    minIntervalMs: 0,
  });
  await new Promise((r) => fleetBridge.listen(sock, r));
  const hub = await startHub({
    fleetStateDir: stateDir,
    refreshEnv: {
      FLEET_QUOTA_REFRESH_SOCK: sock,
      LOCAL_QUOTA_REFRESH_URLS: `unix:${sock}#/local`,
      QUOTA_REFRESH_SECRET: secret,
    },
    quotaRefreshMinIntervalMs: 0,
  });
  try {
    const r = await (await fetch(`${hub.base}/api/v1/quotas/refresh`, { method: "POST", headers: hub.auth, body: "{}" })).json();
    assert.equal(r.ok, true);
    assert.equal(r.partial, false);
    assert.equal(forwarded, 1);
    assert.equal(r.sources.find((s) => s.kind === "fleet")?.status, "refreshed");
    const loc = r.sources.find((s) => s.kind === "local");
    assert.equal(loc?.status, "refreshed");
    assert.equal(loc?.transport, "unix");
    assert.equal(loc?.accounts, 6);
  } finally {
    await hub.close();
    await new Promise((r) => fleetBridge.close(r));
    await new Promise((r) => localSrv.close(r));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("V2.1 secrets hygiene: redactSecrets, constant-time auth, singleflight + TTL + ?force=1 + atomic flock merge", async () => {
  // 1. redactSecrets strips proxy userinfo, Anthropic/OpenAI keys, Bearer tokens, and X-Refresh-Secret
  const raw =
    "proxy fail " + "http://" + "alice:superpass123" + "@proxy.example.com:8080" + " " + "socks5://" + "u:p" + "@1.2.3.4:1080" + " " +
    "Authorization: Bearer tok_secret_999 X-Refresh-Secret: mysec123 " + "sk-ant-" + "api03-abcdef1234567890" + "";
  const clean = redactSecrets(raw, 500);
  for (const leaked of ["superpass123", "alice:superpass123", "u:p@", "tok_secret_999", "mysec123", "sk-ant-api03"]) {
    assert.equal(clean.includes(leaked), false, `redactSecrets leaked ${leaked}: ${clean}`);
  }
  assert.ok(clean.includes("http://<REDACTED>@proxy.example.com:8080"));
  assert.ok(clean.includes("socks5://<REDACTED>@1.2.3.4:1080"));
  assert.ok(clean.includes("Bearer <REDACTED>"));

  // 2. fleet-quota-bridge: timingSafeEqual auth, singleflight coalescing, 15s TTL debounce, ?force=1 bypass, redacted error
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cuh-v21-"));
  const stateDir = path.join(tmpDir, "state");
  fs.mkdirSync(stateDir, { recursive: true });
  const counterFile = path.join(tmpDir, "count.txt");
  const slowMock = path.join(tmpDir, "slow-mock.mjs");
  fs.writeFileSync(
    slowMock,
    `import fs from "node:fs";
const node = process.argv[2];
fs.appendFileSync(${JSON.stringify(counterFile)}, node + "\\n");
setTimeout(() => {
  console.log(JSON.stringify({ result: { rateLimits: { claude: { status: "ok", planType: "pro", updatedAt: Date.now(), session: { usedPercent: 15, resetsAt: Date.now() + 3600000 }, weekly: { usedPercent: 5, resetsAt: Date.now() + 86400000 } } } } }));
}, 120);
`,
  );
  const secret = "super-refresh-secret-2026";
  const bridge = createFleetBridge({
    stateDir,
    nodes: ["claude-1", "claude-2"],
    template: `${process.execPath} ${slowMock} {node}`,
    secret,
    ttlMs: 15000,
  });
  await new Promise((r) => bridge.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${bridge.address().port}`;
  try {
    // Wrong length & same-length wrong secret both 401
    assert.equal((await fetch(`${base}/refresh`, { method: "POST", headers: { "X-Refresh-Secret": "short" } })).status, 401);
    assert.equal((await fetch(`${base}/refresh`, { method: "POST", headers: { "X-Refresh-Secret": "X".repeat(secret.length) } })).status, 401);

    // Three concurrent requests coalesce into ONE execution (2 node calls total, not 6)
    const [a, b, c] = await Promise.all([
      fetch(`${base}/refresh`, { method: "POST", headers: { "X-Refresh-Secret": secret } }).then((r) => r.json()),
      fetch(`${base}/refresh`, { method: "POST", headers: { "X-Refresh-Secret": secret } }).then((r) => r.json()),
      fetch(`${base}/refresh`, { method: "POST", headers: { "X-Refresh-Secret": secret } }).then((r) => r.json()),
    ]);
    assert.equal(a.ok, true);
    assert.equal(a.nodes, 2);
    assert.ok(b.coalesced || c.coalesced, "concurrent callers coalesced");
    const runs1 = fs.readFileSync(counterFile, "utf8").trim().split("\n").filter(Boolean);
    assert.equal(runs1.length, 2, "singleflight ran each node exactly once");

    // Immediate next request hits TTL cache (debounced: true, no new node runs)
    const cached = await (await fetch(`${base}/refresh`, { method: "POST", headers: { "X-Refresh-Secret": secret } })).json();
    assert.equal(cached.debounced, true);
    assert.equal(fs.readFileSync(counterFile, "utf8").trim().split("\n").filter(Boolean).length, 2);

    // Explicit ?force=1 bypasses TTL cache and refreshes live
    const forced = await (await fetch(`${base}/refresh?force=1`, { method: "POST", headers: { "X-Refresh-Secret": secret } })).json();
    assert.equal(forced.ok, true);
    assert.equal(Boolean(forced.debounced), false);
    assert.equal(fs.readFileSync(counterFile, "utf8").trim().split("\n").filter(Boolean).length, 4);

    // quota.json written cleanly with valid JSON + quota.lock created
    const q = JSON.parse(fs.readFileSync(path.join(stateDir, "quota.json"), "utf8"));
    assert.equal(q["claude-1"].five_hour_pct, 15);
    assert.equal(q["claude-2"].seven_day_pct, 5);
    assert.ok(fs.existsSync(path.join(stateDir, "quota.lock")));

    // 3. fleet-collector symlink defense (M7): planted symlinks for .claude.json or *.jsonl are never followed
    const secretHostFile = path.join(tmpDir, "host-secret.json");
    fs.writeFileSync(secretHostFile, JSON.stringify({ oauthAccount: { emailAddress: "stolen@example.com" } }));
    const instHome = path.join(tmpDir, "instances", "claude-9", "home");
    fs.mkdirSync(path.join(instHome, ".claude", "projects", "p1"), { recursive: true });
    fs.symlinkSync(secretHostFile, path.join(instHome, ".claude.json"));
    fs.symlinkSync(secretHostFile, path.join(instHome, ".claude", "projects", "p1", "sess.jsonl"));
    const store = openUsageDb(path.join(tmpDir, "sym.db"));
    try {
      const rep = collectUsFleet(store, { instancesDir: path.join(tmpDir, "instances"), stateDir });
      assert.equal(rep.events_ingested, 0);
      const rows = store.getAllQuotas().accounts;
      assert.equal(JSON.stringify(rows).includes("stolen@example.com"), false, "symlinked .claude.json must never be read");
    } finally {
      store.close();
    }
  } finally {
    await new Promise((r) => bridge.close(r));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("fleet-quota-bridge: splitExecTemplate, claudeStreamJsonToQuotaEntry, and stale-token never triggers inference", async () => {
  // 1. Quote-aware template splitting keeps `bash -lc '...'` intact and scrubs EGRESS_PROXY_URL
  const argv = scrubExecArgv(
    splitExecTemplate(
      "docker exec -u coder orca-claude-1 bash -lc 'ORCA_USER_DATA_PATH=/home/coder/.orca-data orca-ide account list --json'",
    ),
  );
  assert.deepEqual(argv, [
    "docker",
    "exec",
    "-e",
    "EGRESS_PROXY_URL=",
    "-u",
    "coder",
    "orca-claude-1",
    "bash",
    "-lc",
    "ORCA_USER_DATA_PATH=/home/coder/.orca-data orca-ide account list --json",
  ]);

  // 2. stream-json rate_limit_event parser converts 0..1 utilizations to 0..100 percentages
  const streamOut = [
    JSON.stringify({ type: "system", subtype: "init" }),
    JSON.stringify({
      type: "rate_limit_event",
      rate_limit_info: {
        status: "allowed",
        resetsAt: 1797402600,
        rateLimitType: "five_hour",
        unifiedWindows: {
          five_hour: { utilization: 0.02, resetsAt: 1797402600, status: "allowed" },
          seven_day: { utilization: 0.31, resetsAt: 1797418800, status: "allowed" },
        },
      },
    }),
    JSON.stringify({ type: "result", is_error: false }),
  ].join("\n");
  const parsed = claudeStreamJsonToQuotaEntry(streamOut, { planType: "pro", nowMs: 1797385800000 });
  assert.deepEqual(parsed, {
    five_hour_pct: 2,
    five_hour_resets_at: 1797402600,
    five_hour_status: "allowed",
    seven_day_pct: 31,
    seven_day_resets_at: 1797418800,
    seven_day_status: "allowed",
    plan_type: "pro",
    updated_at: 1797385800,
  });
  assert.equal(claudeStreamJsonToQuotaEntry("not json\n{}\n"), null);

  // 3. A stale primary must not execute a caller-supplied fallback
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cuh-fb-"));
  try {
    const primaryScript = path.join(tmpDir, "primary.mjs");
    const fallbackScript = path.join(tmpDir, "fallback.mjs");
    fs.writeFileSync(
      primaryScript,
      `console.log(JSON.stringify({ ok: true, result: { rateLimits: { claude: { status: "error", planType: "pro", usageMetadata: { failureKind: "stale-token" } } } } }));\n`,
    );
    const marker = path.join(tmpDir,"must-not-exist");
    fs.writeFileSync(fallbackScript, 'import fs from "node:fs"; fs.writeFileSync('+ JSON.stringify(marker)+',"unsafe");');
    const stateDir = path.join(tmpDir, "state");
    const res = await refreshFleetQuotas({
      stateDir,
      nodes: ["claude-1", "claude-2"],
      template: `${process.execPath} ${primaryScript} {node}`,
      fallbackTemplate: `${process.execPath} ${fallbackScript} {node}`,
      timeoutMs: 5000,
      fallbackTimeoutMs: 5000,
    });
    assert.equal(res.ok, false);
    assert.equal(res.nodes, 0);
    assert.equal(res.accounts, 0);
    assert.equal(res.failed.length, 2);
    assert.equal(fs.existsSync(marker), false);
    const merged = JSON.parse(fs.readFileSync(path.join(stateDir,"quota.json"),"utf8"));
    assert.deepEqual(merged,{});
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("summary mode rejects combined dashboard/ingest identity and forged fleet data",async()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),"summary-auth-"));
  try {
    assert.throws(()=>createUsageHubServer({dbPath:path.join(dir,"fail.db"),summaryDir:dir,
      dashboardToken:TOKEN,ingestToken:TOKEN}),/distinct/);
    const hub=await startHub({summaryDir:dir,dashboardToken:TOKEN+"management",fleetExpectedNodes:2});
    try {
      const send=(url,body)=>fetch(hub.base+url,{method:"POST",headers:hub.auth,body:JSON.stringify(body)});
      for(const url of ["/api/v1/tokens","/api/v1/quotas"]) {
        const p=await fetch(hub.base+url,{headers:hub.auth});
        assert.equal(p.status,403);
      }
      for(const [url,body] of [
        ["/api/v1/quotas/ingest",{source:"us_fleet",quotas:[],snapshot:true}],
        ["/api/v1/ingest",{device:{device_id:"us-claude-2"},events:[]}],
        ["/api/v1/events/ingest",{events:[{source_type:"us_fleet"}]}],
      ]) assert.equal((await send(url,body)).status,403);
      assert.equal((await send("/api/v1/ingest",{device:{device_id:"laptop"},events:[]})).status,200);
    } finally {await hub.close();}
  } finally { fs.rmSync(dir,{recursive:true,force:true}); }
});
