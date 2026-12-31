import { ui } from "./state.js";
import { type Label, tr } from "./locale.js";
import type { AcceptanceRef, AcceptanceState } from "@keelbay/core";

// The daemon decides validity. An accepted work result is not a
// verification of every claim in a coordinator's later chat reply.
const warnings: Record<Exclude<AcceptanceState, "active">, [Label, Label]> = {
  suspended: [
    "Acceptance on hold",
    "A required version, permission or module has changed. Review the affected work before relying on this result.",
  ],
  invalidated: [
    "Acceptance no longer valid",
    "An input or authorization changed. Check the new requirements and review the affected results again.",
  ],
  superseded: [
    "Earlier version",
    "A newer version of this work is available. Check it before using the earlier result.",
  ],
  unavailable: ["Acceptance not verified", "The linked decision cannot be checked right now."],
};

export function warning(state?: AcceptanceState) {
  if (!state || state === "active") return "";
  const [title, detail] = warnings[state];
  return `<div class="decision-warning" role="note" data-validity="${state}"><strong>${tr(title)}</strong> ${tr(detail)}</div>`;
}

export function decisionLabel(state?: AcceptanceState) {
  return state && state !== "active" ? tr(warnings[state][0]) : undefined;
}

// Every surface follows the exact decision attached to the message.
// A missing decision cannot make a previously accepted answer look current.
export function replyDecision(ref?: AcceptanceRef): AcceptanceState | undefined {
  return ref ? ui.snapshot?.decisions[ref.id] ?? "unavailable" : undefined;
}

export function answerMarkup(ref: AcceptanceRef | undefined, content: string) {
  const state = replyDecision(ref);
  if (!state || state === "active") return content;
  return `${warning(state)}<details class="past-reply" data-key="answer:${state}"><summary>${tr("Show earlier answer")}</summary>${content}</details>`;
}

export function openDecision(): AcceptanceRef | undefined {
  const el = document.querySelector<HTMLElement>("#deliveryView:not([hidden]) #deliveryInlineWork [data-decision]");
  if (el) return { workId: el.dataset.workId!, id: el.dataset.decision! };
}

/** Never poll work_get for validity. That would produce new read receipts
 * and replace a reader's open sections even when nothing changed. */
export function syncDecision(watched: AcceptanceRef | undefined, decisions: Record<string, AcceptanceState>) {
  if (!watched) return;
  const tag = document.querySelector<HTMLElement>("#deliveryView:not([hidden]) #deliveryInlineWork [data-decision]");
  if (!tag || tag.dataset.decision !== watched.id) return;
  const next = decisions[watched.id] ?? "unavailable";
  if (tag.dataset.status === next) return;
  const body = document.getElementById("deliveryInlineWork");
  if (!body) return;
  const auditPanel = document.getElementById("deliveryAuditPanel");
  if (auditPanel && next !== "active") auditPanel.hidden = true;
  const handoffPanel = document.getElementById("deliveryHandoffPanel");
  if (handoffPanel && next !== "active") handoffPanel.hidden = true;
  const detailsWrap = document.getElementById("deliveryWorkDetails") as HTMLDetailsElement | null;
  if (detailsWrap) {
    detailsWrap.hidden = false;
    detailsWrap.open = true;
  }
  const region = document.createElement("div");
  region.setAttribute("role", "status");
  region.dataset.syncDecisionBanner = "true";
  region.dataset.decision = watched.id;
  region.dataset.workId = watched.workId;
  region.dataset.status = next;
  region.innerHTML =
    (warning(next) || "<p>" + tr("Access restored. Open the current work to review the result.") + "</p>") +
    `<div class="work-row"><button type="button" class="button secondary" data-work="open" value="${watched.workId.replace(/"/g, "&quot;")}">${tr("View current work")}</button></div>`;
  body.replaceChildren(region);
}
