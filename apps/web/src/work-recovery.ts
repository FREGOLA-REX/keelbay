import { escapeHtml as html } from "./format.js";
import { language, tr } from "./locale.js";
import { session } from "./state.js";
import { assignee } from "./work-controls.js";
import type { Work, Step } from "./work-model.js";

export function recoveryForm(work: Work, step: Step) {
  if (!step.recovery) return "";
  const { choices, affected, automatic, renew } = step.recovery;
  const options = choices.flatMap(({ sessionId, epoch, codex }) => {
    const seat = session(sessionId);
    if (seat?.bindingEpoch !== epoch) return [];
    const label = [seat.name, "@" + seat.alias, seat.provider, seat.host, seat.sameName && seat.nativeIdentity]
      .filter(Boolean).join(" · ");
    return [`<option value="${html(sessionId)}" data-codex="${codex}" data-label="${html(label)}">@${html(seat.alias)}</option>`];
  });
  if (!options.length) return `<small>${tr("No other available room member can take this step. Check access or add a member.")}</small>`;
  const zh = language() === "zh-CN";
  const related = (id: string) => {
    const i = work.steps.findIndex(s => s.id === id);
    return tr("Step ") + (i + 1) + " · " + html(assignee(work.steps[i]!));
  };
  const summary = [
    zh ? "新成员会收到本步要求、绑定原件和下方说明。" :
      "The new member receives this step’s instructions, bound inputs and your note.",
    zh ? "其他分支已有的交付保留。" : "Results on other branches stay in place.",
  ];
  if (affected.length) summary.push(automatic
    ? tr("Dependent steps continue automatically when eligible.")
    : tr("Start the dependent steps manually when ready."));
  return `<details class="work-recovery" name="recovery">
    <summary>${tr("Reassign this step")}</summary>
    <form data-reassign="${html(step.id)}">
      <p>${summary.join(zh ? "" : " ")}</p>
      ${affected.length ? `<small>${tr("Dependent steps")} · ${affected.map(related).join(", ")}</small>` : ""}
      <label>${tr("New member")}
        <select name="recipient" required><option value="">${tr("Choose a room member")}</option>${options.join("")}</select>
      </label>
      <small data-seat hidden></small>
      <label>${tr("Instructions for the new member")}
        <textarea required name="reason" maxlength="4096" rows="2" placeholder="${tr("What should they do, and why?")}"></textarea>
      </label>
      <label data-once hidden><input type="checkbox" name="approve" value="${html(step.id)}" disabled>
        ${tr("Allow this Codex session to submit this result without a prompt once.")}</label>
      ${renew.length ? `<small>${tr("Prior one-time approvals will expire. Renew only the ones you need.")}</small>
        ${renew.map(id => `<label><input type="checkbox" name="approve" value="${html(id)}">
          ${related(id)} · ${tr("Allow one result submission without a prompt")}</label>`).join("")}` : ""}
      <button type="submit" class="button primary">${tr("Reassign and start")}</button>
    </form>
  </details>`;
}

export function bindRecovery(root: HTMLElement) {
  for (const form of root.querySelectorAll<HTMLFormElement>("form[data-reassign]")) {
    const select = form.querySelector("select")!;
    const label = form.querySelector<HTMLElement>("[data-once]")!;
    const consent = label.querySelector("input")!;
    const seat = form.querySelector<HTMLElement>("[data-seat]")!;
    select.onchange = () => {
      const option = select.selectedOptions[0];
      seat.hidden = !option?.value;
      seat.textContent = option?.dataset.label ?? "";
      label.hidden = consent.disabled = option?.dataset.codex !== "true";
      // No preapproval may follow a change of worker.
      for (const input of form.querySelectorAll<HTMLInputElement>("[name=approve]")) input.checked = false;
    };
  }
}

export function reassignRequest(work: Work, form: HTMLFormElement, data: FormData) {
  const step = work.steps.find(s => s.id === form.dataset.reassign);
  const target = step?.recovery?.choices.find(c => c.sessionId === data.get("recipient"));
  const reason = String(data.get("reason") ?? "").trim();
  if (!step?.current || !target || session(target.sessionId)?.bindingEpoch !== target.epoch)
    throw Error(tr("The assignment or recipient changed. Refresh before reassigning."));
  if (!reason) throw Error(tr("Add instructions for the new member."));
  return {
    workId: work.workId, expectedRevision: work.revision, idempotencyKey: "reassign-" + target.preview,
    stepId: step.id, retryOf: step.current, reason,
    replacement: { sessionId: target.sessionId, preview: target.preview, approveResults: data.getAll("approve") },
  };
}
