// Single-key keyboard shortcuts. Ignored while typing, with modifiers, or on composing IME input.
import { t } from "./i18n.js";

const sc = (keys, key) => ({
  keys,
  key,
  get label() {
    return t(key);
  },
});

export const SHORTCUTS = [
  sc(["r"], "sc.refresh"),
  sc(["q"], "sc.quotas"),
  sc(["t"], "sc.theme"),
  sc(["1", "–", "6"], "sc.tabs"),
  sc(["/"], "sc.search"),
  sc(["s"], "sc.report"),
  sc(["p"], "sc.print"),
  sc(["m"], "sc.sim"),
  sc(["l"], "sc.lang"),
  sc(["?"], "sc.help"),
  sc(["Esc"], "sc.escape"),
];

/** True when focus is in a control that consumes printable keys. */
export function isTypingTarget(el) {
  if (!el || el.nodeType !== 1) return false;
  const tag = String(el.localName || el.tagName || "").toLowerCase();
  if (tag === "textarea" || tag === "select") return true;
  if (tag === "input") {
    const type = String(el.getAttribute?.("type") || "text").toLowerCase();
    return !["button", "submit", "reset", "checkbox", "radio", "range", "color", "file", "image"].includes(type);
  }
  const ce = el.getAttribute?.("contenteditable");
  return ce === "" || ce === "true";
}

/**
 * Map a keydown event to an action name, or null.
 * Returns one of: refresh, quotas, theme, tab:<1-6>, search, report, print, sim, lang, help, escape.
 */
export function shortcutFor(e, { helpOpen = false } = {}) {
  if (!e || e.defaultPrevented || e.isComposing) return null;
  if (e.ctrlKey || e.metaKey || e.altKey) return null;
  const key = e.key;
  if (key === "Escape" || key === "Esc") return "escape";
  if (isTypingTarget(e.target)) return null;
  if (key === "?") return "help";
  if (helpOpen) return null; // the dialog is modal: only ? / Esc act while it is open
  if (key === "r" || key === "R") return "refresh";
  if (key === "q" || key === "Q") return "quotas";
  if (key === "t" || key === "T") return "theme";
  if (key === "/") return "search";
  if (key === "s" || key === "S") return "report";
  if (key === "p" || key === "P") return "print";
  if (key === "m" || key === "M") return "sim";
  if (key === "l" || key === "L") return "lang";
  if (/^[1-6]$/.test(key)) return `tab:${key}`;
  return null;
}
