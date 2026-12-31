/**
 * Turn-idle memory auto-capture & watermark coordinator (`learning/memory-capture.ts`).
 *
 * Privacy & durability invariants:
 * - Uses stable room-level `CaptureWatermark` (`room:<id>`, `downgradeFenceSeq`, `seatCursors`)
 *   instead of fragile `members[0]` anchors so single-seat archival never interrupts room capture.
 * - Preserves `captureDisabledScopes`-paused keys in `pendingKeys` via `issueAutoGrantDetailed`
 *   while permanently retiring only genuinely `revoked` sources.
 * - Reuses shared CJK+Latin `tokenizeText` from `retrieval.ts` and `paste-guard` for 0-token skipping.
 */
import {
  put,
  type Message,
  type NativeEvent,
  type RoomTrustTopology,
  type Session,
  type UnitOfWork,
} from "@keelbay/core";
import { hasNativeText, nativeKey } from "@keelbay/core/node";
import { z } from "zod";
import { fingerprint } from "../catalog.js";
import { messageKey, messageText } from "../history-contract.js";
import { id, requireThat } from "../host.js";
import type { Work } from "../model.js";
import { tokenizeText } from "../retrieval.js";
import type { AssetVersion, Scope } from "./asset-contract.js";
import { MEMORY_DEBOUNCE_MAX_SECONDS } from "./background.js";
import { normalizeLedgerText, type RevivalClass } from "./memory-ledger.js";
import type { Request } from "./model-roles.js";
import { extractExplicitQuestionSentence, guardUserTextForBackfill } from "./paste-guard.js";
import type { Registry } from "./registry.js";
import { eraseOnRevocation } from "./sweep.js";

export type PipelineDiagnostic = {
  at: string;
  source: "memory_capture" | "rsi_pipeline";
  stage: string;
  code: string
};

export function sanitizeDiagCode(err: unknown): string {
  if (err instanceof Error) {
    const msg = err.message.trim();
    if (/^[a-z0-9_:-]{1,80}$/i.test(msg)) return msg;
    const head = msg.split(/[:\s]/)[0] ?? "";
    if (/^[a-z0-9_-]{1,40}$/i.test(head)) return head;
    return err.name || "error";
  }
  return "unknown_error";
}

export type ConfirmationReason =
  | "ambiguous_revival"
  | "usercard_change"
  | "workspace_scope"
  | "shared_room_scope"
  | "updates_existing_memory"
  | "same_scope_topic_overlap";

export type CaptureWatermark = {
  id: string;
  sourceKind: "conversation" | "native" | "worknote";
  source: string;
  recipient: string;
  roomAnchorId?: string;
  trustTopology?: RoomTrustTopology;
  memberEligibilityEpoch?: number;
  seatCursors?: Record<string, number>;
  downgradeFenceSeq?: number;
  projectId?: string;
  bindingEpoch?: number;
  lastSeq?: number;
  seenKeys: string[];
  pendingKeys: string[];
  dispatchedKeys?: Record<string, string[]>;
  needsOwnerRetryKeys?: string[];
  retrySeq?: number;
  updatedAt: number;
};

export function activeWatermarkKeys(wm: CaptureWatermark | undefined): Set<string> {
  if (!wm) return new Set();
  const out = new Set<string>([...wm.seenKeys, ...wm.pendingKeys]);
  for (const batch of Object.values(wm.dispatchedKeys ?? {})) for (const k of batch) out.add(k);
  for (const k of wm.needsOwnerRetryKeys ?? []) out.add(k);
  return out;
}

type MaintenanceState = {
  admittedSinceLast: number;
  unreachedIds: string[];
  lastScheduledAt: number;
  unreachedSnapshots?: Record<string, string[]>;
};

export type DeferredWatermarkEvent = {
  id: string;
  wmId: string;
  kind: "conversation" | "native" | "worknote";
  seq: number;
  messageId?: string;
  conversationId?: string;
  sessionId?: string;
  nativeEventId?: string;
  workId?: string;
  workNoteKey?: string;
  at: number;
};

const MAX_BATCH_TURNS = 12;
const MAX_PENDING_KEYS = 512;
const MAX_SEEN_KEYS = 200;
const MAINTENANCE_ADMIT_THRESHOLD = 3;
const MAINTENANCE_MIN_INTERVAL_MS = 30_000;
const MIN_CAPTURE_TEXT_LEN = 6;

const RECOVERABLE_REASONS = new Set([
  "policy_changed", "paused", "evolution_paused", "foreground", "interrupted", "owner_restart",
  "model_unavailable", "model_timeout", "host_disconnected", "model_invocation_denied",
  "owner", "authorization_changed", "source_revoked", "capture_disabled",
]);
const PERMANENT_REVOKE_CODES = new Set([
  "source_revoked", "source_not_eligible", "missing_room_scope", "missing_source_scope", "unknown_learning_request",
]);

const isActiveSeat = (s: Session | undefined): s is Session =>
  Boolean(s && !s.archivedAt && s.communicationEnabled && s.provider !== "reader");

function normalizedTokens(text: string): Set<string> {
  return new Set(tokenizeText(
    normalizeLedgerText(text),
    { hanMode: "bigram_or_single", minLatinLen: 3, splitCode: false },
  ));
}

function tokenJaccard(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (!a.size || !b.size) return 0;
  let inter = 0;
  for (const t of a) if (b.has(t)) inter++;
  const union = a.size + b.size - inter;
  return union ? inter / union : 0;
}

function activeRoomMemberCount(r: Registry, roomId: string): number {
  let count = 0;
  for (const s of r.host.bus.sessions.values()) {
    if (!isActiveSeat(s)) continue;
    const member = r.host.member(roomId, s.id);
    if (member && member.historyScope !== "none") count++;
  }
  return count;
}

export function classifyAdmissionRisk(
  r: Registry,
  candidate: {
    kind: AssetVersion["kind"];
    topic: string;
    content: string;
    scope: Scope;
    requestedScope?: "session" | "room" | "project" | "workspace";
    actor: string;
    sourceConversation?: string;
    revival: RevivalClass;
  },
): ConfirmationReason | null {
  if (candidate.revival === "ambiguous") return "ambiguous_revival";
  if (candidate.kind === "usercard") return "usercard_change";
  if (candidate.scope.kind === "workspace" || candidate.requestedScope === "workspace") return "workspace_scope";
  const isSharedMultiRoom = (roomId: string | undefined) =>
    Boolean(roomId && r.host.roomTrustTopology(roomId) !== "personal_team" && activeRoomMemberCount(r, roomId) > 1);
  if (candidate.scope.kind === "room" && isSharedMultiRoom(candidate.scope.id)) return "shared_room_scope";
  if (candidate.sourceConversation && r.host.bus.conversations.get(candidate.sourceConversation)?.kind === "room" &&
    isSharedMultiRoom(candidate.sourceConversation)) {
    return "shared_room_scope";
  }

  const candTopic = normalizeLedgerText(candidate.topic);
  const candTokens = normalizedTokens(`${candidate.topic} ${candidate.content}`);
  const candScopeKey = fingerprint(candidate.scope);
  for (const existing of r.activeMemories()) {
    if (fingerprint(existing.scope) !== candScopeKey) continue;
    if (!existing.readers.some((t) => t.id === candidate.actor) && !r.canRead(existing, candidate.actor)) continue;
    if (normalizeLedgerText(existing.topic) === candTopic) return "updates_existing_memory";
    if (tokenJaccard(candTokens, normalizedTokens(`${existing.topic} ${existing.content}`)) >= 0.35)
      return "same_scope_topic_overlap";
  }
  return null;
}

export function isScopeCaptureDisabled(
  disabled: readonly string[] | undefined,
  ids: { roomId?: string; projectId?: string; sessionId?: string },
): boolean {
  if (!disabled?.length) return false;
  const set = new Set(disabled);
  return Boolean(
    (ids.roomId && (set.has(ids.roomId) || set.has("room:" + ids.roomId))) ||
    (ids.projectId && (set.has(ids.projectId) || set.has("project:" + ids.projectId))) ||
    (ids.sessionId && (set.has(ids.sessionId) || set.has("session:" + ids.sessionId))),
  );
}

type PendingEvent =
  | { kind: "message"; messageId: string; conversationId: string; seq: number }
  | { kind: "native"; sessionId: string; nativeEventId: string; seq: number }
  | { kind: "work"; workId: string; seq?: number };

