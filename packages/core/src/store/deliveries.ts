import type { DatabaseSync, StatementSync } from "node:sqlite";
import type { DeliveryArchive } from "../bus/delivery-log.js";
import type { Delivery, DeliveryReceipt, ProofLevel } from "../types.js";
import { rowsOf } from "./rows.js";

const decodeDelivery = (row: Record<string, unknown>) => JSON.parse(row.json as string) as Delivery;
const decodeReceipt = (row: Record<string, unknown>) => JSON.parse(row.json as string) as DeliveryReceipt;

/**
 * Indexed SQLite archive for `deliveries` and `receipts` (`contract-check`).
 * Keeps active/non-terminal deliveries and a bounded recent window in RAM while
 * serving historical terminal lookups on demand without breaking single-tx SQLite integrity.
 */
export class SqliteDeliveries implements DeliveryArchive {
  private readonly getByIdStmt: StatementSync;
  private readonly byMessageStmt: StatementSync;
  private readonly receiptsByDeliveryStmt: StatementSync;
  private readonly hasReceiptStmt: StatementSync;
  private readonly activeStmt: StatementSync;
  private readonly recentTerminalStmt: StatementSync;
  private readonly hotDeliveriesStmt: StatementSync;
  private readonly unreadStmt: StatementSync;
  private readonly failedStmt: StatementSync;
  private readonly submittedCountsStmt: StatementSync;
  private readonly countStmt: StatementSync;
  private readonly receiptCountStmt: StatementSync;
  private readonly contextCountStmt: StatementSync;

  constructor(private readonly db: DatabaseSync) {
    db.exec(`
      CREATE INDEX IF NOT EXISTS deliveries_by_message ON deliveries(json_extract(json, '$.messageId'));
      CREATE INDEX IF NOT EXISTS deliveries_by_state ON deliveries(state);
      CREATE INDEX IF NOT EXISTS receipts_by_delivery ON receipts(delivery_id);
    `);
    this.getByIdStmt = db.prepare("SELECT json FROM deliveries WHERE id=?");
    this.byMessageStmt = db.prepare(
      "SELECT json FROM deliveries WHERE json_extract(json, '$.messageId')=? ORDER BY accepted_seq, rowid",
    );
    this.receiptsByDeliveryStmt = db.prepare("SELECT json FROM receipts WHERE delivery_id=? ORDER BY rowid");
    this.hasReceiptStmt = db.prepare(
      "SELECT 1 FROM receipts WHERE delivery_id=? AND json_extract(json, '$.proofLevel')=? LIMIT 1",
    );
    this.activeStmt = db.prepare(
      "SELECT json FROM deliveries WHERE state IN ('queued','held','dispatching','uncertain') ORDER BY accepted_seq, rowid",
    );
    this.recentTerminalStmt = db.prepare(
      `SELECT json FROM (
        SELECT accepted_seq, rowid, json FROM deliveries
        WHERE state NOT IN ('queued','held','dispatching','uncertain')
        ORDER BY accepted_seq DESC, rowid DESC LIMIT ?
      ) ORDER BY accepted_seq, rowid`,
    );
    this.hotDeliveriesStmt = db.prepare(
      `SELECT json FROM (
        SELECT accepted_seq, rowid, json FROM deliveries
        WHERE state IN ('queued','held','dispatching','uncertain')
        UNION
        SELECT accepted_seq, rowid, json FROM (
          SELECT accepted_seq, rowid, json FROM deliveries
          WHERE state NOT IN ('queued','held','dispatching','uncertain')
          ORDER BY accepted_seq DESC, rowid DESC LIMIT ?
        )
      ) ORDER BY accepted_seq, rowid`,
    );
    this.unreadStmt = db.prepare(
      `SELECT d.json FROM deliveries d
       WHERE d.recipient_session_id=? AND d.state='submitted'
         AND COALESCE(json_extract(d.json, '$.bindingEpoch'), 1)=?
         AND NOT EXISTS (
           SELECT 1 FROM receipts r
           WHERE r.delivery_id=d.id AND json_extract(r.json, '$.proofLevel')='agent_ack'
         )
         AND (
           COALESCE(json_extract(d.json, '$.channel'), '')<>'ide_queue'
           OR EXISTS (
             SELECT 1 FROM receipts r2
             WHERE r2.delivery_id=d.id AND json_extract(r2.json, '$.proofLevel')='native_confirmed'
           )
         )
       ORDER BY d.accepted_seq, d.rowid`,
    );
    this.failedStmt = db.prepare("SELECT json FROM deliveries WHERE state='failed' ORDER BY accepted_seq, rowid");
    this.submittedCountsStmt = db.prepare(
      "SELECT json_extract(json, '$.conversationId') AS cid, count(*) AS n FROM deliveries WHERE state='submitted' GROUP BY cid",
    );
    this.countStmt = db.prepare("SELECT count(*) AS n FROM deliveries");
    this.receiptCountStmt = db.prepare("SELECT count(*) AS n FROM receipts");
    this.contextCountStmt = db.prepare("SELECT count(*) AS n FROM context_snapshots");
  }

