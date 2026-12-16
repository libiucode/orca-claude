/**
 * Daily pre-aggregation of usage_events.
 *
 *  - `usage_daily_rollups` holds one row per (day, provider, client, account, device, project, model).
 *    device_name and source_type are part of the key as well: the dashboard shows MAX(device_name), and a
 *    MAX cannot be maintained by deltas. They are functionally dependent in practice, so they add no rows.
 *  - SQLite triggers on usage_events maintain it inside the writer's own transaction. Every writer is
 *    covered: ingestBatch, migrations, manual SQL, and older hub versions sharing the file.
 *  - Money is summed as integer nano-dollars (`cost_nanos`); stored costs are multiples of 1e-8, so add and
 *    subtract are exact and can never drift. `cost_usd` is a generated column on top of it.
 *  - `is_archived = 1` rows are frozen history whose raw events were moved out by src/db-maintenance.mjs.
 *    `is_archived = 0` rows always equal a GROUP BY over usage_events; verify/rebuild rely on that.
 *  - `usage_rollup_days` carries a random version per day, so RollupCube knows which days to reload.
 */
const ROLLUP_VERSION = 1;

// [rollup column, usage_events column]
const KEYS = [
  ["day_cst", "day_cst"],
  ["provider", "provider"],
  ["client", "client"],
  ["account_id", "account_id"],
  ["device_id", "device_id"],
  ["project_name", "project"],
  ["model", "canonical_model"],
  ["device_name", "device_name"],
  ["source_type", "source_type"],
];
// [rollup column, expression over an event row]
const METRICS = [
  ["reqs", () => "1"],
  ["input_tokens", (r) => `${r}.input_tokens`],
  ["output_tokens", (r) => `${r}.output_tokens`],
  ["cache_read_tokens", (r) => `${r}.cache_read_tokens`],
  ["cache_write_5m_tokens", (r) => `${r}.cache_create_5m_tokens`],
  ["cache_write_1h_tokens", (r) => `${r}.cache_create_1h_tokens`],
  ["reasoning_tokens", (r) => `${r}.thinking_tokens`],
  ["total_tokens", (r) => `${r}.total_tokens`],
  ["cost_nanos", (r) => `CAST(ROUND(${r}.cost_usd * 1e9) AS INTEGER)`],
];
const KEY_COLS = KEYS.map(([c]) => c).join(", ");
const METRIC_COLS = METRICS.map(([c]) => c).join(", ");
const EVENT_KEY_COLS = KEYS.map(([, c]) => c).join(", ");
const TRIGGERS = ["trg_ue_archived_guard", "trg_ue_rollup_insert", "trg_ue_rollup_update", "trg_ue_rollup_delete"];
const NEW_VERSION = "abs(random() % 9007199254740991)"; // fits a JS safe integer

const SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS usage_daily_rollups (
    ${KEYS.map(([c]) => `${c} TEXT NOT NULL`).join(",\n    ")},
    is_archived INTEGER NOT NULL DEFAULT 0,
    ${METRICS.map(([c]) => `${c} INTEGER NOT NULL DEFAULT 0`).join(",\n    ")},
    min_ts INTEGER NOT NULL,
    max_ts INTEGER NOT NULL,
    cost_usd REAL GENERATED ALWAYS AS (cost_nanos / 1e9) VIRTUAL,
    PRIMARY KEY (${KEY_COLS}, is_archived)
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS usage_rollup_days (day_cst TEXT PRIMARY KEY, version INTEGER NOT NULL) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS usage_rollup_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID;
  -- Keys of archived events: a client re-sending old history must not be counted twice.
  CREATE TABLE IF NOT EXISTS usage_archived_events (event_key TEXT PRIMARY KEY) WITHOUT ROWID;
`;

const sameKey = (row) => KEYS.map(([c, e]) => `${c} = ${row}.${e}`).join(" AND ");
const MERGE_SQL = `
  ON CONFLICT DO UPDATE SET
    ${METRICS.map(([c]) => `${c} = ${c} + excluded.${c}`).join(", ")},
    min_ts = MIN(min_ts, excluded.min_ts), max_ts = MAX(max_ts, excluded.max_ts)`;
const bumpDay = (row) => `
    INSERT INTO usage_rollup_days (day_cst, version) VALUES (${row}.day_cst, ${NEW_VERSION})
      ON CONFLICT DO UPDATE SET version = excluded.version;`;
const addRow = (row) => `
    INSERT INTO usage_daily_rollups (${KEY_COLS}, is_archived, ${METRIC_COLS}, min_ts, max_ts)
      VALUES (${KEYS.map(([, e]) => `${row}.${e}`).join(", ")}, 0, ${METRICS.map(([, f]) => f(row)).join(", ")}, ${row}.ts, ${row}.ts)
      ${MERGE_SQL};`;
const groupTs = (dir) =>
  `(SELECT e.ts FROM usage_events e WHERE ${KEYS.map(([, c]) => `e.${c} = OLD.${c}`).join(" AND ")} ORDER BY e.ts ${dir} LIMIT 1)`;
// Subtract OLD. MIN/MAX are not invertible, so they are re-read from the group when OLD carried an extreme.
const removeOld = (tsChanged) => `
    UPDATE usage_daily_rollups SET ${METRICS.map(([c, f]) => `${c} = ${c} - ${f("OLD")}`).join(", ")}
      WHERE ${sameKey("OLD")} AND is_archived = 0;
    DELETE FROM usage_daily_rollups WHERE ${sameKey("OLD")} AND is_archived = 0 AND reqs = 0;
    UPDATE usage_daily_rollups SET min_ts = ${groupTs("ASC")}, max_ts = ${groupTs("DESC")}
      WHERE ${sameKey("OLD")} AND is_archived = 0 AND OLD.ts IN (min_ts, max_ts) AND ${tsChanged};`;
const movedSql = KEYS.map(([, c]) => `NEW.${c} IS NOT OLD.${c}`).join(" OR ");

const TRIGGER_SQL = `
  CREATE TRIGGER trg_ue_archived_guard BEFORE INSERT ON usage_events
  WHEN EXISTS (SELECT 1 FROM usage_archived_events WHERE event_key = NEW.event_key)
  BEGIN SELECT RAISE(IGNORE); END;

  CREATE TRIGGER trg_ue_rollup_insert AFTER INSERT ON usage_events
  BEGIN ${addRow("NEW")} ${bumpDay("NEW")} END;

  CREATE TRIGGER trg_ue_rollup_update AFTER UPDATE OF ts, ${EVENT_KEY_COLS}, input_tokens, output_tokens, cache_read_tokens,
    cache_create_5m_tokens, cache_create_1h_tokens, thinking_tokens, total_tokens, cost_usd ON usage_events
  BEGIN ${removeOld(`(NEW.ts != OLD.ts OR ${movedSql})`)} ${addRow("NEW")} ${bumpDay("OLD")} ${bumpDay("NEW")} END;

  -- Archiving moves whole days into frozen rows itself; its flag is only ever visible inside that transaction.
  CREATE TRIGGER trg_ue_rollup_delete AFTER DELETE ON usage_events
  WHEN NOT EXISTS (SELECT 1 FROM usage_rollup_meta WHERE key = 'archiving')
  BEGIN ${removeOld("1")} ${bumpDay("OLD")} END;
`;

const GROUPED_EVENTS_SQL = (where = "") => `
  SELECT ${EVENT_KEY_COLS}, 0 AS is_archived, ${METRICS.map(([c, f]) => `SUM(${f("e")}) AS ${c}`).join(", ")},
    MIN(e.ts) AS min_ts, MAX(e.ts) AS max_ts
  FROM usage_events e ${where} GROUP BY ${EVENT_KEY_COLS}`;
const DAY_OF_TS = "strftime('%Y-%m-%d', ts / 1000 + 28800, 'unixepoch')";

/** Recompute every live row from usage_events. Frozen rows are kept: their raw events no longer exist here. */
function recomputeLiveRows(db) {
  // Older versions could advance ts past midnight without moving day_cst; ranges are day based, so realign first.
  const repairedDays = Number(
    db.prepare(`UPDATE usage_events SET day_cst = ${DAY_OF_TS}, month_cst = substr(${DAY_OF_TS}, 1, 7) WHERE day_cst != ${DAY_OF_TS}`).run().changes,
  );
  db.exec(`
    -- Only possible if the guard trigger was missing for a while: these events are already in the frozen rows.
    DELETE FROM usage_events WHERE event_key IN (SELECT event_key FROM usage_archived_events);
    DELETE FROM usage_daily_rollups WHERE is_archived = 0;
    INSERT INTO usage_daily_rollups (${KEY_COLS}, is_archived, ${METRIC_COLS}, min_ts, max_ts) ${GROUPED_EVENTS_SQL()};
    INSERT OR IGNORE INTO usage_rollup_days SELECT DISTINCT day_cst, 0 FROM usage_daily_rollups;
    UPDATE usage_rollup_days SET version = ${NEW_VERSION};
  `);
  return repairedDays;
}

const countTriggers = (db) =>
  Number(db.prepare(`SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'trigger' AND name IN (${TRIGGERS.map(() => "?").join(",")})`).get(...TRIGGERS).n);

function installTriggers(db) {
  db.exec(TRIGGERS.map((t) => `DROP TRIGGER IF EXISTS ${t};`).join("\n"));
  db.exec(TRIGGER_SQL);
}

/** Create + backfill once (or again if triggers are missing/outdated). Must run inside a write transaction. */
export function migrateRollups(db) {
  db.exec(SCHEMA_SQL);
  const version = db.prepare("SELECT value FROM usage_rollup_meta WHERE key = 'version'").get()?.value;
  if (version === String(ROLLUP_VERSION) && countTriggers(db) === TRIGGERS.length) return;
  rebuildLocked(db);
}

/** Rebuild inside an already open write transaction. */
export function rebuildLocked(db) {
  db.exec(TRIGGERS.map((t) => `DROP TRIGGER IF EXISTS ${t};`).join("\n"));
  const repairedDays = recomputeLiveRows(db);
  installTriggers(db);
  db.prepare("INSERT OR REPLACE INTO usage_rollup_meta (key, value) VALUES ('version', ?)").run(String(ROLLUP_VERSION));
  return { repairedDays, rows: Number(db.prepare("SELECT COUNT(*) AS n FROM usage_daily_rollups").get().n) };
}

/** Compare live rollup rows with a fresh GROUP BY over usage_events, both directions, on every column. */
export function verifyRollups(db, { sampleSize = 10 } = {}) {
  const cols = `${KEY_COLS}, ${METRIC_COLS}, min_ts, max_ts`;
  const live = `SELECT ${cols} FROM usage_daily_rollups WHERE is_archived = 0`;
  const raw = `SELECT ${EVENT_KEY_COLS}, ${METRIC_COLS}, min_ts, max_ts FROM (${GROUPED_EVENTS_SQL()})`;
  const diff = (a, b) => db.prepare(`SELECT * FROM (${a} EXCEPT ${b})`).all();
  const missing = diff(raw, live); // what the rollup should contain
  const unexpected = diff(live, raw); // what it contains instead
  const one = (sql) => Number(db.prepare(sql).get().n);
  const dayDrift = one(`SELECT COUNT(*) AS n FROM usage_events WHERE day_cst != ${DAY_OF_TS}`);
  const doubleCounted = one("SELECT COUNT(*) AS n FROM usage_archived_events a JOIN usage_events e USING (event_key)");
  const archivedReqs = one("SELECT COALESCE(SUM(reqs), 0) AS n FROM usage_daily_rollups WHERE is_archived = 1");
  const archivedKeys = one("SELECT COUNT(*) AS n FROM usage_archived_events");
  const triggersInstalled = countTriggers(db) === TRIGGERS.length;
  return {
    ok: !missing.length && !unexpected.length && !dayDrift && !doubleCounted && archivedReqs === archivedKeys && triggersInstalled,
    liveRows: one("SELECT COUNT(*) AS n FROM usage_daily_rollups WHERE is_archived = 0"),
    archivedRows: one("SELECT COUNT(*) AS n FROM usage_daily_rollups WHERE is_archived = 1"),
    archivedReqs, archivedKeys, dayDrift, doubleCounted, triggersInstalled,
    mismatches: missing.length + unexpected.length,
    missing: missing.slice(0, sampleSize).map((r) => ({ ...r })),
    unexpected: unexpected.slice(0, sampleSize).map((r) => ({ ...r })),
  };
}

/** Turn one day's live rows into frozen rows and drop its raw events. Must run inside a write transaction. */
export function freezeDayLocked(db, day) {
  db.prepare("INSERT INTO usage_rollup_meta (key, value) VALUES ('archiving', ?)").run(day);
  db.prepare("INSERT INTO usage_archived_events (event_key) SELECT event_key FROM usage_events WHERE day_cst = ?").run(day);
  db.prepare(`
    INSERT INTO usage_daily_rollups (${KEY_COLS}, is_archived, ${METRIC_COLS}, min_ts, max_ts)
    SELECT ${KEY_COLS}, 1, ${METRIC_COLS}, min_ts, max_ts FROM usage_daily_rollups WHERE day_cst = ? AND is_archived = 0
    ${MERGE_SQL}`).run(day);
  db.prepare("DELETE FROM usage_daily_rollups WHERE day_cst = ? AND is_archived = 0").run(day);
  const removed = Number(db.prepare("DELETE FROM usage_events WHERE day_cst = ?").run(day).changes);
  db.prepare(`UPDATE usage_rollup_days SET version = ${NEW_VERSION} WHERE day_cst = ?`).run(day);
  db.exec(`
    DELETE FROM usage_rollup_meta WHERE key = 'archiving';
    INSERT OR REPLACE INTO usage_rollup_meta (key, value) VALUES ('archive_generation', CAST(${NEW_VERSION} AS TEXT));
  `);
  return removed;
}

// ---------------------------------------------------------------------------------------------------------

/** Metric slots in the flat Float64Arrays below. */
export const M = {
  requests: 0, input: 1, output: 2, cacheRead: 3, cache5m: 4, cache1h: 5, thinking: 6, total: 7, nanos: 8, archived: 9,
};
const WIDTH = 10;
const DIM_KEYS = KEYS.slice(1); // everything but the day
const DIMS = ["provider", "client", "account", "device", "project", "model", "device_name", "source_type"]; // same order
const DAILY_DISTINCT = ["account", "device", "model"];

function grow(arr) {
  const bigger = new Int32Array(arr.length * 2);
  bigger.set(arr);
  return bigger;
}
const MAX_BITMAP = 1 << 24;

/** m[a .. a+WIDTH) += src[o .. o+WIDTH). Unrolled: this is the inner loop of every query. */
function addMetrics(m, a, src, o) {
  m[a] += src[o];
  m[a + 1] += src[o + 1];
  m[a + 2] += src[o + 2];
  m[a + 3] += src[o + 3];
  m[a + 4] += src[o + 4];
  m[a + 5] += src[o + 5];
  m[a + 6] += src[o + 6];
  m[a + 7] += src[o + 7];
  m[a + 8] += src[o + 8];
  m[a + 9] += src[o + 9];
}

/** Accumulators for `groups` groups plus the distinct value ids seen per group for some dimensions. */
class Groups {
  constructor(groups, distinctSizes) {
    this.m = new Float64Array(groups * WIDTH);
    this.lo = new Float64Array(groups).fill(Infinity);
    this.hi = new Float64Array(groups).fill(-Infinity);
    this.size = groups;
    // A dense bitmap normally; a Set of (group, value) pairs if the cross product is huge.
    this.distinct = distinctSizes.map((width) => ({ width, bits: groups * width <= MAX_BITMAP ? new Uint8Array(groups * width) : new Set() }));
  }

  add(g, src, i) {
    addMetrics(this.m, g * WIDTH, src.m, i * WIDTH);
    if (src.lo[i] < this.lo[g]) this.lo[g] = src.lo[i];
    if (src.hi[i] > this.hi[g]) this.hi[g] = src.hi[i];
  }

  see(d, g, value) {
    const { bits, width } = this.distinct[d];
    if (bits instanceof Uint8Array) bits[g * width + value] = 1;
    else bits.add(g * width + value);
  }

  /** Calls fn(group, value) for every distinct pair of dimension slot d. */
  eachSeen(d, fn) {
    const { bits, width } = this.distinct[d];
    if (bits instanceof Uint8Array) {
      for (let k = 0; k < bits.length; k++) if (bits[k]) fn(Math.floor(k / width), k % width);
    } else {
      for (const k of bits) fn(Math.floor(k / width), k % width);
    }
  }
}

/**
 * In-memory columnar copy of usage_daily_rollups, loaded lazily one day at a time. Each query first checks the
 * per-day versions, so writes from any connection invalidate exactly the days they touched.
 *
 * Distinct dimension tuples are interned as "combos"; a day is a list of (combo, metrics). Aggregating a range
 * collapses its days to one row per combo (memoised), so the ~10 groupings of a dashboard share a single pass.
 */
export class RollupCube {
  constructor(db) {
    this.db = db;
    this.dict = Object.fromEntries(DIMS.map((d) => [d, { ids: new Map(), values: [] }]));
    this.comboIds = new Map();
    this.comboDims = Object.fromEntries(DIMS.map((d) => [d, new Int32Array(1024)])); // combo -> value id
    this.blocks = new Map(); // day -> { version, n, combo, m, lo, hi }
    this.days = []; // sorted [{ day, version }]
    this.token = null;
    this.generation = 0;
    this.memo = new Map();
    const cols = `${KEY_COLS}, is_archived, ${METRIC_COLS}, min_ts, max_ts`;
    this.stmts = {
      dataVersion: db.prepare("PRAGMA data_version"),
      changes: db.prepare("SELECT total_changes() AS n"),
      days: db.prepare("SELECT day_cst AS day, version FROM usage_rollup_days ORDER BY day_cst"),
      day: db.prepare(`SELECT ${cols} FROM usage_daily_rollups WHERE day_cst = ?`),
      tail: db.prepare(GROUPED_EVENTS_SQL("WHERE e.ts >= ? AND e.ts <= ?")),
    };
    // Positional rows: [...KEYS, is_archived, ...METRICS, min_ts, max_ts]. Arrays load faster where available.
    this.rowsOf = (stmt, ...params) => {
      if (stmt.setReturnArrays) {
        stmt.setReturnArrays(true);
        return stmt.all(...params);
      }
      return stmt.all(...params).map((row) => Object.values(row));
    };
  }

  #sync(ownSnapshot) {
    // Cheap "nothing changed" check: data_version covers other connections, total_changes this one.
    // Useless inside the caller's own write transaction: a ROLLBACK would not move either counter.
    const token = ownSnapshot ? `${this.stmts.dataVersion.get().data_version}:${this.stmts.changes.get().n}` : null;
    if (token !== null && token === this.token) return;
    const days = this.stmts.days.all();
    const changed = days.length !== this.days.length || days.some((d, i) => d.day !== this.days[i].day || d.version !== this.days[i].version);
    if (changed) {
      this.days = days;
      this.generation += 1;
      this.memo.clear();
    }
    this.token = token;
  }

  #intern(row) {
    let key = row[1];
    for (let i = 1; i < DIMS.length; i++) key += `\u0000${row[i + 1]}`;
    let id = this.comboIds.get(key);
    if (id !== undefined) return id;
    id = this.comboIds.size;
    this.comboIds.set(key, id);
    if (id === this.comboDims.model.length) {
      for (const d of DIMS) this.comboDims[d] = grow(this.comboDims[d]);
    }
    DIMS.forEach((d, i) => {
      const { ids, values } = this.dict[d];
      let v = ids.get(row[i + 1]);
      if (v === undefined) {
        v = values.push(row[i + 1]) - 1;
        ids.set(row[i + 1], v);
      }
      this.comboDims[d][id] = v;
    });
    return id;
  }

  #pack(rows, version) {
    const n = rows.length;
    const b = { version, n, combo: new Int32Array(n), m: new Float64Array(n * WIDTH), lo: new Float64Array(n), hi: new Float64Array(n) };
    const firstMetric = KEYS.length + 1;
    const ts = firstMetric + METRICS.length;
    for (let i = 0; i < n; i++) {
      const row = rows[i];
      b.combo[i] = this.#intern(row);
      const o = i * WIDTH;
      for (let k = 0; k < METRICS.length; k++) b.m[o + k] = row[firstMetric + k];
      b.m[o + M.archived] = row[KEYS.length] ? row[firstMetric] : 0;
      b.lo[i] = row[ts];
      b.hi[i] = row[ts + 1];
    }
    return b;
  }

  #block({ day, version }) {
    let b = this.blocks.get(day);
    if (!b || b.version !== version) {
      b = this.#pack(this.rowsOf(this.stmts.day, day), version);
      this.blocks.set(day, b);
    }
    return b;
  }

  /**
   * Everything in [fromDay, toDay] plus, if `tail` is given, the raw events with tail.from <= ts <= tail.to
   * (used for the one partially covered day at the open end of relative ranges).
   */
  view(range) {
    // Versions and day rows must come from one snapshot, or a concurrent commit could be half visible.
    let ownSnapshot = true;
    try {
      this.db.exec("BEGIN");
    } catch {
      ownSnapshot = false; // the caller already has a transaction open, which is a snapshot too
    }
    try {
      return this.#view(range, ownSnapshot);
    } finally {
      if (ownSnapshot) this.db.exec("COMMIT");
    }
  }

  #view({ fromDay = "", toDay = "9999-12-31", head = null, tail = null }, ownSnapshot) {
    this.#sync(ownSnapshot);
    const headDays = head && this.days.some((d) => d.day === head.day);
    const tailDays = tail && this.days.some((d) => d.day === tail.day);
    const key = `${fromDay}|${toDay}`;
    if (!headDays && !tailDays && this.memo.has(key)) return this.memo.get(key);
    const days = this.days.filter((d) => d.day >= fromDay && d.day <= toDay);
    const parts = [];
    if (headDays) parts.push({ day: head.day, ...this.#pack(this.rowsOf(this.stmts.tail, head.from, head.to), 0) });
    for (const d of days) parts.push({ day: d.day, ...this.#block(d) });
    if (tailDays) parts.push({ day: tail.day, ...this.#pack(this.rowsOf(this.stmts.tail, tail.from, tail.to), 0) });
    const view = { parts, total: this.#collapse(parts), daily: new Map() };
    if (!headDays && !tailDays) {
      if (this.memo.size >= 8) this.memo.delete(this.memo.keys().next().value);
      this.memo.set(key, view);
    }
    return view;
  }

  #collapse(parts) {
    const slot = new Int32Array(this.comboIds.size).fill(-1);
    const combo = [];
    const cap = Math.min(this.comboIds.size, parts.reduce((a, p) => a + p.n, 0));
    const m = new Float64Array(cap * WIDTH);
    const lo = new Float64Array(cap).fill(Infinity);
    const hi = new Float64Array(cap).fill(-Infinity);
    for (const p of parts) {
      for (let i = 0; i < p.n; i++) {
        const c = p.combo[i];
        let s = slot[c];
        if (s < 0) {
          s = slot[c] = combo.length;
          combo.push(c);
        }
        addMetrics(m, s * WIDTH, p.m, i * WIDTH);
        if (p.lo[i] < lo[s]) lo[s] = p.lo[i];
        if (p.hi[i] > hi[s]) hi[s] = p.hi[i];
      }
    }
    return { n: combo.length, combo: Int32Array.from(combo), m, lo, hi };
  }

  /** Evaluate { dim: value } equality filters (and the synthetic switch) once per combo; null = matches nothing. */
  #mask(equals, excludeModel) {
    const tests = [];
    for (const [dim, value] of Object.entries(equals)) {
      const id = this.dict[dim].ids.get(value);
      if (id === undefined) return null;
      tests.push([this.comboDims[dim], id]);
    }
    const mask = new Uint8Array(this.comboIds.size).fill(1);
    const skip = excludeModel ? this.dict.model.ids.get(excludeModel) : undefined;
    if (skip !== undefined) {
      const col = this.comboDims.model;
      for (let c = 0; c < mask.length; c++) if (col[c] === skip) mask[c] = 0;
    }
    for (const [col, id] of tests) for (let c = 0; c < mask.length; c++) if (col[c] !== id) mask[c] = 0;
    return mask;
  }

  /**
   * One row per (day, provider) under a filter, with distinct accounts/devices/models. Days, timeseries and
   * timeseries-by-provider of one dashboard are all folds of this, so the day blocks are walked only once.
   */
  #daily(view, filterKey, mask) {
    let out = view.daily.get(filterKey);
    if (out) return out;
    const providers = this.dict.provider.values.length;
    const cols = DAILY_DISTINCT.map((d) => this.comboDims[d]);
    const provider = this.comboDims.provider;
    out = new Groups(view.parts.length * providers, DAILY_DISTINCT.map((d) => this.dict[d].values.length));
    view.parts.forEach((p, pi) => {
      for (let i = 0; i < p.n; i++) {
        const c = p.combo[i];
        if (!mask[c]) continue;
        const g = pi * providers + provider[c];
        out.add(g, p, i);
        for (let d = 0; d < cols.length; d++) out.see(d, g, cols[d][c]);
      }
    });
    out.providers = providers;
    if (view.daily.size >= 8) view.daily.delete(view.daily.keys().next().value);
    view.daily.set(filterKey, out);
    return out;
  }

  /**
   * Group a view. `by` is a dimension name, "day", or null (one group). `distinct` lists dimensions whose
   * distinct values are collected per group. For "day", `bucketOf` maps a day to its bucket label, `split` adds a
   * provider sub-group, and distinct is limited to provider + DAILY_DISTINCT.
   * Returns [{ key, split, m: Float64Array(WIDTH), lo, hi, distinct: { dim: string[] } }], unordered.
   */
  group(view, { by = null, bucketOf = (day) => day, split = false, equals = {}, excludeModel = "", distinct = [] }) {
    const mask = this.#mask(equals, excludeModel);
    if (!mask) return [];
    const widths = distinct.map((d) => this.dict[d].values.length);
    const providerNames = this.dict.provider.values;
    let acc;
    let keyOf;
    if (by === "day") {
      const daily = this.#daily(view, JSON.stringify([equals, excludeModel]), mask);
      const labels = [];
      const ids = new Map();
      const partGroup = view.parts.map((p) => {
        const label = bucketOf(p.day);
        if (!ids.has(label)) ids.set(label, labels.push(label) - 1);
        return ids.get(label);
      });
      const splitSize = split ? daily.providers : 1;
      const target = (g) => partGroup[Math.floor(g / daily.providers)] * splitSize + (split ? g % daily.providers : 0);
      acc = new Groups(labels.length * splitSize, widths);
      for (let g = 0; g < daily.size; g++) if (daily.m[g * WIDTH]) acc.add(target(g), daily, g);
      distinct.forEach((dim, d) => {
        if (dim === "provider") {
          for (let g = 0; g < daily.size; g++) if (daily.m[g * WIDTH]) acc.see(d, target(g), g % daily.providers);
        } else {
          daily.eachSeen(DAILY_DISTINCT.indexOf(dim), (g, value) => acc.see(d, target(g), value));
        }
      });
      keyOf = (g) => ({ key: labels[Math.floor(g / splitSize)], split: split ? providerNames[g % splitSize] : "" });
    } else {
      const keyCol = by ? this.comboDims[by] : null;
      const cols = distinct.map((d) => this.comboDims[d]);
      const { total } = view;
      acc = new Groups(by ? this.dict[by].values.length : 1, widths);
      for (let i = 0; i < total.n; i++) {
        const c = total.combo[i];
        if (!mask[c]) continue;
        const g = keyCol ? keyCol[c] : 0;
        acc.add(g, total, i);
        for (let d = 0; d < cols.length; d++) acc.see(d, g, cols[d][c]);
      }
      keyOf = (g) => ({ key: by ? this.dict[by].values[g] : null, split: "" });
    }
    const out = [];
    const rowOf = new Map();
    for (let g = 0; g < acc.size; g++) {
      if (!acc.m[g * WIDTH]) continue;
      const row = { ...keyOf(g), m: acc.m.subarray(g * WIDTH, (g + 1) * WIDTH), lo: acc.lo[g], hi: acc.hi[g], distinct: {} };
      for (const d of distinct) row.distinct[d] = [];
      rowOf.set(g, row);
      out.push(row);
    }
    distinct.forEach((dim, d) => {
      const { values } = this.dict[dim];
      acc.eachSeen(d, (g, value) => rowOf.get(g).distinct[dim].push(values[value]));
    });
    return out;
  }
}
