import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { formatDayCst, inferClient } from "./parser.mjs";
import { getModelRate, getProviderLabel, normalizeProvider, USD_TO_CNY_DEFAULT } from "./pricing.mjs";
import { decorateQuota, QUOTA_GROUPS } from "./quotas.mjs";

const PROVIDER_ORDER = ["claude", "openai", "gemini", "moonshot", "minimax", "xai", "zhipu", "other", "system"];

function roundMoney(v, digits = 6) {
  const factor = 10 ** digits;
  const r = Math.round(Number(v || 0) * factor) / factor;
  return r === 0 ? 0 : r;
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

function migrateSchema(db) {
  const cols = new Set(db.prepare("PRAGMA table_info(usage_events)").all().map((c) => c.name));

  db.exec("BEGIN IMMEDIATE");
  try {
    if (!cols.has("provider")) {
      db.exec("ALTER TABLE usage_events ADD COLUMN provider TEXT NOT NULL DEFAULT 'claude'");
    }
    if (!cols.has("client")) {
      db.exec("ALTER TABLE usage_events ADD COLUMN client TEXT NOT NULL DEFAULT ''");
    }

    // Non-destructive backfill for any legacy rows missing provider or misclassified as 'other'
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
      WHERE provider IS NULL OR provider = ''
    `);

    db.exec(`
      UPDATE usage_events
      SET provider = CASE
        WHEN LOWER(canonical_model) LIKE '%gemini%' OR LOWER(canonical_model) LIKE '%antigravity%' THEN 'gemini'
        WHEN LOWER(canonical_model) LIKE 'gpt-%' OR LOWER(canonical_model) LIKE 'o1%' OR LOWER(canonical_model) LIKE 'o3%' OR LOWER(canonical_model) LIKE 'o4%' OR LOWER(canonical_model) LIKE '%codex%' THEN 'openai'
        WHEN LOWER(canonical_model) LIKE 'glm-%' THEN 'zhipu'
        ELSE provider
      END
      WHERE provider = 'other'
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
      WHERE client IS NULL OR client = ''
    `);

    migrateAccountQuotas(db);

    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_ue_provider_ts ON usage_events(provider, ts);
      CREATE INDEX IF NOT EXISTS idx_ue_provider_day ON usage_events(provider, day_cst);
      CREATE INDEX IF NOT EXISTS idx_ue_client_ts ON usage_events(client, ts);
    `);

    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

export function openUsageDb(dbPath) {
  const dir = path.dirname(dbPath);
  if (dir && dir !== ".") {
    fs.mkdirSync(dir, { recursive: true });
  }
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA busy_timeout = 5000;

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
    CREATE INDEX IF NOT EXISTS idx_ue_day ON usage_events(day_cst);
    CREATE INDEX IF NOT EXISTS idx_ue_month ON usage_events(month_cst);
    CREATE INDEX IF NOT EXISTS idx_ue_account_ts ON usage_events(account_id, ts);
    CREATE INDEX IF NOT EXISTS idx_ue_device_ts ON usage_events(device_id, ts);
    CREATE INDEX IF NOT EXISTS idx_ue_project_ts ON usage_events(project, ts);
    CREATE INDEX IF NOT EXISTS idx_ue_model_ts ON usage_events(canonical_model, ts);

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

  const getCursorStmt = db.prepare(`SELECT byte_offset, mtime_ms, size_bytes FROM file_cursors WHERE file_path = ?`);
  const setCursorStmt = db.prepare(`
    INSERT INTO file_cursors (file_path, byte_offset, mtime_ms, size_bytes, updated_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(file_path) DO UPDATE SET
      byte_offset = excluded.byte_offset,
      mtime_ms = excluded.mtime_ms,
      size_bytes = excluded.size_bytes,
      updated_at = excluded.updated_at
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
    db.exec("BEGIN IMMEDIATE");
    try {
      for (const ev of events) {
        if (!ev) continue;
        const provider = normalizeProvider(ev.provider) || "claude";
        const client = inferClient(ev.client, ev.source_type, provider);
        upsertEventStmt.run(
          ev.event_key,
          ev.ts,
          ev.day_cst,
          ev.month_cst,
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
      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
    return { accepted };
  }

  function resolveTimeBounds(filters = {}) {
    const range = String(filters.range || "30d").toLowerCase();
    const now = Date.now();
    const todayCst = formatDayCst(now);
    const startOfTodayCst = Date.parse(`${todayCst}T00:00:00+08:00`);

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

  function buildWhere(filters = {}) {
    const clauses = [];
    const params = [];
    const { fromTs, toTs } = resolveTimeBounds(filters);
    if (fromTs > 0) {
      clauses.push("ts >= ?");
      params.push(fromTs);
    }
    if (toTs > 0) {
      clauses.push("ts <= ?");
      params.push(toTs);
    }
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
    const normProv = normalizeProvider(filters.provider);
    if (normProv) {
      clauses.push("provider = ?");
      params.push(normProv);
    }
    const clientFilter = String(filters.client || "").trim().toLowerCase();
    if (clientFilter && clientFilter !== "all") {
      clauses.push("client = ?");
      params.push(clientFilter);
    }
    return {
      whereSql: clauses.length ? `WHERE ${clauses.join(" AND ")}` : "",
      params,
    };
  }

  function getSummary(filters = {}) {
    const { whereSql, params } = buildWhere(filters);
    const row = db
      .prepare(`
        SELECT
          COUNT(*) AS requests,
          COALESCE(SUM(input_tokens), 0) AS input_tokens,
          COALESCE(SUM(output_tokens), 0) AS output_tokens,
          COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
          COALESCE(SUM(cache_create_5m_tokens), 0) AS cache_create_5m_tokens,
          COALESCE(SUM(cache_create_1h_tokens), 0) AS cache_create_1h_tokens,
          COALESCE(SUM(thinking_tokens), 0) AS thinking_tokens,
          COALESCE(SUM(total_tokens), 0) AS total_tokens,
          COALESCE(SUM(cost_usd), 0) AS cost_usd,
          COUNT(DISTINCT account_id) AS active_accounts,
          COUNT(DISTINCT device_id) AS active_devices,
          COUNT(DISTINCT project) AS active_projects,
          COUNT(DISTINCT canonical_model) AS active_models,
          COUNT(DISTINCT provider) AS active_providers,
          COUNT(DISTINCT client) AS active_clients,
          MIN(ts) AS first_ts,
          MAX(ts) AS last_ts
        FROM usage_events
        ${whereSql}
      `)
      .get(...params);

    const cacheWriteTokens = Number(row.cache_create_5m_tokens) + Number(row.cache_create_1h_tokens);
    const totalInputSide = Number(row.input_tokens) + Number(row.cache_read_tokens) + cacheWriteTokens;
    const cacheHitRate = totalInputSide > 0 ? Math.round((Number(row.cache_read_tokens) / totalInputSide) * 1000) / 10 : 0;
    const costUsd = roundMoney(row.cost_usd, 6);

    return {
      requests: Number(row.requests),
      input_tokens: Number(row.input_tokens),
      output_tokens: Number(row.output_tokens),
      cache_read_tokens: Number(row.cache_read_tokens),
      cache_create_5m_tokens: Number(row.cache_create_5m_tokens),
      cache_create_1h_tokens: Number(row.cache_create_1h_tokens),
      cache_write_tokens: cacheWriteTokens,
      thinking_tokens: Number(row.thinking_tokens),
      total_tokens: Number(row.total_tokens),
      cost_usd: costUsd,
      cost_cny: roundMoney(costUsd * USD_TO_CNY_DEFAULT, 4),
      cache_hit_rate_pct: cacheHitRate,
      active_accounts: Number(row.active_accounts),
      active_devices: Number(row.active_devices),
      active_projects: Number(row.active_projects),
      active_models: Number(row.active_models),
      active_providers: Number(row.active_providers),
      active_clients: Number(row.active_clients),
      first_ts: row.first_ts ? Number(row.first_ts) : null,
      last_ts: row.last_ts ? Number(row.last_ts) : null,
    };
  }

  function getProvidersSummary(filters = {}) {
    const { whereSql, params } = buildWhere(filters);
    const rows = db
      .prepare(`
        SELECT
          provider AS key,
          COUNT(*) AS requests,
          COALESCE(SUM(input_tokens), 0) AS input_tokens,
          COALESCE(SUM(output_tokens), 0) AS output_tokens,
          COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
          COALESCE(SUM(cache_create_5m_tokens + cache_create_1h_tokens), 0) AS cache_write_tokens,
          COALESCE(SUM(cache_create_5m_tokens), 0) AS cache_create_5m_tokens,
          COALESCE(SUM(cache_create_1h_tokens), 0) AS cache_create_1h_tokens,
          COALESCE(SUM(thinking_tokens), 0) AS thinking_tokens,
          COALESCE(SUM(total_tokens), 0) AS total_tokens,
          COALESCE(SUM(cost_usd), 0) AS cost_usd,
          COUNT(DISTINCT account_id) AS accounts_count,
          COUNT(DISTINCT device_id) AS devices_count,
          COUNT(DISTINCT canonical_model) AS models_count,
          COUNT(DISTINCT project) AS projects_count,
          GROUP_CONCAT(DISTINCT client) AS clients_csv,
          MAX(ts) AS last_ts
        FROM usage_events
        ${whereSql}
        GROUP BY provider
        ORDER BY cost_usd DESC, total_tokens DESC
      `)
      .all(...params);

    const grandTokens = rows.reduce((acc, r) => acc + Number(r.total_tokens || 0), 0);
    const grandCost = rows.reduce((acc, r) => acc + Number(r.cost_usd || 0), 0);

    return rows.map((r) => {
      const inputTokens = Number(r.input_tokens);
      const cacheReadTokens = Number(r.cache_read_tokens);
      const cacheWriteTokens = Number(r.cache_write_tokens);
      const totalInputSide = inputTokens + cacheReadTokens + cacheWriteTokens;
      const costUsd = roundMoney(r.cost_usd, 6);
      const clients = String(r.clients_csv || "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
        .sort();
      return {
        provider: r.key,
        key: r.key,
        label: getProviderLabel(r.key),
        requests: Number(r.requests),
        input_tokens: inputTokens,
        output_tokens: Number(r.output_tokens),
        cache_read_tokens: cacheReadTokens,
        cache_write_tokens: cacheWriteTokens,
        cache_create_5m_tokens: Number(r.cache_create_5m_tokens),
        cache_create_1h_tokens: Number(r.cache_create_1h_tokens),
        thinking_tokens: Number(r.thinking_tokens),
        total_tokens: Number(r.total_tokens),
        cost_usd: costUsd,
        cost_cny: roundMoney(costUsd * USD_TO_CNY_DEFAULT, 4),
        token_share_pct: roundPct(r.total_tokens, grandTokens),
        cost_share_pct: roundPct(r.cost_usd, grandCost),
        cache_hit_rate_pct: totalInputSide > 0 ? Math.round((cacheReadTokens / totalInputSide) * 1000) / 10 : 0,
        accounts_count: Number(r.accounts_count),
        devices_count: Number(r.devices_count),
        models_count: Number(r.models_count),
        projects_count: Number(r.projects_count),
        clients,
        last_ts: Number(r.last_ts || 0),
      };
    });
  }

  function getBreakdown(filters = {}, dimension = "account") {
    if (dimension === "provider") {
      return getProvidersSummary(filters);
    }

    const { whereSql, params } = buildWhere(filters);
    const dimMap = {
      account: { col: "account_id", labelCol: "account_id" },
      device: { col: "device_id", labelCol: "MAX(device_name)" },
      project: { col: "project", labelCol: "project" },
      model: { col: "canonical_model", labelCol: "canonical_model" },
      client: { col: "client", labelCol: "client" },
      day: { col: "day_cst", labelCol: "day_cst" },
      month: { col: "month_cst", labelCol: "month_cst" },
    };
    const spec = dimMap[dimension] || dimMap.account;
    const orderClause = dimension === "day" || dimension === "month" ? `${spec.col} DESC` : `cost_usd DESC, total_tokens DESC`;

    const rows = db
      .prepare(`
        SELECT
          ${spec.col} AS key,
          ${spec.labelCol} AS label,
          COUNT(*) AS requests,
          COALESCE(SUM(input_tokens), 0) AS input_tokens,
          COALESCE(SUM(output_tokens), 0) AS output_tokens,
          COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
          COALESCE(SUM(cache_create_5m_tokens + cache_create_1h_tokens), 0) AS cache_write_tokens,
          COALESCE(SUM(cache_create_5m_tokens), 0) AS cache_create_5m_tokens,
          COALESCE(SUM(cache_create_1h_tokens), 0) AS cache_create_1h_tokens,
          COALESCE(SUM(thinking_tokens), 0) AS thinking_tokens,
          COALESCE(SUM(total_tokens), 0) AS total_tokens,
          COALESCE(SUM(cost_usd), 0) AS cost_usd,
          COUNT(DISTINCT device_id) AS devices_count,
          COUNT(DISTINCT account_id) AS accounts_count,
          COUNT(DISTINCT canonical_model) AS models_count,
          GROUP_CONCAT(DISTINCT provider) AS providers_csv,
          MAX(ts) AS last_ts
        FROM usage_events
        ${whereSql}
        GROUP BY ${spec.col}
        ORDER BY ${orderClause}
        LIMIT 200
      `)
      .all(...params);

    const grandTokens = rows.reduce((acc, r) => acc + Number(r.total_tokens || 0), 0);
    const grandCost = rows.reduce((acc, r) => acc + Number(r.cost_usd || 0), 0);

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
      const costUsd = roundMoney(r.cost_usd, 6);
      const providers = String(r.providers_csv || "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
        .sort((a, b) => {
          const ia = PROVIDER_ORDER.indexOf(a);
          const ib = PROVIDER_ORDER.indexOf(b);
          return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib) || a.localeCompare(b);
        });
      const item = {
        key: r.key,
        label: r.label,
        requests: Number(r.requests),
        input_tokens: Number(r.input_tokens),
        output_tokens: Number(r.output_tokens),
        cache_read_tokens: Number(r.cache_read_tokens),
        cache_write_tokens: Number(r.cache_write_tokens),
        cache_create_5m_tokens: Number(r.cache_create_5m_tokens),
        cache_create_1h_tokens: Number(r.cache_create_1h_tokens),
        thinking_tokens: Number(r.thinking_tokens),
        total_tokens: Number(r.total_tokens),
        cost_usd: costUsd,
        cost_cny: roundMoney(costUsd * USD_TO_CNY_DEFAULT, 4),
        token_share_pct: roundPct(r.total_tokens, grandTokens),
        cost_share_pct: roundPct(r.cost_usd, grandCost),
        devices_count: Number(r.devices_count),
        accounts_count: Number(r.accounts_count),
        models_count: Number(r.models_count),
        providers,
        last_ts: Number(r.last_ts || 0),
      };
      if (dimension === "model") {
        item.provider = providers[0] || "other";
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

  function bucketExpr(bucket) {
    if (bucket === "month") return "month_cst";
    if (bucket === "week") return "date(day_cst, 'weekday 1', '-7 days')";
    return "day_cst";
  }

  function getTimeseries(filters = {}, bucket = "day") {
    const { whereSql, params } = buildWhere(filters);
    const expr = bucketExpr(bucket);
    const rows = db
      .prepare(`
        SELECT
          ${expr} AS bucket,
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
        GROUP BY bucket
        ORDER BY bucket ASC
      `)
      .all(...params);

    return rows.map((r) => {
      const costUsd = roundMoney(r.cost_usd, 6);
      return {
        bucket: r.bucket,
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
    });
  }

  function getTimeseriesByProvider(filters = {}, bucket = "day") {
    const { whereSql, params } = buildWhere(filters);
    const expr = bucketExpr(bucket);
    const rows = db
      .prepare(`
        SELECT
          ${expr} AS bucket,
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
        GROUP BY bucket, provider
        ORDER BY bucket ASC, provider ASC
      `)
      .all(...params);

    const byBucket = new Map();
    for (const r of rows) {
      let entry = byBucket.get(r.bucket);
      if (!entry) {
        entry = {
          bucket: r.bucket,
          requests: 0,
          total_tokens: 0,
          cost_usd: 0,
          cost_cny: 0,
          providers: {},
        };
        byBucket.set(r.bucket, entry);
      }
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

    return [...byBucket.values()];
  }

  function getFilterOptions() {
    const accounts = db.prepare("SELECT DISTINCT account_id FROM usage_events ORDER BY account_id").all().map((r) => r.account_id);
    const devices = db
      .prepare(`
        SELECT device_id, MAX(device_name) AS device_name, MAX(source_type) AS source_type, MAX(ts) AS last_ts
        FROM usage_events
        GROUP BY device_id
        ORDER BY last_ts DESC
      `)
      .all();
    const projects = db.prepare("SELECT DISTINCT project FROM usage_events ORDER BY project").all().map((r) => r.project);
    const models = db
      .prepare("SELECT DISTINCT canonical_model FROM usage_events WHERE canonical_model != '<synthetic>' ORDER BY canonical_model")
      .all()
      .map((r) => r.canonical_model);
    const rawProviders = db
      .prepare("SELECT DISTINCT provider FROM usage_events WHERE canonical_model != '<synthetic>'")
      .all()
      .map((r) => r.provider)
      .filter(Boolean)
      .sort((a, b) => {
        const ia = PROVIDER_ORDER.indexOf(a);
        const ib = PROVIDER_ORDER.indexOf(b);
        return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib) || a.localeCompare(b);
      });
    const providers = rawProviders.map((key) => ({ key, label: getProviderLabel(key) }));
    const clients = db
      .prepare("SELECT DISTINCT client FROM usage_events WHERE client != '' ORDER BY client")
      .all()
      .map((r) => r.client);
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
    db.exec("BEGIN IMMEDIATE");
    try {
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
      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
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
    const { fromTs, toTs } = resolveTimeBounds({ range: "today" });
    const map = new Map();
    for (const r of db
      .prepare("SELECT account_id, SUM(cost_usd) AS cost, COUNT(*) AS n FROM usage_events WHERE ts >= ? AND ts < ? GROUP BY account_id")
      .all(fromTs, toTs)) {
      map.set(r.account_id, { cost: Number(r.cost || 0), requests: Number(r.n || 0) });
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

  function exportEvents(filters = {}, limit = 10000) {
    const { whereSql, params } = buildWhere(filters);
    return db
      .prepare(`
        SELECT
          day_cst, ts, account_id, device_name, device_id, source_type, client, project,
          canonical_model, raw_model, provider,
          input_tokens, output_tokens, cache_read_tokens,
          cache_create_5m_tokens, cache_create_1h_tokens, thinking_tokens,
          total_tokens, cost_usd, request_id, session_id
        FROM usage_events
        ${whereSql}
        ORDER BY ts DESC
        LIMIT ?
      `)
      .all(...params, Math.min(50000, Math.max(1, Number(limit) || 10000)));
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

  function setFileCursor(filePath, byteOffset, mtimeMs, sizeBytes) {
    setCursorStmt.run(filePath, byteOffset, Math.floor(mtimeMs), sizeBytes, Date.now());
  }

  return {
    db,
    ingestBatch,
    getSummary,
    getProvidersSummary,
    getBreakdown,
    getTimeseries,
    getTimeseriesByProvider,
    getFilterOptions,
    getFleetQuotas,
    getAllQuotas,
    upsertAccountQuotas,
    touchAccountQuota,
    listAccountQuotas,
    exportEvents,
    upsertFleetQuota,
    getFileCursor,
    setFileCursor,
    close: () => db.close(),
  };
}
