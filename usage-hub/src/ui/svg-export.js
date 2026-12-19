// Self-contained SVG export of the trend chart and the 90-day heatmap.
// The live charts are styled by the page stylesheet (classes + CSS variables); an exported
// file has no stylesheet, so every colour is resolved for the *current* theme and written as
// a static presentation attribute. Output is a strict allow-list re-serialisation (no class,
// style, data-*, event or foreign attributes survive), every text node and attribute value is
// XML-escaped, and characters that are illegal in XML 1.0 are dropped, so the file opens
// offline in browsers, Figma and PowerPoint.

export const SVG_NS = "http://www.w3.org/2000/svg";

/** CSS variables the exported charts may reference. */
export const THEME_VARS = Object.freeze([
  "sheet", "ink", "graphite", "faint", "rule", "rule-soft", "wash", "focus",
  "heat-1", "heat-2", "heat-3", "heat-4",
  "p-claude", "p-openai", "p-gemini", "p-other", "p-system",
]);

/**
 * Named colours used only if the live theme cannot be read (no CSS variables available):
 * the export then stays legible in plain black-on-white instead of failing.
 */
export const FALLBACK_PALETTE = Object.freeze({ sheet: "white", ink: "black", graphite: "black", faint: "black" });

export const FONT_STACK = "'Segoe UI', 'PingFang SC', 'Hiragino Sans GB', 'Microsoft YaHei', 'Helvetica Neue', Arial, sans-serif";

// ---------- XML safety ----------

/**
 * Drop characters XML 1.0 forbids (C0 controls except TAB/LF/CR, U+FFFE/U+FFFF, lone
 * surrogates), then escape the five markup characters. Safe for text and attribute values.
 */
export function escXml(v) {
  const s = String(v ?? "");
  let out = "";
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const d = s.charCodeAt(i + 1);
      if (d >= 0xdc00 && d <= 0xdfff) {
        out += s[i] + s[i + 1];
        i++;
      }
      continue;
    }
    if (c >= 0xdc00 && c <= 0xdfff) continue;
    if ((c < 0x20 && c !== 0x09 && c !== 0x0a && c !== 0x0d) || c === 0xfffe || c === 0xffff) continue;
    const ch = s[i];
    out += ch === "&" ? "&amp;" : ch === "<" ? "&lt;" : ch === ">" ? "&gt;" : ch === '"' ? "&quot;" : ch === "'" ? "&apos;" : ch;
  }
  return out;
}

// ---------- Colours ----------

const clamp255 = (n) => Math.max(0, Math.min(255, Math.round(n)));
const hex2 = (n) => clamp255(n).toString(16).padStart(2, "0");

/**
 * Normalise a CSS colour to { hex: "#rrggbb", alpha } — accepts #rgb, #rrggbb, #rrggbbaa,
 * functional rgb (comma or space syntax), white/black and "transparent"/"none". Anything else → null, so a
 * hostile or unexpected value can never reach the output.
 */
export function normColor(v) {
  const s = String(v ?? "").trim().toLowerCase();
  if (!s) return null;
  if (s === "none" || s === "transparent") return { hex: "none", alpha: 0 };
  if (s === "white" || s === "black") return { hex: s, alpha: 1 };
  let m = /^#([0-9a-f]{3})$/.exec(s);
  if (m) return { hex: `#${m[1].split("").map((c) => c + c).join("")}`, alpha: 1 };
  m = /^#([0-9a-f]{6})([0-9a-f]{2})?$/.exec(s);
  if (m) return { hex: `#${m[1]}`, alpha: m[2] ? Math.round((parseInt(m[2], 16) / 255) * 1000) / 1000 : 1 };
  return parseRgbFunc(s);
}

