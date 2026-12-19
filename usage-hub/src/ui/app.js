// UsageHub dashboard controller. Zero dependencies, ES modules, textContent-only rendering.
import {
  BUDGET_KEY,
  budgetLevel,
  compareSummaries,
  cstDay,
  expectedBuckets,
  fillSeries,
  fmtChange,
  parseBudgetInput,
  projectByProvider,
  projectSpend,
  rangeStartMs,
  sanitizeBudget,
} from "./analytics.js";
import { AUTO_REFRESH_OPTIONS, createAutoRefresher } from "./autorefresh.js";
import { createTrendChart, fmtHourRange } from "./chart.js";
import {
  fmtCountdown,
  fmtInt,
  fmtMoney,
  fmtPct,
  fmtRelative,
  fmtTokens,
  h,
  moneyParts,
  providerColor,
  providerMeta,
  safeText,
} from "./format.js";
import { applyPage, emptyEvents, eventText, eventsCsv, eventsQuery, csvFileName, renderEventsPanel } from "./events-view.js";
import { buildDays, createHeatmap } from "./heatmap.js";
import { applyStatic, getLang, onLangChange, resolveInitialLang, saveLang, setLang, t, tIn } from "./i18n.js";
import { allPresets, loadPresets, matchPreset, removePreset, savePresets, upsertPreset } from "./presets.js";
import { QUOTA_FILTERS, QUOTA_SORTS, filterAccounts, filterCounts, groupAccounts, renderInsight, modelShares, sortAccounts, usageAccountKey } from "./quota-insights.js";
import { buildReport } from "./report.js";
import { clampRatio, costFor, fmtSavingPct, mixTotal, renderCompareBars, sanitizeRate, simMarkdown, simulate, spanDays, tokenMix } from "./simulator.js";
import { SHORTCUTS, shortcutFor } from "./shortcuts.js";
import { buildSvgDocument, chartProviders, downloadText, readPalette, svgFileName } from "./svg-export.js";
import { sparkline } from "./sparkline.js";
import { dataTable, filterRows, nextSort } from "./table.js";
import { cleanAccount, cleanQuery, parseUrlState, serializeUrlState } from "./urlstate.js";
import { createWorkspaceController, parseHashBootstrap } from "./workspace.js";

const $ = (id) => document.getElementById(id);

/** Polite screen-reader announcement (refresh started / finished / failed). */
function announce(msg) {
  const el = $("liveStatus");
  if (el) el.textContent = msg;
}

/** An option whose label follows the active language (labels are read at render time). */
const opt = (value, key, extra = {}) =>
  Object.defineProperty({ value, ...extra }, "label", { enumerable: true, get: () => (key ? t(key) : extra.text) });

const PROVIDER_FILTERS = [
  opt("", "provider.all"),
  opt("claude", null, { text: "Claude", swatch: "claude" }),
  opt("openai", null, { text: "OpenAI", swatch: "openai" }),
  opt("gemini", null, { text: "Gemini", swatch: "gemini" }),
  opt("other", "provider.other", { swatch: "other" }),
];
const RANGES = ["today", "7d", "30d", "month", "90d", "all"].map((v) =>
  Object.defineProperty(opt(v, `range.${v}`), "title", { enumerable: true, get: () => t(`rangeTitle.${v}`) }),
);
const CURRENCIES = [opt("CNY", "currency.CNY"), opt("USD", "currency.USD")];
const CHART_TYPES = [opt("bar", "chartType.bar"), opt("line", "chartType.line")];
const REPORT_FORMATS = [opt("markdown", "reportFormat.markdown"), opt("text", "reportFormat.text")];
const METRICS = [opt("cost", "metric.cost"), opt("tokens", "metric.tokens")];
const part = (key, labelKey, color) => Object.defineProperty({ key, color }, "label", { enumerable: true, get: () => t(labelKey) });
const TOKEN_PARTS = [
  part("input_tokens", "token.input", "--t-input"),
  part("output_tokens", "token.output", "--t-output"),
  part("cache_read_tokens", "token.cacheRead", "--t-cread"),
  part("cache_write_tokens", "token.cacheWrite", "--t-cwrite"),
  part("thinking_tokens", "token.thinking", "--t-reason"),
];
const TABS = ["provider", "account", "model", "device", "project", "events"].map((id) => Object.defineProperty({ id }, "label", { enumerable: true, get: () => t(`tab.${id}`) }));
const LANG_OPTIONS = [opt("zh-CN", "lang.zh", { long: "lang.zhName" }), opt("en-US", "lang.en", { long: "lang.enName" })];
const L = (arr) => arr.join(t("list.sep"));
const CLIENT_LABELS = {
  "claude-code": "Claude Code",
  codex: "Codex",
  antigravity: "Antigravity",
  "gemini-cli": "Gemini CLI",
};

const STORE_KEY = "cuh.prefs.v2";
const prefs = Object.assign(
  { provider: "", client: "", range: "today", currency: "CNY", stripMetric: "cost", chartMetric: "cost", tab: "provider", sort: {}, autoRefresh: 60, compare: false, chartType: "bar", reportFormat: "markdown", quotaFilter: "all", quotaSort: "group", view: "dashboard" },
  readPrefs(),
);
prefs.sort = sanitizeSort(prefs.sort);
if (!AUTO_REFRESH_OPTIONS.some((o) => o.value === Number(prefs.autoRefresh))) prefs.autoRefresh = 60;
if (!TABS.some((t) => t.id === prefs.tab)) prefs.tab = "provider";
if (!CURRENCIES.some((c) => c.value === prefs.currency)) prefs.currency = "CNY";
prefs.compare = prefs.compare === true;
if (prefs.chartType !== "line") prefs.chartType = "bar";
if (prefs.reportFormat !== "text") prefs.reportFormat = "markdown";
if (!QUOTA_FILTERS.includes(prefs.quotaFilter)) prefs.quotaFilter = "all";
if (!QUOTA_SORTS.includes(prefs.quotaSort)) prefs.quotaSort = "group";
if (prefs.view !== "workspace") prefs.view = "dashboard";

// Language: ?lang= wins, then the saved choice, then zh-CN. Set before anything renders.
setLang(resolveInitialLang(currentSearch(), safeStorage()));

function safeStorage() {
  try {
    return globalThis.localStorage || null;
  } catch {
    return null;
  }
}

/** Drilldown view state that lives in the URL / memory only (never localStorage). */
const drill = { q: "", day: "", account: "", expanded: new Set(), sparkCache: new Map() };

// Deep link: URL wins over saved prefs; a bare "/" always lands on "today".
applyUrlFields(parseUrlState(currentSearch()), { initial: true });

function currentSearch() {
  try {
    return location.search || "";
  } catch {
    return "";
  }
}

function sanitizeSort(v) {
  const out = {};
  if (!v || typeof v !== "object" || Array.isArray(v)) return out;
  for (const [k, st] of Object.entries(v)) {
    if (/^[\w-]{1,40}$/.test(k) && st && typeof st.key === "string" && /^[\w-]{1,40}$/.test(st.key) && (st.dir === "asc" || st.dir === "desc")) {
      out[k] = { key: st.key, dir: st.dir };
    }
  }
  return out;
}

/**
 * Copy parsed URL fields into prefs. On the first load absent provider/client keep the saved
 * preference; on popstate absent means "cleared" so Back/Forward reproduces the link exactly.
 */
function applyUrlFields(u, { initial = false } = {}) {
  prefs.range = u.range;
  if (u.provider !== undefined) prefs.provider = u.provider;
  else if (!initial) prefs.provider = "";
  if (u.client !== undefined) prefs.client = u.client;
  else if (!initial) prefs.client = "";
  if (u.tab) prefs.tab = u.tab;
  if (u.currency) prefs.currency = u.currency;
  if (u.compare !== undefined) prefs.compare = u.compare;
  drill.q = u.q || "";
  drill.day = u.day || "";
  drill.account = cleanAccount(u.account);
}

/** Mirror the current view into the address bar (replaceState: no history spam). */
let activeView = "dashboard";
let workspaceCtl = null;

function currentHash() {
  try {
    return location.hash || "";
  } catch {
    return "";
  }
}

function viewHashFor(view) {
  return view === "workspace" ? "#tab=workspace" : "";
}

function syncUrl() {
  try {
    const qs = serializeUrlState({ ...prefs, q: drill.q, day: drill.day, account: drill.account, lang: getLang() });
    const nextHash = viewHashFor(activeView);
    const next = `${location.pathname || "/"}${qs}${nextHash}`;
    history.replaceState(null, "", next);
  } catch {}
  syncPresetSelect();
}

/** Keep the preset picker honest the moment filters change, before the reload lands. */
function syncPresetSelect() {
  const sel = document.getElementById("presetSelect");
  if (!sel) return;
  sel.value = drill.day || drill.account ? "" : matchPreset(allPresets(customPresets), currentViewState());
}
let data = null;
let firstPaint = true;
let loadSeq = 0;
let chart = null;

function readPrefs() {
  try {
    return JSON.parse(localStorage.getItem(STORE_KEY) || "{}") || {};
  } catch {
    return {};
  }
}
function savePrefs() {
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify(prefs));
  } catch {}
}

// ---------- API ----------

class AuthError extends Error {}

async function api(path, opts = {}) {
  const res = await fetch(path, { credentials: "same-origin", ...opts });
  if (res.status === 401) throw new AuthError("unauthorized");
  let body = null;
  try {
    body = await res.json();
  } catch {}
  if (!res.ok || !body || body.ok === false) {
    const err = new Error((body && body.error) || `HTTP ${res.status}`);
    err.status = res.status;
    throw err;
  }
  return body;
}

function filterQuery(extra = {}) {
  const q = new URLSearchParams();
  // A heatmap day pick overrides the range with a single CST day.
  if (drill.day) {
    q.set("range", "custom");
    q.set("from", drill.day);
    q.set("to", drill.day);
  } else q.set("range", prefs.range);
  if (prefs.provider) q.set("provider", prefs.provider);
  if (prefs.client) q.set("client", prefs.client);
  if (drill.account) q.set("account", drill.account);
  for (const [k, v] of Object.entries(extra)) q.set(k, v);
  return q.toString();
}

// ---------- Segmented controls ----------

function buildSeg(container, options, key, onChange, cls = "seg") {
  container.replaceChildren();
  const buttons = options.map((o) => {
    const b = h(
      "button",
      { type: "button", role: "radio", class: cls, "aria-checked": String(prefs[key] === o.value), tabindex: prefs[key] === o.value ? "0" : "-1" },
      o.swatch ? h("span", { class: "swatch", style: { background: providerColor(o.swatch) }, "aria-hidden": "true" }) : null,
      h("span", { class: "seg-label" }, o.label),
    );
    b.addEventListener("click", () => select(o.value));
    return b;
  });
  function select(value, focus = false) {
    // Re-picking the current range still matters while a single-day filter is active.
    if (prefs[key] === value && !(key === "range" && drill.day)) return;
    prefs[key] = value;
    savePrefs();
    buttons.forEach((b, i) => {
      const on = options[i].value === value;
      b.setAttribute("aria-checked", String(on));
      b.tabIndex = on ? 0 : -1;
      if (on && focus) b.focus();
    });
    onChange(value);
  }
  container.addEventListener("keydown", (e) => {
    const idx = options.findIndex((o) => o.value === prefs[key]);
    let next = -1;
    if (e.key === "ArrowRight" || e.key === "ArrowDown") next = (idx + 1) % options.length;
    else if (e.key === "ArrowLeft" || e.key === "ArrowUp") next = (idx - 1 + options.length) % options.length;
    else if (e.key === "Home") next = 0;
    else if (e.key === "End") next = options.length - 1;
    if (next < 0) return;
    e.preventDefault();
    select(options[next].value, true);
  });
  container.append(...buttons);
  return {
    /** Re-read option labels (after a language switch). */
    relabel() {
      buttons.forEach((b, i) => {
        const lab = b.querySelector(".seg-label");
        if (lab) lab.textContent = options[i].label;
      });
    },
    /** Re-sync checked state from prefs (after popstate). */
    sync() {
      buttons.forEach((b, i) => {
        const on = options[i].value === prefs[key];
        b.setAttribute("aria-checked", String(on));
        b.tabIndex = on ? 0 : -1;
      });
    },
  };
}

// ---------- Rendering: ledger ----------

const cur = () => prefs.currency;
const rate = () => Number(data?.usdToCny) || 7.25;
const money = (usd, opts) => fmtMoney(usd, cur(), rate(), opts);

function renderLedger() {
  const s = data.summary;
  $("ledgerTitle").textContent = rangeTitle();
  $("dayChip").hidden = !drill.day;
  $("dayChipText").textContent = drill.day ? t("ledger.dayOnly", { day: drill.day }) : "";
  $("rangeSeg").dataset.overridden = String(Boolean(drill.day));
  $("accountChip").hidden = !drill.account;
  $("accountChipText").textContent = drill.account ? t("qi.accountOnly", { account: drill.account }) : "";
  $("accountChipText").title = drill.account || "";

  const parts = moneyParts(s.cost_usd, cur(), rate());
  const total = $("totalCost");
  total.querySelector(".cur").textContent = parts.sym;
  total.querySelector(".int").textContent = parts.int;
  total.querySelector(".dec").textContent = parts.dec;
  const other = cur() === "CNY" ? "USD" : "CNY";
  $("totalCostAlt").textContent = t("ledger.alt", { other: fmtMoney(s.cost_usd, other, rate()), providers: s.active_providers || 0, models: s.active_models || 0 });

  $("totalTokens").textContent = fmtTokens(s.total_tokens);
  $("totalTokens").title = t("ledger.tokensTitle", { n: fmtInt(s.total_tokens) });
  $("totalRequests").textContent = fmtInt(s.requests);
  $("cacheHit").textContent = fmtPct(s.cache_hit_rate_pct);

  renderProviderStrip();
  renderTokenStrip();
  renderComparison();
  renderForecast();
}

/** Short name of the active period: "今天" / "近 7 天" / a picked day. */
function rangeName() {
  return drill.day || (RANGES.find((r) => r.value === prefs.range) || RANGES[0]).label;
}

function rangeTitle() {
  if (drill.day) return t("rangeTitle.day", { day: drill.day });
  return (RANGES.find((r) => r.value === prefs.range) || RANGES[0]).title;
}

/** Bucket keys the server would emit for the active view (for zero-filling series). */
function bucketKeys(bucket, rows) {
  if (bucket === "hour") return expectedBuckets("today", data?.serverTime || Date.now(), "hour");
  if (drill.day) return [drill.day];
  const first = Array.isArray(rows) && rows.length ? String(rows[0].bucket) : undefined;
  return expectedBuckets(prefs.range, data?.serverTime || Date.now(), bucket, { fromDay: first });
}

// ---------- Comparison, projection, budgets ----------

function readBudget() {
  try {
    return sanitizeBudget(JSON.parse(localStorage.getItem(BUDGET_KEY) || "null"));
  } catch {
    return sanitizeBudget(null);
  }
}
function writeBudget(b) {
  try {
    if (!b.daily && !b.monthly) localStorage.removeItem(BUDGET_KEY);
    else localStorage.setItem(BUDGET_KEY, JSON.stringify(b));
  } catch {}
}
let budget = readBudget();
/** Last announced level per period, so auto refresh does not repeat the same alert. */
const budgetAnnounced = { day: "none", month: "none" };
const LEVEL_RANK = { none: 0, ok: 1, warn: 2, over: 3 };
const ARROW = { up: "▲", down: "▼", new: "▲", flat: "=", none: "" };

/** Tone for colouring: more spend is "bad", better cache hit is "good"; volume is neutral. */
function toneOf(metric, dir) {
  if (dir === "flat" || dir === "none") return "flat";
  const up = dir === "up" || dir === "new";
  if (metric === "cost") return up ? "bad" : "good";
  if (metric === "cacheHit") return up ? "good" : "bad";
  return "neutral";
}

/** Localised name of the comparison window (the API also sends a zh-CN `label`). */
function prevLabelOf(cmp) {
  if (cmp?.labelKey && /^cmp\.prev\.[a-z]+$/.test(cmp.labelKey)) return t(cmp.labelKey, { n: cmp.labelN });
  return safeText(cmp?.label, t("cmp.prevDefault"));
}

