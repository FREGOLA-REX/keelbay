/**
 * Pure formatters for Delivery workbench review conclusions and objective subtitles.
 * Ensures structured JSON payloads (e.g. blind adjudication verdicts) render as
 * human-readable summaries instead of raw JSON fragments, preserves Markdown paragraph
 * breaks, and clips cleanly at sentence or line boundaries.
 */

export type StructuredSummaryRow = {
  label?: string;
  value: string;
};

export type ParsedJsonConclusion = {
  rows: StructuredSummaryRow[];
  rawPretty: string;
};

export type ProsePreviewResult = {
  paragraphs: string[];
  truncated: boolean;
};

export type ObjectivePreviewResult = {
  preview: string;
  truncated: boolean;
};

function stripInlineMarkdown(line: string): string {
  return line
    .replace(/\|[^|\n]*\|(?:[^|\n]*\|)*/g, " ")
    .replace(/^\s*#{1,6}\s+/u, "")
    .replace(/\*\*([^*\n]+)\*\*/gu, "$1")
    .replace(/__([^_\n]+)__/gu, "$1")
    .replace(/`([^`\n]+)`/gu, "$1")
    .replace(/[ \t]+/g, " ")
    .trim();
}

function isSentenceEndAt(text: string, idx: number): boolean {
  const ch = text[idx];
  if (!ch) return false;
  if ("。！？".includes(ch)) return true;
  if (ch === "!" || ch === "?") {
    const next = text[idx + 1];
    return !next || /[\s"'”’)\]]/.test(next);
  }
  if (ch === ".") {
    const prev = text[idx - 1] ?? "";
    const next = text[idx + 1] ?? "";
    // Never break decimals, versions, or file extensions like `1.1.1`, `14.8ms`, `cli.ts`.
    if (/[0-9]/.test(prev) && /[0-9]/.test(next)) return false;
    if (/[A-Za-z0-9_-]/.test(prev) && /[A-Za-z0-9]/.test(next)) return false;
    return !next || /[\s"'”’)\]]/.test(next);
  }
  return false;
}

function visualUnits(text: string): number {
  let units = 0;
  for (const ch of text) {
    units += /[\u2E80-\u9FFF\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFFEF]/.test(ch) ? 2 : 1;
  }
  return units;
}

function indexAtVisualLimit(text: string, maxUnits: number): number {
  let units = 0;
  let idx = 0;
  for (const ch of text) {
    const w = /[\u2E80-\u9FFF\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFFEF]/.test(ch) ? 2 : 1;
    if (units + w > maxUnits) return idx;
    units += w;
    idx += ch.length;
  }
  return text.length;
}

export function clipAtCleanBoundary(text: string, limit: number): { text: string; truncated: boolean } {
  const trimmed = text.trim();
  if (visualUnits(trimmed) <= limit) return { text: trimmed, truncated: false };
  const charLimit = Math.max(1, indexAtVisualLimit(trimmed, limit));

  const minSentence = Math.floor(charLimit * 0.42);
  for (let i = Math.min(charLimit - 1, trimmed.length - 1); i >= minSentence; i -= 1) {
    if (isSentenceEndAt(trimmed, i)) {
      const candidate = trimmed.slice(0, i + 1).trimEnd();
      if (candidate.length > 0) return { text: candidate, truncated: true };
    }
  }

  const minClause = Math.floor(charLimit * 0.55);
  for (let i = Math.min(charLimit - 1, trimmed.length - 1); i >= minClause; i -= 1) {
    if (/[；;，,：:、\n]/.test(trimmed[i]!)) {
      const candidate = trimmed.slice(0, i).replace(/[\s,，、:：;；·—-]+$/u, "").trimEnd();
      if (candidate.length > 0) return { text: `${candidate}…`, truncated: true };
    }
  }

  const minSpace = Math.floor(charLimit * 0.6);
  for (let i = Math.min(charLimit, trimmed.length - 1); i >= minSpace; i -= 1) {
    if (/\s/.test(trimmed[i]!)) {
      const candidate = trimmed.slice(0, i).replace(/[\s,，、:：;；·—-]+$/u, "").trimEnd();
      if (candidate.length > 0) return { text: `${candidate}…`, truncated: true };
    }
  }

  const hard = trimmed.slice(0, charLimit).replace(/[\s,，、:：;；·—-]+$/u, "").trimEnd();
  return { text: `${hard || trimmed.slice(0, charLimit)}…`, truncated: true };
}

function unwrapJsonCandidate(clean: string): string | null {
  const trimmed = clean.trim();
  if (!trimmed) return null;
  if ((trimmed.startsWith("{") && trimmed.endsWith("}")) || (trimmed.startsWith("[") && trimmed.endsWith("]"))) {
    return trimmed;
  }
  const fenced = /^```(?:json)?\s*\n([\s\S]+?)\n```$/i.exec(trimmed);
  if (fenced?.[1]) {
    const inner = fenced[1].trim();
    if ((inner.startsWith("{") && inner.endsWith("}")) || (inner.startsWith("[") && inner.endsWith("]"))) {
      return inner;
    }
  }
  return null;
}

function humanizeFieldKey(key: string): string {
  return key
    .replace(/[_-]+/g, " ")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^\w/, (c) => c.toUpperCase());
}

function formatEntryId(entry: string, zh: boolean): string {
  const m = /^cand[_-]([A-Za-z0-9]+)$/i.exec(entry.trim());
  if (m?.[1]) return zh ? `候选方案 ${m[1].toUpperCase()}` : `Candidate ${m[1].toUpperCase()}`;
  return entry.trim();
}

function asNonEmptyString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function pushUniqueRow(rows: StructuredSummaryRow[], label: string | undefined, value: string, maxLen = 180) {
  const cleaned = stripInlineMarkdown(value);
  if (!cleaned) return;
  const clipped = clipAtCleanBoundary(cleaned, maxLen).text;
  if (rows.some((r) => r.value === clipped && r.label === label)) return;
  rows.push(label ? { label, value: clipped } : { value: clipped });
}

export function parseStructuredJsonConclusion(clean: string, zh: boolean): ParsedJsonConclusion | null {
  const candidate = unwrapJsonCandidate(clean);
  if (!candidate) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(candidate);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;

  const rawPretty = JSON.stringify(parsed, null, 2);
  const rows: StructuredSummaryRow[] = [];

  if (Array.isArray(parsed)) {
    const items = parsed
      .slice(0, 3)
      .map((item) => {
        if (typeof item === "string") return item.trim();
        if (item && typeof item === "object") {
          const rec = item as Record<string, unknown>;
          return asNonEmptyString(rec.summary) || asNonEmptyString(rec.title) || asNonEmptyString(rec.reason) || asNonEmptyString(rec.message);
        }
        return "";
      })
      .filter(Boolean);
    for (const item of items) pushUniqueRow(rows, undefined, item, 150);
    if (!rows.length) {
      pushUniqueRow(rows, zh ? "结构化条目" : "Structured items", zh ? `共 ${parsed.length} 项记录` : `${parsed.length} structured entries`, 120);
    }
    return { rows, rawPretty };
  }

  const obj = parsed as Record<string, unknown>;

  // 1) Blind adjudication / verdict packet (`{ verdict: { winner, ranking, reasons }, ... }`)
  const verdictObj = obj.verdict && typeof obj.verdict === "object" && !Array.isArray(obj.verdict)
    ? (obj.verdict as Record<string, unknown>)
    : undefined;
  const winnerRaw = asNonEmptyString(verdictObj?.winner) || asNonEmptyString(obj.winner);
  if (winnerRaw) {
    pushUniqueRow(rows, zh ? "评审结论" : "Winner", formatEntryId(winnerRaw, zh), 80);
  }
  const reasonsRaw =
    asNonEmptyString(verdictObj?.reasons) ||
    asNonEmptyString(verdictObj?.summary) ||
    asNonEmptyString(obj.reasons) ||
    asNonEmptyString(obj.rationale);
  if (reasonsRaw) {
    pushUniqueRow(rows, zh ? "关键依据" : "Rationale", reasonsRaw, 180);
  }

  const rankingArr = Array.isArray(verdictObj?.ranking)
    ? verdictObj!.ranking
    : Array.isArray(obj.ranking)
      ? obj.ranking
      : undefined;
  if (rankingArr?.length) {
    const topRank =
      rankingArr.find((r): r is Record<string, unknown> => Boolean(r && typeof r === "object" && (r as Record<string, unknown>).rank === 1)) ??
      (rankingArr[0] && typeof rankingArr[0] === "object" ? (rankingArr[0] as Record<string, unknown>) : undefined);
    if (topRank) {
      const supported = asNonEmptyString(topRank.supported);
      const problems = asNonEmptyString(topRank.problems);
      if (supported) pushUniqueRow(rows, zh ? "已验证依据" : "Verified strengths", supported, 160);
      if (problems && !/^(none|no issues|n\/a|无)$/i.test(problems)) {
        pushUniqueRow(rows, zh ? "已知限制" : "Limitations", problems, 150);
      }
    }
  }

  // 2) Standard review / audit fields
  const priorityFields: Array<[string, string, string]> = [
    ["summary", "Summary", "结论摘要"],
    ["conclusion", "Conclusion", "复核结论"],
    ["decision", "Decision", "评审决定"],
    ["recommendation", "Recommendation", "建议动作"],
    ["limitations", "Limitations", "限制说明"],
    ["risks", "Risks", "风险提示"],
    ["teamRule", "Team rule", "沉淀规则"],
    ["note", "Note", "备注"],
    ["notes", "Notes", "补充说明"],
  ];
  for (const [key, enLabel, zhLabel] of priorityFields) {
    if (rows.length >= 4) break;
    const val = obj[key];
    if (typeof val === "string" && val.trim()) {
      pushUniqueRow(rows, zh ? zhLabel : enLabel, val, 170);
    } else if (Array.isArray(val) && val.length > 0) {
      const joined = val.map((x) => (typeof x === "string" ? x.trim() : "")).filter(Boolean).slice(0, 2).join(zh ? "；" : "; ");
      if (joined) pushUniqueRow(rows, zh ? zhLabel : enLabel, joined, 170);
    }
  }

  if (rows.length < 4 && Array.isArray(obj.findings)) {
    const count = obj.findings.length;
    const firstSummary = obj.findings[0] && typeof obj.findings[0] === "object"
      ? asNonEmptyString((obj.findings[0] as Record<string, unknown>).summary)
      : "";
    pushUniqueRow(
      rows,
      zh ? "核查结果" : "Findings",
      count === 0
        ? (zh ? "未发现阻塞性缺陷" : "No blocking findings")
        : firstSummary
          ? (zh ? `发现 ${count} 项：${firstSummary}` : `${count} finding(s): ${firstSummary}`)
          : (zh ? `共 ${count} 项记录` : `${count} finding(s)`),
      170,
    );
  }

  if (rows.length < 4 && typeof obj.clean === "boolean") {
    pushUniqueRow(
      rows,
      zh ? "复核状态" : "Status",
      obj.clean ? (zh ? "检查通过（无缺陷）" : "Clean (no defects)") : (zh ? "存在待处理项" : "Needs attention"),
      80,
    );
  }

  // 3) Generic scalar fallback if none of the recognized review fields matched
  if (!rows.length) {
    for (const [k, v] of Object.entries(obj)) {
      if (rows.length >= 4) break;
      if (typeof v === "string" && v.trim()) {
        pushUniqueRow(rows, humanizeFieldKey(k), v, 150);
      } else if (typeof v === "number" || typeof v === "boolean") {
        pushUniqueRow(rows, humanizeFieldKey(k), String(v), 80);
      }
    }
  }

  if (!rows.length) {
    const keyCount = Object.keys(obj).length;
    pushUniqueRow(
      rows,
      zh ? "结构化记录" : "Structured record",
      zh ? `包含 ${keyCount} 个字段，展开下方可查看完整内容` : `${keyCount} fields — expand below to inspect full payload`,
      120,
    );
  }

  return { rows: rows.slice(0, 4), rawPretty };
}

export function formatProseConclusion(clean: string, limit = 260): ProsePreviewResult {
  const normalized = clean.replace(/\r\n?/g, "\n").trim();
  if (!normalized) return { paragraphs: [], truncated: false };

  // Split into readable blocks while preserving intentional list lines and paragraph breaks.
  const rawLines = normalized.split("\n");
  const blocks: string[] = [];
  let current: string[] = [];

  const flushCurrent = () => {
    if (!current.length) return;
    const joined = stripInlineMarkdown(current.join(" "));
    if (joined) blocks.push(joined);
    current = [];
  };

  for (const rawLine of rawLines) {
    const line = rawLine.trim();
    if (!line) {
      flushCurrent();
      continue;
    }
    if (/^```/.test(line)) {
      flushCurrent();
      continue;
    }
    const bulletMatch = /^(?:[-*+•]|\d+[.)])\s+(.+)$/.exec(line);
    if (bulletMatch?.[1]) {
      flushCurrent();
      const itemText = stripInlineMarkdown(bulletMatch[1]);
      if (itemText) blocks.push(`• ${itemText}`);
      continue;
    }
    if (/^#{1,6}\s+/.test(line)) {
      flushCurrent();
      const heading = stripInlineMarkdown(line);
      if (heading) blocks.push(heading);
      continue;
    }
    current.push(line);
  }
  flushCurrent();

  if (!blocks.length) return { paragraphs: [], truncated: false };

  const out: string[] = [];
  let used = 0;
  let truncated = false;
  const MAX_BLOCKS = 4;

  for (let i = 0; i < blocks.length; i += 1) {
    const block = blocks[i]!;
    const blockUnits = visualUnits(block);
    if (out.length >= MAX_BLOCKS) {
      truncated = true;
      break;
    }
    const remaining = limit - used;
    if (blockUnits <= remaining) {
      out.push(block);
      used += blockUnits + 2;
      continue;
    }
    if (out.length === 0) {
      const clipped = clipAtCleanBoundary(block, limit);
      out.push(clipped.text);
      truncated = clipped.truncated || blocks.length > 1;
      break;
    }
    if (remaining >= 72) {
      const clipped = clipAtCleanBoundary(block, remaining);
      if (visualUnits(clipped.text) >= 24) out.push(clipped.text);
    }
    truncated = true;
    break;
  }

  return { paragraphs: out, truncated };
}