/** Functional rgb notation: "rgb" or "rgba", "(", 3 channels (+ optional alpha), ")". */
function parseRgbFunc(s) {
  const open = s.indexOf("(");
  const fn = s.slice(0, open);
  if (open < 0 || (fn !== "rgb" && fn !== "rgba") || !s.endsWith(")")) return null;
  const parts = s
    .slice(open + 1, -1)
    .split(/[\s,/]+/)
    .filter(Boolean);
  if (parts.length !== 3 && parts.length !== 4) return null;
  if (!parts.slice(0, 3).every((p) => /^\d+(\.\d+)?$/.test(p))) return null;
  let a = 1;
  if (parts[3] != null) {
    if (!/^\d*(\.\d+)?%?$/.test(parts[3])) return null;
    a = parts[3].endsWith("%") ? parseFloat(parts[3]) / 100 : parseFloat(parts[3]);
    if (!Number.isFinite(a)) return null;
  }
  return { hex: `#${hex2(+parts[0])}${hex2(+parts[1])}${hex2(+parts[2])}`, alpha: Math.max(0, Math.min(1, a)) };
}

/** Back to a CSS value: #rrggbb, or #rrggbbaa when translucent. */
export function colorValue(c) {
  if (!c) return null;
  if (c.hex === "none" || c.alpha >= 1 || !c.hex.startsWith("#")) return c.hex;
  return `${c.hex}${hex2(c.alpha * 255)}`;
}

/** Resolve `var(--name[, fallback])` (possibly nested) against a palette, then normalise. */
export function resolveColor(v, palette = FALLBACK_PALETTE, depth = 0) {
  const s = String(v ?? "").trim();
  if (depth > 6) return null;
  const m = /^var\(\s*--([a-z0-9-]+)\s*(?:,\s*(.+))?\)$/i.exec(s);
  if (m) {
    const name = m[1].toLowerCase();
    const val = palette?.[name] ?? FALLBACK_PALETTE[name];
    if (val != null) {
      const r = resolveColor(val, palette, depth + 1);
      if (r) return r;
    }
    return m[2] != null ? resolveColor(m[2], palette, depth + 1) : null;
  }
  return normColor(s);
}

/**
 * Read the live theme's colours. Each variable is resolved through a probe element so values
 * defined with color-mix() or other variables come back as concrete computed colours from the browser.
 * Missing/unreadable variables fall back to FALLBACK_PALETTE.
 */
export function readPalette(doc = globalThis.document, names = THEME_VARS) {
  const out = { ...FALLBACK_PALETTE };
  const gcs = globalThis.getComputedStyle;
  if (!doc || typeof gcs !== "function") return out;
  let probe = null;
  try {
    probe = doc.createElement("span");
    probe.setAttribute("aria-hidden", "true");
    probe.style.position = "absolute";
    probe.style.visibility = "hidden";
    (doc.body || doc.documentElement).appendChild(probe);
    for (const n of names) {
      probe.style.color = "";
      probe.style.color = `var(--${n})`;
      const got = normColor(gcs(probe).color);
      if (got && got.hex !== "none") out[n] = colorValue(got);
      else {
        const raw = normColor(gcs(doc.documentElement).getPropertyValue(`--${n}`));
        if (raw && raw.hex !== "none") out[n] = colorValue(raw);
      }
    }
  } catch {
    /* keep fallbacks */
  } finally {
    probe?.remove?.();
  }
  return out;
}

// ---------- Static styling (mirrors styles.css for the exported elements) ----------

const cls = (el) => new Set(String(el.getAttribute?.("class") || "").split(/\s+/).filter(Boolean));

/** Inline `fill:` / `stroke:` declarations from either CSSOM `el.style` or a `style` attribute. */
export function inlineStyle(el) {
  const out = {};
  for (const decl of String(el.getAttribute?.("style") || "").split(";")) {
    const i = decl.indexOf(":");
    if (i < 0) continue;
    const k = decl.slice(0, i).trim().toLowerCase();
    const v = decl.slice(i + 1).trim();
    if (k === "fill" || k === "stroke") out[k] = v;
  }
  if (!out.fill && el.style?.fill) out.fill = String(el.style.fill).trim();
  if (!out.stroke && el.style?.stroke) out.stroke = String(el.style.stroke).trim();
  return out;
}

