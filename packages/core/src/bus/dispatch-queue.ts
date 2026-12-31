import type { Delivery } from "../types.js";

export type WorkdirSlot = { key: string; busy(): boolean };
export const waitingForWorkdir = (d: Delivery) => d.state === "held" && d.reason === "workdir_busy";
const isWaiting = (d: Delivery) => d.state === "queued" || d.state === "held";

/** An ordered index over the bus's own deliveries. Never stores authorization,
 * a second delivery state, or a second intent. In-flight rows keep their place
 * in case an adapter refuses before starting. Rebuild on load or rollback. */
export class DispatchQueue {
  private readonly pending = new Set<Delivery>();
  private readonly seats = new Set<Delivery>();
  private readonly inputs = new Map<string, { current: Delivery; waiting: Set<Delivery> }>();

  // Only preflight and submission live here. The adapter owns the actual
  // lease and the running turn. Resolve aliases and current bindings afresh.
  private readonly startingWorkdirs = new Set<string>();

  constructor(readonly directory?: (sessionId: string) => WorkdirSlot | undefined) {}

  inDirectory(d: Delivery, key?: string) {
    if (this.starting(d) || (d.state !== "queued" && !waitingForWorkdir(d))) return false;
    const slot = this.directory?.(d.recipientSessionId);
    // A missing or rebound directory needs one ordinary admission check on
    // the next tick. Do not strand a held delivery on an obsolete key.
    return key === undefined ? !!slot || waitingForWorkdir(d) : slot?.key === key;
  }

  /** A new input or a released seat may name only part of the queue.
   * Include earlier candidates before reserving that same resource.
   * An unrelated hold, an uncertain operation or an in-flight call is never
   * an implicit retry. File inboxes share only their own session. */
  preceding(input: Delivery, slot?: WorkdirSlot) {
    const ids: string[] = [];
    if (this.pending.size <= 1) return ids;
    for (const d of this.pending) {
      if (d === input) break;
      if (slot ? this.inDirectory(d, slot.key) :
          d.recipientSessionId === input.recipientSessionId && d.state === "queued" && !this.starting(d))
        ids.push(d.id);
    }
    return ids;
  }

  directoryBusy(slot: WorkdirSlot, unavailable?: Set<string>) {
    if (this.startingWorkdirs.has(slot.key) || unavailable?.has(slot.key)) return true;
    if (!slot.busy()) return false;
    unavailable?.add(slot.key);
    return true;
  }

  async withDirectory(slot: WorkdirSlot, start: () => Promise<void>) {
    this.startingWorkdirs.add(slot.key);
    try {
      await start();
    } finally {
      this.startingWorkdirs.delete(slot.key);
    }
  }

  track(d: Delivery) {
    if (isWaiting(d) || d.state === "dispatching") this.pending.add(d);
    else this.pending.delete(d);
    if (d.state === "queued" && d.reason === "seats") this.seats.add(d);
    else this.seats.delete(d);
  }

  restore(deliveries: readonly Delivery[]) {
    this.pending.clear();
    this.seats.clear();
    for (const d of deliveries) this.track(d);
    // A synchronous rollback cannot end other sessions' asynchronous calls.
  }

  select(match: (d: Delivery) => boolean) {
    const rows: Delivery[] = [];
    for (const d of this.pending) if (isWaiting(d) && match(d)) rows.push(d);
    return rows;
  }

  has(match: (d: Delivery) => boolean) {
    for (const d of this.pending) {
      if (isWaiting(d) && match(d)) return true;
    }
    return false;
  }

  busy(sessionId: string) {
    return this.inputs.has(sessionId);
  }

  starting(d: Delivery) {
    return this.inputs.get(d.recipientSessionId)?.current === d;
  }

  defer(d: Delivery) {
    const input = this.inputs.get(d.recipientSessionId);
    if (!input) return false;
    if (input.current !== d) input.waiting.add(d);
    return true;
  }

  start(d: Delivery) {
    if (this.busy(d.recipientSessionId)) throw new Error("submission_in_progress");
    this.inputs.set(d.recipientSessionId, { current: d, waiting: new Set() });
  }

  // A busy response applies to that session until a new wakeup, including
  // later submissions that were deferred before the response arrived.
  canFollow(previous: Delivery, next: Delivery) {
    return previous !== next && (previous.recipientSessionId !== next.recipientSessionId ||
      previous.state !== "queued" || previous.reason !== "busy");
  }

  // Reconsider both kinds of waiter together, in acceptance order. A seat
  // released by a DM can unblock a room containing that session. Never add
  // the ending attempt to its own wake list, even after a failed preflight.
  finish(d: Delivery, releasedRooms: () => readonly string[]) {
    const input = this.inputs.get(d.recipientSessionId)!;
    this.inputs.delete(d.recipientSessionId);
    return this.wake(this.seats.size ? releasedRooms() : [], input.waiting, d);
  }

  wake(rooms: readonly string[], waiting?: ReadonlySet<Delivery>, except?: Delivery) {
    if (!waiting?.size && (!rooms.length || !this.seats.size)) return [];
    const affected = new Set(rooms);
    return this.select(d => (!except || this.canFollow(except, d)) && d.state === "queued" && !this.starting(d) &&
      (waiting?.has(d) || this.seats.has(d) && affected.has(d.conversationId)))
      .map(d => d.id);
  }
}
