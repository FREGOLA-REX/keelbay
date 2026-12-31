/**
 * Oversized raw-paste / bulk-dump guard and minimal preceding-question extraction
 * aligned with RAQS `studio/src/agent/memory-backfill.ts`.
 *
 * Architectural invariants:
 * 1. Short messages (<= 4,000 chars) pass through 100% verbatim.
 * 2. Oversized messages collapse large CommonMark line-anchored fenced blocks (>800 chars)
 *    and contiguous runs of machine-generated log / CSV / JSON / stacktrace / repetitive lines
 *    (>=8 lines) in strictly linear O(N) time while preserving surrounding human instructions
 *    (never swallowing inline triple backticks or double-collapsing synthetic placeholders).
 * 3. Pure bulk dumps with <12 meaningful prose chars return `skipped_bulk_paste` so
 *    callers skip LLM invocation at 0 tokens; `omittedChars` never exceeds `originalChars`.
 * 4. Verbatim quote verification (`verifyQuote`) ALWAYS runs against the FULL untruncated original.
 * 5. Minimal preceding question extraction returns ONLY the final explicit `?`/`？`
 *    sentence (<= 240 chars) from the preceding non-revoked assistant reply (never code blocks or tables),
 *    preserving questions even when followed by closing remarks in the same paragraph.
 */

const USER_TEXT_VERBATIM_LIMIT = 4_000;
const USER_TEXT_HEAD_CHARS = 2_000;
const USER_TEXT_TAIL_CHARS = 2_000;
const FENCED_BLOCK_COLLAPSE_CHARS = 800;
const BULK_LINE_RUN_THRESHOLD = 8;
const REPETITIVE_SKELETON_THRESHOLD = 10;
const MIN_MEANINGFUL_PROSE_CHARS = 12;
const FALLBACK_QUESTION_MAX_CHARS = 240;

const OMITTED_PLACEHOLDER_RE = /^\[\.\.\. omitted [^\]]+ \.\.\.\]$/;

export type PasteGuardMode = "verbatim" | "guarded_prose" | "head_tail_trimmed" | "skipped_bulk_paste";

export type PasteGuardResult = {
  mode: PasteGuardMode;
  originalChars: number;
  keptChars: number;
  omittedChars: number;
  promptText: string;
};

type FenceOpen = { char: "`" | "~"; len: number };

function isOmittedPlaceholderLine(line: string): boolean {
  return OMITTED_PLACEHOLDER_RE.test(line.trim());
}

/**
 * CommonMark opening fence parser (strictly O(line.length), zero backtracking):
 * - 0..3 leading ASCII spaces
 * - >= 3 consecutive `` ` `` or `~`
 * - For backtick fences, info string MUST NOT contain any backtick (prevents inline ```` ```cmd``` ```` swallowing).
 */
function parseCommonMarkFenceOpen(rawLine: string): FenceOpen | null {
  const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
  let i = 0;
  while (i < line.length && i < 3 && line.charCodeAt(i) === 32) i += 1;
  if (i >= line.length) return null;
  const ch = line[i];
  if (ch !== "`" && ch !== "~") return null;
  let j = i;
  while (j < line.length && line[j] === ch) j += 1;
  const len = j - i;
  if (len < 3) return null;
  if (ch === "`" && line.indexOf("`", j) !== -1) return null;
  return { char: ch, len };
}

/** CommonMark closing fence parser (0..3 leading spaces, >= minLen same char, trailing spaces/tabs only). */
function isCommonMarkFenceClose(rawLine: string, fence: FenceOpen): boolean {
  const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
  let i = 0;
  while (i < line.length && i < 3 && line.charCodeAt(i) === 32) i += 1;
  let j = i;
  while (j < line.length && line[j] === fence.char) j += 1;
  if (j - i < fence.len) return false;
  while (j < line.length) {
    const code = line.charCodeAt(j);
    if (code !== 32 && code !== 9) return false;
    j += 1;
  }
  return true;
}