function renderComparison() {
  const line = $("compareLine");
  const btn = $("compareBtn");
  btn.setAttribute("aria-pressed", String(prefs.compare));
  const cmp = prefs.compare ? data.comparison : undefined;
  const deltas = document.querySelectorAll("[data-delta]");
  if (!cmp) {
    deltas.forEach((d) => {
      d.hidden = true;
      d.textContent = "";
    });
    line.hidden = !prefs.compare;
    line.replaceChildren();
    if (prefs.compare) line.textContent = cmp === null || drill.day ? t("cmp.none") : t("cmp.loading");
    return;
  }
  const prev = cmp.summary || {};
  const c = compareSummaries(data.summary, prev);
  line.hidden = false;
  line.replaceChildren(
    h("span", {}, t("cmp.vs", { label: prevLabelOf(cmp) })),
    h("b", { class: "delta", "data-dir": c.cost.dir, "data-tone": toneOf("cost", c.cost.dir) }, `${ARROW[c.cost.dir]} ${fmtChange(c.cost)}`.trim()),
    h("span", { class: "muted" }, t("cmp.range", { prev: money(prev.cost_usd || 0), now: money(data.summary.cost_usd || 0) })),
  );
  const prevText = { tokens: fmtTokens(prev.total_tokens), requests: fmtInt(prev.requests), cacheHit: fmtPct(prev.cache_hit_rate_pct) };
  deltas.forEach((d) => {
    const k = d.dataset.delta;
    const ch = c[k];
    if (!ch) return;
    d.hidden = false;
    d.dataset.dir = ch.dir;
    d.dataset.tone = toneOf(k, ch.dir);
    d.textContent = `${ARROW[ch.dir]} ${fmtChange(ch)}`.trim();
    d.title = t("cmp.title", { label: prevLabelOf(cmp), value: prevText[k] });
  });
}

/** Budget alerts raised during a render; flushed after the "refreshed" message so they are not overwritten. */
let budgetAlerts = [];
function flushBudgetAlerts(prefix = "") {
  const msgs = budgetAlerts;
  budgetAlerts = [];
  if (msgs.length) announce([prefix, ...msgs].filter(Boolean).join(t("budget.sep")));
  else if (prefix) announce(prefix);
}

function renderForecast() {
  const fc = data.forecast;
  const box = $("forecastBlock");
  if (!fc || !fc.day || !fc.month) {
    box.hidden = true;
    return;
  }
  box.hidden = false;
  let worst = "none";
  for (const [kind, el, label, key] of [
    ["day", $("forecastDay"), t("fc.today"), "daily"],
    ["month", $("forecastMonth"), t("fc.month"), "monthly"],
  ]) {
    const f = fc[kind];
    const p = projectSpend(f.cost_usd, f.elapsed_ms, f.period_ms);
    const b = budget[key];
    const lv = budgetLevel(f.cost_usd, b);
    const projOver = Boolean(b) && p.projected > b;
    el.dataset.level = lv.level;
    el.dataset.projectedOver = String(projOver);
    if (LEVEL_RANK[lv.level] > LEVEL_RANK[worst]) worst = lv.level;
    const split = projectByProvider(f.byProvider, p.projected).slice(0, 3);
    const pct = lv.ratio == null ? 0 : lv.ratio * 100;
    const kids = [
      h("p", { class: "fc-label" }, t("fc.projected", { label })),
      h("p", { class: "fc-value tnum" }, money(p.projected), p.reliable ? null : h("span", { class: "fc-note" }, t("fc.lowData"))),
      h("p", { class: "fc-sub tnum" }, t(kind === "day" ? "fc.spentDay" : "fc.spentMonth", { spent: money(f.cost_usd), pct: fmtPct(p.fraction * 100, 0) })),
      b
        ? h(
            "div",
            { class: "fc-meter", role: "meter", "aria-label": t("fc.meterAria", { label }), "aria-valuemin": "0", "aria-valuemax": "100", "aria-valuenow": String(Math.round(Math.min(pct, 100))), "aria-valuetext": t("fc.meterText", { pct: fmtPct(pct, 0), budget: money(b) }) },
            h("span", { style: { width: `${Math.min(100, pct)}%` } }),
          )
        : null,
      h(
        "p",
        { class: `fc-budget tnum${b ? "" : " muted"}` },
        b ? t("fc.budgetLine", { budget: money(b), pct: fmtPct(pct, 0) }) + (lv.level === "over" ? t("fc.over") : projOver ? t("fc.willOver") : "") : t("fc.noBudget"),
      ),
      split.length ? h("p", { class: "fc-split tnum" }, split.map((x) => t("fc.split", { name: providerMeta(x.provider).label, v: money(x.projected), pct: fmtPct(x.share, 0) })).join(" · ")) : null,
    ];
    // replaceChildren() would stringify null as "null"; drop absent parts.
    el.replaceChildren(...kids.filter(Boolean));
    // Announce only when the level escalates (or resets), never on every refresh.
    const prevLv = budgetAnnounced[kind];
    if (LEVEL_RANK[lv.level] > LEVEL_RANK[prevLv] && (lv.level === "warn" || lv.level === "over")) {
      budgetAlerts.push(t("fc.alert", { label, pct: fmtPct(pct, 0) }) + (lv.level === "over" ? t("fc.alertOver") : ""));
    }
    budgetAnnounced[kind] = lv.level;
  }
  box.dataset.alert = worst;
  $("forecastBlock").closest("section")?.setAttribute("data-budget", worst);
}

function budgetToInput(usd) {
  if (!usd) return "";
  const v = prefs.currency === "CNY" ? usd * rate() : usd;
  return String(Math.round(v * 100) / 100);
}

function bindBudgetForm() {
  const form = $("budgetForm");
  const err = $("budgetError");
  const fill = () => {
    $("budgetDaily").value = budgetToInput(budget.daily);
    $("budgetMonthly").value = budgetToInput(budget.monthly);
    err.textContent = "";
  };
  $("budgetEdit").addEventListener("toggle", fill);
  form.addEventListener("submit", (e) => {
    e.preventDefault();
    const next = {};
    for (const [key, id, label] of [
      ["daily", "budgetDaily", t("budget.daily")],
      ["monthly", "budgetMonthly", t("budget.monthly")],
    ]) {
      const raw = $(id).value.trim();
      if (!raw) {
        next[key] = null;
        continue;
      }
      const usd = parseBudgetInput(raw, prefs.currency, rate());
      if (usd == null) {
        err.textContent = t("budget.invalid", { label });
        $(id).focus();
        return;
      }
      next[key] = usd;
    }
    budget = sanitizeBudget(next);
    writeBudget(budget);
    err.textContent = "";
    budgetAnnounced.day = budgetAnnounced.month = "none";
    if (data) renderForecast();
    $("budgetEdit").open = false;
    flushBudgetAlerts(budget.daily || budget.monthly ? t("budget.saved") : t("budget.cleared"));
  });
  $("budgetClear").addEventListener("click", () => {
    budget = sanitizeBudget(null);
    writeBudget(budget);
    fill();
    budgetAnnounced.day = budgetAnnounced.month = "none";
    if (data) renderForecast();
    flushBudgetAlerts(t("budget.cleared"));
  });
  fill();
}

function animateStrip(el) {
  if (!firstPaint) return;
  el.classList.add("is-drawing");
  setTimeout(() => el.classList.remove("is-drawing"), 900);
}

function renderProviderStrip() {
  const strip = $("providerStrip");
  const legend = $("providerLegend");
  strip.replaceChildren();
  legend.replaceChildren();
  strip.classList.remove("is-empty");
  const metric = prefs.stripMetric;
  const rows = (data.byProvider || []).filter((p) => (metric === "cost" ? p.cost_usd : p.total_tokens) > 0);
  if (!rows.length) {
    strip.classList.add("is-empty");
    strip.textContent = t("strip.empty");
    return;
  }
  const shareKey = metric === "cost" ? "cost_share_pct" : "token_share_pct";
  const desc = [];
  for (const p of rows) {
    const meta = providerMeta(p.provider);
    const share = Number(p[shareKey]) || 0;
    const seg = h("span", { "data-p": p.provider, style: { flex: `${Math.max(share, 0.4)} 1 0`, background: providerColor(p.provider) }, title: `${meta.long} ${fmtPct(share)}` });
    if (share >= 12) seg.appendChild(h("b", {}, `${meta.label} ${fmtPct(share, 0)}`));
    strip.appendChild(seg);
    desc.push(`${meta.label} ${fmtPct(share)}`);
    legend.appendChild(
      h(
        "li",
        {},
        h("span", { class: "key", style: { background: providerColor(p.provider) } }),
        h("span", { class: "name" }, meta.long),
        h(
          "span",
          { class: "fig" },
          h("strong", {}, money(p.cost_usd)),
          t("strip.fig", { tokens: fmtTokens(p.total_tokens), pct: fmtPct(share) }),
        ),
      ),
    );
  }
  strip.setAttribute("aria-label", t("strip.providerShare", { metric: t(metric === "cost" ? "metric.cost" : "metric.tokens"), list: L(desc) }));
  animateStrip(strip);
}

function renderTokenStrip() {
  const s = data.summary;
  const strip = $("tokenStrip");
  const legend = $("tokenLegend");
  strip.replaceChildren();
  legend.replaceChildren();
  const sum = TOKEN_PARTS.reduce((a, p) => a + (Number(s[p.key]) || 0), 0);
  const desc = [];
  for (const p of TOKEN_PARTS) {
    const v = Number(s[p.key]) || 0;
    const pct = sum > 0 ? (v / sum) * 100 : 0;
    if (v > 0) strip.appendChild(h("span", { style: { flex: `${Math.max(pct, 0.3)} 1 0`, background: `var(${p.color})` }, title: `${p.label} ${fmtPct(pct)}` }));
    desc.push(`${p.label} ${fmtPct(pct)}`);
    legend.appendChild(
      h(
        "li",
        {},
        h("span", { class: "key", style: { background: `var(${p.color})` } }),
        h("span", { class: "name" }, p.label),
        h("span", { class: "fig" }, h("strong", {}, fmtTokens(v)), t("strip.figTokens", { pct: fmtPct(pct) })),
      ),
    );
  }
  strip.setAttribute("aria-label", t("strip.tokensAria", { list: L(desc) }));
  if (sum <= 0) {
    strip.classList.add("is-empty");
  } else {
    strip.classList.remove("is-empty");
    animateStrip(strip);
  }
}

// ---------- Rendering: all callable account quotas ----------

function quotaLevel(pct, status) {
  const st = String(status || "").toLowerCase();
  if (/reject|exceed|block|limited|cool/.test(st) || Number(pct) >= 95) return "cool";
  if (/warn/.test(st) || Number(pct) >= 75) return "warn";
  return "";
}

const qstate = (key, cls) => Object.defineProperty({ cls }, "text", { enumerable: true, get: () => t(`qs.${key}`) });
const QUOTA_STATE = {
  ok: qstate("ok", ""),
  warn: qstate("warn", "warn"),
  cooldown: qstate("cooldown", "cool"),
  metered: qstate("metered", "metered"),
  pending: qstate("pending", "stale"),
  error: qstate("error", "error"),
};
const GROUP_KEYS = ["us_fleet", "gemini", "codex", "claude", "other"];
const groupLabel = (key) => (GROUP_KEYS.includes(key) ? t(`qg.${key}`) : null);

/** Legacy payloads (pre-account_quotas) only carry fleet rows: adapt them. */
function quotaAccounts() {
  if (Array.isArray(data.allQuotas)) return data.allQuotas;
  return (data.quotas || []).map((q) => {
    const peak = Math.max(Number(q.five_hour_pct) || 0, Number(q.seven_day_pct) || 0);
    return {
      quota_key: `us_fleet:${q.instance}`,
      provider: "claude",
      source: "us_fleet",
      group_key: "us_fleet",
      account_label: q.account_id,
      node_name: q.instance,
      five_hour_pct: q.five_hour_pct,
      five_hour_resets_at: q.five_hour_resets_at,
      seven_day_pct: q.seven_day_pct,
      seven_day_resets_at: q.seven_day_resets_at,
      buckets: [],
      updated_at_ms: q.updated_at,
      state: peak >= 100 ? "cooldown" : peak >= 80 ? "warn" : "ok",
      callable: peak < 100,
    };
  });
}

function fmtResetShort(resetSec, nowMs = Date.now()) {
  const sec = Number(resetSec);
  if (!sec || !Number.isFinite(sec)) return "";
  const diff = Math.round(sec - nowMs / 1000);
  if (diff <= 0) return t("cd.reset");
  const d = Math.floor(diff / 86400);
  const hr = Math.floor((diff % 86400) / 3600);
  const m = Math.floor((diff % 3600) / 60);
  if (d > 0) return t("cd.short.dh", { d, h: hr });
  if (hr > 0) return t("cd.short.hm", { h: hr, m });
  return t("cd.short.m", { m: Math.max(1, m) });
}

function meterRow(label, pct, resetAt, { bucket = false, now = Date.now() } = {}) {
  const has = pct != null && Number.isFinite(Number(pct));
  const v = has ? Math.max(0, Math.min(100, Number(pct))) : 0;
  const lv = has ? quotaLevel(v) : "";
  const fullReset = resetAt ? fmtCountdown(resetAt, now) : "";
  const shortReset = resetAt ? fmtResetShort(resetAt, now) : "";
  return h(
    "div",
    { class: bucket ? "meter meter-bucket" : "meter" },
    h("span", { class: "meter-label", title: label }, label),
    h(
      "span",
      { class: "meter-track", role: "meter", "aria-label": t("quota.used", { label }), "aria-valuemin": "0", "aria-valuemax": "100", "aria-valuenow": has ? v.toFixed(0) : null },
      h("span", { class: `meter-fill ${lv}`.trim(), style: { width: `${v}%` }, "data-meter": "1" }),
    ),
    h("span", { class: "meter-val tnum" }, has ? `${Math.round(v)}%` : "—"),
    resetAt
      ? h("span", { class: "meter-reset tnum", "data-reset": String(resetAt), "data-reset-short": "1", title: fullReset || null, "aria-label": fullReset || null }, shortReset)
      : null,
  );
}

function accountMeta(a, name = "") {
  const bits = [];
  if (a.node_name && a.node_name !== name) bits.push(a.node_name);
  if (a.plan_type) bits.push(String(a.plan_type).toUpperCase() === a.plan_type ? a.plan_type : a.plan_type.replace(/^\w/, (c) => c.toUpperCase()));
  return bits.filter(Boolean).join(" · ");
}

function accountRow(a, now) {
  const st = QUOTA_STATE[a.state] || QUOTA_STATE.ok;
  const stateText = a.state === "ok" && a.stale ? t("quota.updatedAgo", { when: fmtRelative(a.updated_at_ms, now) }) : st.text;
  const stateCls = a.state === "ok" && a.stale ? "stale" : st.cls;
  const primary = [
    ["5h", a.five_hour_pct, a.five_hour_resets_at],
    ["7d", a.seven_day_pct, a.seven_day_resets_at],
    [t("quota.month"), a.monthly_pct, a.monthly_resets_at],
  ].filter(([, p]) => p != null);
  const buckets = Array.isArray(a.buckets) ? a.buckets : [];

  const body = [];
  if (a.state === "metered") {
    body.push(
      h(
        "p",
        { class: "acct-note" },
        t("quota.metered"),
        h("b", { class: "tnum" }, money(a.today_cost_usd || 0)),
        a.today_requests ? h("span", { class: "muted" }, t("quota.reqs", { n: fmtInt(a.today_requests) })) : null,
      ),
    );
  } else if (a.state === "pending") {
    body.push(h("p", { class: "acct-note muted" }, a.group_key === "us_fleet" ? t("quota.pendingFleet") : t("quota.pending")));
  } else if (a.state === "error" && a.error_message) {
    body.push(h("p", { class: "acct-note muted", title: a.error_message }, a.error_message));
  }
  if (primary.length) {
    body.push(h("div", { class: "meters" }, primary.map(([l, p, r]) => meterRow(l, p, r, { now }))));
  }
  if (buckets.length) {
    const rows = h("div", { class: "meters meters-buckets" }, buckets.map((b) => meterRow(b.label, b.pct, b.resets_at, { bucket: true, now })));
    if (primary.length) {
      const peak = Math.max(...buckets.map((b) => Number(b.pct) || 0));
      body.push(
        h(
          "details",
          { class: "buckets" },
          h("summary", {}, t("quota.buckets", { n: buckets.length }), h("span", { class: `bucket-peak ${quotaLevel(peak)}`.trim() }, t("quota.peak", { pct: Math.round(peak) }))),
          rows,
        ),
      );
    } else body.push(rows);
  }
  if (a.cooldown_until && a.cooldown_until * 1000 > now) {
    body.push(
      h(
        "p",
        { class: "acct-note cool-note" },
        a.cooldown_reason ? t("quota.coolReason", { reason: a.cooldown_reason }) : t("quota.cooling"),
        h("span", { "data-reset": String(a.cooldown_until) }, fmtCountdown(a.cooldown_until, now)),
      ),
    );
  }
  const tags = [];
  if (a.credits?.available_count != null) tags.push(h("span", { class: "tag tnum" }, t("quota.credits", { n: a.credits.available_count })));
  if (a.credits?.prepaid_balance != null) tags.push(h("span", { class: "tag tnum" }, t("quota.balance", { v: `${a.credits.currency === "USD" ? "$" : "¥"}${Number(a.credits.prepaid_balance).toFixed(2)}` })));
  if (a.state !== "metered" && Number(a.today_cost_usd) > 0) tags.push(h("span", { class: "tag tag-quiet tnum" }, t("quota.today", { v: money(a.today_cost_usd) })));

  const name = safeText(a.account_label || a.account_id, t("quota.unnamed"));
  const meta = accountMeta(a, name);
  const key = String(a.quota_key || "");
  return h(
    "li",
    { class: "node is-openable", "data-state": a.state || "ok", "data-qkey": key },
    h(
      "div",
      { class: "node-name" },
      h("span", { class: "dot", style: { background: providerColor(providerKeyFor(a.provider)) }, "aria-hidden": "true" }),
      h(
        "button",
        { type: "button", class: "node-title node-open", "data-qkey": key, "aria-haspopup": "dialog", "aria-label": t("qi.open", { name }), title: safeText(a.account_label || a.account_id, "") || null },
        name,
      ),
      meta ? h("span", { class: "node-acct", title: meta }, meta) : null,
    ),
    h("span", { class: `state ${stateCls}`.trim() }, stateText),
    body.length || tags.length ? h("div", { class: "node-body" }, body, tags.length ? h("div", { class: "tags" }, tags) : null) : null,
  );
}

