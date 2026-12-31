import type {
  AcceptanceState,
  BlockedStepSummary,
  ReviewComparison,
  TraceLimit,
  WorkSummary,
} from "@keelbay/core";
import type { InputEdge } from "./work-bindings.js";

export type Step = {
  id: string;
  title: string;
  revision: number;
  status: string;
  limit?: TraceLimit;
  blocker?: BlockedStepSummary;
  assignee: { sessionId: string; epoch: number };
  current?: string;
  recheck?: string;
  pendingReports?: Evidence[];
  recovery?: {
    choices: { sessionId: string; epoch: number; preview: string; codex: boolean }[];
    automatic: boolean;
    affected: string[];
    renew: string[];
  };
  correction?: {
    stepId: string;
    retryOf: string;
    correctionSelection?: string;
    attachmentLimit?: number;
    comparisons?: ReviewComparison[];
    issues?: { canAttach?: true; reviewStepId: string; ref: string; item: string; currentRef?: string }[];
  };
  verification?: { rule: { kind: string }; needsAttestation?: boolean; ref: string; checker: string; outcome: string; reason: string }[];
  requireReview?: boolean;
  requireInputReview?: true;
  reviewMode?: "self" | "independent" | "blind";
  requiredResources?: string[];
  effect?: string;
  release?: { digest: string; inputs: Evidence[] };
  criteria?: string[];
  produces: (string | { name: string; kind: "file" | "patch" })[];
  uploadUnavailable?: boolean;
  reviewNotes?: { item: string; reason: string }[];
  attempt?: {
    turnEnded?: { outcome: import("@keelbay/core").MissingResult };
    pendingResult?: { at: string };
    redo?: { retryOf: string; reason: string };
    items?: Evidence[];
    inputs: Evidence[];
    candidateReviews?: { ref: string; eligible: boolean; reason: string }[];
    reviewGap?: string;
    changeRequests?: { ref: string; reason: string; quote?: string }[];
    review?: { actor?: string; actorEpoch?: number; verdict: string; reason: string; overrideChanges?: boolean };
  };
  delivery?: { state: string; reason?: string };
};
export type Evidence = {
  reviewSource?: import("./work-original.js").OriginalSource;
  sharedVersion?: { workRevision: number; status: "current" | "supported" | "unavailable"; requireCurrent: boolean };
  attachment?: { messageId: string; revision: number };
  manifest?: { producer?: { stepId: string; stepRevision: number; workRevision: number } };
  ref: string;
  name: string;
  text: string;
  contentHash?: string;
  file?: { byteSize: number; name: string; version: number; mime: string };
  patch?: { repository: string; base: string; files: string[] };
  report?: {
    testedVersion: string;
    environment: string;
    checker: string;
    checkerVersion: string;
    log: string;
    outcome: string;
  };
};
export type CandidateChoice = "selected" | "not_selected" | "none_selected";
export type Work = Pick<
  WorkSummary,
  | "workId"
  | "revision"
  | "owner"
  | "ownerCurrent"
  | "title"
  | "objective"
  | "state"
  | "userDecision"
  | "completionPolicy"
  | "deliveryId"
  | "lastDeliveryId"
  | "lastDeliveryRevision"
  | "lastDeliveryStatus"
  | "unreadDelivery"
  | "nextActor"
  | "coordinatorStatus"
  | "verification"
  | "blockedSteps"
> & {
  roomId: string;
  project?: { id: string; revision: number };
  progressStamp: string;
  revisionMode?: "revise" | "plan_set" | "unsupported";
  revisionSpec?: Record<string, unknown> & { sources?: import("./assignment-inputs.js").Source[] };
  selection?: string;
  candidateChoices?: Record<string, CandidateChoice>;
  questions?: import("@keelbay/core").WorkQuestion[];
  pendingOriginals?: string[];
  steps: Step[];
  history: {
    revision: number;
    title?: string;
    objective: string;
    steps: Pick<Step, "id" | "revision" | "title" | "current" | "assignee">[];
  }[];
  control: string;
  accepted?: { id: string; note: string };
  attestations?: { ref: string; note: string }[];
  attempts: (Pick<Step, "assignee" | "revision"> & Pick<NonNullable<Step["attempt"]>, "items" | "inputs" | "changeRequests" | "reviewGap"> & {
    id: string;
    stepId: string;
  })[];
  reuse?: { attemptId: string; state: string; reason: string; previous: string[]; current: string[] }[];
  acceptances?: {
    id: string;
    status: AcceptanceState;
    actor: string;
    actorEpoch?: number;
    at: string;
    workRevision: number;
    note: string;
    invalidatedByRef?: string;
  }[];
  rule?: { module: string; data: { edges: InputEdge[] } };
  log: { action: string; at: string; revision: number; reason?: string }[];
};

export type Qualification = "selectedEligible" | "selectedIneligible" | "declinedWithEligible" | "declinedNoneEligible";
export type Judgments = { answers: number; approvedIneligible: number; rejectedEligible: number };
export type Assessment = {
  decision: Qualification;
  recommendedEligible?: boolean | null;
  judgmentsCompared?: Judgments;
};
type TeamChoice = {
  withheld?: true;
  recommended?: string;
  selected?: string;
  reviewCheck?: string;
  flagged?: string[];
  version?: string;
};
type Score = { status: "scored"; best: number; loss: number | null; recommendationLoss: number | null };
export type TeamOutcome = TeamChoice & (
  | { status: "unknown"; rubric?: never; limits?: { expected: number; criterion: number } }
  | (Score & { rubric: "owner_exact_match"; candidate: boolean | null })
  | (Score & { rubric: "owner_points"; criterion: string; points: number[]; candidates: string[]; eligible?: boolean[] } & Partial<Assessment>)
);
