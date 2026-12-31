import type {
  TurnProgressAdapterEvent,
  TurnProgressPlanItem,
  TurnProgressStage,
  TurnProgressTool,
} from "@keelbay/adapters";

export const MAX_TURN_TEXT_BYTES = 65_536;
export const MAX_TURN_TOOLS = 32;
export const MAX_TURN_PLAN_ITEMS = 16;
export const MAX_GLOBAL_PROGRESS_BYTES = 4 * 1024 * 1024;
export const DEFAULT_COALESCE_MS = 33;
export const DEFAULT_FINISHED_RETENTION_MS = 5_000;
const MAX_REVOKED_TRACKED = 2048;

export type TurnProgressDoneReason =
  | "completed"
  | "failed"
  | "interrupted"
  | "revoked"
  | "uncertain_delivery";

export type TurnProgressView = {
  sessionId: string;
  conversationId?: string;
  messageId?: string;
  turnRunId: string;
  attemptId: string;
  bindingEpoch: number;
  membershipEpoch?: number;
  seq: number;
  stage: TurnProgressStage;
  deliveryConfirmed: boolean;
  startedAt: number;
  updatedAt: number;
  elapsedMs: number;
  text: string;
  textBytes: number;
  truncated: boolean;
  omittedBytes: number;
  tools: TurnProgressTool[];
  hostPlan?: { items: TurnProgressPlanItem[]; ephemeral: true };
  detail?: string;
};

export type TurnProgressDeltaFrame = {
  sessionId: string;
  conversationId?: string;
  messageId?: string;
  turnRunId: string;
  attemptId: string;
  bindingEpoch: number;
  membershipEpoch?: number;
  /** Published watermark sequence that this incremental delta applies on top of (0 for first frame). */
  baseSeq: number;
  seq: number;
  stage: TurnProgressStage;
  deliveryConfirmed: boolean;
  startedAt: number;
  updatedAt: number;
  elapsedMs: number;
  textDelta?: string;
  textReset?: boolean;
  text?: string;
  textBytes: number;
  truncated: boolean;
  omittedBytes: number;
  tools?: TurnProgressTool[];
  hostPlan?: { items: TurnProgressPlanItem[]; ephemeral: true };
  detail?: string;
};

export type TurnProgressDoneFrame = {
  sessionId: string;
  conversationId?: string;
  turnRunId: string;
  attemptId: string;
  bindingEpoch: number;
  membershipEpoch?: number;
  /** Explicit scope: `"turn"` clears only `turnRunId` (+ strictly older epochs); `"session"` clears all turns on `sessionId`. */
  scope?: "turn" | "session";
  minBindingEpoch?: number;
  seq: number;
  reason: TurnProgressDoneReason;
  at: number;
};

export type TurnProgressSnapshotFrame = {
  turns: TurnProgressView[];
  droppedFrames: number;
};

export type TurnProgressHubOptions = {
  maxTurnTextBytes?: number;
  maxGlobalBytes?: number;
  coalesceMs?: number;
  finishedRetentionMs?: number;
  isTurnAllowed?: (
    event: Pick<TurnProgressAdapterEvent, "sessionId" | "conversationId" | "turnRunId" | "bindingEpoch" | "membershipEpoch">,
  ) => boolean;
};

/**
 * Trim text from the HEAD so its UTF-8 byte length is strictly <= maxBytes.
 * Always slices on a valid UTF-8 codepoint boundary (never emits U+FFFD or orphaned UTF-16 surrogates).
 */
