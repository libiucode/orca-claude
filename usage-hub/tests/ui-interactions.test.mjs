// Full-state front-end regression suite for src/ui/* (format.js, chart.js, app.js).
// Runs on node:test with a dependency-free DOM shim (tests/fixtures/mini-dom.mjs): no jsdom, no new deps.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { Document, Event } from "./fixtures/mini-dom.mjs";
import { NOW_HOUR, SERVER_TIME, UI, XSS, assertNoInjected, flush, hourly, makeDashboard, pstat, res, row, withApp, withDom } from "./fixtures/ui-harness.mjs";

// format.js / chart.js only touch `document` lazily, so they can be imported once up front.
const F = await import("../src/ui/format.js");
const C = await import("../src/ui/chart.js");

// Pure helpers exported by app.js (boot disabled).
globalThis.__CUH_NO_BOOT__ = true;
const A = await import("../src/ui/app.js?pure");
delete globalThis.__CUH_NO_BOOT__;

// ===========================================================================
// format.js
// ===========================================================================

test("format: fmtMoney USD / CNY basics with thousands separators", () => {
  assert.equal(F.fmtMoney(1234.5, "USD", 7.25), "$1,234.50");
  assert.equal(F.fmtMoney(1, "CNY", 7.25), "¥7.25");
  assert.equal(F.fmtMoney(0, "USD", 7.25), "$0.00");
  assert.equal(F.fmtMoney(99999, "USD", 7.25), "$99,999.00");
});

test("format: fmtMoney keeps micro amounts visible ($0.0001 / $0.5)", () => {
  assert.equal(F.fmtMoney(0.0001, "USD", 7.25), "$0.0001");
  assert.equal(F.fmtMoney(0.5, "USD", 7.25), "$0.500");
  assert.equal(F.fmtMoney(0.0001, "CNY", 7.25), "¥0.0007");
  assert.equal(F.fmtMoney(0.0009, "USD", 1), "$0.0009");
});

test("format: negative money puts the sign before the symbol", () => {
  assert.equal(F.fmtMoney(-1.5, "USD", 7.25), "-$1.50");
  assert.equal(F.fmtMoney(-1, "CNY", 7.25), "-¥7.25");
  assert.equal(F.fmtMoney(-0.25, "USD", 1), "-$0.250");
  assert.equal(F.fmtMoney(-20000, "USD", 1, { compact: true }), "-$20k");
});

test("format: compact money switches to k only above 10,000", () => {
  assert.equal(F.fmtMoney(9999, "USD", 1, { compact: true }), "$9,999.00");
  assert.equal(F.fmtMoney(12345, "USD", 1, { compact: true }), "$12.3k");
});

test("format: money helpers survive null / NaN / Infinity / unknown currency / bad rate", () => {
  for (const v of [null, undefined, "abc", NaN, Infinity, -Infinity]) assert.equal(F.fmtMoney(v, "USD", 7.25), "$0.00");
  assert.equal(F.fmtMoney(1, "EUR", 7.25), "$1.00");
  assert.equal(F.toCurrency(1, "CNY", 0), 7.25);
  assert.equal(F.toCurrency(1, "CNY", NaN), 7.25);
});

test("format: moneyParts splits hero figure incl. negatives and CNY", () => {
  assert.deepEqual(F.moneyParts(1234.567, "USD", 7.25), { sym: "$", int: "1,234", dec: ".57" });
  assert.deepEqual(F.moneyParts(2, "CNY", 7.25), { sym: "¥", int: "14", dec: ".50" });
  assert.deepEqual(F.moneyParts(-3, "USD", 7.25), { sym: "-$", int: "3", dec: ".00" });
  assert.deepEqual(F.moneyParts(-0.001, "USD", 7.25), { sym: "$", int: "0", dec: ".00" });
});

test("format: fmtTokens big-number tiers (万 / 亿) and negatives", () => {
  assert.equal(F.fmtTokens(0), "0");
  assert.equal(F.fmtTokens(9999), "9,999");
  assert.equal(F.fmtTokens(12345), "1.2 万");
  assert.equal(F.fmtTokens(45_600_000), "4,560 万");
  assert.equal(F.fmtTokens(123_000_000), "1.23 亿");
  assert.equal(F.fmtTokens(1e12), "10,000 亿");
  assert.equal(F.fmtTokens(-12345), "-1.2 万");
  assert.equal(F.fmtTokens(null), "0");
  assert.equal(F.fmtTokens(NaN), "0");
});

test("format: fmtInt rounds and guards non-finite input", () => {
  assert.equal(F.fmtInt(1234.6), "1,235");
  assert.equal(F.fmtInt(Infinity), "0");
  assert.equal(F.fmtInt(undefined), "0");
});

test("format: fmtPct boundaries (<0.1%, 0, 100, negative, NaN)", () => {
  assert.equal(F.fmtPct(0.05), "<0.1%");
  assert.equal(F.fmtPct(0), "0.0%");
  assert.equal(F.fmtPct(100), "100.0%");
  assert.equal(F.fmtPct(-5), "-5.0%");
  assert.equal(F.fmtPct(NaN), "0.0%");
  assert.equal(F.fmtPct(Infinity), "0.0%");
  assert.equal(F.fmtPct(33.333, 0), "33%");
});

