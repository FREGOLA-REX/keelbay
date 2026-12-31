import type { ReaderConnection } from "../identity.js";
import { type TurnOrigin } from "./host.js";
import { fingerprint } from "./catalog.js";
import { type CoverageSourceSummary, type CoverageScanSummary, type CoverageStats } from "./history-contract.js";

export type PreparedSearchRecord = {
  ref: string;
  parents: string[];
  messageId?: string;
  revision?: number;
  attachmentOffset?: number;
  attachmentVersion?: number;
};

export type PreparedSearchCursorState = {
  policy: string;
  cursorPartsLength: number;
  more: boolean;
  nextCursor: string | null;
  cursorFromPrefix?: (policy: string, priorKeys: unknown[], more: boolean) => string | null;
  priorKeys?: unknown[];
  matchEntryKeys?: unknown[];
  slotKeys?: unknown[];
  matchSlotEndIndex?: number[];
  rankedWindow?: {
    windowStart: number;
    windowEnd: number;
    windowHash: string;
    windowEndDigest: string;
    hasMoreSlots: boolean;
    matchRankIndex: number[];
    rankedContinuation?: { slotOffset: number; rankIndex: number; windowStart: number; windowHash: string };
  };
};

export type PreparedSearchResult = {
  response: {
    matches: any[];
    nextCursor: string | null;
    ranking?: any;
    truncatedByBudget?: true;
    notice: string;
    coverage: readonly any[];
    sourceSummary?: CoverageSourceSummary;
    scan?: CoverageScanSummary;
  };
  meta: {
    wasAsync: boolean;
    actor: string;
    reader?: ReaderConnection;
    turn?: TurnOrigin;
    roomId?: string;
    files: boolean;
    contents: boolean;
    epochBefore: number;
    more: boolean;
    truncatedByBudget: boolean;
    matchRecords: PreparedSearchRecord[];
    cursorState: PreparedSearchCursorState;
    fullCoverage: any[];
    coverageStats: CoverageStats;
  };
};

/**
 * Recompute an exact prefix-aligned continuation cursor after trimming or post-filtering
 * a prepared search page to `keptCount` surviving items. Never emits `.0` cursors.
 */
export function computeSearchContinuation(
  cursorState: PreparedSearchCursorState,
  keptCount: number,
  totalBeforeTrim: number,
  survivingIndices?: number[],
): { nextCursor: string | null; more: boolean } {
  const trimmed = keptCount < totalBeforeTrim;
  const hasMore = cursorState.more || trimmed;
  if (!hasMore) return { nextCursor: null, more: false };

  if (cursorState.rankedWindow) {
    const rw = cursorState.rankedWindow;
    if (trimmed) {
      if (keptCount <= 0) return { nextCursor: null, more: true };
      const nextOrigIdx = survivingIndices ? survivingIndices[keptCount] : keptCount;
      const nextRankIdx =
        nextOrigIdx !== undefined && rw.matchRankIndex[nextOrigIdx] !== undefined
          ? rw.matchRankIndex[nextOrigIdx]!
          : (rw.matchRankIndex[survivingIndices ? survivingIndices[keptCount - 1]! : keptCount - 1] ?? 0) + 1;
      if (rw.windowEnd <= 0 || nextRankIdx <= 0) return { nextCursor: null, more: true };
      return {
        nextCursor: `${fingerprint([cursorState.policy, "ranked_window"])}.${rw.windowEnd}.${nextRankIdx}.${rw.windowStart}.${rw.windowHash}`,
        more: true,
      };
    }
    if (rw.rankedContinuation) {
      const rc = rw.rankedContinuation;
      return {
        nextCursor: `${fingerprint([cursorState.policy, "ranked_window"])}.${rc.slotOffset}.${rc.rankIndex}.${rc.windowStart}.${rc.windowHash}`,
        more: true,
      };
    }
    if (cursorState.cursorPartsLength === 5) {
      return {
        nextCursor:
          rw.windowEnd > 0
            ? `${fingerprint([cursorState.policy, "ranked_window"])}.${rw.windowEnd}.0.0.${rw.windowEndDigest}`
            : null,
        more: true,
      };
    }
    return {
      nextCursor: cursorState.nextCursor && !cursorState.nextCursor.endsWith(".0") ? cursorState.nextCursor : null,
      more: true,
    };
  }

  if (cursorState.slotKeys && cursorState.matchSlotEndIndex && cursorState.cursorFromPrefix) {
    if (trimmed) {
      if (keptCount <= 0) return { nextCursor: null, more: true };
      const lastOrigIdx = survivingIndices ? survivingIndices[keptCount - 1]! : keptCount - 1;
      const endSlot = cursorState.matchSlotEndIndex[lastOrigIdx];
      if (!endSlot || endSlot <= 0) return { nextCursor: null, more: true };
      return {
        nextCursor: cursorState.cursorFromPrefix(cursorState.policy, cursorState.slotKeys.slice(0, endSlot), true),
        more: true,
      };
    }
    if (cursorState.slotKeys.length === 0) return { nextCursor: null, more: true };
    return {
      nextCursor: cursorState.nextCursor && !cursorState.nextCursor.endsWith(".0") ? cursorState.nextCursor : null,
      more: true,
    };
  }

  if (cursorState.cursorFromPrefix && cursorState.priorKeys && cursorState.matchEntryKeys) {
    const emittedKeys = survivingIndices
      ? survivingIndices.slice(0, keptCount).map((i) => cursorState.matchEntryKeys![i]!)
      : cursorState.matchEntryKeys.slice(0, keptCount);
    const prefix = [...cursorState.priorKeys, ...emittedKeys];
    if (prefix.length === 0) return { nextCursor: null, more: true };
    return {
      nextCursor: cursorState.cursorFromPrefix(cursorState.policy, prefix, true),
      more: true,
    };
  }

  return {
    nextCursor: cursorState.nextCursor && !cursorState.nextCursor.endsWith(".0") ? cursorState.nextCursor : null,
    more: true,
  };
}
