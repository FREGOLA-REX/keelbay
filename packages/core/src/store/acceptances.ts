import { rowsOf } from "./rows.js";
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { UnitOfWork } from "../unit-of-work.js";
import type { TransactionManager } from "./transaction.js";

export type AcceptanceSnapshot = {
  actor: string;
  actorEpoch?: number;
  at: string;
  note: string;
  attemptIds: string[];
  workId: string;
  workRevision: number;
  questionId?: string;
  bindingsSnapshot: Array<{
    stepId: string;
    revision: number;
    attemptId: string;
    assignee?: { sessionId: string; epoch: number; membershipEpoch: number };
    inputs: string[];
    outputs: string[];
    consumed?:string[];verifications?:string[];hashes?:string[];
    reviewer?: string;
    reviewerEpoch?: number;
    reviewTime?: string;
  }>;
};
type Acceptance = AcceptanceSnapshot & {
  id: string;
  status: "active" | "invalidated" | "superseded";
  invalidatedByRef?: string;
};

/** Both records are append-only. The view derives a single active decision from those records. */
export class Acceptances {
  private readonly activeStmt: ReturnType<DatabaseSync["prepare"]>;
  private readonly historyStmt: ReturnType<DatabaseSync["prepare"]>;
  private readonly hasInvalidatedWithoutActiveStmt: ReturnType<DatabaseSync["prepare"]>;

