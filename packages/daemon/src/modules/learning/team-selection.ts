import { isStepOutput } from "@keelbay/core";
import type { IndividualChecks } from "./individual.js";
import { requireThat } from "../host.js";
import { policyOf, resolveContract, type Policy, type TeamData, type Facts } from "./team-policy.js";
import { active, type Work, type Attempt, type Rules } from "../model.js";
import type { WorkService } from "../work.js";
import type { AssetVersion } from "./asset-contract.js";
import type { Registry } from "./registry.js";

export const material = (objective: string) => objective.trim().toLowerCase();
export const reviewId = "review";
// Output references always use the "output:" prefix. A negative review is
// an explicit result, distinct from a missing or unverifiable review.
export const noSelection = "none";

export function vote(answers: string[]) {
  const counts = new Map<string, number>();
  for (const text of answers) counts.set(text, (counts.get(text) ?? 0) + 1);
  let pick = 0;
  for (let i = 1; i < answers.length; i++) if (counts.get(answers[i]!)! > counts.get(answers[pick]!)!) pick = i;
  return { pick, tied: [...counts.values()].filter(n => n === counts.get(answers[pick]!)).length > 1 };
}
// No expected answer is visible to the selector. Apply the same frozen
// reviewer check to the same original text in offline and live selection.
export function checkOf(reg: Registry, v?: AssetVersion) {
  if (!v?.reviewCheck) return;
  const check = reg.version(v.reviewCheck);
  const service = reg.host.service<IndividualChecks>("individual");
  requireThat(check && service && reg.intrinsic(check), "joint_check_unqualified");
  return { check, service };
}
export function choose(
  facts: Facts, answers: string[], config: Policy, review?: ReturnType<typeof checkOf>, legacy = false,
) {
  return rankByAssignment(answers, config, resolveContract(facts,config)?.primary, review, legacy);
}
function rankByAssignment(answers: string[], config: Policy, primary: string | undefined,
  review?: ReturnType<typeof checkOf>, legacy = false, evidence?: CandidateEvidence[]) {
  const flagged = review ? answers.flatMap((answer, i) => {
    const reject = legacy
      ? review.service.historicalFlag(review.check, answer)
      : review.service.check(review.check, answer).length > 0;
    return reject ? [i] : [];
  }) : [];
  return { ...selectAnswer(answers, flagged, primary, config.members, evidence), flagged };
}
export type CandidateEvidence = {
  grounded?: boolean;
  inputCoverage?: number;
  verifiedFacts?: number;
  independent?: boolean;
  checkPasses?: number;
  checkFlags?: number;
  basis?: string;
};

const GROUNDED_TIER_SCORE = 1000;

function finiteNonNegative(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0;
}

function evidenceScore(e?: CandidateEvidence): number {
  if (!e) return 0;
  let score = 0;
  if (e.grounded) score += GROUNDED_TIER_SCORE;
  score += Math.min(1, finiteNonNegative(e.inputCoverage)) * 40;
  score += Math.min(20, finiteNonNegative(e.verifiedFacts)) * 5;
  if (e.independent) score += 10;
  const passes = finiteNonNegative(e.checkPasses);
  const flags = finiteNonNegative(e.checkFlags);
  const totalChecks = passes + flags;
  if (totalChecks > 0) {
    const passRate = passes / totalChecks;
    score += passRate * (20 + Math.min(10, passes) * 2);
    if (flags > 0) {
      score -= 25 + Math.min(20, flags) * 15;
    }
  }
  return score;
}