/**
 * Presentation attributes for one element of a given chart kind, or null to drop the element
 * (hit targets, invisible hover highlights). Values may contain var(--x) — resolved later.
 */
export function styleFor(kind, el) {
  const tag = String(el.localName || el.tagName || "").toLowerCase();
  const c = cls(el);
  const inl = inlineStyle(el);
  if (kind === "trend") {
    if (tag === "rect" && c.has("hit")) return null;
    if (tag === "rect" && c.has("col-hl")) return c.has("now") ? { fill: "var(--wash)", opacity: 0.28 } : null;
    if (tag === "line") {
      if (c.has("now-line")) return { stroke: "var(--focus)", "stroke-width": 1, "stroke-dasharray": "2 3", opacity: 0.55 };
      if (c.has("base")) return { stroke: "var(--rule)", "stroke-width": 1 };
      return { stroke: "var(--rule-soft)", "stroke-width": 1, "stroke-dasharray": "2 3" };
    }
    if (tag === "rect" && c.has("bar")) return { fill: inl.fill || "var(--p-other)", ...(c.has("dim") ? { opacity: 0.15 } : {}) };
    if (tag === "polyline") return { fill: "none", stroke: inl.stroke || "var(--p-other)", "stroke-width": 1.75, "stroke-linejoin": "round", "stroke-linecap": "round", ...(c.has("dim") ? { opacity: 0.15 } : {}) };
    if (tag === "circle") {
      const base = inl.stroke ? { fill: inl.fill || "var(--sheet)", stroke: inl.stroke, "stroke-width": 1.5 } : { fill: inl.fill || "var(--p-other)" };
      return c.has("dim") ? { ...base, opacity: 0.15 } : base;
    }
    if (tag === "text" && c.has("chart-empty")) return { fill: "var(--graphite)", "font-size": 13 };
    if (tag === "text") return { fill: "var(--faint)", "font-size": 11, ...(c.has("future") ? { opacity: 0.55 } : {}) };
    return {};
  }
  if (kind === "heatmap") {
    if (tag === "text") return { fill: "var(--faint)", "font-size": 11 };
    if (tag === "rect" && c.has("hm-cell")) {
      const lv = ["l1", "l2", "l3", "l4"].find((l) => c.has(l));
      const base = { fill: lv ? `var(--heat-${lv.slice(1)})` : "var(--wash)" };
      return c.has("sel") ? { ...base, stroke: "var(--focus)", "stroke-width": 1.5 } : base;
    }
    return {};
  }
  return {};
}

// ---------- Allow-list serialisation ----------

const TAGS = new Set(["g", "rect", "line", "polyline", "circle", "text"]);
const GEOMETRY = new Set(["x", "y", "x1", "x2", "y1", "y2", "width", "height", "rx", "ry", "cx", "cy", "r", "points"]);
const NUMERIC = /^-?[\d.]+(?:e-?\d+)?$/i;
const POINTS = /^[-\d.eE,\s]*$/;

const round2 = (n) => String(Math.round(n * 100) / 100);

/** Validate a geometry value (numbers only) and round it to 2 decimals for a compact file. */
export function geometryAttr(k, v) {
  const s = String(v ?? "").trim();
  if (k === "points") {
    if (!POINTS.test(s)) return null;
    const nums = s.split(/[\s,]+/).filter(Boolean).map(Number);
    if (nums.length % 2 || nums.some((n) => !Number.isFinite(n))) return null;
    const out = [];
    for (let i = 0; i < nums.length; i += 2) out.push(`${round2(nums[i])},${round2(nums[i + 1])}`);
    return out.join(" ");
  }
  if (!NUMERIC.test(s)) return null;
  const n = Number(s);
  return Number.isFinite(n) ? round2(n) : null;
}

