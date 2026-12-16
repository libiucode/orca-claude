import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, describe, test } from "node:test";
import { capturePlans, generateEvents, percentile, runBench } from "../scripts/bench-db.mjs";
import { openUsageDb } from "../src/db.mjs";
import { formatDayCst, sanitizeIngestedEvent } from "../src/parser.mjs";
import { sanitizeQuotaRecord } from "../src/quotas.mjs";

const DB_MODULE = new URL("../src/db.mjs", import.meta.url).href;
const DAY_MS = 86400000;
const N = 20000;
const ALL = { range: "all" };
const TOKEN_FIELDS = ["input_tokens", "output_tokens", "cache_read_tokens", "thinking_tokens", "total_tokens"];

const root = fs.mkdtempSync(path.join(os.tmpdir(), "usage-hub-scale-"));
after(() => fs.rmSync(root, { recursive: true, force: true }));
let seq = 0;
const freshPath = () => path.join(root, `t${++seq}.db`);

function withStore(fn, dbPath = freshPath()) {
  const store = openUsageDb(dbPath);
  try {
    return fn(store, dbPath);
  } finally {
    store.close();
  }
}

const ingestAll = (store, events, batch = 2000) => {
  for (let i = 0; i < events.length; i += batch) store.ingestBatch(events.slice(i, i + batch));
};
const rowCount = (db) => Number(db.prepare("SELECT COUNT(*) AS n FROM usage_events").get().n);
const dump = (db) => db.prepare("SELECT * FROM usage_events ORDER BY event_key").all();
const sum = (rows, key) => rows.reduce((acc, r) => acc + Number(r[key]), 0);
const event = (over = {}) => ({
  ...sanitizeIngestedEvent({
    event_key: "a".repeat(40), ts: Date.parse("2026-12-10T12:00:00+08:00"), device_id: "dev", device_name: "Dev",
    source_type: "plugin", account_id: "alice@example.com", project: "proj", raw_model: "claude-opus-5-5",
    input_tokens: 100, output_tokens: 10,
  }),
  ...over,
});
const keyed = (i, over = {}) => event({ event_key: i.toString(16).padStart(40, "0"), ...over });

function quota(over = {}) {
  return sanitizeQuotaRecord({
    quota_key: "local:claude:alice", provider: "claude", source: "local", account_id: "alice@example.com",
    five_hour_pct: 10, updated_at_ms: Date.now() - 60000, ...over,
  });
}

/** Run an ES module snippet in its own process; resolves to { code, out }. */
function child(code) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, ["--no-warnings", "--input-type=module", "-e", code]);
    let out = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (out += d));
    p.on("close", (exit) => resolve({ code: exit, out: out.trim() }));
  });
}

// ---------- legacy schemas, oldest first ----------
const LEGACY_COLUMNS = `
  event_key TEXT PRIMARY KEY, ts INTEGER NOT NULL, day_cst TEXT NOT NULL, month_cst TEXT NOT NULL,
  device_id TEXT NOT NULL, device_name TEXT NOT NULL, source_type TEXT NOT NULL, account_id TEXT NOT NULL, project TEXT NOT NULL,
  session_id TEXT NOT NULL DEFAULT '', request_id TEXT NOT NULL DEFAULT '', message_id TEXT NOT NULL DEFAULT '',
  raw_model TEXT NOT NULL, canonical_model TEXT NOT NULL,
  input_tokens INTEGER NOT NULL DEFAULT 0, output_tokens INTEGER NOT NULL DEFAULT 0, cache_read_tokens INTEGER NOT NULL DEFAULT 0,
  cache_create_5m_tokens INTEGER NOT NULL DEFAULT 0, cache_create_1h_tokens INTEGER NOT NULL DEFAULT 0, thinking_tokens INTEGER NOT NULL DEFAULT 0,
  total_tokens INTEGER NOT NULL DEFAULT 0, cost_usd REAL NOT NULL DEFAULT 0, ingested_at INTEGER NOT NULL`;
const V1_COLUMNS = `${LEGACY_COLUMNS}, provider TEXT NOT NULL DEFAULT 'claude'`;
const FLEET_QUOTAS = `CREATE TABLE fleet_quotas (instance TEXT PRIMARY KEY, env_name TEXT NOT NULL, account_id TEXT NOT NULL,
  five_hour_pct REAL, five_hour_resets_at INTEGER DEFAULT 0, five_hour_status TEXT DEFAULT '',
  seven_day_pct REAL, seven_day_resets_at INTEGER DEFAULT 0, seven_day_status TEXT DEFAULT '', updated_at INTEGER NOT NULL);`;

