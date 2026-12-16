// Round-2 front-end regression suite: sortable / searchable / expandable drilldown, sparklines,
// URL deep links + popstate, visibility-aware auto refresh, keyboard shortcuts and help dialog.
// Deterministic: fake clock for every timer, scripted fetch, dependency-free DOM shim.
import assert from "node:assert/strict";
import test from "node:test";
import { Event } from "./fixtures/mini-dom.mjs";
import { XSS, assertNoInjected, createFakeClock, flush, makeDashboard, res, row, withApp, withDom } from "./fixtures/ui-harness.mjs";

const T = await import("../src/ui/table.js");
const SP = await import("../src/ui/sparkline.js");
const U = await import("../src/ui/urlstate.js");
const AR = await import("../src/ui/autorefresh.js");
const SC = await import("../src/ui/shortcuts.js");

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

const firstTable = (app) => app.$("drillPanel").querySelector("table");
const rowNames = (table) => table.querySelectorAll("tbody tr.data-row").map((tr) => tr.querySelector(".txt-main").textContent);
const sortBtn = (app, col, tableId) =>
  app
    .$("drillPanel")
    .querySelectorAll("button.th-sort")
    .find((b) => b.dataset.sort === col && (!tableId || b.dataset.table === tableId));
const thOf = (btn) => btn.parentNode;
const typeSearch = async (app, text) => {
  const input = app.$("drillSearch");
  input.value = text;
  input.dispatchEvent(new Event("input"));
  await flush();
};

/** Three rows per dimension with distinct names and costs (beta 2 / alpha 3 / gamma 1). */
function triple(dim) {
  const base = [
    ["beta", 2, 20000],
    ["alpha", 3, 10000],
    ["gamma", 1, 30000],
  ];
  if (dim === "provider") {
    return ["openai", "claude", "gemini"].map((p, i) => ({ provider: p, cost_usd: base[i][1], total_tokens: base[i][2], cost_share_pct: 30, token_share_pct: 30, clients: [], accounts_count: 1, models_count: 1, devices_count: 1, cache_hit_rate_pct: i * 10, input_tokens: 1, output_tokens: 1 }));
  }
  return base.map(([k, c, t]) => row(`${dim}-${k}`, { cost_usd: c, total_tokens: t, provider: "claude" }));
}

const TRIPLE_OVER = {
  byProvider: triple("provider"),
  byClient: [],
  byAccount: triple("account"),
  byModel: triple("model"),
  byDevice: triple("device"),
  byProject: triple("project"),
};

const NAMES_ASC = {
  provider: ["Claude (Anthropic)", "Gemini (Google / Antigravity)", "OpenAI (GPT / Codex)"],
  account: ["account-alpha", "account-beta", "account-gamma"],
  model: ["model-alpha", "model-beta", "model-gamma"],
  device: ["device-alpha", "device-beta", "device-gamma"],
  project: ["project-alpha", "project-beta", "project-gamma"],
};

// ===========================================================================
// table.js — pure
// ===========================================================================

test("table: sortRows orders numbers desc / asc", () => {
  const rows = [{ v: 2 }, { v: 10 }, { v: 1 }];
  assert.deepEqual(T.sortRows(rows, (r) => r.v, "desc").map((r) => r.v), [10, 2, 1]);
  assert.deepEqual(T.sortRows(rows, (r) => r.v, "asc").map((r) => r.v), [1, 2, 10]);
  assert.deepEqual(rows.map((r) => r.v), [2, 10, 1], "input not mutated");
});

test("table: sortRows is stable for ties in both directions", () => {
  const rows = ["a", "b", "c", "d"].map((id, i) => ({ id, v: i % 2 }));
  assert.deepEqual(T.sortRows(rows, (r) => r.v, "desc").map((r) => r.id), ["b", "d", "a", "c"]);
  assert.deepEqual(T.sortRows(rows, (r) => r.v, "asc").map((r) => r.id), ["a", "c", "b", "d"]);
  for (let i = 0; i < 5; i++) assert.deepEqual(T.sortRows(T.sortRows(rows, (r) => r.v, "asc"), (r) => r.v, "asc").map((r) => r.id), ["a", "c", "b", "d"]);
});

test("table: sortRows compares text case-insensitively", () => {
  const rows = [{ n: "beta" }, { n: "Alpha" }, { n: "gamma" }, { n: "ALPHA2" }];
  assert.deepEqual(T.sortRows(rows, (r) => r.n, "asc").map((r) => r.n), ["Alpha", "ALPHA2", "beta", "gamma"]);
});

test("table: sortRows handles null / NaN / mixed values without throwing", () => {
  const rows = [{ v: null }, { v: NaN }, { v: 5 }, { v: "x" }, { v: undefined }];
  const asc = T.sortRows(rows, (r) => r.v, "asc");
  assert.equal(asc.length, 5);
  assert.equal(asc.findIndex((r) => r.v === 5) < asc.findIndex((r) => r.v === "x"), true, "numbers before text");
  assert.deepEqual(T.sortRows(null, (r) => r), []);
});

test("table: nextSort picks the column default, then flips", () => {
  assert.deepEqual(T.nextSort(null, "cost"), { key: "cost", dir: "desc" });
  assert.deepEqual(T.nextSort(null, "name", "asc"), { key: "name", dir: "asc" });
  assert.deepEqual(T.nextSort({ key: "cost", dir: "desc" }, "cost"), { key: "cost", dir: "asc" });
  assert.deepEqual(T.nextSort({ key: "cost", dir: "asc" }, "cost"), { key: "cost", dir: "desc" });
  assert.deepEqual(T.nextSort({ key: "cost", dir: "asc" }, "name", "asc"), { key: "name", dir: "asc" });
});

test("table: filterRows matches all terms, case-insensitively", () => {
  const rows = [{ t: "Claude Opus mac-mini" }, { t: "OpenAI codex" }, { t: "claude sonnet" }];
  const f = (q) => T.filterRows(rows, q, (r) => r.t).map((r) => r.t);
  assert.deepEqual(f("claude"), ["Claude Opus mac-mini", "claude sonnet"]);
  assert.deepEqual(f("CLAUDE   mac"), ["Claude Opus mac-mini"]);
  assert.deepEqual(f("nope"), []);
  assert.deepEqual(f("   "), rows.map((r) => r.t));
  assert.deepEqual(T.filterRows(undefined, "x", (r) => r), []);
});

test("table: hashKey is deterministic and id-safe for hostile keys", () => {
  assert.equal(T.hashKey(XSS), T.hashKey(XSS));
  assert.notEqual(T.hashKey("a"), T.hashKey("b"));
  assert.match(T.hashKey(XSS), /^[0-9a-z]+$/);
});

