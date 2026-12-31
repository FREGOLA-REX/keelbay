/** Volatile invalidation hints only. Readers outside the retained interval
 * must take a fresh snapshot. No message bodies or access rights live here. */
export class HistoryChanges {
  private readonly recent = new Map<string, number>();
  private earliest = 0;
  private revision = 0;
  constructor(private readonly capacity = 4096) {}

  get current() {
    return this.revision;
  }

  touch(id: string) {
    this.recent.delete(id);
    this.recent.set(id, ++this.revision);
    if (this.recent.size > this.capacity) {
      const oldest = this.recent.entries().next().value!;
      this.earliest = oldest[1];
      this.recent.delete(oldest[0]);
    }
  }

  since(cursor: number) {
    if (!Number.isSafeInteger(cursor) || cursor < this.earliest || cursor > this.revision) return;
    const ids = new Set<string>();
    if (cursor !== this.revision) {
      for (const [id, version] of this.recent) if (version > cursor) ids.add(id);
    }
    return ids;
  }
}
