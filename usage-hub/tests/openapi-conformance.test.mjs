// Live contract test: every operation in docs/openapi.json is exercised against a real
// temporary server and each response is recursively validated (types, required fields,
// enums, additionalProperties, error envelope, status codes, content types).

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createUsageHubServer, ROUTE_METHODS, ROUTE_PATTERNS } from "../src/server.mjs";
import { createValidator } from "./helpers/schema-validate.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const SPEC = JSON.parse(fs.readFileSync(path.join(ROOT, "docs", "openapi.json"), "utf8"));
const V = createValidator(SPEC);
const TOKEN = "openapi-conformance-token-0123456789";
const AUTH = { Authorization: `Bearer ${TOKEN}` };
const JAUTH = { ...AUTH, "Content-Type": "application/json" };
const METHODS = ["get", "post", "put", "patch", "delete"];

let hub;
let base;
let tmpDir;
let bridge;

function ops() {
  const out = [];
  for (const [p, item] of Object.entries(SPEC.paths)) for (const m of METHODS) if (item[m]) out.push({ path: p, method: m, op: item[m] });
  return out;
}

function deref(x) {
  return x && x.$ref ? V.resolve(x.$ref) : x;
}

/** Validate a fetch Response against the operation's documented response for its status. */
async function conform(op, res, label = "") {
  const status = String(res.status);
  const doc = deref(op.responses[status]);
  assert.ok(doc, `${label}: status ${status} is not documented for ${op.operationId}`);
  const ct = res.headers.get("content-type") || "";
  const text = await res.text();
  const content = doc.content || {};
  const types = Object.keys(content);
  if (types.length) assert.ok(types.some((t) => ct.startsWith(t)), `${label}: content-type ${ct} not in ${types}`);
  for (const h of Object.keys(doc.headers || {})) assert.ok(res.headers.has(h), `${label}: documented header ${h} missing`);
  if (ct.startsWith("application/json") && content["application/json"]) {
    const body = JSON.parse(text);
    const errs = V.validate(content["application/json"].schema, body);
    assert.deepEqual(errs, [], `${label} ${op.operationId} ${status}:\n${errs.slice(0, 10).join("\n")}`);
    return body;
  }
  return text;
}

const opOf = (p, m) => SPEC.paths[p][m];

function makeFleet(dir) {
  const instances = path.join(dir, "instances");
  const stateDir = path.join(dir, "state");
  fs.mkdirSync(stateDir, { recursive: true });
  const nowSec = Math.floor(Date.now() / 1000);
  for (let i = 1; i <= 2; i++) {
    const home = path.join(instances, `claude-${i}`, "home");
    fs.mkdirSync(path.join(home, ".claude", "projects", "p"), { recursive: true });
    fs.writeFileSync(path.join(home, ".claude.json"), JSON.stringify({ oauthAccount: { emailAddress: `n${i}@example.com`, organizationType: "claude_max" } }));
  }
  fs.writeFileSync(
    path.join(stateDir, "quota.json"),
    JSON.stringify({ "claude-1": { five_hour_pct: 42, five_hour_resets_at: nowSec + 3600, five_hour_status: "allowed", seven_day_pct: 10, seven_day_resets_at: nowSec + 86400, updated_at: nowSec } }),
  );
  fs.writeFileSync(path.join(stateDir, "cooldown.json"), JSON.stringify({ "claude-2": { until: nowSec + 600, reason: "5h" } }));
  return { instances, stateDir };
}

