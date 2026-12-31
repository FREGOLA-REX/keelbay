import { roomMentions } from "@keelbay/core";
import { createMarkdown, formatReadingLayout } from "./parser.js";
import DOMPurify from "dompurify";
import { model } from "../state.js";
import "./prose.css";

// Conversation and Work previews are passive. Raw HTML is shown verbatim,
// attachments are opened separately and no remote images or embeds load.
const preview = createMarkdown({
  breaks: true,
});
const tags = [
  "p",
  "br",
  "strong",
  "em",
  "del",
  "code",
  "pre",
  "blockquote",
  "ul",
  "ol",
  "li",
  "hr",
  "table",
  "thead",
  "tbody",
  "tr",
  "th",
  "td",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "a",
];
function mentions(root: DocumentFragment) {
  const byAlias = new Map(model().sessions.map((s) => [s.alias, s]));
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const texts: Text[] = [];
  while (walker.nextNode()) {
    const node = walker.currentNode as Text;
    if (node.data.includes("@") && !node.parentElement?.closest("pre,code,a")) texts.push(node);
  }
  for (const node of texts) {
    const text = node.data;
    const fragment = document.createDocumentFragment();
    let pos = 0;
    for (const { alias, index } of roomMentions(text)) {
      const s = byAlias.get(alias);
      if (!s) continue;
      const button = document.createElement("button");
      button.type = "button";
      button.className = "mention-chip";
      button.dir = "ltr";
      button.dataset.inspectSession = s.id;
      button.style.setProperty("--agent-color", s.color);
      button.textContent = "@" + s.alias;
      fragment.append(text.slice(pos, index), button);
      pos = index + 1 + alias.length;
    }
    if (pos) {
      fragment.append(text.slice(pos));
      node.replaceWith(fragment);
    }
  }
}
export function paintProse(el: HTMLElement) {
  const text = el.textContent ?? "";
  const doc = DOMPurify.sanitize(preview.parse(text, { async: false }), {
    RETURN_DOM_FRAGMENT: true,
    ALLOWED_TAGS: tags,
    ALLOWED_ATTR: ["href", "start"],
    ALLOW_DATA_ATTR: false,
    ALLOW_ARIA_ATTR: false,
  });
  for (const a of doc.querySelectorAll("a")) {
    const href = a.getAttribute("href") ?? "";
    if (!/^https?:\/\//i.test(href)) {
      a.replaceWith(a.textContent ?? "");
      continue;
    }
    a.target = "_blank";
    a.rel = "noopener noreferrer";
  }
  formatReadingLayout(doc);
  for (const table of doc.querySelectorAll("table")) {
    const box = document.createElement("div");
    box.className = "prose-table";
    box.tabIndex = 0;
    table.replaceWith(box);
    box.append(table);
  }
  if (el.dataset.prose === "chat") mentions(doc);
  el.replaceChildren(doc);
  el.classList.add("prose");
  delete el.dataset.prose;
}