function providerKeyFor(p) {
  const k = String(p || "");
  if (k === "codex" || k === "openai") return "openai";
  if (k === "antigravity" || k === "gemini" || k === "gemini-cli") return "gemini";
  if (k === "claude") return "claude";
  return "other";
}

function renderQuotas() {
  const list = $("fleetList");
  list.replaceChildren();
  const accounts = quotaAccounts();
  const summary = data.quotaSummary || null;
  const now = Date.now();
  const tally = $("quotaTally");
  tally.replaceChildren();

  if (!accounts.length) {
    const sync = data.lastFleetSync;
    list.appendChild(
      h(
        "div",
        { class: "empty" },
        h("strong", {}, t("quota.emptyTitle")),
        t("quota.emptyFleet"),
        h("code", {}, "FLEET_INSTANCES_DIR"),
        " / ",
        h("code", {}, "FLEET_STATE_DIR"),
        t("quota.emptyLocal"),
        h("code", {}, "cusage quotas --sync"),
        t("quota.emptyEnd"),
      ),
    );
    $("fleetSub").textContent = sync?.error ? t("quota.scanFailed", { err: sync.error }) : t("quota.sub");
    return;
  }

  const total = summary?.total ?? accounts.length;
  const available = summary?.available ?? accounts.filter((a) => a.callable).length;
  const cooling = accounts.filter((a) => a.state === "cooldown").length;
  const latest = summary?.last_refreshed_ms || Math.max(0, ...accounts.map((a) => Number(a.updated_at_ms) || 0));
  const fact = (k, v, cls) => h("div", { class: cls || null }, h("dt", {}, k), h("dd", { class: "tnum" }, v));
  tally.append(
    fact(t("quota.callable"), String(total)),
    fact(t("quota.available"), String(available)),
    fact(t("quota.cool"), String(cooling), cooling ? "is-cool" : null),
    fact(t("quota.lastRefresh"), latest ? fmtRelative(latest, now) : t("common.never")),
  );
  $("fleetSub").textContent = t("quota.summary", { total, available }) + (cooling ? t("quota.summaryCool", { n: cooling }) : "");

  renderQuotaControls(accounts);
  const shown = sortAccounts(filterAccounts(accounts, prefs.quotaFilter), prefs.quotaSort);
  const note = prefs.quotaFilter === "all" ? "" : t("qf.note", { shown: shown.length, total: accounts.length, n: accounts.length });
  if ($("quotaFilterNote").textContent !== note) $("quotaFilterNote").textContent = note;
  if (!shown.length) {
    const label = t(`qf.${prefs.quotaFilter}`);
    list.appendChild(
      h(
        "div",
        { class: "empty" },
        h("p", {}, t("qf.empty", { label })),
        h("button", { type: "button", class: "btn btn-line btn-sm", onclick: () => setQuotaFilter("all", { focus: true }) }, t("qf.reset")),
      ),
    );
  } else if (prefs.quotaSort !== "group") {
    const label = t(`qs.${prefs.quotaSort}`);
    list.appendChild(
      h(
        "section",
        { class: "qgroup qgroup-flat", "data-group": "sorted", "aria-label": t("qs.flatAria", { label, n: shown.length }) },
        h("ol", { class: "fleet-list" }, shown.map((a) => accountRow(a, now))),
      ),
    );
  } else {
    for (const [key, items] of groupAccounts(shown)) {
      const ok = items.filter((a) => a.callable).length;
      const label = groupLabel(key) || items[0]?.group_label || t("qg.other");
      list.appendChild(
        h(
          "section",
          { class: "qgroup", "data-group": key, "aria-label": t("quota.groupAria", { label, n: items.length }) },
          h(
            "h3",
            { class: "qgroup-head" },
            h("span", {}, label),
            h("span", { class: "qgroup-count tnum" }, t("quota.groupCount", { ok, n: items.length })),
          ),
          h("ol", { class: "fleet-list" }, items.map((a) => accountRow(a, now))),
        ),
      );
    }
  }
  if (isInsightOpen()) renderInsightBody();
}

// ---------- Quota filter / sort / insight ----------

let quotaCounts = { all: 0, us: 0, local: 0, high: 0 };
const QUOTA_FILTER_OPTS = QUOTA_FILTERS.map((v) =>
  Object.defineProperty({ value: v }, "label", { enumerable: true, get: () => t("qf.count", { label: t(`qf.${v}`), n: quotaCounts[v] ?? 0 }) }),
);

function renderQuotaControls(accounts) {
  quotaCounts = filterCounts(accounts);
  segs.quotaFilter?.relabel();
  renderQuotaSortOptions();
}

function renderQuotaSortOptions() {
  const sel = $("quotaSortSelect");
  if (!sel) return;
  sel.replaceChildren(...QUOTA_SORTS.map((v) => h("option", { value: v }, t(`qs.${v}`))));
  sel.value = prefs.quotaSort;
}

function setQuotaFilter(v, { focus = false } = {}) {
  prefs.quotaFilter = QUOTA_FILTERS.includes(v) ? v : "all";
  savePrefs();
  segs.quotaFilter?.sync();
  if (data) renderQuotas();
  if (focus) $("quotaFilterSeg").querySelectorAll("button").find((b) => b.getAttribute("aria-checked") === "true")?.focus();
}

const qi = { key: "", returnFocus: null, seq: 0, today: { state: "loading", shares: null }, range: { state: "loading", shares: null }, usageKey: "", fetchedFor: "" };
const isInsightOpen = () => !$("qiDialogWrap").hidden;
const insightAccount = () => (data ? quotaAccounts().find((a) => String(a.quota_key || "") === qi.key) : null);

function insightRangeQuery(account, today) {
  const q = new URLSearchParams({ by: "model", account });
  if (today) q.set("range", "today");
  else if (drill.day) {
    q.set("range", "custom");
    q.set("from", drill.day);
    q.set("to", drill.day);
  } else q.set("range", prefs.range);
  return q.toString();
}

async function loadInsightShares() {
  const seq = ++qi.seq;
  const key = qi.usageKey;
  const sameAsToday = !drill.day && prefs.range === "today";
  qi.today = { state: "loading", shares: null };
  qi.range = { state: "loading", shares: null };
  qi.fetchedFor = `${key}|${insightRangeQuery(key, false)}`;
  renderInsightBody();
  if (!key) {
    qi.today = qi.range = { state: "ok", shares: modelShares([]) };
    return renderInsightBody();
  }
  const get = (today) =>
    api(`/api/v1/breakdown?${insightRangeQuery(key, today)}`).then(
      (r) => ({ state: "ok", shares: modelShares(r.rows) }),
      (err) => {
        if (err instanceof AuthError) throw err;
        return { state: "error", shares: null };
      },
    );
  try {
    const [today, range] = await Promise.all([get(true), sameAsToday ? null : get(false)]);
    if (seq !== qi.seq || !isInsightOpen()) return;
    qi.today = today;
    qi.range = range || today;
    renderInsightBody();
  } catch (err) {
    if (err instanceof AuthError) {
      closeInsight();
      showLogin();
    }
  }
}

function renderInsightBody() {
  const a = insightAccount();
  if (!a) return;
  const name = safeText(a.account_label || a.account_id, t("quota.unnamed"));
  $("qiTitle").textContent = t("qi.titleFor", { name });
  const st = QUOTA_STATE[a.state] || QUOTA_STATE.ok;
  $("qiHint").textContent = t("qi.hint", { group: groupLabel(a.group_key) || safeText(a.group_label, t("qg.other")), state: st.text });
  const sameAsToday = !drill.day && prefs.range === "today";
  renderInsight($("qiBody"), a, { now: Date.now(), money, today: qi.today, range: sameAsToday ? null : qi.range, rangeTitle: rangeName(), usageKey: qi.usageKey });
  $("qiFocus").disabled = !qi.usageKey;
  $("qiFocus").setAttribute("aria-pressed", String(Boolean(qi.usageKey) && drill.account === qi.usageKey));
}

function openInsight(key) {
  if (!data || isInsightOpen() || isReportOpen() || isSimOpen()) return false;
  const a = quotaAccounts().find((x) => String(x.quota_key || "") === String(key));
  if (!a) return false;
  const back = document.activeElement;
  qi.key = String(key);
  qi.returnFocus = closePopoversForModal(back) || back;
  qi.usageKey = usageAccountKey(a, data.byAccount);
  $("qiMsg").textContent = "";
  $("qiDialogWrap").hidden = false;
  $("qiClose").focus();
  announce(t("qi.opened", { name: safeText(a.account_label || a.account_id, t("quota.unnamed")) }));
  void loadInsightShares();
  return true;
}

function closeInsight() {
  if (!isInsightOpen()) return;
  $("qiDialogWrap").hidden = true;
  qi.seq++;
  const back = qi.returnFocus;
  qi.returnFocus = null;
  // The card may have been re-rendered meanwhile: return focus to its fresh open button.
  const fresh = back?.dataset?.qkey && !back.isConnected ? $("fleetList").querySelector(`button[data-qkey="${CSS_ESC(back.dataset.qkey)}"]`) : null;
  const target = fresh || back;
  if (target && typeof target.focus === "function" && target !== document.body) target.focus();
}

