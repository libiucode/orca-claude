// UsageHub dashboard controller. Zero dependencies, ES modules, textContent-only rendering.
import { createTrendChart } from "./chart.js";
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
} from "./format.js";

const $ = (id) => document.getElementById(id);

const PROVIDER_FILTERS = [
  { value: "", label: "全部" },
  { value: "claude", label: "Claude", swatch: "claude" },
  { value: "openai", label: "OpenAI", swatch: "openai" },
  { value: "gemini", label: "Gemini", swatch: "gemini" },
  { value: "other", label: "其他", swatch: "other" },
];
const RANGES = [
  { value: "today", label: "今天", title: "今天花费" },
  { value: "7d", label: "7 天", title: "近 7 天花费" },
  { value: "30d", label: "30 天", title: "近 30 天花费" },
  { value: "month", label: "本月", title: "本月花费" },
  { value: "90d", label: "90 天", title: "近 90 天花费" },
  { value: "all", label: "全部", title: "累计花费" },
];
const CURRENCIES = [
  { value: "CNY", label: "¥ 人民币" },
  { value: "USD", label: "$ 美元" },
];
const METRICS = [
  { value: "cost", label: "费用" },
  { value: "tokens", label: "Token" },
];
const TOKEN_PARTS = [
  { key: "input_tokens", label: "输入", color: "--t-input" },
  { key: "output_tokens", label: "输出", color: "--t-output" },
  { key: "cache_read_tokens", label: "缓存读取", color: "--t-cread" },
  { key: "cache_write_tokens", label: "缓存写入", color: "--t-cwrite" },
  { key: "thinking_tokens", label: "推理", color: "--t-reason" },
];
const TABS = [
  { id: "provider", label: "厂商与客户端" },
  { id: "account", label: "账号" },
  { id: "model", label: "模型" },
  { id: "device", label: "设备" },
  { id: "project", label: "项目" },
];
const CLIENT_LABELS = {
  "claude-code": "Claude Code",
  codex: "Codex",
  antigravity: "Antigravity",
  "gemini-cli": "Gemini CLI",
};

const STORE_KEY = "cuh.prefs.v2";
const prefs = Object.assign(
  { provider: "", client: "", range: "today", currency: "CNY", stripMetric: "cost", chartMetric: "cost", tab: "provider" },
  readPrefs(),
);
// Opening the dashboard always lands on "today" unless the URL pins a range (?range=7d).
prefs.range = initialRange();

function initialRange() {
  let fromUrl = "";
  try {
    fromUrl = new URLSearchParams(location.search).get("range") || "";
  } catch {}
  return RANGES.some((r) => r.value === fromUrl) ? fromUrl : "today";
}

function syncRangeToUrl() {
  try {
    const u = new URL(location.href);
    if (prefs.range === "today") u.searchParams.delete("range");
    else u.searchParams.set("range", prefs.range);
    history.replaceState(null, "", u.pathname + (u.search ? u.search : "") + u.hash);
  } catch {}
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
  q.set("range", prefs.range);
  if (prefs.provider) q.set("provider", prefs.provider);
  if (prefs.client) q.set("client", prefs.client);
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
      o.label,
    );
    b.addEventListener("click", () => select(o.value));
    return b;
  });
  function select(value, focus = false) {
    if (prefs[key] === value) return;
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
}

// ---------- Rendering: ledger ----------

const cur = () => prefs.currency;
const rate = () => Number(data?.usdToCny) || 7.25;
const money = (usd, opts) => fmtMoney(usd, cur(), rate(), opts);

