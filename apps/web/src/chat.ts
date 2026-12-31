import { syncSelectOptions } from "./dom-utils.js";
import { audience as readersOf, visibleTo, reviewAudience } from "./audience.js";
import { nativeRows } from "./native-rows.js";
import { updateRows, type ChatRow } from "./timeline-rows.js";
import { renderTurnProgress } from "./turn-progress.js";
import { nativeTurnButton } from "./native-turn.js";
import { language, tr } from "./locale.js";
import { bindDraft, editDraft } from "./drafts.js";
import {nativeStatus, sourceWarning} from "./native-status.js";
import { answerMarkup, decisionLabel, replyDecision } from "./acceptance.js";
import type { Artifact } from "@keelbay/core";
import { resolveWakeTargets, roomMentions, shouldHoldForConditions } from "@keelbay/core";
import { $, directConversationId, reasonShort, stateLabels, type VMessage, ui, model, session, room } from "./state.js";
import { hasOlder, offlineActionNotice } from "./data.js";
import { api } from "./api.js";
import { kindBadge } from "./viewer/kind.js";
import {
  escapeHtml,
  senderName,
  senderNameHtml,
  sessionLabel,
  statusFor,
  timeLabel,
  initial,
  modeLabel,
  richText,
  enhanceProse,
  formatBytes,
  setHtml,
  deliveryChipLabel,
  isWriterBusyDelivery,
} from "./format.js";

const blockedAction = () => ({
  plan: tr("The native app blocked a plan request."),
  acceptance: tr("The native app blocked acceptance."),
  submission: tr("The native app blocked result submission."),
  tool: tr("A tool request needed native approval."),
});
function approvalNotice(message: VMessage) {
  if (!message.approvalBlocked) return "";
  const access = !message.direct && session(message.sender)?.adapterId === "codex-native" && ui.snapshot?.modules?.includes("work")
    ? `<button class="button secondary" data-review-access="${escapeHtml(message.sender)}" data-origin="${escapeHtml(message.conversationId)}">${tr("Review room access")}</button>`
    : "";
  return `<div class="approval-notice" role="note"><strong>${escapeHtml(blockedAction()[message.approvalBlocked])}</strong> ${tr("Check Work for verified progress. This reply does not confirm completion.")}${access}</div>`;
}

/** Build the same request for the composer, detailed preview and send.
 * Targeting a participant in a room never turns the post into a DM. */
export function draftRoute() {
  const direct = ui.selection.kind === "session";
  const selected = direct ? ui.selection.id : ($("sendTarget") as HTMLSelectElement).value || "room";
  const explicit = selected === "room" ? undefined : session(selected);
  const current = room();
  const { text: raw, attachment } = editDraft();
  const text = raw.trim();
  const body = text || (attachment ? "Sharing an attachment" : "");
  const mentions = explicit || direct ? [] : mentionsIn(body);
  const members = direct ? (explicit ? [explicit] : []) : current.members.map(id=>session(id)!).filter(Boolean);
  const byId = new Map(members.map(m=>[m.participantId,m]));
  const recipients = resolveWakeTargets({
    mode: direct ? "manual" : current.mode,
    targetParticipantId: explicit?.participantId,
    coordinatorParticipantId: !direct && current.coordinator ? session(current.coordinator)?.participantId : undefined,
    memberParticipantIds: [...byId.keys()],
    senderParticipantId: "user",
    senderIsUser: true,
    mentionParticipantIds: mentions,
  }).flatMap(id=>{
    const member = byId.get(id);
    if(!member) return [];
    const gate=shouldHoldForConditions({
      execution:ui.snapshot?.runtimes[member.id]?.execution ?? "unknown",
      writable:member.writable,communicationEnabled:member.enabled,
      roomPaused:!direct && current.paused,
      leftRoom:false,roundBudgetExceeded:false,rateLimited:false,
    });
    const limit = member.nativeResume?.enabled
      ? tr(attachment ? "Cannot open this attachment" : "Text replies only")
      : undefined;
    return [{ member, gate, limit }];
  });
  const note = direct ? tr("Direct message") : !recipients.length ?
    (current.mode==="manual"?tr("Manual mode · Room history"): current.mode==="coordinator"?tr("No coordinator · Room history"):"")
    : explicit ? tr("Room history · Not private") : mentions.length ? tr("Room history") : tr("Coordinator · Room history");
  return {
    direct,roomId:ui.roomId,recipients,note,
    hasContent: Boolean(body),
    targetedInRoom: !direct && Boolean(explicit),
    input:{text:body,...(explicit?{target:{kind:"participant" as const,id:explicit.participantId}}:{mentionParticipantIds:mentions})}
  };
}
type DraftRecipient = ReturnType<typeof draftRoute>["recipients"][number];
function recipientStatus({ gate, limit }: DraftRecipient) {
  const status = gate.reason ? reasonShort[gate.reason] ?? gate.reason : undefined;
  return [status, limit].filter(Boolean).join(" · ");
}
export function recipientName(row: DraftRecipient) {
  return ["@" + row.member.alias, recipientStatus(row)].filter(Boolean).join(" · ");
}

