// Executes a read "plan" (a list of [op, ...args]) against a store inside ONE read
// transaction, so all aggregates of a dashboard come from the same WAL snapshot.
// Every result is returned as a JSON string (or a raw string for RAW ops) so the main
// thread can splice responses together without re-serializing large payloads.

import { buildCsv, redactExportRow } from "./export-format.mjs";

const STORE_OPS = new Set([
  "getSummary",
  "getTimeseries",
  "getTimeseriesByProvider",
  "getHourlyByProvider",
  "getProvidersSummary",
  "getBreakdown",
  "getFilterOptions",
  "getFleetQuotas",
  "getAllQuotas",
  "listEvents",
]);

function busyWait(ms) {
  const end = Date.now() + Math.max(0, Math.min(Number(ms) || 0, 60000));
  while (Date.now() < end) {
    // deliberate CPU burn (test hook only)
  }
}

function runOp(store, op, args, testHooks) {
  if (STORE_OPS.has(op)) return JSON.stringify(store[op](...args));
  if (op === "exportJsonBody") {
    const rows = store.exportEvents(args[0], args[1]).map(redactExportRow);
    return `{"ok":true,"count":${rows.length},"rows":${JSON.stringify(rows)}}`;
  }
  if (op === "exportCsv") return buildCsv(store.exportEvents(args[0], args[1]));
  if (testHooks) {
    if (op === "__spin") {
      busyWait(args[0]);
      return "null";
    }
    if (op === "__throw") throw Object.assign(new Error(String(args[0] || "test_throw")), { statusCode: Number(args[1]) || 0 });
    if (op === "__crash") process.exit(Number(args[0]) || 7);
    if (op === "__hang") {
      busyWait(60000);
      return "null";
    }
  }
  throw Object.assign(new Error(`unknown_read_op`), { statusCode: 500 });
}

export function executePlan(store, plan, { testHooks = false } = {}) {
  if (!Array.isArray(plan)) throw new Error("plan must be an array");
  let began = false;
  try {
    if (plan.length > 1 && store.db) {
      store.db.exec("BEGIN");
      began = true;
    }
    const out = plan.map(([op, ...args]) => runOp(store, op, args, testHooks));
    if (began) store.db.exec("COMMIT");
    began = false;
    return out;
  } finally {
    if (began) {
      try {
        store.db.exec("ROLLBACK");
      } catch {}
    }
  }
}