test("table: dataTable renders aria-sort and indicators only on sortable columns", () => {
  withDom(() => {
    const cols = [
      { id: "name", label: "名称", cell: (r) => r.n, sort: (r) => r.n },
      { id: "tags", label: "标签", cell: () => "-" },
      { id: "cost", label: "费用", align: "r", cell: (r) => String(r.c), sort: (r) => r.c },
    ];
    const t = T.dataTable(cols, [{ n: "b", c: 1 }, { n: "a", c: 2 }], { tableId: "x", sort: { key: "cost", dir: "asc" } });
    const ths = t.querySelectorAll("th");
    assert.deepEqual(ths.map((th) => th.getAttribute("aria-sort")), ["none", null, "ascending"]);
    assert.equal(ths[1].querySelector("button"), null, "non-sortable header is plain text");
    assert.equal(ths[2].querySelector(".sort-ind").textContent, "▲");
    assert.equal(ths[0].querySelector(".sort-ind").textContent, "↕");
    assert.equal(ths[2].querySelector("button").getAttribute("type"), "button", "native button: Enter / Space activate");
    assert.deepEqual(t.querySelectorAll("tbody tr").map((tr) => tr.textContent), ["b-1", "a-2"]);
  });
});

test("table: unknown sort column falls back to server order", () => {
  withDom(() => {
    const cols = [{ id: "name", label: "n", cell: (r) => r.n, sort: (r) => r.n }];
    const t = T.dataTable(cols, [{ n: "b" }, { n: "a" }], { sort: { key: "ghost", dir: "asc" } });
    assert.deepEqual(t.querySelectorAll("tbody tr").map((tr) => tr.textContent), ["b", "a"]);
  });
});

// ===========================================================================
// sparkline.js
// ===========================================================================

test("sparkline: points scale to the box (max at top inset, zero at bottom)", () => {
  const pts = SP.sparkPoints([0, 5, 10], 100, 20, 2);
  assert.deepEqual(pts, [
    [2, 18],
    [50, 10],
    [98, 2],
  ]);
});

test("sparkline: a single value is centred; garbage becomes zero", () => {
  assert.deepEqual(SP.sparkPoints([4], 100, 20, 2), [[50, 2]]);
  assert.deepEqual(SP.sparkPoints(["x", -3, NaN, null], 100, 20, 2).map((p) => p[1]), [18, 18, 18, 18]);
  assert.deepEqual(SP.sparkPoints(null), []);
});

test("sparkline: empty / all-zero input renders a labelled flat baseline", () => {
  withDom(() => {
    const svg = SP.sparkline([0, 0, 0], { label: "走势" });
    assert.match(svg.getAttribute("class"), /is-empty/);
    assert.equal(svg.getAttribute("aria-label"), "走势：暂无数据");
    assert.equal(svg.querySelectorAll("polyline").length, 0);
    assert.equal(svg.querySelectorAll("line").length, 1);
  });
});

test("sparkline: data renders area, polyline with one point per value, and last-point dot", () => {
  withDom(() => {
    const svg = SP.sparkline([1, 3, 2, 5], { width: 120, height: 30, label: "费用走势", color: "var(--p-claude)" });
    assert.equal(svg.getAttribute("role"), "img");
    assert.equal(svg.getAttribute("viewBox"), "0 0 120 30");
    assert.equal(svg.querySelector("polyline").getAttribute("points").split(" ").length, 4);
    assert.match(svg.querySelector("path").getAttribute("d"), /^M3,27 L/);
    const dot = svg.querySelector("circle");
    assert.equal(dot.getAttribute("cx"), "117");
    assert.equal(dot.getAttribute("cy"), "3");
    assert.match(svg.querySelector("polyline").style.stroke, /var\(--p-claude\)/);
    assert.equal(svg.querySelector("polyline").getAttribute("style"), null, "CSP-safe CSSOM style without inline style attribute");
  });
});

test("sparkline: hostile labels stay attribute text", () => {
  withDom((doc) => {
    doc.created.length = 0;
    const svg = SP.sparkline([1, 2], { label: XSS });
    assert.equal(svg.getAttribute("aria-label"), XSS);
    assertNoInjected(doc);
  });
});

// ===========================================================================
// urlstate.js
// ===========================================================================

test("url: empty search means today and nothing else", () => {
  assert.deepEqual(U.parseUrlState(""), { range: "today" });
  assert.deepEqual(U.parseUrlState("?"), { range: "today" });
  assert.deepEqual(U.parseUrlState(undefined), { range: "today" });
});

test("url: a full valid deep link parses every field", () => {
  assert.deepEqual(U.parseUrlState("?range=7d&provider=openai&client=codex&tab=model&currency=USD&q=opus%205"), {
    range: "7d",
    provider: "openai",
    client: "codex",
    tab: "model",
    currency: "USD",
    q: "opus 5",
  });
});

test("url: invalid values fall back safely", () => {
  const u = U.parseUrlState(`?range=1y&provider=${encodeURIComponent(XSS)}&client=${encodeURIComponent("<b>")}&tab=admin&currency=EUR`);
  assert.equal(u.range, "today");
  assert.equal(u.provider, "");
  assert.equal(u.client, "");
  assert.equal(u.tab, undefined);
  assert.equal(u.currency, undefined);
});

test("url: values are case-normalised (RANGE values, currency)", () => {
  const u = U.parseUrlState("?range=7D&provider=Claude&currency=usd&tab=Project");
  assert.equal(u.range, "7d");
  assert.equal(u.provider, "claude");
  assert.equal(u.currency, "USD");
  assert.equal(u.tab, "project");
});

test("url: q is trimmed, de-controlled and clamped", () => {
  assert.equal(U.parseUrlState("?q=%20%20a%0Ab%09%20").q, "a b");
  assert.equal(U.parseUrlState(`?q=${"z".repeat(300)}`).q.length, U.Q_MAX);
  assert.equal(U.cleanQuery(null), "");
});

test("url: serialize omits defaults so the bare state is ''", () => {
  assert.equal(U.serializeUrlState({ range: "today", provider: "", client: "", tab: "provider", currency: "CNY", q: "" }), "");
  assert.equal(U.serializeUrlState({}), "");
});

test("url: serialize -> parse round-trips", () => {
  const st = { range: "90d", provider: "gemini", client: "gemini-cli", tab: "device", currency: "USD", q: "mac mini" };
  const qs = U.serializeUrlState(st);
  assert.equal(qs, "?range=90d&provider=gemini&client=gemini-cli&tab=device&currency=USD&q=mac+mini");
  assert.deepEqual(U.parseUrlState(qs), st);
});

test("url: serialize drops values outside the allow-list", () => {
  assert.equal(U.serializeUrlState({ range: "x", provider: "evil", client: "A B", tab: "zzz", currency: "JPY", q: "\u0000" }), "");
});

test("url: malformed percent-encoding never throws", () => {
  assert.doesNotThrow(() => U.parseUrlState("?q=%E0%A4%A&range=%%%"));
  assert.equal(U.parseUrlState("?range=%%%").range, "today");
});

// ===========================================================================
// autorefresh.js — fake clock
// ===========================================================================

function mkRefresher(extra = {}) {
  const clock = createFakeClock(0);
  let hidden = false;
  let runs = 0;
  const states = [];
  const r = AR.createAutoRefresher({
    timers: clock,
    isHidden: () => hidden,
    run: extra.run || (() => runs++),
    onState: (s) => states.push(s),
  });
  return { r, clock, states, setHidden: (v) => (hidden = v), runs: () => runs };
}

test("autorefresh: options are off / 30s / 60s / 5min and default is off", () => {
  assert.deepEqual(AR.AUTO_REFRESH_OPTIONS.map((o) => o.value), [0, 30, 60, 300]);
  const { r, clock } = mkRefresher();
  assert.equal(r.state.intervalSec, 0);
  assert.equal(clock.pending, 0);
});

