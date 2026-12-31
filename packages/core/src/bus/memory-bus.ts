import { ArtifactCatalog, type ArtifactInput } from "./artifact-catalog.js";
import { NativeTimeline, type NativeArchive } from "./native-timeline.js";
import { DispatchQueue, waitingForWorkdir, type WorkdirSlot } from "./dispatch-queue.js";
import { deliveryBudget, rateWindow, traceUsage, type BudgetUsage, type DeliveryLookup } from "./budget-usage.js";
import type { DeliveryArchive } from "./delivery-log.js";
import { raisedTraceLimits, type RoomBudgets } from "../budgets.js";
import { DEFAULT_ROOM_DOCUMENT, defaultPolicy, prepareDocument, prepareRoomPolicy, type DocumentInput, type PolicyEdit } from "./room-policy.js";
import { MemoryMessages, type MessageLog } from "./message-log.js";
import { HistoryChanges } from "./history-changes.js";
import { ContextSnapshots } from "./context-snapshots.js";
import { admitSubmission } from "../admission.js";
import type { Provenance } from "../store/provenance.js";
import type { Submissions, SubmissionOutcome, RetryConsent } from "../store/submissions.js";
import { remember, put, type UnitOfWork } from "../unit-of-work.js";
import { compileContext, markedMessageIds, type ContextSnapshot } from "../context.js";
import { applyDeliveryTransition, budgetHold, isWriterBusyFailure, shouldHoldForConditions, type DeliveryTransition } from "../delivery.js";
import { acceptMessage } from "../messaging.js";
import type { KeelbayBusApi } from "../api.js";
import type { InjectResult, InvocationGuard, NativeReadResult, Readiness, VerifyResult } from "../adapter.js";
import type {
  Artifact,
  BusEvent,
  BusEventType,
  Conversation,
  Delivery,
  DeliveryReceipt,
  DeliveryState,
  ExpectedRecipient,
  HoldReason,
  Membership,
  Message,
  NativeEvent,
  Participant,
  PolicyDocument,
  ProofLevel,
  RoomPolicy,
  RoomTrustTopology,
  Session,
  SubmissionChannel,
  WakeMode,
} from "../types.js";

type ManualSubmission = { revision: number; previous: string | null; channel:SubmissionChannel; consent?: RetryConsent };

export type SessionRuntime = {
  execution: "idle" | "running" | "waiting_human" | "offline" | "unknown";
  writable: boolean;
  /** Last thing the host said about this state, e.g. why a native turn failed. */
  detail?: string;
};

export type InjectHook = (input: {
  session: Session;
  message: Message;
  delivery: Delivery;
  compiledQuery: string;
  snapshot: ContextSnapshot;
  allowed: InvocationGuard;
}) => Promise<
  /** `running`: the submission started a native turn; the session is busy until the host reports otherwise. */
  | { ok: true; nativeMessageId?: string; adapterId?: string; proof?: ProofLevel; running?: boolean }
  | Extract<InjectResult, { ok: false }>
>;

/** Adapter-side readiness of the recipient, checked right before a submission. */
export type ReadinessHook = (session: Session, channel?: SubmissionChannel) => Promise<Readiness>;

/** Hold reasons that only the adapter can lift; the daemon tick re-checks them. */
const ADAPTER_HOLD_REASONS: HoldReason[] = ["attached", "offline"];

// Only for a proven pre-start refusal. Ordinary readiness holds can lift
// immediately and an unresolved submission is never released by a timer.
const WRITER_RETRY_MS = [15_000, 30_000, 60_000] as const;

/** Read back an uncertain submission through the adapter that made it. */
export type VerifyHook = (input: { session: Session; message: Message; delivery: Delivery; frozenQuery?: string }) => Promise<VerifyResult>;

export class PolicyChanged extends Error {
  constructor() { super("stale_policy_revision"); }
}

export class RecipientsChanged extends Error {
  constructor() {
    super("Recipients changed. Check who will receive this message before sending again.");
  }
}

export type SendInput = {
    expectedRecipients?: ExpectedRecipient[];
    dispatch?: Message["dispatch"];
    turnRunId?: string;
    approvalBlocked?: Message["approvalBlocked"];
    acceptanceRef?: Message["acceptanceRef"];
    conversationId: string;
    senderId: string;
    target: Message["target"];
    text: string;
    artifactIds?: string[];
    /** Resolved for forwarded attachments or work instructions by the daemon. */
    sourceVersions?: string[];
    mentionParticipantIds?: string[];
    idempotencyKey: string;
    traceId?: string;
    causalParentIds?: string[];
    source?: Message["source"];
    isManualWake?: boolean;
};

export interface BusWriter {
  readonly isClosed: boolean;
  readonly nativeArchive?: NativeArchive;
  readonly messageArchive: MessageLog;
  readonly deliveryArchive?: DeliveryArchive;
  readonly provenance: Pick<Provenance, "prior" | "messageOrigins" | "inherit">;
  readonly submissions: Pick<Submissions, "claim" | "settle">;
  readContext?(id: string): ContextSnapshot | undefined;
  readContextCount?(): number;
  assertWriter(epoch?: string): void;
  isCurrentWriter(epoch?: string): boolean;
  command<T>(bus: MemoryBus, action: (tx: UnitOfWork) => T, scope?: "delivery"): T;
}

export type MemoryBusOptions = {
  admit?: (message: Message, delivery: Delivery) => boolean;
  writer?: BusWriter;
  channel?: (session: Session, requested?: SubmissionChannel) => SubmissionChannel | undefined;
  workspaceId?: string;
  inject?: InjectHook;
  verify?: VerifyHook;
  readiness?: ReadinessHook;
  /** Optional exclusive resource for automatic native resumes. The adapter still takes the OS lock. */
  workdir?: (session: Session) => WorkdirSlot | undefined;
  /** Optional DI predicate for low-frequency room-join trust boundary enforcement (`enterRoom` only). */
  isExternalReaderSession?: (session: Session) => boolean;
  now?: () => string;
};

export type RoomState = {
  paused: boolean;
  /** Auto rounds of the most recently active trace — what the room summary shows as `rounds/max`. */
  rounds: number;
  activeTraceId?: string;
  /** Bounded recent counts for readers and older writers. Enforcement reads the message log. */
  traceRounds: Record<string, number>;
  policyRevision: string;
};

const TRACE_ROUNDS_KEPT = 200;

type EventInput = {
  eventType: BusEventType;
  entityId: string;
  actorId?: string;
  conversationId?: string;
  traceId?: string;
  causalParentIds?: string[];
  payload?: BusEvent["payload"];
};

const DELIVERY_EVENT: Partial<Record<DeliveryState, BusEventType>> = {
  queued: "DeliveryQueued",
  held: "DeliveryHeld",
  dispatching: "DeliveryDispatching",
  submitted: "DeliverySubmitted",
  uncertain: "DeliveryUncertain",
  failed: "DeliveryFailed",
  cancelled: "DeliveryCancelled",
};

const EVENT_LIMIT = 5000;
const COLD_LOAD_TERMINAL_DELIVERIES = 500;
const HOT_RUNTIME_TERMINAL_DELIVERIES = 4096;
const COLD_DELIVERY_LRU = 512;
const COLD_BY_MESSAGE_LRU = 4096;
const COLD_RECEIPTS_LRU = 2048;

function isTerminalDeliveryState(state: DeliveryState): boolean {
  return state === "submitted" || state === "failed" || state === "cancelled";
}

