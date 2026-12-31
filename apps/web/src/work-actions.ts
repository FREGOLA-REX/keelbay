import type { Source } from "./assignment-inputs.js";
import { api } from "./api.js";
import { confirmAction } from "./confirm-dialog.js";
import { language, tr } from "./locale.js";
import { selectedFeedback } from "./work-corrections.js";
import { showWorkEvidence } from "./work-evidence.js";
import { focusOriginal, inspectFile, locateOriginal } from "./work-files.js";
import type { Work } from "./work-model.js";
import { reassignRequest } from "./work-recovery.js";
import { scoreRequest } from "./work-review.js";

const key = () => crypto.randomUUID();

export type WorkDraftSnapshot = {
  note: string;
  answer: string;
  feedbacks: Record<string, { open: boolean; text: string; attached: number[] }>;
  recoveries: Record<string, { open: boolean; text: string }>;
};

export type SavedWorkDraft = {
  revision: number;
  progressStamp: string;
  draft: WorkDraftSnapshot;
};

const MAX_WORK_DRAFTS = 32;
/** Single shared bounded LRU per-work draft store (`contract-check`, `B3-CX-07b`, `contract-check`):
 * owned by `#deliveryInlineWork` so the user never faces divergent writable forms.
 * Purged on logout/offline, work revocation/access loss, explicit dismiss, or successful mutation. */
const workDraftsByWork = new Map<string, SavedWorkDraft>();

export function hasWorkDraftContent(snap: WorkDraftSnapshot): boolean {
  return Boolean(
    snap.note ||
      snap.answer ||
      Object.keys(snap.feedbacks).length ||
      Object.keys(snap.recoveries).length,
  );
}

export function saveWorkDraft(workId: string, entry: SavedWorkDraft) {
  if (!workId) return;
  workDraftsByWork.delete(workId);
  workDraftsByWork.set(workId, entry);
  while (workDraftsByWork.size > MAX_WORK_DRAFTS) {
    const oldest = workDraftsByWork.keys().next().value;
    if (oldest === undefined) break;
    workDraftsByWork.delete(oldest);
  }
}

export function saveWorkDraftFromRoot(
  root: HTMLElement,
  meta: { workId: string; revision: number; progressStamp: string },
) {
  if (!root || root.childElementCount === 0) return;
  if (root.querySelector("[data-inline-stale-banner]")) return;
  const captured = captureWorkDrafts(root);
  if (hasWorkDraftContent(captured)) {
    saveWorkDraft(meta.workId, {
      revision: meta.revision,
      progressStamp: meta.progressStamp,
      draft: captured,
    });
  } else {
    const existing = workDraftsByWork.get(meta.workId);
    if (existing && existing.revision === meta.revision && existing.progressStamp === meta.progressStamp) {
      workDraftsByWork.delete(meta.workId);
    }
  }
}

export function getWorkDraft(workId: string): SavedWorkDraft | undefined {
  return workDraftsByWork.get(workId);
}

export function getStoredDraftWorkIds(): string[] {
  return [...workDraftsByWork.keys()];
}

export function purgeWorkDraft(workId: string) {
  if (!workId) return;
  workDraftsByWork.delete(workId);
}

export function clearAllWorkDrafts() {
  workDraftsByWork.clear();
}

export function formatWorkActionError(root: HTMLElement, err: unknown): { message: string; missingRef?: string } {
  const raw = err instanceof Error ? err.message : String(err);
  const map: Record<string, string> = {
    score_already_recorded: tr("A comparison is already recorded. Refresh to see it."),
    reassignment_changed: tr("The assignment or recipient changed. Refresh before reassigning."),
    question_unavailable: tr("This question is no longer available. Reopen the work."),
    idempotency_conflict: tr("A different response is already recorded. Reopen the work."),
    feedback_unavailable: tr("Access to a selected reason changed. Reopen the work and review the recipients."),
    correction_changed: tr("The review changed. Reopen the work and check the current requests."),
    stale_revision: tr("Work changed. Review the latest revision before deciding."),
    stale_selection_read_work_get: tr("Work changed. Review the latest revision before deciding."),
    awaiting_user_answer: tr("Work changed. Review the latest revision before deciding."),
    release_audience_denied: tr("Some readers lack access to the source. Choose authorized members."),
    preview_changed: tr("Access changed. Review the current readers again before sharing."),
    input_unavailable:
      language() === "zh-CN"
        ? "输入已更新或成员无权读取，请重新选择。"
        : "An input changed or is unavailable to the assignee. Select it again.",
    already_shared: tr("These members already have this version. Reopen Result access to review it."),
    accepted_output_unavailable: tr("The selected version is no longer accepted. Reopen this work."),
  };
  if (raw.startsWith("original_not_read: ")) {
    const missingRef = raw.slice("original_not_read: ".length);
    const message = tr(
      root.querySelector("#shareResult")
        ? "Open the highlighted original before sharing."
        : "Open the highlighted original before approving.",
    );
    focusOriginal(root, missingRef);
    return { message, missingRef };
  }
  return { message: map[raw] ?? raw };
}

