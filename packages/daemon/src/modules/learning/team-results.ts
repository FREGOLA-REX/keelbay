import { policyOf, type TeamData } from "./team-policy.js";
import { isStepOutput, put } from "@keelbay/core";
import { z } from "zod";
import { type Host, id, requireThat } from "../host.js";
import { fingerprint } from "../catalog.js";
import type { WorkService } from "../work.js";
import type { AssetVersion } from "./asset-contract.js";
import type { Registry } from "./registry.js";
import type { EvaluationHistory, ObservedWork, TestHarness } from "./evaluation.js";
import {
  checkOf, choose, material, noSelection, reviewId, reviewedSelection, singleChanges,
} from "./team-selection.js";
import {
  assessChoices,
  choiceSummary,
  type Assessment,
  answerHash,
  measure,
  sameMeasurement,
  scoreInput,
  scoreLimits,
  type Measurement,
} from "./team-scoring.js";

type ScoreRecord = Measurement & {
  status: "scored";
  workId: string;
  attemptId: string;
  version: string;
  candidates: string[];
  at: string;
  withheld?: true;
  recommended: string;
  selected: string;
  reviewCheck?: string;
  flagged?: string[];
};
type ExactScore = Extract<ScoreRecord, { rubric: "owner_exact_match" }>;

// A previous release assumes every row with a matching workId is an exact
// comparison. Keep the same attempt key (so it cannot overwrite this score)
// but put a new rubric in an envelope that old readers cannot attribute.
type StoredScore = ExactScore | { rating: Extract<ScoreRecord, { rubric: "owner_points" }> };
type Scores = ReadonlyMap<string, StoredScore>;
function recordedScore(scores: Scores, attemptId: string) {
  const row = scores.get(attemptId);
  return row && "rating" in row ? row.rating : row;
}

// Both individual score reads and the aggregate must apply the same live
// Work decision. A new attempt with identical text is still a new review.
function currentReview(reg: Registry, w: ObservedWork["view"], scores: Scores) {
  if (!w || !("rule" in w) || w.rule?.module !== "team" || w.control !== "active") return;
  const step = w.steps.find((s) => s.id === reviewId);
  if (step?.status !== "delivered" || !step.attempt?.items) return;
  const a = step.attempt,
    assignment = w.rule.data as TeamData,
    v = reg.version(assignment.version)!;
  const candidates = a.inputs.filter(isStepOutput).map(i => i.ref);
  const selected = a.items!.find((r) => r.name === "selection")?.text;
  if (!selected || (selected !== noSelection && !candidates.includes(selected))) return;
  const prior = recordedScore(scores, a.id);
  const recorded = prior?.workId === w.workId && prior.version === v.id && prior.reviewCheck === v.reviewCheck &&
    prior.attemptId === a.id && prior.selected === selected && sameRefs(prior.candidates, candidates);
  const { sessionId, epoch } = a.assignee;
  const snapshot = reg.host.store.provenance.flaggedRefs(sessionId, epoch, a.id, v.id);
  const choice = reviewedSelection(reg, v, w, a, snapshot ?? (recorded ? prior.flagged : undefined));
  const { originals } = choice;
  const screen = "recommended" in choice ? choice : undefined;
  return {
    workId: w.workId,
    objective: w.objective, facts: assignment.facts,
    legacy: snapshot === undefined,
    attemptId: a.id,
    at: a.submittedAt ?? a.createdAt,
    accepted: !!w.accepted?.attemptIds.includes(a.id),
    originals,
    judgments: a.candidateReviews,
    candidates,
    details: {
      version: v.id,
      ...(assignment.withholdRecommendation ? { withheld: true as const } : {}),
      recommended: screen?.recommended,
      selected,
      ...(v.reviewCheck ? { flagged: screen?.flagged, reviewCheck: v.reviewCheck } : {}),
    },
  };
}
const sameRefs = (a: string[], b: string[]) => a.length === b.length && a.every((ref, i) => ref === b[i]);
function currentScore(scores: Scores, r: NonNullable<ReturnType<typeof currentReview>>) {
  const s = recordedScore(scores, r.attemptId);
  const d = r.details;
  if (
    s &&
    s.workId === r.workId &&
    s.attemptId === r.attemptId &&
    s.version === d.version &&
    sameRefs(s.candidates, r.candidates) &&
    s.withheld === d.withheld &&
    s.recommended === d.recommended &&
    s.selected === d.selected &&
    s.reviewCheck === d.reviewCheck &&
    sameRefs(s.flagged ?? [], d.flagged ?? [])
  )
    return s;
}
function compared(s: ScoreRecord, review: NonNullable<ReturnType<typeof currentReview>>) {
  const assessment = assessChoices(s, review.judgments);
  return assessment ? { ...s, ...assessment } : s;
}
function outcome(s?: ScoreRecord) {
  if (!s) return "unscored";
  if (s.rubric === "owner_points") return "rated";
  if (s.candidate === null) return "abstained";
  if (!s.best) return "no_match";
  // Selecting another answer without seeing a recommendation is neither
  // correcting nor overturning it.
  if (s.withheld) return s.candidate ? "matched" : "missed";
  if (s.candidate) return s.recommendationLoss === 1 ? "corrected" : "matched";
  return s.recommendationLoss === 0 ? "overturned" : "missed";
}
type Scored = { review: NonNullable<ReturnType<typeof currentReview>>; score: ExactScore };
type Difference = "known" | "repeat" | "gained" | "lost";

