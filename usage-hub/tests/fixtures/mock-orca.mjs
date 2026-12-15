#!/usr/bin/env node
// Test double for `orca account list --json`: replays the fixture with timestamps shifted to "now".
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2).join(" ");
if (args !== "account list --json") {
  process.stderr.write(`unexpected args: ${args}\n`);
  process.exit(2);
}
const raw = JSON.parse(fs.readFileSync(path.join(here, "orca-account-list.json"), "utf8"));
// The fixture was captured with codex.updatedAt == capture time; re-anchor everything to now.
const base = Number(raw?.result?.rateLimits?.codex?.updatedAt || 0);
const shift = base ? Date.now() - base : 0;
const walk = (v) => {
  if (Array.isArray(v)) return v.map(walk);
  if (v && typeof v === "object") {
    const o = {};
    for (const [k, x] of Object.entries(v)) {
      o[k] = (k === "resetsAt" || k === "updatedAt" || k === "nextExpiresAt") && typeof x === "number" && x > 0 ? x + shift : walk(x);
    }
    return o;
  }
  return v;
};
process.stdout.write(JSON.stringify(walk(raw)));