/**
 * Single linear O(N) line-oriented CommonMark fenced block pass shared by both
 * Pass 1 (`mode: "collapse"`) and `extractExplicitQuestionSentence` (`mode: "strip"`).
 */
function transformFencedBlocks(input: string, mode: "collapse" | "strip"): { text: string; omittedChars: number } {
  const lines = input.split("\n");
  const out: string[] = [];
  let omittedChars = 0;
  let i = 0;
  while (i < lines.length) {
    const open = parseCommonMarkFenceOpen(lines[i]!);
    if (!open) {
      out.push(lines[i]!);
      i += 1;
      continue;
    }
    let j = i + 1;
    let blockChars = lines[i]!.length;
    while (j < lines.length) {
      blockChars += 1 + lines[j]!.length;
      if (isCommonMarkFenceClose(lines[j]!, open)) {
        j += 1;
        break;
      }
      j += 1;
    }
    if (mode === "strip") {
      out.push("");
    } else if (blockChars > FENCED_BLOCK_COLLAPSE_CHARS) {
      omittedChars += blockChars;
      out.push("", `[... omitted ${blockChars} chars of fenced code/log block ...]`, "");
    } else {
      for (let k = i; k < j; k += 1) out.push(lines[k]!);
    }
    i = j;
  }
  return { text: out.join("\n"), omittedChars };
}

function lineSkeleton(line: string): string {
  return line.trim().replace(/\d+/g, "#").replace(/\s+/g, " ").slice(0, 28);
}

function isAsciiLetterOrUnderscore(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95;
}

function isWordChar(code: number): boolean {
  return isAsciiLetterOrUnderscore(code) || (code >= 48 && code <= 57);
}

function isKvKeyChar(code: number): boolean {
  return isWordChar(code) || code === 46 || code === 45; // '.' or '-'
}

function isWsOrComma(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13 || code === 12 || code === 11 || code === 44;
}

/**
 * Strictly linear O(L) single-pass key=value detector (replaces quadratic `\b[A-Za-z_][A-Za-z0-9_.-]*=[^\s,]+`).
 * Early-exits as soon as 3 valid `key=value` pairs are observed; every index is visited at most once forward and once backward.
 */
function hasAtLeastThreeKvPairs(line: string): boolean {
  const n = line.length;
  let pos = 0;
  let prevEnd = 0;
  let matches = 0;
  while (pos < n) {
    const eq = line.indexOf("=", pos);
    if (eq === -1) return false;
    // Value right side must start with a non-whitespace, non-comma char.
    let valEnd = eq + 1;
    while (valEnd < n && !isWsOrComma(line.charCodeAt(valEnd))) valEnd += 1;
    const hasVal = valEnd > eq + 1;
    if (hasVal && eq > prevEnd) {
      let keyStart = eq;
      while (keyStart > prevEnd && isKvKeyChar(line.charCodeAt(keyStart - 1))) keyStart -= 1;
      // Advance keyStart past any leading '.' or '-' so key starts at a valid word-boundary [A-Za-z_].
      while (keyStart < eq && !isAsciiLetterOrUnderscore(line.charCodeAt(keyStart))) keyStart += 1;
      if (
        keyStart < eq &&
        isAsciiLetterOrUnderscore(line.charCodeAt(keyStart)) &&
        (keyStart === 0 || !isWordChar(line.charCodeAt(keyStart - 1)))
      ) {
        matches += 1;
        if (matches >= 3) return true;
      }
    }
    prevEnd = valEnd;
    pos = valEnd;
  }
  return false;
}

