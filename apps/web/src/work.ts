import { renderRoomAccess } from "./work-room-access.js";
import { newAssignment } from "./work-create.js";
import type { RoomAccessResponse, RoomAutoPresetRequest } from "@keelbay/core";
import { confirmAction } from "./confirm-dialog.js";
import { language, onLanguageChange, tr } from "./locale.js";
import { button, memberName } from "./work-controls.js";
import { formatWorkActionError } from "./work-actions.js";
import type { Work } from "./work-model.js";
import "./work.css";
import { resultSharing } from "./result-sharing.js";
import { inspectFile, locateOriginal } from "./work-files.js";
import { openWorkOriginalTab } from "./workbench-reader.js";
import { api } from "./api.js";
import { $, session, ui } from "./state.js";
import { escapeHtml as html } from "./format.js";

const key = () => crypto.randomUUID();

export type InlineWorkUtility = {
  openCreate: (roomId: string) => void;
  openAccess: (roomId: string, focusMember?: string) => void;
  openResults: (roomId: string, work: Work, mode: "results" | "confirm-and-share") => void;
  close: () => void;
  isOpen: () => boolean;
};

/**
 * Inline utility host inside `#deliveryView` (`#deliveryInlineUtility`), replacing the retired
 * `#workDialog` modal (`DTS-P-UX-14`). Handles New Work creation, Room Access / Auto preset
 * controls, and Result Sharing without opening a second writable dialog or calling `window.confirm`.
 */