test("format: fmtCountdown minutes / hours / days / past / empty", () => {
  const now = 1_700_000_000_000;
  const s = now / 1000;
  assert.equal(F.fmtCountdown(0, now), "");
  assert.equal(F.fmtCountdown(null, now), "");
  assert.equal(F.fmtCountdown("garbage", now), "");
  assert.equal(F.fmtCountdown(s - 10, now), "已重置");
  assert.equal(F.fmtCountdown(s + 20, now), "1 分钟后重置");
  assert.equal(F.fmtCountdown(s + 2 * 3600 + 5 * 60, now), "2 小时 5 分后重置");
  assert.equal(F.fmtCountdown(s + 3 * 86400 + 4 * 3600, now), "3 天 4 小时后重置");
});

test("format: fmtRelative from never to days, future clamps to 刚刚", () => {
  const now = 1_700_000_000_000;
  assert.equal(F.fmtRelative(0, now), "从未");
  assert.equal(F.fmtRelative(null, now), "从未");
  assert.equal(F.fmtRelative("x", now), "从未");
  assert.equal(F.fmtRelative(now - 20_000, now), "刚刚");
  assert.equal(F.fmtRelative(now - 5 * 60_000, now), "5 分钟前");
  assert.equal(F.fmtRelative(now - 3 * 3600_000, now), "3 小时前");
  assert.equal(F.fmtRelative(now - 2 * 86400_000, now), "2 天前");
  assert.equal(F.fmtRelative(now + 3600_000, now), "刚刚");
});

test("format: fmtDayLabel / providerMeta / sortProviders / safeText", () => {
  assert.equal(F.fmtDayLabel("2026-12-05"), "12/5");
  assert.equal(F.fmtDayLabel("2026-W50"), "2026-W50");
  assert.equal(F.fmtDayLabel(null), "");
  assert.equal(F.providerMeta("nope").label, "nope");
  assert.equal(F.providerMeta("").label, "其他");
  assert.equal(F.providerColor("claude"), "var(--p-claude)");
  assert.deepEqual(F.sortProviders(["zzz", "gemini", "claude", "openai"]), ["claude", "openai", "gemini", "zzz"]);
  assert.equal(F.safeText(null), "—");
  assert.equal(F.safeText({ a: 1 }), '{"a":1}');
  assert.equal(F.safeText(XSS), XSS);
});

test("format: h()/s() never parse markup; attributes and listeners are applied safely", () => {
  withDom((doc) => {
    doc.created.length = 0;
    let clicked = 0;
    const el = F.h("div", { class: "x", title: XSS, onclick: () => clicked++, hidden: false, "data-k": null, style: { color: "red" } }, XSS, 5, null, [F.h("b", {}, "y")]);
    assert.equal(el.textContent, `${XSS}5y`);
    assert.equal(el.getAttribute("title"), XSS);
    assert.equal(el.hasAttribute("hidden"), false);
    assert.equal(el.hasAttribute("onclick"), false, "function handlers become listeners, not attributes");
    assert.equal(el.style.color, "red");
    el.click();
    assert.equal(clicked, 1);
    const t = F.s("text", { x: 1 }, XSS);
    assert.equal(t.textContent, XSS);
    assert.deepEqual([...doc.created].sort(), ["b", "div", "text"], "only the requested elements exist");
  });
});

// ===========================================================================
// chart.js — pure helpers
// ===========================================================================

test("chart: niceStep / stepDigits handle 0, NaN and fractional steps", () => {
  assert.equal(C.niceStep(0), 1);
  assert.equal(C.niceStep(NaN), 1);
  assert.equal(C.niceStep(-5), 1);
  assert.equal(C.niceStep(100, 4), 25);
  assert.equal(C.niceStep(9, 4), 2.5);
  assert.equal(C.stepDigits(2.5), 1);
  assert.equal(C.stepDigits(0.00005), 5);
  assert.equal(C.stepDigits(1000), 0);
});

test("chart: $0.0001 axis never collapses to repeated $0 labels", () => {
  const { ticks, top } = C.axisTicks(0.0001, "cost", "USD");
  const labels = ticks.map((t) => t.label);
  assert.ok(top >= 0.0001);
  assert.equal(new Set(labels).size, labels.length, `unique: ${labels.join(" | ")}`);
  assert.equal(labels.filter((l) => /^\$0(\.0+)?$/.test(l)).length, 1, "only the baseline reads $0");
  assert.equal(labels[0], "$0");
  assert.equal(labels.at(-1), "$0.000100");
});

test("chart: $99,999 axis uses compact unique labels that cover the max", () => {
  const { ticks, top } = C.axisTicks(99999, "cost", "USD");
  const labels = ticks.map((t) => t.label);
  assert.ok(top >= 99999);
  assert.equal(new Set(labels).size, labels.length);
  assert.deepEqual(labels, ["$0", "$25k", "$50k", "$75k", "$100k"]);
  const cny = C.axisTicks(99999 * 7.25, "cost", "CNY").ticks.map((t) => t.label);
  assert.ok(cny.every((l) => l.startsWith("¥")));
  assert.equal(new Set(cny).size, cny.length);
});

