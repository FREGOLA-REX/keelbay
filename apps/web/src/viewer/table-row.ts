import { language, tr } from "../locale.js";
import { appendOriginal } from "../original-text.js";
import type { DataTable } from "./data.js";
import "./table-row.css";

const rowName = (index: number) => language() === "zh-CN" ? `第 ${index + 1} 行` : `Row ${index + 1}`;

export const formatCell = (v: DataTable["raw"][number][number] | undefined) =>
  v == null ? "" : v instanceof Date ? v.toISOString() : String(v);

export function rowNumber(index: number, first: boolean) {
  const action = language() === "zh-CN" ? `查看第 ${index + 1} 行全部字段` : `View all fields in row ${index + 1}`;
  return `<td class="row-no"><button type="button" data-row-index="${index}" tabindex="${first ? 0 : -1}" title="${action}" aria-label="${action}">${index + 1}</button></td>`;
}

/** Row numbers point into the source, even after sorting or filtering.
 * Reuse the same table so returning retains focus, offsets and the query. */
export function bindRowDetails(container: HTMLElement, table: DataTable) {
  const scroll = container.querySelector<HTMLElement>(".data-scroll")!;
  const body = scroll.querySelector("tbody")!;
  const panel = document.createElement("section");
  panel.className = "record-fields";
  panel.hidden = true;
  container.append(panel);
  const button = (e: Event) => (e.target as Element).closest<HTMLButtonElement>("[data-row-index]");
  const reset = () => {
    panel.hidden = true;
    panel.replaceChildren();
    scroll.hidden = false;
  };
  function focusRow(target: HTMLButtonElement) {
    const old = body.querySelector<HTMLButtonElement>('[data-row-index][tabindex="0"]');
    if (old) old.tabIndex = -1;
    target.tabIndex = 0;
    target.focus({ preventScroll: true });
    target.scrollIntoView({ block: "nearest", inline: "nearest" });
  }
  body.addEventListener("keydown", e => {
    const current = button(e);
    const row = current?.closest("tr");
    if (!row) return;
    const next = e.key === "ArrowDown" ? row.nextElementSibling : e.key === "ArrowUp" ? row.previousElementSibling
      : e.key === "Home" ? body.firstElementChild : e.key === "End" ? body.lastElementChild : undefined;
    const target = next?.querySelector<HTMLButtonElement>("[data-row-index]");
    if (!target) return;
    e.preventDefault();
    focusRow(target);
  });
  body.addEventListener("click", e => {
    const trigger = button(e);
    if (!trigger) return;
    show(Number(trigger.dataset.rowIndex), () => focusRow(trigger));
  });
  function show(i: number, restore: () => void, backLabel = tr("Back to table"), column?: number) {
    const values = table.raw[i]!;
    const back = document.createElement("button");
    back.type = "button";
    back.textContent = "← " + backLabel;
    const heading = document.createElement("strong");
    heading.textContent = rowName(i);
    const header = document.createElement("header");
    header.append(back, heading);
    const list = document.createElement("dl");
    table.columns.forEach((name, c) => {
      const term = document.createElement("dt");
      // Keep the DOM text copyable byte for byte. Visual annotations
      // distinguish repeated, empty and padded fields without renaming them.
      if (table.labels[c] !== name) {
        term.setAttribute("aria-label", table.labels[c]!);
        term.dataset.position = String(c + 1);
        if (!name || name !== name.trim()) term.dataset.quoted = "";
      }
      appendOriginal(term, name);
      const detail = document.createElement("dd");
      appendOriginal(detail, formatCell(values[c]));
      if (column === c) {
        term.setAttribute("aria-current", "true");
        detail.setAttribute("aria-current", "true");
      }
      list.append(term, detail);
    });
    const top = scroll.scrollTop, left = scroll.scrollLeft;
    back.onclick = () => {
      reset();
      scroll.scrollTo({ top, left });
      restore();
    };
    scroll.hidden = true;
    panel.replaceChildren(header, list);
    panel.hidden = false;
    const checked = list.querySelector<HTMLElement>("dt[aria-current]");
    panel.scrollTop = 0;
    if (checked) {
      const offset = checked.getBoundingClientRect().top - panel.getBoundingClientRect().top;
      panel.scrollTop = offset - header.offsetHeight - Math.max(0, (panel.clientHeight - header.offsetHeight - checked.offsetHeight) / 2);
    }
    back.focus({ preventScroll: true });
  }
  return { show, reset };
}
