import { language, tr } from "./locale.js";
import { DEFAULT_BUDGETS } from "@keelbay/core";
import type { Artifact, BusEvent, DeliveryReceipt } from "@keelbay/core";
import type { HistorySlice, Snapshot } from "./api.js";
import { palette, stateLabels, reasonLabels, DORMANT_AFTER_MS, type VSession, type VRoom, type VMessage, type VDelivery, type VEvent, type Model } from "./state.js";
import { modeLabel } from "./format.js";

function hashIndex(value: string, size: number) {
  let h = 0;
  for (const c of value) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return h % size;
}

export const providerLabel = (p: string) => {
  const lower = p.trim().toLowerCase();
  if (lower === "codex") return "Codex";
  if (lower === "claude") return "Claude";
  if (lower === "antigravity") return "Antigravity";
  if (lower === "gemini") return "Gemini";
  if (lower === "reader") return tr("Read-only reader");
  return language() === "zh-CN" ? "本地会话" : "Local session";
};
export const hostLabel = (h: string) =>
  ({ terminal: tr("Terminal"), vscode_cli: "VS Code", app: tr("Desktop app"), headless: tr("No window"), external: tr("External app") })[h] ??
  (language() === "zh-CN" ? "本地窗口" : "Local host");

/**
 * A session counts as "reading" once any of its deliveries was ever acknowledged by its agent.
 * Only then does "unread" mean something; for a session with no MCP bridge, claiming "unread"
 * would pin a meaningless red dot on it forever, so the UI says "delivered" and nothing more.
 */
function readingSessions(s: Snapshot) {
  const deliveryOwner = new Map(s.deliveries.map((d) => [d.id, d.recipientSessionId]));
  const reading = new Set<string>();
  for (const r of s.receipts) {
    if (r.proofLevel !== "agent_ack") continue;
    const owner = deliveryOwner.get(r.deliveryId);
    if (owner) reading.add(owner);
  }
  return reading;
}

/** "Unread" is only claimed where it is knowable: delivered, not acknowledged, and the agent reads via the bridge. */
export const isUnread = (d: VDelivery) => d.state === "submitted" && !d.ack && d.tracksRead;

const PULSE_BUCKETS = 24;
const PULSE_SPAN_MS = 30_000;
function activityPulse(s: Snapshot, conversationId: string, now: number) {
  const buckets = new Array<number>(PULSE_BUCKETS).fill(0);
  const start = now - PULSE_BUCKETS * PULSE_SPAN_MS;
  for (const e of s.events) {
    if (e.conversationId !== conversationId) continue;
    const at = Date.parse(e.serverTime);
    if (at < start) continue;
    buckets[Math.min(PULSE_BUCKETS - 1, Math.floor((at - start) / PULSE_SPAN_MS))]! += 1;
  }
  return buckets;
}

/** Text distinguishes choices in the UI only. Binding always uses the original identity. */
export function repeatedTitles(names: string[]) {
  const key = (s: string) => s.normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase();
  const seen = new Set<string>(), repeats = new Set<string>();
  for (const name of names) {
    const k = key(name);
    if (seen.has(k)) repeats.add(k);
    else seen.add(k);
  }
  return (name: string) => repeats.has(key(name));
}

