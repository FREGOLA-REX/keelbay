import { language } from "../locale.js";
import mermaid from "mermaid";
import { escapeHtml } from "../format.js";

let initialized: string | undefined;
const sources = new WeakMap<HTMLElement, { text: string; render: number }>();
let seq = 0;

function init() {
  const theme = document.documentElement.dataset.theme ?? "light";
  if (initialized === theme) return;
  initialized = theme;
  const style = getComputedStyle(document.documentElement);
  const token = (name: string) => style.getPropertyValue("--" + name).trim();
  mermaid.initialize({
    startOnLoad: false,
    securityLevel: "strict",
    theme: "base",
    fontFamily: token("sans"),
    themeVariables: {
      darkMode: theme === "dark",
      background: token("panel"),
      primaryColor: token("orange-soft"),
      primaryBorderColor: token("orange"),
      primaryTextColor: token("ink"),
      secondaryColor: token("good-bg"),
      secondaryBorderColor: token("green"),
      tertiaryColor: token("info-bg"),
      tertiaryBorderColor: token("blue"),
      lineColor: token("muted"),
      edgeLabelBackground: token("panel"),
      clusterBkg: token("surface-subtle"),
      clusterBorder: token("line-strong"),
      textColor: token("ink"),
      noteBkgColor: token("warning-bg"),
      noteTextColor: token("warning"),
      noteBorderColor: token("ember"),
      fontSize: "0.875rem",
    },
  });
}

/** Renders a Mermaid diagram into `el`; a syntax error shows the message and the source instead. */
export async function renderDiagram(el: HTMLElement, source: string) {
  init();
  const render = ++seq;
  sources.set(el, { text: source, render });
  try {
    const { svg } = await mermaid.render(`keelbay-mmd-${render}`, source.trim());
    if (sources.get(el)?.render !== render) return;
    el.innerHTML = svg;
    el.classList.add("rendered");
  } catch (error) {
    if (sources.get(el)?.render !== render) return;
    el.innerHTML = `<p class="viewer-error">${language() === "zh-CN" ? "图表解析失败" : "Diagram has an error"} · ${escapeHtml(error instanceof Error ? error.message.split("\n")[0] : String(error))}</p><pre>${escapeHtml(source)}</pre>`;
  }
}

// Only repaint originals already opened in this viewer. A theme change
// must not acquire an attachment, issue a receipt or reopen a closed file.
window.addEventListener("keelbay-theme", () => {
  for (const box of document.querySelectorAll<HTMLElement>("#inspectorReaderPane :is(.md-diagram, .diagram-stage)")) {
    const original = sources.get(box);
    if (original) void renderDiagram(box, original.text);
  }
});
