import { columnLabels } from "./table-labels.js";
import { bindSummary } from "./table-summary.js";
import { bindColumns } from "./table-columns.js";
import { bindFilters, describeScope, rowSelection, type RowScope } from "./table-filters.js";
import { sameDecimal } from "@keelbay/core";
import { language, tr, labels } from "../locale.js";
import { bindRowDetails, formatCell, rowNumber } from "./table-row.js";
import * as Plot from "@observablehq/plot";
import { escapeHtml } from "../format.js";
import { jsonRecords } from "./kind.js";

export type Cell = string | number | boolean | Date | null;
export type ColumnType = "number" | "date" | "text";
export type DataTable = { columns: string[]; labels: string[]; types: ColumnType[]; rows: Cell[][]; percent: boolean[] } &
  ({ delimited: true; raw: string[][] } | { delimited?: false; raw: Cell[][] });
type ChartType = "line" | "area" | "bar" | "scatter";

const chartLabels = labels({ line: "Line", area: "Area", bar: "Bar", scatter: "Scatter" });
const MAX_TABLE_ROWS = 1000;
const MAX_VISIBLE_CELLS = 50_000;
const MAX_TABLE_CELLS = 2_000_000;
const MAX_TABLE_COLUMNS = 2_000;
const MAX_CATEGORIES = 30;
const PALETTE = ["#d87243", "#5887b7", "#3f9a72", "#c9a227", "#9b6bb3", "#d0607a", "#4fa3a5", "#8a7f72"];
const NUMBER = /^[-+]?(?:(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?|\.\d+)(?:e[-+]?\d+)?%?$/i;
const DATE = /^\d{4}-\d{2}(-\d{2})?([ T]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/;

// A sparse record with a distinct key on every row must not expand into
// an unbounded rectangular grid. Source and download remain available.
function checkSize(width: number, height: number) {
  if (width > MAX_TABLE_COLUMNS || width * height > MAX_TABLE_CELLS)
    throw Error(tr("Too many cells for a table preview. Open the original file or download it to review all fields."));
}
const numericValue = (value: string) => {
  const text = value.trim();
  if (!NUMBER.test(text) || /^[-+]?0\d/.test(text)) return null;
  const token = text.replace(/,/g, "").replace(/%$/, "");
  const n = Number(token);
  return sameDecimal(token, n) && (!Number.isInteger(n) || Number.isSafeInteger(n)) ? n : null;
};

// Keep the input for display and filtering. Only sorting, data bars and
// charts use inferred values. A non-numeric exception is never a zero.
export function typedTable(columns: string[], raw: Cell[][]): DataTable {
  const width = raw.reduce((max, row) => Math.max(max, row.length), columns.length);
  checkSize(width, raw.length);
  const names = Array.from({ length: width }, (_, i) => columns[i] ?? (language() === "zh-CN" ? `第 ${i + 1} 列` : `Column ${i + 1}`));
  const percent = names.map(() => false);
  const types: ColumnType[] = names.map((_, c) => {
    let filled = 0,
      nums = 0,
      dates = 0,
      percents = 0;
    for (const row of raw) {
      const v = row[c];
      if (v == null || v === "") continue;
      filled++;
      if (typeof v === "number" && Number.isFinite(v)) nums++;
      else if (typeof v === "string" && numericValue(v) !== null) {
        nums++;
        if (v.trim().endsWith("%")) percents++;
      } else if (v instanceof Date || (typeof v === "string" && DATE.test(v.trim()) && !Number.isNaN(Date.parse(v))))
        dates++;
    }
    if (!filled) return "text";
    if (nums / filled >= 0.9 && (!percents || nums === percents)) {
      percent[c] = percents > 0;
      return "number";
    }
    return dates / filled >= 0.9 ? "date" : "text";
  });
  const rows = raw.map((row) =>
    names.map((_, c) => {
      const v = row[c];
      if (v == null || v === "") return null;
      if (types[c] === "number")
        return typeof v === "string" ? numericValue(v) : typeof v === "number" && Number.isFinite(v) ? v : null;
      if (types[c] === "date") {
        if (v instanceof Date) return v;
        if (typeof v !== "string" || !DATE.test(v.trim())) return null;
        const date = new Date(v.trim());
        return Number.isNaN(date.getTime()) ? null : date;
      }
      return v;
    }),
  );
  return { columns: names, labels: columnLabels(names), types, rows, raw, percent };
}

/** An array of flat objects reads as a table; anything else does not. */
export function tableFromJson(value: unknown): DataTable | null {
  const list = jsonRecords(value);
  if (!list) return null;
  const keys = new Set<string>();
  for (const row of list) {
    for (const key of Object.keys(row)) keys.add(key);
    checkSize(keys.size, list.length);
  }
  const columns = [...keys];
  const raw = list.map((r) =>
    columns.map((k) => {
      const v = Object.hasOwn(r, k) ? r[k] : null;
      return v === null || v === undefined ? null : typeof v === "object" ? JSON.stringify(v) : (v as Cell);
    }),
  );
  return typedTable(columns, raw);
}

const numberFormat = new Intl.NumberFormat("en-US", { maximumFractionDigits: 4 });
const compact = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 2 });

