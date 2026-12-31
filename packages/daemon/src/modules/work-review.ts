import { isStepOutput } from "@keelbay/core";
import type { z } from "zod";
import { createAdjudicationSession } from "./adjudication.js";
import { requireThat } from "./host.js";
import {
  active,
  type Attempt,
  type Attestation,
  type Evidence,
  type Requirement,
  type Rules,
  type Step,
  type Work,
  type submit,
} from "./model.js";
import { hashOf } from "./publications.js";

// Unscoped contracts keep the original set of eligible upstream outputs.
// Match the producer and item together. Neither array positions (which may
// include shared originals) nor an item name identify a plan input.
export function markedSubjects(inputs: Requirement[]) {
  const marked = inputs.filter(i => i.review);
  return marked.length ? marked : undefined;
}

export function sameOutput(input: Requirement, item: Evidence) {
  return isStepOutput(item) && input.stepId === item.manifest?.producer?.stepId && input.item === item.name;
}

export type ReviewTarget = { stepId: string; name: string; ref: string; quoteRequired: boolean };

export function reviewFields(rules: Rules | undefined, w: Work, step: Step, a: Attempt) {
  const changes = !!rules?.changeRequests && !rules.selectsOriginal?.(w, step) && a.inputs.some(isStepOutput);
  const reviewTargets =
    changes && step.requireInputReview
      ? markedSubjects(rules.inputs(w, step))?.map(link => {
          const item = a.inputs.find(i => sameOutput(link, i));
          requireThat(item, "missing_input", 422);
          return { stepId: link.stepId, name: link.item, ref: item.ref, quoteRequired: link.review === "quoted" };
        })
      : undefined;
  return {
    reviewTargets,
    candidates: !!rules?.candidateReview?.(w, step),
    changes,
    gap: changes && !!step.requireInputReview,
  };
}

/** Merge top-level `input.attestations` and per-output `item.attestedRef`, rejecting duplicates or conflicting verdicts. */
export function collectEffectiveAttestations(input: z.output<typeof submit>): Attestation[] {
  const byRef = new Map<string, Attestation>();
  for (const att of input.attestations ?? []) {
    requireThat(!byRef.has(att.ref), "duplicate_attestation_target", 422);
    byRef.set(att.ref, att);
  }
  for (const item of input.items) {
    if (!item.attestedRef) continue;
    const prev = byRef.get(item.attestedRef.ref);
    if (prev) {
      requireThat(
        prev.contentHash === item.attestedRef.contentHash && prev.verdict === item.attestedRef.verdict,
        "conflicting_review_decision",
        422,
      );
    } else {
      byRef.set(item.attestedRef.ref, { ...item.attestedRef });
    }
  }
  return [...byRef.values()];
}

export type RecordReviewGuards = {
  /** Must verify reviewer's own `(actor, bindingEpoch, attemptId)` reached `coverage === "complete"` on `item`. */
  verifyCompleteRead?: (item: Evidence) => void;
  /** Must verify disjoint `(sessionId, nativeIdentity, AgentIdentity)` vs upstream producer attempt on independent/blind review. */
  verifyIndependentIdentity?: (producerAttempt: Attempt | undefined, item: Evidence) => void;
};

/** Called inside the submission transaction after full input coverage and
 * consumption checks. Only the worker decides. Report prose is never parsed. */