function transferKeysLossless(
  pending: readonly string[],
  incoming: readonly string[],
  maxPending = MAX_PENDING_KEYS,
  position: "front" | "back" = "front",
): { nextPending: string[]; moved: string[]; remaining: string[] } {
  const existing = new Set(pending);
  const seenIn = new Set<string>();
  const uniqueIncoming: string[] = [];
  for (const k of incoming) {
    if (existing.has(k) || seenIn.has(k)) continue;
    seenIn.add(k);
    uniqueIncoming.push(k);
  }
  const free = Math.max(0, maxPending - pending.length);
  const moved = uniqueIncoming.slice(0, free);
  const remaining = uniqueIncoming.slice(free);
  return { nextPending: position === "front" ? [...moved, ...pending] : [...pending, ...moved], moved, remaining };
}

export class MemoryAutoCapture {
  private readonly watermarks: Map<string, CaptureWatermark>;
  private readonly maintState: Map<string, MaintenanceState>;
  private readonly doneKeys: Map<string, { at: number }>;
  private readonly deferredEvents: Map<string, DeferredWatermarkEvent>;
  private pendingQueue: PendingEvent[] = [];
  private readonly diagnostics: PipelineDiagnostic[] = [];
  private microtaskScheduled = false;
  private idleTimer?: ReturnType<typeof setTimeout>;
  private closed = false;

  constructor(
    private readonly registry: Registry,
    private readonly makeRequest: (input: {
      operation: "memory_backfill" | "memory_maintenance";
      refs: string[];
      idempotencyKey: string
    }) => Request,
  ) {
    this.watermarks = registry.host.store.records("memory.watermarks");
    this.maintState = registry.host.store.records("memory.maintenance_state");
    this.doneKeys = registry.host.store.records("memory.watermark_done");
    this.deferredEvents = registry.host.store.records("memory.pending_events");
  }

  private recordDiagnostic(stage: string, err: unknown) {
    this.diagnostics.push({
      at: new Date().toISOString(),
      source: "memory_capture",
      stage,
      code: sanitizeDiagCode(err),
    });
    if (this.diagnostics.length > 40) this.diagnostics.splice(0, this.diagnostics.length - 40);
  }

  recentDiagnostics(): PipelineDiagnostic[] { return [...this.diagnostics]; }
  private doneRecordId(wmId: string, key: string): string {
    return fingerprint(["wm_done/v1", wmId, key]);
  }
  private isKeyDone(wmId: string, key: string): boolean {
    return this.doneKeys.has(this.doneRecordId(wmId, key));
  }

  private findNativeEvent(nativeEventId: string): { event: NativeEvent; index: number } | undefined {
    const events = this.registry.host.bus.nativeEvents;
    for (let i = events.length - 1; i >= 0; i--) {
      if (events[i]!.id === nativeEventId) return { event: events[i]!, index: i };
    }
    return undefined;
  }

  private markDone(tx: UnitOfWork, wmId: string, keys: readonly string[]) {
    const now = Date.now();
    for (const k of keys) {
      const rid = this.doneRecordId(wmId, k);
      const rec = { at: now };
      this.registry.host.store.putRecord(tx, "memory.watermark_done", rid, rec);
      put(tx, this.doneKeys, rid, rec);
    }
  }

  private saveDeferred(tx: UnitOfWork, ev: DeferredWatermarkEvent) {
    if (this.deferredEvents.has(ev.id)) return;
    this.registry.host.store.putRecord(tx, "memory.pending_events", ev.id, ev);
    put(tx, this.deferredEvents, ev.id, ev);
  }

  private removeDeferred(tx: UnitOfWork, evId: string) {
    const prev = this.deferredEvents.get(evId);
    if (!prev) return;
    this.registry.host.store.removeRecord(tx, "memory.pending_events", evId);
    tx.rollback(() => this.deferredEvents.set(evId, prev));
    this.deferredEvents.delete(evId);
  }

  private clearDeferredForWatermark(tx: UnitOfWork, wmId: string) {
    for (const [defId, d] of [...this.deferredEvents.entries()]) if (d.wmId === wmId)
      this.removeDeferred(tx, defId);
  }

  private deleteWatermark(tx: UnitOfWork, wmId: string, wm: CaptureWatermark) {
    this.registry.host.store.removeRecord(tx, "memory.watermarks", wmId);
    tx.rollback(() => this.watermarks.set(wmId, wm));
    this.watermarks.delete(wmId);
    this.clearDeferredForWatermark(tx, wmId);
  }

  private hasEarlierDeferred(wmId: string, seq: number): boolean {
    for (const d of this.deferredEvents.values()) if (d.wmId === wmId && d.seq > 0 && d.seq < seq) return true;
    return false;
  }

  private drainDeferredEvents(tx: UnitOfWork, onlyWmId?: string): boolean {
    if (!this.captureEnabled()) return false;
    const { host } = this.registry;
    const rows = [...this.deferredEvents.values()]
      .filter((d) => !onlyWmId || d.wmId === onlyWmId)
      .sort((a, b) => a.seq - b.seq || a.at - b.at || a.id.localeCompare(b.id));
    let drainedAny = false;

    const tryAcceptDeferred = (
      d: DeferredWatermarkEvent, wm: CaptureWatermark, key: string, seq: number | undefined,
      verdict: { allowed: boolean; code?: string }, recipientOverride?: string,
    ): boolean => {
      const nextSeq = seq !== undefined
        ? (this.hasEarlierDeferred(wm.id, seq) ? wm.lastSeq : Math.max(wm.lastSeq ?? 0, seq))
        : undefined;
      if (activeWatermarkKeys(wm).has(key) || this.isKeyDone(wm.id, key)) {
        if (nextSeq !== undefined || recipientOverride) {
          this.updateWatermark(
            tx,
            wm,
            {
              ...wm,
              ...(recipientOverride ? { recipient: recipientOverride } : {}),
              ...(nextSeq !== undefined ? { lastSeq: nextSeq } : {}),
            },
          );
        }
        this.removeDeferred(tx, d.id);
        return false;
      }
      if (!verdict.allowed) {
        if (verdict.code === "source_revoked" || verdict.code === "source_not_eligible")
          this.removeDeferred(tx, d.id);
        return false;
      }
      this.updateWatermark(tx, wm, {
        ...wm,
        ...(nextSeq !== undefined ? { lastSeq: nextSeq } : {}),
        pendingKeys: [...wm.pendingKeys, key],
        updatedAt: Date.now(),
      });
      this.removeDeferred(tx, d.id);
      return true;
    };

    for (const d of rows) {
      const wm = this.watermarks.get(d.wmId);
      if (!wm) {
        this.removeDeferred(tx, d.id);
        continue;
      }
      if (wm.pendingKeys.length >= MAX_PENDING_KEYS) continue;
      if (d.kind === "conversation" && d.messageId) {
        const m = host.sourceMessage(d.messageId);
        if (!m ||
          (wm.downgradeFenceSeq !== undefined && m.seq <= wm.downgradeFenceSeq)) {
          this.removeDeferred(tx, d.id);
          continue;
        }
        const rec = wm.roomAnchorId ? (this.anyEligibleOwnerMember(m.conversationId) ?? wm.recipient) : wm.recipient;
        const v = this.registry.admission.checkConversationSource(
          { conversationId: m.conversationId, messageId: m.id, recipient: rec, senderId: m.senderId },
          "memory_capture",
          "auto",
        );
        if (tryAcceptDeferred(d, wm, messageKey(m), m.seq, v, rec)) drainedAny = true;
      }
      else if (d.kind === "native" && d.nativeEventId && d.sessionId) {
        const ne = this.findNativeEvent(d.nativeEventId)?.event;
        if (!ne || !hasNativeText(ne)) {
          this.removeDeferred(tx, d.id);
          continue;
        }
        const v = this.registry.admission.checkConversationSource(
          { conversationId: d.sessionId, nativeRowId: ne.id, recipient: wm.recipient },
          "memory_capture",
          "auto",
        );
        if (tryAcceptDeferred(d, wm, nativeKey(ne.nativeEventId, ne.kind, ne.nativeTime, ne.text), d.seq, v))
          drainedAny = true;
      }
      else if (d.kind === "worknote" && d.workId && d.workNoteKey) {
        const w = host.store.records<Work>("work").get(d.workId);
        if (!w || w.control === "cancelled") {
          this.removeDeferred(tx, d.id);
          continue;
        }
        const v = this.registry.admission.checkWork(
          w,
          "memory_capture",
          { mode: "auto", actor: wm.recipient, checkPool: false },
        );
        if (tryAcceptDeferred(d, wm, d.workNoteKey, undefined, v)) drainedAny = true;
      } else {
        this.removeDeferred(tx, d.id);
      }
    }
    return drainedAny;
  }

