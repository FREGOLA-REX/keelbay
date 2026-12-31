import type { WorkSummary } from "./api.js";

/** Pure transport DTOs shared between @keelbay/daemon HTTP/MCP routes and @keelbay/web.
 * Single source of truth so backend and frontend contracts can never silently drift (contract-check). */

export type WorkControlState = "active" | "paused" | "cancelled";

// ── Git Worktree Registry DTOs ──

export type ManagedWorktree = {
  id: string;
  repoRoot: string;
  commonGitDir: string;
  worktreePath: string;
  branch: string;
  baseCommit: string;
  boundSessionId?: string;
  boundWorkId?: string;
  boundStepId?: string;
  managed: boolean;
  status: "active" | "dirty" | "removing" | "archived";
  createdAt: string;
  updatedAt?: string;
};

export type WorktreeDiffFile = {
  path: string;
  status: string;
  additions: number | null;
  deletions: number | null;
};

export type WorktreeDiffReport = {
  worktreeId: string;
  repoRoot: string;
  commonGitDir: string;
  worktreePath: string;
  branch: string;
  baseCommit: string;
  headCommit: string;
  dirty: boolean;
  aheadOfBase: boolean;
  workdirBusy: boolean;
  files: WorktreeDiffFile[];
  untracked: string[];
  untrackedTotal: number;
  untrackedTruncated: boolean;
  untrackedOmittedCount: number;
  diff: string;
  diffBytes: number;
  truncated: boolean;
  diffSha256: string;
  observedAt: string;
};

export type WorktreeView = ManagedWorktree & {
  workdirBusy: boolean;
};

// ── Read-Only Ask Aside DTOs ──

export type AsideAskInput = {
  question: string;
  roomId?: string;
  workId?: string;
  expectedWorkRevision?: number;
  expectedPolicyEpoch?: number;
  includeMessagesLimit?: number;
};

export type AsideCitation =
  | {
      kind: "message";
      ref: string;
      messageId: string;
      revision: number;
      senderId: string;
      excerpt: string;
      matchReason: "title" | "literal" | "identifier" | "ranked";
      relevanceScore: number;
    }
  | {
      kind: "work_input" | "work_output";
      ref: string;
      workId: string;
      stepId: string;
      stepRole?: "impl" | "review" | "step";
      roles?: Array<{ stepId: string; kind: "work_output" | "work_input"; role: "impl" | "review" | "step" }>;
      attemptId: string;
      name: string;
      contentHash: string;
      byteSize: number;
      excerpt?: string;
      readWith: "keelbay_work_open";
      openArgs?: { workId: string; attemptId: string; ref: string; format: "text" | "base64" };
      matchReason: "title" | "literal" | "identifier" | "ranked";
      relevanceScore: number;
    };

export type AsideSuggestedAction = {
  kind: "open_original" | "inspect_work" | "verify_drift";
  label: string;
  ref?: string;
  requiresUserAction: true;
};

export type AsideWorkState = {
  workId: string;
  revision: number;
  control: WorkControlState;
  objective: string;
  state: string;
  steps: Array<{
    stepId: string;
    title: string;
    status: string;
    assigneeSessionId: string;
    blocker?: string;
    openChangeRequests: number;
    overruledChangeRequests: number;
    hasReviewGap: boolean;
  }>;
};

export type AsideResponse = {
  readOnly: true;
  sideEffects: "none";
  grounded: boolean;
  question: string;
  anchor: {
    roomId?: string;
    workId?: string;
    workRevision?: number;
    workLogLength?: number;
    policyEpoch: number;
    eventSeq?: number;
    roomMessageVersion?: number;
    observedAt: string;
  };
  needsVerification: boolean;
  driftReasons: string[];
  answerSummary: string;
  workState?: AsideWorkState;
  citations: AsideCitation[];
  omittedUnauthorizedCount: number;
  suggestedActions: AsideSuggestedAction[];
};

// ── HandoffBrief DTOs ──

export type HandoffConstraint = {
  ref: string;
  messageId: string;
  revision: number;
  roomId: string;
  senderId: string;
  excerpt: string;
  authoritative: true;
  bindingSource: "room_request" | "step_source" | "attempt_input" | "clarification_answer";
  workId: string;
};

