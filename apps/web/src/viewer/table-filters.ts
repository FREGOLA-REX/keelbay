import type { DataTable } from "./data.js";
import { formatCell } from "./table-row.js";
import { selectTableRows, TABLE_FILTER_LIMITS, type TableCondition } from "@keelbay/core";
import { isImeComposing } from "../dom-utils.js";
import { language, tr } from "../locale.js";
import { displayKey } from "./table-labels.js";
import "./table-filters.css";

// Scope belongs to the open sheet only. Keep the user's choices, never a
// second table or a filtered copy of the source records.
export type RowScope = { where: TableCondition[]; search: string; columns?: number[] };
const conditionLabel = (columns: string[], rule: TableCondition) =>
  `${rule.index + 1} · ${displayKey(columns[rule.index]!)} ${rule.match === "prefix" ? tr("Starts with") : "="} ${rule.values.map(v => v.includes("/") ? JSON.stringify(v) : displayKey(v)).join(" / ")}`;

// All displays use the same source indexes. Free text is limited to
// visible columns. Explicit conditions retain their named source columns.
export function rowSelection(table: DataTable, scope: RowScope) {
  const filter = scope.search.trim().toLowerCase();
  const selected = table.delimited && scope.where.length ? selectTableRows(table.raw, scope.where) : undefined;
  if (!filter) return selected;
  const columns = scope.columns ?? table.columns.map((_, i) => i);
  return (selected ?? table.rows.map((_, i) => i)).filter(i =>
    columns.some(c => formatCell(table.raw[i]![c]).toLowerCase().includes(filter)));
}

export function describeScope(columns: string[], scope: RowScope) {
  const labels = scope.where.map(rule => conditionLabel(columns, rule));
  if (scope.search.trim()) labels.push((scope.columns ? tr("Filter visible columns") : tr("Filter rows")) + " · " + displayKey(scope.search));
  return labels.join("  ·  ");
}

function button(label: string, action: () => void) {
  const b = document.createElement("button");
  b.type = "button";
  b.textContent = label;
  b.onclick = action;
  return b;
}

