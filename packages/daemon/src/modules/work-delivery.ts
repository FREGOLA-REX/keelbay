import type {
  BlockedStepSummary,
  CoordinatorAvailability,
  Delivery,
  DeliveryVerificationSummary,
  TraceLimit,
  UnitOfWork,
  WorkDeliveryStatus,
} from "@keelbay/core";
import type { MemoryBus } from "@keelbay/core/node";
import type { Host } from "./host.js";
import {
  active,
  effectiveCompletionPolicy,
  type Attempt,
  type CompletionPolicy,
  type Rules,
  type Step,
  type Verification,
  type Work,
} from "./model.js";
import { digest, hashOf } from "./publications.js";
import { answerRef, currentQuestion } from "./work-clarification.js";
import { messageId, returnRef } from "./work-dispatch.js";
import { MAX_ATTEMPTS } from "./work-runtime.js";

/**
 * Pure, side-effect-free delivery, verification, availability, and blocker derivations.
 * Zero DB writes and zero read-ledger mutations — shared identically across write
 * transactions (`WorkLifecycle`) and read projections (`WorkViews`, `WorkTools`, `WorkReader`).
 */

export type WorkNotificationRecord = {
  key: string;
  recipient: "user";
  workId: string;
  roomId: string;
  revision: number;
  deliveryId: string;
  eventType: "work_delivered";
  createdAt: string;
  readAt?: string;
};

export type DerivedStepInput = {
  step: Step;
  attempt?: Attempt;
  status: string;
  limit?: TraceLimit;
  verification: Verification[];
  delivery?: Delivery;
};

export type DeriveDeliveryDeps = {
  steps: DerivedStepInput[];
  rules: Rules | undefined;
  waitingForUser: boolean;
  canClarify: boolean;
  effectiveAccepted: boolean;
  reviewBlocked: boolean;
  needsRelease(step: Step): boolean;
};

export type DerivedDelivery = {
  policy: CompletionPolicy;
  coordinatorOwnedTeamReview: boolean;
  allLocalSafe: boolean;
  autoDeliveryPermitted: boolean;
  allStepsDelivered: boolean;
  /** Internal digest of current revision's settled outputs (not an external delivery locator). */
  outputKey?: string;
  /** Live external delivery locator; defined ONLY when `state === "delivered"`. */
  deliveryId?: string;
  verification: DeliveryVerificationSummary;
  state: string;
};

/**
 * Internal deterministic output-version key for the current revision's settled outputs.
 * Returns `undefined` unless every step has an active attempt with at least one output item.
 * External callers must use `DerivedDelivery.deliveryId`, which is defined ONLY when `state === "delivered"`.
 */
function currentRevisionOutputKey(w: Work): string | undefined {
  if (!w.steps.length) return undefined;
  const parts: unknown[] = [];
  for (const s of w.steps) {
    const a = active(w, s);
    if (!a?.items?.length) return undefined;
    parts.push([s.id, s.revision, a.id, a.items.map((i) => [i.ref, hashOf(i)])]);
  }
  return "deliv_" + digest(["work_delivery/v1", w.workId, w.revision, parts]).slice(0, 32);
}

/**
 * In-memory candidate index of active, non-accepted works that have settled step outputs
 * and may currently be in `state === "delivered"`. Eliminates O(W_all) full-table scans
 * in `WorkViews.roomDeliveries()` during every `POST /api/snapshot`. Rebuilt on startup
 * and transactionally maintained via `UnitOfWork` rollback hooks.
 */
export class ActiveDeliveryIndex {
  private readonly candidates = new Set<string>();

  track(w: Work, tx?: UnitOfWork, accepted = false) {
    const was = this.candidates.has(w.workId);
    const eligible = w.control === "active" && !accepted && currentRevisionOutputKey(w) !== undefined;
    if (was === eligible) return;
    const set = (add: boolean) => (add ? this.candidates.add(w.workId) : this.candidates.delete(w.workId));
    tx?.rollback(() => set(was));
    set(eligible);
  }

  ids(): ReadonlySet<string> {
    return this.candidates;
  }
}