export function formatObjectivePreview(fullObjective: string, limit = 136): ObjectivePreviewResult {
  const clean = stripInlineMarkdown(fullObjective.replace(/\r\n?/g, "\n").replace(/\n+/g, " "));
  if (!clean) return { preview: "", truncated: false };
  if (visualUnits(clean) <= limit) return { preview: clean, truncated: false };
  const clipped = clipAtCleanBoundary(clean, limit);
  return { preview: clipped.text, truncated: true };
}

/**
 * Single-exit plain-text excerpt formatter for Delivery cards & Ask Aside citations.
 * Summarizes structured JSON payloads instead of dumping raw braces, strips Markdown
 * table/heading noise, and clips cleanly at sentence or clause boundaries.
 */
export function formatReadableExcerpt(raw: string | undefined, zh: boolean, limit = 220): string {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return "";
  const structured = parseStructuredJsonConclusion(trimmed, zh);
  if (structured) {
    const joined = structured.rows
      .map((r) => (r.label ? (zh ? `${r.label}：${r.value}` : `${r.label}: ${r.value}`) : r.value))
      .join(zh ? "；" : " · ");
    return clipAtCleanBoundary(joined, limit).text;
  }
  const prose = formatProseConclusion(trimmed, limit);
  if (!prose.paragraphs.length) return "";
  const flat = prose.paragraphs.map((p) => p.replace(/^•\s+/, "")).join(" ");
  return clipAtCleanBoundary(flat, limit).text;
}
