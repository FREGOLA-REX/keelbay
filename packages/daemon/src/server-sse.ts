import type { IncomingMessage, ServerResponse } from "node:http";
import type { BusEvent } from "@keelbay/core";
import { cors } from "./http.js";
import type { DaemonRuntime } from "./runtime.js";
import type {
  TurnProgressDeltaFrame,
  TurnProgressDoneFrame,
  TurnProgressSnapshotFrame,
} from "./turn-progress-hub.js";

const CATALOG_WAIT_MS = 25_000;
const SSE_CONGESTION_TIMEOUT_MS = 15_000;
const SSE_LANE1_MAX_PENDING_EVENTS = 512;
const SSE_LANE1_MAX_BUFFER_BYTES = 2 * 1024 * 1024;
const SSE_LANE2_MAX_PENDING_DONE = 512;
const SSE_MAX_CATCHUP_EVENTS = 20_000;
const MAX_TIMEOUT_MS = 0x7fffffff;
const CANONICAL_CURSOR_INT = /^(0|[1-9]\d*)$/;
export const SSE_HEARTBEAT_INTERVAL_MS = 3_000;

export type SseLimits = {
  congestionTimeoutMs?: number;
  lane1MaxPendingEvents?: number;
  lane1MaxBufferBytes?: number;
  lane2MaxPendingDone?: number;
  heartbeatIntervalMs?: number;
  maxCatchupEvents?: number;
};

export type SseResyncNotice = {
  reason: "catchup_limit_exceeded" | "event_history_pruned";
  requestedSince: number;
  earliestAvailableSeq: number | null;
  latestSeq: number;
};

/** Returns true when `raw` is a canonical non-negative safe-integer SSE cursor string. */
export function isCanonicalEventCursor(raw: string | string[] | null | undefined): boolean {
  if (typeof raw !== "string") return false;
  const trimmed = raw.trim();
  if (!CANONICAL_CURSOR_INT.test(trimmed)) return false;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) && parsed >= 0;
}

/** Strict canonical non-negative safe-integer SSE cursor parser (`?since` / `Last-Event-ID`). */
export function parseEventCursor(raw: string | string[] | null | undefined): number {
  if (!isCanonicalEventCursor(raw)) return 0;
  return Number((raw as string).trim());
}

/** Waiting agent long-poll receiving only a digest of its own visible catalog inventory. */
export function waitForCatalog(
  runtime: DaemonRuntime,
  actor: string,
  known: string,
  res: ServerResponse,
  currentRevision: () => string,
) {
  return new Promise<{ revision: string }>((resolve, reject) => {
    const close = () => {
      unsubscribe();
      clearTimeout(timeout);
      res.off("close", aborted);
    };
    const aborted = () => {
      close();
      resolve({ revision: known });
    };
    const check = (expired = false) => {
      try {
        const revision = currentRevision();
        if (!expired && revision === known) return;
        close();
        resolve({ revision });
      } catch (e) {
        close();
        reject(e);
      }
    };
    const unsubscribe = runtime.modules.onCatalogChange(actor, check);
    const timeout = setTimeout(() => check(true), CATALOG_WAIT_MS);
    res.once("close", aborted);
    check();
  });
}

/**
 * Dual-lane SSE stream on one connection:
 * - Lane 1 (`id: <seq>` + `event: bus`): authoritative bus events, never dropped; drain-paced catchup.
 * - Lane 2 (no `id:`): bounded transient `turn_progress_snapshot` / `turn_progress` / `turn_progress_done`,
 *   per-subscriber live auth filtered, with backpressure shedding and drain recovery.
 */