  private captureEnabled(): boolean {
    const { runtime } = this.registry;
    const p = runtime.policy;
    return runtime.enabled("memory") && !p.paused && p.autoCapture === true &&
      (p.backfill === "on" || p.backfill === "shadow") &&
      Boolean(p.models?.bindings.memory_backfill);
  }

  requestImmediateFlush(source: Message | NativeEvent) {
    const { runtime, admission } = this.registry;
    if (this.closed || !runtime.enabled("memory") || runtime.policy.paused) return;
    const args = "conversationId" in source
      ? {
        conversationId: source.conversationId,
        messageId: source.id,
        senderId: source.senderId,
        recipient: this.resolveConversationRecipient(source.conversationId),
      }
      : { conversationId: source.sessionId, nativeRowId: source.id, recipient: source.sessionId };
    if (args.recipient && admission.checkConversationSource(args, "memory_capture", "auto").allowed)
      this.flush(true);
  }

  roomAnchorId(conversationId: string): string { return "room:" + conversationId; }

  private eligibleOwnerMembers(conversationId: string): string[] {
    const { host } = this.registry;
    return [...host.bus.sessions.values()]
      .filter((s) => isActiveSeat(s) &&
        Boolean(host.member(conversationId, s.id)?.historyScope !== "none" && host.member(conversationId, s.id)))
      .sort((
        a,
        b,
      ) => (host.grant(conversationId, a.id)?.delegate
        ? 0
        : 1) - (host.grant(conversationId, b.id)?.delegate
        ? 0
        : 1) ||
        a.id.localeCompare(b.id))
      .map((s) => s.id);
  }

  anyEligibleOwnerMember(conversationId: string): string | undefined {
    return this.eligibleOwnerMembers(conversationId)[0];
  }

  private resolveConversationRecipient(conversationId: string): string | undefined {
    const { host } = this.registry;
    const conv = host.bus.conversations.get(conversationId);
    if (!conv) return undefined;
    if (conv.kind === "direct" && conversationId.startsWith("dm_")) {
      const sid = conversationId.slice(3);
      return isActiveSeat(host.bus.sessions.get(sid)) ? sid : undefined;
    }
    return conv.kind === "room" ? this.anyEligibleOwnerMember(conversationId) : undefined;
  }

  downgradeFenceSeqForRoom(roomId: string): number {
    const anchor = this.roomAnchorId(roomId);
    let maxFence = 0;
    for (const wm of this.watermarks.values()) {
      if ((wm.source === roomId || wm.roomAnchorId === anchor) && (wm.downgradeFenceSeq ?? 0) > maxFence)
        maxFence = wm.downgradeFenceSeq!;
    }
    return maxFence;
  }

  isConversationMessageFenced(roomId: string, keyOrOrigin: string): boolean {
    const fence = this.downgradeFenceSeqForRoom(roomId);
    if (fence <= 0 || this.registry.host.bus.conversations.get(roomId)?.kind !== "room") return false;
    const raw = keyOrOrigin.startsWith("msg:") ? keyOrOrigin.slice(4) : keyOrOrigin;
    if (raw.startsWith("worknote:")) return false;
    const msgId = raw.split("@")[0];
    if (!msgId) return false;
    const msg = this.registry.host.sourceMessage(msgId);
    return !msg || (msg.conversationId === roomId && msg.seq <= fence);
  }

  writeDowngradeFence(tx: UnitOfWork, roomId: string, _reason = "downgrade") {
    const { host, runtime, context } = this.registry;
    const fenceSeq = host.bus.lastMessageSeq(roomId);
    const anchor = this.roomAnchorId(roomId);
    const now = Date.now();
    let maxEffectiveFence = fenceSeq;
    let touchedRoomWm = false;
    const jobsToCancel = new Set<string>();

    for (const [wmId, wm] of [...this.watermarks.entries()]) {
      if (wm.source !== roomId && wm.roomAnchorId !== anchor) continue;
      touchedRoomWm = true;
      const nextFence = Math.max(wm.downgradeFenceSeq ?? 0, wm.lastSeq ?? 0, fenceSeq);
      if (nextFence > maxEffectiveFence) maxEffectiveFence = nextFence;

      const retiredKeys: string[] = [];
      let nextDispatched: Record<string, string[]> | undefined;
      for (const [jobId, batchKeys] of Object.entries(wm.dispatchedKeys ?? {})) {
        const kept: string[] = [];
        let anyFenced = false;
        for (const k of batchKeys) {
          if (k.startsWith("worknote:")) {
            kept.push(k);
            continue;
          }
          const msg = k.split("@")[0] ? host.sourceMessage(k.split("@")[0]!) : undefined;
          if (!msg ||
            (msg.conversationId === roomId && msg.seq <= nextFence)) {
            retiredKeys.push(k);
            anyFenced = true;
          }
          else kept.push(k);
        }
        if (anyFenced) jobsToCancel.add(jobId);
        if (kept.length) (nextDispatched ??= {})[jobId] = kept;
      }
      if (retiredKeys.length) this.markDone(tx, wmId, retiredKeys);

      const fenced: CaptureWatermark = {
        ...wm,
        roomAnchorId: wm.sourceKind === "conversation" ? anchor : wm.roomAnchorId,
        trustTopology: "shared_boundary",
        memberEligibilityEpoch: (wm.memberEligibilityEpoch ?? 1) + 1,
        downgradeFenceSeq: nextFence,
        lastSeq: Math.max(wm.lastSeq ?? 0, nextFence),
        seenKeys: retiredKeys.length ? [...wm.seenKeys, ...retiredKeys].slice(-MAX_SEEN_KEYS) : wm.seenKeys,
        pendingKeys: [],
        updatedAt: now,
      };
      if (nextDispatched) fenced.dispatchedKeys = nextDispatched;
      else delete fenced.dispatchedKeys;
      delete fenced.needsOwnerRetryKeys;
      this.saveWatermark(tx, fenced);
      this.clearDeferredForWatermark(tx, wmId);
    }

    for (const job of runtime.activeJobs()) {
      if (job.mode !== "memory" || jobsToCancel.has(job.id)) continue;
      if (job.refs.some((ref) => {
        const meta = context.grantMeta(ref);
        if (!meta || meta.source !== roomId || !meta.key || meta.key.startsWith("worknote:")) return false;
        const msg = meta.key.split("@")[0] ? host.sourceMessage(meta.key.split("@")[0]!) : undefined;
        return !msg || (msg.conversationId === roomId && msg.seq <= maxEffectiveFence);
      })) jobsToCancel.add(job.id);
    }
    for (const jobId of jobsToCancel) runtime.cancelInTx(tx, jobId, "source_revoked");

    if (!touchedRoomWm) {
      const projects = context.activeProjectsForSource(roomId);
      const projectId = projects.length === 1 ? projects[0] : undefined;
      this.saveWatermark(tx, {
        id: `conv:${anchor}:${projectId ?? ""}`, sourceKind: "conversation", source: roomId,
        recipient: this.anyEligibleOwnerMember(roomId) ?? anchor, roomAnchorId: anchor,
        trustTopology: "shared_boundary", memberEligibilityEpoch: 1, downgradeFenceSeq: fenceSeq, lastSeq: fenceSeq,
        seenKeys: [], pendingKeys: [], ...(projectId ? { projectId } : {}), updatedAt: now,
      });
    }
  }

