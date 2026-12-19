// Multi-tenant API tokens (RBAC) and the append-only, hash-chained audit log.
//
// Tokens: `cuh_<id8>_<secret43>`. Only SHA-256(token) and the public prefix `cuh_<id8>` are
// stored; the plaintext is returned exactly once, at creation. Roles (least privilege):
//   read      - dashboards, metrics, diagnostics, exports, SSE
//   ingest    - POST usage events / quota snapshots, plugin downloads
//   workspace - read + Web Agent workspace + quota refresh (no admin token/audit/onboarding access)
//   admin     - everything, incl. token lifecycle, audit, onboarding, rescan, webhooks
// Optional scopes (read / ingest tokens only): allowed_devices, allowed_providers.
//
// Audit: every row carries HMAC-SHA256(key, prev_hash || canonical(row)), chaining rows so any
// edit, deletion or reordering is detectable (GET /api/v1/audit/verify); SQLite triggers make
// the table append-only for ordinary writers. Details are built from allow-listed fields and
// scrubbed of credential patterns and of the configured secrets before they are written.

import crypto from "node:crypto";
import { normalizeProvider } from "./pricing.mjs";
import { redactSecrets } from "./quotas.mjs";

export const ROLES = Object.freeze(["read", "ingest", "workspace", "admin"]);
export const TOKEN_RE = /^cuh_([a-f0-9]{8})_([A-Za-z0-9_-]{43})$/;
const DEVICE_RE = /^[A-Za-z0-9._:@-]{1,80}$/;
const GENESIS = "0".repeat(64);
const MAX_ACTIVE_TOKENS = 500;
const DAY_MS = 86400000;

