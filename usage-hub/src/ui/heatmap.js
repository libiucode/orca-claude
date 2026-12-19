// 90-day activity heatmap (native SVG). Columns are weeks (Mon→Sun top→bottom), one cell per CST day.
// Keyboard: ←/→ one day, ↑/↓ one week, Home/End, Enter/Space picks the day, Esc hides the tip.
import { t } from "./i18n.js";
import { addDays, weekdayIndex } from "./analytics.js";
import { fmtMoney, fmtTokens, h, providerColor, providerMeta, s, sortProviders } from "./format.js";

export const HEAT_DAYS = 90;

/**
 * One entry per day ending at `endDay` (inclusive), oldest first, zero-filled.
 * rows: timeseries rows with { bucket:"YYYY-MM-DD", providers:{p:{cost_usd,total_tokens,requests}} }
 * (or flat { cost_usd, total_tokens, requests }).
 */
export function buildDays(rows, endDay, n = HEAT_DAYS) {
  const by = new Map();
  for (const r of Array.isArray(rows) ? rows : []) if (r && typeof r.bucket === "string") by.set(r.bucket, r);
  const out = [];
  for (let i = n - 1; i >= 0; i--) {
    const day = addDays(endDay, -i);
    if (!day) continue;
    const r = by.get(day);
    let cost = 0;
    let tokens = 0;
    let requests = 0;
    let top = null;
    let topV = -1;
    const providers = {};
    if (r?.providers && typeof r.providers === "object") {
      for (const p of sortProviders(Object.keys(r.providers))) {
        const st = r.providers[p] || {};
        const c = Math.max(0, Number(st.cost_usd) || 0);
        const t = Math.max(0, Number(st.total_tokens) || 0);
        providers[p] = { cost: c, tokens: t };
        cost += c;
        tokens += t;
        requests += Math.max(0, Number(st.requests) || 0);
        const v = c > 0 ? c : t / 1e9; // cost decides; tokens only break all-zero-cost days
        if (v > topV && (c > 0 || t > 0)) {
          topV = v;
          top = p;
        }
      }
    } else if (r) {
      cost = Math.max(0, Number(r.cost_usd) || 0);
      tokens = Math.max(0, Number(r.total_tokens) || 0);
      requests = Math.max(0, Number(r.requests) || 0);
    }
    out.push({ day, cost, tokens, requests, top, providers });
  }
  return out;
}

/** Quartile thresholds over positive values → level 0 (none) … 4 (highest). */
export function levelScale(values) {
  const pos = (Array.isArray(values) ? values : []).map(Number).filter((v) => Number.isFinite(v) && v > 0).sort((a, b) => a - b);
  if (!pos.length) return { thresholds: [], levelOf: () => 0 };
  const q = (p) => pos[Math.min(pos.length - 1, Math.floor(p * (pos.length - 1)))];
  const thresholds = [q(0.25), q(0.5), q(0.75)];
  return {
    thresholds,
    levelOf(v) {
      const x = Number(v);
      if (!(x > 0)) return 0;
      if (x <= thresholds[0]) return 1;
      if (x <= thresholds[1]) return 2;
      if (x <= thresholds[2]) return 3;
      return 4;
    },
  };
}

/** Grid geometry: column = week index (weeks start Monday), row = weekday (0 = Monday). */
export function layoutDays(days, { cell = 12, gap = 3, left = 22, top = 16 } = {}) {
  const list = Array.isArray(days) ? days : [];
  if (!list.length) return { cells: [], width: left, height: top + 7 * (cell + gap), cols: 0, months: [] };
  const firstRow = weekdayIndex(list[0].day);
  const cells = list.map((d, i) => {
    const slot = firstRow + i;
    const col = Math.floor(slot / 7);
    const row = slot % 7;
    return { ...d, i, col, row, x: left + col * (cell + gap), y: top + row * (cell + gap) };
  });
  const cols = cells.at(-1).col + 1;
  const months = [];
  let lastMonth = "";
  for (const c of cells) {
    const m = c.day.slice(0, 7);
    if (m !== lastMonth && (c.row === 0 || c.i === 0)) {
      if (!months.length || c.col - months.at(-1).col >= 3) months.push({ col: c.col, x: c.x, label: t(`month.${Number(m.slice(5))}`) });
      lastMonth = m;
    }
  }
  return { cells, cols, months, width: left + cols * (cell + gap), height: top + 7 * (cell + gap) };
}