export function selectAnswer(
  answers: string[],
  flagged: number[],
  primary: string | undefined,
  members: string[],
  evidence?: CandidateEvidence[],
) {
  // A failed preliminary check does not prohibit an independent reviewer
  // from choosing an answer, but a wholly flagged set has no recommendation.
  const eligible = answers.map((_, i) => i).filter((i) => !flagged.includes(i));
  if (!eligible.length) return { index: -1, basis: "all_flagged" };
  const preferred = primary ? members.indexOf(primary) : -1;
  // When structured factual/coverage/independence evidence is available and differentiates
  // candidates, prefer stronger grounded evidence over ungrounded majority consensus or raw primary rank.
  if (evidence && evidence.length === answers.length) {
    const scores = eligible.map((i) => evidenceScore(evidence[i]));
    const maxScore = Math.max(...scores);
    const minScore = Math.min(...scores);
    if (maxScore > minScore) {
      const top = eligible.filter((_, idx) => scores[idx] === maxScore);
      if (top.length === 1) {
        const winnerIndex = top[0]!;
        return {
          index: winnerIndex,
          basis: evidence[winnerIndex]?.grounded ? "evidence_grounded" : "evidence_partial",
        };
      }
      if (top.includes(preferred)) return { index: preferred, basis: "evidence_primary" };
      const { pick, tied } = vote(top.map((i) => answers[i]!));
      return { index: top[pick]!, basis: tied ? "evidence_tiebreak" : "evidence_vote" };
    }
  }
  if (eligible.includes(preferred)) return { index: preferred, basis: "assigned_primary" };
  const { pick, tied } = vote(eligible.map(i => answers[i]!));
  return { index: eligible[pick]!, basis: tied ? "roster_tiebreak" : "eligible_vote" };
}
// Hold the other half of the previous pair fixed for each single change.
// Reuse the two original sets of flags, without invoking either check again.
export function singleChanges(
  facts: Facts, answers: string[],
  previous: Policy, priorFlags: number[],
  current: Policy, currentFlags: number[],
) {
  return {
    routing: selectAnswer(answers, priorFlags, resolveContract(facts,current)?.primary, current.members).index,
    reviewCheck: selectAnswer(answers, currentFlags, resolveContract(facts,previous)?.primary, previous.members).index,
  };
}
function candidateAnswers(policy: Policy, a: Attempt) {
  const candidates = a.inputs.filter(isStepOutput);
  requireThat(candidates.length === policy.members.length, "original_not_available");
  return policy.members.map((member, index) => {
    const input = candidates[index];
    requireThat(input && input.name === "answer" && input.kind === "text", "original_not_available");
    return { member, ref: input.ref, text: input.text };
  });
}

export const acceptedChoices: NonNullable<Rules["choices"]> = w => {
  const step = w.steps.find(s => s.id === reviewId);
  const review = step && active(w, step);
  const choice = review?.items?.find(i => i.name === "selection")?.text;
  if (!review || !choice) return;
  const members = review.inputs.filter(isStepOutput);
  if (choice !== noSelection && !members.some(i => i.ref === choice)) return;
  return Object.fromEntries(members.map(({ ref }) => [
    ref, choice === noSelection ? "none_selected" : ref === choice ? "selected" : "not_selected",
  ]));
};

export function validateChoice(
  policy: Policy, a: Attempt, selected: string | undefined, reviewsRequired: boolean,
) {
  const answers = candidateAnswers(policy, a);
  requireThat(
    selected && (selected === noSelection || answers.some(i => i.ref === selected)),
    "unknown_selection",
    422,
  );
  const reviews = a.candidateReviews;
  if (!reviewsRequired) return;
  requireThat(reviews, "candidate_reviews_required", 422);
  const byRef = new Map(reviews.map(r => [r.ref, r]));
  requireThat(reviews.length === answers.length && byRef.size === answers.length &&
    answers.every(i => byRef.has(i.ref)), "review_each_candidate_once", 422);
  for (const i of answers) {
    const first = answers.find(j => j.text === i.text)!;
    requireThat(byRef.get(i.ref)!.eligible === byRef.get(first.ref)!.eligible, "conflicting_candidate_reviews", 422);
  }
  requireThat(selected === noSelection || byRef.get(selected)!.eligible, "ineligible_selection", 422);
}

function selected(originals: ReturnType<typeof candidateAnswers>, result: ReturnType<typeof choose>) {
  const { index, flagged, basis } = result;
  return {
    originals,
    recommended: originals[index]?.ref ?? noSelection,
    basis,
    flagged: flagged.map((i) => originals[i]!.ref),
  };
}

