#!/usr/bin/env node
// WCAG 2.1 contrast auditor for src/ui/styles.css — zero dependencies.
//
// Parses the light (:root), dark (:root[data-theme="dark"]) and auto-dark
// (@media (prefers-color-scheme: dark)) custom-property blocks, resolves every
// foreground/background pairing the UI actually paints (see PAIRS), and checks it against
// WCAG 2.1: 4.5:1 for body text (1.4.3) and 3:1 for large text, UI component boundaries,
// focus indicators and meaningful graphics (1.4.11).
//
//   node scripts/check-contrast.mjs          report; exit 1 if any pair fails
//   node scripts/check-contrast.mjs --json   machine-readable report
//   node scripts/check-contrast.mjs --fix    nudge failing foreground variables toward
//                                            black/white (hue kept) and rewrite styles.css
//
// The module also exports its helpers so tests can pin every ratio.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const TEXT = 4.5;
export const GRAPHIC = 3;
export const CSS_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "ui", "styles.css");

// ---------- colour maths ----------

/** "#abc" / "#aabbcc" → [r, g, b] (0–255). Throws on anything else. */
export function parseHex(hex) {
  const m = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(String(hex).trim());
  if (!m) throw new Error(`not a hex colour: ${hex}`);
  let h = m[1];
  if (h.length === 3) h = [...h].map((c) => c + c).join("");
  return [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16));
}

export function toHex(rgb) {
  return `#${rgb.map((v) => Math.round(Math.min(255, Math.max(0, v))).toString(16).padStart(2, "0")).join("")}`;
}