function isBulkDataLine(line: string, repetitiveSkeletons: ReadonlySet<string>): boolean {
  const trimmed = line.trim();
  if (!trimmed) return false;
  if (isOmittedPlaceholderLine(trimmed)) return false;
  if (trimmed.length >= 20 && repetitiveSkeletons.has(lineSkeleton(trimmed))) return true;
  if (
    /^(?:\[?\d{4}[-/]\d{2}[-/]\d{2}[T ]\d{2}:\d{2}|\d{2}:\d{2}:\d{2}[.,]\d+|\[(?:INFO|WARN|WARNING|ERROR|DEBUG|TRACE|FATAL)\]|(?:INFO|WARN|WARNING|ERROR|DEBUG|TRACE|FATAL)[:\s|])/i.test(
      trimmed,
    )
  ) {
    return true;
  }
  if (/^(?:at\s+\S+\s+\(|File\s+"[^"]+",\s+line\s+\d+|Traceback\s+\(most recent call last\)|Caused by:)/i.test(trimmed)) {
    return true;
  }
  if ((trimmed.startsWith("{") && trimmed.endsWith("}")) || (trimmed.startsWith("[") && trimmed.endsWith("]"))) {
    return true;
  }
  const commaCols = trimmed.split(",").length;
  const tabCols = trimmed.split("\t").length;
  const pipeCols = trimmed.split("|").length;
  if ((commaCols >= 4 || tabCols >= 4 || pipeCols >= 4) && /\d/.test(trimmed)) {
    return true;
  }
  if (hasAtLeastThreeKvPairs(trimmed)) {
    return true;
  }
  return false;
}

export function guardUserTextForBackfill(userText: string): PasteGuardResult {
  const originalChars = userText.length;
  if (originalChars <= USER_TEXT_VERBATIM_LIMIT) {
    return {
      mode: "verbatim",
      originalChars,
      keptChars: originalChars,
      omittedChars: 0,
      promptText: userText,
    };
  }

  // Pass 1: collapse oversized CommonMark line-anchored fenced code/log blocks in linear O(N) time.
  const pass1 = transformFencedBlocks(userText, "collapse");
  let omittedChars = pass1.omittedChars;
  let text = pass1.text;

  // Pass 2: collapse contiguous runs of bulk machine-generated log / CSV / JSON / stacktrace / repetitive lines.
  const lines = text.split("\n");
  const skeletonCounts = new Map<string, number>();
  for (const line of lines) {
    const t = line.trim();
    if (t.length < 20 || isOmittedPlaceholderLine(t)) continue;
    const sk = lineSkeleton(t);
    skeletonCounts.set(sk, (skeletonCounts.get(sk) ?? 0) + 1);
  }
  const repetitiveSkeletons = new Set<string>(
    [...skeletonCounts.entries()].filter(([, count]) => count >= REPETITIVE_SKELETON_THRESHOLD).map(([sk]) => sk),
  );

  const keptLines: string[] = [];
  let i = 0;
  while (i < lines.length) {
    if (isBulkDataLine(lines[i]!, repetitiveSkeletons)) {
      let j = i;
      let runChars = 0;
      let nonEmpty = 0;
      while (j < lines.length && (lines[j]!.trim() === "" || isBulkDataLine(lines[j]!, repetitiveSkeletons))) {
        if (lines[j]!.trim() !== "") nonEmpty += 1;
        runChars += lines[j]!.length + (j + 1 < lines.length ? 1 : 0);
        j += 1;
      }
      if (nonEmpty >= BULK_LINE_RUN_THRESHOLD && runChars >= FENCED_BLOCK_COLLAPSE_CHARS) {
        omittedChars += runChars;
        keptLines.push(`[... omitted ${nonEmpty} lines (${runChars} chars) of pasted bulk log/table data ...]`);
        i = j;
        continue;
      }
    }
    keptLines.push(lines[i]!);
    i += 1;
  }
  text = keptLines.join("\n").replace(/\n{3,}/g, "\n\n").trim();

  const withoutPlaceholders = text
    .replace(/\[\.\.\. omitted [^\]]+ \.\.\.\]/g, "")
    .replace(/\s+/g, "")
    .trim();
  if (withoutPlaceholders.length < MIN_MEANINGFUL_PROSE_CHARS) {
    return {
      mode: "skipped_bulk_paste",
      originalChars,
      keptChars: 0,
      omittedChars: Math.min(originalChars, Math.max(omittedChars, originalChars - withoutPlaceholders.length)),
      promptText: "",
    };
  }

  let mode: PasteGuardMode = omittedChars > 0 ? "guarded_prose" : "verbatim";
  if (text.length > USER_TEXT_VERBATIM_LIMIT) {
    const head = text.slice(0, USER_TEXT_HEAD_CHARS).trimEnd();
    const tail = text.slice(-USER_TEXT_TAIL_CHARS).trimStart();
    const cut = Math.max(0, text.length - head.length - tail.length);
    omittedChars += cut;
    text = `${head}\n\n[... omitted ${cut} middle chars of long user message ...]\n\n${tail}`;
    mode = "head_tail_trimmed";
  }

  return {
    mode,
    originalChars,
    keptChars: text.length,
    omittedChars: Math.min(originalChars, omittedChars),
    promptText: text,
  };
}

const CLOSING_PUNCT = new Set(['"', "'", "”", "’", "）", ")", "]"]);
const HARD_SENTENCE_END = new Set(["。", "!", "！", ";", "；", "?", "？"]);

function splitParagraphClauses(para: string): string[] {
  const clauses: string[] = [];
  const n = para.length;
  let start = 0;
  let i = 0;
  while (i < n) {
    const ch = para[i]!;
    if (HARD_SENTENCE_END.has(ch)) {
      let end = i + 1;
      while (end < n && CLOSING_PUNCT.has(para[end]!)) end += 1;
      const clause = para.slice(start, end).trim();
      if (clause) clauses.push(clause);
      while (end < n && /\s/.test(para[end]!)) end += 1;
      start = end;
      i = end;
      continue;
    }
    if (ch === ".") {
      let end = i + 1;
      while (end < n && CLOSING_PUNCT.has(para[end]!)) end += 1;
      let next = end;
      while (next < n && /\s/.test(para[next]!)) next += 1;
      if (next > end && next < n && /[A-Z\u4e00-\u9fff"“「『(（]/.test(para[next]!)) {
        const clause = para.slice(start, end).trim();
        if (clause) clauses.push(clause);
        start = next;
        i = next;
        continue;
      }
    }
    i += 1;
  }
  if (start < n) {
    const tail = para.slice(start).trim();
    if (tail) clauses.push(tail);
  }
  return clauses;
}

/**
 * Extract ONLY the final concise explicit question sentence (`?` / `？`) from a preceding
 * assistant message, stripping CommonMark fenced code blocks, blockquotes, and markdown tables.
 */
export function extractExplicitQuestionSentence(raw: string): string | null {
  const stripped = transformFencedBlocks(raw, "strip")
    .text.split("\n")
    .filter((line) => {
      const t = line.trim();
      if (!t) return true;
      if (t.startsWith(">") || t.startsWith("|")) return false;
      return true;
    })
    .join("\n")
    .trim();
  if (!stripped) return null;
  const paragraphs = stripped
    .split(/\n{2,}/)
    .map((p) => p.replace(/\s+/g, " ").trim())
    .filter(Boolean);
  for (let p = paragraphs.length - 1; p >= 0; p -= 1) {
    const clauses = splitParagraphClauses(paragraphs[p]!);
    for (let c = clauses.length - 1; c >= 0; c -= 1) {
      const clause = clauses[c]!;
      if (/[?？]["'”’）)\]]*$/.test(clause) && clause.length >= 4) {
        return clause.length <= FALLBACK_QUESTION_MAX_CHARS
          ? clause
          : clause.slice(-FALLBACK_QUESTION_MAX_CHARS).trim();
      }
    }
  }
  return null;
}