function visibleMessages() {
  const all = model().messages.filter((item) => !ui.hidden.has(item.id));
  if (ui.selection.kind === "session") {
    const id = ui.selection.id;
    return all.filter((item) => item.sender === id || item.recipients.includes(id));
  }
  return all.filter((item) => item.conversationId === ui.roomId);
}

export function deliveriesFor(messageId: string) {
  return model().deliveries.filter((d) => d.messageId === messageId);
}

/** One chip per recipient: who got it and how far the proof goes (queued → submitted → read). */
function receiptChips(message: VMessage) {
  const deliveries = deliveriesFor(message.id);
  if (!deliveries.length) {
    // Agent replies and other non-wake posts have no Delivery — don't pretend they were room broadcasts.
    if (message.sender !== "user")
      return `<button class="receipt-row" data-message="${message.id}"><span class="rcpt quiet">${language() === "zh-CN" ? "本对话中的回复 · 详情" : "Chat reply · Details"}</span></button>`;
    if (message.direct)
      return `<button class="receipt-row" data-message="${message.id}"><span class="rcpt quiet">${tr("No delivery recorded")}</span></button>`;
    return `<button class="receipt-row" data-message="${message.id}"><span class="rcpt quiet">${tr("Logged in the room, nobody woken")}</span></button>`;
  }
  return `<div class="delivery-list">${deliveries
    .map((d) => {
      const writer = isWriterBusyDelivery(d);
      const tone = d.ack
        ? "read"
        : d.state === "submitted"
          ? "submitted"
          : writer
            ? "waiting"
            : d.state === "failed"
              ? "failed"
              : "waiting";
      const resend =
        !message.assignment && message.sender === "user" && (d.state === "failed" || (d.state === "cancelled" && writer))
          ? `<button type="button" class="rcpt-resend" data-resend-message="${message.id}">${tr("Retry")}</button>`
          : "";
      const turn = message.direct ? "" : nativeTurnButton(d, true);
      return `<div class="delivery-actions"><button type="button" class="receipt-row" data-message="${escapeHtml(message.id)}"><span class="rcpt ${tone}"><i></i>${senderNameHtml(d.recipient)}<em>${escapeHtml(deliveryChipLabel(d))}</em></span></button>${resend}${turn}</div>`;
    })
    .join("")}</div>`;
}

/** True when every delivery for this message is a dismissed/failed writer-busy attempt. */
function isStaleWriterMessage(message: VMessage) {
  const deliveries = deliveriesFor(message.id);
  if (message.assignment || !deliveries.length || message.sender !== "user") return false;
  return deliveries.every((d) => isWriterBusyDelivery(d) && (d.state === "failed" || d.state === "cancelled"));
}