test("chart: odd maxima (2.5k steps, tiny tokens) still produce distinct ticks", () => {
  const k = C.axisTicks(9000, "cost", "USD").ticks.map((t) => t.label);
  assert.deepEqual(k, ["$0", "$2.5k", "$5.0k", "$7.5k", "$10.0k"], "one consistent compact format per axis");
  assert.deepEqual(C.axisTicks(1.95, "cost", "USD").ticks.map((t) => t.label), ["$0", "$0.5", "$1.0", "$1.5", "$2.0"]);
  const tok = C.axisTicks(3, "tokens").ticks.map((t) => t.label);
  assert.deepEqual(tok, ["0", "1", "2", "3"]);
  assert.deepEqual(C.axisTicks(0, "cost").ticks, []);
  assert.deepEqual(C.axisTicks(NaN, "tokens").ticks, []);
});

test("chart: hour labels, ranges and stride snap to divisors of 24", () => {
  assert.equal(C.fmtHourLabel("09:00"), "9时");
  assert.equal(C.fmtHourLabel(23), "23时");
  assert.equal(C.fmtHourRange("07:00"), "07:00–07:59");
  assert.equal(C.fmtHourRange("bad"), "bad");
  for (const w of [200, 300, 500, 900, 2000]) {
    const k = C.labelStride(24, w, "hour");
    assert.equal(24 % k, 0, `stride ${k} at ${w}px divides 24`);
    assert.ok(24 / k <= Math.max(2, Math.floor(w / 44)), "labels fit");
  }
  assert.equal(C.labelStride(30, 600, "day"), 3);
});

// ===========================================================================
// chart.js — rendered SVG
// ===========================================================================

function mkChart(doc) {
  const svg = doc.createElementNS("http://www.w3.org/2000/svg", "svg");
  const tip = doc.createElement("div");
  const legend = doc.createElement("ul");
  const wrap = doc.createElement("div");
  wrap.append(svg, tip);
  doc.body.append(wrap, legend);
  return { svg, tip, legend, wrap, chart: C.createTrendChart({ svg, tip, legend, wrap }) };
}

test("chart: empty data shows an empty-state message, no legend, no columns", () => {
  withDom((doc) => {
    const { svg, legend, chart } = mkChart(doc);
    chart.render({ rows: [], metric: "cost", cur: "USD", rate: 7.25, bucket: "day" });
    assert.match(svg.textContent, /还没有用量记录/);
    assert.match(svg.getAttribute("aria-label"), /暂无数据/);
    assert.equal(legend.children.length, 0);
    assert.equal(chart.columns, 0);
    chart.render({ rows: hourly({}), metric: "cost", cur: "USD", rate: 7.25, bucket: "hour", nowHour: 9 });
    assert.match(svg.textContent, /今天还没有用量记录/, "24 zero hours read as empty, not a flat chart");
  });
});

test("chart: a single data point renders one column with legend and tooltip", () => {
  withDom((doc) => {
    const { svg, tip, legend, chart } = mkChart(doc);
    chart.render({ rows: [{ bucket: "2026-12-15", providers: { claude: pstat(1.25, 1000) } }], metric: "cost", cur: "USD", rate: 7.25, bucket: "day" });
    assert.equal(chart.columns, 1);
    assert.equal(svg.querySelectorAll("rect.hit").length, 1);
    assert.equal(legend.textContent, "Claude");
    svg.focus();
    assert.equal(tip.hidden, false);
    assert.match(tip.textContent, /2026-12-15/);
    assert.match(tip.textContent, /\$1\.25/);
  });
});

test("chart: 24-hour view renders 24 columns, hour axis, now-hour marker and aria summary", () => {
  withDom((doc) => {
    const { svg, legend, chart } = mkChart(doc);
    chart.render({ rows: hourly(), metric: "cost", cur: "USD", rate: 7.25, bucket: "hour", nowHour: NOW_HOUR });
    assert.equal(chart.columns, 24);
    assert.equal(svg.querySelectorAll("rect.hit").length, 24);
    const now = svg.querySelectorAll("rect.now");
    assert.equal(now.length, 1);
    const axis = svg.querySelectorAll("g.axis text").map((t) => t.textContent);
    assert.ok(axis.includes("0时") && axis.includes("12时"), axis.join(","));
    assert.ok(!axis.some((t) => t.includes("/")), "no day labels in hourly mode");
    assert.ok(svg.querySelectorAll("text.future").length > 0, "future hours are dimmed");
    assert.match(svg.getAttribute("aria-label"), /24 小时分时.*3 个小时有用量/);
    assert.deepEqual(legend.children.map((li) => li.textContent), ["Claude", "OpenAI", "Gemini"]);
  });
});

