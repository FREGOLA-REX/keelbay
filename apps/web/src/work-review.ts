import { isStepOutput } from "@keelbay/core";
import { language, tr } from "./locale.js";
import { escapeHtml as html, richText } from "./format.js";
import { assignee, button, judgmentSummary, qualificationLabel, recommendationLabel } from "./work-controls.js";
import type { TeamOutcome, Work } from "./work-model.js";

// Register decision text with the Work renderer, which inserts the original
// into the DOM after parsing markup. HTML would normalize CRLF and drop NUL.
type OriginalText = (value: string, css: string, tag?: "pre" | "span") => string;

export function reviewArgs(w: Work) {
  if (w.rule?.module !== "team" || w.control !== "active") return;
  const step = w.steps.find(s => s.id === "review");
  if (!step?.attempt || step.status !== "delivered") return;
  return { workId: w.workId, attemptId: step.current, candidates: step.attempt.inputs.filter(isStepOutput).map(i => i.ref) };
}

export function scoreRequest(w: Work, body: HTMLElement, points: boolean) {
  const fields = reviewArgs(w);
  if (!fields) throw Error(tr("Answer set changed. Refresh before comparing."));
  const name = points ? "criterion" : "expected";
  const field = body.querySelector<HTMLTextAreaElement>(`textarea[name=${name}]`);
  const value = field?.value.trim();
  if (!value) throw Error(points ? tr("Enter the common scoring criterion.") : tr("Enter an independent expected answer."));
  const limit = Number(field?.dataset.limit);
  if (limit && Array.from(value).length > limit)
    throw Error(language() === "zh-CN"
      ? `最多输入 ${limit} 个 Unicode 码点。原文已保留，请缩短后再提交。`
      : `Limit: ${limit} Unicode code points. Your text is intact. Shorten it before submitting.`);
  if (!points) return { ...fields, expected: value };
  const marks = Array.from(body.querySelectorAll<HTMLInputElement>("[data-rate-ref]"), input => {
    if (!input.validity.valid || !Number.isInteger(input.valueAsNumber))
      throw Error(tr("Give each answer a whole number from 0 to 100."));
    const label = input.closest(".work-output")?.querySelector<HTMLSelectElement>("[data-qualified]")?.value;
    return { ref: input.dataset.rateRef!, points: input.valueAsNumber, ...(label ? { eligible: label === "yes" } : {}) };
  });
  if (marks.some(m => m.eligible !== undefined) && marks.some(m => m.eligible === undefined))
    throw Error(tr("Assess every answer or leave all unassessed."));
  return { ...fields, assessment: { criterion: value, marks } };
}

function original(w: Work, ref: string) {
  const step = w.steps.find(s => s.attempt?.items?.some(item => item.ref === ref));
  const value = step?.attempt?.items?.find(item => item.ref === ref)?.text;
  if (step && value) return { member: html(assignee(step)), value };
}

function comparison(w: Work, literal: OriginalText, { limits }: Extract<TeamOutcome, { status: "unknown" }>) {
  const candidates = reviewArgs(w)?.candidates;
  if (!candidates) return "";
  const final = tr("Optional. The comparison is final for these answers and does not accept the work.");
  const rows = candidates.map((ref, i) => {
    const answer = original(w, ref);
    if (!answer) return "";
    const label = (i + 1) + " · " + answer.member;
    return `<div class="work-output">
      <label>${label}<input type="number" required min="0" max="100" step="1" inputmode="numeric"
        placeholder="0–100" data-rate-ref="${html(ref)}"></label>
      <label>${tr("Your assessment")} · ${i + 1}
        <select data-qualified><option value="">${tr("Not assessed")}</option>
          <option value="yes">${tr("Meets requirements")}</option>
          <option value="no">${tr("Does not meet requirements")}</option>
        </select></label>
      <details><summary>${tr("Original")} · ${label}</summary>${literal(answer.value, "original-copy")}</details>
    </div>`;
  });
  return `<details data-comparison name="review-mode"><summary>${tr("Compare with a known answer")}</summary>
    <label>${tr("Independent expected answer")}<textarea name="expected" rows="2" data-limit="${limits?.expected ?? ""}" required placeholder="${tr("Exact text to compare")}"></textarea></label>
    <small>${final}</small>${button("score", tr("Record comparison"))}</details>
    ${rows.every(Boolean) ? `<details data-ratings name="review-mode"><summary>${tr("Score each answer")}</summary>
      <small>${tr("Use independent scores on one scale. Higher is better. Equal answers need equal scores.")}</small>
      <label>${tr("Scoring criterion")}<textarea name="criterion" rows="2" required data-limit="${limits?.criterion ?? ""}" placeholder="${tr("e.g. Verified requirements covered")}"></textarea></label>
      ${rows.join("")}<small>${final}</small>${button("rate", tr("Record scores"))}</details>` : ""}`;
}

const eligible = (value: boolean) => tr(value ? "Meets requirements" : "Does not meet requirements");

