import { displayKey } from "./table-labels.js";
import { isImeComposing } from "../dom-utils.js";
import { tr } from "../locale.js";
import { escapeHtml } from "../format.js";
import "./table-columns.css";

// Indexes, not header strings, identify columns even with duplicate labels.
// Draft choices belong to this sheet. Row details still use the full record.
export function bindColumns(container: HTMLElement, names: string[], initial: number[], apply: (columns: number[]) => void) {
  if (names.length < 2) return;
  const toolbar = container.querySelector<HTMLElement>(".data-toolbar")!;
  const filter = toolbar.querySelector("input")!;
  const trigger = document.createElement("button");
  trigger.type = "button";
  trigger.className = "pick-columns";
  trigger.setAttribute("aria-expanded", "false");
  toolbar.append(trigger);
  let selected = new Set(initial);
  function updateLabel() {
    const limited = selected.size < names.length;
    trigger.textContent = tr("Choose columns") + (limited ? " · " + selected.size + "/" + names.length : "");
    filter.placeholder = (limited ? tr("Filter visible columns") : tr("Filter rows")) + "…";
    filter.setAttribute("aria-label", limited ? tr("Filter visible columns") : tr("Filter rows"));
  }
  updateLabel();

  trigger.onclick = () => {
    const prior = container.querySelector<HTMLElement>(".column-editor");
    if (prior) return close(prior);
    const panel = document.createElement("section");
    panel.className = "column-editor";
    panel.setAttribute("aria-label", tr("Choose columns"));
    panel.innerHTML = `
      <div><input type="search" aria-label="${tr("Find a column")}" placeholder="${tr("Find a column")}…" />
      <button type="button" data-all>${tr("Show all columns")}</button>
      <button type="button" data-clear>${tr("Clear selection")}</button></div>
      <div class="column-list"><span role="status" hidden>${tr("No matching columns")}</span>${names.map((name, i) =>
        `<label><input type="checkbox" value="${i}"${selected.has(i) ? " checked" : ""} /><small>${i + 1}</small><span>${escapeHtml(displayKey(name))}</span></label>`
      ).join("")}</div>
      <div><span role="status" data-selected></span>
      <button type="button" data-cancel>${tr("Cancel")}</button>
      <button type="button" data-apply>${tr("Apply columns")}</button></div>`;
    toolbar.after(panel);
    trigger.setAttribute("aria-expanded", "true");
    filter.disabled = true;
    setActionsDisabled(true);
    setInert(true);
    const draft = new Set(selected);
    const search = panel.querySelector("input")!;
    const submit = panel.querySelector<HTMLButtonElement>("[data-apply]")!;
    const options = [...panel.querySelectorAll<HTMLInputElement>("input[type=checkbox]")];
    const update = () => {
      panel.querySelector("[data-selected]")!.textContent = draft.size ? draft.size + " / " + names.length : tr("Select at least one column");
      submit.disabled = draft.size === 0;
    };
    const select = (all: boolean) => {
      options.forEach((option, i) => {
        option.checked = all;
        if (all) draft.add(i);
        else draft.delete(i);
      });
      update();
    };
    panel.onchange = event => {
      const input = event.target as HTMLInputElement;
      if (input.type !== "checkbox") return;
      if (input.checked) draft.add(Number(input.value));
      else draft.delete(Number(input.value));
      update();
    };
    search.oninput = () => {
      const query = search.value.trim().toLowerCase();
      let matches = 0;
      options.forEach((option, i) => {
        const visible = names[i]!.toLowerCase().includes(query);
        option.parentElement!.hidden = !visible;
        if (visible) matches++;
      });
      panel.querySelector<HTMLElement>(".column-list [role=status]")!.hidden = !!matches;
    };
    panel.querySelector<HTMLButtonElement>("[data-all]")!.onclick = () => select(true);
    panel.querySelector<HTMLButtonElement>("[data-clear]")!.onclick = () => select(false);
    panel.querySelector<HTMLButtonElement>("[data-cancel]")!.onclick = () => close(panel);
    submit.onclick = () => {
      if (!draft.size) return;
      selected = draft;
      updateLabel();
      close(panel);
      apply([...selected].sort((a, b) => a - b));
      container.querySelector(".data-scroll")!.scrollTo(0, 0);
    };
    panel.onkeydown = event => {
      if (isImeComposing(event)) return;
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      close(panel);
    };
    update();
    search.focus();
  };

  function setActionsDisabled(disabled: boolean) {
    for (const button of toolbar.querySelectorAll<HTMLButtonElement>("[data-summarize], [data-conditions]"))
      button.disabled = disabled;
  }
  function setInert(active: boolean) {
    for (const view of container.querySelectorAll<HTMLElement>(".data-scroll, .record-fields, .row-conditions")) view.inert = active;
  }
  function close(panel: HTMLElement) {
    setInert(false);
    panel.remove();
    trigger.setAttribute("aria-expanded", "false");
    filter.disabled = false;
    setActionsDisabled(false);
    trigger.focus({ preventScroll: true });
  }
}