test("chart: keyboard focus lands on the current hour; arrows, PageUp/Down, Home/End, Esc", () => {
  withDom((doc) => {
    const { svg, tip, chart } = mkChart(doc);
    chart.render({ rows: hourly(), metric: "cost", cur: "USD", rate: 7.25, bucket: "hour", nowHour: NOW_HOUR });
    svg.focus();
    assert.equal(chart.activeIndex, NOW_HOUR);
    assert.match(tip.textContent, /今天 09:00–09:59/);
    assert.match(tip.textContent, /Claude/);
    assert.match(tip.textContent, /OpenAI/);
    const key = (k) => {
      const e = new Event("keydown", { key: k });
      svg.dispatchEvent(e);
      return e;
    };
    assert.ok(key("ArrowRight").defaultPrevented);
    assert.equal(chart.activeIndex, 10);
    key("ArrowLeft");
    key("ArrowLeft");
    assert.equal(chart.activeIndex, 8);
    key("PageDown");
    assert.equal(chart.activeIndex, 14);
    key("PageUp");
    assert.equal(chart.activeIndex, 8);
    key("End");
    assert.equal(chart.activeIndex, 23);
    key("ArrowRight");
    assert.equal(chart.activeIndex, 23, "clamped at the end");
    key("Home");
    assert.equal(chart.activeIndex, 0);
    assert.match(tip.textContent, /这一时段没有用量/);
    assert.equal(key("a").defaultPrevented, false, "unrelated keys are not swallowed");
    key("Escape");
    assert.equal(tip.hidden, true);
    assert.equal(chart.activeIndex, -1);
  });
});

test("chart: token metric and CNY currency drive tooltip and axis text", () => {
  withDom((doc) => {
    const { svg, tip, chart } = mkChart(doc);
    chart.render({ rows: hourly(), metric: "tokens", cur: "CNY", rate: 7.25, bucket: "hour", nowHour: NOW_HOUR });
    const axis = svg.querySelectorAll("g.axis text").map((t) => t.textContent);
    assert.ok(!axis.some((t) => /[$¥]/.test(t)), "token axis has no currency");
    chart.show(NOW_HOUR);
    assert.match(tip.textContent, /万/);
    chart.render({ rows: hourly(), metric: "cost", cur: "CNY", rate: 7.25, bucket: "hour", nowHour: NOW_HOUR });
    chart.show(NOW_HOUR);
    assert.match(tip.textContent, /¥10\.88/, "1.5 USD × 7.25");
    assert.ok(svg.querySelectorAll("g.axis text").some((t) => t.textContent.startsWith("¥")));
  });
});

test("chart: micro ($0.0001) and huge ($99,999) series both draw bars with unique ticks", () => {
  withDom((doc) => {
    const { svg, chart } = mkChart(doc);
    for (const v of [0.0001, 99999]) {
      chart.render({ rows: [{ bucket: "2026-12-14", providers: { claude: pstat(v / 2, 10) } }, { bucket: "2026-12-15", providers: { claude: pstat(v, 10) } }], metric: "cost", cur: "USD", rate: 7.25, bucket: "day" });
      const bars = svg.querySelectorAll("rect.bar").filter((r) => Boolean(r.style.fill));
      assert.equal(bars.length, 2, `two bars for ${v}`);
      const yLabels = svg.querySelectorAll("g.axis text").filter((t) => t.getAttribute("text-anchor") === "end").map((t) => t.textContent);
      assert.equal(new Set(yLabels).size, yLabels.length, `${v}: ${yLabels.join(",")}`);
      assert.ok(yLabels.length >= 2);
    }
  });
});

test("chart: negative or garbage provider values never produce inverted bars", () => {
  withDom((doc) => {
    const { svg, chart } = mkChart(doc);
    chart.render({ rows: [{ bucket: "2026-12-15", providers: { claude: pstat(-5, -10), openai: pstat(2, 10), gemini: { cost_usd: "NaN" } } }], metric: "cost", cur: "USD", rate: 7.25, bucket: "day" });
    const bars = svg.querySelectorAll("rect.bar").filter((r) => Boolean(r.style.fill));
    assert.equal(bars.length, 1);
    assert.ok(Number(bars[0].getAttribute("height")) > 0);
  });
});

test("chart: hostile provider keys render as literal legend / tooltip text", () => {
  withDom((doc) => {
    const { tip, legend, chart } = mkChart(doc);
    chart.render({ rows: [{ bucket: XSS, providers: { [XSS]: pstat(1, 1) } }], metric: "cost", cur: "USD", rate: 7.25, bucket: "day" });
    chart.show(0);
    assert.equal(legend.textContent, XSS);
    assert.ok(tip.textContent.includes(XSS));
    assertNoInjected(doc);
  });
});

// ===========================================================================
// app.js — pure helpers
// ===========================================================================

test("app helpers: cstHour maps server time to China Standard Time", () => {
  assert.equal(A.cstHour(SERVER_TIME), 9);
  assert.equal(A.cstHour(Date.UTC(2026, 0, 1, 16, 0)), 0);
  assert.equal(A.cstHour(Date.UTC(2026, 0, 1, 15, 59)), 23);
  assert.ok(A.cstHour(undefined) >= 0 && A.cstHour(undefined) < 24);
});

test("app helpers: hourlyFacts finds peak, active hours and the current hour", () => {
  const f = A.hourlyFacts(hourly(), "cost", 9);
  assert.equal(f.peak.hour, 9);
  assert.ok(Math.abs(f.peakValue - 1.5) < 1e-9);
  assert.equal(f.active, 3);
  assert.ok(Math.abs(f.avg - 1.95 / 3) < 1e-9);
  assert.equal(f.current.hour, 9);
  const empty = A.hourlyFacts([], "tokens", 3);
  assert.equal(empty.peak, null);
  assert.equal(empty.active, 0);
  assert.equal(empty.currentValue, 0);
});