function ratings(w: Work, result: Extract<TeamOutcome, { rubric: "owner_points" }>, literal: OriginalText) {
  const zh = language() === "zh-CN";
  const gap = (n: number | null) => n === null ? tr("Unavailable") : String(n);
  return `<div data-rated>
    <strong>${tr("Scoring criterion")} · ${literal(result.criterion, "output-content", "span")}</strong>
    ${result.candidates.map((ref, i) =>
      `<small>${i + 1} · ${original(w, ref)?.member ?? tr("Original unavailable")} · ${result.points[i]} / 100${result.eligible ? " · " + eligible(result.eligible[i]!) : ""}</small>`
    ).join("")}
    <strong data-qualified-choice>${result.decision
      ? tr("Based on your assessment") + " · " + qualificationLabel[result.decision]
      : tr("No eligibility assessment recorded")}</strong>
    ${result.recommendedEligible !== undefined ? `<small data-recommendation-fit>${recommendationLabel(result.recommendedEligible, result.withheld)}</small>` : ""}
    ${result.judgmentsCompared ? `<small>${judgmentSummary(result.judgmentsCompared)}</small>` : ""}
    <p>${zh ? "最高分" : "Best score"} ${result.best} · ${zh ? "推荐损失" : "Recommendation loss"} ${gap(result.recommendationLoss)}
    · ${zh ? "选择损失" : "Selection loss"} ${gap(result.loss)}</p>
    <small>${tr("Loss is the gap from the highest score. A tie does not prove correctness.")}</small>
  </div>`;
}

export function outcome(w: Work, result: TeamOutcome | undefined, literal: OriginalText) {
  if (!result) return "";
  if (!result.selected) return `<p>${tr("Selection could not be verified.")}</p>`;
  const describe = (ref: string, full = false) => {
    if (ref === "none") return tr("None");
    const answer = original(w, ref);
    if (!answer) return tr("Original unavailable");
    const { member, value } = answer;
    return full
      ? `<div class="work-output"><div class="output-label">${member}</div><div class="output-content">${value.includes("\0") ? literal(value, "original-copy") : richText(value, false)}</div></div>`
      : member;
  };
  const recommendation = !result.recommended
    ? tr("The original recommendation could not be verified. A comparison cannot be recorded.")
    : result.withheld
      ? tr("Recommendation hidden from reviewer") + " · " + tr("Rule would suggest") + " · " + describe(result.recommended)
    : result.selected === result.recommended
      ? result.selected === "none" ? tr("No answer was recommended.") : tr("The reviewer agreed with the recommendation.")
      : tr("Recommendation · ") + describe(result.recommended) +
        (language() === "zh-CN" ? "<br>复核者选择 · " : "<br>Reviewer chose · ") + describe(result.selected);
  const reviews = w.steps.find(s => s.id === "review")?.attempt?.candidateReviews;
  const score = result.status === "scored" && result.rubric === "owner_exact_match";
  return `<section class="work-step" data-team-outcome><strong>${tr("Team review")}</strong>
    ${result.selected === "none" ? `<p><strong>${tr("No answer endorsed")}</strong></p><p>${tr("Review the reasons below before deciding whether to ask for corrections.")}</p>` : describe(result.selected, true)}
    ${reviews ? `<div data-candidate-reviews><strong>${tr("Per-answer review")}</strong>
      ${reviews.map(r => `<div class="work-output"><strong>${describe(r.ref)} · ${eligible(r.eligible)}</strong>
        ${literal(r.reason, "original-copy")}</div>`).join("")}</div>` : ""}
    <p>${recommendation}</p>
    ${result.reviewCheck && result.flagged ? `<p>${result.flagged.length ? tr("Flagged by the initial check · ") + result.flagged.map((ref) => describe(ref)).join(", ") : tr("All answers passed the initial check.")}</p>` : ""}
    ${
      score
        ? `<strong>${!result.best ? tr("No matching answer") : result.selected === "none" ? tr("A matching answer was available") : result.candidate ? tr("Reviewer chose a matching answer") : tr("Reviewer missed a matching answer")}</strong>`
        : result.rubric === "owner_points" ? ratings(w, result, literal) : result.recommended ? comparison(w, literal, result) : ""
    }
    <details data-review-versions><summary>${tr("Review details")}</summary>
      ${score ? `<small>${language() === "zh-CN" ? "所有者精确比对 · 推荐损失" : "Owner exact match · Recommendation loss"} ${result.recommendationLoss ?? (language() === "zh-CN" ? tr("Unavailable") : "unavailable")} · ${language() === "zh-CN" ? "选择损失" : "Selection loss"} ${result.loss ?? (language() === "zh-CN" ? tr("Unavailable") : "unavailable")}</small>` : ""}
      <small>${language() === "zh-CN" ? "策略" : "Strategy"} · ${html(result.version ?? "")}</small>
      ${result.reviewCheck ? `<small>${language() === "zh-CN" ? "复核者检查" : "Reviewer check"} · ${html(result.reviewCheck)}</small>` : ""}
    </details></section>`;
}
