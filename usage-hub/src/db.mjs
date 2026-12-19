import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { formatDayCst, inferClient } from "./parser.mjs";
import { getModelRate, getProviderLabel, normalizeProvider, USD_TO_CNY_DEFAULT } from "./pricing.mjs";
import { decorateQuota, QUOTA_GROUPS } from "./quotas.mjs";
import { M, migrateRollups, rebuildLocked, RollupCube, verifyRollups } from "./rollups.mjs";

const BUSY_TIMEOUT_MS = 5000;
// Whoever upgrades a big DB first holds the write lock for the whole backfill; others opening it must wait that out.
const MIGRATION_BUSY_TIMEOUT_MS = 120000;
const DAY_MS = 86400000;
const MAX_EXPORT_ROWS = 50000;
// SQLite's default page cache is 2 MB; bulk imports touch random pages of a dozen B-trees.
const PAGE_CACHE_KIB = 64 * 1024;
// ~32 MB of WAL between checkpoints (default ~4 MB): a 2000-event batch dirties random pages in every index,
// so the default checkpoints (and fsyncs) on nearly every batch. Durability semantics are unchanged.
const WAL_CHECKPOINT_PAGES = 8000;
const PROVIDER_ORDER = ["claude", "openai", "gemini", "moonshot", "minimax", "xai", "zhipu", "other", "system"];

function roundMoney(v, digits = 6) {
  const factor = 10 ** digits;
  const r = Math.round(Number(v || 0) * factor) / factor;
  return r === 0 ? 0 : r;
}

/** Exact integer nano-dollars -> USD rounded to 6 digits. */
function nanosToUsd(nanos) {
  return Math.round(nanos / 1000) / 1e6;
}

/** SQLite BINARY (UTF-8 byte) order; JS "<" differs for characters outside the BMP. */
function compareText(a, b) {
  return a === b ? 0 : Buffer.compare(Buffer.from(a), Buffer.from(b));
}

function roundPct(part, total) {
  if (!total || total <= 0) return 0;
  return Math.round((Number(part || 0) / Number(total)) * 1000) / 10;
}

const ACCOUNT_QUOTA_COLUMNS = [
  ["provider", "TEXT NOT NULL DEFAULT 'other'"],
  ["source", "TEXT NOT NULL DEFAULT 'remote'"],
  ["group_label", "TEXT NOT NULL DEFAULT ''"],
  ["account_id", "TEXT NOT NULL DEFAULT ''"],
  ["account_label", "TEXT NOT NULL DEFAULT ''"],
  ["node_name", "TEXT NOT NULL DEFAULT ''"],
  ["device_id", "TEXT NOT NULL DEFAULT ''"],
  ["plan_type", "TEXT NOT NULL DEFAULT ''"],
  ["status", "TEXT NOT NULL DEFAULT 'ok'"],
  ["five_hour_pct", "REAL"],
  ["five_hour_resets_at", "INTEGER NOT NULL DEFAULT 0"],
  ["seven_day_pct", "REAL"],
  ["seven_day_resets_at", "INTEGER NOT NULL DEFAULT 0"],
  ["monthly_pct", "REAL"],
  ["monthly_resets_at", "INTEGER NOT NULL DEFAULT 0"],
  ["buckets_json", "TEXT NOT NULL DEFAULT '[]'"],
  ["credits_json", "TEXT NOT NULL DEFAULT ''"],
  ["aliases_json", "TEXT NOT NULL DEFAULT '[]'"],
  ["cooldown_until", "INTEGER NOT NULL DEFAULT 0"],
  ["cooldown_reason", "TEXT NOT NULL DEFAULT ''"],
  ["error_message", "TEXT NOT NULL DEFAULT ''"],
  ["updated_at_ms", "INTEGER NOT NULL DEFAULT 0"],
];

/**
 * Run `fn` inside BEGIN IMMEDIATE ... COMMIT. On failure everything is rolled back and the
 * original error is rethrown (SQLite may already have rolled back on e.g. SQLITE_FULL, in
 * which case a second ROLLBACK would throw and mask the real cause).
 */
export function inTransaction(db, fn) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {}
    throw err;
  }
}

function migrateAccountQuotas(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS account_quotas (quota_key TEXT PRIMARY KEY)`);
  const have = new Set(db.prepare("PRAGMA table_info(account_quotas)").all().map((c) => c.name));
  for (const [name, decl] of ACCOUNT_QUOTA_COLUMNS) {
    if (!have.has(name)) db.exec(`ALTER TABLE account_quotas ADD COLUMN ${name} ${decl}`);
  }
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_aq_source ON account_quotas(source, device_id);
    CREATE INDEX IF NOT EXISTS idx_aq_account ON account_quotas(account_id);
  `);
  // Seed from legacy fleet_quotas so cached US-fleet numbers show up immediately after upgrade.
  db.exec(`
    INSERT OR IGNORE INTO account_quotas (
      quota_key, provider, source, group_label, account_id, account_label, node_name, plan_type, status,
      five_hour_pct, five_hour_resets_at, seven_day_pct, seven_day_resets_at, updated_at_ms
    )
    SELECT 'us_fleet:' || instance, 'claude', 'us_fleet', '美国 Claude 集群', account_id, account_id, instance, '', 'ok',
      five_hour_pct, COALESCE(five_hour_resets_at, 0), seven_day_pct, COALESCE(seven_day_resets_at, 0), COALESCE(updated_at, 0)
    FROM fleet_quotas
  `);
}

// Cursor identity columns used by the byte-exact fleet collector to detect inode rotation
// and copy-truncate rewrites (file_id = "dev:ino", head_sig = "<len>:<sha256 prefix>").
function migrateFileCursors(db) {
  const have = new Set(db.prepare("PRAGMA table_info(file_cursors)").all().map((c) => c.name));
  if (!have.has("file_id")) db.exec("ALTER TABLE file_cursors ADD COLUMN file_id TEXT NOT NULL DEFAULT ''");
  if (!have.has("head_sig")) db.exec("ALTER TABLE file_cursors ADD COLUMN head_sig TEXT NOT NULL DEFAULT ''");
}

const WORKSPACE_SESSION_COLUMNS = [
  ["title", "TEXT NOT NULL DEFAULT ''"],
  ["project", "TEXT NOT NULL DEFAULT 'default'"],
  ["model", "TEXT NOT NULL DEFAULT ''"],
  ["claude_session_id", "TEXT NOT NULL DEFAULT ''"],
  ["created_at", "INTEGER NOT NULL DEFAULT 0"],
  ["updated_at", "INTEGER NOT NULL DEFAULT 0"],
  ["total_cost_usd", "REAL NOT NULL DEFAULT 0"],
  ["total_tokens", "INTEGER NOT NULL DEFAULT 0"],
  ["turn_count", "INTEGER NOT NULL DEFAULT 0"],
];

const WORKSPACE_MESSAGE_COLUMNS = [
  ["session_id", "TEXT NOT NULL DEFAULT ''"],
  ["role", "TEXT NOT NULL DEFAULT 'user'"],
  ["content", "TEXT NOT NULL DEFAULT ''"],
  ["thinking", "TEXT NOT NULL DEFAULT ''"],
  ["tool_events_json", "TEXT NOT NULL DEFAULT '[]'"],
  ["attachments_json", "TEXT NOT NULL DEFAULT '[]'"],
  ["usage_json", "TEXT NOT NULL DEFAULT '{}'"],
  ["cost_usd", "REAL NOT NULL DEFAULT 0"],
  ["duration_ms", "INTEGER NOT NULL DEFAULT 0"],
  ["status", "TEXT NOT NULL DEFAULT 'done'"],
  ["created_at", "INTEGER NOT NULL DEFAULT 0"],
];

function migrateWorkspace(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS workspace_sessions (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL DEFAULT '',
      project TEXT NOT NULL DEFAULT 'default',
      model TEXT NOT NULL DEFAULT '',
      claude_session_id TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL DEFAULT 0,
      total_cost_usd REAL NOT NULL DEFAULT 0,
      total_tokens INTEGER NOT NULL DEFAULT 0,
      turn_count INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS workspace_messages (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      role TEXT NOT NULL,
      content TEXT NOT NULL DEFAULT '',
      thinking TEXT NOT NULL DEFAULT '',
      tool_events_json TEXT NOT NULL DEFAULT '[]',
      attachments_json TEXT NOT NULL DEFAULT '[]',
      usage_json TEXT NOT NULL DEFAULT '{}',
      cost_usd REAL NOT NULL DEFAULT 0,
      duration_ms INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'done',
      created_at INTEGER NOT NULL DEFAULT 0
    );
  `);
  const haveSess = new Set(db.prepare("PRAGMA table_info(workspace_sessions)").all().map((c) => c.name));
  for (const [name, decl] of WORKSPACE_SESSION_COLUMNS) {
    if (!haveSess.has(name)) db.exec(`ALTER TABLE workspace_sessions ADD COLUMN ${name} ${decl}`);
  }
  const haveMsg = new Set(db.prepare("PRAGMA table_info(workspace_messages)").all().map((c) => c.name));
  for (const [name, decl] of WORKSPACE_MESSAGE_COLUMNS) {
    if (!haveMsg.has(name)) db.exec(`ALTER TABLE workspace_messages ADD COLUMN ${name} ${decl}`);
  }
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_ws_sessions_updated ON workspace_sessions(updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_ws_messages_session ON workspace_messages(session_id, created_at ASC);
  `);
}

