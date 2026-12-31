import { appendOriginal } from "./original-text.js";

export type ChatRow = {
  html: string;
  body?: string;
  fresh?: boolean;
  recordedInput?: string;
  literal?: string;
};
// The DOM can contain enhanced Markdown and user-opened details. Compare
// the last source markup, not the DOM, and keep unchanged rows attached.
const rendered = new WeakMap<Element, { key: string; row: ChatRow }>();

function syncRows(box: HTMLElement, rows: Map<string, ChatRow>, reset: boolean) {
  const retained = new Map<string, Element>();
  const replaced = new Map<string, Element>();
  for (const node of Array.from(box.children)) {
    const old = !reset && rendered.get(node);
    const next = old && rows.get(old.key);
    if (old && next && old.row.html === next.html &&
        old.row.recordedInput === next.recordedInput && old.row.literal === next.literal) {
      retained.set(old.key, node);
    } else {
      if (old && next && next.body && old.row.body === next.body) replaced.set(old.key, node);
      node.remove();
    }
  }
  const template = document.createElement("template");
  let cursor = box.firstElementChild;
  for (const [key, row] of rows) {
    let node = retained.get(key);
    if (!node) {
      template.innerHTML = row.html;
      node = template.content.firstElementChild!;
      if (row.recordedInput !== undefined) appendOriginal(node.querySelector("[data-recorded-input]")!, row.recordedInput);
      if (row.literal !== undefined) appendOriginal(node.querySelector("[data-literal]")!, row.literal);
      // A receipt or quote may change without changing the body. Preserve
      // rendered documents and open details only for identical content.
      const prior = replaced.get(key);
      const body = prior?.querySelector(".message-body");
      if (body) node.querySelector(".message-body")?.replaceWith(body);
      if (prior?.querySelector(".past-reply[open]")) node.querySelector(".past-reply")?.setAttribute("open", "");
      rendered.set(node, { key, row });
    }
    if (node !== cursor) box.insertBefore(node, cursor);
    if (row.body) node.classList.toggle("fresh", !!row.fresh);
    cursor = node.nextElementSibling;
  }
}

export function updateRows(box: HTMLElement, rows: Map<string, ChatRow>, reset: boolean, follow: boolean) {
  // Keep the first surviving visible row in place when either timeline
  // changes, including when the native window sheds its oldest entries.
  let anchor: { key: string; offset: number } | undefined;
  if (!follow) {
    const top = box.getBoundingClientRect().top;
    for (const node of box.children) {
      const key = rendered.get(node)?.key;
      if (!key || !rows.has(key) || !node.matches("article, .native-turn")) continue;
      const bounds = node.getBoundingClientRect();
      if (bounds.bottom > top) {
        anchor = { key, offset: bounds.top - top };
        break;
      }
    }
  }
  syncRows(box, rows, reset);
  if (follow) box.scrollTop = box.scrollHeight;
  else if (anchor) {
    const node = Array.from(box.children).find((entry) => rendered.get(entry)?.key === anchor.key);
    if (node) box.scrollTop += node.getBoundingClientRect().top - box.getBoundingClientRect().top - anchor.offset;
  }
}