export function trimHeadToUtf8Bytes(
  text: string,
  maxBytes: number,
): { text: string; bytes: number; omittedBytes: number } {
  if (maxBytes <= 0) {
    const omittedBytes = Buffer.byteLength(text, "utf8");
    return { text: "", bytes: 0, omittedBytes };
  }
  const buf = Buffer.from(text, "utf8");
  if (buf.byteLength <= maxBytes) {
    return { text, bytes: buf.byteLength, omittedBytes: 0 };
  }
  let start = buf.byteLength - maxBytes;
  // Skip UTF-8 continuation bytes (10xxxxxx) to land cleanly on a codepoint boundary.
  while (start < buf.byteLength && (buf[start]! & 0xc0) === 0x80) {
    start += 1;
  }
  // If a newline occurs near the cut point (within 256B and keeping >=75% budget), snap to a clean line start.
  const snapLimit = Math.min(buf.byteLength, start + Math.min(256, Math.floor(maxBytes * 0.25)));
  for (let i = start; i < snapLimit; i += 1) {
    if (buf[i] === 0x0a && i + 1 < buf.byteLength) {
      start = i + 1;
      break;
    }
  }
  const kept = buf.subarray(start);
  return {
    text: kept.toString("utf8"),
    bytes: kept.byteLength,
    omittedBytes: start,
  };
}

function estimateMetaBytes(
  tools: readonly TurnProgressTool[],
  hostPlan?: { items: readonly TurnProgressPlanItem[] },
  detail?: string,
): number {
  let bytes = detail ? Buffer.byteLength(detail, "utf8") : 0;
  for (const tool of tools) {
    bytes += Buffer.byteLength(tool.id, "utf8") + Buffer.byteLength(tool.name, "utf8") + 24;
  }
  if (hostPlan) {
    for (const item of hostPlan.items) {
      bytes += Buffer.byteLength(item.id, "utf8") + Buffer.byteLength(item.title, "utf8") + 16;
    }
  }
  return bytes;
}

type InternalTurn = {
  sessionId: string;
  conversationId?: string;
  messageId?: string;
  turnRunId: string;
  attemptId: string;
  bindingEpoch: number;
  membershipEpoch?: number;
  /** Monotonic fence for explicit external opts.seq — never mutated by internal trims/caps. */
  lastInputSeq: number;
  /** Strictly monotonic internal publication sequence for SSE frames and snapshots. */
  frameSeq: number;
  // ── Working (unflushed) state ──
  stage: TurnProgressStage;
  deliveryConfirmed: boolean;
  startedAt: number;
  updatedAt: number;
  text: string;
  textBytes: number;
  metaBytes: number;
  truncated: boolean;
  omittedBytes: number;
  tools: TurnProgressTool[];
  hostPlan?: { items: TurnProgressPlanItem[]; ephemeral: true };
  detail?: string;
  pendingTextDelta: string;
  pendingTextReset: boolean;
  pendingToolsDirty: boolean;
  pendingPlanDirty: boolean;
  // ── Published snapshot watermark state (mutated ONLY in flushTurn) ──
  publishedSeq: number;
  publishedStage: TurnProgressStage;
  publishedDeliveryConfirmed: boolean;
  publishedUpdatedAt: number;
  publishedText: string;
  publishedTextBytes: number;
  publishedTruncated: boolean;
  publishedOmittedBytes: number;
  publishedTools: TurnProgressTool[];
  publishedHostPlan?: { items: TurnProgressPlanItem[]; ephemeral: true };
  publishedDetail?: string;
  /** Cached byte footprint of this turn currently accounted in hub.totalBytes. */
  trackedBytes: number;
  coalesceTimer?: NodeJS.Timeout;
  cleanupTimer?: NodeJS.Timeout;
  finished: boolean;
};

function computeTurnBytes(turn: InternalTurn): number {
  if (turn.finished) return 0;
  const pubExtra = turn.publishedText !== turn.text ? turn.publishedTextBytes : 0;
  return turn.textBytes + pubExtra + turn.metaBytes;
}

/**
 * Pure in-memory bounded transient progress hub for SSE Lane 2.
 * Never persists to SQLite, never emits BusEvent, enforces strict UTF-8 byte caps,
 * 33ms delta coalescing, published-watermark snapshot isolation (zero connect/reconnect
 * text duplication), monotonic (turnRunId, bindingEpoch, seq), and fail-closed revocation.
 */
