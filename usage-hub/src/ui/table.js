// Sortable, filterable, expandable drilldown table. All text via textContent (h()).
import { t } from "./i18n.js";
import { h } from "./format.js";

/** Normalize a value for comparison: numbers stay numbers, everything else becomes lower-case text. */
function sortable(v) {
  if (typeof v === "number") return Number.isFinite(v) ? v : -Infinity;
  if (v == null) return "";
  return String(v).toLocaleLowerCase();
}

/**
 * Stable sort by a column's `sort(row)` accessor. Ties keep the server order (original index),
 * so repeated toggles never shuffle equal rows. dir: "asc" | "desc".
 */
export function sortRows(rows, accessor, dir = "desc") {
  const list = (Array.isArray(rows) ? rows : []).map((r, i) => ({ r, i, v: sortable(accessor(r)) }));
  const sign = dir === "asc" ? 1 : -1;
  list.sort((a, b) => {
    const an = typeof a.v === "number";
    const bn = typeof b.v === "number";
    let c = 0;
    if (an && bn) c = a.v - b.v;
    else if (an !== bn) c = an ? -1 : 1; // numbers before text regardless of direction
    else c = a.v < b.v ? -1 : a.v > b.v ? 1 : 0;
    return c !== 0 ? c * sign : a.i - b.i;
  });
  return list.map((x) => x.r);
}

/** Case-insensitive multi-term AND match: "opus mac" matches rows whose text has both terms. */
export function filterRows(rows, query, textOf) {
  const terms = String(query ?? "")
    .toLocaleLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  const list = Array.isArray(rows) ? rows : [];
  if (!terms.length) return list;
  return list.filter((r) => {
    const hay = String(textOf(r) ?? "").toLocaleLowerCase();
    return terms.every((t) => hay.includes(t));
  });
}

/** Next sort state after activating a column header: new column → its default dir, same column → flip. */
export function nextSort(current, key, defaultDir = "desc") {
  if (!current || current.key !== key) return { key, dir: defaultDir };
  return { key, dir: current.dir === "asc" ? "desc" : "asc" };
}

/**
 * Build a drilldown table.
 * columns: [{ id, label, align:'r', cls, cell(row), sort?(row), defaultDir? }]
 * opts: { tableId, caption, sort:{key,dir}|null, onSort(tableId, colId),
 *         rowKey(row), isExpanded(key), onToggle(row, tr, expand), expandLabel(row) }
 */
export function dataTable(columns, rows, opts = {}) {
  const { tableId = "t", caption, sort, onSort, rowKey, isExpanded, onToggle, expandLabel } = opts;
  const expandable = typeof onToggle === "function" && typeof rowKey === "function";
  const active = sort && columns.find((c) => c.id === sort.key && typeof c.sort === "function");
  const ordered = active ? sortRows(rows, active.sort, sort.dir) : rows;

  const head = columns.map((c, ci) => {
    const isSortable = typeof c.sort === "function";
    const state = active && active.id === c.id ? (sort.dir === "asc" ? "ascending" : "descending") : "none";
    const content = isSortable
      ? h(
          "button",
          {
            type: "button",
            class: "th-sort",
            "data-sort": c.id,
            "data-table": tableId,
            "aria-label": t("table.sortAria", {
              col: c.label,
              state: state === "ascending" ? t("table.sortAsc") : state === "descending" ? t("table.sortDesc") : "",
              action: state === "descending" ? t("table.toAsc") : state === "ascending" ? t("table.toDesc") : t("table.toSort"),
            }),
            onclick: () => onSort?.(tableId, c.id, c.defaultDir || "desc"),
          },
          h("span", {}, c.label),
          h("span", { class: "sort-ind", "aria-hidden": "true" }, state === "ascending" ? "▲" : state === "descending" ? "▼" : "↕"),
        )
      : c.label;
    return h(
      "th",
      {
        scope: "col",
        class: [c.align === "r" ? "r" : "", isSortable ? "sortable" : "", state !== "none" ? "sorted" : ""].filter(Boolean).join(" ") || null,
        "aria-sort": isSortable ? state : null,
        "data-col": ci === 0 && expandable ? "first" : null,
      },
      content,
    );
  });

  const body = h("tbody", {});
  for (const r of ordered) {
    const key = expandable ? String(rowKey(r)) : "";
    const open = expandable && Boolean(isExpanded?.(key));
    const detailId = expandable ? `detail-${tableId}-${hashKey(key)}` : null;
    const tr = h("tr", { tabindex: "-1", class: "data-row", "data-key": expandable ? key : null, "aria-expanded": expandable ? String(open) : null });
    columns.forEach((c, ci) => {
      const content = c.cell(r);
      let inner = content;
      if (ci === 0 && expandable) {
        const btn = h(
          "button",
          {
            type: "button",
            class: "row-toggle",
            "aria-expanded": String(open),
            "aria-controls": detailId,
            "aria-label": t(open ? "table.collapse" : "table.expand", { name: expandLabel ? expandLabel(r) : "" }),
            onclick: (e) => {
              e.stopPropagation?.();
              toggleRow(tr);
            },
          },
          h("span", { "aria-hidden": "true" }, "▸"),
        );
        inner = h("div", { class: "cell-toggle-wrap" }, btn, content);
      }
      tr.appendChild(h("td", { class: [c.align === "r" ? "r tnum" : "", c.cls || ""].join(" ").trim() || null }, inner));
    });
    tr._row = r;
    tr._detailId = detailId;
    tr._colspan = columns.length;
    body.appendChild(tr);
    if (open) body.appendChild(onToggle(r, tr, true) || h("tr", { class: "detail-row", id: detailId }));
  }

  function toggleRow(tr) {
    if (!expandable) return;
    const open = tr.getAttribute("aria-expanded") === "true";
    setExpanded(tr, !open);
  }

  function setExpanded(tr, open) {
    const btn = tr.querySelector("button.row-toggle");
    const next = tr.nextSibling;
    if (open) {
      if (!(next && next.classList?.contains("detail-row"))) {
        const detail = onToggle(tr._row, tr, true);
        if (detail) tr.parentNode.insertBefore(detail, tr.nextSibling);
      }
    } else {
      if (next && next.classList?.contains("detail-row")) next.remove();
      onToggle(tr._row, tr, false);
    }
    tr.setAttribute("aria-expanded", String(open));
    if (btn) {
      btn.setAttribute("aria-expanded", String(open));
      btn.setAttribute("aria-label", t(open ? "table.collapse" : "table.expand", { name: expandLabel ? expandLabel(tr._row) : "" }));
    }
  }

  const table = h(
    "table",
    { class: `ledger-table${expandable ? " is-expandable" : ""}`, "data-table": tableId },
    caption ? h("caption", { class: "visually-hidden" }, caption) : null,
    h("thead", {}, h("tr", {}, head)),
    body,
  );
  table._setExpanded = setExpanded;
  table._toggleRow = toggleRow;
  return table;
}

/** Short, id-safe hash of a row key (keys may contain spaces, quotes, markup…). */
export function hashKey(key) {
  let x = 2166136261;
  for (const ch of String(key)) {
    x ^= ch.codePointAt(0);
    x = Math.imul(x, 16777619) >>> 0;
  }
  return x.toString(36);
}
