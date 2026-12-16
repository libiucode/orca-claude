// Shared boot harness for the UI suites: fixtures, scripted fetch, fake clock, visibility.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Document, Event, documentFromHtml, installGlobals } from "./mini-dom.mjs";
import { pricingCatalog, pricingFor } from "../../src/pricing.mjs";

/** The real /api/v1/pricing body for a "model@provider,…" list (same code as the server). */
export function pricingBody(q) {
  const models = {};
  for (const item of String(q.get("models") || "").split(",")) {
    const at = item.lastIndexOf("@");
    const m = at > 0 ? item.slice(0, at) : item;
    if (m) models[m] = pricingFor(m, at > 0 ? item.slice(at + 1) : "");
  }
  return { ok: true, unit: "usd_per_1m_tokens", catalog: pricingCatalog(), models };
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const UI = path.join(__dirname, "..", "..", "src", "ui");
export const HTML = fs.readFileSync(path.join(UI, "index.html"), "utf8");

export const XSS = `<img src=x onerror="alert(1)"><script>alert(2)</script>`;
// 2026-12-15 01:30 UTC == 09:30 China Standard Time.
export const SERVER_TIME = Date.UTC(2026, 11, 15, 1, 30);
export const NOW_HOUR = 9;

/**
 * Deterministic timer source injected as globalThis.__CUH_CLOCK__ (the app's auto-refresh seam).
 * advance(ms) fires due timers in order and flushes microtasks between them.
 */
export function createFakeClock(start = 1_000_000) {
  let t = start;
  let seq = 0;
  const timers = new Map();
  const clock = {
    now: () => t,
    setTimeout(fn, ms) {
      const id = ++seq;
      timers.set(id, { at: t + Math.max(0, Number(ms) || 0), fn });
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
    get pending() {
      return timers.size;
    },
    /** Delay (ms from now) of the earliest pending timer, or null. */
    nextDelay() {
      let min = null;
      for (const x of timers.values()) if (min == null || x.at < min) min = x.at;
      return min == null ? null : min - t;
    },
    async advance(ms) {
      const end = t + ms;
      for (;;) {
        let next = null;
        for (const [id, x] of timers) if (x.at <= end && (!next || x.at < next[1].at)) next = [id, x];
        if (!next) break;
        timers.delete(next[0]);
        t = next[1].at;
        next[1].fn();
        await flush();
      }
      t = end;
      await flush();
    },
  };
  return clock;
}

export const flush = async (n = 12) => {
  for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r));
};