function extent(values: number[], includeZero = false) {
  let min = includeZero ? 0 : Infinity,
    max = includeZero ? 0 : -Infinity;
  for (const v of values) {
    min = Math.min(min, v);
    max = Math.max(max, v);
  }
  return { min, max };
}

const compare = (a: Cell, b: Cell) => {
  if (a === null) return 1;
  if (b === null) return -1;
  if (a instanceof Date && b instanceof Date) return a.getTime() - b.getTime();
  if (typeof a === "number" && typeof b === "number") return a - b;
  return String(a).localeCompare(String(b), undefined, { numeric: true });
};

/** Sortable, filterable table with data bars on numeric columns. */
export function renderTable(el: HTMLElement, table: DataTable, scope: RowScope) {
  let sort: { col: number; dir: 1 | -1 } | null = null;
  const ranges = table.columns.map((_, c) => {
    if (table.types[c] !== "number") return null;
    const values = table.rows.map((r) => r[c]).filter((v): v is number => typeof v === "number");
    return values.length ? extent(values, true) : null;
  });
  el.innerHTML = `<div class="data-toolbar"><label class="data-filter"><span aria-hidden="true">⌕</span><input type="search" placeholder="${tr("Filter rows")}…" aria-label="${tr("Filter rows")}" /></label><span class="data-count"></span></div><div class="data-scroll"><table class="data-table"><thead></thead><tbody></tbody></table></div>`;
  const thead = el.querySelector("thead")!;
  const tbody = el.querySelector("tbody")!;
  const count = el.querySelector<HTMLElement>(".data-count")!;
  const glyph = { number: "#", date: "◷", text: "Aa" };

  const details = bindRowDetails(el, table);
  const search = el.querySelector<HTMLInputElement>(".data-filter input")!;
  search.value = scope.search;
  let shown = scope.columns ?? table.columns.map((_, i) => i);
  bindColumns(el, table.columns, shown, selected => {
    shown = selected;
    scope.columns = selected.length < table.columns.length ? selected : undefined;
    if (sort && !shown.includes(sort.col)) sort = null;
    draw();
  });
  if (table.delimited) bindFilters(el, table.raw, table.columns, scope, draw);
  const summary = table.delimited ? bindSummary(el, table.raw, table.columns, details, () => shown, draw) : undefined;
  function draw(): void {
    details.reset();
    const selection = rowSelection(table, scope);
    if (summary?.refresh(selection)) return;
    const rows = selection ?? table.rows.map((_, i) => i);
    if (sort) {
      const { col, dir } = sort;
      rows.sort((i, j) => {
        const a = table.rows[i]![col]!,
          b = table.rows[j]![col]!;
        if (a === null || b === null) return Number(a === null) - Number(b === null);
        return compare(a, b) * dir;
      });
    }
    thead.innerHTML = `<tr><th class="row-no">#</th>${shown
      .map(
        c =>
          `<th aria-sort="${sort?.col === c ? (sort.dir === 1 ? "ascending" : "descending") : "none"}" class="${table.types[c]}${sort?.col === c ? " sorted" : ""}"><button type="button" data-sort-col="${c}" title="${language() === "zh-CN" ? `按“${escapeHtml(table.labels[c]!)}”排序` : `Sort by ${escapeHtml(table.labels[c]!)}`}"><i>${glyph[table.types[c]!]}</i><bdi>${escapeHtml(table.labels[c]!)}</bdi><em>${sort?.col === c ? (sort.dir === 1 ? "↑" : "↓") : ""}</em></button></th>`,
      )
      .join("")}</tr>`;
    const visible = Math.min(MAX_TABLE_ROWS, Math.floor(MAX_VISIBLE_CELLS / Math.max(1, shown.length)));
    tbody.innerHTML = rows
      .slice(0, visible)
      .map(
        (i, position) =>
          `<tr>${rowNumber(i, position === 0)}${shown.map(c => {
            const v = table.rows[i]![c];
            const type = table.types[c]!;
            const range = ranges[c];
            let style = "";
            if (range && typeof v === "number" && range.max !== range.min) {
              const span = range.max - range.min;
              const zero = ((0 - range.min) / span) * 100;
              const at = ((v - range.min) / span) * 100;
              const [from, to] = v >= 0 ? [zero, at] : [at, zero];
              style = ` style="--bar-from:${from.toFixed(1)}%;--bar-to:${to.toFixed(1)}%"`;
            }
            return `<td class="${type}${v !== null && typeof v === "number" && v < 0 ? " negative" : ""}${style ? " bar" : ""}"${style}>${escapeHtml(formatCell(table.raw[i]?.[c]))}</td>`;
          }).join("")}</tr>`,
      )
      .join("");
    const countOf = (n: number) => n.toLocaleString(language());
    count.textContent = language() === "zh-CN"
      ? `${countOf(rows.length)} / ${countOf(table.rows.length)} 行 · ${shown.length} 列${rows.length > visible ? ` · 仅显示前 ${countOf(visible)} 行` : ""}`
      : `${countOf(rows.length)} of ${countOf(table.rows.length)} ${table.rows.length === 1 ? "row" : "rows"} · ${shown.length} ${shown.length === 1 ? "column" : "columns"}${rows.length > visible ? ` · showing first ${countOf(visible)}` : ""}`;
  }
  thead.addEventListener("click", (event) => {
    const button = (event.target as HTMLElement).closest<HTMLElement>("[data-sort-col]");
    if (!button) return;
    const col = Number(button.dataset.sortCol);
    sort =
      sort?.col !== col ? { col, dir: table.types[col] === "text" ? 1 : -1 } : sort.dir === -1 ? { col, dir: 1 } : null;
    draw();
    thead.querySelector<HTMLElement>(`[data-sort-col="${col}"]`)?.focus({ preventScroll: true });
  });
  search.addEventListener("input", () => {
    scope.search = search.value;
    draw();
  });
  draw();
}