export function bindWork(
  requestStatus: () => void,
  opts: {
    onOpenWork: (roomId: string, workId: string) => void;
    onOpenNativeSession?: (sessionId: string) => void;
  },
): InlineWorkUtility {
  let roomId = "";
  let currentWork: Work | undefined;
  let activeMode: "create" | "access" | "results" | "confirm-and-share" | null = null;
  let activeFocusMember: string | undefined;
  let modules: string[] = [];
  let lastAccess: RoomAccessResponse | undefined;
  let submitAssignment: ReturnType<typeof newAssignment> | undefined;
  let sharing: ReturnType<typeof resultSharing> | undefined;
  let boundHost: HTMLElement | null = null;

  const ensureHost = () => {
    const panel = document.getElementById("deliveryInlineUtility");
    if (!panel) return null;
    if (boundHost !== panel || !panel.querySelector("#workBody")) {
      boundHost = panel;
      panel.innerHTML = `<header class="dlv-utility-head">
          <div><div class="room-eyebrow" id="workRoom"></div><h3 id="workTitle"></h3></div>
          <div class="dlv-utility-head-actions"><span id="workActivity" role="status"></span><button type="button" class="button secondary" id="closeWorkUtility">${tr("Close")}</button></div>
        </header>
        <div id="workError" role="alert"></div>
        <div id="workBody" class="work-body"></div>`;
      const body = panel.querySelector<HTMLElement>("#workBody")!;
      sharing = resultSharing(body, (rid, wid) => {
        close();
        opts.onOpenWork(rid, wid);
      });
      panel.querySelector<HTMLButtonElement>("#closeWorkUtility")!.onclick = () => close();
      bindEvents(body);
    }
    const closeBtn = panel.querySelector<HTMLButtonElement>("#closeWorkUtility");
    if (closeBtn) closeBtn.textContent = tr("Close");
    return {
      panel,
      roomEl: panel.querySelector<HTMLElement>("#workRoom")!,
      titleEl: panel.querySelector<HTMLElement>("#workTitle")!,
      activityEl: panel.querySelector<HTMLElement>("#workActivity")!,
      errorEl: panel.querySelector<HTMLElement>("#workError")!,
      body: panel.querySelector<HTMLElement>("#workBody")!,
    };
  };

  const has = (name: string) => modules.includes(name);
  const members = () => ui.model?.rooms.find((r) => r.id === roomId)?.members ?? [];
  const options = () =>
    members()
      .filter((id) => session(id)?.writable && session(id)?.enabled)
      .map((id) => `<option value="${html(id)}">${html(memberName(id))} · @${html(session(id)?.alias)}</option>`)
      .join("");
  const back = () => button("close-utility", language() === "zh-CN" ? "← 返回交付" : "← Back to delivery");

  const run = async (job: () => Promise<void>) => {
    const h = ensureHost();
    if (!h || h.body.inert) return;
    h.errorEl.textContent = "";
    h.body.inert = true;
    h.activityEl.textContent = tr("Working…");
    try {
      await job();
    } catch (e) {
      const { message, missingRef } = formatWorkActionError(h.body, e);
      h.errorEl.textContent = message;
      if (!missingRef) h.errorEl.scrollIntoView({ block: "nearest" });
    } finally {
      h.body.inert = false;
      h.activityEl.textContent = "";
    }
  };

  const close = () => {
    activeMode = null;
    activeFocusMember = undefined;
    const panel = document.getElementById("deliveryInlineUtility");
    if (!panel) return;
    panel.hidden = true;
    currentWork = undefined;
    submitAssignment = undefined;
    const body = panel.querySelector<HTMLElement>("#workBody");
    const err = panel.querySelector<HTMLElement>("#workError");
    if (body) body.replaceChildren();
    if (err) err.textContent = "";
  };

  const isOpen = () => {
    const panel = document.getElementById("deliveryInlineUtility");
    return Boolean(panel && !panel.hidden);
  };

  async function access(focus?: string, saved = false) {
    const h = ensureHost();
    if (!h) return;
    const accessData = await api.roomAccess(roomId);
    lastAccess = accessData;
    h.titleEl.textContent = tr("Room access");
    renderRoomAccess(h.body, roomId, accessData, { has, members, options, back }, focus, saved);
  }

  function bindEvents(body: HTMLElement) {
    body.onclick = (event) => {
      const trigger = (event.target as Element).closest<HTMLButtonElement>("[data-work]");
      if (!trigger) return;
      const action = trigger.dataset.work!;
      const value = trigger.value;
      if (action === "close-utility" || action === "list") {
        close();
        return;
      }
      if (action === "open") {
        const targetWorkId = value || currentWork?.workId || "";
        const targetRoomId = roomId;
        close();
        if (targetRoomId && targetWorkId) opts.onOpenWork(targetRoomId, targetWorkId);
        return;
      }
      if (action === "discuss") {
        close();
        $("messageInput").focus();
        return;
      }
      if (action === "check-session") {
        close();
        opts.onOpenNativeSession?.(value);
        return;
      }
      void run(async () => {
        if ((action === "preview" || action === "changes") && currentWork) {
          // ux-check: Always route Result access / Confirm & share previews through the unified
          // Right-Pane `work_original` tab (`openWorkOriginalTab`) so it deduplicates tabs cleanly
          // and revalidates live access (instead of false-collapsing on `work_publish` policyEpoch bump).
          const w = currentWork;
          const ref = value;
          const { attempt, item } = locateOriginal(w, ref, trigger);
          const scrollEl = document.querySelector<HTMLElement>(".workspace-scroll");
          await openWorkOriginalTab({
            workId: w.workId,
            attemptId: attempt?.id,
            stepId: item.reviewSource && "stepId" in item.reviewSource ? item.reviewSource.stepId : undefined,
            reviewedInputDigest:
              item.reviewSource && "reviewedInputDigest" in item.reviewSource
                ? item.reviewSource.reviewedInputDigest
                : undefined,
            ref: item.ref,
            name: item.file?.name ?? item.name,
            mime: item.file?.mime,
            byteSize: item.file?.byteSize,
            contentHash: item.contentHash,
            manifest: item.patch?.files,
            returnAnchor: { focusEl: trigger, scrollEl, scrollTop: scrollEl?.scrollTop ?? 0 },
            onLoaded: () => {
              const pendingSel = `[data-unread-file="${CSS.escape(ref)}"]`;
              for (const rootEl of [body, document.getElementById("deliveryInlineWork")]) {
                if (!rootEl) continue;
                for (const label of rootEl.querySelectorAll<HTMLElement>(pendingSel)) {
                  delete label.dataset.unreadFile;
                  label.textContent = tr("Original returned in full");
                }
              }
              w.pendingOriginals = w.pendingOriginals?.filter((id) => id !== ref);
              document.getElementById("deliveryInlineWork")?.dispatchEvent(
                new CustomEvent("keelbay:original-read", {
                  bubbles: true,
                  detail: { ref, workId: w.workId, revision: w.revision },
                }),
              );
            },
          });
          return;
        }
        if (action === "download" && currentWork) {
          await inspectFile(currentWork, body, trigger);
          return;
        }
        if (action === "access") return access();
        if (action === "revoke") {
          const [source, recipient] = JSON.parse(value);
          await api.grant("context", { roomId, source, recipient, enabled: false });
          return access();
        }
        if (action === "revoke-historical") {
          if (
            !(await confirmAction({
              title: language() === "zh-CN" ? "撤回历史工作支持" : "Revoke historical work support",
              message: tr(
                "Revoke historical work support for this member? Previously delivered and signed works from earlier Auto presets will be marked blocked/invalidated.",
              ),
              danger: true,
              trigger,
            }))
          )
            return;
          try {
            await api.workAccess({
              roomId,
              sessionId: value,
              delegate: false,
              auto: false,
              accept: false,
              revokeHistorical: true,
              expectedRevision: String(trigger.form?.querySelector<HTMLInputElement>("[name=expectedRevision]")?.value ?? ""),
              idempotencyKey: key(),
            });
          } catch (e) {
            if (!(e instanceof Error) || e.message !== "refresh_room_access") throw e;
            await access(value);
            requestStatus();
            throw Error(tr("Access changed elsewhere. Check the current permissions before applying changes."));
          }
          requestStatus();
          return access(value, true);
        }
        if (!currentWork || !sharing) return;
        const h = ensureHost()!;
        if (action === "confirm-and-share") {
          h.titleEl.textContent = tr("Confirm and share");
          await sharing.showConfirmAndShare(currentWork, roomId);
          return;
        }
        if (["results", "confirm-result", "withdraw-result"].includes(action)) {
          let note = "";
          if (action === "confirm-result") {
            const published = await sharing.publish(currentWork);
            if (!published) {
              requestStatus();
              return;
            }
            note = tr("Result shared. Only the selected members can use this version.");
          }
          if (action === "withdraw-result") {
            if (
              !(await confirmAction({
                title: language() === "zh-CN" ? "停止共享成果" : "Stop sharing result",
                message: tr("Stop future use of this result? Dependent work may be put on hold. Existing copies cannot be recalled."),
                danger: true,
                trigger,
              }))
            )
              return;
            const { affected } = await api.tool<{ affected: { workId: string }[] }>("work_withdraw", { releaseId: value });
            const count = new Set(affected.map((v) => v.workId)).size;
            note =
              language() === "zh-CN"
                ? `已停止共享。有 ${count} 项工作依赖此版本。`
                : "Sharing stopped. " +
                  (count === 1 ? "1 work item depends on this version." : count + " work items depend on this version.");
          }
          h.titleEl.textContent = tr("Result access");
          await sharing.show(currentWork, roomId, note);
          requestStatus();
        }
      });
    };

    body.onsubmit = (event) => {
      event.preventDefault();
      const form = event.target as HTMLFormElement;
      const submitter = event.submitter as HTMLButtonElement | null;
      const data = new FormData(form);
      if (form.id === "roomAutoPreset" && lastAccess?.auto.mode === "custom" && !data.has("confirmCustom")) {
        const confirmCb = form.querySelector<HTMLInputElement>('input[name="confirmCustom"]');
        if (confirmCb) {
          confirmCb.setCustomValidity(tr("Confirm before applying over custom permissions."));
          confirmCb.reportValidity();
          return;
        }
      }
      void run(async () => {
        if (form.id === "newAssignment" && submitAssignment) {
          const created = await (await submitAssignment)(form, data);
          if (created) {
            close();
            requestStatus();
            opts.onOpenWork(roomId, created.workId);
          }
          return;
        }
        if (form.id === "confirmAndShareForm" && currentWork && sharing) {
          await sharing.confirmAndShareStep1(currentWork, form, data, (fresh) => {
            currentWork = fresh;
            requestStatus();
          });
          return;
        }
        if (form.id === "roomAutoPreset") {
          const enabled = submitter?.value !== "disable";
          const delegateSessionId = enabled ? String(data.get("delegate") ?? "") : undefined;
          const cand = delegateSessionId
            ? lastAccess?.auto.candidates.find((c) => c.sessionId === delegateSessionId)
            : undefined;
          const payload: RoomAutoPresetRequest = {
            mode: "auto_preset",
            roomId,
            enabled,
            ...(enabled && delegateSessionId
              ? {
                  delegateSessionId,
                  ...(cand ? { delegateEpoch: cand.epoch, delegateMembershipEpoch: cand.membershipEpoch } : {}),
                }
              : {}),
            ...(data.has("confirmCustom") ? { confirmCustom: true } : {}),
            expectedRevision: String(data.get("expectedRevision") ?? ""),
            idempotencyKey: key(),
          };
          try {
            await api.workAccess(payload);
          } catch (e) {
            if (!(e instanceof Error) || (e.message !== "refresh_room_access" && e.message !== "custom_access_present")) {
              throw e;
            }
            await access("auto");
            requestStatus();
            throw Error(
              e.message === "custom_access_present"
                ? tr("This room has custom permissions. Review and confirm before applying the Auto preset.")
                : tr("Access changed elsewhere. Check the current permissions before applying changes."),
            );
          }
          requestStatus();
          return access("auto", true);
        }
        if (form.id === "shareResult" && currentWork && sharing) return sharing.preview(currentWork, form, data);
        if (form.id === "workShare") {
          if (data.get("source") === data.get("recipient")) throw Error(tr("Choose two different sessions."));
          if (
            !(await confirmAction({
              title: language() === "zh-CN" ? "共享同步历史" : "Share synced history",
              message: tr("Share recent synced history and future synced entries with this recipient? Private backfills are excluded."),
              trigger: submitter,
            }))
          )
            return;
          await api.grant("context", {
            roomId,
            source: data.get("source"),
            recipient: data.get("recipient"),
            enabled: true,
          });
          return access();
        }
        const sessionId = String(data.get("session"));
        const expectedRevision = String(data.get("expectedRevision") ?? "");
        const native = form.querySelector<HTMLInputElement>("[name=codex]");
        try {
          await api.workAccess({
            roomId,
            sessionId,
            delegate: data.has("delegate"),
            auto: data.has("auto"),
            accept: data.has("accept"),
            expectedRevision,
            idempotencyKey: key(),
            ...(native ? { codex: { enabled: native.checked, revision: native.value } } : {}),
          });
        } catch (e) {
          if (!(e instanceof Error) || e.message !== "refresh_room_access") throw e;
          await access(sessionId);
          requestStatus();
          throw Error(tr("Access changed elsewhere. Check the current permissions before applying changes."));
        }
        requestStatus();
        return access(sessionId, true);
      });
    };
  }

  const prepareOpen = (id: string) => {
    roomId = id;
    modules = ui.snapshot?.modules ?? [];
    const h = ensureHost();
    if (!h) return null;
    h.roomEl.textContent = ui.model?.rooms.find((r) => r.id === id)?.label ?? tr("Room");
    h.panel.hidden = false;
    h.panel.scrollIntoView({ block: "nearest" });
    return h;
  };

  const openCreate = (id: string) => {
    const h = prepareOpen(id);
    if (!h) return;
    activeMode = "create";
    activeFocusMember = undefined;
    currentWork = undefined;
    void run(async () => {
      h.titleEl.textContent = language() === "zh-CN" ? "新建工作" : "New work";
      submitAssignment = newAssignment(h.body, roomId, options(), back(), has("context"), has("learning"));
      await submitAssignment;
    });
  };
  const openAccess = (id: string, focusMember?: string) => {
    const h = prepareOpen(id);
    if (!h) return;
    activeMode = "access";
    activeFocusMember = focusMember;
    currentWork = undefined;
    void run(() => access(focusMember));
  };
  const openResults = (id: string, w: Work, mode: "results" | "confirm-and-share") => {
    const h = prepareOpen(id);
    if (!h || !sharing) return;
    activeMode = mode;
    activeFocusMember = undefined;
    currentWork = w;
    void run(async () => {
      if (mode === "confirm-and-share") {
        h.titleEl.textContent = tr("Confirm and share");
        await sharing!.showConfirmAndShare(w, roomId);
      } else {
        h.titleEl.textContent = tr("Result access");
        await sharing!.show(w, roomId, "");
      }
    });
  };

  onLanguageChange(() => {
    const closeBtn = document.getElementById("closeWorkUtility");
    if (closeBtn) closeBtn.textContent = tr("Close");
    if (!isOpen() || !roomId || !activeMode) return;
    if (activeMode === "create") openCreate(roomId);
    else if (activeMode === "access") openAccess(roomId, activeFocusMember);
    else if (currentWork && (activeMode === "results" || activeMode === "confirm-and-share")) {
      openResults(roomId, currentWork, activeMode);
    }
  });

  return {
    openCreate,
    openAccess,
    openResults,
    close,
    isOpen,
  };
}