export class TurnProgressHub {
  private readonly turns = new Map<string, InternalTurn>();
  private readonly revokedTurns = new Set<string>();
  private readonly minEpochBySession = new Map<string, number>();
  private readonly deltaListeners = new Set<(frame: TurnProgressDeltaFrame) => void>();
  private readonly doneListeners = new Set<(frame: TurnProgressDoneFrame) => void>();
  private readonly maxTurnTextBytes: number;
  private readonly maxGlobalBytes: number;
  private readonly coalesceMs: number;
  private readonly finishedRetentionMs: number;
  private totalBytes = 0;
  private closed = false;

  constructor(private readonly options: TurnProgressHubOptions = {}) {
    this.maxTurnTextBytes = options.maxTurnTextBytes ?? MAX_TURN_TEXT_BYTES;
    this.maxGlobalBytes = options.maxGlobalBytes ?? MAX_GLOBAL_PROGRESS_BYTES;
    this.coalesceMs = options.coalesceMs ?? DEFAULT_COALESCE_MS;
    this.finishedRetentionMs = options.finishedRetentionMs ?? DEFAULT_FINISHED_RETENTION_MS;
  }

  onDelta(listener: (frame: TurnProgressDeltaFrame) => void): () => void {
    this.deltaListeners.add(listener);
    return () => this.deltaListeners.delete(listener);
  }

  onDone(listener: (frame: TurnProgressDoneFrame) => void): () => void {
    this.doneListeners.add(listener);
    return () => this.doneListeners.delete(listener);
  }

  private rememberRevoked(turnRunId: string) {
    if (!turnRunId) return;
    this.revokedTurns.add(turnRunId);
    while (this.revokedTurns.size > MAX_REVOKED_TRACKED) {
      const oldest = this.revokedTurns.values().next().value;
      if (oldest === undefined) break;
      this.revokedTurns.delete(oldest);
    }
  }

  private updateTurnBytes(turn: InternalTurn) {
    const next = computeTurnBytes(turn);
    this.totalBytes = Math.max(0, this.totalBytes + next - turn.trackedBytes);
    turn.trackedBytes = next;
  }

  private toPublishedView(turn: InternalTurn, now = Date.now()): TurnProgressView {
    return {
      sessionId: turn.sessionId,
      ...(turn.conversationId ? { conversationId: turn.conversationId } : {}),
      ...(turn.messageId ? { messageId: turn.messageId } : {}),
      turnRunId: turn.turnRunId,
      attemptId: turn.attemptId,
      bindingEpoch: turn.bindingEpoch,
      ...(turn.membershipEpoch !== undefined ? { membershipEpoch: turn.membershipEpoch } : {}),
      seq: turn.publishedSeq,
      stage: turn.publishedStage,
      deliveryConfirmed: turn.publishedDeliveryConfirmed,
      startedAt: turn.startedAt,
      updatedAt: turn.publishedUpdatedAt,
      elapsedMs: Math.max(0, now - turn.startedAt),
      text: turn.publishedText,
      textBytes: turn.publishedTextBytes,
      truncated: turn.publishedTruncated,
      omittedBytes: turn.publishedOmittedBytes,
      tools: turn.publishedTools.map((t) => ({ ...t })),
      ...(turn.publishedHostPlan
        ? { hostPlan: { items: turn.publishedHostPlan.items.map((i) => ({ ...i })), ephemeral: true as const } }
        : {}),
      ...(turn.publishedDetail ? { detail: turn.publishedDetail } : {}),
    };
  }

  /**
   * Return active turns at their exact published watermark (`publishedSeq > 0`).
   * Unflushed working deltas stay strictly behind the watermark until `flushTurn()` emits them
   * with `baseSeq === publishedSeq`, guaranteeing zero duplicate text on connect/reconnect/drain.
   */
  snapshot(filter?: (turn: TurnProgressView) => boolean): TurnProgressView[] {
    if (this.closed) return [];
    const now = Date.now();
    const out: TurnProgressView[] = [];
    for (const turn of this.turns.values()) {
      if (turn.finished || turn.publishedSeq <= 0) continue;
      const view = this.toPublishedView(turn, now);
      if (!filter || filter(view)) out.push(view);
    }
    return out;
  }

