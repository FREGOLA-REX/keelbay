import { createHash } from "node:crypto";
import { requireThat } from "./host.js";

// A mixed letter/digit code activates identifier boundaries for the literal
// query. Keep all numbered terms so memory can detect ambiguous topic hints.
export function identifierTerms(lowerQuery: string) {
  const numbered = lowerQuery.match(/[a-z0-9_]+(?:[-./][a-z0-9_]+)*/g)?.filter((part) => /[0-9]/.test(part));
  return numbered?.some((part) => /[a-z]/.test(part)) ? numbered : undefined;
}

const word = /[a-z0-9_]/i;
const separator = /[-./]/;

function joined(text: string, edge: number) {
  const left = text[edge - 1] ?? "";
  const right = text[edge] ?? "";
  // A separator can fall on either side of the match, as in "A17." inside "A17.2".
  return (
    (word.test(left) && word.test(right)) ||
    (word.test(left) && separator.test(right) && word.test(text[edge + 1] ?? "")) ||
    (word.test(right) && separator.test(left) && word.test(text[edge - 2] ?? ""))
  );
}

export function identifierIndex(text: string, phrase: string) {
  for (let start = text.indexOf(phrase); start >= 0; start = text.indexOf(phrase, start + 1)) {
    if (!joined(text, start) && !joined(text, start + phrase.length)) return start;
  }
  return -1;
}

// The viewer and excerpts both address the unmodified UTF-16 source.
// A lowercased character can expand (İ → i + combining dot). Map both
// boundaries to whole source characters, including matches inside one.
export function matchRange(original: string, lowerQuery: string, exact: boolean) {
  if (!lowerQuery) return { start: 0, end: 0 };
  const lower = original.toLowerCase();
  const at = exact ? identifierIndex(lower, lowerQuery) : lower.indexOf(lowerQuery);
  if (at < 0) return;
  const until = at + lowerQuery.length;
  if (lower.length === original.length)
    return {
      start: insidePair(original, at) ? at - 1 : at,
      end: insidePair(original, until) ? until + 1 : until,
    };

  let start = 0, end = 0, position = 0;
  for (const ch of original) {
    position += ch.toLowerCase().length;
    end += ch.length;
    if (position <= at) start = end;
    if (position >= until) return { start, end };
  }
}

export function matchOffset(original: string, lowerQuery: string, exact: boolean) {
  return matchRange(original, lowerQuery, exact)?.start ?? -1;
}

export function quoteNotice(items: readonly { partialQuote?: true }[]) {
  return items.some((item) => item.partialQuote)
    ? ["A partialQuote omits the middle of its source. Read every page with keelbay_read before relying on it. For work, use the refs supplied for this assignment. Cite the record in plain language, never paste access refs into the result."]
    : [];
}

// Text offsets on the wire count UTF-16 code units. Evidence covers the
// returned UTF-8 bytes, never a synthetic replacement for half a character.
function insidePair(text: string, offset: number) {
  return (
    offset > 0 &&
    offset < text.length &&
    (text.charCodeAt(offset) & 0xfc00) === 0xdc00 &&
    (text.charCodeAt(offset - 1) & 0xfc00) === 0xd800
  );
}

export function excerpt(text: string, end: number, start = 0) {
  return text.slice(insidePair(text, start) ? start + 1 : start, insidePair(text, end) ? end - 1 : end);
}

export function originalDigest(text: string) {
  return { hash: createHash("sha256").update(text).digest("hex"), total: Buffer.byteLength(text) };
}

// Native clients may spill a long MCP result to a local path and then
// request filesystem access to keep reading. Bound the escaped wire text
// before recording coverage. Every nextOffset still addresses the original.
const nativePageBytes = 5600;
export function originalPage(text: string, offset: number, size: number, native = false) {
  requireThat(offset >= 0 && offset <= text.length && !insidePair(text, offset), "invalid_offset", 422);
  let part = excerpt(text, offset + size, offset);
  if (native && Buffer.byteLength(JSON.stringify(part)) > nativePageBytes) {
    let low = 0, high = part.length;
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      if (Buffer.byteLength(JSON.stringify(excerpt(part, middle))) <= nativePageBytes) low = middle;
      else high = middle - 1;
    }
    part = excerpt(part, low);
  }
  const next = offset + part.length;
  const start = Buffer.byteLength(text.slice(0, offset));
  return {
    page: { text: part, nextOffset: next < text.length ? next : null },
    receipt: {
      ...originalDigest(text),
      start,
      end: start + Buffer.byteLength(part),
    },
  };
}