/** Whether a chart can say anything: at least one numeric column. */
export const chartable = (t: DataTable) => t.types.includes("number");

/** Interactive chart with an automatic first guess: dates → line, categories → bars, numbers → scatter. */
export function renderChart(el: HTMLElement, table: DataTable, scope: RowScope) {
  const selection = rowSelection(table, scope);
  const conditions = describeScope(table.columns, scope);
  const numeric = table.columns.map((_, i) => i).filter((i) => table.types[i] === "number");
  const label = (column: number) => table.labels[column]! + (table.percent[column] ? " (%)" : "");
  const firstDate = table.types.indexOf("date");
  const firstText = table.types.indexOf("text");
  let x = firstDate >= 0 ? firstDate : firstText >= 0 ? firstText : -1;
  let ys = numeric.filter((i) => i !== x).slice(0, 3);
  if (x < 0 && numeric.length > 1) {
    x = numeric[0]!;
    ys = numeric.slice(1, 4);
  }
  const autoType = (): ChartType =>
    x < 0 ? "line" : table.types[x] === "date" ? "line" : table.types[x] === "text" ? "bar" : "scatter";
  let type: ChartType = autoType();

  el.innerHTML = `<div class="chart-controls"><div class="seg chart-type" role="group" aria-label="${tr("Chart type")}">${(
    ["line", "area", "bar", "scatter"] as const
  )
    .map((t) => `<button type="button" data-chart-type="${t}">${chartLabels[t]}</button>`)
    .join(
      "",
    )}</div><label class="chart-axis">X<select data-chart-x><option value="-1">${tr("Row number")}</option>${table.labels
    .map((name, i) => `<option value="${i}">${escapeHtml(name)}</option>`)
    .join("")}</select></label><div class="chart-series" aria-label="${tr("Series")}">${numeric
    .map((i) => `<button type="button" data-chart-y="${i}"><i></i>${escapeHtml(label(i))}</button>`)
    .join("")}</div></div><div class="chart-canvas"></div><div class="chart-stats"></div>`;
  if (selection) {
    const note = document.createElement("p");
    note.className = "chart-note chart-scope";
    note.textContent = (language() === "zh-CN"
      ? `筛选命中 ${selection.length} / ${table.rows.length} 行`
      : `Filtered to ${selection.length} of ${table.rows.length} rows`) + " · " + conditions;
    el.prepend(note);
    if (!selection.length) {
      el.replaceChildren(note);
      return;
    }
  }
  const canvas = el.querySelector<HTMLElement>(".chart-canvas")!;
  const stats = el.querySelector<HTMLElement>(".chart-stats")!;
  (el.querySelector("[data-chart-x]") as HTMLSelectElement).value = String(x);

  const draw = () => {
    for (const b of el.querySelectorAll<HTMLElement>("[data-chart-type]")) {
      b.classList.toggle("selected", b.dataset.chartType === type);
      b.setAttribute("aria-pressed", String(b.dataset.chartType === type));
    }
    for (const b of el.querySelectorAll<HTMLElement>("[data-chart-y]")) {
      const at = ys.indexOf(Number(b.dataset.chartY));
      b.classList.toggle("selected", at >= 0);
      b.setAttribute("aria-pressed", String(at >= 0));
      b.style.setProperty("--series", at >= 0 ? PALETTE[at % PALETTE.length]! : "transparent");
    }
    if (!ys.length) {
      canvas.innerHTML = `<p class="viewer-note">${tr("Pick at least one numeric column to plot.")}</p>`;
      stats.innerHTML = "";
      return;
    }
    const xName = x < 0 ? tr("Row") : label(x);
    const categorical = x >= 0 && table.types[x] === "text";
    let rows = (selection ? selection.map(i => ({ r: table.rows[i]!, i })) : table.rows.map((r, i) => ({ r, i })))
      .filter(({ r }) => x < 0 || r[x] !== null);
    if (x >= 0 && !categorical) rows.sort((a, b) => compare(a.r[x]!, b.r[x]!));
    if (type === "bar" && categorical)
      rows.sort((a, b) => {
        const left = a.r[ys[0]!] ?? null,
          right = b.r[ys[0]!] ?? null;
        if (left === null || right === null) return Number(left === null) - Number(right === null);
        return compare(right, left);
      });
    if (type === "bar" && rows.length > MAX_CATEGORIES) rows = rows.slice(0, MAX_CATEGORIES);

    // Compare percentages separately, and avoid flattening much smaller series.
    const peaks = new Map(
      ys.map((y) => [
        y,
        rows.reduce((m, { r }) => (typeof r[y] === "number" ? Math.max(m, Math.abs(r[y] as number)) : m), 1e-9),
      ]),
    );
    const magnitude = (y: number) => peaks.get(y)!;
    const groups: number[][] = [];
    for (const y of [...ys].sort((a, b) => magnitude(b) - magnitude(a))) {
      const group = groups.find(
        (g) => table.percent[g[0]!] === table.percent[y] && magnitude(g[0]!) / magnitude(y) <= 10,
      );
      if (group) group.push(y);
      else groups.push([y]);
    }
    for (const g of groups) g.sort((a, b) => ys.indexOf(a) - ys.indexOf(b));
    groups.sort((a, b) => ys.indexOf(a[0]!) - ys.indexOf(b[0]!));

    const pad = getComputedStyle(canvas);
    const width = Math.max(
      type === "bar" ? 72 + rows.length * 34 : 240,
      canvas.clientWidth - parseFloat(pad.paddingLeft) - parseFloat(pad.paddingRight),
    );
    const fullHeight = Math.min(420, Math.max(280, Math.round(width * 0.42)));
    const height = groups.length > 1 ? Math.max(180, Math.round(fullHeight * 0.62)) : fullHeight;
    const rotate = categorical && type === "bar" && rows.length > 6;
    const xLabel = (v: Cell) => formatCell(v);

    // ordinal axes sort alphabetically unless told the order
    const categories = categorical ? [...new Set(rows.map(({ r }) => r[x] as Cell))] : undefined;
    const panel = (group: number[], last: boolean) => {
      const long = rows.flatMap(({ r, i }) =>
        group
          .filter((y) => typeof r[y] === "number")
          .map((y) => ({ x: x < 0 ? i + 1 : r[x], value: r[y] as number, series: label(y) })),
      );
      const grouped = type === "bar" && group.length > 1;
      const marks: Plot.Markish[] = [];
      if (type === "bar") {
        marks.push(
          grouped
            ? Plot.barY(long, { fx: "x", x: "series", y: "value", fill: "series", rx: 3, tip: true })
            : Plot.barY(long, { x: "x", y: "value", fill: "series", rx: 3, tip: true }),
          Plot.ruleY([0], { stroke: "var(--line-strong)" }),
        );
      } else if (type === "scatter") {
        marks.push(Plot.dot(long, { x: "x", y: "value", fill: "series", r: 3.5, fillOpacity: 0.8, tip: true }));
      } else {
        // A single measurement has no line segment. Keep it visible without hover.
        const counts = new Map<string, number>();
        for (const d of long) counts.set(d.series, (counts.get(d.series) ?? 0) + 1);
        const single = long.filter(d => counts.get(d.series) === 1);
        if (single.length)
          marks.push(Plot.dot(single, { x: "x", y: "value", fill: "series", r: 3.5 }));
        if (type === "area")
          marks.push(Plot.areaY(long, { z: "series", x: "x", y: "value", fill: "series", fillOpacity: 0.14, curve: "monotone-x" }));
        marks.push(
          Plot.lineY(long, { z: "series", x: "x", y: "value", stroke: "series", strokeWidth: 2, curve: "monotone-x" }),
          Plot.crosshairX(long, { x: "x", y: "value", color: "var(--muted)" }),
          Plot.dot(long, Plot.pointerX({ x: "x", y: "value", fill: "series", r: 4, stroke: "var(--panel)", strokeWidth: 1.5 })),
          Plot.tip(
            long,
            Plot.pointerX({
              x: "x",
              y: "value",
              stroke: "series",
              title: (d) => `${d.series}\n${xLabel(d.x)}: ${numberFormat.format(d.value)}`,
            }),
          ),
        );
      }
      const figure = Plot.plot({
        width,
        height,
        marginTop: 16,
        marginLeft: 56,
        marginBottom: rotate ? 70 : 36,
        style: {
          fontFamily: "var(--sans)",
          fontSize: "0.75rem",
          color: "var(--ink-2)",
          background: "transparent",
          overflow: "visible",
        },
        x: grouped
          ? { axis: null, domain: group.map((y) => label(y)) }
          : {
              label: last && !categorical ? xName : null,
              tickRotate: rotate ? -30 : 0,
              domain: type === "bar" ? categories : undefined,
            },
        fx: grouped
          ? { label: null, padding: 0.2, axis: "bottom", tickRotate: rotate ? -30 : 0, domain: categories }
          : undefined,
        y: {
          grid: true,
          nice: true,
          label: group.length === 1 && groups.length === 1 ? label(group[0]!) : null,
          tickFormat: (v: number) => compact.format(v),
        },
        color: { domain: ys.map((y) => label(y)), range: PALETTE, legend: false },
        marks,
      });
      if (type === "bar") figure.style.maxWidth = "none";
      if (groups.length === 1) return figure;
      const box = document.createElement("div");
      box.className = "chart-panel";
      box.innerHTML = `<b>${group.map((y) => `<i style="--series:${PALETTE[ys.indexOf(y) % PALETTE.length]}"></i>${escapeHtml(label(y))}`).join("")}</b>`;
      box.append(figure);
      return box;
    };
    const figures = groups.map((g, k) => panel(g, k === groups.length - 1));
    if (groups.length > 1) {
      const note = document.createElement("p");
      note.className = "chart-note";
      note.textContent =
        new Set(ys.map((y) => table.percent[y])).size > 1
          ? tr("Percentages and amounts use separate scales.")
          : tr("These series differ in scale by more than 10×, so each scale gets its own panel.");
      figures.push(note);
    }
    const matched = selection?.length ?? table.rows.length;
    const omitted = matched - rows.length;
    const incomplete = rows.filter(({ r }) => ys.some((y) => r[y] === null)).length;
    if (omitted || incomplete) {
      const note = document.createElement("p");
      note.className = "chart-note";
      note.textContent = language() === "zh-CN"
        ? `图表与统计使用了 ${rows.length} / ${matched} 行。` +
          (incomplete ? `其中 ${incomplete} 行含空值或非数值，对应系列已排除这些值。` : "")
        : `Chart and statistics cover ${rows.length} of ${matched} rows.` +
        (incomplete
          ? ` Missing or non-numeric entries in ${incomplete} rows are excluded from the affected series.`
          : "");
      figures.unshift(note);
    }
    canvas.replaceChildren(...figures);
    stats.innerHTML = ys
      .map((y, k) => {
        const values = rows.map(({ r }) => r[y]).filter((v): v is number => typeof v === "number");
        if (!values.length) return "";
        const first = values[0]!,
          last = values.at(-1)!;
        const mean = values.reduce((s, v) => s + v, 0) / values.length;
        const format = (v: number) => compact.format(v) + (table.percent[y] ? "%" : "");
        const { min, max } = extent(values);
        const dates =
          x >= 0 && table.types[x] === "date"
            ? rows.filter(({ r }) => typeof r[y] === "number").map(({ r }) => (r[x] as Date).getTime())
            : [];
        const latest = dates.length === 1 || (dates.length > 1 && dates.at(-1)! > dates.at(-2)!);
        const change =
          latest && dates.length > 1 && dates[0] !== dates[1] && first !== 0
            ? ((last - first) / Math.abs(first)) * 100
            : null;
        return `<div class="stat-card" style="--series:${PALETTE[k % PALETTE.length]}"><b>${escapeHtml(table.labels[y]!)}</b>${latest ? `<span><small>${tr("Latest")}</small>${format(last)}</span>` : ""}<span><small>${tr("Min")}</small>${format(min)}</span><span><small>${tr("Max")}</small>${format(max)}</span><span><small>${tr("Mean")}</small>${format(mean)}</span>${change === null ? "" : `<span class="${change >= 0 ? "up" : "down"}"><small>${tr("Change")}</small>${change >= 0 ? "+" : ""}${change.toFixed(1)}%</span>`}</div>`;
      })
      .join("");
  };

  el.addEventListener("click", (event) => {
    const t = (event.target as HTMLElement).closest<HTMLElement>("[data-chart-type],[data-chart-y]");
    if (!t) return;
    if (t.dataset.chartType) type = t.dataset.chartType as ChartType;
    else {
      const y = Number(t.dataset.chartY);
      ys = ys.includes(y) ? ys.filter((v) => v !== y) : [...ys, y];
    }
    draw();
  });
  el.querySelector("[data-chart-x]")!.addEventListener("change", (event) => {
    x = Number((event.target as HTMLSelectElement).value);
    ys = ys.filter((y) => y !== x);
    type = autoType();
    draw();
  });
  draw();
  // redraw on width changes only, once per frame; height changes are our own drawing
  let lastWidth = canvas.clientWidth;
  let pending = 0;
  const resize = new ResizeObserver(() => {
    if (!el.isConnected) return resize.disconnect();
    if (pending || Math.abs(canvas.clientWidth - lastWidth) < 8) return;
    pending = requestAnimationFrame(() => {
      pending = 0;
      lastWidth = canvas.clientWidth;
      if (el.isConnected) draw();
    });
  });
  resize.observe(canvas);
}