before(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cuh-oas-"));
  bridge = http.createServer((req, res) => {
    req.resume();
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end('{"ok":true,"accounts":3}');
  });
  await new Promise((r) => bridge.listen(0, "127.0.0.1", r));
  const { instances, stateDir } = makeFleet(tmpDir);
  hub = createUsageHubServer({
    dbPath: path.join(tmpDir, "hub.db"),
    ingestToken: TOKEN,
    scanIntervalMs: 0,
    fleetInstancesDir: instances,
    fleetStateDir: stateDir,
    fleetExpectedNodes: "3",
    refreshEnv: { FLEET_QUOTA_REFRESH_URL: `http://127.0.0.1:${bridge.address().port}/refresh`, LOCAL_QUOTA_REFRESH_URLS: `unix:${path.join(tmpDir, "none.sock")}` },
    quotaRefreshMinIntervalMs: 60000,
  });
  await new Promise((r) => hub.server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${hub.server.address().port}`;
  const now = Date.now();
  const events = [];
  const models = [
    ["claude-opus-5-5", "claude"],
    ["gpt-6.3-astra", "codex"],
    ["gemini-4-neon-xhigh", "antigravity"],
  ];
  for (let i = 0; i < 30; i++) {
    const [m, p] = models[i % 3];
    events.push({ ts: now - i * 3600e3, input_tokens: 100 + i, output_tokens: 20, cache_read_tokens: i, raw_model: m, provider: p, client: p, account_id: `acct-${i % 4}@example.com`, project: `proj-${i % 5}`, request_id: `oas-${i}`, session_id: `s-${i % 3}` });
  }
  const r = await fetch(`${base}/api/v1/ingest`, { method: "POST", headers: JAUTH, body: JSON.stringify({ device: { device_id: "dev-a", device_name: "Dev A", platform: "linux" }, events }) });
  assert.equal(r.status, 200);
  const q = await fetch(`${base}/api/v1/quotas/ingest`, {
    method: "POST",
    headers: JAUTH,
    body: JSON.stringify({
      device: { device_id: "mac-1", device_name: "Mac" },
      source: "orca",
      quotas: [
        { provider: "codex", account_id: "acct-1@example.com", plan_type: "pro", five_hour_pct: 85, seven_day_pct: 20, credits: { available_count: 2, next_expires_at: Math.floor(now / 1000) + 9999 } },
        { provider: "antigravity", account_id: "g@example.com", buckets: [{ label: "gemini-pro", pct: 30, resets_at: Math.floor(now / 1000) + 600 }], status: "ok" },
        { provider: "claude", account_id: "c@example.com", status: "metered" },
        { provider: "other", account_id: "e@example.com", status: "error", error_message: "boom" },
      ],
    }),
  });
  assert.equal(q.status, 200);
});

after(async () => {
  await hub.close(500);
  bridge.closeAllConnections();
  await new Promise((r) => bridge.close(r));
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------------------------
describe("spec integrity", () => {
  test("is OpenAPI 3.1 with info, servers, components and security schemes", () => {
    assert.equal(SPEC.openapi, "3.1.0");
    assert.ok(SPEC.info.title && SPEC.info.version);
    assert.deepEqual(Object.keys(SPEC.components.securitySchemes).sort(), ["bearerAuth", "sessionCookie", "usageToken"]);
    assert.equal(SPEC.components.securitySchemes.sessionCookie.in, "cookie");
  });

  test("every $ref resolves", () => {
    const refs = V.allRefs();
    assert.ok(refs.length > 100);
    for (const r of new Set(refs)) assert.doesNotThrow(() => V.resolve(r), r);
  });

  test("operationIds are unique and every operation documents a 2xx or 3xx response", () => {
    const ids = ops().map((o) => o.op.operationId);
    assert.equal(new Set(ids).size, ids.length);
    for (const { op } of ops()) assert.ok(Object.keys(op.responses).some((c) => c.startsWith("2") || c.startsWith("3")), op.operationId);
  });

  test("every server route (ROUTE_METHODS) is documented with the right method", () => {
    for (const [route, methods] of ROUTE_METHODS) {
      if (route === "/favicon.ico" || route === "/index.html") continue;
      assert.ok(SPEC.paths[route], `undocumented route ${route}`);
      for (const method of methods.split(", ")) assert.ok(SPEC.paths[route][method.toLowerCase()], `${route} missing ${method}`);
    }
    for (const [, tpl, methods] of ROUTE_PATTERNS) {
      assert.ok(SPEC.paths[tpl], `undocumented route ${tpl}`);
      for (const method of methods.split(", ")) assert.ok(SPEC.paths[tpl][method.toLowerCase()], `${tpl} missing ${method}`);
    }
  });

  test("every secured operation documents 401, every public one declares security: []", () => {
    for (const { op, path: p } of ops()) {
      const sec = op.security ?? SPEC.security;
      if (sec.length) assert.ok(op.responses["401"], `${p} lacks 401`);
      else assert.deepEqual(op.security, [], p);
    }
  });

  test("ingest-token routes never accept the dashboard session cookie in the spec", () => {
    for (const p of ["/api/v1/ingest", "/api/v1/events/ingest", "/api/v1/quotas/ingest"]) {
      assert.equal(JSON.stringify(opOf(p, "post").security).includes("sessionCookie"), false, p);
    }
  });

  test("docs/openapi.json is up to date with scripts/gen-openapi.mjs", () => {
    const out = execFileSync(process.execPath, [path.join(ROOT, "scripts", "gen-openapi.mjs"), "--check"], { encoding: "utf8" });
    assert.match(out, /up to date/);
  });

  test("GET /api/v1/openapi.json serves the same document publicly", async () => {
    const res = await fetch(`${base}/api/v1/openapi.json`);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), SPEC);
    assert.equal(res.headers.get("x-content-type-options"), "nosniff");
  });
});

describe("validator self-check (guards against a vacuous validator)", () => {
  test("detects wrong types, missing required, extra props, enum and const violations", () => {
    const s = { $ref: "#/components/schemas/QuotaBucket" };
    assert.deepEqual(V.validate(s, { label: "x", pct: null, resets_at: 1, window_minutes: 0 }), []);
    assert.ok(V.validate(s, { label: 1, pct: null, resets_at: 1, window_minutes: 0 }).length);
    assert.ok(V.validate(s, { label: "x", pct: null, resets_at: 1 }).length);
    assert.ok(V.validate(s, { label: "x", pct: null, resets_at: 1, window_minutes: 0, extra: 1 }).length);
    assert.ok(V.validate(s, { label: "x", pct: null, resets_at: 1.5, window_minutes: 0 }).length, "integer rejects floats");
    assert.ok(V.validate({ $ref: "#/components/schemas/Error" }, { ok: true, error: "x" }).length);
    assert.ok(V.validate({ $ref: "#/components/schemas/RefreshSource" }, { id: "fleet", kind: "fleet", transport: "http", target: "", ok: true, status: "weird", accounts: null, error: "", ms: 0 }).length);
  });

  test("anyOf / nullable / pattern semantics", () => {
    assert.deepEqual(V.validate({ type: ["number", "null"] }, null), []);
    assert.ok(V.validate({ type: ["number", "null"] }, "1").length);
    assert.ok(V.validate({ $ref: "#/components/schemas/ExportRow/properties/day_cst" }, "2026/01/01").length);
    assert.ok(V.validate({ anyOf: [{ type: "string" }, { type: "null" }] }, 3).length);
  });
});

// ---------------------------------------------------------------------------------------------
describe("live responses conform: happy paths", () => {
  const GET_DASH = ["/api/v1/dashboard", "/api/dashboard"];
  for (const p of GET_DASH) {
    for (const q of ["", "?range=all", "?range=7d&bucket=week", "?range=custom&from=2020-01-01&to=2099-01-01&provider=codex", "?range=90d&bucket=month&includeSynthetic=1"]) {
      test(`GET ${p}${q}`, async () => {
        const body = await conform(opOf(p, "get"), await fetch(`${base}${p}${q}`, { headers: AUTH }), p);
        assert.equal(body.ok, true);
      });
    }
  }

  test("GET /api/v1/dashboard?range=all has populated sections (non-vacuous)", async () => {
    const b = await conform(opOf("/api/v1/dashboard", "get"), await fetch(`${base}/api/v1/dashboard?range=all`, { headers: AUTH }));
    assert.ok(b.byProvider.length >= 3);
    assert.ok(b.byAccount.length >= 4);
    assert.ok(b.fleetQuotas.length >= 1, "fleet quota rows present");
    assert.ok(b.allQuotas.length >= 7, "local + fleet accounts");
    assert.ok(new Set(b.allQuotas.map((a) => a.state)).size >= 3, "several enum states exercised");
    assert.ok(b.lastFleetSync && typeof b.lastFleetSync.ran_at === "number");
    assert.ok(b.timeseriesByProvider.length >= 1);
  });

  for (const p of ["/api/v1/providers", "/api/providers"]) {
    test(`GET ${p}`, async () => {
      const b = await conform(opOf(p, "get"), await fetch(`${base}${p}?range=all`, { headers: AUTH }));
      assert.ok(b.providers.length >= 3);
    });
  }

  test("GET /api/v1/summary", async () => {
    const b = await conform(opOf("/api/v1/summary", "get"), await fetch(`${base}/api/v1/summary?range=all`, { headers: AUTH }));
    assert.equal(b.summary.requests, 30);
  });

  for (const by of ["account", "device", "project", "model", "client", "day", "month", "provider", "bogus"]) {
    test(`GET /api/v1/breakdown?by=${by}`, async () => {
      const b = await conform(opOf("/api/v1/breakdown", "get"), await fetch(`${base}/api/v1/breakdown?range=all&by=${by}`, { headers: AUTH }));
      assert.ok(b.rows.length >= 1);
    });
  }

  for (const q of ["", "?groupBy=provider", "?splitProvider=1&bucket=week", "?bucket=month"]) {
    test(`GET /api/v1/timeseries${q}`, async () => {
      const b = await conform(opOf("/api/v1/timeseries", "get"), await fetch(`${base}/api/v1/timeseries${q}${q ? "&" : "?"}range=all`, { headers: AUTH }));
      assert.equal("byProvider" in b, q.includes("provider") || q.includes("splitProvider"));
    });
  }

  test("GET /api/v1/devices", async () => {
    const b = await conform(opOf("/api/v1/devices", "get"), await fetch(`${base}/api/v1/devices?range=all`, { headers: AUTH }));
    assert.ok(b.registered.some((d) => d.device_id === "dev-a"));
  });

  test("GET /api/v1/quotas", async () => {
    const b = await conform(opOf("/api/v1/quotas", "get"), await fetch(`${base}/api/v1/quotas`, { headers: AUTH }));
    assert.ok(b.accounts.some((a) => a.credits && a.credits.available_count === 2));
    assert.ok(b.accounts.some((a) => a.buckets.length === 1));
  });

  test("POST /api/v1/quotas/refresh (fresh, then debounced, then forced)", async () => {
    const op = opOf("/api/v1/quotas/refresh", "post");
    const a = await conform(op, await fetch(`${base}/api/v1/quotas/refresh`, { method: "POST", headers: JAUTH, body: "{}" }));
    assert.ok(a.sources.some((s) => s.status === "refreshed" && s.http_status === 200 && s.accounts === 3));
    assert.ok(a.sources.some((s) => s.status === "offline"));
    const b = await conform(op, await fetch(`${base}/api/v1/quotas/refresh`, { method: "POST", headers: JAUTH }));
    assert.equal(b.debounced, true);
    const c = await conform(op, await fetch(`${base}/api/v1/quotas/refresh?force=1`, { method: "POST", headers: JAUTH, body: '{"force":true}' }));
    assert.equal(c.debounced, undefined);
  });

  for (const p of ["/api/v1/rescan", "/api/v1/sync-fleet"]) {
    test(`POST ${p}`, async () => {
      const b = await conform(opOf(p, "post"), await fetch(`${base}${p}`, { method: "POST", headers: JAUTH, body: '{"full":false}' }));
      assert.equal(typeof b.report.ran_at, "number");
    });
  }

  test("GET /api/v1/onboarding", async () => {
    const b = await conform(opOf("/api/v1/onboarding", "get"), await fetch(`${base}/api/v1/onboarding`, { headers: AUTH }));
    assert.equal(b.installCommand.includes(TOKEN), false);
  });

  test("GET /api/v1/export.json (default + limit)", async () => {
    const op = opOf("/api/v1/export.json", "get");
    const a = await conform(op, await fetch(`${base}/api/v1/export.json?range=all`, { headers: AUTH }));
    assert.equal(a.count, 30);
    const b = await conform(op, await fetch(`${base}/api/v1/export.json?range=all&limit=5`, { headers: AUTH }));
    assert.equal(b.rows.length, 5);
  });

  test("GET /api/v1/export.csv header matches the documented example", async () => {
    const op = opOf("/api/v1/export.csv", "get");
    const text = await conform(op, await fetch(`${base}/api/v1/export.csv?range=all`, { headers: AUTH }));
    const header = op.responses["200"].content["text/csv"].example.trim();
    assert.equal(text.split("\n")[0], header);
    assert.equal(text.trim().split("\n").length, 31);
  });

  for (const p of ["/api/v1/ingest", "/api/v1/events/ingest"]) {
    test(`POST ${p}`, async () => {
      const b = await conform(
        opOf(p, "post"),
        await fetch(`${base}${p}`, { method: "POST", headers: JAUTH, body: JSON.stringify({ events: [{ input_tokens: 0 }, { input_tokens: 5, output_tokens: 1, raw_model: "claude-opus-5-5", request_id: `alias-${p}` }] }) }),
      );
      assert.deepEqual([b.accepted, b.skipped], [1, 1]);
    });
  }

  test("POST /api/v1/quotas/ingest (snapshot replaces)", async () => {
    const b = await conform(
      opOf("/api/v1/quotas/ingest", "post"),
      await fetch(`${base}/api/v1/quotas/ingest`, { method: "POST", headers: JAUTH, body: JSON.stringify({ device: { device_id: "snap-dev" }, snapshot: true, accounts: [{ provider: "codex", account_id: "snap@example.com" }, null] }) }),
    );
    assert.deepEqual([b.accepted, b.skipped], [1, 1]);
  });

  for (const p of ["/healthz", "/health"]) {
    test(`GET ${p}`, async () => {
      await conform(opOf(p, "get"), await fetch(`${base}${p}`));
    });
  }

  test("auth flow: status -> login -> status(cookie) -> one-time-code -> redeem -> logout", async () => {
    const st = await conform(opOf("/api/auth/status", "get"), await fetch(`${base}/api/auth/status`));
    assert.equal(st.authenticated, false);
    assert.equal(st.role, null);
    const lr = await fetch(`${base}/api/auth/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ token: TOKEN }) });
    const cookie = lr.headers.get("set-cookie").split(";")[0];
    const lb = await conform(opOf("/api/auth/login", "post"), lr);
    assert.equal(lb.role, "admin");
    const st2 = await conform(opOf("/api/auth/status", "get"), await fetch(`${base}/api/auth/status`, { headers: { Cookie: cookie } }));
    assert.equal(st2.authenticated, true);
    assert.equal(st2.role, "admin");
    await conform(opOf("/api/v1/summary", "get"), await fetch(`${base}/api/v1/summary`, { headers: { Cookie: cookie } }), "cookie auth");
    const otc = await conform(
      opOf("/api/auth/one-time-code", "post"),
      await fetch(`${base}/api/auth/one-time-code`, { method: "POST", headers: JAUTH, body: "{}" }),
    );
    assert.equal(otc.expiresInSec, 30);
    const rd = await fetch(`${base}${otc.redeemPath}`, { redirect: "manual" });
    assert.equal(rd.status, 302);
    assert.equal(rd.headers.get("location"), "/#tab=workspace");
    await conform(opOf("/api/auth/redeem", "get"), rd, "redeem 302");
    const replay = await fetch(`${base}${otc.redeemPath}`, { redirect: "manual" });
    assert.equal(replay.status, 401);
    await conform(opOf("/api/auth/redeem", "get"), replay, "redeem 401 replay");
    await conform(opOf("/api/auth/logout", "post"), await fetch(`${base}/api/auth/logout`, { method: "POST" }));
  });

  test("GET /plugin/{name}, /install.sh, /, /ui/{asset}", async () => {
    await conform(opOf("/plugin/{name}", "get"), await fetch(`${base}/plugin/plugin.json`, { headers: AUTH }));
    await conform(opOf("/install.sh", "get"), await fetch(`${base}/install.sh`));
    await conform(opOf("/", "get"), await fetch(`${base}/`));
    await conform(opOf("/ui/{asset}", "get"), await fetch(`${base}/ui/app.js`));
    await conform(opOf("/ui/{asset}", "get"), await fetch(`${base}/ui/missing.js`), "404 asset");
    await conform(opOf("/plugin/{name}", "get"), await fetch(`${base}/plugin/nope`, { headers: AUTH }), "404 plugin");
  });
});

