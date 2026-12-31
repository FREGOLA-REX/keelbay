import { createHash } from "node:crypto";
import type { Host } from "./host.js";
import type { Entry } from "./history-page.js";
import { thenMap, type RetrievalIndex, type SearchDocument } from "./retrieval.js";
import type { SemanticChannels } from "./semantic.js";
import { originalScan, rankOriginals, scanCounts } from "./original-search.js";
import { compactCoverageSources, summarizeCoverage, HISTORY_PAGE_WIRE_BUDGET_BYTES, PLACEHOLDER_CURSOR } from "./history-contract.js";
import { finalizeRankedWindow, type RankedWindowCursor } from "./search-progress.js";

const CURSOR_RESERVE_BYTES = 256;

export function fileContentPage(
  entries: Generator<Entry, void>,
  sources: string[],
  query: string,
  substring: boolean,
  limit: number,
  take: (entry: Entry) => boolean,
  read: NonNullable<Host["artifactBytes"]>,
  ranked?: {
    channels?: SemanticChannels;
    byName: boolean;
    index?: RetrievalIndex;
    windowCursor?: RankedWindowCursor;
    wireBudgetBytes?: number;
    recheck?: (entry: Entry) => boolean;
    priorPrefixDigest?: () => string | null;
    verifyBaseCursor?: () => void;
    semanticRevision?: string;
    noticeText?: string;
  },
  literalWireBudgetBytes = HISTORY_PAGE_WIRE_BUDGET_BYTES,
  isPastSkip?: () => boolean,
  literalNoticeText?: string,
  entryKey: (entry: Entry) => unknown = (e) => [e.source, e.key, e.attachmentOffset, e.original?.id],
) {
  const scan = originalScan(query, substring);
  const stats = new Map(sources.map(source => [
    source, { source, state: ranked?.byName ? "attachmentName" : "attachmentText", ...scanCounts() },
  ]));
  type FileMatch = Pick<
    Entry,
    "ref" | "kind" | "role" | "source" | "messageId" | "revision" | "time" | "relatedAcceptance" | "attachment" | "attachmentOffset"
  > & Record<string, unknown>;
  const matches: FileMatch[] = [];
  const docs: SearchDocument<Entry>[] = [];
  const parents = new Set<string>();
  const slotKeys: unknown[] = [];
  const matchSlotEndIndex: number[] = [];
  const matchRankIndex: number[] = [];
  const matchParents: string[][] = [];
  const takeSlot = (entry: Entry) => {
    const taken = take(entry);
    slotKeys.push(entryKey(entry));
    return taken;
  };
  const wireBudget = ranked?.wireBudgetBytes ?? literalWireBudgetBytes;
  const noticeText = ranked?.noticeText ?? literalNoticeText ?? "";
  let more = false;
  const envelopeBytes = (nextMatches: FileMatch[], ranking?: unknown) => {
    const rawCoverage = [...stats.values()];
    const measure = (cov: any[], extra?: Record<string, unknown>) =>
      Buffer.byteLength(
        JSON.stringify({
          matches: nextMatches,
          nextCursor: PLACEHOLDER_CURSOR,
          coverage: cov,
          ...(extra ?? {}),
          ...(noticeText ? { notice: noticeText } : {}),
          ...(ranking !== undefined ? { ranking } : {}),
          truncatedByBudget: true,
        }),
        "utf8",
      ) + 32;
    const rawBytes = measure(rawCoverage);
    if (rawBytes <= wireBudget || rawCoverage.length <= 1) return rawBytes;
    // Reserve a resumable summary here. The final projection fills any
    // spare bytes with authorized gap details after choosing the actual hits.
    const statsForWire = summarizeCoverage(rawCoverage, "", limit);
    const summary = compactCoverageSources(rawCoverage, statsForWire, 0);
    return measure([], { sourceSummary: summary.sourceSummary, scan: statsForWire.scan });
  };

  if (ranked) {
    const wc = ranked.windowCursor ?? { slotOffset: 0, rankIndex: 0 };
    const continuingWindow = wc.rankIndex > 0 && wc.windowStart !== undefined && !!wc.windowHash;
    const transitioningFromRankedCursor = !continuingWindow && Boolean(wc.windowHash && wc.slotOffset > 0);
    let scannedSlot = 0;
    const windowStart = continuingWindow ? wc.windowStart! : wc.slotOffset;
    let windowEnd = continuingWindow ? wc.slotOffset : wc.slotOffset;
    let hasMoreSlots = false;
    const priorWindowHash = createHash("sha256");
    const endWindowHash = createHash("sha256");

    for (const entry of entries) {
      const { original, attachment, attachmentOffset } = entry;
      const size = attachment?.byteSize ?? 0;
      const slotIdentity = JSON.stringify([entry.source, entry.key, attachmentOffset, original?.id ?? null]);
      if (continuingWindow) {
        if (scannedSlot < windowStart) {
          takeSlot(entry);
          priorWindowHash.update(slotIdentity);
          endWindowHash.update(slotIdentity);
          scannedSlot++;
          continue;
        }
        if (scannedSlot >= wc.slotOffset) {
          hasMoreSlots = true;
          break;
        }
        takeSlot(entry);
        endWindowHash.update(slotIdentity);
        scannedSlot++;
      } else {
        if (isPastSkip && !isPastSkip()) {
          takeSlot(entry);
          priorWindowHash.update(slotIdentity);
          endWindowHash.update(slotIdentity);
          scannedSlot++;
          continue;
        }
        if (docs.length >= limit || !scan.fits(size)) {
          hasMoreSlots = true;
          break;
        }
        if (!takeSlot(entry)) {
          priorWindowHash.update(slotIdentity);
          endWindowHash.update(slotIdentity);
          scannedSlot++;
          continue;
        }
        endWindowHash.update(slotIdentity);
        scannedSlot++;
        windowEnd = scannedSlot;
      }
      const counts = stats.get(entry.source)!;
      const text = ranked.byName ? attachment?.name : scan.read(counts, size, () => original && read(original));
      if (ranked.byName) text === undefined ? counts.unavailable++ : counts.checked++;
      if (text !== undefined) {
        docs.push({ key: JSON.stringify([entry.source, entry.key, attachmentOffset]), value: entry, text });
      }
    }
    // Verify 2-part base cursor BEFORE transitioning to a 5-part continuation cursor (prevents stale_cursor bypass).
    ranked.verifyBaseCursor?.();
    const { windowEnd: resolvedWindowEnd, windowHash, windowEndDigest } = finalizeRankedWindow({
      wc,
      continuingWindow,
      transitioningFromRankedCursor,
      windowStart,
      windowEnd,
      scannedSlot,
      priorWindowHash,
      endWindowHash,
      docs: docs.map((d) => ({
        key: d.key,
        text: d.text,
        revision: d.value.revision ?? 0,
        hash: d.value.original?.hash ?? null,
      })),
      semanticRevision: ranked.semanticRevision,
    });
    windowEnd = resolvedWindowEnd;
    return thenMap(rankOriginals(docs, query, ranked.channels, ranked.index), ({ results, ranking }) => {
      let nextRankIdx = continuingWindow ? wc.rankIndex : 0;
      let stoppedByBudget = false;
      const startIdx = nextRankIdx;
      for (let i = startIdx; i < results.length; i++) {
        const { value: entry, passage } = results[i]!;
        // Live authorization recheck BEFORE emitting or recording reads (never leak revoked items or advance reads falsely).
        if (ranked.recheck && !ranked.recheck(entry)) {
          nextRankIdx = i + 1;
          continue;
        }
        const { ref, kind, role, source, messageId, revision, time, relatedAcceptance, attachment, attachmentOffset } = entry;
        const hit: FileMatch = {
          ref, kind, role, source, messageId, revision, time, relatedAcceptance,
          attachment, attachmentOffset, ...passage,
        };
        if (matches.length > 0 && envelopeBytes([...matches, hit], ranking) > wireBudget) {
          stoppedByBudget = true;
          nextRankIdx = i;
          break;
        }
        for (const p of entry.parents) parents.add(p);
        matches.push(hit);
        matchRankIndex.push(i);
        matchParents.push(entry.parents);
        nextRankIdx = i + 1;
      }
      const rankedContinuation = stoppedByBudget
        ? { slotOffset: windowEnd, rankIndex: nextRankIdx, windowStart, windowHash }
        : undefined;
      more = stoppedByBudget || hasMoreSlots;
      return {
        matches,
        coverage: [...stats.values()],
        parents,
        matchParents,
        slotKeys,
        matchRankIndex,
        more,
        ranking,
        windowStart,
        windowEnd,
        windowHash,
        windowEndDigest,
        hasMoreSlots,
        rankedContinuation,
        ...(stoppedByBudget ? { truncatedByBudget: true as const } : {}),
      };
    });
  }

  let stoppedByBudget = false;
  for (const entry of entries) {
    const { original, attachment, attachmentOffset } = entry;
    const size = attachment?.byteSize ?? 0;
    // Already-skipped slots before the cursor MUST NOT be opened or counted against the byte window!
    if (isPastSkip && !isPastSkip()) {
      takeSlot(entry);
      continue;
    }
    if (matches.length >= limit || !scan.fits(size)) {
      more = true;
      break;
    }
    const counts = stats.get(entry.source)!;
    // When emitting 2nd+ match, inspect without advancing the slot cursor first so an overflowing
    // hit holds back the cursor cleanly for the next page without double-reading any file.
    if (matches.length > 0) {
      const tempCounts = { ...counts };
      const previewFound = scan.inspect(tempCounts, size, () => original && read(original));
      if (previewFound) {
        const { ref, kind, role, source, messageId, revision, time, relatedAcceptance } = entry;
        const previewHit: FileMatch = {
          ref, kind, role, source, messageId, revision, time, relatedAcceptance,
          attachment, attachmentOffset, ...previewFound,
        };
        if (envelopeBytes([...matches, previewHit]) > wireBudget || CURSOR_RESERVE_BYTES > wireBudget) {
          more = true;
          stoppedByBudget = true;
          break;
        }
      }
      if (!takeSlot(entry)) continue;
      Object.assign(counts, tempCounts);
      if (!previewFound) continue;
      for (const parent of entry.parents) parents.add(parent);
      const { ref, kind, role, source, messageId, revision, time, relatedAcceptance } = entry;
      const hit: FileMatch = {
        ref, kind, role, source, messageId, revision, time, relatedAcceptance,
        attachment, attachmentOffset, ...previewFound,
      };
      matches.push(hit);
      matchSlotEndIndex.push(slotKeys.length);
      matchParents.push(entry.parents);
      continue;
    }
    if (!takeSlot(entry)) continue;
    const found = scan.inspect(counts, size, () => original && read(original));
    if (!found) continue;
    for (const parent of entry.parents) parents.add(parent);
    const { ref, kind, role, source, messageId, revision, time, relatedAcceptance } = entry;
    const hit: FileMatch = {
      ref, kind, role, source, messageId, revision, time, relatedAcceptance,
      attachment, attachmentOffset, ...found,
    };
    matches.push(hit);
    matchSlotEndIndex.push(slotKeys.length);
    matchParents.push(entry.parents);
  }
  return {
    matches,
    coverage: [...stats.values()],
    parents,
    matchParents,
    slotKeys,
    matchSlotEndIndex,
    more,
    ...(stoppedByBudget ? { truncatedByBudget: true as const } : {}),
  };
}
