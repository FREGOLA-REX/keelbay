import { historyLabel } from "./format.js";
import { bindUsage, usagePanel } from "./native-usage.js";
import { answerMarkup } from "./acceptance.js";
import { nativeTurnButton } from "./native-turn.js";
import { appendOriginal } from "./original-text.js";
import { language, tr } from "./locale.js";
import { nativeStatus, sourceWarning, turnLimits } from "./native-status.js";
import { DEFAULT_ROOM_DOCUMENT, policyDocumentBody } from "@keelbay/core";
import { reasonShort, stateLabels, type VSession, type VMessage, type VDelivery, ui, model, session, room } from "./state.js";
import { autoDelegate, setHtml, deliveryChipLabel, escapeHtml, memberBadge, senderName, statusFor, queueFor, timeLabel, initial, modeLabel, waitMarkup, formatBytes } from "./format.js";
import { deliveriesFor, artifactMarkup } from "./chat.js";
import { mountSharedFiles } from "./shared-files.js";
import { getActiveRoomSessionIds } from "./turn-progress.js";
import { connectionStatusDescriptor } from "./render.js";
import { ensureRightPaneShell } from "./workbench-reader.js";

function mountRoom(inspector: HTMLElement) {
  const overview = document.createElement("div");
  overview.className = "room-overview";
  const files = document.createElement("section");
  inspector.replaceChildren(overview, files);
  const refreshFiles = mountSharedFiles(files, room().id);
  return () => {
    setHtml(overview, roomOverview());
    refreshFiles();
  };
}

let refreshRoom: (() => void) | undefined;

export function renderInspector() {
  const selected = ui.inspector;
  const selectedMessage = selected?.kind === "message" ? inspectedMessage(selected.id) : undefined;
  let content: string | undefined;
  if (selected?.kind === "session" && session(selected.id)) content = sessionInspector(session(selected.id)!);
  else if (selected?.kind === "message") content = messageInspector(selectedMessage);
  // DM / session focus with no explicit inspector pick: show that session, not an empty room shell.
  else if (ui.selection.kind === "session" && session(ui.selection.id)) content = sessionInspector(session(ui.selection.id)!);
  const inspector = ensureRightPaneShell();
  const key = selected
    ? `${selected.kind}:${selected.id}`
    : ui.selection.kind === "session"
      ? `session:${ui.selection.id}`
      : `room:${ui.roomId}`;
  const switched = inspector.dataset.key !== key;
  inspector.dataset.key = key;
  const scroll = inspector.scrollTop;
  const open = new Set([...inspector.querySelectorAll<HTMLDetailsElement>("details[data-key][open]")].map((d) => d.dataset.key));
  // The entrance plays once per switch. The class must not linger: any later refresh rebuilds the
  // children, and a lingering class would replay the animation from opacity 0 (a blank flash).
  inspector.classList.remove("enter");
  if (content === undefined) {
    if (switched || !refreshRoom || !inspector.childElementCount) refreshRoom = mountRoom(inspector);
    refreshRoom();
  } else {
    refreshRoom = undefined;
    const previous = switched ? null : inspector.querySelector<HTMLElement>(".native-usage");
    const focused = previous?.contains(document.activeElement);
    inspector.innerHTML = content;
    bindUsage(inspector, previous);
    if (focused && previous?.isConnected) previous.querySelector("button")?.focus({ preventScroll: true });
  }
  if (selectedMessage) {
    appendOriginal(inspector.querySelector(".inspector-message-body")!, selectedMessage.text);
    const original = inspector.querySelector(".original-copy");
    if (original && selectedMessage.assignment) appendOriginal(original, selectedMessage.assignment.original);
  }
  if (!switched) for (const d of inspector.querySelectorAll<HTMLDetailsElement>("details[data-key]")) d.open = open.has(d.dataset.key);
  inspector.scrollTop = switched ? 0 : scroll;
  if (switched) {
    void inspector.offsetWidth; // restart the animation on the freshly built children
    inspector.classList.add("enter");
    window.setTimeout(() => inspector.classList.remove("enter"), 360);
  }
}

