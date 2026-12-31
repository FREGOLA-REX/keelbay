import { normalizeHanVariants, rankVisibleMaybeAsync, thenMap, type RetrievalIndex, type SearchDocument } from "./retrieval.js";
import type { SemanticChannels } from "./semantic.js";
import { isUtf8 } from "node:buffer";
import { MAX_ARTIFACT_BYTES } from "../artifacts.js";
import { requireThat } from "./host.js";
import { excerpt, identifierTerms, matchRange } from "./source-text.js";

// One request can always inspect a single valid original. Limit tiny files
// too. The cursor counts authorized slots, including failures and non-hits.
const windowSize = { files: 256, bytes: MAX_ARTIFACT_BYTES };

function passage(text: string, match: { start: number; end: number }) {
  let line = 1;
  for (let i = 0; i < match.start; i++) {
    if (text[i] === "\n" || (text[i] === "\r" && text[i + 1] !== "\n")) line++;
  }
  const start = Math.max(0, match.start - 50);
  const end = match.end + 70;
  const lead = (start ? "…" : "") + excerpt(text, match.start, start);
  return {
    line, match, matchInExcerpt: lead.length,
    excerpt: lead + excerpt(text, end, match.start) + (end < text.length ? "…" : ""),
  };
}

export const scanCounts = () => ({ checked: 0, unsupported: 0, unavailable: 0 });

// Reading is injected by the caller after its original-specific checks.
// Never keep file bytes or imply a read on behalf of the searching actor.
export function originalScan(query: string, substring = false) {
  requireThat(query, "query_required", 422);
  const q = query.toLowerCase();
  const exact = !substring && identifierTerms(q) !== undefined;
  let inspected = 0, bytes = 0;
  return {
    fits(size: number) {
      return inspected < windowSize.files && (!inspected || bytes + size <= windowSize.bytes);
    },
    read(count: ReturnType<typeof scanCounts>, size: number, load: () => Buffer | undefined) {
      inspected++;
      bytes += size;
      let data: Buffer | undefined;
      try {
        data = load();
      } catch (err) {
        // A missing or changed original is a gap, never a negative result.
        void err;
      }
      if (!data) {
        count.unavailable++;
        return;
      }
      if (!isUtf8(data) || data.includes(0) || data.subarray(0, 5).toString() === "%PDF-") {
        count.unsupported++;
        return;
      }
      count.checked++;
      return data.toString();
    },
    inspect(count: ReturnType<typeof scanCounts>, size: number, load: () => Buffer | undefined) {
      const text = this.read(count, size, load);
      if (text === undefined) return;
      const match = matchRange(text, q, exact);
      if (match) return passage(text, match);
    },
  };
}

// A ranked window advances by inspected originals, even if no match is
// returned. It never skips an unreturned hit because of a response limit.
export function rankOriginals<T>(
  documents: SearchDocument<T>[], query: string, channels?: SemanticChannels, index?: RetrievalIndex,
) {
  const sources = new Map(documents.map(d => [d.key, d.text]));
  return thenMap(rankVisibleMaybeAsync(documents, query, channels, { index }), ({ hits, ...ranking }) => {
    const ordered = [...hits].sort((a, b) => {
      // v1.1.1-check: Preserve `demotedTier` (e.g. historical/superseded work results) as top-most tier,
      // then exact/title/literal/identifier `priority`, then quantized integer score, then strict weak order on `key`.
      const tierDiff = (a.demotedTier ?? 0) - (b.demotedTier ?? 0);
      if (tierDiff !== 0) return tierDiff;
      const priDiff = (b.priority ?? 0) - (a.priority ?? 0);
      if (priDiff !== 0) return priDiff;
      const scoreA = Math.round((a.score ?? 0) * 1_000_000);
      const scoreB = Math.round((b.score ?? 0) * 1_000_000);
      if (scoreB !== scoreA) return scoreB - scoreA;
      return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
    });
    const results = ordered.map(({ key, value, offset, startByte, reason, score }) => {
      const text = sources.get(key)!;
      const normalizedText = normalizeHanVariants(text);
      const normalizedQuery = normalizeHanVariants(query).toLowerCase();
      const match = reason === "literal" ? matchRange(normalizedText, normalizedQuery, !!identifierTerms(normalizedQuery)) : undefined;
      const view = match ? passage(text, match) : { excerpt: excerpt(text, offset + 160, Math.max(0, offset - 60)) };
      return { key, score: Number((score ?? 0).toFixed(8)), value, passage: { ...view, reason, offset, startByte } };
    });
    return { results, ranking: { ...ranking, scope: "window" as const } };
  });
}