function emptyChat(direct: boolean) {
  if (direct && ui.selection.kind === "session") {
    const s = session(ui.selection.id);
    if (s && !s.writable) {
      const options = s.nativeResume
        ? `<span>${language() === "zh-CN" ? `请在会话详情中允许 ${escapeHtml(s.provider)} 继续对话。` : `Open session details to allow new turns in ${escapeHtml(s.provider)}.`}</span><div class="chat-empty-actions"><button class="button secondary" data-inspect-session="${escapeHtml(s.id)}">${tr("Session details")}</button></div>`
        : `<span>${tr("You can review this conversation here. Continue in the original app.")}</span>`;
      return `<div class="empty-state chat-empty"><b>${tr("Read-only conversation")}</b>${options}</div>`;
    }
  }
  if (direct) return `<div class="empty-state chat-empty"><b>${tr("Start a direct chat")}</b><span>${language() === "zh-CN" ? `向 ${escapeHtml(session(ui.selection.id)?.name ?? "")} 发送私信，会话会保留自己的记忆与工作进度。` : `Message ${escapeHtml(session(ui.selection.id)?.name ?? "")} directly, with past context and work intact.`}</span></div>`;
  const current = room();
  if (!current.members.length)
    return `<div class="empty-state chat-empty"><b>${tr("No one here yet")}</b><span>${tr("Add a few sessions to this room, then talk to all of them from here.")}</span><div class="chat-empty-actions"><button class="button primary" data-open-members>${tr("Add members")}</button></div></div>`;
  const lead = current.mode === "coordinator" && current.coordinator ? session(current.coordinator) : undefined;
  const other = current.members.map((id) => session(id)!).find((s) => s.id !== lead?.id);
  const suggestions = [
    lead ? tr("Please drive this: break the task down and hand each part to the right person.") : "",
    other ? `@${other.alias} ${tr("what are you working on right now?")}` : "",
    current.members.length > 1
      ? `${lead ? tr("Everyone") : current.members.slice(0, 3).map((id) => `@${session(id)!.alias}`).join(" ")}${tr(", share where you are and what is blocking you.")}`
      : "",
  ].filter(Boolean);
  const demo =
    current.members.length > 1
      ? `<button class="text-button" data-run-demo>${tr("Watch a short demo first")}</button>`
      : "";
  return `<div class="empty-state chat-empty"><b>${tr("No messages yet")}</b><span>${escapeHtml(modeLabel(current.mode))}${tr(". Try an opener below.")}</span><div class="suggestions">${suggestions
    .map((s) => `<button data-suggest="${escapeHtml(s)}">${escapeHtml(s)}</button>`)
    .join("")}</div>${demo ? `<div class="chat-empty-actions">${demo}</div>` : ""}</div>`;
}

export function artifactMarkup(item: Artifact, versions = 1) {
  const { kind, label } = kindBadge(item);
  const icon =
    kind === "image" || kind === "svg"
      ? `<span class="artifact-icon thumb"><img src="${api.artifactUrl(item.id)}" alt="" loading="lazy" draggable="false" /></span>`
      : `<span class="artifact-icon kind-badge kind-${kind}">${label}</span>`;
  return `<button class="artifact-card" data-artifact="${item.id}">${icon}<span><b>${escapeHtml(item.originalName)}</b><small>${versions > 1 ? language() === "zh-CN" ? `${versions} 个版本 · 最新 v${item.version}` : `${versions} versions · latest v${item.version}` : `v${item.version}`} · ${formatBytes(item.byteSize)} · ${escapeHtml(item.createdBy === "user" ? tr("You") : senderName(model().sessionByParticipant.get(item.createdBy) ?? item.createdBy))}</small></span></button>`;
}

/** The conversation whose older history the chat can page. */
function pagedConversationId() {
  return ui.selection.kind === "session" ? directConversationId(ui.selection.id) : ui.roomId;
}