/** Raw identifiers for debugging, folded away; `key` keeps it open across live refreshes. */
function techDetails(key: string, rows: Array<[string, unknown]>) {
  const items = rows.filter(([, value]) => value !== undefined && value !== null && value !== "");
  if (!items.length) return "";
  return `<details class="tech-details" data-key="${key}"><summary>${tr("Technical details")}</summary><dl>${items
    .map(([label, value]) => `<div><dt>${escapeHtml(label)}</dt><dd>${escapeHtml(value)}</dd></div>`)
    .join("")}</dl></details>`;
}

/** Shown when the right pane is a drill-in (view message / inspect member), not the default column. */
function inspectorCloseControl(meta = "") {
  const isHandle = meta.startsWith("@");
  return `<span class="inspector-heading-meta">${meta ? `<span${isHandle ? ' class="handle-token" dir="ltr"' : ""}>${meta}</span>` : ""}<button type="button" class="inspector-close${ui.inspector ? "" : " overlay-only"}" data-close-inspector aria-label="${tr("Close details")}">×</button></span>`;
}

const meter = (label: string, used: number | undefined, max: number, title = "") =>
  used === undefined ? `<div class="detail-row"><span>${label}</span><strong>— / ${max}</strong></div>` :
  `<div class="detail-row" title="${escapeHtml(title)}"><span>${label}</span><strong>${used} / ${max}</strong></div><div class="budget-bar ${used >= max ? "over" : ""}"><i style="width:${Math.min(100, (used / Math.max(1, max)) * 100)}%"></i></div>`;