export function bindFilters(
  container: HTMLElement, rows: string[][], columns: string[], scope: RowScope, draw: () => void,
) {
  const toolbar = container.querySelector<HTMLElement>(".data-toolbar")!;
  const trigger = button(tr("Conditions"), () => edit());
  trigger.dataset.conditions = "";
  toolbar.append(trigger);
  const strip = document.createElement("div");
  strip.className = "row-conditions";
  toolbar.after(strip);
  function render() {
    const rules = scope.where;
    trigger.hidden = rules.length >= Math.min(TABLE_FILTER_LIMITS.columns, columns.length);
    strip.hidden = !rules.length;
    strip.replaceChildren();
    for (const rule of rules) {
      const label = conditionLabel(columns, rule);
      const chip = button(label, () => edit(rule, chip));
      chip.title = label;
      chip.dataset.condition = String(rule.index);
      chip.setAttribute("aria-label", tr("Edit condition") + " · " + label);
      strip.append(chip);
    }
    if (rules.length) strip.append(button(tr("Clear conditions"), () => apply([])));
  }
  function apply(next: TableCondition[], index?: number) {
    scope.where = next;
    render();
    draw();
    container.querySelector(".data-scroll")!.scrollTo(0, 0);
    (strip.querySelector<HTMLButtonElement>(`[data-condition="${index}"]`) ?? trigger).focus({ preventScroll: true });
  }
  function edit(rule?: TableCondition, origin = trigger) {
    const zh = language() === "zh-CN";
    const panel = document.createElement("section");
    panel.className = "row-editor";
    panel.setAttribute("aria-label", tr("Conditions"));
    panel.innerHTML = `<div class="row-options">
      <label>${tr("Column")}<select data-key></select></label>
      <label>${tr("Match")}<select data-match>
        <option value="exact">${tr("Is one of")}</option>
        <option value="prefix">${tr("Starts with")}</option>
      </select></label>
    </div><p>${tr("Match any selected value in this column and all other conditions. Case and spaces matter.")}</p>
    <div class="row-query"><input type="search" /><button type="button" data-add>${tr("Add prefix")}</button></div>
    <div class="row-values"></div><div class="row-actions"><span role="status"></span>
      <button type="button" data-remove>${tr("Remove")}</button>
      <button type="button" data-cancel>${tr("Cancel")}</button>
      <button type="button" data-apply>${tr("Apply")}</button></div>`;
    container.append(panel);
    const key = panel.querySelector<HTMLSelectElement>("[data-key]")!;
    const match = panel.querySelector<HTMLSelectElement>("[data-match]")!;
    const search = panel.querySelector("input")!;
    const add = panel.querySelector<HTMLButtonElement>("[data-add]")!;
    const submit = panel.querySelector<HTMLButtonElement>("[data-apply]")!;
    const remove = panel.querySelector<HTMLButtonElement>("[data-remove]")!;
    const status = panel.querySelector<HTMLElement>("[role=status]")!;
    const list = panel.querySelector<HTMLElement>(".row-values")!;
    const rest = scope.where.filter(c => c !== rule);
    columns.forEach((name, i) => {
      if (!rest.some(c => c.index === i)) key.add(new Option(`${i + 1} · ${displayKey(name)}`, String(i)));
    });
    if (rule) {
      key.value = String(rule.index);
      match.value = rule.match ?? "exact";
    }
    remove.hidden = !rule;
    const prefix = () => match.value === "prefix";
    const chosen = new Set(rule?.values);
    const limit = TABLE_FILTER_LIMITS.values;
    const pending = () => prefix() && !!search.value && !chosen.has(search.value);
    const canAdd = () => pending() && chosen.size < limit && search.value.length <= TABLE_FILTER_LIMITS.length;
    function sync() {
      const n = chosen.size + Number(pending());
      status.textContent = zh ? `已选 ${n} / ${limit} 项` : `${n} / ${limit} selected`;
      if (pending() && search.value.length > TABLE_FILTER_LIMITS.length)
        status.textContent = zh ? `最多 ${TABLE_FILTER_LIMITS.length} 个字符` : `Limit ${TABLE_FILTER_LIMITS.length} characters`;
      submit.disabled = !n || (pending() && !canAdd());
      add.disabled = !canAdd();
      for (const check of list.querySelectorAll<HTMLInputElement>("input:not([data-long])"))
        check.disabled = !check.checked && chosen.size >= limit;
    }
    function refresh() {
      const title = prefix() ? tr("Enter a prefix") : tr("Find a value");
      search.placeholder = title + "…";
      search.setAttribute("aria-label", title);
      add.hidden = !prefix();
      list.replaceChildren();
      const values = new Set(chosen);
      const query = search.value.toLowerCase();
      let more = false;
      if (!prefix()) {
        const index = Number(key.value);
        for (const row of rows) {
          const value = row[index]!;
          if (values.has(value) || (query && !value.toLowerCase().includes(query))) continue;
          if (values.size === 60) { more = true; break; }
          values.add(value);
        }
      }
      for (const value of values) {
        const label = document.createElement("label");
        const check = document.createElement("input");
        check.type = "checkbox";
        check.checked = chosen.has(value);
        const text = document.createElement("bdi");
        text.textContent = displayKey(value);
        if (value.length > TABLE_FILTER_LIMITS.length) {
          check.disabled = true;
          check.dataset.long = "";
          text.prepend(tr("Long value. Use a prefix instead.") + " ");
        }
        check.onchange = () => {
          if (check.checked) chosen.add(value);
          else chosen.delete(value);
          sync();
        };
        label.append(check, text);
        list.append(label);
      }
      if (more || !values.size) {
        const note = document.createElement("p");
        note.textContent = more ? tr("Type to find more values.") : prefix() ? tr("Enter a prefix") : tr("No matching values");
        list.append(note);
      }
      sync();
    }
    const close = () => {
      panel.remove();
      origin.focus({ preventScroll: true });
    };
    remove.onclick = () => { panel.remove(); apply(rest); };
    panel.querySelector<HTMLButtonElement>("[data-cancel]")!.onclick = close;
    submit.onclick = () => {
      if (submit.disabled) return;
      if (canAdd()) chosen.add(search.value);
      const item: TableCondition = { index: Number(key.value), match: prefix() ? "prefix" : "exact", values: [...chosen] };
      panel.remove();
      apply(rule ? scope.where.map(c => c === rule ? item : c) : [...rest, item], item.index);
    };
    key.onchange = match.onchange = () => { chosen.clear(); search.value = ""; refresh(); };
    search.oninput = () => prefix() ? sync() : refresh();
    add.onclick = () => {
      if (!canAdd()) return;
      chosen.add(search.value);
      search.value = "";
      refresh();
      search.focus();
    };
    panel.onkeydown = event => {
      if (isImeComposing(event)) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        close();
      } else if (event.key === "Enter" && event.target === search && prefix()) {
        event.preventDefault();
        add.click();
      }
    };
    refresh();
    key.focus();
  }
  render();
}
