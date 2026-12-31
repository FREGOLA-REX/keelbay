import { createHash } from "node:crypto";
import type { SummaryTaint } from "@keelbay/core";

export type { SummaryTaint };

export type CompactionMessageEntry = {
  senderId: string;
  text: string;
};

/**
 * Verbatim user-only text anchor (ported from RAQS `studio/src/agent/compaction.ts`).
 * Filters strictly to `senderId === "user"` messages so compaction or handoff briefs
 * never confuse model prose/summaries with authoritative user instructions.
 */
export function userWords(entries: readonly CompactionMessageEntry[], maxChars = 8192): string[] {
  const out: string[] = [];
  let used = 0;
  for (const entry of entries) {
    if (entry.senderId !== "user") continue;
    const trimmed = entry.text.trim();
    if (!trimmed) continue;
    if (used + trimmed.length > maxChars && out.length > 0) break;
    out.push(trimmed.slice(0, maxChars));
    used += trimmed.length;
  }
  return out;
}

/**
 * Build deterministic provenance taint metadata for any derived summary or HandoffBrief.
 * Any withdrawal of a source memory version or policyEpoch drift marks the summary tainted.
 */
export function buildSummaryTaint(
  summaryBody: string,
  sourceMemoryIds: readonly string[],
  policyEpoch: number,
): SummaryTaint {
  const summaryDigest = createHash("sha256").update(summaryBody).digest("hex").slice(0, 24);
  return {
    summaryDigest,
    sourceMemoryIds: [...new Set(sourceMemoryIds)].sort(),
    policyEpoch,
    createdAt: new Date().toISOString(),
    tainted: false,
  };
}

export function evaluateSummaryTaint(
  taint: SummaryTaint | undefined,
  live: {
    withdrawnIds?: ReadonlySet<string>;
    activeMemoryIds?: ReadonlySet<string>;
    currentPolicyEpoch: number;
  },
): { tainted: boolean; reasons: string[] } {
  if (!taint) return { tainted: true, reasons: ["missing_taint_metadata"] };
  const reasons: string[] = [];
  if (taint.tainted) reasons.push("pre_marked_tainted");
  if (taint.policyEpoch !== live.currentPolicyEpoch) {
    reasons.push(`policy_epoch_changed:${taint.policyEpoch}->${live.currentPolicyEpoch}`);
  }
  for (const id of taint.sourceMemoryIds) {
    if (live.withdrawnIds?.has(id)) {
      reasons.push(`memory_withdrawn:${id}`);
    } else if (live.activeMemoryIds && !live.activeMemoryIds.has(id)) {
      reasons.push(`memory_inactive:${id}`);
    }
  }
  return { tainted: reasons.length > 0, reasons };
}

export function isSummaryTainted(
  taint: SummaryTaint | undefined,
  live: {
    withdrawnIds?: ReadonlySet<string>;
    activeMemoryIds?: ReadonlySet<string>;
    currentPolicyEpoch: number;
  },
): boolean {
  return evaluateSummaryTaint(taint, live).tainted;
}