  stats() {
    let activeTurns = 0;
    let finishedTurns = 0;
    for (const turn of this.turns.values()) {
      if (turn.finished) finishedTurns += 1;
      else activeTurns += 1;
    }
    return {
      activeTurns,
      finishedTurns,
      totalBytes: this.totalBytes,
      revokedTracked: this.revokedTurns.size,
    };
  }

  ingest(event: TurnProgressAdapterEvent, opts?: { seq?: number }): boolean {
    if (this.closed || !event.turnRunId) return false;
    if (event.delta.kind === "uncertain_delivery") {
      this.revoke(event.sessionId, {
        turnRunId: event.turnRunId,
        attemptId: event.attemptId,
        bindingEpoch: event.bindingEpoch,
        conversationId: event.conversationId,
        reason: "uncertain_delivery",
      });
      return false;
    }
    if (this.revokedTurns.has(event.turnRunId)) return false;
    const minEpoch = this.minEpochBySession.get(event.sessionId) ?? 1;
    if (event.bindingEpoch < minEpoch) return false;
    if (this.options.isTurnAllowed && !this.options.isTurnAllowed(event)) return false;

    const existing = this.turns.get(event.turnRunId);
    if (existing?.finished) return false;
    if (existing && event.bindingEpoch < existing.bindingEpoch) return false;
    // Check explicit caller seq against lastInputSeq (never polluted by internal trims/caps).
    if (opts?.seq !== undefined && existing && opts.seq <= existing.lastInputSeq) return false;

    // Retire stale finished entries or lower-epoch turns for the same session.
    for (const other of [...this.turns.values()]) {
      if (other.sessionId !== event.sessionId || other.turnRunId === event.turnRunId) continue;
      if (other.finished) {
        this.deleteTurn(other.turnRunId);
      } else if (other.bindingEpoch < event.bindingEpoch) {
        this.revoke(other.sessionId, {
          turnRunId: other.turnRunId,
          bindingEpoch: other.bindingEpoch,
          reason: "revoked",
        });
      }
    }

    const now = event.at || Date.now();
    let turn = existing;
    if (!turn) {
      turn = {
        sessionId: event.sessionId,
        conversationId: event.conversationId,
        messageId: event.messageId,
        turnRunId: event.turnRunId,
        attemptId: event.attemptId,
        bindingEpoch: event.bindingEpoch,
        ...(event.membershipEpoch !== undefined ? { membershipEpoch: event.membershipEpoch } : {}),
        lastInputSeq: 0,
        frameSeq: 0,
        stage: "waiting_host",
        deliveryConfirmed: event.deliveryConfirmed,
        startedAt: now,
        updatedAt: now,
        text: "",
        textBytes: 0,
        metaBytes: 0,
        truncated: false,
        omittedBytes: 0,
        tools: [],
        pendingTextDelta: "",
        pendingTextReset: false,
        pendingToolsDirty: false,
        pendingPlanDirty: false,
        publishedSeq: 0,
        publishedStage: "waiting_host",
        publishedDeliveryConfirmed: event.deliveryConfirmed,
        publishedUpdatedAt: now,
        publishedText: "",
        publishedTextBytes: 0,
        publishedTruncated: false,
        publishedOmittedBytes: 0,
        publishedTools: [],
        trackedBytes: 0,
        finished: false,
      };
      this.turns.set(event.turnRunId, turn);
    }

    if (opts?.seq !== undefined) {
      turn.lastInputSeq = opts.seq;
      turn.frameSeq = Math.max(turn.frameSeq + 1, opts.seq);
    } else {
      turn.frameSeq += 1;
    }
    turn.updatedAt = now;
    if (event.deliveryConfirmed) turn.deliveryConfirmed = true;
    if (event.conversationId && !turn.conversationId) turn.conversationId = event.conversationId;
    if (event.messageId && !turn.messageId) turn.messageId = event.messageId;
    if (event.membershipEpoch !== undefined && turn.membershipEpoch === undefined) {
      turn.membershipEpoch = event.membershipEpoch;
    }

    const delta = event.delta;
    if (delta.kind === "stage") {
      // Do not regress stage from active streaming/tool_running back to running_silent.
      if (delta.stage !== "running_silent" || (!turn.textBytes && !turn.tools.length)) {
        turn.stage = delta.stage;
      }
      if (delta.detail !== undefined) turn.detail = delta.detail;
    } else if (delta.kind === "delivery_confirmed") {
      turn.deliveryConfirmed = true;
      if (turn.stage === "waiting_host") turn.stage = "running_silent";
    } else if (delta.kind === "text_delta") {
      if (delta.text) {
        turn.stage = "streaming";
        const combined = turn.text + delta.text;
        const trimmed = trimHeadToUtf8Bytes(combined, this.maxTurnTextBytes);
        turn.text = trimmed.text;
        turn.textBytes = trimmed.bytes;
        if (trimmed.omittedBytes > 0) {
          turn.truncated = true;
          turn.omittedBytes += trimmed.omittedBytes;
          turn.pendingTextReset = true;
          turn.pendingTextDelta = "";
        } else if (!turn.pendingTextReset) {
          turn.pendingTextDelta += delta.text;
        }
      }
    } else if (delta.kind === "tool") {
      const idx = turn.tools.findIndex((t) => t.id === delta.tool.id);
      const nextName = typeof delta.tool.name === "string" && delta.tool.name.trim() ? delta.tool.name.trim() : undefined;
      if (idx >= 0) {
        const prev = turn.tools[idx]!;
        const startedAt = prev.startedAt ?? now;
        const durationMs =
          delta.tool.durationMs ??
          (delta.tool.status !== "running" ? Math.max(0, now - startedAt) : prev.durationMs);
        turn.tools[idx] = {
          ...prev,
          // Preserve prior structured identity when a subsequent status-only update omits `name`.
          name: nextName ?? prev.name,
          status: delta.tool.status,
          startedAt,
          ...(durationMs !== undefined ? { durationMs } : {}),
        };
      } else {
        turn.tools.push({
          id: delta.tool.id,
          // Only synthesize generic fallback `"tool"` on first creation when no structured name/kind exists.
          name: nextName ?? "tool",
          status: delta.tool.status,
          startedAt: delta.tool.startedAt ?? now,
          ...(delta.tool.durationMs !== undefined ? { durationMs: delta.tool.durationMs } : {}),
        });
        while (turn.tools.length > MAX_TURN_TOOLS) turn.tools.shift();
      }
      turn.pendingToolsDirty = true;
      turn.stage = delta.tool.status === "running" ? "tool_running" : turn.textBytes > 0 ? "streaming" : "running_silent";
    } else if (delta.kind === "host_plan") {
      turn.hostPlan = {
        items: delta.items.slice(0, MAX_TURN_PLAN_ITEMS).map((i) => ({ ...i })),
        ephemeral: true,
      };
      turn.pendingPlanDirty = true;
    }

    turn.metaBytes = estimateMetaBytes(turn.tools, turn.hostPlan, turn.detail);
    this.updateTurnBytes(turn);
    this.enforceGlobalCap(turn.turnRunId);
    this.scheduleFlush(turn);
    return true;
  }