test("autorefresh: runs once per interval and re-arms", async () => {
  const k = mkRefresher();
  k.r.setInterval(30);
  assert.equal(k.clock.nextDelay(), 30000);
  await k.clock.advance(29999);
  assert.equal(k.runs(), 0);
  await k.clock.advance(1);
  assert.equal(k.runs(), 1);
  await k.clock.advance(90000);
  assert.equal(k.runs(), 4);
  assert.equal(k.clock.pending, 1, "exactly one timer armed");
});

test("autorefresh: a slow run never overlaps the next", async () => {
  let release;
  let active = 0;
  let maxActive = 0;
  const k = mkRefresher({
    run: () => {
      active++;
      maxActive = Math.max(maxActive, active);
      return new Promise((r) => (release = () => (active--, r())));
    },
  });
  k.r.setInterval(30);
  await k.clock.advance(30000);
  assert.equal(k.r.state.inFlight, true);
  assert.equal(k.clock.pending, 0, "nothing scheduled while a run is in flight");
  k.r.onVisibility(); // a visibility flip mid-run arms a timer…
  await k.clock.advance(120000);
  assert.equal(maxActive, 1, "…but the tick skips instead of overlapping");
  assert.ok(k.r.state.skipped >= 1);
  release();
  await flush();
  assert.equal(k.r.state.inFlight, false);
  assert.equal(k.r.state.runs, 1);
});

test("autorefresh: hidden page pauses; returning after the interval refreshes immediately", async () => {
  const k = mkRefresher();
  k.r.setInterval(60);
  k.setHidden(true);
  k.r.onVisibility();
  assert.equal(k.clock.pending, 0);
  assert.equal(k.states.at(-1).paused, true);
  await k.clock.advance(10 * 60000);
  assert.equal(k.runs(), 0, "no refresh while hidden");
  k.setHidden(false);
  k.r.onVisibility();
  assert.equal(k.clock.nextDelay(), 0);
  await k.clock.advance(0);
  assert.equal(k.runs(), 1);
  assert.equal(k.clock.nextDelay(), 60000);
});

test("autorefresh: returning before the interval waits only the remainder", async () => {
  const k = mkRefresher();
  k.r.setInterval(60);
  await k.clock.advance(20000);
  k.setHidden(true);
  k.r.onVisibility();
  await k.clock.advance(10000);
  k.setHidden(false);
  k.r.onVisibility();
  assert.equal(k.clock.nextDelay(), 30000);
});

test("autorefresh: markRan (manual refresh) restarts the countdown", async () => {
  const k = mkRefresher();
  k.r.setInterval(60);
  await k.clock.advance(50000);
  k.r.markRan();
  assert.equal(k.clock.nextDelay(), 60000);
  await k.clock.advance(59000);
  assert.equal(k.runs(), 0);
});

test("autorefresh: a throwing run keeps the loop alive", async () => {
  let n = 0;
  const k = mkRefresher({
    run: async () => {
      n++;
      throw new Error("boom");
    },
  });
  k.r.setInterval(30);
  await k.clock.advance(60000);
  assert.equal(n, 2);
});

test("autorefresh: off / stop / invalid interval clear the timer", () => {
  const k = mkRefresher();
  k.r.setInterval(30);
  k.r.setInterval(0);
  assert.equal(k.clock.pending, 0);
  k.r.setInterval(30);
  k.r.stop();
  assert.equal(k.clock.pending, 0);
  k.r.setInterval("abc");
  assert.equal(k.r.state.intervalSec, 0);
  k.r.setInterval(-5);
  assert.equal(k.clock.pending, 0);
});

// ===========================================================================
// shortcuts.js — pure
// ===========================================================================

function keyEv(key, init = {}) {
  return { key, target: null, ...init };
}

test("shortcuts: every documented key maps to its action", () => {
  const map = { r: "refresh", R: "refresh", q: "quotas", t: "theme", "/": "search", "?": "help", Escape: "escape", 1: "tab:1", 5: "tab:5", 6: "tab:6" };
  for (const [k, v] of Object.entries(map)) assert.equal(SC.shortcutFor(keyEv(k)), v, k);
  for (const k of ["7", "0", "x", "Enter", " "]) assert.equal(SC.shortcutFor(keyEv(k)), null, k);
});

test("shortcuts: modifier chords, IME composition and handled events are ignored", () => {
  assert.equal(SC.shortcutFor(keyEv("r", { ctrlKey: true })), null);
  assert.equal(SC.shortcutFor(keyEv("r", { metaKey: true })), null);
  assert.equal(SC.shortcutFor(keyEv("t", { altKey: true })), null);
  assert.equal(SC.shortcutFor(keyEv("r", { isComposing: true })), null);
  assert.equal(SC.shortcutFor(keyEv("r", { defaultPrevented: true })), null);
  assert.equal(SC.shortcutFor(keyEv("?", { shiftKey: true })), "help", "shift is how ? is typed");
});

test("shortcuts: typing targets swallow single keys but not Escape", () => {
  withDom((doc) => {
    const mk = (tag, attrs = {}) => {
      const el = doc.createElement(tag);
      for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
      return el;
    };
    for (const el of [mk("input"), mk("input", { type: "search" }), mk("textarea"), mk("select"), mk("div", { contenteditable: "true" }), mk("div", { contenteditable: "" })]) {
      assert.equal(SC.isTypingTarget(el), true, el.localName);
      assert.equal(SC.shortcutFor(keyEv("r", { target: el })), null);
      assert.equal(SC.shortcutFor(keyEv("1", { target: el })), null);
      assert.equal(SC.shortcutFor(keyEv("Escape", { target: el })), "escape");
    }
    for (const el of [mk("input", { type: "checkbox" }), mk("input", { type: "button" }), mk("button"), mk("div", { contenteditable: "false" })]) {
      assert.equal(SC.isTypingTarget(el), false, `${el.localName}:${el.getAttribute("type")}`);
    }
    assert.equal(SC.isTypingTarget(null), false);
  });
});

test("shortcuts: while help is open only ? and Esc act", () => {
  assert.equal(SC.shortcutFor(keyEv("r"), { helpOpen: true }), null);
  assert.equal(SC.shortcutFor(keyEv("1"), { helpOpen: true }), null);
  assert.equal(SC.shortcutFor(keyEv("?"), { helpOpen: true }), "help");
  assert.equal(SC.shortcutFor(keyEv("Escape"), { helpOpen: true }), "escape");
});

// ===========================================================================
// App: column sorting on every tab
// ===========================================================================

for (const tab of ["provider", "account", "model", "device", "project"]) {
  test(`app sort: ${tab} tab name column toggles asc / desc with aria-sort`, async () => {
    await withApp({ over: TRIPLE_OVER }, async (app) => {
      app.$(`tab-${tab}`).click();
      const tableId = tab;
      assert.equal(thOf(sortBtn(app, "name", tableId)).getAttribute("aria-sort"), "none");
      sortBtn(app, "name", tableId).click();
      assert.deepEqual(rowNames(firstTable(app)), NAMES_ASC[tab]);
      assert.equal(thOf(sortBtn(app, "name", tableId)).getAttribute("aria-sort"), "ascending");
      assert.equal(app.doc.activeElement, sortBtn(app, "name", tableId), "focus stays on the header after re-render");
      sortBtn(app, "name", tableId).click();
      assert.deepEqual(rowNames(firstTable(app)), [...NAMES_ASC[tab]].reverse());
      assert.equal(thOf(sortBtn(app, "name", tableId)).getAttribute("aria-sort"), "descending");
      assert.equal(thOf(sortBtn(app, "cost", tableId)).getAttribute("aria-sort"), "none", "only one column is sorted");
    });
  });
}