/** Minimal attribute-value escape for the selector above (quota keys are [\w:.-] in practice). */
const CSS_ESC = (v) => String(v).replace(/["\\]/g, "\\$&");

function focusAccount() {
  const a = insightAccount();
  if (!a || !qi.usageKey) return;
  drill.account = qi.usageKey;
  drill.expanded.clear();
  syncUrl();
  closeInsight();
  announce(t("qi.focusDone", { name: drill.account }));
  load({ quiet: true });
}

function clearAccountFilter({ focus = false } = {}) {
  if (!drill.account) return;
  drill.account = "";
  syncUrl();
  announce(t("qi.accountCleared"));
  if (focus) $("compareBtn").focus();
  load({ quiet: true });
}

function bindInsight() {
  segs.quotaFilter = buildSeg($("quotaFilterSeg"), QUOTA_FILTER_OPTS, "quotaFilter", () => data && renderQuotas());
  renderQuotaSortOptions();
  $("quotaSortSelect").addEventListener("change", (e) => {
    prefs.quotaSort = QUOTA_SORTS.includes(e.target.value) ? e.target.value : "group";
    savePrefs();
    if (data) renderQuotas();
  });
  // Delegated: the card body opens the insight; links, buttons and <details> keep their own behaviour.
  $("fleetList").addEventListener("click", (e) => {
    const open = e.target.closest?.("button.node-open");
    if (open) return void openInsight(open.dataset.qkey);
    if (e.target.closest?.("summary, details, button, a")) return;
    const li = e.target.closest?.("li.node[data-qkey]");
    if (li) openInsight(li.dataset.qkey);
  });
  $("qiClose").addEventListener("click", closeInsight);
  $("qiFocus").addEventListener("click", focusAccount);
  $("qiDialogWrap").addEventListener("click", (e) => {
    if (e.target === $("qiDialogWrap")) closeInsight();
  });
  trapTab($("qiDialog"));
  $("accountChipClear").addEventListener("click", () => clearAccountFilter({ focus: true }));
}

const SOURCE_STATUS = ["not_configured", "offline", "timeout", "unauthorized", "error"];

export function describeRefresh(r) {
  if (r.debounced || r.coalesced) return { text: t("src.debounced"), partial: false };
  if (r.hint === "live_stream") return { text: t("src.liveStream"), partial: false };
  const accounts = r.accounts || [];
  const fleetN = accounts.filter((a) => a.group_key === "us_fleet").length;
  const localN = accounts.filter((a) => a.group_key !== "us_fleet").length;
  const live = [];
  const cached = [];
  for (const s of r.sources || []) {
    const name = t(s.kind === "fleet" ? "src.fleet" : "src.local");
    if (s.ok) {
      live.push(s.kind === "fleet" ? t("src.fleetLive", { n: s.accounts ?? fleetN }) : t("src.localLive", { n: s.accounts ?? localN }));
    } else {
      cached.push(t("src.failed", { name, status: t(`src.${SOURCE_STATUS.includes(s.status) ? s.status : "offline"}`) }));
    }
  }
  const sep = t("src.sep");
  if (live.length && !cached.length) return { text: t("src.live", { live: live.join(sep) }), partial: false };
  if (live.length) return { text: t("src.livePartial", { live: live.join(sep), cached: L(cached) }), partial: true };
  return { text: t("src.cachedOnly", { fleet: fleetN, local: localN, cached: L(cached) || t("src.noSource") }), partial: true };
}

let quotaRefreshing = false;
let authRole = "";

function applyAuthRole(role) {
  authRole = typeof role === "string" ? role : "";
  if (document?.documentElement?.dataset) {
    if (authRole) document.documentElement.dataset.authRole = authRole;
    else delete document.documentElement.dataset.authRole;
  }
  const isAdmin = !authRole || authRole === "admin";
  if (typeof document?.querySelectorAll === "function") {
    document.querySelectorAll("[data-admin-only]").forEach((el) => {
      el.hidden = !isAdmin;
    });
  }
  const canRefresh = !authRole || authRole === "admin" || authRole === "workspace";
  const qBtn = $("quotaRefreshBtn");
  if (qBtn) {
    qBtn.hidden = !canRefresh;
    qBtn.disabled = !canRefresh || quotaRefreshing;
  }
}

async function refreshQuotas() {
  if (quotaRefreshing) return;
  if (authRole && authRole !== "admin" && authRole !== "workspace") return;
  quotaRefreshing = true;
  const btn = $("quotaRefreshBtn");
  const fb = $("quotaFeedback");
  btn.disabled = true;
  btn.setAttribute("aria-busy", "true");
  $("quotaRefreshLabel").textContent = t("quota.refreshing");
  fb.className = "quota-feedback";
  fb.textContent = t("quota.requesting");
  try {
    const r = await api("/api/v1/quotas/refresh", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
    if (data) {
      data.allQuotas = r.accounts || [];
      data.quotaSummary = r.summary || null;
      data.quotas = r.fleetQuotas || data.quotas;
      renderQuotas();
    }
    const d = describeRefresh(r);
    fb.className = `quota-feedback ${d.partial ? "is-partial" : "is-ok"}`;
    fb.textContent = d.text;
    announce(t(d.partial ? "quota.donePartial" : "quota.doneFull"));
    // Pull the drilldown (account tab live-quota column) in the background, without
    // overwriting the quota announcement in the live region.
    load({ quiet: true });
  } catch (err) {
    if (err instanceof AuthError) return showLogin();
    fb.className = "quota-feedback is-error";
    fb.textContent = t("quota.failed", { err: err.message });
  } finally {
    quotaRefreshing = false;
    btn.disabled = false;
    btn.removeAttribute("aria-busy");
    $("quotaRefreshLabel").textContent = t("quota.refresh");
  }
}

function tickCountdowns() {
  const now = Date.now();
  document.querySelectorAll("[data-reset]").forEach((el) => {
    const ts = Number(el.dataset.reset);
    const full = fmtCountdown(ts, now);
    if (el.dataset.resetShort === "1") {
      el.textContent = fmtResetShort(ts, now);
      el.title = full;
      el.setAttribute("aria-label", full);
    } else {
      el.textContent = full;
    }
  });
}

// ---------- Rendering: drilldown ----------

function cacheShare(r) {
  const denom = (Number(r.input_tokens) || 0) + (Number(r.cache_read_tokens) || 0) + (Number(r.cache_write_tokens) || 0);
  return denom > 0 ? ((Number(r.cache_read_tokens) || 0) / denom) * 100 : 0;
}

function mixBar(r) {
  const sum = TOKEN_PARTS.reduce((a, p) => a + (Number(r[p.key]) || 0), 0);
  const el = h("span", { class: "mix", role: "img" });
  const desc = [];
  for (const p of TOKEN_PARTS) {
    const v = Number(r[p.key]) || 0;
    if (v <= 0 || sum <= 0) continue;
    el.appendChild(h("span", { style: { width: `${(v / sum) * 100}%`, background: `var(${p.color})` } }));
    desc.push(`${p.label} ${fmtPct((v / sum) * 100)}`);
  }
  el.setAttribute("aria-label", desc.length ? t("strip.tokensAria", { list: L(desc) }) : t("strip.noTokens"));
  el.title = desc.join("\n");
  return el;
}

function shareBar(pct) {
  const v = Math.max(0, Math.min(100, Number(pct) || 0));
  return h("span", { class: "share" }, h("span", { class: "share-track", "aria-hidden": "true" }, h("span", { class: "share-fill", style: { width: `${v}%` } })), h("span", { class: "r tnum" }, fmtPct(v)));
}

function providerTags(keys) {
  return h(
    "span",
    { class: "tags" },
    (keys || []).map((k) => h("span", { class: "tag", style: { color: providerColor(k) } }, providerMeta(k).label)),
  );
}

function clientLabel(k) {
  return CLIENT_LABELS[k] || k || t("client.unknown");
}

const costShareKey = () => (data.summary.cost_usd > 0 ? "cost_share_pct" : "token_share_pct");
const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);

/** Column definition whose header follows the active language. */
const col = (def, key = `col.${def.id}`) => Object.defineProperty(def, "label", { enumerable: true, get: () => t(key) });
const COL = {
  tokens: col({ id: "tokens", align: "r", cell: (r) => fmtTokens(r.total_tokens), sort: (r) => num(r.total_tokens) }),
  mix: col({ id: "mix", align: "r", cell: (r) => mixBar(r) }),
  cache: col({ id: "cache", align: "r", cell: (r) => fmtPct(cacheShare(r)), sort: (r) => cacheShare(r) }),
  requests: col({ id: "requests", align: "r", cls: "muted", cell: (r) => fmtInt(r.requests), sort: (r) => num(r.requests) }),
  cost: col({ id: "cost", align: "r", cls: "cost", cell: (r) => money(r.cost_usd), sort: (r) => num(r.cost_usd) }),
  share: col({ id: "share", align: "r", cell: (r) => shareBar(r[costShareKey()]), sort: (r) => num(r[costShareKey()]) }),
  last: col({ id: "last", align: "r", cls: "muted", cell: (r) => fmtRelative(r.last_ts), sort: (r) => num(r.last_ts) }),
};

function nameCell(dotColor, main, sub) {
  const text = safeText(main, t("common.unnamed"));
  const subText = sub == null || sub === "" ? "" : safeText(sub, "");
  return h(
    "div",
    { class: "cell-name" },
    dotColor ? h("span", { class: "dot", style: { background: dotColor }, "aria-hidden": "true" }) : null,
    // Long names are ellipsized by CSS; the full text stays reachable through the (attribute-only) tooltip.
    h("span", { class: "txt", title: subText ? `${text}\n${subText}` : text }, h("span", { class: "txt-main" }, text), subText ? h("span", { class: "cell-sub" }, subText) : null),
  );
}

function emptyBlock(title, body) {
  return h("div", { class: "empty" }, h("strong", {}, title), body);
}

const NO_ROWS = () => emptyBlock(t("drill.noRows"), t("drill.noRowsHint"));

/** Which /api/v1/timeseries filter a row's key maps to, per drilldown dimension. */
const DIM_PARAM = { provider: "provider", client: "client", account: "account", model: "model", device: "device", project: "project" };

function rowKeyOf(r) {
  return safeText(r?.key ?? r?.provider ?? "", "");
}

function rowName(r, dim) {
  if (dim === "provider") return providerMeta(r.provider).long;
  if (dim === "client") return clientLabel(r.key);
  return safeText(r.label || r.key, t("common.unnamed"));
}

const SEARCH_TEXT = {
  provider: (r) => [providerMeta(r.provider).long, r.provider, ...(r.clients || []).map(clientLabel)].join(" "),
  client: (r) => [clientLabel(r.key), r.key, ...(r.providers || []).map((p) => providerMeta(p).label)].join(" "),
  account: (r) => [safeText(r.label, ""), safeText(r.key, ""), safeText(r.quota?.env_name, ""), ...(r.providers || []).map((p) => providerMeta(p).label)].join(" "),
  model: (r) => [safeText(r.label, ""), safeText(r.key, ""), providerMeta(r.provider).long].join(" "),
  device: (r) => [safeText(r.label, ""), safeText(r.key, ""), r._cls?.label || "", r._cls?.sub || "", r._cls?.alt || ""].join(" "),
  project: (r) => [safeText(r.label, ""), safeText(r.key, ""), ...(r.providers || []).map((p) => providerMeta(p).label)].join(" "),
};

/** Per-render tally of rows matched by the search box (summed across a tab's tables). */
let tally = { total: 0, shown: 0 };

function onSortChange(tableId, colId, defaultDir) {
  prefs.sort[tableId] = nextSort(prefs.sort[tableId], colId, defaultDir);
  savePrefs();
  renderDrill();
  const btn = $("drillPanel")
    .querySelectorAll("button.th-sort")
    .find((b) => b.dataset.table === tableId && b.dataset.sort === colId);
  btn?.focus();
  const st = prefs.sort[tableId];
  announce(t("drill.sorted", { col: btn ? btn.querySelector("span").textContent : colId, dir: t(st.dir === "asc" ? "drill.asc" : "drill.desc") }));
}

/** Filter by the search box, then build a sortable + expandable table. */
function drillTable(tableId, dim, columns, rows, caption) {
  const all = Array.isArray(rows) ? rows : [];
  const shown = filterRows(all, drill.q, SEARCH_TEXT[dim] || ((r) => rowName(r, dim)));
  tally.total += all.length;
  tally.shown += shown.length;
  if (!shown.length) return null;
  return dataTable(columns, shown, {
    tableId,
    caption,
    sort: prefs.sort[tableId] || null,
    onSort: onSortChange,
    rowKey: rowKeyOf,
    isExpanded: (k) => drill.expanded.has(`${tableId}\u0000${k}`),
    expandLabel: (r) => rowName(r, dim),
    onToggle: (r, tr, open) => {
      const id = `${tableId}\u0000${rowKeyOf(r)}`;
      if (!open) {
        drill.expanded.delete(id);
        return null;
      }
      drill.expanded.add(id);
      return detailRow(r, tr, dim);
    },
  });
}

/** Inline detail: full token composition, cache hit, effective unit price, sparkline. */
function detailRow(r, tr, dim) {
  const sum = TOKEN_PARTS.reduce((a, p) => a + num(r[p.key]), 0);
  const bar = h("div", { class: "detail-mix", role: "img" });
  const legend = h("ul", { class: "detail-legend" });
  const desc = [];
  for (const p of TOKEN_PARTS) {
    const v = num(r[p.key]);
    const pct = sum > 0 ? (v / sum) * 100 : 0;
    if (v > 0) bar.appendChild(h("span", { style: { flex: `${Math.max(pct, 0.4)} 1 0`, background: `var(${p.color})` } }));
    desc.push(`${p.label} ${fmtPct(pct)}`);
    legend.appendChild(h("li", {}, h("span", { class: "key", style: { background: `var(${p.color})` } }), h("span", {}, p.label), h("b", { class: "tnum" }, fmtTokens(v)), h("span", { class: "muted tnum" }, fmtPct(pct))));
  }
  bar.setAttribute("aria-label", sum > 0 ? t("strip.tokensAria", { list: L(desc) }) : t("strip.noTokens"));
  if (sum <= 0) bar.classList.add("is-empty");

  const tokens = num(r.total_tokens);
  const reqs = num(r.requests);
  const perM = tokens > 0 ? money((num(r.cost_usd) / tokens) * 1e6) : "—";
  const fact = (k, v) => h("div", {}, h("dt", {}, k), h("dd", { class: "tnum" }, v));
  const spark = h("div", { class: "detail-spark", "data-spark": "1" }, h("span", { class: "muted" }, t("detail.loading")));
  const body = h(
    "div",
    { class: "detail" },
    h("div", { class: "detail-col" }, h("h4", {}, t("detail.tokens")), bar, legend),
    h(
      "dl",
      { class: "detail-facts" },
      fact(t("detail.hit"), fmtPct(cacheShare(r))),
      fact(t("detail.unit"), tokens > 0 ? t("detail.unitValue", { v: perM }) : "—"),
      fact(t("detail.avg"), reqs > 0 ? money(num(r.cost_usd) / reqs) : "—"),
      fact(t("detail.total"), t("detail.totalValue", { short: fmtTokens(tokens), full: fmtInt(tokens) })),
    ),
    h("div", { class: "detail-col" }, h("h4", {}, prefs.range === "today" ? t("detail.trendToday") : t("detail.trend")), spark),
  );
  loadSpark(r, dim, spark);
  return h("tr", { class: "detail-row", id: tr._detailId }, h("td", { colspan: String(tr._colspan) }, body));
}

function sparkBucket() {
  if (drill.day) return "hour";
  return prefs.range === "today" ? "hour" : prefs.range === "90d" || prefs.range === "all" ? "week" : "day";
}

async function loadSpark(r, dim, box) {
  const param = DIM_PARAM[dim];
  const key = rowKeyOf(r);
  if (!param || !key) {
    box.replaceChildren(h("span", { class: "muted" }, t("spark.unavailable")));
    return;
  }
  const bucket = sparkBucket();
  const q = filterQuery({ [param]: key, bucket });
  let rows = drill.sparkCache.get(q);
  if (!rows) {
    try {
      const res = await api(`/api/v1/timeseries?${q}`);
      // Zero-fill missing days / weeks so the slope reflects idle periods honestly.
      rows = fillSeries(Array.isArray(res.rows) ? res.rows : [], bucketKeys(bucket, res.rows));
      drill.sparkCache.set(q, rows);
    } catch (err) {
      if (err instanceof AuthError) return showLogin();
      box.replaceChildren(h("span", { class: "muted" }, t("spark.unavailable")));
      return;
    }
  }
  const metric = prefs.chartMetric;
  const values = rows.map((x) => (metric === "tokens" ? num(x.total_tokens) : num(x.cost_usd)));
  const peak = values.length ? Math.max(...values) : 0;
  const peakIdx = values.indexOf(peak);
  const fmt = (v) => (metric === "tokens" ? fmtTokens(v) : money(v));
  const word = t(`spark.word.${bucket === "hour" || bucket === "week" ? bucket : "day"}`, { n: values.length });
  const name = rowName(r, dim);
  const label = t("spark.label", { name, metric: t(metric === "tokens" ? "spark.metricTokens" : "spark.metricCost"), n: values.length, word, peak: fmt(peak) });
  const color = dim === "provider" ? providerColor(r.provider) : r.providers?.[0] ? providerColor(r.providers[0]) : r.provider ? providerColor(r.provider) : "var(--focus)";
  const peakAt = peakIdx >= 0 && rows[peakIdx] ? (bucket === "hour" ? fmtHourRange(rows[peakIdx].hour ?? rows[peakIdx].bucket) : safeText(rows[peakIdx].bucket, "")) : "";
  box.replaceChildren(
    sparkline(values, { label, color }),
    h("p", { class: "spark-cap muted" }, peak > 0 ? t("spark.peak", { v: fmt(peak), at: peakAt }) : t(metric === "tokens" ? "spark.noneTokens" : "spark.noneCost")),
  );
}

/** Sortable "name" column with a localised header. */
const named = (labelKey, def) => Object.defineProperty({ id: "name", defaultDir: "asc", ...def }, "label", { enumerable: true, get: () => t(labelKey) });
const providersCol = () => Object.defineProperty({ id: "providers", cell: (r) => providerTags(r.providers) }, "label", { enumerable: true, get: () => t("col.provider") });

function renderProviderTab() {
  const prov = data.byProvider || [];
  const clients = data.byClient || [];
  if (!prov.length) return [NO_ROWS()];
  const nameCol = (labelKey, fn) => Object.defineProperty({ id: "name", defaultDir: "asc", ...fn }, "label", { enumerable: true, get: () => t(labelKey) });
  return [
    drillTable(
      "provider",
      "provider",
      [
        nameCol("col.provider", {
          cell: (r) => nameCell(providerColor(r.provider), providerMeta(r.provider).long, t("sub.providerRow", { a: r.accounts_count, m: r.models_count, d: r.devices_count })),
          sort: (r) => providerMeta(r.provider).long,
        }),
        col({ id: "clients", cell: (r) => h("span", { class: "tags" }, (r.clients || []).map((c) => h("span", { class: "tag" }, clientLabel(c)))) }, "col.client"),
        COL.tokens,
        COL.mix,
        col({ id: "hit", align: "r", cell: (r) => fmtPct(r.cache_hit_rate_pct), sort: (r) => num(r.cache_hit_rate_pct) }),
        COL.cost,
        COL.share,
      ],
      prov,
      t("cap.provider"),
    ),
    h("h3", { class: "subhead" }, t("sub.clients")),
    clients.length
      ? drillTable(
          "client",
          "client",
          [
            nameCol("col.client", {
              cell: (r) => nameCell(r.providers?.[0] ? providerColor(r.providers[0]) : null, clientLabel(r.key), r.key && CLIENT_LABELS[r.key] ? r.key : null),
              sort: (r) => clientLabel(r.key),
            }),
            providersCol(),
            COL.tokens,
            COL.mix,
            COL.requests,
            COL.cost,
            COL.share,
          ],
          clients,
          t("cap.client"),
        ) || null
      : NO_ROWS(),
  ];
}

function quotaMini(q) {
  if (!q) return h("span", { class: "muted" }, "—");
  if (q.state === "metered") return h("span", { class: "quota-mini" }, h("span", {}, t("qs.metered")));
  const v = (pct) => (pct == null ? "—" : `${Math.round(Number(pct))}%`);
  const wins = [
    ["5h", q.five_hour_pct, q.five_hour_resets_at],
    ["7d", q.seven_day_pct, q.seven_day_resets_at],
    [t("quota.month"), q.monthly_pct, q.monthly_resets_at],
  ].filter(([, p], i) => p != null || i < 2);
  if (q.five_hour_pct == null && q.seven_day_pct == null && q.monthly_pct == null && Array.isArray(q.buckets) && q.buckets.length) {
    wins.length = 0;
    for (const b of q.buckets.slice(0, 2)) wins.push([b.label, b.pct, b.resets_at]);
  }
  return h(
    "span",
    { class: "quota-mini", title: wins.map(([l, , r]) => (r ? `${l} ${fmtCountdown(r)}` : "")).filter(Boolean).join("\n") || null },
    wins.map(([l, p]) => [h("span", {}, l), h("b", { class: quotaLevel(p) || null }, v(p))]),
  );
}

function quotaPeak(q) {
  if (!q || q.state === "metered") return -1;
  const vals = [q.five_hour_pct, q.seven_day_pct, q.monthly_pct, ...(Array.isArray(q.buckets) ? q.buckets.map((b) => b.pct) : [])].map(Number).filter(Number.isFinite);
  return vals.length ? Math.max(...vals) : -1;
}

function renderAccountTab() {
  const rows = data.byAccount || [];
  if (!rows.length) return [NO_ROWS()];
  return [
    drillTable(
      "account",
      "account",
      [
        named("col.account", {
          cell: (r) => nameCell(r.providers?.[0] ? providerColor(r.providers[0]) : null, r.label || r.key, r.quota?.env_name || null),
          sort: (r) => safeText(r.label || r.key, ""),
        }),
        providersCol(),
        COL.tokens,
        COL.mix,
        COL.cache,
        COL.cost,
        COL.share,
        col({ id: "quota", align: "r", cell: (r) => quotaMini(r.quota), sort: (r) => quotaPeak(r.quota) }),
      ],
      rows,
      t("cap.account"),
    ),
  ];
}

function renderModelTab() {
  const rows = data.byModel || [];
  if (!rows.length) return [NO_ROWS()];
  const anyFallback = rows.some((r) => r.pricing_match && r.pricing_match !== "exact_prefix");
  const numCol = (id, key) => col({ id, align: "r", cell: (r) => fmtTokens(r[key]), sort: (r) => num(r[key]) });
  return [
    anyFallback ? h("p", { class: "drill-note" }, t("note.fallback")) : null,
    drillTable(
      "model",
      "model",
      [
        named("col.model", {
          sort: (r) => safeText(r.label || r.key, ""),
          cell: (r) =>
            h(
              "div",
              { class: "cell-name" },
              h("span", { class: "dot", style: { background: providerColor(r.provider) }, "aria-hidden": "true" }),
              h("span", { class: "txt", title: safeText(r.key, "") }, h("span", { class: "txt-main" }, safeText(r.label || r.key, t("common.unnamed"))), h("span", { class: "cell-sub" }, providerMeta(r.provider).long)),
              r.pricing_match && r.pricing_match !== "exact_prefix" ? h("span", { class: "tag tag-warn", title: t("note.fallbackTitle") }, t("note.fallbackTag")) : null,
            ),
        }),
        numCol("input", "input_tokens"),
        numCol("output", "output_tokens"),
        numCol("cread", "cache_read_tokens"),
        col({
          id: "cwrite",
          align: "r",
          sort: (r) => num(r.cache_write_tokens),
          cell: (r) => h("span", { title: t("cw.title", { m5: fmtInt(r.cache_create_5m_tokens), h1: fmtInt(r.cache_create_1h_tokens) }) }, fmtTokens(r.cache_write_tokens)),
        }),
        numCol("thinking", "thinking_tokens"),
        COL.cost,
        COL.share,
      ],
      rows,
      t("cap.model"),
    ),
  ];
}

function deviceClass(row) {
  const opts = data.filterOptions || {};
  const meta = (opts.devices || []).find((d) => d.device_id === row.key) || {};
  const reg = (opts.registeredDevices || []).find((d) => d.device_id === row.key) || {};
  const st = String(meta.source_type || reg.source_type || "").toLowerCase();
  const plat = String(reg.platform || "").toLowerCase();
  const name = String(row.label || row.key || "").toLowerCase();
  // `alt` carries the label in the other language so a search typed in either still matches.
  const both = (key) => ({ label: t(key), alt: LANG_OPTIONS.map((o) => tIn(o.value, key)).join(" ") });
  if (st === "us_fleet" || plat.includes("docker-isolated")) return { group: "us", ...both("dev.us"), sub: st };
  if (plat.includes("darwin") || plat.includes("mac") || /mac|mbp|imac/.test(name)) return { group: "mac", ...both("dev.mac"), sub: st };
  return { group: "other", ...both("dev.other"), sub: st || plat };
}

function renderDeviceTab() {
  const rows = data.byDevice || [];
  if (!rows.length) return [NO_ROWS()];
  const groups = [
    { id: "mac", title: t("dev.mac") },
    { id: "us", title: t("dev.usGroup") },
    { id: "other", title: t("dev.other") },
  ];
  const classified = rows.map((r) => ({ ...r, _cls: deviceClass(r) }));
  const out = [];
  for (const g of groups) {
    const gr = classified.filter((r) => r._cls.group === g.id);
    if (!gr.length) continue;
    const tbl = drillTable(
      "device",
      "device",
      [
        named("col.device", { cell: (r) => nameCell(null, r.label || r.key, r._cls.sub || null), sort: (r) => safeText(r.label || r.key, "") }),
        providersCol(),
        Object.defineProperty({ id: "accounts", align: "r", cls: "muted", cell: (r) => fmtInt(r.accounts_count), sort: (r) => num(r.accounts_count) }, "label", { enumerable: true, get: () => t("col.account") }),
        COL.tokens,
        COL.mix,
        COL.cost,
        COL.share,
        COL.last,
      ],
      gr,
      t("cap.device", { group: g.title }),
    );
    if (!tbl) continue;
    const cost = gr.reduce((a, r) => a + num(r.cost_usd), 0);
    out.push(h("h3", { class: "subhead" }, t("sub.deviceGroup", { group: g.title, n: gr.length, cost: money(cost) })), tbl);
  }
  if (out[0]) out[0].style.marginTop = "6px";
  return out;
}

function renderProjectTab() {
  const rows = data.byProject || [];
  if (!rows.length) return [NO_ROWS()];
  return [
    h("p", { class: "drill-note" }, t("note.projectMerged")),
    drillTable(
      "project",
      "project",
      [
        named("col.project", { cell: (r) => nameCell(null, r.label || r.key, t("sub.projectRow", { d: r.devices_count, m: r.models_count })), sort: (r) => safeText(r.label || r.key, "") }),
        providersCol(),
        COL.tokens,
        COL.mix,
        COL.cache,
        COL.cost,
        COL.share,
        COL.last,
      ],
      rows,
      t("cap.project"),
    ),
  ];
}

const TAB_RENDER = {
  events: renderEventsTab,
  provider: renderProviderTab,
  account: renderAccountTab,
  model: renderModelTab,
  device: renderDeviceTab,
  project: renderProjectTab,
};
const TAB_COUNT = {
  events: () => ev.rows.length,
  provider: () => (data.byProvider || []).length,
  account: () => (data.byAccount || []).length,
  model: () => (data.byModel || []).length,
  device: () => (data.byDevice || []).length,
  project: () => (data.byProject || []).length,
};

let tabCtl = null;

function buildTabs() {
  const list = $("drillTabs");
  list.replaceChildren();
  const tabs = TABS.map((t, i) => {
    const b = h(
      "button",
      {
        type: "button",
        role: "tab",
        class: "tab",
        id: `tab-${t.id}`,
        "aria-controls": "drillPanel",
        "aria-selected": String(prefs.tab === t.id),
        "aria-keyshortcuts": String(i + 1),
        tabindex: prefs.tab === t.id ? "0" : "-1",
      },
      h("span", { class: "tab-label" }, t.label),
      h("span", { class: "count", "data-count": t.id }),
    );
    b.addEventListener("click", () => selectTab(t.id));
    return b;
  });
  function sync(focus = false) {
    tabs.forEach((b, i) => {
      const on = TABS[i].id === prefs.tab;
      b.setAttribute("aria-selected", String(on));
      b.tabIndex = on ? 0 : -1;
      if (on && focus) b.focus();
    });
  }
  function selectTab(id, focus = false) {
    if (!TABS.some((t) => t.id === id)) return;
    prefs.tab = id;
    savePrefs();
    sync(focus);
    syncUrl();
    renderDrill();
  }
  list.addEventListener("keydown", (e) => {
    const idx = TABS.findIndex((t) => t.id === prefs.tab);
    let next = -1;
    if (e.key === "ArrowRight") next = (idx + 1) % TABS.length;
    else if (e.key === "ArrowLeft") next = (idx - 1 + TABS.length) % TABS.length;
    else if (e.key === "Home") next = 0;
    else if (e.key === "End") next = TABS.length - 1;
    if (next < 0) return;
    e.preventDefault();
    selectTab(TABS[next].id, true);
  });
  list.append(...tabs);
  const relabel = () => tabs.forEach((b, i) => (b.querySelector(".tab-label").textContent = TABS[i].label));
  tabCtl = { select: selectTab, sync, relabel };
}

/**
 * Keyboard model for drilldown rows (rows are tabindex=-1; the panel is the tab stop):
 * ArrowUp/Down/Home/End move between rows, Enter/Space toggle the detail, ArrowRight/Left open/close it.
 */
function bindTableKeys(panel) {
  panel.addEventListener("keydown", (e) => {
    const rows = panel.querySelectorAll("tbody tr.data-row");
    if (!rows.length) return;
    const active = document.activeElement;
    const cur = rows.findIndex((r) => r === active);
    const within = cur >= 0 ? cur : rows.findIndex((r) => r.contains(active));
    if (cur >= 0 && ["Enter", " ", "Spacebar", "ArrowRight", "ArrowLeft"].includes(e.key)) {
      const tr = rows[cur];
      const table = tr.closest("table");
      if (!table?._setExpanded || !tr.hasAttribute("aria-expanded")) return;
      const open = tr.getAttribute("aria-expanded") === "true";
      const want = e.key === "ArrowRight" ? true : e.key === "ArrowLeft" ? false : !open;
      e.preventDefault();
      if (want !== open) table._setExpanded(tr, want);
      return;
    }
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) return;
    if (within < 0 && (e.key === "Home" || e.key === "End") && active !== panel) return;
    let next;
    if (e.key === "Home") next = 0;
    else if (e.key === "End") next = rows.length - 1;
    else if (e.key === "ArrowDown") next = within < 0 ? 0 : Math.min(rows.length - 1, within + 1);
    else next = within < 0 ? 0 : Math.max(0, within - 1);
    e.preventDefault();
    rows[next].focus();
  });
}

// ---------- Events tab (redacted per-request rows) ----------

let ev = emptyEvents();
let evSeq = 0;
const evExpanded = new Set();
/** The filter string events belong to (the dashboard filters, minus compare). */
const eventsKey = () => filterQuery();

/** Reset (or mark loading for load-more) synchronously; returns the request token. */
function beginEvents(append) {
  const key = eventsKey();
  if (!append || ev.key !== key) {
    ev = { ...emptyEvents(key), state: "loading" };
    evExpanded.clear();
    append = false;
  } else ev = { ...ev, state: "loading", reset: false };
  return { key, seq: ++evSeq, append, cursor: append ? ev.cursor : "" };
}

async function requestEvents({ key, seq, append, cursor }) {
  try {
    const body = await api(`/api/v1/events?${eventsQuery(key, { cursor })}`);
    if (seq !== evSeq || ev.key !== key) return;
    ev = applyPage(ev, body, { append });
    if (ev.reset) announce(t("ev.cursorReset"));
    else if (append) announce(t("ev.appended", { n: ev.rows.length }));
  } catch (err) {
    if (err instanceof AuthError) return showLogin();
    if (seq !== evSeq) return;
    ev = { ...ev, state: "error", error: safeText(err.message, "") };
    announce(t("ev.failed"));
  }
  if (prefs.tab === "events") renderDrill();
}

async function fetchEvents({ append = false } = {}) {
  const tok = beginEvents(append);
  if (prefs.tab === "events") renderDrill();
  return requestEvents(tok);
}

function loadMoreEvents() {
  if (ev.state === "loading") return;
  const btnFocused = document.activeElement?.dataset?.ev === "more";
  const before = ev.rows.length;
  return fetchEvents({ append: ev.rows.length > 0 }).then(() => {
    // Keep keyboard users in place: focus the first newly loaded row, else the button again.
    const rows = $("drillPanel").querySelectorAll("tbody tr.data-row");
    if (btnFocused) (rows[before] || $("drillPanel").querySelector('button[data-ev="more"]'))?.focus();
  });
}

function exportEventsCsv() {
  const rows = filterRows(ev.rows, drill.q, eventText);
  if (!rows.length) return;
  const text = eventsCsv(rows);
  const name = csvFileName(drill.day || prefs.range, data?.serverTime || Date.now());
  try {
    const blob = new Blob([text], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = h("a", { href: url, download: name, hidden: "" });
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 0);
    announce(t("ev.csvDone", { n: rows.length, file: name }));
  } catch {
    announce(t("ev.csvFailed"));
  }
  lastCsv = { name, text };
}
/** Last export (test seam: lets tests inspect exactly what was offered for download). */
let lastCsv = null;
export const lastEventsCsv = () => lastCsv;

function renderEventsTab() {
  // Live-linked to the dashboard filters: a changed filter string restarts from the newest rows.
  if (ev.key !== eventsKey()) void requestEvents(beginEvents(false));
  const shown = filterRows(ev.rows, drill.q, eventText);
  tally.total += ev.rows.length;
  tally.shown += shown.length;
  if (drill.q && ev.rows.length && !shown.length) return [];
  return renderEventsPanel({
    st: ev,
    shown,
    q: cleanQuery(drill.q),
    money,
    sort: prefs.sort.events || null,
    onSort: onSortChange,
    expanded: evExpanded,
    onLoadMore: () => void loadMoreEvents(),
    onExport: exportEventsCsv,
    onRetry: () => void fetchEvents(),
  });
}

function renderDrill() {
  if (!data) return;
  const panel = $("drillPanel");
  panel.setAttribute("aria-labelledby", `tab-${prefs.tab}`);
  tally = { total: 0, shown: 0 };
  let parts = (TAB_RENDER[prefs.tab] || renderProviderTab)().filter(Boolean);
  const q = cleanQuery(drill.q);
  if (q && tally.total > 0 && tally.shown === 0) {
    parts = [
      emptyBlock(
        t("drill.noMatch", { q }),
        h("span", {}, t("drill.noMatchA"), h("button", { type: "button", class: "btn btn-line btn-sm", "data-clear-search": "1", onclick: () => setQuery("", { focus: true }) }, t("drill.noMatchB")), t("drill.noMatchC")),
      ),
    ];
  } else if (q) {
    // Drop sub-headings whose table was filtered away entirely.
    parts = parts.filter((el, i) => !(el.localName === "h3" && parts[i + 1] && parts[i + 1].localName === "h3"));
    if (parts.length && parts.at(-1).localName === "h3") parts.pop();
  }
  panel.replaceChildren(...parts);
  document.querySelectorAll("[data-count]").forEach((el) => {
    const n = TAB_COUNT[el.dataset.count]?.() ?? 0;
    el.textContent = n ? String(n) : "";
  });
  const count = $("drillCount");
  if (count) count.textContent = q ? t("drill.countHit", { shown: tally.shown, total: tally.total }) : tally.total ? t("drill.count", { n: tally.total }) : "";
  const clear = $("drillSearchClear");
  if (clear) clear.hidden = !drill.q;
}

function setQuery(value, { focus = false } = {}) {
  drill.q = String(value ?? "").slice(0, 80);
  const input = $("drillSearch");
  if (input && input.value !== drill.q) input.value = drill.q;
  syncUrl();
  renderDrill();
  if (focus) input?.focus();
}

// ---------- Rendering: chrome ----------

function renderClientOptions() {
  const sel = $("clientSelect");
  const clients = data.filterOptions?.clients || [];
  const current = prefs.client;
  sel.replaceChildren(h("option", { value: "" }, t("client.all")));
  const all = new Set(clients);
  if (current) all.add(current);
  for (const c of all) {
    const o = h("option", { value: c }, clientLabel(c));
    if (c === current) o.selected = true;
    sel.appendChild(o);
  }
}

function renderSyncLine() {
  const s = data.summary;
  const parts = [];
  parts.push(s.last_ts ? t("sync.last", { when: fmtRelative(s.last_ts) }) : t("sync.none"));
  parts.push(t("sync.devices", { n: s.active_devices || 0 }));
  parts.push(t("sync.accounts", { n: s.active_accounts || 0 }));
  $("syncLine").textContent = L(parts);
}

function updateExportLinks() {
  $("exportCsv").href = `/api/v1/export.csv?${filterQuery()}`;
  $("exportJson").href = `/api/v1/export.json?${filterQuery()}`;
}

function renderAll() {
  $("fxRate").textContent = String(rate());
  document.querySelectorAll("[data-cur-sym]").forEach((el) => (el.textContent = prefs.currency === "CNY" ? "¥" : "$"));
  renderSyncLine();
  renderClientOptions();
  renderLedger();
  const hourlyView = prefs.range === "today" || Boolean(drill.day);
  const hourly = hourlyView && Array.isArray(data.hourlyByProvider) && data.hourlyByProvider.length ? data.hourlyByProvider : null;
  const bucket = hourly ? "hour" : !drill.day && (data.filtersApplied?.range === "all" || data.filtersApplied?.range === "90d") ? "week" : "day";
  const isToday = !drill.day || drill.day === cstDay(data.serverTime || Date.now());
  const nowHour = isToday ? cstHour(data.serverTime) : -1;
  const series = hourly || fillSeries(data.timeseriesByProvider || [], bucketKeys(bucket, data.timeseriesByProvider));
  chart.render({
    rows: series,
    metric: prefs.chartMetric,
    cur: cur(),
    rate: rate(),
    bucket,
    nowHour,
    type: prefs.chartType,
    dayLabel: drill.day && !isToday ? drill.day : null,
    onIsolate: (p) => announce(p ? t("trend.isolated", { name: providerMeta(p).label }) : t("trend.unisolated")),
  });
  $("trendTitle").textContent =
    bucket === "hour" ? (drill.day && !isToday ? t("trend.hourlyDay", { day: drill.day }) : t("trend.hourlyToday")) : bucket === "week" ? t("trend.weekly") : t("trend.daily");
  $("chartHelp").textContent = bucket === "hour" ? t("trend.helpHour") : t("trend.helpDay");
  renderTrendFacts(hourly, nowHour);
  renderHeatmap();
  renderPresets();
  $("printMeta").textContent = t("report.printMeta", { period: periodText(), when: fmtCst(data.serverTime) });
  renderQuotas();
  renderDrill();
  if (isSimOpen()) void refreshSim();
  firstPaint = false;
}

// ---------- Rendering: 90-day heatmap ----------

let heat = null;
const heatState = { days: null, key: "" };

function heatQuery() {
  const q = new URLSearchParams({ range: "90d", bucket: "day", groupBy: "provider" });
  if (prefs.provider) q.set("provider", prefs.provider);
  if (prefs.client) q.set("client", prefs.client);
  return q.toString();
}

async function loadHeatmap() {
  const q = heatQuery();
  const endDay = cstDay(data?.serverTime || Date.now());
  try {
    const res = await api(`/api/v1/timeseries?${q}`);
    heatState.days = buildDays(res.byProvider || res.rows || [], endDay);
    heatState.key = q;
  } catch (err) {
    if (err instanceof AuthError) return showLogin();
    heatState.days = null;
    $("heatSub").textContent = t("heat.unavailable");
    return;
  }
  renderHeatmap();
}

function renderHeatmap() {
  if (!heat || !heatState.days) return;
  const metric = prefs.chartMetric;
  heat.render({ days: heatState.days, metric, cur: cur(), rate: rate(), selected: drill.day || null });
  const val = (d) => (metric === "tokens" ? d.tokens : d.cost);
  const active = heatState.days.filter((d) => val(d) > 0);
  const total = active.reduce((a, d) => a + val(d), 0);
  const peak = active.reduce((m, d) => (!m || val(d) > val(m) ? d : m), null);
  const fmt = (v) => (metric === "tokens" ? fmtTokens(v) : money(v));
  $("heatSub").textContent = active.length
    ? t("heat.sub", { n: active.length, total: fmt(total), day: peak.day, peak: fmt(val(peak)) })
    : t("heat.subNone");
}

function setDay(day) {
  drill.day = day || "";
  syncUrl();
  announce(day ? t("heat.picked", { day }) : t("heat.unpicked"));
  load();
}

// ---------- Presets ----------

let customPresets = [];

function currentViewState() {
  return { range: prefs.range, provider: prefs.provider, client: prefs.client, tab: prefs.tab, q: drill.q };
}

function renderPresets() {
  const sel = $("presetSelect");
  const all = allPresets(customPresets);
  const groups = [
    [t("preset.builtin"), all.filter((p) => p.builtin)],
    [t("preset.mine"), all.filter((p) => !p.builtin)],
  ].filter(([, list]) => list.length);
  sel.replaceChildren(
    h("option", { value: "" }, t("preset.placeholderOption")),
    ...groups.map(([label, list]) => h("optgroup", { label }, list.map((p) => h("option", { value: p.id }, p.name)))),
  );
  syncPresetSelect();
  const list = $("presetList");
  list.replaceChildren(
    ...(customPresets.length
      ? customPresets.map((p) =>
          h(
            "li",
            { "data-preset": p.id },
            h("span", { class: "preset-name", title: p.name }, p.name),
            h("button", { type: "button", class: "btn btn-quiet btn-sm", "aria-label": t("preset.applyAria", { name: p.name }), onclick: () => applyPreset(p) }, t("preset.apply")),
            h("button", { type: "button", class: "btn btn-quiet btn-sm", "aria-label": t("preset.deleteAria", { name: p.name }), onclick: () => deletePreset(p) }, t("preset.delete")),
          ),
        )
      : [h("li", { class: "muted" }, t("preset.none"))]),
  );
}

function applyPreset(p) {
  const st = p.state;
  prefs.range = st.range;
  prefs.provider = st.provider;
  prefs.client = st.client;
  prefs.tab = st.tab;
  if (st.currency) prefs.currency = st.currency;
  drill.q = st.q || "";
  drill.day = "";
  drill.account = "";
  savePrefs();
  for (const sg of Object.values(segs)) sg?.sync();
  tabCtl?.sync();
  $("drillSearch").value = drill.q;
  closeDetails($("presetMenu"));
  syncUrl();
  announce(t("preset.applied", { name: p.name }));
  load();
}

function deletePreset(p) {
  customPresets = removePreset(customPresets, p.id);
  savePresets(localStorage, customPresets);
  $("presetMsg").textContent = t("preset.deleted", { name: p.name });
  renderPresets();
  ($("presetList").querySelector("button") || $("presetName")).focus();
}

function bindPresets() {
  try {
    customPresets = loadPresets(localStorage);
  } catch {
    customPresets = [];
  }
  $("presetSelect").addEventListener("change", (e) => {
    const p = allPresets(customPresets).find((x) => x.id === e.target.value);
    if (p) applyPreset(p);
  });
  $("presetForm").addEventListener("submit", (e) => {
    e.preventDefault();
    const r = upsertPreset(customPresets, $("presetName").value, currentViewState());
    const msg = $("presetMsg");
    if (r.error) {
      msg.textContent = r.error;
      $("presetName").focus();
      return;
    }
    customPresets = r.list;
    if (!savePresets(localStorage, customPresets)) {
      msg.textContent = t("preset.storageOff");
    } else msg.textContent = t(r.updated ? "preset.updated" : "preset.saved", { name: r.preset.name });
    $("presetName").value = "";
    renderPresets();
  });
  renderPresets();
}

// ---------- Ledger summary (Markdown / text) + print ----------

function fmtCst(ms) {
  const ms0 = Number(ms) || Date.now();
  const d = new Date(ms0 + 8 * 3600000);
  const p2 = (n) => String(n).padStart(2, "0");
  return t("report.cst", { day: cstDay(ms0), time: `${p2(d.getUTCHours())}:${p2(d.getUTCMinutes())}` });
}

function periodText() {
  if (drill.day) return t("report.singleDay", { day: drill.day });
  const label = (RANGES.find((r) => r.value === prefs.range) || RANGES[0]).label;
  const now = data?.serverTime || Date.now();
  const start = rangeStartMs(prefs.range, now);
  if (start == null) return label;
  const a = cstDay(start);
  const b = cstDay(now);
  return a === b ? t("report.period", { label, day: a }) : t("report.periodRange", { label, from: a, to: b });
}

const REPORT_TAB = {
  provider: { rows: () => data.byProvider || [], name: (r) => providerMeta(r.provider).long, dim: "provider" },
  account: { rows: () => data.byAccount || [], name: (r) => safeText(r.label || r.key, ""), dim: "account" },
  model: { rows: () => data.byModel || [], name: (r) => safeText(r.label || r.key, ""), dim: "model" },
  device: { rows: () => data.byDevice || [], name: (r) => safeText(r.label || r.key, ""), dim: "device" },
  project: { rows: () => data.byProject || [], name: (r) => safeText(r.label || r.key, ""), dim: "project" },
};

export function reportModelFrom() {
  const s = data.summary || {};
  const filters = [];
  if (prefs.provider) filters.push(t("report.fProvider", { v: (PROVIDER_FILTERS.find((p) => p.value === prefs.provider) || {}).label || prefs.provider }));
  if (prefs.client) filters.push(t("report.fClient", { v: clientLabel(prefs.client) }));
  if (cleanQuery(drill.q)) filters.push(t("report.fSearch", { v: cleanQuery(drill.q) }));
  let comparison = null;
  if (prefs.compare && data.comparison?.summary) {
    const c = compareSummaries(s, data.comparison.summary);
    comparison = t("report.cmp", { label: prevLabelOf(data.comparison), cost: fmtChange(c.cost), tokens: fmtChange(c.tokens), requests: fmtChange(c.requests), hit: fmtChange(c.cacheHit) });
  }
  const forecast = [];
  for (const [kind, label, key] of [
    ["day", t("fc.today"), "daily"],
    ["month", t("fc.month"), "monthly"],
  ]) {
    const f = data.forecast?.[kind];
    if (!f) continue;
    const p = projectSpend(f.cost_usd, f.elapsed_ms, f.period_ms);
    const b = budget[key];
    const lv = budgetLevel(f.cost_usd, b);
    forecast.push(t("report.fc", { label, proj: money(p.projected), spent: money(f.cost_usd), budget: b ? t("report.fcBudget", { budget: money(b), pct: fmtPct((lv.ratio || 0) * 100, 0) }) : "" }));
  }
  // The events tab has no aggregate rows of its own: its report section lists the top models.
  const reportTab = prefs.tab === "events" ? "model" : prefs.tab;
  const tabDef = REPORT_TAB[reportTab] || REPORT_TAB.provider;
  const tabLabel = (TABS.find((t) => t.id === reportTab) || TABS[0]).label;
  const rows = filterRows(tabDef.rows(), drill.q, SEARCH_TEXT[tabDef.dim] || tabDef.name).slice(0, 10);
  const share = costShareKey();
  return {
    title: t("report.docTitle"),
    period: periodText(),
    generated: fmtCst(data.serverTime),
    filters,
    totals: [
      [t("report.kCost"), t("report.kCostValue", { v: money(s.cost_usd || 0), alt: fmtMoney(s.cost_usd || 0, cur() === "CNY" ? "USD" : "CNY", rate()) })],
      [t("report.kTokens"), t("detail.totalValue", { short: fmtTokens(s.total_tokens), full: fmtInt(s.total_tokens) })],
      [t("report.kRequests"), fmtInt(s.requests)],
      [t("report.kHit"), fmtPct(s.cache_hit_rate_pct)],
    ],
    comparison,
    forecast,
    sections: [
      {
        title: t("report.byProvider"),
        columns: [t("report.cProvider"), t("report.cCost"), t("report.cShare"), t("report.cTokens")],
        rows: (data.byProvider || []).map((r) => [providerMeta(r.provider).long, money(r.cost_usd), fmtPct(r[share]), fmtTokens(r.total_tokens)]),
      },
      {
        title: t("report.top", { tab: tabLabel, n: rows.length }),
        columns: [t("report.cName"), t("report.cCost"), t("report.cShare"), t("report.cTokens"), t("report.cRequests")],
        rows: rows.map((r) => [tabDef.name(r), money(r.cost_usd), fmtPct(r[share]), fmtTokens(r.total_tokens), fmtInt(r.requests)]),
      },
    ],
  };
}

let reportReturnFocus = null;
const isReportOpen = () => !$("reportDialogWrap").hidden;

function refreshReportText() {
  if (!data) return;
  $("reportText").value = buildReport(reportModelFrom(), prefs.reportFormat);
}

function openReport() {
  if (!data || isReportOpen()) return;
  const back = document.activeElement;
  reportReturnFocus = closePopoversForModal(back) || back;
  refreshReportText();
  $("reportMsg").textContent = "";
  $("reportDialogWrap").hidden = false;
  $("reportCopy").focus();
}

function closeReport() {
  if (!isReportOpen()) return;
  $("reportDialogWrap").hidden = true;
  const back = reportReturnFocus;
  reportReturnFocus = null;
  if (back && typeof back.focus === "function" && back !== document.body) back.focus();
}

async function copyReport() {
  const text = $("reportText").value;
  const msg = $("reportMsg");
  try {
    if (!navigator.clipboard?.writeText) throw new Error("no clipboard");
    await navigator.clipboard.writeText(text);
    msg.textContent = t("report.copied", { fmt: t(`reportFormat.${prefs.reportFormat === "markdown" ? "markdown" : "text"}`), n: text.length });
  } catch {
    // Fallback: select the text so ⌘/Ctrl+C works; the deprecated document-level copy command is intentionally avoided.
    $("reportText").focus();
    $("reportText").select?.();
    msg.textContent = t("report.copyFallback");
  }
}

function printLedger() {
  if (data) $("printMeta").textContent = t("report.printMeta", { period: periodText(), when: fmtCst(data.serverTime) });
  if (typeof window.print === "function") window.print();
}

/** Cycle Tab focus inside a modal dialog. */
function trapTab(dialog) {
  dialog.addEventListener("keydown", (e) => {
    if (e.key !== "Tab") return;
    const items = dialog.querySelectorAll("button, textarea, select, input").filter((el) => !el.disabled && el.getAttribute("tabindex") !== "-1");
    if (!items.length) return;
    const i = items.indexOf(document.activeElement);
    const next = e.shiftKey ? (i <= 0 ? items.length - 1 : i - 1) : i < 0 || i >= items.length - 1 ? 0 : i + 1;
    e.preventDefault();
    items[next].focus();
  });
}

function bindReport() {
  segs.reportFormat = buildSeg($("reportFormatSeg"), REPORT_FORMATS, "reportFormat", () => refreshReportText());
  $("reportBtn").addEventListener("click", openReport);
  $("reportClose").addEventListener("click", closeReport);
  $("reportCopy").addEventListener("click", copyReport);
  $("reportPrint").addEventListener("click", printLedger);
  $("reportDialogWrap").addEventListener("click", (e) => {
    if (e.target === $("reportDialogWrap")) closeReport();
  });
  trapTab($("reportDialog"));
}

// ---------- What-if cost simulator ----------

const sim = { pricing: null, key: "", source: "", target: "", ratio: 100, returnFocus: null, seq: 0 };
const isSimOpen = () => !$("simDialogWrap").hidden;

/** Models in the current view that have something to simulate, most expensive first. */
function simModels() {
  return (data?.byModel || [])
    .filter((r) => r && r.key != null && (mixTotal(tokenMix(r)) > 0 || num(r.cost_usd) > 0))
    .sort((a, b) => num(b.cost_usd) - num(a.cost_usd) || num(b.total_tokens) - num(a.total_tokens));
}

const simModelKey = (rows) => rows.map((r) => `${String(r.key).replace(/[,@]/g, "")}@${String(r.provider || "").replace(/[,@]/g, "")}`).join(",");

async function loadPricing(rows) {
  const key = simModelKey(rows);
  if (sim.pricing && sim.key === key) return sim.pricing;
  const res = await api(`/api/v1/pricing?models=${encodeURIComponent(key)}`);
  if (!res || !Array.isArray(res.catalog)) throw new Error("bad pricing payload");
  sim.pricing = res;
  sim.key = key;
  return res;
}

function openSim() {
  if (!data || isSimOpen() || isReportOpen()) return;
  const back = document.activeElement;
  sim.returnFocus = closePopoversForModal(back) || back;
  $("simMsg").textContent = "";
  $("simMd").hidden = true;
  $("simDialogWrap").hidden = false;
  $("simSource").focus();
  return refreshSim();
}

function closeSim() {
  if (!isSimOpen()) return;
  $("simDialogWrap").hidden = true;
  const back = sim.returnFocus;
  sim.returnFocus = null;
  if (back && typeof back.focus === "function" && back !== document.body) back.focus();
}

/** (Re)load prices if the set of models changed, then render. */
async function refreshSim() {
  const seq = ++sim.seq;
  const status = $("simStatus");
  const rows = simModels();
  if (!rows.length) {
    status.textContent = t("sim.noModels");
    $("simResult").hidden = true;
    $("simSource").replaceChildren();
    $("simTarget").replaceChildren();
    $("simCopy").disabled = true;
    return;
  }
  if (!sim.pricing || sim.key !== simModelKey(rows)) {
    status.textContent = t("sim.loading");
    try {
      await loadPricing(rows);
    } catch (err) {
      if (err instanceof AuthError) return showLogin();
      if (seq !== sim.seq) return;
      status.textContent = t("sim.pricingFailed");
      $("simResult").hidden = true;
      $("simCopy").disabled = true;
      return;
    }
    if (seq !== sim.seq) return;
  }
  status.textContent = "";
  renderSim();
}

function renderSim() {
  if (!sim.pricing) return;
  const rows = simModels();
  if (!rows.length) return;
  const catalog = sim.pricing.catalog || [];
  if (!rows.some((r) => String(r.key) === sim.source)) sim.source = String(rows[0].key);
  const srcRate = sim.pricing.models?.[sim.source] || null;
  if (!catalog.some((c) => c.id === sim.target)) {
    // Default: the cheapest other model from the same provider, else the first other model.
    const cost = (c) => costFor(tokenMix(rows.find((r) => String(r.key) === sim.source)), c);
    const others = catalog.filter((c) => c.id !== srcRate?.id);
    const same = others.filter((c) => c.provider === srcRate?.provider).sort((a, b) => cost(a) - cost(b));
    sim.target = (same[0] || others[0] || catalog[0])?.id || "";
  }
  const srcSel = $("simSource");
  srcSel.replaceChildren(...rows.map((r) => h("option", { value: String(r.key) }, `${safeText(r.label || r.key, t("common.unnamed"))} · ${money(r.cost_usd)}`)));
  srcSel.value = sim.source;
  const byProv = new Map();
  for (const c of catalog) {
    if (!byProv.has(c.provider)) byProv.set(c.provider, []);
    byProv.get(c.provider).push(c);
  }
  $("simTarget").replaceChildren(
    ...[...byProv].map(([p, list]) => h("optgroup", { label: providerMeta(p).long }, list.map((c) => h("option", { value: c.id }, safeText(c.display, c.id))))),
  );
  $("simTarget").value = sim.target;
  $("simRatio").value = String(sim.ratio);
  $("simRatioOut").textContent = t("sim.ratioValue", { pct: sim.ratio });
  $("simRatioHelp").textContent = t("sim.ratioHelp", { pct: sim.ratio });
  renderSimResult();
}

/** The current scenario, or null when prices are not loaded yet. */
export function simScenario() {
  if (!sim.pricing || !data) return null;
  const row = simModels().find((r) => String(r.key) === sim.source);
  const target = (sim.pricing.catalog || []).find((c) => c.id === sim.target);
  if (!row || !target) return null;
  const sourceRate = sim.pricing.models?.[sim.source] || null;
  const mix = tokenMix(row);
  const now = data.serverTime || Date.now();
  const days = spanDays({ range: prefs.range, now, fromMs: rangeStartMs(prefs.range, now) ?? data.summary?.first_ts, day: drill.day });
  const result = simulate({ mix, actualCost: row.cost_usd, sourceRate, targetRate: target, ratio: sim.ratio, periodDays: days });
  return { row, target, sourceRate, mix, days, result };
}

function renderSimResult() {
  const sc = simScenario();
  const box = $("simResult");
  if (!sc) {
    box.hidden = true;
    $("simCopy").disabled = true;
    return;
  }
  const { row, target, sourceRate, mix, days, result } = sc;
  box.hidden = false;
  $("simCopy").disabled = false;
  const good = result.saving > 0;
  const fact = (k, v, tone, sub) => h("div", {}, h("dt", {}, k), h("dd", { "data-tone": tone || null }, v), sub ? h("dd", { class: "sim-sub" }, sub) : null);
  $("simFacts").replaceChildren(
    fact(t("sim.before"), money(result.before)),
    fact(t("sim.after"), money(result.after)),
    fact(t(good || result.saving === 0 ? "sim.saving" : "sim.extra"), money(Math.abs(result.saving)), good ? "good" : result.saving < 0 ? "bad" : null, fmtSavingPct(result.savingPct)),
    result.annual == null
      ? null
      : fact(t("sim.annual"), `${t(result.annual < 0 ? "sim.extra" : "sim.saving")} ${money(Math.abs(result.annual))}`, good ? "good" : result.annual < 0 ? "bad" : null, t("sim.annualNote", { days: days >= 10 ? Math.round(days) : Math.round(days * 10) / 10 })),
  );
  renderCompareBars($("simChart"), { before: result.before, after: result.after, fmt: (v) => money(v) });
  const parts = [
    [t("token.input"), mix.input],
    [t("token.output"), mix.output],
    [t("token.cacheRead"), mix.cacheRead],
    [t("token.cacheWrite"), mix.cacheWrite5m + mix.cacheWrite1h],
    [t("token.thinking"), mix.reasoning],
  ];
  $("simMix").textContent = result.tokens > 0 ? t("sim.mix", { list: L(parts.map(([k, v]) => `${k} ${fmtTokens(v)}`)) }) : t("sim.mixNone");
  const r = sanitizeRate(target);
  const per = (v) => fmtMoney(v, cur(), rate());
  $("simRates").textContent =
    t("sim.rates", { name: safeText(target.display, target.id), input: per(r.input), output: per(r.output), cread: per(r.cacheRead), cwrite: per(r.cacheWrite5m) }) + (sourceRate?.isFallback ? ` · ${safeText(row.label || row.key, "")}${t("sim.fallbackTag")}` : "");
  $("simStatus").textContent = result.same ? t("sim.same") : "";
  $("simMd").value = simMarkdownNow(sc);
}

function simMarkdownNow(sc) {
  return simMarkdown({ scope: periodText(), from: safeText(sc.row.label || sc.row.key, ""), to: safeText(sc.target.display, sc.target.id), result: sc.result, money: (v) => money(v) });
}

async function copySim() {
  const sc = simScenario();
  if (!sc) return;
  const text = simMarkdownNow(sc);
  const msg = $("simMsg");
  try {
    if (!navigator.clipboard?.writeText) throw new Error("no clipboard");
    await navigator.clipboard.writeText(text);
    $("simMd").hidden = true;
    msg.textContent = t("sim.copied");
  } catch {
    const ta = $("simMd");
    ta.value = text;
    ta.hidden = false;
    ta.focus();
    ta.select?.();
    msg.textContent = t("sim.copyFallback");
  }
}

function bindSim() {
  $("simBtn").addEventListener("click", () => void openSim());
  $("simClose").addEventListener("click", closeSim);
  $("simCopy").addEventListener("click", () => void copySim());
  $("simDialogWrap").addEventListener("click", (e) => {
    if (e.target === $("simDialogWrap")) closeSim();
  });
  $("simForm").addEventListener("submit", (e) => e.preventDefault());
  $("simSource").addEventListener("change", (e) => {
    sim.source = String(e.target.value);
    renderSim();
  });
  $("simTarget").addEventListener("change", (e) => {
    sim.target = String(e.target.value);
    renderSim();
  });
  $("simRatio").addEventListener("input", (e) => {
    sim.ratio = clampRatio(e.target.value);
    $("simRatioOut").textContent = t("sim.ratioValue", { pct: sim.ratio });
    $("simRatioHelp").textContent = t("sim.ratioHelp", { pct: sim.ratio });
    renderSimResult();
  });
  trapTab($("simDialog"));
}

// ---------- Rendering: intraday facts ----------

/** Hour of day (0–23) in China Standard Time, which is how the server buckets "today". */
export function cstHour(ms = Date.now()) {
  const t = Number(ms);
  const base = Number.isFinite(t) && t > 0 ? t : Date.now();
  return Math.floor(((base / 1000 + 8 * 3600) % 86400) / 3600);
}

/** Peak hour, active hour count and the current hour's figure for the intraday view. */
export function hourlyFacts(rows, metric = "cost", nowHour = -1) {
  const val = (r) => (metric === "tokens" ? Number(r?.total_tokens) || 0 : Number(r?.cost_usd) || 0);
  let peak = null;
  let active = 0;
  let sum = 0;
  let current = null;
  for (const r of Array.isArray(rows) ? rows : []) {
    const v = val(r);
    if (v > 0) {
      active += 1;
      sum += v;
      if (!peak || v > val(peak)) peak = r;
    }
    if (Number(r?.hour) === nowHour) current = r;
  }
  return { peak, peakValue: peak ? val(peak) : 0, active, avg: active ? sum / active : 0, current, currentValue: current ? val(current) : 0 };
}

function renderTrendFacts(hourly, nowHour) {
  const box = $("trendFacts");
  if (!box) return;
  box.replaceChildren();
  box.hidden = !hourly;
  if (!hourly) return;
  const metric = prefs.chartMetric;
  const f = hourlyFacts(hourly, metric, nowHour);
  const show = (v) => (metric === "tokens" ? fmtTokens(v) : money(v));
  const fact = (k, v, sub) => h("div", {}, h("dt", {}, k), h("dd", { class: "tnum" }, v), sub ? h("dd", { class: "fact-sub" }, sub) : null);
  box.append(
    fact(t("facts.peak"), f.peak ? fmtHourRange(f.peak.hour) : "—", f.peak ? show(f.peakValue) : t("facts.noUsage")),
    fact(t("facts.active"), `${f.active} / 24`, f.active ? t("facts.avg", { v: show(f.avg) }) : null),
    fact(t("facts.current"), Number.isInteger(nowHour) && nowHour >= 0 ? fmtHourRange(nowHour) : "—", show(f.currentValue)),
  );
}

// ---------- Load ----------

function showError(msg, { retry = true } = {}) {
  const b = $("errorBanner");
  if (!msg) {
    b.hidden = true;
    b.replaceChildren();
    return;
  }
  const offline = typeof navigator !== "undefined" && navigator.onLine === false;
  b.replaceChildren(
    ...[
      h("span", { class: "banner-text" }, offline ? `${msg}${t("err.offlineSuffix")}` : msg),
      retry ? h("button", { type: "button", class: "btn btn-line btn-sm banner-retry", onclick: () => load() }, t("common.retry")) : null,
    ].filter(Boolean),
  );
  b.hidden = false;
}

async function load({ quiet = false } = {}) {
  const seq = ++loadSeq;
  const btn = $("refreshBtn");
  btn.setAttribute("aria-busy", "true");
  if (!quiet) announce(t("refresh.start"));
  updateExportLinks();
  try {
    const d = await api(`/api/v1/dashboard?${filterQuery(prefs.compare ? { compare: "1" } : {})}`);
    if (seq !== loadSeq) return;
    data = d;
    drill.sparkCache.clear();
    if (!quiet) ev = { ...ev, key: "" };
    showError("");
    renderAll();
    autoRefresher?.markRan();
    loadHeatmap();
    flushBudgetAlerts(quiet ? "" : t("refresh.done", { title: rangeTitle(), cost: money(data.summary?.cost_usd || 0) }));
  } catch (err) {
    if (err instanceof AuthError) return showLogin();
    if (seq !== loadSeq) return;
    showError(t("err.load", { err: safeText(err.message, t("err.unknown")) }) + (data ? t("err.loadStale") : ""));
    announce(t("refresh.failed"));
    if (!data) $("syncLine").textContent = t("sync.failed");
  } finally {
    if (seq === loadSeq) btn.removeAttribute("aria-busy");
  }
}

// ---------- Auth ----------

function showLogin() {
  $("appView").hidden = true;
  $("loginView").hidden = false;
  $("tokenInput").focus();
}

function showApp() {
  $("loginView").hidden = true;
  $("appView").hidden = false;
}

async function onLogin(e) {
  e.preventDefault();
  const err = $("loginError");
  err.textContent = "";
  const token = $("tokenInput").value.trim();
  if (!token) {
    err.textContent = t("login.empty");
    return;
  }
  const btn = e.submitter || $("loginForm").querySelector("button");
  btn.disabled = true;
  try {
    const res = await fetch("/api/auth/login", {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token }),
    });
    if (res.status === 429) {
      err.textContent = t("login.tooMany");
      return;
    }
    if (!res.ok) {
      err.textContent = t("login.wrong");
      return;
    }
    let loginBody = null;
    try {
      loginBody = await res.json();
    } catch {}
    applyAuthRole(loginBody?.role || "");
    $("tokenInput").value = "";
    showApp();
    if (activeView === "workspace") {
      applyViewVisibility();
      await workspaceCtl?.activate();
    } else {
      await load();
    }
  } catch {
    err.textContent = t("login.offline");
  } finally {
    btn.disabled = false;
  }
}