export type HandoffRoomReference = {
  ref: string;
  messageId: string;
  revision: number;
  roomId: string;
  senderId: string;
  excerpt: string;
  authoritative: false;
  relation: "matched_room_reference" | "recent_room_context";
  dispatch?: { module: string; ref: string; workId?: string };
  matchReason?: "title" | "literal" | "identifier" | "ranked";
  relevanceScore?: number;
};

export type HandoffStepStatus = {
  workId: string;
  workRevision: number;
  stepId: string;
  title: string;
  assigneeSessionId: string;
  assigneeAlias?: string;
  status: string;
  blocker?: string;
  userDecision?: string;
};

export type HandoffDeliveryEntry =
  | {
      workId: string;
      stepId: string;
      attemptId: string;
      ref: string;
      name: string;
      kind: string;
      contentHash: string;
      status: "valid" | "superseded";
      accepted: boolean;
      acceptanceStatus?: "active" | "suspended";
      folded: false;
    }
  | {
      workId: string;
      stepId: string;
      ref: string;
      status: "revoked_or_unavailable";
      folded: true;
    };

export type HandoffObjection =
  | {
      kind: "change_request";
      workId: string;
      stepId: string;
      attemptId: string;
      ref: string;
      reason: string;
      quote?: string;
    }
  | {
      kind: "review_gap";
      workId: string;
      stepId: string;
      attemptId: string;
      reviewGap: string;
    };

export type HandoffOpenArgs =
  | {
      workId: string;
      attemptId: string;
      ref: string;
      format: "text" | "base64";
    }
  | {
      workId: string;
      stepId: string;
      reviewedInputDigest: string;
      ref: string;
      format: "text" | "base64";
    }
  | {
      ref: string;
      workId?: string;
      attemptId?: string;
    };

export type HandoffOriginalIndexEntry = {
  ref: string;
  name: string;
  byteSize: number;
  hash: string;
  sourceKind: "work_input" | "work_output" | "pending_attachment" | "required_resource";
  readWith: "keelbay_work_open" | "keelbay_read";
  openArgs: HandoffOpenArgs;
  workId?: string;
  attemptId?: string;
  stepId?: string;
  stepTitle?: string;
  stepRole?: "impl" | "review" | "step";
  stepRoles?: Array<"impl" | "review" | "step">;
};

export type SummaryTaint = {
  summaryDigest: string;
  sourceMemoryIds: string[];
  policyEpoch: number;
  createdAt: string;
  tainted: boolean;
  taintReasons?: string[];
};

export type HandoffBrief = {
  derivedOnly: true;
  anchor: {
    scope: { projectId?: string; roomId?: string; workId?: string };
    policyEpoch: number;
    observedAt: string;
  };
  /** Provenance taint metadata so withdrawn memory or policyEpoch drift deterministically invalidates cached briefs. */
  summaryTaint?: SummaryTaint;
  objectives: Array<{
    workId: string;
    revision: number;
    roomId: string;
    objective: string;
    state: string;
    control: WorkControlState;
  }>;
  /** Strictly authoritatively bound constraints for the target work(s) (roomRequest, step.sources, bound inputs, answered clarifications). */
  userConstraints: HandoffConstraint[];
  /** Non-authoritative authorized room messages matching target work objectives via lexical/CJK retrieval. */
  relatedRoomReferences: HandoffRoomReference[];
  /** Non-authoritative recent unbound room messages (never mislabeled as work constraints). */
  recentRoomContext: HandoffRoomReference[];
  steps: HandoffStepStatus[];
  deliveries: HandoffDeliveryEntry[];
  openReviewObjections: HandoffObjection[];
  requiredOriginals: HandoffOriginalIndexEntry[];
};

export type HandoffBriefResponse = HandoffBrief;

// ── Audit Projection DTOs ──

export type SeatVerdictStatus =
  | "confirmed"
  | "changes_requested"
  | "gap"
  | "unmentioned"
  | "in_review"
  | "waiting_upstream"
  | "not_started"
  | "pending";

