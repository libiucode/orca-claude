// Saved view presets (filters + tab + search). Stored in localStorage; every field is
// re-validated through the URL allow-list on load, so a tampered store can only yield known values.
import { LANGS, t, tIn } from "./i18n.js";
import { cleanQuery, parseUrlState, serializeUrlState } from "./urlstate.js";

export const PRESET_KEY = "cuh.presets.v1";
export const MAX_PRESETS = 20;
export const NAME_MAX = 40;

// Names are localised; search terms are language-neutral ("us_fleet" is the device source type).
const builtin = (id, nameKey, state) =>
  Object.freeze({
    id,
    nameKey,
    get name() {
      return t(nameKey);
    },
    builtin: true,
    state: Object.freeze(state),
  });
export const BUILTIN_PRESETS = Object.freeze([
  builtin("builtin-us5-claude-month", "preset.b.us5", { range: "month", provider: "claude", client: "", tab: "device", q: "us_fleet" }),
  builtin("builtin-local-gemini-today", "preset.b.localGemini", { range: "today", provider: "gemini", client: "", tab: "device", q: "Mac" }),
  builtin("builtin-7d-models", "preset.b.7dModels", { range: "7d", provider: "", client: "", tab: "model", q: "" }),
]);

/** A custom preset may not reuse a built-in name in any language. */
const isBuiltinName = (n) => BUILTIN_PRESETS.some((b) => LANGS.some((l) => tIn(l, b.nameKey) === n));

/** Normalize a view state through the same allow-list as deep links. */
export function sanitizeState(st) {
  const u = parseUrlState(serializeUrlState(st && typeof st === "object" ? st : {}));
  const out = { range: u.range, provider: u.provider || "", client: u.client || "", tab: u.tab || "provider", q: u.q || "" };
  if (u.currency) out.currency = u.currency;
  return out;
}

export function sanitizeName(name) {
  return cleanQuery(name).slice(0, NAME_MAX);
}

/** Read custom presets; corrupt / foreign data degrades to [] (or drops just the bad entries). */
export function loadPresets(storage) {
  let raw;
  try {
    raw = JSON.parse(storage?.getItem(PRESET_KEY) || "[]");
  } catch {
    return [];
  }
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const p of raw) {
    if (!p || typeof p !== "object") continue;
    const id = typeof p.id === "string" && /^p\d{1,6}$/.test(p.id) ? p.id : null;
    const name = sanitizeName(p.name);
    if (!id || !name || seen.has(id)) continue;
    seen.add(id);
    out.push({ id, name, builtin: false, state: sanitizeState(p.state) });
    if (out.length >= MAX_PRESETS) break;
  }
  return out;
}

export function savePresets(storage, list) {
  try {
    storage?.setItem(PRESET_KEY, JSON.stringify(list.filter((p) => !p.builtin).map(({ id, name, state }) => ({ id, name, state }))));
    return true;
  } catch {
    return false;
  }
}

/**
 * Add (or overwrite by same name) a preset. Returns { list, preset } or { list, error }.
 * Built-in names cannot be overwritten.
 */
export function upsertPreset(list, name, state) {
  const n = sanitizeName(name);
  if (!n) return { list, error: t("preset.err.empty") };
  if (isBuiltinName(n)) return { list, error: t("preset.err.builtin") };
  const st = sanitizeState(state);
  const existing = list.find((p) => p.name === n);
  if (existing) {
    const preset = { ...existing, state: st };
    return { list: list.map((p) => (p.id === existing.id ? preset : p)), preset, updated: true };
  }
  if (list.length >= MAX_PRESETS) return { list, error: t("preset.err.max", { max: MAX_PRESETS }) };
  const next = Math.max(0, ...list.map((p) => Number(p.id.slice(1)) || 0)) + 1;
  const preset = { id: `p${next}`, name: n, builtin: false, state: st };
  return { list: [...list, preset], preset, updated: false };
}

export function renamePreset(list, id, name) {
  const n = sanitizeName(name);
  if (!n) return { list, error: t("preset.err.blank") };
  if (isBuiltinName(n) || list.some((p) => p.name === n && p.id !== id)) return { list, error: t("preset.err.dup") };
  if (!list.some((p) => p.id === id)) return { list, error: t("preset.err.missing") };
  return { list: list.map((p) => (p.id === id ? { ...p, name: n } : p)) };
}

export function removePreset(list, id) {
  return list.filter((p) => p.id !== id);
}

export function allPresets(custom) {
  return [...BUILTIN_PRESETS, ...(Array.isArray(custom) ? custom : [])];
}

/** id of the preset matching the given view exactly (ignores currency unless the preset pins one). */
export function matchPreset(presets, state) {
  const cur = sanitizeState(state);
  for (const p of presets) {
    const st = p.state;
    if (st.range === cur.range && st.provider === cur.provider && st.client === cur.client && st.tab === cur.tab && st.q === cur.q && (!st.currency || st.currency === cur.currency)) return p.id;
  }
  return "";
}
