import { labels, language, tr, type Label } from "./locale.js";
import { escapeHtml as h } from "./format.js";
import type { Assessment, Judgments } from "./work-model.js";
import { judgmentSummary, qualificationLabel, recommendationLabel } from "./work-controls.js";
import type { Version } from "./learning-model.js";

const outcomes = labels({
  rated: "Answers scored individually",
  unscored: "No independent score",
  no_match: "No matching answer",
  corrected: "Reviewer corrected the recommendation",
  overturned: "Reviewer rejected a matching recommendation",
  missed: "Reviewer missed a matching answer",
  matched: "Reviewer selected a matching answer",
  abstained: "Reviewer declined all answers",
});
const reviewDifferences = labels({
  gained: "The recommendation found a match the baseline missed",
  lost: "The recommendation missed a match the baseline found",
  known: "Excluded from comparison · seen in training or evaluation",
  repeat: "Excluded from comparison · repeated goal",
});
type TeamComparison = {
  objectives: number;
  known: number;
  repeated: number;
  accepted: number;
  available: number;
  strongest: number;
  baseline: "vote" | "previous" | "unavailable";
  baselineMatches?: number;
  gained?: number;
  lost?: number;
  recommended: number;
  selected: number;
  noRecommendation: number;
  declined: number;
  declinedWithMatch: number;
  mixed: {
    objectives: number;
    baselineMatches?: number;
    recommended: number;
    selected: number;
    corrected: number;
    overturned: number;
    declined: number;
  };
  routingOnly?: number;
  checkOnly?: number;
};
type ReviewGroup = {
  comparison?: TeamComparison;
  ratings?: {
    reviews: number; accepted: number; selected: number; belowBest: number;
    decisions?: Record<keyof typeof qualificationLabel, number>;
    recommendations?: {
      eligible: number; ineligible: number; none: number;
      switchedToEligible: number; declinedNoneEligible: number; missedEligible: number;
    };
    judgments?: Judgments;
  };
  reviewed: number;
  declared: number;
  scored: number;
  acceptedScored: number;
  withMatch: number;
  recommended: number;
  recommendationMatches: number;
  selected: number;
  selectionMatches: number;
  corrected: number;
  overturned: number;
  missed: number;
  recent: {
    workId: string;
    at: string;
    accepted: boolean;
    result: keyof typeof outcomes;
    pointLoss?: number | null;
    assessment?: Assessment;
    declinedWithMatch?: boolean;
    difference?: keyof typeof reviewDifferences;
  }[];
};
type ReviewModes = ReviewGroup & { withheld?: ReviewGroup };
type Coverage = { passed: number; flagged: number; unconfirmed: number };
type CheckActivity = {
  calls: number;
  checked: number;
  declaredWithCheck: number;
  acceptedWithCheck: number;
  checkedInputs?: Coverage;
  checkedOutputs?: Coverage;
};
export type Report = {
  activity?: (ReviewModes & { perCandidate?: ReviewModes }) | CheckActivity;
  status: string;
  reason?: string;
  observations?: { supplied: number; declared: number; accepted: number | null };
  cases?: { grant: string; label?: { expected: string; protected: boolean } }[];
  summary?: { cases: number; candidate: number; baseline: number; regressions: number; protected: number };
  readers?: { actor: string; cases: number; candidate: number; baseline: number; regressions: number }[];
  results?: {
    grant: string;
    candidate: boolean;
    baseline: boolean;
    protected: boolean;
    selected?: string;
    flagged?: string[];
    loss?: number | null;
  }[];
  alternativeComparison?: { rules: number; strongest: number; tied: number; ahead: number; unseen?: {cases:number;strongest:number;candidate:number} };
  sourceComparison?: { cases: number; candidate: number };
  comparisons?: { label: string; count: number }[];
};
const stateText: Record<string, Label> = {
  not_evaluated: "Not evaluated", pending: "Pending", passed: "Passed", failed: "Failed",
  cancelled: "Cancelled", invalidated: "Invalidated",
  protected_or_critical_failure: "A protected or critical case failed.",
  regression: "A previously correct result regressed.",
  reader_protection_missing: "A reader has no protected case.",
  holdout_missing: "A reader has no ordinary evaluation case.",
  independent_gain: "Independent cases show an improvement.",
  no_independent_gain: "No gain on independent cases.",
  expected_answer_rejected: "A check rejected the expected answer.",
  joint_gain_not_demonstrated: "The combined change did not outperform both individual changes.",
  transfer_not_distinguished: "The transferred rule did not outperform all alternative rules.",
  control_not_beaten: "The candidate did not beat all controls.",
  unattributed: "Missing evidence for the choice.",
};
export function evaluationState(state: string) {
  const key = stateText[state];
  return key && Object.hasOwn(stateText, state) ? tr(key) : state.replaceAll("_", " ");
}
const comparisons = new Set<Label>([
  "Strongest individual", "Strongest repeated individual · equal attempts",
  "Original collaboration", "Proposed collaboration", "New routing alone", "New reviewer check alone",
]);
export function comparisonName(name: string) {
  for (const key of comparisons) if (key === name) return tr(key);
  return name;
}