test("app sort: numeric column starts descending, flips to ascending", async () => {
  await withApp({ over: TRIPLE_OVER }, async (app) => {
    app.$("tab-account").click();
    sortBtn(app, "cost").click();
    assert.deepEqual(rowNames(firstTable(app)), ["account-alpha", "account-beta", "account-gamma"]);
    sortBtn(app, "cost").click();
    assert.deepEqual(rowNames(firstTable(app)), ["account-gamma", "account-beta", "account-alpha"]);
    sortBtn(app, "tokens").click();
    assert.deepEqual(rowNames(firstTable(app)), ["account-gamma", "account-beta", "account-alpha"]);
    assert.equal(thOf(sortBtn(app, "tokens")).getAttribute("aria-sort"), "descending");
  });
});

test("app sort: equal values keep server order on every toggle (stability)", async () => {
  await withApp(async (app) => {
    app.$("tab-account").click(); // fixture: both accounts cost $1.50
    const before = rowNames(firstTable(app));
    for (let i = 0; i < 4; i++) {
      sortBtn(app, "cost").click();
      assert.deepEqual(rowNames(firstTable(app)), before);
    }
  });
});

test("app sort: state persists per table across tab switches and reloads", async () => {
  await withApp({ over: TRIPLE_OVER }, async (app) => {
    app.$("tab-model").click();
    sortBtn(app, "name").click();
    app.$("tab-account").click();
    assert.equal(thOf(sortBtn(app, "name")).getAttribute("aria-sort"), "none", "account table unaffected");
    app.$("tab-model").click();
    assert.equal(thOf(sortBtn(app, "name")).getAttribute("aria-sort"), "ascending");
    const saved = JSON.parse(globalThis.localStorage.getItem("cuh.prefs.v2"));
    assert.deepEqual(saved.sort.model, { key: "name", dir: "asc" });
  });
  await withApp({ over: TRIPLE_OVER, prefs: { tab: "model", sort: { model: { key: "name", dir: "desc" } } } }, async (app) => {
    assert.deepEqual(rowNames(firstTable(app)), [...NAMES_ASC.model].reverse());
  });
});

test("app sort: corrupt saved sort prefs are discarded", async () => {
  await withApp({ over: TRIPLE_OVER, prefs: { tab: "model", sort: { model: { key: "<x>", dir: "sideways" }, "bad key!": 1 } } }, async (app) => {
    assert.deepEqual(rowNames(firstTable(app)), ["model-beta", "model-alpha", "model-gamma"], "server order");
  });
});

test("app sort: header labels describe the state and announce changes", async () => {
  await withApp({ over: TRIPLE_OVER }, async (app) => {
    app.$("tab-project").click();
    assert.match(sortBtn(app, "cost").getAttribute("aria-label"), /费用，点击排序/);
    sortBtn(app, "cost").click();
    assert.match(sortBtn(app, "cost").getAttribute("aria-label"), /当前降序，点击改为升序/);
    assert.match(app.$("liveStatus").textContent, /已按费用降序排列/);
  });
});

// ===========================================================================
// App: live search
// ===========================================================================

test("app search: filters rows live with a hit count, clear button and URL q", async () => {
  await withApp({ over: TRIPLE_OVER }, async (app) => {
    app.$("tab-account").click();
    assert.equal(app.$("drillCount").textContent, "共 3 条");
    assert.equal(app.$("drillSearchClear").hidden, true);
    await typeSearch(app, "ALPHA");
    assert.deepEqual(rowNames(firstTable(app)), ["account-alpha"]);
    assert.equal(app.$("drillCount").textContent, "命中 1 / 3 条");
    assert.equal(app.$("drillCount").getAttribute("aria-live"), "polite");
    assert.equal(app.$("drillSearchClear").hidden, false);
    assert.match(globalThis.history.lastUrl, /q=ALPHA/);
    app.$("drillSearchClear").click();
    assert.equal(app.$("drillSearch").value, "");
    assert.equal(rowNames(firstTable(app)).length, 3);
    assert.equal(app.doc.activeElement, app.$("drillSearch"));
    assert.doesNotMatch(globalThis.history.lastUrl, /q=/);
  });
});

test("app search: multi-term query and search over secondary text (env name, provider)", async () => {
  await withApp(async (app) => {
    app.$("tab-account").click();
    await typeSearch(app, "env_a owner");
    assert.equal(firstTable(app).querySelectorAll("tbody tr.data-row").length, 1);
    await typeSearch(app, "claude");
    assert.equal(firstTable(app).querySelectorAll("tbody tr.data-row").length, 2, "matches provider labels");
  });
});

test("app search: zero matches show a clear hint whose button resets the search", async () => {
  await withApp(async (app) => {
    app.$("tab-model").click();
    await typeSearch(app, "zzz-nothing");
    assert.equal(app.$("drillPanel").querySelector("table"), null);
    assert.match(app.$("drillPanel").textContent, /没有匹配“zzz-nothing”的条目/);
    assert.equal(app.$("drillCount").textContent, "命中 0 / 2 条");
    app.$("drillPanel").querySelector("button[data-clear-search]").click();
    assert.equal(app.$("drillSearch").value, "");
    assert.ok(app.$("drillPanel").querySelector("table"));
  });
});

test("app search: provider tab hides the client sub-table heading when it has no hits", async () => {
  await withApp(async (app) => {
    app.$("tab-provider").click();
    await typeSearch(app, "anthropic");
    assert.equal(app.$("drillPanel").querySelectorAll("table").length, 1);
    assert.equal(app.$("drillPanel").querySelectorAll("h3").length, 0);
    await typeSearch(app, "codex");
    assert.equal(app.$("drillPanel").querySelectorAll("table").length, 2, "codex matches a provider and a client");
  });
});

test("app search: the query is kept across tabs", async () => {
  await withApp({ over: TRIPLE_OVER }, async (app) => {
    await typeSearch(app, "gamma");
    app.$("tab-project").click();
    assert.deepEqual(rowNames(firstTable(app)), ["project-gamma"]);
    app.$("tab-device").click();
    assert.deepEqual(rowNames(firstTable(app)), ["device-gamma"]);
  });
});

test("app search: Escape inside the box clears it; Escape on an empty box is a no-op", async () => {
  await withApp(async (app) => {
    const input = app.$("drillSearch");
    input.focus();
    await typeSearch(app, "owner");
    const ev = app.press("Escape", {}, input);
    assert.equal(ev.defaultPrevented, true);
    assert.equal(input.value, "");
    assert.equal(app.press("Escape", {}, input).defaultPrevented, false);
  });
});

test("app search: hostile queries stay inert text everywhere (XSS)", async () => {
  await withApp(async (app) => {
    app.doc.created.length = 0;
    await typeSearch(app, XSS);
    assert.ok(app.$("drillPanel").textContent.includes(XSS.trim().replace(/\s+/g, " ")));
    assert.ok(!globalThis.history.lastUrl.includes("<"), "URL is percent-encoded");
    assertNoInjected(app.doc);
  });
});

