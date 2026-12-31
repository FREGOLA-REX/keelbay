import { rowsOf } from "./rows.js";
import type { UnitOfWork } from "../unit-of-work.js";
import type { DatabaseSync } from "node:sqlite";
import type { TransactionManager } from "./transaction.js";

// keelbay_read receipts use "base64url-key.grant.sha256". Index the
// exact middle component, including for existing receipts. Never rewrite
// evidence or treat an index hit as authorization for a new read.
const afterKey = "substr(ref,instr(ref,'.')+1)";
const grantOf = `substr(${afterKey},1,instr(${afterKey},'.')-1)`;

export type ReadRange = {
  via:
    | "work_get"
    | "work_open"
    | "keelbay_read"
    | "individual_assets"
    | "artifact_get"
    | "artifact_download"
    | "materialize"
    | "context_export"
    | "learning_source";
  /** Versions on which the returned content depends. Stored separately
   * from the byte receipt, never as a declaration of use. */
  parents?: string[];
  workId?: string;
  attemptId?: string;
  ref: string;
  hash: string;
  start: number;
  end: number;
  total: number;
};
export type ReadReceipt = Omit<ReadRange, "parents"> & { actor: string; epoch: number; at: string };

/** Immutable, end-exclusive byte ranges made available by the service.
 * A read says nothing about comprehension, use or verification. */