export function buildModel(s: Snapshot): Model {
  const now = Date.now();
  const reading = readingSessions(s);
  const sessionByParticipant = new Map<string, string>();
  for (const p of s.participants) if (p.sessionId) sessionByParticipant.set(p.id, p.sessionId);
  const participantBySession = new Map([...sessionByParticipant].map(([p, sid]) => [sid, p]));
  const deliveryById = new Map(s.deliveries.map((d) => [d.id, d]));
  const lastSubmitted = new Map<string, number>();
  for (const r of s.receipts) {
    const d = deliveryById.get(r.deliveryId);
    if (!d) continue;
    const at = Date.parse(r.observedAt);
    if (at > (lastSubmitted.get(d.recipientSessionId) ?? 0)) lastSubmitted.set(d.recipientSessionId, at);
  }

  const active = s.sessions.filter(x => !x.archivedAt);
  const repeated = repeatedTitles(active.map(x => x.displayName));
  const sessions: VSession[] = active
    .map((x) => {
      const runtime = s.runtimes[x.id] ?? { execution: "unknown", writable: false };
      let execution: string = runtime.execution;
      if (execution === "idle" && now - (lastSubmitted.get(x.id) ?? 0) > DORMANT_AFTER_MS) execution = "dormant";
      return {
        id: x.id,
        participantId: participantBySession.get(x.id) ?? "",
        provider: providerLabel(x.provider),
        host: hostLabel(x.host),
        name: x.displayName,
        sameName: repeated(x.displayName),
        alias: x.alias,
        execution,
        enabled: x.communicationEnabled,
        writable: runtime.writable,
        canCheckUsage: s.usageOptions?.includes(x.id),
        nativeResume: s.resumeOptions?.includes(x.id) ? x.nativeResume ?? {enabled:false,revision:0} : undefined,
        color: palette[hashIndex(x.id, palette.length)]!,
        nativeIdentity: x.nativeIdentity,
        adapterId: x.adapterId,
        workdir: x.workdir,
        bindingEpoch: x.bindingEpoch ?? 1,
        demo: x.studioDemo === true,
        detail: runtime.detail,
        checkpoint: s.nativeCheckpoints[x.id],
        boundAgent: s.sessionAgents?.[x.id],
      };
    });
  const live = new Set(sessions.map((x) => x.id));

  const destinations = s.conversations.filter(c => c.kind === "room");
  const duplicate = repeatedTitles(destinations.map(c => c.title));
  const abbreviations = new Map<string, number>();
  const shortId = (id: string) => id.replace(/^room_/, "");
  for (const c of destinations) {
    if (!duplicate(c.title)) continue;
    const id = shortId(c.id);
    for (let i = 4; i <= id.length; i++) {
      const prefix = id.slice(0, i);
      abbreviations.set(prefix, (abbreviations.get(prefix) ?? 0) + 1);
    }
  }
  const roomTitle = (id: string, title: string) => {
    if (!duplicate(title)) return { label: title };
    const key = shortId(id);
    let length = 4;
    while (length < key.length && (abbreviations.get(key.slice(0, length)) ?? 0) > 1) length++;
    const first = s.roomAudiences?.[id]?.readers[0];
    const marker = "#" + key.slice(0, length);
    return { marker, label: marker + (first ? " @" + first.alias : "") + " · " + title };
  };
  const rooms: VRoom[] = destinations.map((c) => {
      const members = s.memberships
        .filter((m) => m.conversationId === c.id && !m.leftAt)
        .map((m) => sessionByParticipant.get(m.participantId))
        .filter((id): id is string => Boolean(id && live.has(id)));
      const coordinatorPid = c.policy?.wakeMode === "coordinator" ? c.policy.coordinatorParticipantId : undefined;
      return {
        id: c.id,
        name: c.title,
        trustTopology: (c.trustTopology === "personal_team" ? "personal_team" : "shared_boundary") as "shared_boundary" | "personal_team",
        hasExternalReader:
          Boolean(s.roomExternalReaders?.[c.id]) ||
          members.some((id) => {
            const mem = s.sessions.find((sess) => sess.id === id);
            return Boolean(mem && (mem.provider === "reader" || s.runtimes[id]?.writable === false));
          }),
        ...roomTitle(c.id, c.title),
        members,
        policyRevision: Number(c.state?.policyRevision ?? 0),
        history: Object.fromEntries(s.memberships.filter(m => m.conversationId === c.id && !m.leftAt)
          .map(m => [sessionByParticipant.get(m.participantId), m.historyScope])),
        mode: c.policy?.wakeMode ?? "swarm",
        coordinator: coordinatorPid ? sessionByParticipant.get(coordinatorPid) ?? null : null,
        paused: Boolean(c.state?.paused),
        revision: c.document?.publishedRevision ?? 0,
        document: c.document?.markdown ?? "",
        roundBudget: c.policy?.maxAutoRounds ?? DEFAULT_BUDGETS.maxAutoRounds,
        messageBudget: c.policy?.agentMessagesPerMinute ?? DEFAULT_BUDGETS.agentMessagesPerMinute,
        rounds: c.state?.rounds ?? 0,
        autoMessages: c.budgetUsage?.agentMessages,
        submitted: c.submitted,
        maxConcurrent: c.policy?.maxConcurrent ?? DEFAULT_BUDGETS.maxConcurrent,
        maxWakeups: c.policy?.maxWakeupsPerTrace ?? DEFAULT_BUDGETS.maxWakeupsPerTrace,
        occupiedSeats: c.budgetUsage?.occupiedSeats,
        traceWakeups: c.budgetUsage?.traceWakeups,
        pulse: activityPulse(s, c.id, now),
      };
    })
    // Empty Keelbay Studio after serve retires the demo cast — hide until Watch a demo.
    .filter((r) => r.members.length > 0 || r.id !== "room_dev");

  const artifactsById = new Map(s.artifacts.map((a) => [a.id, a]));
  const directIds = new Set(s.conversations.filter((c) => c.kind === "direct").map((c) => c.id));
  function project(view: HistorySlice) {
    const recipients=new Map<string,string[]>();
    for(const d of view.deliveries){
      let list=recipients.get(d.messageId);
      if(!list)recipients.set(d.messageId,list=[]);
      list.push(d.recipientSessionId);
    }
    const messages: VMessage[] = view.messages
      .map((m) => {
        const part = m.parts.find((p) => p.kind === "text");
        const original = part && "text" in part ? part.text : "";
        // Only typed dispatch metadata can turn a message into a navigable
        // assignment. An agent writing similar text has no such authority.
        const assignment = m.dispatch?.module==="work" && m.traceId.startsWith("work_") ?
          {workId:m.traceId.slice(5),receipt:m.dispatch.ref.startsWith("receipt_"),original,title:s.workTitles?.[m.traceId.slice(5)]}:undefined;
        return {
          assignment,
          sourceClipped: m.sourceClipped,
          acceptanceRef: m.acceptanceRef,
          approvalBlocked: m.approvalBlocked,
          id: m.id,
          sender: m.senderId === "user" ? "user" : sessionByParticipant.get(m.senderId) ?? m.senderId,
          text: assignment ? (m.dispatch?.ref.startsWith("receipt_missing_") ? tr("Assignment ended without a result") :
            m.dispatch?.ref.startsWith("receipt_answer_") ? (language() === "zh-CN" ? "已回复澄清" : "Clarification answered") :
            assignment.receipt ? tr("Work returned for review") : tr("Work assigned")) : original,
          artifacts: m.parts
            .filter((p) => p.kind === "artifact_ref")
            .map((p) => artifactsById.get((p as { artifactId: string }).artifactId))
            .filter((a): a is Artifact => Boolean(a)),
          recipients: recipients.get(m.id) ?? [],
          conversationId: m.conversationId,
          direct: directIds.has(m.conversationId),
          traceId: m.traceId,
          parentId: m.causalParentIds[0] ?? null,
          revision: m.revision,
          at: Date.parse(m.createdAt),
          demo: m.idempotencyKey.startsWith("demo_"),
        };
      })
      .sort((a, b) => a.at - b.at);

    // Receipts stack: submitted (adapter) → native_confirmed (transcript) → agent_ack (MCP). Keep each
    // level; never let one hide another.
    const receiptByDelivery = new Map<string, DeliveryReceipt>();
    const confirmedByDelivery = new Map<string, DeliveryReceipt>();
    const ackByDelivery = new Map<string, DeliveryReceipt>();
    for (const r of view.receipts) {
      if (r.proofLevel === "agent_ack") ackByDelivery.set(r.deliveryId, r);
      else if (r.proofLevel === "native_confirmed") confirmedByDelivery.set(r.deliveryId, r);
      else receiptByDelivery.set(r.deliveryId, r);
    }
    // On a delta the individual hold may be old, but the room window is current.
    const budgets = new Map(s.conversations.map(c => [c.id, c.budgetUsage]));
    const nextAttempt = (d: Snapshot["deliveries"][number]) => {
      const usage = budgets.get(d.conversationId);
      const at = d.reason === "budget" && usage ? usage.reopensAt : d.nextAttemptAt;
      return at ? Date.parse(at) : undefined;
    };
    const deliveries: VDelivery[] = view.deliveries.map((d) => ({
      canQueueInIde: d.canQueueInIde, submissionId: d.submissionId, channel: d.channel, overrideOf: d.overrideOf,
      id: d.id,
      messageId: d.messageId,
      recipient: d.recipientSessionId,
      roomId: d.conversationId,
      state: d.state,
      reason: d.reason ?? "",
      messageRevision: d.messageRevision,
      bindingEpoch: d.bindingEpoch ?? 1,
      nextAttemptAt: nextAttempt(d),
      detail: d.detail,
      context: view.contexts[d.id],
      receipt: receiptByDelivery.get(d.id),
      confirmed: confirmedByDelivery.get(d.id),
      ack: ackByDelivery.get(d.id),
      tracksRead: reading.has(d.recipientSessionId),
    }));
    return { messages, deliveries };
  }
  const { messages, deliveries } = project(s);

  const archived = s.sessions
    .filter((x) => x.archivedAt)
    .map((x) => ({ id: x.id, name: x.displayName, provider: providerLabel(x.provider), host: hostLabel(x.host), archivedAt: Date.parse(x.archivedAt!) }))
    .sort((a, b) => b.archivedAt - a.archivedAt);

  const model: Model = {
    sessions,
    archived,
    rooms,
    messages,
    deliveries,
    events: [],
    artifacts: s.artifacts,
    globalRevision: s.globalDocument?.publishedRevision ?? 0,
    globalDocument: s.globalDocument?.markdown ?? "",
    sessionByParticipant,
  };
  if (s.inspection) {
    const { id } = s.inspection;
    const selected = project(s.inspection);
    model.inspection = { id, message: selected.messages.find(m => m.id === id), deliveries: selected.deliveries };
  }
  model.events = s.events.map((e) => describeEvent(e, model, s)).filter((e): e is VEvent => Boolean(e));
  return model;
}

