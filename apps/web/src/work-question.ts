import { isImeComposing } from "./dom-utils.js";
import type { WorkQuestion } from "@keelbay/core";
import { escapeHtml as h } from "./format.js";
import { language, tr } from "./locale.js";
import { decisionAuthor } from "./work-controls.js";
import type { Work } from "./work-model.js";

// Keep the original answer verbatim. Only remove an explicit duplicate
// suffix from the display label when the recommendation is authoritative.
function displayOption(o: { label: string; recommended?: boolean }) {
  return o.recommended ? o.label.replace(/\s*(?:（推荐）|\((?:推荐|recommended)\))\s*$/iu, "") || o.label : o.label;
}

function questionPrompt(q: WorkQuestion) {
  const explanation = `<p>${h(q.reason)}</p>`;
  const why = language() === "zh-CN" ? "为什么需要确认" : "Why this matters";
  return `<strong>${h(q.question)}</strong>` + (q.options?.length && q.reason.length > 120
    ? `<details><summary>${why}</summary>${explanation}</details>` : explanation);
}

export function workQuestions(w: Work, idScope: "dialog" | "inline" = "dialog") {
  if (!w.questions?.length) return "";
  const zh = language() === "zh-CN";
  const recLabel = zh ? "推荐" : "Recommended";
  const q = w.userDecision === "answer" ? w.questions.at(-1) : undefined;
  const history = w.questions.filter(item => item !== q);
  const inline = idScope === "inline";
  return (q ? `<form class="work-step work-question"${inline ? "" : ' id="workQuestion"'} data-work-field="question">
    ${questionPrompt(q)}
    ${q.options ? `<div role="radiogroup" aria-label="${tr("Options")}">
      ${q.options.map((o, i) => `<label${o.recommended === true ? ' class="is-recommended" data-recommended="true"' : ""}><input type="radio" name="option" value="${i}">
        <span>${h(displayOption(o))}${o.recommended === true ? ` <em class="work-recommend-badge">${recLabel}</em>` : ""}<small>${h(o.consequence)}</small></span></label>`).join("")}
      <label><input type="radio" name="option" value="custom"><span>${tr("Write my own answer")}</span></label>
    </div>` : ""}
    <label for="${inline ? `workAnswer-${h(w.workId)}` : "workAnswer"}">${tr("Your answer")}</label>
    <textarea id="${inline ? `workAnswer-${h(w.workId)}` : "workAnswer"}" aria-label="${h(tr("Your answer"))}" data-work-field="answer" name="answer" rows="2" maxlength="4096"></textarea>
    <div class="work-row"><button type="submit" class="button primary">${tr("Send answer")}</button>
    <small>${tr("Returns to the coordinator. No action is approved and no result is accepted.")}</small></div>
    </form>` : "") +
    (history.length ? `<details class="work-questions"><summary>${tr("Questions and answers")} · ${history.length}</summary>
    ${history.map(item => `<section class="work-step work-question">
      <small>${h(decisionAuthor(item.actor, item.actorEpoch))}${item.revision > 1 ? ` · ${tr("Revision")} ${item.revision}` : ""}</small>
      ${questionPrompt(item)}
      ${item.options?.map(o => `<small>${h(displayOption(o))}${o.recommended === true ? ` (${recLabel})` : ""} · ${h(o.consequence)}</small>`).join("") ?? ""}
      ${item.answer ? `<p class="work-answer">${tr("Your answer")} · ${h(item.answer.text)}</p>` : `<small>${tr("Unanswered")}</small>`}
    </section>`).join("")}</details>` : "");
}

// Choices never preselect or auto-submit. Cross-mount draft persistence lives solely in the
// single authoritative `workDraftsByWork` store (`ARCH-B3-V2-02` / `ui-check`); this handler
// keeps only mounted-form custom-option toggling with zero module-level draft Maps.
export function bindQuestion(root: HTMLElement, w: Work, _idScope: "dialog" | "inline" = "dialog") {
  const form = root.querySelector<HTMLFormElement>('[data-work-field="question"], #workQuestion');
  const q = w.questions?.at(-1);
  if (!form || !q) return;
  const field = form.querySelector<HTMLTextAreaElement>("textarea")!;
  const custom = form.querySelector<HTMLInputElement>("[value=custom]");
  let draft = field.value;
  field.onkeydown = (event) => {
    if (isImeComposing(event)) return;
    if ((event.ctrlKey || event.metaKey) && event.key === "Enter") {
      event.preventDefault();
      form.requestSubmit();
    }
  };
  field.oninput = () => {
    if (field.readOnly) return;
    if (custom) custom.checked = true;
    draft = field.value;
    field.setCustomValidity("");
  };
  form.onchange = event => {
    if (field.readOnly) return;
    if (!(event.target instanceof HTMLInputElement) || event.target.disabled) return;
    if (event.target.value !== "custom" && field.value && !q.options?.some((o) => o.label === field.value)) {
      draft = field.value;
    }
    const option = q.options?.[Number(event.target.value)];
    field.value = option?.label ?? draft;
    field.setCustomValidity("");
    if (!option) field.focus();
  };
  form.onsubmit = event => {
    if (field.readOnly) {
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    if (field.value.trim()) return;
    event.preventDefault();
    event.stopPropagation();
    field.setCustomValidity(tr("Choose an option or enter an answer."));
    field.reportValidity();
  };
}