// ---------- Theme ----------

function currentTheme() {
  const t = document.documentElement.dataset.theme;
  if (t) return t;
  return matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}
function syncThemeLabel() {
  const next = t(currentTheme() === "dark" ? "theme.light" : "theme.dark");
  $("themeLabel").textContent = next;
  $("themeBtn").setAttribute("aria-label", t("theme.switchTo", { name: next }));
}

function toggleTheme() {
  const next = currentTheme() === "dark" ? "light" : "dark";
  document.documentElement.dataset.theme = next;
  try {
    localStorage.setItem("cuh.theme", next);
  } catch {}
  syncThemeLabel();
  if (data) chart.render();
  return next;
}

// ---------- Auto refresh ----------

let autoRefresher = null;

function autoRefreshText(st) {
  if (!st.intervalSec) return t("auto.stateOff");
  const every = AUTO_REFRESH_OPTIONS.find((o) => o.value === st.intervalSec)?.label || t("auto.sec", { n: st.intervalSec });
  return st.paused ? t("auto.statePaused", { every }) : t("auto.stateOn", { every });
}

function renderAutoRefreshOptions(sel) {
  sel.replaceChildren(...AUTO_REFRESH_OPTIONS.map((o) => h("option", { value: String(o.value) }, t("auto.option", { every: o.label }))));
  sel.value = String(prefs.autoRefresh);
}