export function createHeatmap({ svg, tip, legend, onPick }) {
  let state = null;
  let cells = [];
  let active = -1;

  const fmtVal = (v, metric, cur, rate) => (metric === "tokens" ? fmtTokens(v) : fmtMoney(v, cur, rate));

  function render(next) {
    if (next) state = { ...state, ...next };
    if (!state) return;
    const { days = [], metric = "cost", cur = "USD", rate = 7.25, selected = null } = state;
    const cell = 18;
    const gap = 4;
    const step = cell + gap;
    const left = 24;
    const top = 20;
    const geo = layoutDays(days, { cell, gap, left, top });
    const scale = levelScale(days.map((d) => (metric === "tokens" ? d.tokens : d.cost)));
    svg.replaceChildren();
    // 1:1 user units to CSS px keeps 11px labels and 18px tiles crisp within [260,380] x [130,200].
    const vbW = Math.max(geo.width + 4, 60);
    const vbH = geo.height;
    svg.setAttribute("viewBox", `0 0 ${vbW} ${vbH}`);
    svg.setAttribute("width", String(vbW));
    svg.setAttribute("height", String(vbH));
    for (const m of geo.months) {
      svg.appendChild(s("text", { class: "hm-month", x: m.x, y: 12, style: { fontSize: "11px" } }, m.label));
    }
    for (const r of [0, 2, 4]) {
      svg.appendChild(
        s(
          "text",
          { class: "hm-wd", x: left - 8, y: top + r * step + cell / 2 + 4, "text-anchor": "end", style: { fontSize: "11px" } },
          t(`wdShort.${r}`),
        ),
      );
    }
    cells = geo.cells.map((c) => {
      const v = metric === "tokens" ? c.tokens : c.cost;
      const lv = scale.levelOf(v);
      const isSel = c.day === selected;
      const rect = s("rect", {
        class: `hm-cell l${lv}${isSel ? " sel" : ""}`,
        x: c.x,
        y: c.y,
        width: cell,
        height: cell,
        rx: 2.5,
        "data-day": c.day,
        "data-level": lv,
        style: isSel ? { strokeWidth: "1.5" } : null,
      });
      rect.addEventListener("pointerenter", () => show(c.i));
      rect.addEventListener("click", () => pick(c.i));
      svg.appendChild(rect);
      return { ...c, rect, level: lv, value: v };
    });
    const activeDays = cells.filter((c) => c.value > 0).length;
    const total = cells.reduce((a, c) => a + c.value, 0);
    svg.setAttribute(
      "aria-label",
      cells.length
        ? t("heat.aria", { n: cells.length, metric: t(metric === "tokens" ? "heat.metricTokens" : "heat.metricCost"), active: activeDays, total: fmtVal(total, metric, cur, rate) })
        : t("heat.ariaEmpty"),
    );
    if (legend) {
      legend.replaceChildren(
        h("li", { class: "hm-legend-label" }, t("heat.less")),
        ...[0, 1, 2, 3, 4].map((lv) => h("li", {}, h("i", { class: `hm-swatch l${lv}`, title: lv ? t("heat.level", { n: lv }) : t("heat.zero") }))),
        h("li", { class: "hm-legend-label" }, t("heat.more")),
      );
    }
    if (active >= cells.length) active = -1;
    if (active >= 0) show(active);
    else hideTip();
  }

  function show(i) {
    if (!cells.length) return;
    i = Math.max(0, Math.min(cells.length - 1, i));
    if (active >= 0 && cells[active]) cells[active].rect.classList.remove("on");
    active = i;
    const c = cells[i];
    c.rect.classList.add("on");
    const { metric = "cost", cur = "USD", rate = 7.25 } = state;
    tip.replaceChildren(
      h("div", { class: "tip-date" }, t("heat.tipDate", { day: c.day, wd: t(`wd.${c.row}`) })),
      h("div", { class: "tip-row tip-plain" }, h("span", {}, t("heat.cost")), h("span", {}, fmtMoney(c.cost, cur, rate))),
      h("div", { class: "tip-row tip-plain" }, h("span", {}, "Token"), h("span", {}, fmtTokens(c.tokens))),
      c.top
        ? h("div", { class: "tip-row" }, h("i", { style: { background: providerColor(c.top) } }), h("span", {}, t("heat.top")), h("span", {}, providerMeta(c.top).label))
        : h("div", { class: "tip-row tip-none" }, h("span", {}, t("heat.noUsageDay"))),
    );
    tip.hidden = false;
    const vb = Number(svg.viewBox?.baseVal?.width) || 1;
    const w = svg.clientWidth || vb;
    const left = (c.x / vb) * w;
    tip.style.left = `${Math.max(0, Math.min(left - 40, w - (tip.offsetWidth || 160)))}px`;
    tip.style.top = `${((c.y + 24) / vb) * w}px`;
  }

  function hideTip() {
    tip.hidden = true;
    if (active >= 0 && cells[active]) cells[active].rect.classList.remove("on");
  }

  function pick(i) {
    const c = cells[i];
    if (c && typeof onPick === "function") onPick(c.day, c);
  }

  svg.addEventListener("pointerleave", hideTip);
  svg.addEventListener("blur", () => {
    hideTip();
  });
  svg.addEventListener("focus", () => {
    if (cells.length) show(active >= 0 ? active : cells.length - 1);
  });
  svg.addEventListener("keydown", (e) => {
    if (!cells.length) return;
    const cur = active < 0 ? cells.length - 1 : active;
    const moves = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 };
    if (e.key in moves) show(cur + moves[e.key]);
    else if (e.key === "Home") show(0);
    else if (e.key === "End") show(cells.length - 1);
    else if (e.key === "Enter" || e.key === " ") pick(cur);
    else if (e.key === "Escape") {
      hideTip();
      active = -1;
    } else return;
    e.preventDefault();
  });

  return {
    render,
    show,
    get activeIndex() {
      return active;
    },
    get cellCount() {
      return cells.length;
    },
  };
}