test("app helpers: describeRefresh covers live, partial-offline, all-offline and debounced", () => {
  const accounts = [{ group_key: "us_fleet" }, { group_key: "us_fleet" }, { group_key: "codex" }];
  const live = A.describeRefresh({ accounts, sources: [{ kind: "fleet", ok: true }, { kind: "local", ok: true }] });
  assert.equal(live.partial, false);
  assert.match(live.text, /美服 2 节点 · 本机 1 账号/);
  const partial = A.describeRefresh({ accounts, sources: [{ kind: "fleet", ok: true, accounts: 5 }, { kind: "local", ok: false, status: "timeout" }] });
  assert.equal(partial.partial, true);
  assert.match(partial.text, /部分使用缓存（本机超时）/);
  const none = A.describeRefresh({ accounts, sources: [{ kind: "fleet", ok: false, status: "offline" }, { kind: "local", ok: false, status: "weird" }] });
  assert.equal(none.partial, true);
  assert.match(none.text, /已重新读取缓存.*美服离线，本机离线/);
  assert.match(A.describeRefresh({ accounts, sources: [] }).text, /无刷新源/);
  assert.equal(A.describeRefresh({ coalesced: true }).partial, false);
});

// ===========================================================================
// app.js — full page
// ===========================================================================

test("app: boots to today with the 24-hour chart, intraday facts and aligned title", async () => {
  await withApp(async ({ $, dashCalls, doc }) => {
    assert.equal($("appView").hidden, false);
    assert.equal(dashCalls().length, 1);
    assert.equal(dashCalls()[0].q.get("range"), "today");
    assert.equal($("trendTitle").textContent, "今日分时走势");
    assert.equal($("ledgerTitle").textContent, "今天花费");
    assert.equal(doc.getElementById("trendChart").querySelectorAll("rect.hit").length, 24);
    assert.equal($("trendFacts").hidden, false);
    assert.match($("trendFacts").textContent, /峰值时段09:00–09:59/);
    assert.match($("trendFacts").textContent, /3 \/ 24/);
    assert.match($("trendFacts").textContent, /当前小时09:00–09:59/);
    assert.match($("chartHelp").textContent, /逐小时/);
  });
});

test("app: today falls back to the daily chart when the server has no hourly series", async () => {
  await withApp({ over: { hourlyByProvider: null } }, async ({ $, doc }) => {
    assert.equal($("trendTitle").textContent, "每日走势");
    assert.equal($("trendFacts").hidden, true);
    assert.equal(doc.getElementById("trendChart").querySelectorAll("rect.hit").length, 1);
  });
});

for (const [label, value, title] of [
  ["7 天", "7d", "每日走势"],
  ["30 天", "30d", "每日走势"],
  ["本月", "month", "每日走势"],
  ["90 天", "90d", "每周走势"],
  ["全部", "all", "每周走势"],
]) {
  test(`app: range ${value} × every provider × client × currency issues the right query`, async () => {
    await withApp(async (app) => {
      const { $, dashCalls, pick, history = globalThis.history } = app;
      pick("rangeSeg", label);
      await app.mod;
      await flush();
      assert.equal($("trendTitle").textContent, title);
      assert.equal($("trendFacts").hidden, true, "intraday facts only on today");
      assert.match(history.lastUrl, new RegExp(`range=${value}`));
      for (const prov of ["Claude", "OpenAI", "Gemini", "其他", "全部"]) {
        pick("providerSeg", prov);
        await flush();
        for (const client of ["codex", ""]) {
          const sel = $("clientSelect");
          sel.value = client;
          sel.dispatchEvent(new Event("change"));
          await flush();
          const q = dashCalls().at(-1).q;
          assert.equal(q.get("range"), value);
          assert.equal(q.get("provider") || "全部", { Claude: "claude", OpenAI: "openai", Gemini: "gemini", 其他: "other", 全部: "全部" }[prov]);
          assert.equal(q.get("client") || "", client);
          assert.match($("exportCsv").href, new RegExp(`range=${value}`));
          for (const cur of ["$ 美元", "¥ 人民币"]) {
            pick("currencySeg", cur);
            assert.equal($("totalCost").querySelector(".cur").textContent, cur.startsWith("$") ? "$" : "¥");
          }
        }
      }
    });
  });
}

test("app: range radiogroup is keyboard operable (arrows wrap, Home/End) with roving tabindex", async () => {
  await withApp(async ({ $, key, seg, dashCalls }) => {
    const group = $("rangeSeg");
    assert.equal(group.getAttribute("role"), "radiogroup");
    key(group, "ArrowRight");
    await flush();
    assert.equal(dashCalls().at(-1).q.get("range"), "7d");
    const btns = seg("rangeSeg");
    assert.deepEqual(btns.map((b) => b.getAttribute("aria-checked")), ["false", "true", "false", "false", "false", "false"]);
    assert.deepEqual(btns.map((b) => b.tabIndex), [-1, 0, -1, -1, -1, -1]);
    assert.equal(globalThis.document.activeElement, btns[1]);
    key(group, "End");
    await flush();
    assert.equal(dashCalls().at(-1).q.get("range"), "all");
    key(group, "ArrowRight");
    await flush();
    assert.equal(dashCalls().at(-1).q.get("range"), "today", "wraps around");
    key(group, "ArrowLeft");
    await flush();
    assert.equal(dashCalls().at(-1).q.get("range"), "all");
  });
});