export function transferComparison(v: Version, report: Report) {
  if (!v.transferFrom || !v.localMatches || v.localMatches < 2) return "";
  const zh = language() === "zh-CN";
  const evidence = report.alternativeComparison;
  if (!evidence || !report.summary) {
    if (report.status === "not_evaluated")
      return `<p data-rule-contrast>${zh
        ? "多条规则都符合训练记录。请选择能区分它们的独立案例，例如只有一个条件成立、作者答案不同的案例。"
        : "Several rules fit the training examples. Choose independent cases that distinguish them, such as different answers when only one condition holds."}</p>`;
    if (report.reason && report.sourceComparison)
      return `<small data-rule-contrast>${zh ? "这次评估未比较其他可行规则。" : "This evaluation did not compare alternative rules."}</small>`;
    return "";
  }
  const { rules, strongest, tied, ahead } = evidence;
  const score = `${strongest} / ${report.summary.cases}`;
  return `<section class="team-comparison" data-rule-contrast>
    <strong>${zh ? `其他可行规则 · ${rules} 条` : `Alternative rules · ${rules}`}</strong>
    <small>${zh ? "这些规则也符合新团队的训练记录。评估使用同一组独立案例。"
      : "These rules also fit the new team’s training examples. All were tested on the same independent cases."}</small>
    <dl>
      <div><dt>${zh ? "最高命中" : "Best score"}</dt><dd>${score}</dd></div>
      <div><dt>${zh ? "与候选持平" : "Tied with candidate"}</dt><dd>${tied}</dd></div>
      <div><dt>${zh ? "超过候选" : "Ahead of candidate"}</dt><dd>${ahead}</dd></div>
    </dl>
    ${evidence.unseen ? `<small>${zh
      ? `未见题 ${evidence.unseen.cases} 道，候选命中 ${evidence.unseen.candidate} 道，最佳本地规则命中 ${evidence.unseen.strongest} 道。`
      : `On ${evidence.unseen.cases} unseen cases, the candidate matched ${evidence.unseen.candidate} and the strongest local rule matched ${evidence.unseen.strongest}.`}</small>` : ""}
    ${report.reason === "transfer_not_distinguished" && v.status === "candidate" ? `<small>${zh
      ? "如要重新评估，请先驳回本提案。新提案应保留保护案例，加入能区分条件的新案例。"
      : "To try again, reject this proposal first. Keep the protected cases and add new examples that distinguish the rules."}</small>` : ""}
  </section>`;
}

function coverage(label: string, evidence?: Coverage) {
  if (!evidence || !(evidence.passed + evidence.flagged + evidence.unconfirmed)) return "";
  return `<p><strong>${label}</strong></p>
    <div class="evaluation-scores">
      <div><small>${tr("Passed")}</small>${evidence.passed}</div>
      <div><small>${tr("Flagged")}</small>${evidence.flagged}</div>
      <div><small>${tr("Unconfirmed")}</small>${evidence.unconfirmed}</div>
    </div>`;
}

