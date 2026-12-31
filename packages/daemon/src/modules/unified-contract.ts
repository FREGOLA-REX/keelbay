import { z } from "zod";
import { type PreparedSearchResult } from "./context.js";
import { type CoverageSourceSummary } from "./history-contract.js";
import { id, text } from "./host.js";
import type { OwnerMemoryEntry, PreparedLookupMeta, PreparedOwnerMemoryMeta } from "./learning/asset-recall.js";
import { type PreparedResultsMeta } from "./work-results.js";
import { type PreparedEpisodesResult } from "./episode-search.js";

export type GroupStatus = "ok" | "inapplicable" | "unavailable";

export type ContinueHint = {
  tool: string;
  args?: Record<string, unknown>;
};

export type GroupCoverage = {
  status: GroupStatus;
  complete: boolean;
  truncated: boolean;
  truncatedByBudget?: true;
  nextCursor: string | null;
  continueWith?: ContinueHint;
  reason?: string;
  gaps?: boolean;
  sources?: readonly unknown[];
  sourceSummary?: CoverageSourceSummary;
  scan?: { checked: number; unsupported: number; unavailable: number };
  ranking?: Record<string, unknown>;
};

export type AttachmentsCoverage = GroupCoverage & {
  name: GroupCoverage;
  content: GroupCoverage;
};

export function emptyGroupCoverage(status: GroupStatus, reason?: string): GroupCoverage {
  return {
    status,
    complete: status === "ok",
    truncated: false,
    nextCursor: null,
    ...(reason ? { reason } : {}),
  };
}

export function emptyAttachmentsCoverage(status: GroupStatus, reason?: string): AttachmentsCoverage {
  const sub = emptyGroupCoverage(status, reason);
  return {
    ...sub,
    name: { ...sub },
    content: { ...sub },
  };
}

export const unifiedQuery = z.strictObject({
  query: text.max(512),
  roomId: id.optional(),
  projectId: id.optional(),
  workId: id.optional(),
  attemptId: id.optional(),
  ranked: z.boolean().optional(),
  substring: z.boolean().optional(),
  limit: z.int().min(1).max(12).optional(),
});
export type UnifiedInput = z.output<typeof unifiedQuery>;

export type OwnerMemResult = {
  kind: "owner";
  response: { entries: OwnerMemoryEntry[]; nextCursor: string | null; ranking?: Record<string, unknown> };
  meta: PreparedOwnerMemoryMeta;
};
export type AgentMemResult = {
  kind: "agent";
  response: any;
  meta: PreparedLookupMeta;
};
export type MemBranch = OwnerMemResult | AgentMemResult | undefined;
export type PreparedResultsBranch = { response: any; meta: PreparedResultsMeta } | undefined;

export type SearchBranches = {
  msgPrepared?: PreparedSearchResult;
  attNamePrepared?: PreparedSearchResult;
  attContentPrepared?: PreparedSearchResult;
  memBranch: MemBranch;
  epPrepared?: PreparedEpisodesResult;
  resPrepared: PreparedResultsBranch;
};

export type GroupStates = {
  msgStatus: GroupStatus;
  msgReason?: string;
  attNameStatus: GroupStatus;
  attNameReason?: string;
  attContentStatus: GroupStatus;
  attContentReason?: string;
  memStatus: GroupStatus;
  memReason?: string;
  epStatus: GroupStatus;
  epReason?: string;
  resStatus: GroupStatus;
  resReason?: string;
};