function replyQuote(item: VMessage, parent?: VMessage) {
  const sameRoom = parent?.conversationId === item.conversationId ? parent : undefined;
  const assignment = sameRoom?.assignment;
  const workId = item.acceptanceRef?.workId ?? (assignment?.receipt ? assignment.workId : undefined);
  const author = sameRoom ? escapeHtml(senderName(sameRoom.sender)) : "";
  // A link allows inspection. It never grants permission or proves that
  // the reply itself is correct.
  if (workId && ui.snapshot?.modules?.includes("work")) {
    return `<button type="button" class="reply-quote" data-origin="${escapeHtml(item.conversationId)}" data-show-work="${escapeHtml(workId)}"><b>${tr("View work and sources ↗")}</b> ${author}</button>`;
  }
  if (!sameRoom) return "";
  // The causal link identifies a message, not the revision the author saw.
  // Never put a replacement amount or a folded decision back in an excerpt.
  const label = decisionLabel(replyDecision(sameRoom.acceptanceRef)) ??
    (sameRoom.revision > 1 ? tr("Edited · View current message ↗") : undefined);
  const excerpt = label
    ? `<b>${escapeHtml(label)}</b> ${author}`
    : `<b>${author}</b> ${escapeHtml(sameRoom.text.slice(0, 60))}${sameRoom.text.length > 60 ? "…" : ""}`;
  return `<button type="button" class="reply-quote" data-message="${escapeHtml(sameRoom.id)}">${excerpt}</button>`;
}

function assignmentKindLabel(item: VMessage, zh: boolean): string {
  const combined = `${item.text} ${item.assignment?.title ?? ""}`.toLowerCase();
  if (/(review|audit|verify|盲审|复核|审阅|核验)/i.test(combined)) {
    return zh ? "审阅任务" : "Review task";
  }
  if (/(migrat|handoff|接续|迁移|交接)/i.test(combined)) {
    return zh ? "交接任务" : "Handoff task";
  }
  if (/(return|submit|deliver|提交|交付|返工|修订)/i.test(combined)) {
    return item.text;
  }
  return zh ? "实现任务" : "Implementation task";
}

function messageBody(item: VMessage, earlier: boolean) {
  const assigned = item.assignment;
  const zh = language() === "zh-CN";
  const taskLabel = assigned ? assignmentKindLabel(item, zh) : "";
  const content = earlier && assigned
    ? `<details class="work-event"><summary>${escapeHtml(taskLabel)} · ${escapeHtml(item.recipients.map(senderName).join(", "))}</summary>
      <span>${escapeHtml(assigned.title ?? "")}</span>
      ${ui.snapshot?.modules?.includes("work") ? `<button type="button" class="text-button" data-origin="${escapeHtml(item.conversationId)}" data-show-work="${escapeHtml(assigned.workId)}">${tr("Open work ↗")}</button>` : ""}
      <details class="tech-details"><summary>${tr("Technical details")}</summary><pre class="original-copy">${escapeHtml(assigned.original)}</pre></details></details>`
    : assigned
    ? `<div class="assigned-work"><strong>${escapeHtml(taskLabel)}</strong>${assigned.title ? `<span class="assignment-title">${escapeHtml(assigned.title)}</span>` : ""}<span>${escapeHtml(item.recipients.map(senderName).join(", "))}</span>${ui.snapshot?.modules?.includes("work") ? `<button class="button secondary" data-origin="${escapeHtml(item.conversationId)}" data-show-work="${escapeHtml(assigned.workId)}">${tr("Open work ↗")}</button>` : ""}<details class="tech-details"><summary>${tr("Technical details")}</summary><pre class="original-copy">${escapeHtml(assigned.original)}</pre></details></div>`
    : richText(item.text);
  const body = `<div class="message-body">${sourceWarning(item.sourceClipped)}${content}${item.revision > 1 ? ` <small>${tr("(edited)")}</small>` : ""}</div>`;
  return answerMarkup(item.acceptanceRef, body);
}