  private enforceGlobalCap(protectedRunId: string) {
    if (this.totalBytes <= this.maxGlobalBytes) return;
    // 1. Evict finished retention tombstones first.
    for (const [id, turn] of [...this.turns]) {
      if (turn.finished) {
        this.deleteTurn(id);
        if (this.totalBytes <= this.maxGlobalBytes) return;
      }
    }
    // 2. Trim text from oldest updated active turns first, keeping the current turn last.
    // Note: internal trims bump `frameSeq` ONLY — never `lastInputSeq`!
    const candidates = [...this.turns.values()].sort((a, b) => {
      if (a.turnRunId === protectedRunId) return 1;
      if (b.turnRunId === protectedRunId) return -1;
      return a.updatedAt - b.updatedAt;
    });
    for (const turn of candidates) {
      if (this.totalBytes <= this.maxGlobalBytes) return;
      const excess = this.totalBytes - this.maxGlobalBytes;
      if (turn.textBytes > 0 || turn.publishedTextBytes > 0) {
        const target = Math.max(0, turn.textBytes - excess);
        const trimmed = trimHeadToUtf8Bytes(turn.text, target);
        turn.text = trimmed.text;
        turn.textBytes = trimmed.bytes;
        // Also collapse stale published copy onto the trimmed working text if it was holding extra bytes.
        if (turn.publishedText !== turn.text && turn.publishedTextBytes > target) {
          const pubTrimmed = trimHeadToUtf8Bytes(turn.publishedText, target);
          turn.publishedText = pubTrimmed.text;
          turn.publishedTextBytes = pubTrimmed.bytes;
          if (pubTrimmed.omittedBytes > 0) {
            turn.publishedTruncated = true;
            turn.publishedOmittedBytes += pubTrimmed.omittedBytes;
          }
        }
        if (trimmed.omittedBytes > 0) {
          turn.truncated = true;
          turn.omittedBytes += trimmed.omittedBytes;
          turn.pendingTextReset = true;
          turn.pendingTextDelta = "";
          turn.frameSeq += 1;
          this.scheduleFlush(turn);
        }
        this.updateTurnBytes(turn);
      }
    }
    // 3. If metadata alone still exceeds cap, shed oldest turns and notify subscribers
    // with turn-scoped done frames so clients never retain zombie preview cards.
    const now = Date.now();
    for (const turn of candidates) {
      if (this.totalBytes <= this.maxGlobalBytes) return;
      if (turn.turnRunId === protectedRunId) continue;
      const done: TurnProgressDoneFrame = {
        sessionId: turn.sessionId,
        ...(turn.conversationId ? { conversationId: turn.conversationId } : {}),
        turnRunId: turn.turnRunId,
        attemptId: turn.attemptId,
        bindingEpoch: turn.bindingEpoch,
        ...(turn.membershipEpoch !== undefined ? { membershipEpoch: turn.membershipEpoch } : {}),
        scope: "turn",
        seq: Math.max(turn.frameSeq, turn.publishedSeq) + 1,
        reason: "interrupted",
        at: now,
      };
      const wasPublished = turn.publishedSeq > 0;
      this.deleteTurn(turn.turnRunId);
      if (wasPublished) this.emitDone(done);
    }
  }

