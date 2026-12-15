#!/usr/bin/env node
// Test double for `docker exec <node> orca-ide account list --json` on the fleet host.
// Usage: mock-orca-fleet.mjs <node> account list --json
const node = process.argv[2] || "claude-1";
const n = Number(node.split("-")[1]) || 1;
const now = Date.now();
process.stdout.write(
  JSON.stringify({
    id: "fleet",
    ok: true,
    result: {
      rateLimits: {
        claude: {
          provider: "claude",
          status: "ok",
          planType: "pro",
          updatedAt: now,
          session: { usedPercent: n * 10, windowMinutes: 300, resetsAt: now + 3600e3 },
          weekly: { usedPercent: n * 5, windowMinutes: 10080, resetsAt: now + 3 * 86400e3 },
          usageMetadata: { credentialSource: "credentials-file", accessToken: "sk-" + "ant-oat01-FLEET-SECRET" },
        },
      },
    },
  }),
);