export function captureWorkDrafts(root: HTMLElement): WorkDraftSnapshot {
  const note = root.querySelector<HTMLTextAreaElement>('[data-work-field="note"]')?.value ?? "";
  const answer = root.querySelector<HTMLTextAreaElement>('[data-work-field="answer"]')?.value ?? "";
  const feedbacks: WorkDraftSnapshot["feedbacks"] = {};
  for (const el of root.querySelectorAll<HTMLDetailsElement>(".work-correction[data-feedback]")) {
    const stepId = el.dataset.feedback ?? "";
    if (!stepId) continue;
    const text = el.querySelector<HTMLTextAreaElement>("textarea")?.value ?? "";
    const attached = [...el.querySelectorAll<HTMLInputElement>("[data-attach]:checked")].map((cb) =>
      Number(cb.dataset.attach),
    );
    if (el.open || text || attached.length) feedbacks[stepId] = { open: el.open, text, attached };
  }
  const recoveries: WorkDraftSnapshot["recoveries"] = {};
  for (const el of root.querySelectorAll<HTMLDetailsElement>(".work-recovery")) {
    const stepId = el.querySelector<HTMLFormElement>("form")?.dataset.reassign ?? "";
    if (!stepId) continue;
    const text = el.querySelector<HTMLTextAreaElement>("textarea")?.value ?? "";
    if (el.open || text) recoveries[stepId] = { open: el.open, text };
  }
  return { note, answer, feedbacks, recoveries };
}

export function hasNonEmptyWorkDraft(root: HTMLElement): boolean {
  const fields = root.querySelectorAll<HTMLTextAreaElement>(
    '[data-work-field="note"], [data-work-field="answer"], .work-correction textarea, .work-recovery textarea',
  );
  for (const el of fields) {
    if (!el.readOnly && el.value.trim()) return true;
  }
  return false;
}

export function restoreWorkDrafts(
  root: HTMLElement,
  snap: WorkDraftSnapshot | undefined,
  opts: { clearEmpty?: boolean } = {},
) {
  const clearEmpty = Boolean(opts.clearEmpty);
  if (!snap && !clearEmpty) return;
  const noteEl = root.querySelector<HTMLTextAreaElement>('[data-work-field="note"]');
  if (noteEl && (clearEmpty || snap?.note)) {
    const nextNote = snap?.note ?? "";
    if (noteEl.value !== nextNote) noteEl.value = nextNote;
  }
  const answerEl = root.querySelector<HTMLTextAreaElement>('[data-work-field="answer"]');
  if (answerEl && (clearEmpty || snap?.answer)) {
    const nextAnswer = snap?.answer ?? "";
    if (answerEl.value !== nextAnswer) answerEl.value = nextAnswer;
    if (nextAnswer) {
      const customRadio = root.querySelector<HTMLInputElement>('[data-work-field="question"] [value="custom"]');
      if (customRadio) customRadio.checked = true;
    }
  }
  if (clearEmpty) {
    for (const el of root.querySelectorAll<HTMLDetailsElement>(".work-correction[data-feedback]")) {
      const stepId = el.dataset.feedback ?? "";
      const fb = stepId ? snap?.feedbacks[stepId] : undefined;
      if (fb?.open) el.open = true;
      const ta = el.querySelector<HTMLTextAreaElement>("textarea");
      if (ta) {
        const nextText = fb?.text ?? "";
        if (ta.value !== nextText) ta.value = nextText;
      }
      const attachedSet = new Set(fb?.attached ?? []);
      for (const cb of el.querySelectorAll<HTMLInputElement>("[data-attach]")) {
        const want = attachedSet.has(Number(cb.dataset.attach));
        if (cb.checked !== want) {
          cb.checked = want;
          cb.dispatchEvent(new Event("change"));
        }
      }
    }
    for (const el of root.querySelectorAll<HTMLDetailsElement>(".work-recovery")) {
      const stepId = el.querySelector<HTMLFormElement>("form")?.dataset.reassign ?? "";
      const rec = stepId ? snap?.recoveries[stepId] : undefined;
      if (rec?.open) el.open = true;
      const ta = el.querySelector<HTMLTextAreaElement>("textarea");
      if (ta) {
        const nextText = rec?.text ?? "";
        if (ta.value !== nextText) ta.value = nextText;
      }
    }
    return;
  }
  if (!snap) return;
  for (const [stepId, fb] of Object.entries(snap.feedbacks)) {
    const el = root.querySelector<HTMLDetailsElement>(`.work-correction[data-feedback="${CSS.escape(stepId)}"]`);
    if (!el) continue;
    if (fb.open) el.open = true;
    const ta = el.querySelector<HTMLTextAreaElement>("textarea");
    if (ta && fb.text) ta.value = fb.text;
    for (const idx of fb.attached) {
      const cb = el.querySelector<HTMLInputElement>(`[data-attach="${idx}"]`);
      if (cb) {
        cb.checked = true;
        cb.dispatchEvent(new Event("change"));
      }
    }
  }
  for (const [stepId, rec] of Object.entries(snap.recoveries)) {
    const form = root.querySelector<HTMLFormElement>(`.work-recovery form[data-reassign="${CSS.escape(stepId)}"]`);
    const el = form?.closest<HTMLDetailsElement>(".work-recovery");
    if (!el) continue;
    if (rec.open) el.open = true;
    const ta = el.querySelector<HTMLTextAreaElement>("textarea");
    if (ta && rec.text) ta.value = rec.text;
  }
}