function roomOverview() {
  const current = room();
  const delegate = autoDelegate(current.id);
  // Localize only the untouched default preview. Editors and deliveries use
  // the exact stored document, including any user-authored text.
  const excerpt = current.document === DEFAULT_ROOM_DOCUMENT && language() === "zh-CN"
    ? "保留各自的身份和手头的工作。需要协作时，@ 对方并说明期望的结果。完成后附上产物。"
    : policyDocumentBody(current.document).split("\n").filter((l) => l.trim() && !l.startsWith("#")).slice(0, 2).join(" ") ||
    tr("Write down how this room works: who owns what and how work is handed off. It travels with every message and never rewrites who the members are.");
  const liveSessionIds = getActiveRoomSessionIds(current.id);
  const memberStatus = (item: VSession) => (item.enabled && liveSessionIds.has(item.id) ? "running" : statusFor(item));
  const members = current.members
    .map((id) => {
      const item = session(id)!;
      const badge = memberBadge(item);
      return `<button class="inspector-member" data-inspect-session="${escapeHtml(id)}" draggable="true" data-drag-member="${escapeHtml(id)}"><span class="avatar ${item.provider === "Claude" ? "claude" : ""}">${escapeHtml(initial(item))}</span><span class="member-info"><b>${escapeHtml(item.name)}</b>${item.sameName || item.id === delegate?.id ? `<small class="session-alias handle-token" dir="ltr">@${escapeHtml(item.alias)}</small>` : ""}<small>${badge ? `${escapeHtml(badge)} · ` : ""}${escapeHtml(item.boundAgent ? `${item.boundAgent.name} · ${item.host}` : item.host)}</small><small>${historyLabel(current.history[id] ?? "none")}</small></span><span class="member-state">${stateLabels[memberStatus(item)]}</span></button>`;
    })
    .join("");
  const liveInRoom = current.members.filter((id) => {
    const item = session(id);
    return item ? memberStatus(item) === "running" : false;
  }).length;
  const used = current.occupiedSeats === undefined && liveInRoom === 0 ? undefined : Math.max(current.occupiedSeats ?? 0, liveInRoom);
  const limited = (current.rounds ?? 0) >= current.roundBudget ||
    (current.autoMessages ?? 0) >= current.messageBudget ||
    (current.traceWakeups ?? 0) >= current.maxWakeups;
  const seatRow = `<div class="detail-row" title="${tr("Each member holding an input reservation or running a turn uses one seat. When full, only automatic wake-ups wait.")}"><span>${tr("Seats in use")}</span><strong>${used ?? "—"} / ${current.maxConcurrent}</strong></div>${used === undefined ? "" : `<div class="seat-row">${Array.from({ length: current.maxConcurrent }, (_, i) => `<i class="${i < used ? "on" : ""}"></i>`).join("")}</div>`}`;
  const zh = language() === "zh-CN";
  const isPersonalTeam = current.trustTopology === "personal_team";
  const nextTopology = isPersonalTeam ? "shared_boundary" : "personal_team";
  const trustSection = `<section class="inspector-section" data-room-trust-topology="${isPersonalTeam ? "personal_team" : "shared_boundary"}">
    <div class="detail-row"><span>${zh ? "房间信任边界" : "Room trust boundary"}</span><strong data-trust-mode="${isPersonalTeam ? "personal_team" : "shared_boundary"}">${isPersonalTeam ? (zh ? "个人协同空间" : "Personal team") : (zh ? "共享边界房间" : "Shared boundary")}</strong></div>
    <p class="inspector-caption">${
      isPersonalTeam
        ? zh
          ? "已满足全部信任前提（无外部只读读者、无跨房外发共享）。一旦加入外部读者或发起跨房共享，将自动恢复为共享边界并刷新权限。"
          : "All trust checks active (zero external readers, zero outbound cross-room shares). Adding an external reader or cross-room share automatically returns to Shared boundary."
        : zh
          ? "默认启用共享边界严格隔离。仅当房内全为你自己的本地会话且无外部读者或跨房共享时，可切换为个人协同空间。"
          : "Default strict shared-boundary isolation. Switch to Personal team only when all members are your own local sessions with no external readers or cross-room shares."
    }</p>
    <button type="button" class="wide-button" data-set-trust-topology="${nextTopology}" data-room-id="${escapeHtml(current.id)}">${
      isPersonalTeam
        ? zh
          ? "降级为共享边界房间"
          : "Downgrade to Shared boundary"
        : zh
          ? "切换为个人协同空间"
          : "Switch to Personal team"
    }</button>
  </section>`;
  const conn = connectionStatusDescriptor();
  const connMod = conn.state === "offline" ? " offline" : conn.state === "syncing" ? " syncing" : "";
  const connTag = `<span class="live-tag${connMod}" data-inspector-conn><i class="live-dot${connMod}"></i><span data-inspector-conn-label>${escapeHtml(conn.label)}</span></span>`;
  return `<div class="inspector-heading"><h2>${tr("Room overview")}</h2>${inspectorCloseControl(current.paused ? `<span class="muted">${language() === "zh-CN" ? "自动消息已暂停" : "Auto-messaging paused"}</span>` : connTag)}</div><div class="inspector-title-row"><div class="inspector-title">${escapeHtml(current.name)}</div><button class="text-button rename-room" data-rename-room title="${tr("Rename room (or double-click the title)")}">${tr("Rename")}</button></div><p class="inspector-caption">${escapeHtml(modeLabel(current.mode))}</p>${trustSection}<section class="inspector-section"><h3>${tr("Members")} <span class="muted">${current.members.length}</span></h3>${members || `<p class="inspector-caption">${language() === "zh-CN" ? "暂无成员。选择「添加成员」或从左侧拖入会话。" : "Choose “Add members” or drag a session here."}</p>`}</section><section class="inspector-section room-limits">
    ${seatRow}
    <details ${limited ? "open" : 'data-key="room-limits"'}>
      <summary>${tr("Auto-collaboration limits")}</summary>
      ${meter(tr("Discussion rounds"), current.rounds, current.roundBudget, tr("Back-and-forth rounds between AIs; at the limit it stops and waits for you"))}${meter(tr("AI messages, last minute"), current.autoMessages, current.messageBudget)}
      ${meter(tr("Wake-ups in this thread"), current.traceWakeups, current.maxWakeups)}
    </details>
  </section><div class="policy-card" style="margin-top:12px"><span>${tr("Room rules")}<b>v${current.revision}</b></span><p>${escapeHtml(excerpt)}</p><button data-open-rules="room">${tr("Edit rules")}</button></div>`;
}

