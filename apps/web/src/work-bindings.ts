import type { ReviewComparison } from "@keelbay/core";
import { assignee } from "./work-controls.js";
import type { Evidence, Step } from "./work-model.js";
import { labels, tr } from "./locale.js";
import { escapeHtml as h } from "./format.js";

const formats = labels({
  readable: "Readable original",
  json: "Valid JSON text",
  report: "Build report · allow failures for diagnosis",
  build_passed: "Passed build · independently verified",
  node_syntax: "JavaScript module · syntax only",
  sha256: "Exact SHA-256",
});
type Check = {
  kind: keyof typeof formats;
  version?: string;
  testedVersion?: string;
  environment?: string;
  checker?: string;
  expectedHash?: string;
};
type Input = { stepId: string; item: string; check?: Check; review?: "target" | "quoted" };
function purpose(review: Input["review"]) {
  return review === "quoted" ? tr("Review subject · quote required for corrections") :
    review ? tr("Review subject") : tr("Supporting material");
}
export function reviewPurpose(edge: InputEdge | undefined, item: Evidence) {
  if (!edge?.inputs.some(i => i.review)) return "";
  const link = edge.inputs.find(i => i.stepId === item.manifest?.producer?.stepId && i.item === item.name);
  return link ? purpose(link.review) : "";
}
export type InputEdge = { id: string; dependsOn: string[]; inputs: Input[] };
export function explainInputs(edge: InputEdge | undefined, steps: { id: string }[]) {
  if (!edge?.dependsOn.length) return "";
  const name = (id: string) => tr("Step ") + (steps.findIndex((s) => s.id === id) + 1);
  const scoped = edge.inputs?.some(i => i.review);
  const lines = (edge.inputs ?? []).map(
    ({ stepId, item, check, review }) =>
      `<li><b>${name(stepId)} · ${h(item)}</b><small>${scoped ? purpose(review) + " · " : ""}${h(formats[check?.kind ?? "readable"])}${check?.version ? " · " + h(check.version) : ""}</small></li>`,
  );
  for (const id of edge.dependsOn)
    if (!edge.inputs?.some((i) => i.stepId === id))
      lines.push(`<li><b>${name(id)}</b><small>${tr("Wait only · no input passed")}</small></li>`);
  return `<details><summary>${tr("Dependencies and checks")}</summary><ul class="binding-summary">${lines.join("")}</ul></details>`;
}

const findings = labels<ReviewComparison["reviews"][number]["finding"]>({
  requested: "Correction requested",
  clear: "No correction needed",
  gap: "Evidence missing for this review",
  unmentioned: "Not listed in this report’s requests",
  overruled: "Concern overruled",
});