function renderLedger() {
  const s = data.summary;
  const range = RANGES.find((r) => r.value === prefs.range) || RANGES[0];
  $("ledgerTitle").textContent = range.title;

  const parts = moneyParts(s.cost_usd, cur(), rate());
  const total = $("totalCost");
  total.querySelector(".cur").textContent = parts.sym;
  total.querySelector(".int").textContent = parts.int;
  total.querySelector(".dec").textContent = parts.dec;
  const other = cur() === "CNY" ? "USD" : "CNY";
  $("totalCostAlt").textContent = `约合 ${fmtMoney(s.cost_usd, other, rate())}，${s.active_providers || 0} 家厂商，${s.active_models || 0} 个模型`;

  $("totalTokens").textContent = fmtTokens(s.total_tokens);
  $("totalTokens").title = `${fmtInt(s.total_tokens)} tokens`;
  $("totalRequests").textContent = fmtInt(s.requests);
  $("cacheHit").textContent = fmtPct(s.cache_hit_rate_pct);

  renderProviderStrip();
  renderTokenStrip();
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
    strip.textContent = "暂无数据";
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
          `，${fmtTokens(p.total_tokens)} tokens，${fmtPct(share)}`,
        ),
      ),
    );
  }
  strip.setAttribute("aria-label", `各厂商${metric === "cost" ? "费用" : "Token"}占比：${desc.join("，")}`);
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
        h("span", { class: "fig" }, h("strong", {}, fmtTokens(v)), `，${fmtPct(pct)}`),
      ),
    );
  }
  strip.setAttribute("aria-label", `Token 构成：${desc.join("，")}`);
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
  if (/warn/.test(st) || Number(pct) >= 80) return "warn";
  return "";
}

const QUOTA_STATE = {
  ok: { cls: "", text: "可用" },
  warn: { cls: "warn", text: "接近上限" },
  cooldown: { cls: "cool", text: "冷却中" },
  metered: { cls: "metered", text: "按量计费" },
  pending: { cls: "stale", text: "待同步" },
  error: { cls: "error", text: "异常" },
};
const GROUP_LABELS = {
  us_fleet: "美国 Claude 集群",
  gemini: "本机 Antigravity / Gemini",
  codex: "本机 OpenAI / Codex",
  claude: "本机 Claude",
  other: "其他可调用账号",
};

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

function meterRow(label, pct, resetAt, { bucket = false, now = Date.now() } = {}) {
  const has = pct != null && Number.isFinite(Number(pct));
  const v = has ? Math.max(0, Math.min(100, Number(pct))) : 0;
  const lv = has ? quotaLevel(v) : "";
  return h(
    "div",
    { class: bucket ? "meter meter-bucket" : "meter" },
    h("span", { class: "meter-label", title: label }, label),
    h(
      "span",
      { class: "meter-track", role: "meter", "aria-label": `${label} 已用`, "aria-valuemin": "0", "aria-valuemax": "100", "aria-valuenow": has ? v.toFixed(0) : null },
      h("span", { class: `meter-fill ${lv}`.trim(), style: { width: `${v}%` }, "data-meter": "1" }),
    ),
    h("span", { class: "meter-val" }, has ? `${Math.round(v)}%` : "—"),
    resetAt ? h("span", { class: "meter-reset", "data-reset": String(resetAt) }, fmtCountdown(resetAt, now)) : null,
  );
}

function accountMeta(a) {
  const bits = [];
  if (a.group_key === "us_fleet") bits.push(a.node_name);
  else if (a.node_name) bits.push(a.node_name);
  if (a.plan_type) bits.push(String(a.plan_type).toUpperCase() === a.plan_type ? a.plan_type : a.plan_type.replace(/^\w/, (c) => c.toUpperCase()));
  return bits.filter(Boolean).join(" · ");
}