/** Freeze any unsent user drafts in place as read-only when the underlying work revision or progressStamp
 * changes externally, disabling stale write actions while preserving text and labeling its origin (`contract-check`). */
export function freezeStaleWorkDrafts(
  root: HTMLElement,
  prevRevision: number,
  onLoadLatest: () => void,
  opts: { currentRevision?: number } = {},
) {
  if (root.querySelector("[data-inline-stale-banner]")) return;
  const zh = language() === "zh-CN";
  const sameRev = opts.currentRevision !== undefined && opts.currentRevision === prevRevision;
  const allDraftFields = root.querySelectorAll<HTMLTextAreaElement>(
    '[data-work-field="answer"], [data-work-field="note"], [data-work-field="revise"] textarea, .work-correction textarea, .work-recovery textarea',
  );
  for (const el of allDraftFields) el.readOnly = true;
  for (const ctrl of root.querySelectorAll<HTMLInputElement | HTMLSelectElement>(
    '[data-work-field="question"] input, [data-work-field="question"] select, [data-work-field="revise"] input, [data-work-field="revise"] select, .work-correction input, .work-recovery input, .work-recovery select',
  )) {
    ctrl.disabled = true;
  }
  for (const btn of root.querySelectorAll<HTMLButtonElement>(
    '[data-work="accept"], [data-work="retry"], [data-work="dispatch"], [data-work="release"], [data-work="approve"], [data-work="reject"], [data-work="override"], [data-work="pause"], [data-work="resume"], [data-work="cancel"], [data-work="takeover"], [data-work="verify"], button[type="submit"]',
  )) {
    btn.disabled = true;
  }
  const banner = document.createElement("section");
  banner.className = "decision-warning";
  banner.setAttribute("role", "status");
  banner.dataset.inlineStaleBanner = "true";
  const head = document.createElement("strong");
  head.textContent = sameRev
    ? prevRevision <= 1
      ? zh
        ? "工作状态已更新 · 未发送草稿已转为只读"
        : "Work state updated · Unsent draft is now read-only"
      : zh
        ? `工作状态已更新 · 修订 ${prevRevision} 的未发送草稿已转为只读`
        : `Work state updated · Unsent draft on revision ${prevRevision} is now read-only`
    : zh
      ? `工作已更新 · 修订 ${prevRevision} 的草稿已转为只读`
      : `Work changed · Draft from revision ${prevRevision} is now read-only`;
  const desc = document.createElement("p");
  desc.textContent = sameRev
    ? zh
      ? "为防止把早先状态的旧草稿误提交到最新状态，已保留你输入的文字并禁用旧提交按钮。请先复制需要的内容，再载入最新状态。"
      : "Your unsent text is preserved read-only and stale submit buttons are disabled so it cannot be applied to the updated state. Copy anything you need, then load the latest work."
    : zh
      ? "为防止把旧草稿误提交到新版本，已保留你输入的文字并禁用旧提交按钮。请先复制需要的内容，再载入最新版本。"
      : "Your unsent text is preserved read-only and stale submit buttons are disabled so it cannot be applied to a newer version. Copy anything you need, then load the latest version.";
  const reloadBtn = document.createElement("button");
  reloadBtn.type = "button";
  reloadBtn.className = "button secondary";
  reloadBtn.dataset.work = "reload-latest";
  reloadBtn.textContent = tr("View latest work");
  reloadBtn.onclick = () => onLoadLatest();
  banner.append(head, desc, reloadBtn);
  root.prepend(banner);
}