function buildAutoRefresh() {
  const sel = $("autoRefreshSelect");
  if (!sel) return;
  renderAutoRefreshOptions(sel);
  sel.value = String(prefs.autoRefresh);
  // Test seam: a deterministic clock can be injected; browsers use the real timers.
  const clock = globalThis.__CUH_CLOCK__ || { setTimeout: (f, ms) => setTimeout(f, ms), clearTimeout: (id) => clearTimeout(id), now: () => Date.now() };
  autoRefresher = createAutoRefresher({
    timers: clock,
    isHidden: () => Boolean(document.hidden),
    run: () => {
      if (activeView !== "dashboard" || !data || $("appView").hidden || $("refreshBtn").getAttribute("aria-busy") === "true") return undefined;
      return load({ quiet: true });
    },
    onState: (st) => {
      const el = $("autoRefreshState");
      if (el) el.textContent = autoRefreshText(st);
      sel.dataset.state = !st.intervalSec ? "off" : st.paused ? "paused" : "on";
    },
  });
  sel.addEventListener("change", () => {
    const v = Number(sel.value);
    prefs.autoRefresh = AUTO_REFRESH_OPTIONS.some((o) => o.value === v) ? v : 0;
    savePrefs();
    autoRefresher.setInterval(prefs.autoRefresh);
    announce(autoRefreshText(autoRefresher.state));
  });
  document.addEventListener("visibilitychange", () => autoRefresher.onVisibility());
  autoRefresher.setInterval(prefs.autoRefresh);
}