function accountRow(a, now) {
  const st = QUOTA_STATE[a.state] || QUOTA_STATE.ok;
  const stateText = a.state === "ok" && a.stale ? `${fmtRelative(a.updated_at_ms, now)}更新` : st.text;
  const stateCls = a.state === "ok" && a.stale ? "stale" : st.cls;
  const primary = [
    ["5H", a.five_hour_pct, a.five_hour_resets_at],
    ["7D", a.seven_day_pct, a.seven_day_resets_at],
    ["月", a.monthly_pct, a.monthly_resets_at],
  ].filter(([, p]) => p != null);
  const buckets = Array.isArray(a.buckets) ? a.buckets : [];

  const body = [];
  if (a.state === "metered") {
    body.push(
      h(
        "p",
        { class: "acct-note" },
        "按量 / 网关计费 · 今日 ",
        h("b", { class: "tnum" }, money(a.today_cost_usd || 0)),
        a.today_requests ? h("span", { class: "muted" }, `（${fmtInt(a.today_requests)} 次请求）`) : null,
      ),
    );
  } else if (a.state === "pending") {
    body.push(h("p", { class: "acct-note muted" }, a.group_key === "us_fleet" ? "节点已发现，等待首次额度上报（quota.json）" : "等待首次额度同步"));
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
          h("summary", {}, `分桶额度 ${buckets.length}`, h("span", { class: `bucket-peak ${quotaLevel(peak)}`.trim() }, `最高 ${Math.round(peak)}%`)),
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
        a.cooldown_reason ? `冷却：${a.cooldown_reason} · ` : "冷却中 · ",
        h("span", { "data-reset": String(a.cooldown_until) }, fmtCountdown(a.cooldown_until, now)),
      ),
    );
  }
  const tags = [];
  if (a.credits?.available_count != null) tags.push(h("span", { class: "tag" }, `重置券 ×${a.credits.available_count}`));
  if (a.credits?.prepaid_balance != null) tags.push(h("span", { class: "tag" }, `余额 ${a.credits.currency === "USD" ? "$" : "¥"}${Number(a.credits.prepaid_balance).toFixed(2)}`));
  if (a.state !== "metered" && Number(a.today_cost_usd) > 0) tags.push(h("span", { class: "tag tag-quiet" }, `今日 ${money(a.today_cost_usd)}`));

  const meta = accountMeta(a);
  return h(
    "li",
    { class: "node", "data-state": a.state || "ok" },
    h(
      "div",
      { class: "node-name" },
      h("span", { class: "dot", style: { background: providerColor(providerKeyFor(a.provider)) }, "aria-hidden": "true" }),
      h("span", { class: "node-title", title: a.account_label }, a.account_label || a.account_id),
      meta ? h("span", { class: "node-acct", title: meta }, meta) : null,
    ),
    h("span", { class: `state ${stateCls}`.trim() }, stateText),
    body.length || tags.length ? h("div", { class: "node-body" }, body, tags.length ? h("div", { class: "tags" }, tags) : null) : null,
  );
}

function providerKeyFor(p) {
  const k = String(p || "");
  if (k === "codex" || k === "openai") return "openai";
  if (k === "antigravity" || k === "gemini") return "gemini";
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
        h("strong", {}, "还没有可调用账号的额度数据"),
        "美服集群：在服务端设置 ",
        h("code", {}, "FLEET_INSTANCES_DIR"),
        " / ",
        h("code", {}, "FLEET_STATE_DIR"),
        "。本机账号：在 Mac 上运行 ",
        h("code", {}, "cusage quotas --sync"),
        "。",
      ),
    );
    $("fleetSub").textContent = sync?.error ? `上次扫描失败：${sync.error}` : "美服集群、本机 Orca 账号与网关的实时窗口";
    return;
  }

  const total = summary?.total ?? accounts.length;
  const available = summary?.available ?? accounts.filter((a) => a.callable).length;
  const cooling = accounts.filter((a) => a.state === "cooldown").length;
  const latest = summary?.last_refreshed_ms || Math.max(0, ...accounts.map((a) => Number(a.updated_at_ms) || 0));
  const fact = (k, v, cls) => h("div", { class: cls || null }, h("dt", {}, k), h("dd", { class: "tnum" }, v));
  tally.append(
    fact("可调用账号", String(total)),
    fact("可用", String(available)),
    fact("冷却", String(cooling), cooling ? "is-cool" : null),
    fact("最近刷新", latest ? fmtRelative(latest, now) : "从未"),
  );
  $("fleetSub").textContent = `${total} 个账号，${available} 个可用${cooling ? `，${cooling} 个冷却中` : ""}`;

  const order = ["us_fleet", "gemini", "codex", "claude", "other"];
  const groups = new Map();
  for (const a of accounts) {
    const g = a.group_key || "other";
    if (!groups.has(g)) groups.set(g, []);
    groups.get(g).push(a);
  }
  for (const key of [...groups.keys()].sort((x, y) => order.indexOf(x) - order.indexOf(y))) {
    const items = groups.get(key);
    const ok = items.filter((a) => a.callable).length;
    const label = GROUP_LABELS[key] || items[0]?.group_label || "其他可调用账号";
    list.appendChild(
      h(
        "section",
        { class: "qgroup", "data-group": key, "aria-label": `${label}（${items.length}）` },
        h(
          "h3",
          { class: "qgroup-head" },
          h("span", {}, label),
          h("span", { class: "qgroup-count tnum" }, `${ok}/${items.length} 可用`),
        ),
        h("ol", { class: "fleet-list" }, items.map((a) => accountRow(a, now))),
      ),
    );
  }
}