export class ReadLedger {
  constructor(
    private readonly db: DatabaseSync,
    private readonly tx: TransactionManager,
  ) {
    db.exec(`
     CREATE TABLE IF NOT EXISTS read_receipts(
       seq INTEGER PRIMARY KEY, actor TEXT NOT NULL, epoch INTEGER NOT NULL,
       via TEXT NOT NULL, at TEXT NOT NULL, work_id TEXT, attempt_id TEXT,
       ref TEXT NOT NULL, hash TEXT NOT NULL, start INTEGER NOT NULL,
       end INTEGER NOT NULL,total INTEGER NOT NULL,
       CHECK(start>=0 AND start<=end AND end<=total)
     );
     CREATE INDEX IF NOT EXISTS read_coverage ON read_receipts(attempt_id,actor,epoch,ref,hash,start);
     CREATE INDEX IF NOT EXISTS learning_coverage ON read_receipts(ref,hash,total,start)
       WHERE actor='user' AND via='learning_source';
     CREATE INDEX IF NOT EXISTS reads_by_work ON read_receipts(work_id,seq);
     CREATE INDEX IF NOT EXISTS reads_by_grant ON read_receipts(${grantOf},actor,epoch,at) WHERE via='keelbay_read';
     CREATE INDEX IF NOT EXISTS reads_by_ref ON read_receipts(ref,actor,epoch,at) WHERE via IN ('work_get','work_open');
     CREATE TABLE IF NOT EXISTS search_excerpts(
       grant_id TEXT NOT NULL, actor TEXT NOT NULL, epoch INTEGER NOT NULL,
       last_at TEXT NOT NULL, responses INTEGER NOT NULL,
       PRIMARY KEY(grant_id,actor,epoch)
     );
   `);
  }
  append(tx: UnitOfWork, actor: string, epoch: number, entries: ReadRange[]) {
    if (!entries.length) return;
    this.tx.require(tx);
    const at = new Date().toISOString();
    const statement = this.db
      .prepare(`INSERT INTO read_receipts(actor,epoch,via,at,work_id,attempt_id,ref,hash,start,end,total)
     VALUES(?,?,?,?,?,?,?,?,?,?,?)`);
    for (const e of entries)
      statement.run(
        actor,
        epoch,
        e.via,
        at,
        e.workId ?? null,
        e.attemptId ?? null,
        e.ref,
        e.hash,
        e.start,
        e.end,
        e.total,
      );
  }
  // One response per grant, regardless of how many matches it returned.
  // An excerpt must never contribute to complete-original byte coverage.
  excerpts(tx: UnitOfWork, actor: string, epoch: number, grants: ReadonlySet<string>) {
    this.tx.require(tx);
    const at = new Date().toISOString();
    const write = this.db.prepare(`INSERT INTO search_excerpts VALUES(?,?,?,?,1)
      ON CONFLICT(grant_id,actor,epoch) DO UPDATE SET last_at=max(last_at,excluded.last_at),responses=responses+1`);
    for (const id of grants) write.run(id, actor, epoch, at);
  }
  handoff(id: string, actor: string, epoch: number) {
    const summary = this.db
      .prepare(
        `SELECT last_at AS lastExcerptAt,responses AS excerpts FROM search_excerpts
       WHERE grant_id=? AND actor=? AND epoch=?`,
      )
      .get(id, actor, epoch);
    // A second page or a retry is another response for the same record.
    // A request positioned at EOF returns no content at all.
    const reads = this.db
      .prepare(
        `SELECT max(at) AS lastReadAt, count(*) AS reads, count(DISTINCT ref) AS openedRecords
      FROM read_receipts WHERE actor=? AND epoch=? AND via='keelbay_read'
        AND ${grantOf}=? AND end>start HAVING count(*)>0`,
      )
      .get(actor, epoch, id);
    if (summary || reads)
      return { actor, epoch, ...summary, ...reads } as {
        actor: string;
        epoch: number;
        lastReadAt?: string;
        reads?: number;
        openedRecords?: number;
        lastExcerptAt?: string;
        excerpts?: number;
      };
  }
  release(ref: string) {
    return this.db
      .prepare(
        `SELECT actor,epoch,max(at) AS lastReadAt,count(*) AS reads FROM read_receipts
      WHERE ref=? AND actor<>'user' AND via IN ('work_get','work_open') GROUP BY actor,epoch`,
      )
      .all(ref) as { actor: string; epoch: number; lastReadAt: string; reads: number }[];
  }
  // An owner can audit the exact page boundaries for a supplied version.
  // Never export a grant-bearing history reference to a Work coordinator.
  suppliedPages(attempt: string, actor: string, epoch: number, ref: string, hash: string, total: number,
    after: number, limit: number) {
    return this.db.prepare(
      `SELECT seq,at,start,end FROM read_receipts WHERE attempt_id=? AND actor=? AND epoch=?
       AND ref=? AND hash=? AND total=? AND via='keelbay_read' AND seq>? ORDER BY seq LIMIT ?`,
    ).all(attempt, actor, epoch, ref, hash, total, after, limit) as
      { seq: number; at: string; start: number; end: number }[];
  }
  coverage(attempt: string, actor: string, epoch: number, ref: string, hash: string, total: number) {
    const statement = this.db.prepare(
      `SELECT start,end FROM read_receipts WHERE attempt_id=? AND actor=? AND epoch=?
      AND ref=? AND hash=? AND total=? ORDER BY start`,
    );
    return this.ranges(rowsOf(statement, attempt, actor, epoch, ref, hash, total), total);
  }
  /** Contiguous UTF-8 byte coverage for session-level reads without an `attemptId`. */
  sessionCoverage(actor: string, epoch: number, ref: string, hash: string, total: number) {
    const statement = this.db.prepare(
      `SELECT start,end FROM read_receipts WHERE attempt_id IS NULL AND actor=? AND epoch=?
      AND ref=? AND hash=? AND total=? ORDER BY start`,
    );
    return this.ranges(rowsOf(statement, actor, epoch, ref, hash, total), total);
  }
  // A selected room file has no producer attempt. Only this owner's
  // pre-dispatch pages for this work and exact version count here.
  approvalCovered(workId: string, ref: string, hash: string, total: number) {
    const statement = this.db.prepare(
      `SELECT start,end FROM read_receipts WHERE attempt_id IS NULL AND actor='user' AND epoch=0
       AND via='work_open' AND work_id=? AND ref=? AND hash=? AND total=? ORDER BY start`,
    );
    return this.ranges(rowsOf(statement, workId, ref, hash, total), total) === "complete";
  }
  // The same immutable original can support separate grants to different
  // readers. A preview, an agent read or a different revision cannot fill gaps.
  learningCovered(ref: string, hash: string, total: number) {
    const statement = this.db.prepare(
      `SELECT start,end FROM read_receipts WHERE actor='user' AND via='learning_source'
       AND ref=? AND hash=? AND total=? ORDER BY start`,
    );
    return this.ranges(rowsOf(statement, ref, hash, total), total) === "complete";
  }
  private ranges(parts: Iterable<Record<string, unknown>>, total: number): "none" | "partial" | "complete" {
    let position = 0;
    for (const part of parts) {
      if (total && part.start === part.end) continue;
      if (Number(part.start) > position) return "partial";
      position = Math.max(position, Number(part.end));
      if (position === total) return "complete";
    }
    return position ? "partial" : "none";
  }
  forWork(
    workId: string, after = 0, limit = 200,
    reader?: { attemptId: string; actor: string; epoch: number },
  ) {
    // Narrow before pagination. The full work history remains append-only.
    const scope = reader ? " AND attempt_id=? AND actor=? AND epoch=?" : "";
    const args = reader ? [reader.attemptId, reader.actor, reader.epoch] : [];
    return this.db.prepare(
      `SELECT seq,actor,epoch,via,at,work_id AS workId,attempt_id AS attemptId,ref,hash,start,end,total
       FROM read_receipts WHERE work_id=? AND seq>?${scope} ORDER BY seq LIMIT ?`,
    ).all(workId, after, ...args, limit) as Array<ReadReceipt & { seq: number }>;
  }
}
