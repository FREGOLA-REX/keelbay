import { documentText, scanMarkdown } from "./markdown.js";

export type TableSource = { format: "csv" | "tsv"; text: string };
export const MAX_TABLE_BLOCKS = 16;

export function delimitedKind(name: string, mime: string) {
  if (/\.(md|markdown|mdx)$/i.test(name) || mime === "text/markdown") return "markdown";
  if (/\.csv$/i.test(name) || mime === "text/csv") return "csv";
  if (/\.tsv$/i.test(name) || mime === "text/tab-separated-values") return "tsv";
}

// Use a stable, one-based position among explicitly labelled, closed
// blocks. A malformed table keeps its position. Never flatten old examples
// inside other fences or select a different block when parsing fails.
export function embeddedTables(raw: string) {
  const draft = documentText(raw);
  const blocks: TableSource[] = [];
  let truncated = false;
  if (!/(```|~~~)/.test(draft)) return { blocks, truncated };
  scanMarkdown(draft, {
    fenced(info, start, end) {
      const format = info.toLowerCase();
      if (format !== "csv" && format !== "tsv") return false;
      if (blocks.length === MAX_TABLE_BLOCKS) {
        truncated = true;
        return true;
      }
      blocks.push({ format, text: draft.slice(start, end) });
      return false;
    },
  });
  return { blocks, truncated };
}

// Both readers use the same parser. The Web loads it only on demand.
// Delimiter detection needs to ignore physical blank lines, but the
// decoder's skipEmptyLines also skips a quoted empty field. Distinguish
// them using the parser's record boundaries, even for multiline fields.
export function readTable(
  parse: typeof import("papaparse").parse,
  source: TableSource,
  mode: "embedded" | "auto" | "comma",
) {
  const { format, text } = source;
  const detected = format === "tsv" ? "\t" : mode === "embedded" ? "," :
    parse<string[]>(text, { preview: 1, skipEmptyLines: true }).meta.delimiter;
  const delimiter = format === "csv" && mode === "comma" ? "," : detected;
  const raw = documentText(text); // Parser cursors exclude the initial BOM.
  const records: string[][] = [];
  let start = 0;
  let valid = true;
  parse<string[]>(text, {
    delimiter,
    step({ data, errors, meta }) {
      if (errors.length) valid = false;
      if (data.length !== 1 || data[0] !== "" || raw[start] === '"') records.push(data);
      start = meta.cursor;
    },
  });
  const [header = [], ...rows] = records;
  return { header, rows, delimiter, detected, valid: valid && header.length > 0 && rows.every(row => row.length === header.length) };
}