function comparisonScores(c: TeamComparison) {
  const zh = language() === "zh-CN";
  const m = c.mixed;
  const all = c.available - m.objectives;
  const none = c.objectives - c.available;
  const split = zh
    ? `全部匹配 ${all} · 部分匹配 ${m.objectives} · 均未匹配 ${none}`
    : `All answers matched ${all} · Some matched ${m.objectives} · None matched ${none}`;
  const scores = (values: TeamComparison | TeamComparison["mixed"]) => {
    const row = (label: string, hits?: number) => hits === undefined ? "" :
      `<div><dt>${label}</dt><dd>${hits} / ${values.objectives}</dd></div>`;
    return `<dl>
      ${row(c.baseline === "previous" ? tr("Previous rule") : tr("Plain vote"), values.baselineMatches)}
      ${row(tr("Recommendation"), values.recommended)}
      ${row(tr("Reviewer’s choice"), values.selected)}
      ${"strongest" in values ? `
        ${row(tr("Best single author"), values.strongest)}
        ${row(tr("Change routing only"), values.routingOnly)}
        ${row(tr("Change check only"), values.checkOnly)}` : ""}
    </dl>`;
  };
  const changes = [
    m.corrected && `${tr("Wrong recommendations corrected")} ${m.corrected}`,
    m.overturned && `${tr("Correct recommendations overturned")} ${m.overturned}`,
    m.declined && `${tr("All answers declined")} ${m.declined}`,
  ].filter(Boolean);
  return `<small>${split}</small>
    <div class="team-scores">
      <div><strong>${tr("All goals")}</strong>${scores(c)}</div>
      ${m.objectives ? `<div><strong>${tr("When only some answers matched")}</strong>${scores(m)}
        ${changes.length ? `<small>${changes.join(" · ")}</small>` : ""}</div>` : ""}
    </div>
    ${m.objectives ? "" : `<small>${tr("Choosing a different author could not change any match.")}</small>`}`;
}

function sameAnswers(c?: TeamComparison) {
  if (!c) return "";
  const zh = language() === "zh-CN";
  const n = c.objectives;
  const excluded = [
    c.known && (zh ? `训练或评估用过 ${c.known} 项` : `${c.known} seen in training or evaluation`),
    c.repeated && (zh ? `重复目标 ${c.repeated} 项` : `${c.repeated} repeated`),
  ].filter(Boolean);
  return `<section class="team-comparison" data-comparison-summary>
    <strong>${tr("Same answers")}</strong>
    ${n ? `<small>${zh ? `${n} 个不同目标的完全匹配结果 · 已验收 ${c.accepted} 项` : `Exact matches on ${n} distinct ${n === 1 ? "goal" : "goals"} · ${c.accepted} accepted`}</small>
    ${comparisonScores(c)}
    ${c.baseline === "unavailable" ? `<small>${tr("Previous rule unavailable. No comparison with that version.")}</small>` :
       `<small>${zh
         ? `与${c.baseline === "previous" ? "上一版规则" : "普通投票"}相比，推荐新增命中 ${c.gained} 项，丢失命中 ${c.lost} 项。`
         : `Compared with ${c.baseline === "previous" ? "the previous rule" : "a plain vote"}, the recommendation gained ${c.gained} and lost ${c.lost} exact matches.`}</small>`}
    ${c.declined ? `<small>${tr("All answers declined")} · ${zh
      ? `有匹配答案 ${c.declinedWithMatch} · 无匹配答案 ${c.declined - c.declinedWithMatch}`
      : `Match available ${c.declinedWithMatch} · No match ${c.declined - c.declinedWithMatch}`}</small>` : ""}
    ${c.noRecommendation ? `<small>${tr("No recommendation")} · ${c.noRecommendation}</small>` : ""}
    ${c.noRecommendation || c.declined ? `<small>${tr("Abstentions count toward the total.")}</small>` : ""}
    <small>${tr("Only the choice is replayed. This does not measure generation costs or long-term improvement.")}</small>` :
    `<small>${tr("No new scored goals to compare yet.")}</small>`}
    ${excluded.length ? `<small>${tr("Excluded")} · ${excluded.join(" · ")}</small>` : ""}
  </section>`;
}