function frozenBaseline(reg: Registry, version: AssetVersion, hash: string, members: string[]) {
  if (hash === "builtin") return { kind: "vote" as const, rule: { members, contracts: [] } };
  const prior = version.baseline && reg.version(version.baseline);
  // A retired version can supply evidence, never authorizations or work.
  if (!prior || prior.hash !== hash || !reg.transferable(prior, undefined, version.assetId)) return;
  const rule = policyOf(prior);
  if (!sameRefs(rule.members, members)) return;
  return { kind: "previous" as const, rule, check: checkOf(reg, prior) };
}

/** Replay the frozen selector on the same answers, with no model calls or
 * additional reads. Never infer a win from a missing recommendation, a tie
 * in aggregate accuracy, or the outcome of a different set of authors. */
function compareWork(reg: Registry, version: AssetVersion, rows: Scored[], history: EvaluationHistory) {
  const config = policyOf(version);
  const prior = frozenBaseline(reg, version, history.baselineHash, config.members);
  const before = prior && { baselineMatches: 0, gained: 0, lost: 0 };
  const differences = new Map<string, Difference>();
  const joint = prior && version.reviewCheck ? { routingOnly: 0, checkOnly: 0 } : undefined;
  // An answer choice can change an exact match only when some, but not
  // all, authors matched. Abstaining can also forgo a unanimous match.
  const mixed = { objectives: 0, recommended: 0, selected: 0, corrected: 0, overturned: 0, declined: 0 };
  let mixedBaseline = 0;
  const authors = config.members.map(() => 0);
  const seen = new Set<string>();
  const counts = { known: 0, repeated: 0, accepted: 0, available: 0,
    recommended: 0, selected: 0, declined: 0, noRecommendation: 0, declinedWithMatch: 0 };
  // Deduplicate before looking at any score. Break timestamp ties by the
  // immutable attempt id, independent of SQLite iteration and refresh order.
  rows.sort((a, b) => a.review.at.localeCompare(b.review.at) || a.review.attemptId.localeCompare(b.review.attemptId));
  for (const { review, score } of rows) {
    const key = fingerprint(material(review.objective));
    if (history.known(key, review.at)) {
      differences.set(review.attemptId, "known");
      counts.known++;
      continue;
    }
    if (seen.has(key)) {
      differences.set(review.attemptId, "repeat");
      counts.repeated++;
      continue;
    }
    seen.add(key);
    const answers = review.originals.map(o => o.text);
    const hits = answers.map(answer => answerHash(review, answer) === score.targetHash);
    hits.forEach((hit, i) => { if (hit) authors[i]!++; });
    const recommended = !!hits[review.candidates.indexOf(score.recommended)];
    if (review.accepted) counts.accepted++;
    const available = hits.some(Boolean);
    const split = available && !hits.every(Boolean);
    if (available) counts.available++;
    if (split) {
      mixed.objectives++;
      if (recommended) mixed.recommended++;
      if (score.candidate) mixed.selected++;
      if (score.candidate === null) mixed.declined++;
      const result = outcome(score);
      if (result === "corrected" || result === "overturned") mixed[result]++;
    }
    if (recommended) counts.recommended++;
    if (score.candidate) counts.selected++;
    if (score.candidate === null) {
      counts.declined++;
      if (available) counts.declinedWithMatch++;
    }
    if (score.recommended === noSelection) counts.noRecommendation++;
    if (before && prior) {
      // Use the screening semantics of this delivery on both sides.
      const original = choose(review.facts, answers, prior.rule, prior.check, review.legacy);
      const match = !!hits[original.index];
      if (match) {
        before.baselineMatches++;
        if (split) mixedBaseline++;
      }
      if (recommended !== match) {
        const difference = recommended ? "gained" : "lost";
        before[difference]++;
        differences.set(review.attemptId, difference);
      }
      if (joint) {
        const flagged = review.originals.flatMap((o, i) => score.flagged?.includes(o.ref) ? [i] : []);
        const changes = singleChanges(review.facts, answers, prior.rule, original.flagged, config, flagged);
        if (hits[changes.routing]) joint.routingOnly++;
        if (hits[changes.reviewCheck]) joint.checkOnly++;
      }
    }
  }
  const comparison = {
    objectives: seen.size,
    ...counts,
    mixed: prior ? { ...mixed, baselineMatches: mixedBaseline } : mixed,
    strongest: Math.max(...authors),
    baseline: prior?.kind ?? "unavailable",
    ...before,
    ...joint,
  };
  return { comparison, differences };
}

