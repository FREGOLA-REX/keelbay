import type { NativeReadResult } from "../adapter.js";
import type { Delivery, NativeEvent, NativeSyncCheckpoint, Session } from "../types.js";
import { put, type UnitOfWork } from "../unit-of-work.js";

export const NATIVE_WINDOW = 20_000;
const NATIVE_TEXT_LIMIT = 8000;

export interface NativeArchive {
  readNativeEvent?(id: string): NativeEvent | undefined;
  lastNativeBoundary?(sessionId: string): NativeEvent | undefined;
}

type ReadHooks = {
  match(input: string): Delivery | undefined;
  confirm(delivery: Delivery, input: NativeEvent): void;
  observed(event: NativeEvent): void;
};

// A skipped line may itself have been a new input or a turn boundary.
// Counts alone cannot say which observations came before that line.
function hasGapPositions(read: NativeReadResult) {
  if (!read.gaps) return true;
  let prior = 0;
  for (const { pageGapsBefore: n } of read.observations) {
    if (n === undefined || !Number.isSafeInteger(n) || n < prior || n > read.gaps) return false;
    prior = n;
  }
  return true;
}

function sameSegment(input: NativeEvent | undefined, gaps: number) {
  return input?.correlation === "exact" && (input.sourceGapsAtInput ?? 0) === gaps;
}

/** The recent display window does not define turn continuity or identity.
 * The checkpoint points to one already recorded input, never a copy of it. */
export class NativeTimeline {
  events: NativeEvent[] = [];
  readonly checkpoints = new Map<string, NativeSyncCheckpoint>();
  private byId = new Map<string, NativeEvent>();
  private readonly bySession = new Map<string, NativeEvent[]>();
  private unsaved: NativeEvent[] = [];

  constructor(private readonly now: () => string, private readonly archive?: NativeArchive) {}

  guard(tx: UnitOfWork) {
    const events = this.events, count = events.length, pending = this.unsaved.slice();
    tx.rollback(() => {
      this.events = events;
      events.length = count;
      this.unsaved = pending;
      this.reindex();
    });
  }

  private save(cp: NativeSyncCheckpoint, tx?: UnitOfWork) {
    if (tx) put(tx, this.checkpoints, cp.sessionId, cp);
    else this.checkpoints.set(cp.sessionId, cp);
  }

  interrupt(sessionId: string, source: string, error: string, tx?: UnitOfWork) {
    const previous = this.checkpoints.get(sessionId);
    this.save({ ...previous, sessionId, source: previous?.source ?? source, cursor: previous?.cursor ?? 0, error }, tx);
  }

  reset(id: string, tx?: UnitOfWork) {
    const previous = this.checkpoints.get(id);
    if (previous) tx?.rollback(() => this.checkpoints.set(id, previous));
    this.checkpoints.delete(id);
  }

  takeDirty() {
    const changes = this.unsaved;
    this.unsaved = [];
    return changes;
  }

  markDirty(events: NativeEvent[]) {
    this.unsaved = [...events, ...this.unsaved];
  }

  private index(event: NativeEvent) {
    this.byId.set(event.id, event);
    let list = this.bySession.get(event.sessionId);
    if (!list) this.bySession.set(event.sessionId, list = []);
    list.push(event);
  }

  reindex() {
    const old = this.byId;
    this.byId = new Map();
    this.bySession.clear();
    for (const event of this.events) this.index(event);
    // A bus without a durable reader still needs at most one pending
    // input per session. Never add it back to the visible window.
    if (!this.archive?.readNativeEvent) {
      for (const { pendingInputId } of this.checkpoints.values()) {
        const input = pendingInputId && old.get(pendingInputId);
        if (input) this.byId.set(input.id, input);
      }
    }
  }

  get(id: string) {
    return this.byId.get(id) ?? this.archive?.readNativeEvent?.(id);
  }

  list(sessionId: string, epoch: number, limit: number) {
    const version = this.checkpoints.get(sessionId)?.version;
    const all = this.bySession.get(sessionId) ?? [];
    const result: NativeEvent[] = [];
    for (let i = all.length - 1; i >= 0 && result.length < limit; i--) {
      const event = all[i]!;
      if ((event.bindingEpoch ?? 1) === epoch && event.sourceVersion === version) result.push(event);
    }
    return result.reverse();
  }

  private resumeInput(cp: NativeSyncCheckpoint, epoch: number) {
    if (cp.pendingInputId === null) return;
    let candidate: NativeEvent | undefined;
    if (cp.pendingInputId !== undefined) candidate = this.get(cp.pendingInputId);
    else {
      // Older checkpoints predate the explicit turn pointer. Look only
      // at the latest boundary, never past a completion or a new input.
      const recent = this.bySession.get(cp.sessionId) ?? [];
      for (let i = recent.length - 1; i >= 0; i--) {
        if (recent[i]!.kind !== "output") { candidate = recent[i]; break; }
      }
      candidate ??= this.archive?.lastNativeBoundary?.(cp.sessionId);
    }
    if (candidate?.kind === "input" && sameSegment(candidate, cp.gaps ?? 0) &&
        candidate.sessionId === cp.sessionId && candidate.sourceVersion === cp.version &&
        (candidate.bindingEpoch ?? 1) === epoch) return candidate;
  }