// ---------- Shortcuts + help dialog ----------

let helpReturnFocus = null;

function renderShortcutList() {
  const list = $("shortcutList");
  if (!list) return;
  list.replaceChildren(
    ...SHORTCUTS.map((sc) =>
      h("div", { class: "shortcut" }, h("dt", {}, sc.keys.map((k) => (k === "–" ? h("span", { class: "muted" }, " – ") : h("kbd", {}, k)))), h("dd", {}, sc.label)),
    ),
  );
}

function buildShortcutHelp() {
  if (!$("shortcutList")) return;
  renderShortcutList();
  $("shortcutClose").addEventListener("click", () => closeHelp());
  $("helpBtn")?.addEventListener("click", () => (isHelpOpen() ? closeHelp() : openHelp()));
  $("shortcutHelp").addEventListener("click", (e) => {
    if (e.target === $("shortcutHelp")) closeHelp();
  });
  // Modal: keep Tab inside the dialog (its only control is the close button).
  $("shortcutDialog").addEventListener("keydown", (e) => {
    if (e.key === "Tab") {
      e.preventDefault();
      $("shortcutClose").focus();
    }
  });
}

const isHelpOpen = () => !$("shortcutHelp").hidden;

function openHelp() {
  if (isHelpOpen()) return;
  const back = document.activeElement;
  helpReturnFocus = closePopoversForModal(back) || back;
  $("shortcutHelp").hidden = false;
  $("helpBtn")?.setAttribute("aria-expanded", "true");
  $("shortcutClose").focus();
}

function closeHelp() {
  if (!isHelpOpen()) return;
  $("shortcutHelp").hidden = true;
  $("helpBtn")?.setAttribute("aria-expanded", "false");
  const back = helpReturnFocus;
  helpReturnFocus = null;
  if (back && typeof back.focus === "function" && back !== document.body) back.focus();
}