/** The proof ladder the user can trust: handed over → its own record shows it → it read it. Only proven rungs are lit. */
function proofSteps(item: VDelivery) {
  const native = Boolean(session(item.recipient)?.adapterId);
  const steps = [
    { label: item.receipt?.proofLevel === "enqueued" ? tr("In queue") : item.receipt?.proofLevel === "written" ? tr("In inbox") : tr("Submitted"), on: item.state === "submitted" && Boolean(item.receipt), at: item.receipt?.observedAt },
    ...(native ? [{ label: tr("In its record"), on: Boolean(item.confirmed), at: item.confirmed?.observedAt }] : []),
    ...(item.tracksRead || item.ack ? [{ label: tr("Read"), on: Boolean(item.ack), at: item.ack?.observedAt }] : []),
  ];
  if (steps.length < 2) return "";
  return `<div class="proof-steps">${steps
    .map(
      (s) =>
        `<span class="${s.on ? "on" : ""}" title="${s.at ? new Date(s.at).toLocaleTimeString(language() === "zh-CN" ? "zh-CN" : "en-GB") : tr("No proof yet")}"><i></i>${s.label}</span>`,
    )
    .join("")}</div>`;
}

const cancellable = (d: VDelivery) => d.state === "queued" || d.state === "held";

/** One sentence on how far this delivery provably got. */
function proofSentence(item: VDelivery) {
  if (item.state !== "submitted") return waitMarkup(item);
  const at = (r?: { observedAt: string }) => (r ? timeLabel(Date.parse(r.observedAt)) : "");
  const proof = item.receipt?.proofLevel;
  const parts: string[] = [];
  if (proof === "enqueued") {
    parts.push(`${tr("Queued in Codex at")} ${at(item.receipt)}`);
    if (!item.confirmed && !item.ack) return parts[0] + tr(". Waiting for evidence of execution.");
  } else if (proof === "written") parts.push(`${tr("Inbox write confirmed at")} ${at(item.receipt)}`);
  else if (item.receipt) parts.push(`${tr("Submitted at")} ${at(item.receipt)}`);
  if (item.confirmed) parts.push(`${tr("its own record confirmed it at")} ${at(item.confirmed)}`);
  if (item.ack) parts.push(`${tr("read at")} ${at(item.ack)}`);
  else parts.push(tr("no read acknowledgement yet"));
  return parts.join(" · ") + (language() === "zh-CN" ? "。" : ".");
}

function queueAction(item: VDelivery) {
  if (item.overrideOf) return `<p class="proof-sentence">${tr("Both attempts may have arrived. Check for duplicates before acting again.")}</p>`;
  if (item.state==="uncertain" && item.submissionId && item.channel)
    return `<button type="button" class="wide-button leave-button" data-review-retry="${escapeHtml(item.id)}">${tr("Review duplicate risk")}</button>`;
  if (!item.canQueueInIde) return "";
  return `<button type="button" class="wide-button" data-queue-in-ide="${escapeHtml(item.id)}">${tr("Queue this text in Codex")}</button>`;
}

