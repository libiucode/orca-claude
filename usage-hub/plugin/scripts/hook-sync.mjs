#!/usr/bin/env node
// Fast non-blocking Claude Code Stop / SessionEnd hook wrapper.
// Spawns detached background incremental sync and returns immediately (<30ms)
// so Claude Code is never slowed down or broken when offline.

import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const reporterPath = path.join(__dirname, "usage-reporter.mjs");

try {
  const child = spawn(process.execPath, [reporterPath, "sync", "--quiet"], {
    detached: true,
    stdio: "ignore",
    env: process.env,
  });
  child.unref();
} catch {
  // Never fail a Claude Code turn
}

process.stdout.write("{}\n");