function describeEvent(e: BusEvent, m: Model, s: Snapshot): VEvent | null {
  const p = e.payload;
  const nameOf = (sessionId?: string | null) =>
    sessionId
      ? m.sessions.find((x) => x.id === sessionId)?.name ??
        s.sessions.find((x) => x.id === sessionId)?.displayName ??
        sessionId
      : tr("Unknown session");
  const systemLabel = language() === "zh-CN" ? "系统" : "System";
  const isSystemActor = e.actorId === "system" || e.actorId === "keelbay" || e.actorId.startsWith("module_");
  const actorSession = e.actorId === "user" ? "user" : m.sessionByParticipant.get(e.actorId) ?? (s.sessions.some((x) => x.id === e.actorId) ? e.actorId : null);
  const actorName = actorSession === "user" ? tr("You") : isSystemActor ? systemLabel : nameOf(actorSession);
  const base = {
    id: e.id,
    seq: e.seq,
    at: Date.parse(e.serverTime),
    roomId: e.conversationId ?? null,
    sessionId: null as string | null,
    messageId: null as string | null,
    traceId: e.traceId,
    wait: false,
  };
  const recipient = typeof p.recipientSessionId === "string" ? p.recipientSessionId : null;
  switch (e.eventType) {
    case "MessageAccepted": {
      const msg = m.messages.find((x) => x.id === e.entityId);
      const target =
        p.targetKind === "room"
          ? m.rooms.find((r) => r.id === p.targetId)?.name ?? (language() === "zh-CN" ? tr("Room") : "room")
          : p.targetId === "user" ? tr("You") : nameOf(m.sessionByParticipant.get(String(p.targetId)));
      return {
        ...base,
        messageId: e.entityId,
        description: `${actorName} → ${target} · ${(msg?.text ?? "").slice(0, 90)}`,
        status: Number(p.recipients) ? tr("Accepted for delivery") : tr("Logged, nobody woken"),
      };
    }
    case "DeliverySubmitted":
      return {
        ...base,
        sessionId: recipient,
        messageId: String(p.messageId),
        description: `${actorName} → ${nameOf(recipient)}`,
        status: p.channel === "ide_queue" ? tr("Queued in Codex") : p.channel === "file_inbox" ? tr("In file inbox") : tr("Submitted to session"),
      };
    case "DeliveryAcknowledged":
      return {
        ...base,
        sessionId: recipient,
        messageId: String(p.messageId),
        description: `${nameOf(recipient)} ${tr("read the message")}`,
        status: tr("Read"),
      };
    case "DeliveryQueued":
      if (!p.reason) return null;
      return {
        ...base,
        sessionId: recipient,
        messageId: String(p.messageId),
        description: `${tr("Queued for")} ${nameOf(recipient)} · ${reasonLabels[String(p.reason)] ?? p.reason}`,
        status: p.reason === "seats" ? tr("Delivers when a seat frees up") : tr("Waiting until ready"),
        wait: true,
      };
    case "DeliveryHeld":
      return {
        ...base,
        sessionId: recipient,
        messageId: String(p.messageId),
        description: `${actorName} → ${nameOf(recipient)} · ${reasonLabels[String(p.reason)] ?? p.reason}${p.detail ? `（${p.detail}）` : ""}`,
        status: p.reason === "budget" ? tr("Waiting for the next budget check") : tr("Held"),
        wait: true,
      };
    case "DeliveryUncertain":
      return { ...base, sessionId: recipient, messageId: String(p.messageId), description: `${nameOf(recipient)} · ${tr("unsure whether it landed")}`, status: tr("Checking its record"), wait: true };
    case "DeliveryFailed":
      return { ...base, sessionId: recipient, messageId: String(p.messageId), description: `${nameOf(recipient)} · ${tr("delivery failed")} ${p.reason ?? ""}`, status: tr("Failed"), wait: true };
    case "DeliveryCancelled":
      return { ...base, sessionId: recipient, messageId: String(p.messageId), description: `${nameOf(recipient)} · ${tr("delivery cancelled")}`, status: tr("Cancelled") };
    case "MembershipChanged": {
      const sid = m.sessionByParticipant.get(e.entityId) ?? null;
      return { ...base, sessionId: sid, description: `${nameOf(sid)} ${p.action === "joined" ? tr("joined the room") : tr("left the room")}`, status: tr("Members changed") };
    }
    case "RoomPolicyChanged": {
      if (p.wakeMode) {
        const lead = p.coordinatorParticipantId ? nameOf(m.sessionByParticipant.get(String(p.coordinatorParticipantId))) : null;
        const text =
          p.reason === "coordinator_left"
            ? lead ? `${lead} ${tr("is now the lead")}` : tr("No lead anymore; switched to open floor")
            : `${tr("Room mode")} · ${modeLabel(String(p.wakeMode))}${p.wakeMode === "coordinator" && lead ? ` · ${lead}` : ""}`;
        return { ...base, description: text, status: tr("Routing updated") };
      }
      const parts = language() === "zh-CN" ? [
        `${p.maxAutoRounds} 轮`, `${p.agentMessagesPerMinute} 条/分钟`,
        p.maxConcurrent ? `可同时工作 ${p.maxConcurrent} 位` : "",
        p.maxWakeupsPerTrace ? `每条讨论唤醒 ${p.maxWakeupsPerTrace} 次` : "",
      ].filter(Boolean) : [
        `${p.maxAutoRounds} rounds`,
        `${p.agentMessagesPerMinute} msgs/min`,
        p.maxConcurrent ? `${p.maxConcurrent} at once` : "",
        p.maxWakeupsPerTrace ? `${p.maxWakeupsPerTrace} wake-ups/thread` : "",
      ].filter(Boolean);
      return { ...base, description: `${tr("Limits updated")} · ${parts.join(" · ")}`, status: tr("Applies now") };
    }
    case "RoomPaused":
      return { ...base, description: p.paused ? tr("Room delivery paused") : tr("Room delivery resumed"), status: p.paused ? tr("Messages still logged") : tr("Delivering again"), wait: Boolean(p.paused) };
    case "PolicyPublished":
      return {
        ...base,
        description: language() === "zh-CN" ? `已发布${p.scope === "global" ? tr("Global rules") : tr("Room rules")} v${p.revision}` : `${p.scope === "global" ? "Global rules" : "Room rules"} v${p.revision} published`,
        status: tr("Applies from the next delivery"),
      };
    case "SessionCommunicationChanged":
      return { ...base, sessionId: e.entityId, description: `${nameOf(e.entityId)} · ${p.enabled ? tr("receiving on") : tr("receiving off")}`, status: tr("Logged") };
    case "SessionExecutionChanged":
      return {
        ...base,
        sessionId: e.entityId,
        description: `${nameOf(e.entityId)} · ${stateLabels[String(p.execution)] ?? p.execution}${p.detail ? ` · ${p.detail}` : ""}`,
        status: tr("Status changed"),
        wait: Boolean(p.detail),
      };
    case "SessionBindingChanged":
      return { ...base, sessionId: e.entityId, description: `${nameOf(e.entityId)} · ${tr("session identity changed")}`, status: tr("Waiting for you to confirm"), wait: true };
    case "NativeSyncChanged":
      if (p.state==="observed") return null;
      return { ...base, sessionId:e.entityId, description:`${nameOf(e.entityId)} · ${tr("native record")}`,
        status:p.state==="restored"?tr("Read restored"):tr("Read interrupted"),wait:p.state!=="restored" };
    case "NativeEventObserved": {
      // Only what proves or breaks the link is worth a feed line; outputs live in the session's sync view.
      const sid = String(p.sessionId);
      if (p.kind === "input" && p.correlation !== "unknown")
        return { ...base, sessionId: sid, messageId: e.causalParentIds[0] ?? null, description: language() === "zh-CN" ? `在 ${nameOf(sid)} 的原生记录中找到这条消息` : `The message shows up in ${nameOf(sid)}'s own record`, status: p.correlation === "exact" ? tr("Confirmed") : tr("Inferred") };
      if (p.kind === "turn_failed") return { ...base, sessionId: sid, description: language() === "zh-CN" ? `${nameOf(sid)} 的回合未完成` : `${nameOf(sid)}'s turn did not finish`, status: tr("See details"), wait: true };
      return null;
    }
    case "ArtifactCreated":
      return { ...base, description: `${actorName} ${tr("shared")} ${p.name}`, status: `${tr("File")} v${p.version}` };
    case "SessionRegistered":
      return { ...base, sessionId: e.entityId, description: `${tr("Added")} ${nameOf(e.entityId)} · ${providerLabel(String(p.provider))} / ${hostLabel(String(p.host))}`, status: tr("Added") };
    case "SessionUpdated":
      return {
        ...base,
        sessionId: e.entityId,
        description: p.source === "native" ? language() === "zh-CN" ? `原生应用已改名为“${p.displayName}”` : `Renamed in its own app to “${p.displayName}”` : `${nameOf(e.entityId)} · ${tr("name or settings updated")}`,
        status: tr("Logged"),
      };
    case "RoomCreated":
      return { ...base, description: `${tr("New room")} “${p.title}”`, status: tr("Logged") };
    case "RoomRenamed":
      return { ...base, description: language() === "zh-CN" ? `房间从“${p.previous}”改名为“${p.title}”` : `Room renamed from “${p.previous}” to “${p.title}”`, status: tr("Logged") };
    case "MessageRevised":
      return { ...base, messageId: e.entityId, description: `${tr("Message edited to")} v${p.revision}`, status: tr("Undelivered copies use the new version") };
    default:
      return null;
  }
}