/** Deterministic idempotency key for a persisted delivery notification record. */
export function deliveryNotificationKey(
  recipient: string,
  deliveryId: string,
  eventType = "work_delivered",
): string {
  return digest(["work_notif/v1", recipient, deliveryId, eventType]);
}

/**
 * Live availability of a delegated coordinator for a Work.
 * Never treats an unpopulated `bus.runtime` entry (non-native / test sessions) as offline —
 * only flags offline when `rt` explicitly reports `execution === "offline"` or `writable === false`,
 * or when an active coordinator receipt is held/failed or the session is disabled/left/revoked.
 */
export function deriveCoordinatorAvailability(
  host: Pick<Host, "member"> & Partial<Pick<Host, "roomTrustTopology" | "roomRevision" | "bus" | "roomBoundaryState">>,
  bus: Pick<MemoryBus, "sessions" | "runtime" | "deliveriesForMessage">,
  access: { hasCapability(w: Work, cap: "delegate" | "auto" | "accept"): boolean },
  w: Work,
): CoordinatorAvailability | undefined {
  if (w.owner === "user") return undefined;
  const session = bus.sessions.get(w.owner);
  if (!session || session.archivedAt || !session.communicationEnabled) {
    return { sessionId: w.owner, available: false, reason: "disabled" };
  }
  if (!host.member(w.roomId, w.owner)) {
    return { sessionId: w.owner, available: false, reason: "left_room" };
  }
  if (!access.hasCapability(w, "delegate")) {
    return { sessionId: w.owner, available: false, reason: "grant_revoked" };
  }
  const rt = bus.runtime.get(w.owner);
  if (rt && (rt.execution === "offline" || rt.writable === false)) {
    return { sessionId: w.owner, available: false, reason: "offline" };
  }
  const receiptIds: string[] = [];
  const q = currentQuestion(w, typeof host.roomTrustTopology === "function" ? (host as Host) : undefined);
  if (q?.answer) receiptIds.push(messageId(answerRef(q)));
  for (const s of w.steps) {
    const a = active(w, s);
    if (!a) continue;
    if (a.notifyOwner) receiptIds.push(messageId(returnRef(a, false)));
    if (a.turnEnded && !a.items) receiptIds.push(messageId(returnRef(a, true)));
  }
  for (let i = receiptIds.length - 1; i >= 0; i--) {
    const deliveries = bus.deliveriesForMessage(receiptIds[i]!);
    const d = deliveries.find((row) => row.recipientSessionId === w.owner && row.state !== "cancelled");
    if (!d) continue;
    if (d.state === "held" && (d.reason === "offline" || d.reason === "attached")) {
      return { sessionId: w.owner, available: false, reason: d.reason };
    }
    if (d.state === "failed") {
      return { sessionId: w.owner, available: false, reason: "failed" };
    }
  }
  return { sessionId: w.owner, available: true };
}

