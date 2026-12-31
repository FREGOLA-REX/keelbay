import { audience, audienceDetails, sendAudienceReady } from "./audience.js";
import { language, tr } from "./locale.js";
import { beginSend, editDraft } from "./drafts.js";
import { api } from "./api.js";
import { $, ui, session, room, model, defaultRoomView, roomHasActiveWork } from "./state.js";
import { syncUrlFromState } from "./router.js";
import { dismissToast, toast, queueFor } from "./format.js";
import { localizeErrorMessage } from "./error-messages.js";
import { act, currentAuthRevokeEpoch, offlineActionNotice, refresh } from "./data.js";
import { render } from "./render.js";
import { renderOffice } from "./office.js";
import { draftRoute, recipientName, renderComposer } from "./chat.js";
import { showSnapshot, showNameDialog } from "./dialogs.js";
import { closeQueryPreviewPane, ensureRightPaneShell, isQueryPreviewOpen } from "./workbench-reader.js";

export function renameRoom(id = ui.roomId) {
  const current = room(id);
  showNameDialog(tr("Rename room"), tr("Room name"), current.name, tr("Only the name changes. Members, history and rules stay as they are."), (name) =>
    act(() => api.renameRoom(id, name), tr("Room renamed")), null,
  );
}

let leaveContextHandler: (() => void) | undefined;

export function setLeaveContextHandler(fn: () => void) {
  leaveContextHandler = fn;
}

export function leaveContextIfOpen() {
  leaveContextHandler?.();
}

export function selectRoom(
  id: string,
  opts: { view?: "delivery" | "room" | "chat" | "flow"; pushUrl?: boolean } = {},
) {
  leaveContextHandler?.();
  closeQueryPreviewPane({ keepDrawer: true });
  dismissToast();
  const prevRoom = ui.selection.kind === "room" ? ui.roomId : "";
  ui.roomId = id;
  ui.selection = { kind: "room", id };
  ui.inspector = null;
  ui.traceFilter = "all";
  if (opts.view) {
    ui.view = opts.view;
  } else if (!prevRoom) {
    ui.view = defaultRoomView(id);
  } else if (prevRoom !== id && ui.view === "room" && roomHasActiveWork(id)) {
    ui.view = "delivery";
  }
  render();
  if (opts.pushUrl !== false) syncUrlFromState("push");
}

export function selectSession(id: string, opts: { pushUrl?: boolean } = {}) {
  leaveContextHandler?.();
  closeQueryPreviewPane({ keepDrawer: true });
  dismissToast();
  ui.selection = { kind: "session", id };
  ui.inspector = { kind: "session", id };
  ui.view = "chat";
  render();
  if (opts.pushUrl !== false) syncUrlFromState("push");
}

async function readBase64(file: File) {
  const buffer = new Uint8Array(await file.arrayBuffer());
  let binary = "";
  for (let i = 0; i < buffer.length; i += 0x8000) binary += String.fromCharCode(...buffer.subarray(i, i + 0x8000));
  return btoa(binary);
}

async function uploadAttachment(conversationId: string, file: File | null, uploadKey?: string) {
  if (!file) return [];
  const contentBase64 = await readBase64(file);
  try {
    const artifact = await api.uploadArtifact({
      name: file.name,
      mime: file.type,
      contentBase64,
      uploadKey,
      conversationId,
    });
    return [artifact.id];
  } catch (error) {
    if (error instanceof TypeError || error instanceof SyntaxError)
      throw Error(tr("Attachment upload unconfirmed. Retry the same draft to reuse the upload."));
    if (error instanceof Error && error.message === "artifact_registration_failed")
      throw Error(tr("Could not save the attachment. Your message was not sent. Try again."));
    throw error;
  }
}

/** Re-send a prior user message body (used after writer-busy dismissals). Fresh delivery, same words. */
export async function resendMessage(messageId: string) {
  if (!ui.connected) return toast(offlineActionNotice());
  const message = model().messages.find((m) => m.id === messageId);
  if (!message || message.assignment || message.sender !== "user") return toast(tr("Nothing to retry"));
  const input = $("messageInput") as HTMLTextAreaElement;
  const draft = editDraft();
  if (draft.sending || draft.text || draft.attachment) return toast(tr("Finish the current draft before retrying."));
  input.value = message.text;
  input.focus();
  await sendFromComposer();
}

