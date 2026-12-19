// Round 4: WCAG 2.1 contrast audit + zh-CN / en-US i18n.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import * as C from "../scripts/check-contrast.mjs";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const CSS = fs.readFileSync(C.CSS_PATH, "utf8");
const THEMES = C.parseThemes(CSS);
const REPORT = C.audit(CSS);

// ---------------------------------------------------------------- contrast maths

test("contrast: luminance of white is 1 and black is 0", () => {
  assert.equal(C.luminance("#ffffff"), 1);
  assert.equal(C.luminance("#000000"), 0);
  assert.equal(C.luminance("#fff"), 1);
});

test("contrast: black on white is exactly 21:1 and symmetric", () => {
  assert.equal(C.contrast("#000", "#fff"), 21);
  assert.equal(C.contrast("#fff", "#000"), 21);
  assert.equal(C.contrast("#3d5bd9", "#3d5bd9"), 1);
});

test("contrast: matches published WCAG reference values", () => {
  // #767676 is the classic lightest grey that passes 4.5:1 on white; #777777 just fails.
  assert.ok(C.contrast("#767676", "#ffffff") >= 4.5);
  assert.ok(C.contrast("#777777", "#ffffff") < 4.5);
  assert.equal(C.contrast("#949494", "#ffffff").toFixed(2), "3.03");
  assert.equal(C.contrast("#0000ff", "#ffffff").toFixed(2), "8.59");
});

test("contrast: parseHex / toHex round-trip and reject non-hex", () => {
  assert.deepEqual(C.parseHex("#abc"), [170, 187, 204]);
  assert.equal(C.toHex([170, 187, 204]), "#aabbcc");
  assert.equal(C.toHex([300, -4, 12.6]), "#ff000d");
  for (const bad of ["red", "#12", "#gggggg", "rgb(0,0,0)", ""]) assert.throws(() => C.parseHex(bad));
});

test("contrast: mix() follows color-mix(in srgb) arithmetic", () => {
  assert.equal(C.mix("#000000", 50, "#ffffff"), "#808080");
  assert.equal(C.mix("#ff0000", 100, "#0000ff"), "#ff0000");
  assert.equal(C.mix("#ff0000", 0, "#0000ff"), "#0000ff");
});

test("contrast: resolve() handles tokens, literals and nested mixes", () => {
  const vars = { a: "#000000", b: "#ffffff" };
  assert.equal(C.resolve("a", vars), "#000000");
  assert.equal(C.resolve("#fff", vars), "#ffffff");
  assert.equal(C.resolve("mix(a 50%, b)", vars), "#808080");
  assert.equal(C.resolve("mix(a 50%, mix(a 50%, b))", vars), "#404040");
  assert.throws(() => C.resolve("nope", vars), /unknown colour token/);
});

// ---------------------------------------------------------------- stylesheet parsing

test("contrast: both themes parse with every audited token defined", () => {
  const tokens = new Set(C.PAIRS.flatMap((p) => [p.fg, p.bg]).flatMap((e) => [...String(e).matchAll(/[a-z][a-z0-9-]*/g)].map((m) => m[0])).filter((t) => t !== "mix"));
  for (const theme of ["light", "dark"]) for (const t of tokens) assert.ok(THEMES[theme][t], `${theme} defines --${t}`);
});

test("contrast: the prefers-color-scheme block mirrors the explicit dark theme", () => {
  assert.deepEqual(REPORT.drift, []);
  assert.deepEqual(THEMES.autoDark, THEMES.darkOwn);
});

