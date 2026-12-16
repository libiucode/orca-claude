// Read-only SQLite worker thread: runs heavy aggregate / export plans off the main event loop.
import { parentPort, workerData } from "node:worker_threads";
import { openUsageDb } from "./db.mjs";
import { executePlan } from "./read-exec.mjs";

const store = openUsageDb(workerData.dbPath, { readOnly: true, busyTimeoutMs: workerData.busyTimeoutMs });
const testHooks = Boolean(workerData.testHooks);

parentPort.on("message", (msg) => {
  if (msg?.type === "close") {
    try {
      store.close();
    } catch {}
    parentPort.close();
    return;
  }
  const { id, plan } = msg || {};
  try {
    const result = executePlan(store, plan, { testHooks });
    parentPort.postMessage({ id, ok: true, result });
  } catch (err) {
    parentPort.postMessage({
      id,
      ok: false,
      error: { message: String(err?.message || err), statusCode: Number(err?.statusCode) || 0, errcode: err?.errcode ?? null },
    });
  }
});
parentPort.postMessage({ type: "ready" });
