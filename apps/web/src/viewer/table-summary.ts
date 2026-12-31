import { displayKey } from "./table-labels.js";
import { summarizeTable, TABLE_SUMMARY_LIMITS } from "@keelbay/core";
import { isImeComposing } from "../dom-utils.js";
import { language, tr } from "../locale.js";
import { escapeHtml as html } from "../format.js";
import type { bindRowDetails } from "./table-row.js";
import "./table-summary.css";

type Group = NonNullable<ReturnType<typeof summarizeTable>>[number];

function groupCard(group: Group) {
  const zh = language() === "zh-CN";
  const value = group.values[0]!;
  const [key] = group.key;
  const title = key === undefined ? tr("All matching rows") : displayKey(key);
  const count = zh ? group.count + " 行" : group.count + (group.count === 1 ? " row" : " rows");
  const link = (row: number, ties = 1) => {
    const label = zh ? "第 " + row + " 行" : "Row " + row;
    const extra = ties > 1 ? (zh ? " · " + ties + " 行并列，首条" : " · First of " + ties + " tied") : "";
    return `<button type="button" data-check-row="${row}">${label}${extra}&nbsp;›</button>`;
  };
  const cell = (label: string, result: string | number, row?: number, ties?: number, source?: { column: string; value: string }) =>
    `<div><dt>${label}</dt><dd><span>${html(String(result))}</span>` +
    (source === undefined ? "" : `<small><bdi>${html(displayKey(source.column))}</bdi> · <bdi>${html(displayKey(source.value))}</bdi></small>`) +
    (row ? link(row, ties) : "") + "</dd></div>";
  const extreme = (label: string, point: NonNullable<typeof value.min>) =>
    cell(label, point.value, point.row, point.ties, point.labels?.[0]);
  const results = value.sum !== undefined
    ? cell(tr("Sum"), value.sum) + extreme(tr("Min"), value.min) + extreme(tr("Max"), value.max)
    : cell(tr("Blank cells"), value.missing, value.firstMissing) + cell(tr("Other formats"), value.invalid, value.firstInvalid);
  return `<section class="summary-card"><header><strong>${html(title)}</strong><span>${count}</span></header>
    ${value.sum === undefined ? `<p>${tr("No total. Check the original cells.")}</p>` : ""}
    <dl>${results}</dl></section>`;
}

// Show the selected table's arithmetic on demand. There is no second filter,
// file access, or server request. Returning from a diagnostic row restores
// the exact control that opened it, even beyond the table's render limit.
export function bindSummary(
  container: HTMLElement, rows: string[][], columns: string[], details: ReturnType<typeof bindRowDetails>,
  visible: () => number[], draw: () => void,
) {
  const toolbar = container.querySelector<HTMLElement>(".data-toolbar")!;
  const scroll = container.querySelector<HTMLElement>(".data-scroll")!;
  const trigger = document.createElement("button");
  trigger.type = "button";
  trigger.dataset.summarize = "";
  trigger.textContent = tr("Summarize");
  toolbar.append(trigger);
  const panel = document.createElement("section");
  panel.className = "table-summary";
  panel.setAttribute("aria-label", tr("Summarize"));
  panel.hidden = true;
  panel.innerHTML = `<div class="summary-options">
    <label>${tr("Value column")}<select data-measure></select></label>
    <label>${tr("Group by")}<select data-group></select></label>
    <label>${tr("Row label")}<select data-row-label></select></label>
    <button type="button">${tr("Back to table")}</button>
  </div><p>${tr("Every value must be a plain decimal. Check units and whether adding these values makes sense.")}</p>
  <div role="status"></div><div data-summary-results></div>`;
  container.append(panel);
  const measure = panel.querySelector<HTMLSelectElement>("[data-measure]")!;
  const group = panel.querySelector<HTMLSelectElement>("[data-group]")!;
  const label = panel.querySelector<HTMLSelectElement>("[data-row-label]")!;
  const count = toolbar.querySelector<HTMLElement>(".data-count")!;
  const status = panel.querySelector<HTMLElement>("[role=status]")!;
  const results = panel.querySelector<HTMLElement>("[data-summary-results]")!;
  let open = false;
  let selection: number[] | undefined;

  function calculate() {
    results.replaceChildren();
    panel.scrollTop = 0;
    const size = selection?.length ?? rows.length;
    const zh = language() === "zh-CN";
    const scope = zh ? `核算 ${size} / ${rows.length} 行` :
      `Summarizing ${size} of ${rows.length} ${rows.length === 1 ? "row" : "rows"}`;
    status.textContent = size ? scope : tr("No matching rows");
    if (!size || !measure.value) return;
    const index = Number(measure.value);
    const labels = label.value ? [{ name: columns[Number(label.value)]!, index: Number(label.value) }] : [];
    const groups = summarizeTable(rows, [{ name: columns[index]!, index }], group.value ? [Number(group.value)] : [], selection, labels);
    if (!groups) {
      const limit = TABLE_SUMMARY_LIMITS.groups;
      status.textContent = zh ? `超过 ${limit} 组，请先筛选行或更换分组列。` :
        `More than ${limit} groups. Filter the rows or choose another grouping.`;
      return;
    }
    if (group.value) status.textContent += zh ? ` · ${groups.length} 组` :
      ` · ${groups.length} ${groups.length === 1 ? "group" : "groups"}`;
    results.innerHTML = groups.map(groupCard).join("");
  }

  function toggle(show: boolean) {
    open = show;
    const choose = toolbar.querySelector<HTMLButtonElement>(".pick-columns");
    if (choose) choose.hidden = show;
    count.hidden = show;
    trigger.hidden = show;
    if (show) {
      const populate = (el: HTMLSelectElement, label: string) => {
        const prior = el.value;
        el.replaceChildren(new Option(label, ""), ...visible().map(c => new Option(`${c + 1} · ${displayKey(columns[c]!)}`, String(c))));
        if (prior && visible().includes(Number(prior))) el.value = prior;
      };
      populate(measure, tr("Select a column"));
      populate(group, tr("No grouping"));
      populate(label, tr("Row number only"));
      syncOptions();
    }
    panel.hidden = !open;
    draw();
    (show ? measure : trigger).focus({ preventScroll: true });
  }

  trigger.onclick = () => toggle(true);
  panel.querySelector("button")!.onclick = () => toggle(false);
  panel.onkeydown = e => {
    if (isImeComposing(e)) return;
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      toggle(false);
    }
  };
  function syncOptions() {
    for (const option of measure.options) option.disabled = !!group.value && option.value === group.value;
    for (const option of group.options) option.disabled = !!measure.value && option.value === measure.value;
    for (const option of label.options)
      option.disabled = !!option.value && (option.value === measure.value || option.value === group.value);
    if (label.selectedOptions[0]?.disabled) label.value = "";
    label.parentElement!.hidden = label.options.length < 3;
  }
  panel.onchange = () => {
    syncOptions();
    calculate();
  };
  results.onclick = event => {
    const target = (event.target as Element).closest<HTMLButtonElement>("[data-check-row]");
    if (!target) return;
    const top = panel.scrollTop;
    panel.hidden = true;
    details.show(Number(target.dataset.checkRow) - 1, () => {
      scroll.hidden = true;
      panel.hidden = false;
      panel.scrollTop = top;
      target.focus({ preventScroll: true });
    }, tr("Back to summary"), Number(measure.value));
  };
  return {
    refresh(indices?: number[]) {
      if (!open) return false;
      scroll.hidden = true;
      panel.hidden = false;
      selection = indices;
      calculate();
      return true;
    },
  };
}
