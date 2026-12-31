import type { DatabaseSync, StatementSync } from "node:sqlite";
import type { MemoryBus } from "../bus/memory-bus.js";
import { NATIVE_WINDOW, type NativeArchive } from "../bus/native-timeline.js";
import type { NativeEvent, NativeTurnPage } from "../types.js";
import type { UnitOfWork } from "../unit-of-work.js";
import type { TransactionManager } from "./transaction.js";
import { rowsOf } from "./rows.js";

const PAGE_SIZE = 16;
const EXACT = "json_extract(json,'$.correlation')='exact' AND json_extract(json,'$.kind')='input'";
const DELIVERY = "json_extract(json,'$.correlatedDeliveryId')";
const decode = (row: { json?: unknown }) => JSON.parse(row.json as string) as NativeEvent;

/** The event table is the archive. Index only exact inputs, never output
 * text. A repeated input (even identical bytes) starts a different range. */
export class SqliteNativeRecords implements NativeArchive {
  private readonly insert: StatementSync;
  private readonly find: StatementSync;
  private readonly boundary: StatementSync;
  private readonly inputs: StatementSync;
  private readonly following: StatementSync;

  constructor(private readonly db: DatabaseSync, private readonly tx: TransactionManager) {
    db.exec(`CREATE INDEX IF NOT EXISTS native_inputs_by_delivery ON native_events(${DELIVERY}) WHERE ${EXACT}`);
    this.insert = db.prepare("INSERT OR IGNORE INTO native_events(id, session_id, json) VALUES(?, ?, ?)");
    this.find = db.prepare("SELECT rowid, json FROM native_events WHERE id=?");
    this.boundary = db.prepare(`SELECT json FROM native_events
      WHERE session_id=? AND json_extract(json,'$.kind')!='output' ORDER BY rowid DESC LIMIT 1`);
    this.inputs = db.prepare(`SELECT rowid, json FROM native_events
      WHERE ${DELIVERY}=? AND ${EXACT} ORDER BY rowid LIMIT 2`);
    this.following = db.prepare(`SELECT json FROM native_events
      WHERE session_id=? AND rowid>? ORDER BY rowid LIMIT ?`);
  }

  append(unit: UnitOfWork, events: readonly NativeEvent[]) {
    this.tx.require(unit);
    for (const e of events) this.insert.run(e.id, e.sessionId, JSON.stringify(e));
  }

  recent() {
    const rows = this.db.prepare(
      "SELECT json FROM (SELECT rowid, json FROM native_events ORDER BY rowid DESC LIMIT ?) ORDER BY rowid",
    );
    const events: NativeEvent[] = [];
    for (const row of rowsOf(rows, NATIVE_WINDOW)) events.push(decode(row));
    return events;
  }

  readNativeEvent(id: string) {
    const row = this.find.get(id);
    return row && decode(row);
  }

  lastNativeBoundary(sessionId: string) {
    const row = this.boundary.get(sessionId);
    return row && decode(row);
  }

  /** Owner inspection only. Never call an adapter, extend a grant or add
   * an acknowledgement. A cursor can advance only inside the original turn. */
  turn(bus: MemoryBus, deliveryId: string, after?: string): NativeTurnPage | undefined {
    const d = bus.getDelivery(deliveryId);
    if (!d) return;
    const session = bus.sessions.get(d.recipientSessionId);
    const epoch = d.bindingEpoch ?? 1;
    const proof = bus.receiptsForDelivery(d.id).find(r => r.proofLevel === "native_confirmed");
    if (!session?.adapterId || session.archivedAt || (session.bindingEpoch ?? 1) !== epoch ||
        !proof?.nativeMessageId || proof.bindingEpoch !== epoch) return;
    const checkpoint = bus.nativeCheckpoints.get(session.id);
    if (!checkpoint?.lastSuccessAt) return;

    const [first, repeated] = this.inputs.all(d.id);
    if (!first) return;
    const input = decode(first);
    const sameSource = (e: NativeEvent) => e.sessionId === session.id && e.adapterId === session.adapterId &&
      (e.bindingEpoch ?? 1) === epoch && e.sourceVersion === input.sourceVersion &&
      e.correlatedDeliveryId === d.id && e.correlatedMessageId === d.messageId;
    if (!sameSource(input) || input.nativeEventId !== proof.nativeMessageId) return;
    const linked = (e: NativeEvent) => sameSource(e) && e.correlation === "inferred" &&
      e.turnRunId === input.turnRunId && (e.kind === "output" || e.kind === "turn_completed" || e.kind === "turn_failed");
    const cursor = after === undefined || after === input.id ? first : this.find.get(after);
    if (!cursor || Number(cursor.rowid) < Number(first.rowid) ||
        (repeated && Number(cursor.rowid) >= Number(repeated.rowid))) return;
    if (cursor !== first) {
      const event = decode(cursor);
      if (event.kind !== "output" || !linked(event)) return;
    }

    const events: NativeEvent[] = [];
    let more = false;
    for (const row of rowsOf(this.following, session.id, cursor.rowid!, PAGE_SIZE + 1)) {
      const event = decode(row);
      if (!linked(event)) break;
      if (events.length === PAGE_SIZE) { more = true; break; }
      events.push(event);
      if (event.kind !== "output") break;
    }
    // Even if a new file replays an identical input, this receipt points
    // to the original observation. Never attach an answer from a new source.
    return { input, events, more, previousSource: input.sourceVersion !== checkpoint.version };
  }
}