function paintAttrs(style, palette) {
  const out = [];
  for (const [k, v] of Object.entries(style)) {
    if (k === "fill" || k === "stroke") {
      if (v === "none") {
        out.push([k, "none"]);
        continue;
      }
      const c = resolveColor(v, palette);
      if (!c) continue;
      out.push([k, c.hex]);
      if (c.hex !== "none" && c.alpha < 1) out.push([`${k}-opacity`, String(c.alpha)]);
    } else if (k === "opacity" || k === "stroke-width" || k === "font-size") {
      const n = Number(v);
      if (Number.isFinite(n)) out.push([k, String(n)]);
    } else if (k === "stroke-linejoin" || k === "stroke-linecap") {
      if (v === "round" || v === "butt" || v === "square" || v === "miter" || v === "bevel") out.push([k, v]);
    } else if (k === "stroke-dasharray") {
      const dash = String(v ?? "").trim();
      if (/^\d+(?:\.\d+)?(?:\s+\d+(?:\.\d+)?)*$/.test(dash)) out.push([k, dash]);
    }
  }
  return out;
}

/** Serialise the children of a live chart SVG through the allow-list. */
export function serializeChildren(root, kind, palette, depth = 0) {
  let out = "";
  if (depth > 8) return out;
  for (const node of root.childNodes || root.children || []) {
    if (node.nodeType === 3) continue; // stray text directly under <svg>/<g>
    if (node.nodeType !== 1) continue;
    const tag = String(node.localName || node.tagName || "").toLowerCase();
    if (!TAGS.has(tag)) continue;
    const style = styleFor(kind, node);
    if (style === null) continue;
    const attrs = [];
    for (const k of GEOMETRY) {
      if (!node.hasAttribute?.(k)) continue;
      const v = geometryAttr(k, node.getAttribute(k));
      if (v != null) attrs.push([k, v]);
    }
    if (tag === "text") {
      const a = node.getAttribute?.("text-anchor");
      if (a === "start" || a === "middle" || a === "end") attrs.push(["text-anchor", a]);
    }
    attrs.push(...paintAttrs(style, palette));
    const open = `<${tag}${attrs.map(([k, v]) => ` ${k}="${escXml(v)}"`).join("")}`;
    if (tag === "text") out += `${open}>${escXml(node.textContent)}</text>`;
    else if (tag === "g") {
      const inner = serializeChildren(node, kind, palette, depth + 1);
      out += inner ? `${open}>${inner}</g>` : "";
    } else out += `${open}/>`;
  }
  return out;
}

/** "0 0 W H" → { w, h } (sane defaults for missing / hostile values). */
export function viewBoxSize(svg) {
  const parts = String(svg?.getAttribute?.("viewBox") || "")
    .trim()
    .split(/[\s,]+/)
    .map(Number);
  const w = parts.length === 4 && Number.isFinite(parts[2]) && parts[2] > 0 ? Math.min(parts[2], 4000) : 600;
  const h = parts.length === 4 && Number.isFinite(parts[3]) && parts[3] > 0 ? Math.min(parts[3], 4000) : 300;
  return { w, h };
}

/** Rough text width for layout (CJK glyphs are about one em, Latin about 0.6 em). */
export function textWidth(s, size) {
  let w = 0;
  for (const ch of String(s ?? "")) w += /[\u2e80-\u9fff\uac00-\ud7af\uf900-\ufaff\uff00-\uffef]/.test(ch) ? size : size * 0.6;
  return w;
}

/**
 * Build the complete standalone document.
 * opts: { kind: "trend"|"heatmap", source: <svg> element, title, subtitle, legend: [{label, color}],
 *         legendPrefix?, legendSuffix?, palette, lang, desc }
 */