  count(): number {
    return Number(this.countStmt.get()!.n);
  }

  receiptCount(): number {
    return Number(this.receiptCountStmt.get()!.n);
  }

  contextCount(): number {
    return Number(this.contextCountStmt.get()!.n);
  }

  getDelivery(id: string): Delivery | undefined {
    const row = this.getByIdStmt.get(id);
    return row && decodeDelivery(row);
  }

  deliveriesForMessage(messageId: string): Delivery[] {
    return this.byMessageStmt.all(messageId).map(decodeDelivery);
  }

  receiptsForDelivery(deliveryId: string): DeliveryReceipt[] {
    return this.receiptsByDeliveryStmt.all(deliveryId).map(decodeReceipt);
  }

  hasReceipt(deliveryId: string, proofLevel: ProofLevel): boolean {
    return Boolean(this.hasReceiptStmt.get(deliveryId, proofLevel));
  }

  activeDeliveries(): Delivery[] {
    return this.activeStmt.all().map(decodeDelivery);
  }

  recentTerminalDeliveries(limit: number): Delivery[] {
    if (limit <= 0) return [];
    return this.recentTerminalStmt.all(limit).map(decodeDelivery);
  }

  hotDeliveries(limit: number): Delivery[] {
    if (limit <= 0) return this.activeDeliveries();
    return this.hotDeliveriesStmt.all(limit).map(decodeDelivery);
  }

  receiptsForDeliveries(deliveryIds: readonly string[]): DeliveryReceipt[] {
    if (!deliveryIds.length) return [];
    const out: DeliveryReceipt[] = [];
    // Query in bounded chunks to stay well below SQLite's variable limit (999).
    const chunkSize = 400;
    for (let i = 0; i < deliveryIds.length; i += chunkSize) {
      const slice = deliveryIds.slice(i, i + chunkSize);
      const placeholders = slice.map(() => "?").join(",");
      const stmt = this.db.prepare(`SELECT json FROM receipts WHERE delivery_id IN (${placeholders}) ORDER BY rowid`);
      for (const row of stmt.all(...slice)) out.push(decodeReceipt(row));
    }
    return out;
  }

  unreadDeliveries(sessionId: string, bindingEpoch: number): Delivery[] {
    return this.unreadStmt.all(sessionId, bindingEpoch).map(decodeDelivery);
  }

  failedDeliveries(): Delivery[] {
    return this.failedStmt.all().map(decodeDelivery);
  }

  submittedCountsByConversation(): Map<string, number> {
    const out = new Map<string, number>();
    for (const row of this.submittedCountsStmt.all()) {
      if (row.cid) out.set(String(row.cid), Number(row.n));
    }
    return out;
  }

  allDeliveries(): Delivery[] {
    const items: Delivery[] = [];
    for (const row of rowsOf(this.db.prepare("SELECT json FROM deliveries ORDER BY accepted_seq, rowid"))) {
      items.push(decodeDelivery(row));
    }
    return items;
  }

  allReceipts(): DeliveryReceipt[] {
    const items: DeliveryReceipt[] = [];
    for (const row of rowsOf(this.db.prepare("SELECT json FROM receipts ORDER BY rowid"))) {
      items.push(decodeReceipt(row));
    }
    return items;
  }
}
