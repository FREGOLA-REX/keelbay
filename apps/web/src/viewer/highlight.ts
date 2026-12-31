import { createHighlighterCore, type HighlighterCore } from "shiki/core";
import { createJavaScriptRegexEngine } from "shiki/engine/javascript";
import { bundledLanguages } from "shiki/langs";
import roseDawn from "shiki/themes/rose-pine-dawn.mjs";
import rose from "shiki/themes/rose-pine.mjs";
import { escapeHtml } from "../format.js";

let highlighter: Promise<HighlighterCore> | undefined;

const COLOR_REPLACEMENTS = {
  "rose-pine-dawn": {
    "#9893a5": "#706a7d",
    "#d7827e": "#ab4847",
    "#56949f": "#326f7a",
    "#907aa9": "#755590",
    "#b4637a": "#a74e6b",
    "#797593": "#64617c",
    "#ea9d34": "#874c07",
  },
  "rose-pine": { "#6e6a86": "#a19bb6", "#31748f": "#60b0c9" },
} as const;

const core = () =>
  (highlighter ??= createHighlighterCore({ themes: [roseDawn, rose], langs: [], engine: createJavaScriptRegexEngine() }));

async function resolveLanguage(h: HighlighterCore, lang: string): Promise<string> {
  const id = lang.toLowerCase();
  const loader = (bundledLanguages as Record<string, (() => Promise<unknown>) | undefined>)[id];
  if (loader) {
    if (!h.getLoadedLanguages().includes(id)) await h.loadLanguage(loader as never);
    return id;
  }
  return "text";
}

/** Highlighted HTML for `code`; unknown languages fall back to plain text with the same layout. */
export async function highlight(code: string, lang: string) {
  const h = await core();
  const use = await resolveLanguage(h, lang);
  // These token colors need greater contrast against the workspace code
  // surface. Keep both variants in the same DOM so selection survives a switch.
  return h.codeToHtml(code, {
    lang: use,
    themes: { light: "rose-pine-dawn", dark: "rose-pine" },
    colorReplacements: COLOR_REPLACEMENTS,
  });
}

/** Chunked per-line syntax highlighting returning strictly escaped `<span>` HTML per line.
 * Supports light + dark theme CSS variables (`--shiki-dark`) so theme switches never re-tokenize. */
export async function highlightLines(lines: readonly string[], lang: string): Promise<string[]> {
  if (!lines.length) return [];
  const h = await core();
  const use = await resolveLanguage(h, lang);
  if (use === "text") return lines.map((line) => escapeHtml(line));
  const code = lines.join("\n");
  const { tokens } = h.codeToTokens(code, {
    lang: use,
    themes: { light: "rose-pine-dawn", dark: "rose-pine" },
    colorReplacements: COLOR_REPLACEMENTS,
  });
  return lines.map((raw, idx) => {
    const lineTokens = tokens[idx];
    if (!lineTokens || !lineTokens.length) return escapeHtml(raw);
    return lineTokens
      .map((tok) => {
        const text = escapeHtml(tok.content);
        const style = tok.htmlStyle;
        if (!style) return text;
        const attrs =
          typeof style === "string"
            ? style
            : Object.entries(style)
                .map(([k, v]) => `${k}:${v}`)
                .join(";");
        if (!attrs) return text;
        return `<span style="${escapeHtml(attrs)}">${text}</span>`;
      })
      .join("");
  });
}