  revokeSeatCapture(tx: UnitOfWork, sessionId: string, onlyRoomId?: string) {
    for (const [wmId, wm] of [...this.watermarks.entries()]) {
      if (wm.roomAnchorId) {
        if (onlyRoomId && wm.source !== onlyRoomId) continue;
        if (!(wm.seatCursors && sessionId in wm.seatCursors) && wm.recipient !== sessionId) continue;
        const nextCursors = wm.seatCursors ? { ...wm.seatCursors } : undefined;
        if (nextCursors) delete nextCursors[sessionId];
        const updated: CaptureWatermark = {
          ...wm, recipient: this.anyEligibleOwnerMember(wm.source) ?? wm.roomAnchorId,
          memberEligibilityEpoch: (wm.memberEligibilityEpoch ?? 1) + 1, updatedAt: Date.now(),
        };
        if (nextCursors && Object.keys(nextCursors).length)
          updated.seatCursors = nextCursors;
        else delete updated.seatCursors;
        this.saveWatermark(tx, updated);
        continue;
      }
      if (onlyRoomId) {
        if (wm.sourceKind === "worknote" && wm.source === onlyRoomId && wm.recipient === sessionId)
          this.deleteWatermark(tx, wmId, wm);
        continue;
      }
      const isPrivate =
        (wm.sourceKind === "native" && (wm.source === sessionId || wm.recipient === sessionId)) ||
        (wm.sourceKind === "conversation" && wm.source === "dm_" + sessionId) ||
        (wm.sourceKind === "worknote" && wm.recipient === sessionId);
      if (isPrivate) this.deleteWatermark(tx, wmId, wm);
    }
  }

  private saveWatermark(tx: UnitOfWork, wm: CaptureWatermark) {
    this.registry.host.store.putRecord(tx, "memory.watermarks", wm.id, wm);
    put(tx, this.watermarks, wm.id, wm);
  }

  private updateWatermark(tx: UnitOfWork, base: CaptureWatermark | undefined, patch: CaptureWatermark) {
    const dispatched = patch.dispatchedKeys ?? base?.dispatchedKeys;
    const retryNeeded = patch.needsOwnerRetryKeys ?? base?.needsOwnerRetryKeys;
    const seatCursors = patch.seatCursors ?? base?.seatCursors;
    const merged: CaptureWatermark = {
      ...patch,
      ...((patch.roomAnchorId ?? base?.roomAnchorId) ? { roomAnchorId: patch.roomAnchorId ?? base?.roomAnchorId } : {}),
      ...((patch.trustTopology ?? base?.trustTopology)
        ? { trustTopology: patch.trustTopology ?? base?.trustTopology }
        : {}),
      ...((patch.memberEligibilityEpoch ?? base?.memberEligibilityEpoch) !== undefined
        ? { memberEligibilityEpoch: patch.memberEligibilityEpoch ?? base?.memberEligibilityEpoch }
        : {}),
      ...(seatCursors && Object.keys(seatCursors).length ? { seatCursors } : {}),
      ...((patch.downgradeFenceSeq ?? base?.downgradeFenceSeq) !== undefined
        ? { downgradeFenceSeq: patch.downgradeFenceSeq ?? base?.downgradeFenceSeq }
        : {}),
      ...((patch.retrySeq ?? base?.retrySeq) !== undefined ? { retrySeq: patch.retrySeq ?? base?.retrySeq } : {}),
      ...(dispatched && Object.keys(dispatched).length ? { dispatchedKeys: dispatched } : {}),
      ...(retryNeeded?.length ? { needsOwnerRetryKeys: [...new Set(retryNeeded)] } : {}),
    };
    this.saveWatermark(tx, merged);
    return merged;
  }

  listOwnerRetryKeys() {
    return [...this.watermarks.values()]
      .filter((wm) => (wm.needsOwnerRetryKeys?.length ?? 0) > 0)
      .map((wm) => ({
        watermarkId: wm.id,
        source: wm.source,
        recipient: wm.recipient,
        keys: [...wm.needsOwnerRetryKeys!],
        updatedAt: wm.updatedAt,
      }));
  }

  resolveOwnerRetryKeys(watermarkId: string, action: "retry" | "dismiss") {
    const wm = this.watermarks.get(watermarkId);
    requireThat(wm && (wm.needsOwnerRetryKeys?.length ?? 0) > 0, "unavailable", 404);
    const keys = [...wm.needsOwnerRetryKeys!];
    if (action === "dismiss") {
      this.registry.host.store.command(this.registry.host.bus, (tx) => {
        this.markDone(tx, watermarkId, keys);
        const updated: CaptureWatermark = {
          ...wm,
          seenKeys: [...wm.seenKeys, ...keys].slice(-MAX_SEEN_KEYS),
          updatedAt: Date.now(),
        };
        delete updated.needsOwnerRetryKeys;
        this.saveWatermark(tx, updated);
        this.drainDeferredEvents(tx, watermarkId);
      });
      return { watermarkId, action, count: keys.length, remaining: 0 };
    }
    const transferred = transferKeysLossless(wm.pendingKeys, keys, MAX_PENDING_KEYS, "front");
    if (transferred.moved.length === 0)
      return { watermarkId, action, count: 0, remaining: transferred.remaining.length };
    this.registry.host.store.command(this.registry.host.bus, (tx) => {
      const updated: CaptureWatermark = {
        ...wm,
        pendingKeys: transferred.nextPending,
        retrySeq: (wm.retrySeq ?? 0) + 1,
        updatedAt: 0,
      };
      if (transferred.remaining.length)
        updated.needsOwnerRetryKeys = transferred.remaining;
      else delete updated.needsOwnerRetryKeys;
      this.saveWatermark(tx, updated);
    });
    this.scheduleIdleFlush();
    return { watermarkId, action, count: transferred.moved.length, remaining: transferred.remaining.length };
  }