test("app search: rows with hostile names are found and rendered as text", async () => {
  await withApp({ over: { byProject: [row(XSS), row("safe")] } }, async (app) => {
    app.$("tab-project").click();
    await typeSearch(app, "onerror");
    assert.equal(rowNames(firstTable(app))[0], XSS);
    assertNoInjected(app.doc);
  });
});

test("app search: input is length-limited and the count tracks a re-sort", async () => {
  await withApp({ over: TRIPLE_OVER }, async (app) => {
    assert.equal(app.$("drillSearch").getAttribute("maxlength"), "80");
    app.$("tab-account").click();
    await typeSearch(app, "account");
    sortBtn(app, "name").click();
    assert.equal(app.$("drillCount").textContent, "命中 3 / 3 条");
    assert.deepEqual(rowNames(firstTable(app)), NAMES_ASC.account);
  });
});

// ===========================================================================
// App: expandable rows + sparkline
// ===========================================================================

test("app expand: toggle inserts an inline detail row wired with aria-controls", async () => {
  await withApp({ prefs: { currency: "USD" } }, async (app) => {
    app.$("tab-account").click();
    const tr = firstTable(app).querySelector("tbody tr.data-row");
    const btn = tr.querySelector("button.row-toggle");
    assert.equal(btn.getAttribute("aria-expanded"), "false");
    btn.click();
    await flush();
    const detail = tr.nextSibling;
    assert.ok(detail.classList.contains("detail-row"));
    assert.equal(detail.id, btn.getAttribute("aria-controls"));
    assert.equal(btn.getAttribute("aria-expanded"), "true");
    assert.equal(tr.getAttribute("aria-expanded"), "true");
    assert.match(btn.getAttribute("aria-label"), /收起owner@example\.com明细/);
    assert.equal(detail.querySelector("td").getAttribute("colspan"), "8");
    btn.click();
    assert.equal(tr.nextSibling?.classList?.contains("detail-row") ?? false, false);
    assert.equal(btn.getAttribute("aria-expanded"), "false");
  });
});

test("app expand: detail shows 5-part token bar, cache hit, unit price per 1M and avg per request", async () => {
  await withApp({ prefs: { currency: "USD" } }, async (app) => {
    app.$("tab-account").click();
    firstTable(app).querySelector("button.row-toggle").click();
    await flush();
    const d = app.$("drillPanel").querySelector(".detail");
    assert.equal(d.querySelectorAll(".detail-legend li").length, 5);
    assert.deepEqual(d.querySelectorAll(".detail-legend li").map((li) => li.children[1].textContent), ["输入", "输出", "缓存读取", "缓存写入", "推理"]);
    assert.match(d.querySelector(".detail-mix").getAttribute("aria-label"), /输入 17\.9%，输出 8\.9%，缓存读取 71\.4%，缓存写入 1\.8%，推理 0\.0%/);
    const facts = d.querySelector(".detail-facts").textContent;
    assert.match(facts, /缓存命中率78\.4%/);
    assert.match(facts, /有效单价\$267\.86 \/ 百万 Token/);
    assert.match(facts, /平均每次请求\$0\.500/);
    assert.match(facts, /Token 总量5,600（5,600）/);
  });
});

test("app expand: sparkline fetch uses the row key, current filters and hourly bucket for today", async () => {
  await withApp(async (app) => {
    app.$("tab-account").click();
    firstTable(app).querySelector("button.row-toggle").click();
    await flush();
    const call = app.tsCalls().at(-1);
    assert.equal(call.q.get("account"), "owner@example.com");
    assert.equal(call.q.get("bucket"), "hour");
    assert.equal(call.q.get("range"), "today");
    const svg = app.$("drillPanel").querySelector("svg.spark");
    assert.ok(svg);
    assert.equal(svg.querySelector("polyline").getAttribute("points").split(" ").length, 24);
    assert.match(svg.getAttribute("aria-label"), /24 个小时，峰值/);
    assert.match(app.$("drillPanel").querySelector(".spark-cap").textContent, /峰值 ¥10\.88 · 09:00–09:59/);
  });
});

for (const [label, value, bucket] of [
  ["7 天", "7d", "day"],
  ["90 天", "90d", "week"],
]) {
  test(`app expand: range ${value} asks for ${bucket} buckets and keeps provider/client filters`, async () => {
    await withApp(async (app) => {
      app.pick("rangeSeg", label);
      app.pick("providerSeg", "Claude");
      await flush();
      app.$("tab-model").click();
      firstTable(app).querySelector("button.row-toggle").click();
      await flush();
      const q = app.tsCalls().at(-1).q;
      assert.equal(q.get("bucket"), bucket);
      assert.equal(q.get("range"), value);
      assert.equal(q.get("provider"), "claude");
      assert.equal(q.get("model"), "claude-opus-5-5");
      // Zero-filled to the whole range: 7 days for 7d, every Monday-started week for 90d.
      assert.match(app.$("drillPanel").querySelector("svg.spark").getAttribute("aria-label"), bucket === "day" ? /7 个天/ : /1[34] 个周/);
    });
  });
}

test("app expand: provider and client rows query their own dimension", async () => {
  await withApp(async (app) => {
    app.$("tab-provider").click();
    const tables = app.$("drillPanel").querySelectorAll("table");
    tables[0].querySelectorAll("button.row-toggle")[1].click();
    await flush();
    assert.equal(app.tsCalls().at(-1).q.get("provider"), "openai");
    tables[1].querySelector("button.row-toggle").click();
    await flush();
    assert.equal(app.tsCalls().at(-1).q.get("client"), "claude-code");
  });
});

test("app expand: keyboard Enter / Space / ArrowRight / ArrowLeft on a focused row", async () => {
  await withApp(async (app) => {
    app.$("tab-account").click();
    const panel = app.$("drillPanel");
    panel.focus();
    app.press("ArrowDown", {}, panel);
    const rows = () => panel.querySelectorAll("tbody tr.data-row");
    assert.equal(app.doc.activeElement, rows()[0]);
    assert.ok(app.press("Enter", {}, rows()[0]).defaultPrevented);
    assert.equal(rows()[0].getAttribute("aria-expanded"), "true");
    app.press(" ", {}, rows()[0]);
    assert.equal(rows()[0].getAttribute("aria-expanded"), "false");
    app.press("ArrowRight", {}, rows()[0]);
    assert.equal(rows()[0].getAttribute("aria-expanded"), "true");
    app.press("ArrowRight", {}, rows()[0]);
    assert.equal(panel.querySelectorAll("tr.detail-row").length, 1, "ArrowRight on an open row does not duplicate");
    app.press("ArrowDown", {}, rows()[0]);
    assert.equal(app.doc.activeElement, rows()[1], "arrow navigation skips the detail row");
    app.press("ArrowUp", {}, rows()[1]);
    app.press("ArrowLeft", {}, rows()[0]);
    assert.equal(rows()[0].getAttribute("aria-expanded"), "false");
  });
});

