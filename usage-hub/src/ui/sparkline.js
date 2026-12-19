// Tiny native-SVG sparkline (area + line + last-point dot). Pure: values in, <svg> out.
import { t } from "./i18n.js";
import { s } from "./format.js";

/** Map values to [x,y] points inside a width×height box with `pad` inset. Non-finite/negative → 0. */
export function sparkPoints(values, width = 160, height = 36, pad = 3) {
  const vals = (Array.isArray(values) ? values : []).map((v) => {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? n : 0;
  });
  if (!vals.length) return [];
  const max = Math.max(...vals);
  const iw = width - pad * 2;
  const ih = height - pad * 2;
  const round = (n) => Math.round(n * 100) / 100;
  return vals.map((v, i) => [
    round(vals.length === 1 ? width / 2 : pad + (i * iw) / (vals.length - 1)),
    round(max > 0 ? pad + ih - (v / max) * ih : pad + ih),
  ]);
}

/**
 * Build the sparkline. Empty / all-zero input yields a labelled flat baseline so layout never jumps.
 * opts: { width, height, label, color }
 */
export function sparkline(values, { width = 160, height = 36, label = t("spark.default"), color = "currentColor" } = {}) {
  const pts = sparkPoints(values, width, height);
  const total = pts.length;
  const hasData = (Array.isArray(values) ? values : []).some((v) => Number(v) > 0);
  const svg = s("svg", {
    class: `spark${hasData ? "" : " is-empty"}`,
    viewBox: `0 0 ${width} ${height}`,
    width,
    height,
    role: "img",
    "aria-label": hasData ? label : t("spark.empty", { label }),
    focusable: "false",
  });
  const base = height - 3;
  svg.appendChild(s("line", { class: "spark-base", x1: 3, x2: width - 3, y1: base, y2: base }));
  if (!hasData || !total) return svg;
  const line = pts.map(([x, y]) => `${x},${y}`).join(" ");
  if (total > 1) {
    const area = `M${pts[0][0]},${base} L${pts.map(([x, y]) => `${x},${y}`).join(" L")} L${pts[total - 1][0]},${base} Z`;
    svg.appendChild(s("path", { class: "spark-area", d: area, style: { fill: color, opacity: "0.12" } }));
    svg.appendChild(s("polyline", { class: "spark-line", points: line, style: { stroke: color, strokeWidth: "1.5" } }));
  }
  const [lx, ly] = pts[total - 1];
  svg.appendChild(s("circle", { class: "spark-dot", cx: lx, cy: ly, r: 2.25, style: { fill: color } }));
  return svg;
}
