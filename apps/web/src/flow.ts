import { syncSelectOptions } from "./dom-utils.js";
import { language, tr } from "./locale.js";
import { $, graphPositions, userGraphPosition, stateLabels, type VSession, ui, model, session, room } from "./state.js";
import { escapeHtml, initial, memberBadge, senderName, statusFor, timeLabel, modeLabel, waitMarkup, plural, deliveryChipLabel } from "./format.js";

function roomEvents(roomId: string) {
  const current = room(roomId);
  return model().events.filter(
    (e) =>
      e.roomId === roomId ||
      (e.roomId === null && (e.sessionId ? current.members.includes(e.sessionId) : true)),
  );
}

export function renderActivity() {
  const events = roomEvents(ui.roomId).slice(-20).reverse();
  $("eventCounter").textContent = `${events.length}`;
  const fresh = new Set(events.filter((e) => e.seq > ui.flashedSeq && ui.flashedSeq > 0).map((e) => e.id));
  ui.flashedSeq = Math.max(ui.flashedSeq, ...events.map((e) => e.seq), 1);
  $("activityList").innerHTML = events.length
    ? events
        .map(
          (item) =>
            `<button class="activity-row ${fresh.has(item.id) ? "fresh" : ""}" ${item.messageId ? `data-message="${item.messageId}"` : `data-event-info="${escapeHtml(item.description)}"`}><time>${timeLabel(item.at)}</time><span class="event-description">${escapeHtml(item.description)}</span><span class="event-status ${item.wait ? "wait" : ""}">${escapeHtml(item.status)}</span><span class="muted">↗</span></button>`,
        )
        .join("")
    : `<p class="empty-state">${tr("No activity yet")}</p>`;
}

export function renderGraph() {
  const all = model().messages.filter((m) => m.conversationId === ui.roomId);
  const traces = [...new Set(all.map((m) => m.traceId))];
  const filter = $("traceFilter") as HTMLSelectElement;
  if (ui.traceFilter !== "all" && !traces.includes(ui.traceFilter)) ui.traceFilter = "all";
  syncSelectOptions(
    filter,
    [
      { value: "all", label: tr("All threads") },
      ...traces.map((id) => {
        const first = all.find((m) => m.traceId === id)!;
        const text = first.text.replace(/\s+/g, " ");
        return { value: id, label: text.length > 36 ? `${text.slice(0, 36)}…` : text || tr("(attachment)") };
      }),
    ],
    ui.traceFilter,
  );
  const total = ui.snapshot?.history[ui.roomId]?.throughSeq ?? all.length;
  const range = total > all.length ? language() === "zh-CN" ? `已加载 ${all.length}/${total} 条消息` : `${all.length} of ${total} messages loaded` : plural(all.length, "message");
  $("flowCount").textContent = `${range} · ${modeLabel(room().mode)}`;
  const nodes = [
    { id: "user", name: tr("You"), provider: "YOU", color: "", position: userGraphPosition },
    ...room().members.map((id, index) => ({ ...session(id)!, position: graphPositions[index % graphPositions.length]! })),
  ];
  $("graphNodes").innerHTML = nodes
    .map((item) => {
      const s = item.id === "user" ? null : (item as VSession);
      return `<button class="graph-node ${s ? "" : "user"} ${ui.inspector?.id === item.id ? "selected" : ""} ${(ui.receiving.get(item.id) ?? 0) > performance.now() ? "receiving" : ""}" ${s ? `data-inspect-session="${escapeHtml(item.id)}"` : `data-event-info="${escapeHtml(tr("You: your messages enter the room here"))}"`} style="left:${item.position[0]}%;top:${item.position[1]}%${s ? `;--agent-color:${s.color}` : ""}"><span class="orb">${item.provider === "YOU" ? tr("You") : escapeHtml(initial(s ?? undefined))}</span><b>${escapeHtml(item.name)}</b><small>${s ? `${memberBadge(s) ? `${escapeHtml(memberBadge(s))} · ` : ""}${escapeHtml(stateLabels[statusFor(s)])}` : tr("Messages start here")}</small></button>`;
    })
    .join("");
  const events = roomEvents(ui.roomId)
    .filter((e) => ui.traceFilter === "all" || e.traceId === ui.traceFilter)
    .slice(-40)
    .reverse();
  $("flowTimeline").innerHTML = events.length
    ? events
        .map((item) => {
          const selected = ui.inspector?.kind === "message" && ui.inspector.id === item.messageId;
          return `<button class="flow-event ${selected ? "selected" : ""}" ${item.messageId ? `data-message="${item.messageId}"` : `data-event-info="${escapeHtml(item.description)}"`}><time>${timeLabel(item.at)}</time><span><b>${escapeHtml(item.description)}</b><small>${escapeHtml(item.status)}</small><span class="chip ${item.wait ? "wait" : ""}">${item.messageId ? tr("Message") : tr("Status")}</span></span></button>`;
        })
        .join("")
    : `<p class="empty-state">${tr("Nothing has happened yet")}</p>`;
  const roomDeliveries = model().deliveries.filter((d) => d.roomId === ui.roomId);
  const count = (state: string) => roomDeliveries.filter((d) => d.state === state).length;
  const open = roomDeliveries.filter((d) => d.state === "queued" || d.state === "held" || d.state === "uncertain");
  const uncertain = count("uncertain");
  $("deliveryBoard").innerHTML = `<div class="board-stat-row"><div class="board-stat"><b>${count("queued")}</b><span>${tr("Queued")}</span></div><div class="board-stat"><b>${count("held")}</b><span>${tr("Held")}</span></div><div class="board-stat"><b>${room().submitted ?? count("submitted")}</b><span>${tr("Delivered")}</span></div>${uncertain ? `<div class="board-stat warn"><b>${uncertain}</b><span>${tr("Checking")}</span></div>` : ""}</div>${
    open.length
      ? open
          .map((d) => {
            const message = model().messages.find((m) => m.id === d.messageId);
            return `<button class="board-item ${d.state}" data-message="${d.messageId}"><b>${escapeHtml(senderName(d.recipient))} · ${escapeHtml(deliveryChipLabel(d))}</b><small>${escapeHtml(message?.text.slice(0, 80) ?? d.messageId)}<br>${waitMarkup(d)}</small></button>`;
          })
          .join("")
      : `<p class="board-note">${language() === "zh-CN" ? "没有等待送达的消息。" : "No pending deliveries."}</p>`
  }<p class="board-note">${language() === "zh-CN" ? `自动讨论已用 ${room().rounds}/${room().roundBudget} 轮，达到上限后会等待你处理。` : `Auto discussion: ${room().rounds}/${room().roundBudget} rounds. It stops and waits for you at the limit.`}</p>`;
  $("pauseAnimation").textContent = ui.animationPaused ? tr("Resume motion") : tr("Pause motion");
}