  reconcileDispatchedWatermarks(): { recovered: number; finished: number; heldUnknown: number } {
    let recovered = 0;
    let finished = 0;
    let heldUnknown = 0;
    const { host, context, runtime } = this.registry;
    if (this.closed || host.store.isClosed) return { recovered, finished, heldUnknown };
    const canDrain = this.captureEnabled();

    for (const wm0 of [...this.watermarks.values()]) {
      const dispatched = wm0.dispatchedKeys;
      const hasDeferred = canDrain && [...this.deferredEvents.values()].some((d) => d.wmId === wm0.id);
      if ((!dispatched || !Object.keys(dispatched).length) && !hasDeferred) continue;
      if (!dispatched || !Object.keys(dispatched).length) {
        host.store.command(host.bus, (tx) => { this.drainDeferredEvents(tx, wm0.id); });
        continue;
      }

      const nextDispatched: Record<string, string[]> = { ...dispatched };
      let nextSeen = [...wm0.seenKeys];
      let nextPending = [...wm0.pendingKeys];
      let nextRetry = [...(wm0.needsOwnerRetryKeys ?? [])];
      const toMarkDone: string[] = [];
      let wmRecovered = 0;
      let changed = false;

      for (const [jobId, rawBatchKeys] of Object.entries(dispatched)) {
        let batchKeys = rawBatchKeys;
        if (wm0.sourceKind === "conversation" && (wm0.downgradeFenceSeq ?? 0) > 0) {
          const unfenced: string[] = [];
          const fencedOut: string[] = [];
          for (const k of rawBatchKeys) (this.isConversationMessageFenced(wm0.source, k)
            ? fencedOut
            : unfenced).push(k);
          if (fencedOut.length) {
            nextSeen = [...nextSeen, ...fencedOut].slice(-MAX_SEEN_KEYS);
            toMarkDone.push(...fencedOut);
            changed = true;
            batchKeys = unfenced;
            if (!batchKeys.length) {
              delete nextDispatched[jobId];
              continue;
            }
          }
        }
        const job = runtime.job(jobId);
        if (!job) {
          delete nextDispatched[jobId];
          nextRetry = [...new Set([
            ...nextRetry,
            ...batchKeys,
          ])];
          heldUnknown += batchKeys.length;
          changed = true;
          continue;
        }
        if (job.state === "queued" || job.state === "running") continue;
        if (job.state === "finished") {
          delete nextDispatched[jobId];
          nextSeen = [
            ...nextSeen,
            ...batchKeys,
          ].slice(-MAX_SEEN_KEYS);
          toMarkDone.push(...batchKeys);
          finished += batchKeys.length;
          changed = true;
          continue;
        }
        const provablyUnsent = Boolean(job.model) && !job.model!.accountHash &&
          (job.model!.charge === "not_sent" ||
            (job.state === "cancelled" && !job.model!.lease && job.model!.charge === undefined));
        if (!provablyUnsent) {
          delete nextDispatched[jobId];
          nextRetry = [...new Set([
            ...nextRetry,
            ...batchKeys,
          ])];
          heldUnknown += batchKeys.length;
          changed = true;
          continue;
        }
        if ((job.state === "cancelled" || job.state === "failed") && RECOVERABLE_REASONS.has(job.reason ?? "")) {
          const toRecover: string[] = [];
          const pausedKeys: string[] = [];
          const revokedKeys: string[] = [];
          for (const k of batchKeys) {
            const covering = context.grantsCoveringKey(job.refs, wm0.source, k);
            if (!covering.length) {
              revokedKeys.push(k);
              continue;
            }
            const verdicts = covering.map((gid) => this.registry.admission.checkGrant(gid, "memory_capture"));
            if (verdicts.every((v) => v.allowed)) toRecover.push(k);
            else if (verdicts.some((v) => !v.allowed && PERMANENT_REVOKE_CODES.has(v.code))) revokedKeys.push(k);
            else pausedKeys.push(k);
          }
          if (revokedKeys.length) {
            nextSeen = [...nextSeen, ...revokedKeys].slice(-MAX_SEEN_KEYS);
            toMarkDone.push(...revokedKeys);
            changed = true;
          }
          if (toRecover.length && !revokedKeys.length && !pausedKeys.length && job.model?.key &&
            !runtime.canRetryKey(job.model.key)) {
            delete nextDispatched[jobId];
            nextRetry = [...new Set([
              ...nextRetry,
              ...toRecover,
            ])];
            heldUnknown += toRecover.length;
            changed = true;
            continue;
          }
          const transferred = transferKeysLossless(nextPending, toRecover, MAX_PENDING_KEYS, "front");
          nextPending = transferred.nextPending;
          wmRecovered += transferred.moved.length;
          recovered += transferred.moved.length;
          if (transferred.moved.length > 0) changed = true;
          const stillDispatched = [...pausedKeys, ...transferred.remaining];
          if (stillDispatched.length) {
            if (stillDispatched.length !== batchKeys.length) changed = true;
            nextDispatched[jobId] = stillDispatched;
          }
          else {
            delete nextDispatched[jobId];
            changed = true;
          }
        }
        else {
          delete nextDispatched[jobId];
          nextSeen = [
            ...nextSeen,
            ...batchKeys,
          ].slice(-MAX_SEEN_KEYS);
          toMarkDone.push(...batchKeys);
          this.recordDiagnostic("backfill_terminal_drop", new Error(job.reason ?? job.state));
          changed = true;
        }
      }
      if (changed || hasDeferred) {
        host.store.command(host.bus, (tx) => {
          if (toMarkDone.length) this.markDone(tx, wm0.id, toMarkDone);
          if (changed) {
            const updated: CaptureWatermark = {
              ...wm0, seenKeys: nextSeen, pendingKeys: nextPending,
              ...(wm0.retrySeq !== undefined ? { retrySeq: wm0.retrySeq } : {}),
              ...(Object.keys(nextDispatched).length ? { dispatchedKeys: nextDispatched } : {}),
              ...(nextRetry.length ? { needsOwnerRetryKeys: nextRetry } : {}),
              updatedAt: wmRecovered > 0 ? 0 : wm0.updatedAt,
            };
            if (!Object.keys(nextDispatched).length) delete updated.dispatchedKeys;
            if (!nextRetry.length) delete updated.needsOwnerRetryKeys;
            this.saveWatermark(tx, updated);
          }
          if (canDrain) this.drainDeferredEvents(tx, wm0.id);
        });
      }
    }
    if (recovered > 0) this.scheduleIdleFlush();
    return { recovered, finished, heldUnknown };
  }

  private saveMaintState(tx: UnitOfWork, state: MaintenanceState) {
    this.registry.host.store.putRecord(tx, "memory.maintenance_state", "workspace", state);
    put(tx, this.maintState, "workspace", state);
  }

  private getMaintState(): MaintenanceState {
    return this.maintState.get("workspace") ?? { admittedSinceLast: 0, unreachedIds: [], lastScheduledAt: 0 };
  }

  pendingUnreachedIds(): string[] {
    return this.getMaintState().unreachedIds.filter((vid) => {
      const v = this.registry.version(vid);
      return Boolean(v && v.mode === "memory" && !v.redacted && this.registry.status(v) === "current");
    });
  }

  unreachedSnapshotFor(key: string): string[] {
    const snap = this.getMaintState().unreachedSnapshots?.[key];
    return snap ? [...snap] : [];
  }

  clearHandledUnreached(tx: UnitOfWork, handledVersionIds: readonly string[], key?: string) {
    const cur = this.getMaintState();
    const handled = new Set(handledVersionIds);
    const remaining = cur.unreachedIds.filter((vid) => {
      if (handled.has(vid)) return false;
      const v = this.registry.version(vid);
      return Boolean(v && v.mode === "memory" && !v.redacted && this.registry.status(v) === "current");
    });
    const nextSnaps = cur.unreachedSnapshots ? { ...cur.unreachedSnapshots } : undefined;
    const snapDeleted = Boolean(key && nextSnaps && key in nextSnaps);
    if (snapDeleted && nextSnaps) delete nextSnaps[key!];
    if (remaining.length !== cur.unreachedIds.length || snapDeleted) {
      this.saveMaintState(
        tx,
        {
          ...cur,
          unreachedIds: remaining,
          ...(nextSnaps && Object.keys(nextSnaps).length
            ? { unreachedSnapshots: nextSnaps }
            : { unreachedSnapshots: undefined }),
        },
      );
    }
  }

  noteAdmitted(tx: UnitOfWork, _versionId: string) {
    const cur = this.getMaintState();
    this.saveMaintState(tx, { ...cur, admittedSinceLast: cur.admittedSinceLast + 1 });
  }

  noteUnreached(tx: UnitOfWork, memoryIds: readonly string[]) {
    if (!memoryIds.length) return;
    const cur = this.getMaintState();
    this.saveMaintState(tx, { ...cur, unreachedIds: [...new Set([...cur.unreachedIds, ...memoryIds])].slice(0, 24) });
  }

  private hasPrecedingQuestionForMessage(m: Message, recipient: string): boolean {
    const { host } = this.registry;
    const prior = [...host.bus.latestMessages(m.conversationId)].filter((x) => x.seq < m.seq &&
      !x.dispatch).sort((
      a,
      b,
    ) => b.seq - a.seq)[0];
    return Boolean(
      prior && prior.senderId !== "user" && !host.bus.incompleteNativeReply(prior) &&
      host.canReadMessage(recipient, prior) &&
        host.allowedParents(recipient, host.messageOrigins(prior), m.conversationId) &&
      extractExplicitQuestionSentence(messageText(prior)),
    );
  }

  private hasPrecedingQuestionForNative(
    sessionId: string,
    epoch: number,
    sourceVersion: string | undefined,
    target: NativeEvent,
  ): boolean {
    const { host } = this.registry;
    const found = this.findNativeEvent(target.id);
    if (!found || found.index <= 0) return false;
    for (let i = found.index - 1; i >= 0; i--) {
      const prev = host.bus.nativeEvents[i]!;
      if (prev.sessionId !== sessionId || (prev.bindingEpoch ?? 1) !== epoch ||
        (sourceVersion && prev.sourceVersion !== sourceVersion))
        continue;
      if (prev.kind === "input") return false;
      if (prev.kind === "output" && hasNativeText(prev) && !prev.clipped) {
        return host.allowedParents(sessionId, host.origins(sessionId, epoch, prev.nativeTime)) &&
          Boolean(extractExplicitQuestionSentence(prev.text));
      }
    }
    return false;
  }

  private isForegroundBusy(wm: CaptureWatermark): boolean {
    const { host } = this.registry;
    if (host.bus.runtime.get(wm.recipient)?.execution === "running") return true;
    if (host.bus.conversations.get(wm.source)?.kind === "room") {
      for (const s of host.bus.sessions.values()) {
        if (!s.archivedAt && s.communicationEnabled && host.bus.runtime.get(s.id)?.execution === "running" &&
          host.member(wm.source, s.id))
          return true;
      }
    }
    return false;
  }