export function actualWork(r: Report, v: Version) {
  const zh = language() === "zh-CN";
  const o = r.observations,
    a = r.activity;
  if (!o?.supplied) return "";
  const counts = `<strong>${tr("Actual work")}</strong>
    <small>${zh
      ? `已供给 ${o.supplied} 次 · 声明使用 ${o.declared} 次 · ${o.accepted === null ? "无法核对验收" : "当前验收 " + o.accepted + " 次"}`
      : `Supplied in ${o.supplied} · Use declared in ${o.declared} · ${o.accepted === null ? "Acceptance unavailable" : o.accepted + " currently accepted"}`}</small>`;
  if (!a) return counts;
  if ("calls" in a)
    return `<section class="actual-work">${counts}
    <p>${a.calls ? zh ? `${a.checked} 项任务中调用了 ${a.calls} 次检查。` : `${a.calls} check ${a.calls === 1 ? "call" : "calls"} on ${a.checked} ${a.checked === 1 ? "assignment" : "assignments"}.` : tr("No check calls recorded on these assignments.")}</p>
    <small>${zh ? `检查后声明使用 ${a.declaredWithCheck} 次，其中 ${a.acceptedWithCheck} 次已验收。` : `Use declared on a checked attempt · ${a.declaredWithCheck}. Accepted with that attempt · ${a.acceptedWithCheck}.`}</small>
    ${coverage(tr("Reviewed inputs"), a.checkedInputs)}
    ${coverage(tr("Accepted outputs"), a.checkedOutputs)}
    ${a.checkedOutputs ? `<small>${tr("Only accepted attempts with declared use count here. Unconfirmed means no check matched the exact content.")}</small>` : ""}
    <small>${tr("These checks cover format. Verify the facts separately.")}</small></section>`;
  if (!a.withheld && !a.perCandidate) return reviewGroup(v, a, counts, false);
  const modes = (group: ReviewModes, title: string) => `
    ${group.reviewed ? reviewGroup(v, group, `<strong>${title}${tr("Recommendation shared with reviewer")}</strong>`) : ""}
    ${group.withheld ? `<div data-withheld>${reviewGroup(v, group.withheld, `<strong>${title}${tr("Recommendation hidden from reviewer")}</strong>
      <small>${tr("These recommendations are for comparison only. They were not sent to the reviewer.")}</small>`, true, true)}</div>` : ""}`;
  return `<section class="actual-work">${counts}
    ${modes(a, a.perCandidate ? tr("Standard review") + " · " : "")}
    ${a.perCandidate ? `<div data-per-candidate>${modes(a.perCandidate, tr("Per-answer review") + " · ")}</div>` : ""}
  </section>`;
}

function fitSummary(rating: NonNullable<ReviewGroup["ratings"]>, withheld: boolean) {
  const r = rating.recommendations;
  if (!r) return "";
  const zh = language() === "zh-CN";
  const n = r.eligible + r.ineligible;
  const title = withheld ? tr("Rule would suggest") : tr("Recommendation");
  const items = [
    n && (zh ? `推荐稿合格 ${r.eligible} / ${n}` : `Eligible suggestions ${r.eligible} / ${n}`),
    r.none && `${tr("No recommendation")} · ${r.none}`,
    r.switchedToEligible && (zh ? `推荐稿不合格，选中其他合格稿 ${r.switchedToEligible} 次`
      : `Ineligible suggestion, eligible alternative selected · ${r.switchedToEligible}`),
    r.declinedNoneEligible && (zh ? `推荐稿不合格，无合格稿且全拒 ${r.declinedNoneEligible} 次`
      : `Ineligible suggestion, none eligible and all declined · ${r.declinedNoneEligible}`),
    r.missedEligible && (zh ? `推荐稿合格，但未选中任何合格稿 ${r.missedEligible} 次`
      : `Eligible suggestion, no eligible answer selected · ${r.missedEligible}`),
    rating.judgments && judgmentSummary(rating.judgments),
  ].filter(Boolean);
  return `<div data-fit-summary><strong>${title}</strong>
    ${items.map(line => `<small>${line}</small>`).join("")}
    <small>${zh ? "按复核次数统计，含重复目标。只比较结果，不判断因果。" :
      "Includes repeated goals. These observations do not show what caused the decision."}</small></div>`;
}