export async function sendFromComposer() {
  if (!ui.connected) {
    toast(offlineActionNotice());
    return;
  }
  const draft = draftRoute();
  if (($("sendButton") as HTMLButtonElement).disabled) return;
  if (!draft.input.text) return toast(tr("Write a message or pick an attachment"));
  if (!sendAudienceReady()) return;
  const readers = draft.direct ? undefined : audience(draft.roomId);
  const destination = !draft.direct && room().label !== room().name ? audienceDetails() : "";
  const sendButton = $("sendButton");
  sendButton.classList.remove("launch");
  void sendButton.offsetWidth;
  sendButton.classList.add("launch");
  const pending = beginSend();
  if (!pending) return;
  const expectedRecipients = draft.recipients.map(({ member }) => ({
    recipientSessionId: member.id,
    bindingEpoch: member.bindingEpoch,
    membershipEpoch: draft.direct ? 1 : ui.snapshot!.memberships.find(m =>
      m.conversationId === draft.roomId && !m.leftAt && m.participantId === member.participantId)?.membershipEpoch ?? 1,
  }));
  if (pending.retry && $("toast").classList.contains("error")) dismissToast();
  const { action } = pending;
  renderComposer();
  await act(async () => {
    let accepted = false;
    try {
      const conversationId = draft.direct ? (await api.directConversation(draft.recipients[0]!.member.id)).id : draft.roomId;
      action.artifacts ??= await uploadAttachment(conversationId, action.attachment, action.uploadKey);
      const result = await api.send(conversationId, {
        ...draft.input, expectedRecipients, expectedAudience: readers?.revision, artifactIds: action.artifacts, idempotencyKey: action.key,
      });
      accepted = true;
      const selected = ui.selection.kind === "session" ? "dm_" + ui.selection.id : ui.roomId;
      if (ui.selection.kind === "workspace" || selected !== result.message.conversationId) return;
      if (ui.view === "chat") {
        const messages = $("messages");
        messages.scrollTop = messages.scrollHeight;
        if (destination) toast(destination);
        // Inline receipts follow verification and reads. A send-time status would go stale.
        return;
      }
      toast(result.deliveries.length ? tr("Message posted · Track delivery in Chat") : tr("Logged in the room · nobody was notified"));
    } catch (error) {
      if (error instanceof Error && error.message === "room_audience_changed") {
        await refresh();
        throw Error(language() === "zh-CN" ? "可见范围已变化，未发送。请核对读者。" : "Readers changed. Message not sent. Review the audience.");
      }
      throw error;
    } finally {
      pending.finish(accepted);
      if (ui.selection.kind !== "workspace") renderComposer();
    }
  });
}

