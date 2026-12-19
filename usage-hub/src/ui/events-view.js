// "Events" drilldown tab: redacted per-request rows from GET /api/v1/events, cursor paging,
// expandable JSON detail and a formula-safe CSV export. Pure helpers first; the renderer
// writes through h()/textContent only.
import { fmtInt, fmtPct, fmtTokens, h, providerColor, safeText } from "./format.js";
import { t } from "./i18n.js";
import { dataTable } from "./table.js";

export const EVENTS_PAGE = 50;
export const EVENTS_MAX_PAGE = 200;

/** Client-side allow-list (defence in depth: the server already strips everything else). */
export const EVENT_FIELDS = Object.freeze([
  "id", "ts", "day_cst", "account_id", "device_name", "source_type", "client", "project", "model", "provider",
  "input_tokens", "output_tokens", "cache_read_tokens", "cache_create_5m_tokens", "cache_create_1h_tokens",
  "cache_write_tokens", "thinking_tokens", "total_tokens", "cost_usd", "cache_hit_rate_pct",
]);

/** Columns of the CSV export, in order. */
export const CSV_COLUMNS = Object.freeze([
  "ts_iso", "day_cst", "account_id", "device_name", "source_type", "client", "project", "model", "provider",
  "input_tokens", "output_tokens", "cache_read_tokens", "cache_write_tokens", "thinking_tokens", "total_tokens",
  "cost_usd", "cache_hit_rate_pct",
]);

/** Keep only allow-listed fields (unknown keys, nested objects and secrets are dropped). */
export function redactEvent(r) {
  const out = {};
  if (!r || typeof r !== "object") return out;
  for (const k of EVENT_FIELDS) {
    const v = r[k];
    if (v == null) continue;
    if (typeof v === "number") out[k] = Number.isFinite(v) ? v : 0;
    else if (typeof v === "string") out[k] = v;
    else if (typeof v === "boolean") out[k] = v;
  }
  return out;
}

const n = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);

/** Cache hit rate of one event: read / (input + read + write), in percent. */
export function eventCacheHit(r) {
  const write = r?.cache_write_tokens != null ? n(r.cache_write_tokens) : n(r?.cache_create_5m_tokens) + n(r?.cache_create_1h_tokens);
  const denom = n(r?.input_tokens) + n(r?.cache_read_tokens) + write;
  return denom > 0 ? (n(r?.cache_read_tokens) / denom) * 100 : 0;
}

/** Pretty JSON of the redacted row plus the derived hit rate (what the detail view shows). */
export function eventJson(r) {
  const red = redactEvent(r);
  red.cache_hit_rate_pct = Math.round(eventCacheHit(r) * 10) / 10;
  return JSON.stringify(red, null, 2);
}

/** Query string for one page: the dashboard filters plus limit/cursor. */
export function eventsQuery(filterQs, { cursor = "", limit = EVENTS_PAGE } = {}) {
  const q = new URLSearchParams(String(filterQs || ""));
  q.delete("compare");
  q.set("limit", String(Math.max(1, Math.min(EVENTS_MAX_PAGE, Math.floor(n(limit)) || EVENTS_PAGE))));
  if (cursor) q.set("cursor", String(cursor));
  else q.delete("cursor");
  return q.toString();
}

/** Append a page, dropping ids we already hold (a retried request must never duplicate rows). */
export function mergePage(rows, page) {
  const list = Array.isArray(rows) ? [...rows] : [];
  const seen = new Set(list.map((r) => r.id));
  for (const r of Array.isArray(page) ? page : []) {
    if (!r || r.id == null || seen.has(r.id)) continue;
    seen.add(r.id);
    list.push(r);
  }
  return list;
}

/** Fresh view state. `key` is the filter string the rows belong to. */
export function emptyEvents(key = "") {
  return { key, rows: [], cursor: null, hasMore: false, state: "idle", error: "", reset: false };
}

/**
 * Fold one API response into the state. `append` = load-more; otherwise the page replaces the rows.
 * A server-side cursor reset (invalid / expired cursor) restarts from the newest rows.
 */
export function applyPage(st, body, { append = false } = {}) {
  const rows = Array.isArray(body?.rows) ? body.rows.map(redactEvent) : [];
  const restart = !append || body?.cursorReset === true;
  return {
    ...st,
    rows: restart ? mergePage([], rows) : mergePage(st.rows, rows),
    cursor: body?.hasMore && body?.nextCursor ? String(body.nextCursor) : null,
    hasMore: Boolean(body?.hasMore && body?.nextCursor),
    state: "ok",
    error: "",
    reset: append && body?.cursorReset === true,
  };
}

// ---------- CSV ----------