test("app: ?range= in the URL pins the initial range; junk falls back to today", async () => {
  await withApp({ search: "?range=30d" }, async ({ dashCalls }) => assert.equal(dashCalls()[0].q.get("range"), "30d"));
  await withApp({ search: "?range=<x>" }, async ({ dashCalls }) => assert.equal(dashCalls()[0].q.get("range"), "today"));
});

test("app: chart metric toggle switches the hourly chart and facts to tokens", async () => {
  await withApp(async ({ $, pick, doc }) => {
    pick("chartMetricSeg", "Token");
    const svg = doc.getElementById("trendChart");
    assert.match(svg.getAttribute("aria-label"), /Token/);
    assert.match($("trendFacts").textContent, /万/);
    pick("chartMetricSeg", "费用");
    assert.match(svg.getAttribute("aria-label"), /费用/);
  });
});

test("app: USD / CNY switch updates hero, alt line and the footer rate", async () => {
  await withApp(async ({ $, pick }) => {
    pick("currencySeg", "$ 美元");
    assert.equal($("totalCost").textContent, "$1.95");
    assert.match($("totalCostAlt").textContent, /约合 ¥14\.14/);
    pick("currencySeg", "¥ 人民币");
    assert.equal($("totalCost").textContent, "¥14.14");
    assert.equal($("fxRate").textContent, "7.25");
  });
});

for (const theme of ["light", "dark"]) {
  test(`app: theme toggle from ${theme} flips data-theme, label, aria-label and persists`, async () => {
    await withApp({ theme }, async ({ $, doc }) => {
      const next = theme === "dark" ? "light" : "dark";
      assert.equal($("themeLabel").textContent, theme === "dark" ? "浅色" : "深色");
      $("themeBtn").click();
      assert.equal(doc.documentElement.dataset.theme, next);
      assert.equal(globalThis.localStorage.getItem("cuh.theme"), next);
      assert.match($("themeBtn").getAttribute("aria-label"), new RegExp(`切换到${next === "dark" ? "浅色" : "深色"}主题`));
      assert.equal(doc.getElementById("trendChart").querySelectorAll("rect.hit").length, 24, "chart re-rendered");
    });
  });
}

const TAB_EXPECT = {
  provider: /Claude \(Anthropic\)/,
  account: /owner@example\.com/,
  model: /估算价/,
  device: /Mac mini/,
  project: /同名项目已跨设备合并/,
};

for (const [id, re] of Object.entries(TAB_EXPECT)) {
  test(`app: drilldown tab "${id}" selects exclusively and renders its table`, async () => {
    await withApp(async ({ $, doc }) => {
      $(`tab-${id}`).click();
      const tabs = $("drillTabs").querySelectorAll("button");
      assert.equal($("drillTabs").getAttribute("role"), "tablist");
      assert.deepEqual(
        tabs.map((t) => t.getAttribute("aria-selected")),
        tabs.map((t) => String(t.id === `tab-${id}`)),
      );
      assert.equal(tabs.filter((t) => t.tabIndex === 0).length, 1);
      assert.equal($("drillPanel").getAttribute("aria-labelledby"), `tab-${id}`);
      assert.match($("drillPanel").textContent, re);
      assert.ok(doc.getElementById("drillPanel").querySelectorAll("tbody tr").every((tr) => tr.getAttribute("tabindex") === "-1"));
      assert.ok(doc.getElementById("drillPanel").querySelectorAll("table caption").length >= 1, "tables carry a caption");
    });
  });
}

test("app: tablist arrow keys wrap and move focus; counts are filled", async () => {
  await withApp(async ({ $, key, doc }) => {
    $("tab-provider").click();
    key($("drillTabs"), "ArrowLeft");
    assert.equal($("tab-events").getAttribute("aria-selected"), "true");
    assert.equal(doc.activeElement, $("tab-events"));
    key($("drillTabs"), "Home");
    assert.equal(doc.activeElement, $("tab-provider"));
    key($("drillTabs"), "End");
    assert.equal(doc.activeElement, $("tab-events"));
    assert.equal(doc.querySelector('[data-count="account"]').textContent, "2");
  });
});

test("app: drilldown rows support ArrowDown/ArrowUp/Home/End roving focus", async () => {
  await withApp(async ({ $, key, doc }) => {
    $("tab-account").click();
    const panel = $("drillPanel");
    const rows = panel.querySelectorAll("tbody tr");
    panel.focus();
    assert.ok(key(panel, "ArrowDown").defaultPrevented);
    assert.equal(doc.activeElement, rows[0]);
    key(rows[0], "ArrowDown");
    assert.equal(doc.activeElement, rows[1]);
    key(rows[1], "ArrowDown");
    assert.equal(doc.activeElement, rows[1], "clamped at last row");
    key(rows[1], "Home");
    assert.equal(doc.activeElement, rows[0]);
    key(rows[0], "End");
    assert.equal(doc.activeElement, rows[1]);
    key(rows[1], "ArrowUp");
    assert.equal(doc.activeElement, rows[0]);
  });
});

