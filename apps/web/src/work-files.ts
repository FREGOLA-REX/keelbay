import { humanizeDeliverableName } from "@keelbay/core";
import { language, tr } from "./locale.js";
import { escapeHtml as html, formatBytes } from "./format.js";
import { button } from "./work-controls.js";
import { downloadOriginal, readOriginal } from "./work-original.js";
import type { Evidence, Step, Work } from "./work-model.js";

export function fileActions(item: Evidence, pending: boolean, sharing = false) {
  if (!item.file) return "";
  return `<div class="work-file-actions">
    ${button(item.patch ? "changes" : "preview", item.patch ? tr("Review changes") : tr("View original"), false, item.ref)}
    ${button("download", tr("Download original"), false, item.ref)}
    ${pending ? `<small data-unread-file="${html(item.ref)}">${tr(sharing ? "Open before sharing" : "Open before approval")}</small>` : ""}
  </div>`;
}

export function locateOriginal(work: Work, ref: string, trigger?: HTMLElement) {
  // The producer's output is the decision original even when the same
  // result is also shown as an input to a later step.
  const producer = work.attempts.find(a => a.items?.some(i => i.ref === ref));
  if (producer) return { attempt: producer, item: producer.items!.find(i => i.ref === ref)! };

  // The same attachment or release can occur in several attempts and
  // pending approvals. A reference alone cannot identify the row opened.
  const consumer = trigger?.closest<HTMLElement>("[data-input-attempt]")?.dataset.inputAttempt;
  const approval = trigger?.closest<HTMLElement>("[data-approval-index]")?.dataset.approvalIndex;
  const attempt = work.attempts.find(a => a.id === consumer);
  const item = approval !== undefined
    ? work.steps[Number(approval)]?.release?.inputs.find(i => i.ref === ref && i.reviewSource)
    : attempt?.inputs.find(i => i.ref === ref);
  if (item) return { attempt, item };
  if (!trigger) {
    // An attestation on a shared report uses the version and digest, not
    // a consumer receipt. It can precede the first attempt.
    const report = work.steps.flatMap(s => s.pendingReports ?? []).find(i => i.ref === ref);
    if (report) return { attempt: undefined, item: report };
  }
  throw Error(tr("Version unavailable"));
}

export function focusOriginal(body: HTMLElement, ref: string) {
  const trigger = body.querySelector<HTMLButtonElement>(
    `:is(.work-step > .work-output, .work-dedup-deliverables .work-output, .work-release, .share-confirm, #confirmAndShareForm) .work-file-actions button[value="${CSS.escape(ref)}"]`,
  );
  if (!trigger) return false;
  for (let p = trigger.parentElement; p; p = p.parentElement) {
    if (p instanceof HTMLDetailsElement) p.open = true;
  }
  requestAnimationFrame(() => {
    if (!trigger.isConnected) return;
    trigger.focus({ preventScroll: true });
    trigger.scrollIntoView({ block: "center" });
  });
  return true;
}

export async function inspectFile(work: Work, body: HTMLElement, trigger: HTMLButtonElement) {
  const ref = trigger.value;
  const preview = trigger.dataset.work !== "download";
  const { attempt, item } = locateOriginal(work, ref, trigger);
  const source = item.reviewSource ?? (attempt && { workId: work.workId, attemptId: attempt.id, ref });
  if (!source) throw Error(tr("Open the original file from the accepted source work."));
  const anchor = body.querySelector<HTMLElement>(":scope > .work-brief, :scope > .result-options, :scope > #confirmAndShareForm");
  if (!anchor) return;
  const hostDialog = anchor.closest("dialog");
  const current = () => anchor.isConnected && (!hostDialog || hostDialog.open);
  const file = item.file;
  const load = async (active: () => boolean) => {
    const result = await readOriginal(source, item.contentHash, active, file);
    if (!active()) throw Error(tr("Reading cancelled."));
    // A consumer read cannot attest to an owner approval on the same attachment.
    const pending = `[data-unread-file="${CSS.escape(ref)}"]`;
    const approval = !!trigger.closest("[data-approval-index]");
    const consumer = trigger.closest("[data-input-attempt]");
    for (const label of body.querySelectorAll<HTMLElement>(pending)) {
      if (item.attachment && (approval !== !!label.closest("[data-approval-index]") ||
        (!approval && consumer !== label.closest("[data-input-attempt]")))) continue;
      delete label.dataset.unreadFile;
      label.textContent = tr("Original returned in full");
    }
    if (!body.querySelector(pending)) work.pendingOriginals = work.pendingOriginals?.filter(id => id !== ref);
    body.dispatchEvent(
      new CustomEvent("keelbay:original-read", {
        bubbles: true,
        detail: { ref, workId: work.workId, revision: work.revision },
      }),
    );
    return result;
  };
  if (!preview) {
    const original = await load(current);
    if (current()) downloadOriginal(original);
    return;
  }
  if (!file || !item.contentHash) throw Error(tr("Version unavailable"));
  const { openWorkFile } = await import("./viewer/index.js");
  if (!current()) return;
  const zh = language() === "zh-CN";
  const stepObj = attempt ? work.steps.find((s) => s.id === attempt.stepId) : undefined;
  const itemLabel = item.file?.name ?? humanizeDeliverableName(item.name, zh);
  const caption = item.patch
    ? `${item.patch.repository} · ${zh ? "基线" : "base"} ${item.patch.base.slice(0, 12)} · v${file.version}`
    : item.attachment
      ? `${tr("Message attachment")} · v${file.version} · ${formatBytes(file.byteSize)}`
      : `${item.reviewSource ? tr("Shared result · ") : stepObj?.title ? `${stepObj.title} · ` : ""}${itemLabel} · v${file.version} · ${formatBytes(file.byteSize)}`;
  await openWorkFile({ ...file, workId: work.workId, caption, manifest: item.patch?.files, anchor, load });
}

export function originalRequirements(step: Step) {
  const originals = step.produces.filter(item => typeof item !== "string");
  if (!originals.length) return "";
  const patches = originals.filter(item => item.kind === "patch").length;
  const files = originals.length - patches;
  const zh = language() === "zh-CN";
  const summary = zh
    ? [files && `${files} 份文件`, patches && `${patches} 份 Git 补丁`]
    : [files && `${files} file${files === 1 ? "" : "s"}`, patches && `${patches} Git patch${patches === 1 ? "" : "es"}`];
  const blocked = step.uploadUnavailable
    ? `<p class="decision-warning">${zh ? "这位成员当前无法上传原件，请改派给可上传的成员。" : "This member cannot upload originals. Assign this step to a member with upload access."}</p>`
    : "";
  return `<small data-required-originals>${zh ? "原件要求" : "Required originals"} · ${summary.filter(Boolean).join(zh ? "、" : ", ")}</small>${blocked}`;
}