  private scheduleIdleFlush() {
    if (this.closed || !this.captureEnabled()) return;
    if (this.idleTimer) clearTimeout(this.idleTimer);
    const debounceMs = Math.min(this.registry.runtime.policy.idleSeconds, MEMORY_DEBOUNCE_MAX_SECONDS) * 1000;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined;
      if (this.closed || this.registry.host.store.isClosed) return;
      const res = this.flush(false);
      if (res.scheduledBackfill > 0 || res.scheduledMaintenance > 0) this.registry.runtime.tick();
    }, Math.max(50, debounceMs));
    this.idleTimer.unref?.();
  }

  private queueEvent(ev: PendingEvent) {
    if (this.closed || !this.captureEnabled()) return;
    this.pendingQueue.push(ev);
    if (!this.microtaskScheduled) {
      this.microtaskScheduled = true;
      queueMicrotask(() => {
        this.microtaskScheduled = false;
        this.persistPending();
      });
    }
  }

  persistPending() {
    if (this.closed) return;
    if (!this.captureEnabled() || this.registry.host.store.isClosed) {
      this.pendingQueue.splice(0);
      return;
    }
    if (!this.pendingQueue.length && !this.deferredEvents.size) return;
    const batch = this.pendingQueue.splice(0);
    const now = Date.now();
    let addedPending = false;
    try {
      this.registry.host.store.tx.run((tx) => {
        if (this.deferredEvents.size && this.drainDeferredEvents(tx)) addedPending = true;
        for (const ev of batch) {
          if (ev.kind === "message"
            ? this.ingestMessage(tx, ev, now)
            : ev.kind === "native" ? this.ingestNative(tx, ev, now) : this.ingestWork(tx, ev, now)) {
            addedPending = true;
          }
        }
      });
    } catch (err) {
      if (batch.length) this.pendingQueue.unshift(...batch);
      this.recordDiagnostic("persist_watermarks", err);
    }
    if (addedPending) this.scheduleIdleFlush();
  }

  private ingestMessage(tx: UnitOfWork, ev: Extract<PendingEvent, { kind: "message" }>, now: number): boolean {
    const { host, context } = this.registry;
    const m = host.sourceMessage(ev.messageId);
    if (!m || m.senderId !== "user" || m.source !== "user" || m.dispatch || m.derivedFrom?.length || m.acceptanceRef ||
      host.bus.incompleteNativeReply(m))
      return false;
    const body = messageText(m).trim();
    if (!body || body.startsWith("keelbay.replay/1 ")) return false;
    const conv = host.bus.conversations.get(m.conversationId);
    const recipient = conv ? this.resolveConversationRecipient(m.conversationId) : undefined;
    if (!conv || !recipient) return false;
    if (body.length < MIN_CAPTURE_TEXT_LEN && !this.hasPrecedingQuestionForMessage(m, recipient)) return false;
    if (guardUserTextForBackfill(body).mode === "skipped_bulk_paste") return false;
    const projects = context.activeProjectsForSource(m.conversationId);
    const projectId = projects.length === 1 ? projects[0] : undefined;
    if (!this.registry.admission.checkConversationSource(
      { conversationId: m.conversationId, messageId: m.id, recipient, senderId: m.senderId },
      "memory_capture",
      "auto",
    ).allowed)
      return false;

    const isRoom = conv.kind === "room";
    const anchor = isRoom ? this.roomAnchorId(m.conversationId) : undefined;
    const wmId = isRoom
      ? `conv:${anchor}:${projectId ?? ""}`
      : `conv:${m.conversationId}:${recipient}:${projectId ?? ""}`;
    const prev = this.watermarks.get(wmId);
    const key = messageKey(m);
    if ((prev?.downgradeFenceSeq !== undefined && m.seq <= prev.downgradeFenceSeq) ||
      (prev?.lastSeq !== undefined && m.seq <= prev.lastSeq))
      return false;
    if (activeWatermarkKeys(prev).has(key) || this.isKeyDone(wmId, key)) return false;
    if ((prev?.pendingKeys.length ?? 0) >= MAX_PENDING_KEYS) {
      this.saveDeferred(
        tx,
        {
          id: `conv:${m.id}`,
          wmId,
          kind: "conversation",
          seq: m.seq,
          messageId: m.id,
          conversationId: m.conversationId,
          at: now,
        },
      );
      return false;
    }
    const nextLastSeq = this.hasEarlierDeferred(wmId, m.seq)
      ? (prev?.lastSeq ?? 0)
      : Math.max(prev?.lastSeq ?? 0, m.seq);
    const seatCursors = isRoom
      ? Object.fromEntries(this.eligibleOwnerMembers(m.conversationId).map((sid) => [
        sid,
        Math.max(prev?.seatCursors?.[sid] ?? 0, m.seq),
      ]))
      : undefined;
    this.updateWatermark(tx, prev, {
      id: wmId, sourceKind: "conversation", source: m.conversationId, recipient,
      ...(anchor ? { roomAnchorId: anchor } : {}),
      ...(isRoom
        ? {
          trustTopology: host.roomTrustTopology(m.conversationId),
          memberEligibilityEpoch: prev?.memberEligibilityEpoch ?? 1,
        }
        : {}),
      ...(seatCursors && Object.keys(seatCursors).length ? { seatCursors } : {}),
      ...(projectId ? { projectId } : {}),
      lastSeq: nextLastSeq, seenKeys: prev?.seenKeys ?? [], pendingKeys: [
        ...(prev?.pendingKeys ?? []),
        key,
      ], updatedAt: now,
    });
    return true;
  }

  private ingestNative(tx: UnitOfWork, ev: Extract<PendingEvent, { kind: "native" }>, now: number): boolean {
    const { host, context } = this.registry;
    const session = host.bus.sessions.get(ev.sessionId);
    if (!isActiveSeat(session)) return false;
    const projects = context.activeProjectsForSource(session.id);
    const projectId = projects.length === 1 ? projects[0] : undefined;
    if (!this.registry.admission.checkConversationSource(
      { conversationId: session.id, nativeRowId: ev.nativeEventId, recipient: session.id },
      "memory_capture",
      "auto",
    ).allowed)
      return false;
    const epoch = session.bindingEpoch ?? 1;
    const checkpoint = host.bus.nativeCheckpoints.get(session.id);
    const wmId = `native:${session.id}@${epoch}:${projectId ?? ""}`;
    const prev = this.watermarks.get(wmId);
    if (prev && prev.bindingEpoch === epoch && prev.lastSeq !== undefined && ev.seq <= prev.lastSeq) return false;
    const ne = this.findNativeEvent(ev.nativeEventId)?.event;
    if (!ne || ne.sessionId !== session.id || ne.kind !== "input" || !hasNativeText(ne) || ne.clipped ||
      ne.correlatedDeliveryId ||
      ne.correlatedMessageId ||
      ne.correlation === "exact" ||
      (ne.bindingEpoch ?? 1) !== epoch ||
      (checkpoint?.version && checkpoint.version !== ne.sourceVersion))
      return false;
    const trimmed = ne.text.trim();
    if (!trimmed || trimmed.startsWith("keelbay.replay/1 ")) return false;
    if (trimmed.length < MIN_CAPTURE_TEXT_LEN &&
      !this.hasPrecedingQuestionForNative(session.id, epoch, checkpoint?.version, ne))
      return false;
    if (guardUserTextForBackfill(trimmed).mode === "skipped_bulk_paste") return false;
    const k = nativeKey(ne.nativeEventId, ne.kind, ne.nativeTime, ne.text);
    const alreadyTracked = activeWatermarkKeys(prev).has(k) || this.isKeyDone(wmId, k);
    if (!alreadyTracked && (prev?.pendingKeys.length ?? 0) >= MAX_PENDING_KEYS) {
      this.saveDeferred(
        tx,
        {
          id: `native:${ne.id}`,
          wmId,
          kind: "native",
          seq: ev.seq,
          sessionId: session.id,
          nativeEventId: ne.id,
          at: now,
        },
      );
      return false;
    }
    const nextLastSeq = this.hasEarlierDeferred(wmId, ev.seq)
      ? (prev?.lastSeq ?? 0)
      : Math.max(prev?.lastSeq ?? 0, ev.seq);
    this.updateWatermark(tx, prev, {
      id: wmId, sourceKind: "native", source: session.id, recipient: session.id, ...(projectId ? { projectId } : {}),
      bindingEpoch: epoch, lastSeq: nextLastSeq, seenKeys: prev?.seenKeys ?? [],
      pendingKeys: alreadyTracked ? (prev?.pendingKeys ?? []) : [...(prev?.pendingKeys ?? []), k], updatedAt: now,
    });
    return !alreadyTracked;
  }

  private ingestWork(tx: UnitOfWork, ev: Extract<PendingEvent, { kind: "work" }>, now: number): boolean {
    const { host, context } = this.registry;
    const w = host.store.records<Work>("work").get(ev.workId);
    if (!w || w.control === "cancelled") return false;
    const byRecipient = new Map<string, string[]>();
    const addWorkNote = (sid: string | undefined, wk: string) => {
      if (!sid || sid === "user" || !isActiveSeat(host.bus.sessions.get(sid))) return;
      const m = host.member(w.roomId, sid);
      if (!m || m.historyScope === "none") return;
      const list = byRecipient.get(sid) ?? [];
      if (!list.includes(wk)) list.push(wk);
      byRecipient.set(sid, list);
    };
    const eligibleNote = (text: string | undefined) => {
      const t = text?.trim() ?? "";
      return t.length >= MIN_CAPTURE_TEXT_LEN && !t.startsWith("keelbay.replay/1 ") &&
        guardUserTextForBackfill(t).mode !== "skipped_bulk_paste";
    };
    for (const acc of host.acceptanceHistory(w.workId)) {
      if (acc.actor !== "user" || acc.status !== "active" || !eligibleNote(acc.note)) continue;
      const wk = `worknote:accept:${w.workId}:${acc.id}`;
      if (w.owner !== "user") addWorkNote(w.owner, wk);
      else {
        const covered = acc.attemptIds?.length ? w.attempts.filter((a) => acc.attemptIds.includes(a.id)) : w.attempts;
        for (const assignee of new Set(covered.map((a) => a.assignee.sessionId))) addWorkNote(assignee, wk);
      }
    }
    for (const att of w.attempts) {
      if (!eligibleNote(att.redo?.reason)) continue;
      if (!w.log.some((l) => l.actor === "user" && (l.action === "dispatch" || l.action === "reassign") &&
        l.reason === att.redo!.reason))
        continue;
      const wk = `worknote:redo:${w.workId}:${att.id}`;
      addWorkNote(att.assignee.sessionId, wk);
      if (w.owner !== "user" && w.owner !== att.assignee.sessionId) addWorkNote(w.owner, wk);
    }
    const projects = context.activeProjectsForSource(w.roomId);
    const projectId = w.project?.id ?? (projects.length === 1 ? projects[0] : undefined);
    let added = false;
    for (const [recipient, candidateKeys] of byRecipient) {
      if (!this.registry.admission.checkWork(
        w,
        "memory_capture",
        { mode: "auto", actor: recipient, checkPool: false },
      ).allowed)
        continue;
      const wmId = `worknote:${w.roomId}:${recipient}:${projectId ?? ""}`;
      const prev = this.watermarks.get(wmId);
      const seen = activeWatermarkKeys(prev);
      const freshKeys: string[] = [];
      for (const wk of candidateKeys) if (!seen.has(wk) &&
        !this.isKeyDone(wmId, wk)) {
        seen.add(wk);
        freshKeys.push(wk);
      }
      if (!freshKeys.length) continue;
      const transferred = transferKeysLossless(prev?.pendingKeys ?? [], freshKeys, MAX_PENDING_KEYS, "back");
      const workEventSeq = Math.max(ev.seq ?? 0, w.log.length, (prev?.lastSeq ?? 0) + freshKeys.length);
      for (const wk of transferred.remaining) {
        this.saveDeferred(
          tx,
          {
            id: `worknote:${wmId}:${wk}`,
            wmId,
            kind: "worknote",
            seq: workEventSeq,
            workId: w.workId,
            workNoteKey: wk,
            at: now,
          },
        );
      }
      if (transferred.moved.length > 0) {
        this.updateWatermark(tx, prev, {
          id: wmId, sourceKind: "worknote", source: w.roomId, recipient, ...(projectId ? { projectId } : {}),
          lastSeq: transferred.remaining.length ? (prev?.lastSeq ?? 0) : Math.max(prev?.lastSeq ?? 0, workEventSeq),
          seenKeys: prev?.seenKeys ?? [], pendingKeys: transferred.nextPending, updatedAt: now,
        });
        added = true;
      }
    }
    return added;
  }

  flush(immediate = false): { scheduledBackfill: number; scheduledMaintenance: number } {
    this.persistPending();
    if (this.closed || this.registry.host.store.isClosed) return { scheduledBackfill: 0, scheduledMaintenance: 0 };
    return {
      scheduledBackfill: this.flushBackfill(immediate),
      scheduledMaintenance: this.flushMaintenance(immediate),
    };
  }

  private flushBackfill(immediate: boolean): number {
    if (!this.captureEnabled()) return 0;
    const { host, runtime } = this.registry;
    let scheduled = 0;
    this.reconcileDispatchedWatermarks();
    const debounceMs = immediate ? 0 : Math.min(runtime.policy.idleSeconds, MEMORY_DEBOUNCE_MAX_SECONDS) * 1000;
    const now = Date.now();

    for (const wm0 of [...this.watermarks.values()]) {
      if (!wm0.pendingKeys.length || (!immediate && (now - wm0.updatedAt < debounceMs || this.isForegroundBusy(wm0))))
        continue;
      let wm = wm0;
      const maxChunks = immediate ? 30 : 1;
      for (let chunk = 0; chunk < maxChunks && wm.pendingKeys.length > 0; chunk++) {
        const batchKeys = wm.pendingKeys.slice(0, MAX_BATCH_TURNS);
        const remaining = wm.pendingKeys.slice(batchKeys.length);
        let stopChunkLoop = false;
        try {
          host.store.command(host.bus, (tx) => {
            const effectiveRecipient = wm.roomAnchorId
              ? (this.anyEligibleOwnerMember(wm.source) ?? wm.recipient)
              : wm.recipient;
            if (wm.roomAnchorId && effectiveRecipient === wm.roomAnchorId) return;
            const grants: string[] = [];
            const grantedKeys: string[] = [];
            const pausedKeys: string[] = [];
            const revokedKeys: string[] = [];
            for (const key of batchKeys) {
              const out = this.registry.admission.issueAutoGrantDetailed(
                tx,
                {
                  source: wm.source,
                  key,
                  recipient: effectiveRecipient,
                  projectId: wm.projectId,
                  purpose: "memory_capture",
                },
              );
              if (out.status === "granted") {
                grants.push(out.grantId);
                grantedKeys.push(key);
              }
              else if (out.status === "paused") pausedKeys.push(key);
              else revokedKeys.push(key);
            }
            if (revokedKeys.length) this.markDone(tx, wm.id, revokedKeys);
            const nextPending = pausedKeys.length ? [...pausedKeys, ...remaining] : remaining;
            const nextSeen = revokedKeys.length ? [
              ...wm.seenKeys,
              ...revokedKeys,
            ].slice(-MAX_SEEN_KEYS) : wm.seenKeys;
            if (!grants.length) {
              if (revokedKeys.length || nextPending.length !== wm.pendingKeys.length) {
                wm = this.updateWatermark(tx, wm, { ...wm, seenKeys: nextSeen, pendingKeys: nextPending });
              }
              if (pausedKeys.length) {
                stopChunkLoop = true;
                return;
              }
              this.drainDeferredEvents(tx, wm.id);
              wm = this.watermarks.get(wm.id) ?? wm;
              return;
            }
            const idempotencyKey = fingerprint([
              "auto_backfill/v1",
              wm.id,
              grants,
              ...(wm.retrySeq ? [wm.retrySeq] : []),
            ]);
            const request = this.makeRequest({ operation: "memory_backfill", refs: grants, idempotencyKey });
            const job = runtime.schedule(tx, request, runtime.preview(request).preview, immediate);
            if (job.state === "queued" || job.state === "running") {
              wm = this.updateWatermark(
                tx,
                wm,
                {
                  ...wm,
                  seenKeys: nextSeen,
                  pendingKeys: nextPending,
                  dispatchedKeys: { ...(wm.dispatchedKeys ?? {}), [job.id]: grantedKeys },
                },
              );
              scheduled++;
            }
            else if (job.state === "finished") {
              this.markDone(tx, wm.id, grantedKeys);
              wm = this.updateWatermark(
                tx,
                wm,
                { ...wm, seenKeys: [...nextSeen, ...grantedKeys].slice(-MAX_SEEN_KEYS), pendingKeys: nextPending },
              );
            }
            else {
              wm = this.updateWatermark(
                tx,
                wm,
                {
                  ...wm,
                  seenKeys: nextSeen,
                  pendingKeys: nextPending,
                  needsOwnerRetryKeys: [...new Set([...(wm.needsOwnerRetryKeys ?? []), ...grantedKeys])],
                },
              );
            }
            if (pausedKeys.length) stopChunkLoop = true;
            this.drainDeferredEvents(tx, wm.id);
            wm = this.watermarks.get(wm.id) ?? wm;
          });
        } catch (err) {
          this.recordDiagnostic("schedule_backfill", err);
          break;
        }
        if (stopChunkLoop) break;
      }
    }
    return scheduled;
  }

  private flushMaintenance(immediate: boolean): number {
    const { host, runtime } = this.registry;
    const p = runtime.policy;
    if (!runtime.enabled("memory") || p.paused || p.autoCapture !== true || p.maintenance !== "on" ||
      !p.models?.bindings.memory_maintenance)
      return 0;
    const st = this.getMaintState();
    const now = Date.now();
    const hasInFlight = runtime.overview().jobs.some((j) => j.model?.role === "memory_maintenance" &&
      (j.state === "queued" || j.state === "running"));
    const readyByTime = immediate || now - st.lastScheduledAt >= MAINTENANCE_MIN_INTERVAL_MS;
    if (hasInFlight || !readyByTime ||
      (st.unreachedIds.length === 0 && st.admittedSinceLast < MAINTENANCE_ADMIT_THRESHOLD))
      return 0;

    const active = [...this.registry.activeMemories()].filter((v) => this.registry.admission.checkMaintenance(
      [v.id],
      true,
    ).allowed);
    const priorityIds = new Set(st.unreachedIds);
    const ordered = active.sort((
      a,
      b,
    ) => Number(priorityIds.has(b.id)) - Number(priorityIds.has(a.id)) || b.createdAt.localeCompare(a.createdAt));
    const allKnownReaders = [...new Set(ordered.flatMap((v) => v.readers.map((t) => t.id)))];
    const readersOf = (v: AssetVersion) => new Set(allKnownReaders.filter((rd) => v.readers.some((t) => t.id === rd) ||
      this.registry.canRead(v, rd)));
    const anchor = ordered.find((v) => readersOf(v).size > 0);
    if (!anchor) return 0;

    let commonReaders = readersOf(anchor);
    const anchorTokens = normalizedTokens(`${anchor.topic.replace(/[-_/]/g, " ")} ${anchor.content.slice(0, 160)}`);
    const anchorTopicLower = anchor.topic.toLowerCase();
    const topicalScore = (v: AssetVersion) => {
      let score = (priorityIds.has(v.id) ? 50 : 0) + (v.topic.toLowerCase() === anchorTopicLower ? 100 : 0);
      for (const tok of normalizedTokens(`${v.topic.replace(
        /[-_/]/g,
        " ",
      )} ${v.content.slice(
        0,
        160,
      )}`)) if (anchorTokens.has(tok))
        score += 10;
      return score;
    };
    const group: AssetVersion[] = [anchor];
    for (const candidate of ordered.filter((v) => v.id !== anchor.id).sort((
      a,
      b,
    ) => topicalScore(b) - topicalScore(a) || b.createdAt.localeCompare(a.createdAt))) {
      if (group.length >= MAX_BATCH_TURNS) break;
      const cReaders = readersOf(candidate);
      const nextCommon = new Set([...commonReaders].filter((rd) => cReaders.has(rd)));
      if (!nextCommon.size) continue;
      commonReaders = nextCommon;
      group.push(candidate);
    }
    if (group.length < 2 && !(group.length === 1 && st.unreachedIds.includes(group[0]!.id))) return 0;

    try {
      host.store.command(host.bus, (tx) => {
        const refs = group.map((v) => v.id);
        const maintVerdict = this.registry.admission.checkMaintenance(refs, true);
        if (!maintVerdict.allowed) requireThat(false, maintVerdict.code, 403);
        const liveUnreached = this.pendingUnreachedIds();
        const flaggedForJob = refs.filter((rid) => liveUnreached.includes(rid));
        const idempotencyKey = fingerprint(["auto_maint/v1", refs, st.admittedSinceLast, flaggedForJob]);
        const nextSnaps = { ...(st.unreachedSnapshots ?? {}), [idempotencyKey]: flaggedForJob };
        const snapKeys = Object.keys(nextSnaps);
        if (snapKeys.length > 32) for (const old of snapKeys.slice(0, snapKeys.length - 32)) delete nextSnaps[old];
        this.saveMaintState(
          tx,
          {
            ...st,
            unreachedIds: liveUnreached,
            admittedSinceLast: 0,
            lastScheduledAt: now,
            unreachedSnapshots: nextSnaps,
          },
        );
        const request = this.makeRequest({ operation: "memory_maintenance", refs, idempotencyKey });
        this.registry.admission.markAutoMaintenanceKey(tx, request.key);
        this.registry.admission.assertRequestAllowed(request);
        runtime.schedule(tx, request, runtime.preview(request).preview, immediate);
      });
      return 1;
    } catch (err) {
      this.recordDiagnostic("schedule_maintenance", err);
      return 0;
    }
  }

  register() {
    const offBus = this.registry.host.bus.onEvent((event) => {
      if (event.eventType === "MessageAccepted" && event.conversationId) {
        this.queueEvent({
          kind: "message",
          messageId: event.entityId,
          conversationId: event.conversationId,
          seq: event.seq,
        });
      }
      else if (event.eventType === "NativeEventObserved") {
        const sid = typeof event.payload?.sessionId === "string" ? event.payload.sessionId : undefined;
        const kind = event.payload?.kind;
        if (sid && kind === "input" && event.entityId)
          this.queueEvent({ kind: "native", sessionId: sid, nativeEventId: event.entityId, seq: event.seq });
        else if (sid && (kind === "turn_completed" || kind === "output")) this.scheduleIdleFlush();
      }
      else if (event.eventType === "SessionExecutionChanged") {
        if (event.payload?.execution !== "running") this.scheduleIdleFlush();
      }
      else if (event.eventType === "ModuleChanged" && event.payload?.module === "work" && event.entityId) {
        this.queueEvent({ kind: "work", workId: event.entityId, seq: event.seq });
      }
      else if ((event.eventType === "SessionUpdated" && event.payload?.archived) ||
        (event.eventType === "SessionCommunicationChanged" && event.payload?.enabled === false)) {
        if (!this.closed && !this.registry.host.store.isClosed && event.entityId) {
          this.registry.host.store.command(this.registry.host.bus, (tx) => this.revokeSeatCapture(tx, event.entityId));
        }
      }
      else if (event.eventType === "MembershipChanged" && event.payload?.action === "left" && event.conversationId) {
        const sid = this.registry.host.bus.participants.get(event.entityId)?.sessionId;
        if (sid && !this.closed && !this.registry.host.store.isClosed) {
          this.registry.host.store.command(
            this.registry.host.bus,
            (tx) => this.revokeSeatCapture(tx, sid, event.conversationId),
          );
        }
      }
    });
    eraseOnRevocation(this.registry.host, "memory.watermarks", this.watermarks, (wm) => {
      if (wm.roomAnchorId) return false;
      if (wm.sourceKind === "native" || (wm.sourceKind === "conversation" && wm.source.startsWith("dm_"))) {
        const sid = wm.sourceKind === "native" ? wm.source : wm.source.slice(3);
        return !isActiveSeat(this.registry.host.bus.sessions.get(sid));
      }
      return false;
    });
    this.registry.host.tool(
      "keelbay_memory_retry_watermark",
      "Explicitly retry or dismiss memory capture watermark keys quarantined after post-send failure or unknown charge.",
      z.strictObject({ watermarkId: id, action: z.enum(["retry", "dismiss"]) }),
      false,
      (_, input) => this.resolveOwnerRetryKeys(input.watermarkId, input.action),
      (actor) => actor === "user",
    );
    this.registry.host.recover(async () => {
      this.reconcileDispatchedWatermarks();
      this.flush(false);
    });
    return () => {
      this.closed = true;
      if (this.idleTimer) {
        clearTimeout(this.idleTimer);
        this.idleTimer = undefined;
      }
      offBus();
    };
  }
}
