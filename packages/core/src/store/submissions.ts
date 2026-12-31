import { FILE_INBOX_ID } from "../adapter.js";
import { randomUUID, createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { Delivery, Session } from "../types.js";
import type { ContextSnapshot } from "../context.js";
import type { UnitOfWork } from "../unit-of-work.js";
import type { TransactionManager } from "./transaction.js";

export type SubmissionOutcome = "confirmed" | "failed" | "absent" | "uncertain";
export type SubmissionState = "prepared" | "invoking" | SubmissionOutcome;
export type RetryConsent = {
  submissionId: string;
  recipient: string;
  reason: string;
  acceptDuplicateRisk: true;
  expiresAt: number;
};
export type SubmissionRecord = {
  id: string;
  delivery_id: string;
  ordinal: number;
  channel: string;
  recipient: string;
  binding: number;
  revision: number;
  payload_hash: string;
  writer: string;
  state: SubmissionState;
};

/** Append-only external effects, serialized by the same writer as the delivery projection. */
export class Submissions {
  constructor(
    private readonly db: DatabaseSync,
    private readonly tx: TransactionManager,
  ) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS submissions(
        id TEXT PRIMARY KEY, delivery_id TEXT NOT NULL, ordinal INTEGER NOT NULL,
        channel TEXT NOT NULL, adapter TEXT NOT NULL, recipient TEXT NOT NULL, binding INTEGER NOT NULL,
        revision INTEGER NOT NULL, payload_hash TEXT NOT NULL, writer TEXT NOT NULL,
        operation_key TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL, UNIQUE(delivery_id,ordinal)
      );
      CREATE TABLE IF NOT EXISTS submission_overrides(
        delivery_id TEXT PRIMARY KEY, prior TEXT NOT NULL UNIQUE REFERENCES submissions(id),
        replacement TEXT NOT NULL UNIQUE REFERENCES submissions(id), actor TEXT NOT NULL,
        recipient TEXT NOT NULL, reason TEXT NOT NULL, risk_accepted INTEGER NOT NULL CHECK (risk_accepted=1),
        expires_at INTEGER NOT NULL, created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS submission_events(
        seq INTEGER PRIMARY KEY, submission_id TEXT NOT NULL REFERENCES submissions(id),
        state TEXT NOT NULL, evidence TEXT, created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS submission_events_by_id ON submission_events(submission_id,seq);
    `);
  }

  history(deliveryId: string): SubmissionRecord[] {
    return this.db
      .prepare(
        `SELECT s.*, (SELECT state FROM submission_events e
        WHERE e.submission_id=s.id ORDER BY seq DESC LIMIT 1) AS state
      FROM submissions s WHERE delivery_id=? ORDER BY ordinal`,
      )
      .all(deliveryId) as SubmissionRecord[];
  }

  claim(
    unit: UnitOfWork,
    delivery: Delivery,
    session: Session,
    snapshot: ContextSnapshot,
    channel: string,
    consent?: RetryConsent,
  ) {
    this.tx.require(unit);
    const records = this.history(delivery.id);
    // Check every prior effect, even if a newer attempt is terminal.
    const open = records.filter((row) => row.state !== "absent");
    const at = Date.now();
    if (consent) {
      const prior = records.at(-1);
      if (
        open.length !== 1 ||
        !prior ||
        prior.state !== "uncertain" ||
        delivery.overrideOf ||
        consent.submissionId !== prior.id ||
        prior.channel !== channel ||
        consent.recipient !== session.id ||
        !Number.isSafeInteger(consent.expiresAt) ||
        consent.expiresAt <= at ||
        consent.expiresAt > at + 60_000 ||
        consent.acceptDuplicateRisk !== true ||
        typeof consent.reason !== "string" ||
        !consent.reason.trim() ||
        consent.reason.length > 1024
      )
        throw new Error("invalid_retry_consent");
    } else if (open.length) throw new Error("previous_submission_not_resolved");
    const ordinal = records.length + 1;
    const id = randomUUID();
    const hash = createHash("sha256").update(snapshot.query).digest("hex");
    if (
      records.some(
        (r) =>
          r.payload_hash !== hash ||
          r.revision !== snapshot.revisions.message ||
          r.recipient !== session.id ||
          r.binding !== (session.bindingEpoch ?? 1),
      )
    )
      throw new Error("submission_changed");
    this.db
      .prepare(
        `INSERT INTO submissions
      (id,delivery_id,ordinal,channel,adapter,recipient,binding,revision,payload_hash,writer,operation_key,created_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        id,
        delivery.id,
        ordinal,
        channel,
        session.adapterId ?? FILE_INBOX_ID,
        session.id,
        session.bindingEpoch ?? 1,
        snapshot.revisions.message,
        hash,
        unit.writer,
        JSON.stringify([delivery.id, ordinal]),
        new Date().toISOString(),
      );
    if (consent)
      this.db
        .prepare(
          `INSERT INTO submission_overrides
        (delivery_id,prior,replacement,actor,recipient,reason,risk_accepted,expires_at,created_at)
        VALUES(?,?,?,'user',?,?,1,?,?)`,
        )
        .run(delivery.id, consent.submissionId, id, session.id, consent.reason.trim(), consent.expiresAt, at);
    this.append(id, "prepared");
    this.append(id, "invoking");
    return id;
  }

  settle(unit: UnitOfWork, delivery: Delivery, result: SubmissionOutcome, evidence?: string) {
    this.tx.require(unit);
    if (!delivery.submissionId) return; // A legacy lease can still receive positive evidence.
    const entry = this.history(delivery.id).find((r) => r.id === delivery.submissionId);
    if (!entry) throw new Error("unknown_submission");
    if (entry.state === result || entry.state === "confirmed") return;
    if (entry.state !== "invoking" && entry.state !== "uncertain") throw new Error("terminal_submission");
    if (result === "absent" && !evidence) throw new Error("missing_negative_proof");
    this.append(entry.id, result, evidence);
  }

  interrupted(unit: UnitOfWork) {
    this.tx.require(unit);
    const rows = this.db
      .prepare(
        `SELECT s.id FROM submissions s
      WHERE (SELECT state FROM submission_events e WHERE e.submission_id=s.id
        ORDER BY seq DESC LIMIT 1) IN ('prepared','invoking')`,
      )
      .all();
    for (const row of rows) this.append(String(row.id), "uncertain", "writer_interrupted");
  }

  private append(id: string, state: SubmissionState, evidence?: string) {
    this.db
      .prepare("INSERT INTO submission_events(submission_id,state,evidence,created_at) VALUES(?,?,?,?)")
      .run(id, state, evidence ?? null, new Date().toISOString());
  }
}
