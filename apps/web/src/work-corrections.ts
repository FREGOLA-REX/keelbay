import type { Step, Work } from "./work-model.js";
import { assignee, button } from "./work-controls.js";
import { language, tr } from "./locale.js";
import { escapeHtml as html } from "./format.js";

export function correctionLink(producer: Step, reviewStepId: string, ref: string) {
  const group = producer.correction;
  if (!group?.issues?.some(i => i.reviewStepId === reviewStepId && i.ref === ref)) return "";
  return `<button type="button" class="button secondary" data-feedback-for="${html(group.stepId)}">${tr("Prepare feedback")}</button>`;
}

// One feedback draft per producer, never the owner's decision note. Preview
// the exact current findings without forwarding a reviewer's text by default.
export function correctionForm(work: Work, step: Step, options?: { hoisted?: boolean; showAssignee?: boolean }) {
  const target = step.correction;
  if (!target) return "";
  const gap = !!step.attempt?.reviewGap;
  const zh = language() === "zh-CN";
  const issues = target.issues ?? [];
  const preview = issues.map((issue, index) => {
    const i = work.steps.findIndex(s => s.id === issue.reviewStepId);
    const reviewer = work.steps[i];
    const request = reviewer?.attempt?.changeRequests?.find(c => c.ref === issue.ref);
    if (!reviewer || !request) return "";
    return `<div class="work-feedback-item"><strong>${html(issue.item)}${issue.currentRef ? " · " + tr("Reviewed an equivalent earlier version") : ""}</strong>
      <small>${tr("Step ")}${i + 1} · ${html(assignee(reviewer))}</small><p>${html(request.reason)}</p>
      ${issue.canAttach ? `<label class="work-attach"><input type="checkbox" data-attach="${index}"
        aria-label="${html(tr("Attach this reason") + " · " + issue.item + " · " + tr("Step ") + (i + 1))}">${tr("Attach this reason")}</label>`
        : `<small>${tr("This reason is for your review only.")}</small>`}</div>`;
  });
  const title = gap ? tr("Review again") : tr("Request changes");
  const label = gap ? tr("Review instructions for") : zh ? "修改要求发给" : "Changes for";
  const placeholder = gap ? tr("What can the reviewer verify now?") :
    issues.length ? tr("Describe what to change and what to keep.") : tr("What should be corrected, and why?");
  const hint = gap ? tr("This sends your note and the same inputs. Attach new originals through a plan edit.") :
    issues.length ? tr("The author will redo this whole step. Only your instructions and checked reasons will be sent.") :
    tr("This sends your feedback and starts another attempt. Dependent results will need review.");
  const summaryTarget = options?.hoisted || options?.showAssignee ? ` · ${html(assignee(step))}` : "";
  const cls = options?.hoisted ? "work-correction work-correction-hoisted" : "work-correction";
  return `<details name="${gap ? "recovery" : "correction"}" class="${cls}" data-feedback="${html(step.id)}">
    <summary>${title}${summaryTarget}${issues.length ? " · " + (zh ? issues.length + " 条意见" : issues.length === 1 ? "1 request" : issues.length + " requests") : ""}</summary>
    <p class="feedback-mode">${zh ? "正在编辑修改要求，尚未发送。" : "Editing changes. Nothing has been sent."}</p>
    <button type="button" class="text-button" data-close-feedback>${work.userDecision === "accept"
      ? (zh ? "取消修改，返回验收" : "Cancel changes and return to review")
      : (zh ? "收起修改要求" : "Close changes")}</button>
    ${preview.join("")}
    <label>${label} ${html(assignee(step))}
      <textarea rows="3" required maxlength="4096" placeholder="${placeholder}"></textarea>
    </label>
    <small>${hint}</small>
    ${issues.some(i => i.canAttach) ? `<small class="feedback-scope" role="status" data-attached-count data-limit="${target.attachmentLimit}"></small>` : ""}
    ${button("retry", tr(gap ? "Send and review again" : "Send feedback and retry"), true, step.id)}
  </details>`;
}

// The server resolves the exact pair under correctionSelection and rechecks
// authorization. No report, quotation or reviewer prose in this request.
export function selectedFeedback(field: HTMLTextAreaElement, step: Step) {
  const correction = step.correction;
  if (!correction?.correctionSelection) return {};
  const chosen = field.closest(".work-correction")!.querySelectorAll<HTMLInputElement>("[data-attach]:checked");
  const attachRequests = Array.from(chosen, el => {
    const issue = correction.issues?.[Number(el.dataset.attach)];
    if (!issue?.canAttach) throw Error(tr("Reopen the work before requesting changes."));
    return { reviewStepId: issue.reviewStepId, ref: issue.ref };
  });
  return { correctionSelection: correction.correctionSelection, ...(attachRequests.length ? { attachRequests } : {}) };
}

function bindAttachments(form: HTMLDetailsElement) {
  const count = form.querySelector<HTMLElement>("[data-attached-count]");
  if (!count) return;
  const picks = [...form.querySelectorAll<HTMLInputElement>("[data-attach]")];
  const update = () => {
    const selected = picks.filter(el => el.checked);
    const limit = selected.length >= Number(count.dataset.limit);
    for (const el of picks) el.disabled = limit && !el.checked;
    const n = selected.length;
    count.hidden = n === 0;
    count.textContent = language() === "zh-CN"
      ? `将原样附送 ${n} 条理由。请确认其中的内容可以分享。${limit ? "已达上限。" : ""}`
      : `${n} ${n === 1 ? "reason" : "reasons"} attached verbatim. Check that the author can see the full text.${limit ? " Limit reached." : ""}`;
  };
  for (const el of picks) el.onchange = update;
  update();
}

export function bindCorrections(root: HTMLElement) {
  const drafts = new Map(Array.from(root.querySelectorAll<HTMLDetailsElement>("[data-feedback]"),
    el => [el.dataset.feedback, el]));
  for (const form of drafts.values()) {
    bindAttachments(form);
    const close = form.querySelector<HTMLButtonElement>("[data-close-feedback]")!;
    close.onclick = () => {
      form.open = false;
      const target = root.querySelector<HTMLElement>('[data-work-field="note"], #workNote') ?? form.querySelector("summary");
      target?.focus();
      target?.scrollIntoView({ block: "nearest" });
    };
  }
  for (const link of root.querySelectorAll<HTMLButtonElement>("[data-feedback-for]")) {
    const draft = drafts.get(link.dataset.feedbackFor);
    if (!draft) continue;
    link.onclick = () => {
      for (let p = draft.parentElement; p; p = p.parentElement) {
        if (p instanceof HTMLDetailsElement) p.open = true;
      }
      draft.open = true;
      const field = draft.querySelector("textarea")!;
      field.focus({ preventScroll: true });
      field.scrollIntoView({ block: "center" });
    };
  }
}