function proofMarkup(item: VDelivery) {
  const snap = item.context;
  const tech = techDetails(`proof:${item.id}`, [
    [tr("Proof level"), [item.receipt?.proofLevel, item.confirmed && "native_confirmed", item.ack && "agent_ack"].filter(Boolean).join(" → ")],
    [tr("Adapter"), item.receipt?.adapterId],
    [tr("Binding epoch"), item.receipt?.bindingEpoch],
    [tr("Included versions"), snap && Object.entries(snap.revisions)
      .filter(([, revision]) => revision !== undefined)
      .map(([scope, revision]) => `${scope} v${revision}`).join(" · ")],
    [tr("Message text"), snap ? `${snap.hash} · ${formatBytes(snap.byteSize)}` : ""],
    [tr("Native record ID"), item.receipt?.nativeMessageId],
    [tr("Channel"), item.channel],
    [tr("Latest submission ID"), item.submissionId],
    [tr("Earlier submission ID"), item.overrideOf],
    [tr("Delivery ID"), item.id],
  ]);
  return `<div class="proof-card"><div class="proof-head"><b>${escapeHtml(senderName(item.recipient))}</b><span class="proof-state ${item.ack ? "read" : item.state}">${escapeHtml(deliveryChipLabel(item))}</span></div>${item.state === "submitted" ? proofSteps(item) : ""}<p class="proof-sentence">${proofSentence(item)}</p>${snap ? `<button class="wide-button" data-show-snapshot="${item.id}">${tr("View message text")}</button>` : ""}${nativeTurnButton(item)}${queueAction(item)}${cancellable(item) ? `<button class="wide-button leave-button" data-cancel-delivery="${item.id}">${tr("Cancel this delivery")}</button>` : ""}${tech}</div>`;
}

/** What the member is doing and how messages reach it, in one sentence. */
function statusSentence(item: VSession, inRoom: boolean) {
  const status = statusFor(item);
  const wakes = !item.writable ? tr("This session is read-only")
    : ui.selection.kind === "session" ? tr("Ready for a direct message")
    : !inRoom ? tr("Outside this room. You can message it directly")
    : room().paused ? tr("Automatic wake-ups are paused in this room")
    : room().mode === "manual" ? tr("Only you can wake members in this room")
    : room().mode === "coordinator" && room().coordinator === item.id ? tr("Receives requests addressed to the room")
    : tr("Mention this member to wake it in the room");
  return (
    {
      running: tr("New messages arrive when this turn finishes"),
      idle: wakes,
      dormant: (language() === "zh-CN" ? "已静默一段时间。" : "Quiet for a while. ") + wakes,
      waiting_human: tr("It stopped to wait for you. Reply to it directly"),
      disabled: tr("Turn on “Receive messages” to deliver again"),
      offline: tr("Messages wait until it is back"),
      unknown: tr("Its status isn't visible right now"),
    } as Record<string, string>
  )[status] ?? stateLabels[status];
}

/** On a session's own page no room is selected, so list the rooms it is actually in. */
function roomsRow(item: VSession) {
  const rooms = model().rooms.filter((r) => r.members.includes(item.id));
  const names = rooms.map((r) => `${escapeHtml(r.name)}${r.mode === "coordinator" && r.coordinator === item.id ? " · " + tr("Lead") : ""}`);
  return `<div class="detail-row"><span>${tr("Rooms")}</span><strong>${names.join("<br>") || tr("None yet")}</strong></div>`;
}

