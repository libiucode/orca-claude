// Bounded pool of read-only SQLite worker threads with a bounded queue (503 backpressure),
// per-task timeout, crash detection + automatic respawn, and graceful close.
// size 0 runs plans inline on the main thread (same semantics, no isolation).

import os from "node:os";
import { Worker } from "node:worker_threads";
import { executePlan } from "./read-exec.mjs";

const WORKER_URL = new URL("./read-worker.mjs", import.meta.url);

function busyError(message, retryAfter = 1) {
  return Object.assign(new Error(message), { statusCode: 503, retryAfter });
}

export function defaultReadWorkers() {
  const cpus = typeof os.availableParallelism === "function" ? os.availableParallelism() : os.cpus().length;
  return Math.max(1, Math.min(4, cpus - 1));
}

export function createReadPool({
  dbPath,
  size = defaultReadWorkers(),
  queueMax = 128,
  taskTimeoutMs = 30000,
  busyTimeoutMs = 5000,
  testHooks = false,
  inlineStore = null,
} = {}) {
  size = Math.max(0, Math.min(32, Number.isFinite(Number(size)) ? Math.floor(Number(size)) : defaultReadWorkers()));
  const slots = []; // { worker, task, ready }
  const queue = []; // { plan, resolve, reject, enqueuedAt }
  const stats = { size, completed: 0, failed: 0, rejected: 0, timeouts: 0, crashes: 0, restarts: 0, maxQueued: 0 };
  let seq = 0;
  let closing = false;
  let closedResolve = null;
  let recentCrashes = [];

  function spawn() {
    const slot = { worker: null, task: null, ready: false };
    const worker = new Worker(WORKER_URL, { workerData: { dbPath, busyTimeoutMs, testHooks } });
    slot.worker = worker;
    // Ref'd while starting or busy (pending work must keep the process alive); idle workers
    // are unref'd so an idle pool never prevents exit.
    worker.on("message", (msg) => {
      if (msg?.type === "ready") {
        slot.ready = true;
        pump();
        return syncRef(slot);
      }
      const t = slot.task;
      if (!t || msg.id !== t.id) return;
      clearTimeout(t.timer);
      slot.task = null;
      if (msg.ok) {
        stats.completed += 1;
        t.resolve(msg.result);
      } else {
        stats.failed += 1;
        t.reject(Object.assign(new Error(msg.error.message), { statusCode: msg.error.statusCode || undefined, errcode: msg.error.errcode }));
      }
      pump();
      syncRef(slot);
    });
    worker.on("error", () => {}); // 'exit' handles recovery; errors never escape as uncaught
    worker.on("exit", (code) => {
      const idx = slots.indexOf(slot);
      if (idx >= 0) slots.splice(idx, 1);
      const t = slot.task;
      slot.task = null;
      if (t) {
        clearTimeout(t.timer);
        if (!t.timedOut) {
          stats.crashes += 1;
          t.reject(busyError("worker_crashed"));
        }
      }
      if (closing) return maybeClosed();
      if (code !== 0 || t) {
        // Self-heal: respawn on demand (pump) with a small backoff if crash-looping.
        const now = Date.now();
        recentCrashes = recentCrashes.filter((x) => now - x < 10000);
        recentCrashes.push(now);
        stats.restarts += 1;
        const delay = recentCrashes.length > 5 ? Math.min(1000, 50 * recentCrashes.length) : 0;
        const timer = setTimeout(pump, delay);
        if (!queue.length) timer.unref();
      }
    });
    slots.push(slot);
    return slot;
  }

  function syncRef(slot) {
    // While closing, workers stay ref'd so close() can await their exit.
    if (slot.task || !slot.ready || closing) slot.worker.ref();
    else slot.worker.unref();
  }

  function pump() {
    if (closing && !queue.length) return maybeClosed();
    while (queue.length) {
      let slot = slots.find((s) => s.ready && !s.task);
      if (!slot) {
        if (slots.length < size && !slots.some((s) => !s.ready)) spawn();
        return;
      }
      const t = queue.shift();
      t.id = ++seq;
      slot.task = t;
      t.timer = setTimeout(() => {
        t.timedOut = true;
        stats.timeouts += 1;
        t.reject(busyError("query_timeout", 2));
        slot.worker.terminate();
      }, taskTimeoutMs);
      t.timer.unref();
      slot.worker.postMessage({ id: t.id, plan: t.plan });
      syncRef(slot);
    }
  }

  function run(plan) {
    if (closing) return Promise.reject(busyError("shutting_down", 5));
    if (size === 0) {
      try {
        stats.completed += 1;
        return Promise.resolve(executePlan(inlineStore, plan, { testHooks }));
      } catch (err) {
        stats.failed += 1;
        return Promise.reject(err);
      }
    }
    const busyNow = slots.filter((s) => s.task).length;
    if (queue.length >= queueMax) {
      stats.rejected += 1;
      return Promise.reject(busyError("server_busy"));
    }
    return new Promise((resolve, reject) => {
      queue.push({ plan, resolve, reject, enqueuedAt: Date.now() });
      stats.maxQueued = Math.max(stats.maxQueued, queue.length + busyNow);
      pump();
    });
  }

  /** Terminate every worker and resolve once they have exited (bounded, so a worker stuck in
   *  native code can never hang shutdown). */
  function terminateAll(boundMs = 1000) {
    const exits = [...slots].map((s) => {
      s.worker.ref(); // idle workers are unref'd; hold the loop open until each one has exited
      return s.worker.terminate().catch(() => {});
    });
    if (!exits.length) return Promise.resolve();
    let timer;
    const bound = new Promise((r) => {
      timer = setTimeout(r, boundMs);
      timer.unref();
    });
    return Promise.race([Promise.all(exits), bound]).finally(() => clearTimeout(timer));
  }

  function maybeClosed() {
    if (closing && closedResolve && !queue.length && !slots.some((s) => s.task)) {
      const r = closedResolve;
      closedResolve = null;
      terminateAll().then(r);
    }
  }

  /** Stop accepting work, let queued/in-flight plans finish (up to graceMs), then terminate and
   *  resolve once the workers have exited. */
  function close(graceMs = 5000) {
    closing = true;
    return new Promise((resolve) => {
      closedResolve = resolve;
      const force = setTimeout(() => {
        for (const t of queue.splice(0)) t.reject(busyError("shutting_down", 5));
        for (const s of [...slots]) {
          if (s.task) {
            clearTimeout(s.task.timer);
            s.task.reject(busyError("shutting_down", 5));
            s.task = null;
          }
        }
        if (closedResolve) {
          closedResolve = null;
          terminateAll().then(resolve);
        }
      }, graceMs);
      force.unref();
      maybeClosed();
      if (!closedResolve) clearTimeout(force);
    });
  }

  function terminateNow() {
    closing = true;
    for (const t of queue.splice(0)) t.reject(busyError("shutting_down", 5));
    for (const s of [...slots]) s.worker.terminate();
  }

  function snapshot() {
    return { ...stats, queueMax, workers: slots.length, busy: slots.filter((s) => s.task).length, queued: queue.length, closing };
  }

  return { run, close, terminateNow, stats: snapshot, get size() {
    return size;
  } };
}
