import { readPreference, writePreference } from "./preferences.js";
import { setLanguage, tr } from "./locale.js";
import "./appearance.css";

const key = "keelbay.appearance";
const system = matchMedia("(prefers-color-scheme: dark)");
type Appearance = "system" | "light" | "dark";
const preference = (value?: string | null): Appearance => value === "light" || value === "dark" ? value : "system";

const saved = () => preference(readPreference(key));

const dialog = document.querySelector<HTMLDialogElement>("#appearanceDialog")!;
const choices = dialog.querySelectorAll<HTMLInputElement>('input[name="appearance"]');
let selected = saved();

function apply(value: Appearance) {
  selected = value;
  for (const choice of choices) choice.checked = value === choice.value;
  const theme = value === "system" ? (system.matches ? "dark" : "light") : value;
  const root = document.documentElement;
  if (theme === root.dataset.theme) return;
  root.dataset.theme = theme;
  window.dispatchEvent(new Event("keelbay-theme"));
}

apply(selected);
system.addEventListener("change", () => { if (selected === "system") apply(selected); });
window.addEventListener("storage", event => {
  if (event.key === key || event.key === null) apply(saved());
});

for (const trigger of document.querySelectorAll<HTMLButtonElement>("[data-appearance]")) {
  trigger.addEventListener("click", () => {
    dialog.showModal();
    dialog.querySelector<HTMLInputElement>("input:checked")?.focus();
  });
}
// Report persistence for both controls in the same place. Changing one
// successfully does not silently clear an earlier failure on the other.
const unsaved = new Set<string>();
function report(control: string, saved: boolean) {
  if (saved) unsaved.delete(control);
  else unsaved.add(control);
  dialog.querySelector<HTMLElement>("[role=status]")!.textContent = unsaved.size
    ? tr("Storage unavailable. Applies until this page reloads.")
    : tr("Applies to this browser.");
}

const picker = dialog.querySelector<HTMLSelectElement>("#languageChoice")!;
picker.addEventListener("change", () => report(picker.id, setLanguage(picker.value)));
for (const choice of choices) {
  choice.addEventListener("change", () => {
    if (!choice.checked) return;
    apply(preference(choice.value));
    report(choice.name, writePreference(key, selected === "system" ? null : selected));
  });
}