function setLru<K, V>(map: Map<K, V>, key: K, value: V, limit: number) {
  map.delete(key);
  map.set(key, value);
  while (map.size > limit) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

/**
 * In-memory Bus for L2/L3 verification and local daemon.
 * SqliteSnapshotStore persists the same maps without changing the API.
 */
export class MemoryBus implements KeelbayBusApi {
  readonly workspaceId: string;
  private readonly now: () => string;
  private injectHook?: InjectHook;
  private verifyHook?: VerifyHook;
  private readinessHook?: ReadinessHook;
  private readonly admit?: MemoryBusOptions["admit"];
  private readonly writer?: BusWriter;
  private unit?: UnitOfWork;
  private readonly channel?: MemoryBusOptions["channel"];
  sessions = new Map<string, Session>();
  participants = new Map<string, Participant>();
  conversations = new Map<string, Conversation>();
  memberships: Membership[] = [];
  policies = new Map<string, RoomPolicy>();
  roomState = new Map<string, RoomState>();
  runtime = new Map<string, SessionRuntime>();
  private log: MessageLog;
  get messageCount() {
    return this.log.count();
  }
  /** Explicit whole-log export. Normal readers use a key, trace or page. */
  get messages(): Message[] {
    return Array.from(this.log.all());
  }
  usesMessages(log: MessageLog) {
    return this.log === log;
  }
  restoreMessages(source: MessageLog) {
    if (this.writer) {
      if (this.log !== source) throw Error("different_message_store");
    } else this.log = new MemoryMessages(source.all());
  }
  deliveries: Delivery[] = [];
  receipts: DeliveryReceipt[] = [];
  private readonly deliveryArchive?: DeliveryArchive;
  private submittedByConversation = new Map<string, number>();
  private hotCompleteMessages = new Set<string>();
  private hotReceiptDeliveries = new Set<string>();
  private coldDeliveryCache = new Map<string, Delivery>();
  private coldByMessageCache = new Map<string, Delivery[]>();
  private coldReceiptsCache = new Map<string, DeliveryReceipt[]>();
  private readonly deliveryLookup: DeliveryLookup = {
    get: (messageId: string) => this.deliveriesForMessage(messageId),
  };
  get deliveryCount(): number {
    if (!this.deliveryArchive) return this.deliveries.length;
    return this.deliveryArchive.count();
  }
  usesDeliveries(archive: DeliveryArchive): boolean {
    return this.deliveryArchive === archive;
  }
  restoreDeliveries(archive: DeliveryArchive) {
    this.clearColdDeliveryCaches();
    this.hotCompleteMessages.clear();
    this.hotReceiptDeliveries.clear();
    if (this.deliveryArchive === archive) {
      const hot = archive.hotDeliveries(COLD_LOAD_TERMINAL_DELIVERIES);
      this.deliveries = hot;
      for (const d of hot) this.hotReceiptDeliveries.add(d.id);
      this.receipts = archive.receiptsForDeliveries(hot.map((d) => d.id));
      this.submittedByConversation = archive.submittedCountsByConversation();
    } else {
      this.deliveries = archive.allDeliveries();
      this.receipts = archive.allReceipts();
      this.submittedByConversation.clear();
      for (const d of this.deliveries) {
        this.hotReceiptDeliveries.add(d.id);
        if (d.state === "submitted") {
          this.submittedByConversation.set(d.conversationId, (this.submittedByConversation.get(d.conversationId) ?? 0) + 1);
        }
      }
    }
  }
  private clearColdDeliveryCaches() {
    this.coldDeliveryCache.clear();
    this.coldByMessageCache.clear();
    this.coldReceiptsCache.clear();
  }
  private bumpSubmitted(conversationId: string, delta: number) {
    const next = Math.max(0, (this.submittedByConversation.get(conversationId) ?? 0) + delta);
    if (this.unit) put(this.unit, this.submittedByConversation, conversationId, next);
    else this.submittedByConversation.set(conversationId, next);
  }
  submittedCount(conversationId: string): number {
    return this.submittedByConversation.get(conversationId) ?? 0;
  }
  /** Active/non-terminal deliveries (`queued | held | dispatching | uncertain`) — always hot in RAM. */
  activeDeliveries(): Delivery[] {
    return this.deliveries.filter((d) => !isTerminalDeliveryState(d.state));
  }
  private promoteColdDelivery(delivery: Delivery): Delivery {
    const existing = this.deliveryById.get(delivery.id);
    if (existing) return existing;
    this.deliveries.push(delivery);
    this.indexDelivery(delivery);
    return delivery;
  }
  private trimHotDeliveries() {
    if (!this.deliveryArchive || this.deliveries.length <= HOT_RUNTIME_TERMINAL_DELIVERIES * 2) return;
    const terminals: Delivery[] = [];
    for (const d of this.deliveries) {
      if (isTerminalDeliveryState(d.state) && !this.dirtyDeliveries.has(d.id)) terminals.push(d);
    }
    const dropCount = Math.max(0, terminals.length - HOT_RUNTIME_TERMINAL_DELIVERIES);
    if (dropCount === 0) return;
    const droppedIds = new Set<string>();
    const droppedMsgs = new Set<string>();
    for (let i = 0; i < dropCount; i += 1) {
      const d = terminals[i]!;
      droppedIds.add(d.id);
      droppedMsgs.add(d.messageId);
      this.deliveryById.delete(d.id);
      this.hotReceiptDeliveries.delete(d.id);
      this.receiptsByDelivery.delete(d.id);
    }
    for (const msgId of droppedMsgs) {
      this.hotCompleteMessages.delete(msgId);
      const list = this.deliveriesByMessage.get(msgId);
      if (!list) continue;
      const remaining = list.filter((d) => !droppedIds.has(d.id));
      if (remaining.length) this.deliveriesByMessage.set(msgId, remaining);
      else this.deliveriesByMessage.delete(msgId);
    }
    // Filter in place-order so chronological `(accepted_seq, rowid)` ordering of `this.deliveries` is never scrambled.
    this.deliveries = this.deliveries.filter((d) => !droppedIds.has(d.id));
    this.receipts = this.receipts.filter((r) => !droppedIds.has(r.deliveryId));
  }
  policyDocuments = new Map<string, PolicyDocument>();
  readonly contextSnapshots: ContextSnapshots;
  private readonly files = new ArtifactCatalog();
  get artifacts() { return this.files.entries; }
  restoreArtifact(file: Artifact, locate?: (file: Readonly<Artifact>) => string) { this.files.restore(file, locate); }
  artifactSnapshot(revision?: number) { return this.files.snapshot(revision); }
  takeArtifacts(tx: UnitOfWork, full: boolean) { return this.files.take(tx, full); }
  private readonly timeline: NativeTimeline;
  get nativeEvents() { return this.timeline.events; }
  get nativeCheckpoints() { return this.timeline.checkpoints; }
  restoreNativeEvents(events: NativeEvent[]) { this.timeline.events = events; }
  events: BusEvent[] = [];
  private eventSeq = 0;
  private listeners = new Set<(event: BusEvent) => void>();
  private externalReaderSessionCheck?: (session: Session) => boolean;
  setExternalReaderSessionCheck(check: (session: Session) => boolean) {
    this.externalReaderSessionCheck = check;
  }
  private roomTrustDowngradeHook?: (tx: UnitOfWork, roomId: string, reason: string) => void;
  setRoomTrustDowngradeHook(hook: (tx: UnitOfWork, roomId: string, reason: string) => void) {
    this.roomTrustDowngradeHook = hook;
  }
  private roomExitTrustHook?: (tx: UnitOfWork, roomId: string, sessionId?: string) => void;
  setRoomExitTrustHook(hook: (tx: UnitOfWork, roomId: string, sessionId?: string) => void) {
    this.roomExitTrustHook = hook;
  }
  /** Purge/re-hold in-flight room deliveries (e.g. pre-downgrade UserCard contexts) inside an active transaction. */
  invalidateRoomInFlightDeliveries(tx: UnitOfWork, roomId: string) {
    tx.check();
    const state = this.roomState.get(roomId);
    if (state) {
      remember(tx, state);
      state.policyRevision = String(Number(state.policyRevision) + 1);
    }
    for (const delivery of this.deliveries) {
      if (delivery.conversationId !== roomId) continue;
      if (delivery.state === "queued") {
        this.applyTransition(delivery, { type: "hold", reason: "permission_changed" });
      } else if (delivery.state === "held" && delivery.reason !== "left_room" && delivery.reason !== "permission_changed") {
        remember(tx, delivery);
        delivery.reason = "permission_changed";
        this.emitDelivery(delivery);
      }
    }
  }
  /** Messages / deliveries changed since the store last persisted them. */
  readonly historyChanges = new HistoryChanges();
  private dirtyMessages = new Set<string>();
  private dirtyDeliveries = new Set<string>();
  /** Events not yet persisted; unlike `events`, never trimmed, so the EventLog on disk stays complete. */
  private unsavedEvents: BusEvent[] = [];
  /** Receipts not yet persisted; unlike hot `receipts`, never trimmed before commit. */
  private unsavedReceipts: DeliveryReceipt[] = [];
  private seqByConversation = new Map<string, number>();
  private messageVersions = new Map<string, number>();
  private deliveryById = new Map<string, Delivery>();
  private deliveriesByMessage = new Map<string, Delivery[]>();
  private receiptsByDelivery = new Map<string, DeliveryReceipt[]>();
  private readonly queue: DispatchQueue;

  constructor(options: MemoryBusOptions = {}) {
    this.workspaceId = options.workspaceId ?? "ws_local";
    this.now = options.now ?? (() => new Date().toISOString());
    this.injectHook = options.inject;
    this.verifyHook = options.verify;
    this.readinessHook = options.readiness;
    this.admit = options.admit;
    this.writer = options.writer;
    this.timeline = new NativeTimeline(this.now, this.writer?.nativeArchive);
    this.log = this.writer?.messageArchive ?? new MemoryMessages();
    this.deliveryArchive = this.writer?.deliveryArchive;
    this.contextSnapshots = new ContextSnapshots(
      this.writer?.readContext?.bind(this.writer),
      undefined,
      this.writer?.readContextCount?.bind(this.writer),
    );
    this.channel = options.channel;
    this.externalReaderSessionCheck = options.isExternalReaderSession;
    const workdir = options.workdir;
    this.queue = new DispatchQueue(workdir && (id => workdir(this.requireSession(id))));
  }

  private atomic<T>(action: () => T, scope?: "delivery"): T {
    return this.writer ? this.writer.command(this, action, scope) : action();
  }

  /** Only the synchronous writer may enter this scope. Keep the pending deltas, not a copy
   * of the full history. Rebuilding indexes is reserved for failed transactions. */
  change<T>(tx: UnitOfWork, action: (tx: UnitOfWork) => T): T {
    tx.check();
    if (this.unit) throw new Error("nested_bus_change");
    const deliveryCount = this.deliveries.length;
    const receiptCount = this.receipts.length,
      seq = this.eventSeq;
    const dirtyMessages = new Set(this.dirtyMessages),
      dirtyDeliveries = new Set(this.dirtyDeliveries);
    const pending = this.unsavedEvents.slice();
    const pendingReceipts = this.unsavedReceipts.slice();
    this.timeline.guard(tx);
    const memberCount = this.memberships.length;
    tx.rollback(() => {
      this.memberships.length = memberCount;
      this.deliveries.length = deliveryCount;
      this.receipts.length = receiptCount;
      this.dirtyMessages = dirtyMessages;
      this.dirtyDeliveries = dirtyDeliveries;
      this.unsavedEvents = pending;
      this.unsavedReceipts = pendingReceipts;
      this.clearColdDeliveryCaches();
      this.restoreIndexes(seq, false);
    });
    if (this.deliveryArchive) {
      tx.afterCommit(() => this.trimHotDeliveries());
    }
    this.unit = tx;
    try {
      return action(tx);
    } finally {
      this.unit = undefined;
    }
  }

  moduleChanged(module: string, entityId: string, conversationId?: string) {
    this.emit({ eventType: "ModuleChanged", entityId, conversationId, payload: { module } });
  }

  /** Recover already accepted intents through the ordinary queue and its admission checks. */
  resumePending(match: (message: Message) => boolean) {
    return this.reevaluate(
      (d) => {
        if (d.state !== "queued" && d.reason !== "permission_changed") return false;
        const message = this.getMessage(d.messageId);
        return !!message && match(message);
      },
      ["permission_changed"],
    );
  }

  async flushPending(messageIds: string[], wait: "all" | "local" = "all") {
    const pending = messageIds.flatMap(id => this.deliveriesForMessage(id));
    this.releaseHolds(pending, ["permission_changed"]);
    const ready = pending.filter(d => d.state === "queued");
    if (!ready.length) return;
    // A receipt for an already committed command need not wait for the
    // host to start. This affects waiting only. The same queue reserves the
    // batch in order and rechecks the actual channel and grants at T2.
    const defer = wait === "local" && ready.some(d => {
      const session = this.sessions.get(d.recipientSessionId);
      return session && this.channel?.(session) === "headless_resume";
    });
    const wake = this.flushDeliveries(ready.map(d => d.id));
    if (!defer) return wake;
    // T1 is durable. A failed wake remains eligible for ordinary recovery.
    void wake.catch(() => {});
    return "pending" as const;
  }

  getMessage(id: string): Message | undefined {
    return this.log.get(id);
  }

  /** Indexed trace lookup via `messages_by_trace` (avoids full-table scan across 100k+ messages). */
  messagesForTrace(traceId: string): Message[] {
    return this.log.traceAll(traceId);
  }

  artifactFor(id: string, destination?: string) {
    return this.files.lookup(id, destination);
  }

  messageArtifact(message: Message, id: string) {
    return this.files.linked(message, id);
  }

  messageAttachments(message: Message) {
    return this.files.receipts(message);
  }

  latestWithFiles(conversationId: string) {
    return this.log.withFiles(conversationId);
  }

  *messagesWithArtifact(id: string) {
    for (const m of this.log.withFiles()) {
      if (this.files.linked(m, id)) yield m;
    }
  }

  getDelivery(id: string): Delivery | undefined {
    const hot = this.deliveryById.get(id);
    if (hot || !this.deliveryArchive) return hot;
    const cached = this.coldDeliveryCache.get(id);
    if (cached) {
      setLru(this.coldDeliveryCache, id, cached, COLD_DELIVERY_LRU);
      return cached;
    }
    const cold = this.deliveryArchive.getDelivery(id);
    if (cold) setLru(this.coldDeliveryCache, id, cold, COLD_DELIVERY_LRU);
    return cold;
  }

  // These stamps may conservatively invalidate a row on rollback. They
  // never publish an uncommitted value or participate in business decisions.
  private changedMessage(message: Message) {
    // Freeze the actual ordering within a millisecond. A later read must
    // not contaminate an earlier message just because the timestamps tie.
    const author = this.participants.get(message.senderId)?.sessionId;
    if (author && !message.dispatch && this.writer)
      message.derivedFrom = [
        ...new Set([
          ...(message.derivedFrom ?? []),
          ...this.writer.provenance.prior(author, message.senderBindingEpoch ?? 1),
        ]),
      ];
    this.log.put(this.unit, message);
    this.bumpMessageVersion(message.conversationId, 1);
    this.dirtyMessages.add(message.id);
    this.historyChanges.touch(message.id);
  }

  private changedDelivery(delivery: Delivery) {
    this.queue.track(delivery);
    this.dirtyDeliveries.add(delivery.id);
    this.coldDeliveryCache.delete(delivery.id);
    this.coldByMessageCache.delete(delivery.messageId);
    this.historyChanges.touch(delivery.messageId);
  }

  private bumpMessageVersion(room: string, delta: number) {
    const version = this.messageVersion(room) + delta;
    if (this.unit) put(this.unit, this.messageVersions, room, version);
    else this.messageVersions.set(room, version);
  }

  private indexDelivery(delivery: Delivery) {
    this.deliveryById.set(delivery.id, delivery);
    push(this.deliveriesByMessage, delivery.messageId, delivery);
  }

  // ── events ────────────────────────────────────────────────────────────

  onEvent(listener: (event: BusEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  listEvents(input: { conversationId?: string; sinceSeq?: number } = {}): BusEvent[] {
    return this.events.filter(
      (e) =>
        (!input.conversationId || e.conversationId === input.conversationId) &&
        (input.sinceSeq === undefined || e.seq > input.sinceSeq),
    );
  }

  private emit(input: EventInput) {
    this.eventSeq += 1;
    const event: BusEvent = {
      id: `evt_${this.eventSeq}`,
      workspaceId: this.workspaceId,
      conversationId: input.conversationId,
      seq: this.eventSeq,
      eventType: input.eventType,
      entityId: input.entityId,
      actorId: input.actorId ?? "system",
      traceId: input.traceId,
      causalParentIds: input.causalParentIds ?? [],
      serverTime: this.now(),
      payloadVersion: 1,
      payload: input.payload ?? {},
    };
    this.unsavedEvents.push(event);
    if (this.unit) this.unit.afterCommit(() => this.publish(event));
    else this.publish(event);
  }

  private publish(event: BusEvent) {
    this.events.push(event);
    if (this.events.length > EVENT_LIMIT) this.events.splice(0, this.events.length - EVENT_LIMIT);
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // listener failures must not break bus transitions
      }
    }
  }

  /** Return a change set the store could not persist, so the next save retries it. */
  markDirty(changed: { messages: string[]; deliveries: string[]; events?: BusEvent[]; nativeEvents?: NativeEvent[] }) {
    for (const id of changed.messages) this.dirtyMessages.add(id);
    for (const id of changed.deliveries) this.dirtyDeliveries.add(id);
    if (changed.events?.length) this.unsavedEvents = [...changed.events, ...this.unsavedEvents];
    if (changed.nativeEvents?.length) this.timeline.markDirty(changed.nativeEvents);
  }

  takeUnsavedReceipts(fullPass = false): DeliveryReceipt[] {
    if (fullPass) {
      this.unsavedReceipts = [];
      return this.receipts;
    }
    const pending = this.unsavedReceipts;
    this.unsavedReceipts = [];
    return pending;
  }

  restoreUnsavedReceipts(receipts: DeliveryReceipt[]) {
    if (receipts.length) this.unsavedReceipts = [...receipts, ...this.unsavedReceipts];
  }

  /**
   * Rebuild derived indexes after hydrating maps from persistent storage.
   * `lastEventSeq` continues numbering after events that were persisted but not loaded into memory.
   */
  restoreIndexes(lastEventSeq = 0, recover = true) {
    // Failed commands have already undone their sequence and version
    // changes. Only hydration needs a full summary of stored messages.
    if (recover) {
      this.seqByConversation.clear();
      this.messageVersions.clear();
      for (const row of this.log.stats()) {
        this.seqByConversation.set(row.room, row.seq);
        this.messageVersions.set(row.room, row.version);
      }
    }
    this.queue.restore(this.deliveries);
    this.deliveryById.clear();
    this.deliveriesByMessage.clear();
    for (const delivery of this.deliveries) this.indexDelivery(delivery);
    this.receiptsByDelivery.clear();
    for (const receipt of this.receipts) push(this.receiptsByDelivery, receipt.deliveryId, receipt);
    if (!this.deliveryArchive) {
      this.submittedByConversation.clear();
      for (const delivery of this.deliveries) {
        if (delivery.state === "submitted") {
          this.submittedByConversation.set(
            delivery.conversationId,
            (this.submittedByConversation.get(delivery.conversationId) ?? 0) + 1,
          );
        }
      }
    }
    this.clearColdDeliveryCaches();
    if (recover) this.timeline.reindex();
    this.eventSeq = this.events.reduce((max, e) => Math.max(max, e.seq), lastEventSeq);
    for (const state of this.roomState.values()) state.traceRounds ??= {};
    if (!recover) return;
    // A save while an adapter was absent can leave writable=false on disk.
    // The current channel resolver owns availability in both directions.
    // It checks native opt-in on this binding and excludes read-only seats.
    if (this.channel)
      for (const session of this.sessions.values())
        this.requireRuntime(session.id).writable = !!this.channel(session);
    // A delivery still `dispatching` was interrupted mid-submit: whether it landed is unknown.
    for (const delivery of this.deliveries) {
      if (delivery.state === "dispatching") this.applyTransition(delivery, { type: "uncertain" });
    }
  }

  /** Hand the changed message / delivery ids to the store and start a new change set. */
  takeDirty(): { messages: string[]; deliveries: string[]; events: BusEvent[]; nativeEvents: NativeEvent[] } {
    const changed = {
      messages: [...this.dirtyMessages],
      deliveries: [...this.dirtyDeliveries],
      events: this.unsavedEvents,
      nativeEvents: this.timeline.takeDirty(),
    };
    this.dirtyMessages.clear();
    this.dirtyDeliveries.clear();
    this.unsavedEvents = [];
    return changed;
  }

  // ── policy documents ──────────────────────────────────────────────────

  private storeDocument(doc: PolicyDocument) {
    const key = `${doc.scope}:${doc.id}`;
    if (this.unit) put(this.unit, this.policyDocuments, key, doc);
    else this.policyDocuments.set(key, doc);
    this.emit({
      eventType: "PolicyPublished",
      entityId: key,
      actorId: doc.updatedBy,
      conversationId: doc.scope === "room" ? doc.id : undefined,
      payload: { scope: doc.scope, revision: doc.publishedRevision, hash: doc.hash },
    });
  }

  publishPolicy(input: DocumentInput & { scope: "global" | "workspace"; expectedRevision?: number }): PolicyDocument {
    const { expectedRevision, ...edit } = input;
    const existing = this.getPolicyDocument(edit.scope, edit.id);
    if (expectedRevision !== undefined && expectedRevision !== (existing?.publishedRevision ?? 0)) throw new PolicyChanged();
    const { document } = prepareDocument(edit, existing, this.now());
    this.atomic(() => this.storeDocument(document));
    return structuredClone(document);
  }

  async publishRoomPolicy(input: { conversationId: string; markdown: string; updatedBy: string;
    budgets?: Partial<RoomBudgets>; expectedRevision?: number }) {
    const { policy, document } = await this.editRoomPolicy({
      conversationId: input.conversationId, actorId: input.updatedBy, markdown: input.markdown,
      budgets: input.budgets, expectedRevision: input.expectedRevision,
    });
    return { policy, document: document! };
  }

  private async editRoomPolicy(input: PolicyEdit & { expectedRevision?: number }) {
    const { conversationId, actorId, expectedRevision } = input;
    // A draft sees one revision for the rules and live limits together.
    if (expectedRevision !== undefined &&
        expectedRevision !== Number(this.requireRoomState(conversationId).policyRevision)) throw new PolicyChanged();
    const current = this.requirePolicy(conversationId);
    const { policy, document } = prepareRoomPolicy(
      current, input, this.getPolicyDocument("room", conversationId), this.now(),
      this.memberships.filter(m => m.conversationId === conversationId),
      ref => this.resolveMember(conversationId, ref),
    );
    const changed = Object.entries(policy).some(([key, value]) => current[key as keyof RoomPolicy] !== value);
    if (!changed && !document) return { policy, document };
    const releasable: HoldReason[] = [];
    if (document || policy.maxContextBytes > current.maxContextBytes) releasable.push("context_too_large");
    releasable.push(...raisedTraceLimits(current, policy));
    if (!rateWindow(this.log, policy, this.now()).reopensAt) releasable.push("budget");
    this.atomic(() => {
      remember(this.unit, current);
      remember(this.unit, this.requireRoomState(conversationId));
      Object.assign(current, policy);
      this.bumpPolicyRevision(conversationId);
      if (document) {
        const conversation = this.requireConversation(conversationId);
        remember(this.unit, conversation);
        conversation.policyDocumentId = document.id;
        this.storeDocument(document);
      }
      if (changed) this.emit({
        eventType: "RoomPolicyChanged", entityId: conversationId, actorId, conversationId,
        payload: { ...policy, coordinatorParticipantId: policy.coordinatorParticipantId ?? null },
      });
    });
    // Recompile after commit: released recipients must see the new guidance.
    await this.reevaluate(d => d.conversationId === conversationId, releasable);
    return { policy, document: document && structuredClone(document) };
  }

  getPolicyDocument(scope: PolicyDocument["scope"], id: string): PolicyDocument | undefined {
    return this.policyDocuments.get(`${scope}:${id}`);
  }

  // ── sessions ──────────────────────────────────────────────────────────

  registerSession(input: {
    session: Omit<Session, "workspaceId"> & { workspaceId?: string };
    participantId?: string;
    runtime?: Partial<SessionRuntime>;
  }): { session: Session; participant: Participant } {
    const session: Session = {
      ...input.session,
      workspaceId: input.session.workspaceId ?? this.workspaceId,
      bindingEpoch: input.session.bindingEpoch ?? 1,
    };
    const assign = <T>(map: Map<string, T>, key: string, value: T) =>
      this.unit ? put(this.unit, map, key, value) : map.set(key, value);
    assign(this.sessions, session.id, session);
    const participantId = input.participantId ?? `part_${session.id}`;
    const participant: Participant = {
      id: participantId,
      workspaceId: this.workspaceId,
      kind: "agent",
      sessionId: session.id,
    };
    assign(this.participants, participantId, participant);
    assign(this.runtime, session.id, {
      execution: input.runtime?.execution ?? "idle",
      writable: input.runtime?.writable ?? (!this.channel || !!this.channel(session)),
    });
    this.emit({
      eventType: "SessionRegistered",
      entityId: session.id,
      actorId: "user",
      payload: {
        provider: session.provider,
        host: session.host,
        nativeIdentity: session.nativeIdentity,
      },
    });
    return { session, participant };
  }

  setNativeResume(sessionId: string, epoch: number, revision: number, enabled: boolean) {
    return this.atomic(() => {
      const session = this.requireSession(sessionId);
      if (session.archivedAt || epoch !== (session.bindingEpoch ?? 1) ||
          revision !== (session.nativeResume?.revision ?? 0) || !!session.nativeResume?.enabled === enabled) return;
      const runtime = this.requireRuntime(sessionId);
      remember(this.unit, session);
      remember(this.unit, runtime);
      session.nativeResume = { enabled, revision: revision + 1 };
      runtime.writable = !!this.channel?.(session);
      this.emit({ eventType: "SessionUpdated", entityId: sessionId, actorId: "user", payload: { nativeResume: enabled } });
      return { ...session.nativeResume };
    });
  }

  updateSession(input: { sessionId: string; displayName?: string; alias?: string; archived?: boolean }): Session {
    if (this.writer && !this.unit) return this.atomic(() => this.updateSession(input));
    const session = this.requireSession(input.sessionId);
    remember(this.unit, session);
    if (input.displayName !== undefined) {
      const name = input.displayName.trim();
      if (!name) throw new Error("displayName required");
      session.displayName = name;
    }
    if (input.alias !== undefined) {
      const alias = input.alias.trim();
      if (!/^[\w-]{1,32}$/.test(alias)) throw new Error("alias must be 1-32 word characters");
      const taken = [...this.sessions.values()].some((s) => s.id !== session.id && s.alias === alias);
      if (taken) throw new Error(`alias already used: ${alias}`);
      session.alias = alias;
    }
    if (input.archived !== undefined && input.archived !== !!session.archivedAt) {
      session.archivedAt = input.archived ? this.now() : undefined;
      if (input.archived) {
        if (session.nativeResume) {
          delete session.nativeResume;
          const runtime = this.requireRuntime(session.id);
          remember(this.unit, runtime);
          runtime.writable = !!this.channel?.(session);
        }
        session.bindingEpoch = (session.bindingEpoch ?? 1) + 1;
        this.timeline.reset(session.id, this.unit);
      }
    }
    this.emit({
      eventType: "SessionUpdated",
      entityId: session.id,
      actorId: "user",
      payload: {
        displayName: session.displayName,
        alias: session.alias,
        archived: Boolean(session.archivedAt),
      },
    });
    return structuredClone(session);
  }

  /**
   * Point the session at another native identity / adapter. The binding epoch moves on, so
   * deliveries accepted under the old binding are held (`identity_changed`) until confirmed.
   */
  rebindSession(input: { sessionId: string; nativeIdentity?: string; adapterId?: string; workdir?: string }): Session {
    if (this.writer && !this.unit) return this.atomic(() => this.rebindSession(input));
    const session = this.requireSession(input.sessionId);
    remember(this.unit, session);
    remember(this.unit, this.requireRuntime(session.id));
    const next = {
      nativeIdentity: input.nativeIdentity ?? session.nativeIdentity,
      adapterId: input.adapterId ?? session.adapterId,
      workdir: input.workdir ?? session.workdir,
    };
    if (
      next.nativeIdentity === session.nativeIdentity &&
      next.adapterId === session.adapterId &&
      next.workdir === session.workdir
    )
      return structuredClone(session);
    const accessChanged = next.adapterId !== session.adapterId || !!session.nativeResume;
    Object.assign(session, next);
    delete session.nativeResume;
    if (accessChanged && this.channel) this.requireRuntime(session.id).writable = !!this.channel(session);
    session.bindingEpoch = (session.bindingEpoch ?? 1) + 1;
    this.timeline.reset(session.id, this.unit);
    this.emit({
      eventType: "SessionBindingChanged",
      entityId: session.id,
      actorId: "user",
      payload: {
        nativeIdentity: session.nativeIdentity,
        adapterId: session.adapterId ?? null,
        epoch: session.bindingEpoch,
      },
    });
    for (const delivery of this.deliveries) {
      if (delivery.recipientSessionId === session.id && delivery.state === "queued")
        this.transition(delivery, { type: "hold", reason: "identity_changed" });
    }
    return structuredClone(session);
  }

  /** The user confirmed the current binding: deliveries held for an identity change go out under it. */
  async confirmBinding(sessionId: string): Promise<Delivery[]> {
    const session = this.requireSession(sessionId);
    const eligible = this.queue.select(d => d.recipientSessionId === sessionId &&
      d.state === "held" && d.reason === "identity_changed" && !d.submissionId);
    if (eligible.length) this.atomic(() => {
      for (const delivery of eligible) {
        remember(this.unit, delivery);
        delivery.bindingEpoch = session.bindingEpoch ?? 1;
        this.transition(delivery, { type: "release" });
      }
    }, "delivery");
    return this.reevaluate(d => d.recipientSessionId === sessionId, []);
  }

  setSessionExecution(sessionId: string, execution: SessionRuntime["execution"], detail?: string): void {
    const runtime = this.requireRuntime(sessionId);
    if (runtime.execution === execution && runtime.detail === detail) return;
    if (this.writer && !this.unit) return this.atomic(() => this.setSessionExecution(sessionId, execution, detail));
    remember(this.unit, runtime);
    runtime.execution = execution;
    runtime.detail = detail;
    this.emit({
      eventType: "SessionExecutionChanged",
      entityId: sessionId,
      payload: { execution, detail: detail ?? null },
    });
  }

  async setCommunicationEnabled(sessionId: string, enabled: boolean): Promise<Delivery[]> {
    const session = this.requireSession(sessionId);
    this.atomic(() => {
      remember(this.unit, session);
      session.communicationEnabled = enabled;
      this.emit({
        eventType: "SessionCommunicationChanged",
        entityId: sessionId,
        actorId: "user",
        payload: { enabled },
      });
    });
    if (!enabled) return [];
    return this.reevaluate((d) => d.recipientSessionId === sessionId, ["disabled"]);
  }

  /** Mark session ready/idle and dispatch its inbox in order. */
  async markSessionReady(sessionId: string, detail?: string): Promise<Delivery[]> {
    this.setSessionExecution(sessionId, "idle", detail);
    // Merge the returning session's queued input with earlier directory waiters.
    const key = this.queue.directory?.(sessionId)?.key;
    const pending = await this.reevaluate(
      (d) => d.recipientSessionId === sessionId || (!!key && this.queue.inDirectory(d, key)),
      ["busy", "offline", "workdir_busy"],
    );
    await this.releaseSeats(sessionId);
    return pending.filter(d => d.recipientSessionId === sessionId);
  }

  /** Host-reported execution change; leaving `running` frees an automatic activity seat. */
  async reportExecution(
    sessionId: string,
    execution: SessionRuntime["execution"],
    detail?: string,
  ): Promise<Delivery[]> {
    if (execution === "idle") return this.markSessionReady(sessionId, detail);
    this.setSessionExecution(sessionId, execution, detail);
    if (execution !== "running") await this.releaseSeats(sessionId);
    return [];
  }

  /** Withdraw a delivery that has not been submitted yet. */
  cancelDelivery(input: { deliveryId: string; actorId: string }): Delivery {
    const delivery = this.deliveryById.get(input.deliveryId);
    if (!delivery) throw new Error(`delivery not found: ${input.deliveryId}`);
    if (!this.transition(delivery, { type: "cancel", reason: "cancelled_by_user" }))
      throw new Error(`delivery is ${delivery.state}; only queued or held deliveries can be cancelled`);
    return structuredClone(delivery);
  }

  /**
   * Historical Failed rows from before writer-busy was Held. Dismiss them as cancelled(attached)
   * so the timeline stops looking like a permanent graveyard; do not re-queue (would re-send).
   */
  healWriterBusyFailures(): number {
    return this.atomic(() => {
      let healed = 0;
      const candidates: Delivery[] = [];
      if (this.deliveryArchive) {
        const seen = new Set<string>();
        // Preserve chronological SQLite `(accepted_seq, rowid)` order across cold + hot failed rows.
        for (const row of this.deliveryArchive.failedDeliveries()) {
          const live = this.deliveryById.get(row.id) ?? row;
          if (live.state === "failed" && !seen.has(live.id)) {
            seen.add(live.id);
            candidates.push(live);
          }
        }
        for (const d of this.deliveries) {
          if (d.state === "failed" && !seen.has(d.id)) {
            seen.add(d.id);
            candidates.push(d);
          }
        }
      } else {
        for (const d of this.deliveries) if (d.state === "failed") candidates.push(d);
      }
      for (const raw of candidates) {
        if (!isWriterBusyFailure(raw.reason) && !isWriterBusyFailure(raw.detail)) continue;
        const delivery = this.deliveryById.has(raw.id) ? raw : this.promoteColdDelivery(raw);
        if (
          this.transition(delivery, {
            type: "cancel",
            reason: "attached",
            detail: "earlier attempt while another client held the writer",
          })
        )
          healed += 1;
      }
      return healed;
    });
  }

  /**
   * Store records read from a session's native transcript. An input that carries a Keelbay message
   * id is the native proof of that submission (`native_confirmed`, and it settles an uncertain
   * delivery); outputs after it are that turn's reply, an inferred relation.
   */
  recordNativeRead(sessionId: string, adapterId: string, read: NativeReadResult): NativeEvent[] {
    const session = this.requireSession(sessionId);
    const previous = this.nativeCheckpoints.get(sessionId);
    if (
      previous &&
      previous.source === read.source &&
      previous.version === read.version &&
      previous.cursor === read.cursor &&
      previous.progress === read.progress &&
      previous.length === read.length &&
      !read.reset &&
      !read.observations.length &&
      !previous.error &&
      (!read.title || read.title === session.nativeTitle)
    )
      return [];
    return this.atomic(() => this.importNative(session, adapterId, read));
  }

  private importNative(session: Session, adapterId: string, read: NativeReadResult) {
    const sessionId = session.id;
    const { added, sync } = this.timeline.record(session, adapterId, read, this.unit, {
      match: input => this.deliveryForNativeInput(sessionId, input),
      confirm: (delivery, event) => this.confirmNatively(delivery, event),
      observed: event => this.observeNativeEvent(session, event),
    });
    if (sync) this.syncChanged(sessionId, sync);
    if (read.title) this.observeNativeTitle(sessionId, read.title);
    return added;
  }

  private observeNativeEvent(session: Session, event: NativeEvent) {
    const sessionId = session.id;
    const message = event.correlatedMessageId ? this.getMessage(event.correlatedMessageId) : undefined;
    this.emit({
      eventType: "NativeEventObserved",
      entityId: event.id,
      actorId: this.participantForSession(sessionId).id,
      conversationId: message?.conversationId,
      traceId: message?.traceId,
      causalParentIds: message ? [message.id] : [],
      payload: {
        sessionId,
        kind: event.kind,
        correlation: event.correlation,
        deliveryId: event.correlatedDeliveryId ?? null,
      },
    });
    // The turn answered in its own transcript without keelbay_send — still show it in Keelbay chat.
    if (
      event.kind === "output" &&
      event.correlation === "inferred" &&
      event.correlatedMessageId &&
      event.text.trim()
    ) {
      this.ingestNativeReply(session, event);
    }
  }

  /**
   * The native title changed since Keelbay last saw or wrote it: the session was renamed in its own
   * app or CLI, so Keelbay follows. The first reading only records it, never overriding a name.
   */
  private observeNativeTitle(sessionId: string, title: string) {
    const session = this.requireSession(sessionId);
    const name = title.trim();
    if (!name || name === session.nativeTitle) return;
    remember(this.unit, session);
    const seenBefore = session.nativeTitle !== undefined;
    session.nativeTitle = name;
    if (!seenBefore || name === session.displayName) return;
    session.displayName = name;
    this.emit({
      eventType: "SessionUpdated",
      entityId: session.id,
      actorId: this.participantForSession(session.id).id,
      payload: { displayName: name, alias: session.alias, archived: Boolean(session.archivedAt), source: "native" },
    });
  }

  /** Keelbay wrote this title to the native session; reading it back is not a rename there. */
  markNativeTitle(sessionId: string, title: string) {
    this.requireSession(sessionId).nativeTitle = title;
  }

  private syncChanged(sessionId: string, state: "observed" | "interrupted" | "restored") {
    this.emit({ eventType: "NativeSyncChanged", entityId: sessionId, payload: { state } });
  }

  /** Keep the last successful cursor. Identical failures do not produce
   * repeated writes, global refreshes or misleading delivery receipts. */
  recordNativeReadError(sessionId: string, source: string, error: string) {
    if (this.nativeCheckpoints.get(sessionId)?.error === error) return;
    this.atomic(() => {
      this.timeline.interrupt(sessionId, source, error, this.unit);
      this.syncChanged(sessionId, "interrupted");
    });
  }

  private nativeEvent(id: string) {
    return this.timeline.get(id);
  }

  // A DM mirrored from the native timeline is only as complete as its
  // source. An older event may have left the in-memory history window.
  incompleteNativeReply(message: Message) {
    if (!message.nativeReplyId) return false;
    const source = this.nativeEvent(message.nativeReplyId);
    return !source || !!source.clipped;
  }

  listNativeEvents(sessionId: string, limit = 200): NativeEvent[] {
    const epoch = this.sessions.get(sessionId)?.bindingEpoch ?? 1;
    return this.timeline.list(sessionId, epoch, limit);
  }

  /** The submitted (or unconfirmed) delivery to this session of a message the native input names. */
  private deliveryForNativeInput(sessionId: string, text: string): Delivery | undefined {
    for (const messageId of markedMessageIds(text).reverse()) {
      const delivery = findLast(
        this.deliveriesForMessage(messageId),
        (d) =>
          d.recipientSessionId === sessionId &&
          (d.bindingEpoch ?? 1) === (this.sessions.get(sessionId)?.bindingEpoch ?? 1) &&
          this.contextSnapshots.get(d.id)?.query === text &&
          ["submitted", "uncertain", "dispatching"].includes(d.state),
      );
      if (delivery) return delivery;
    }
    return undefined;
  }

  private confirmNatively(delivery: Delivery, event: NativeEvent) {
    if (this.hasReceipt(delivery.id, "native_confirmed")) return;
    this.addReceipt({
      deliveryId: delivery.id,
      proofLevel: "native_confirmed",
      adapterId: event.adapterId,
      bindingEpoch: delivery.bindingEpoch ?? 1,
      nativeMessageId: event.nativeEventId,
      observedAt: this.now(),
    });
    if (delivery.state === "uncertain") {
      if (!delivery.overrideOf) this.settle(delivery, "confirmed", event.nativeEventId);
      this.transition(delivery, { type: "confirm" });
    }
  }

  /** Verification is read-only. Match evidence to an exact delivery again at settlement. */
  async evidenceFor(delivery: Delivery) {
    const session = this.sessions.get(delivery.recipientSessionId);
    const message = this.getMessage(delivery.messageId);
    const snapshot = this.contextSnapshots.get(delivery.id);
    if (
      !session ||
      !message ||
      !snapshot ||
      !this.verifyHook ||
      session.archivedAt ||
      !session.communicationEnabled ||
      delivery.state !== "uncertain" ||
      (session.bindingEpoch ?? 1) !== (delivery.bindingEpoch ?? 1) ||
      snapshot.revisions.message !== delivery.messageRevision ||
      snapshot.hash !== delivery.compiledContextHash
    )
      return;
    const submission = delivery.submissionId;
    try {
      const request = structuredClone(delivery);
      let result = await this.verifyHook({
        session: structuredClone(session),
        message: structuredClone(message),
        delivery: request,
        frozenQuery: snapshot.query,
      });
      let matched = submission;
      if (result.status !== "present" && request.overrideOf &&
          (request.channel === "ide_queue" || request.channel === "file_inbox")) {
        matched = request.overrideOf;
        result = await this.verifyHook({
          session: structuredClone(session),
          message: structuredClone(message),
          delivery: { ...request, submissionId: matched },
          frozenQuery: snapshot.query,
        });
      }
      // A missing file, transcript gap or legacy "absent" never rules out an external effect.
      if (result.status === "present") {
        if (result.submissionId !== undefined && result.submissionId !== matched) return;
        return {
          deliveryId: delivery.id,
          submission: matched,
          exact: result.submissionId !== undefined,
          epoch: request.bindingEpoch,
          proof: result.proof,
          nativeMessageId: result.nativeMessageId,
        };
      }
    } catch {
      /* a verifier outage is inconclusive */
    }
  }

  confirmEvidence(delivery: Delivery, evidence: Awaited<ReturnType<MemoryBus["evidenceFor"]>>) {
    if (this.writer && !this.unit) throw new Error("confirmation_outside_transaction");
    const session = this.sessions.get(delivery.recipientSessionId);
    if (
      !evidence ||
      evidence.deliveryId !== delivery.id ||
      !session ||
      !session.communicationEnabled ||
      session.archivedAt ||
      (evidence.epoch ?? 1) !== (session.bindingEpoch ?? 1)
    )
      return false;
    const late = !!delivery.overrideOf && evidence.submission === delivery.overrideOf;
    if (!late && (delivery.state !== "uncertain" || evidence.submission !== delivery.submissionId)) return false;
    // Two possible senders of the same payload: only an exact host operation ID
    // can identify the submission. A transcript still proves the logical delivery.
    if (!delivery.overrideOf || evidence.exact)
      this.settle({ ...delivery, submissionId: evidence.submission }, "confirmed", evidence.nativeMessageId);
    if (
      this.receiptsForDelivery(delivery.id).some(
        (r) => r.nativeMessageId === evidence.nativeMessageId && r.proofLevel === (evidence.proof ?? "submitted"),
      )
    )
      return false;
    this.addReceipt({
      deliveryId: delivery.id,
      proofLevel: evidence.proof ?? "submitted",
      adapterId: "readback",
      bindingEpoch: delivery.bindingEpoch ?? 1,
      nativeMessageId: evidence.nativeMessageId,
      observedAt: this.now(),
    });
    if (delivery.state === "dispatching") return this.transition(delivery, { type: "submitted" });
    if (delivery.state === "submitted") return true;
    return this.transition(delivery, { type: "confirm" });
  }

  async reconcileUncertain(): Promise<boolean> {
    let changed = false;
    for (const delivery of this.deliveries.filter((d) => d.state === "uncertain")) {
      const proof = await this.evidenceFor(delivery);
      if (this.writer?.isClosed) break;
      if (proof && this.atomic(() => this.confirmEvidence(delivery, proof))) changed = true;
    }
    return changed;
  }

  private releasedRooms(sessionId: string) {
    if (this.queue.busy(sessionId) || this.runtime.get(sessionId)?.execution === "running") return [];
    return this.activeRoomsForSession(sessionId).map(room => room.id);
  }

  private async releaseSeats(sessionId: string) {
    const waiting = this.queue.wake(this.releasedRooms(sessionId));
    if (waiting.length) await this.flushDeliveries(waiting);
  }

  /**
   * Time-driven recovery, called periodically by the daemon: rate-limited deliveries are released
   * once their room's one-minute window has room again. Returns whether anything changed.
   */
  async tick(): Promise<boolean> {
    let changed = await this.reconcileUncertain();
    for (const [conversationId, policy] of this.policies) {
      const waiting = this.queue.has(
        (d) => d.conversationId === conversationId && d.state === "held" && d.reason === "budget",
      );
      if (this.writer?.isClosed) return changed;
      if (!waiting || rateWindow(this.log, policy, this.now()).reopensAt) continue;
      await this.reevaluate((d) => d.conversationId === conversationId && d.reason === "budget", ["budget"]);
      changed = true;
    }
    if (await this.resumeWorkdir()) changed = true;
    if (!this.writer?.isClosed && await this.recheckAdapterHolds()) changed = true;
    return changed;
  }

  hasWorkdirWaiters(key: string) {
    return this.queue.has(d => waitingForWorkdir(d) && this.queue.inDirectory(d, key));
  }

  /** A crash between T1 and preflight can leave only the accepted queue
   * position. Neither a saved hold nor a startup tick is required for priority. */
  async resumeWorkdir(key?: string) {
    const pending = this.queue.select(d => this.queue.inDirectory(d, key));
    if (!pending.length) return false;
    const before = this.historyChanges.current;
    await this.flushDeliveries(pending.map(d => d.id), true);
    return before !== this.historyChanges.current;
  }

  /** Release deliveries held by the adapter (session attached elsewhere, host unavailable) once it is ready. */
  private async recheckAdapterHolds(): Promise<boolean> {
    if (!this.readinessHook) return false;
    const reasons = ADAPTER_HOLD_REASONS;
    const now = Date.parse(this.now());
    const due = (d: Delivery) => d.state === "held" && !!d.reason && reasons.includes(d.reason) &&
      (!d.nextAttemptAt || Date.parse(d.nextAttemptAt) <= now);
    const sessions = new Set(this.queue.select(due).map((d) => d.recipientSessionId));
    let changed = false;
    for (const sessionId of sessions) {
      const session = this.sessions.get(sessionId);
      if (!session || this.runtime.get(sessionId)?.execution === "offline") continue;
      const dir = this.queue.directory?.(sessionId);
      if (dir && this.queue.directoryBusy(dir)) continue;
      const readiness = await this.readinessHook(session);
      if (this.writer?.isClosed) break;
      if (!readiness.ready) continue;
      await this.reevaluate(
        (d) => d.recipientSessionId === sessionId && due(d),
        reasons,
      );
      changed = true;
    }
    return changed;
  }

  async listSessions(): Promise<Session[]> {
    return [...this.sessions.values()].filter((s) => !s.archivedAt);
  }

  // ── rooms ─────────────────────────────────────────────────────────────

  createRoom(input: {
    id: string;
    title: string;
    createdBy: string;
    wakeMode?: WakeMode;
    coordinatorParticipantId?: string;
    trustTopology?: RoomTrustTopology;
  }): Conversation {
    if (this.conversations.has(input.id)) throw new Error(`conversation exists: ${input.id}`);
    const title = input.title.trim();
    if (!title) throw new Error("title required");
    const conversation: Conversation = {
      id: input.id,
      workspaceId: this.workspaceId,
      kind: "room",
      title,
      createdBy: input.createdBy,
      policyDocumentId: input.id,
      ...(input.trustTopology === "personal_team" ? { trustTopology: "personal_team" as const } : {}),
    };
    this.conversations.set(conversation.id, conversation);
    this.policyDocuments.set(`room:${input.id}`, {
      id: input.id,
      scope: "room",
      markdown: DEFAULT_ROOM_DOCUMENT,
      publishedRevision: 1,
      hash: "seed",
      updatedBy: input.createdBy,
      publishedAt: this.now(),
    });
    this.policies.set(
      conversation.id,
      defaultPolicy(conversation.id, {
        wakeMode: input.wakeMode ?? "swarm",
        coordinatorParticipantId: input.coordinatorParticipantId,
      }),
    );
    this.roomState.set(conversation.id, { paused: false, rounds: 0, traceRounds: {}, policyRevision: "1" });
    this.emit({
      eventType: "RoomCreated",
      entityId: conversation.id,
      actorId: input.createdBy,
      conversationId: conversation.id,
      payload: { title, wakeMode: input.wakeMode ?? "swarm" },
    });
    return conversation;
  }

  /** Only the room's label changes; members, history, rules and deliveries stay as they are. */
  renameRoom(input: { conversationId: string; title: string; actorId?: string }): Conversation {
    const conversation = this.requireConversation(input.conversationId);
    if (conversation.kind !== "room") throw new Error("only rooms can be renamed");
    const title = input.title.trim();
    if (!title) throw new Error("title required");
    if (title.length > 50) throw new Error("title must be 50 characters or fewer");
    if (title === conversation.title) return structuredClone(conversation);
    const previous = conversation.title;
    conversation.title = title;
    this.emit({
      eventType: "RoomRenamed",
      entityId: conversation.id,
      actorId: input.actorId ?? "user",
      conversationId: conversation.id,
      payload: { title, previous },
    });
    return structuredClone(conversation);
  }

  /** One direct conversation per session; the user talks to the session without room policy. */
  ensureDirectConversation(sessionId: string): Conversation {
    const session = this.requireSession(sessionId);
    const participant = this.participantForSession(sessionId);
    const id = `dm_${sessionId}`;
    const existing = this.conversations.get(id);
    if (existing) return existing;
    const conversation: Conversation = {
      id,
      workspaceId: this.workspaceId,
      kind: "direct",
      title: session.displayName,
      createdBy: "user",
    };
    this.conversations.set(id, conversation);
    this.policies.set(id, defaultPolicy(id, { wakeMode: "manual" }));
    this.roomState.set(id, { paused: false, rounds: 0, traceRounds: {}, policyRevision: "1" });
    this.memberships.push({
      conversationId: id,
      participantId: participant.id,
      permissions: ["read", "write"],
      historyScope: "full",
      joinedAt: this.now(),
    });
    return conversation;
  }

  async setRoomPaused(conversationId: string, paused: boolean): Promise<Delivery[]> {
    const state = this.requireRoomState(conversationId);
    this.atomic(() => {
      remember(this.unit, state);
      state.paused = paused;
      this.emit({
        eventType: "RoomPaused",
        entityId: conversationId,
        actorId: "user",
        conversationId,
        payload: { paused },
      });
    });
    if (paused) return [];
    return this.reevaluate((d) => d.conversationId === conversationId, ["room_paused"]);
  }

  async updateRoomPolicy(input: { conversationId: string; actorId?: string; expectedRevision?: number } & Partial<RoomBudgets>): Promise<RoomPolicy> {
    const { conversationId, actorId = "user", expectedRevision, ...budgets } = input;
    return (await this.editRoomPolicy({ conversationId, actorId, budgets, expectedRevision })).policy;
  }

  async listRooms(): Promise<Conversation[]> {
    return [...this.conversations.values()].filter((c) => c.kind === "room");
  }

  async getMemberships(conversationId: string): Promise<Membership[]> {
    return this.memberships.filter((m) => m.conversationId === conversationId);
  }

  async getRoomPolicy(conversationId: string): Promise<RoomPolicy> {
    return structuredClone(this.requirePolicy(conversationId));
  }

  async joinRoom(input: { conversationId: string; participantId: string; historyScope?: Membership["historyScope"] }) {
    return this.atomic(() => this.enterRoom(input));
  }

  private enterRoom(input: { conversationId: string; participantId: string; historyScope?: Membership["historyScope"] }): Membership {
    const conversation = this.requireConversation(input.conversationId);
    const participant = this.requireParticipant(input.participantId);
    const existing = this.memberships.find(
      (m) => m.conversationId === input.conversationId && m.participantId === input.participantId,
    );
    if (existing && !existing.leftAt) return structuredClone(existing);
    const joiningSession = participant.sessionId ? this.sessions.get(participant.sessionId) : undefined;
    const triggerDowngrade =
      conversation.kind === "room" &&
      conversation.trustTopology === "personal_team" &&
      Boolean(
        joiningSession &&
        (joiningSession.provider === "reader" || this.externalReaderSessionCheck?.(joiningSession) === true),
      );
    if (triggerDowngrade) {
      remember(this.unit, conversation);
      conversation.trustTopology = "shared_boundary";
      if (this.unit) {
        this.invalidateRoomInFlightDeliveries(this.unit, conversation.id);
        this.roomTrustDowngradeHook?.(this.unit, conversation.id, "external_reader_joined");
      }
      this.emit({
        eventType: "ModuleChanged",
        entityId: conversation.id,
        actorId: "user",
        conversationId: conversation.id,
        payload: {
          module: "room_trust",
          downgraded: true,
          reason: "external_reader_joined",
          nextTopology: "shared_boundary",
        },
      });
    }
    let membership: Membership;
    if (existing?.leftAt) {
      remember(this.unit, existing);
      existing.leftAt = undefined;
      existing.joinedAt = this.now();
      existing.membershipEpoch = (existing.membershipEpoch ?? 1) + 1;
      existing.historyScope = input.historyScope ?? "since_join";
      membership = existing;
    } else {
      membership = {
        conversationId: input.conversationId,
        participantId: input.participantId,
        permissions: ["read", "write"],
        historyScope: input.historyScope ?? "full",
        joinedAt: this.now(),
      };
      this.memberships.push(membership);
    }
    if (membership.historyScope === "since_join")
      membership.sinceSeq = (this.seqByConversation.get(input.conversationId) ?? 0) + 1;
    else delete membership.sinceSeq;
    this.emit({
      eventType: "MembershipChanged",
      entityId: input.participantId,
      actorId: "user",
      conversationId: input.conversationId,
      payload: { action: "joined" },
    });
    return structuredClone(membership);
  }

  async leaveRoom(input: { conversationId: string; participantId: string }) {
    const membership = this.atomic(() => this.exitRoom(input));
    // A departing running member no longer occupies a room seat. Recheck
    // after commit, including the sender's membership and current rights.
    const waiting = this.queue.wake([input.conversationId]);
    if (waiting.length) await this.flushDeliveries(waiting);
    return membership;
  }

  private exitRoom(input: { conversationId: string; participantId: string }): Membership {
    const membership = this.memberships.find(
      (m) => m.conversationId === input.conversationId && m.participantId === input.participantId && !m.leftAt,
    );
    if (!membership) throw new Error("membership not found");
    remember(this.unit, membership);
    remember(this.unit, this.requirePolicy(input.conversationId));
    remember(this.unit, this.requireRoomState(input.conversationId));
    membership.leftAt = this.now();
    this.emit({
      eventType: "MembershipChanged",
      entityId: input.participantId,
      actorId: "user",
      conversationId: input.conversationId,
      payload: { action: "left" },
    });

    const policy = this.requirePolicy(input.conversationId);
    if (policy.wakeMode === "coordinator" && policy.coordinatorParticipantId === input.participantId) {
      const active = this.activeMemberIds(input.conversationId);
      policy.coordinatorParticipantId = active[0];
      if (!policy.coordinatorParticipantId) policy.wakeMode = "swarm";
      this.bumpPolicyRevision(input.conversationId);
      this.emit({
        eventType: "RoomPolicyChanged",
        entityId: input.conversationId,
        conversationId: input.conversationId,
        payload: {
          wakeMode: policy.wakeMode,
          coordinatorParticipantId: policy.coordinatorParticipantId ?? null,
          reason: "coordinator_left",
        },
      });
    }

    const participant = this.requireParticipant(input.participantId);
    const conv = this.conversations.get(input.conversationId);
    // AQR-PC1-04: if departing member retains an active grant/trust policy on this `personal_team` room,
    // atomically downgrade it to `shared_boundary` + write downgradeFenceSeq inside this same tx.
    if (conv?.kind === "room" && conv.trustTopology === "personal_team" && this.unit && this.roomExitTrustHook) {
      this.roomExitTrustHook(this.unit, input.conversationId, participant.sessionId);
    }
    if (participant.sessionId) {
      for (const delivery of this.deliveries) {
        if (
          delivery.conversationId === input.conversationId &&
          delivery.recipientSessionId === participant.sessionId &&
          delivery.state === "queued"
        ) {
          this.transition(delivery, { type: "hold", reason: "left_room" });
        } else if (
          delivery.conversationId === input.conversationId &&
          delivery.recipientSessionId === participant.sessionId &&
          delivery.state === "held" &&
          delivery.reason !== "left_room"
        ) {
          remember(this.unit, delivery);
          delivery.reason = "left_room";
          this.emitDelivery(delivery);
        }
      }
    }

    return structuredClone(membership);
  }

  async setWakeMode(input: {
    conversationId: string;
    mode: RoomPolicy["wakeMode"];
    coordinatorParticipantId?: string;
    actorId?: string;
  }): Promise<RoomPolicy> {
    return (await this.editRoomPolicy({ ...input, actorId: input.actorId ?? "user" })).policy;
  }

  // ── artifacts ─────────────────────────────────────────────────────────

  createArtifact(input: ArtifactInput): Artifact {
    if (this.writer && !this.unit) return this.atomic(() => this.createArtifact(input));
    const epoch = input.sourceSessionId ? (this.sessions.get(input.sourceSessionId)?.bindingEpoch ?? 1) : undefined;
    const artifact = this.files.create(input, this.workspaceId, this.now(), epoch, this.unit);
    this.emit({
      eventType: "ArtifactCreated",
      entityId: artifact.id,
      actorId: input.createdBy,
      conversationId: input.conversationId,
      payload: { name: artifact.originalName, version: artifact.version, byteSize: artifact.byteSize },
    });
    return structuredClone(artifact);
  }

  // ── messaging ─────────────────────────────────────────────────────────

  async send(input: SendInput, checkNewPost?: () => void): Promise<{ message: Message; deliveries: Delivery[] }> {
    const { message, deliveries } = this.atomic(() => this.enqueue(input, undefined, checkNewPost));
    await this.flushDeliveries(deliveries.map((d) => d.id));
    // Intake committed before the first await. A new writer may now own
    // dispatch. Return only the accepted state known to this writer.
    if (this.writer?.isClosed) return structuredClone({ message, deliveries });
    return structuredClone({
      message: this.getMessage(message.id) ?? message,
      deliveries: this.deliveriesForMessage(message.id),
    });
  }

  /** Retire an unneeded notification without rewriting a submitted or ambiguous delivery. */
  retireDispatch(tx: UnitOfWork, messageId: string, detail: string) {
    tx.check();
    if (this.unit !== tx || !this.getMessage(messageId)?.dispatch) throw new Error("invalid_dispatch_retirement");
    for (const delivery of this.deliveriesForMessage(messageId)) {
      if (delivery.state === "queued" || delivery.state === "held")
        this.transition(delivery, { type: "cancel", detail });
    }
  }

  /** Stage a Work dispatch in the same synchronous command as the Attempt. */
  enqueueDispatch(tx: UnitOfWork, input: SendInput & { dispatch: NonNullable<Message["dispatch"]> }) {
    tx.check();
    if (this.unit !== tx) throw new Error("dispatch_outside_transaction");
    return this.enqueue(input);
  }

  private enqueue(input: SendInput, nativeReplyId?: string, checkNewPost?: () => void) {
    if (input.idempotencyKey.startsWith("module_") !== !!input.dispatch) throw new Error("reserved dispatch key");
    const conversation = this.requireConversation(input.conversationId);
    const prior = this.log.lookup(input.idempotencyKey);
    if (prior) {
      const same = (a?: string[], b?: string[]) => JSON.stringify(a ?? []) === JSON.stringify(b ?? []);
      if (
        prior.senderId !== input.senderId ||
        prior.conversationId !== input.conversationId ||
        ((conversation.kind !== "direct" || input.target.kind !== "room") &&
          (prior.target.kind !== input.target.kind || prior.target.id !== input.target.id)) ||
        prior.turnRunId !== input.turnRunId ||
        prior.nativeReplyId !== nativeReplyId ||
        !same(prior.causalParentIds, input.causalParentIds) ||
        !same(prior.mentions, input.mentionParticipantIds) ||
        !same(
          prior.parts.flatMap((p) => (p.kind === "artifact_ref" ? [p.artifactId] : [])),
          input.artifactIds,
        )
      )
        throw new Error("idempotency conflict: action changed");
      const cachedText = prior.parts.find((p) => p.kind === "text");
      if (cachedText && "text" in cachedText && cachedText.text !== input.text) {
        throw new Error(`idempotency conflict: ${input.idempotencyKey} already used with different content`);
      }
      return structuredClone({
        message: prior,
        deliveries: this.deliveriesForMessage(prior.id),
      });
    }

    // An already committed action is a receipt lookup, never a second disclosure.
    checkNewPost?.();

    // A retry of the original action was handled above. A new action
    // cannot publish the same adoption twice in one authenticated turn.
    // Use the existing trace index in the same transaction as the append.
    const decision = input.acceptanceRef;
    if (decision && input.turnRunId && input.traceId) {
      const priorReport = this.log.trace(input.traceId).find(
        (m) => m.turnRunId === input.turnRunId && m.senderId === input.senderId && m.acceptanceRef?.id === decision.id,
      );
      if (priorReport) throw new Error(`already_reported: ${priorReport.id} is in the room. Do not send another copy.`);
    }

    const policy = this.requirePolicy(input.conversationId);
    const room = this.requireRoomState(input.conversationId);
    const senderIsUser = input.source === "user" || (input.senderId === "user" && input.source !== "gateway");
    if (!senderIsUser) {
      const sender = this.participants.get(input.senderId);
      if (sender?.sessionId && !this.sessions.get(sender.sessionId)?.communicationEnabled) {
        throw new Error("sender communication disabled");
      }
    }
    const acceptedAt = this.now();
    const reopensAt = senderIsUser ? undefined : rateWindow(this.log, policy, acceptedAt, true).reopensAt;
    const rateLimited = Boolean(reopensAt);

    const { parts: extraParts } = this.files.select(conversation.id, input.artifactIds);
    const activeMemberParticipantIds = this.activeMemberIds(input.conversationId);
    const participantSessionId: Record<string, string> = {};
    const sessionGate: Parameters<typeof acceptMessage>[0]["sessionGate"] = {};

    for (const participantId of activeMemberParticipantIds) {
      const participant = this.requireParticipant(participantId);
      if (!participant.sessionId) continue;
      participantSessionId[participantId] = participant.sessionId;
      const session = this.requireSession(participant.sessionId);
      const runtime = this.requireRuntime(participant.sessionId);
      sessionGate[participant.sessionId] = {
        communicationEnabled: session.communicationEnabled,
        writable: runtime.writable,
        roomPaused: room.paused,
        leftRoom: false,
        execution: runtime.execution,
        rateLimited,
      };
    }

    // Mentioned members who already left still resolve, so the Delivery is held with a reason.
    for (const mentionId of input.mentionParticipantIds ?? []) {
      const participant = this.participants.get(mentionId);
      if (participant?.sessionId && !participantSessionId[mentionId]) {
        participantSessionId[mentionId] = participant.sessionId;
        const session = this.sessions.get(participant.sessionId);
        const runtime = this.runtime.get(participant.sessionId);
        if (session && runtime) {
          sessionGate[participant.sessionId] = {
            communicationEnabled: session.communicationEnabled,
            writable: runtime.writable,
            roomPaused: room.paused,
            leftRoom: true,
            execution: runtime.execution,
            rateLimited,
          };
        }
      }
    }

    // Direct chats use wakeMode=manual (no room auto-wake). A room-shaped target would
    // accept the message and wake nobody — rewrite to the peer so DM send always delivers.
    let target = input.target;
    if (conversation.kind === "direct" && target.kind === "room") {
      const peer = activeMemberParticipantIds.find((id) => id !== input.senderId) ?? activeMemberParticipantIds[0];
      if (peer) target = { kind: "participant", id: peer };
    }

    const seq = (this.seqByConversation.get(input.conversationId) ?? 0) + 1;
    const traceId = input.traceId ?? `trace_${input.idempotencyKey}`;

    const usage = senderIsUser ? { rounds: 0, wakeups: 0 }
      : traceUsage(this.log, this.deliveryLookup, input.conversationId, traceId);
    const result = acceptMessage({
      workspaceId: conversation.workspaceId,
      conversationId: input.conversationId,
      policy,
      policyRevision: room.policyRevision,
      activeMemberParticipantIds,
      participantSessionId,
      senderId: input.senderId,
      senderIsUser,
      isManualWake: input.isManualWake,
      target,
      text: input.text,
      extraParts,
      mentionParticipantIds: input.mentionParticipantIds,
      idempotencyKey: input.idempotencyKey,
      traceId,
      causalParentIds: input.causalParentIds,
      source: input.source,
      seq,
      currentRounds: usage.rounds,
      currentWakeups: usage.wakeups,
      sessionGate,
    });

    // Compare the actual routing result, never trust the preview to choose
    // recipients. A changed binding or re-entry rejects the whole new action
    // before allocating a sequence, including on the in-memory bus.
    const expected = input.expectedRecipients;
    if (expected && expected.length !== result.deliveries.length) throw new RecipientsChanged();
    for (const delivery of result.deliveries) {
      const recipient = this.sessions.get(delivery.recipientSessionId);
      const member = this.memberships.find(m => m.conversationId === conversation.id && !m.leftAt &&
        this.participants.get(m.participantId)?.sessionId === delivery.recipientSessionId);
      delivery.bindingEpoch = recipient?.bindingEpoch ?? 1;
      delivery.membershipEpoch = member?.membershipEpoch ?? 1;
      if (expected && (!recipient || recipient.archivedAt || !member || !expected.some(e =>
        e.recipientSessionId === delivery.recipientSessionId && e.bindingEpoch === delivery.bindingEpoch &&
        e.membershipEpoch === delivery.membershipEpoch))) throw new RecipientsChanged();
      if (delivery.reason === "budget") delivery.nextAttemptAt = reopensAt;
    }
    if (this.unit) put(this.unit, this.seqByConversation, input.conversationId, seq);
    else this.seqByConversation.set(input.conversationId, seq);
    if (conversation.kind === "direct")
      result.message.directBindingEpoch = this.sessions.get(conversation.id.slice(3))?.bindingEpoch ?? 1;
    const senderSession = this.participants.get(input.senderId)?.sessionId;
    if (senderSession) {
      result.message.senderBindingEpoch = this.sessions.get(senderSession)?.bindingEpoch ?? 1;
      result.message.senderMembershipEpoch =
        this.memberships.find(
          (m) => m.conversationId === conversation.id && m.participantId === input.senderId && !m.leftAt,
        )?.membershipEpoch ?? 1;
    }
    if (input.dispatch) result.message.dispatch = input.dispatch;
    if (input.acceptanceRef) result.message.acceptanceRef = input.acceptanceRef;
    if (input.sourceVersions?.length) result.message.derivedFrom = input.sourceVersions;
    if (input.turnRunId) {
      result.message.turnRunId = input.turnRunId;
      if (input.approvalBlocked) result.message.approvalBlocked = input.approvalBlocked;
    }
    if (nativeReplyId) result.message.nativeReplyId = nativeReplyId;
    remember(this.unit, room);
    this.recordTraceRounds(room, traceId, result.rounds);
    result.message.createdAt = acceptedAt;
    this.deliveries.push(...result.deliveries);
    if (result.deliveries.length > 0) {
      const hadMsg = this.hotCompleteMessages.has(result.message.id);
      this.hotCompleteMessages.add(result.message.id);
      if (!hadMsg) this.unit?.rollback(() => this.hotCompleteMessages.delete(result.message.id));
    }
    this.changedMessage(result.message);
    for (const delivery of result.deliveries) {
      const hadRec = this.hotReceiptDeliveries.has(delivery.id);
      this.hotReceiptDeliveries.add(delivery.id);
      if (!hadRec) this.unit?.rollback(() => this.hotReceiptDeliveries.delete(delivery.id));
      this.indexDelivery(delivery);
      this.changedDelivery(delivery);
    }
    for (const part of extraParts) this.files.attach(part.artifactId, result.message, this.unit);

    this.emit({
      eventType: "MessageAccepted",
      entityId: result.message.id,
      actorId: input.senderId,
      conversationId: input.conversationId,
      traceId: result.message.traceId,
      causalParentIds: result.message.causalParentIds,
      payload: {
        targetKind: input.target.kind,
        targetId: input.target.id,
        recipients: result.deliveries.length,
        rounds: result.rounds,
        roundBudgetExceeded: result.roundBudgetExceeded,
      },
    });
    if (!result.deliveries.length) {
      this.emit({
        eventType: "WakeSuppressed",
        entityId: result.message.id,
        actorId: input.senderId,
        conversationId: input.conversationId,
        traceId: result.message.traceId,
        payload: { wakeMode: policy.wakeMode },
      });
    }
    for (const delivery of result.deliveries) this.emitDelivery(delivery);
    if (!senderIsUser && !nativeReplyId) this.acknowledgeByReply(input.senderId, result.message.causalParentIds);

    return { message: result.message, deliveries: result.deliveries };
  }

  /** The sender's explicit action owns routing and acknowledgements. Private
   * transcript output is evidence, never permission to publish to a room. Only
   * mirror it in the owner's direct conversation, with no recipient session. */
  private ingestNativeReply(session: Session, event: NativeEvent) {
    const parent = event.correlatedMessageId && this.getMessage(event.correlatedMessageId);
    // A progress update is evidence on the original timeline, not a DM reply.
    // Preserve untagged hosts' outputs and all distinct final messages.
    if (
      event.phase === "commentary" ||
      !parent ||
      parent.dispatch ||
      parent.conversationId !== "dm_" + session.id ||
      session.archivedAt ||
      !session.communicationEnabled
    )
      return;
    const participant = this.participantForSession(session.id);
    const alreadyPosted = this.log.trace(parent.traceId).some((m) => {
      if (m.nativeReplyId === event.id) return true;
      if (
        m.senderId !== participant.id ||
        m.conversationId !== parent.conversationId ||
        !m.causalParentIds.includes(parent.id) ||
        !m.parts.some((p) => p.kind === "text" && p.text.trim() === event.text.trim())
      ) return false;
      if (!m.nativeReplyId) return true; // Explicit keelbay_send already owns this reply.
      // A replacement gets a fresh record version, but replaying an
      // identical host observation must not post a second DM. Equal text
      // alone cannot collapse distinct replies or prove a clipped match.
      const prior = this.nativeEvent(m.nativeReplyId);
      return !!prior && !prior.clipped && !event.clipped && prior.sessionId === event.sessionId &&
        (prior.bindingEpoch ?? 1) === (event.bindingEpoch ?? 1) && prior.nativeEventId === event.nativeEventId &&
        prior.nativeTime === event.nativeTime && prior.kind === event.kind && prior.text === event.text;
    });
    if (alreadyPosted) return;
    this.enqueue(
      {
        conversationId: parent.conversationId,
        senderId: participant.id,
        target: { kind: "participant", id: "user" },
        text: event.text.trim(),
        traceId: parent.traceId,
        causalParentIds: [parent.id],
        source: "agent",
        turnRunId: event.turnRunId,
        idempotencyKey: `native_reply_${session.id}_${event.bindingEpoch ?? 1}_${event.sourceVersion ?? "live"}_${event.nativeEventId}`,
      },
      event.id,
    );
  }

  /** Answering a message is verifiable proof its recipient read it. */
  private acknowledgeByReply(senderId: string, parentIds: string[]) {
    const sessionId = this.participants.get(senderId)?.sessionId;
    if (!sessionId) return;
    for (const parentId of parentIds) {
      const delivery = this.deliveriesForMessage(parentId).find(
        (d) =>
          d.recipientSessionId === sessionId &&
          d.state === "submitted" &&
          (d.bindingEpoch ?? 1) === (this.sessions.get(sessionId)?.bindingEpoch ?? 1),
      );
      if (delivery) this.acknowledgeDelivery({ deliveryId: delivery.id, sessionId, via: "reply" });
    }
  }

  /** Revise a user message: keeps id, bumps revision; pending deliveries pick up the new version. */
  async reviseMessage(input: { messageId: string; text: string; actorId: string }): Promise<Message> {
    const message = this.getMessage(input.messageId);
    if (!message) throw new Error(`message not found: ${input.messageId}`);
    if (message.senderId !== input.actorId) throw new Error("only the sender can revise");
    if (message.dispatch) throw new Error("revise the work instead of its dispatch");
    const text = input.text.trim();
    if (!text) throw new Error("text required");
    this.atomic(() => {
      remember(this.unit, message);
      message.parts = [{ kind: "text", text }, ...message.parts.filter((p) => p.kind !== "text")];
      message.revision += 1;
      this.changedMessage(message);
      const pending = this.deliveriesForMessage(message.id).filter(
        (d) => !d.submissionId && !d.attemptCount && (d.state === "queued" || d.state === "held"),
      );
      for (const delivery of pending) {
        remember(this.unit, delivery);
        delivery.messageRevision = message.revision;
        this.changedDelivery(delivery);
      }
      this.emit({
        eventType: "MessageRevised",
        entityId: message.id,
        actorId: input.actorId,
        conversationId: message.conversationId,
        traceId: message.traceId,
        payload: { revision: message.revision },
      });
    });
    // A shorter revision may fit the context budget now.
    await this.reevaluate((d) => d.messageId === message.id, ["context_too_large"]);
    return structuredClone(message);
  }

  /** Compile the query a recipient would receive, without accepting a message. */
  previewContext(input: {
    conversationId: string;
    text: string;
    senderId?: string;
    recipientSessionId?: string;
    artifactIds?: string[];
  }): { recipientSessionId?: string; snapshot: ContextSnapshot } {
    const conversation = this.requireConversation(input.conversationId);
    const policy = this.requirePolicy(input.conversationId);
    let recipientSessionId = input.recipientSessionId;
    if (!recipientSessionId) {
      const lead = policy.wakeMode === "coordinator" ? policy.coordinatorParticipantId : undefined;
      const fallback = this.activeMemberIds(input.conversationId)[0];
      recipientSessionId = this.participants.get(lead ?? fallback ?? "")?.sessionId;
    }
    const attachments = this.files.select(conversation.id, input.artifactIds);
    const draft: Message = {
      id: "msg_preview",
      workspaceId: conversation.workspaceId,
      conversationId: conversation.id,
      seq: (this.seqByConversation.get(conversation.id) ?? 0) + 1,
      senderId: input.senderId ?? "user",
      target: { kind: "room", id: conversation.id },
      mentions: [],
      parts: [{ kind: "text", text: input.text }, ...attachments.parts],
      causalParentIds: [],
      traceId: "trace_preview",
      source: input.senderId && input.senderId !== "user" ? "agent" : "user",
      idempotencyKey: "preview",
      acceptedPolicyRevision: this.requireRoomState(conversation.id).policyRevision,
      revision: 1,
      createdAt: this.now(),
    };
    return {
      recipientSessionId,
      snapshot: this.compileFor(conversation.id, recipientSessionId, draft, attachments.files),
    };
  }

  async listMessages(conversationId: string): Promise<Message[]> {
    return Array.from(this.log.latest(conversationId)).reverse();
  }

  /** Publication numbers are contiguous within a conversation. A revision
   * keeps its position, and failed appends return their number on rollback. */
  lastMessageSeq(conversationId: string) {
    return this.seqByConversation.get(conversationId) ?? 0;
  }

  messageVersion(conversationId: string) {
    return this.messageVersions.get(conversationId) ?? 0;
  }

  latestMessages(conversationId: string, query?: string) {
    return this.log.latest(conversationId, query);
  }

  /** Up to limit messages before beforeSeq, oldest first. */
  messagePage(conversationId: string, limit: number, beforeSeq = Number.POSITIVE_INFINITY) {
    return this.log.page(conversationId, limit, beforeSeq);
  }

  deliveriesForMessage(messageId: string): Delivery[] {
    if (!this.deliveryArchive || this.hotCompleteMessages.has(messageId)) {
      return this.deliveriesByMessage.get(messageId) ?? [];
    }
    const cached = this.coldByMessageCache.get(messageId);
    if (cached) {
      setLru(this.coldByMessageCache, messageId, cached, COLD_BY_MESSAGE_LRU);
      return cached;
    }
    const archived = this.deliveryArchive.deliveriesForMessage(messageId);
    const byId = new Map<string, Delivery>();
    for (const d of archived) byId.set(d.id, this.deliveryById.get(d.id) ?? d);
    for (const d of this.deliveriesByMessage.get(messageId) ?? []) byId.set(d.id, d);
    const merged = [...byId.values()];
    if (!this.unit || !merged.some((d) => this.dirtyDeliveries.has(d.id))) {
      setLru(this.coldByMessageCache, messageId, merged, COLD_BY_MESSAGE_LRU);
    }
    return merged;
  }

  receiptsForDelivery(deliveryId: string): DeliveryReceipt[] {
    if (!this.deliveryArchive || this.hotReceiptDeliveries.has(deliveryId)) {
      return this.receiptsByDelivery.get(deliveryId) ?? [];
    }
    const extra = this.receiptsByDelivery.get(deliveryId);
    let base = this.coldReceiptsCache.get(deliveryId);
    if (!base) {
      base = this.deliveryArchive.receiptsForDelivery(deliveryId);
      if (!this.unit) setLru(this.coldReceiptsCache, deliveryId, base, COLD_RECEIPTS_LRU);
    } else if (!this.unit) {
      setLru(this.coldReceiptsCache, deliveryId, base, COLD_RECEIPTS_LRU);
    }
    if (!extra?.length) return base;
    const seen = new Set(base.map((r) => `${r.proofLevel}|${r.observedAt}`));
    const merged = [...base];
    for (const r of extra) {
      const k = `${r.proofLevel}|${r.observedAt}`;
      if (!seen.has(k)) {
        seen.add(k);
        merged.push(r);
      }
    }
    return merged;
  }

  async listInbox(sessionId: string): Promise<Delivery[]> {
    return this.deliveries.filter(
      (d) =>
        d.recipientSessionId === sessionId && (d.state === "queued" || d.state === "held" || d.state === "dispatching"),
    );
  }

  async getReceipts(deliveryId: string): Promise<DeliveryReceipt[]> {
    return [...this.receiptsForDelivery(deliveryId)];
  }

  private hasReceipt(deliveryId: string, proofLevel: ProofLevel) {
    if (!this.deliveryArchive || this.hotReceiptDeliveries.has(deliveryId)) {
      return (this.receiptsByDelivery.get(deliveryId) ?? []).some((r) => r.proofLevel === proofLevel);
    }
    if ((this.receiptsByDelivery.get(deliveryId) ?? []).some((r) => r.proofLevel === proofLevel)) return true;
    return this.deliveryArchive.hasReceipt(deliveryId, proofLevel);
  }

  private addReceipt(receipt: DeliveryReceipt) {
    const delivery = this.getDelivery(receipt.deliveryId);
    if (delivery) this.historyChanges.touch(delivery.messageId);
    this.receipts.push(receipt);
    this.unsavedReceipts.push(receipt);
    push(this.receiptsByDelivery, receipt.deliveryId, receipt);
    this.coldReceiptsCache.delete(receipt.deliveryId);
    // Trim transient hot-RAM copies of late receipts written to cold deliveries right after commit
    // (the durable receipt is now persisted in SQLite `receipts` and served via bounded cold LRU).
    if (this.deliveryArchive && !this.hotReceiptDeliveries.has(receipt.deliveryId) && this.unit) {
      const did = receipt.deliveryId;
      this.unit.afterCommit(() => {
        if (this.hotReceiptDeliveries.has(did)) return;
        this.receiptsByDelivery.delete(did);
        this.coldReceiptsCache.delete(did);
        this.receipts = this.receipts.filter((r) => r.deliveryId !== did);
      });
    }
  }

  /**
   * Submitted deliveries the session's agent has not read yet, oldest first.
   * `submitted` only proves the text reached the native inbox; `agent_ack` proves the agent read it.
   */
  unreadDeliveries(sessionId: string) {
    const snapshots = this.contextSnapshots;
    const epoch = this.sessions.get(sessionId)?.bindingEpoch ?? 1;
    let candidates: Delivery[];
    if (this.deliveryArchive) {
      const byId = new Map<string, Delivery>();
      for (const d of this.deliveryArchive.unreadDeliveries(sessionId, epoch)) {
        const live = this.deliveryById.get(d.id) ?? d;
        if (live.state === "submitted" && !this.hasReceipt(live.id, "agent_ack")) byId.set(live.id, live);
      }
      for (const d of this.deliveries) {
        if (
          d.recipientSessionId === sessionId &&
          d.state === "submitted" &&
          (d.bindingEpoch ?? 1) === epoch &&
          (d.channel !== "ide_queue" || this.hasReceipt(d.id, "native_confirmed")) &&
          !this.hasReceipt(d.id, "agent_ack")
        ) {
          byId.set(d.id, d);
        }
      }
      candidates = [...byId.values()];
    } else {
      candidates = this.deliveries.filter(
        (d) =>
          d.recipientSessionId === sessionId &&
          d.state === "submitted" &&
          (d.bindingEpoch ?? 1) === epoch &&
          (d.channel !== "ide_queue" || this.hasReceipt(d.id, "native_confirmed")) &&
          !this.hasReceipt(d.id, "agent_ack"),
      );
    }
    return candidates
      .map((delivery) => ({
        delivery,
        message: this.getMessage(delivery.messageId)!,
        // Only the authorized, requested page needs the frozen payload.
        get snapshot() {
          return snapshots.get(delivery.id);
        },
      }))
      .filter((item) => item.message && this.files.resolve(item.message))
      .sort((a, b) => a.message.createdAt.localeCompare(b.message.createdAt) || a.message.seq - b.message.seq);
  }

  /** Record that the agent behind `sessionId` read a delivery (`via` how we know). Idempotent per delivery. */
  acknowledgeDelivery(input: { deliveryId: string; sessionId: string; via?: "mcp" | "reply" }): DeliveryReceipt {
    const delivery = this.getDelivery(input.deliveryId);
    if (!delivery) throw new Error(`delivery not found: ${input.deliveryId}`);
    if (delivery.recipientSessionId !== input.sessionId) throw new Error("delivery belongs to another session");
    if (delivery.state !== "submitted") throw new Error(`delivery is ${delivery.state}, not submitted`);
    const existing = this.receiptsForDelivery(delivery.id).find((r) => r.proofLevel === "agent_ack");
    if (existing) return structuredClone(existing);
    const receipt: DeliveryReceipt = {
      deliveryId: delivery.id,
      proofLevel: "agent_ack",
      adapterId: input.via ?? "mcp",
      bindingEpoch: delivery.bindingEpoch ?? 1,
      observedAt: this.now(),
    };
    this.addReceipt(receipt);
    const message = this.getMessage(delivery.messageId);
    this.emit({
      eventType: "DeliveryAcknowledged",
      entityId: delivery.id,
      actorId: this.participantForSession(input.sessionId).id,
      conversationId: delivery.conversationId,
      traceId: message?.traceId,
      causalParentIds: message ? [message.id] : [],
      payload: {
        messageId: delivery.messageId,
        recipientSessionId: delivery.recipientSessionId,
        proofLevel: "agent_ack",
      },
    });
    return structuredClone(receipt);
  }

  /** Rooms the session is currently an active member of. */
  activeRoomsForSession(sessionId: string): Conversation[] {
    const participant = this.participantForSession(sessionId);
    return this.memberships
      .filter((m) => m.participantId === participant.id && !m.leftAt)
      .map((m) => this.conversations.get(m.conversationId))
      .filter((c): c is Conversation => Boolean(c && c.kind === "room"));
  }

  // ── scheduling ────────────────────────────────────────────────────────

  /** Release one decision's candidates as a group. A directory wait must
   * first pass the live lock probe, separately for each possible starter. */
  private releaseHolds(pending: Delivery[], reasons: HoldReason[]) {
    const release = pending.filter(d => d.state === "held" && d.reason && !waitingForWorkdir(d) && reasons.includes(d.reason));
    if (release.length) this.atomic(() => {
      for (const delivery of release) this.transition(delivery, { type: "release" });
    }, "delivery");
  }

  /**
   * Release held deliveries whose reason is in `releasable`, then flush matching queued
   * deliveries in acceptance order. flushDeliveries re-checks every gate, so a still-blocked
   * delivery simply returns to held with its current reason.
   */
  private async reevaluate(match: (delivery: Delivery) => boolean, releasable: HoldReason[]): Promise<Delivery[]> {
    const pending = this.queue.select(match);
    this.releaseHolds(pending, releasable);
    await this.flushDeliveries(pending.map((d) => d.id), releasable.includes("workdir_busy"));
    return pending.map((d) => structuredClone(this.deliveryById.get(d.id)!));
  }

  // Only a merged resource queue can release directory holds. A partial
  // wakeup checks its predecessors before reserving the input slot.
  private async flushDeliveries(deliveryIds: string[], merged = false) {
    if (this.writer?.isClosed) return;
    const dispatches: Promise<void>[] = [];
    const unavailable = new Set<string>();
    for (const id of deliveryIds) {
      const delivery = this.deliveryById.get(id);
      if (!delivery || this.queue.starting(delivery)) continue;
      const waiting = merged && waitingForWorkdir(delivery);
      if (!waiting && delivery.state !== "queued") continue;
      const session = this.requireSession(delivery.recipientSessionId);
      const slot = this.queue.directory?.(session.id);
      const blocked = () => !!slot && this.queue.directoryBusy(slot, unavailable);
      if (waiting) {
        if (blocked()) continue;
        this.transition(delivery, { type: "release" });
      }
      const message = this.getMessage(delivery.messageId);
      if (!message) continue;

      const runtime = this.requireRuntime(delivery.recipientSessionId);
      const room = this.requireRoomState(delivery.conversationId);
      const membershipLeft = this.isSessionLeftRoom(delivery.conversationId, delivery.recipientSessionId);

      if ((delivery.bindingEpoch ?? 1) !== (session.bindingEpoch ?? 1)) {
        this.transition(delivery, { type: "hold", reason: "identity_changed" });
        continue;
      }

      const gates = deliveryBudget(
        this.log, this.deliveryLookup, this.requirePolicy(message.conversationId), message, delivery, this.now(),
      );
      const decision = shouldHoldForConditions({
        ...gates,
        communicationEnabled: session.communicationEnabled,
        writable: runtime.writable,
        roomPaused: room.paused,
        leftRoom: membershipLeft,
        execution: runtime.execution,
      });

      if (decision.action === "hold" && decision.reason) {
        this.transition(delivery, {
          type: "hold", reason: decision.reason,
          nextAttemptAt: decision.reason === "budget" ? gates.reopensAt : undefined,
        });
        continue;
      }
      const seatsFull = this.seatsFull(message, session.id);
      if (decision.action === "dispatch" && !seatsFull && this.queue.defer(delivery)) {
        this.markQueued(delivery, "busy");
        continue;
      }
      const queueReason = decision.action === "queue" ? decision.reason : seatsFull ? "seats" : undefined;
      if (queueReason) {
        this.markQueued(delivery, queueReason);
        continue;
      }

      if (!waiting && blocked()) {
        this.transition(delivery, { type: "hold", reason: "workdir_busy" });
        continue;
      }
      if (!merged) {
        const earlier = this.queue.preceding(delivery, slot);
        if (earlier.length) {
          dispatches.push(this.flushDeliveries([...earlier, delivery.id], true));
          continue;
        }
      }

      // Taken before the first await, so later deliveries to this session wait their turn (in order)
      // while deliveries to other sessions dispatch concurrently.
      this.queue.start(delivery);
      dispatches.push(slot ? this.startInWorkdir(slot, delivery, session) : this.dispatch(delivery, session));
    }
    await Promise.all(dispatches);
  }

  private async startInWorkdir(slot: WorkdirSlot, delivery: Delivery, session: Session) {
    await this.queue.withDirectory(slot, () => this.dispatch(delivery, session));
    // Only hand off to actual directory waiters here. A host that just
    // declined as busy must not recursively re-run its own queued preflight.
    if (this.writer?.isClosed || waitingForWorkdir(delivery) || slot.busy()) return;
    const waiting = this.queue.select(d => waitingForWorkdir(d) && this.queue.canFollow(delivery, d) &&
      this.queue.inDirectory(d, slot.key));
    if (waiting.length) await this.flushDeliveries(waiting.map(d => d.id), true);
  }

  private settle(d: Delivery, outcome: SubmissionOutcome, evidence?: string) {
    if (this.writer) {
      if (!this.unit) throw new Error("settlement_outside_transaction");
      this.writer.submissions.settle(this.unit, d, outcome, evidence);
    }
  }

  /** Owner-only alternative for a plain DM blocked by another client. The
   * selection is scoped to one view of one held delivery. Never default to it. */
  canQueueInIde(d: Delivery) {
    if (!this.writer || d.state !== "held" || d.reason !== "attached") return false;
    const s = this.sessions.get(d.recipientSessionId);
    const m = this.getMessage(d.messageId);
    return (
      !!s &&
      !!m &&
      m.source === "user" &&
      m.senderId === "user" &&
      !m.dispatch &&
      m.conversationId === "dm_" + s.id &&
      m.parts.length === 1 &&
      m.parts[0]?.kind === "text" &&
      d.messageRevision === m.revision &&
      (s.bindingEpoch ?? 1) === (d.bindingEpoch ?? 1) &&
      this.channel?.(s, "ide_queue") === "ide_queue" &&
      !!this.runtime.get(s.id)?.writable &&
      !!this.admit?.(m, d)
    );
  }

  async submitToIde(id: string, revision: number, previous: string | null) {
    const d = this.getDelivery(id);
    if (!d || !this.canQueueInIde(d) || revision !== d.messageRevision || previous !== (d.submissionId ?? null))
      throw new Error("queue_unavailable");
    const s = this.requireSession(d.recipientSessionId);
    this.queue.start(d);
    await this.dispatch(d, s, { revision, previous, channel: "ide_queue" });
    return structuredClone(d);
  }

  /** No extra intent queue. The signed-in owner's risk decision and new
   * submission are committed together after checking for late evidence. */
  async retryUncertain(id: string, consent: RetryConsent) {
    const d = this.getDelivery(id);
    if (
      !this.writer ||
      !d?.submissionId ||
      !d.channel ||
      d.state !== "uncertain" ||
      d.overrideOf ||
      d.submissionId !== consent.submissionId ||
      d.recipientSessionId !== consent.recipient
    )
      throw new Error("retry_unavailable");
    const s = this.requireSession(d.recipientSessionId);
    const proof = await this.evidenceFor(d);
    if (proof) {
      this.atomic(() => this.confirmEvidence(d, proof));
      return structuredClone(d);
    }
    this.queue.start(d);
    await this.dispatch(d, s, {
      revision: d.messageRevision,
      previous: consent.submissionId,
      channel: d.channel,
      consent,
    });
    return structuredClone(d);
  }

  /** Recheck after asynchronous readiness. Capture the exact input only inside the T2 lease. */
  private acquire(delivery: Delivery, session: Session, message: Message, ready: Readiness, manual?: ManualSubmission) {
    if (manual) {
      const eligible = manual.consent
        ? delivery.state === "uncertain" && !delivery.overrideOf && !this.receiptsForDelivery(delivery.id).length
        : this.canQueueInIde(delivery);
      if (
        !eligible ||
        manual.revision !== delivery.messageRevision ||
        manual.previous !== (delivery.submissionId ?? null)
      )
        throw new Error("submission_selection_stale");
    } else if (delivery.state !== "queued") return;
    const room = this.requireRoomState(delivery.conversationId);
    const runtime = this.requireRuntime(session.id);
    const policy = this.requirePolicy(delivery.conversationId);
    const seats = this.seatsFull(message, session.id);
    const attachments = this.files.resolve(message);
    const snapshot = this.compileFor(delivery.conversationId, session.id, message, attachments ?? []);
    const previous = this.contextSnapshots.get(delivery.id);
    // A higher-priority hold may have masked a budget at acceptance. Recheck
    // even with an unchanged policy, including after host readiness or restart.
    const gates = deliveryBudget(this.log, this.deliveryLookup, policy, message, delivery, this.now());
    const budget = budgetHold(gates);
    const decision = admitSubmission({
      session,
      delivery,
      ready,
      channel: this.channel ? this.channel(session, manual?.channel) : "memory",
      authorized: !!attachments && (this.admit ? this.admit(message, delivery) : !message.dispatch),
      member: !this.isSessionLeftRoom(delivery.conversationId, session.id),
      paused: room.paused,
      writable: runtime.writable,
      resource: budget
        ? budget
        : snapshot.overflow
          ? "context_too_large"
          : runtime.execution === "offline"
            ? "offline"
            : ["running", "waiting_human"].includes(runtime.execution)
              ? "busy"
              : seats
                ? "seats"
                : undefined,
      frozenMatches:
        !delivery.attemptCount ||
        (!!delivery.submissionId &&
          !!previous &&
          previous.query === snapshot.query &&
          delivery.messageRevision === message.revision),
    });
    if (decision.kind !== "allow") {
      if (manual) throw new Error("submission_blocked: " + decision.reason);
      if (decision.kind === "hold" && ["busy", "seats"].includes(decision.reason)) {
        this.markQueued(delivery, decision.reason);
      } else {
        this.transition(delivery, {
          type: "hold",
          reason: decision.reason,
          detail: decision.kind === "hold" ? decision.detail : undefined,
          nextAttemptAt: decision.reason === "budget" ? gates.reopensAt : undefined,
        });
      }
      return;
    }
    remember(this.unit, delivery);
    if (manual && !this.transition(delivery, { type: manual.consent ? "retry" : "release" }))
      throw new Error("submission_selection_stale");
    if (decision.channel !== "memory") delivery.channel = decision.channel;
    delivery.messageRevision = message.revision;
    delivery.dispatchPolicyRevision = room.policyRevision;
    delivery.compiledContextHash = snapshot.hash;
    this.contextSnapshots.stage(this.unit, delivery.id, snapshot);
    if (this.unit && this.writer) {
      delivery.submissionId = this.writer.submissions.claim(
        this.unit,
        delivery,
        session,
        snapshot,
        decision.channel,
        manual?.consent,
      );
      // Record possible exposure before invoking the host. A missing
      // receipt after a crash cannot make this material safe to forward.
      const author = this.participants.get(message.senderId)?.sessionId;
      if (author || message.derivedFrom?.length) {
        const provenance = this.writer.provenance;
        provenance.inherit(
          session.id,
          session.bindingEpoch ?? 1,
          author ? provenance.messageOrigins(author, message) : message.derivedFrom!,
          "delivery",
          this.unit,
        );
      }
      if (manual?.consent) delivery.overrideOf = manual.consent.submissionId;
    }
    if (!this.transition(delivery, { type: "lease" })) throw new Error("invalid_lease");
    return {
      snapshot,
      writer: this.unit?.writer,
      decision,
      submissionId: delivery.submissionId,
      policyRevision: room.policyRevision,
    };
  }

  private async dispatch(delivery: Delivery, session: Session, manual?: ManualSubmission) {
    try {
      const ready = this.readinessHook
        ? await this.readinessHook(structuredClone(session), manual?.channel).catch(
            (): Readiness => ({ ready: false, reason: "offline", detail: "host readiness unavailable" }),
          )
        : { ready: true as const };
      // Preflight may outlive the archive. No submission was claimed,
      // so recovery can resume the durable queue under its own writer.
      if (this.writer?.isClosed || (!manual && delivery.state !== "queued")) return;
      // Read the current revision after the asynchronous readiness check.
      // From this point to claim there is no yield, and T2 freezes the payload.
      const message = this.getMessage(delivery.messageId);
      if (!message) throw Error("missing_delivery_message");
      const lease = this.atomic(() => this.acquire(delivery, session, message, ready, manual), "delivery");
      if (!lease) return;
      const { snapshot, writer, decision, submissionId } = lease;
      const nativeRevision = session.nativeResume?.revision;
      this.writer?.assertWriter(writer);
      let result: Awaited<ReturnType<InjectHook>>;
      const allowed = () => {
        if (this.writer && !this.writer.isCurrentWriter(writer)) return false;
        if (manual?.consent && (Date.now() >= manual.consent.expiresAt || this.receiptsForDelivery(delivery.id).length))
          return false;
        const room = this.requireRoomState(delivery.conversationId);
        return (
          delivery.state === "dispatching" &&
          delivery.submissionId === submissionId &&
          this.sessions.get(session.id) === session &&
          (session.bindingEpoch ?? 1) === decision.epoch &&
          session.nativeResume?.revision === nativeRevision &&
          session.communicationEnabled &&
          !session.archivedAt &&
          this.requireRuntime(session.id).writable &&
          !room.paused &&
          room.policyRevision === lease.policyRevision &&
          delivery.messageRevision === this.getMessage(delivery.messageId)?.revision &&
          !this.isSessionLeftRoom(delivery.conversationId, session.id) &&
          !!this.files.resolve(message) &&
          (!this.admit || this.admit(message, delivery))
        );
      };
      if (!allowed()) {
        result = {
          ok: false,
          hold: "permission_changed",
          rejectedBeforeStart: true,
          error: "admission changed before invoke",
        };
      } else if (!this.injectHook) {
        result = { ok: true, adapterId: "memory", proof: "submitted" };
      } else {
        try {
          result = await this.injectHook({
            session: structuredClone(session),
            message: structuredClone(message),
            delivery: structuredClone(delivery),
            compiledQuery: snapshot.query,
            snapshot: structuredClone(snapshot),
            allowed,
          });
        } catch (error) {
          result = { ok: false, uncertain: true, error: String(error) };
        }
      }
      this.writer?.assertWriter(writer);
      if (delivery.submissionId !== submissionId) return;
      try {
        this.atomic(() => {
          if (result.ok) {
            if (result.running && (session.bindingEpoch ?? 1) === decision.epoch)
              this.setSessionExecution(session.id, "running");
            this.settle(delivery, "confirmed", result.nativeMessageId);
            this.recordSubmitted(delivery, {
              adapterId: result.adapterId ?? "hook",
              proof: result.proof ?? "submitted",
              nativeMessageId: result.nativeMessageId,
            });
          } else if (delivery.overrideOf) {
            this.settle(
              delivery,
              result.rejectedBeforeStart ? "absent" : "uncertain",
              result.rejectedBeforeStart ? result.error : undefined,
            );
            this.transition(delivery, {
              type: this.receiptsForDelivery(delivery.id).length ? "submitted" : "uncertain",
            });
          } else if (this.hasReceipt(delivery.id, "native_confirmed")) {
            this.settle(delivery, "confirmed", "native_confirmed");
            this.transition(delivery, { type: "submitted" });
          } else if (result.hold && (result.rejectedBeforeStart || !this.writer)) {
            this.settle(delivery, "absent", result.error);
            const delay = result.hold === "attached" && delivery.channel === "headless_resume" && result.rejectedBeforeStart
              ? WRITER_RETRY_MS[Math.min(delivery.attemptCount, WRITER_RETRY_MS.length) - 1]
              : undefined;
            this.transition(delivery, {
              type: "hold", reason: result.hold, detail: result.detail ?? result.error,
              nextAttemptAt: delay ? new Date(Date.parse(this.now()) + delay).toISOString() : undefined,
            });
          } else if (result.uncertain || result.retryable !== false || result.hold) {
            this.settle(delivery, "uncertain");
            this.transition(delivery, { type: "uncertain" });
          } else {
            this.settle(delivery, "failed");
            this.transition(delivery, { type: "fail", detail: result.error });
          }
        }, "delivery");
      } catch (error) {
        // A failed T3 leaves the durable invoking lease intact. Never invoke it again.
        if (this.writer) this.applyTransition(delivery, { type: "uncertain" });
        throw error;
      }
    } finally {
      const waiting = this.queue.finish(delivery, () => this.releasedRooms(session.id));
      // A seat or session wakeup is only a subset of the waiting directory.
      if (waiting.length) await this.flushDeliveries(waiting);
    }
  }

  /** Keep a delivery queued (in order) and say why, emitting only when the reason changes. */
  private markQueued(delivery: Delivery, reason: HoldReason): void {
    if (delivery.reason === reason) return;
    // A preflight queue decision can be the last operation before a
    // restart. Persist its reason and event together, as in T2.
    if (this.writer && !this.unit) return this.atomic(() => this.markQueued(delivery, reason), "delivery");
    remember(this.unit, delivery);
    delivery.reason = reason;
    this.emitDelivery(delivery);
  }

  private recordSubmitted(
    delivery: Delivery,
    proof: { adapterId: string; proof: ProofLevel; nativeMessageId?: string },
  ) {
    this.addReceipt({
      deliveryId: delivery.id,
      proofLevel: proof.proof,
      adapterId: proof.adapterId,
      bindingEpoch: delivery.bindingEpoch ?? 1,
      nativeMessageId: proof.nativeMessageId,
      observedAt: this.now(),
    });
    this.transition(delivery, { type: "submitted" });
  }

  private compileFor(conversationId: string, recipientSessionId: string | undefined, message: Message, artifacts: Artifact[]) {
    const conversation = this.requireConversation(conversationId);
    const policy = this.requirePolicy(conversationId);
    const recipient = recipientSessionId ? this.sessions.get(recipientSessionId) : undefined;
    const recipientParticipant = recipientSessionId
      ? [...this.participants.values()].find((p) => p.sessionId === recipientSessionId)
      : undefined;
    const isRoom = conversation.kind === "room";
    const isCoordinator =
      isRoom && policy.wakeMode === "coordinator" && policy.coordinatorParticipantId === recipientParticipant?.id;
    const roomDoc =
      isRoom && conversation.policyDocumentId
        ? this.getPolicyDocument("room", conversation.policyDocumentId)
        : undefined;
    return compileContext({
      // DMs: marker + body (+ artifacts). Rooms: layered MD + compact routing headers.
      global: isRoom ? this.getPolicyDocument("global", "KEELBAY") : null,
      workspace: isRoom ? this.getPolicyDocument("workspace", this.workspaceId) : null,
      room: roomDoc,
      policy: isRoom ? policy : null,
      message,
      artifacts,
      scope: isRoom ? "room" : "direct",
      recipientLabel: recipient
        ? `${recipient.displayName} · ${recipient.provider}/${recipient.host}${isCoordinator ? " · lead" : ""}`
        : "room member",
      sourceLabel: isRoom
        ? `${this.senderLabel(message.senderId)} → ${conversation.title}`
        : this.senderLabel(message.senderId),
      replyThroughKeelbay: isRoom,
      inlineOnly: recipient?.nativeResume?.enabled,
      maxContextBytes: policy.maxContextBytes,
    });
  }

  private transition(delivery: Delivery, transition: DeliveryTransition): boolean {
    // Standalone queue decisions happen after intake and outside the
    // submission transactions. Publish them only after their own commit.
    if (this.writer && !this.unit) return this.atomic(() => this.transition(delivery, transition), "delivery");
    return this.applyTransition(delivery, transition);
  }

  private applyTransition(delivery: Delivery, transition: DeliveryTransition): boolean {
    const next = applyDeliveryTransition(delivery, transition);
    if (!next.ok) return false;
    const prevState = delivery.state;
    const changed =
      next.delivery.state !== delivery.state ||
      next.delivery.reason !== delivery.reason ||
      next.delivery.detail !== delivery.detail;
    remember(this.unit, delivery);
    delete delivery.detail;
    Object.assign(delivery, next.delivery);
    if (prevState !== delivery.state) {
      if (delivery.state === "submitted") this.bumpSubmitted(delivery.conversationId, 1);
      else if (prevState === "submitted") this.bumpSubmitted(delivery.conversationId, -1);
    }
    if (changed) this.emitDelivery(delivery);
    return true;
  }

  private emitDelivery(delivery: Delivery) {
    this.changedDelivery(delivery);
    const eventType = DELIVERY_EVENT[delivery.state];
    if (!eventType) return;
    const message = this.getMessage(delivery.messageId);
    this.emit({
      eventType,
      entityId: delivery.id,
      actorId: message?.senderId,
      conversationId: delivery.conversationId,
      traceId: message?.traceId,
      causalParentIds: message ? [message.id] : [],
      payload: {
        messageId: delivery.messageId,
        recipientSessionId: delivery.recipientSessionId,
        state: delivery.state,
        reason: delivery.reason ?? null,
        detail: delivery.detail ?? null,
        compiledContextHash: delivery.compiledContextHash ?? null,
        submissionId: delivery.submissionId ?? null,
        channel: delivery.channel ?? null,
      },
    });
  }

  private recordTraceRounds(room: RoomState, traceId: string, rounds: number) {
    delete room.traceRounds[traceId];
    room.traceRounds[traceId] = rounds;
    const traces = Object.keys(room.traceRounds);
    for (const stale of traces.slice(0, Math.max(0, traces.length - TRACE_ROUNDS_KEPT))) {
      delete room.traceRounds[stale];
    }
    room.activeTraceId = traceId;
    room.rounds = rounds;
  }

  budgetUsage(conversationId: string): BudgetUsage {
    const trace = this.requireRoomState(conversationId).activeTraceId;
    return {
      ...rateWindow(this.log, this.requirePolicy(conversationId), this.now()),
      occupiedSeats: this.occupiedSeats(conversationId),
      traceWakeups: trace ? traceUsage(this.log, this.deliveryLookup, conversationId, trace).wakeups : 0,
    };
  }

  private seatsFull(message: Message, sessionId: string) {
    return message.source !== "user" && this.conversations.get(message.conversationId)?.kind === "room" &&
      this.occupiedSeats(message.conversationId, sessionId) >= this.requirePolicy(message.conversationId).maxConcurrent;
  }

  /** Count an active member once. T2 excludes its own in-flight reservation. */
  private occupiedSeats(conversationId: string, exceptSessionId?: string): number {
    return this.activeMemberIds(conversationId)
      .map((id) => this.participants.get(id)?.sessionId)
      .filter((id): id is string => Boolean(id) && id !== exceptSessionId)
      .filter((id) => this.runtime.get(id)?.execution === "running" || this.queue.busy(id)).length;
  }

  /** Active member matching a participant id, session id or alias. */
  private resolveMember(conversationId: string, ref: string): string | undefined {
    const needle = ref.replace(/^@/, "");
    return this.activeMemberIds(conversationId).find((id) => {
      const sessionId = this.participants.get(id)?.sessionId;
      return id === needle || sessionId === needle || (sessionId && this.sessions.get(sessionId)?.alias === needle);
    });
  }

  private senderLabel(senderId: string) {
    if (senderId === "user") return "user";
    const sessionId = this.participants.get(senderId)?.sessionId;
    return (sessionId && this.sessions.get(sessionId)?.displayName) || senderId;
  }

  private activeMemberIds(conversationId: string): string[] {
    return this.memberships.filter((m) => m.conversationId === conversationId && !m.leftAt).map((m) => m.participantId);
  }

  private isSessionLeftRoom(conversationId: string, sessionId: string): boolean {
    const participant = [...this.participants.values()].find((p) => p.sessionId === sessionId);
    if (!participant) return true;
    const membership = this.memberships.find(
      (m) => m.conversationId === conversationId && m.participantId === participant.id,
    );
    return !membership || Boolean(membership.leftAt);
  }

  private bumpPolicyRevision(conversationId: string) {
    const room = this.requireRoomState(conversationId);
    room.policyRevision = String(Number(room.policyRevision) + 1);
  }

  private participantForSession(sessionId: string): Participant {
    const participant = [...this.participants.values()].find((p) => p.sessionId === sessionId);
    if (!participant) throw new Error(`participant not found for session: ${sessionId}`);
    return participant;
  }

  private requireSession(id: string): Session {
    const session = this.sessions.get(id);
    if (!session) throw new Error(`session not found: ${id}`);
    return session;
  }

  private requireParticipant(id: string): Participant {
    const participant = this.participants.get(id);
    if (!participant) throw new Error(`participant not found: ${id}`);
    return participant;
  }

  private requireConversation(id: string): Conversation {
    const conversation = this.conversations.get(id);
    if (!conversation) throw new Error(`conversation not found: ${id}`);
    return conversation;
  }

  private requirePolicy(id: string): RoomPolicy {
    const policy = this.policies.get(id);
    if (!policy) throw new Error(`policy not found: ${id}`);
    return policy;
  }

  private requireRoomState(id: string): RoomState {
    const state = this.roomState.get(id);
    if (!state) throw new Error(`room state not found: ${id}`);
    return state;
  }

  private requireRuntime(sessionId: string): SessionRuntime {
    const runtime = this.runtime.get(sessionId);
    if (!runtime) throw new Error(`runtime not found: ${sessionId}`);
    return runtime;
  }
}

function findLast<T>(items: T[], match: (item: T) => boolean): T | undefined {
  for (let i = items.length - 1; i >= 0; i -= 1) if (match(items[i]!)) return items[i];
  return undefined;
}

function push<T>(map: Map<string, T[]>, key: string, value: T) {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}