test("contrast: drift between dark blocks is detected", () => {
  const bad = CSS.replace(/(:root:not\(\[data-theme="light"\]\)\s*\{[^}]*--ink:\s*)#[0-9a-f]+/i, "$1#123456");
  assert.deepEqual(C.audit(bad).drift, ["ink"]);
});

// ---------------------------------------------------------------- every pair, by group

const GROUPS = [...new Set(C.PAIRS.map((p) => p.where))];
for (const theme of ["light", "dark"]) {
  for (const where of GROUPS) {
    test(`contrast ${theme}: ${where}`, () => {
      const rows = REPORT.rows.filter((r) => r.theme === theme && r.where === where);
      assert.ok(rows.length > 0);
      for (const r of rows) assert.ok(r.pass, `${r.fg} (${r.fgHex}) on ${r.bg} (${r.bgHex}) = ${r.ratio}:1 < ${r.min}:1`);
    });
  }
  test(`contrast ${theme}: heat levels step up monotonically and stay distinguishable`, () => {
    const vars = THEMES[theme];
    const ratios = [1, 2, 3, 4].map((i) => C.contrast(C.resolve(`heat-${i}`, vars), vars.sheet));
    for (let i = 1; i < 4; i++) assert.ok(ratios[i] > ratios[i - 1], `heat-${i + 1} stronger than heat-${i}`);
    for (const r of REPORT.rows.filter((x) => x.theme === theme && x.kind === "step")) assert.ok(r.pass, `${r.fg} vs ${r.bg} ${r.ratio}`);
  });
}

test("contrast: the whole audit passes with no failures", () => {
  assert.equal(REPORT.failures.length, 0, REPORT.failures.map((f) => `${f.theme} ${f.fg}/${f.bg} ${f.ratio}`).join("; "));
  assert.ok(REPORT.rows.length >= 150, `audits ${REPORT.rows.length} pairs`);
});

test("contrast: body text thresholds are 4.5 and graphics 3.0", () => {
  assert.equal(C.TEXT, 4.5);
  assert.equal(C.GRAPHIC, 3);
  for (const p of C.PAIRS) assert.equal(p.min, p.kind === "text" ? 4.5 : 3, `${p.fg} on ${p.bg}`);
});

// Pin the repaired values so a later palette tweak cannot silently regress them.
const PINNED = {
  light: { faint: "#606570", graphite: "#444954", danger: "#b8352b", "warn-text": "#85520f", ok: "#1e7a56", "p-claude": "#a94f2d", "p-openai": "#1a7962", "p-system": "#6d7480", "t-cread": "#76808f", "t-cwrite": "#9e6b35", warn: "#a86b1a", "on-claude": "#ffffff", "ctl-border": "#888c91", "heat-1": "#4c968b", "heat-4": "#0e3e38" },
  dark: { "t-cread": "#67778c", "ctl-border": "#606875", "heat-1": "#317a70", "heat-4": "#96ded3" },
};
for (const [theme, map] of Object.entries(PINNED)) {
  test(`contrast ${theme}: repaired colours stay at their audited values`, () => {
    for (const [k, v] of Object.entries(map)) assert.equal(THEMES[theme][k].toLowerCase(), v, `--${k}`);
  });
}

test("contrast: specific previously-failing pairs now pass with margin", () => {
  const L = THEMES.light;
  assert.ok(C.contrast(L["on-pigment"], L["p-openai"]) >= 4.5);
  assert.ok(C.contrast(L["t-cread"], L.fog) >= 3);
  assert.ok(C.contrast(L["p-claude"], L.fog) >= 3);
  assert.ok(C.contrast(L["on-claude"], L["p-claude"]) >= 4.5);
  assert.ok(C.contrast(L.danger, C.mix(L.danger, 8, L.fog)) >= 4.5);
  assert.ok(C.contrast(L["warn-text"], C.mix(L.warn, 16, L.fog)) >= 4.5);
  assert.ok(C.contrast(THEMES.dark["t-cread"], THEMES.dark.sheet) >= 3);
});

test("contrast: heat calendar and form controls actually use the audited tokens", () => {
  for (let i = 1; i <= 4; i++) assert.match(CSS, new RegExp(`\\.hm-cell\\.l${i},\\s*\\.hm-swatch\\.l${i}\\s*\\{\\s*fill: var\\(--heat-${i}\\)`));
  assert.doesNotMatch(CSS, /color-mix\(in srgb, var\(--p-gemini\)/);
  for (const sel of [".select-wrap select", ".login-form input", ".budget-form input", ".preset-form input", ".drill-search"]) {
    const i = CSS.indexOf(`${sel} {`);
    assert.ok(i >= 0, sel);
    assert.match(CSS.slice(i, CSS.indexOf("}", i)), /border: 1px solid var\(--ctl-border\)/, sel);
  }
});

test("contrast: UI scripts and markup carry no hard-coded colours", () => {
  for (const f of fs.readdirSync(path.join(ROOT, "src", "ui")).filter((f) => /\.(js|html)$/.test(f))) {
    const src = fs.readFileSync(path.join(ROOT, "src", "ui", f), "utf8");
    assert.doesNotMatch(src, /#[0-9a-f]{6}\b|rgba?\(/i, f);
  }
});

// ---------------------------------------------------------------- auto-fix

test("contrast fix: fixColor darkens on light backgrounds and keeps hue", () => {
  const fixed = C.fixColor("#a9b9cf", ["#fbfcfd", "#eef1f4"], 3);
  assert.ok(C.contrast(fixed, "#eef1f4") >= 3.05);
  const [r, g, b] = C.parseHex(fixed);
  assert.ok(b > r && b > g, "still bluish");
  assert.ok(C.luminance(fixed) < C.luminance("#a9b9cf"));
});

test("contrast fix: fixColor lightens on dark backgrounds", () => {
  const fixed = C.fixColor("#4f6280", ["#1a2230", "#141a24"], 3);
  assert.ok(C.luminance(fixed) > C.luminance("#4f6280"));
  assert.ok(C.contrast(fixed, "#1a2230") >= 3.05);
});

test("contrast fix: passing colours are returned unchanged", () => {
  assert.equal(C.fixColor("#000000", ["#ffffff"], 4.5), "#000000");
});

test("contrast fix: fixCss repairs a broken palette in every dark block", () => {
  const broken = CSS.replace(/(:root\s*\{[^}]*--faint:\s*)#[0-9a-f]+/i, "$1#c0c4cc").replace(/(--t-cread:\s*)#67778c/gi, "$1#2a3342");
  assert.ok(C.audit(broken).failures.length >= 4);
  const { css, changes } = C.fixCss(broken);
  assert.deepEqual(changes.map((c) => `${c.theme}:${c.token}`).sort(), ["dark:t-cread", "light:faint"]);
  const after = C.audit(css);
  assert.equal(after.failures.length, 0);
  assert.deepEqual(after.drift, [], "auto-dark block updated in step");
});

test("contrast CLI: exits 0 and reports every pair passing", () => {
  const out = execFileSync(process.execPath, [path.join(ROOT, "scripts", "check-contrast.mjs")], { encoding: "utf8" });
  assert.match(out, /(\d+)\/\1 pairs pass WCAG 2\.1 AA/);
  assert.doesNotMatch(out, /^FAIL/m);
});

test("contrast CLI: --json is parseable and lists both themes", () => {
  const r = spawnSync(process.execPath, [path.join(ROOT, "scripts", "check-contrast.mjs"), "--json"], { encoding: "utf8" });
  assert.equal(r.status, 0);
  const j = JSON.parse(r.stdout);
  assert.deepEqual([...new Set(j.rows.map((x) => x.theme))], ["light", "dark"]);
  assert.equal(j.failures.length, 0);
});

// ================================================================ i18n

import * as I from "../src/ui/i18n.js";
import { fmtCountdown, fmtRelative, fmtTokens, providerMeta } from "../src/ui/format.js";
import { fmtChange, previousPeriod } from "../src/ui/analytics.js";
import { buildReport } from "../src/ui/report.js";
import { BUILTIN_PRESETS, upsertPreset } from "../src/ui/presets.js";
import { SHORTCUTS, shortcutFor } from "../src/ui/shortcuts.js";
import { AUTO_REFRESH_OPTIONS } from "../src/ui/autorefresh.js";
import { parseUrlState, serializeUrlState } from "../src/ui/urlstate.js";
import { HTML, SERVER_TIME, withApp, flush } from "./fixtures/ui-harness.mjs";
import { Event, documentFromHtml } from "./fixtures/mini-dom.mjs";

const UI_DIR = path.join(ROOT, "src", "ui");
const ZH = I.DICT["zh-CN"];
const EN = I.DICT["en-US"];
const CJK = /[　-〿㐀-鿿＀-￯]/;
/** Keys whose English value names Chinese on purpose (the language switch itself). */
const EN_CJK_OK = new Set(["lang.zh", "lang.zhName"]);

/** Run `fn` in a language, always restoring zh-CN. */
function inLang(lang, fn) {
  I.setLang(lang);
  try {
    return fn();
  } finally {
    I.setLang("zh-CN");
  }
}

test("i18n: zh-CN is the default and both languages are offered", () => {
  assert.deepEqual(I.LANGS, ["zh-CN", "en-US"]);
  assert.equal(I.DEFAULT_LANG, "zh-CN");
  assert.equal(I.getLang(), "zh-CN");
  assert.ok(Object.isFrozen(I.DICT) && Object.isFrozen(ZH) && Object.isFrozen(EN));
});

test("i18n dictionary: zh-CN and en-US have exactly the same key set", () => {
  const z = Object.keys(ZH).sort();
  const e = Object.keys(EN).sort();
  assert.deepEqual(z.filter((k) => !(k in EN)), [], "missing in en-US");
  assert.deepEqual(e.filter((k) => !(k in ZH)), [], "missing in zh-CN");
  assert.equal(z.length, e.length);
  assert.ok(z.length >= 450, `${z.length} keys`);
});

test("i18n dictionary: no empty or whitespace-only messages in either language", () => {
  for (const [lang, d] of Object.entries(I.DICT)) {
    for (const [k, v] of Object.entries(d)) {
      const forms = v && typeof v === "object" ? [v.one, v.other] : [v];
      for (const f of forms) assert.ok(typeof f === "string" && f.trim().length > 0, `${lang} ${k}`);
    }
  }
});

test("i18n dictionary: every message uses the same {placeholders} in both languages", () => {
  for (const k of Object.keys(ZH)) assert.deepEqual(I.placeholders(EN[k]), I.placeholders(ZH[k]), k);
});

test("i18n dictionary: plural messages define one/other with identical placeholders", () => {
  for (const [k, v] of Object.entries(EN)) {
    if (typeof v !== "object") continue;
    assert.deepEqual(Object.keys(v).sort(), ["one", "other"], k);
    const ph = (s) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();
    assert.deepEqual(ph(v.one), ph(v.other), k);
  }
});

test("i18n dictionary: placeholders are well-formed (no stray braces)", () => {
  for (const [lang, d] of Object.entries(I.DICT)) {
    for (const [k, v] of Object.entries(d)) {
      for (const f of typeof v === "object" ? [v.one, v.other] : [v]) {
        const stripped = f.replace(/\{[a-zA-Z0-9_]+\}/g, "");
        assert.doesNotMatch(stripped, /[{}]/, `${lang} ${k}: ${f}`);
      }
    }
  }
});

test("i18n dictionary: English messages contain no Chinese (except the language switch)", () => {
  for (const [k, v] of Object.entries(EN)) {
    if (EN_CJK_OK.has(k)) continue;
    for (const f of typeof v === "object" ? [v.one, v.other] : [v]) assert.doesNotMatch(f, CJK, `${k}: ${f}`);
  }
});

test("i18n dictionary: Chinese messages are actually translated (not copied English sentences)", () => {
  let same = 0;
  for (const k of Object.keys(ZH)) if (typeof EN[k] === "string" && ZH[k] === EN[k] && /[a-z]{4,} [a-z]{3,}/i.test(EN[k])) same++;
  assert.equal(same, 0);
});

test("i18n: normalizeLang accepts common spellings and rejects the rest", () => {
  for (const v of ["en", "EN", "en-US", "en_GB", "en-us"]) assert.equal(I.normalizeLang(v), "en-US", v);
  for (const v of ["zh", "ZH", "zh-CN", "zh_TW", "zh-Hans"]) assert.equal(I.normalizeLang(v), "zh-CN", v);
  for (const v of ["", null, undefined, "fr", "english", "e", "<script>"]) assert.equal(I.normalizeLang(v), null, String(v));
});

test("i18n: t() interpolates, keeps unknown placeholders visible and falls back to the key", () => {
  assert.equal(I.t("sync.devices", { n: 3 }), "3 台设备");
  assert.equal(I.tIn("en-US", "ledger.dayOnly", { day: "2026-12-14" }), "Only 2026-12-14");
  assert.equal(I.interpolate("a {x} {y}", { x: 1 }), "a 1 {y}");
  assert.equal(I.t("no.such.key"), "no.such.key");
  assert.equal(I.tIn("fr", "refresh"), "刷新", "unknown language → zh-CN");
});

test("i18n: interpolated values are inserted literally (never re-interpreted)", () => {
  const evil = `<img src=x onerror=alert(1)> {n} $&`;
  assert.equal(I.tIn("en-US", "preset.saved", { name: evil }), `Saved “${evil}”`);
  assert.equal(I.t("preset.saved", { name: "$1$'" }), "已保存「$1$'」");
});

test("i18n: English plurals pick one/other from n", () => {
  assert.equal(I.tIn("en-US", "sync.devices", { n: 1 }), "1 device");
  assert.equal(I.tIn("en-US", "sync.devices", { n: 2 }), "2 devices");
  assert.equal(I.tIn("en-US", "sync.devices", { n: 0 }), "0 devices");
  assert.equal(I.tIn("en-US", "rel.day", { n: 1 }), "1 day ago");
});

test("i18n: setLang notifies listeners only on a real change; unsubscribe works", () => {
  const seen = [];
  const off = I.onLangChange((l) => seen.push(l));
  try {
    assert.equal(I.setLang("zh"), false);
    assert.equal(I.setLang("en"), true);
    assert.equal(I.getLang(), "en-US");
    assert.equal(I.isEnglish(), true);
    assert.equal(I.setLang("bogus"), true, "unknown → default zh-CN");
    off();
    I.setLang("en");
  } finally {
    I.setLang("zh-CN");
  }
  assert.deepEqual(seen, ["en-US", "zh-CN"]);
});

test("i18n: initial language — URL beats storage beats default", () => {
  const store = (v) => ({ getItem: () => v });
  assert.equal(I.resolveInitialLang("?lang=en", store("zh-CN")), "en-US");
  assert.equal(I.resolveInitialLang("?lang=zh", store("en-US")), "zh-CN");
  assert.equal(I.resolveInitialLang("", store("en-US")), "en-US");
  assert.equal(I.resolveInitialLang("?lang=xx", store("en-US")), "en-US", "invalid URL value ignored");
  assert.equal(I.resolveInitialLang("", store("garbage")), "zh-CN");
  assert.equal(I.resolveInitialLang("", { getItem: () => { throw new Error("denied"); } }), "zh-CN");
  assert.equal(I.resolveInitialLang(undefined, null), "zh-CN");
});

test("i18n: saveLang persists and reports storage failures", () => {
  const m = new Map();
  assert.equal(I.saveLang({ setItem: (k, v) => m.set(k, v) }, "en-US"), true);
  assert.equal(m.get(I.LANG_KEY), "en-US");
  assert.equal(I.saveLang({ setItem: () => { throw new Error("quota"); } }, "en-US"), false);
});

test("url: ?lang= is parsed through the allow-list and omitted for the default", () => {
  assert.equal(parseUrlState("?lang=en").lang, "en-US");
  assert.equal(parseUrlState("?lang=ZH").lang, "zh-CN");
  assert.equal(parseUrlState("?lang=fr").lang, undefined);
  assert.equal(parseUrlState("?lang=%3Cscript%3E").lang, undefined);
  assert.equal(serializeUrlState({ lang: "zh-CN" }), "");
  assert.equal(serializeUrlState({ lang: "en-US" }), "?lang=en");
  assert.equal(serializeUrlState({ lang: "klingon" }), "");
  const qs = serializeUrlState({ range: "7d", tab: "model", q: "opus", lang: "en-US" });
  assert.deepEqual(parseUrlState(qs), { range: "7d", tab: "model", q: "opus", lang: "en-US" });
});

// ---------------------------------------------------------------- coverage of the code base

/** t("literal") / t(`literal`) keys used anywhere in the UI (template keys with ${} are skipped). */
function usedKeys() {
  const keys = new Set();
  for (const f of fs.readdirSync(UI_DIR).filter((f) => f.endsWith(".js") && f !== "i18n.js")) {
    const src = fs.readFileSync(path.join(UI_DIR, f), "utf8");
    for (const m of src.matchAll(/\bt(?:In)?\((?:"[^"]*",\s*)?["'`]([a-zA-Z][\w.]*)["'`]/g)) keys.add(m[1]);
    for (const m of src.matchAll(/\b(?:opt|part|named|nameCol|qstate)\([^)]*?["']([a-z]+\.[\w.]+)["']/g)) keys.add(m[1]);
  }
  return keys;
}

test("i18n coverage: every literal key used by the UI exists in the dictionary", () => {
  const keys = usedKeys();
  assert.ok(keys.size >= 280, `${keys.size} keys referenced`);
  for (const k of keys) assert.ok(k in ZH, `missing key ${k}`);
});

test("i18n coverage: every data-i18n* key in index.html exists", () => {
  const found = [...HTML.matchAll(/data-i18n(?:-aria-label|-title|-placeholder)?="([^"]+)"/g)].map((m) => m[1]);
  assert.ok(found.length >= 70, `${found.length} static bindings`);
  for (const k of found) assert.ok(k in ZH, k);
});

test("i18n coverage: no Chinese copy left in UI code outside the dictionary (comments excluded)", () => {
  for (const f of fs.readdirSync(UI_DIR).filter((f) => f.endsWith(".js") && f !== "i18n.js")) {
    const code = fs
      .readFileSync(path.join(UI_DIR, f), "utf8")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/(^|[^:"'`])\/\/.*$/gm, "$1");
    const hits = code.split("\n").filter((l) => CJK.test(l));
    assert.deepEqual(hits, [], f);
  }
});

test("i18n coverage: every Chinese string in index.html is bound or set at runtime", () => {
  const doc = documentFromHtml(HTML);
  const runtime = new Set(["themeBtn", "themeLabel"]); // syncThemeLabel() owns these
  const bad = [];
  (function walk(n) {
    if (n.nodeType !== 1) return;
    if (n.localName === "script" || n.localName === "style" || n.localName === "title") return;
    const own = (n.childNodes || []).filter((c) => c.nodeType === 3).map((c) => c.textContent).join("");
    if (CJK.test(own) && !n.hasAttribute("data-i18n") && !runtime.has(n.id)) bad.push(`text <${n.localName}#${n.id}> ${own.trim()}`);
    for (const a of ["aria-label", "title", "placeholder"]) {
      const v = n.getAttribute(a);
      if (v && CJK.test(v) && !n.hasAttribute(`data-i18n-${a}`) && !runtime.has(n.id)) bad.push(`${a} <${n.localName}#${n.id}> ${v}`);
    }
    for (const c of n.childNodes || []) walk(c);
  })(doc.documentElement);
  assert.deepEqual(bad, []);
  assert.match(HTML, /<title>[^<]*<\/title>/, "title is set by applyStatic");
});

// ---------------------------------------------------------------- formatters

test("i18n format: token counts use 万/亿 in Chinese and K/M/B in English", () => {
  assert.equal(fmtTokens(195000), "19.5 万");
  assert.equal(fmtTokens(123456789), "1.23 亿");
  inLang("en-US", () => {
    assert.equal(fmtTokens(195000), "195K");
    assert.equal(fmtTokens(12345), "12.3K");
    assert.equal(fmtTokens(4_560_000), "4.56M");
    assert.equal(fmtTokens(45_600_000), "45.6M");
    assert.equal(fmtTokens(1_230_000_000), "1.23B");
    assert.equal(fmtTokens(9999), "9,999");
    assert.equal(fmtTokens(-20000), "-20K");
  });
});

test("i18n format: relative times and countdowns are localised", () => {
  const now = 10_000_000_000;
  assert.equal(fmtRelative(now - 5 * 60000, now), "5 分钟前");
  inLang("en-US", () => {
    assert.equal(fmtRelative(0, now), "never");
    assert.equal(fmtRelative(now, now), "just now");
    assert.equal(fmtRelative(now - 5 * 60000, now), "5 min ago");
    assert.equal(fmtRelative(now - 3 * 3600000, now), "3 h ago");
    assert.equal(fmtRelative(now - 86400000, now), "1 day ago");
    assert.equal(fmtRelative(now - 3 * 86400000, now), "3 days ago");
    assert.equal(fmtCountdown(now / 1000 - 1, now), "Reset");
    assert.equal(fmtCountdown(now / 1000 + 90061, now), "resets in 1d 1h");
    assert.equal(fmtCountdown(now / 1000 + 3720, now), "resets in 1h 2m");
    assert.equal(fmtCountdown(now / 1000 + 30, now), "resets in 1 min");
  });
});

test("i18n format: change wording, provider names and comparison labels", () => {
  assert.equal(fmtChange({ dir: "flat" }), "持平");
  inLang("en-US", () => {
    assert.equal(fmtChange({ dir: "flat" }), "flat");
    assert.equal(fmtChange({ dir: "new" }), "new");
    assert.equal(fmtChange({ dir: "up", pp: 1.25 }), "+1.3 pp");
    assert.equal(fmtChange({ dir: "up", pct: 12.34 }), "+12.3%");
    assert.equal(providerMeta("other").long, "Other providers");
    assert.equal(providerMeta("system").label, "System");
    assert.equal(providerMeta("").label, "Other");
  });
  const p = previousPeriod("7d", SERVER_TIME);
  assert.equal(p.label, "上 7 天", "the API label stays zh-CN");
  assert.equal(p.labelKey, "cmp.prev.days");
  assert.equal(I.tIn("en-US", p.labelKey, { n: p.labelN }), "previous 7 days");
  assert.equal(I.tIn("en-US", previousPeriod("month", SERVER_TIME).labelKey), "same point last month");
});

test("i18n report: Markdown and plain text headings follow the language", () => {
  const model = { period: "x", totals: [["k", "v"]], comparison: "c", forecast: ["f"], sections: [{ title: "s", columns: ["a"], rows: [] }] };
  const zh = buildReport(model, "markdown");
  assert.match(zh, /^# UsageHub 用量账单/);
  assert.match(zh, /- \*\*k\*\*：v/);
  inLang("en-US", () => {
    const md = buildReport(model, "markdown");
    assert.match(md, /^# UsageHub usage ledger/);
    assert.match(md, /- Range: x/);
    assert.match(md, /## Totals\n- \*\*k\*\*: v\n- \*\*Change\*\*: c/);
    assert.match(md, /## Projection and budget/);
    assert.match(md, /_No records_/);
    assert.match(md, /_Generated by UsageHub; usage metadata only\._$/);
    const txt = buildReport(model, "text");
    assert.match(txt, /\[Totals\]\nk: v/);
    assert.match(txt, /\(No records\)/);
    assert.doesNotMatch(md + txt, CJK);
  });
});

test("i18n presets: built-in names are localised and reserved in both languages", () => {
  assert.equal(BUILTIN_PRESETS[0].name, "美国 5 号 Claude 本月");
  inLang("en-US", () => {
    assert.deepEqual(BUILTIN_PRESETS.map((p) => p.name), ["US node 5 Claude, this month", "Local Gemini, today", "All models, last 7 days"]);
    assert.equal(upsertPreset([], "美国 5 号 Claude 本月", {}).error, "That name belongs to a built-in preset; pick another.");
    assert.equal(upsertPreset([], "", {}).error, "Give the preset a name.");
  });
  assert.match(upsertPreset([], "Local Gemini, today", {}).error, /内置/);
  for (const p of BUILTIN_PRESETS) assert.doesNotMatch(p.state.q, CJK, "search terms are language-neutral");
});

test("i18n shortcuts + auto refresh: labels follow the language; l toggles the language", () => {
  assert.equal(SHORTCUTS[0].label, "刷新用量数据");
  inLang("en-US", () => {
    assert.equal(SHORTCUTS[0].label, "Refresh usage data");
    assert.deepEqual(AUTO_REFRESH_OPTIONS.map((o) => o.label), ["Off", "30 s", "60 s", "5 min"]);
    for (const s of SHORTCUTS) assert.doesNotMatch(s.label, CJK);
  });
  assert.ok(SHORTCUTS.some((s) => s.keys[0] === "l"));
  assert.equal(shortcutFor({ key: "l", target: null }), "lang");
  assert.equal(shortcutFor({ key: "L", target: null }), "lang");
  assert.equal(shortcutFor({ key: "l", ctrlKey: true, target: null }), null);
});

// ---------------------------------------------------------------- the running app

/** Every visible string in the DOM: text nodes and user-facing attributes. */
function strings(root) {
  const out = [];
  const ATTRS = ["aria-label", "title", "placeholder", "aria-valuetext", "label", "alt"];
  (function walk(n, inZh) {
    if (n.nodeType === 3) {
      if (n.textContent.trim()) out.push({ text: n.textContent, inZh, where: n.parentNode?.id || n.parentNode?.localName });
      return;
    }
    if (n.nodeType !== 1 && n.nodeType !== 9) return;
    if (n.localName === "script" || n.localName === "style") return;
    const zh = inZh || n.getAttribute?.("lang") === "zh-CN";
    for (const a of ATTRS) {
      const v = n.getAttribute?.(a);
      if (v) out.push({ text: v, inZh: zh, where: `${n.id || n.localName}@${a}` });
    }
    if (n.localName === "textarea" && n.value) out.push({ text: n.value, inZh: zh, where: n.id });
    for (const c of n.childNodes || []) walk(c, zh);
  })(root.documentElement || root, false);
  return out;
}

function assertNoChinese(doc, label) {
  const bad = strings(doc).filter((s) => !s.inZh && CJK.test(s.text));
  assert.deepEqual(bad.map((b) => `${b.where}: ${b.text.slice(0, 60)}`), [], label);
}

/** Distinctive English sentences (several words) that must not survive a switch back to Chinese. */
const EN_SENTENCES = Object.entries(EN)
  .filter(([k, v]) => typeof v === "string" && !/\{/.test(v) && v.split(" ").length >= 3 && !ZH[k].includes(v))
  .map(([, v]) => v);

function assertNoEnglishCopy(doc, label) {
  const all = strings(doc).map((s) => s.text).join("\n");
  const hits = EN_SENTENCES.filter((v) => all.includes(v));
  assert.deepEqual(hits, [], label);
}

test("app i18n: ?lang=en boots in English with no Chinese anywhere in text or ARIA", async () => {
  await withApp({ search: "?lang=en" }, async (app) => {
    assert.equal(app.doc.documentElement.getAttribute("lang"), "en-US");
    assert.equal(app.doc.title, "UsageHub usage ledger");
    assert.equal(app.$("ledgerTitle").textContent, "Spent today");
    assert.equal(app.$("totalTokens").textContent, "195K");
    assert.match(app.$("liveStatus").textContent, /^Refreshed: Spent today /);
    assertNoChinese(app.doc, "after boot");
  });
});

test("app i18n: the default stays Chinese with no English copy", async () => {
  await withApp(async (app) => {
    assert.equal(app.doc.documentElement.getAttribute("lang"), "zh-CN");
    assert.equal(app.$("ledgerTitle").textContent, "今天花费");
    assertNoEnglishCopy(app.doc, "zh boot");
  });
});

test("app i18n: 中 / EN toggle switches live, without a reload or refetch", async () => {
  await withApp(async (app) => {
    const n = app.dashCalls().length;
    const btns = app.$("langSeg").querySelectorAll("button");
    assert.deepEqual(btns.map((b) => b.textContent), ["中", "EN"]);
    assert.deepEqual(btns.map((b) => b.getAttribute("aria-pressed")), ["true", "false"]);
    assert.deepEqual(btns.map((b) => b.getAttribute("lang")), ["zh-CN", "en-US"]);
    btns[1].click();
    await flush();
    assert.equal(app.dashCalls().length, n, "no refetch");
    assert.deepEqual(btns.map((b) => b.getAttribute("aria-pressed")), ["false", "true"]);
    assert.equal(app.doc.documentElement.getAttribute("lang"), "en-US");
    assert.equal(app.$("liveStatus").textContent, "Interface language switched to English");
    assert.match(globalThis.history.lastUrl, /[?&]lang=en\b/);
    assert.equal(globalThis.localStorage.getItem(I.LANG_KEY), "en-US");
    assertNoChinese(app.doc, "after switching to English");
  });
});

test("app i18n: switching back to Chinese leaves no English residue", async () => {
  await withApp({ search: "?lang=en" }, async (app) => {
    app.$("langSeg").querySelectorAll("button")[0].click();
    await flush();
    assert.equal(app.doc.documentElement.getAttribute("lang"), "zh-CN");
    assert.equal(app.$("liveStatus").textContent, "界面语言已切换为中文");
    assert.doesNotMatch(globalThis.history.lastUrl || "", /lang=/, "default language is not written to the URL");
    assert.equal(app.$("totalTokens").textContent, "19.5 万");
    assertNoEnglishCopy(app.doc, "back in Chinese");
  });
});

test("app i18n: stored preference is honoured; ?lang= overrides it", async () => {
  await withApp({ storage: { [I.LANG_KEY]: "en-US" } }, async (app) => {
    assert.equal(app.doc.documentElement.getAttribute("lang"), "en-US");
    assert.equal(app.$("refreshBtn").textContent.trim(), "Refresh");
  });
  await withApp({ search: "?lang=zh", storage: { [I.LANG_KEY]: "en-US" } }, async (app) => {
    assert.equal(app.doc.documentElement.getAttribute("lang"), "zh-CN");
    assert.equal(app.$("refreshBtn").textContent.trim(), "刷新");
  });
});

test("app i18n: the l shortcut toggles the language both ways", async () => {
  await withApp(async (app) => {
    app.press("l");
    await flush();
    assert.equal(I.getLang(), "en-US");
    assert.equal(app.$("themeLabel").textContent, "Dark");
    app.press("l");
    await flush();
    assert.equal(I.getLang(), "zh-CN");
    assert.equal(app.$("themeLabel").textContent, "深色");
  });
});

test("app i18n: popstate to ?lang=en switches language without refetching", async () => {
  await withApp(async (app) => {
    const n = app.dashCalls().length;
    globalThis.location.search = "?lang=en";
    app.win.dispatch("popstate");
    await flush();
    assert.equal(I.getLang(), "en-US");
    assert.equal(app.dashCalls().length, n);
    assert.equal(app.$("ledgerTitle").textContent, "Spent today");
  });
});

test("app i18n: every drilldown tab, expanded detail and the summary are English", async () => {
  await withApp({ search: "?lang=en" }, async (app) => {
    for (const id of ["provider", "account", "model", "device", "project", "events"]) {
      app.$(`tab-${id}`).click();
      await flush();
      const row = app.$("drillPanel").querySelector("tbody tr.data-row");
      if (row) {
        app.key(row, "Enter");
        await flush(10);
      }
      assertNoChinese(app.doc, `tab ${id}`);
    }
    assert.deepEqual(
      app.$("drillTabs").querySelectorAll(".tab-label").map((b) => b.textContent),
      ["Providers & clients", "Accounts", "Models", "Devices", "Projects", "Events"],
    );
    app.$("reportBtn").click();
    await flush();
    const md = app.$("reportText").value;
    assert.match(md, /^# UsageHub usage ledger\n/);
    assert.match(md, /\*\*Spend\*\*: /);
    assertNoChinese(app.doc, "report open");
  });
});

test("app i18n: chart, heat calendar tooltips and keyboard help are English", async () => {
  await withApp({ search: "?lang=en" }, async (app) => {
    app.key(app.$("trendChart"), "ArrowRight");
    app.key(app.$("heatmap"), "End");
    app.$("helpBtn").click();
    await flush();
    assert.match(app.$("trendChart").getAttribute("aria-label"), /^Per-provider stacked chart of /);
    assert.match(app.$("heatmap").getAttribute("aria-label"), /heat calendar for the last 90 days/);
    assert.match(app.$("heatTip").textContent, /^(Mon|Tue|Wed|Thu|Fri|Sat|Sun) \d{4}-\d{2}-\d{2}Spend/);
    assert.ok(app.$("shortcutList").textContent.includes("Refresh usage data"));
    assertNoChinese(app.doc, "tooltips + help");
  });
});

test("app i18n: switching while a tooltip, the report and help are open re-renders them", async () => {
  await withApp(async (app) => {
    app.$("reportBtn").click();
    await flush();
    assert.match(app.$("reportText").value, /^# UsageHub 用量账单/);
    app.press("l", {}, app.doc.body);
    await flush();
    // The report is modal: only Esc acts, so switch with the button instead.
    app.$("langSeg").querySelectorAll("button")[1].click();
    await flush();
    assert.match(app.$("reportText").value, /^# UsageHub usage ledger/);
    assertNoChinese(app.doc, "with dialog open");
  });
});

test("app i18n: budgets, forecast and alerts are English", async () => {
  const H = 3600000;
  const D = 24 * H;
  const over = { forecast: { day: { cost_usd: 2, elapsed_ms: 12 * H, period_ms: D, byProvider: [{ provider: "claude", cost_usd: 2, total_tokens: 1 }] }, month: { cost_usd: 30, elapsed_ms: 15 * D, period_ms: 30 * D, byProvider: [] } } };
  await withApp({ search: "?lang=en", over, prefs: { currency: "USD" }, storage: { "cuh.budget.v1": { daily: 1.5 } } }, async (app) => {
    const day = app.$("forecastDay");
    assert.equal(day.dataset.level, "over");
    assert.match(day.textContent, /Today, projected\$4\.00/);
    assert.match(day.textContent, /Budget \$1\.50 · 133% used · over budget/);
    assert.equal(day.querySelector("[role=meter]").getAttribute("aria-label"), "Today budget used");
    assert.match(app.$("liveStatus").textContent, /Today spend has reached 133% of the budget, over budget/);
    app.$("budgetDaily").value = "-1";
    app.$("budgetForm").dispatchEvent(new Event("submit"));
    assert.equal(app.$("budgetError").textContent, "Daily budget must be a number greater than 0.");
    assertNoChinese(app.doc, "budget");
  });
});

test("app i18n: comparison mode uses localised period names and change words", async () => {
  const over = { comparison: { label: "昨天同时段", labelKey: "cmp.prev.today", labelN: null, summary: { cost_usd: 1.95, total_tokens: 100000, requests: 4, cache_hit_rate_pct: 42.5 } } };
  await withApp({ search: "?lang=en&cmp=1", over, prefs: { currency: "USD" } }, async (app) => {
    assert.equal(app.$("compareLine").textContent, "vs same time yesterday = flat ($1.95 → $1.95)");
    assert.equal(app.doc.querySelector('[data-delta="cacheHit"]').textContent, "= flat");
    assert.equal(app.doc.querySelector('[data-delta="cacheHit"]').title, "same time yesterday: 42.5%");
    assertNoChinese(app.doc, "compare");
  });
});

test("app i18n: search matches device classes in either language", async () => {
  await withApp({ search: "?lang=en&tab=device&q=US%20fleet" }, async (app) => {
    assert.ok(app.$("drillPanel").textContent.includes("us-5-node-1"));
  });
  await withApp({ search: "?lang=en&tab=device&q=%E7%BE%8E%E5%9B%BD%E9%9B%86%E7%BE%A4" }, async (app) => {
    assert.ok(app.$("drillPanel").textContent.includes("us-5-node-1"), "the Chinese label still matches in English");
  });
});

test("app i18n: login screen and its errors are English", async () => {
  await withApp({ search: "?lang=en", status: { authenticated: false } }, async (app) => {
    assert.equal(app.$("loginView").hidden, false);
    app.$("loginForm").dispatchEvent(new Event("submit"));
    await flush();
    assert.equal(app.$("loginError").textContent, "Enter the access key first.");
    assertNoChinese(app.doc, "login");
  });
});

test("app i18n: load errors and the retry button are English", async () => {
  await withApp(
    {
      search: "?lang=en",
      dashboard: () => {
        throw new Error("boom");
      },
    },
    async (app) => {
      assert.match(app.$("errorBanner").textContent, /^Could not load data: .*Retry$/);
      assert.equal(app.$("syncLine").textContent, "Failed to load");
      assertNoChinese(app.doc, "error");
    },
  );
});