function cohort(reg: Registry, scores: Scores, v: AssetVersion, roots: ObservedWork[],
  history: () => EvaluationHistory) {
  const counts = {
    reviewed: 0,
    declared: 0,
    scored: 0,
    acceptedScored: 0,
    withMatch: 0,
    recommended: 0,
    recommendationMatches: 0,
    selected: 0,
    selectionMatches: 0,
    corrected: 0,
    overturned: 0,
    missed: 0,
  };
  const scored: Scored[] = [];
  const ratings = { reviews: 0, accepted: 0, selected: 0, belowBest: 0 };
  const assessed = choiceSummary();
  const recent: {
    workId: string;
    attemptId: string;
    at: string;
    accepted: boolean;
    result: ReturnType<typeof outcome>;
    declinedWithMatch?: boolean;
    pointLoss?: number | null;
    assessment?: Assessment;
  }[] = [];
  for (const root of roots) {
    const r = currentReview(reg, root.view, scores);
    if (!r || r.details.version !== v.id) continue;
    counts.reviewed++;
    if (!root.used.has(r.attemptId)) continue;
    counts.declared++;
    const score = currentScore(scores, r);
    const result = outcome(score);
    const assessment = score && assessChoices(score, r.judgments);
    const { workId, attemptId, at, accepted } = r;
    recent.push({
      workId, attemptId, at, accepted, result,
      ...(assessment ? { assessment } : {}),
      ...(score?.rubric === "owner_points"
        ? { pointLoss: score.loss }
        : score?.candidate === null ? { declinedWithMatch: !!score.best } : {}),
    });
    if (!score) continue;
    if (score.rubric === "owner_points") {
      if (assessment) assessed.add(assessment);
      ratings.reviews++;
      if (accepted) ratings.accepted++;
      if (score.loss !== null) ratings.selected++;
      if (score.loss) ratings.belowBest++;
      continue;
    }
    scored.push({ review: r, score });
    counts.scored++;
    if (accepted) counts.acceptedScored++;
    if (score.best) counts.withMatch++;
    if (score.recommendationLoss !== null) {
      counts.recommended++;
      if (score.best && score.recommendationLoss === 0) counts.recommendationMatches++;
    }
    if (score.candidate !== null) counts.selected++;
    if (score.candidate) counts.selectionMatches++;
    if (score.loss === 1) counts.missed++;
    if (result === "corrected" || result === "overturned") counts[result]++;
  }
  recent.sort((a, b) => b.at.localeCompare(a.at) || a.attemptId.localeCompare(b.attemptId));
  const replay = scored.length ? compareWork(reg, v, scored, history()) : undefined;
  return {
    ...counts,
    ...(ratings.reviews ? { ratings: { ...ratings, ...assessed.result() } } : {}),
    recent: recent.slice(0, 10).map(row => {
      const difference = replay?.differences.get(row.attemptId);
      return difference ? { ...row, difference } : row;
    }),
    ...(replay ? { comparison: replay.comparison } : {}),
  };
}

