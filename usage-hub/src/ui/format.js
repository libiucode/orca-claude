// Formatting + safe DOM helpers. All dynamic text goes through textContent.
import { isEnglish, t } from "./i18n.js";

export const PROVIDERS = {
  claude: { label: "Claude", long: "Claude (Anthropic)", color: "--p-claude" },
  openai: { label: "OpenAI", long: "OpenAI (GPT / Codex)", color: "--p-openai" },
  gemini: { label: "Gemini", long: "Gemini (Google / Antigravity)", color: "--p-gemini" },
  moonshot: { label: "Kimi", long: "Moonshot (Kimi)", color: "--p-other" },
  minimax: { label: "MiniMax", long: "MiniMax", color: "--p-other" },
  xai: { label: "Grok", long: "xAI (Grok)", color: "--p-other" },
  zhipu: { label: "GLM", long: "Zhipu (GLM)", color: "--p-other" },
  other: {
    get label() {
      return t("provider.other");
    },
    get long() {
      return t("provider.otherLong");
    },
    color: "--p-other",
  },
  system: {
    get label() {
      return t("provider.system");
    },
    get long() {
      return t("provider.systemLong");
    },
    color: "--p-system",
  },
};
export const PROVIDER_ORDER = ["claude", "openai", "gemini", "moonshot", "minimax", "xai", "zhipu", "other", "system"];

export function providerMeta(key) {
  if (PROVIDERS[key]) return PROVIDERS[key];
  const name = key ? String(key) : t("provider.other");
  return { label: name, long: name, color: "--p-other" };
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
    // CSSOM writes are allowed by a strict CSP; a style="" attribute is not.
    if (k === "style" && typeof v === "object") Object.assign(el.style, v);
    else el.setAttribute(k, String(v));
  }
  for (const c of children) {
    if (c == null) continue;
    el.appendChild(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}

const nfInt = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 0 });

export function fmtInt(n) {
  const v = Number(n);
  return nfInt.format(Number.isFinite(v) ? Math.round(v) : 0);
}

/** Compact token count: 1.23 亿 / 4,560 万 / 12,345 (zh) or 1.23B / 45.6M / 12.3K (en). */
export function fmtTokens(n) {
  const raw = Number(n);
  const v = Number.isFinite(raw) ? raw : 0;
  const a = Math.abs(v);
  if (isEnglish()) {
    if (a >= 1e9) return t("num.b", { v: trim(v / 1e9, a >= 1e11 ? 0 : 2) });
    if (a >= 1e6) return t("num.m", { v: trim(v / 1e6, a >= 1e8 ? 0 : a >= 1e7 ? 1 : 2) });
    if (a >= 1e4) return t("num.k", { v: trim(v / 1e3, a >= 1e5 ? 0 : 1) });
    return fmtInt(v);
  }
  if (a >= 1e8) return t("num.yi", { v: trim(v / 1e8, a >= 1e10 ? 0 : 2) });
  if (a >= 1e4) return t("num.wan", { v: trim(v / 1e4, a >= 1e6 ? 0 : 1) });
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
  const v = Number(usd);
  if (!Number.isFinite(v)) return 0;
  const r = Number(rate);
  return cur === "CNY" ? v * (Number.isFinite(r) && r > 0 ? r : 7.25) : v;
}

function curMeta(cur) {
  return CURRENCY[cur] || CURRENCY.USD;
}

/** "$1,234.50", "-¥0.250", "$12.3k" (compact). Sign always precedes the currency symbol. */
export function fmtMoney(usd, cur, rate, { compact = false } = {}) {
  const v = toCurrency(usd, cur, rate);
  const sym = curMeta(cur).sym;
  const a = Math.abs(v);
  const sign = v < 0 && a > 0 ? "-" : "";
  if (compact && a >= 10000) return `${sign}${sym}${trim(a / 1000, 1)}k`;
  const digits = a > 0 && a < 0.001 ? 4 : a > 0 && a < 1 ? 3 : 2;
  return `${sign}${sym}${new Intl.NumberFormat("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits }).format(a)}`;
}

/** Split into currency symbol / integer / decimals for the hero figure. */
export function moneyParts(usd, cur, rate) {
  const v = toCurrency(usd, cur, rate);
  const str = new Intl.NumberFormat("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(Math.abs(v));
  const idx = str.lastIndexOf(".");
  const sign = v < 0 && str !== "0.00" ? "-" : "";
  return { sym: `${sign}${curMeta(cur).sym}`, int: str.slice(0, idx), dec: str.slice(idx) };
}

export function fmtPct(p, digits = 1) {
  const n = Number(p);
  const v = Number.isFinite(n) ? n : 0;
  if (v > 0 && v < 0.1) return "<0.1%";
  return `${v.toFixed(digits)}%`;
}

export function fmtRelative(ts, now = Date.now()) {
  if (!ts || !Number.isFinite(Number(ts))) return t("common.never");
  const diff = Math.max(0, now - Number(ts));
  const m = Math.round(diff / 60000);
  if (m < 1) return t("rel.justNow");
  if (m < 60) return t("rel.min", { n: m });
  const hr = Math.round(m / 60);
  if (hr < 24) return t("rel.hour", { n: hr });
  return t("rel.day", { n: Math.round(hr / 24) });
}

/** Countdown to a unix-seconds reset time. */
export function fmtCountdown(resetSec, nowMs = Date.now()) {
  const sec = Number(resetSec);
  if (!sec || !Number.isFinite(sec)) return "";
  const diff = Math.round(sec - nowMs / 1000);
  if (diff <= 0) return t("cd.reset");
  const d = Math.floor(diff / 86400);
  const hr = Math.floor((diff % 86400) / 3600);
  const m = Math.floor((diff % 3600) / 60);
  if (d > 0) return t("cd.dh", { d, h: hr });
  if (hr > 0) return t("cd.hm", { h: hr, m });
  return t("cd.m", { m: Math.max(1, m) });
}

export function fmtDayLabel(bucket) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(bucket || ""));
  if (m) return `${Number(m[2])}/${Number(m[3])}`;
  return String(bucket || "");
}

/** Coerce any payload value into display text (objects never become "[object Object]" HTML). */
export function safeText(v, fallback = "—") {
  if (v == null || v === "") return fallback;
  if (typeof v === "string") return v;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  if (typeof v.toString === "function" && v.toString !== Object.prototype.toString && !Array.isArray(v)) return String(v);
  try {
    return JSON.stringify(v);
  } catch {
    return fallback;
  }
}
