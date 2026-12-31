import { labels, language, tr } from "./locale.js";
import type { WorkProgress } from "@keelbay/core";
import { escapeHtml as h } from "./format.js";
import { reasonShort } from "./state.js";
import { memberName } from "./work-controls.js";

const progressLabels = labels<string>({
  paused: "Paused",
  working: "In progress",
  completed: "Completed",
  blocked: "Blocked",
  cancelled: "Cancelled",
  waiting: "Waiting",
  ready: "Ready",
  awaiting_answer: "Waiting for your answer",
  awaiting_review: "Pending review",
  awaiting_acceptance: "Pending acceptance",
  permission_changed: "Permission changed",
  module_unavailable: "Required module unavailable",
  rejected: "Rejected",
  stale: "Out of date",
  uncertain: "Checking",
  failed: "Failed",
  held: "Held",
  queued: "Queued",
  pending: "Pending",
  passed: "Passed",
  approve: "Approved",
  reject: "Rejected",
  active: "Active",
  superseded: "Superseded",
  invalidated: "Invalidated",
  suspended: "Suspended",
  unavailable: "Unavailable",
  reused: "Reused",
  retained: "Retained",
  dispatching: "Delivering",

  assignment_sent: "Assignment sent",
  delivered: "Result received",
  awaiting_submission: "No result yet",
  awaiting_release: "Approval needed",
  verification_blocked: "Check blocked",
  needs_recheck: "Check again",
});
export const progressLabel = (state: string) => progressLabels[state] ?? state.replaceAll("_", " ");
export const workProgressLabel = (state: string) =>
  state === "delivered" ? (language() === "zh-CN" ? "已交付" : "Delivered") : progressLabel(state);

// Counts track usable steps now. A prior delivery and its evidence
// still exist if its inputs or the binding have since changed.
export function stepCount(steps: readonly { status: string }[]) {
  const delivered = steps.filter(s => s.status === "delivered").length;
  const changed = steps.some(s => ["stale", "permission_changed", "module_unavailable", "needs_recheck"].includes(s.status));
  if (language() === "zh-CN") return `${changed ? "当前有效交付" : "已交付"} ${delivered}/${steps.length} 步`;
  return `${delivered} of ${steps.length} ${changed ? "deliveries currently valid" : "delivered"}`;
}

export const openProgress = () =>
  document.querySelector<HTMLElement>("#deliveryView:not([hidden]) #deliveryInlineWork [data-follow-work]");

// Preserve a review note in place, but never apply it against a different
// version. Reading new material remains an explicit action of the owner.
export function syncProgress(slot: HTMLElement | null, current?: WorkProgress) {
  if (!slot || openProgress() !== slot || (current && current.workId !== slot.dataset.followWork)) return;
  if (current?.stamp === slot.dataset.stamp && slot.hidden) return;
  const body = slot.parentElement!;
  if (current && body.querySelector('[data-work-field="question"][data-answering], #workQuestion[data-answering]')) return;
  const refresh = body.querySelector<HTMLButtonElement>('[data-work="open"]');
  if (!refresh) return;
  if (slot.hidden) {
    const auditPanel = document.getElementById("deliveryAuditPanel");
    if (auditPanel) auditPanel.hidden = true;
    const handoffPanel = document.getElementById("deliveryHandoffPanel");
    if (handoffPanel) handoffPanel.hidden = true;
    const drafts = Array.from(body.querySelectorAll<HTMLTextAreaElement>('[data-work-field="answer"], [data-work-field="note"], #workAnswer, #workNote, .work-correction textarea, .work-recovery textarea'))
      .filter(note => note.value.trim());
    body.querySelector(".work-row .work-tag")?.remove();
    refresh.textContent = tr("View latest work");
    while (slot.nextElementSibling) slot.nextElementSibling.remove();
    for (const note of drafts) {
      note.readOnly = true;
      const label = document.createElement("label");
      const target = note.closest(".work-correction label")?.textContent?.trim();
      label.textContent = target ? `${language() === "zh-CN" ? "先前的草稿" : "Earlier draft"} · ${target}` : tr("Earlier draft · copy before opening new results");
      label.append(" · ", language() === "zh-CN"
        ? "工作状态已变化，此草稿只读。"
        : "This draft is read-only because the work changed.");
      label.appendChild(note);
      slot.after(label);
    }
    slot.hidden = false;
  }
  if (!current) {
    delete slot.dataset.shown;
    slot.textContent = tr("Progress unavailable. Reopen the work to check its current state.");
    return;
  }
  if (slot.dataset.shown === current.stamp) return;
  slot.dataset.shown = current.stamp;
  slot.innerHTML = `<div class="work-step"><div class="work-row"><strong>${tr("Live progress")}</strong>
    <span class="work-tag" data-state="${h(current.state)}">${h(workProgressLabel(current.state))}</span></div>
    <p>${stepCount(current.steps)} · ${tr("Revision")} ${current.revision}</p>
    ${current.steps
      .map(
        (s) => `<div class="work-row">${h(memberName(s.sessionId, s.epoch))}
       <span class="work-tag" data-state="${h(s.status)}">${h(s.limit ? reasonShort[s.limit] : progressLabel(s.status))}</span></div>`,
      )
      .join("")}
    <small>${tr("Open the latest work to review the results and take action.")}</small></div>`;
}
