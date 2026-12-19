// Native SVG stacked-bar trend chart, split by provider.
// Buckets: "day" / "week" (multi-day ranges) and "hour" (24-slot intraday view for "today").
import { t } from "./i18n.js";
import { fmtDayLabel, fmtMoney, fmtTokens, h, providerColor, providerMeta, s, sortProviders, toCurrency } from "./format.js";

/** Round a raw step up to 1 / 2 / 2.5 / 5 / 10 × 10^n. Always returns a finite positive number. */
export function niceStep(max, ticks = 4) {
  const m = Number(max);
  const t = Math.max(1, Number(ticks) || 4);
  if (!Number.isFinite(m) || m <= 0) return 1;
  const raw = m / t;
  const pow = 10 ** Math.floor(Math.log10(raw));
  const n = (raw / pow) * (1 - 1e-12);
  const step = n <= 1 ? 1 : n <= 2 ? 2 : n <= 2.5 ? 2.5 : n <= 5 ? 5 : 10;
  // Strip float noise (5 × 1e-5 → 0.000049999…) so label precision stays minimal.
  return Number((step * pow).toPrecision(12));
}

/** Decimal places needed so every multiple of `step` prints distinctly (2.5 → 1, 0.00005 → 5). */
export function stepDigits(step) {
  if (!(step > 0) || !Number.isFinite(step)) return 0;
  for (let d = 0; d <= 8; d++) {
    if (Math.abs(Math.round(step * 10 ** d) - step * 10 ** d) < 1e-6) return d;
  }
  return 8;
}

/**
 * Axis label for a money tick. When the axis tops out at ≥10,000 every tick uses the compact
 * "k" form (decided per axis, so labels never mix "$7,500" with "$10.0k").
 */
export function axisMoney(v, step, cur, compact = step >= 1000 && Math.abs(v) >= 10000) {
  const sym = cur === "CNY" ? "¥" : "$";
  const sign = v < 0 ? "-" : "";
  const a = Math.abs(v);
  if (compact && step >= 100) {
    const d = stepDigits(step / 1000);
    return `${sign}${sym}${new Intl.NumberFormat("en-US", { minimumFractionDigits: d, maximumFractionDigits: d }).format(a / 1000)}k`;
  }
  const digits = stepDigits(step);
  return `${sign}${sym}${new Intl.NumberFormat("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits }).format(a)}`;
}

/**
 * Y-axis ticks for a max value. Tokens are integers, so their step never drops below 1
 * (prevents "0 / 0 / 1 / 1" duplicates). Money steps shrink freely (handles $0.0001).
 */
export function axisTicks(maxV, metric = "cost", cur = "USD", count = 4) {
  const max = Number(maxV);
  if (!Number.isFinite(max) || max <= 0) return { step: 0, top: 0, ticks: [] };
  let step = niceStep(max, count);
  if (metric === "tokens") step = Math.max(1, Math.ceil(step));
  const n = Math.max(1, Math.ceil(max / step - 1e-9));
  // Float guard: 4 × 0.000025 can land a hair below 0.0001, which would clip the tallest bar.
  const top = Math.max(n * step, max);
  const ticks = [];
  const compact = top >= 10000 && step >= 100;
  for (let i = 0; i <= n; i++) {
    const v = Number((i * step).toPrecision(12));
    const label = metric === "tokens" ? fmtTokens(v) : i === 0 ? axisMoney(0, 1, cur, false) : axisMoney(v, step, cur, compact);
    ticks.push({ v, label });
  }
  return { step, top, ticks };
}

/** "09:00" / 9 → "9时" short axis label; long form "09:00–09:59" for tooltips. */
export function hourOf(bucket) {
  if (typeof bucket === "number") return bucket;
  const m = /^(\d{1,2})(?::\d{2})?$/.exec(String(bucket ?? ""));
  return m ? Number(m[1]) : NaN;
}
export function fmtHourLabel(bucket) {
  const hr = hourOf(bucket);
  return Number.isInteger(hr) ? t("chart.hourShort", { h: hr }) : String(bucket ?? "");
}
export function fmtHourRange(bucket) {
  const hr = hourOf(bucket);
  if (!Number.isInteger(hr)) return String(bucket ?? "");
  const p = String(hr).padStart(2, "0");
  return `${p}:00–${p}:59`;
}

/** Label stride: never more labels than fit at ~minPx each; hour axes snap to 1/2/3/4/6/12. */
export function labelStride(n, innerWidth, bucket, minPx = 44) {
  if (n <= 0) return 1;
  const fit = Math.max(2, Math.floor(innerWidth / minPx));
  const raw = Math.max(1, Math.ceil(n / fit));
  if (bucket !== "hour") return raw;
  return [1, 2, 3, 4, 6, 12].find((k) => k >= raw) || 12;
}


