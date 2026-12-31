import type { ReviewComparison } from "@keelbay/core";
import { reviewFields } from "./work-review.js";
import { requireThat, type Host } from "./host.js";
import {
  active, stepOf, MAX_CHANGE_REQUESTS,
  type Attempt, type Evidence, type ReviewLink, type Rules, type Work,
} from "./model.js";
import { digest, hashOf } from "./publications.js";

type Issue = { reviewStepId: string; ref: string; item: string; currentRef?: string };
type Target = {
  stepId: string;
  retryOf: string;
  issues: Issue[];
  comparisons?: ReviewComparison[];
  correctionSelection: string;
  detail?: string;
};

// Several reviews may dispute different parts of one attempt. Redoing it
// invalidates them together. Expose pointers, never a pre-authorized reason.
export function openCorrections(w: Work, steps: { id: string; status: string }[], rules: Rules | undefined, host?: Host) {
  const groups = new Map<string, Target>();
  const pending = steps.filter(s => s.status === "awaiting_review");
  if (!pending.length || !rules?.changeRequests) return groups;
  const latestReuse = new Map(w.reuse?.map(r => [r.attemptId, r]));
  const current = new Map(w.steps.map(s => [s.id, active(w, s)]));
  const outputs = new Map<string, { producer: Attempt; item: Evidence }>();
  for (const s of steps) {
    if (s.status !== "delivered") continue;
    const producer = current.get(s.id);
    if (producer?.items) for (const item of producer.items) outputs.set(item.ref, { producer, item });
  }
  // The same exact binding applies to both objections and other findings.
  // Only a recorded equivalence can bridge different original references.
  function resolve(review: Attempt, ref: string) {
    const index = review.inputs.findIndex(i => i.ref === ref);
    const input = review.inputs[index];
    if (!input) return;
    const reuse = latestReuse.get(review.id);
    const currentRef = reuse?.state === "valid" && reuse.previous[index] === ref ? reuse.current[index] : ref;
    const match = currentRef && outputs.get(currentRef);
    if (match && match.item.name === input.name && hashOf(match.item) === hashOf(input)) return match;
  }
  const disputed = new Map<string, ReviewComparison>();
  for (const s of pending) {
    const review = current.get(s.id);
    if (!review?.items || !review.changeRequests?.length) continue;
    for (const { ref, reason } of review.changeRequests) {
      const match = resolve(review, ref);
      if (!match) continue;
      const { producer, item } = match;
      const currentRef = item.ref;
      disputed.set(currentRef, { ref: currentRef, reviews: [] });
      const stepId = producer.stepId;
      let group = groups.get(stepId);
      if (!group) {
        group = { stepId, retryOf: producer.id, issues: [], correctionSelection: "" };
        groups.set(stepId, group);
      }
      if (!group.issues.length) group.detail = reason;
      else delete group.detail;
      group.issues.push({ reviewStepId: s.id, ref, item: item.name, ...(currentRef !== ref ? { currentRef } : {}) });
    }
  }
  if (!disputed.size) return groups;
  for (const s of steps) {
    if (s.status !== "delivered" && s.status !== "awaiting_review") continue;
    const review = current.get(s.id);
    if (!review?.items || (!review.changeRequests && !review.reviewGap)) continue;
    const step = stepOf(w, s.id);
    // Only required decisions cover more than the items explicitly named.
    // Use the submission contract to exclude supporting material.
    const refs = step.requireInputReview
      ? (reviewFields(rules, w, step, review).reviewTargets ?? review.inputs)
      : review.changeRequests ?? [];
    for (const { ref } of refs) {
      const match = resolve(review, ref);
      const comparison = match && disputed.get(match.item.ref);
      if (!comparison) continue;
      const requested = review.changeRequests?.some(c => c.ref === ref);
      comparison.reviews.push({
        reviewStepId: s.id,
        ...(ref === comparison.ref ? {} : { reviewedRef: ref }),
        finding: review.reviewGap ? "gap" : requested ? review.review?.overrideChanges ? "overruled" : "requested"
          : review.changeRequests?.length ? "unmentioned" : "clear",
      });
    }
  }
  // A late opinion or policy/trust boundary change can alter the evidence without changing work revision.
  // Keep the ordered issue coordinates for attachments, and pin the exact
  // other attempts compared on these outputs plus active room boundary state.
  const roomBoundary = host?.roomBoundaryState(w.roomId);
  for (const group of groups.values()) {
    const refs = new Set(group.issues.map(i => i.currentRef ?? i.ref));
    const comparisons = [...refs].map(ref => disputed.get(ref)!).filter(c => c.reviews.length > 1);
    if (comparisons.length) group.comparisons = comparisons;
    group.correctionSelection = digest([
      "corrections/v2", w.workId, w.revision, group.retryOf,
      group.issues.map(i => [current.get(i.reviewStepId)!.id, i.ref]),
      comparisons.map(c => [c.ref, c.reviews.map(r => [current.get(r.reviewStepId)!.id, r.reviewedRef, r.finding])]),
      ...(roomBoundary ? [roomBoundary] : []),
    ]).slice(0, 32);
  }
  return groups;
}