export async function previewQuery() {
  const draft = draftRoute();
  const file = editDraft().attachment;
  const zh = language() === "zh-CN";
  const description = [
    draft.direct ? "" : audienceDetails(),
    draft.note,
    file
      ? zh
        ? `附件 · ${file.name}。发送时会添加附件引用。`
        : `Attachment · ${file.name}. Its reference is added on send.`
      : "",
  ]
    .filter(Boolean)
    .join(" · ");

  const notifiedText = !draft.recipients.length
    ? zh
      ? "不唤醒任何成员（仅记录在房间中）"
      : "Nobody — logged in room history only"
    : draft.recipients
        .map((r) => `@${r.member.alias} (${r.member.name})${r.gate.reason ? ` · ${recipientName(r)}` : ""}`)
        .join(zh ? "、" : ", ");
  const materialsText = file
    ? zh
      ? `房间约定、当前上下文与附件「${file.name}」`
      : `Room rules, conversation context & attachment “${file.name}”`
    : zh
      ? "房间约定与当前对话上下文（无附件）"
      : "Room rules & conversation context (no attachments)";

  if (!draft.recipients.length) {
    showSnapshot(undefined, tr("No notification"), description, false, draft.input.text, {
      eyebrow: zh ? "发送前预览" : "Send preview",
      notifiedText,
      materialsText,
      footerText: zh ? "仅预览，尚未发送。" : "Preview only — nothing has been sent yet.",
      expandRaw: false,
    });
    $("queryPreview").textContent = draft.input.text;
    return;
  }
  await act(async () => {
    ensureRightPaneShell();
    const id = draft.direct ? (await api.directConversation(draft.recipients[0]!.member.id)).id : draft.roomId;
    const picker = $("queryRecipient") as HTMLSelectElement;
    const read = (recipientSessionId: string) => api.preview(id, { text: draft.input.text, recipientSessionId });
    const first = draft.recipients[0]!;
    const display = (result: Awaited<ReturnType<typeof read>>) => {
      const row = draft.recipients.find((r) => r.member.id === result.recipientSessionId)!;
      const scopeDesc =
        (description || (draft.direct ? (zh ? `仅你与 @${row.member.alias} 可见` : `Only you and @${row.member.alias}`) : "")) +
        (row.gate.reason ? " · " + recipientName(row) : "");
      showSnapshot(
        result.snapshot,
        `${zh ? "发给" : "Draft for"} @${row.member.alias}`,
        scopeDesc,
        draft.recipients.length > 1,
        draft.input.text,
        {
          eyebrow: zh ? "发送前预览" : "Send preview",
          notifiedText,
          materialsText,
          footerText: zh
            ? `当前预览 @${row.member.alias} · 尚未发送。`
            : `Previewing for @${row.member.alias} · Nothing has been sent yet.`,
          expandRaw: false,
        },
      );
    };
    const initial = await read(first.member.id);
    picker.replaceChildren(...draft.recipients.map((row) => new Option(recipientName(row), row.member.id)));
    display(initial);
    picker.onchange = async () => {
      const selected = picker.value;
      const active = picker.onchange;
      picker.disabled = true;
      $("queryDraft").hidden = $("copyQuery").hidden = true;
      $("queryTitle").textContent = tr("Loading preview…");
      $("queryPreview").textContent = "";
      $("queryMeta").replaceChildren();
      $("queryDescription").textContent = "";
      try {
        const result = await read(selected);
        if (isQueryPreviewOpen() && active === picker.onchange) display(result);
      } catch {
        if (isQueryPreviewOpen() && active === picker.onchange) $("queryTitle").textContent = tr("Preview unavailable");
      } finally {
        if (active === picker.onchange) picker.disabled = false;
      }
    };
  });
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export async function demoCollaboration() {
  const demoEpoch = currentAuthRevokeEpoch();
  const stillAuthorized = () => demoEpoch === currentAuthRevokeEpoch() && ui.connected;
  // Studio cast is opt-in: load demo identities for the animation, then run real bus deliveries.
  const ready = await act(async () => {
    const ensured = await api.ensureStudioDemo();
    if (!stillAuthorized()) return;
    leaveContextHandler?.();
    ui.roomId = ensured.roomId;
    ui.selection = { kind: "room", id: ensured.roomId };
    ui.view = "room";
  });
  if (!ready || !stillAuthorized()) return;
  syncUrlFromState("push");
  const current = room();
  if (!current) return toast(tr("Studio demo room could not be loaded"));
  if (current.paused) return toast(tr("The room is paused; resume room delivery first"));
  if (current.mode === "coordinator" && !current.coordinator) return toast(tr("Coordinator mode needs a lead"));
  const lead = session(current.coordinator ?? current.members[0] ?? "");
  const worker = current.members.map((id) => session(id)!).find((s) => s.id !== lead?.id && s.enabled && s.writable);
  if (!lead?.enabled || !worker) return toast(tr("Turn on receiving for the lead and at least one writable member"));
  ui.demoRunning = true;
  renderOffice();
  toast(tr("Demo started: every step is a real delivery through the studio cast"));
  const stamp = Date.now().toString(36);
  try {
    const expectedAudience = audience(current.id)?.revision;
    const start = await api.send(current.id, {
      expectedAudience,
      text: "Please review the adapter contract and come back with changes we can ship.",
      idempotencyKey: `demo_${stamp}_1`,
    });
    await wait(1800);
    if (!stillAuthorized()) return;
    if (queueFor(worker.id).length || worker.execution === "running") await api.markReady(worker.id);
    if (!stillAuthorized()) return;
    await api.send(current.id, {
      expectedAudience,
      senderId: lead.participantId,
      source: "agent",
      text: `@${worker.alias} please check native session binding, input submission and retry boundaries, and attach your notes.`,
      mentionParticipantIds: [worker.participantId],
      traceId: start.message.traceId,
      causalParentIds: [start.message.id],
      idempotencyKey: `demo_${stamp}_2`,
    });
    await wait(2600);
    if (!stillAuthorized()) return;
    const review = new File(
      ["# Delivery review\n\n- When a submission's outcome is unclear, record it as uncertain and confirm by reading the native record back.\n- Check the binding epoch before any retry.\n"],
      "delivery-review.md",
      { type: "text/markdown" },
    );
    const artifact = await api.uploadArtifact({
      name: review.name,
      mime: review.type,
      contentBase64: await readBase64(review),
      conversationId: current.id,
      createdBy: worker.participantId,
    });
    if (!stillAuthorized()) return;
    await api.send(current.id, {
      expectedAudience,
      senderId: worker.participantId,
      source: "agent",
      text: "Done. Unclear submissions should be recorded as uncertain and confirmed from the native record. Notes attached.",
      artifactIds: [artifact.id],
      traceId: start.message.traceId,
      causalParentIds: [start.message.id],
      idempotencyKey: `demo_${stamp}_3`,
    });
    if (stillAuthorized()) toast(tr("Demo finished. Open Flow to see the whole thread"));
  } catch (error) {
    if (stillAuthorized()) toast(localizeErrorMessage(error), "error");
  } finally {
    ui.demoRunning = false;
    if (stillAuthorized()) await refresh();
  }
}
