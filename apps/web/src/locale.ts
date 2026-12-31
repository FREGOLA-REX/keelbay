import { readPreference, writePreference } from "./preferences.js";
import { chinese } from "./locales/zh-CN.js";

export type Language = "en" | "zh-CN";
export type Label = keyof typeof chinese;
/** Compile-time non-empty translation check over the bilingual `zh-CN` dictionary (`RELEASE`):
 * every `Label` key (the canonical English source string) must map to a non-empty `zh-CN` value. */
export type NonEmptyDictionary<T extends Record<string, string>> = {
  readonly [K in keyof T]: T[K] extends "" ? never : T[K];
};
const _nonEmptyChineseDictionary: NonEmptyDictionary<typeof chinese> = chinese;
void _nonEmptyChineseDictionary;

const key = "keelbay.language";
const subscriptions = new Set<() => void>();
const languageOf = (raw: string | null): Language => raw === "zh-CN" ? raw : "en";

let current = languageOf(readPreference(key));
export function setLanguage(value: string) {
  current = languageOf(value);
  for (const render of subscriptions) render();
  return writePreference(key, current);
}
export const language = () => current;
export const isZh = () => current === "zh-CN";
/** Unified inline bilingual helper replacing fragmented per-file `t`/`local` closures. */
export const bi = (en: string, zh: string): string => (current === "zh-CN" ? zh : en);
export const tr = (label: Label): string => current === "zh-CN" ? chinese[label] : label;

export function onLanguageChange(render: () => void) {
  subscriptions.add(render);
}

/** Protocol values stay fixed. These tables contain only the display names. */
export function labels<K extends string>(input: Record<K, Label>): Record<K, string> {
  const out = {} as Record<K, string>;
  const update = () => {
    for (const id in input) out[id] = tr(input[id]);
  };
  update();
  onLanguageChange(update);
  return out;
}

/** Register only the initial HTML shell, before pairing and before any data
 * is rendered. Dynamic content is never scanned or translated after insertion. */
export function bindLanguage() {
  const known = (value: string): value is Label => Object.hasOwn(chinese, value);
  const slots: (() => void)[] = [];
  const nodes = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let n = nodes.nextNode(); n; n = nodes.nextNode()) {
    const node = n;
    const source = node.nodeValue ?? "";
    const label = source.trim();
    if (!known(label) || node.parentElement?.closest("script, style, pre, code, textarea")) continue;
    slots.push(() => {
      if (node.isConnected) node.nodeValue = source.replace(label, () => tr(label));
    });
  }
  for (const el of document.querySelectorAll("[aria-label],[placeholder],[title],[alt]")) {
    for (const attr of ["aria-label", "placeholder", "title", "alt"]) {
      const label = el.getAttribute(attr);
      if (!label || !known(label)) continue;
      slots.push(() => { if (el.isConnected) el.setAttribute(attr, tr(label)); });
    }
  }
  const picker = document.querySelector<HTMLSelectElement>("#languageChoice")!;
  function apply() {
    document.documentElement.lang = picker.value = current;
    document.title = tr("Keelbay · sessions that work together");
    for (const update of slots) update();
  }
  apply();
  onLanguageChange(apply);
}