/** Structured per-step blocker summary for non-delivered / blocked steps. */
export function deriveStepBlocker(
  _w: Work,
  step: Step,
  attempt: Attempt | undefined,
  status: string,
  _delivery: Delivery | undefined,
  limit: TraceLimit | undefined,
  opts?: { canLocalRetry?: boolean; needsAttestation?: boolean },
): BlockedStepSummary | undefined {
  const base = {
    stepId: step.id,
    title: step.title,
    assignee: step.assignee.sessionId,
    status,
  };
  if (status === "uncertain") {
    return {
      ...base,
      code: "uncertain_submission",
      hostActionRequired: true,
      availableActions: ["check_host"],
    };
  }
  if (status === "awaiting_release") {
    return {
      ...base,
      code: "release_approval_required",
      availableActions: ["approve_release"],
    };
  }
  if (status === "verification_blocked") {
    const actions: string[] = [];
    if (opts?.needsAttestation) actions.push("verify_report");
    if (opts?.canLocalRetry || step.effect === "local") actions.push("retry_with_note");
    if (!actions.length) actions.push("revise");
    return {
      ...base,
      code: "verification_failed",
      availableActions: actions,
    };
  }
  if (status === "needs_recheck" || status === "stale") {
    return {
      ...base,
      code: "input_changed",
      availableActions: ["retry_with_note", "revise"],
    };
  }
  if (status === "rejected" || status === "failed" || status === "cancelled") {
    return {
      ...base,
      code: status,
      availableActions: opts?.canLocalRetry ? ["retry_with_note", "revise"] : ["revise"],
    };
  }
  if (status === "permission_changed") {
    return {
      ...base,
      code: "permission_changed",
      availableActions: ["resolve_access", "takeover"],
    };
  }
  if (limit) {
    return {
      ...base,
      code: "attempt_limit_reached",
      availableActions: ["revise"],
    };
  }
  if (status === "awaiting_submission") {
    const outcome = attempt?.turnEnded?.outcome;
    if (outcome === "authentication_required" || outcome === "approval_required" || outcome === "connection_lost") {
      return {
        ...base,
        code: outcome,
        hostActionRequired: true,
        availableActions: ["check_host"],
      };
    }
    return {
      ...base,
      code: "awaiting_submission",
      availableActions: opts?.canLocalRetry ? ["check_host", "retry_with_note", "revise"] : ["check_host", "revise"],
    };
  }
  if (status === "awaiting_review" && (attempt?.reviewGap || attempt?.changeRequests?.length)) {
    return {
      ...base,
      code: attempt.reviewGap ? "review_incomplete" : "changes_requested",
      availableActions: opts?.canLocalRetry ? ["retry_with_note", "revise"] : ["revise"],
    };
  }
  return undefined;
}

/**
 * Single authoritative derivation of current-revision delivery eligibility, verification
 * truthfulness, and overall Work state.
 */
export function deriveCurrentRevisionDelivery(w: Work, deps: DeriveDeliveryDeps): DerivedDelivery {
  const policy = effectiveCompletionPolicy(w);
  const coordinatorOwnedTeamReview =
    w.rule?.module === "team" &&
    ((w.rule.data as { contract?: { mode?: string } } | undefined)?.contract?.mode ?? "compare") !== "solo" &&
    !w.steps.some((s) => s.id === "review");
  const allLocalSafe = w.steps.length > 0 && w.steps.every((s) => s.effect === "local" && !deps.needsRelease(s));
  const autoDeliveryPermitted = policy === "delivery" && allLocalSafe && !coordinatorOwnedTeamReview;
  const allStepsDelivered =
    deps.steps.length > 0 && deps.steps.every((s) => s.status === "delivered" && !!s.attempt?.items?.length);
  const outputKey = allStepsDelivered ? currentRevisionOutputKey(w) : undefined;

  const allChecks = deps.steps.flatMap((s) => s.verification);
  const totalChecks = allChecks.length;
  const passedChecks = allChecks.filter((v) => v.outcome === "passed").length;
  const independentReviewPassed =
    !deps.reviewBlocked &&
    deps.steps.some(
      (s) => (s.step.reviewMode === "independent" || s.step.reviewMode === "blind") && s.status === "delivered",
    );
  const hasReviewRequirement = deps.steps.some(
    (s) =>
      s.step.reviewMode === "independent" ||
      s.step.reviewMode === "blind" ||
      s.step.requireReview ||
      s.step.requireInputReview,
  );
  const verificationState: DeliveryVerificationSummary["state"] =
    allChecks.some((v) => v.outcome !== "passed") ||
    deps.steps.some((s) => s.status === "verification_blocked" || s.status === "rejected")
      ? "failed"
      : deps.steps.some((s) => s.status === "stale" || s.status === "needs_recheck")
        ? "invalidated"
        : totalChecks === 0 && !hasReviewRequirement
          ? "not_required"
          : allStepsDelivered &&
              passedChecks === totalChecks &&
              (totalChecks > 0 ||
                independentReviewPassed ||
                deps.steps.some((s) => (s.step.requireReview || s.step.requireInputReview) && s.status === "delivered"))
            ? "passed"
            : "pending";
  const verification: DeliveryVerificationSummary = {
    state: verificationState,
    passedChecks,
    totalChecks,
    independentReviewPassed,
  };

  let state: string;
  if (w.control !== "active") {
    state = w.control;
  } else if (w.rule && !deps.rules) {
    state = "module_unavailable";
  } else if (deps.waitingForUser) {
    state = deps.canClarify ? "awaiting_answer" : "blocked";
  } else if (allStepsDelivered) {
    state = deps.effectiveAccepted ? "completed" : autoDeliveryPermitted ? "delivered" : "awaiting_acceptance";
  } else if (deps.steps.some((s) => s.status === "awaiting_release")) {
    state = "awaiting_release";
  } else if (
    deps.steps.some(
      (s) => s.limit || (s.status === "awaiting_review" && (s.attempt?.reviewGap || s.attempt?.changeRequests?.length)),
    )
  ) {
    state = "blocked";
  } else if (
    deps.steps.some((s) =>
      [
        "awaiting_submission",
        "verification_blocked",
        "needs_recheck",
        "stale",
        "failed",
        "cancelled",
        "rejected",
        "permission_changed",
        "uncertain",
      ].includes(s.status),
    )
  ) {
    state = "blocked";
  } else {
    state = "working";
  }

  // Live external delivery locator exists ONLY when the Work is actively in `delivered` state.
  const deliveryId = state === "delivered" ? outputKey : undefined;

  return {
    policy,
    coordinatorOwnedTeamReview,
    allLocalSafe,
    autoDeliveryPermitted,
    allStepsDelivered,
    outputKey,
    deliveryId,
    verification,
    state,
  };
}

