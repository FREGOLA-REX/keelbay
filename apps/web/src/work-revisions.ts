import type { Work, Step } from "./work-model.js";
import { assignee } from "./work-controls.js";
import { language, tr } from "./locale.js";
import { escapeHtml as html } from "./format.js";

// Number submitted outputs, not dispatch attempts or changes to the work definition.
export function submissionLabel(w: Work, stepId: string, attemptId?: string) {
  const submitted = w.attempts.filter(a => a.stepId === stepId && a.items?.length);
  const index = submitted.findIndex(a => a.id === attemptId);
  if (submitted.length < 2 || index < 0) return "";
  return language() === "zh-CN" ? "第 " + (index + 1) + " 稿" : "Submission " + (index + 1);
}

export function reviseSection(w: Work, idScope: "dialog" | "inline" = "dialog") {
  if (w.owner !== "user" || w.control === "cancelled") return "";
  if (!(w.state === "delivered" || w.lastDeliveryStatus === "invalidated" || !!w.accepted)) return "";
  const zh = language() === "zh-CN";
  if (w.revisionMode === "revise" && w.steps[0]) {
    const step = w.steps[0];
    return `<details class="work-revise-box" data-work-revise>
      <summary>${tr("Change goal or scope (new revision)")}</summary>
      <form${idScope === "inline" ? "" : ' id="workRevise"'} data-work-field="revise" class="work-new">
        <div data-assignment-inputs></div>
        <label>${tr("Goal and constraints")}<textarea name="objective" rows="3" maxlength="4096" required>${html(w.objective)}</textarea></label>
        <label><input type="checkbox" name="local" ${step.effect === "local" ? "checked" : ""}> ${zh ? "只在本地核对，确认不会产生外部操作" : "Local checks only, with no external actions"}</label>
        <label><input type="checkbox" name="requireOwnerAcceptance" ${w.completionPolicy === "owner_acceptance" ? "checked" : ""}> ${tr("Confirm before delivery (require my formal acceptance)")}</label>
        <small>${tr("Creates a new revision while keeping this work ID. Dispatch the revised step when ready.")}</small>
        <button type="submit" class="button secondary">${tr("Create new revision")}</button>
      </form>
    </details>`;
  }
  if (w.revisionMode === "plan_set") {
    return `<p class="work-revise-guidance" data-revise-guidance="plan_set"><small>${tr("This multi-step plan is managed by the coordinator. Discuss scope changes in the room so the coordinator updates the plan.")}</small></p>`;
  }
  if (w.revisionMode === "unsupported") {
    return `<p class="work-revise-guidance" data-revise-guidance="unsupported"><small>${tr("Goal or scope changes are not supported for this work type. Start a new work item instead.")}</small></p>`;
  }
  return "";
}
export function revisionChanges(w: Work) {
  const prior = w.history?.at(-1);
  if (!prior) return "";
  const old = new Map(prior.steps.map((step) => [step.id, step]));
  const order = ["Added", "Updated", "Removed", "Kept", "Unchanged"] as const;
  type Change = (typeof order)[number];
  const groups = new Map<Change, string[]>();
  const add = (label: Change, step: Pick<Step, "assignee" | "title">) => {
    const entries = groups.get(label) ?? [];
    entries.push(`<li><strong>${html(assignee(step))}</strong> · ${html(step.title)}</li>`);
    groups.set(label, entries);
  };
  for (const step of w.steps) {
    const previous = old.get(step.id);
    old.delete(step.id);
    if (!previous) add("Added", step);
    else if (previous.current && previous.current === step.current) add("Kept", step);
    else if (previous.revision !== step.revision || previous.current !== step.current) add("Updated", step);
    else add("Unchanged", step);
  }
  for (const removed of old.values()) add("Removed", removed);
  const rows = order.flatMap((label) =>
    groups.has(label) ? [{ label: tr(label), list: groups.get(label)! }] : [],
  );
  return `<details class="work-changes"><summary>${language() === "zh-CN" ? `自修订版 ${prior.revision} 以来的变更` : `Changes since revision ${prior.revision}`}
    <small>${rows.map(({ label, list }) => language() === "zh-CN" ? `${label} ${list.length} 步` : list.length + " " + label.toLowerCase()).join(" · ")}</small></summary>
    ${prior.objective !== w.objective ? `<p>${language() === "zh-CN" ? "此前目标" : "Previous goal"} · ${html(prior.objective)}</p>` : ""}
    ${rows.map(({ label, list }) => `<div class="output-label">${label}</div><ul>${list.join("")}</ul>`).join("")}</details>`;
}


/** Only ordinary single-step, local deliveries can lead with the output.
 * Follow the supplied decision and warning states. Never infer approval. */
export function canLeadWithResult(w: Work, only: Step | undefined) {
  const decision = w.acceptances?.at(-1);
  return only?.effect === "local" && only.status === "delivered" &&
    ["delivered", "awaiting_acceptance", "completed"].includes(w.state) &&
    (!w.userDecision || w.userDecision === "accept") && w.control === "active" &&
    !only.attempt?.inputs?.some(e => e.sharedVersion && e.sharedVersion.status !== "current") &&
    !only.release && !only.blocker && !only.limit && !only.recheck && !only.pendingReports?.length &&
    !only.attempt?.reviewGap && !only.attempt?.pendingResult && !only.attempt?.changeRequests?.length &&
    !w.pendingOriginals?.length && !w.blockedSteps?.length && w.lastDeliveryStatus !== "invalidated" &&
    !only.verification?.some(item => item.needsAttestation) &&
    (!decision || decision.status === "active") && !!only.attempt?.items?.length;
}