export function buildSvgDocument(opts) {
  const { kind, source, palette = FALLBACK_PALETTE } = opts;
  const { w: cw, h: ch } = viewBoxSize(source);
  const pad = 16;
  const titleH = 22;
  const subH = opts.subtitle ? 18 : 0;
  const headH = pad + titleH + subH + 8;
  const legendItems = (Array.isArray(opts.legend) ? opts.legend : []).slice(0, 24);
  const legendH = legendItems.length ? 28 : 0;
  const width = Math.round(Math.max(cw + pad * 2, 320));
  const height = Math.round(headH + ch + legendH + pad);
  const col = (v) => resolveColor(v, palette)?.hex || "black";
  const sheet = resolveColor("var(--sheet)", palette)?.hex || "white";

  let legend = "";
  if (legendItems.length) {
    let x = pad;
    const y = headH + ch + 18;
    const parts = [];
    const label = (txt, color = "var(--graphite)") => {
      parts.push(`<text x="${x}" y="${y}" font-size="11" fill="${col(color)}">${escXml(txt)}</text>`);
      x += textWidth(txt, 11) + 8;
    };
    if (opts.legendPrefix) label(opts.legendPrefix);
    for (const it of legendItems) {
      const c = resolveColor(it.color, palette);
      parts.push(`<rect x="${x}" y="${y - 9}" width="10" height="10" rx="${kind === "heatmap" ? 2.5 : 2}" fill="${c?.hex && c.hex !== "none" ? c.hex : col("var(--wash)")}"/>`);
      x += 14;
      if (it.label) label(it.label, "var(--ink)");
      else x += 2;
    }
    if (opts.legendSuffix) label(opts.legendSuffix);
    legend = `<g>${parts.join("")}</g>`;
  }

  const lang = /^[a-z]{2}(-[A-Z]{2})?$/.test(String(opts.lang || "")) ? opts.lang : "en";
  return [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<svg xmlns="${SVG_NS}" version="1.1" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" xml:lang="${lang}" font-family="${escXml(FONT_STACK)}">`,
    `<title>${escXml(opts.title)}</title>`,
    opts.desc ? `<desc>${escXml(opts.desc)}</desc>` : "",
    `<rect x="0" y="0" width="${width}" height="${height}" fill="${sheet}"/>`,
    `<text x="${pad}" y="${pad + 15}" font-size="16" font-weight="500" fill="${col("var(--ink)")}">${escXml(opts.title)}</text>`,
    opts.subtitle ? `<text x="${pad}" y="${pad + titleH + 12}" font-size="11" fill="${col("var(--graphite)")}">${escXml(opts.subtitle)}</text>` : "",
    `<g transform="translate(${pad} ${headH})">${serializeChildren(source, kind, palette)}</g>`,
    legend,
    `</svg>`,
    "",
  ]
    .filter((l) => l !== "")
    .join("\n");
}

/** Distinct providers drawn in a trend chart (from its marks), in drawing order. */
export function chartProviders(svg) {
  const seen = [];
  const walk = (el) => {
    for (const c of el.children || []) {
      const p = c.getAttribute?.("data-p");
      if (p && !seen.includes(p)) seen.push(p);
      walk(c);
    }
  };
  if (svg) walk(svg);
  return seen;
}

/** ASCII-only file name: <base>-<slug>-<yyyymmdd-hhmm>.svg (CST stamp, like the CSV export). */
export function svgFileName(base, slug, nowMs = Date.now()) {
  const d = new Date((Number(nowMs) || 0) + 8 * 3600000);
  const p = (x) => String(x).padStart(2, "0");
  const stamp = `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}-${p(d.getUTCHours())}${p(d.getUTCMinutes())}`;
  const clean = (v) => String(v || "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 24);
  return `${[clean(base) || "chart", clean(slug)].filter(Boolean).join("-")}-${stamp}.svg`;
}

/** Offer text as a file download (Blob + temporary object URL). Returns false when unsupported. */
export function downloadText(doc, text, name, type) {
  try {
    const blob = new Blob([text], { type });
    const url = URL.createObjectURL(blob);
    const a = doc.createElement("a");
    a.setAttribute("href", url);
    a.setAttribute("download", name);
    a.hidden = true;
    doc.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 0);
    return true;
  } catch {
    return false;
  }
}
