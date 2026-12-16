// Plain-text / Markdown ledger summary. Pure: a structured model in, a string out.
// Every user-controlled value is escaped for the target format, so a hostile account or
// project name cannot inject Markdown links, images, HTML or table breaks when pasted.

import { t } from "./i18n.js";

const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;

/** Collapse whitespace/newlines and drop control characters. */
export function cleanText(v) {
  return String(v ?? "")
    .replace(CONTROL, "")
    .replace(/[\r\n\t\u2028\u2029]+/g, " ")
    .replace(/ {2,}/g, " ")
    .trim();
}

/**
 * Backslash-escape the characters that can open inline markup: emphasis (* _ ~), code (`),
 * links / images ([ ]), raw HTML and autolinks (< >), entities (&) and table cells (|).
 * Values are only ever placed mid-line (after "- ", "**k**：" or "| "), so line-start syntax
 * (#, -, +, "1.") cannot trigger and numbers like ¥14.14 stay readable.
 */
export function escapeMarkdown(v) {
  return cleanText(v).replace(/[\\`*_[\]<>|~&]/g, (c) => `\\${c}`);
}

/** Table cells additionally must never contain a raw pipe or newline. */
function mdCell(v) {
  return escapeMarkdown(v) || " ";
}

/** East-Asian wide characters count as 2 columns for plain-text alignment. */
export function displayWidth(str) {
  let w = 0;
  for (const ch of String(str)) {
    const cp = ch.codePointAt(0);
    w += (cp >= 0x1100 && cp <= 0x115f) || (cp >= 0x2e80 && cp <= 0xa4cf) || (cp >= 0xac00 && cp <= 0xd7a3) || (cp >= 0xf900 && cp <= 0xfaff) || (cp >= 0xfe30 && cp <= 0xfe4f) || (cp >= 0xff00 && cp <= 0xff60) || (cp >= 0xffe0 && cp <= 0xffe6) ? 2 : 1;
  }
  return w;
}

function padEnd(str, width) {
  return str + " ".repeat(Math.max(0, width - displayWidth(str)));
}

function plainTable(columns, rows) {
  const all = [columns, ...rows].map((r) => r.map(cleanText));
  const widths = columns.map((_, i) => Math.min(40, Math.max(...all.map((r) => displayWidth(r[i] ?? "")))));
  const clip = (s, w) => {
    if (displayWidth(s) <= w) return s;
    let out = "";
    for (const ch of s) {
      if (displayWidth(out + ch) > w - 1) break;
      out += ch;
    }
    return `${out}…`;
  };
  const line = (r) => r.map((c, i) => padEnd(clip(c ?? "", widths[i]), widths[i])).join("  ").trimEnd();
  return [line(all[0]), widths.map((w) => "-".repeat(w)).join("  "), ...all.slice(1).map(line)].join("\n");
}

function mdTable(columns, rows) {
  const head = `| ${columns.map(mdCell).join(" | ")} |`;
  const sep = `| ${columns.map(() => "---").join(" | ")} |`;
  return [head, sep, ...rows.map((r) => `| ${columns.map((_, i) => mdCell(r[i])).join(" | ")} |`)].join("\n");
}

/**
 * model: {
 *   title, period, generated, filters: [string],
 *   totals: [[label, value]], comparison?: string, forecast?: [string],
 *   sections: [{ title, columns: [string], rows: [[string]] }]
 * }
 * format: "markdown" | "text"
 */
export function buildReport(model = {}, format = "markdown") {
  const md = format === "markdown";
  const esc = md ? escapeMarkdown : cleanText;
  const out = [];
  const title = cleanText(model.title || t("report.docTitle"));
  const c = t("rep.colon");
  if (md) out.push(`# ${escapeMarkdown(title)}`, "");
  else out.push(title, "=".repeat(Math.min(60, displayWidth(title))), "");
  const meta = [model.period && t("rep.range", { v: esc(model.period) }), ...(model.filters || []).map(esc), model.generated && t("rep.generated", { v: esc(model.generated) })].filter(Boolean);
  for (const m of meta) out.push(md ? `- ${m}` : m);
  out.push("");
  if (Array.isArray(model.totals) && model.totals.length) {
    out.push(md ? `## ${t("rep.totals")}` : `[${t("rep.totals")}]`);
    for (const [k, v] of model.totals) out.push(md ? `- **${esc(k)}**${c}${esc(v)}` : `${cleanText(k)}${c}${cleanText(v)}`);
    if (model.comparison) out.push(md ? `- **${t("rep.cmp")}**${c}${esc(model.comparison)}` : `${t("rep.cmp")}${c}${cleanText(model.comparison)}`);
    out.push("");
  }
  if (Array.isArray(model.forecast) && model.forecast.length) {
    out.push(md ? `## ${t("rep.fc")}` : `[${t("rep.fc")}]`);
    for (const f of model.forecast) out.push(md ? `- ${esc(f)}` : cleanText(f));
    out.push("");
  }
  for (const sec of model.sections || []) {
    if (!sec || !Array.isArray(sec.columns) || !Array.isArray(sec.rows)) continue;
    out.push(md ? `## ${esc(sec.title)}` : `[${cleanText(sec.title)}]`);
    out.push(sec.rows.length ? (md ? mdTable(sec.columns, sec.rows) : plainTable(sec.columns, sec.rows)) : md ? `_${t("rep.empty")}_` : t("rep.emptyText"));
    out.push("");
  }
  out.push(md ? `_${t("rep.footer")}_` : t("rep.footer"));
  return out.join("\n");
}