test("app expand: open rows survive sorting and searching", async () => {
  await withApp({ over: TRIPLE_OVER }, async (app) => {
    app.$("tab-project").click();
    const target = firstTable(app)
      .querySelectorAll("tbody tr.data-row")
      .find((tr) => tr.textContent.includes("project-gamma"));
    target.querySelector("button.row-toggle").click();
    await flush();
    sortBtn(app, "name").click();
    await flush();
    let open = firstTable(app).querySelectorAll("tbody tr.data-row").filter((tr) => tr.getAttribute("aria-expanded") === "true");
    assert.equal(open.length, 1);
    assert.match(open[0].textContent, /project-gamma/);
    assert.ok(open[0].nextSibling.classList.contains("detail-row"));
    await typeSearch(app, "gamma");
    open = firstTable(app).querySelectorAll("tbody tr.data-row").filter((tr) => tr.getAttribute("aria-expanded") === "true");
    assert.equal(open.length, 1);
  });
});

test("app expand: sparkline results are cached until the next data load", async () => {
  await withApp(async (app) => {
    app.$("tab-account").click();
    const toggle = () => firstTable(app).querySelector("button.row-toggle").click();
    toggle();
    await flush();
    toggle();
    toggle();
    await flush();
    const rowCalls = () => app.tsCalls().filter((c) => c.q.has("account"));
    assert.equal(rowCalls().length, 1, "re-opening reuses the cached series");
    app.$("refreshBtn").click();
    await flush();
    assert.equal(rowCalls().length, 2, "a reload re-renders the open row with fresh data");
  });
});

test("app expand: sparkline failure degrades to a short notice", async () => {
  await withApp({ timeseries: () => res(500, { ok: false, error: "x" }) }, async (app) => {
    app.$("tab-model").click();
    firstTable(app).querySelector("button.row-toggle").click();
    await flush();
    assert.match(app.$("drillPanel").querySelector("[data-spark]").textContent, /走势暂不可用/);
  });
});

test("app expand: empty series and zero-token rows render placeholders, not NaN", async () => {
  await withApp({ over: { byProject: [row("idle", { total_tokens: 0, input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0, requests: 0, cost_usd: 0 })] }, timeseries: () => ({ ok: true, rows: [] }) }, async (app) => {
    app.$("tab-project").click();
    firstTable(app).querySelector("button.row-toggle").click();
    await flush();
    const d = app.$("drillPanel").querySelector(".detail");
    assert.doesNotMatch(d.textContent, /NaN|Infinity|undefined/);
    assert.match(d.querySelector(".detail-facts").textContent, /有效单价—/);
    assert.equal(d.querySelector(".detail-mix").getAttribute("aria-label"), "无 Token");
    assert.match(d.querySelector("svg.spark").getAttribute("aria-label"), /暂无数据/);
    assert.match(d.textContent, /这段时间没有费用记录/);
  });
});

test("app expand: every tab's tables are expandable", async () => {
  await withApp(async (app) => {
    for (const tab of ["provider", "account", "model", "device", "project"]) {
      app.$(`tab-${tab}`).click();
      const tables = app.$("drillPanel").querySelectorAll("table");
      assert.ok(tables.length >= 1);
      for (const t of tables) {
        assert.ok(t.classList.contains("is-expandable"), tab);
        assert.equal(t.querySelectorAll("tbody tr.data-row").length, t.querySelectorAll("button.row-toggle").length);
      }
    }
  });
});

test("app expand: hostile row keys produce safe ids and inert detail text", async () => {
  await withApp({ over: { byAccount: [row(XSS, { label: XSS })] } }, async (app) => {
    app.$("tab-account").click();
    firstTable(app).querySelector("button.row-toggle").click();
    await flush();
    const detail = app.$("drillPanel").querySelector("tr.detail-row");
    assert.match(detail.id, /^detail-account-[0-9a-z]+$/);
    assert.equal(app.tsCalls().at(-1).q.get("account"), XSS);
    assertNoInjected(app.doc);
  });
});

// ===========================================================================
// App: URL deep links + popstate
// ===========================================================================

test("app url: a full deep link drives the first fetch, tab, search, currency", async () => {
  await withApp({ search: "?range=7d&provider=openai&client=codex&tab=model&currency=USD&q=opus" }, async (app) => {
    const q = app.dashCalls()[0].q;
    assert.equal(q.get("range"), "7d");
    assert.equal(q.get("provider"), "openai");
    assert.equal(q.get("client"), "codex");
    assert.equal(app.$("tab-model").getAttribute("aria-selected"), "true");
    assert.equal(app.$("drillSearch").value, "opus");
    assert.deepEqual(rowNames(firstTable(app)), ["claude-opus-5-5"]);
    assert.equal(app.$("totalCost").querySelector(".cur").textContent, "$");
    assert.equal(app.$("clientSelect").value, "codex");
  });
});

test("app url: bare / lands on today even when another range was saved", async () => {
  await withApp({ prefs: { range: "90d", provider: "claude" } }, async (app) => {
    const q = app.dashCalls()[0].q;
    assert.equal(q.get("range"), "today");
    assert.equal(q.get("provider"), "claude", "non-range prefs still apply");
    assert.equal(globalThis.history.lastUrl, "/?provider=claude");
  });
});

test("app url: hostile / unknown params fall back without breaking the page", async () => {
  await withApp({ search: `?range=forever&provider=${encodeURIComponent(XSS)}&client=%3Cb%3E&tab=__proto__&currency=BTC&q=${encodeURIComponent(XSS)}` }, async (app) => {
    const q = app.dashCalls()[0].q;
    assert.equal(q.get("range"), "today");
    assert.equal(q.get("provider"), null);
    assert.equal(q.get("client"), null);
    assert.equal(app.$("tab-provider").getAttribute("aria-selected"), "true");
    assert.equal(app.$("totalCost").querySelector(".cur").textContent, "¥");
    assertNoInjected(app.doc);
  });
});

test("app url: every state change is mirrored with replaceState (defaults omitted)", async () => {
  await withApp(async (app) => {
    assert.equal(globalThis.history.lastUrl, "/");
    app.pick("providerSeg", "Gemini");
    assert.equal(globalThis.history.lastUrl, "/?provider=gemini");
    app.pick("rangeSeg", "30 天");
    assert.equal(globalThis.history.lastUrl, "/?range=30d&provider=gemini");
    app.$("tab-device").click();
    app.pick("currencySeg", "$ 美元");
    const sel = app.$("clientSelect");
    sel.value = "antigravity";
    sel.dispatchEvent(new Event("change"));
    await typeSearch(app, "mac");
    assert.equal(globalThis.history.lastUrl, "/?range=30d&provider=gemini&client=antigravity&tab=device&currency=USD&q=mac");
    app.pick("rangeSeg", "今天");
    app.pick("providerSeg", "全部");
    assert.doesNotMatch(globalThis.history.lastUrl, /range=|provider=/);
  });
});

test("app url: popstate applies the new URL, re-syncs controls and refetches", async () => {
  await withApp({ search: "?provider=claude" }, async (app) => {
    const n = app.dashCalls().length;
    globalThis.location.search = "?range=month&tab=project&q=code";
    app.win.dispatch("popstate");
    await flush();
    assert.equal(app.dashCalls().length, n + 1);
    const q = app.dashCalls().at(-1).q;
    assert.equal(q.get("range"), "month");
    assert.equal(q.get("provider"), null, "absent provider on popstate means cleared");
    const checked = (id) => app.seg(id).find((b) => b.getAttribute("aria-checked") === "true").textContent.trim();
    assert.equal(checked("rangeSeg"), "本月");
    assert.equal(checked("providerSeg"), "全部");
    assert.equal(app.$("tab-project").getAttribute("aria-selected"), "true");
    assert.equal(app.$("drillSearch").value, "code");
    assert.deepEqual(rowNames(firstTable(app)), ["codecove"]);
  });
});