function sessionInspector(item: VSession) {
  const pending = queueFor(item.id);
  const current = room();
  const direct = ui.selection.kind === "session";
  const inRoom = !direct && current.members.includes(item.id);
  const isCoordinator = inRoom && current.mode === "coordinator" && current.coordinator === item.id;
  // Neither room selection nor a new binding changes a historical snapshot.
  // Limit this summary to the conversation and identity being inspected.
  const conversation = direct ? `dm_${item.id}` : current.id;
  const deliveries = model().deliveries.filter(d => d.recipient === item.id &&
    d.roomId === conversation && d.bindingEpoch === item.bindingEpoch);
  const last = deliveries.filter(d=>d.context && d.state==="submitted")
    .sort((a,b)=>(a.receipt?.observedAt ?? "").localeCompare(b.receipt?.observedAt ?? "")).at(-1);
  const lastAck = deliveries.filter(d=>d.ack).map(d=>d.ack!)
    .sort((a, b) => a.observedAt.localeCompare(b.observedAt)).at(-1);
  const rebound = pending.filter((d) => d.reason === "identity_changed").length;
  const cp = item.checkpoint;
  const sync=nativeStatus(cp);
  const status = statusFor(item);
  const wait = (status === "idle" || status === "dormant")
    ? pending.find(d => d.bindingEpoch === item.bindingEpoch && (d.reason === "attached" || d.reason === "workdir_busy"))
    : undefined;
  const headline = !wait ? stateLabels[status] : wait.reason === "attached" ? tr("Open in another app") : reasonShort.workdir_busy;
  const summary = !wait ? statusSentence(item, inRoom) : wait.reason === "attached"
    ? tr("Pending messages will be sent when the conversation is available.")
    : tr("Keelbay will try again automatically when the folder is free.");
  const included = last?.context?.revisions.room;
  const ruleRow = !last ? tr("No submitted message")
    : included === undefined ? tr("Not included")
    : included === current.revision ? `v${included} · ${language() === "zh-CN" ? "当前版本" : "current"}` : `v${included} · ${language() === "zh-CN" ? "当前" : "current"} v${current.revision}`;
  const resumeLabel = language() === "zh-CN" ? `在 ${escapeHtml(item.provider)} 中继续` : `Continue in ${escapeHtml(item.provider)}`;
  const rows = [
    item.nativeResume ? `<div class="detail-row"><span>${resumeLabel}</span><button class="toggle" role="switch" aria-label="${resumeLabel}" aria-checked="${item.nativeResume.enabled}" data-native-access="${escapeHtml(item.id)}" data-epoch="${item.bindingEpoch}" data-revision="${item.nativeResume.revision}"></button></div>` : "",
    usagePanel(item.id, item.bindingEpoch),
    item.nativeResume?.enabled ? `<p class="inspector-caption">${turnLimits()}</p>` : "",
    !item.writable && item.nativeResume ? "" : `<div class="detail-row"><span>${tr("Receive messages")}</span><button class="toggle" role="switch" aria-label="${escapeHtml(item.name)} ${language() === "zh-CN" ? "接收消息" : "receives messages"}" aria-checked="${item.enabled}" data-toggle-session="${item.id}"></button></div>`,
    `<div class="detail-row"><span>${tr("Arrives")}</span><strong title="${item.adapterId ? tr("Keelbay continues its own conversation as itself") : tr("Into its inbox")}">${!item.writable ? tr("Read-only") : item.adapterId ? tr("Into its own conversation") : tr("Into its inbox")}</strong></div>`,
    item.adapterId
      ? `<div class="detail-row"><span>${tr("Its record")}</span><strong class="${sync.warning ? "warn" : ""}" title="${escapeHtml(cp?.error ?? sync.detail)}">${escapeHtml(sync.label)}</strong></div>`
      : "",
    `<div class="detail-row"><span>${direct ? language() === "zh-CN" ? "私聊已读回执" : "Direct chat reads" : tr("Read receipts")}</span><strong title="${language() === "zh-CN" ? "仅统计当前对话中由该成员确认的读取" : "Reads confirmed by this member in this conversation"}">${lastAck ? `${language() === "zh-CN" ? "有 · 最近一次" : "Yes · last"} ${timeLabel(Date.parse(lastAck.observedAt))}` : tr("None yet")}</strong></div>`,
    inRoom ? `<div class="detail-row"><span>${tr("Room rules")}</span><strong>${ruleRow}</strong></div>` : "",
    ui.snapshot?.modules?.includes("agents")
      ? `<div class="detail-row" data-session-agent><span>${language() === "zh-CN" ? "绑定智能体" : "Agent"}</span><strong>${
          item.boundAgent
            ? `${escapeHtml(item.boundAgent.name)} v${item.boundAgent.revision}`
            : language() === "zh-CN"
              ? "独立会话"
              : "Independent session"
        } <button type="button" class="text-button" data-context-tab="agents">${
          item.boundAgent
            ? language() === "zh-CN"
              ? "管理"
              : "Manage"
            : language() === "zh-CN"
              ? "关联"
              : "Connect"
        }</button></strong></div>`
      : "",
    direct ? roomsRow(item) : `<div class="detail-row"><span>${tr("In this room")}</span><strong>${isCoordinator ? tr("Lead") : inRoom ? tr("Member") : tr("Not in this room")}</strong></div>`,
  ].join("");
  const queue = pending.length
    ? pending
        .map(
          (d) =>
            `<div class="delivery-item"><b>${escapeHtml(model().messages.find((m) => m.id === d.messageId)?.text.slice(0, 90) ?? tr("Message"))}</b><small>${waitMarkup(d)}</small>${queueAction(d)}<button class="text-button" data-cancel-delivery="${d.id}">${tr("Cancel")}</button></div>`,
        )
        .join("")
    : `<p class="inspector-caption">${tr("Nothing waiting to be delivered.")}</p>`;
  const actions = [
    rebound ? `<button class="wide-button primary-action" data-confirm-binding="${item.id}">${language() === "zh-CN" ? `确认新身份并放行 ${rebound} 条消息` : `Confirm new identity and release ${rebound}`}</button>` : "",
    item.adapterId && item.execution === "running" ? `<button class="wide-button" data-interrupt-session="${item.id}">${tr("Stop its current turn")}</button>` : "",
    inRoom ? `<button class="wide-button" data-wake-session="${item.id}">${tr("Wake it once")}</button>` : "",
    inRoom && current.mode === "coordinator" && !isCoordinator ? `<button class="wide-button" data-make-coordinator="${item.id}">${tr("Make lead")}</button>` : "",
    pending.some(d => d.reason === "busy" || d.reason === "offline") || status === "waiting_human" || status === "busy" || (item.detail && !wait)
      ? `<button class="wide-button" data-ready-session="${item.id}">${tr("Mark as ready")}</button>`
      : "",
    last ? `<button class="wide-button" data-show-snapshot="${last.id}">${tr("View last submitted message")}</button>` : "",
  ].join("");
  const tech = techDetails(`session:${item.id}`, [
    [tr("Native session ID"), item.nativeIdentity],
    [tr("Binding epoch"), item.bindingEpoch],
    [tr("Adapter"), item.adapterId ?? "file-inbox"],
    [tr("Working directory"), item.workdir],
    [tr("Record file"), cp ? `${cp.source} · ${language() === "zh-CN" ? "游标" : "cursor"} ${cp.cursor}` : ""],
    [tr("Host note"), item.detail],
    [tr("Keelbay ID"), item.id],
  ]);
  return `<div class="inspector-heading"><h2>${direct ? tr("Session") : tr("Member")}</h2>${inspectorCloseControl(`@${escapeHtml(item.alias)}`)}</div><span class="avatar ${item.provider === "Claude" ? "claude" : ""}">${escapeHtml(initial(item))}</span><div class="inspector-title">${escapeHtml(item.name)}</div><p class="inspector-caption">${escapeHtml(item.boundAgent ? `${item.boundAgent.name} v${item.boundAgent.revision} · ${item.host}` : item.host)}</p><div class="status-hero ${status}"><i></i><span><b>${headline}</b>${summary}</span></div>${item.detail && status !== "running" ? `<p class="host-detail">${escapeHtml(item.detail)}</p>` : ""}<section class="inspector-section">${rows}</section><section class="inspector-section"><h3>${tr("Waiting to deliver")} <span class="muted">${pending.length}</span></h3>${queue}${actions}</section><section class="inspector-section"><h3>${tr("Manage")}</h3>${direct ? "" : `<button class="wide-button" data-direct-session="${escapeHtml(item.id)}">${tr("Message directly")}</button>`}${!direct && item.adapterId ? `<button class="wide-button" data-native-session="${escapeHtml(item.id)}">${tr("Open its own record")}</button>` : ""}${direct || !current.id ? "" : inRoom ? `<button class="wide-button leave-button" data-leave-session="${escapeHtml(item.id)}">${tr("Remove from room")}</button>` : `<button class="wide-button" data-add-session="${escapeHtml(item.id)}">${tr("Add to this room")}</button>`}<button class="wide-button" data-rename-session="${escapeHtml(item.id)}">${tr("Rename")}</button><button class="wide-button" data-archive-session="${escapeHtml(item.id)}">${tr("Archive from Keelbay")}</button><p class="inspector-caption" style="margin-top:10px">${tr("Removing or archiving only affects Keelbay. Its own session and memory stay as they are.")}</p></section>${tech}`;
}