function olderMarkup() {
  const id = pagedConversationId();
  if (!id || !hasOlder(id)) return "";
  return `<button class="load-older" data-load-older="${id}" ${ui.loadingOlder ? "disabled" : ""}>${ui.loadingOlder ? tr("Loading…") : tr("Load earlier messages")}</button>`;
}

export function renderChat() {
  const target = ui.selection.kind === "session" ? session(ui.selection.id) : undefined;
  const nativeView = Boolean(target) && ui.chatSource === "native";
  $("chatSource").hidden = !target;
  for (const button of document.querySelectorAll<HTMLButtonElement>("[data-chat-source]"))
    button.setAttribute("aria-selected", String(button.dataset.chatSource === (nativeView ? "native" : "keelbay")));
  const nativeTab = $("nativeChatTab");
  if (nativeTab && target) nativeTab.textContent = language() === "zh-CN" ? `${target.provider} 原生记录` : `In ${target.provider}`;
  $("chatContext").textContent = target
    ? nativeView
      ? tr("Native record")
      : language() === "zh-CN" ? `你与 ${target.name} 的对话，含相关房间消息` : `You and ${target.name}, including related room messages`
    : visibleTo(readersOf(room().id));
  $("chatContext").title = target ? "" : visibleTo(readersOf(room().id), true);
  const status=$("recordStatus");
  status.hidden=!nativeView || !target?.adapterId;
  if (nativeView && target?.adapterId) {
    const info=nativeStatus(target.checkpoint,ui.native.get(target.id)?.hasEarlier);
    status.classList.toggle("gap",info.warning);
    setHtml(status,`<strong>${escapeHtml(info.label)}</strong><span>${escapeHtml(info.detail)}</span>`);
  }
  const box = $("messages");
  const view = `${ui.selection.kind}:${ui.selection.id}:${nativeView}`;
  const switched = box.dataset.view !== view;
  box.dataset.view = view;
  const follow = switched || ui.renderedView !== "chat" || box.scrollHeight - box.scrollTop - box.clientHeight < 80;
  const mentions = JSON.stringify(model().sessions.map(({ id, alias, color }) => [id, alias, color]));
  const rows = nativeView ? nativeRows(target!.id) : messageRows(Boolean(target));

  updateRows(box, rows, switched || box.dataset.mentions !== mentions, follow);
  box.dataset.mentions = mentions;
  void enhanceProse(box);
  renderTurnProgress();
}