function migrateSchema(db) {
  inTransaction(db, () => {
    // Must be read while holding the write lock: another process may be migrating the same file.
    const cols = new Set(db.prepare("PRAGMA table_info(usage_events)").all().map((c) => c.name));
    if (!cols.has("provider")) {
      db.exec("ALTER TABLE usage_events ADD COLUMN provider TEXT NOT NULL DEFAULT 'claude'");
      // Pre-provider rows all just became 'claude'; blank the ones that are not, so the backfill below classifies them.
      db.exec("UPDATE usage_events SET provider = '' WHERE LOWER(canonical_model) NOT LIKE '%claude%'");
    }
    if (!cols.has("client")) {
      db.exec("ALTER TABLE usage_events ADD COLUMN client TEXT NOT NULL DEFAULT ''");
    }

    // Non-destructive backfill for any legacy rows missing provider or misclassified as 'other'.
    // '' and NULL are looked up separately: "IS NULL OR = ''" would force a full table scan on every startup.
    db.exec(`
      UPDATE usage_events
      SET provider = CASE
        WHEN LOWER(canonical_model) LIKE '%gemini%' OR LOWER(canonical_model) LIKE '%antigravity%' THEN 'gemini'
        WHEN LOWER(canonical_model) LIKE 'gpt-%' OR LOWER(canonical_model) LIKE 'o1%' OR LOWER(canonical_model) LIKE 'o3%' OR LOWER(canonical_model) LIKE 'o4%' OR LOWER(canonical_model) LIKE '%codex%' THEN 'openai'
        WHEN LOWER(canonical_model) LIKE '%claude%' THEN 'claude'
        WHEN LOWER(canonical_model) LIKE 'kimi%' OR LOWER(canonical_model) LIKE 'k3%' THEN 'moonshot'
        WHEN LOWER(canonical_model) LIKE 'minimax%' THEN 'minimax'
        WHEN LOWER(canonical_model) LIKE 'grok%' THEN 'xai'
        WHEN LOWER(canonical_model) LIKE 'glm-%' THEN 'zhipu'
        WHEN LOWER(canonical_model) IN ('<synthetic>', 'synthetic', 'unknown') THEN 'system'
        ELSE 'claude'
      END
      WHERE rowid IN (
        SELECT rowid FROM usage_events WHERE provider = ''
        UNION ALL
        SELECT rowid FROM usage_events WHERE provider IS NULL
      )
    `);

    db.exec(`
      UPDATE usage_events
      SET provider = CASE
        WHEN LOWER(canonical_model) LIKE '%gemini%' OR LOWER(canonical_model) LIKE '%antigravity%' THEN 'gemini'
        WHEN LOWER(canonical_model) LIKE 'gpt-%' OR LOWER(canonical_model) LIKE 'o1%' OR LOWER(canonical_model) LIKE 'o3%' OR LOWER(canonical_model) LIKE 'o4%' OR LOWER(canonical_model) LIKE '%codex%' THEN 'openai'
        WHEN LOWER(canonical_model) LIKE 'glm-%' THEN 'zhipu'
        ELSE provider
      END
      WHERE provider = 'other' AND (
        LOWER(canonical_model) LIKE '%gemini%' OR LOWER(canonical_model) LIKE '%antigravity%'
        OR LOWER(canonical_model) LIKE 'gpt-%' OR LOWER(canonical_model) LIKE 'o1%' OR LOWER(canonical_model) LIKE 'o3%' OR LOWER(canonical_model) LIKE 'o4%' OR LOWER(canonical_model) LIKE '%codex%'
        OR LOWER(canonical_model) LIKE 'glm-%'
      )
    `);

    // Backfill client dimension cleanly without touching existing non-empty values
    db.exec(`
      UPDATE usage_events
      SET client = CASE
        WHEN LOWER(source_type) LIKE '%codex%' THEN 'codex'
        WHEN LOWER(source_type) LIKE '%antigravity%' OR LOWER(source_type) LIKE '%agy%' THEN 'antigravity'
        WHEN LOWER(source_type) LIKE '%gemini%' THEN 'gemini-cli'
        WHEN LOWER(source_type) LIKE '%magpie%' THEN 'magpie'
        WHEN LOWER(source_type) = 'us_fleet' OR LOWER(source_type) LIKE '%claude%' THEN 'claude-code'
        WHEN provider = 'openai' THEN 'codex'
        WHEN provider = 'gemini' THEN 'antigravity'
        ELSE 'claude-code'
      END
      WHERE rowid IN (
        SELECT rowid FROM usage_events WHERE client = ''
        UNION ALL
        SELECT rowid FROM usage_events WHERE client IS NULL
      )
    `);

    migrateAccountQuotas(db);
    migrateFileCursors(db);
    migrateRollups(db);
    migrateWorkspace(db);

    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_ue_provider_ts ON usage_events(provider, ts);
      CREATE INDEX IF NOT EXISTS idx_ue_client_ts ON usage_events(client, ts);
      -- Finds the events of one rollup group in ts order (MIN/MAX upkeep) and of one day (archiving).
      CREATE INDEX IF NOT EXISTS idx_ue_day_provider_ts ON usage_events(day_cst, provider, ts);
      -- Lets getFilterOptions() hop between distinct devices instead of reading every event.
      CREATE INDEX IF NOT EXISTS idx_ue_device_meta ON usage_events(device_id, device_name, source_type);
      -- Incremental offline cache sync (order=ingested)
      CREATE INDEX IF NOT EXISTS idx_ue_ingested ON usage_events(ingested_at, event_key);
      -- Superseded by the two above / never chosen by the planner. Only indexes: no data is lost.
      DROP INDEX IF EXISTS idx_ue_day;
      DROP INDEX IF EXISTS idx_ue_provider_day;
      DROP INDEX IF EXISTS idx_ue_month;
    `);

  });
}

export function openUsageDb(dbPath, { busyTimeoutMs = BUSY_TIMEOUT_MS, readOnly = false } = {}) {
  const busyMs = Number.isInteger(Number(busyTimeoutMs)) && Number(busyTimeoutMs) >= 0 ? Number(busyTimeoutMs) : BUSY_TIMEOUT_MS;
  if (readOnly) {
    // Reader connection for worker threads: never runs DDL/migrations (the writer owns the
    // schema); WAL lets it read a consistent snapshot while the main thread writes.
    const ro = new DatabaseSync(dbPath, { readOnly: true });
    try {
      ro.exec(`PRAGMA busy_timeout = ${busyMs}; PRAGMA query_only = 1; PRAGMA cache_size = -${PAGE_CACHE_KIB};`);
      return buildStore(ro, dbPath, { readOnly: true, busyMs });
    } catch (err) {
      try {
        ro.close();
      } catch {}
      throw err;
    }
  }
  const dir = path.dirname(dbPath);
  if (dir && dir !== ".") {
    fs.mkdirSync(dir, { recursive: true });
  }
  const db = new DatabaseSync(dbPath);
  try {
    return buildStore(db, dbPath, { readOnly: false, busyMs });
  } catch (err) {
    try {
      db.close();
    } catch {}
    throw err;
  }
}

/** Switching a rollback-journal DB to WAL needs an exclusive lock and can report BUSY without honouring busy_timeout. */
function enableWal(db) {
  const deadline = Date.now() + MIGRATION_BUSY_TIMEOUT_MS;
  for (;;) {
    try {
      db.exec("PRAGMA journal_mode = WAL");
      return;
    } catch (err) {
      if (!/locked|busy/i.test(String(err?.message)) || Date.now() >= deadline) throw err;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10 + Math.floor(Math.random() * 20));
    }
  }
}

function buildStore(db, dbPath, { readOnly = false, busyMs = BUSY_TIMEOUT_MS } = {}) {
  if (!readOnly) {
    // busy_timeout first: every following statement may race with another process opening the same file.
    db.exec(`PRAGMA busy_timeout = ${MIGRATION_BUSY_TIMEOUT_MS}`);
    enableWal(db);
    db.exec(`
      PRAGMA synchronous = NORMAL;
      PRAGMA cache_size = -${PAGE_CACHE_KIB};
      PRAGMA wal_autocheckpoint = ${WAL_CHECKPOINT_PAGES};

      CREATE TABLE IF NOT EXISTS usage_events (
        event_key TEXT PRIMARY KEY,
        ts INTEGER NOT NULL,
        day_cst TEXT NOT NULL,
        month_cst TEXT NOT NULL,
        device_id TEXT NOT NULL,
        device_name TEXT NOT NULL,
        source_type TEXT NOT NULL,
        client TEXT NOT NULL DEFAULT 'claude-code',
        account_id TEXT NOT NULL,
        project TEXT NOT NULL,
        session_id TEXT NOT NULL DEFAULT '',
        request_id TEXT NOT NULL DEFAULT '',
        message_id TEXT NOT NULL DEFAULT '',
        raw_model TEXT NOT NULL,
        canonical_model TEXT NOT NULL,
        provider TEXT NOT NULL DEFAULT 'claude',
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

      CREATE INDEX IF NOT EXISTS idx_ue_ts ON usage_events(ts);
      CREATE INDEX IF NOT EXISTS idx_ue_account_ts ON usage_events(account_id, ts);
      CREATE INDEX IF NOT EXISTS idx_ue_device_ts ON usage_events(device_id, ts);
      CREATE INDEX IF NOT EXISTS idx_ue_project_ts ON usage_events(project, ts);
      CREATE INDEX IF NOT EXISTS idx_ue_model_ts ON usage_events(canonical_model, ts);
      CREATE INDEX IF NOT EXISTS idx_ue_ingested ON usage_events(ingested_at, event_key);

      CREATE TABLE IF NOT EXISTS devices (
        device_id TEXT PRIMARY KEY,
        device_name TEXT NOT NULL,
        source_type TEXT NOT NULL,
        platform TEXT NOT NULL DEFAULT '',
        last_seen_at INTEGER NOT NULL,
        total_batches INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS fleet_quotas (
        instance TEXT PRIMARY KEY,
        env_name TEXT NOT NULL,
        account_id TEXT NOT NULL,
        five_hour_pct REAL,
        five_hour_resets_at INTEGER DEFAULT 0,
        five_hour_status TEXT DEFAULT '',
        seven_day_pct REAL,
        seven_day_resets_at INTEGER DEFAULT 0,
        seven_day_status TEXT DEFAULT '',
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS file_cursors (
        file_path TEXT PRIMARY KEY,
        byte_offset INTEGER NOT NULL DEFAULT 0,
        mtime_ms INTEGER NOT NULL DEFAULT 0,
        size_bytes INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL
      );
    `);

    migrateSchema(db);
    db.exec(`PRAGMA busy_timeout = ${busyMs}`);
  }
  const cube = new RollupCube(db);

  const upsertEventStmt = db.prepare(`
    INSERT INTO usage_events (
      event_key, ts, day_cst, month_cst,
      device_id, device_name, source_type, client, account_id, project,
      session_id, request_id, message_id,
      raw_model, canonical_model, provider,
      input_tokens, output_tokens, cache_read_tokens,
      cache_create_5m_tokens, cache_create_1h_tokens, thinking_tokens,
      total_tokens, cost_usd, ingested_at
    ) VALUES (
      ?, ?, ?, ?,
      ?, ?, ?, ?, ?, ?,
      ?, ?, ?,
      ?, ?, ?,
      ?, ?, ?,
      ?, ?, ?,
      ?, ?, ?
    )
    ON CONFLICT(event_key) DO UPDATE SET
      ts = MAX(usage_events.ts, excluded.ts),
      day_cst = CASE WHEN excluded.ts > usage_events.ts THEN excluded.day_cst ELSE usage_events.day_cst END,
      month_cst = CASE WHEN excluded.ts > usage_events.ts THEN excluded.month_cst ELSE usage_events.month_cst END,
      input_tokens = MAX(usage_events.input_tokens, excluded.input_tokens),
      output_tokens = MAX(usage_events.output_tokens, excluded.output_tokens),
      cache_read_tokens = MAX(usage_events.cache_read_tokens, excluded.cache_read_tokens),
      cache_create_5m_tokens = MAX(usage_events.cache_create_5m_tokens, excluded.cache_create_5m_tokens),
      cache_create_1h_tokens = MAX(usage_events.cache_create_1h_tokens, excluded.cache_create_1h_tokens),
      thinking_tokens = MAX(usage_events.thinking_tokens, excluded.thinking_tokens),
      total_tokens = MAX(usage_events.total_tokens, excluded.total_tokens),
      cost_usd = MAX(usage_events.cost_usd, excluded.cost_usd),
      client = CASE WHEN usage_events.client = '' AND excluded.client != '' THEN excluded.client ELSE usage_events.client END,
      provider = CASE WHEN usage_events.provider IN ('', 'other') AND excluded.provider NOT IN ('', 'other') THEN excluded.provider ELSE usage_events.provider END,
      account_id = CASE WHEN usage_events.account_id IN ('', 'unknown') AND excluded.account_id NOT IN ('', 'unknown') THEN excluded.account_id ELSE usage_events.account_id END,
      project = CASE WHEN usage_events.project IN ('', '(workspace)') AND excluded.project NOT IN ('', '(workspace)') THEN excluded.project ELSE usage_events.project END,
      ingested_at = excluded.ingested_at
    -- Re-importing an identical (or older partial) event must not rewrite the row and its indexes.
    WHERE excluded.ts > usage_events.ts
      OR excluded.input_tokens > usage_events.input_tokens
      OR excluded.output_tokens > usage_events.output_tokens
      OR excluded.cache_read_tokens > usage_events.cache_read_tokens
      OR excluded.cache_create_5m_tokens > usage_events.cache_create_5m_tokens
      OR excluded.cache_create_1h_tokens > usage_events.cache_create_1h_tokens
      OR excluded.thinking_tokens > usage_events.thinking_tokens
      OR excluded.total_tokens > usage_events.total_tokens
      OR excluded.cost_usd > usage_events.cost_usd
      OR (usage_events.client = '' AND excluded.client != '')
      OR (usage_events.provider IN ('', 'other') AND excluded.provider NOT IN ('', 'other'))
      OR (usage_events.account_id IN ('', 'unknown') AND excluded.account_id NOT IN ('', 'unknown'))
      OR (usage_events.project IN ('', '(workspace)') AND excluded.project NOT IN ('', '(workspace)'))
  `);

  const upsertDeviceStmt = db.prepare(`
    INSERT INTO devices (device_id, device_name, source_type, platform, last_seen_at, total_batches)
    VALUES (?, ?, ?, ?, ?, 1)
    ON CONFLICT(device_id) DO UPDATE SET
      device_name = excluded.device_name,
      source_type = excluded.source_type,
      platform = CASE WHEN excluded.platform != '' THEN excluded.platform ELSE devices.platform END,
      last_seen_at = MAX(devices.last_seen_at, excluded.last_seen_at),
      total_batches = devices.total_batches + 1
  `);

  const upsertQuotaStmt = db.prepare(`
    INSERT INTO fleet_quotas (
      instance, env_name, account_id,
      five_hour_pct, five_hour_resets_at, five_hour_status,
      seven_day_pct, seven_day_resets_at, seven_day_status,
      updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(instance) DO UPDATE SET
      env_name = excluded.env_name,
      account_id = excluded.account_id,
      five_hour_pct = excluded.five_hour_pct,
      five_hour_resets_at = excluded.five_hour_resets_at,
      five_hour_status = excluded.five_hour_status,
      seven_day_pct = excluded.seven_day_pct,
      seven_day_resets_at = excluded.seven_day_resets_at,
      seven_day_status = excluded.seven_day_status,
      updated_at = excluded.updated_at
  `);

  const getCursorStmt = db.prepare(`SELECT byte_offset, mtime_ms, size_bytes, file_id, head_sig FROM file_cursors WHERE file_path = ?`);
  const setCursorStmt = db.prepare(`
    INSERT INTO file_cursors (file_path, byte_offset, mtime_ms, size_bytes, updated_at, file_id, head_sig)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(file_path) DO UPDATE SET
      byte_offset = excluded.byte_offset,
      mtime_ms = excluded.mtime_ms,
      size_bytes = excluded.size_bytes,
      updated_at = excluded.updated_at,
      file_id = excluded.file_id,
      head_sig = excluded.head_sig
  `);

  const upsertAccountQuotaStmt = db.prepare(`
    INSERT INTO account_quotas (
      quota_key, provider, source, group_label, account_id, account_label, node_name, device_id, plan_type, status,
      five_hour_pct, five_hour_resets_at, seven_day_pct, seven_day_resets_at, monthly_pct, monthly_resets_at,
      buckets_json, credits_json, aliases_json, cooldown_until, cooldown_reason, error_message, updated_at_ms
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(quota_key) DO UPDATE SET
      provider = excluded.provider,
      source = excluded.source,
      group_label = CASE WHEN excluded.group_label != '' THEN excluded.group_label ELSE account_quotas.group_label END,
      account_id = excluded.account_id,
      account_label = excluded.account_label,
      node_name = CASE WHEN excluded.node_name != '' THEN excluded.node_name ELSE account_quotas.node_name END,
      device_id = CASE WHEN excluded.device_id != '' THEN excluded.device_id ELSE account_quotas.device_id END,
      plan_type = CASE WHEN excluded.plan_type != '' THEN excluded.plan_type ELSE account_quotas.plan_type END,
      status = excluded.status,
      five_hour_pct = excluded.five_hour_pct,
      five_hour_resets_at = excluded.five_hour_resets_at,
      seven_day_pct = excluded.seven_day_pct,
      seven_day_resets_at = excluded.seven_day_resets_at,
      monthly_pct = excluded.monthly_pct,
      monthly_resets_at = excluded.monthly_resets_at,
      buckets_json = excluded.buckets_json,
      credits_json = excluded.credits_json,
      aliases_json = excluded.aliases_json,
      cooldown_until = excluded.cooldown_until,
      cooldown_reason = excluded.cooldown_reason,
      error_message = excluded.error_message,
      updated_at_ms = excluded.updated_at_ms
    WHERE excluded.updated_at_ms >= account_quotas.updated_at_ms
  `);

  // Registers a discovered node (e.g. a fleet container without quota.json yet) and
  // refreshes its non-numeric metadata without clobbering newer quota numbers.
  const touchAccountQuotaStmt = db.prepare(`
    INSERT INTO account_quotas (
      quota_key, provider, source, group_label, account_id, account_label, node_name, plan_type, status,
      cooldown_until, cooldown_reason, updated_at_ms
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, 0)
    ON CONFLICT(quota_key) DO UPDATE SET
      group_label = CASE WHEN excluded.group_label != '' THEN excluded.group_label ELSE account_quotas.group_label END,
      account_id = CASE WHEN excluded.account_id != '' THEN excluded.account_id ELSE account_quotas.account_id END,
      account_label = CASE WHEN excluded.account_label != '' THEN excluded.account_label ELSE account_quotas.account_label END,
      node_name = CASE WHEN excluded.node_name != '' THEN excluded.node_name ELSE account_quotas.node_name END,
      plan_type = CASE WHEN excluded.plan_type != '' THEN excluded.plan_type ELSE account_quotas.plan_type END,
      cooldown_until = excluded.cooldown_until,
      cooldown_reason = excluded.cooldown_reason
  `);

  function ingestBatch(events, deviceMeta = null) {
    const now = Date.now();
    let accepted = 0;
    inTransaction(db, () => {
      for (const ev of events) {
        if (!ev) continue;
        const provider = normalizeProvider(ev.provider) || "claude";
        const client = inferClient(ev.client, ev.source_type, provider);
        // Ranges are day based, so day/month must always agree with ts.
        const day = Number.isFinite(ev.ts) ? formatDayCst(ev.ts) : ev.day_cst;
        upsertEventStmt.run(
          ev.event_key,
          ev.ts,
          day,
          day?.slice(0, 7),
          ev.device_id,
          ev.device_name,
          ev.source_type,
          client,
          ev.account_id,
          ev.project,
          ev.session_id,
          ev.request_id,
          ev.message_id,
          ev.raw_model,
          ev.canonical_model,
          provider,
          ev.input_tokens,
          ev.output_tokens,
          ev.cache_read_tokens,
          ev.cache_create_5m_tokens,
          ev.cache_create_1h_tokens,
          ev.thinking_tokens,
          ev.total_tokens,
          ev.cost_usd,
          now,
        );
        accepted += 1;
      }
      if (deviceMeta && deviceMeta.device_id) {
        upsertDeviceStmt.run(
          String(deviceMeta.device_id).slice(0, 80),
          String(deviceMeta.device_name || deviceMeta.device_id).slice(0, 80),
          String(deviceMeta.source_type || "plugin").slice(0, 32),
          String(deviceMeta.platform || "").slice(0, 64),
          now,
        );
      }
    });
    return { accepted };
  }

  function resolveTimeBounds(filters = {}) {
    const range = String(filters.range || "30d").toLowerCase();
    const now = Date.now();
    const todayCst = formatDayCst(now);
    const startOfTodayCst = Date.parse(`${todayCst}T00:00:00+08:00`);

    // Internal explicit window (period-over-period comparison); never parsed from the query string.
    if (range === "window" && Number.isFinite(filters.fromTs) && Number.isFinite(filters.toTs)) {
      return { fromTs: filters.fromTs, toTs: filters.toTs };
    }
    if (range === "today") return { fromTs: startOfTodayCst, toTs: now + 86400000 };
    if (range === "7d") return { fromTs: startOfTodayCst - 6 * 86400000, toTs: now + 86400000 };
    if (range === "30d") return { fromTs: startOfTodayCst - 29 * 86400000, toTs: now + 86400000 };
    if (range === "90d") return { fromTs: startOfTodayCst - 89 * 86400000, toTs: now + 86400000 };
    if (range === "month") {
      const monthStart = Date.parse(`${todayCst.slice(0, 7)}-01T00:00:00+08:00`);
      return { fromTs: monthStart, toTs: now + 86400000 };
    }
    if (range === "custom") {
      const fromTs = filters.from ? Date.parse(`${filters.from}T00:00:00+08:00`) : 0;
      const toTs = filters.to ? Date.parse(`${filters.to}T23:59:59.999+08:00`) : now + 86400000;
      return {
        fromTs: Number.isFinite(fromTs) ? fromTs : 0,
        toTs: Number.isFinite(toTs) ? toTs : now + 86400000,
      };
    }
    return { fromTs: 0, toTs: now + 86400000 };
  }

  /** Event-level WHERE clause, for exports. Aggregates go through queryGroups(). */
  function buildWhere(filters = {}) {
    const clauses = [];
    const params = [];
    const { fromTs, toTs } = resolveTimeBounds(filters);
    const clientFilter = String(filters.client || "").trim().toLowerCase();
    const normProv = normalizeProvider(filters.provider);
    if (fromTs > 0) {
      clauses.push("ts >= ?");
      params.push(fromTs);
    }
    clauses.push("ts <= ?");
    const toTsIndex = params.push(toTs) - 1;
    if (filters.excludeSynthetic !== false) {
      clauses.push("canonical_model != '<synthetic>'");
    }
    if (filters.account) {
      clauses.push("account_id = ?");
      params.push(filters.account);
    }
    if (filters.device) {
      clauses.push("device_id = ?");
      params.push(filters.device);
    }
    if (filters.project) {
      clauses.push("project = ?");
      params.push(filters.project);
    }
    if (filters.model) {
      clauses.push("canonical_model = ?");
      params.push(filters.model);
    }
    if (normProv) {
      clauses.push("provider = ?");
      params.push(normProv);
    }
    if (clientFilter && clientFilter !== "all") {
      clauses.push("client = ?");
      params.push(clientFilter);
    }
    return {
      whereSql: `WHERE ${clauses.join(" AND ")}`,
      params,
      toTsIndex,
    };
  }

  /**
   * Translate a [fromTs, toTs] range into whole rollup days plus optional partial head/tail raw windows.
   */
  function resolveDays(filters) {
    const { fromTs, toTs } = resolveTimeBounds(filters);
    if (toTs < fromTs) return { fromDay: "9999-99-99", toDay: "" };
    const fromDay = fromTs > 0 ? formatDayCst(fromTs) : "";
    const lastDay = formatDayCst(toTs);
    const fromDayStart = fromDay ? Date.parse(`${fromDay}T00:00:00+08:00`) : 0;
    const lastDayStart = Date.parse(`${lastDay}T00:00:00+08:00`);
    const partialHead = Boolean(fromDay && fromTs > fromDayStart);
    const partialTail = toTs !== lastDayStart + DAY_MS - 1;
    if (partialHead && fromDay === lastDay) {
      return { fromDay: "9999-99-99", toDay: "", tail: { day: lastDay, from: fromTs, to: toTs } };
    }
    const res = {
      fromDay: partialHead ? formatDayCst(fromDayStart + DAY_MS) : fromDay,
      toDay: partialTail ? formatDayCst(lastDayStart - 1) : lastDay,
    };
    if (partialHead) res.head = { day: fromDay, from: fromTs, to: fromDayStart + DAY_MS - 1 };
    if (partialTail) res.tail = { day: lastDay, from: Math.max(fromTs, lastDayStart), to: toTs };
    return res;
  }

  /** Every aggregate below is a grouping of usage_daily_rollups under the same filters buildWhere() understands. */
  function queryGroups(filters, spec) {
    const equals = {};
    for (const dim of ["account", "device", "project", "model"]) if (filters[dim]) equals[dim] = filters[dim];
    const provider = normalizeProvider(filters.provider);
    if (provider) equals.provider = provider;
    const client = String(filters.client || "").trim().toLowerCase();
    if (client && client !== "all") equals.client = client;
    return cube.group(cube.view(resolveDays(filters)), {
      ...spec,
      equals,
      excludeModel: filters.excludeSynthetic !== false ? "<synthetic>" : "",
    });
  }

  function statsOf(m) {
    const costUsd = nanosToUsd(m[M.nanos]);
    return {
      requests: m[M.requests],
      input_tokens: m[M.input],
      output_tokens: m[M.output],
      cache_read_tokens: m[M.cacheRead],
      cache_write_tokens: m[M.cache5m] + m[M.cache1h],
      cache_create_5m_tokens: m[M.cache5m],
      cache_create_1h_tokens: m[M.cache1h],
      thinking_tokens: m[M.thinking],
      total_tokens: m[M.total],
      cost_usd: costUsd,
      cost_cny: roundMoney(costUsd * USD_TO_CNY_DEFAULT, 4),
    };
  }

  function cacheHitRatePct(s) {
    const inputSide = s.input_tokens + s.cache_read_tokens + s.cache_write_tokens;
    return inputSide > 0 ? Math.round((s.cache_read_tokens / inputSide) * 1000) / 10 : 0;
  }

  const cleanList = (values) => values.map((s) => s.trim()).filter(Boolean);
  const byCostDesc = (a, b) =>
    b.m[M.nanos] - a.m[M.nanos] || b.m[M.total] - a.m[M.total] || compareText(a.key, b.key);
  const sumMetric = (groups, k) => groups.reduce((acc, r) => acc + r.m[k], 0);
  function compareProviders(a, b) {
    const ia = PROVIDER_ORDER.indexOf(a);
    const ib = PROVIDER_ORDER.indexOf(b);
    return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib) || a.localeCompare(b);
  }

  function getSummary(filters = {}) {
    const [r] = queryGroups(filters, { distinct: ["account", "device", "project", "model", "provider", "client"] });
    const s = statsOf(r ? r.m : new Float64Array(Object.keys(M).length));
    const count = (dim) => (r ? r.distinct[dim].length : 0);
    return {
      requests: s.requests,
      input_tokens: s.input_tokens,
      output_tokens: s.output_tokens,
      cache_read_tokens: s.cache_read_tokens,
      cache_create_5m_tokens: s.cache_create_5m_tokens,
      cache_create_1h_tokens: s.cache_create_1h_tokens,
      cache_write_tokens: s.cache_write_tokens,
      thinking_tokens: s.thinking_tokens,
      total_tokens: s.total_tokens,
      cost_usd: s.cost_usd,
      cost_cny: s.cost_cny,
      cache_hit_rate_pct: cacheHitRatePct(s),
      active_accounts: count("account"),
      active_devices: count("device"),
      active_projects: count("project"),
      active_models: count("model"),
      active_providers: count("provider"),
      active_clients: count("client"),
      first_ts: r ? r.lo : null,
      last_ts: r ? r.hi : null,
    };
  }

  function getProvidersSummary(filters = {}) {
    const groups = queryGroups(filters, { by: "provider", distinct: ["account", "device", "model", "project", "client"] }).sort(byCostDesc);
    const grandTokens = sumMetric(groups, M.total);
    const grandCost = sumMetric(groups, M.nanos);
    return groups.map((r) => {
      const stats = statsOf(r.m);
      return {
        provider: r.key,
        key: r.key,
        label: getProviderLabel(r.key),
        ...stats,
        token_share_pct: roundPct(r.m[M.total], grandTokens),
        cost_share_pct: roundPct(r.m[M.nanos], grandCost),
        cache_hit_rate_pct: cacheHitRatePct(stats),
        accounts_count: r.distinct.account.length,
        devices_count: r.distinct.device.length,
        models_count: r.distinct.model.length,
        projects_count: r.distinct.project.length,
        clients: cleanList(r.distinct.client).sort(),
        last_ts: r.hi,
      };
    });
  }

  const BREAKDOWN_DIMS = new Set(["account", "device", "project", "model", "client", "day", "month"]);

  function getBreakdown(filters = {}, requested = "account") {
    if (requested === "provider") {
      return getProvidersSummary(filters);
    }
    const dimension = BREAKDOWN_DIMS.has(requested) ? requested : "account";
    const isTime = dimension === "day" || dimension === "month";
    const distinct = ["device", "account", "model", "provider"];
    if (dimension === "device") distinct.push("device_name");
    const groups = queryGroups(filters, {
      by: isTime ? "day" : dimension,
      bucketOf: dimension === "month" ? (day) => day.slice(0, 7) : undefined,
      distinct,
    }).sort(isTime ? (a, b) => compareText(b.key, a.key) : byCostDesc);
    // Shares are relative to every group, not just the 200 returned.
    const grandTokens = sumMetric(groups, M.total);
    const grandCost = sumMetric(groups, M.nanos);
    const rows = groups.slice(0, 200);

    const quotasByAccount = new Map();
    if (dimension === "account") {
      const nowMs = Date.now();
      const nowSec = Math.floor(nowMs / 1000);
      for (const q of db.prepare("SELECT * FROM fleet_quotas").all()) {
        const fhReset = Number(q.five_hour_resets_at || 0);
        const sdReset = Number(q.seven_day_resets_at || 0);
        quotasByAccount.set(q.account_id, {
          env_name: q.env_name,
          five_hour_pct: fhReset && fhReset <= nowSec ? 0 : q.five_hour_pct,
          five_hour_resets_at: fhReset,
          seven_day_pct: sdReset && sdReset <= nowSec ? 0 : q.seven_day_pct,
          seven_day_resets_at: sdReset,
          updated_at: Number(q.updated_at || 0),
        });
      }
      // Unified account_quotas (local Mac Orca accounts, gateways, fleet nodes): newest wins.
      for (const raw of listAccountQuotas()) {
        if (!raw.updated_at_ms && raw.status === "pending") continue;
        const d = decorateQuota(raw, nowMs);
        const entry = {
          env_name: d.node_name || d.group_label,
          provider: d.provider,
          plan_type: d.plan_type,
          state: d.state,
          five_hour_pct: d.five_hour_pct,
          five_hour_resets_at: d.five_hour_resets_at,
          seven_day_pct: d.seven_day_pct,
          seven_day_resets_at: d.seven_day_resets_at,
          monthly_pct: d.monthly_pct,
          monthly_resets_at: d.monthly_resets_at,
          buckets: d.buckets,
          updated_at: d.updated_at_ms,
        };
        for (const id of new Set([d.account_id, d.account_label, ...(d.aliases || [])].filter(Boolean))) {
          const prev = quotasByAccount.get(id);
          if (!prev || Number(prev.updated_at || 0) <= entry.updated_at) quotasByAccount.set(id, entry);
        }
      }
    }

    return rows.map((r) => {
      const stats = statsOf(r.m);
      const item = {
        key: r.key,
        label: dimension === "device" ? r.distinct.device_name.sort(compareText).at(-1) : r.key,
        ...stats,
        token_share_pct: roundPct(r.m[M.total], grandTokens),
        cost_share_pct: roundPct(r.m[M.nanos], grandCost),
        devices_count: r.distinct.device.length,
        accounts_count: r.distinct.account.length,
        models_count: r.distinct.model.length,
        providers: cleanList(r.distinct.provider).sort(compareProviders),
        last_ts: r.hi,
      };
      if (dimension === "model") {
        item.provider = item.providers[0] || "other";
        try {
          item.pricing_match = getModelRate(r.key, item.provider).matchedBy;
        } catch {
          item.pricing_match = "";
        }
      }
      if (dimension === "account" && quotasByAccount.has(r.key)) {
        item.quota = quotasByAccount.get(r.key);
      }
      return item;
    });
  }

  function bucketFn(bucket) {
    if (bucket === "month") return (day) => day.slice(0, 7);
    if (bucket === "week") {
      return (day) => {
        const ms = Date.parse(`${day}T00:00:00Z`);
        return new Date(ms - ((new Date(ms).getUTCDay() + 6) % 7) * DAY_MS).toISOString().slice(0, 10); // Monday
      };
    }
    return (day) => day;
  }

  function bucketStats(m) {
    const { cache_create_5m_tokens: _5m, cache_create_1h_tokens: _1h, ...stats } = statsOf(m);
    return stats;
  }

  function getTimeseries(filters = {}, bucket = "day") {
    return queryGroups(filters, { by: "day", bucketOf: bucketFn(bucket) })
      .sort((a, b) => compareText(a.key, b.key))
      .map((r) => ({ bucket: r.key, ...bucketStats(r.m) }));
  }

  function getTimeseriesByProvider(filters = {}, bucket = "day") {
    const rows = queryGroups(filters, { by: "day", bucketOf: bucketFn(bucket), split: true }).sort(
      (a, b) => compareText(a.key, b.key) || compareText(a.split, b.split),
    );
    const byBucket = new Map();
    for (const r of rows) {
      let entry = byBucket.get(r.key);
      if (!entry) {
        entry = { bucket: r.key, requests: 0, total_tokens: 0, cost_usd: 0, cost_cny: 0, providers: {} };
        byBucket.set(r.key, entry);
      }
      const stats = bucketStats(r.m);
      entry.providers[r.split] = stats;
      entry.requests += stats.requests;
      entry.total_tokens += stats.total_tokens;
      entry.cost_usd = roundMoney(entry.cost_usd + stats.cost_usd, 6);
      entry.cost_cny = roundMoney(entry.cost_usd * USD_TO_CNY_DEFAULT, 4);
    }
    return [...byBucket.values()];
  }

  /**
   * 24 zero-filled hourly buckets (China Standard Time, UTC+8) split by provider.
   * Used by the "today" view so the trend chart shows intraday shape instead of a single bar.
   * Shape per row matches getTimeseriesByProvider rows plus { hour, bucket: "HH:00" }.
   */
  function getHourlyByProvider(filters = {}) {
    const { whereSql, params } = buildWhere(filters);
    const rows = db
      .prepare(`
        SELECT
          CAST(((ts / 1000 + 8 * 3600) % 86400) / 3600 AS INTEGER) AS hour,
          provider,
          COUNT(*) AS requests,
          COALESCE(SUM(input_tokens), 0) AS input_tokens,
          COALESCE(SUM(output_tokens), 0) AS output_tokens,
          COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
          COALESCE(SUM(cache_create_5m_tokens + cache_create_1h_tokens), 0) AS cache_write_tokens,
          COALESCE(SUM(thinking_tokens), 0) AS thinking_tokens,
          COALESCE(SUM(total_tokens), 0) AS total_tokens,
          COALESCE(SUM(cost_usd), 0) AS cost_usd
        FROM usage_events
        ${whereSql}
        GROUP BY hour, provider
        ORDER BY hour ASC, provider ASC
      `)
      .all(...params);

    const out = Array.from({ length: 24 }, (_, hour) => ({
      bucket: `${String(hour).padStart(2, "0")}:00`,
      hour,
      requests: 0,
      total_tokens: 0,
      cost_usd: 0,
      cost_cny: 0,
      providers: {},
    }));
    for (const r of rows) {
      const hour = Number(r.hour);
      if (!Number.isInteger(hour) || hour < 0 || hour > 23) continue;
      const entry = out[hour];
      const costUsd = roundMoney(r.cost_usd, 6);
      const pStats = {
        requests: Number(r.requests),
        input_tokens: Number(r.input_tokens),
        output_tokens: Number(r.output_tokens),
        cache_read_tokens: Number(r.cache_read_tokens),
        cache_write_tokens: Number(r.cache_write_tokens),
        thinking_tokens: Number(r.thinking_tokens),
        total_tokens: Number(r.total_tokens),
        cost_usd: costUsd,
        cost_cny: roundMoney(costUsd * USD_TO_CNY_DEFAULT, 4),
      };
      entry.providers[r.provider] = pStats;
      entry.requests += pStats.requests;
      entry.total_tokens += pStats.total_tokens;
      entry.cost_usd = roundMoney(entry.cost_usd + costUsd, 6);
      entry.cost_cny = roundMoney(entry.cost_usd * USD_TO_CNY_DEFAULT, 4);
    }
    return out;
  }

  /**
   * Sorted distinct values of a column that leads an index, via a loose index scan: one B-tree
   * seek per distinct value rather than `SELECT DISTINCT`, which visits every event.
   */
  function distinctValues(col) {
    return db
      .prepare(`
        WITH RECURSIVE d(v) AS (
          SELECT MIN(${col}) FROM usage_events
          UNION ALL
          SELECT (SELECT MIN(${col}) FROM usage_events WHERE ${col} > d.v) FROM d WHERE d.v IS NOT NULL
        )
        SELECT v FROM d WHERE v IS NOT NULL
      `)
      .all()
      .map((r) => r.v);
  }

  /** Same loose scan for per-device metadata: idx_ue_device_meta has few distinct (name, source) pairs per device. */
  function deviceOptions() {
    const nextName = db.prepare("SELECT MIN(device_name) AS v FROM usage_events WHERE device_id = ? AND device_name > ?");
    const firstName = db.prepare("SELECT MIN(device_name) AS v FROM usage_events WHERE device_id = ?");
    const maxSource = db.prepare("SELECT MAX(source_type) AS v FROM usage_events WHERE device_id = ? AND device_name = ?");
    const maxTs = db.prepare("SELECT MAX(ts) AS v FROM usage_events WHERE device_id = ?");
    const max = db.prepare("SELECT MAX(?, ?) AS v"); // SQLite's own (BINARY) text ordering, not UTF-16
    const devices = distinctValues("device_id").map((id) => {
      let name = null;
      let source = null;
      for (let n = firstName.get(id).v; n !== null; n = nextName.get(id, n).v) {
        name = n; // ascending, so the last one is MAX(device_name)
        const s = maxSource.get(id, n).v;
        source = source === null ? s : max.get(source, s).v;
      }
      return { device_id: id, device_name: name, source_type: source, last_ts: maxTs.get(id).v };
    });
    return devices.sort((a, b) => b.last_ts - a.last_ts);
  }

  // Options that only exist in archived history. Read once per archive run, not per request.
  const archiveGenerationStmt = db.prepare("SELECT value FROM usage_rollup_meta WHERE key = 'archive_generation'");
  let archivedOptions = { generation: null, rows: [] };
  function archivedOptionRows() {
    const generation = archiveGenerationStmt.get()?.value ?? null;
    if (generation !== archivedOptions.generation) {
      const rows = db
        .prepare(`
          SELECT provider, client, account_id, device_id, device_name, source_type, project_name, model, MAX(max_ts) AS last_ts
          FROM usage_daily_rollups WHERE is_archived = 1
          GROUP BY provider, client, account_id, device_id, device_name, source_type, project_name, model
        `)
        .all();
      archivedOptions = { generation, rows };
    }
    return archivedOptions.rows;
  }

  function getFilterOptions() {
    const archived = archivedOptionRows();
    const merged = (liveCol, archivedCol) => {
      const live = distinctValues(liveCol);
      return archived.length ? [...new Set([...live, ...archived.map((r) => r[archivedCol])])].sort(compareText) : live;
    };
    const accounts = merged("account_id", "account_id");
    const devices = deviceOptions();
    if (archived.length) {
      const byId = new Map(devices.map((d) => [d.device_id, d]));
      const maxText = (a, b) => (compareText(a, b) >= 0 ? a : b);
      for (const r of archived) {
        const d = byId.get(r.device_id);
        if (!d) {
          byId.set(r.device_id, { device_id: r.device_id, device_name: r.device_name, source_type: r.source_type, last_ts: r.last_ts });
          devices.push(byId.get(r.device_id));
          continue;
        }
        d.device_name = maxText(d.device_name, r.device_name);
        d.source_type = maxText(d.source_type, r.source_type);
        d.last_ts = Math.max(d.last_ts, r.last_ts);
      }
      devices.sort((a, b) => b.last_ts - a.last_ts);
    }
    const projects = merged("project", "project_name");
    const models = merged("canonical_model", "model").filter((m) => m !== "<synthetic>");
    const hasRealEvent = db.prepare(
      "SELECT EXISTS (SELECT 1 FROM usage_events WHERE provider = ? AND canonical_model != '<synthetic>') AS found",
    );
    const providers = merged("provider", "provider")
      .filter((p) => p && (hasRealEvent.get(p).found || archived.some((r) => r.provider === p && r.model !== "<synthetic>")))
      .sort(compareProviders)
      .map((key) => ({ key, label: getProviderLabel(key) }));
    const clients = merged("client", "client").filter(Boolean);
    const registeredDevices = db.prepare("SELECT * FROM devices ORDER BY last_seen_at DESC").all();
    return { accounts, devices, projects, models, providers, clients, registeredDevices };
  }

  function getFleetQuotas() {
    const nowSec = Math.floor(Date.now() / 1000);
    return db.prepare("SELECT * FROM fleet_quotas ORDER BY instance ASC").all().map((q) => {
      const fhReset = Number(q.five_hour_resets_at || 0);
      const sdReset = Number(q.seven_day_resets_at || 0);
      return {
        instance: q.instance,
        env_name: q.env_name,
        account_id: q.account_id,
        five_hour_pct: fhReset && fhReset <= nowSec ? 0 : q.five_hour_pct,
        five_hour_resets_at: fhReset,
        five_hour_status: fhReset && fhReset <= nowSec ? "allowed" : q.five_hour_status,
        seven_day_pct: sdReset && sdReset <= nowSec ? 0 : q.seven_day_pct,
        seven_day_resets_at: sdReset,
        seven_day_status: sdReset && sdReset <= nowSec ? "allowed" : q.seven_day_status,
        updated_at: Number(q.updated_at || 0),
      };
    });
  }

  function rowToQuota(r) {
    const parse = (txt, fallback) => {
      try {
        return txt ? JSON.parse(txt) : fallback;
      } catch {
        return fallback;
      }
    };
    return {
      quota_key: r.quota_key,
      provider: r.provider,
      source: r.source,
      group_label: r.group_label,
      account_id: r.account_id,
      account_label: r.account_label,
      node_name: r.node_name,
      device_id: r.device_id,
      plan_type: r.plan_type,
      status: r.status,
      five_hour_pct: r.five_hour_pct,
      five_hour_resets_at: Number(r.five_hour_resets_at || 0),
      seven_day_pct: r.seven_day_pct,
      seven_day_resets_at: Number(r.seven_day_resets_at || 0),
      monthly_pct: r.monthly_pct,
      monthly_resets_at: Number(r.monthly_resets_at || 0),
      buckets: parse(r.buckets_json, []),
      credits: parse(r.credits_json, null),
      aliases: parse(r.aliases_json, []),
      cooldown_until: Number(r.cooldown_until || 0),
      cooldown_reason: r.cooldown_reason,
      error_message: r.error_message,
      updated_at_ms: Number(r.updated_at_ms || 0),
    };
  }

  /** Atomically upsert sanitized quota records (newest updated_at_ms wins). */
  function upsertAccountQuotas(records, { snapshotDeviceId = "", snapshotSource = "" } = {}) {
    let accepted = 0;
    let removed = 0;
    inTransaction(db, () => {
      for (const q of records) {
        const res = upsertAccountQuotaStmt.run(
          q.quota_key, q.provider, q.source, q.group_label || "", q.account_id, q.account_label,
          q.node_name || "", q.device_id || "", q.plan_type || "", q.status || "ok",
          q.five_hour_pct ?? null, q.five_hour_resets_at || 0,
          q.seven_day_pct ?? null, q.seven_day_resets_at || 0,
          q.monthly_pct ?? null, q.monthly_resets_at || 0,
          JSON.stringify(q.buckets || []), q.credits ? JSON.stringify(q.credits) : "",
          JSON.stringify(q.aliases || []),
          q.cooldown_until || 0, q.cooldown_reason || "", q.error_message || "",
          q.updated_at_ms || Date.now(),
        );
        accepted += Number(res.changes || 0);
      }
      // A full snapshot from one device replaces that device's account list (logged-out accounts disappear).
      if (snapshotDeviceId) {
        const keep = records.map((q) => q.quota_key);
        const placeholders = keep.map(() => "?").join(",");
        const res = db
          .prepare(
            `DELETE FROM account_quotas WHERE device_id = ? AND source = ?${keep.length ? ` AND quota_key NOT IN (${placeholders})` : ""}`,
          )
          .run(snapshotDeviceId, snapshotSource, ...keep);
        removed = Number(res.changes || 0);
      }
    });
    return { accepted, removed };
  }

  function touchAccountQuota(q) {
    touchAccountQuotaStmt.run(
      q.quota_key, q.provider || "claude", q.source || "us_fleet", q.group_label || "",
      q.account_id || "", q.account_label || "", q.node_name || "", q.plan_type || "",
      q.cooldown_until || 0, q.cooldown_reason || "",
    );
  }

  function listAccountQuotas() {
    return db.prepare("SELECT * FROM account_quotas").all().map(rowToQuota);
  }

  function todayCostByAccount() {
    const map = new Map();
    for (const r of queryGroups({ range: "today", excludeSynthetic: false }, { by: "account" })) {
      map.set(r.key, { cost: r.m[M.nanos] / 1e9, requests: r.m[M.requests] });
    }
    return map;
  }

  const GROUP_ORDER = QUOTA_GROUPS.map((g) => g.key);

  /**
   * Merge everything we know about callable accounts: account_quotas rows (local Mac,
   * remote pushes, fleet nodes) + always-on placeholders for expected fleet nodes.
   */
  function getAllQuotas({ expectedFleetNodes = [] } = {}) {
    const nowMs = Date.now();
    const rows = listAccountQuotas();
    const byKey = new Map(rows.map((r) => [r.quota_key, r]));
    for (const inst of expectedFleetNodes) {
      const key = `us_fleet:${inst}`;
      if (!byKey.has(key)) {
        byKey.set(key, {
          quota_key: key, provider: "claude", source: "us_fleet", group_label: "美国 Claude 集群",
          account_id: `us-${inst}`, account_label: `us-${inst}`, node_name: inst, device_id: "", plan_type: "",
          status: "pending", five_hour_pct: null, five_hour_resets_at: 0, seven_day_pct: null, seven_day_resets_at: 0,
          monthly_pct: null, monthly_resets_at: 0, buckets: [], credits: null, aliases: [],
          cooldown_until: 0, cooldown_reason: "", error_message: "", updated_at_ms: 0,
        });
      }
    }
    const today = todayCostByAccount();
    const accounts = [...byKey.values()].map((r) => {
      const d = decorateQuota(r, nowMs);
      let cost = 0;
      let reqs = 0;
      for (const id of new Set([d.account_id, d.account_label, ...(d.aliases || [])].filter(Boolean))) {
        const t = today.get(id);
        if (t) {
          cost += t.cost;
          reqs += t.requests;
        }
      }
      d.today_cost_usd = roundMoney(cost, 6);
      d.today_cost_cny = roundMoney(cost * USD_TO_CNY_DEFAULT, 4);
      d.today_requests = reqs;
      return d;
    });
    accounts.sort((a, b) => {
      const ga = GROUP_ORDER.indexOf(a.group_key);
      const gb = GROUP_ORDER.indexOf(b.group_key);
      if (ga !== gb) return ga - gb;
      if (a.group_key === "us_fleet") return String(a.node_name).localeCompare(String(b.node_name), "en", { numeric: true });
      return String(a.provider).localeCompare(String(b.provider)) || String(a.account_label).localeCompare(String(b.account_label));
    });

    const groups = [];
    for (const g of QUOTA_GROUPS) {
      const items = accounts.filter((a) => a.group_key === g.key);
      if (!items.length) continue;
      groups.push({
        key: g.key,
        label: g.label,
        count: items.length,
        available: items.filter((a) => a.callable).length,
        last_updated_ms: Math.max(0, ...items.map((a) => a.updated_at_ms || 0)),
      });
    }
    const count = (st) => accounts.filter((a) => a.state === st).length;
    const summary = {
      total: accounts.length,
      available: accounts.filter((a) => a.callable).length,
      ok: count("ok"),
      warn: count("warn"),
      cooldown: count("cooldown"),
      metered: count("metered"),
      pending: count("pending"),
      error: count("error"),
      fleet_nodes: accounts.filter((a) => a.group_key === "us_fleet").length,
      local_accounts: accounts.filter((a) => a.group_key !== "us_fleet").length,
      last_refreshed_ms: Math.max(0, ...accounts.map((a) => a.updated_at_ms || 0)),
      groups,
    };
    return { accounts, summary, groups };
  }

  const EXPORT_COLUMNS = `
          day_cst, ts, account_id, device_name, device_id, source_type, client, project,
          canonical_model, raw_model, provider,
          input_tokens, output_tokens, cache_read_tokens,
          cache_create_5m_tokens, cache_create_1h_tokens, thinking_tokens,
          total_tokens, cost_usd, request_id, session_id`;

  /** Exportable (raw) events matching the filters, and matching events that only survive as archived totals. */
  function countExportEvents(filters = {}) {
    const [r] = queryGroups(filters, {});
    const archivedCount = r ? r.m[M.archived] : 0;
    return { totalCount: r ? r.m[M.requests] - archivedCount : 0, archivedCount };
  }

  /**
   * One-shot export, newest first, at most 50,000 rows. The returned array also carries (non-enumerable)
   * `totalCount`, `truncated` and `archivedCount`. Use iterateExportEvents() for everything.
   * Incremental mode (`incremental: true`, used by the client's offline cache) pages in
   * (ingested_at, event_key) order from an exclusive cursor, so re-ingested (upserted) events are picked up again.
   */
  function exportEvents(filters = {}, limit = 10000, { incremental = false, since = 0, afterKey = "" } = {}) {
    const { whereSql, params } = buildWhere(filters);
    const lim = Math.min(MAX_EXPORT_ROWS, Math.max(1, Math.trunc(Number(limit)) || 10000));
    if (incremental) {
      const cursorSql = "(ingested_at > ? OR (ingested_at = ? AND event_key > ?))";
      const where = whereSql ? `${whereSql} AND ${cursorSql}` : `WHERE ${cursorSql}`;
      const sinceNum = Math.max(0, Math.floor(Number(since) || 0));
      return db
        .prepare(`
          SELECT event_key, ingested_at, month_cst, message_id, ${EXPORT_COLUMNS}
          FROM usage_events
          ${where}
          ORDER BY ingested_at ASC, event_key ASC
          LIMIT ?
        `)
        .all(...params, sinceNum, sinceNum, String(afterKey || ""), lim);
    }
    const rows = db
      .prepare(`SELECT ${EXPORT_COLUMNS} FROM usage_events ${whereSql} ORDER BY ts DESC, rowid DESC LIMIT ?`)
      .all(...params, lim);
    const { totalCount, archivedCount } = countExportEvents(filters);
    for (const [key, value] of Object.entries({ totalCount, archivedCount, truncated: rows.length < totalCount })) {
      Object.defineProperty(rows, key, { value });
    }
    return rows;
  }

  /**
   * Stream every matching event, newest first, as pages of { rows, cursor } using a (ts, event_key) keyset cursor.
   * Only one page is in memory at a time. Pass a page's `cursor` back as `after` to resume.
   *
   * By default all pages come from one read snapshot on a private connection, so concurrent ingests (which can
   * move an event to a later ts) neither drop nor repeat rows. Finish, break out of, or return() the iterator
   * promptly: an open snapshot keeps the WAL from being recycled.
   */
  function* iterateExportEvents(filters = {}, { batchSize = 2000, after = null, snapshot = true } = {}) {
    const size = Math.min(20000, Math.max(1, Math.trunc(Number(batchSize)) || 2000));
    const { whereSql, params, toTsIndex } = buildWhere(filters);
    const toTs = params[toTsIndex];
    const own = snapshot && dbPath !== ":memory:" && dbPath !== "";
    const conn = own ? new DatabaseSync(dbPath, { readOnly: true }) : db;
    try {
      if (own) conn.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}; BEGIN`);
      const page = conn.prepare(`
        SELECT event_key, ${EXPORT_COLUMNS} FROM usage_events
        ${whereSql} AND (ts < ? OR event_key < ?)
        ORDER BY ts DESC, event_key DESC LIMIT ?`);
      let cursor = after ? { ts: Number(after.ts), event_key: String(after.event_key) } : { ts: toTs + 1, event_key: "" };
      for (;;) {
        // The cursor tightens the range's own upper bound, so each page is an index seek, not a rescan from the top.
        params[toTsIndex] = Math.min(toTs, cursor.ts);
        const rows = page.all(...params, cursor.ts, cursor.event_key, size);
        if (!rows.length) return;
        const last = rows[rows.length - 1];
        cursor = { ts: last.ts, event_key: last.event_key };
        yield { rows, cursor };
        if (rows.length < size) return;
      }
    } finally {
      if (own) conn.close();
    }
  }

  /**
   * Redacted per-event rows for the "Events" drilldown, newest first, keyset-paginated on
   * (ts, rowid) so pages never overlap or skip rows even while new events arrive.
   * Only statistics columns leave the database: no request/session/message ids, raw
   * model strings, device ids or event keys.
   */
  function listEvents(filters = {}, { limit = EVENTS_DEFAULT_LIMIT, cursor = null } = {}) {
    const { whereSql, params } = buildWhere(filters);
    const lim = clampEventsLimit(limit);
    const clauses = whereSql ? [whereSql.replace(/^WHERE /, "")] : [];
    const args = [...params];
    if (cursor) {
      clauses.push("(ts < ? OR (ts = ? AND rowid < ?))");
      args.push(cursor.ts, cursor.ts, cursor.id);
    }
    const rows = db
      .prepare(`
        SELECT
          rowid AS rid, ts, day_cst, account_id, device_name, source_type, client, project,
          canonical_model, provider,
          input_tokens, output_tokens, cache_read_tokens,
          cache_create_5m_tokens, cache_create_1h_tokens, thinking_tokens,
          total_tokens, cost_usd
        FROM usage_events
        ${clauses.length ? `WHERE ${clauses.join(" AND ")}` : ""}
        ORDER BY ts DESC, rowid DESC
        LIMIT ?
      `)
      .all(...args, lim + 1);
    const hasMore = rows.length > lim;
    const page = rows.slice(0, lim).map(redactEventRow);
    const last = hasMore ? rows[lim - 1] : null;
    return {
      rows: page,
      hasMore,
      nextCursor: last ? encodeEventCursor({ ts: Number(last.ts), id: Number(last.rid) }) : null,
      limit: lim,
    };
  }

  function upsertFleetQuota(q) {
    upsertQuotaStmt.run(
      q.instance,
      q.env_name,
      q.account_id,
      q.five_hour_pct ?? null,
      q.five_hour_resets_at || 0,
      q.five_hour_status || "",
      q.seven_day_pct ?? null,
      q.seven_day_resets_at || 0,
      q.seven_day_status || "",
      q.updated_at || Date.now(),
    );
  }

  function getFileCursor(filePath) {
    return getCursorStmt.get(filePath) || null;
  }

  function setFileCursor(filePath, byteOffset, mtimeMs, sizeBytes, identity = {}) {
    setCursorStmt.run(
      filePath,
      byteOffset,
      Math.floor(mtimeMs),
      sizeBytes,
      Date.now(),
      String(identity.fileId || ""),
      String(identity.headSig || ""),
    );
  }

  // ---------- Workspace sessions & messages ----------
  const parseJsonSafe = (raw, fallback) => {
    try {
      const v = JSON.parse(String(raw || ""));
      return v ?? fallback;
    } catch {
      return fallback;
    }
  };

  function hydrateWorkspaceSession(row) {
    if (!row) return null;
    return {
      id: String(row.id),
      title: String(row.title || ""),
      project: String(row.project || "default"),
      model: String(row.model || ""),
      claude_session_id: String(row.claude_session_id || ""),
      created_at: Number(row.created_at) || 0,
      updated_at: Number(row.updated_at) || 0,
      total_cost_usd: roundMoney(row.total_cost_usd),
      total_tokens: Number(row.total_tokens) || 0,
      turn_count: Number(row.turn_count) || 0,
    };
  }

  function hydrateWorkspaceMessage(row) {
    if (!row) return null;
    const toolEvents = parseJsonSafe(row.tool_events_json, []);
    const attachments = parseJsonSafe(row.attachments_json, []);
    const usage = parseJsonSafe(row.usage_json, {});
    return {
      id: String(row.id),
      session_id: String(row.session_id),
      role: String(row.role || "user"),
      content: String(row.content || ""),
      thinking: String(row.thinking || ""),
      tool_events: Array.isArray(toolEvents) ? toolEvents : [],
      attachments: Array.isArray(attachments) ? attachments : [],
      usage: usage && typeof usage === "object" && !Array.isArray(usage) ? usage : {},
      cost_usd: roundMoney(row.cost_usd),
      duration_ms: Number(row.duration_ms) || 0,
      status: String(row.status || "done"),
      created_at: Number(row.created_at) || 0,
    };
  }

  function listWorkspaceSessions(limit = 100) {
    const lim = Math.max(1, Math.min(500, Math.floor(Number(limit) || 100)));
    return db
      .prepare(`SELECT * FROM workspace_sessions ORDER BY updated_at DESC, created_at DESC LIMIT ?`)
      .all(lim)
      .map(hydrateWorkspaceSession);
  }

  function getWorkspaceSession(id) {
    const row = db.prepare(`SELECT * FROM workspace_sessions WHERE id = ?`).get(String(id || ""));
    return hydrateWorkspaceSession(row);
  }

  function createWorkspaceSession({ id, title = "", project = "default", model = "", now = Date.now() }) {
    const ts = Number(now) || Date.now();
    db.prepare(
      `INSERT INTO workspace_sessions (id, title, project, model, claude_session_id, created_at, updated_at, total_cost_usd, total_tokens, turn_count)
       VALUES (?, ?, ?, ?, '', ?, ?, 0, 0, 0)`,
    ).run(String(id), String(title), String(project), String(model), ts, ts);
    return getWorkspaceSession(id);
  }

  function updateWorkspaceSession(id, patch = {}) {
    const cur = getWorkspaceSession(id);
    if (!cur) return null;
    const title = patch.title !== undefined ? String(patch.title) : cur.title;
    const model = patch.model !== undefined ? String(patch.model) : cur.model;
    const claudeSessionId = patch.claude_session_id !== undefined ? String(patch.claude_session_id) : cur.claude_session_id;
    const updatedAt = Number(patch.updated_at) || Date.now();
    db.prepare(`UPDATE workspace_sessions SET title = ?, model = ?, claude_session_id = ?, updated_at = ? WHERE id = ?`).run(
      title,
      model,
      claudeSessionId,
      updatedAt,
      cur.id,
    );
    return getWorkspaceSession(cur.id);
  }

  function recordWorkspaceTurn(sessionId, { claudeSessionId, title, costUsd = 0, totalTokens = 0, now = Date.now() } = {}) {
    const cur = getWorkspaceSession(sessionId);
    if (!cur) return null;
    const nextClaude = claudeSessionId ? String(claudeSessionId) : cur.claude_session_id;
    const nextTitle = title !== undefined && title !== null ? String(title) : cur.title;
    const addCost = Number.isFinite(Number(costUsd)) && Number(costUsd) > 0 ? Number(costUsd) : 0;
    const addTokens = Number.isFinite(Number(totalTokens)) && Number(totalTokens) > 0 ? Math.floor(Number(totalTokens)) : 0;
    const ts = Number(now) || Date.now();
    db.prepare(
      `UPDATE workspace_sessions
       SET title = ?, claude_session_id = ?, updated_at = ?,
           total_cost_usd = total_cost_usd + ?, total_tokens = total_tokens + ?, turn_count = turn_count + 1
       WHERE id = ?`,
    ).run(nextTitle, nextClaude, ts, addCost, addTokens, cur.id);
    return getWorkspaceSession(cur.id);
  }

  function deleteWorkspaceSession(id) {
    const cur = getWorkspaceSession(id);
    if (!cur) return null;
    inTransaction(db, () => {
      db.prepare(`DELETE FROM workspace_messages WHERE session_id = ?`).run(cur.id);
      db.prepare(`DELETE FROM workspace_sessions WHERE id = ?`).run(cur.id);
    });
    return cur;
  }

  function listWorkspaceMessages(sessionId) {
    return db
      .prepare(`SELECT * FROM workspace_messages WHERE session_id = ? ORDER BY created_at ASC, rowid ASC`)
      .all(String(sessionId || ""))
      .map(hydrateWorkspaceMessage);
  }

  function insertWorkspaceMessage(msg) {
    const ts = Number(msg.created_at) || Date.now();
    db.prepare(
      `INSERT INTO workspace_messages (
         id, session_id, role, content, thinking, tool_events_json, attachments_json, usage_json, cost_usd, duration_ms, status, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      String(msg.id),
      String(msg.session_id),
      String(msg.role || "user"),
      String(msg.content || ""),
      String(msg.thinking || ""),
      JSON.stringify(Array.isArray(msg.tool_events) ? msg.tool_events : []),
      JSON.stringify(Array.isArray(msg.attachments) ? msg.attachments : []),
      JSON.stringify(msg.usage && typeof msg.usage === "object" && !Array.isArray(msg.usage) ? msg.usage : {}),
      Number(msg.cost_usd) || 0,
      Math.max(0, Math.floor(Number(msg.duration_ms) || 0)),
      String(msg.status || "done"),
      ts,
    );
    const row = db.prepare(`SELECT * FROM workspace_messages WHERE id = ?`).get(String(msg.id));
    return hydrateWorkspaceMessage(row);
  }

  function updateWorkspaceMessage(id, patch = {}) {
    const row = db.prepare(`SELECT * FROM workspace_messages WHERE id = ?`).get(String(id || ""));
    if (!row) return null;
    const cur = hydrateWorkspaceMessage(row);
    const content = patch.content !== undefined ? String(patch.content) : cur.content;
    const thinking = patch.thinking !== undefined ? String(patch.thinking) : cur.thinking;
    const toolEvents = patch.tool_events !== undefined ? patch.tool_events : cur.tool_events;
    const attachments = patch.attachments !== undefined ? patch.attachments : cur.attachments;
    const usage = patch.usage !== undefined ? patch.usage : cur.usage;
    const costUsd = patch.cost_usd !== undefined ? Number(patch.cost_usd) || 0 : cur.cost_usd;
    const durationMs = patch.duration_ms !== undefined ? Math.max(0, Math.floor(Number(patch.duration_ms) || 0)) : cur.duration_ms;
    const status = patch.status !== undefined ? String(patch.status) : cur.status;
    db.prepare(
      `UPDATE workspace_messages
       SET content = ?, thinking = ?, tool_events_json = ?, attachments_json = ?, usage_json = ?, cost_usd = ?, duration_ms = ?, status = ?
       WHERE id = ?`,
    ).run(
      content,
      thinking,
      JSON.stringify(Array.isArray(toolEvents) ? toolEvents : []),
      JSON.stringify(Array.isArray(attachments) ? attachments : []),
      JSON.stringify(usage && typeof usage === "object" && !Array.isArray(usage) ? usage : {}),
      costUsd,
      durationMs,
      status,
      cur.id,
    );
    return hydrateWorkspaceMessage(db.prepare(`SELECT * FROM workspace_messages WHERE id = ?`).get(cur.id));
  }

  function recoverInterruptedWorkspaceMessages() {
    const res = db.prepare(`UPDATE workspace_messages SET status = 'interrupted' WHERE status = 'streaming'`).run();
    return Number(res?.changes) || 0;
  }

  function hasUsageEventForTurn({ sessionId = "", requestIds = [], messageIds = [] } = {}) {
    for (const mid of messageIds) {
      if (!mid) continue;
      const row = db.prepare(`SELECT 1 FROM usage_events WHERE message_id = ? LIMIT 1`).get(String(mid));
      if (row) return true;
    }
    for (const rid of requestIds) {
      if (!rid) continue;
      const row = db.prepare(`SELECT 1 FROM usage_events WHERE request_id = ? LIMIT 1`).get(String(rid));
      if (row) return true;
    }
    if (sessionId) {
      const row = db.prepare(`SELECT 1 FROM usage_events WHERE session_id = ? AND source_type = 'local' LIMIT 1`).get(String(sessionId));
      if (row) return true;
    }
    return false;
  }

  return {
    db,
    ingestBatch,
    getSummary,
    getProvidersSummary,
    getBreakdown,
    getTimeseries,
    getTimeseriesByProvider,
    getHourlyByProvider,
    getFilterOptions,
    getFleetQuotas,
    getAllQuotas,
    upsertAccountQuotas,
    touchAccountQuota,
    listAccountQuotas,
    exportEvents,
    countExportEvents,
    iterateExportEvents,
    listEvents,
    verifyRollupIntegrity: (opts) => verifyRollups(db, opts),
    rebuildRollups: () => inTransaction(db, () => rebuildLocked(db)),
    upsertFleetQuota,
    getFileCursor,
    setFileCursor,
    listWorkspaceSessions,
    getWorkspaceSession,
    createWorkspaceSession,
    updateWorkspaceSession,
    recordWorkspaceTurn,
    deleteWorkspaceSession,
    listWorkspaceMessages,
    insertWorkspaceMessage,
    updateWorkspaceMessage,
    recoverInterruptedWorkspaceMessages,
    hasUsageEventForTurn,
    close: () => db.close(),
  };
}

// ---------- Events stream (redacted, cursor-paginated) ----------

export const EVENTS_DEFAULT_LIMIT = 50;
export const EVENTS_MAX_LIMIT = 200;

/** Fields an events row may carry. Anything else (ids, raw strings, content) never leaves the DB. */
export const EVENT_FIELDS = Object.freeze([
  "id", "ts", "day_cst", "account_id", "device_name", "source_type", "client", "project", "model", "provider",
  "input_tokens", "output_tokens", "cache_read_tokens", "cache_create_5m_tokens", "cache_create_1h_tokens",
  "cache_write_tokens", "thinking_tokens", "total_tokens", "cost_usd", "cache_hit_rate_pct",
]);

export function clampEventsLimit(v) {
  const n = Math.floor(Number(v));
  if (!Number.isFinite(n) || n <= 0) return EVENTS_DEFAULT_LIMIT;
  return Math.min(EVENTS_MAX_LIMIT, n);
}

/** Opaque cursor: base64url("v1:<ts>:<rowid>"). */
export function encodeEventCursor({ ts, id }) {
  return Buffer.from(`v1:${Math.trunc(ts)}:${Math.trunc(id)}`, "utf8").toString("base64url");
}

/** Decode a cursor; returns null for anything malformed (callers restart from the newest row). */
export function decodeEventCursor(str) {
  const s = String(str ?? "");
  if (!s || s.length > 64 || !/^[A-Za-z0-9_-]+$/.test(s)) return null;
  let raw;
  try {
    raw = Buffer.from(s, "base64url").toString("utf8");
  } catch {
    return null;
  }
  const m = /^v1:(\d{1,16}):(\d{1,16})$/.exec(raw);
  if (!m) return null;
  const ts = Number(m[1]);
  const id = Number(m[2]);
  if (!Number.isSafeInteger(ts) || !Number.isSafeInteger(id) || id <= 0) return null;
  return { ts, id };
}

function redactEventRow(r) {
  const n = (v) => Number(v) || 0;
  const cacheWrite = n(r.cache_create_5m_tokens) + n(r.cache_create_1h_tokens);
  const inputSide = n(r.input_tokens) + n(r.cache_read_tokens) + cacheWrite;
  return {
    id: `e${n(r.rid)}`,
    ts: n(r.ts),
    day_cst: String(r.day_cst || ""),
    account_id: String(r.account_id || ""),
    device_name: String(r.device_name || ""),
    source_type: String(r.source_type || ""),
    client: String(r.client || ""),
    project: String(r.project || ""),
    model: String(r.canonical_model || ""),
    provider: String(r.provider || ""),
    input_tokens: n(r.input_tokens),
    output_tokens: n(r.output_tokens),
    cache_read_tokens: n(r.cache_read_tokens),
    cache_create_5m_tokens: n(r.cache_create_5m_tokens),
    cache_create_1h_tokens: n(r.cache_create_1h_tokens),
    cache_write_tokens: cacheWrite,
    thinking_tokens: n(r.thinking_tokens),
    total_tokens: n(r.total_tokens),
    cost_usd: Math.round(n(r.cost_usd) * 1e6) / 1e6,
    cache_hit_rate_pct: inputSide > 0 ? Math.round((n(r.cache_read_tokens) / inputSide) * 1000) / 10 : 0,
  };
}