function onShortcut(e) {
  if ($("appView").hidden) return;
  const act = shortcutFor(e, { helpOpen: isHelpOpen() });
  if (!act) return;
  if (isReportOpen() || isSimOpen() || isInsightOpen()) {
    if (act === "escape") {
      e.preventDefault();
      if (isInsightOpen()) closeInsight();
      else if (isSimOpen()) closeSim();
      else closeReport();
    }
    return;
  }
  if (act === "escape") {
    if (isHelpOpen()) {
      e.preventDefault();
      closeHelp();
    } else if (e.target === $("drillSearch") && $("drillSearch").value) {
      e.preventDefault();
      setQuery("");
    } else if (closeOpenPopovers({ restoreFocus: true })) {
      e.preventDefault();
    }
    return;
  }
  e.preventDefault();
  if (act === "help") return isHelpOpen() ? closeHelp() : openHelp();
  if (act === "theme") {
    const next = toggleTheme();
    announce(t("theme.switched", { name: t(next === "dark" ? "theme.dark" : "theme.light") }));
    return;
  }
  if (act === "lang") return void switchLang(getLang() === "en-US" ? "zh-CN" : "en-US");
  if (activeView !== "dashboard") return;
  if (act === "refresh") {
    if ($("refreshBtn").getAttribute("aria-busy") !== "true") load();
    return;
  }
  if (act === "quotas") return void refreshQuotas();
  if (act === "search") return void $("drillSearch")?.focus();
  if (act === "report") return void openReport();
  if (act === "print") return void printLedger();
  if (act === "sim") return void openSim();
  if (act.startsWith("tab:")) {
    const tb = TABS[Number(act.slice(4)) - 1];
    if (tb) {
      tabCtl.select(tb.id, true);
      announce(t("drill.tabSwitched", { name: tb.label }));
    }
  }
}

// ---------- SVG export ----------

let lastSvg = null;
/** Last SVG export (test seam: the exact document offered for download). */
export const lastSvgExport = () => lastSvg;

function svgSubtitle(extra) {
  const theme = t(currentTheme() === "dark" ? "theme.dark" : "theme.light");
  return t("svg.sub", { extra, when: fmtCst(data?.serverTime), theme });
}

/** Export the trend chart or the heatmap as a standalone .svg in the current theme's colours. */
function exportSvg(kind) {
  const source = $(kind === "trend" ? "trendChart" : "heatmap");
  if (!data || !source || !source.children.length) {
    announce(t("svg.empty"));
    return null;
  }
  const palette = readPalette(document);
  let opts;
  if (kind === "trend") {
    const metric = t(prefs.chartMetric === "tokens" ? "metric.tokens" : "metric.cost");
    opts = {
      kind,
      title: `${$("trendTitle").textContent} · ${rangeName()}`,
      subtitle: svgSubtitle(prefs.chartMetric === "tokens" ? metric : `${metric} (${prefs.currency})`),
      legend: chartProviders(source).map((p) => ({ label: providerMeta(p).label, color: providerColor(p) })),
    };
  } else {
    opts = {
      kind,
      title: t("heat.title"),
      subtitle: svgSubtitle($("heatSub").textContent),
      legend: ["var(--wash)", "var(--heat-1)", "var(--heat-2)", "var(--heat-3)", "var(--heat-4)"].map((color) => ({ label: "", color })),
      legendPrefix: t("heat.less"),
      legendSuffix: t("heat.more"),
    };
  }
  const text = buildSvgDocument({ ...opts, source, palette, lang: getLang(), desc: source.getAttribute("aria-label") || "" });
  const name = svgFileName(kind === "trend" ? "usage-trend" : "usage-heatmap", kind === "trend" ? drill.day || prefs.range : "90d", data.serverTime);
  const ok = downloadText(document, text, name, "image/svg+xml;charset=utf-8");
  lastSvg = { kind, name, text };
  announce(ok ? t("svg.done", { file: name }) : t("svg.failed"));
  return lastSvg;
}

// ---------- Popovers (<details class="ctrl-pop">) ----------

function isDetailsOpen(el) {
  return Boolean(el && (el.open || el.hasAttribute?.("open")));
}

function closeDetails(el) {
  if (!isDetailsOpen(el)) return false;
  el.open = false;
  el.removeAttribute?.("open");
  return true;
}

function popoverDetails() {
  const seen = new Set();
  const out = [];
  for (const el of document.querySelectorAll("details.ctrl-pop")) {
    if (!seen.has(el)) {
      seen.add(el);
      out.push(el);
    }
  }
  for (const id of ["presetMenu", "toolsMenu", "budgetEdit"]) {
    const el = $(id);
    if (el && el.localName === "details" && !seen.has(el)) {
      seen.add(el);
      out.push(el);
    }
  }
  return out.filter((el) => !out.some((other) => other !== el && other.contains(el)));
}

function closeOpenPopovers({ except = null, restoreFocus = false } = {}) {
  let closed = false;
  let focusSummary = null;
  const active = document.activeElement;
  for (const pop of popoverDetails()) {
    if (except && (pop === except || pop.contains(except))) continue;
    if (!isDetailsOpen(pop)) continue;
    const hadFocus = restoreFocus && active && pop.contains(active);
    if (closeDetails(pop)) {
      closed = true;
      if (hadFocus && !focusSummary) focusSummary = pop.querySelector("summary");
    }
  }
  if (focusSummary && typeof focusSummary.focus === "function") focusSummary.focus();
  return closed;
}

/** Close open popovers before a modal opens; if focus came from inside a closed popover, return its <summary>. */
function closePopoversForModal(active) {
  let fallback = null;
  for (const pop of popoverDetails()) {
    if (!isDetailsOpen(pop)) continue;
    const inside = active && pop.contains(active);
    if (closeDetails(pop) && inside && !fallback) fallback = pop.querySelector("summary");
  }
  return fallback;
}

function bindPopovers() {
  for (const pop of popoverDetails()) {
    pop.addEventListener("toggle", () => {
      if (isDetailsOpen(pop)) closeOpenPopovers({ except: pop });
    });
  }
  document.addEventListener("click", (e) => {
    closeOpenPopovers({ except: e.target });
  });
  for (const id of ["exportCsv", "exportJson"]) {
    $(id)?.addEventListener("click", () => closeDetails($("toolsMenu")));
  }
}

// ---------- Boot ----------

const segs = {};

// ---------- Language ----------

function renderLangToggle() {
  const box = $("langSeg");
  if (!box) return;
  for (const b of box.querySelectorAll("button[data-lang]")) b.setAttribute("aria-pressed", String(b.dataset.lang === getLang()));
}

function bindLangToggle() {
  const box = $("langSeg");
  if (!box) return;
  box.replaceChildren(
    ...LANG_OPTIONS.flatMap((o, i) => [
      i ? h("span", { class: "lang-sep", "aria-hidden": "true" }, "/") : null,
      // Each button names its language in that language (WCAG 3.1.2: lang on the part).
      h("button", { type: "button", class: "lang-btn", "data-lang": o.value, lang: o.value, "aria-label": t(o.long), onclick: () => switchLang(o.value) }, o.label),
    ]).filter(Boolean),
  );
  renderLangToggle();
}

/** Switch language without reloading: persist, mirror into the URL, re-render every string. */
function switchLang(lang, { persist = true, announceIt = true } = {}) {
  if (!setLang(lang)) return false;
  if (persist) saveLang(safeStorage());
  syncUrl();
  relocalize();
  if (announceIt) announce(t("lang.switched"));
  return true;
}

function relocalize() {
  applyStatic(document);
  for (const sg of Object.values(segs)) sg?.relabel?.();
  tabCtl?.relabel();
  renderLangToggle();
  syncThemeLabel();
  renderShortcutList();
  const auto = $("autoRefreshSelect");
  if (auto) renderAutoRefreshOptions(auto);
  if (autoRefresher) $("autoRefreshState").textContent = autoRefreshText(autoRefresher.state);
  if (quotaRefreshing) $("quotaRefreshLabel").textContent = t("quota.refreshing");
  renderPresets();
  if (data) {
    renderAll();
    if (!heatState.days) $("heatSub").textContent = t("sync.loading");
  }
  if (isReportOpen()) refreshReportText();
  if (isSimOpen()) renderSim();
  if (!data) renderQuotaSortOptions();
  workspaceCtl?.relocalize();
}

function applyViewVisibility() {
  const isWs = activeView === "workspace";
  const dashCtrl = $("dashboardControls");
  const dashPane = $("dashboardPane");
  const wsPane = $("workspacePane");
  const foot = $("appFooter");
  const syncLine = $("syncLine");
  if (dashCtrl) dashCtrl.hidden = isWs;
  if (dashPane) dashPane.hidden = isWs;
  if (wsPane) wsPane.hidden = !isWs;
  if (foot) foot.hidden = isWs;
  if (syncLine) syncLine.hidden = isWs;
  $("viewWorkspaceBtn")?.setAttribute("aria-selected", String(isWs));
  $("viewDashboardBtn")?.setAttribute("aria-selected", String(!isWs));
}

function setActiveView(nextView, { sync = true, activate = true, persist = true } = {}) {
  const target = nextView === "workspace" ? "workspace" : "dashboard";
  activeView = target;
  if (persist) {
    prefs.view = target;
    savePrefs();
  }
  applyViewVisibility();
  if (sync) syncUrl();
  if (!activate || $("appView")?.hidden) return;
  if (target === "workspace") {
    workspaceCtl?.activate();
  } else if (!data) {
    load();
  }
}

function bindViewSwitch() {
  $("viewWorkspaceBtn")?.addEventListener("click", () => setActiveView("workspace"));
  $("viewDashboardBtn")?.addEventListener("click", () => setActiveView("dashboard"));
  window.addEventListener("hashchange", () => {
    const b = parseHashBootstrap(currentHash(), currentSearch());
    if (b.hadToken) {
      try {
        history.replaceState(null, "", `${location.pathname || "/"}${currentSearch()}${b.cleanHash}`);
      } catch {}
    }
    if (b.view && b.view !== activeView) setActiveView(b.view, { sync: false });
  });
}

function onPopState() {
  const before = `${filterQuery()}|${prefs.compare}`;
  const u = parseUrlState(currentSearch());
  switchLang(u.lang || getLang(), { announceIt: false });
  applyUrlFields(u);
  savePrefs();
  for (const sg of Object.values(segs)) sg?.sync();
  tabCtl?.sync();
  const input = $("drillSearch");
  if (input) input.value = drill.q;
  if (`${filterQuery()}|${prefs.compare}` !== before || !data) load();
  else renderAll();
}

function init() {
  // Parse hash bootstrap (#tab=workspace&token=...) and scrub token from the address bar immediately.
  // Keep the token in memory (`pendingBootToken`) so transient tunnel startup failures can retry cleanly.
  const boot = parseHashBootstrap(currentHash(), currentSearch());
  let pendingBootToken = boot.token || "";
  if (boot.view) {
    activeView = boot.view;
    prefs.view = boot.view;
    savePrefs();
  } else if (prefs.view === "workspace") {
    activeView = "workspace";
  }
  if (boot.hadToken) {
    try {
      const qs = serializeUrlState({ ...prefs, q: drill.q, day: drill.day, account: drill.account, lang: getLang() });
      history.replaceState(null, "", `${location.pathname || "/"}${qs}${boot.cleanHash}`);
    } catch {}
  }

  applyStatic(document);
  bindLangToggle();
  bindViewSwitch();
  workspaceCtl = createWorkspaceController({
    getCurrency: cur,
    getRate: rate,
    onUnauthorized: () => showLogin(),
    onRoleChange: (role) => applyAuthRole(role),
    onAnnounce: announce,
  });
  applyViewVisibility();
  chart = createTrendChart({ svg: $("trendChart"), tip: $("chartTip"), legend: $("chartLegend"), wrap: $("chartWrap") });

  segs.provider = buildSeg($("providerSeg"), PROVIDER_FILTERS, "provider", () => {
    syncUrl();
    load();
  });
  segs.range = buildSeg($("rangeSeg"), RANGES, "range", () => {
    drill.day = "";
    syncUrl();
    load();
  });
  segs.currency = buildSeg($("currencySeg"), CURRENCIES, "currency", () => {
    syncUrl();
    if (data) renderAll();
  });
  segs.stripMetric = buildSeg($("stripMetricSeg"), METRICS, "stripMetric", () => data && renderProviderStrip());
  segs.chartMetric = buildSeg($("chartMetricSeg"), METRICS, "chartMetric", () => data && renderAll());
  segs.chartType = buildSeg($("chartTypeSeg"), CHART_TYPES, "chartType", () => data && renderAll());
  heat = createHeatmap({ svg: $("heatmap"), tip: $("heatTip"), legend: $("heatLegend"), onPick: (day) => setDay(day === drill.day ? "" : day) });
  $("dayChipClear").addEventListener("click", () => {
    setDay("");
    $("heatmap").focus();
  });
  buildTabs();

  $("clientSelect").addEventListener("change", (e) => {
    prefs.client = e.target.value;
    savePrefs();
    syncUrl();
    load();
  });
  const search = $("drillSearch");
  search.value = drill.q;
  search.addEventListener("input", () => setQuery(search.value));
  $("drillSearchClear").addEventListener("click", () => setQuery("", { focus: true }));
  window.addEventListener("popstate", onPopState);
  document.addEventListener("keydown", onShortcut);
  buildShortcutHelp();
  bindPopovers();
  bindBudgetForm();
  bindPresets();
  bindReport();
  bindSim();
  bindInsight();
  $("trendSvgBtn").addEventListener("click", () => exportSvg("trend"));
  $("heatSvgBtn").addEventListener("click", () => exportSvg("heatmap"));
  $("compareBtn").addEventListener("click", () => {
    prefs.compare = !prefs.compare;
    savePrefs();
    syncUrl();
    $("compareBtn").setAttribute("aria-pressed", String(prefs.compare));
    announce(t(prefs.compare ? "ledger.compareOn" : "ledger.compareOff"));
    load();
  });
  syncUrl();
  // Ignore repeat clicks while a dashboard request is in flight.
  $("refreshBtn").addEventListener("click", () => {
    if ($("refreshBtn").getAttribute("aria-busy") === "true") return;
    load();
  });
  bindTableKeys($("drillPanel"));
  window.addEventListener("online", () => {
    if (!$("appView").hidden) load();
  });
  window.addEventListener("offline", () => {
    if (!$("appView").hidden) showError(t("err.networkDown"), { retry: true });
  });
  $("loginForm").addEventListener("submit", onLogin);
  $("logoutBtn").addEventListener("click", async () => {
    try {
      await fetch("/api/auth/logout", { method: "POST", credentials: "same-origin" });
    } catch {}
    data = null;
    applyAuthRole("");
    workspaceCtl?.resetAuth();
    showLogin();
  });
  $("quotaRefreshBtn").addEventListener("click", refreshQuotas);
  $("themeBtn").addEventListener("click", () => toggleTheme());
  syncThemeLabel();

  setInterval(tickCountdowns, 30000);
  buildAutoRefresh();

  const enterAuthed = () => {
    showApp();
    applyViewVisibility();
    if (activeView === "workspace") {
      workspaceCtl?.activate();
    } else {
      load();
    }
  };

  if (pendingBootToken) {
    const delays = Array.isArray(globalThis.__CUH_BOOT_RETRY_DELAYS__)
      ? globalThis.__CUH_BOOT_RETRY_DELAYS__
      : [300, 600, 1000, 1400, 1700];
    const maxAttempts = 5;
    const runBootLogin = async () => {
      for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
        if (!pendingBootToken) return;
        try {
          const r = await fetch("/api/auth/login", {
            method: "POST",
            credentials: "same-origin",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ token: pendingBootToken }),
          });
          if (r.ok) {
            let bootBody = null;
            try {
              bootBody = await r.json();
            } catch {}
            applyAuthRole(bootBody?.role || "");
            pendingBootToken = "";
            enterAuthed();
            return;
          }
          if (r.status === 502 || r.status === 503 || r.status === 504) {
            if (attempt + 1 < maxAttempts) {
              await new Promise((resolve) => setTimeout(resolve, Number(delays[attempt]) || 500));
              continue;
            }
          }
          pendingBootToken = "";
          showLogin();
          const err = $("loginError");
          if (err) err.textContent = r.status === 429 ? t("login.tooMany") : t("login.wrong");
          return;
        } catch {
          if (attempt + 1 < maxAttempts) {
            await new Promise((resolve) => setTimeout(resolve, Number(delays[attempt]) || 500));
            continue;
          }
          pendingBootToken = "";
          showLogin();
          const err = $("loginError");
          if (err) err.textContent = t("login.offline");
          return;
        }
      }
    };
    void runBootLogin();
  } else {
    fetch("/api/auth/status", { credentials: "same-origin" })
      .then((r) => r.json())
      .then((j) => {
        if (j.authenticated) {
          applyAuthRole(j.role || "");
          enterAuthed();
        } else {
          applyAuthRole("");
          showLogin();
        }
      })
      .catch(() => {
        showApp();
        showError(t("err.noServer"));
      });
  }
}

// Tests import pure helpers without booting the page.
if (!globalThis.__CUH_NO_BOOT__) init();