function reviewGroup(v: Version, a: ReviewGroup, counts: string, nested = true, withheld = false) {
  const zh = language() === "zh-CN";
  const matches = (hits: number, total: number) => (total ? `${hits} / ${total}` : "—");
  const missing = a.declared - a.scored - (a.ratings?.reviews ?? 0);
  const differences = [
    a.reviewed > a.declared && `${tr("No usage declaration")} · ${a.reviewed - a.declared}`,
    missing > 0 && `${tr("No independent comparison")} · ${missing}`,
    a.scored > a.recommended && `${tr("No recommendation")} · ${a.scored - a.recommended}`,
    a.scored > a.selected && `${tr("All answers declined")} · ${a.scored - a.selected}`,
    a.withMatch < a.scored && `${tr("No matching answer")} · ${a.scored - a.withMatch}`,
    a.corrected && `${tr("Wrong recommendations corrected")} · ${a.corrected}`,
    a.missed && `${tr("Matching answers missed")} · ${a.missed}`,
    a.overturned && `${tr("Correct recommendations overturned")} · ${a.overturned}`,
  ].filter(Boolean);
  return `<section class="${nested ? "review-group" : "actual-work"}">${counts}
    ${
      a.scored
        ? `<p><strong>${tr("Exact matches")}</strong> · ${zh ? `当前 ${a.reviewed} 次复核中，已对照 ${a.scored} 次` : `${a.scored} of ${a.reviewed} current reviews compared`}</p>
      <div class="evaluation-scores">
       <div><small>${tr("In the answers")}</small>${matches(a.withMatch, a.scored)}</div>
       <div><small>${tr("Recommended")}</small>${matches(a.recommendationMatches, a.recommended)}</div>
       <div><small>${tr("Selected")}</small>${matches(a.selectionMatches, a.selected)}</div>
      </div>
      <small>${zh ? `与所有者提供的答案核对 · 其中 ${a.acceptedScored} 次已验收` : `Compared with the owner’s answer · ${a.acceptedScored} also accepted`}</small>`
        : a.ratings ? "" : `<p>${tr("No independent score for current reviews with declared use.")}</p>`
    }
    ${a.scored && (a.scored !== a.selected || a.scored !== a.recommended)
      ? `<small>${zh ? "上方推荐和选择的分母只统计给出答案的复核。下方按目标对照时保留未选案例。" :
        "Recommendation and selection rates above use only reviews with a choice. The goal comparison below includes abstentions."}</small>`
      : ""}
    ${differences.map((line) => `<small>${line}</small>`).join("")}
    ${sameAnswers(a.comparison)}
    ${a.ratings ? `<div data-rating-summary>
      <strong>${tr("Answers scored individually")}</strong>
      <small>${zh ? `复核 ${a.ratings.reviews} 次 · 已验收 ${a.ratings.accepted} 次 · 未选 ${a.ratings.reviews - a.ratings.selected} 次` :
        `Reviews ${a.ratings.reviews} · Accepted ${a.ratings.accepted} · Declined ${a.ratings.reviews - a.ratings.selected}`}</small>
      <small>${zh ? `选中答案低于最高分 ${matches(a.ratings.belowBest, a.ratings.selected)}` :
        `Choices below the top score ${matches(a.ratings.belowBest, a.ratings.selected)}`}</small>
      ${a.ratings.decisions ? `<strong>${tr("Based on your assessment")} · ${matches(
        Object.values(a.ratings.decisions).reduce((sum, count) => sum + count, 0), a.ratings.reviews)}</strong>
        ${(Object.keys(qualificationLabel) as (keyof typeof qualificationLabel)[]).map(k =>
          `<small>${qualificationLabel[k]} · ${a.ratings!.decisions![k]}</small>`).join("")}` : ""}
      ${fitSummary(a.ratings, withheld)}
      <small>${tr("Each review has its own criterion. These scores do not count as exact matches.")}</small>
    </div>` : ""}
    ${
      a.recent.length
        ? `<details><summary>${tr("Recent reviews")} · ${a.recent.length}</summary>
      ${a.recent
        .map(
          (row) => `<div class="learning-item">
       <strong>${h(outcomes[row.result])}</strong>
       ${row.assessment ? `<small>${qualificationLabel[row.assessment.decision]}</small>` : ""}
       ${row.assessment?.recommendedEligible !== undefined ? `<small>${recommendationLabel(row.assessment.recommendedEligible, withheld)}</small>` : ""}
       ${row.assessment?.judgmentsCompared ? `<small>${judgmentSummary(row.assessment.judgmentsCompared)}</small>` : ""}
       ${row.pointLoss === undefined ? "" : `<small>${row.pointLoss === null ? tr("Reviewer declined all answers") : (zh ? "选择损失 " : "Selection loss ") + row.pointLoss}</small>`}
       ${row.declinedWithMatch === undefined ? "" : `<small>${row.declinedWithMatch ? tr("A matching answer was available.") : tr("No matching answer")}</small>`}
       ${row.difference ? `<small>${h(reviewDifferences[row.difference])}</small>` : ""}
       <small>${h(new Date(row.at).toLocaleString(language()))} · ${row.accepted ? tr("Accepted") : tr("No current acceptance")}</small>
       <button class="button secondary" type="button" data-learning="work" data-room="${h(v.scope.id!)}" value="${h(row.workId)}">${tr("View work")}</button>
      </div>`,
        )
        .join("")}</details>`
        : ""
    }
  </section>`;
}
