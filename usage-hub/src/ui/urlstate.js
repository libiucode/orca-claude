// URL <-> dashboard state. Pure functions: every value is validated against an allow-list,
// so a hand-edited or hostile deep link can only ever select a known option.
import { isValidDay } from "./analytics.js";
import { DEFAULT_LANG, normalizeLang, URL_LANG } from "./i18n.js";

export const RANGE_VALUES = ["today", "7d", "30d", "month", "90d", "all"];
export const PROVIDER_VALUES = ["", "claude", "openai", "gemini", "other"];
export const TAB_VALUES = ["provider", "account", "model", "device", "project", "events"];
export const CURRENCY_VALUES = ["CNY", "USD"];
export const Q_MAX = 80;

const CLIENT_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
export const ACCOUNT_MAX = 160;

/** A usage account id for the page-wide account filter: trimmed, ≤160 chars, no control chars. */
export function cleanAccount(v) {
  const s = String(v ?? "").trim();
  if (!s || s.length > ACCOUNT_MAX || /[\u0000-\u001f\u007f]/.test(s)) return "";
  return s;
}

/** Strip control characters and clamp length; returns "" for anything unusable. */
export function cleanQuery(q) {
  return String(q ?? "")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, Q_MAX);
}

/**
 * Parse a location.search string. Fields absent from the URL are left undefined so the caller
 * can fall back to saved preferences — except `range`, which is always "today" when absent
 * (a bare "/" must land on today).
 */
export function parseUrlState(search) {
  let p;
  try {
    p = new URLSearchParams(String(search ?? ""));
  } catch {
    p = new URLSearchParams();
  }
  const out = { range: "today" };
  const range = (p.get("range") || "").toLowerCase();
  if (RANGE_VALUES.includes(range)) out.range = range;
  if (p.has("provider")) {
    const v = (p.get("provider") || "").toLowerCase();
    out.provider = PROVIDER_VALUES.includes(v) ? v : "";
  }
  if (p.has("client")) {
    const v = (p.get("client") || "").trim().toLowerCase();
    out.client = CLIENT_RE.test(v) ? v : "";
  }
  if (p.has("tab")) {
    const v = (p.get("tab") || "").toLowerCase();
    if (TAB_VALUES.includes(v)) out.tab = v;
  }
  if (p.has("currency")) {
    const v = (p.get("currency") || "").toUpperCase();
    if (CURRENCY_VALUES.includes(v)) out.currency = v;
  }
  if (p.has("q")) out.q = cleanQuery(p.get("q"));
  if (p.has("cmp")) out.compare = p.get("cmp") === "1";
  if (p.has("day")) {
    const d = (p.get("day") || "").trim();
    if (isValidDay(d)) out.day = d;
  }
  if (p.has("account")) {
    const a = cleanAccount(p.get("account"));
    if (a) out.account = a;
  }
  if (p.has("lang")) {
    const l = normalizeLang(p.get("lang"));
    if (l) out.lang = l;
  }
  return out;
}

/** Serialize state into a query string ("" for the all-defaults state). Defaults are omitted. */
export function serializeUrlState(state = {}) {
  const p = new URLSearchParams();
  if (state.range && state.range !== "today" && RANGE_VALUES.includes(state.range)) p.set("range", state.range);
  if (state.provider && PROVIDER_VALUES.includes(state.provider)) p.set("provider", state.provider);
  if (state.client && CLIENT_RE.test(state.client)) p.set("client", state.client);
  if (state.tab && state.tab !== "provider" && TAB_VALUES.includes(state.tab)) p.set("tab", state.tab);
  if (state.currency && state.currency !== "CNY" && CURRENCY_VALUES.includes(state.currency)) p.set("currency", state.currency);
  const q = cleanQuery(state.q);
  if (q) p.set("q", q);
  if (state.compare === true) p.set("cmp", "1");
  if (state.day && isValidDay(state.day)) p.set("day", state.day);
  const account = cleanAccount(state.account);
  if (account) p.set("account", account);
  const lang = normalizeLang(state.lang);
  if (lang && lang !== DEFAULT_LANG) p.set("lang", URL_LANG[lang]);
  const str = p.toString();
  return str ? `?${str}` : "";
}