export function recordReview(
  w: Work,
  step: Step,
  a: Attempt,
  rules: Rules | undefined,
  input: z.output<typeof submit>,
  verified: ReadonlyMap<string, string> | undefined,
  guards?: RecordReviewGuards,
  precollectedAttestations?: Attestation[],
) {
  const { changeRequests, reviewGap, candidateReviews } = input;
  const fields = reviewFields(rules, w, step, a);
  const effectiveAttestations = precollectedAttestations ?? collectEffectiveAttestations(input);

  // Validate version-pinned reviewer attestations (T1 checks #1-#4, ui-check).
  if (effectiveAttestations.length > 0) {
    requireThat(fields.changes, "attestations_not_supported", 422);
    const upstreamByRef = new Map(a.inputs.filter(isStepOutput).map(item => [item.ref, item]));
    for (const att of effectiveAttestations) {
      const targetInput = upstreamByRef.get(att.ref);
      const targetRule = fields.reviewTargets?.find(t => t.ref === att.ref);
      requireThat(targetInput && (!fields.reviewTargets || targetRule), "invalid_attestation_target", 422);
      // T1 Check #1: reviewer's own complete independent read receipt on current `(attemptId, bindingEpoch)`.
      guards?.verifyCompleteRead?.(targetInput);
      // T1 Check #2: exact content hash & live upstream producer version fence (stale -> 409 stale_input).
      requireThat(att.contentHash === hashOf(targetInput), "stale_input", 409);
      const producerStepId = targetInput.manifest?.producer?.stepId;
      const producerStep = producerStepId ? w.steps.find(s => s.id === producerStepId) : undefined;
      const producerAttempt = producerStep ? active(w, producerStep) : undefined;
      if (producerStep) {
        const liveItem = producerAttempt?.items?.find(i => i.ref === att.ref);
        requireThat(liveItem && hashOf(liveItem) === att.contentHash, "stale_input", 409);
      }
      // T1 Check #3: real disjoint identity on independent/blind reviews.
      if (step.reviewMode === "independent" || step.reviewMode === "blind") {
        guards?.verifyIndependentIdentity?.(producerAttempt, targetInput);
      }
    }
  }

  // T1 Check #4: tripartite state consistency & mutual exclusion across attestations x changeRequests x reviewGap.
  const gapAtts = effectiveAttestations.filter(att => att.verdict === "gap");
  const needsChangesAtts = effectiveAttestations.filter(att => att.verdict === "needs_changes");
  const confirmedAtts = effectiveAttestations.filter(att => att.verdict === "confirmed");

  if (gapAtts.length > 0) {
    requireThat(needsChangesAtts.length === 0 && confirmedAtts.length === 0, "conflicting_review_decision", 422);
    requireThat(reviewGap !== undefined, "review_gap_required", 422);
  }
  if (reviewGap !== undefined) {
    requireThat(fields.gap && w.rule && rules?.changeRequests, "review_gap_not_supported", 422);
    requireThat(!changeRequests, "conflicting_review_decision", 422);
    requireThat(needsChangesAtts.length === 0 && confirmedAtts.length === 0, "conflicting_review_decision", 422);
    // Older readers would treat a report without objections as delivered.
    // Raise the minimum rule version atomically with the first such report.
    w.rule.version = Math.max(w.rule.version, rules.changeRequests.gapVersion);
    a.reviewGap = reviewGap;
  } else {
    const requiredTargets = fields.reviewTargets?.map(t => t.ref) ?? a.inputs.filter(isStepOutput).map(i => i.ref);
    const attestedRefs = new Set(effectiveAttestations.map(att => att.ref));
    const allTargetsConfirmedByAttestation =
      effectiveAttestations.length > 0 &&
      needsChangesAtts.length === 0 &&
      gapAtts.length === 0 &&
      requiredTargets.length > 0 &&
      requiredTargets.every(ref => attestedRefs.has(ref));

    if (needsChangesAtts.length > 0) {
      requireThat(changeRequests !== undefined, "change_request_required_for_needs_changes", 422);
      const changeRefSet = new Set(changeRequests.map(c => c.ref));
      for (const att of needsChangesAtts) {
        requireThat(changeRefSet.has(att.ref), "change_request_required_for_needs_changes", 422);
      }
    }

    requireThat(
      !step.requireInputReview || changeRequests !== undefined || allTargetsConfirmedByAttestation,
      "input_review_required",
      422,
    );

    if (changeRequests) {
      for (const att of confirmedAtts) {
        requireThat(!changeRequests.some(c => c.ref === att.ref), "conflicting_review_decision", 422);
      }
      requireThat(changeRequests.length || step.requireInputReview, "invalid_change_target", 422);
      requireThat(fields.changes, "change_requests_not_supported", 422);
      const remaining = new Map(a.inputs.filter(isStepOutput).map(item => [item.ref, item]));
      for (const { ref, quote } of changeRequests) {
        const item = remaining.get(ref);
        const target = fields.reviewTargets?.find(t => t.ref === ref);
        requireThat(item && (!fields.reviewTargets || target), "invalid_change_target", 422);
        remaining.delete(ref);
        requireThat(!target?.quoteRequired || quote, "review_quote_required", 422);
        if (quote !== undefined)
          requireThat(verified?.get(ref) === hashOf(item), "review_quote_not_found", 422);
      }
      a.changeRequests = changeRequests;
    } else if (allTargetsConfirmedByAttestation) {
      // Confirmed attestations covering every required target satisfy requireInputReview cleanly
      // with zero redundant prose rewrites and keep downstream feedback projections aligned (`clear`).
      a.changeRequests = [];
    }
  }

  if (effectiveAttestations.length > 0) {
    a.attestations = effectiveAttestations;
  }
  if (candidateReviews) {
    requireThat(fields.candidates, "candidate_reviews_not_supported", 422);
    const candidateOutputs = a.inputs.filter(isStepOutput);
    if (candidateOutputs.length > 0) {
      const uniqueReviewed = new Set(candidateReviews.map((cr) => cr.ref));
      requireThat(
        uniqueReviewed.size === candidateReviews.length && uniqueReviewed.size === candidateOutputs.length,
        "review_each_candidate_once",
        422,
      );
      const adj = createAdjudicationSession({
        candidates: candidateOutputs.map((item) => item.ref),
        originals: candidateOutputs.map((item) => ({
          id: item.ref,
          text: item.text ?? "",
          digest: hashOf(item),
        })),
        requiredOriginals: candidateOutputs.map((item) => item.ref),
      });
      const matrixRes = adj.recordDisagreements(
        candidateReviews.map((cr) => ({
          question: cr.reason,
          entries: [cr.ref],
          sources: [cr.ref],
        })),
      );
      requireThat(
        matrixRes.ok,
        !matrixRes.ok && (matrixRes.error.startsWith("candidate_uncovered:") || matrixRes.error.startsWith("unknown_candidate:"))
          ? "review_each_candidate_once"
          : matrixRes.ok ? "" : matrixRes.error,
        422,
      );
      for (const item of candidateOutputs) {
        const readRes = adj.recordRead(item.ref, hashOf(item));
        requireThat(readRes.ok, readRes.ok ? "" : readRes.error, 422);
      }
    }
    a.candidateReviews = candidateReviews;
  }
}