  private scheduleFlush(turn: InternalTurn) {
    if (this.closed || turn.finished) return;
    if (this.coalesceMs <= 0) {
      this.flushTurn(turn.turnRunId);
      return;
    }
    if (turn.coalesceTimer) return;
    turn.coalesceTimer = setTimeout(() => {
      turn.coalesceTimer = undefined;
      this.flushTurn(turn.turnRunId);
    }, this.coalesceMs);
    turn.coalesceTimer.unref();
  }

  flush(turnRunId?: string) {
    if (this.closed) return;
    if (turnRunId) {
      this.flushTurn(turnRunId);
      return;
    }
    for (const id of [...this.turns.keys()]) this.flushTurn(id);
  }

  private flushTurn(turnRunId: string) {
    const turn = this.turns.get(turnRunId);
    if (!turn || turn.finished) return;
    if (turn.coalesceTimer) {
      clearTimeout(turn.coalesceTimer);
      turn.coalesceTimer = undefined;
    }
    if (turn.frameSeq <= turn.publishedSeq) return;

    const baseSeq = turn.publishedSeq;
    const nextSeq = turn.frameSeq;
    const now = Date.now();
    const frame: TurnProgressDeltaFrame = {
      sessionId: turn.sessionId,
      ...(turn.conversationId ? { conversationId: turn.conversationId } : {}),
      ...(turn.messageId ? { messageId: turn.messageId } : {}),
      turnRunId: turn.turnRunId,
      attemptId: turn.attemptId,
      bindingEpoch: turn.bindingEpoch,
      ...(turn.membershipEpoch !== undefined ? { membershipEpoch: turn.membershipEpoch } : {}),
      baseSeq,
      seq: nextSeq,
      stage: turn.stage,
      deliveryConfirmed: turn.deliveryConfirmed,
      startedAt: turn.startedAt,
      updatedAt: turn.updatedAt,
      elapsedMs: Math.max(0, now - turn.startedAt),
      ...(turn.pendingTextReset
        ? { textReset: true, text: turn.text }
        : turn.pendingTextDelta
          ? { textDelta: turn.pendingTextDelta }
          : {}),
      textBytes: turn.textBytes,
      truncated: turn.truncated,
      omittedBytes: turn.omittedBytes,
      ...(turn.pendingToolsDirty ? { tools: turn.tools.map((t) => ({ ...t })) } : {}),
      ...(turn.pendingPlanDirty && turn.hostPlan
        ? { hostPlan: { items: turn.hostPlan.items.map((i) => ({ ...i })), ephemeral: true as const } }
        : {}),
      ...(turn.detail ? { detail: turn.detail } : {}),
    };

    // Advance published snapshot watermark atomically with delta emission.
    turn.publishedSeq = nextSeq;
    turn.publishedStage = turn.stage;
    turn.publishedDeliveryConfirmed = turn.deliveryConfirmed;
    turn.publishedUpdatedAt = turn.updatedAt;
    turn.publishedText = turn.text;
    turn.publishedTextBytes = turn.textBytes;
    turn.publishedTruncated = turn.truncated;
    turn.publishedOmittedBytes = turn.omittedBytes;
    turn.publishedTools = turn.tools.map((t) => ({ ...t }));
    turn.publishedHostPlan = turn.hostPlan
      ? { items: turn.hostPlan.items.map((i) => ({ ...i })), ephemeral: true }
      : undefined;
    turn.publishedDetail = turn.detail;

    turn.pendingTextDelta = "";
    turn.pendingTextReset = false;
    turn.pendingToolsDirty = false;
    turn.pendingPlanDirty = false;
    this.updateTurnBytes(turn);

    for (const listener of this.deltaListeners) {
      try {
        listener(frame);
      } catch {
        /* subscriber errors must not break other listeners */
      }
    }
  }