/** Prepend a read-only copyable prior-revision/state draft card when returning to a work whose earlier draft
 * changed while mounted or unmounted (`B3-CX-07b`, `ARCH-B3-01`). NEVER pre-fills live inputs. */
export function renderPriorDraftBanner(
  root: HTMLElement,
  saved: { prevRevision: number; currentRevision?: number; draft: WorkDraftSnapshot },
  onDismiss: () => void,
) {
  if (root.querySelector("[data-prior-draft-banner]")) return;
  const zh = language() === "zh-CN";
  const sameRev = saved.currentRevision !== undefined && saved.currentRevision === saved.prevRevision;
  const entries: Array<{ label: string; text: string }> = [];
  if (saved.draft.note.trim()) {
    entries.push({ label: tr("Decision note"), text: saved.draft.note });
  }
  if (saved.draft.answer.trim()) {
    entries.push({ label: zh ? "澄清答复" : "Clarification answer", text: saved.draft.answer });
  }
  for (const [stepId, fb] of Object.entries(saved.draft.feedbacks)) {
    if (fb.text.trim()) {
      entries.push({ label: `${tr("Request changes")} (${stepId})`, text: fb.text });
    }
  }
  for (const [stepId, rec] of Object.entries(saved.draft.recoveries)) {
    if (rec.text.trim()) {
      entries.push({ label: `${zh ? "重派说明" : "Reassign note"} (${stepId})`, text: rec.text });
    }
  }
  if (!entries.length) return;
  const banner = document.createElement("section");
  banner.className = "decision-warning";
  banner.setAttribute("role", "status");
  banner.dataset.priorDraftBanner = "true";
  const head = document.createElement("strong");
  head.textContent = sameRev
    ? saved.prevRevision <= 1
      ? zh
        ? "早先状态的只读旧稿"
        : "Read-only saved draft from an earlier state"
      : zh
        ? `修订 ${saved.prevRevision} 早先状态的只读旧稿`
        : `Read-only saved draft from an earlier state on revision ${saved.prevRevision}`
    : zh
      ? `先前修订（修订 ${saved.prevRevision}）的只读旧稿`
      : `Read-only saved draft from earlier revision ${saved.prevRevision}`;
  const desc = document.createElement("p");
  desc.textContent = sameRev
    ? zh
      ? "工作状态已更新；未自动填入当前表单，以防误提交。可从下方只读框复制后决定是否放弃。"
      : "This work's state updated since you typed this draft; kept read-only and never auto-filled into the current form. Copy what you need, or dismiss it."
    : zh
      ? `工作已更新至修订 ${saved.currentRevision ?? saved.prevRevision + 1}；未自动填入新版本表单，以防误提交。可从下方只读框复制后决定是否放弃。`
      : `This work is now on revision ${saved.currentRevision ?? saved.prevRevision + 1}; kept read-only and never auto-filled into the newer revision. Copy what you need, or dismiss it.`;
  banner.append(head, desc);
  for (const item of entries) {
    const lbl = document.createElement("label");
    lbl.textContent = item.label;
    const ta = document.createElement("textarea");
    ta.rows = 2;
    ta.readOnly = true;
    ta.value = item.text;
    lbl.append(ta);
    banner.append(lbl);
  }
  const dismissBtn = document.createElement("button");
  dismissBtn.type = "button";
  dismissBtn.className = "button secondary";
  dismissBtn.dataset.dismissPriorDraft = "true";
  dismissBtn.textContent = zh ? "放弃旧稿" : "Dismiss saved draft";
  dismissBtn.onclick = () => {
    onDismiss();
    banner.remove();
  };
  banner.append(dismissBtn);
  root.prepend(banner);
}