test("app url: popstate that only changes view state re-renders without a fetch", async () => {
  await withApp(async (app) => {
    const n = app.dashCalls().length;
    globalThis.location.search = "?tab=account&currency=USD";
    app.win.dispatch("popstate");
    await flush();
    assert.equal(app.dashCalls().length, n);
    assert.equal(app.$("tab-account").getAttribute("aria-selected"), "true");
    assert.equal(app.$("totalCost").textContent, "$1.95");
  });
});

// ===========================================================================
// App: auto refresh lifecycle
// ===========================================================================

test("app auto refresh: selector has 4 options and defaults to 60 seconds", async () => {
  await withApp(async (app) => {
    const sel = app.$("autoRefreshSelect");
    assert.deepEqual(sel.options.map((o) => o.textContent), ["自动刷新：关闭", "自动刷新：30 秒", "自动刷新：60 秒", "自动刷新：5 分钟"]);
    assert.equal(sel.value, "60");
    assert.equal(sel.dataset.state, "on");
    assert.equal(app.$("autoRefreshState").textContent, "自动刷新：每 60 秒");
  });
});

test("app auto refresh: fires quietly on schedule without touching the live region", async () => {
  await withApp(async (app) => {
    const n = app.dashCalls().length;
    app.$("liveStatus").textContent = "marker";
    await app.clock.advance(59000);
    assert.equal(app.dashCalls().length, n);
    await app.clock.advance(1000);
    assert.equal(app.dashCalls().length, n + 1);
    assert.equal(app.$("liveStatus").textContent, "marker");
    await app.clock.advance(120000);
    assert.equal(app.dashCalls().length, n + 3);
  });
});

test("app auto refresh: pauses while hidden and catches up once visible", async () => {
  await withApp(async (app) => {
    const n = app.dashCalls().length;
    await app.setHidden(true);
    assert.equal(app.$("autoRefreshSelect").dataset.state, "paused");
    assert.match(app.$("autoRefreshState").textContent, /已暂停/);
    await app.clock.advance(15 * 60000);
    assert.equal(app.dashCalls().length, n, "no requests from a background tab");
    await app.setHidden(false);
    await app.clock.advance(0);
    assert.equal(app.dashCalls().length, n + 1, "one catch-up refresh");
    assert.equal(app.$("autoRefreshSelect").dataset.state, "on");
    await app.clock.advance(30000);
    assert.equal(app.dashCalls().length, n + 1, "then the normal cadence resumes");
  });
});

test("app auto refresh: switching to 30s / off reschedules and persists", async () => {
  await withApp(async (app) => {
    const sel = app.$("autoRefreshSelect");
    sel.value = "30";
    sel.dispatchEvent(new Event("change"));
    assert.equal(app.clock.nextDelay(), 30000);
    assert.equal(JSON.parse(globalThis.localStorage.getItem("cuh.prefs.v2")).autoRefresh, 30);
    sel.value = "0";
    sel.dispatchEvent(new Event("change"));
    const n = app.dashCalls().length;
    await app.clock.advance(3600000);
    assert.equal(app.dashCalls().length, n);
    assert.equal(sel.dataset.state, "off");
    assert.match(app.$("liveStatus").textContent, /自动刷新已关闭/);
  });
  await withApp({ prefs: { autoRefresh: 300 } }, async (app) => assert.equal(app.$("autoRefreshSelect").value, "300"));
  await withApp({ prefs: { autoRefresh: 7 } }, async (app) => assert.equal(app.$("autoRefreshSelect").value, "60", "invalid saved value falls back"));
});

test("app auto refresh: a slow request never stacks a second one", async () => {
  let release;
  await withApp(
    {
      dashboard: async (q, n) => {
        if (n === 2) await new Promise((r) => (release = r));
        return makeDashboard(q);
      },
    },
    async (app) => {
      await app.clock.advance(60000);
      assert.equal(app.dashCalls().length, 2);
      await app.clock.advance(10 * 60000);
      app.press("r");
      await flush();
      assert.equal(app.dashCalls().length, 2, "neither timer nor shortcut overlaps the in-flight load");
      release();
      await flush();
      await app.clock.advance(60000);
      assert.equal(app.dashCalls().length, 3);
    },
  );
});

test("app auto refresh: a manual refresh restarts the countdown", async () => {
  await withApp(async (app) => {
    await app.clock.advance(50000);
    app.$("refreshBtn").click();
    await flush();
    const n = app.dashCalls().length;
    await app.clock.advance(50000);
    assert.equal(app.dashCalls().length, n, "not due yet: countdown restarted at the manual refresh");
    await app.clock.advance(10000);
    assert.equal(app.dashCalls().length, n + 1);
  });
});

test("app auto refresh: never fires on the login screen", async () => {
  await withApp({ status: { authenticated: false } }, async (app) => {
    await app.clock.advance(10 * 60000);
    assert.equal(app.dashCalls().length, 0);
  });
});

// ===========================================================================
// App: keyboard shortcuts + help dialog
// ===========================================================================

test("app keys: r reloads the dashboard", async () => {
  await withApp(async (app) => {
    const n = app.dashCalls().length;
    assert.ok(app.press("r").defaultPrevented);
    await flush();
    assert.equal(app.dashCalls().length, n + 1);
  });
});

test("app keys: q refreshes quotas (once, even when mashed)", async () => {
  await withApp(async (app) => {
    app.press("q");
    app.press("q");
    await flush();
    assert.equal(app.calls.filter((c) => c.path === "/api/v1/quotas/refresh").length, 1);
  });
});

test("app keys: t toggles the theme and announces it", async () => {
  await withApp({ theme: "light" }, async (app) => {
    app.press("t");
    assert.equal(app.doc.documentElement.dataset.theme, "dark");
    assert.match(app.$("liveStatus").textContent, /深色/);
    app.press("T");
    assert.equal(app.doc.documentElement.dataset.theme, "light");
  });
});

test("app keys: 1-5 switch drilldown tabs and move focus to the tab", async () => {
  await withApp(async (app) => {
    const ids = ["provider", "account", "model", "device", "project"];
    for (const [i, id] of ids.entries()) {
      app.press(String(i + 1), {}, app.doc.body);
      assert.equal(app.$(`tab-${id}`).getAttribute("aria-selected"), "true");
      assert.equal(app.doc.activeElement, app.$(`tab-${id}`));
      assert.equal(app.$(`tab-${id}`).getAttribute("aria-keyshortcuts"), String(i + 1));
    }
    assert.match(globalThis.history.lastUrl, /tab=project/);
  });
});

test("app keys: / focuses the search box", async () => {
  await withApp(async (app) => {
    assert.ok(app.press("/", {}, app.doc.body).defaultPrevented);
    assert.equal(app.doc.activeElement, app.$("drillSearch"));
  });
});

