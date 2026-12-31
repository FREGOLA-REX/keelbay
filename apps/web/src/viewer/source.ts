import { tr } from "../locale.js";

const highlightLimit = 200_000;
const numberedLines = 10_000;

// The Source tab and Copy share the entire decoded text, including any
// signature. Only a format parser may discard the leading UTF-8 BOM.
export function decodeSource(bytes: ArrayBuffer) {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw Error(tr("This file is not UTF-8. Download the original for review."));
  }
}

export async function renderCode(el: HTMLElement, text: string, lang: string, append = false) {
  const view = document.createElement("div");
  view.className = "code-view";
  const parts = text.split("\n", numberedLines + 1);
  if (text.length <= highlightLimit && parts.length <= numberedLines && !text.includes("\0")) {
    const { highlight } = await import("./highlight.js");
    view.innerHTML = await highlight(text, lang);
    // Shiki splits CRLF into lines. Restore the exact separators as DOM
    // text nodes, without passing those bytes back through the HTML parser.
    if (text.includes("\r\n")) {
      const lines = view.querySelectorAll("code > .line");
      if (parts.length === lines.length)
        parts.forEach((part, i) => {
          if (i + 1 < parts.length && part.endsWith("\r")) lines[i]!.append("\r");
        });
    }
  }
  if (!view.firstChild || view.textContent !== text) {
    const pre = document.createElement("pre");
    pre.className = "shiki plain";
    const code = document.createElement("code");
    if (parts.length > numberedLines) code.textContent = text;
    else for (const [i, part] of parts.entries()) {
      const line = document.createElement("span");
      line.className = "line";
      line.textContent = part;
      if (i) code.append("\n");
      code.append(line);
    }
    pre.append(code);
    view.replaceChildren(pre);
  }
  if (!append) el.replaceChildren();
  el.append(view);
}

export type SourceMatch = { start: number; end: number };

// renderCode preserves every code unit, including CRLF, even across Shiki
// tokens. Mark only the matching slices. Never rebuild or flatten the code.
export function revealMatch(stage: HTMLElement, { start, end }: SourceMatch) {
  const code = stage.querySelector(".code-view code");
  if (!code || start < 0 || end <= start || end > (code.textContent?.length ?? 0)) return;
  const walker = document.createTreeWalker(code, NodeFilter.SHOW_TEXT);
  const ranges: Range[] = [];
  let offset = 0;
  for (let node = walker.nextNode(); node && offset < end; node = walker.nextNode()) {
    const size = (node as Text).length;
    if (size && offset + size > start) {
      const range = new Range();
      range.setStart(node, Math.max(0, start - offset));
      range.setEnd(node, Math.min(size, end - offset));
      ranges.push(range);
    }
    offset += size;
  }
  for (const range of ranges) range.surroundContents(document.createElement("mark"));
  code.querySelector("mark")?.scrollIntoView({ block: "center", inline: "nearest" });
}