export type WorkActionContext = {
  root: HTMLElement;
  work: Work;
  trigger: HTMLButtonElement;
  onRefreshWork: (workId: string) => Promise<void>;
  onInspectFile?: (work: Work, root: HTMLElement, trigger: HTMLButtonElement) => Promise<void>;
};

/** Single authoritative work detail button action executor for `#deliveryInlineWork` (`contract-check`).
 * Returns `true` if handled, `false` for navigation/panel actions owned by the caller. */
export async function executeWorkDetailAction(ctx: WorkActionContext): Promise<boolean> {
  const { root, work, trigger, onRefreshWork } = ctx;
  const action = trigger.dataset.work!;
  const value = trigger.value;
  const feedback = trigger.closest(".work-correction")?.querySelector<HTMLTextAreaElement>("textarea") ?? null;

  if (action === "review-inputs") {
    const panel = root.querySelector<HTMLDetailsElement>("[data-work-revise]");
    if (!panel) throw Error(tr("Reopen the work before deciding."));
    panel.open = true;
    const inputs = panel.querySelector("details");
    if (inputs) inputs.open = true;
    requestAnimationFrame(() => panel.scrollIntoView({ block: "nearest" }));
    return true;
  }

  const { workId, revision, steps } = work;
  const args = { workId, expectedRevision: revision, idempotencyKey: key() };
  const s = steps.find((st) => st.id === value);

  if (action === "score" || action === "rate") {
    const score = await api.tool<{ status: string }>("team_score", scoreRequest(work, root, action === "rate"));
    if (score.status !== "scored") {
      throw Error(
        action === "rate"
          ? tr("Check the versions and give identical answers equal scores.")
          : tr("Answer set changed. Refresh before comparing."),
      );
    }
    await onRefreshWork(workId);
    return true;
  }

  if (action === "evidence" || action === "receipts") {
    const target = root.querySelector<HTMLElement>('[data-work-field="evidence"]');
    if (!target) throw Error(tr("Reopen the work before deciding."));
    await showWorkEvidence(work, target, value);
    return true;
  }

  if (action === "download" || action === "changes" || action === "preview") {
    const handler = ctx.onInspectFile ?? inspectFile;
    await handler(work, root, trigger);
    return true;
  }

  const handledWrites = [
    "verify",
    "reject",
    "approve",
    "override",
    "accept",
    "retry",
    "release",
    "dispatch",
    "pause",
    "resume",
    "cancel",
    "takeover",
  ];
  if (!handledWrites.includes(action)) return false;

  const note = feedback ?? root.querySelector<HTMLTextAreaElement>('[data-work-field="note"]');
  const reason = note?.value.trim() ?? "";

  if (action === "verify") {
    const { attempt, item } = locateOriginal(work, value);
    if (!reason) {
      const message = tr("Explain which log, environment and version you checked.");
      if (note) {
        requestAnimationFrame(() => {
          if (!note.isConnected) return;
          note.focus();
          note.setCustomValidity(message);
          note.reportValidity();
          note.addEventListener("input", () => note.setCustomValidity(""), { once: true });
        });
      }
      throw Error(message);
    }
    await api.tool("work_verify", {
      ...args,
      attemptId: value.startsWith("release:") ? undefined : attempt?.id,
      ref: value,
      hash: item.contentHash,
      note: reason,
    });
    await onRefreshWork(workId);
    return true;
  }

  if (["reject", "approve", "override", "accept", "retry", "release"].includes(action) && !reason) {
    if (!note) throw Error(tr("Reopen the work before deciding."));
    const msg = feedback
      ? tr(s?.attempt?.reviewGap ? "What can the reviewer verify now?" : "Describe what needs to change.")
      : tr("Add a review or decision note first.");
    note.setCustomValidity(msg);
    note.setAttribute("aria-invalid", "true");
    note.oninput = () => {
      note.setCustomValidity("");
      note.removeAttribute("aria-invalid");
    };
    const prereqEl = root.querySelector<HTMLElement>("[data-accept-prereqs]");
    if (action === "accept" && prereqEl) {
      prereqEl.classList.add("is-alert");
    }
    requestAnimationFrame(() => {
      note.focus();
      note.scrollIntoView({ block: "center" });
      note.reportValidity();
    });
    return true;
  }
  if (action === "accept") {
    const unreadEl = root.querySelector<HTMLElement>("[data-unread-file]");
    const unreadRef = unreadEl?.dataset.unreadFile ?? work.pendingOriginals?.[0];
    if (unreadRef) {
      const prereqEl = root.querySelector<HTMLElement>("[data-accept-prereqs]");
      if (prereqEl) prereqEl.classList.add("is-alert");
      focusOriginal(root, unreadRef);
      throw Error(tr("Open the highlighted original before approving."));
    }
  }

  if (feedback && !s?.correction) throw Error(tr("Reopen the work before requesting changes."));

  if (action === "dispatch" || action === "retry" || action === "release") {
    await api.tool("work_dispatch", {
      ...args,
      waitForNativeStart: false,
      stepId: value,
      ...(feedback && s ? selectedFeedback(feedback, s) : {}),
      ...(s?.release ? { reviewedInputDigest: s.release.digest, reason } : {}),
      ...(action === "retry" ? { retryOf: feedback ? s?.correction?.retryOf : s?.recheck ?? s?.current, reason } : {}),
    });
  } else if (action === "approve" || action === "reject" || action === "override") {
    await api.tool("work_review", {
      ...args,
      attemptId: s?.current,
      ...(action === "override" ? { verdict: "approve", overrideChanges: true } : { verdict: action }),
      reason,
    });
  } else if (action === "accept") {
    if (!work.selection) throw Error(tr("Reopen the work before deciding."));
    await api.tool("work_accept", { workId, expectedRevision: revision, selection: work.selection, note: reason });
  } else {
    if (
      ["cancel", "takeover"].includes(action) &&
      !(await confirmAction({
        title: action === "cancel" ? tr("Cancel work") : tr("Take over"),
        message:
          action === "cancel"
            ? tr("Cancel this work? Running turns may still return.")
            : tr("Take over and pause this work?"),
        danger: action === "cancel",
        trigger,
      }))
    ) {
      return true;
    }
    await api.tool("work_control", { ...args, action, reason: reason || action });
  }
  await onRefreshWork(workId);
  return true;
}

