import type { Message } from "../types.js";
import type { UnitOfWork } from "../unit-of-work.js";

export interface MessageLog {
  put(tx: UnitOfWork | undefined, m: Message): void;
  get(id: string): Message | undefined;
  lookup(key: string): Message | undefined;
  trace(id: string): Message[];
  /** All messages (user + agent) belonging to `traceId` in ascending `seq` order via `messages_by_trace`. */
  traceAll(id: string): Message[];
  activity(room: string, traceId: string): Iterable<Pick<Message, "id" | "source" | "manualWake">>;
  /** Agent timestamps strictly after since, newest first. */
  times(room: string, since: number): number[];
  latest(room: string, query?: string): Iterable<Message>;
  page(room: string, limit: number, before: number): { messages: Message[]; hasMore: boolean };
  withFiles(room?: string): Iterable<Message>;
  stats(): Iterable<{ room: string; seq: number; version: number }>;
  all(): Iterable<Message>;
  count(): number;
}

/** A detached bus needs its own indexes. Persistent workspaces use the
 * writer's indexes on the original message rows instead. */
export class MemoryMessages implements MessageLog {
  private readonly ids = new Map<string, Message>();
  private readonly keys = new Map<string, Message>();
  private readonly rooms = new Map<string, Message[]>();
  private readonly traces = new Map<string, Message[]>();

  constructor(source?: Iterable<Message>) {
    if (source) for (const m of source) this.put(undefined, m);
  }
  put(tx: UnitOfWork | undefined, m: Message) {
    // A revision mutates the indexed object, with its own transaction undo.
    if (this.ids.get(m.id) === m) return;
    const append = (map: Map<string, Message[]>, key: string) => {
      let group = map.get(key);
      if (!group) map.set(key, (group = []));
      group.push(m);
      tx?.rollback(() => {
        group!.pop();
        if (!group!.length) map.delete(key);
      });
    };
    this.ids.set(m.id, m);
    this.keys.set(m.idempotencyKey, m);
    tx?.rollback(() => {
      this.ids.delete(m.id);
      this.keys.delete(m.idempotencyKey);
    });
    append(this.rooms, m.conversationId);
    append(this.traces, m.traceId);
  }
  count() {
    return this.ids.size;
  }
  get(id: string) {
    return this.ids.get(id);
  }
  lookup(key: string) {
    return this.keys.get(key);
  }
  trace(id: string) {
    return (this.traces.get(id) ?? []).filter(m => m.source !== "user" || m.senderId !== "user");
  }
  traceAll(id: string) {
    return [...(this.traces.get(id) ?? [])].sort((a, b) => a.seq - b.seq);
  }
  *activity(room: string, traceId: string) {
    for (const m of this.traces.get(traceId) ?? []) if (m.conversationId === room) yield m;
  }
  all() {
    return this.ids.values();
  }
  *withFiles(room?: string) {
    for (const m of room === undefined ? this.all() : this.latest(room)) if (m.parts.some((p) => p.kind === "artifact_ref")) yield m;
  }
  *stats() {
    for (const [room, list] of this.rooms) {
      let seq = 0,
        version = 0;
      for (const m of list) {
        seq = Math.max(seq, m.seq);
        version += m.revision;
      }
      yield { room, seq, version };
    }
  }
  *latest(room: string) {
    const messages = this.rooms.get(room) ?? [];
    for (let i = messages.length - 1; i >= 0; i--) yield messages[i]!;
  }
  times(room: string, since: number) {
    const times: number[] = [];
    for (const m of this.latest(room)) {
      const at = Date.parse(m.createdAt);
      if (at <= since) break;
      if (m.source !== "user") times.push(at);
    }
    return times;
  }
  page(room: string, limit: number, before: number) {
    const all = this.rooms.get(room) ?? [];
    let lo = 0,
      hi = all.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (all[mid]!.seq < before) lo = mid + 1;
      else hi = mid;
    }
    const start = Math.max(0, lo - limit);
    return { messages: all.slice(start, lo), hasMore: start > 0 };
  }
}