function messageRows(direct: boolean) {
  const messages = visibleMessages();
  const byId = new Map(messages.map((m) => [m.id, m]));
  let previous: VMessage | undefined;
  const staleWriter = messages.filter(isStaleWriterMessage);
  const staleIds = new Set(staleWriter.map((m) => m.id));
  const live = messages.filter((m) => !staleIds.has(m.id));
  const staleBanner =
    staleWriter.length > 0
      ? `<details class="stale-writer-banner"><summary>${language() === "zh-CN" ? `另一个应用占用对话时，${staleWriter.length} 条待发送消息已被取消` : `${staleWriter.length} earlier send${staleWriter.length === 1 ? "" : "s"} waited on the app writer and were dismissed`}</summary><div class="stale-writer-list">${staleWriter
          .map(
            (m) =>
              `<div class="stale-writer-row"><span>${escapeHtml(m.text.slice(0, 80))}${m.text.length > 80 ? "…" : ""}</span><time>${timeLabel(m.at)}</time><button type="button" data-resend-message="${m.id}">${tr("Retry")}</button></div>`,
          )
          .join("")}</div></details>`
      : "";
  const rows = new Map<string, ChatRow>();
  const older = olderMarkup();
  if (!messages.length) rows.set("empty", { html: emptyChat(direct) });
  else if (older) rows.set("older", { html: older });
  if (staleBanner) rows.set("dismissed", { html: staleBanner });
  const latest = new Map<string, string>();
  for (const item of live) if (item.assignment) latest.set(item.assignment.workId, item.id);
  for (const item of live) {
    const author = session(item.sender);
    const parent = item.parentId ? byId.get(item.parentId) : undefined;
    const continued =
      previous?.sender === item.sender &&
      previous.traceId === item.traceId &&
      item.at - previous.at < 5 * 60_000 &&
      !parent;
    const divider =
      previous && new Date(previous.at).toDateString() !== new Date(item.at).toDateString()
        ? `<div class="day-divider"><span>${new Date(item.at).toLocaleDateString(language() === "zh-CN" ? "zh-CN" : "en-GB", { weekday: "short", day: "numeric", month: "short" })}</span></div>`
        : "";
    previous = item;
    const quote = replyQuote(item, parent);
    if (divider) rows.set("day:" + item.id, { html: divider });
    const body = messageBody(item, !!item.assignment && latest.get(item.assignment.workId) !== item.id);
    rows.set("message:" + item.id, {
      body,
      fresh: ui.freshMessages.has(item.id),
      html: `<article data-id="${escapeHtml(item.id)}" data-revision="${item.revision}" class="message ${continued ? "continued" : ""} ${item.sender === "user" ? "from-user" : ""}" style="--agent-color:${author?.color ?? "#d87243"}"><span class="avatar ${author?.provider === "Claude" ? "claude" : ""} ${item.sender === "user" ? "user" : ""}">${item.sender === "user" ? tr("You") : escapeHtml(initial(author))}</span><div class="message-main"><div class="message-header"><b>${senderNameHtml(item.sender)}</b><span class="message-source">${author ? escapeHtml(author.boundAgent ? `${author.boundAgent.name} · ${author.host}` : author.host) : ""}${item.direct ? language() === "zh-CN" ? " · 私信" : " · direct" : ""}${item.demo ? language() === "zh-CN" ? " · 示例" : " · demo" : ""}</span><time>${timeLabel(item.at)}</time></div>${quote}${approvalNotice(item)}${body}${item.artifacts.length ? `<div class="artifact-grid">${item.artifacts.map((a) => artifactMarkup(a)).join("")}</div>` : ""}${receiptChips(item)}<div class="message-actions">${item.sender === "user" && !item.assignment ? `<button data-edit-message="${escapeHtml(item.id)}">${tr("Edit")}</button>` : ""}<button data-hide-message="${escapeHtml(item.id)}">${tr("Hide")}</button></div></div></article>`,
    });
  }
  return rows;
}

export function renderComposer() {
  const select = $("sendTarget") as HTMLSelectElement;
  const { target: previous, attachment, sending } = bindDraft();
  const send = $("sendButton") as HTMLButtonElement;
  const attach = $("attachFile") as HTMLButtonElement;
  attach.hidden = false;
  if (ui.selection.kind === "session") {
    const target = session(ui.selection.id)!;
    syncSelectOptions(select, [{ value: target.id, label: sessionLabel(target) }], target.id);
    attach.hidden = !!target.nativeResume || !target.writable;
    send.disabled = !target.enabled || !target.writable || (!!attachment && !!target.nativeResume);
    $("destinationKind").textContent = tr("Direct message");
    ($("messageInput") as HTMLTextAreaElement).placeholder = target.writable ? `${language() === "zh-CN" ? "发消息给" : "Message"} ${target.name.replace(/…$/, "")}…` : tr("Read-only conversation");
  } else {
    ($("messageInput") as HTMLTextAreaElement).placeholder = tr("Write a message, or @ a member…");
    const opts = [
      { value: "room", label: room().label },
      ...room().members.map((id) => ({ value: id, label: `@${session(id)!.alias} · ${session(id)!.name}` })),
    ];
    const missing = !opts.some((o) => o.value === previous);
    if (missing) opts.push({ value: previous, label: tr("Choose a recipient") });
    syncSelectOptions(select, opts, previous);
    send.disabled = missing;
    $("destinationKind").textContent = tr("To");
  }
  send.disabled ||= sending;
  const offlineGuarded = !ui.connected;
  send.classList.toggle("is-offline-guarded", offlineGuarded);
  send.setAttribute("aria-disabled", String(send.disabled || offlineGuarded));
  send.title = offlineGuarded ? offlineActionNotice() : "";
  send.setAttribute("aria-busy", String(sending));
  renderWakePreview();
  const preview = $("attachmentPreview");
  preview.hidden = !attachment;
  setHtml(
    preview,
    attachment
      ? `▤ ${escapeHtml(attachment.name)} · ${formatBytes(attachment.size)} <button type="button" id="removeAttachment" aria-label="${tr("Remove attachment")}">×</button>`
      : "",
  );
  const composerEl = $("messageInput").closest(".composer");
  if (composerEl) {
    const hasDraft = ($("messageInput") as HTMLTextAreaElement).value.trim().length > 0 || Boolean(attachment) || sending;
    composerEl.classList.toggle("has-draft", hasDraft);
  }
}

