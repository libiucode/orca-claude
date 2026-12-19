// Quota panel helpers: filter chips, sort orders, cap projection and the single-account
// insight view. Everything above `renderInsight` is pure (no DOM) so it is unit-testable;
// the renderer only ever writes through h()/textContent.
import { fmtPct, h, providerColor, safeText } from "./format.js";
import { t } from "./i18n.js";
import { ACCOUNT_MAX, cleanAccount } from "./urlstate.js";

export { ACCOUNT_MAX, cleanAccount };

export const QUOTA_FILTERS = ["all", "us", "local", "high"];
export const QUOTA_SORTS = ["group", "fiveHour", "todayCost"];
export const HIGH_PCT = 50;
export const GROUP_ORDER = ["us_fleet", "gemini", "codex", "claude", "other"];

const HOUR = 3600 * 1000;
const DAY = 24 * HOUR;
/** Nominal window lengths used to infer when the current window started. */
export const WINDOW_MS = Object.freeze({ five_hour: 5 * HOUR, seven_day: 7 * DAY, monthly: 30 * DAY });

/** A finite percentage in [0, 100], or null when missing/garbage. */
export function pctOf(v) {
  if (v == null || v === "") return null;
  const n = Number(v);
  if (!Number.isFinite(n)) return null;
  return Math.max(0, Math.min(100, n));
}

/** Highest utilisation across the primary windows and every bucket (null when nothing is known). */
export function accountPeak(a) {
  if (!a || typeof a !== "object") return null;
  const vals = [a.five_hour_pct, a.seven_day_pct, a.monthly_pct, ...(Array.isArray(a.buckets) ? a.buckets.map((b) => b && b.pct) : [])]
    .map(pctOf)
    .filter((v) => v != null);
  return vals.length ? Math.max(...vals) : null;
}

export const isUsFleet = (a) => (a?.group_key || "other") === "us_fleet";

/** Apply one filter chip. Unknown filter ids behave like "all". */
export function filterAccounts(list, filter = "all") {
  const rows = Array.isArray(list) ? list.filter((a) => a && typeof a === "object") : [];
  if (filter === "us") return rows.filter(isUsFleet);
  if (filter === "local") return rows.filter((a) => !isUsFleet(a));
  if (filter === "high") return rows.filter((a) => (accountPeak(a) ?? -1) >= HIGH_PCT);
  return rows;
}

/** Per-chip counts, so every chip can say how many accounts it would show. */
export function filterCounts(list) {
  return Object.fromEntries(QUOTA_FILTERS.map((f) => [f, filterAccounts(list, f).length]));
}

const num = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};
const nameOf = (a) => String(a?.account_label || a?.account_id || a?.quota_key || "");

/** Descending by a numeric getter; unknown values sink to the bottom; ties break by name (stable). */
function byDesc(get) {
  return (x, y) => {
    const a = get(x);
    const b = get(y);
    if (a == null && b == null) return nameOf(x).localeCompare(nameOf(y));
    if (a == null) return 1;
    if (b == null) return -1;
    return b - a || nameOf(x).localeCompare(nameOf(y));
  };
}

/** Sort a copy of the list. "group" keeps the server order (rendered per group by the caller). */
export function sortAccounts(list, sort = "group") {
  const rows = Array.isArray(list) ? [...list] : [];
  if (sort === "fiveHour") return rows.sort(byDesc((a) => pctOf(a.five_hour_pct)));
  if (sort === "todayCost") return rows.sort(byDesc((a) => num(a.today_cost_usd)));
  return rows;
}

/** Group accounts in panel order; unknown group keys collapse into "other". */
export function groupAccounts(list) {
  const groups = new Map();
  for (const a of Array.isArray(list) ? list : []) {
    const g = GROUP_ORDER.includes(a?.group_key) ? a.group_key : "other";
    if (!groups.has(g)) groups.set(g, []);
    groups.get(g).push(a);
  }
  return [...groups.entries()].sort(([x], [y]) => GROUP_ORDER.indexOf(x) - GROUP_ORDER.indexOf(y));
}