export function createTrendChart({ svg, tip, legend, wrap }) {
  let state = null;
  let active = -1;
  let cols = [];
  /** Provider highlighted via the legend (others dimmed), or null. */
  let isolated = null;

  function valueOf(p, metric, cur, rate) {
    return metric === "tokens" ? Number(p.total_tokens) || 0 : toCurrency(p.cost_usd, cur, rate);
  }

  function fmtValue(v, metric, cur) {
    if (metric === "tokens") return fmtTokens(v);
    // v is already converted to the display currency, so use a 1:1 rate.
    return fmtMoney(v, cur, 1);
  }

  function bucketLabel(bucket, kind) {
    return kind === "hour" ? fmtHourLabel(bucket) : fmtDayLabel(bucket);
  }

  function render(next) {
    if (next) state = next;
    if (!state) return;
    const { rows, metric, cur, rate, bucket, nowHour } = state;
    const type = state.type === "line" ? "line" : "bar";
    const dayWord = state.dayLabel || t("chart.today");
    const width = Math.max(280, Math.round(wrap.clientWidth || 600));
    const height = Math.max(180, Math.round(svg.getBoundingClientRect().height || 300));
    svg.setAttribute("viewBox", `0 0 ${width} ${height}`);
    svg.replaceChildren();
    legend.replaceChildren();
    hideTip();
    active = -1;

    const safeRows = Array.isArray(rows) ? rows : [];
    const providers = sortProviders(new Set(safeRows.flatMap((r) => Object.keys(r?.providers || {}))));
    const series = safeRows.map((r) => {
      let y = 0;
      const parts = providers.map((p) => {
        const st = r.providers?.[p];
        const v = st ? Math.max(0, valueOf(st, metric, cur, rate)) : 0;
        const seg = { provider: p, y0: y, y1: y + v, v, st };
        y += v;
        return seg;
      });
      return { bucket: r.bucket, total: y, parts, raw: r };
    });
    if (isolated && !providers.includes(isolated)) isolated = null;

    // Lines are not stacked, so their axis tops out at the largest single provider value.
    const maxV = Math.max(0, ...series.map((d) => (type === "line" ? Math.max(0, ...d.parts.map((p) => p.v)) : d.total)));
    const kindWord = t(`chart.kind.${bucket === "hour" || bucket === "week" ? bucket : "day"}`);

    if (!series.length || !(maxV > 0)) {
      svg.appendChild(
        s(
          "text",
          { x: width / 2, y: height / 2, "text-anchor": "middle", class: "chart-empty" },
          bucket === "hour" ? t("chart.emptyHour") : t("chart.emptyRange"),
        ),
      );
      svg.setAttribute("aria-label", t("chart.emptyAria", { kind: kindWord }));
      cols = [];
      return;
    }

    const { top, ticks } = axisTicks(maxV, metric, cur);
    const maxLabelW = ticks.reduce((m, tk) => {
      let w = 0;
      for (const ch of String(tk.label || "")) w += ch.charCodeAt(0) > 127 ? 11 : 6.4;
      return Math.max(m, w);
    }, 0);
    const pad = { top: 12, right: 6, bottom: 26, left: Math.max(48, Math.min(54, Math.ceil(maxLabelW + 10))) };
    const iw = width - pad.left - pad.right;
    const ih = height - pad.top - pad.bottom;
    const yScale = (v) => pad.top + ih - (v / top) * ih;

    const grid = s("g", { class: "grid" });
    const axis = s("g", { class: "axis" });
    for (const tk of ticks) {
      const y = Math.round(yScale(tk.v)) + 0.5;
      const isBase = tk.v === 0;
      grid.appendChild(
        s("line", {
          x1: pad.left,
          x2: width - pad.right,
          y1: y,
          y2: y,
          class: isBase ? "base" : "grid-line",
          "stroke-dasharray": isBase ? null : "2 3",
          style: { strokeDasharray: isBase ? "none" : "2 3" },
        }),
      );
      axis.appendChild(s("text", { x: pad.left - 8, y: y + 4, "text-anchor": "end" }, tk.label));
    }
    svg.appendChild(grid);

    const n = series.length;
    const band = iw / n;
    const barW = Math.max(2, Math.min(bucket === "hour" ? 22 : 36, band * (bucket === "hour" ? 0.7 : 0.62)));
    const hl = s("g");
    const bars = s("g");
    const hits = s("g");
    cols = [];

    const stride = labelStride(n, iw, bucket);
    series.forEach((d, i) => {
      const cx = pad.left + band * i + band / 2;
      const hr = bucket === "hour" ? hourOf(d.bucket) : NaN;
      const isNow = bucket === "hour" && Number.isInteger(nowHour) && hr === nowHour;
      const future = bucket === "hour" && Number.isInteger(nowHour) && hr > nowHour;
      const hlRect = s("rect", {
        x: cx - band / 2,
        y: pad.top,
        width: band,
        height: ih,
        class: `col-hl${isNow ? " now" : ""}`,
        style: { opacity: isNow ? "0.28" : "0" },
      });
      hl.appendChild(hlRect);
      if (isNow) {
        const nx = Math.round(cx) + 0.5;
        hl.appendChild(
          s("line", {
            class: "now-line",
            x1: nx,
            x2: nx,
            y1: pad.top,
            y2: pad.top + ih,
            "stroke-dasharray": "2 3",
            style: { stroke: "var(--focus)", strokeWidth: "1", opacity: "0.55" },
          }),
        );
      }
      if (type === "bar") {
        const activeSegs = d.parts.filter((seg) => seg.v > 0);
        let prevTop = Math.round(yScale(0));
        activeSegs.forEach((seg, si) => {
          const isTop = si === activeSegs.length - 1;
          const gap = si > 0 ? 1 : 0;
          const bot = si > 0 ? prevTop - gap : Math.round(yScale(seg.y0));
          const rawTop = Math.round(yScale(seg.y1));
          const hgt = Math.max(1, bot - rawTop);
          const y = Math.max(pad.top, bot - hgt);
          prevTop = y;
          bars.appendChild(
            s("rect", {
              class: `bar${isolated && seg.provider !== isolated ? " dim" : ""}`,
              "data-p": seg.provider,
              x: Math.round((cx - barW / 2) * 100) / 100,
              y,
              width: Math.round(barW * 100) / 100,
              height: hgt,
              rx: isTop ? Math.min(2, barW / 4) : 0,
              style: { fill: providerColor(seg.provider) },
            }),
          );
        });
      }
      const showLabel = bucket === "hour" ? (Number.isInteger(hr) ? hr : i) % stride === 0 : (n - 1 - i) % stride === 0;
      if (showLabel) {
        axis.appendChild(s("text", { x: cx, y: height - 8, "text-anchor": "middle", class: future ? "future" : null }, bucketLabel(d.bucket, bucket)));
      }
      const hit = s("rect", { x: cx - band / 2, y: pad.top, width: band, height: ih, class: "hit" });
      hit.addEventListener("pointerenter", () => show(i));
      hit.addEventListener("pointermove", () => show(i));
      hits.appendChild(hit);
      cols.push({ cx, hlRect, isNow, d });
    });

    if (type === "line") {
      // Draw the isolated provider last so it sits on top.
      const order = isolated ? [...providers.filter((p) => p !== isolated), isolated] : providers;
      for (const p of order) {
        const pi = providers.indexOf(p);
        const pts = cols.map((c) => [Math.round(c.cx * 100) / 100, Math.round(yScale(c.d.parts[pi].v) * 100) / 100]);
        if (!cols.some((c) => c.d.parts[pi].v > 0)) continue;
        const dim = isolated && p !== isolated ? " dim" : "";
        bars.appendChild(
          s("polyline", {
            class: `line${dim}`,
            "data-p": p,
            points: pts.map((x) => x.join(",")).join(" "),
            style: { stroke: providerColor(p), strokeWidth: "1.75" },
          }),
        );
        if (n <= 40) {
          cols.forEach((c, i) => {
            if (c.d.parts[pi].v > 0) {
              bars.appendChild(
                s("circle", {
                  class: `pt${dim}`,
                  "data-p": p,
                  cx: pts[i][0],
                  cy: pts[i][1],
                  r: 2.5,
                  style: { fill: "var(--sheet)", stroke: providerColor(p), strokeWidth: "1.5" },
                }),
              );
            }
          });
        }
      }
    }

    svg.append(hl, bars, axis, hits);
    const active_n = series.filter((d) => d.total > 0).length;
    const how = t(type === "line" ? "chart.howLine" : "chart.howBar");
    const iso = isolated ? t("chart.isoSuffix", { name: providerMeta(isolated).label }) : "";
    const metricWord = t(metric === "tokens" ? "chart.metricTokens" : "chart.metricCost");
    svg.setAttribute(
      "aria-label",
      bucket === "hour"
        ? t("chart.ariaHour", { how, day: dayWord, metric: metricWord, n: active_n, iso })
        : t("chart.ariaDay", { how, kind: t(bucket === "week" ? "chart.kind.week" : "chart.kind.day"), metric: metricWord, n, iso }),
    );

    for (const p of providers) {
      const on = isolated === p;
      legend.appendChild(
        h(
          "li",
          { class: isolated && !on ? "dim" : null },
          h(
            "button",
            {
              type: "button",
              class: "legend-btn",
              "data-provider": p,
              "aria-pressed": String(on),
              title: on ? t("chart.isoOff") : t("chart.isoOn"),
              onclick: () => isolate(on ? null : p, true),
            },
            h("i", { style: { background: providerColor(p) }, "aria-hidden": "true" }),
            providerMeta(p).label,
          ),
        ),
      );
    }
  }

  /** Highlight one provider (null clears). Keeps legend focus across the re-render. */
  function isolate(p, focus = false) {
    const prev = isolated;
    isolated = p || null;
    render();
    const target = p || prev;
    if (focus && target) legend.querySelectorAll("button.legend-btn").find((b) => b.dataset.provider === target)?.focus();
    state?.onIsolate?.(isolated);
  }

  function show(i) {
    if (!cols.length) return;
    i = Math.max(0, Math.min(cols.length - 1, i));
    if (active >= 0 && cols[active]) {
      cols[active].hlRect.classList.remove("on");
      cols[active].hlRect.style.opacity = cols[active].isNow ? "0.28" : "0";
    }
    active = i;
    const { cx, hlRect, d } = cols[i];
    hlRect.classList.add("on");
    hlRect.style.opacity = "0.45";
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
          h("span", {}, fmtValue(p.v, metric, cur)),
        ),
      );
    const title = bucket === "week" ? t("chart.weekOf", { day: d.bucket }) : bucket === "hour" ? `${state.dayLabel ? state.dayLabel : t("chart.todayTip")} ${fmtHourRange(d.bucket)}` : String(d.bucket ?? "");
    const reqs = Number(d.raw?.requests) || 0;
    tip.replaceChildren(
      h("div", { class: "tip-date" }, title),
      ...(rows.length ? rows : [h("div", { class: "tip-row tip-none" }, h("span", {}, t("chart.noUsageSlot")))]),
      h(
        "div",
        { class: "tip-total" },
        h("span", {}, reqs ? t("chart.totalReq", { n: reqs }) : t("chart.total")),
        h("span", {}, fmtValue(d.total, metric, cur)),
      ),
    );
    tip.hidden = false;
    const wrapW = wrap.clientWidth || 0;
    const vbW = Number(svg.viewBox?.baseVal?.width) || wrapW || 1;
    const scale = wrapW ? wrapW / vbW : 1;
    const tipW = tip.offsetWidth || 0;
    let left = cx * scale + 14;
    if (wrapW && left + tipW > wrapW) left = cx * scale - tipW - 14;
    tip.style.left = `${Math.max(0, left)}px`;
    tip.style.top = "8px";
  }

  function hideTip() {
    tip.hidden = true;
    if (active >= 0 && cols[active]) {
      cols[active].hlRect.classList.remove("on");
      cols[active].hlRect.style.opacity = cols[active].isNow ? "0.28" : "0";
    }
    active = -1;
  }

  /** Default focus target: the current hour in the intraday view, else the latest bucket. */
  function defaultIndex() {
    if (state?.bucket === "hour" && Number.isInteger(state.nowHour)) {
      const idx = cols.findIndex((c) => hourOf(c.d.bucket) === state.nowHour);
      if (idx >= 0) return idx;
    }
    return cols.length - 1;
  }

  svg.addEventListener("pointerleave", hideTip);
  svg.addEventListener("blur", hideTip);
  svg.addEventListener("focus", () => {
    if (cols.length) show(defaultIndex());
  });
  svg.addEventListener("keydown", (e) => {
    if (!cols.length) return;
    const page = state?.bucket === "hour" ? 6 : 7;
    if (e.key === "ArrowLeft") show(active <= 0 ? 0 : active - 1);
    else if (e.key === "ArrowRight") show(active < 0 ? cols.length - 1 : active + 1);
    else if (e.key === "PageUp") show(Math.max(0, (active < 0 ? 0 : active) - page));
    else if (e.key === "PageDown") show((active < 0 ? 0 : active) + page);
    else if (e.key === "Home") show(0);
    else if (e.key === "End") show(cols.length - 1);
    else if (e.key === "Escape") hideTip();
    else return;
    e.preventDefault();
  });

  if (typeof ResizeObserver === "function") {
    let rafId = 0;
    const raf = typeof requestAnimationFrame === "function" ? requestAnimationFrame : (fn) => setTimeout(fn, 16);
    const caf = typeof cancelAnimationFrame === "function" ? cancelAnimationFrame : clearTimeout;
    new ResizeObserver(() => {
      caf(rafId);
      rafId = raf(() => render());
    }).observe(wrap);
  }

  return {
    render,
    show,
    isolate,
    get isolated() {
      return isolated;
    },
    hide: hideTip,
    get activeIndex() {
      return active;
    },
    get columns() {
      return cols.length;
    },
  };
}