// Only an explicit owner action may attach a reason. The set already
// authenticates the ordered (review attempt, ref) pairs within this producer.
type Audience = (sources: string[]) => boolean;
type Policy = Rules["changeRequests"];

function feedbackSources(review: Attempt) {
  // Work submission stamps every item with the same disclosure boundary.
  return [...new Set(review.items?.flatMap(item => item.resources ?? []))];
}

export function feedbackOffer(w: Work, group: Target, policy: Policy, canShare: Audience) {
  const { stepId, retryOf, correctionSelection } = group;
  const permitted = new Map<string, boolean>();
  const issues = group.issues.map(issue => {
    const id = issue.reviewStepId;
    if (!permitted.has(id)) {
      const review = active(w, stepOf(w, id))!;
      permitted.set(id, !!(policy && policy.feedbackVersion && canShare(feedbackSources(review))));
    }
    return permitted.get(id) ? { ...issue, canAttach: true } : issue;
  });
  return { stepId, retryOf, correctionSelection, issues, comparisons: group.comparisons, attachmentLimit: MAX_CHANGE_REQUESTS };
}

export function selectFeedback(
  w: Work, group: Target, wanted: Pick<Issue, "reviewStepId" | "ref">[], policy: Policy, canShare: Audience,
) {
  requireThat(w.rule && policy && policy.feedbackVersion, "correction_changed");
  const pending = new Set(wanted.map(i => JSON.stringify([i.reviewStepId, i.ref])));
  const attached: ReviewLink[] = [];
  const sources = new Set<string>();
  for (const issue of group.issues) {
    if (!pending.delete(JSON.stringify([issue.reviewStepId, issue.ref]))) continue;
    const review = active(w, stepOf(w, issue.reviewStepId))!;
    attached.push({ reviewAttemptId: review.id, ref: issue.ref });
    for (const source of feedbackSources(review)) sources.add(source);
  }
  requireThat(attached.length === wanted.length, "correction_changed");
  const origins = [...sources];
  requireThat(canShare(origins), "feedback_unavailable", 403);
  w.rule.version = Math.max(w.rule.version, policy.feedbackVersion);
  return { attached, origins };
}

// Do not expose other inputs, raw evidence handles, quotes or the full report.
// The source review can be inactive by design: redoing its producer retired it.
export function feedbackView(w: Work, attempt?: Attempt) {
  if (!attempt?.redo?.attached?.length) return;
  const { attached, ...redo } = attempt.redo;
  const reviewNotes = attached.map(({ reviewAttemptId, ref }) => {
    const review = w.attempts.find(a => a.id === reviewAttemptId);
    const item = review?.inputs.find(i => i.ref === ref);
    const request = review?.changeRequests?.find(c => c.ref === ref);
    requireThat(item && request, "correction_changed");
    return { item: item.name, reason: request.reason };
  });
  return { redo, reviewNotes };
}