function makeLegacy(events, columns = LEGACY_COLUMNS, extraSql = "") {
  const dbPath = freshPath();
  const raw = new DatabaseSync(dbPath);
  raw.exec(`CREATE TABLE usage_events (${columns}); ${extraSql}`);
  const names = raw.prepare("PRAGMA table_info(usage_events)").all().map((c) => c.name);
  const ins = raw.prepare(`INSERT INTO usage_events (${names.join(",")}) VALUES (${names.map(() => "?").join(",")})`);
  raw.exec("BEGIN");
  for (const e of events) ins.run(...names.map((n) => (n === "ingested_at" ? 1 : e[n])));
  raw.exec("COMMIT");
  return { dbPath, raw };
}
const indexNames = (db) =>
  db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'usage_events' AND sql IS NOT NULL ORDER BY name").all().map((r) => r.name);

describe("migrations", () => {
  const events = generateEvents(3000, { seed: 7 });

  test("v0 (no provider/client) upgrades without losing a row or changing any original value", () => {
    const { dbPath, raw } = makeLegacy(events);
    const beforeRows = dump(raw);
    raw.close();
    withStore((s) => {
      const afterRows = dump(s.db);
      assert.equal(afterRows.length, 3000);
      beforeRows.forEach((b, i) => {
        for (const k of Object.keys(b)) assert.equal(afterRows[i][k], b[k], k);
      });
    }, dbPath);
  });

  test("v0 rows are classified by model instead of all becoming claude", () => {
    const { dbPath, raw } = makeLegacy(events);
    raw.close();
    withStore((s) => {
      const expected = Object.groupBy(events, (e) => e.provider);
      for (const p of s.getProvidersSummary(ALL)) assert.equal(p.requests, expected[p.provider].length, p.provider);
      assert.equal(s.getProvidersSummary(ALL).length, 3);
    }, dbPath);
  });

  test("v1 -> current keeps explicit providers and repairs only recognisable 'other' rows", () => {
    const rows = [
      keyed(1, { provider: "other", canonical_model: "gemini-3.5-flash" }),
      keyed(2, { provider: "other", canonical_model: "glm-5" }),
      keyed(3, { provider: "other", canonical_model: "mystery-model" }),
      keyed(4, { provider: "xai", canonical_model: "grok-4" }),
      keyed(5, { provider: "", canonical_model: "gpt-5.5" }),
    ];
    const { dbPath, raw } = makeLegacy(rows, V1_COLUMNS);
    raw.close();
    withStore((s) => assert.deepEqual(dump(s.db).map((r) => r.provider), ["gemini", "zhipu", "other", "xai", "openai"]), dbPath);
  });

  test("client backfill follows source_type first, then provider", () => {
    const cases = [["mac_codex", "claude", "codex"], ["agy_local", "gemini", "antigravity"], ["gemini_cli", "gemini", "gemini-cli"], ["us_fleet", "claude", "claude-code"], ["plugin", "openai", "codex"]];
    const { dbPath, raw } = makeLegacy(cases.map(([source_type, provider], i) => keyed(i, { source_type, provider })), V1_COLUMNS);
    raw.close();
    withStore((s) => assert.deepEqual(dump(s.db).map((r) => r.client), cases.map((c) => c[2])), dbPath);
  });

  test("a pre-multi-provider DB with nullable provider column gets NULLs backfilled", () => {
    const { dbPath, raw } = makeLegacy([keyed(1), keyed(2, { canonical_model: "gpt-5.5" })], `${LEGACY_COLUMNS}, provider TEXT`);
    raw.exec("UPDATE usage_events SET provider = NULL");
    raw.close();
    withStore((s) => assert.deepEqual(dump(s.db).map((r) => r.provider), ["claude", "openai"]), dbPath);
  });

  test("fleet_quotas rows seed account_quotas (v3) and legacy quotas stay readable", () => {
    const { dbPath, raw } = makeLegacy([], V1_COLUMNS, `${FLEET_QUOTAS} INSERT INTO fleet_quotas VALUES ('claude-1','us-1','a@example.com',42,0,'',NULL,NULL,'',5);`);
    raw.close();
    withStore((s) => {
      const [q] = s.listAccountQuotas();
      assert.equal(q.quota_key, "us_fleet:claude-1");
      assert.equal(q.five_hour_pct, 42);
      assert.equal(q.seven_day_pct, null);
      assert.equal(q.seven_day_resets_at, 0);
      assert.equal(s.getFleetQuotas().length, 1);
    }, dbPath);
  });

  test("reseeding on reopen never overwrites newer account_quotas numbers", () => {
    const { dbPath, raw } = makeLegacy([], V1_COLUMNS, `${FLEET_QUOTAS} INSERT INTO fleet_quotas VALUES ('claude-1','us-1','a@example.com',42,0,'',1,0,'',5);`);
    raw.close();
    withStore((s) => s.upsertAccountQuotas([quota({ quota_key: "us_fleet:claude-1", source: "us_fleet", five_hour_pct: 77 })]), dbPath);
    withStore((s) => assert.deepEqual(s.listAccountQuotas().map((q) => q.five_hour_pct), [77]), dbPath);
  });

  test("five consecutive reopens leave rows, schema and quotas byte-identical", () => {
    const { dbPath, raw } = makeLegacy(events.slice(0, 500), V1_COLUMNS);
    raw.close();
    const snap = (s) => JSON.stringify([dump(s.db), s.listAccountQuotas(), s.db.prepare("SELECT name, sql FROM sqlite_master ORDER BY name").all()]);
    const first = withStore(snap, dbPath);
    for (let i = 0; i < 5; i++) assert.equal(withStore(snap, dbPath), first);
  });

  test("reopening a current DB writes nothing to usage_events", () => {
    const dbPath = freshPath();
    withStore((s) => ingestAll(s, [...events.slice(0, 500), keyed(1, { provider: "other", canonical_model: "mystery" })]), dbPath);
    withStore((s) => assert.equal(Number(s.db.prepare("SELECT total_changes() AS n").get().n), 0), dbPath);
  });

  test("old index set is replaced, and a DB downgraded to the old indexes upgrades again", () => {
    const dbPath = freshPath();
    const current = withStore((s) => indexNames(s.db), dbPath);
    assert.ok(current.includes("idx_ue_day_provider_ts") && current.includes("idx_ue_device_meta"));
    const raw = new DatabaseSync(dbPath);
    raw.exec("CREATE INDEX idx_ue_day ON usage_events(day_cst); CREATE INDEX idx_ue_month ON usage_events(month_cst); CREATE INDEX idx_ue_provider_day ON usage_events(provider, day_cst)");
    raw.close();
    assert.deepEqual(withStore((s) => indexNames(s.db), dbPath), current);
  });

  test("a failing migration rolls back completely and releases the file", () => {
    const { dbPath, raw } = makeLegacy(events.slice(0, 50));
    // A view occupying the name makes the account_quotas step fail after provider/client were added.
    raw.exec("CREATE VIEW account_quotas AS SELECT 1 AS quota_key");
    raw.close();
    assert.throws(() => openUsageDb(dbPath), /account_quotas|view/i);
    const again = new DatabaseSync(dbPath);
    const cols = again.prepare("PRAGMA table_info(usage_events)").all().map((c) => c.name);
    assert.ok(!cols.includes("provider") && !cols.includes("client"), "ALTERs rolled back");
    again.exec("DROP VIEW account_quotas");
    again.close();
    withStore((s) => assert.equal(rowCount(s.db), 50), dbPath);
  });

  test("six processes racing to migrate the same v0 DB all succeed", async () => {
    for (let round = 0; round < 3; round++) {
      const { dbPath, raw } = makeLegacy(events.slice(0, 400));
      raw.close();
      const at = Date.now() + 600;
      const code = `const { openUsageDb } = await import(${JSON.stringify(DB_MODULE)});
        while (Date.now() < ${at});
        const s = openUsageDb(${JSON.stringify(dbPath)});
        console.log(s.db.prepare("SELECT COUNT(*) AS n FROM usage_events").get().n); s.close();`;
      const results = await Promise.all(Array.from({ length: 6 }, () => child(code)));
      assert.deepEqual(results, Array.from({ length: 6 }, () => ({ code: 0, out: "400" })));
    }
  });
});