test("app keys: typing in the search box or a select never triggers shortcuts", async () => {
  await withApp({ theme: "light" }, async (app) => {
    const n = app.dashCalls().length;
    const input = app.$("drillSearch");
    input.focus();
    for (const k of ["r", "q", "t", "1", "3", "/", "?"]) assert.equal(app.press(k, {}, input).defaultPrevented, false, k);
    await flush();
    assert.equal(app.dashCalls().length, n);
    assert.equal(app.doc.documentElement.dataset.theme, "light");
    assert.equal(app.$("tab-provider").getAttribute("aria-selected"), "true");
    assert.equal(app.$("shortcutHelp").hidden, true);
    app.press("2", {}, app.$("autoRefreshSelect"));
    assert.equal(app.$("tab-account").getAttribute("aria-selected"), "false");
  });
});

test("app keys: ctrl/cmd chords are left to the browser", async () => {
  await withApp(async (app) => {
    const n = app.dashCalls().length;
    assert.equal(app.press("r", { ctrlKey: true }).defaultPrevented, false);
    assert.equal(app.press("r", { metaKey: true }).defaultPrevented, false);
    await flush();
    assert.equal(app.dashCalls().length, n);
  });
});

test("app keys: shortcuts are inert on the login screen", async () => {
  await withApp({ status: { authenticated: false } }, async (app) => {
    app.press("r");
    app.press("?");
    await flush();
    assert.equal(app.dashCalls().length, 0);
    assert.equal(app.$("shortcutHelp").hidden, true);
  });
});

test("app help: ? opens a modal dialog, focuses close, Esc closes and restores focus", async () => {
  await withApp(async (app) => {
    const btn = app.$("refreshBtn");
    btn.focus();
    app.press("?", { shiftKey: true }, btn);
    const overlay = app.$("shortcutHelp");
    assert.equal(overlay.hidden, false);
    assert.equal(app.$("shortcutDialog").getAttribute("role"), "dialog");
    assert.equal(app.$("shortcutDialog").getAttribute("aria-modal"), "true");
    assert.equal(app.$("helpBtn").getAttribute("aria-expanded"), "true");
    assert.equal(app.doc.activeElement, app.$("shortcutClose"));
    assert.ok(app.press("Escape", {}, app.$("shortcutClose")).defaultPrevented);
    assert.equal(overlay.hidden, true);
    assert.equal(app.doc.activeElement, btn, "focus returns to where it was");
    assert.equal(app.$("helpBtn").getAttribute("aria-expanded"), "false");
  });
});

test("app help: ? toggles; other shortcuts are ignored while it is open", async () => {
  await withApp(async (app) => {
    app.press("?");
    const n = app.dashCalls().length;
    app.press("r", {}, app.$("shortcutClose"));
    app.press("3", {}, app.$("shortcutClose"));
    await flush();
    assert.equal(app.dashCalls().length, n);
    assert.equal(app.$("tab-model").getAttribute("aria-selected"), "false");
    app.press("?", {}, app.$("shortcutClose"));
    assert.equal(app.$("shortcutHelp").hidden, true);
  });
});

test("app help: button, close button, backdrop click and Tab trap", async () => {
  await withApp(async (app) => {
    app.$("helpBtn").click();
    assert.equal(app.$("shortcutHelp").hidden, false);
    const tab = new Event("keydown", { key: "Tab" });
    app.$("shortcutClose").dispatchEvent(tab);
    assert.equal(tab.defaultPrevented, true, "Tab stays inside the dialog");
    assert.equal(app.doc.activeElement, app.$("shortcutClose"));
    app.$("shortcutClose").click();
    assert.equal(app.$("shortcutHelp").hidden, true);
    app.$("helpBtn").click();
    app.$("shortcutDialog").dispatchEvent(new Event("click"));
    assert.equal(app.$("shortcutHelp").hidden, false, "clicks inside the dialog do not close it");
    app.$("shortcutHelp").dispatchEvent(new Event("click"));
    assert.equal(app.$("shortcutHelp").hidden, true, "backdrop click closes");
  });
});

test("app help: the dialog lists every shortcut with <kbd> keys", async () => {
  await withApp(async (app) => {
    const items = app.$("shortcutList").querySelectorAll("div.shortcut");
    assert.equal(items.length, SC.SHORTCUTS.length);
    const keys = app.$("shortcutList").querySelectorAll("kbd").map((k) => k.textContent);
    for (const k of ["r", "q", "t", "1", "6", "/", "?", "Esc"]) assert.ok(keys.includes(k), k);
    for (const id of ["refreshBtn", "quotaRefreshBtn", "themeBtn", "drillSearch"]) assert.ok(app.$(id).getAttribute("aria-keyshortcuts"), id);
  });
});

test("app keys: Escape from the chart is handled by the chart, not the shortcut layer", async () => {
  await withApp(async (app) => {
    const svg = app.$("trendChart");
    svg.focus();
    assert.equal(app.$("chartTip").hidden, false);
    app.press("Escape", {}, svg);
    assert.equal(app.$("chartTip").hidden, true);
  });
});

// ===========================================================================
// Render budget
// ===========================================================================

test("perf: 1,000-row drilldown renders, sorts, filters and expands within budget", async (t) => {
  const many = Array.from({ length: 1000 }, (_, i) => row(`acct-${String(i).padStart(4, "0")}@example.com`, { cost_usd: (i * 7919) % 1000, total_tokens: i * 10 }));
  await withApp({ over: { byAccount: many } }, async (app) => {
    const heap0 = process.memoryUsage().heapUsed;
    const t0 = performance.now();
    app.$("tab-account").click();
    const tRender = performance.now() - t0;
    assert.equal(firstTable(app).querySelectorAll("tbody tr.data-row").length, 1000);
    const t1 = performance.now();
    sortBtn(app, "cost").click();
    sortBtn(app, "name").click();
    const tSort = (performance.now() - t1) / 2;
    const t2 = performance.now();
    await typeSearch(app, "acct-09");
    const tSearch = performance.now() - t2;
    assert.equal(firstTable(app).querySelectorAll("tbody tr.data-row").length, 100);
    const t3 = performance.now();
    firstTable(app).querySelector("button.row-toggle").click();
    await flush();
    const tExpand = performance.now() - t3;
    const heapMb = (process.memoryUsage().heapUsed - heap0) / 1048576;
    t.diagnostic(`render ${tRender.toFixed(1)}ms, sort ${tSort.toFixed(1)}ms, search ${tSearch.toFixed(1)}ms, expand ${tExpand.toFixed(1)}ms, heap Δ ${heapMb.toFixed(1)}MiB`);
    // Generous ceilings: the shim is far slower than a browser; this guards against O(n²) regressions.
    assert.ok(tRender < 4000, `render ${tRender}`);
    assert.ok(tSort < 4000, `sort ${tSort}`);
    assert.ok(tSearch < 4000, `search ${tSearch}`);
  });
});

test("app: drilldown tools carry search semantics and no inline handlers anywhere", async () => {
  await withApp(async (app) => {
    assert.equal(app.doc.querySelector(".drill-tools").getAttribute("role"), "search");
    assert.equal(app.$("drillSearch").getAttribute("aria-controls"), "drillPanel");
    assert.equal(app.$("drillCount").getAttribute("role"), "status");
    app.$("tab-account").click();
    firstTable(app).querySelector("button.row-toggle").click();
    await flush();
    assertNoInjected(app.doc);
  });
});