const SOURCE_WORD = {
  not_configured: "未配置刷新桥",
  offline: "离线",
  timeout: "超时",
  unauthorized: "鉴权失败",
  error: "出错",
};

function describeRefresh(r) {
  if (r.debounced || r.coalesced) return { text: "刚刚刷新过，已显示最新结果", partial: false };
  const accounts = r.accounts || [];
  const fleetN = accounts.filter((a) => a.group_key === "us_fleet").length;
  const localN = accounts.filter((a) => a.group_key !== "us_fleet").length;
  const live = [];
  const cached = [];
  for (const s of r.sources || []) {
    const name = s.kind === "fleet" ? "美服" : "本机";
    if (s.ok) {
      live.push(s.kind === "fleet" ? `美服 ${s.accounts ?? fleetN} 节点` : `本机 ${s.accounts ?? localN} 账号`);
    } else {
      cached.push(`${name}${SOURCE_WORD[s.status] || "离线"}`);
    }
  }
  if (live.length && !cached.length) return { text: `已实时刷新：${live.join(" · ")}`, partial: false };
  if (live.length) return { text: `已实时刷新：${live.join(" · ")}；部分使用缓存（${cached.join("，")}）`, partial: true };
  return { text: `已重新读取缓存：美服 ${fleetN} 节点 · 本机 ${localN} 账号（${cached.join("，") || "无刷新源"}）`, partial: true };
}

let quotaRefreshing = false;
async function refreshQuotas() {
  if (quotaRefreshing) return;
  quotaRefreshing = true;
  const btn = $("quotaRefreshBtn");
  const fb = $("quotaFeedback");
  btn.disabled = true;
  btn.setAttribute("aria-busy", "true");
  $("quotaRefreshLabel").textContent = "刷新中…";
  fb.className = "quota-feedback";
  fb.textContent = "正在向美服集群与本机请求实时额度…";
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
    // Pull the drilldown (account tab live-quota column) in the background.
    load();
  } catch (err) {
    if (err instanceof AuthError) return showLogin();
    fb.className = "quota-feedback is-error";
    fb.textContent = `刷新失败：${err.message}。当前显示的是缓存数据。`;
  } finally {
    quotaRefreshing = false;
    btn.disabled = false;
    btn.removeAttribute("aria-busy");
    $("quotaRefreshLabel").textContent = "刷新额度";
  }
}