export type WorkFormSubmitContext = {
  work: Work;
  form: HTMLFormElement;
  data: FormData;
  readSources?: () => Source[] | undefined;
  onRefreshWork: (workId: string) => Promise<void>;
  requestStatus: () => void;
  isStillActive?: () => boolean;
};

/** Single authoritative work detail form submit handler for `#deliveryInlineWork` (`contract-check`). */
export async function executeWorkDetailSubmit(ctx: WorkFormSubmitContext): Promise<boolean> {
  const { work, form, data, readSources, onRefreshWork, requestStatus, isStillActive } = ctx;
  const field = form.dataset.workField ?? "";

  if ((field === "revise" || form.id === "workRevise") && work.steps[0]) {
    const step = work.steps[0];
    if (!work.revisionSpec || !readSources) throw Error(tr("Reopen the work before deciding."));
    const objective = String(data.get("objective") ?? "").trim();
    const local = data.has("local");
    const completionPolicy = data.has("requireOwnerAcceptance")
      ? "owner_acceptance"
      : local
        ? "delivery"
        : "owner_acceptance";
    await api.tool("work_revise", {
      workId: work.workId,
      expectedRevision: work.revision,
      objective,
      completionPolicy,
      ...(work.project ? { project: work.project } : {}),
      step: {
        ...work.revisionSpec,
        title: step.title === work.objective ? objective : step.title,
        sources: readSources(),
        effect: local ? "local" : step.effect === "external" ? "external" : "unknown",
      },
      idempotencyKey: key(),
    });
    await onRefreshWork(work.workId);
    return true;
  }

  if (form.dataset.reassign) {
    await api.tool("work_dispatch", { ...reassignRequest(work, form, data), waitForNativeStart: false });
    await onRefreshWork(work.workId);
    return true;
  }

  if (field === "question" || form.id === "workQuestion") {
    const question = work.questions?.at(-1);
    if (!question || work.userDecision !== "answer") throw Error(tr("Reopen the work before deciding."));
    const workId = work.workId;
    form.dataset.answering = "true";
    try {
      await api.tool("work_answer", {
        workId,
        expectedRevision: work.revision,
        questionId: question.id,
        answer: data.get("answer"),
      });
      purgeWorkDraft(workId);
      if ((!isStillActive || isStillActive()) && form.isConnected) await onRefreshWork(workId);
    } finally {
      delete form.dataset.answering;
      requestStatus();
    }
    return true;
  }

  return false;
}