// ---------------------------------------------------------------------------------------------
describe("live responses conform: documented error envelopes", () => {
  const concrete = (p) => p.replace("{name}", "plugin.json").replace("{asset}", "app.js").replace("{id}", "deadbeef");
  for (const { path: p, method, op } of ops()) {
    const sec = op.security ?? SPEC.security;
    if (!sec.length) continue;
    test(`401 ${method.toUpperCase()} ${p}`, async () => {
      const res = await fetch(base + concrete(p), { method: method.toUpperCase(), headers: { Authorization: "Bearer wrong-wrong-wrong-wrong" }, body: method === "get" ? undefined : "{}" });
      assert.equal(res.status, 401);
      const b = await conform(op, res, `401 ${p}`);
      assert.equal(b.error, "unauthorized");
    });
  }

  test("405 + Allow for wrong methods (documented MethodNotAllowed)", async () => {
    for (const [p, m, doc] of [
      ["/healthz", "POST", "get"],
      ["/api/auth/login", "GET", "post"],
      ["/api/v1/quotas", "DELETE", "get"],
      ["/api/v1/quotas/refresh", "GET", "post"],
      ["/api/v1/export.csv", "PUT", "get"],
    ]) {
      const res = await fetch(base + p, { method: m, headers: AUTH });
      assert.equal(res.status, 405, `${m} ${p}`);
      await conform(opOf(p, doc), res, `405 ${p}`);
    }
  });

  test("400 for malformed / non-object JSON (documented BadRequest)", async () => {
    for (const [p, body] of [
      ["/api/v1/ingest", "{"],
      ["/api/v1/events/ingest", "[]"],
      ["/api/v1/quotas/ingest", "null"],
      ["/api/v1/rescan", "7"],
    ]) {
      const res = await fetch(base + p, { method: "POST", headers: JAUTH, body });
      assert.equal(res.status, 400, p);
      await conform(opOf(p, "post"), res, `400 ${p}`);
    }
    const big = await fetch(`${base}/api/v1/ingest`, { method: "POST", headers: JAUTH, body: JSON.stringify({ events: Array(5001).fill({}) }) });
    assert.equal(big.status, 400);
    assert.equal((await conform(opOf("/api/v1/ingest", "post"), big)).error, "batch_too_large_max_5000");
  });

  test("413 for oversized bodies (documented PayloadTooLarge)", async () => {
    const postRaw = (p, bodyStr) =>
      new Promise((resolve, reject) => {
        const u = new URL(base + p);
        const buf = Buffer.from(bodyStr, "utf8");
        let settled = false;
        const req = http.request(
          {
            hostname: u.hostname,
            port: u.port,
            path: u.pathname + u.search,
            method: "POST",
            headers: { ...JAUTH, "Content-Length": buf.length },
          },
          (res) => {
            const chunks = [];
            res.on("data", (c) => chunks.push(c));
            res.on("end", () => {
              if (settled) return;
              settled = true;
              const headers = new Headers();
              for (const [k, v] of Object.entries(res.headers)) {
                if (v !== undefined) headers.set(k, Array.isArray(v) ? v.join(", ") : String(v));
              }
              resolve(new Response(Buffer.concat(chunks), { status: res.statusCode || 0, headers }));
            });
          },
        );
        // Server intentionally sends 413 + Connection: close immediately on oversized Content-Length,
        // which can trigger write-side ECONNRESET/EPIPE while a >1 MiB body is still being written.
        req.on("error", (err) => {
          if (settled || err?.code === "ECONNRESET" || err?.code === "EPIPE") return;
          settled = true;
          reject(err);
        });
        req.end(buf);
      });
    for (const [p, size] of [
      ["/api/v1/quotas/refresh", 20 * 1024],
      ["/api/v1/rescan", 20 * 1024],
      ["/api/v1/quotas/ingest", 1100 * 1024],
    ]) {
      const res = await postRaw(p, JSON.stringify({ pad: "x".repeat(size) }));
      assert.equal(res.status, 413, p);
      await conform(opOf(p, "post"), res, `413 ${p}`);
    }
  });

  test("404 for unknown routes uses the Error envelope", async () => {
    const res = await fetch(`${base}/api/v1/nope`, { headers: AUTH });
    assert.equal(res.status, 404);
    assert.deepEqual(V.validate({ $ref: "#/components/schemas/Error" }, await res.json()), []);
  });

  test("429 for login brute force (documented TooManyRequests)", async () => {
    let last;
    for (let i = 0; i < 16; i++) last = await fetch(`${base}/api/auth/login`, { method: "POST", body: '{"token":"x"}' });
    assert.equal(last.status, 429);
    await conform(opOf("/api/auth/login", "post"), last, "429 login");
  });
});