function tickCountdowns() {
  const now = Date.now();
  document.querySelectorAll("[data-reset]").forEach((el) => {
    el.textContent = fmtCountdown(Number(el.dataset.reset), now);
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
  el.setAttribute("aria-label", desc.length ? `Token 构成：${desc.join("，")}` : "无 Token");
  el.title = desc.join("\n");
  return el;
}

function shareBar(pct) {
  const v = Math.max(0, Math.min(100, Number(pct) || 0));
  return h("span", { class: "share" }, h("span", { class: "share-track", "aria-hidden": "true" }, h("span", { style: { width: `${v}%` } })), h("span", { class: "r" }, fmtPct(v)));
}

function providerTags(keys) {
  return h(
    "span",
    { class: "tags" },
    (keys || []).map((k) => h("span", { class: "tag", style: { color: providerColor(k) } }, providerMeta(k).label)),
  );
}

function clientLabel(k) {
  return CLIENT_LABELS[k] || k || "未标记";
}

/**
 * Generic table. columns: { label, align: 'r', cell(row) -> Node|string, cls }
 */
function table(columns, rows, caption) {
  return h(
    "table",
    { class: "ledger-table" },
    caption ? h("caption", { class: "visually-hidden" }, caption) : null,
    h("thead", {}, h("tr", {}, columns.map((c) => h("th", { scope: "col", class: c.align === "r" ? "r" : null }, c.label)))),
    h(
      "tbody",
      {},
      rows.map((r) => h("tr", {}, columns.map((c) => h("td", { class: [c.align === "r" ? "r" : "", c.cls || ""].join(" ").trim() || null }, c.cell(r))))),
    ),
  );
}

const costShareKey = () => (data.summary.cost_usd > 0 ? "cost_share_pct" : "token_share_pct");

const COL = {
  tokens: { label: "Token", align: "r", cell: (r) => fmtTokens(r.total_tokens) },
  mix: { label: "构成", align: "r", cell: (r) => mixBar(r) },
  cache: { label: "缓存占比", align: "r", cell: (r) => fmtPct(cacheShare(r)) },
  requests: { label: "请求", align: "r", cls: "muted", cell: (r) => fmtInt(r.requests) },
  cost: { label: "费用", align: "r", cls: "cost", cell: (r) => money(r.cost_usd) },
  share: { label: "费用占比", align: "r", cell: (r) => shareBar(r[costShareKey()]) },
  last: { label: "最近", align: "r", cls: "muted", cell: (r) => fmtRelative(r.last_ts) },
};

function nameCell(dotColor, main, sub) {
  return h(
    "div",
    { class: "cell-name" },
    dotColor ? h("span", { class: "dot", style: { background: dotColor }, "aria-hidden": "true" }) : null,
    h("span", { class: "txt", title: main }, main, sub ? h("span", { class: "cell-sub" }, sub) : null),
  );
}

function emptyBlock(title, body) {
  return h("div", { class: "empty" }, h("strong", {}, title), body);
}

const NO_ROWS = () => emptyBlock("这个筛选条件下没有记录", "放宽时间范围，或把厂商切回“全部”。");

function renderProviderTab() {
  const prov = data.byProvider || [];
  const clients = data.byClient || [];
  if (!prov.length) return [NO_ROWS()];
  return [
    table(
      [
        { label: "厂商", cell: (r) => nameCell(providerColor(r.provider), providerMeta(r.provider).long, `${r.accounts_count} 账号，${r.models_count} 模型，${r.devices_count} 设备`) },
        { label: "客户端", cell: (r) => h("span", { class: "tags" }, (r.clients || []).map((c) => h("span", { class: "tag" }, clientLabel(c)))) },
        COL.tokens,
        COL.mix,
        { label: "缓存命中", align: "r", cell: (r) => fmtPct(r.cache_hit_rate_pct) },
        COL.cost,
        COL.share,
      ],
      prov,
      "厂商明细",
    ),
    h("h3", { class: "subhead" }, "客户端来源"),
    clients.length
      ? table(
          [
            { label: "客户端", cell: (r) => nameCell(r.providers?.[0] ? providerColor(r.providers[0]) : null, clientLabel(r.key), r.key && CLIENT_LABELS[r.key] ? r.key : null) },
            { label: "厂商", cell: (r) => providerTags(r.providers) },
            COL.tokens,
            COL.mix,
            COL.requests,
            COL.cost,
            COL.share,
          ],
          clients,
          "客户端来源明细",
        )
      : NO_ROWS(),
  ];
}

function quotaMini(q) {
  if (!q) return h("span", { class: "muted" }, "—");
  if (q.state === "metered") return h("span", { class: "quota-mini" }, h("span", {}, "按量计费"));
  const v = (pct) => (pct == null ? "—" : `${Math.round(Number(pct))}%`);
  const wins = [
    ["5H", q.five_hour_pct, q.five_hour_resets_at],
    ["7D", q.seven_day_pct, q.seven_day_resets_at],
    ["月", q.monthly_pct, q.monthly_resets_at],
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

function renderAccountTab() {
  const rows = data.byAccount || [];
  if (!rows.length) return [NO_ROWS()];
  return [
    table(
      [
        { label: "账号", cell: (r) => nameCell(r.providers?.[0] ? providerColor(r.providers[0]) : null, r.label || r.key, r.quota?.env_name || null) },
        { label: "厂商", cell: (r) => providerTags(r.providers) },
        COL.tokens,
        COL.mix,
        COL.cache,
        COL.cost,
        COL.share,
        { label: "实时额度", align: "r", cell: (r) => quotaMini(r.quota) },
      ],
      rows,
      "账号明细",
    ),
  ];
}

function renderModelTab() {
  const rows = data.byModel || [];
  if (!rows.length) return [NO_ROWS()];
  const anyFallback = rows.some((r) => r.pricing_match && r.pricing_match !== "exact_prefix");
  return [
    anyFallback ? h("p", { class: "drill-note" }, "标有“估算价”的模型没有精确价目，按同厂商默认单价折算，费用仅供参考。") : null,
    table(
      [
        {
          label: "模型",
          cell: (r) =>
            h(
              "div",
              { class: "cell-name" },
              h("span", { class: "dot", style: { background: providerColor(r.provider) }, "aria-hidden": "true" }),
              h("span", { class: "txt", title: r.key }, r.label || r.key, h("span", { class: "cell-sub" }, providerMeta(r.provider).long)),
              r.pricing_match && r.pricing_match !== "exact_prefix" ? h("span", { class: "tag tag-warn", title: "按厂商默认单价折算" }, "估算价") : null,
            ),
        },
        { label: "输入", align: "r", cell: (r) => fmtTokens(r.input_tokens) },
        { label: "输出", align: "r", cell: (r) => fmtTokens(r.output_tokens) },
        { label: "缓存读", align: "r", cell: (r) => fmtTokens(r.cache_read_tokens) },
        {
          label: "缓存写",
          align: "r",
          cell: (r) =>
            h("span", { title: `5 分钟：${fmtInt(r.cache_create_5m_tokens)}\n1 小时：${fmtInt(r.cache_create_1h_tokens)}` }, fmtTokens(r.cache_write_tokens)),
        },
        { label: "推理", align: "r", cell: (r) => fmtTokens(r.thinking_tokens) },
        COL.cost,
        COL.share,
      ],
      rows,
      "模型明细",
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
  if (st === "us_fleet" || plat.includes("docker-isolated")) return { group: "us", label: "美国集群", sub: st };
  if (plat.includes("darwin") || plat.includes("mac") || /mac|mbp|imac/.test(name)) return { group: "mac", label: "Mac", sub: st };
  return { group: "other", label: "其他设备", sub: st || plat };
}

function renderDeviceTab() {
  const rows = data.byDevice || [];
  if (!rows.length) return [NO_ROWS()];
  const groups = [
    { id: "mac", title: "Mac" },
    { id: "us", title: "美国 5 号 Claude 集群" },
    { id: "other", title: "其他设备" },
  ];
  const classified = rows.map((r) => ({ ...r, _cls: deviceClass(r) }));
  const out = [];
  for (const g of groups) {
    const gr = classified.filter((r) => r._cls.group === g.id);
    if (!gr.length) continue;
    const cost = gr.reduce((a, r) => a + r.cost_usd, 0);
    out.push(h("h3", { class: "subhead" }, `${g.title}，${gr.length} 台，${money(cost)}`));
    out.push(
      table(
        [
          { label: "设备", cell: (r) => nameCell(null, r.label || r.key, r._cls.sub || null) },
          { label: "厂商", cell: (r) => providerTags(r.providers) },
          { label: "账号", align: "r", cls: "muted", cell: (r) => fmtInt(r.accounts_count) },
          COL.tokens,
          COL.mix,
          COL.cost,
          COL.share,
          COL.last,
        ],
        gr,
        `${g.title}设备明细`,
      ),
    );
  }
  if (out[0]) out[0].style.marginTop = "6px";
  return out;
}

function renderProjectTab() {
  const rows = data.byProject || [];
  if (!rows.length) return [NO_ROWS()];
  return [
    h("p", { class: "drill-note" }, "同名项目已跨设备合并。"),
    table(
      [
        { label: "项目", cell: (r) => nameCell(null, r.label || r.key, `${r.devices_count} 台设备，${r.models_count} 个模型`) },
        { label: "厂商", cell: (r) => providerTags(r.providers) },
        COL.tokens,
        COL.mix,
        COL.cache,
        COL.cost,
        COL.share,
        COL.last,
      ],
      rows,
      "项目明细",
    ),
  ];
}

const TAB_RENDER = {
  provider: renderProviderTab,
  account: renderAccountTab,
  model: renderModelTab,
  device: renderDeviceTab,
  project: renderProjectTab,
};
const TAB_COUNT = {
  provider: () => (data.byProvider || []).length,
  account: () => (data.byAccount || []).length,
  model: () => (data.byModel || []).length,
  device: () => (data.byDevice || []).length,
  project: () => (data.byProject || []).length,
};

function buildTabs() {
  const list = $("drillTabs");
  list.replaceChildren();
  const tabs = TABS.map((t) => {
    const b = h(
      "button",
      { type: "button", role: "tab", class: "tab", id: `tab-${t.id}`, "aria-controls": "drillPanel", "aria-selected": String(prefs.tab === t.id), tabindex: prefs.tab === t.id ? "0" : "-1" },
      t.label,
      h("span", { class: "count", "data-count": t.id }),
    );
    b.addEventListener("click", () => selectTab(t.id));
    return b;
  });
  function selectTab(id, focus = false) {
    prefs.tab = id;
    savePrefs();
    tabs.forEach((b, i) => {
      const on = TABS[i].id === id;
      b.setAttribute("aria-selected", String(on));
      b.tabIndex = on ? 0 : -1;
      if (on && focus) b.focus();
    });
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
}

function renderDrill() {
  if (!data) return;
  const panel = $("drillPanel");
  panel.setAttribute("aria-labelledby", `tab-${prefs.tab}`);
  panel.replaceChildren(...(TAB_RENDER[prefs.tab] || renderProviderTab)().filter(Boolean));
  document.querySelectorAll("[data-count]").forEach((el) => {
    const n = TAB_COUNT[el.dataset.count]?.() ?? 0;
    el.textContent = n ? String(n) : "";
  });
}

// ---------- Rendering: chrome ----------

function renderClientOptions() {
  const sel = $("clientSelect");
  const clients = data.filterOptions?.clients || [];
  const current = prefs.client;
  sel.replaceChildren(h("option", { value: "" }, "全部客户端"));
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
  parts.push(s.last_ts ? `最近一条记录 ${fmtRelative(s.last_ts)}` : "还没有记录");
  parts.push(`${s.active_devices || 0} 台设备`);
  parts.push(`${s.active_accounts || 0} 个账号`);
  $("syncLine").textContent = parts.join("，");
}

function updateExportLinks() {
  $("exportCsv").href = `/api/v1/export.csv?${filterQuery()}`;
  $("exportJson").href = `/api/v1/export.json?${filterQuery()}`;
}

function renderAll() {
  $("fxRate").textContent = String(rate());
  renderSyncLine();
  renderClientOptions();
  renderLedger();
  chart.render({
    rows: data.timeseriesByProvider || [],
    metric: prefs.chartMetric,
    cur: cur(),
    rate: rate(),
    bucket: data.filtersApplied?.range === "all" || data.filtersApplied?.range === "90d" ? "week" : "day",
  });
  $("trendTitle").textContent = prefs.range === "all" || prefs.range === "90d" ? "每周走势" : "每日走势";
  renderQuotas();
  renderDrill();
  firstPaint = false;
}

// ---------- Load ----------

function showError(msg) {
  const b = $("errorBanner");
  if (!msg) {
    b.hidden = true;
    b.textContent = "";
    return;
  }
  b.textContent = msg;
  b.hidden = false;
}

async function load() {
  const seq = ++loadSeq;
  const btn = $("refreshBtn");
  btn.setAttribute("aria-busy", "true");
  updateExportLinks();
  try {
    const d = await api(`/api/v1/dashboard?${filterQuery()}`);
    if (seq !== loadSeq) return;
    data = d;
    showError("");
    renderAll();
  } catch (err) {
    if (err instanceof AuthError) return showLogin();
    if (seq !== loadSeq) return;
    showError(`没能加载数据：${err.message}。检查服务是否在运行，然后点“刷新”重试。`);
    if (!data) $("syncLine").textContent = "加载失败";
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
    err.textContent = "先填写访问密钥。";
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
      err.textContent = "尝试次数过多，5 分钟后再试。";
      return;
    }
    if (!res.ok) {
      err.textContent = "密钥不正确。检查是否多复制了空格。";
      return;
    }
    $("tokenInput").value = "";
    showApp();
    await load();
  } catch {
    err.textContent = "连不上服务，确认地址和端口是否正确。";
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
  const next = currentTheme() === "dark" ? "浅色" : "深色";
  $("themeLabel").textContent = next;
  $("themeBtn").setAttribute("aria-label", `切换到${next}主题`);
}

// ---------- Boot ----------

function init() {
  chart = createTrendChart({ svg: $("trendChart"), tip: $("chartTip"), legend: $("chartLegend"), wrap: $("chartWrap") });

  buildSeg($("providerSeg"), PROVIDER_FILTERS, "provider", load);
  buildSeg($("rangeSeg"), RANGES, "range", () => {
    syncRangeToUrl();
    load();
  });
  buildSeg($("currencySeg"), CURRENCIES, "currency", () => data && renderAll());
  buildSeg($("stripMetricSeg"), METRICS, "stripMetric", () => data && renderProviderStrip());
  buildSeg($("chartMetricSeg"), METRICS, "chartMetric", () => data && renderAll());
  buildTabs();

  $("clientSelect").addEventListener("change", (e) => {
    prefs.client = e.target.value;
    savePrefs();
    load();
  });
  $("refreshBtn").addEventListener("click", load);
  $("loginForm").addEventListener("submit", onLogin);
  $("logoutBtn").addEventListener("click", async () => {
    try {
      await fetch("/api/auth/logout", { method: "POST", credentials: "same-origin" });
    } catch {}
    data = null;
    showLogin();
  });
  $("quotaRefreshBtn").addEventListener("click", refreshQuotas);
  $("themeBtn").addEventListener("click", () => {
    const next = currentTheme() === "dark" ? "light" : "dark";
    document.documentElement.dataset.theme = next;
    try {
      localStorage.setItem("cuh.theme", next);
    } catch {}
    syncThemeLabel();
    if (data) chart.render();
  });
  syncThemeLabel();

  setInterval(tickCountdowns, 30000);
  // Quietly refresh every 2 minutes while the tab is visible.
  setInterval(() => {
    if (data && !document.hidden && !$("appView").hidden) load();
  }, 120000);

  fetch("/api/auth/status", { credentials: "same-origin" })
    .then((r) => r.json())
    .then((j) => {
      if (j.authenticated) {
        showApp();
        load();
      } else showLogin();
    })
    .catch(() => {
      showApp();
      showError("连不上服务，确认 UsageHub 正在运行后刷新页面。");
    });
}

init();