  record(
    session: Session,
    adapterId: string,
    read: NativeReadResult,
    tx: UnitOfWork | undefined,
    hooks: ReadHooks,
  ) {
    const sessionId = session.id;
    const added: NativeEvent[] = [];
    const bindingEpoch = session.bindingEpoch ?? 1;
    const previous = this.checkpoints.get(sessionId);
    const continuing = !!previous?.lastSuccessAt && !read.reset && previous.source === read.source &&
      previous.version === read.version && previous.cursor <= read.cursor;
    let clipped = continuing ? (previous.clipped ?? 0) : 0;
    const priorGaps = continuing ? previous.gaps ?? 0 : 0;
    const gaps = priorGaps + (read.gaps ?? 0);
    const located = hasGapPositions(read);
    let lastInput = continuing && located ? this.resumeInput(previous, bindingEpoch) : undefined;
    for (const observation of read.observations) {
      const before = priorGaps + (observation.pageGapsBefore ?? 0);
      if (!sameSegment(lastInput, before)) lastInput = undefined;
      const id = `${sessionId}:${bindingEpoch === 1 ? "" : bindingEpoch + ":"}${read.version ? read.version + ":" : ""}${observation.nativeEventId}`;
      if (this.byId.has(id) || (this.events.length >= NATIVE_WINDOW && this.archive?.readNativeEvent?.(id))) continue;
      const truncated = observation.text.length > NATIVE_TEXT_LIMIT;
      if (truncated) clipped++;
      const event: NativeEvent = {
        id,
        bindingEpoch,
        sessionId,
        adapterId,
        nativeEventId: observation.nativeEventId,
        sourceVersion: read.version,
        nativeTime: observation.nativeTime,
        ingestedAt: this.now(),
        kind: observation.kind,
        ...(observation.phase ? { phase: observation.phase } : {}),
        text:
          truncated
            ? `${observation.text.slice(0, NATIVE_TEXT_LIMIT).replace(/[\uD800-\uDBFF]$/, "")}…`
            : observation.text,
        correlation: "unknown",
        ...(truncated ? { clipped: true as const } : {}),
      };
      if (event.kind === "input") {
        const delivery = hooks.match(observation.text);
        if (delivery) {
          event.correlatedDeliveryId = delivery.id;
          event.correlatedMessageId = delivery.messageId;
          event.correlation = "exact";
          if (located && before) event.sourceGapsAtInput = before;
          event.turnRunId =
            !delivery.overrideOf && delivery.channel === "headless_resume" ? delivery.submissionId : event.id;
          hooks.confirm(delivery, event);
        }
        lastInput = located ? event : undefined;
      } else if (event.kind === "turn_started") {
        // a new turn begins before its input is written: it is not the previous message's
        lastInput = undefined;
      } else if (lastInput?.correlatedMessageId) {
        event.correlatedDeliveryId = lastInput.correlatedDeliveryId;
        event.correlatedMessageId = lastInput.correlatedMessageId;
        event.correlation = "inferred";
        event.turnRunId = lastInput.turnRunId;
      }
      if (event.kind === "turn_completed" || event.kind === "turn_failed") lastInput = undefined;
      this.index(event);
      this.events.push(event);
      this.unsaved.push(event);
      added.push(event);
      hooks.observed(event);
    }
    const checkpoint = {
      sessionId,
      // A trailing gap closes the input even if no next observation
      // arrives until the next page or after a process restart.
      pendingInputId: lastInput && sameSegment(lastInput, gaps) ? lastInput.id : null,
      source: read.source,
      cursor: read.cursor,
      lastSuccessAt: this.now(),
      version: read.version,
      anchor: read.anchor,
      modifiedAt: read.modifiedAt,
      length: read.length,
      progress: read.progress,
      recentOnly: !!read.recentOnly || (continuing && !!previous.recentOnly),
      gaps,
      clipped,
    };
    this.save(checkpoint, tx);
    if (this.events.length > NATIVE_WINDOW * 1.25) {
      this.events = this.events.slice(-NATIVE_WINDOW);
      this.reindex();
    }
    // An event already wakes readers. Report an empty page or restored
    // access without fabricating an observation.
    let sync: "restored" | "observed" | undefined;
    if (previous?.error) sync = "restored";
    else if (!added.length && (!continuing || previous.progress !== read.progress ||
      previous.gaps !== checkpoint.gaps || previous.recentOnly !== checkpoint.recentOnly)) sync = "observed";
    return { added, sync };
  }
}
