/**
 * Single authoritative Work display title derivation (`ux-check` / `D3-1` / `D3-2`),
 * shared across daemon (`workTitles` / `WorkSummary` / headlines) and web UI (`chat` / `delivery` / `sidebar`).
 *
 * Rules:
 * 1. Explicit non-empty `title` always wins (whitespace collapsed, clamped gracefully if excessive).
 * 2. Otherwise inspect `objective`:
 *    - Take the first non-empty line and strip leading Markdown heading/list markers (`#`, `-`, `*`).
 *    - Extract the first complete sentence/clause ending at a natural stop (`。`, `！`, `？`, `；`,
 *      or ASCII `.`/`!`/`?`/`;` followed by whitespace or end-of-string — never breaking decimal numbers
 *      or versions like `v1.1.0` or `1.5kg`).
 *    - Only if that first sentence exceeds the visual-width budget (`maxUnits`, default 64 where
 *      fullwidth/CJK counts as 2 units and ASCII as 1 — up to ~32 CJK chars or 64 Latin chars),
 *      truncate cleanly on a natural word/clause boundary and append `…`.
 */

function isWideCodePoint(cp: number): boolean {
  return (
    (cp >= 0x1100 && cp <= 0x115f) ||
    (cp >= 0x2e80 && cp <= 0xa4cf && cp !== 0x303f) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe10 && cp <= 0xfe6f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  );
}

function charUnits(ch: string): number {
  const cp = ch.codePointAt(0) ?? 0;
  return isWideCodePoint(cp) ? 2 : 1;
}

function isSentenceStop(chars: readonly string[], index: number): boolean {
  const ch = chars[index]!;
  if (ch === "。" || ch === "！" || ch === "？" || ch === "；") return true;
  if (ch === "." || ch === "!" || ch === "?" || ch === ";") {
    const next = chars[index + 1];
    // Never break decimals/versions/filenames like `1.5kg`, `v1.1.0`, `cli.ts`.
    if (next === undefined || /\s/u.test(next)) return true;
  }
  return false;
}

function isSoftBoundary(ch: string): boolean {
  return /\s/u.test(ch) || ch === "," || ch === "，" || ch === "、" || ch === ":" || ch === "：" || ch === "·" || ch === "—" || ch === "/";
}

function stripLeadingMarkdownPrefix(line: string): string {
  let s = line.trim();
  // Strip heading hashes (`# `, `## `) or unordered list marker (`- `, `* `) iteratively if present.
  while (s.startsWith("#")) {
    const rest = s.replace(/^#+\s*/u, "");
    if (rest === s) break;
    s = rest;
  }
  if (/^[-*•]\s+/u.test(s)) s = s.replace(/^[-*•]\s+/u, "");
  return s.replace(/\s+/gu, " ").trim();
}

function clampCleanly(text: string, maxUnits: number): string {
  const chars = Array.from(text);
  let totalUnits = 0;
  for (const ch of chars) totalUnits += charUnits(ch);
  if (totalUnits <= maxUnits) return text;

  const minUnits = Math.floor(maxUnits * 0.55);
  let units = 0;
  let hardCut = 0;
  let lastSoftCut = -1;
  for (let i = 0; i < chars.length; i += 1) {
    const ch = chars[i]!;
    const w = charUnits(ch);
    if (units + w > maxUnits - 1) break;
    units += w;
    hardCut = i + 1;
    if (units >= minUnits && isSoftBoundary(ch)) {
      lastSoftCut = i;
    }
  }

  let cut = lastSoftCut > 0 ? lastSoftCut : hardCut;
  // Avoid chopping an ASCII word/number in half when there is a nearby space before `cut`.
  if (cut < chars.length && /[A-Za-z0-9]/u.test(chars[cut - 1] ?? "") && /[A-Za-z0-9]/u.test(chars[cut] ?? "")) {
    for (let j = cut - 1; j > 0; j -= 1) {
      if (isSoftBoundary(chars[j]!)) {
        cut = j;
        break;
      }
    }
  }
  let trimmed = chars
    .slice(0, Math.max(1, cut))
    .join("")
    .replace(/[\s,，、:：;；·—-]+$/u, "")
    .trim();
  // Avoid leaving a dangling connector word like `"and…"` / `"with…"` / `"与…"` (`BT-UX-02`).
  const withoutDangling = trimmed
    .replace(/(?:\s+(?:and|or|for|to|of|with|in|on|the|a|an|by|from|at|as|vs\.?))+$/iu, "")
    .replace(/[与和及的]+$/u, "")
    .replace(/[\s,，、:：;；·—-]+$/u, "")
    .trim();
  if (withoutDangling.length >= Math.min(8, Math.floor(trimmed.length * 0.5))) {
    trimmed = withoutDangling;
  }
  return `${trimmed || chars.slice(0, Math.max(1, hardCut)).join("")}…`;
}

export function workDisplayTitle(
  work: { title?: string | null; objective?: string | null },
  maxUnits = 64,
): string {
  const explicit = (work.title ?? "").replace(/\s+/gu, " ").trim();
  if (explicit) return clampCleanly(explicit, maxUnits);

  const raw = work.objective ?? "";
  const firstLine =
    raw
      .split(/\r?\n/u)
      .map(stripLeadingMarkdownPrefix)
      .find((l) => l.length > 0) ?? "";
  if (!firstLine) return "";

  const chars = Array.from(firstLine);
  let sentence = firstLine;
  for (let i = 0; i < chars.length; i += 1) {
    if (isSentenceStop(chars, i)) {
      const candidate = chars.slice(0, i).join("").trim();
      if (candidate.length > 0) {
        sentence = candidate;
        break;
      }
    }
  }

  return clampCleanly(sentence, maxUnits);
}
