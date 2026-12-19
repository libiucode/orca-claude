// What-if model switch cost simulator. The maths is pure and DOM-free; the chart helper
// builds native SVG through s() (attributes and text nodes only, never HTML).
//
// Pricing comes from the server (/api/v1/pricing), i.e. the same table and the same formula
// as src/pricing.mjs calculateCostUsd(): USD per 1M tokens for input, output, cache read and
// 5-minute / 1-hour cache writes. Reasoning tokens are already part of output tokens and are
// billed at the output rate, so they are reported but never added on top.
import { s } from "./format.js";
import { t } from "./i18n.js";
import { escapeMarkdown } from "./report.js";

export const RATIO_MIN = 10;
export const RATIO_MAX = 100;
export const RATIO_STEP = 5;
export const RATE_FIELDS = ["input", "output", "cacheRead", "cacheWrite5m", "cacheWrite1h"];
export const MIX_FIELDS = ["input", "output", "cacheRead", "cacheWrite5m", "cacheWrite1h", "reasoning"];

/** Non-negative finite number (negatives, NaN, Infinity, strings of junk → 0). */
export function nonNeg(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/** Whole tokens, never negative. */
const tokens = (v) => Math.round(nonNeg(v));

/**
 * Token composition of a breakdown row. Rows carry the 5m / 1h cache-write split; if only a
 * total is present it is treated as 5-minute writes (as the ingest parser does).
 */
export function tokenMix(row = {}) {
  const r = row && typeof row === "object" ? row : {};
  let cw5 = tokens(r.cache_create_5m_tokens);
  const cw1 = tokens(r.cache_create_1h_tokens);
  const total = tokens(r.cache_write_tokens);
  if (total > cw5 + cw1) cw5 += total - cw5 - cw1;
  return {
    input: tokens(r.input_tokens),
    output: tokens(r.output_tokens),
    cacheRead: tokens(r.cache_read_tokens),
    cacheWrite5m: cw5,
    cacheWrite1h: cw1,
    reasoning: Math.min(tokens(r.thinking_tokens), tokens(r.output_tokens)),
  };
}

export const mixTotal = (mix) => ["input", "output", "cacheRead", "cacheWrite5m", "cacheWrite1h"].reduce((a, k) => a + nonNeg(mix?.[k]), 0);

/** A rate object with every field a non-negative number. */
export function sanitizeRate(rate) {
  const r = rate && typeof rate === "object" ? rate : {};
  const out = {};
  for (const k of RATE_FIELDS) out[k] = nonNeg(r[k]);
  return out;
}

/** Cost in USD of a token mix at a rate — identical arithmetic to calculateCostUsd(). */
export function costFor(mix, rate) {
  const m = mix || {};
  const r = sanitizeRate(rate);
  const usd =
    (nonNeg(m.input) * r.input +
      nonNeg(m.output) * r.output +
      nonNeg(m.cacheRead) * r.cacheRead +
      nonNeg(m.cacheWrite5m) * r.cacheWrite5m +
      nonNeg(m.cacheWrite1h) * r.cacheWrite1h) /
    1_000_000;
  return Math.round(usd * 1e8) / 1e8;
}

/** Per-component cost breakdown (for the explanation line and tests). */
export function costParts(mix, rate) {
  const r = sanitizeRate(rate);
  const out = {};
  for (const k of RATE_FIELDS) out[k] = (nonNeg(mix?.[k]) * r[k]) / 1_000_000;
  return out;
}

/** Clamp a share-switched percentage to 10–100 (whole numbers); junk → 100. */
export function clampRatio(pct) {
  const n = Number(pct);
  if (!Number.isFinite(n)) return RATIO_MAX;
  return Math.min(RATIO_MAX, Math.max(RATIO_MIN, Math.round(n)));
}

/**
 * Simulate moving `ratio`% of a model's traffic to another model.
 *   before   = what the model actually cost (recorded spend; falls back to re-pricing)
 *   after    = (1 − r)·before + r·cost(mix at target rate)
 *   saving   = before − after   (negative = the switch costs more)
 *   annual   = saving scaled from `periodDays` to 365 days (null when the span is unknown)
 */
export function simulate({ mix, actualCost, sourceRate, targetRate, ratio = 100, periodDays = null } = {}) {
  const m = mix || {};
  const r = clampRatio(ratio) / 100;
  const sourceFull = costFor(m, sourceRate);
  // null / "" mean "not recorded" (Number(null) would silently be a $0 baseline).
  const recorded = actualCost == null || actualCost === "" ? NaN : Number(actualCost);
  const before = Number.isFinite(recorded) && recorded >= 0 ? recorded : sourceFull;
  const targetFull = costFor(m, targetRate);
  const after = Math.max(0, (1 - r) * before + r * targetFull);
  const saving = before - after;
  const pct = before > 0 ? (saving / before) * 100 : after > 0 ? -Infinity : 0;
  const days = Number(periodDays);
  const annual = Number.isFinite(days) && days > 0 ? (saving * 365) / days : null;
  return {
    ratio: Math.round(r * 100),
    before: round(before),
    after: round(after),
    saving: round(saving),
    savingPct: Number.isFinite(pct) ? Math.round(pct * 10) / 10 : null,
    annual: annual == null ? null : round(annual),
    sourceFull,
    targetFull,
    tokens: mixTotal(m),
    same: sourceFull === targetFull,
  };
}

const round = (v) => {
  const x = Math.round(v * 1e6) / 1e6;
  return x === 0 ? 0 : x;
};

/** Span of the current view in days, for annualising (partial days count fractionally). */
export function spanDays({ range, now, fromMs, day } = {}) {
  const DAY = 86400000;
  if (day) return 1;
  const fixed = { "7d": 7, "30d": 30, "90d": 90 }[range];
  if (fixed) return fixed;
  const end = Number(now);
  const start = Number(fromMs);
  if (!Number.isFinite(end) || !Number.isFinite(start) || end <= start) return null;
  return Math.max(1 / 24, (end - start) / DAY);
}

/** "+12.3%" / "-4.0%" / "—" for a saving percentage (positive = cheaper). */
export function fmtSavingPct(p) {
  if (p == null || !Number.isFinite(p)) return "—";
  const a = Math.abs(p).toFixed(1);
  return p > 0 ? `-${a}%` : p < 0 ? `+${a}%` : "0.0%";
}

/**
 * Markdown conclusion. Model names are escaped so a hostile model key cannot inject
 * links, images or HTML when the text is pasted elsewhere.
 */
export function simMarkdown({ scope, from, to, result, money }) {
  const fmt = typeof money === "function" ? money : (v) => `$${Number(v).toFixed(2)}`;
  const delta = result.saving >= 0 ? `${t("sim.saving")} ${fmt(result.saving)}` : `${t("sim.extra")} ${fmt(-result.saving)}`;
  const lines = [
    `## ${t("sim.mdTitle")}`,
    "",
    `- ${t("sim.mdScope", { v: escapeMarkdown(scope) })}`,
    `- ${t("sim.mdSwitch", { from: escapeMarkdown(from), to: escapeMarkdown(to), pct: result.ratio })}`,
    `- ${t("sim.mdBefore", { v: fmt(result.before) })}`,
    `- ${t("sim.mdAfter", { v: fmt(result.after) })}`,
    `- ${t("sim.mdDelta", { v: delta, pct: fmtSavingPct(result.savingPct) })}`,
  ];
  if (result.annual != null) lines.push(`- ${t("sim.mdAnnual", { v: result.annual >= 0 ? `${t("sim.saving")} ${fmt(result.annual)}` : `${t("sim.extra")} ${fmt(-result.annual)}` })}`);
  lines.push("", `_${t("sim.mdFooter")}_`);
  return lines.join("\n");
}

/**
 * Two horizontal bars (current vs after) scaled to the larger value. Pure SVG built from
 * attributes + text nodes; labels come from the caller's formatter.
 */
export function renderCompareBars(svg, { before, after, fmt }) {
  const W = 480;
  const rowH = 18;
  const gap = 10;
  const labelW = 64;
  const valueW = 92;
  const H = rowH * 2 + gap;
  const max = Math.max(nonNeg(before), nonNeg(after), 1e-12);
  const barMax = W - labelW - valueW;
  svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
  svg.setAttribute("role", "img");
  svg.setAttribute("aria-label", t("sim.chartAria", { before: fmt(before), after: fmt(after) }));
  svg.replaceChildren();
  const rows = [
    ["before", t("sim.barBefore"), nonNeg(before)],
    ["after", t("sim.barAfter"), nonNeg(after)],
  ];
  rows.forEach(([cls, label, v], i) => {
    const y = i * (rowH + gap);
    const w = Math.max(v > 0 ? 2 : 0, Math.round((v / max) * barMax));
    const fill = cls === "after" ? "var(--focus)" : "var(--graphite)";
    svg.append(
      s("text", { x: 0, y: y + rowH / 2 + 4, class: "sim-bar-label", style: { fontSize: "11px" } }, label),
      s("rect", { x: labelW, y, width: barMax, height: rowH, rx: 4, class: "sim-track" }),
      s("rect", { x: labelW, y, width: w, height: rowH, rx: 4, class: `sim-bar sim-${cls}`, "data-bar": cls, style: { fill } }),
      s("text", { x: W, y: y + rowH / 2 + 4, "text-anchor": "end", class: "sim-bar-value tnum", style: { fontSize: "11px", fontVariantNumeric: "tabular-nums" } }, fmt(v)),
    );
  });
  return svg;
}