/** Guess a bucket's window length from its label ("5h", "weekly", "Opus 7d", CJK hour/day/week/month words). */
export function bucketWindowMs(label) {
  const s = String(label || "").toLowerCase();
  let m = s.match(/(\d+)\s*(h|hr|hrs|hour|hours)\b/) || s.match(/(\d+)\s*\u5c0f\u65f6/);
  if (m) return Number(m[1]) * HOUR || null;
  m = s.match(/(\d+)\s*(d|day|days)\b/) || s.match(/(\d+)\s*[\u5929\u65e5]/);
  if (m) return Number(m[1]) * DAY || null;
  if (/week|\u5468/.test(s)) return 7 * DAY;
  if (/month|\u6708/.test(s)) return 30 * DAY;
  if (/daily|day|\u4eca\u65e5|\u6bcf\u65e5/.test(s)) return DAY;
  return null;
}

/** All windows of an account as uniform rows: primary windows first, then buckets. */
export function windowRows(a) {
  if (!a || typeof a !== "object") return [];
  const out = [];
  const prim = [
    ["five_hour", "qi.win.fiveHour", a.five_hour_pct, a.five_hour_resets_at],
    ["seven_day", "qi.win.sevenDay", a.seven_day_pct, a.seven_day_resets_at],
    ["monthly", "qi.win.monthly", a.monthly_pct, a.monthly_resets_at],
  ];
  for (const [key, labelKey, pct, reset] of prim) {
    if (pctOf(pct) == null) continue;
    out.push({ key, labelKey, label: "", pct: pctOf(pct), resetsAt: num(reset) || 0, windowMs: WINDOW_MS[key], bucket: false });
  }
  (Array.isArray(a.buckets) ? a.buckets : []).forEach((b, i) => {
    if (!b || typeof b !== "object") return;
    out.push({ key: `bucket:${i}`, labelKey: "", label: safeText(b.label, `#${i + 1}`), pct: pctOf(b.pct), resetsAt: num(b.resets_at) || 0, windowMs: bucketWindowMs(b.label), bucket: true });
  });
  return out;
}

/**
 * Project when a window hits 100% at the average rate observed since it opened.
 * window start = reset - windowMs; rate = pct / elapsed. Returns
 *   { status: "full" }                        already at the cap
 *   { status: "hit", atMs, ratePerHour }      reaches the cap before the window resets
 *   { status: "safe", atMs|null, ratePerHour } resets first (atMs = projected cap time, may be null at 0%)
 *   { status: "unknown" }                     not enough information
 */
export function projectCap({ pct, resetsAtSec, windowMs, nowMs } = {}) {
  const p = pctOf(pct);
  if (p == null) return { status: "unknown" };
  if (p >= 100) return { status: "full" };
  const reset = Number(resetsAtSec) * 1000;
  const now = Number(nowMs);
  const span = Number(windowMs);
  if (!Number.isFinite(reset) || reset <= 0 || !Number.isFinite(now) || !Number.isFinite(span) || span <= 0) return { status: "unknown" };
  if (reset <= now) return { status: "unknown" };
  const elapsed = now - (reset - span);
  if (elapsed <= 0) return { status: "unknown" };
  if (p <= 0) return { status: "safe", atMs: null, ratePerHour: 0, resetMs: reset };
  const perMs = p / elapsed;
  const atMs = Math.round(now + (100 - p) / perMs);
  return { status: atMs < reset ? "hit" : "safe", atMs, ratePerHour: perMs * HOUR, resetMs: reset };
}

const pad = (n) => String(n).padStart(2, "0");

/** Viewer-local offset label: "UTC+8", "UTC-3:30", "UTC". */
export function fmtUtcOffset(offsetMin) {
  const m = Math.round(Number(offsetMin) || 0);
  if (!m) return "UTC";
  const a = Math.abs(m);
  return `UTC${m > 0 ? "+" : "-"}${Math.floor(a / 60)}${a % 60 ? `:${pad(a % 60)}` : ""}`;
}

/**
 * Exact wall-clock time in the viewer's zone (or an explicit offset in minutes east of UTC):
 * "2026-12-15 14:05 (UTC+8)". Returns "" for invalid input.
 */
