import type { DatabaseSync } from "node:sqlite";
import type { BusEvent } from "../types.js";
import { rowsOf } from "./rows.js";

const creationEvents: readonly BusEvent["eventType"][] = ["DeliveryQueued", "DeliveryHeld"];

/** The first DeliveryQueued or DeliveryHeld event is emitted in T1, in
 * recipient order. Updating the current state must never move that position. */
export function firstDeliveryEvents(events: readonly BusEvent[]) {
  const first = new Map<string, number>();
  for (const e of events) {
    if (!creationEvents.includes(e.eventType)) continue;
    const previous = first.get(e.entityId);
    if (previous === undefined || e.seq < previous) first.set(e.entityId, e.seq);
  }
  return first;
}

/** Older writers replace a row on every update, so rowid is not acceptance
 * order. They also omit accepted_seq when writing to a newer store. Only
 * repair missing positions. Keep pre-log rows in their existing relative
 * order ahead of the known log. Never modify the delivery or its evidence. */
export function indexDeliveryOrder(db: DatabaseSync) {
  if (!db.prepare("SELECT 1 FROM pragma_table_info('deliveries') WHERE name='accepted_seq'").get())
    db.exec("ALTER TABLE deliveries ADD COLUMN accepted_seq INTEGER");
  db.exec("CREATE INDEX IF NOT EXISTS delivery_order ON deliveries(accepted_seq)");
  if (!db.prepare("SELECT 1 FROM deliveries WHERE accepted_seq IS NULL LIMIT 1").get()) return;
  const missing = new Set<string>();
  for (const row of rowsOf(db.prepare("SELECT id FROM deliveries WHERE accepted_seq IS NULL")))
    missing.add(String(row.id));
  const update = db.prepare("UPDATE deliveries SET accepted_seq=? WHERE id=?");
  const events = db.prepare(`SELECT seq,json_extract(json,'$.entityId') AS id FROM events
    WHERE json_extract(json,'$.eventType') IN (${creationEvents.map(() => '?').join(',')}) ORDER BY seq`);
  for (const row of rowsOf(events, ...creationEvents)) {
    if (!missing.delete(String(row.id))) continue;
    update.run(row.seq!, row.id!);
    if (!missing.size) break;
  }
  db.exec("UPDATE deliveries SET accepted_seq=0 WHERE accepted_seq IS NULL");
}