export type AuditSeatVerdict = {
  reviewStepId: string;
  reviewStepTitle: string;
  reviewerSessionId: string;
  reviewerAlias?: string;
  reviewAttemptId?: string;
  /** Original reviewer verdict on this producer's targeted outputs; never overwritten by owner overrideChanges. */
  status: SeatVerdictStatus;
  scopeCoverage: "full" | "partial" | "none";
  reviewedRefs: string[];
  attestedCandidateDigest: string | null;
  stale: boolean;
  supersededByCandidateDigest?: string;
  deliveryState?: string;
  submittedAt?: string;
  overrideChanges?: boolean;
  overrideReason?: string;
  workBlockedByOtherCandidate?: boolean;
  /** True when a blind peer seat is concealed from a non-owner peer caller prior to unsealing (ui-check). */
  blindRedacted?: true;
  /** True when private reviewer prose (reasons/quotes/notes/gaps) is withheld from an unauthorized cross-seat caller. */
  detailsRedacted?: true;
  attestations?: Array<{ ref: string; contentHash?: string; verdict: "confirmed" | "needs_changes" | "gap"; note?: string }>;
  changeRequests: Array<{ ref: string; reason: string; quote?: string }>;
  reviewGap?: string;
  /** Redacted business conclusion & limitations summary from the visible reviewer attempt (omitted when blind/private redacted). */
  conclusionSummary?: string;
  /** Readable outputs submitted by this review seat (e.g. `review-order.md`) for one-click Reader access. */
  reviewOutputs?: Array<{ ref: string; name: string; contentHash: string; byteSize: number }>;
};

export type AuditSeatVerdictView = AuditSeatVerdict;

export type AuditOrdinaryConsumer = {
  stepId: string;
  stepTitle: string;
  assigneeSessionId: string;
  assigneeAlias?: string;
  status: string;
  role: "background_context" | "ordinary_consumer";
};

export type AuditCandidateConsensus =
  | "passed"
  | "partial_confirmed"
  | "changes_requested"
  | "overruled_changes"
  | "gap"
  | "pending"
  | "not_submitted"
  | "cancelled"
  | "failed"
  | "unreviewed"
  | "accepted_without_review";

export type AuditCandidateProjection = {
  producerStepId: string;
  producerStepTitle: string;
  producerSessionId: string;
  producerAttemptId?: string;
  /** Authoritative DAG status of the producer step (`WorkViews.deriveForWork`). */
  producerStepStatus?: string;
  candidateDigest: string | null;
  items: Array<{ ref: string; name: string; contentHash?: string; folded?: true }>;
  coverage: {
    totalItems: number;
    coveredItems: number;
    uncoveredRefs: string[];
  };
  consensus: AuditCandidateConsensus;
  currentVerdicts: AuditSeatVerdict[];
  historicalVerdicts: AuditSeatVerdict[];
  ordinaryConsumers: AuditOrdinaryConsumer[];
};

export type AuditReleaseSummary = {
  releaseId: string;
  targetRoomId: string;
  ref: string;
  workRevision: number;
  status: "active" | "withdrawn";
  createdAt: string;
  withdrawnAt?: string;
};

export type AuditTraceSummary = {
  roomId: string;
  workId: string;
  revision: number;
  traceIds: string[];
  workStatus: "recommended" | "dispatched" | "self_reported" | "delivered" | "accepted" | "missing";
  activeReleaseCount: number;
  withdrawnReleaseCount: number;
};

export type AuditProjection = {
  derivedOnly: true;
  writable: false;
  workId: string;
  roomId: string;
  revision: number;
  control: WorkControlState;
  state: string;
  policyEpoch: number;
  observedAt: string;
  accepted: boolean;
  acceptanceId?: string;
  acceptanceStatus?: "active" | "suspended";
  userDecision?: WorkSummary["userDecision"];
  nextActor: WorkSummary["nextActor"];
  candidates: AuditCandidateProjection[];
  releases?: AuditReleaseSummary[];
  traceSummary?: AuditTraceSummary;
  markdown?: string;
  markdownBytes?: number;
  markdownLines?: number;
  markdownTruncated?: boolean;
};

export type AuditProjectionResponse = AuditProjection;
