// Native SVG stacked-bar trend chart, split by provider.
import { fmtDayLabel, fmtMoney, fmtTokens, h, providerColor, providerMeta, s, sortProviders, toCurrency } from "./format.js";

function niceStep(max, ticks) {
  const raw = max / ticks;
  const pow = 10 ** Math.floor(Math.log10(raw));
  const n = raw / pow;
  const step = n <= 1 ? 1 : n <= 2 ? 2 : n <= 2.5 ? 2.5 : n <= 5 ? 5 : 10;
  return step * pow;
}

function axisMoney(v, step, cur) {
  const digits = step >= 1 ? 0 : step >= 0.1 ? 1 : 2;
  const sym = cur === "CNY" ? "¥" : "$";
  return `${sym}${new Intl.NumberFormat("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits }).format(v)}`;
}

export function createTrendChart({ svg, tip, legend, wrap }) {
  let state = null;
  let active = -1;
  let cols = [];

  function valueOf(p, metric, cur, rate) {
    return metric === "tokens" ? Number(p.total_tokens) || 0 : toCurrency(p.cost_usd, cur, rate);
  }

  function fmtValue(v, metric, cur) {
    if (metric === "tokens") return fmtTokens(v);
    // v is already converted to the display currency, so use a 1:1 rate.
    return fmtMoney(v, cur, 1);
  }

  function render(next) {
    if (next) state = next;
    if (!state) return;
    const { rows, metric, cur, rate, bucket } = state;
    const width = Math.max(280, Math.round(wrap.clientWidth || 600));
    const height = Math.round(svg.getBoundingClientRect().height || 300);
    svg.setAttribute("viewBox", `0 0 ${width} ${height}`);
    svg.replaceChildren();
    legend.replaceChildren();
    hideTip();
    active = -1;

    const providers = sortProviders(new Set(rows.flatMap((r) => Object.keys(r.providers || {}))));
    const series = rows.map((r) => {
      let y = 0;
      const parts = providers.map((p) => {
        const st = r.providers?.[p];
        const v = st ? valueOf(st, metric, cur, rate) : 0;
        const seg = { provider: p, y0: y, y1: y + v, v, st };
        y += v;
        return seg;
      });
      return { bucket: r.bucket, total: y, parts, raw: r };
    });

    const pad = { top: 12, right: 4, bottom: 26, left: 56 };
    const iw = width - pad.left - pad.right;
    const ih = height - pad.top - pad.bottom;
    const maxV = Math.max(0, ...series.map((d) => d.total));

    if (!series.length || maxV <= 0) {
      svg.appendChild(
        s("text", { x: width / 2, y: height / 2, "text-anchor": "middle", class: "chart-empty" }, "这个范围内还没有用量记录。换个时间范围或厂商试试。"),
      );
      cols = [];
      return;
    }

    const step = niceStep(maxV, 4);
    const top = Math.ceil(maxV / step) * step;
    const yScale = (v) => pad.top + ih - (v / top) * ih;

    const grid = s("g", { class: "grid" });
    const axis = s("g", { class: "axis" });
    for (let t = 0; t <= top + step / 2; t += step) {
      const y = Math.round(yScale(t)) + 0.5;
      grid.appendChild(s("line", { x1: pad.left, x2: width - pad.right, y1: y, y2: y, class: t === 0 ? "base" : "" }));
      axis.appendChild(
        s("text", { x: pad.left - 10, y: y + 4, "text-anchor": "end" }, metric === "tokens" ? fmtTokens(t) : axisMoney(t, step, cur)),
      );
    }
    svg.appendChild(grid);

    const n = series.length;
    const band = iw / n;
    const barW = Math.max(2, Math.min(36, band * 0.62));
    const hl = s("g");
    const bars = s("g");
    const hits = s("g");
    cols = [];

    const labelEvery = Math.max(1, Math.ceil(n / Math.max(2, Math.floor(iw / 64))));
    series.forEach((d, i) => {
      const cx = pad.left + band * i + band / 2;
      const hlRect = s("rect", { x: cx - band / 2, y: pad.top, width: band, height: ih, class: "col-hl" });
      hl.appendChild(hlRect);
      for (const seg of d.parts) {
        if (seg.v <= 0) continue;
        const y1 = yScale(seg.y1);
        const y0 = yScale(seg.y0);
        const hgt = Math.max(1, y0 - y1 - (seg.y0 > 0 ? 1 : 0));
        bars.appendChild(s("rect", { x: cx - barW / 2, y: y1, width: barW, height: hgt, rx: Math.min(2, barW / 4), style: `fill:${providerColor(seg.provider)}` }));
      }
      if ((n - 1 - i) % labelEvery === 0) {
        axis.appendChild(s("text", { x: cx, y: height - 8, "text-anchor": "middle" }, fmtDayLabel(d.bucket)));
      }
      const hit = s("rect", { x: cx - band / 2, y: pad.top, width: band, height: ih, class: "hit" });
      hit.addEventListener("pointerenter", () => show(i));
      hit.addEventListener("pointermove", () => show(i));
      hits.appendChild(hit);
      cols.push({ cx, hlRect, d });
    });

    svg.append(hl, bars, axis, hits);
    svg.setAttribute(
      "aria-label",
      `按厂商堆叠的${bucket === "week" ? "每周" : "每日"}${metric === "tokens" ? " Token " : "费用"}走势，共 ${n} 个时间点`,
    );

    for (const p of providers) {
      legend.appendChild(h("li", {}, h("i", { style: { background: providerColor(p) } }), providerMeta(p).label));
    }
  }

  function show(i) {
    if (!cols.length) return;
    i = Math.max(0, Math.min(cols.length - 1, i));
    if (active >= 0 && cols[active]) cols[active].hlRect.classList.remove("on");
    active = i;
    const { cx, hlRect, d } = cols[i];
    hlRect.classList.add("on");
    const { metric, cur, bucket } = state;
    const rows = d.parts
      .filter((p) => p.v > 0)
      .reverse()
      .map((p) =>
        h(
          "div",
          { class: "tip-row" },
          h("i", { style: { background: providerColor(p.provider) } }),
          h("span", {}, providerMeta(p.provider).label),
          h("span", {}, metric === "tokens" ? fmtTokens(p.v) : fmtValue(p.v, metric, cur)),
        ),
      );
    tip.replaceChildren(
      h("div", { class: "tip-date" }, bucket === "week" ? `${d.bucket} 当周` : d.bucket),
      ...rows,
      h("div", { class: "tip-total" }, h("span", {}, "合计"), h("span", {}, metric === "tokens" ? fmtTokens(d.total) : fmtValue(d.total, metric, cur))),
    );
    tip.hidden = false;
    const wrapW = wrap.clientWidth;
    const scale = wrapW / Number(svg.viewBox.baseVal.width || wrapW);
    const tipW = tip.offsetWidth;
    let left = cx * scale + 14;
    if (left + tipW > wrapW) left = cx * scale - tipW - 14;
    tip.style.left = `${Math.max(0, left)}px`;
    tip.style.top = "8px";
  }

  function hideTip() {
    tip.hidden = true;
    if (active >= 0 && cols[active]) cols[active].hlRect.classList.remove("on");
    active = -1;
  }

  svg.addEventListener("pointerleave", hideTip);
  svg.addEventListener("blur", hideTip);
  svg.addEventListener("focus", () => {
    if (cols.length) show(cols.length - 1);
  });
  svg.addEventListener("keydown", (e) => {
    if (!cols.length) return;
    if (e.key === "ArrowLeft") show(active <= 0 ? 0 : active - 1);
    else if (e.key === "ArrowRight") show(active < 0 ? cols.length - 1 : active + 1);
    else if (e.key === "Home") show(0);
    else if (e.key === "End") show(cols.length - 1);
    else if (e.key === "Escape") hideTip();
    else return;
    e.preventDefault();
  });

  let rafId = 0;
  new ResizeObserver(() => {
    cancelAnimationFrame(rafId);
    rafId = requestAnimationFrame(() => render());
  }).observe(wrap);

  return { render };
}