export function teamResults(host: Host, reg: Registry, work: WorkService, owner: (actor: string) => boolean) {
  const table = "learning.team.scores";
  const scores = host.store.records<StoredScore>(table);
  const report: TestHarness["activity"] = (v, roots, history) => {
    // A same-goal pair must keep one observation on each side. Group before
    // deduplication and never add an unseen recommendation to the shown arm.
    const split = () => ({ shown: [] as ObservedWork[], withheld: [] as ObservedWork[] });
    const ordinary = split();
    const perCandidate = split();
    for (const root of roots) {
      const w = root.view;
      const policy = w && "rule" in w && w.rule?.module === "team" ? w.rule.data as TeamData : undefined;
      const group = policy?.requireCandidateReview ? perCandidate : ordinary;
      (policy?.withholdRecommendation ? group.withheld : group.shown).push(root);
    }
    let memo: EvaluationHistory | undefined;
    const load = () => memo ??= history();
    const groups = ({ shown, withheld }: ReturnType<typeof split>) => ({
      ...cohort(reg, scores, v, shown, load),
      ...(withheld.length ? { withheld: cohort(reg, scores, v, withheld, load) } : {}),
    });
    return {
      ...groups(ordinary),
      ...(perCandidate.shown.length || perCandidate.withheld.length ? { perCandidate: groups(perCandidate) } : {}),
    };
  };
  function register() {
    const input = z.strictObject({ workId: id, attemptId: id, candidates: z.array(id).max(4) });
    const match = (i: z.infer<typeof input>) => {
      const w = work.view("user", i.workId);
      requireThat("rule" in w && w.rule?.module === "team", "unavailable", 404);
      const current = currentReview(reg, w, scores);
      if (current?.attemptId === i.attemptId && sameRefs(current.candidates, i.candidates)) return current;
    };
    const unknown = { status: "unknown", loss: null };
    host.tool(
      "keelbay_team_outcome",
      "Read the recommendation, reviewer choice and any owner comparison for this exact candidate set.",
      input,
      true,
      (_, i) => {
        const result = match(i);
        if (!result) return unknown;
        const score = currentScore(scores, result);
        return score ? compared(score, result) : {
          ...unknown, ...result.details, ...(result.details.recommended ? { limits: scoreLimits } : {}),
        };
      },
      owner,
    );
    host.tool(
      "keelbay_team_score",
      "Compare with an independent expected answer OR score every original by ref under one criterion (0–100 whole points). Optionally mark every answer eligible or ineligible for delivery independently of points. Final for this attempt.",
      input.extend(scoreInput),
      false,
      (_, i) => {
        const result = match(i);
        if (!result?.details.recommended) return unknown;
        const { recommended, selected, version } = result.details;
        const value = measure(i, result.originals.map(o => o.text), { selected, recommended });
        if (!value) return unknown;
        const { workId, attemptId, candidates } = i;
        const prior = recordedScore(scores, attemptId);
        if (prior) {
          requireThat(sameMeasurement(prior, value) && currentScore(scores, result), "score_already_recorded");
          return compared(prior, result);
        }
        const record: ScoreRecord = {
          status: "scored",
          workId,
          attemptId,
          version,
          candidates,
          at: new Date().toISOString(),
          ...value,
          ...(result.details.withheld ? { withheld: true as const } : {}),
          recommended,
          selected,
          ...(result.details.reviewCheck
            ? { reviewCheck: result.details.reviewCheck, flagged: result.details.flagged }
            : {}),
        };
        host.store.command(host.bus, (tx) => {
          const stored: StoredScore = record.rubric === "owner_points" ? { rating: record } : record;
          host.store.putRecord(tx, table, attemptId, stored);
          put(tx, scores, attemptId, stored);
          host.bus.moduleChanged("team", workId);
        });
        return compared(record, result);
      },
      owner,
    );
  }
  return { activity: report, register };
}