export function renderWakePreview() {
  const { recipients, direct, hasContent, targetedInRoom } = draftRoute();
  reviewAudience();
  const el = $("wakePreview");
  const silent = recipients.length === 0;
  el.classList.toggle("silent", silent);
  // Routing details live in Preview. Keep the public audience explicit when
  // a selected room recipient could be mistaken for a private conversation.
  if (silent && !hasContent && !targetedInRoom) {
    setHtml(el, "");
    return;
  }
  const label = direct ? "" : `<span class="wake-label">${silent ? tr("No notification") : tr("Notify")}</span>`;
  const names = recipients.map(row => {
    const text = direct ? recipientStatus(row) : recipientName(row);
    const isHandle = text.startsWith("@");
    return text
      ? `<span class="wake-name${isHandle ? " handle-token" : ""}"${isHandle ? ' dir="ltr"' : ""} title="${escapeHtml(row.member.name)}">${escapeHtml(text)}</span>`
      : "";
  }).join("");
  const audience = targetedInRoom ? `<span class="wake-note">${tr("Room history · Not private")}</span>` : "";
  setHtml(el, label + names + audience);
}

function mentionsIn(text: string) {
  const names = new Set(roomMentions(text).map((m) => m.alias));
  return room()
    .members.map((id) => session(id)!)
    .filter((s) => names.has(s.alias))
    .map((s) => s.participantId);
}

function mentionQuery() {
  const input = $("messageInput") as HTMLTextAreaElement;
  const before = input.value.slice(0, input.selectionStart);
  const token = roomMentions(before, true).at(-1);
  return token && token.index + token.alias.length + 1 === before.length ? token.alias : undefined;
}

export function renderMentionMenu() {
  const menu = $("mentionMenu");
  const query = ui.selection.kind === "room" ? mentionQuery() : undefined;
  const options =
    query === undefined
      ? []
      : room()
          .members.map((id) => session(id)!)
          .filter((s) => s.alias.toLowerCase().startsWith(query.toLowerCase()));
  menu.hidden = !options.length;
  ui.mentionIndex = Math.min(ui.mentionIndex, Math.max(0, options.length - 1));
  setHtml(
    menu,
    options
      .map(
        (s, i) =>
          `<button type="button" class="${i === ui.mentionIndex ? "active" : ""}" data-mention="${escapeHtml(s.alias)}"><span class="avatar ${s.provider === "Claude" ? "claude" : ""}">${escapeHtml(initial(s))}</span><b class="handle-token" dir="ltr">@${escapeHtml(s.alias)}</b><small>${escapeHtml(s.name)} · ${stateLabels[statusFor(s)]}</small></button>`,
      )
      .join(""),
  );
}

export function insertMention(alias: string) {
  const input = $("messageInput") as HTMLTextAreaElement;
  const caret = input.selectionStart;
  const before = input.value.slice(0, caret).replace(/@([\w-]*)$/, `@${alias} `);
  input.value = before + input.value.slice(caret);
  input.selectionStart = input.selectionEnd = before.length;
  input.focus();
  renderWakePreview();
  renderMentionMenu();
}