/** WCAG 2.1 relative luminance (sRGB, 0.04045 threshold as in the spec's errata). */
export function luminance(hex) {
  const [r, g, b] = parseHex(hex).map((v) => {
    const c = v / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** (L1 + 0.05) / (L2 + 0.05), lighter over darker; 1 … 21. */
export function contrast(a, b) {
  const la = luminance(a);
  const lb = luminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

/** CSS `color-mix(in srgb, a p%, b)` — also alpha-compositing `a` at p% over `b`. */
export function mix(a, pct, b) {
  const x = parseHex(a);
  const y = parseHex(b);
  const p = pct / 100;
  return toHex(x.map((v, i) => v * p + y[i] * (1 - p)));
}

// ---------- CSS parsing ----------

function declarations(block) {
  const out = {};
  for (const m of block.matchAll(/--([a-z0-9-]+)\s*:\s*([^;]+);/gi)) out[m[1]] = m[2].trim();
  return out;
}

/** Body of the first `{…}` after `selector` (no nesting inside custom-property blocks). */
function blockAfter(css, selectorRe) {
  const m = selectorRe.exec(css);
  if (!m) return null;
  const open = css.indexOf("{", m.index + m[0].length - 1);
  const close = css.indexOf("}", open);
  return css.slice(open + 1, close);
}

/** { light, dark, autoDark } maps of hex-valued custom properties. */
export function parseThemes(css) {
  const light = blockAfter(css, /(^|\n):root\s*\{/);
  const dark = blockAfter(css, /:root\[data-theme="dark"\]\s*\{/);
  const media = /@media\s*\(prefers-color-scheme:\s*dark\)\s*\{\s*:root:not\(\[data-theme="light"\]\)\s*\{/.exec(css);
  const autoDark = media ? css.slice(media.index + media[0].length, css.indexOf("}", media.index + media[0].length)) : null;
  if (!light || !dark) throw new Error("styles.css: missing :root or dark theme block");
  const hexOnly = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => /^#[0-9a-f]{3,6}$/i.test(v)));
  const d = hexOnly(declarations(dark));
  // Dark tokens inherit light ones they do not override.
  return {
    light: hexOnly(declarations(light)),
    dark: { ...hexOnly(declarations(light)), ...d },
    darkOwn: d,
    autoDark: autoDark ? hexOnly(declarations(autoDark)) : null,
  };
}

/**
 * Resolve a colour expression against a theme:
 *   "ink"                     → var(--ink)
 *   "#ffffff"                 → literal
 *   "mix(danger 8%, fog)"     → color-mix(in srgb, var(--danger) 8%, var(--fog))
 * Mixes nest: "mix(warn 16%, mix(danger 8%, fog))".
 */
export function resolve(expr, vars) {
  const s = String(expr).trim();
  if (s.startsWith("#")) return toHex(parseHex(s));
  const m = /^mix\(\s*(.+?)\s+(\d+(?:\.\d+)?)%\s*,\s*(.+)\)$/.exec(s);
  if (m) return mix(resolve(m[1], vars), Number(m[2]), resolve(m[3], vars));
  if (!(s in vars)) throw new Error(`unknown colour token --${s}`);
  return toHex(parseHex(vars[s]));
}

// ---------- what the UI paints ----------

const SURFACES = ["fog", "sheet"];
const each = (fgs, bgs, min, kind, where) => fgs.flatMap((fg) => bgs.map((bg) => ({ fg, bg, min, kind, where })));

/**
 * Every pairing that carries meaning. `fg` must be a plain token for --fix to repair it.
 * Backgrounds that are translucent in CSS are listed already composited onto their surface.
 */
export const PAIRS = [
  // Body copy, secondary and tertiary text on every surface they sit on.
  ...each(["ink", "graphite", "faint"], [...SURFACES, "wash", "mix(wash 55%, sheet)", "mix(danger 8%, fog)"], TEXT, "text", "正文 / 弱字 / 辅助字"),
  // Inverted controls: selected segments, pressed chips, primary buttons, tooltips, skip link.
  ...each(["sheet"], ["ink"], TEXT, "text", "反白按钮 / 选中分段 / 提示框"),
  // Status text: errors, warnings, budget lines, delta tones.
  ...each(["danger"], [...SURFACES, "mix(danger 8%, fog)"], TEXT, "text", "报错 / 超预算文字"),
  ...each(["warn-text"], [...SURFACES, "mix(warn 16%, sheet)", "mix(warn 16%, fog)"], TEXT, "text", "告警文字 / 徽章 / 涨跌（变差）"),
  ...each(["ok"], SURFACES, TEXT, "text", "涨跌（变好）"),
  ...each(["focus"], SURFACES, TEXT, "text", "排序指示 / 强调文字"),
  // Labels printed inside provider-coloured cost strips.
  ...each(["on-pigment"], ["p-openai", "p-gemini", "p-other"], TEXT, "text", "厂商色条内文字"),
  ...each(["on-claude"], ["p-claude"], TEXT, "text", "厂商色条内文字（Claude）"),
  // Graphics: provider pigments (bars, lines, dots, legend swatches).
  ...each(["p-claude", "p-openai", "p-gemini", "p-other", "p-system"], SURFACES, GRAPHIC, "graphic", "厂商色（柱 / 线 / 图例）"),
  // Token composition bar segments.
  ...each(["t-input", "t-output", "t-cread", "t-cwrite", "t-reason"], SURFACES, GRAPHIC, "graphic", "Token 构成条"),
  // 90-day heat calendar: every level that means "had usage" must be visible on the panel.
  ...each(["heat-1", "heat-2", "heat-3", "heat-4"], SURFACES, GRAPHIC, "graphic", "热力日历档位"),
  // Budget meter fills against their track, status dots, banner rule.
  ...each(["ok", "warn", "danger"], ["wash", ...SURFACES], GRAPHIC, "graphic", "预算进度条 / 状态点 / 横幅边线"),
  // What-if simulator comparison bars (current = graphite, after = focus blue) on their track.
  ...each(["graphite", "focus"], ["wash", "sheet"], GRAPHIC, "graphic", "成本模拟对比条"),
  // Account insight view: table text, projection warning, share values (dialogs sit on --sheet).
  ...each(["ink", "graphite", "warn-text"], ["sheet"], TEXT, "text", "账号洞察表格 / 预测警示 / 占比数值"),
  // Web Agent Workspace (.ws-*) surfaces, status badges, banners, tool cards, file drawer & delete confirm.
  ...each(["ink", "graphite", "faint"], ["sheet", "fog", "wash"], TEXT, "text", "工作台侧栏 / 消息 / 文件抽屉文字"),
  ...each(["ok", "warn-text", "danger", "focus"], ["fog", "sheet"], TEXT, "text", "工作台状态徽章 / 工具状态 / 预览操作"),
  ...each(["focus"], ["mix(sheet 94%, focus)"], TEXT, "text", "工作台拖拽上传提示层"),
  ...each(["warn-text"], ["mix(warn 16%, sheet)"], TEXT, "text", "工作台告警横幅"),
  ...each(["danger", "ink"], ["mix(danger 8%, fog)"], TEXT, "text", "工作台报错横幅 / 删除确认条"),
  // Focus ring and form-control boundaries.
  ...each(["focus"], [...SURFACES, "wash"], GRAPHIC, "graphic", "焦点框"),
  ...each(["ctl-border"], SURFACES, GRAPHIC, "graphic", "输入框 / 下拉框边框"),
];

/**
 * Text hierarchy: ink > graphite > faint must read as three distinct levels, not just pass AA.
 * "worst" is a token's lowest ratio over every surface it is audited on (PAIRS, kind "text").
 * Light theme bands follow the design spec; both themes keep a visible step between tiers.
 */
export const TEXT_TIERS = ["ink", "graphite", "faint"];
export const TIER_RULES = {
  light: { graphite: { minWorst: 6.5 }, faint: { minWorst: 4.6, maxWorst: 4.9 } },
  dark: { graphite: { minWorst: 5.5 }, faint: { minWorst: 4.5 } },
};
/** Minimum contrast between adjacent tiers (ink↔graphite, graphite↔faint). */
export const TIER_STEP_MIN = 1.25;

export function tierWorst(vars, token) {
  const bgs = PAIRS.filter((p) => p.fg === token && p.kind === "text").map((p) => resolve(p.bg, vars));
  return Math.min(...bgs.map((bg) => contrast(resolve(token, vars), bg)));
}

/** Rows describing the three-tier text hierarchy for one theme. */
export function auditTiers(vars, theme) {
  const r2 = (x) => Math.round(x * 100) / 100;
  const rows = [];
  const worst = Object.fromEntries(TEXT_TIERS.map((k) => [k, tierWorst(vars, k)]));
  for (const [token, rule] of Object.entries(TIER_RULES[theme] || {})) {
    const w = worst[token];
    const pass = w >= rule.minWorst && (rule.maxWorst == null || w <= rule.maxWorst);
    rows.push({ theme, kind: "tier-band", token, worst: r2(w), min: rule.minWorst, max: rule.maxWorst ?? null, pass });
  }
  for (let i = 1; i < TEXT_TIERS.length; i++) {
    const hi = TEXT_TIERS[i - 1];
    const lo = TEXT_TIERS[i];
    const step = contrast(resolve(hi, vars), resolve(lo, vars));
    // Ordering: the higher tier must be stronger on every surface, not only on average.
    const ordered = PAIRS.filter((p) => p.fg === lo && p.kind === "text").every((p) => contrast(resolve(hi, vars), resolve(p.bg, vars)) > contrast(resolve(lo, vars), resolve(p.bg, vars)));
    rows.push({ theme, kind: "tier-step", token: `${hi}>${lo}`, step: r2(step), min: TIER_STEP_MIN, ordered, pass: ordered && step >= TIER_STEP_MIN });
  }
  return rows;
}

/** Steps between heat levels must stay distinguishable, not just each level vs the panel. */
export const HEAT_STEP_MIN = 1.2;

export function auditTheme(vars, theme) {
  const rows = PAIRS.map((p) => {
    const fg = resolve(p.fg, vars);
    const bg = resolve(p.bg, vars);
    const ratio = contrast(fg, bg);
    return { theme, ...p, fgHex: fg, bgHex: bg, ratio: Math.round(ratio * 100) / 100, pass: ratio >= p.min };
  });
  for (let i = 1; i < 4; i++) {
    const a = resolve(`heat-${i}`, vars);
    const b = resolve(`heat-${i + 1}`, vars);
    const ratio = contrast(a, b);
    rows.push({ theme, fg: `heat-${i + 1}`, bg: `heat-${i}`, min: HEAT_STEP_MIN, kind: "step", where: "热力日历相邻档位", fgHex: b, bgHex: a, ratio: Math.round(ratio * 100) / 100, pass: ratio >= HEAT_STEP_MIN });
  }
  return rows;
}

export function audit(css) {
  const t = parseThemes(css);
  const rows = [...auditTheme(t.light, "light"), ...auditTheme(t.dark, "dark")];
  // The auto-dark block must mirror the explicit dark theme exactly.
  const drift = [];
  if (t.autoDark) {
    for (const [k, v] of Object.entries(t.darkOwn)) if ((t.autoDark[k] || "").toLowerCase() !== v.toLowerCase()) drift.push(k);
    for (const k of Object.keys(t.autoDark)) if (!(k in t.darkOwn)) drift.push(k);
  } else drift.push("(missing @media prefers-color-scheme block)");
  const tiers = [...auditTiers(t.light, "light"), ...auditTiers(t.dark, "dark")];
  return { rows, failures: rows.filter((r) => !r.pass), drift, tiers, tierFailures: tiers.filter((r) => !r.pass) };
}

// ---------- auto-fix ----------

/**
 * Smallest mix of `fg` toward black or white (whichever raises contrast against the
 * backgrounds) that meets `min` + a small safety margin on every background. Hue is kept.
 */
export function fixColor(fg, bgs, min, margin = 0.05) {
  const ok = (c) => bgs.every((bg) => contrast(c, bg) >= min + margin);
  if (ok(fg)) return fg;
  const avgBgL = bgs.reduce((s, b) => s + luminance(b), 0) / bgs.length;
  const target = luminance(fg) > avgBgL ? "#ffffff" : "#000000";
  const alt = target === "#ffffff" ? "#000000" : "#ffffff";
  for (const end of [target, alt]) {
    for (let p = 1; p <= 100; p++) {
      const c = mix(end, p, fg);
      if (ok(c)) return c;
    }
  }
  return null;
}

/** Fix every failing plain-token foreground; returns { css, changes }. */
export function fixCss(css) {
  let out = css;
  const changes = [];
  for (const theme of ["light", "dark"]) {
    const t = parseThemes(out);
    const vars = t[theme];
    const failing = auditTheme(vars, theme).filter((r) => !r.pass && /^[a-z0-9-]+$/.test(r.fg));
    const byToken = new Map();
    for (const r of failing) {
      const all = PAIRS.filter((p) => p.fg === r.fg && (r.kind === "step" ? false : true));
      byToken.set(r.fg, all);
    }
    for (const [token, pairs] of byToken) {
      const min = Math.max(...pairs.map((p) => p.min));
      const bgs = pairs.filter((p) => p.min === min).map((p) => resolve(p.bg, vars));
      const before = toHex(parseHex(vars[token]));
      const after = fixColor(before, bgs, min);
      if (!after || after === before) continue;
      out = replaceToken(out, theme, token, after);
      changes.push({ theme, token, before, after });
    }
  }
  return { css: out, changes };
}

function replaceToken(css, theme, token, hex) {
  const re = new RegExp(`(--${token}\\s*:\\s*)#[0-9a-fA-F]{3,6}(\\s*;)`);
  const swapIn = (start, end) => css.slice(0, start) + css.slice(start, end).replace(re, `$1${hex}$2`) + css.slice(end);
  const span = (m, from) => {
    const open = css.indexOf("{", from);
    return [open, css.indexOf("}", open)];
  };
  if (theme === "light") {
    const m = /(^|\n):root\s*\{/.exec(css);
    const [a, b] = span(m, m.index);
    return swapIn(a, b);
  }
  const m = /:root\[data-theme="dark"\]\s*\{/.exec(css);
  let [a, b] = span(m, m.index);
  css = swapIn(a, b);
  const media = /:root:not\(\[data-theme="light"\]\)\s*\{/.exec(css);
  if (media) {
    [a, b] = span(media, media.index);
    css = swapIn(a, b);
  }
  return css;
}

// ---------- CLI ----------

function main(argv) {
  const css = fs.readFileSync(CSS_PATH, "utf8");
  if (argv.includes("--fix")) {
    const { css: next, changes } = fixCss(css);
    if (changes.length) fs.writeFileSync(CSS_PATH, next);
    for (const c of changes) console.log(`fixed  ${c.theme.padEnd(5)} --${c.token}: ${c.before} → ${c.after}`);
    if (!changes.length) console.log("nothing to fix");
  }
  const report = audit(fs.readFileSync(CSS_PATH, "utf8"));
  if (argv.includes("--json")) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    const pad = (s, n) => String(s).padEnd(n);
    for (const r of report.rows) {
      console.log(`${r.pass ? "pass" : "FAIL"}  ${pad(r.theme, 5)}  ${pad(r.fg, 22)} on ${pad(r.bg, 22)} ${r.ratio.toFixed(2).padStart(5)}:1  (≥${r.min})  ${r.where}`);
    }
    const n = report.rows.length;
    console.log(`\n${n - report.failures.length}/${n} pairs pass WCAG 2.1 AA (text ≥${TEXT}:1, graphics ≥${GRAPHIC}:1)`);
    if (report.drift.length) console.log(`auto-dark block drifts from the dark theme: ${report.drift.join(", ")}`);
    console.log("\ntext hierarchy (ink > graphite > faint):");
    for (const r of report.tiers) {
      const what = r.kind === "tier-band" ? `${r.token} worst ${r.worst.toFixed(2)}:1 (want ${r.min}${r.max ? `–${r.max}` : "+"})` : `${r.token} step ${r.step.toFixed(2)}:1 (want ≥${r.min}${r.ordered ? "" : ", NOT ordered on every surface"})`;
      console.log(`${r.pass ? "pass" : "FAIL"}  ${r.theme.padEnd(5)}  ${what}`);
    }
    console.log(`${report.tiers.length - report.tierFailures.length}/${report.tiers.length} hierarchy checks pass`);
  }
  return report.failures.length || report.drift.length || report.tierFailures.length ? 1 : 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