describe("idempotent upsert", () => {
  const events = generateEvents(5000, { seed: 11 });

  test("importing the same events three times (shuffled, other batch sizes) changes nothing", () => {
    withStore((s) => {
      ingestAll(s, events);
      const first = JSON.stringify(dump(s.db));
      ingestAll(s, events.toReversed(), 777);
      ingestAll(s, events, 5000);
      assert.equal(JSON.stringify(dump(s.db)), first);
    });
  });

  test("an identical re-import modifies zero rows but still reports them accepted", () => {
    withStore((s) => {
      ingestAll(s, events);
      const changes = () => Number(s.db.prepare("SELECT total_changes() AS n").get().n);
      const n = changes();
      assert.equal(s.ingestBatch(events).accepted, events.length);
      assert.equal(changes(), n);
    });
  });

  test("duplicates inside one batch collapse to one row", () => {
    withStore((s) => {
      s.ingestBatch([event(), event(), event()]);
      assert.equal(rowCount(s.db), 1);
      assert.equal(s.getSummary(ALL).total_tokens, 110);
    });
  });

  test("a growing streaming event converges to its final values in any arrival order", () => {
    const steps = [10, 500, 2000].map((n) => event({ output_tokens: n, total_tokens: 100 + n, cost_usd: n / 1024 }));
    for (const order of [[0, 1, 2], [2, 1, 0], [1, 2, 0]]) {
      withStore((s) => {
        for (const i of order) s.ingestBatch([steps[i]]);
        const [r] = dump(s.db);
        assert.deepEqual([r.output_tokens, r.total_tokens, r.cost_usd], [2000, 2100, 2000 / 1024]);
      });
    }
  });

  for (const [column, weak, strong] of [["client", "", "codex"], ["provider", "other", "openai"], ["account_id", "unknown", "bob@example.com"], ["project", "(workspace)", "real"]]) {
    test(`upsert fills a placeholder ${column} but never downgrades a real one`, () => {
      withStore((s) => {
        s.ingestBatch([event()]);
        s.db.prepare(`UPDATE usage_events SET ${column} = ?`).run(weak);
        s.ingestBatch([event({ [column]: strong })]);
        assert.equal(dump(s.db)[0][column], strong);
        s.ingestBatch([event({ [column]: weak, output_tokens: 99999 })]);
        assert.equal(dump(s.db)[0][column], strong);
      });
    });
  }

  test("a later duplicate that crosses midnight and month end moves day_cst/month_cst with ts", () => {
    const at = (iso) => {
      const ts = Date.parse(iso);
      return event({ ts, day_cst: formatDayCst(ts), month_cst: formatDayCst(ts).slice(0, 7) });
    };
    const early = at("2026-11-30T23:59:59+08:00");
    const late = at("2026-12-01T00:00:01+08:00");
    for (const order of [[early, late], [late, early]]) {
      withStore((s) => {
        for (const e of order) s.ingestBatch([e]);
        const [r] = dump(s.db);
        assert.deepEqual([r.ts, r.day_cst, r.month_cst], [late.ts, "2026-12-01", "2026-12"]);
      });
    }
  });
});