export function inspectedMessage(id: string) {
  const current = model();
  return current.messages.find(m => m.id === id) ??
    (current.inspection?.id === id ? current.inspection.message : undefined);
}

function messageInspector(message?: VMessage) {
  if (!message) {
    const unavailable = model().inspection?.id === ui.inspector?.id;
    return `<div class="inspector-heading"><h2>${tr("Message")}</h2>${inspectorCloseControl()}</div>
      <p class="inspector-caption" role="status">${unavailable ? tr("This message is unavailable.") : tr("Loading…")}</p>`;
  }
  const inspection = model().inspection;
  const deliveries = inspection?.id === message.id ? inspection.deliveries : deliveriesFor(message.id);
  const noDelivery = message.sender !== "user" ? tr("Reply in this chat")
    : message.direct ? tr("No delivery recorded") : tr("Logged in the room for everyone to see; it woke nobody.");
  const different = deliveries.some(d => d.messageRevision !== message.revision);
  const versionNote = different
    ? `<p class="decision-warning" data-revised-message>${language() === "zh-CN"
      ? `当前为版本 ${message.revision}。部分投递使用了较早的版本，可在投递记录中查看当时的正文。`
      : `This is version ${message.revision}. Some deliveries used earlier versions. See each delivery for the original text.`}</p>`
    : message.revision > 1
      ? `<p class="inspector-caption" data-revised-message>${language() === "zh-CN"
        ? `原消息已编辑。当前为版本 ${message.revision}。`
        : `Message edited. Showing version ${message.revision}.`}</p>`
      : "";
  const showFlow = !message.direct &&
    model().rooms.some(r => r.id === message.conversationId) &&
    model().messages.some(m => m.conversationId === message.conversationId && m.traceId === message.traceId) &&
    model().events.some(e => e.roomId === message.conversationId && e.traceId === message.traceId);
  const parent = message.parentId ? model().messages.find((m) => m.id === message.parentId) : undefined;
  const where = message.direct ? tr("Direct message") : model().rooms.find((r) => r.id === message.conversationId)?.name ?? "";
  const tech = techDetails(`message:${message.id}`, [
    [tr("Message ID"), message.id],
    [tr("Thread ID"), message.traceId],
    [tr("Replies to"), message.parentId],
    [tr("Version"), `v${message.revision}`],
  ]);
  const original = message.assignment
    ? `<details class="tech-details"><summary>${tr("Technical details")}</summary><pre class="original-copy"></pre></details>`
    : "";
  const content = answerMarkup(message.acceptanceRef,
    `${sourceWarning(message.sourceClipped)}${versionNote}<p class="inspector-message-body"></p>${original}${message.artifacts.map(a => artifactMarkup(a)).join("")}`,
  );
  return `<div class="inspector-heading"><h2>${tr("Message")}</h2>${inspectorCloseControl(timeLabel(message.at))}</div><div class="inspector-title">${escapeHtml(senderName(message.sender))}</div><p class="inspector-caption">${escapeHtml(where)}${parent ? ` · ${language() === "zh-CN" ? "回复" : "reply to"} ${escapeHtml(senderName(parent.sender))}` : message.parentId ? "" : language() === "zh-CN" ? " · 新话题" : " · new topic"}</p><section class="inspector-section">${content}</section><section class="inspector-section"><h3>${tr("Deliveries")} <span class="muted">${deliveries.length}</span></h3>${deliveries.length ? deliveries.map(proofMarkup).join("") : `<p class="inspector-caption">${noDelivery}</p>`}${showFlow ? `<button class="wide-button" data-focus-trace="${escapeHtml(message.traceId)}">${tr("Show this thread in Flow")}</button>` : ""}</section>${tech}`;
}
