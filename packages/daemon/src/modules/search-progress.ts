import { createHash, type Hash } from "node:crypto";
import { fingerprint } from "./catalog.js";
import { requireThat } from "./host.js";

// A grant or parent may disappear without the room being edited. Bind
// continuations to the exact prefix consumed, excluding the lookahead.
// Text/name searches count matches. Body scans count inspected slots.
export type RankedWindowCursor = {
  baseCursor?: string;
  slotOffset: number;
  rankIndex: number;
  windowStart?: number;
  windowHash?: string;
};

export type RankedWindowDocStamp = {
  key: string;
  text: string;
  revision?: number;
  hash?: string | null;
};

/**
 * Single-exit ranked-window integrity verifier & digest builder shared by
 * `file-content.ts` and `work-results.ts` (`W20B-DEFECT-01` + `W20B-DEFECT-03`):
 * - Uses observed `scannedSlot` as `windowEnd` on `continuingWindow` and enforces
 *   `scannedSlot >= wc.slotOffset` so vanished trailing non-doc slots trigger `stale_cursor`
 *   instead of returning `windowEnd > slotKeys.length`.
 * - Binds `endDigest` (all scanned slot identities in `[0, windowEnd)`, including non-doc/
 *   binary/unavailable slots) into `windowHash` so shifted non-doc slots trigger `stale_cursor`.
 * - Binds a SHA-256 content digest of each doc's `text` (instead of `text.length` alone)
 *   into `windowHash` so same-length filename/text swaps trigger `stale_cursor`.
 */
export function finalizeRankedWindow(opts: {
  wc: RankedWindowCursor;
  continuingWindow: boolean;
  transitioningFromRankedCursor: boolean;
  windowStart: number;
  windowEnd: number;
  scannedSlot: number;
  priorWindowHash: Hash;
  endWindowHash: Hash;
  docs: readonly RankedWindowDocStamp[];
  semanticRevision?: string;
}): { windowEnd: number; windowHash: string; windowEndDigest: string } {
  const {
    wc,
    continuingWindow,
    transitioningFromRankedCursor,
    windowStart,
    scannedSlot,
    priorWindowHash,
    endWindowHash,
    docs,
    semanticRevision,
  } = opts;
  const resolvedWindowEnd = continuingWindow ? scannedSlot : opts.windowEnd;
  const priorDigest = windowStart > 0 ? priorWindowHash.digest("hex") : null;
  if (transitioningFromRankedCursor) {
    const expectedTransition = fingerprint([priorDigest, wc.slotOffset, semanticRevision ?? null]).slice(0, 32);
    requireThat(scannedSlot >= wc.slotOffset && expectedTransition === wc.windowHash, "stale_cursor");
  }
  const endDigest = resolvedWindowEnd > 0 ? endWindowHash.digest("hex") : null;
  const windowHash = fingerprint([
    docs.map((d) => [
      d.key,
      createHash("sha256").update(d.text, "utf8").digest("hex").slice(0, 32),
      d.revision ?? 0,
      d.hash ?? null,
    ]),
    windowStart,
    resolvedWindowEnd,
    priorDigest,
    endDigest,
    semanticRevision ?? null,
  ]).slice(0, 32);
  const windowEndDigest = fingerprint([
    endDigest,
    resolvedWindowEnd,
    semanticRevision ?? null,
  ]).slice(0, 32);
  if (continuingWindow) {
    requireThat(scannedSlot >= wc.slotOffset && windowHash === wc.windowHash, "stale_cursor");
  }
  return { windowEnd: resolvedWindowEnd, windowHash, windowEndDigest };
}

/** Parse optional 2-part (`token.slotOffset`) or 5-part (`token.slotOffset.rankIndex.windowStart.windowHash`) cursor. */
export function parseRankedWindowCursor(cursor: string | undefined): RankedWindowCursor {
  if (!cursor) return { slotOffset: 0, rankIndex: 0 };
  const parts = cursor.split(".");
  if (parts.length === 2) {
    const [token, offset] = parts;
    const slotOffset = Number(offset);
    requireThat(
      cursor === token + "." + slotOffset && Number.isSafeInteger(slotOffset) && slotOffset > 0 && slotOffset <= 100000,
      "stale_cursor",
    );
    return { baseCursor: cursor, slotOffset, rankIndex: 0 };
  }
  requireThat(parts.length === 5, "stale_cursor");
  const [token, offset, rIdx, wStart, wHash] = parts;
  const slotOffset = Number(offset);
  const rankIndex = Number(rIdx);
  const windowStart = Number(wStart);
  requireThat(
    token &&
      wHash &&
      /^[0-9a-f]{16,64}$/.test(wHash) &&
      Number.isSafeInteger(slotOffset) &&
      slotOffset > 0 &&
      slotOffset <= 100000 &&
      Number.isSafeInteger(rankIndex) &&
      rankIndex >= 0 &&
      Number.isSafeInteger(windowStart) &&
      windowStart >= 0 &&
      windowStart <= slotOffset &&
      (rankIndex !== 0 || windowStart === 0) &&
      cursor === [token, slotOffset, rankIndex, windowStart, wHash].join("."),
    "stale_cursor",
  );
  return { baseCursor: `${token}.${slotOffset}`, slotOffset, rankIndex, windowStart, windowHash: wHash };
}

export function searchProgress<T>(cursor: string | undefined, key: (entry: T) => unknown) {
  const [token, offset] = cursor?.split(".") ?? [];
  const skip = offset ? Number(offset) : 0;
  if (cursor)
    requireThat(
      cursor === token + "." + skip && Number.isSafeInteger(skip) && skip > 0 && skip <= 100000,
      "stale_cursor",
    );
  const hash = createHash("sha256");
  let position = 0;
  let previous: string | undefined;
  function take(entry: T) {
    hash.update(JSON.stringify(key(entry)));
    if (++position === skip) previous = hash.copy().digest("hex");
    return position > skip;
  }
  function isPastSkip() {
    return position >= skip;
  }
  function nextCursor(policy: string, more: boolean) {
    if (cursor) requireThat(previous && token === fingerprint([policy, previous]), "stale_cursor");
    return more ? fingerprint([policy, hash.digest("hex")]) + "." + position : null;
  }
  function cursorFromPrefix(policy: string, priorKeys: unknown[], more: boolean) {
    if (cursor) requireThat(previous && token === fingerprint([policy, previous]), "stale_cursor");
    if (!more) return null;
    const h = createHash("sha256");
    for (const k of priorKeys) h.update(JSON.stringify(k));
    return fingerprint([policy, h.digest("hex")]) + "." + priorKeys.length;
  }
  function verifyPrefix(policy: string) {
    if (cursor) requireThat(previous && token === fingerprint([policy, previous]), "stale_cursor");
  }
  function snapshot() {
    return { position, skip, token, previous: previous ?? null };
  }
  return { take, isPastSkip, nextCursor, cursorFromPrefix, verifyPrefix, snapshot };
}
