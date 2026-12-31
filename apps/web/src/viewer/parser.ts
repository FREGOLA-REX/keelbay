import { escapeHtml } from "../format.js";
import { Marked, type MarkedExtension } from "marked";
import cjk from "marked-cjk-friendly";

// Use the same delimiter rules for file previews, chat and work. Keep
// separate instances so rich attachment renderers never affect messages.
export function createMarkdown(...extensions: MarkedExtension[]) {
  return new Marked({ gfm: true }, cjk(), {
    renderer: {
      html({ text }) {
        return escapeHtml(text);
      },
      image({ text }) {
        return escapeHtml(text || "Image omitted");
      },
      checkbox({ checked }) {
        return checked ? "☑ " : "☐ ";
      },
    },
  }, ...extensions);
}

// Keep structured identifiers together while letting running text wrap normally.
export function formatReadingLayout(root: ParentNode) {
  // The Markdown renderer uses accessible text markers, not native inputs.
  for (const item of root.querySelectorAll("li"))
    if (/^[☑☐]\s/u.test(item.textContent?.trimStart() ?? "")) item.classList.add("task-item");
  for (const cell of root.querySelectorAll("td")) {
    if (/^[\p{L}\d_]+(?:-[\p{L}\d_]+)+$/u.test(cell.textContent?.trim() ?? ""))
      cell.setAttribute("data-identifier", "");
  }
}