export function withDom(fn) {
  const doc = new Document();
  doc.documentElement.appendChild(doc.body);
  const g = installGlobals(doc);
  try {
    return fn(doc);
  } finally {
    g.restore();
  }
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

export function pstat(cost, tokens, requests = 1) {
  return { requests, input_tokens: tokens / 2, output_tokens: tokens / 4, cache_read_tokens: tokens / 4, cache_write_tokens: 0, thinking_tokens: 0, total_tokens: tokens, cost_usd: cost };
}

export function hourly(map = { 2: { claude: 0.4 }, 9: { claude: 1.2, openai: 0.3 }, 14: { gemini: 0.05 } }) {
  return Array.from({ length: 24 }, (_, hour) => {
    const providers = {};
    let cost = 0;
    let tokens = 0;
    for (const [p, c] of Object.entries(map[hour] || {})) {
      providers[p] = pstat(c, Math.round(c * 100000));
      cost += c;
      tokens += providers[p].total_tokens;
    }
    return { bucket: `${String(hour).padStart(2, "0")}:00`, hour, requests: Object.keys(providers).length, total_tokens: tokens, cost_usd: cost, providers };
  });
}

export function row(key, extra = {}) {
  return {
    key,
    label: key,
    providers: ["claude"],
    input_tokens: 1000,
    output_tokens: 500,
    cache_read_tokens: 4000,
    cache_write_tokens: 100,
    thinking_tokens: 0,
    total_tokens: 5600,
    requests: 3,
    cost_usd: 1.5,
    cost_share_pct: 50,
    token_share_pct: 50,
    accounts_count: 1,
    models_count: 1,
    devices_count: 1,
    last_ts: SERVER_TIME - 60000,
    ...extra,
  };
}

export function makeDashboard(q, over = {}) {
  const range = q.get("range") || "today";
  const daily = range === "today" ? [{ bucket: "2026-12-15", providers: { claude: pstat(1.6, 160000), openai: pstat(0.3, 30000) } }] : Array.from({ length: 7 }, (_, i) => ({ bucket: `2026-12-${String(9 + i).padStart(2, "0")}`, providers: { claude: pstat(i + 1, 1000 * (i + 1)) } }));
  return {
    ok: true,
    filtersApplied: { range, provider: q.get("provider") || "", client: q.get("client") || "" },
    usdToCny: 7.25,
    serverTime: SERVER_TIME,
    summary: { cost_usd: 1.95, total_tokens: 195000, requests: 4, cache_hit_rate_pct: 42.5, active_providers: 3, active_models: 3, active_devices: 2, active_accounts: 2, last_ts: SERVER_TIME - 120000, input_tokens: 100000, output_tokens: 50000, cache_read_tokens: 40000, cache_write_tokens: 5000, thinking_tokens: 0 },
    timeseries: daily.map((d) => ({ bucket: d.bucket })),
    timeseriesByProvider: daily,
    hourlyByProvider: range === "today" || (range === "custom" && q.get("from") && q.get("from") === q.get("to")) ? hourly() : null,
    byProvider: [
      { provider: "claude", cost_usd: 1.6, total_tokens: 160000, cost_share_pct: 82, token_share_pct: 82, accounts_count: 1, models_count: 1, devices_count: 1, clients: ["claude-code"], cache_hit_rate_pct: 40, input_tokens: 1, output_tokens: 1, cache_read_tokens: 1 },
      { provider: "openai", cost_usd: 0.3, total_tokens: 30000, cost_share_pct: 15, token_share_pct: 15, accounts_count: 1, models_count: 1, devices_count: 1, clients: ["codex"], cache_hit_rate_pct: 10 },
    ],
    byClient: [row("claude-code", { providers: ["claude"] }), row("codex", { providers: ["openai"] })],
    byAccount: [row("owner@example.com", { quota: { five_hour_pct: 42, seven_day_pct: 85, env_name: "ENV_A" } }), row("x".repeat(300))],
    byModel: [row("claude-opus-5-5", { provider: "claude", pricing_match: "exact_prefix" }), row("mystery-model", { provider: "other", pricing_match: "provider_default" })],
    byDevice: [row("mac-mini", { label: "Mac mini" }), row("us-5-node-1")],
    byProject: [row("codecove"), row("a/very/long/project/" + "segment/".repeat(40))],
    filterOptions: { clients: ["claude-code", "codex", "antigravity"], devices: [{ device_id: "us-5-node-1", source_type: "us_fleet" }], registeredDevices: [] },
    allQuotas: [
      { quota_key: "us_fleet:n1", provider: "claude", group_key: "us_fleet", account_label: "fleet-1", node_name: "n1", five_hour_pct: 30, seven_day_pct: 50, state: "ok", callable: true, updated_at_ms: SERVER_TIME, buckets: [] },
      { quota_key: "codex:a", provider: "codex", group_key: "codex", account_label: "codex-a", five_hour_pct: 100, state: "cooldown", callable: false, updated_at_ms: SERVER_TIME, buckets: [] },
    ],
    quotaSummary: { total: 2, available: 1, last_refreshed_ms: SERVER_TIME },
    ...over,
  };
}

/** One redacted event row as the server returns it. */
export function eventRow(i, extra = {}) {
  return {
    id: `e${1000 - i}`,
    ts: SERVER_TIME - i * 60000,
    day_cst: "2026-12-15",
    account_id: i % 2 ? "owner@example.com" : "fleet-1",
    device_name: "Mac mini",
    source_type: "plugin",
    client: i % 3 ? "claude-code" : "codex",
    project: i % 2 ? "codecove" : "infra",
    model: i % 3 ? "claude-opus-5-5" : "gpt-5-codex",
    provider: i % 3 ? "claude" : "openai",
    input_tokens: 100 + i,
    output_tokens: 20,
    cache_read_tokens: 300,
    cache_create_5m_tokens: 50,
    cache_create_1h_tokens: 0,
    cache_write_tokens: 50,
    thinking_tokens: 0,
    total_tokens: 470 + i,
    cost_usd: 0.01 * (i + 1),
    cache_hit_rate_pct: 0,
    ...extra,
  };
}

/** Keyset-style paging over a fixture list (default 3 rows): cursor "c<index>", bad cursor → reset. */
export function eventsBody(q, list = Array.from({ length: 3 }, (_, i) => eventRow(i))) {
  const limit = Math.max(1, Math.min(200, Number(q.get("limit")) || 50));
  const raw = q.get("cursor") || "";
  const m = /^c(\d+)$/.exec(raw);
  const start = m && Number(m[1]) <= list.length ? Number(m[1]) : 0;
  const rows = list.slice(start, start + limit);
  const hasMore = start + limit < list.length;
  return { ok: true, rows, hasMore, nextCursor: hasMore ? `c${start + limit}` : null, limit, cursorReset: Boolean(raw) && !m };
}

export const res = (status, body) => ({ status, ok: status >= 200 && status < 300, json: async () => body });

/**
 * Boot app.js against index.html with a scripted fetch.
 * routes: { dashboard(q, n) -> body | Response-like | throws, refresh() -> Promise<body>, status -> body }
 */
export async function boot(opts = {}) {
  const doc = documentFromHtml(HTML);
  const calls = [];
  let dashN = 0;
  const fetchMock = async (url, init = {}) => {
    const u = new URL(url, "http://hub.test");
    calls.push({ path: u.pathname, q: u.searchParams, method: init.method || "GET" });
    if (u.pathname === "/api/auth/status") {
      if (opts.statusThrows) throw new TypeError("fetch failed");
      return res(200, opts.status ?? { authenticated: true });
    }
    if (u.pathname === "/api/v1/dashboard") {
      dashN += 1;
      if (opts.dashboard) {
        const out = await opts.dashboard(u.searchParams, dashN);
        if (out && typeof out.json === "function") return out;
        return res(200, out);
      }
      return res(200, makeDashboard(u.searchParams, opts.over));
    }
    if (u.pathname === "/api/v1/quotas/refresh") {
      const body = opts.refresh ? await opts.refresh() : { ok: true, accounts: [], summary: null, sources: [] };
      return body && typeof body.json === "function" ? body : res(200, body);
    }
    if (u.pathname === "/api/v1/timeseries") {
      if (opts.timeseries) {
        const out = await opts.timeseries(u.searchParams);
        return out && typeof out.json === "function" ? out : res(200, out);
      }
      return res(200, { ok: true, rows: defaultSeries(u.searchParams) });
    }
    if (u.pathname === "/api/v1/pricing") {
      if (opts.pricing) {
        const out = await opts.pricing(u.searchParams);
        return out && typeof out.json === "function" ? out : res(200, out);
      }
      return res(200, pricingBody(u.searchParams));
    }
    if (u.pathname === "/api/v1/events" && !opts.routes?.["/api/v1/events"]) return res(200, eventsBody(u.searchParams, opts.events));
    if (opts.routes && Object.prototype.hasOwnProperty.call(opts.routes, u.pathname)) {
      const out = await opts.routes[u.pathname](u.searchParams, init);
      return out && typeof out.json === "function" ? out : res(200, out);
    }
    if (u.pathname === "/api/auth/logout") return res(200, { ok: true });
    return res(404, { ok: false, error: "not found" });
  };
  const clock = opts.clock || createFakeClock();
  const g = installGlobals(doc, {
    __CUH_CLOCK__: clock,
    fetch: fetchMock,
    location: { search: opts.search || "", href: `http://hub.test/${opts.search || ""}`, pathname: "/", hash: "" },
    navigator: { onLine: opts.online ?? true, ...(opts.clipboard ? { clipboard: opts.clipboard } : {}) },
  });
  if (opts.prefs) globalThis.localStorage.setItem("cuh.prefs.v2", JSON.stringify(opts.prefs));
  for (const [k, v] of Object.entries(opts.storage || {})) globalThis.localStorage.setItem(k, typeof v === "string" ? v : JSON.stringify(v));
  if (opts.theme) doc.documentElement.dataset.theme = opts.theme;
  const mod = await import(`../../src/ui/app.js?boot=${Math.random().toString(36).slice(2)}`);
  await flush();
  const $ = (id) => doc.getElementById(id);
  return {
    doc,
    $,
    mod,
    calls,
    win: g.win,
    dashCalls: () => calls.filter((c) => c.path === "/api/v1/dashboard"),
    restore: g.restore,
    clock,
    /** Flip document.hidden and fire visibilitychange like a browser tab switch. */
    async setHidden(hidden) {
      doc.hidden = hidden;
      doc.dispatchEvent(new Event("visibilitychange", { bubbles: false }));
      await flush();
    },
    /** Dispatch a keydown on `el` (default: document.body) and return the event. */
    press(key, init = {}, el = doc.activeElement || doc.body) {
      const ev = new Event("keydown", { key, ...init });
      el.dispatchEvent(ev);
      return ev;
    },
    tsCalls: () => calls.filter((c) => c.path === "/api/v1/timeseries"),
    key(el, key) {
      const ev = new Event("keydown", { key });
      el.dispatchEvent(ev);
      return ev;
    },
    seg(id) {
      return $(id).querySelectorAll("button");
    },
    pick(id, label) {
      const b = $(id)
        .querySelectorAll("button")
        .find((x) => x.textContent.trim() === label);
      assert.ok(b, `${id} has option ${label}`);
      b.click();
    },
  };
}

export async function withApp(opts, fn) {
  if (typeof opts === "function") [opts, fn] = [{}, opts];
  const app = await boot(opts);
  try {
    await fn(app);
  } finally {
    // Let in-flight fetches / renders settle before the globals they use disappear.
    await flush(20);
    app.restore();
  }
}

/** Default per-row series: 24 hourly rows for bucket=hour, else 7 daily rows scaled by key length. */
export function defaultSeries(q) {
  if (q.get("bucket") === "hour") return hourly();
  const key = [...q.entries()].filter(([k]) => ["account", "model", "project", "device", "client", "provider"].includes(k)).map(([, v]) => v).join("");
  // Week buckets are Monday keys (server: date(day_cst,'-6 days','weekday 1')); 2026-12-14 is a Monday.
  const week = q.get("bucket") === "week";
  const mondays = ["2026-10-26", "2026-11-02", "2026-11-09", "2026-11-16", "2026-11-23", "2026-11-30", "2026-12-07"];
  return Array.from({ length: 7 }, (_, i) => ({ bucket: week ? mondays[i] : `2026-12-${String(9 + i).padStart(2, "0")}`, cost_usd: ((i % 3) + 1) * (key.length % 5 + 1) * 0.1, total_tokens: (i + 1) * 1000, requests: i + 1 }));
}

export function assertNoInjected(doc) {
  for (const bad of ["img", "script", "iframe", "object"]) {
    assert.ok(!doc.created.includes(bad), `no <${bad}> element was ever created`);
  }
  for (const el of doc.walk()) {
    for (const { name } of el.attributes) assert.ok(!/^on/i.test(name), `no inline handler attribute ${name} on <${el.localName}>`);
  }
}

