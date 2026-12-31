import type { Host } from "../host.js";

// Access is revalidated on every read. Reclaim sensitive derived content
// in bounded batches, retaining non-text job and source identities.
export function eraseOnRevocation<T>(host: Host, scope: string, rows: Map<string, T>,
  revoked: (value: T, key: string) => boolean) {
  let cursor: IterableIterator<[string, T]> | undefined;
  host.recover(async () => {
    if (!rows.size) return;
    cursor ??= rows.entries();
    let erased = 0;
    while (erased < 16) {
      const entry = cursor.next();
      if (entry.done) {
        cursor = undefined;
        return;
      }
      const [id, row] = entry.value;
      if (!revoked(row, id)) continue;
      host.store.command(host.bus, tx => {
        host.store.removeRecord(tx, scope, id);
        tx.rollback(() => rows.set(id, row));
        rows.delete(id);
      });
      erased++;
    }
  });
}