export function migrateAuthSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS api_tokens (
      id TEXT PRIMARY KEY,
      prefix TEXT NOT NULL,
      token_hash TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL DEFAULT '',
      role TEXT NOT NULL CHECK (role IN ('read', 'ingest', 'workspace', 'admin')),
      allowed_devices TEXT NOT NULL DEFAULT '[]',
      allowed_providers TEXT NOT NULL DEFAULT '[]',
      created_at INTEGER NOT NULL,
      created_by TEXT NOT NULL DEFAULT '',
      expires_at INTEGER NOT NULL DEFAULT 0,
      revoked_at INTEGER NOT NULL DEFAULT 0,
      last_used_at INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS audit_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts INTEGER NOT NULL,
      actor TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT '',
      action TEXT NOT NULL,
      target TEXT NOT NULL DEFAULT '',
      ip TEXT NOT NULL DEFAULT '',
      status INTEGER NOT NULL DEFAULT 0,
      details TEXT NOT NULL DEFAULT '{}',
      key_id TEXT NOT NULL DEFAULT '',
      prev_hash TEXT NOT NULL,
      hash TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_audit_ts ON audit_events(ts);
    CREATE INDEX IF NOT EXISTS idx_audit_action ON audit_events(action, id);
    CREATE INDEX IF NOT EXISTS idx_audit_actor ON audit_events(actor, id);
    CREATE TRIGGER IF NOT EXISTS audit_events_no_update BEFORE UPDATE ON audit_events
      BEGIN SELECT RAISE(ABORT, 'audit_events is append-only'); END;
    CREATE TRIGGER IF NOT EXISTS audit_events_no_delete BEFORE DELETE ON audit_events
      BEGIN SELECT RAISE(ABORT, 'audit_events is append-only'); END;
  `);
  // Upgrade pre-existing api_tokens tables created before the 'workspace' role existed.
  const tableSql = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'api_tokens'").get()?.sql || "";
  if (tableSql && !tableSql.includes("'workspace'")) {
    db.exec(`
      BEGIN IMMEDIATE;
      CREATE TABLE api_tokens_v2 (
        id TEXT PRIMARY KEY,
        prefix TEXT NOT NULL,
        token_hash TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL DEFAULT '',
        role TEXT NOT NULL CHECK (role IN ('read', 'ingest', 'workspace', 'admin')),
        allowed_devices TEXT NOT NULL DEFAULT '[]',
        allowed_providers TEXT NOT NULL DEFAULT '[]',
        created_at INTEGER NOT NULL,
        created_by TEXT NOT NULL DEFAULT '',
        expires_at INTEGER NOT NULL DEFAULT 0,
        revoked_at INTEGER NOT NULL DEFAULT 0,
        last_used_at INTEGER NOT NULL DEFAULT 0
      );
      INSERT INTO api_tokens_v2 (id, prefix, token_hash, name, role, allowed_devices, allowed_providers, created_at, created_by, expires_at, revoked_at, last_used_at)
      SELECT id, prefix, token_hash, name, role, allowed_devices, allowed_providers, created_at, created_by, expires_at, revoked_at, last_used_at FROM api_tokens;
      DROP TABLE api_tokens;
      ALTER TABLE api_tokens_v2 RENAME TO api_tokens;
      COMMIT;
    `);
  }
}

export const sha256Hex = (s) => crypto.createHash("sha256").update(String(s), "utf8").digest("hex");

function hexEqual(a, b) {
  const ba = Buffer.from(String(a), "hex");
  const bb = Buffer.from(String(b), "hex");
  return ba.length === 32 && bb.length === 32 && crypto.timingSafeEqual(ba, bb);
}

function parseList(txt) {
  try {
    const v = JSON.parse(txt || "[]");
    return Array.isArray(v) ? v.map(String) : [];
  } catch {
    return [];
  }
}

function tokenStatus(row, now = Date.now()) {
  if (row.revoked_at) return "revoked";
  if (row.expires_at && row.expires_at <= now) return "expired";
  return "active";
}

/** Public view of a token row: never the hash, never the plaintext. */
export function publicToken(row, now = Date.now()) {
  return {
    id: row.id,
    prefix: row.prefix,
    name: row.name,
    role: row.role,
    allowed_devices: parseList(row.allowed_devices),
    allowed_providers: parseList(row.allowed_providers),
    created_at: Number(row.created_at),
    created_by: row.created_by,
    expires_at: Number(row.expires_at),
    revoked_at: Number(row.revoked_at),
    last_used_at: Number(row.last_used_at),
    status: tokenStatus(row, now),
  };
}

function badRequest(message) {
  return Object.assign(new Error(message), { statusCode: 400 });
}

/** Validate a POST /api/v1/tokens body; throws 400 with a machine-readable code. */
export function validateTokenRequest(body = {}, now = Date.now()) {
  const role = String(body.role ?? "");
  if (!ROLES.includes(role)) throw badRequest("invalid_role");
  const name = String(body.name ?? "").trim();
  if (name.length > 64 || /[\u0000-\u001f\u007f]/.test(name)) throw badRequest("invalid_name");
  let expiresAt = 0;
  if (body.expires_at !== undefined && body.expires_at !== null) {
    expiresAt = Number(body.expires_at);
    if (!Number.isInteger(expiresAt) || expiresAt <= now || expiresAt > now + 3650 * DAY_MS) throw badRequest("invalid_expires_at");
  } else {
    const days = body.expires_in_days === undefined ? 90 : Number(body.expires_in_days);
    if (!Number.isFinite(days) || days < 0 || days > 3650) throw badRequest("invalid_expires_in_days");
    expiresAt = days === 0 ? 0 : now + Math.round(days * DAY_MS);
  }
  const list = (v, field) => {
    if (v === undefined || v === null) return [];
    if (!Array.isArray(v) || v.length > 64) throw badRequest(`invalid_${field}`);
    return v;
  };
  const devices = [...new Set(list(body.allowed_devices, "allowed_devices").map((d) => String(d).trim()))];
  if (devices.some((d) => !DEVICE_RE.test(d))) throw badRequest("invalid_allowed_devices");
  const providers = [...new Set(list(body.allowed_providers, "allowed_providers").map((p) => normalizeProvider(p)))];
  if (providers.some((p) => !p || !/^[a-z0-9_-]{1,32}$/.test(p))) throw badRequest("invalid_allowed_providers");
  if ((role === "admin" || role === "workspace") && (devices.length || providers.length)) throw badRequest(`scopes_not_supported_for_${role}`);
  return { role, name, expiresAt, devices, providers };
}

const PERMS = {
  read: ["read"],
  ingest: ["ingest"],
  workspace: ["read", "workspace"],
  admin: ["read", "ingest", "workspace", "admin"],
};
export const can = (principal, perm) => Boolean(principal?.role && PERMS[principal.role]?.includes(perm));

/**
 * Token store with an in-memory index (the hub process is the only writer, so the index is
 * authoritative). Lookups are O(1) by public id + constant-time hash comparison.
 */
export function createTokenStore(db) {
  migrateAuthSchema(db);
  const byId = new Map();
  for (const r of db.prepare("SELECT * FROM api_tokens").all()) byId.set(r.id, { ...r });
  const insert = db.prepare(
    "INSERT INTO api_tokens (id, prefix, token_hash, name, role, allowed_devices, allowed_providers, created_at, created_by, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  );
  const revokeStmt = db.prepare("UPDATE api_tokens SET revoked_at = ? WHERE id = ? AND revoked_at = 0");
  const touchStmt = db.prepare("UPDATE api_tokens SET last_used_at = ? WHERE id = ?");

  function create(spec, createdBy, now = Date.now()) {
    const active = [...byId.values()].filter((r) => tokenStatus(r, now) === "active").length;
    if (active >= MAX_ACTIVE_TOKENS) throw Object.assign(new Error("too_many_tokens"), { statusCode: 409 });
    let id;
    do id = crypto.randomBytes(4).toString("hex");
    while (byId.has(id));
    const token = `cuh_${id}_${crypto.randomBytes(32).toString("base64url")}`;
    const row = {
      id,
      prefix: `cuh_${id}`,
      token_hash: sha256Hex(token),
      name: spec.name,
      role: spec.role,
      allowed_devices: JSON.stringify(spec.devices),
      allowed_providers: JSON.stringify(spec.providers),
      created_at: now,
      created_by: createdBy,
      expires_at: spec.expiresAt,
      revoked_at: 0,
      last_used_at: 0,
    };
    insert.run(row.id, row.prefix, row.token_hash, row.name, row.role, row.allowed_devices, row.allowed_providers, row.created_at, row.created_by, row.expires_at);
    byId.set(id, row);
    return { token, record: publicToken(row, now) };
  }

  /** -> { ok, row } | { ok:false, reason: invalid|revoked|expired, row? } */
  function verify(token, now = Date.now()) {
    const m = TOKEN_RE.exec(String(token || ""));
    if (!m) return { ok: false, reason: "invalid" };
    const row = byId.get(m[1]);
    // Hash even on a miss so unknown ids and wrong secrets cost the same.
    const h = sha256Hex(token);
    if (!row || !hexEqual(h, row.token_hash)) return { ok: false, reason: "invalid" };
    const st = tokenStatus(row, now);
    if (st !== "active") return { ok: false, reason: st, row };
    if (now - row.last_used_at > 60000) {
      row.last_used_at = now;
      touchStmt.run(now, row.id);
    }
    return { ok: true, row };
  }

  function byIdActive(id, now = Date.now()) {
    const row = byId.get(String(id));
    return row && tokenStatus(row, now) === "active" ? row : null;
  }

  function revoke(id, now = Date.now()) {
    const row = byId.get(String(id));
    if (!row) return null;
    const changed = !row.revoked_at;
    if (changed) {
      revokeStmt.run(now, row.id);
      row.revoked_at = now;
    }
    return { record: publicToken(row, now), changed };
  }

  function list(now = Date.now()) {
    return [...byId.values()].sort((a, b) => b.created_at - a.created_at || a.id.localeCompare(b.id)).map((r) => publicToken(r, now));
  }

  return { create, verify, revoke, list, byIdActive, get size() {
    return byId.size;
  } };
}

/** Principal for a verified DB token. */
export function principalFromToken(row, via = "token") {
  const devices = parseList(row.allowed_devices);
  const providers = parseList(row.allowed_providers);
  return {
    kind: via,
    role: row.role,
    actor: `${via}:${row.prefix}`,
    tokenId: row.id,
    scopes: { devices: devices.length ? new Set(devices) : null, providers: providers.length ? new Set(providers) : null },
  };
}

// ------------------------------------------------------------------------------------- audit

function canonical(r) {
  return JSON.stringify([r.ts, r.actor, r.role, r.action, r.target, r.ip, r.status, r.details, r.key_id]);
}

/**
 * Append-only audit log. `secrets` are literal strings that must never be persisted (legacy
 * tokens, session secret): any occurrence is replaced before hashing and writing.
 */
export function createAuditLog(db, { key, secrets = [], maxDetailsBytes = 2048 } = {}) {
  migrateAuthSchema(db);
  const hmacKey = crypto.createHash("sha256").update(`usagehub-audit-v1:${key}`).digest();
  const keyId = crypto.createHash("sha256").update(hmacKey).digest("hex").slice(0, 12);
  const literalSecrets = secrets.map((s) => String(s || "")).filter((s) => s.length >= 8);
  const insert = db.prepare(
    "INSERT INTO audit_events (ts, actor, role, action, target, ip, status, details, key_id, prev_hash, hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  );
  const last = db.prepare("SELECT hash FROM audit_events ORDER BY id DESC LIMIT 1").get();
  let head = last ? last.hash : GENESIS;
  let written = 0;
  let failed = 0;

  const mac = (prev, row) => crypto.createHmac("sha256", hmacKey).update(`${prev}\n${canonical(row)}`).digest("hex");

  function scrub(s, max) {
    let out = redactSecrets(String(s ?? ""), max);
    for (const sec of literalSecrets) if (out.includes(sec)) out = out.split(sec).join("[REDACTED]");
    // Any full API token (cuh_<id>_<secret>) collapses to its public prefix.
    return out.replace(/\b(cuh_[a-f0-9]{8})_[A-Za-z0-9_-]{20,}/g, "$1_[REDACTED]");
  }

  function record({ actor = "anonymous", role = "", action, target = "", ip = "", status = 0, details = {} }) {
    try {
      const row = {
        ts: Date.now(),
        actor: scrub(actor, 80),
        role: scrub(role, 16),
        action: scrub(action, 64),
        target: scrub(target, 160),
        ip: scrub(ip, 64),
        status: Number(status) || 0,
        details: scrub(JSON.stringify(details ?? {}), maxDetailsBytes),
        key_id: keyId,
      };
      const hash = mac(head, row);
      const res = insert.run(row.ts, row.actor, row.role, row.action, row.target, row.ip, row.status, row.details, row.key_id, head, hash);
      head = hash;
      written += 1;
      return Number(res.lastInsertRowid);
    } catch {
      // Auditing must never take a request down (e.g. SQLITE_BUSY); it is counted instead.
      failed += 1;
      return 0;
    }
  }

  function parseDetails(txt) {
    try {
      return JSON.parse(txt);
    } catch {
      return { raw: txt };
    }
  }

  /** Newest first, keyset-paginated by id. `action` supports a trailing `*` prefix match. */
  function query({ action = "", actor = "", since = 0, until = 0, before = 0, limit = 100 } = {}) {
    const where = [];
    const params = [];
    if (action) {
      if (action.endsWith("*")) {
        where.push("substr(action, 1, ?) = ?");
        const p = action.slice(0, -1);
        params.push(p.length, p);
      } else {
        where.push("action = ?");
        params.push(action);
      }
    }
    if (actor) {
      where.push("actor = ?");
      params.push(actor);
    }
    if (since) {
      where.push("ts >= ?");
      params.push(since);
    }
    if (until) {
      where.push("ts <= ?");
      params.push(until);
    }
    if (before) {
      where.push("id < ?");
      params.push(before);
    }
    const n = Math.min(1000, Math.max(1, Number(limit) || 100));
    const rows = db
      .prepare(`SELECT * FROM audit_events ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY id DESC LIMIT ?`)
      .all(...params, n + 1);
    const more = rows.length > n;
    const page = rows.slice(0, n).map((r) => ({
      id: Number(r.id),
      ts: Number(r.ts),
      actor: r.actor,
      role: r.role,
      action: r.action,
      target: r.target,
      ip: r.ip,
      status: Number(r.status),
      details: parseDetails(r.details),
      hash: r.hash,
    }));
    return { events: page, next_before: more ? page[page.length - 1].id : null };
  }

  /** Recompute the whole chain. Rows signed under another key are counted, not judged. */
  function verify() {
    let prev = GENESIS;
    let checked = 0;
    let foreign = 0;
    let firstInvalid = null;
    for (const r of db.prepare("SELECT * FROM audit_events ORDER BY id").iterate()) {
      checked += 1;
      const row = { ts: Number(r.ts), actor: r.actor, role: r.role, action: r.action, target: r.target, ip: r.ip, status: Number(r.status), details: r.details, key_id: r.key_id };
      if (r.prev_hash !== prev) {
        firstInvalid ??= Number(r.id);
      } else if (r.key_id !== keyId) {
        foreign += 1;
      } else if (r.hash !== mac(prev, row)) {
        firstInvalid ??= Number(r.id);
      }
      prev = r.hash;
    }
    return { valid: firstInvalid === null, checked, foreign_key_rows: foreign, first_invalid_id: firstInvalid, head: prev };
  }

  return { record, query, verify, stats: () => ({ written, failed, head }) };
}

/**
 * Collapses floods into single audit rows: the first `limit` events per key and window are
 * passed through, then one summary row when the window closes (or when `threshold` is crossed
 * for burst detection). Bounded memory.
 */
export function createBurstTracker({ windowMs = 60000, threshold = 5, maxKeys = 10000 } = {}) {
  const map = new Map();
  /** Returns the count if this hit crosses the threshold (exactly once per window), else 0. */
  function hit(key, now = Date.now()) {
    let e = map.get(key);
    if (!e || now - e.start >= windowMs) {
      if (!e && map.size >= maxKeys) {
        for (const [k, v] of map) if (now - v.start >= windowMs) map.delete(k);
        if (map.size >= maxKeys) map.delete(map.keys().next().value);
      }
      e = { start: now, count: 0, fired: false };
      map.set(key, e);
    }
    e.count += 1;
    if (!e.fired && e.count >= threshold) {
      e.fired = true;
      return e.count;
    }
    return 0;
  }
  return { hit, get size() {
    return map.size;
  } };
}