test("app: long account / project names are truncated with a full-text tooltip", async () => {
  await withApp(async ({ $ }) => {
    $("tab-account").click();
    const long = "x".repeat(300);
    const txt = $("drillPanel").querySelectorAll(".cell-name .txt").find((el) => el.textContent.startsWith("xxx"));
    assert.ok(txt);
    assert.ok(txt.title.startsWith(long), "tooltip keeps the full name");
    assert.ok(txt.querySelector(".txt-main"), "main text sits in an ellipsis span");
    $("tab-project").click();
    const proj = $("drillPanel").querySelectorAll(".cell-name .txt").find((el) => el.textContent.includes("segment/segment"));
    assert.ok(proj.title.includes("segment/".repeat(40)));
  });
});

test("app: quota refresh ignores double clicks, shows busy state, then partial-offline notice", async () => {
  let release;
  const gate = new Promise((r) => (release = r));
  await withApp(
    {
      refresh: async () => {
        await gate;
        return { ok: true, accounts: [{ quota_key: "k", provider: "claude", group_key: "us_fleet", account_label: "n1", state: "ok", callable: true }], summary: { total: 1, available: 1 }, sources: [{ kind: "fleet", ok: true }, { kind: "local", ok: false, status: "offline" }] };
      },
    },
    async ({ $, calls, dashCalls }) => {
      const btn = $("quotaRefreshBtn");
      btn.click();
      btn.click();
      btn.dispatchEvent(new Event("click")); // even if the disabled attribute were bypassed
      await flush();
      assert.equal(calls.filter((c) => c.path === "/api/v1/quotas/refresh").length, 1);
      assert.equal(btn.disabled, true);
      assert.equal(btn.getAttribute("aria-busy"), "true");
      assert.equal($("quotaRefreshLabel").textContent, "刷新中…");
      release();
      await flush();
      assert.equal(btn.disabled, false);
      assert.equal(btn.hasAttribute("aria-busy"), false);
      assert.match($("quotaFeedback").className, /is-partial/);
      assert.match($("quotaFeedback").textContent, /部分使用缓存（本机离线）/);
      assert.equal($("quotaFeedback").getAttribute("role"), "status");
      assert.equal(dashCalls().length, 2, "drilldown reloaded in the background after refresh");
      assert.match($("liveStatus").textContent, /额度部分刷新完成/);
    },
  );
});

test("app: quota refresh failure keeps cached data and reports an error", async () => {
  await withApp({ refresh: async () => res(502, { ok: false, error: "bridge down" }) }, async ({ $ }) => {
    $("quotaRefreshBtn").click();
    await flush();
    assert.match($("quotaFeedback").className, /is-error/);
    assert.match($("quotaFeedback").textContent, /刷新失败：bridge down。当前显示的是缓存数据/);
    assert.equal($("fleetList").querySelectorAll("li.node").length, 2, "cached accounts still shown");
  });
});

test("app: quota list is a focusable scroll region; empty state explains setup", async () => {
  await withApp(async ({ $ }) => {
    const list = $("fleetList");
    assert.equal(list.getAttribute("role"), "region");
    assert.equal(list.getAttribute("tabindex"), "0");
    assert.ok(list.getAttribute("aria-label"));
    assert.match($("quotaTally").textContent, /冷却1/);
  });
  await withApp({ over: { allQuotas: [], quotaSummary: null } }, async ({ $ }) => {
    assert.match($("fleetList").textContent, /还没有可调用账号的额度数据/);
  });
});

test("app: dashboard failure shows a retry banner; retry recovers and clears it", async () => {
  await withApp({ dashboard: (q, n) => (n === 1 ? res(500, { ok: false, error: "db locked" }) : makeDashboard(q)) }, async ({ $, dashCalls }) => {
    const banner = $("errorBanner");
    assert.equal(banner.hidden, false);
    assert.equal(banner.getAttribute("role"), "alert");
    assert.match(banner.textContent, /没能加载数据：db locked/);
    assert.equal($("syncLine").textContent, "加载失败");
    assert.match($("liveStatus").textContent, /刷新失败/);
    const retry = banner.querySelector("button");
    assert.equal(retry.textContent, "重试");
    retry.click();
    await flush();
    assert.equal(dashCalls().length, 2);
    assert.equal(banner.hidden, true);
    assert.match($("liveStatus").textContent, /已刷新：今天花费/);
  });
});

test("app: a later failure keeps the last good data and says so", async () => {
  await withApp({ dashboard: (q, n) => (n === 1 ? makeDashboard(q) : res(503, { ok: false, error: "busy" })) }, async ({ $ }) => {
    $("refreshBtn").click();
    await flush();
    assert.match($("errorBanner").textContent, /当前显示的是上次成功加载的数据/);
    assert.equal($("totalCost").textContent, "¥14.14", "previous figures remain");
  });
});

test("app: offline browser gets an offline hint, and coming back online reloads", async () => {
  await withApp({ online: false, dashboard: () => Promise.reject(new TypeError("Failed to fetch")) }, async ({ $, win, dashCalls }) => {
    assert.match($("errorBanner").textContent, /离线状态/);
    const before = dashCalls().length;
    win.dispatch("online");
    await flush();
    assert.equal(dashCalls().length, before + 1);
  });
});

