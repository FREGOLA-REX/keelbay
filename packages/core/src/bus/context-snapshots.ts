import type { ContextSnapshot } from "../context.js";
import { put, type UnitOfWork } from "../unit-of-work.js";

/** Pending writes stay in the transaction. A committed durable entry is
 * served on demand from SQLite with a bounded LRU read cache (no full key map in RAM).
 * A detached MemoryBus has no backing store and keeps its full values. */
export class ContextSnapshots {
  private readonly entries = new Map<string, ContextSnapshot | undefined>();
  private readonly recent = new Map<string, ContextSnapshot>();
  private readonly missing = new Set<string>();
  /** Exact key index populated only for small stores (`<= limits.entries`), avoiding SQLite miss queries without retaining large key maps. */
  private knownIds?: Set<string>;
  private bytes = 0;

  constructor(
    private readonly read?: (id: string) => ContextSnapshot | undefined,
    private readonly limits = { entries: 2048, bytes: 8 * 1024 * 1024 },
    private readonly countBacked?: () => number,
  ) {}

  get size() {
    if (this.read && this.countBacked) {
      let pendingNew = 0;
      for (const v of this.entries.values()) if (v) pendingNew += 1;
      return this.countBacked() + pendingNew;
    }
    return this.entries.size;
  }
  get backed() {
    return !!this.read;
  }

  /** Record exact committed keys when total row count fits comfortably within `limits.entries`. */
  setKnownIds(ids: Iterable<string>) {
    const set = new Set<string>();
    for (const id of ids) {
      set.add(id);
      if (set.size > this.limits.entries) {
        this.knownIds = undefined;
        return;
      }
    }
    this.knownIds = set;
  }

  restore(id: string, snapshot?: ContextSnapshot) {
    if (!snapshot && !this.read) throw Error("missing_snapshot_reader");
    this.missing.delete(id);
    this.entries.set(id, snapshot);
  }

  stage(tx: UnitOfWork | undefined, id: string, snapshot: ContextSnapshot) {
    this.missing.delete(id);
    if (!tx) {
      this.entries.set(id, snapshot);
      return;
    }
    put(tx, this.entries, id, snapshot);
    if (this.read)
      tx.afterCommit(() => {
        if (this.entries.get(id) !== snapshot) return;
        this.forget(id);
        this.entries.delete(id);
        if (this.knownIds) {
          this.knownIds.add(id);
          if (this.knownIds.size > this.limits.entries) this.knownIds = undefined;
        }
        this.cacheRecent(id, snapshot);
      });
  }

  /** A delivery-only transition must not fetch or rewrite a frozen body. */
  pending(id: string) {
    return this.entries.get(id);
  }

  get(id: string) {
    const pending = this.entries.get(id);
    if (pending) return pending;
    if (!this.read) return undefined;
    const cached = this.recent.get(id);
    if (cached) {
      this.recent.delete(id);
      this.recent.set(id, cached);
      return cached;
    }
    if (this.knownIds && !this.knownIds.has(id)) return undefined;
    if (this.missing.has(id)) return undefined;
    const body = this.read(id);
    if (!body) {
      if (this.missing.size >= this.limits.entries) {
        const oldest = this.missing.values().next().value;
        if (oldest !== undefined) this.missing.delete(oldest);
      }
      this.missing.add(id);
      return undefined;
    }
    this.cacheRecent(id, body);
    return body;
  }

  private cacheRecent(id: string, body: ContextSnapshot) {
    if (!Number.isFinite(body.byteSize) || body.byteSize > this.limits.bytes) return;
    this.forget(id);
    this.recent.set(id, body);
    this.bytes += body.byteSize;
    while (this.bytes > this.limits.bytes || this.recent.size > this.limits.entries)
      this.forget(this.recent.keys().next().value!);
  }

  private forget(id: string) {
    const body = this.recent.get(id);
    if (!body) return;
    this.recent.delete(id);
    this.bytes -= body.byteSize;
  }

  *values() {
    for (const id of this.entries.keys()) {
      const body = this.get(id);
      if (body) yield body;
    }
  }
}
