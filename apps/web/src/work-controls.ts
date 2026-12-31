import { humanizeDeliverableName } from "@keelbay/core";
import type { CandidateChoice, Judgments, Qualification, Step } from "./work-model.js";
import { labels, language, tr } from "./locale.js";
import { escapeHtml as html } from "./format.js";
import { session } from "./state.js";

// Localized human-readable deliverable labels (`BT-UX-01`: no bare English `result/diff/tests` in ZH).
export const outputName = (name: string) => {
  const trimmed = name.trim();
  if (!trimmed || trimmed.toLowerCase() === "result") return undefined;
  return humanizeDeliverableName(trimmed, language() === "zh-CN");
};

export const button = (action: string, label: string, primary = false, value = "") =>
  `<button type="button" class="button ${primary ? "primary" : "secondary"}" data-work="${action}" value="${html(value)}">${label}</button>`;
export function memberName(id: string, epoch?: number) {
  if (id === "user") return tr("You");
  const member = session(id);
  if (epoch !== undefined && member?.bindingEpoch !== epoch) return tr("Previous session");
  if (!member) return tr("Previous session");
  // A generated provider + opaque identifier can fill a narrow row. Use
  // its unique room-visible alias; keep user-supplied names intact.
  if (member.name === member.provider.toLowerCase() + " · " + member.nativeIdentity && member.alias)
    return (member.alias.toLowerCase().startsWith(member.provider.toLowerCase() + "-") ? "" : member.provider + " · ") +
      "@" + member.alias;
  return member.name;
}

// A missing historical epoch is different from a request to show a
// current member. Keep unversioned legacy decisions unattributed.
export function decisionAuthor(id: string, epoch?: number) {
  return id !== "user" && epoch === undefined ? tr("Previous session") : memberName(id, epoch);
}

export const candidateLabel = labels<CandidateChoice>({
  selected: "Reviewer selected this answer",
  not_selected: "Reviewer chose another answer",
  none_selected: "Reviewer declined all answers",
});

export const qualificationLabel = labels<Qualification>({
  selectedEligible: "Selected an eligible answer",
  selectedIneligible: "Selected an ineligible answer",
  declinedWithEligible: "Declined despite an eligible answer",
  declinedNoneEligible: "Declined when none qualified",
});

export function recommendationLabel(eligible: boolean | null, withheld = false) {
  if (eligible === null) return tr("No recommendation");
  return (withheld ? tr("Rule would suggest") : tr("Recommendation")) + " · " +
    tr(eligible ? "Meets requirements" : "Does not meet requirements");
}

export function judgmentSummary(j: Judgments) {
  const match = j.answers - j.approvedIneligible - j.rejectedEligible;
  return language() === "zh-CN"
    ? `逐稿判断与你一致 ${match} / ${j.answers} · 误判合格 ${j.approvedIneligible} · 误判不合格 ${j.rejectedEligible}`
    : `Agreed with you on ${match} / ${j.answers} answers · Incorrectly approved ${j.approvedIneligible} · Incorrectly rejected ${j.rejectedEligible}`;
}

export const resultStatuses = labels({
  accepted: "Accepted",
  delivered: "Delivered",
  current: "Current",
  supported: "Older version",
  unavailable: "Unavailable",
  withdrawn: "Stopped",
});

export function assignee({ assignee }: Pick<Step, "assignee">) {
  return memberName(assignee.sessionId, assignee.epoch);
}