describe("transactions", () => {
  test("a bad event at the end of a 5000-event batch rolls the whole batch back", () => {
    const events = generateEvents(5000, { seed: 3 });
    withStore((s) => {
      ingestAll(s, events.slice(0, 1000));
      const snapshot = JSON.stringify(dump(s.db));
      const bad = [...events.slice(1000), { ...events[0], event_key: "f".repeat(40), device_id: null }];
      assert.throws(() => s.ingestBatch(bad, { device_id: "ghost" }), /NOT NULL/);
      assert.equal(JSON.stringify(dump(s.db)), snapshot);
      assert.equal(s.getFilterOptions().registeredDevices.length, 0, "device row rolled back too");
      s.ingestBatch(events); // store is still usable: no dangling transaction
      assert.equal(rowCount(s.db), 5000);
    });
  });

  test("a failing quota batch rolls back upserts and the snapshot delete", () => {
    withStore((s) => {
      s.upsertAccountQuotas([quota({ device_id: "mac" })]);
      const snapshot = JSON.stringify(s.listAccountQuotas());
      assert.throws(() => s.upsertAccountQuotas([quota({ quota_key: "new" }), { ...quota(), provider: null }], { snapshotDeviceId: "mac", snapshotSource: "local" }), /NOT NULL/);
      assert.equal(JSON.stringify(s.listAccountQuotas()), snapshot);
    });
  });

  test("the original error survives when SQLite has already rolled back", () => {
    withStore((s) => {
      s.db.exec("CREATE TRIGGER boom BEFORE INSERT ON usage_events BEGIN SELECT RAISE(ROLLBACK, 'boom'); END");
      assert.throws(() => s.ingestBatch([event()]), /boom/);
      s.db.exec("DROP TRIGGER boom");
      s.ingestBatch([event()]);
      assert.equal(rowCount(s.db), 1);
    });
  });

  test("a process killed mid-transaction leaves only fully committed batches", async () => {
    const dbPath = freshPath();
    withStore((s) => ingestAll(s, generateEvents(1000, { seed: 5 })), dbPath);
    const res = await child(`const { openUsageDb } = await import(${JSON.stringify(DB_MODULE)});
      const s = openUsageDb(${JSON.stringify(dbPath)});
      s.db.exec("BEGIN IMMEDIATE; DELETE FROM usage_events");
      process.kill(process.pid, "SIGKILL");`);
    assert.notEqual(res.code, 0);
    withStore((s) => {
      assert.equal(rowCount(s.db), 1000);
      assert.equal(s.db.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
    }, dbPath);
  });
});

describe("WAL concurrency", () => {
  test("readers in other processes always see whole batches while a writer is committing", async () => {
    const dbPath = freshPath();
    withStore(() => {}, dbPath);
    const reader = () => child(`const { openUsageDb } = await import(${JSON.stringify(DB_MODULE)});
      const s = openUsageDb(${JSON.stringify(dbPath)});
      let last = 0, reads = 0;
      const deadline = Date.now() + 30000;
      while (last < 10000 && Date.now() < deadline) {
        const n = s.getSummary({ range: "all" }).requests;
        if (n % 250 !== 0) throw new Error("torn read " + n);
        if (n < last) throw new Error("went backwards");
        last = n; reads++;
      }
      console.log(last, reads > 1); s.close();`);
    const writer = child(`const { openUsageDb } = await import(${JSON.stringify(DB_MODULE)});
      const { generateEvents } = await import(${JSON.stringify(new URL("../scripts/bench-db.mjs", import.meta.url).href)});
      const s = openUsageDb(${JSON.stringify(dbPath)});
      const ev = generateEvents(10000, { seed: 21 });
      await new Promise((r) => setTimeout(r, 400));
      for (let i = 0; i < ev.length; i += 250) { s.ingestBatch(ev.slice(i, i + 250)); await new Promise((r) => setTimeout(r, 5)); }
      console.log("done"); s.close();`);
    const results = await Promise.all([reader(), reader(), reader(), writer]);
    assert.deepEqual(results.map((r) => r.out), ["10000 true", "10000 true", "10000 true", "done"]);
  });

  test("four writers importing overlapping slices end with exactly the unique set", async () => {
    const dbPath = freshPath();
    withStore(() => {}, dbPath);
    const now = Date.now();
    const codes = [0, 1, 2, 3].map((w) => `const { openUsageDb } = await import(${JSON.stringify(DB_MODULE)});
      const { generateEvents } = await import(${JSON.stringify(new URL("../scripts/bench-db.mjs", import.meta.url).href)});
      const s = openUsageDb(${JSON.stringify(dbPath)});
      const ev = generateEvents(4000, { seed: 22, now: ${now} }).slice(${w * 500}, ${w * 500 + 2500});
      for (let i = 0; i < ev.length; i += 100) s.ingestBatch(ev.slice(i, i + 100));
      s.close();`);
    for (const r of await Promise.all(codes.map(child))) assert.deepEqual(r, { code: 0, out: "" });
    const expected = generateEvents(4000, { seed: 22, now });
    withStore((s) => {
      assert.equal(rowCount(s.db), 4000);
      assert.equal(s.getSummary(ALL).total_tokens, sum(expected, "total_tokens"));
      assert.equal(s.db.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
    }, dbPath);
  });

  test("an open read snapshot is stable across a concurrent commit on another connection", () => {
    withStore((a, dbPath) => {
      a.ingestBatch([keyed(1)]);
      withStore((b) => {
        b.db.exec("BEGIN");
        assert.equal(rowCount(b.db), 1);
        a.ingestBatch([keyed(2)]);
        assert.equal(rowCount(b.db), 1);
        b.db.exec("COMMIT");
        assert.equal(rowCount(b.db), 2);
      }, dbPath);
    });
  });
});

describe("account_quotas", () => {
  for (const pct of [null, 0, 100]) {
    test(`percentage boundary ${pct} round-trips exactly`, () => {
      withStore((s) => {
        s.upsertAccountQuotas([quota({ five_hour_pct: pct, seven_day_pct: pct, monthly_pct: pct })]);
        const [q] = s.listAccountQuotas();
        assert.deepEqual([q.five_hour_pct, q.seven_day_pct, q.monthly_pct], [pct, pct, pct]);
        assert.equal(s.getAllQuotas().accounts[0].state, pct === 100 ? "cooldown" : "ok");
      });
    });
  }

  test("a known percentage can go back to null", () => {
    withStore((s) => {
      const t = Date.now() - 60000;
      s.upsertAccountQuotas([quota({ five_hour_pct: 55, updated_at_ms: t })]);
      s.upsertAccountQuotas([quota({ five_hour_pct: null, updated_at_ms: t + 1 })]);
      assert.equal(s.listAccountQuotas()[0].five_hour_pct, null);
    });
  });

  test("a 2 MB buckets/credits payload is stored without truncation", () => {
    withStore((s) => {
      const buckets = Array.from({ length: 20000 }, (_, i) => ({ id: `b${i}`, label: "模型配额😀 'quoted' \"x\"", pct: i % 101, resets_at: 0 }));
      s.upsertAccountQuotas([{ ...quota(), buckets, credits: { note: "长".repeat(100000) } }]);
      const [q] = s.listAccountQuotas();
      assert.deepEqual(q.buckets, buckets);
      assert.equal(q.credits.note.length, 100000);
    });
  });

  test("corrupt JSON columns degrade to empty values instead of breaking every quota read", () => {
    withStore((s) => {
      s.upsertAccountQuotas([quota()]);
      s.db.exec(`UPDATE account_quotas SET buckets_json = '{oops', credits_json = 'nope', aliases_json = ''`);
      const [q] = s.listAccountQuotas();
      assert.deepEqual([q.buckets, q.credits, q.aliases], [[], null, []]);
      assert.equal(s.getAllQuotas().accounts.length, 1);
    });
  });

  test("stale updates are ignored; equal timestamps let the last writer win", () => {
    withStore((s) => {
      const t = Date.now() - 60000;
      const put = (pct, at) => s.upsertAccountQuotas([quota({ five_hour_pct: pct, updated_at_ms: at })]).accepted;
      assert.equal(put(50, t), 1);
      assert.equal(put(10, t - 1), 0);
      assert.equal(s.listAccountQuotas()[0].five_hour_pct, 50);
      assert.equal(put(60, t), 1);
      assert.equal(s.listAccountQuotas()[0].five_hour_pct, 60);
    });
  });

  test("a snapshot removes only its own device+source rows; an empty one clears them", () => {
    withStore((s) => {
      const q = (key, device_id, source = "local") => quota({ quota_key: key, device_id, source });
      s.upsertAccountQuotas([q("a", "mac"), q("b", "mac"), q("c", "linux"), q("d", "mac", "remote")]);
      const opts = { snapshotDeviceId: "mac", snapshotSource: "local" };
      const keys = () => s.listAccountQuotas().map((r) => r.quota_key).sort();
      assert.equal(s.upsertAccountQuotas([q("a", "mac")], opts).removed, 1);
      assert.deepEqual(keys(), ["a", "c", "d"]);
      assert.equal(s.upsertAccountQuotas([], opts).removed, 1);
      assert.deepEqual(keys(), ["c", "d"]);
    });
  });

  test("four processes upserting the same 50 keys converge on the newest reading of each", async () => {
    const dbPath = freshPath();
    withStore(() => {}, dbPath);
    const t0 = Date.now() - 3600000;
    const codes = [0, 1, 2, 3].map((w) => `const { openUsageDb } = await import(${JSON.stringify(DB_MODULE)});
      const s = openUsageDb(${JSON.stringify(dbPath)});
      for (let r = 0; r < 25; r++) {
        const tick = ((r * 7 + ${w} * 13) % 25) * 4 + ${w}; // out of order, unique per (worker, round)
        s.upsertAccountQuotas(Array.from({ length: 50 }, (_, i) => ({ quota_key: "k" + i, provider: "claude", source: "local",
          account_id: "a" + i, account_label: "a" + i, five_hour_pct: tick, updated_at_ms: ${t0} + tick })));
      }
      s.close();`);
    for (const r of await Promise.all(codes.map(child))) assert.deepEqual(r, { code: 0, out: "" });
    withStore((s) => {
      const rows = s.listAccountQuotas();
      assert.equal(rows.length, 50);
      for (const r of rows) assert.deepEqual([r.five_hour_pct, r.updated_at_ms], [99, t0 + 99], r.quota_key);
    }, dbPath);
  });
});

describe(`aggregation consistency on ${N} events`, () => {
  let store;
  let events;
  before(() => {
    // Dyadic costs make float sums exact, so "strictly equal" is meaningful for money too.
    events = generateEvents(N, { seed: 99 }).map((e, i) => ({ ...e, cost_usd: (i % 64) / 64 }));
    store = openUsageDb(freshPath());
    ingestAll(store, events);
  });
  after(() => store?.close());

  const FILTERS = [ALL, { range: "90d" }, { range: "30d" }, { range: "7d" }, { range: "today" }, { range: "all", provider: "openai" }, { range: "30d", client: "codex" }, { range: "all", account: "claude-user1@example.com" }];
  /** Independent JS re-implementation of the filter semantics. */
  const reference = (f) => {
    const today = Date.parse(`${formatDayCst(Date.now())}T00:00:00+08:00`);
    const days = { today: 0, "7d": 6, "30d": 29, "90d": 89 }[f.range];
    const from = days === undefined ? 0 : today - days * DAY_MS;
    return events.filter((e) => e.ts >= from && (!f.provider || e.provider === f.provider) && (!f.client || e.client === f.client) && (!f.account || e.account_id === f.account));
  };

  test("the summary equals an independent JS aggregation for every range and filter", () => {
    for (const f of FILTERS) {
      const ref = reference(f);
      const s = store.getSummary(f);
      assert.equal(s.requests, ref.length, JSON.stringify(f));
      for (const k of [...TOKEN_FIELDS, "cost_usd"]) assert.equal(s[k], sum(ref, k), `${k} ${JSON.stringify(f)}`);
      assert.equal(s.active_projects, new Set(ref.map((e) => e.project)).size);
    }
  });

  for (const dim of ["provider", "account", "model", "device", "project", "client", "day", "month"]) {
    test(`breakdown by ${dim} adds up exactly to the summary`, () => {
      for (const f of FILTERS) {
        const s = store.getSummary(f);
        const rows = store.getBreakdown(f, dim);
        for (const k of ["requests", "cache_write_tokens", ...TOKEN_FIELDS, "cost_usd"]) assert.equal(sum(rows, k), s[k], `${k} ${JSON.stringify(f)}`);
      }
    });
  }

  test("day/week/month timeseries, split by provider or not, add up exactly to the summary", () => {
    for (const f of FILTERS) {
      const s = store.getSummary(f);
      for (const bucket of ["day", "week", "month"]) {
        const plain = store.getTimeseries(f, bucket);
        const split = store.getTimeseriesByProvider(f, bucket);
        assert.deepEqual(split.map((r) => r.bucket), plain.map((r) => r.bucket));
        for (const k of ["requests", "total_tokens", "cost_usd"]) {
          assert.equal(sum(plain, k), s[k]);
          assert.equal(sum(split, k), s[k]);
        }
      }
    }
  });

  test("export adds up exactly to the SQL aggregate, overall and per provider/account/model", () => {
    for (const f of FILTERS) {
      const rows = store.exportEvents(f, 50000);
      const s = store.getSummary(f);
      assert.equal(rows.length, s.requests);
      for (const k of [...TOKEN_FIELDS, "cost_usd"]) assert.equal(sum(rows, k), s[k]);
      for (const [dim, col] of [["provider", "provider"], ["account", "account_id"], ["model", "canonical_model"]]) {
        const groups = Object.groupBy(rows, (r) => r[col]);
        const breakdown = store.getBreakdown(f, dim);
        assert.equal(breakdown.length, Object.keys(groups).length);
        for (const b of breakdown) {
          assert.equal(b.requests, groups[b.key].length);
          assert.equal(b.total_tokens, sum(groups[b.key], "total_tokens"));
          assert.equal(b.cost_usd, sum(groups[b.key], "cost_usd"));
        }
      }
    }
  });

  test("filter options equal a plain DISTINCT over the raw events", () => {
    const o = store.getFilterOptions();
    const uniq = (k) => [...new Set(events.map((e) => e[k]))].sort();
    assert.deepEqual(o.accounts, uniq("account_id"));
    assert.deepEqual(o.projects, uniq("project"));
    assert.deepEqual(o.models, uniq("canonical_model"));
    assert.deepEqual(o.clients, uniq("client"));
    assert.deepEqual(o.providers.map((p) => p.key), ["claude", "openai", "gemini"]);
    assert.deepEqual(o.devices.map((d) => d.device_id).sort(), uniq("device_id"));
    for (const d of o.devices) assert.equal(d.last_ts, Math.max(...events.filter((e) => e.device_id === d.device_id).map((e) => e.ts)));
  });

  test("query plans: aggregates and filter options never scan usage_events, exports never sort a whole range", () => {
    const plans = capturePlans(store, [ALL, { range: "30d" }, { range: "today" }]);
    const usage = plans.filter((p) => /usage_events/.test(p.sql));
    assert.ok(usage.some((p) => p.label.startsWith("export")) && usage.some((p) => p.label.startsWith("filterOptions")));
    for (const p of usage) {
      assert.ok(!p.plan.some((l) => /^SCAN (usage_events|e)\b/.test(l)), `${p.label}: ${p.plan}`);
      if (p.label.startsWith("export")) assert.ok(!p.plan.some((l) => /TEMP B-TREE FOR ORDER BY/.test(l)), `${p.label}: ${p.plan}`);
      else assert.ok(p.label.startsWith("filterOptions"), `${p.label} must not read raw events`);
    }
  });
});

describe("query edge cases", () => {
  test("an empty database answers every query", () => {
    withStore((s) => {
      for (const range of ["today", "30d", "all"]) {
        assert.equal(s.getSummary({ range }).requests, 0);
        assert.equal(s.getSummary({ range }).first_ts, null);
        for (const dim of ["provider", "account", "day"]) assert.deepEqual(s.getBreakdown({ range }, dim), []);
        assert.deepEqual(s.getTimeseries({ range }, "week"), []);
        assert.deepEqual(s.exportEvents({ range }), []);
      }
      const { accounts, devices, projects, models, providers, clients } = s.getFilterOptions();
      assert.deepEqual([accounts, devices, projects, models, providers, clients], [[], [], [], [], [], []]);
    });
  });

  test("weeks start on Monday, across month and year boundaries", () => {
    const days = { "2026-12-27": "2026-12-21", "2026-12-28": "2026-12-28", "2027-01-01": "2026-12-28", "2027-01-03": "2026-12-28", "2027-01-04": "2027-01-04" };
    for (const [day, monday] of Object.entries(days)) {
      withStore((s) => {
        const ts = Date.parse(`${day}T12:00:00+08:00`);
        s.ingestBatch([event({ ts, day_cst: day, month_cst: day.slice(0, 7) })]);
        const f = { range: "custom", from: "2026-12-01", to: "2027-01-31" };
        assert.equal(s.getTimeseries(f, "week")[0].bucket, monday, day);
        assert.equal(s.getTimeseriesByProvider(f, "week")[0].bucket, monday, day);
      });
    }
  });

  test("custom ranges include both CST boundary milliseconds and nothing beyond", () => {
    withStore((s) => {
      const start = Date.parse("2026-11-10T00:00:00.000+08:00");
      const end = Date.parse("2026-11-10T23:59:59.999+08:00");
      s.ingestBatch([start - 1, start, end, end + 1].map((ts, i) => keyed(i, { ts, day_cst: formatDayCst(ts) })));
      const f = { range: "custom", from: "2026-11-10", to: "2026-11-10" };
      assert.equal(s.getSummary(f).requests, 2);
      assert.deepEqual(s.getBreakdown(f, "day").map((r) => [r.key, r.requests]), [["2026-11-10", 2]]);
    });
  });

  test("more than 200 groups: list is capped but shares use the true total", () => {
    withStore((s) => {
      s.ingestBatch(Array.from({ length: 400 }, (_, i) => keyed(i, { project: `p${i}`, total_tokens: 100, cost_usd: 1 })));
      const rows = s.getBreakdown(ALL, "project");
      assert.equal(rows.length, 200);
      assert.equal(rows[0].token_share_pct, 0.3); // 1/400 = 0.25%, not 1/200 = 0.5%
      assert.equal(rows[0].cost_share_pct, 0.3);
    });
  });

  test("export limits: fractional, zero, negative, junk and oversized values are all safe", () => {
    withStore((s) => {
      s.ingestBatch(Array.from({ length: 5 }, (_, i) => keyed(i)));
      for (const [limit, n] of [[1.5, 1], [2, 2], [-3, 1], [0, 5], [NaN, 5], ["abc", 5], [Infinity, 5], [1e12, 5]]) assert.equal(s.exportEvents(ALL, limit).length, n, String(limit));
    });
  });

  test("export order is stable for events sharing one timestamp", () => {
    withStore((s) => {
      s.ingestBatch(Array.from({ length: 50 }, (_, i) => keyed(i, { request_id: `r${i}` })));
      const full = s.exportEvents(ALL, 50).map((r) => r.request_id);
      assert.deepEqual(full, Array.from({ length: 50 }, (_, i) => `r${49 - i}`));
      assert.deepEqual(s.exportEvents(ALL, 10).map((r) => r.request_id), full.slice(0, 10));
    });
  });

  test("synthetic-only providers and models stay out of filter options and default totals", () => {
    withStore((s) => {
      s.ingestBatch([keyed(1), keyed(2, { canonical_model: "<synthetic>", provider: "system" })]);
      const o = s.getFilterOptions();
      assert.deepEqual(o.providers.map((p) => p.key), ["claude"]);
      assert.ok(!o.models.includes("<synthetic>"));
      assert.equal(s.getSummary(ALL).requests, 1);
      assert.equal(s.getSummary({ range: "all", excludeSynthetic: false }).requests, 2);
    });
  });

  test("a renamed device keeps one option with the greatest name/source and newest ts", () => {
    withStore((s) => {
      s.ingestBatch([
        keyed(1, { device_name: "Zeta", source_type: "a", ts: 1.7e12 }),
        keyed(2, { device_name: "Alpha", source_type: "z", ts: 1.7e12 + 5 }),
        keyed(3, { device_name: "", source_type: "m", ts: 1.7e12 + 1 }),
      ]);
      const expected = s.db.prepare("SELECT device_id, MAX(device_name) AS device_name, MAX(source_type) AS source_type, MAX(ts) AS last_ts FROM usage_events GROUP BY device_id").all();
      assert.deepEqual(s.getFilterOptions().devices.map((d) => ({ ...d })), expected.map((d) => ({ ...d })));
    });
  });

  test("hostile filter values are bound as data", () => {
    withStore((s) => {
      const evil = "x' OR 1=1; DROP TABLE usage_events;--";
      s.ingestBatch([keyed(1), keyed(2, { project: evil })]);
      assert.equal(s.getSummary({ range: "all", project: evil }).requests, 1);
      assert.equal(s.getSummary({ range: "all", account: evil }).requests, 0);
      assert.equal(rowCount(s.db), 2);
    });
  });
});

describe("benchmark script", () => {
  test("percentile uses nearest-rank", () => {
    assert.deepEqual([percentile([], 50), percentile([3, 1, 2], 50), percentile([1, 2, 3, 4], 95)], [0, 2, 4]);
  });

  test("runs end to end on a small dataset and removes its temp directory", async () => {
    const left = () => fs.readdirSync(os.tmpdir()).filter((f) => f.startsWith("usage-hub-bench-")).length;
    const n = left();
    const r = await runBench({ events: 1500, batch: 500, iters: 1 });
    assert.equal(r.results.length, 4 * 5 * 12 + 1);
    assert.ok(r.insert.rowsPerSec > 0 && r.sizeAfterInsert > 0);
    assert.equal(left(), n);
  });

  test("generated data matches the advertised shape and has unique keys", () => {
    const ev = generateEvents(5000);
    const uniq = (k) => new Set(ev.map((e) => e[k])).size;
    assert.deepEqual([uniq("event_key"), uniq("provider"), uniq("account_id"), uniq("device_id")], [5000, 3, 15, 8]);
    assert.ok(uniq("project") <= 40 && uniq("project") > 30);
    assert.ok(uniq("day_cst") >= 89 && uniq("day_cst") <= 91);
  });
});