/**
 * Dynamically derives the live status of a persisted delivery notification record without
 * mutating Work, Acceptance, or Read state.
 */
export function deriveNotificationStatus(
  rec: WorkNotificationRecord,
  w: Work | undefined,
  derived: DerivedDelivery | undefined,
  steps?: readonly DerivedStepInput[],
): WorkDeliveryStatus {
  if (!w || w.control === "cancelled") return "cancelled";
  if (w.control === "paused") return "paused";
  if (w.revision !== rec.revision) return "superseded";
  if (derived?.state === "completed" && derived.outputKey === rec.deliveryId) return "completed";
  if (derived?.state === "delivered" && derived.deliveryId === rec.deliveryId) return "delivered";
  if (derived?.allStepsDelivered && derived.outputKey && derived.outputKey !== rec.deliveryId) return "superseded";
  const hasInvalidatedStep = steps?.some((s) =>
    ["stale", "needs_recheck", "permission_changed", "verification_blocked", "module_unavailable"].includes(s.status),
  );
  if (hasInvalidatedStep) return "invalidated";
  const hasReplacedAttempt = w.steps.some((s) => {
    const a = active(w, s);
    return !a || !!a.redo || !a.items?.length;
  });
  return hasReplacedAttempt ? "superseded" : "invalidated";
}

/**
 * Single authority predicate shared by `work-views.ts` (`step.correction`) and
 * `work-tools.ts` (`keelbay_work_dispatch` retryOf).
 * Allows `"user"` or the active delegate owner to correct unaccepted `local` delivered
 * steps (including `state === "delivered"`, coordinator-owned `awaiting_acceptance`,
 * and already-approved steps) without writing a second review on the old attempt.
 */
export function canCorrectStep(
  actor: string,
  w: Work,
  s: Step,
  a: Attempt | undefined,
  status: string,
  access: {
    owns(actor: string, w: Work): boolean;
    authorized(w: Work, s: Step, requireAuto: boolean): boolean | undefined;
    assignmentBlock(w: Work, s: Step): string | undefined;
  },
  roomPaused: boolean,
  sealed: boolean,
  waiting: boolean,
  rules: Rules | undefined,
): boolean {
  if (w.control !== "active" || sealed || waiting || roomPaused) return false;
  if (w.rule && !rules) return false;
  if (!access.owns(actor, w)) return false;
  if (s.effect !== "local") return false;
  if (!a?.items?.length) return false;
  if (w.attempts.length >= MAX_ATTEMPTS) return false;
  if (!access.authorized(w, s, false) || access.assignmentBlock(w, s)) return false;
  return status === "delivered" || (status === "awaiting_review" && !!a.reviewGap);
}