function liveCandidateEvidence(
  reg: Registry,
  w: Pick<Work, "rule"> & { workId?: string; attempts?: Attempt[] },
  originals: ReturnType<typeof candidateAnswers>,
): CandidateEvidence[] | undefined {
  const fullWork =
    "attempts" in w && Array.isArray(w.attempts)
      ? (w as Work)
      : w.workId
        ? reg.host.store.records<Work>("work").get(w.workId)
        : undefined;
  const workSvc = reg.host.service<WorkService>("work");
  if (!fullWork || !workSvc) return undefined;
  const results: CandidateEvidence[] = [];
  for (const { member, ref } of originals) {
    const authorAtt = fullWork.attempts.find(
      (att) => att.assignee.sessionId === member && att.items?.some((it) => it.ref === ref),
    );
    if (!authorAtt) return undefined;
    try {
      const audit = workSvc.evidence.view(fullWork, "user", { assigneeAttemptId: authorAtt.id });
      const receipt = audit.attempts.find((att) => att.id === authorAtt.id);
      if (!receipt) return undefined;
      const totalInputs = receipt.inputCoverage.length;
      const completeCount = receipt.inputCoverage.filter((c) => c.coverage === "complete").length;
      const partialCount = receipt.inputCoverage.filter((c) => c.coverage === "partial").length;
      const inputCoverage = totalInputs > 0 ? (completeCount + 0.5 * partialCount) / totalInputs : 0;
      const checkOutputs = (receipt.checks ?? []).flatMap((c) => c.outputs);
      const checkPasses = checkOutputs.filter((o) => o.verdict === "pass").length;
      const checkFlags = checkOutputs.filter((o) => o.verdict !== "pass").length;
      const grounded = totalInputs > 0 && completeCount > 0;
      const independent = grounded && !authorAtt.inputs.some(isStepOutput);
      results.push({
        grounded,
        inputCoverage,
        verifiedFacts: completeCount,
        independent,
        checkPasses,
        checkFlags,
      });
    } catch {
      return undefined;
    }
  }
  return results;
}

export function selection(
  reg: Registry,
  v: AssetVersion,
  w: Pick<Work, "rule"> & { workId?: string; attempts?: Attempt[] },
  a: Attempt,
) {
  const policy = policyOf(v);
  const originals = candidateAnswers(policy, a);
  const evidence = liveCandidateEvidence(reg, w, originals);
  return selected(
    originals,
    rankByAssignment(
      originals.map(i => i.text),
      policy,
      (w.rule!.data as TeamData).contract?.primary,
      checkOf(reg, v),
      false,
      evidence,
    ),
  );
}

/** Recreate the choice with the flags actually shown. An existing score
 * can also attest to a prior screen. Do not reinterpret an older undecided
 * comparison when an input depends on a newer field validator. */
export function reviewedSelection(
  reg: Registry, v: AssetVersion, w: Pick<Work, "rule"> & {
    workId?: string;
    attempts?: Attempt[]
  }, a: Attempt, flags?: string[],
) {
  if (!v.reviewCheck) return selection(reg, v, w, a);
  const policy = policyOf(v);
  const originals = candidateAnswers(policy, a);
  const answers = originals.map(i => i.text);
  const evidence = liveCandidateEvidence(reg, w, originals);
  if (!flags) {
    const review = checkOf(reg, v)!;
    if (review.service.changedScreen(review.check, answers)) return { originals };
    return selected(
      originals,
      rankByAssignment(answers, policy, (w.rule!.data as TeamData).contract?.primary, review, false, evidence),
    );
  }
  const flagged = originals.flatMap((item, i) => flags.includes(item.ref) ? [i] : []);
  if (flagged.length !== flags.length) return { originals };
  return selected(
    originals,
    {
      ...selectAnswer(answers, flagged, (w.rule!.data as TeamData).contract?.primary, policy.members, evidence),
      flagged,
    },
  );
}