export function fmtLocalTime(ms, offsetMin) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n <= 0) return "";
  const off = offsetMin == null ? -new Date(n).getTimezoneOffset() : Number(offsetMin) || 0;
  const d = new Date(n + off * 60000);
  if (Number.isNaN(d.getTime())) return "";
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())} (${fmtUtcOffset(off)})`;
}

/** Hours elapsed in today's China-Standard-Time day (≥ 1 minute, so a fresh day never divides by 0). */
export function cstHoursToday(nowMs) {
  const ms = (((Number(nowMs) || 0) + 8 * HOUR) % DAY + DAY) % DAY;
  return Math.max(ms, 60000) / HOUR;
}

/** Today's average spend per hour (USD) for an account, or null when unknown. */
export function burnRate(a, nowMs) {
  const c = num(a?.today_cost_usd);
  if (c == null || c < 0) return null;
  return c / cstHoursToday(nowMs);
}

/** Identifiers a usage account_id may match (the server joins quotas on id, label and aliases). */
export function accountIds(a) {
  if (!a || typeof a !== "object") return [];
  const ids = [a.account_id, a.account_label, ...(Array.isArray(a.aliases) ? a.aliases : [])].map((v) => (v == null ? "" : String(v).trim())).filter(Boolean);
  return [...new Set(ids)];
}

/** The usage account key to filter on: a byAccount row that matches, else the quota's own id. */
export function usageAccountKey(a, byAccount = []) {
  const ids = accountIds(a);
  const keys = new Set((Array.isArray(byAccount) ? byAccount : []).map((r) => (r && r.key != null ? String(r.key) : "")).filter(Boolean));
  return ids.find((id) => keys.has(id)) || ids[0] || "";
}

/**
 * Model share rows (by cost, falling back to tokens when nothing was billed). The top `max - 1`
 * models are kept; the rest fold into one "other" row so the bars stay readable.
 */
export function modelShares(rows, { max = 6 } = {}) {
  const list = (Array.isArray(rows) ? rows : []).filter((r) => r && r.key != null);
  const cost = list.reduce((s, r) => s + Math.max(0, num(r.cost_usd) || 0), 0);
  const metric = cost > 0 ? "cost" : "tokens";
  const val = (r) => Math.max(0, num(metric === "cost" ? r.cost_usd : r.total_tokens) || 0);
  const total = list.reduce((s, r) => s + val(r), 0);
  if (total <= 0) return { metric, total: 0, rows: [] };
  const sorted = [...list].sort((a, b) => val(b) - val(a) || String(a.key).localeCompare(String(b.key)));
  const keep = sorted.length > max ? sorted.slice(0, max - 1) : sorted;
  const rest = sorted.slice(keep.length);
  const out = keep.map((r) => ({ key: String(r.key), provider: r.provider || "", value: val(r), pct: (val(r) / total) * 100, other: false }));
  if (rest.length) {
    const v = rest.reduce((s, r) => s + val(r), 0);
    out.push({ key: "", provider: "other", value: v, pct: (v / total) * 100, other: true, count: rest.length });
  }
  return { metric, total, rows: out };
}

// ---------- DOM ----------

function providerKey(p) {
  const k = String(p || "");
  if (k === "codex" || k === "openai") return "openai";
  if (k === "antigravity" || k === "gemini" || k === "gemini-cli") return "gemini";
  if (k === "claude") return "claude";
  return "other";
}

/** Text for a projection result (pure aside from i18n). */
export function projectionText(p, fmtTime = fmtLocalTime) {
  if (!p || p.status === "unknown") return t("qi.proj.unknown");
  if (p.status === "full") return t("qi.proj.full");
  if (p.status === "hit") return t("qi.proj.hit", { at: fmtTime(p.atMs), rate: p.ratePerHour.toFixed(1) });
  if (!p.ratePerHour) return t("qi.proj.idle");
  return t("qi.proj.safe", { rate: p.ratePerHour.toFixed(1) });
}

/** A share-bar list (role=list) for one period; `state` is "loading" | "error" | "ok". */
export function shareList({ title, state, shares, money }) {
  const box = h("section", { class: "qi-share", "aria-label": title }, h("h4", { class: "qi-sub" }, title));
  if (state === "loading") {
    box.appendChild(h("p", { class: "hint" }, t("qi.loading")));
    return box;
  }
  if (state === "error") {
    box.appendChild(h("p", { class: "hint" }, t("qi.loadFailed")));
    return box;
  }
  if (!shares || !shares.rows.length) {
    box.appendChild(h("p", { class: "hint" }, t("qi.noUsage")));
    return box;
  }
  const list = h("ul", { class: "qi-bars", role: "list" });
  for (const r of shares.rows) {
    const name = r.other ? t("qi.otherModels", { n: r.count }) : r.key;
    const val = shares.metric === "cost" ? money(r.value) : t("qi.tokens", { n: Math.round(r.value).toLocaleString("en-US") });
    list.appendChild(
      h(
        "li",
        { class: "qi-bar" },
        h("span", { class: "qi-bar-name", title: name }, name),
        h(
          "span",
          { class: "qi-bar-track", role: "img", "aria-label": t("qi.shareAria", { name, pct: fmtPct(r.pct) }) },
          h("span", { class: "qi-bar-fill", style: { width: `${Math.max(1, Math.min(100, r.pct)).toFixed(1)}%`, background: providerColor(providerKey(r.provider)) } }),
        ),
        h("span", { class: "qi-bar-val tnum" }, `${fmtPct(r.pct)} · ${val}`),
      ),
    );
  }
  box.appendChild(list);
  box.appendChild(h("p", { class: "hint" }, t(shares.metric === "cost" ? "qi.byCost" : "qi.byTokens")));
  return box;
}

/**
 * Render the insight body for one account into `root`.
 * opts: { now, money, today: {state, shares}, range: {state, shares} | null (same as today), rangeTitle, usageKey }
 */
export function renderInsight(root, a, opts) {
  const { now, money } = opts;
  root.replaceChildren();
  const facts = h("dl", { class: "qi-facts" });
  const fact = (k, v) => facts.appendChild(h("div", {}, h("dt", {}, k), h("dd", { class: "tnum" }, v)));
  fact(t("qi.provider"), safeText(a.provider, "—"));
  if (a.plan_type) fact(t("qi.plan"), safeText(a.plan_type, "—"));
  if (a.node_name) fact(t("qi.node"), safeText(a.node_name, "—"));
  const peak = accountPeak(a);
  fact(t("qi.peak"), peak == null ? "—" : `${Math.round(peak)}%`);
  fact(t("qi.todayCost"), money(num(a.today_cost_usd) || 0));
  const br = burnRate(a, now);
  fact(t("qi.burn"), br == null ? "—" : t("qi.perHour", { v: money(br) }));
  if (a.updated_at_ms) fact(t("qi.updated"), fmtLocalTime(a.updated_at_ms));
  root.appendChild(facts);

  const rows = windowRows(a);
  const winBox = h("section", { class: "qi-windows", "aria-label": t("qi.windows") }, h("h4", { class: "qi-sub" }, t("qi.windows")));
  if (!rows.length) winBox.appendChild(h("p", { class: "hint" }, t("qi.noWindows")));
  else {
    const table = h("table", { class: "qi-table" });
    table.appendChild(
      h("thead", {}, h("tr", {}, ...["qi.col.window", "qi.col.used", "qi.col.reset", "qi.col.projection"].map((k) => h("th", { scope: "col" }, t(k))))),
    );
    const body = h("tbody");
    for (const r of rows) {
      const label = r.labelKey ? t(r.labelKey) : r.label;
      const proj = projectCap({ pct: r.pct, resetsAtSec: r.resetsAt, windowMs: r.windowMs, nowMs: now });
      body.appendChild(
        h(
          "tr",
          { "data-window": r.key, "data-proj": proj.status },
          h("th", { scope: "row" }, label),
          h("td", { class: "tnum" }, r.pct == null ? "—" : `${Math.round(r.pct)}%`),
          h("td", { class: "tnum" }, r.resetsAt ? fmtLocalTime(r.resetsAt * 1000) : "—"),
          h("td", { class: `qi-proj is-${proj.status} tnum` }, projectionText(proj)),
        ),
      );
    }
    table.appendChild(body);
    winBox.appendChild(table);
    winBox.appendChild(h("p", { class: "hint" }, t("qi.projNote")));
  }
  root.appendChild(winBox);

  const shares = h("div", { class: "qi-shares" });
  shares.appendChild(shareList({ title: t("qi.shareToday"), money, ...opts.today }));
  if (opts.range) shares.appendChild(shareList({ title: t("qi.shareRange", { range: opts.rangeTitle }), money, ...opts.range }));
  root.appendChild(shares);
  if (!opts.usageKey) root.appendChild(h("p", { class: "hint" }, t("qi.noUsageKey")));
  return root;
}