/**
 * One CSV cell. Text that a spreadsheet would evaluate (= + - @, or a leading tab / CR / LF)
 * is prefixed with an apostrophe; cells with separators, quotes or line breaks are quoted.
 * Finite numbers are written as-is (they cannot carry a formula).
 */
export function csvCell(v) {
  if (typeof v === "number") return Number.isFinite(v) ? String(v) : "";
  let s = v == null ? "" : String(v);
  if (/^[=+\-@\t\r\n]/.test(s) || /^\s+[=+\-@]/.test(s)) s = `'${s}`;
  if (/[",\r\n]/.test(s) || /^\s|\s$/.test(s)) s = `"${s.replace(/"/g, '""')}"`;
  return s;
}

const isoOf = (ms) => {
  const d = new Date(n(ms));
  return Number.isNaN(d.getTime()) || !n(ms) ? "" : d.toISOString();
};

/** CSV text (CRLF line ends, UTF-8 BOM so spreadsheet apps pick the right encoding). */
export function eventsCsv(rows) {
  const lines = [CSV_COLUMNS.join(",")];
  for (const raw of Array.isArray(rows) ? rows : []) {
    const r = redactEvent(raw);
    const rec = { ...r, ts_iso: isoOf(r.ts), cache_write_tokens: r.cache_write_tokens ?? n(r.cache_create_5m_tokens) + n(r.cache_create_1h_tokens), cache_hit_rate_pct: Math.round(eventCacheHit(r) * 10) / 10 };
    lines.push(CSV_COLUMNS.map((c) => csvCell(rec[c])).join(","));
  }
  return `﻿${lines.join("\r\n")}\r\n`;
}

/** File name for the export: usage-events-<range>-<yyyymmdd-hhmm>.csv (ASCII only). */
export function csvFileName(rangeLabel, nowMs = Date.now()) {
  const d = new Date(n(nowMs) + 8 * 3600000);
  const p = (x) => String(x).padStart(2, "0");
  const stamp = `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}-${p(d.getUTCHours())}${p(d.getUTCMinutes())}`;
  const slug = String(rangeLabel || "view").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 24) || "view";
  return `usage-events-${slug}-${stamp}.csv`;
}

/** "2026-12-15 09:30:05" in China Standard Time (matches the rest of the ledger). */
export function cstStamp(ms) {
  const v = n(ms);
  if (!v) return "—";
  const d = new Date(v + 8 * 3600000);
  const p = (x) => String(x).padStart(2, "0");
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}`;
}

/** Search haystack for the drilldown filter box. */
export const eventText = (r) => [r.model, r.provider, r.account_id, r.project, r.client, r.device_name, r.day_cst].map((v) => safeText(v, "")).join(" ");

// ---------- DOM ----------

function providerKey(p) {
  const k = String(p || "");
  if (k === "codex" || k === "openai") return "openai";
  if (k === "antigravity" || k === "gemini" || k === "gemini-cli") return "gemini";
  if (k === "claude") return "claude";
  return "other";
}

const col = (def, key) => Object.defineProperty(def, "label", { enumerable: true, get: () => t(key) });

/** Column set for the events table (`money` formats USD in the active currency). */
export function eventColumns(money) {
  return [
    col({ id: "time", cls: "ev-time-col", cell: (r) => h("span", { class: "tnum ev-time" }, cstStamp(r.ts)), sort: (r) => n(r.ts), defaultDir: "desc" }, "ev.col.time"),
    col(
      {
        id: "model",
        cell: (r) => {
          const name = safeText(r.model, "—");
          return h(
            "div",
            { class: "cell-name name-cell" },
            h("span", { class: "dot", style: { background: providerColor(providerKey(r.provider)) }, "aria-hidden": "true" }),
            h("span", { class: "txt", title: safeText(r.model, "") || null }, h("span", { class: "txt-main name-main" }, name)),
          );
        },
        sort: (r) => safeText(r.model, ""),
        defaultDir: "asc",
      },
      "ev.col.model",
    ),
    col({ id: "account", cls: "ev-trunc", cell: (r) => h("span", { title: safeText(r.account_id, "") || null }, safeText(r.account_id, "—")), sort: (r) => safeText(r.account_id, ""), defaultDir: "asc" }, "ev.col.account"),
    col({ id: "project", cls: "ev-trunc", cell: (r) => h("span", { title: safeText(r.project, "") || null }, safeText(r.project, "—")), sort: (r) => safeText(r.project, ""), defaultDir: "asc" }, "ev.col.project"),
    col({ id: "tokens", align: "r", cell: (r) => fmtTokens(r.total_tokens), sort: (r) => n(r.total_tokens) }, "ev.col.tokens"),
    col({ id: "cache", align: "r", cell: (r) => fmtPct(eventCacheHit(r)), sort: (r) => eventCacheHit(r) }, "ev.col.cache"),
    col({ id: "cost", align: "r", cls: "cost", cell: (r) => money(n(r.cost_usd)), sort: (r) => n(r.cost_usd) }, "ev.col.cost"),
  ];
}

/** Detail row: cache hit rate + the full redacted JSON (in a <pre>, via textContent). */
export function eventDetail(r, tr) {
  const pre = h("pre", { class: "ev-json", tabindex: "0", "aria-label": t("ev.jsonAria") }, eventJson(r));
  return h(
    "tr",
    { class: "detail-row", id: tr._detailId },
    h(
      "td",
      { colspan: String(tr._colspan) },
      h(
        "div",
        { class: "detail ev-detail" },
        h(
          "dl",
          { class: "detail-facts" },
          h("div", {}, h("dt", {}, t("ev.hit")), h("dd", { class: "tnum" }, fmtPct(eventCacheHit(r)))),
          h("div", {}, h("dt", {}, t("ev.tokens")), h("dd", { class: "tnum" }, fmtInt(r.total_tokens))),
          h("div", {}, h("dt", {}, t("ev.client")), h("dd", {}, safeText(r.client, "—"))),
          h("div", {}, h("dt", {}, t("ev.device")), h("dd", {}, safeText(r.device_name, "—"))),
        ),
        h("div", { class: "detail-col" }, h("h4", {}, t("ev.json")), pre),
      ),
    ),
  );
}

/**
 * Render the tab body. ctx: { st, shown, total, money, sort, onSort, expanded:Set, onLoadMore, onExport, onRetry, q }
 * Returns an array of nodes for the drill panel.
 */
export function renderEventsPanel(ctx) {
  const { st, shown, money } = ctx;
  const parts = [];
  const bar = h(
    "div",
    { class: "ev-bar" },
    h("p", { class: "hint ev-status", role: "status", "aria-live": "polite" }, statusText(ctx)),
    h("button", { type: "button", class: "btn btn-line btn-sm", "data-ev": "csv", disabled: shown.length ? null : "", onclick: ctx.onExport }, t("ev.csv", { n: shown.length })),
  );
  parts.push(bar);
  if (st.reset) parts.push(h("p", { class: "drill-note" }, t("ev.cursorReset")));
  if (st.state === "error" && !st.rows.length) {
    parts.push(h("div", { class: "empty" }, h("strong", {}, t("ev.failed")), h("button", { type: "button", class: "btn btn-line btn-sm", "data-ev": "retry", onclick: ctx.onRetry }, t("common.retry"))));
    return parts;
  }
  if (st.state === "loading" && !st.rows.length) {
    parts.push(h("p", { class: "hint" }, t("ev.loading")));
    return parts;
  }
  if (!st.rows.length) {
    parts.push(h("div", { class: "empty" }, h("strong", {}, t("ev.none")), t("ev.noneHint")));
    return parts;
  }
  if (shown.length) {
    parts.push(
      dataTable(eventColumns(money), shown, {
        tableId: "events",
        caption: t("ev.caption"),
        sort: ctx.sort,
        onSort: ctx.onSort,
        rowKey: (r) => r.id,
        isExpanded: (k) => ctx.expanded.has(k),
        expandLabel: (r) => `${safeText(r.model, "")} ${cstStamp(r.ts)}`,
        onToggle: (r, tr, open) => {
          if (!open) {
            ctx.expanded.delete(String(r.id));
            return null;
          }
          ctx.expanded.add(String(r.id));
          return eventDetail(r, tr);
        },
      }),
    );
  }
  if (st.hasMore || st.state === "loading" || st.state === "error") {
    parts.push(
      h(
        "div",
        { class: "ev-more" },
        h(
          "button",
          { type: "button", class: "btn btn-line btn-sm", "data-ev": "more", disabled: st.state === "loading" ? "" : null, "aria-busy": st.state === "loading" ? "true" : null, onclick: ctx.onLoadMore },
          st.state === "loading" ? t("ev.loading") : st.state === "error" ? t("ev.retryMore") : t("ev.more"),
        ),
      ),
    );
  }
  return parts;
}

function statusText({ st, shown, q }) {
  if (st.state === "loading" && !st.rows.length) return t("ev.loading");
  const base = st.hasMore ? t("ev.loadedMore", { n: st.rows.length }) : t("ev.loadedAll", { n: st.rows.length });
  return q ? `${base}${t("ev.matchSuffix", { n: shown.length })}` : base;
}
