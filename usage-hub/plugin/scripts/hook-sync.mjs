#!/usr/bin/env node
// Fast non-blocking Claude Code Stop / SessionEnd hook wrapper.
// Spawns detached background incremental sync and returns immediately (<30ms)
// so Claude Code is never slowed down or broken when offline.
//
// Hard guarantees: always exits 0, always prints "{}", never waits on the child,
// never reads the hook payload, and a watchdog forces exit even if something hangs.

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const WATCHDOG_MS = 1500;
const watchdog = setTimeout(() => process.exit(0), WATCHDOG_MS);
watchdog.unref();

process.on("uncaughtException", () => process.exit(0));
process.on("unhandledRejection", () => process.exit(0));
process.stdout.on("error", () => {});

function startBackgroundSync() {
  if (process.env.USAGE_HUB_HOOK_DISABLE === "1") return;
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const reporterPath = path.join(__dirname, "usage-reporter.mjs");
  if (!fs.existsSync(reporterPath)) return;
  const child = spawn(process.execPath, [reporterPath, "sync", "--quiet"], {
    detached: true,
    stdio: "ignore",
    env: process.env,
    windowsHide: true,
  });
  // spawn failures (EAGAIN, EMFILE, ENOENT...) are emitted asynchronously: swallow them.
  child.on("error", () => {});
  child.unref();
}

try {
  startBackgroundSync();
} catch {
  // Never fail a Claude Code turn
}

try {
  process.stdout.write("{}\n");
} catch {}
process.exitCode = 0;