export function streamEvents(
  req: IncomingMessage,
  res: ServerResponse,
  runtime: DaemonRuntime,
  since: number,
  expires: number,
  limits?: SseLimits,
  explicitCursor = false,
) {
  const congestionTimeoutMs = limits?.congestionTimeoutMs ?? SSE_CONGESTION_TIMEOUT_MS;
  const lane1MaxPendingEvents = limits?.lane1MaxPendingEvents ?? SSE_LANE1_MAX_PENDING_EVENTS;
  const lane1MaxBufferBytes = limits?.lane1MaxBufferBytes ?? SSE_LANE1_MAX_BUFFER_BYTES;
  const lane2MaxPendingDone = Math.max(1, limits?.lane2MaxPendingDone ?? SSE_LANE2_MAX_PENDING_DONE);
  const heartbeatIntervalMs = limits?.heartbeatIntervalMs ?? SSE_HEARTBEAT_INTERVAL_MS;
  const maxCatchupEvents = limits?.maxCatchupEvents ?? SSE_MAX_CATCHUP_EVENTS;
  const safeSince = Number.isSafeInteger(since) && since >= 0 ? since : 0;
  cors(res);
  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
  });
  res.flushHeaders();

  let closed = false;
  let congested = false;
  let catchupDone = false;
  let initialSnapshotSent = false;
  let droppedFrames = 0;
  let congestionTimer: NodeJS.Timeout | undefined;
  const seenTurnRuns = new Set<string>();
  const memEvents = runtime.bus.listEvents({ sinceSeq: safeSince });
  const oldestMemSeq = runtime.bus.events[0]?.seq ?? null;
  const newestMemSeq = runtime.bus.events[runtime.bus.events.length - 1]?.seq ?? 0;
  let currentLatestSeq = newestMemSeq;
  let catchupQueue: BusEvent[] = memEvents;
  let resyncNotice: SseResyncNotice | null = null;
  // W8-DEFECT-03: Backfill from persisted SQLite EventLog only when `safeSince` predates the hot 5k ring.
  const needsSqlBackfill =
    !runtime.store.isClosed && (oldestMemSeq === null ? safeSince >= 0 : safeSince + 1 < oldestMemSeq);
  if (needsSqlBackfill) {
    const dbBackfill = runtime.store.eventsSince(safeSince, maxCatchupEvents);
    currentLatestSeq = Math.max(newestMemSeq, dbBackfill.latestStoredSeq ?? 0);
    const earliestKnownSeq = dbBackfill.earliestStoredSeq ?? oldestMemSeq;
    // W9-DEFECT-04: Detect pruned history for both `safeSince > 0` AND explicit `?since=0`!
    const historyPruned =
      (safeSince > 0 || explicitCursor) && earliestKnownSeq !== null && earliestKnownSeq > safeSince + 1;
    let merged: BusEvent[] = [];
    if (!dbBackfill.truncated) {
      const bySeq = new Map<number, BusEvent>();
      for (const ev of dbBackfill.events) bySeq.set(ev.seq, ev);
      for (const ev of memEvents) bySeq.set(ev.seq, ev);
      merged = [...bySeq.values()].sort((a, b) => a.seq - b.seq);
    }
    const exceededCap = dbBackfill.truncated || merged.length > maxCatchupEvents;
    if (exceededCap || historyPruned) {
      resyncNotice = {
        reason: exceededCap ? "catchup_limit_exceeded" : "event_history_pruned",
        requestedSince: safeSince,
        earliestAvailableSeq: earliestKnownSeq,
        latestSeq: currentLatestSeq,
      };
      catchupQueue = exceededCap ? [] : merged;
    } else if (merged.length > 0) {
      catchupQueue = merged;
    }
  } else if (memEvents.length > maxCatchupEvents) {
    // CHIEF-V11-01: Enforce unified `maxCatchupEvents` cap on memory-only catchup as well.
    resyncNotice = {
      reason: "catchup_limit_exceeded",
      requestedSince: safeSince,
      earliestAvailableSeq: oldestMemSeq,
      latestSeq: currentLatestSeq,
    };
    catchupQueue = [];
  }
  // ARCH-V11-P0-01: Clamp initial cursor to `currentLatestSeq` so high/skip cursors
  // (`?since=Number.MAX_SAFE_INTEGER` in bench.ts or stale future cursors) skip history
  // without deafening the subscriber to subsequent live events.
  let lastSentSeq =
    resyncNotice?.reason === "catchup_limit_exceeded"
      ? currentLatestSeq
      : Math.min(safeSince, currentLatestSeq);
  let catchupIdx = 0;
  const pendingBus: { seq: number; frame: string; bytes: number }[] = [];
  let pendingBusBytes = 0;
  const pendingDone = new Map<string, TurnProgressDoneFrame>();
  let unsubscribeBus: (() => void) | undefined;
  let unsubscribeDelta: (() => void) | undefined;
  let unsubscribeDone: (() => void) | undefined;
  let unsubscribeRevoke: (() => void) | undefined;
  let heartbeat: NodeJS.Timeout | undefined;
  let expiry: NodeJS.Timeout | undefined;

  const cleanup = () => {
    if (closed) return;
    closed = true;
    if (heartbeat) clearInterval(heartbeat);
    if (expiry) clearTimeout(expiry);
    if (congestionTimer) clearTimeout(congestionTimer);
    heartbeat = expiry = congestionTimer = undefined;
    catchupQueue.length = 0;
    pendingBus.length = 0;
    pendingBusBytes = 0;
    pendingDone.clear();
    seenTurnRuns.clear();
    unsubscribeBus?.();
    unsubscribeDelta?.();
    unsubscribeDone?.();
    unsubscribeRevoke?.();
    unsubscribeBus = unsubscribeDelta = unsubscribeDone = unsubscribeRevoke = undefined;
    res.off("drain", onDrain);
    res.socket?.off("drain", onDrain);
    res.off("close", cleanup);
    res.off("error", cleanup);
    req.off("close", cleanup);
  };

  const disconnectSlowSubscriber = () => {
    if (closed) return;
    cleanup();
    if (!res.destroyed) res.destroy();
    if (res.socket && !res.socket.destroyed) res.socket.destroy();
  };

  const disconnectUnauthorized = () => {
    const wasCongested = congested;
    cleanup();
    // W15-DEFECT-02: Actively destroy response & underlying socket so revoked/expired SSE
    // connections (especially TCP zero-window / congested or half-open sockets) cannot linger
    // holding file descriptors or queued write buffers once authorization ends.
    const hasPendingOutput =
      wasCongested || res.writableLength > 0 || (res.socket?.writableLength ?? 0) > 0;
    if (!hasPendingOutput && !res.destroyed && !res.writableEnded) {
      try { res.end(); } catch { /* already closing */ }
    }
    if (!res.destroyed) res.destroy();
    if (res.socket && !res.socket.destroyed) res.socket.destroy();
  };

  const subscriberAlive = () =>
    !closed && !res.destroyed && !res.writableEnded && !runtime.store.isClosed && Date.now() < expires &&
      runtime.bindings.isOwnerStreamValid(req);

  const canReadTurn = (turn: {
    sessionId: string;
    bindingEpoch: number;
    conversationId?: string;
    membershipEpoch?: number
  }) =>
    subscriberAlive() && runtime.canStreamTurn(turn);

  const safeWrite = (chunk: string): boolean => {
    if (closed || res.destroyed || res.writableEnded) {
      cleanup();
      return false;
    }
    // Pre-encode UTF-8 to a raw Buffer so chunked ServerResponse never hits Node 24.22+
    // non-ASCII string drain stalls (nodejs/node#66924 / #66781).
    try { return res.write(Buffer.from(chunk, "utf8")); } catch {
      cleanup();
      return false;
    }
  };

  const armBackpressure = () => {
    if (closed || congested) return;
    congested = true;
    congestionTimer = setTimeout(disconnectSlowSubscriber, congestionTimeoutMs);
    congestionTimer.unref();
    res.once("drain", onDrain);
    res.socket?.once("drain", onDrain);
  };

  const emitProgressSnapshot = (dropped: number) => {
    if (!subscriberAlive()) {
      disconnectUnauthorized();
      return;
    }
    const turns = runtime.turnProgress.snapshot(canReadTurn);
    for (const turn of turns) seenTurnRuns.add(turn.turnRunId);
    const payload: TurnProgressSnapshotFrame = { turns, droppedFrames: dropped };
    if (!safeWrite(`event: turn_progress_snapshot\ndata: ${JSON.stringify(payload)}\n\n`) && !closed)
      armBackpressure();
  };

  const formatDoneFrame = (done: TurnProgressDoneFrame): TurnProgressDoneFrame | null => {
    if (canReadTurn(done)) return done;
    if (!seenTurnRuns.has(done.turnRunId)) return null;
    // W9-DEFECT-04 + ux-check: Unified schema-complete teardown frame across BOTH
    // uncongested & congested paths when a previously visible turn loses permission (e.g. communication revoked).
    return {
      sessionId: done.sessionId,
      turnRunId: done.turnRunId,
      attemptId: done.attemptId,
      bindingEpoch: done.bindingEpoch,
      seq: done.seq,
      reason: done.reason,
      ...(done.scope ? { scope: done.scope } : {}),
      ...(done.minBindingEpoch !== undefined ? { minBindingEpoch: done.minBindingEpoch } : {}),
      ...(done.conversationId ? { conversationId: done.conversationId } : {}),
      ...(done.membershipEpoch !== undefined ? { membershipEpoch: done.membershipEpoch } : {}),
      at: done.at,
    };
  };

  const pumpPendingAndSnapshot = () => {
    if (closed || congested) return;
    if (!subscriberAlive()) {
      disconnectUnauthorized();
      return;
    }
    if (resyncNotice) {
      const notice = resyncNotice;
      resyncNotice = null;
      // W9-DEFECT-04: Never emit `id:` on `event: resync` so native EventSource does not advance
      // Last-Event-ID past omitted history before the client finishes its authoritative refresh().
      const ok = safeWrite(`event: resync\ndata: ${JSON.stringify(notice)}\n\n`);
      if (closed) return;
      if (!ok) {
        armBackpressure();
        return;
      }
    }
    while (catchupIdx < catchupQueue.length) {
      const ev = catchupQueue[catchupIdx++]!;
      if (ev.seq <= lastSentSeq) continue;
      lastSentSeq = ev.seq;
      const ok = safeWrite(`id: ${ev.seq}\nevent: bus\ndata: ${JSON.stringify(ev)}\n\n`);
      if (closed) return;
      if (!ok) {
        armBackpressure();
        return;
      }
    }
    if (!catchupDone) {
      catchupQueue.length = 0;
      catchupDone = true;
    }
    while (pendingBus.length > 0) {
      const next = pendingBus.shift()!;
      pendingBusBytes = Math.max(0, pendingBusBytes - next.bytes);
      if (next.seq <= lastSentSeq) continue;
      lastSentSeq = next.seq;
      const ok = safeWrite(next.frame);
      if (closed) return;
      if (!ok) {
        armBackpressure();
        return;
      }
    }
    for (const [id, done] of [...pendingDone.entries()]) {
      const wireDone = formatDoneFrame(done);
      pendingDone.delete(id);
      seenTurnRuns.delete(id);
      if (!wireDone) continue;
      const ok = safeWrite(`event: turn_progress_done\ndata: ${JSON.stringify(wireDone)}\n\n`);
      if (closed) return;
      if (!ok) {
        armBackpressure();
        return;
      }
    }
    if (!initialSnapshotSent || droppedFrames > 0) {
      initialSnapshotSent = true;
      const dropped = droppedFrames;
      droppedFrames = 0;
      emitProgressSnapshot(dropped);
    }
  };

  function onDrain() {
    if (closed || !congested) return;
    congested = false;
    res.off("drain", onDrain);
    res.socket?.off("drain", onDrain);
    if (congestionTimer) {
      clearTimeout(congestionTimer);
      congestionTimer = undefined;
    }
    pumpPendingAndSnapshot();
  }

  req.on("close", cleanup);
  res.on("close", cleanup);
  res.on("error", cleanup);
  if (!safeWrite(": connected\n\n") && !closed) armBackpressure();
  // W15-DEFECT-01: Abort immediately if initial write failed/destroyed the stream so we never
  // attach orphan expiry timers or runtime listeners after `cleanup()` already set `closed = true`.
  if (closed) return;

  // W15-OBS-P3-03: Clamp setTimeout delay to signed 32-bit max (`0x7fffffff` ms) and re-arm so
  // long-lived streams cannot overflow Node's timer delay to `1ms`.
  const armExpiry = () => {
    if (closed || !Number.isFinite(expires)) return;
    const remaining = expires - Date.now();
    if (remaining <= 0) {
      disconnectUnauthorized();
      return;
    }
    const delay = Math.min(remaining, MAX_TIMEOUT_MS);
    expiry = setTimeout(() => {
      expiry = undefined;
      if (Date.now() >= expires) disconnectUnauthorized();
      else armExpiry();
    }, delay);
    expiry.unref();
  };
  armExpiry();
  if (closed) return;
  unsubscribeRevoke = runtime.bindings.onRevokeBrowserSessions(disconnectUnauthorized);
  if (closed) {
    unsubscribeRevoke();
    unsubscribeRevoke = undefined;
    return;
  }

  const writeLiveBus = (event: BusEvent) => {
    if (!subscriberAlive()) {
      disconnectUnauthorized();
      return;
    }
    if (event.seq <= lastSentSeq) return;
    const frame = `id: ${event.seq}\nevent: bus\ndata: ${JSON.stringify(event)}\n\n`;
    const frameBytes = Buffer.byteLength(frame, "utf8");
    // ServerResponse.writableLength overlaps socket.writableLength on Node 24+; take max instead of summing twice.
    const bufferedBytes = pendingBusBytes + Math.max(res.writableLength, res.socket?.writableLength ?? 0);
    if (!catchupDone || congested) {
      if (pendingBus.length >= lane1MaxPendingEvents || bufferedBytes + frameBytes > lane1MaxBufferBytes) {
        disconnectSlowSubscriber();
        return;
      }
      pendingBus.push({ seq: event.seq, frame, bytes: frameBytes });
      pendingBusBytes += frameBytes;
      return;
    }
    if (bufferedBytes + frameBytes > lane1MaxBufferBytes) {
      disconnectSlowSubscriber();
      return;
    }
    lastSentSeq = event.seq;
    if (!safeWrite(frame) && !closed) armBackpressure();
  };

  const writeDelta = (frame: TurnProgressDeltaFrame) => {
    if (!subscriberAlive()) {
      disconnectUnauthorized();
      return;
    }
    if (!canReadTurn(frame)) return;
    if (!catchupDone || congested) {
      droppedFrames += 1;
      return;
    }
    seenTurnRuns.add(frame.turnRunId);
    if (!safeWrite(`event: turn_progress\ndata: ${JSON.stringify(frame)}\n\n`) && !closed) armBackpressure();
  };

  const writeDone = (frame: TurnProgressDoneFrame) => {
    if (!subscriberAlive()) {
      disconnectUnauthorized();
      return;
    }
    const wireDone = formatDoneFrame(frame);
    if (!wireDone) return;
    if (!catchupDone || congested) {
      // W15-OBS-P3-02: Enforce bounded `pendingDone` cap aligned with Lane 1 limits; evict oldest
      // queued completion and bump `droppedFrames` so drain-recovery emits an authoritative snapshot.
      if (!pendingDone.has(frame.turnRunId) && pendingDone.size >= lane2MaxPendingDone) {
        const oldest = pendingDone.keys().next().value;
        if (oldest !== undefined) {
          pendingDone.delete(oldest);
          seenTurnRuns.delete(oldest);
        }
        droppedFrames += 1;
      }
      pendingDone.set(frame.turnRunId, frame);
      return;
    }
    seenTurnRuns.delete(frame.turnRunId);
    if (!safeWrite(`event: turn_progress_done\ndata: ${JSON.stringify(wireDone)}\n\n`) && !closed) armBackpressure();
  };

  if (closed) return;
  unsubscribeBus = runtime.bus.onEvent(writeLiveBus);
  unsubscribeDelta = runtime.turnProgress.onDelta(writeDelta);
  unsubscribeDone = runtime.turnProgress.onDone(writeDone);

  pumpPendingAndSnapshot();
  if (closed) return;

  heartbeat = setInterval(() => {
    if (!subscriberAlive()) {
      disconnectUnauthorized();
      return;
    }
    if (catchupDone && !congested && !safeWrite("event: heartbeat\ndata: {}\n\n") && !closed) armBackpressure();
  }, heartbeatIntervalMs);
  heartbeat.unref();
}
