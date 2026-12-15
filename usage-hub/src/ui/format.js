// Formatting + safe DOM helpers. All dynamic text goes through textContent.

export const PROVIDERS = {
  claude: { label: "Claude", long: "Claude (Anthropic)", color: "--p-claude" },
  openai: { label: "OpenAI", long: "OpenAI (GPT / Codex)", color: "--p-openai" },
  gemini: { label: "Gemini", long: "Gemini (Google / Antigravity)", color: "--p-gemini" },
  moonshot: { label: "Kimi", long: "Moonshot (Kimi)", color: "--p-other" },
  minimax: { label: "MiniMax", long: "MiniMax", color: "--p-other" },
  xai: { label: "Grok", long: "xAI (Grok)", color: "--p-other" },
  zhipu: { label: "GLM", long: "Zhipu (GLM)", color: "--p-other" },
  other: { label: "其他", long: "其他厂商", color: "--p-other" },
  system: { label: "系统", long: "系统 / 合成", color: "--p-system" },
};
export const PROVIDER_ORDER = ["claude", "openai", "gemini", "moonshot", "minimax", "xai", "zhipu", "other", "system"];

export function providerMeta(key) {
  return PROVIDERS[key] || { label: String(key || "其他"), long: String(key || "其他"), color: "--p-other" };
}

export function providerColor(key) {
  return `var(${providerMeta(key).color})`;
}

export function sortProviders(keys) {
  return [...keys].sort((a, b) => {
    const ia = PROVIDER_ORDER.indexOf(a);
    const ib = PROVIDER_ORDER.indexOf(b);
    return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib) || String(a).localeCompare(String(b));
  });
}

/** Create an element. `text` children become text nodes; never parsed as HTML. */
export function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === "class") el.className = v;
    else if (k === "style" && typeof v === "object") Object.assign(el.style, v);
    else if (k === "dataset") Object.assign(el.dataset, v);
    else if (k.startsWith("on") && typeof v === "function") el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? "" : String(v));
  }
  append(el, children);
  return el;
}

function append(el, children) {
  for (const c of children) {
    if (c == null || c === false) continue;
    if (Array.isArray(c)) append(el, c);
    else if (c instanceof Node) el.appendChild(c);
    else el.appendChild(document.createTextNode(String(c)));
  }
}

const SVG_NS = "http://www.w3.org/2000/svg";
export function s(tag, attrs = {}, ...children) {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null) continue;
    el.setAttribute(k, String(v));
  }
  for (const c of children) {
    if (c == null) continue;
    el.appendChild(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}

const nfInt = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 0 });

export function fmtInt(n) {
  return nfInt.format(Math.round(Number(n) || 0));
}

/** Compact token count: 1.23 亿 / 4,560 万 / 12,345 */
export function fmtTokens(n) {
  const v = Number(n) || 0;
  const a = Math.abs(v);
  if (a >= 1e8) return `${trim(v / 1e8, a >= 1e10 ? 0 : 2)} 亿`;
  if (a >= 1e4) return `${trim(v / 1e4, a >= 1e6 ? 0 : 1)} 万`;
  return fmtInt(v);
}

function trim(v, digits) {
  return new Intl.NumberFormat("zh-CN", { maximumFractionDigits: digits, minimumFractionDigits: 0 }).format(v);
}

export const CURRENCY = {
  USD: { sym: "$", code: "USD" },
  CNY: { sym: "¥", code: "CNY" },
};

export function toCurrency(usd, cur, rate) {
  const v = Number(usd) || 0;
  return cur === "CNY" ? v * rate : v;
}

export function fmtMoney(usd, cur, rate, { compact = false } = {}) {
  const v = toCurrency(usd, cur, rate);
  const sym = CURRENCY[cur].sym;
  const a = Math.abs(v);
  if (compact && a >= 10000) return `${sym}${trim(v / 1000, 1)}k`;
  const digits = a > 0 && a < 1 ? 3 : 2;
  return `${sym}${new Intl.NumberFormat("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits }).format(v)}`;
}

/** Split into currency symbol / integer / decimals for the hero figure. */
export function moneyParts(usd, cur, rate) {
  const v = toCurrency(usd, cur, rate);
  const str = new Intl.NumberFormat("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(v);
  const idx = str.lastIndexOf(".");
  return { sym: CURRENCY[cur].sym, int: str.slice(0, idx), dec: str.slice(idx) };
}

export function fmtPct(p, digits = 1) {
  const v = Number(p) || 0;
  if (v > 0 && v < 0.1) return "<0.1%";
  return `${v.toFixed(digits)}%`;
}

export function fmtRelative(ts, now = Date.now()) {
  if (!ts) return "从未";
  const diff = Math.max(0, now - Number(ts));
  const m = Math.round(diff / 60000);
  if (m < 1) return "刚刚";
  if (m < 60) return `${m} 分钟前`;
  const hr = Math.round(m / 60);
  if (hr < 24) return `${hr} 小时前`;
  return `${Math.round(hr / 24)} 天前`;
}

/** Countdown to a unix-seconds reset time. */
export function fmtCountdown(resetSec, nowMs = Date.now()) {
  const sec = Number(resetSec) || 0;
  if (!sec) return "";
  const diff = Math.round(sec - nowMs / 1000);
  if (diff <= 0) return "已重置";
  const d = Math.floor(diff / 86400);
  const hr = Math.floor((diff % 86400) / 3600);
  const m = Math.floor((diff % 3600) / 60);
  if (d > 0) return `${d} 天 ${hr} 小时后重置`;
  if (hr > 0) return `${hr} 小时 ${m} 分后重置`;
  return `${Math.max(1, m)} 分钟后重置`;
}

export function fmtDayLabel(bucket) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(bucket || ""));
  if (m) return `${Number(m[2])}/${Number(m[3])}`;
  return String(bucket || "");
}
