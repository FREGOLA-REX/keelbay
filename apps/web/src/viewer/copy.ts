import { tr } from "../locale.js";

const pending = new WeakMap<HTMLElement, { timer?: number; label: string }>();

export function resetCopy(button: HTMLElement) {
  const state = pending.get(button);
  if (!state) return;
  clearTimeout(state.timer);
  pending.delete(button);
  button.classList.remove("done");
  button.textContent = state.label;
}

/** A late clipboard response must never describe a different original. */
export async function copyText(button: HTMLElement, text: string) {
  resetCopy(button);
  const state = { label: button.textContent ?? "", timer: undefined as number | undefined };
  pending.set(button, state);
  let copied = false;
  try {
    await navigator.clipboard.writeText(text);
    copied = true;
  } catch {
    // Clipboard access may be unavailable or denied by the browser.
  }
  if (pending.get(button) !== state) return;
  button.textContent = copied ? tr("Copied") : tr("Copy failed");
  button.classList.toggle("done", copied);
  state.timer = window.setTimeout(() => resetCopy(button), 1600);
}