// Only link an exact, whole reference to a current result that this
// attempt actually received. An item name or a mention is not a binding.
export function outputNavigation(steps: Step[]) {
  const targets = new Map<string, { index: number; item: Evidence; step: Step; number: number }>();
  steps.forEach((step, i) => {
    if (step.status !== "delivered" && step.status !== "awaiting_review") return;
    for (const item of step.attempt?.items ?? [])
      targets.set(item.ref, { index: targets.size, item, step, number: i + 1 });
  });
  // A result can be the subject of several independent reviews. Link only
  // unresolved requests for this exact version, never just a matching name.
  const changes = new Map<string, { key: string; step: Step; number: number }[]>();
  steps.forEach((step, i) => {
    if (step.status !== "awaiting_review" || !step.attempt?.items) return;
    for (const request of step.attempt.changeRequests ?? []) {
      const output = targets.get(request.ref);
      const input = step.attempt.inputs.find(item => item.ref === request.ref);
      if (!output || !input?.contentHash || input.contentHash !== output.item.contentHash) continue;
      const links = changes.get(request.ref) ?? [];
      links.push({ key: `request-${i}-${output.index}`, step, number: i + 1 });
      changes.set(request.ref, links);
    }
  });
  // The owner projection, not names or report prose, decides which
  // opinions cover the same original. Links go to the existing report UI.
  const comparisons = new Map(steps.flatMap(step =>
    (step.correction?.comparisons ?? []).map(c => [c.ref, c] as const)));
  const requestButton = (key: string, number: number) =>
    `<button type="button" class="button secondary" data-change-link data-result-link="${key}">${tr("View correction request")} · ${tr("Step ")}${number}</button>`;
  return {
    requestAnchor(step: Step, ref: string) {
      const link = changes.get(ref)?.find(c => c.step === step);
      return link ? `data-result-index="${link.key}"` : "";
    },
    requests(item: Evidence) {
      if (comparisons.has(item.ref)) return "";
      return (changes.get(item.ref) ?? []).map(({ key, number }) => requestButton(key, number)).join("");
    },
    comparison(item: Evidence, literal: (body: string, css: string) => string) {
      const comparison = comparisons.get(item.ref);
      if (!comparison) return "";
      const cards = comparison.reviews.map(({ reviewStepId, finding, reviewedRef }) => {
        const i = steps.findIndex(s => s.id === reviewStepId);
        const step = steps[i];
        const attempt = step?.attempt;
        if (!attempt?.items) return "";
        const ref = reviewedRef ?? item.ref;
        const request = attempt.changeRequests?.find(c => c.ref === ref);
        const link = changes.get(ref)?.find(c => c.step === step);
        // Keep short, single-subject explanations visible on the same
        // terms as objections. Never excerpt a larger or multi-item report.
        const [only] = attempt.items;
        const explanation = finding === "clear" && attempt.inputs.length === 1 && attempt.items.length === 1 &&
          only && !only.file && !only.report && only.text.length <= 240 ? only.text : undefined;
        const reports = attempt.items.map(report => {
          const target = targets.get(report.ref);
          if (!target || target.step !== step) return "";
          return `<button type="button" class="button secondary" data-result-link="${target.index}">${tr("View report")} · ${attempt.items!.length === 1 ? tr("Step ") + (i + 1) : h(report.name)}</button>`;
        });
        return `<section data-finding="${finding}">
          <strong>${findings[finding]}</strong>
          <small>${tr("Step ")}${i + 1} · ${h(assignee(step))} · ${tr(reviewedRef ? "Reviewed an equivalent earlier version" : "Reviewed this version")}</small>
          ${request?.quote ? `<small>${tr("Quoted from this original")}</small>${literal(request.quote, "review-quote")}` : ""}
          ${explanation ? literal(explanation, "review-reason") : ""}
          ${request ? literal(request.reason, "review-reason") : ""}
          ${attempt.reviewGap ? literal(attempt.reviewGap, "review-reason") : ""}
          ${attempt.review?.overrideChanges && request ? `<small>${tr("Concern overruled")}</small>${literal(attempt.review.reason, "review-reason")}` : ""}
          <div class="work-row">${reports.join("")}${link ? requestButton(link.key, link.number) : ""}</div>
        </section>`;
      });
      return `<details class="work-opinions" open><summary>${tr("Compare reviews")} · ${cards.length}</summary>
        <div>${cards.join("")}</div></details>`;
    },
    anchor(item: Evidence) {
      const target = targets.get(item.ref);
      return target ? `data-result-index="${target.index}"` : "";
    },
    link(item: Evidence, selection: boolean) {
      if (item.file || item.report) return;
      const output = targets.get(item.ref);
      const source = targets.get(item.text);
      if (!output || !source || source.step === output.step) return;
      const bound = output.step.attempt?.inputs.find(input => input.ref === source.item.ref);
      if (!bound?.contentHash || bound.contentHash !== source.item.contentHash) return;
      const label = [tr("Step ") + source.number, assignee(source.step), source.item.name].join(" · ");
      return `<button type="button" class="button secondary" data-result-link="${source.index}">
        ${selection ? "" : tr("View referenced result") + " · "}${h(label)}</button>`;
    },
    bind(root: HTMLElement) {
      const back = document.createElement("button");
      back.type = "button";
      back.className = "button secondary result-return";
      const reveal = (target: HTMLElement) => {
        target.focus({ preventScroll: true });
        target.scrollIntoView({ block: "start" });
      };
      const destinations = new Map(Array.from(root.querySelectorAll<HTMLElement>("[data-result-index]"),
        el => [el.dataset.resultIndex, el]));
      for (const button of root.querySelectorAll<HTMLButtonElement>("[data-result-link]")) {
        const result = destinations.get(button.dataset.resultLink);
        if (!result) continue;
        button.onclick = () => {
          back.textContent = tr(button.closest(".work-opinions") ? "Back to comparison" :
            button.hasAttribute("data-change-link") ? "Back to result" : "Back to reference");
          back.onclick = () => {
            back.remove();
            const panel = button.closest("details");
            if (panel) panel.open = true;
            reveal(button);
          };
          result.prepend(back);
          reveal(back);
        };
      }
    },
  };
}