  /** Normal completion or failure: flush final delta, emit done, zero buffers immediately, keep lightweight tombstone. */
  finish(
    sessionId: string,
    opts: { turnRunId?: string; reason: "completed" | "failed" | "interrupted" },
  ) {
    if (this.closed) return;
    if (opts.reason === "interrupted") {
      this.revoke(sessionId, { turnRunId: opts.turnRunId, reason: "interrupted" });
      return;
    }
    const matched = [...this.turns.values()].filter(
      (t) => !t.finished && t.sessionId === sessionId && (!opts.turnRunId || t.turnRunId === opts.turnRunId),
    );
    for (const turn of matched) {
      this.flushTurn(turn.turnRunId);
      turn.finished = true;
      turn.frameSeq += 1;
      const done: TurnProgressDoneFrame = {
        sessionId: turn.sessionId,
        ...(turn.conversationId ? { conversationId: turn.conversationId } : {}),
        turnRunId: turn.turnRunId,
        attemptId: turn.attemptId,
        bindingEpoch: turn.bindingEpoch,
        ...(turn.membershipEpoch !== undefined ? { membershipEpoch: turn.membershipEpoch } : {}),
        scope: "turn",
        seq: turn.frameSeq,
        reason: opts.reason,
        at: Date.now(),
      };
      // Zero transient payload RAM immediately; retain only lightweight tombstone for late-stdout rejection.
      turn.text = "";
      turn.textBytes = 0;
      turn.publishedText = "";
      turn.publishedTextBytes = 0;
      turn.metaBytes = 0;
      turn.tools = [];
      turn.publishedTools = [];
      turn.hostPlan = undefined;
      turn.publishedHostPlan = undefined;
      turn.pendingTextDelta = "";
      turn.pendingTextReset = false;
      this.updateTurnBytes(turn);
      this.emitDone(done);
      if (this.finishedRetentionMs <= 0) {
        this.deleteTurn(turn.turnRunId);
      } else {
        turn.cleanupTimer = setTimeout(() => {
          this.deleteTurn(turn.turnRunId);
        }, this.finishedRetentionMs);
        turn.cleanupTimer.unref();
      }
    }
  }