  constructor(
    private readonly db: DatabaseSync,
    private readonly tx: TransactionManager,
  ) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS work_acceptances(
        id TEXT PRIMARY KEY, work_id TEXT NOT NULL, revision INTEGER NOT NULL, snapshot TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS acceptances_by_work ON work_acceptances(work_id, revision);
      CREATE TABLE IF NOT EXISTS acceptance_decisions(
        acceptance_id TEXT PRIMARY KEY REFERENCES work_acceptances(id), status TEXT NOT NULL,
        changed_by_ref TEXT NOT NULL, created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS acceptance_inputs(
        message_id TEXT NOT NULL, revision INTEGER NOT NULL, acceptance_id TEXT NOT NULL,
        PRIMARY KEY(message_id, revision, acceptance_id));
      CREATE VIEW IF NOT EXISTS active_acceptances AS
        SELECT a.* FROM work_acceptances a WHERE NOT EXISTS
          (SELECT 1 FROM acceptance_decisions d WHERE d.acceptance_id=a.id);
      CREATE TRIGGER IF NOT EXISTS unique_active_acceptance BEFORE INSERT ON work_acceptances
        WHEN EXISTS(SELECT 1 FROM active_acceptances WHERE work_id=NEW.work_id)
        BEGIN SELECT RAISE(ABORT, 'already_accepted'); END;
    `);
    this.activeStmt = db.prepare("SELECT 1 FROM active_acceptances WHERE work_id=? AND revision=?");
    this.historyStmt = db.prepare(
      `SELECT a.id, a.snapshot, d.status, d.changed_by_ref FROM work_acceptances a
      LEFT JOIN acceptance_decisions d ON d.acceptance_id=a.id WHERE a.work_id=? ORDER BY a.rowid`,
    );
    this.hasInvalidatedWithoutActiveStmt = db.prepare(
      `SELECT (
        EXISTS(
          SELECT 1 FROM work_acceptances a
          JOIN acceptance_decisions d ON d.acceptance_id=a.id
          WHERE a.work_id=? AND d.status='invalidated'
        )
        AND NOT EXISTS(
          SELECT 1 FROM active_acceptances
          WHERE work_id=? AND revision=?
        )
      ) AS revoked`,
    );
  }

  // The log is append-only. Stream the newest stored decisions first
  // without sorting or parsing every snapshot. Work still has to decide
  // whether each recorded acceptance is currently effective.
  *candidates() {
    const ordered = this.db.prepare(`
      SELECT a.work_id FROM work_acceptances a JOIN active_acceptances v ON v.id=a.id
      ORDER BY a.rowid DESC`);
    for (const row of rowsOf(ordered)) yield String(row.work_id);
  }

  active(workId: string, revision: number) {
    return !!this.activeStmt.get(workId, revision);
  }

  /**
   * Lightweight indexed SQLite fact check semantically identical to:
   * `history(workId).some(a => a.status === "invalidated") && !history(workId).some(a => a.status === "active" && a.workRevision === revision)`.
   * Reads only indexed columns without loading or JSON-parsing `snapshot` (`PA-V4-03` / `pg-perf-0306`).
   */
  hasInvalidatedWithoutActive(workId: string, revision: number): boolean {
    const row = this.hasInvalidatedWithoutActiveStmt.get(workId, workId, revision) as { revoked?: number } | undefined;
    return Boolean(row?.revoked);
  }

  history(workId: string): Acceptance[] {
    const rows = this.historyStmt.all(workId);
    return rows.map((r) => ({
      ...JSON.parse(String(r.snapshot)),
      id: r.id,
      status: r.status ?? "active",
      ...(r.changed_by_ref ? { invalidatedByRef: r.changed_by_ref } : {}),
    }));
  }

  record(tx: UnitOfWork, input: AcceptanceSnapshot, sources: Array<{ messageId: string; revision: number }>) {
    this.tx.require(tx);
    const id = randomUUID();
    this.db
      .prepare("INSERT INTO work_acceptances VALUES(?,?,?,?)")
      .run(id, input.workId, input.workRevision, JSON.stringify(input));
    const insert = this.db.prepare("INSERT OR IGNORE INTO acceptance_inputs VALUES(?,?,?)");
    for (const source of sources) insert.run(source.messageId, source.revision, id);
    return id;
  }

  private readonly invalidationListeners = new Set<(tx: UnitOfWork, workIds: readonly string[]) => void>();

  /** Subscribe to transactional acceptance invalidations (`retire`, `bindingChanged`, `revised`) so in-memory indexes stay synchronized. */
  onInvalidated(cb: (tx: UnitOfWork, workIds: readonly string[]) => void): () => void {
    this.invalidationListeners.add(cb);
    return () => {
      this.invalidationListeners.delete(cb);
    };
  }

  private notifyInvalidated(tx: UnitOfWork, workIds: readonly string[]) {
    if (!workIds.length || !this.invalidationListeners.size) return;
    const unique = [...new Set(workIds)];
    for (const cb of this.invalidationListeners) cb(tx, unique);
  }

  retire(tx: UnitOfWork, workId: string, reason: string, status: "invalidated" | "superseded") {
    this.tx.require(tx);
    const affected = this.db
      .prepare("SELECT work_id FROM active_acceptances WHERE work_id=?")
      .all(workId)
      .map((r) => String(r.work_id));
    this.db
      .prepare(
        `INSERT INTO acceptance_decisions
      SELECT id,?,?,? FROM active_acceptances WHERE work_id=?`,
      )
      .run(status, reason, new Date().toISOString(), workId);
    this.notifyInvalidated(tx, affected);
  }

  /** Acceptance depends on the original participants. This lookup covers both
   * v1 snapshots (stored on the Work revision) and current snapshots (actor + bindingsSnapshot). */
  bindingChanged(tx: UnitOfWork, sessionId: string, reason: string, roomId?: string, ownerOnly = false) {
    this.tx.require(tx);
    // W16-DEFECT-01: Match both live `w.json` AND immutable `a.snapshot` (`$.actor` always;
    // `$.bindingsSnapshot[*].assignee.sessionId` and `$.bindingsSnapshot[*].reviewer` when !ownerOnly)
    // using one shared SQL filter so `SELECT` and `INSERT` stay 100% unified.
    const whereClause = `
      FROM active_acceptances a
      JOIN module_records w ON w.scope='work' AND w.id=a.work_id
      WHERE (? IS NULL OR json_extract(w.json,'$.roomId')=?)
      AND (
        json_extract(w.json,'$.owner')=?
        OR json_extract(a.snapshot,'$.actor')=?
        OR (?=0 AND (
          EXISTS(
            SELECT 1 FROM json_each(w.json,'$.steps') s
            WHERE json_extract(s.value,'$.assignee.sessionId')=?
          )
          OR EXISTS(
            SELECT 1 FROM json_each(a.snapshot,'$.bindingsSnapshot') b
            WHERE json_extract(b.value,'$.assignee.sessionId')=?
               OR json_extract(b.value,'$.reviewer')=?
          )
        ))
      )`;
    const params = [
      roomId ?? null,
      roomId ?? null,
      sessionId,
      sessionId,
      Number(ownerOnly),
      sessionId,
      sessionId,
      sessionId,
    ] as const;
    const affected = this.db
      .prepare(`SELECT DISTINCT a.work_id ${whereClause}`)
      .all(...params)
      .map((r) => String(r.work_id));
    this.db
      .prepare(`INSERT OR IGNORE INTO acceptance_decisions SELECT a.id,'invalidated',?,? ${whereClause}`)
      .run(reason, new Date().toISOString(), ...params);
    this.notifyInvalidated(tx, affected);
  }

  // Runs even when the optional Work module is disabled.
  revised(tx: UnitOfWork, messageId: string, revision: number) {
    this.tx.require(tx);
    const affected = this.db
      .prepare(
        `SELECT DISTINCT a.work_id FROM active_acceptances a
      JOIN acceptance_inputs i ON i.acceptance_id=a.id
      WHERE i.message_id=? AND i.revision<?`,
      )
      .all(messageId, revision)
      .map((r) => String(r.work_id));
    this.db
      .prepare(
        `INSERT OR IGNORE INTO acceptance_decisions
      SELECT acceptance_id,'invalidated',?,? FROM acceptance_inputs WHERE message_id=? AND revision<?`,
      )
      .run(`message:${messageId}@${revision}`, new Date().toISOString(), messageId, revision);
    this.notifyInvalidated(tx, affected);
  }
}