test("app: unreachable auth endpoint still shows the app with a retry banner", async () => {
  await withApp({ statusThrows: true }, async ({ $ }) => {
    assert.equal($("appView").hidden, false);
    assert.match($("errorBanner").textContent, /连不上服务/);
    assert.ok($("errorBanner").querySelector("button"));
  });
});

test("app: refresh button ignores repeat clicks while a load is in flight", async () => {
  let release;
  await withApp(
    {
      dashboard: async (q, n) => {
        if (n === 2) await new Promise((r) => (release = r));
        return makeDashboard(q);
      },
    },
    async ({ $, dashCalls }) => {
      const btn = $("refreshBtn");
      btn.click();
      await flush(2);
      assert.equal(btn.getAttribute("aria-busy"), "true");
      btn.click();
      btn.click();
      await flush(2);
      assert.equal(dashCalls().length, 2);
      release();
      await flush();
      assert.equal(btn.hasAttribute("aria-busy"), false);
    },
  );
});

test("app: 401 from the dashboard routes to the login view", async () => {
  await withApp({ dashboard: () => res(401, { ok: false }) }, async ({ $ }) => {
    assert.equal($("loginView").hidden, false);
    assert.equal($("appView").hidden, true);
  });
});

test("app: live region and labelled landmarks exist for assistive tech", async () => {
  await withApp(async ({ $, doc }) => {
    const live = $("liveStatus");
    assert.equal(live.getAttribute("role"), "status");
    assert.equal(live.getAttribute("aria-live"), "polite");
    assert.match(live.textContent, /已刷新：今天花费 ¥14\.14/);
    assert.equal($("totalCost").hasAttribute("aria-live"), false, "no duplicate chatter from the hero figure");
    assert.equal($("chartTip").getAttribute("aria-live"), "polite");
    assert.equal($("trendChart").getAttribute("tabindex"), "0");
    assert.equal($("trendChart").getAttribute("aria-describedby"), "chartHelp");
    for (const id of ["providerSeg", "rangeSeg", "currencySeg", "chartMetricSeg", "stripMetricSeg"]) {
      assert.equal($(id).getAttribute("role"), "radiogroup");
      assert.ok($(id).getAttribute("aria-label"), `${id} labelled`);
      assert.equal($(id).querySelectorAll("button").filter((b) => b.getAttribute("aria-checked") === "true").length, 1);
    }
    assert.ok(doc.querySelector(".skip-link"));
  });
});

test("app: hostile strings in every payload field stay inert text (XSS)", async () => {
  const evil = (q) =>
    makeDashboard(q, {
      byProvider: [{ provider: XSS, cost_usd: 1, total_tokens: 10, cost_share_pct: 100, token_share_pct: 100, clients: [XSS], accounts_count: 1, models_count: 1, devices_count: 1 }],
      byClient: [row(XSS, { providers: [XSS] })],
      byAccount: [row(XSS, { label: XSS, providers: [XSS], quota: { env_name: XSS, five_hour_pct: 10 } })],
      byModel: [row(XSS, { provider: XSS, label: XSS, pricing_match: XSS })],
      byDevice: [row(XSS, { label: XSS })],
      byProject: [row(XSS, { label: { toString: () => XSS } })],
      hourlyByProvider: hourly({ 9: { [XSS]: 1 } }),
      filterOptions: { clients: [XSS], devices: [], registeredDevices: [] },
      allQuotas: [{ quota_key: XSS, provider: XSS, group_key: XSS, group_label: XSS, account_label: XSS, node_name: XSS, plan_type: XSS, state: "error", error_message: XSS, buckets: [{ label: XSS, pct: 50, resets_at: 0 }], cooldown_reason: XSS, credits: { available_count: XSS } }],
      summary: { ...makeDashboard(q).summary, last_ts: XSS },
    });
  await withApp({ dashboard: evil }, async ({ $, doc }) => {
    for (const id of ["provider", "account", "model", "device", "project"]) $(`tab-${id}`).click();
    $("trendChart").focus();
    assert.ok($("chartTip").textContent.includes(XSS));
    assert.ok($("fleetList").textContent.includes(XSS));
    assert.ok($("drillPanel").textContent.includes(XSS));
    assert.ok($("clientSelect").textContent.includes(XSS));
    assertNoInjected(doc);
  });
  await withApp({ dashboard: () => res(500, { ok: false, error: XSS }) }, async ({ $, doc }) => {
    assert.ok($("errorBanner").textContent.includes(XSS));
    assertNoInjected(doc);
  });
});

test("app: UI source never uses HTML-parsing sinks or remote resources", () => {
  for (const f of ["app.js", "chart.js", "format.js"]) {
    const src = fs.readFileSync(path.join(UI, f), "utf8");
    assert.doesNotMatch(src, /\.innerHTML\s*=|outerHTML\s*=|insertAdjacentHTML|document\.write|\beval\(|new Function\(/, f);
  }
  const html = fs.readFileSync(path.join(UI, "index.html"), "utf8");
  assert.doesNotMatch(html, /<(script|link)[^>]+(src|href)="https?:/i, "no CDN assets");
});
