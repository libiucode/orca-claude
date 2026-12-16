#!/usr/bin/env node
// Fault-injecting test double for `orca account list --json` (MOCK_ORCA_MODE selects the failure).
import fs from "node:fs";

const mode = process.env.MOCK_ORCA_MODE || "ok";
// Optional: count invocations (one line per run) and simulate a slow orca.
if (process.env.MOCK_ORCA_COUNTER) fs.appendFileSync(process.env.MOCK_ORCA_COUNTER, `${process.pid}\n`);
const delayMs = Number(process.env.MOCK_ORCA_DELAY_MS || 0);
const okDoc = {
  ok: true,
  result: {
    rateLimits: {
      codex: { status: "ok", session: { usedPercent: 42, windowMinutes: 300 }, weekly: { usedPercent: 7, windowMinutes: 10080 } },
      copilot: { status: "error", error: "token expired" },
      futureProvider: { status: "ok", session: { usedPercent: 3 } },
    },
    codex: { activeAccountId: "acct-1", accounts: [{ accountId: "acct-1", email: "dev@example.com" }] },
  },
};
function emit() {
switch (mode) {
  case "banner":
    process.stdout.write("warning: orca update available\nnotice: using profile default\n" + JSON.stringify(okDoc, null, 2) + "\n");
    break;
  case "garbage":
    process.stdout.write("<html>502 Bad Gateway</html>\n");
    break;
  case "empty":
    break;
  case "empty-list":
    process.stdout.write(JSON.stringify({ ok: true, result: { rateLimits: {} } }));
    break;
  case "okfalse":
    process.stdout.write(JSON.stringify({ ok: false, error: { message: "session expired, run orca login" } }));
    break;
  case "crash":
    process.stderr.write("panic: boom\n");
    process.exit(3);
    break;
  case "hang":
    setTimeout(() => {}, 60000);
    break;
  case "okfalse-exit":
    process.stdout.write(JSON.stringify({ ok: false, error: { message: "account locked" } }));
    process.exitCode = 4;
    break;
  case "huge":
    // > 16MB of valid JSON: the collector must stop reading, kill and reap the child.
    process.stdout.write('{"ok":true,"result":{"pad":"' + "x".repeat(17 * 1024 * 1024) + '"}}');
    break;
  default:
    process.stdout.write(JSON.stringify(okDoc));
}
}
if (delayMs > 0) setTimeout(emit, delayMs);
else emit();
