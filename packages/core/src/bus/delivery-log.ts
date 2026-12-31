import type { Delivery, DeliveryReceipt, ProofLevel } from "../types.js";

/**
 * Cold-hot archive contract for durable `deliveries` and `receipts`.
 * Active/non-terminal deliveries and a bounded recent hot window live in RAM;
 * historical terminal records are served on demand via SQLite indexes.
 */
export interface DeliveryArchive {
  count(): number;
  receiptCount(): number;
  contextCount(): number;
  getDelivery(id: string): Delivery | undefined;
  deliveriesForMessage(messageId: string): Delivery[];
  receiptsForDelivery(deliveryId: string): DeliveryReceipt[];
  hasReceipt(deliveryId: string, proofLevel: ProofLevel): boolean;
  /** Non-terminal deliveries (`queued | held | dispatching | uncertain`) in acceptance order. */
  activeDeliveries(): Delivery[];
  /** Bounded tail of terminal deliveries for hot RAM hydration, oldest-first within the window. */
  recentTerminalDeliveries(limit: number): Delivery[];
  /** Active deliveries unioned with the `limit` most recent terminal deliveries in exact `(accepted_seq, rowid)` order. */
  hotDeliveries(limit: number): Delivery[];
  /** Receipts belonging to a specific hot set of delivery IDs. */
  receiptsForDeliveries(deliveryIds: readonly string[]): DeliveryReceipt[];
  /** Submitted deliveries for `sessionId` at `bindingEpoch` without an `agent_ack` receipt. */
  unreadDeliveries(sessionId: string, bindingEpoch: number): Delivery[];
  /** Historical failed deliveries (for `healWriterBusyFailures`). */
  failedDeliveries(): Delivery[];
  /** Count of `state = 'submitted'` deliveries grouped by `conversationId`. */
  submittedCountsByConversation(): Map<string, number>;
  /** Explicit full-table exports for detached `MemoryBus` hydration. */
  allDeliveries(): Delivery[];
  allReceipts(): DeliveryReceipt[];
}