  /**
   * Fail-closed immediate revocation: blocks late stdout chunks, discards pending deltas,
   * zeros server RAM immediately, and broadcasts an empty turn_progress_done clear signal.
   */
  revoke(
    sessionId: string,
    opts: {
      turnRunId?: string;
      attemptId?: string;
      bindingEpoch?: number;
      minBindingEpoch?: number;
      conversationId?: string;
      reason: "revoked" | "uncertain_delivery" | "interrupted";
    },
  ) {
    if (this.closed) return;
    if (opts.minBindingEpoch !== undefined) {
      const prev = this.minEpochBySession.get(sessionId) ?? 1;
      this.minEpochBySession.set(sessionId, Math.max(prev, opts.minBindingEpoch));
    }
    if (opts.turnRunId) this.rememberRevoked(opts.turnRunId);

    const scope: "turn" | "session" = !opts.turnRunId && !opts.conversationId ? "session" : "turn";
    const matched = [...this.turns.values()].filter(
      (t) =>
        t.sessionId === sessionId &&
        (!opts.turnRunId || t.turnRunId === opts.turnRunId) &&
        (!opts.conversationId || t.conversationId === opts.conversationId),
    );
    const now = Date.now();
    let emittedForRequested = false;
    for (const turn of matched) {
      this.rememberRevoked(turn.turnRunId);
      const done: TurnProgressDoneFrame = {
        sessionId: turn.sessionId,
        ...(turn.conversationId ? { conversationId: turn.conversationId } : {}),
        turnRunId: turn.turnRunId,
        attemptId: turn.attemptId,
        bindingEpoch: turn.bindingEpoch,
        ...(turn.membershipEpoch !== undefined ? { membershipEpoch: turn.membershipEpoch } : {}),
        scope,
        ...(opts.minBindingEpoch !== undefined ? { minBindingEpoch: opts.minBindingEpoch } : {}),
        seq: Math.max(turn.frameSeq, turn.publishedSeq) + 1,
        reason: opts.reason,
        at: now,
      };
      if (opts.turnRunId && turn.turnRunId === opts.turnRunId) emittedForRequested = true;
      this.deleteTurn(turn.turnRunId);
      this.emitDone(done);
    }
    if (opts.turnRunId && !emittedForRequested) {
      this.emitDone({
        sessionId,
        ...(opts.conversationId ? { conversationId: opts.conversationId } : {}),
        turnRunId: opts.turnRunId,
        attemptId: opts.attemptId ?? opts.turnRunId,
        bindingEpoch: opts.bindingEpoch ?? opts.minBindingEpoch ?? 1,
        scope,
        ...(opts.minBindingEpoch !== undefined ? { minBindingEpoch: opts.minBindingEpoch } : {}),
        seq: 1,
        reason: opts.reason,
        at: now,
      });
    }
  }

  private emitDone(frame: TurnProgressDoneFrame) {
    for (const listener of this.doneListeners) {
      try {
        listener(frame);
      } catch {
        /* subscriber errors must not break other listeners */
      }
    }
  }

  private deleteTurn(turnRunId: string) {
    const turn = this.turns.get(turnRunId);
    if (!turn) return;
    if (turn.coalesceTimer) clearTimeout(turn.coalesceTimer);
    if (turn.cleanupTimer) clearTimeout(turn.cleanupTimer);
    this.totalBytes = Math.max(0, this.totalBytes - turn.trackedBytes);
    turn.trackedBytes = 0;
    turn.text = "";
    turn.textBytes = 0;
    turn.publishedText = "";
    turn.publishedTextBytes = 0;
    turn.metaBytes = 0;
    turn.tools = [];
    turn.publishedTools = [];
    turn.hostPlan = undefined;
    turn.publishedHostPlan = undefined;
    turn.pendingTextDelta = "";
    turn.pendingTextReset = false;
    this.turns.delete(turnRunId);
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    for (const id of [...this.turns.keys()]) this.deleteTurn(id);
    this.totalBytes = 0;
    this.deltaListeners.clear();
    this.doneListeners.clear();
  }
}
