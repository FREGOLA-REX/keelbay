import type { DatabaseSync } from "node:sqlite";
import type { Message } from "../types.js";
import type { UnitOfWork } from "../unit-of-work.js";
import type { TransactionManager } from "./transaction.js";

export type AppliedCheck = { hash: string; verdict: "pass" | "flag" };
export type RequiredOriginal = { handle: string; ref: string; hash: string; total: number };
export type Exposure = {
  check?: AppliedCheck;
  flaggedRefs?: string[];
  original?: RequiredOriginal;
  actor: string;
  epoch: number;
  version: string;
  via: string;
  /** Optional reader-specific authority behind this otherwise unchanged asset version. */
  authority?: string;
  workId?: string;
  attemptId?: string;
  scope?: string;
};

/** Persistent dependency edges and supply events deliberately contain no
 * quoted source or learned content. Revocation changes the authorization
 * epoch in the same transaction even when optional modules are absent. */
export class Provenance {
  private readonly supplied = new Set<string>();
  constructor(
    private readonly db: DatabaseSync,
    private readonly tx: TransactionManager,
  ) {
    db.exec(`
    CREATE TABLE IF NOT EXISTS policy_epoch (id INTEGER PRIMARY KEY CHECK(id=1), value INTEGER NOT NULL);
    INSERT OR IGNORE INTO policy_epoch VALUES(1,1);
    CREATE TABLE IF NOT EXISTS derivations(
      version TEXT NOT NULL, source TEXT NOT NULL, PRIMARY KEY(version,source)
    );
    CREATE INDEX IF NOT EXISTS derivations_by_source ON derivations(source,version);
    CREATE TABLE IF NOT EXISTS supplies(
      seq INTEGER PRIMARY KEY, actor TEXT NOT NULL, epoch INTEGER NOT NULL, version TEXT NOT NULL,
      via TEXT NOT NULL, work_id TEXT, attempt_id TEXT, scope TEXT, at TEXT NOT NULL, policy_epoch INTEGER NOT NULL,
      authority TEXT, check_hash TEXT, check_verdict TEXT, original TEXT, flagged_refs TEXT
    );
    CREATE INDEX IF NOT EXISTS supplies_by_recipient ON supplies(actor,epoch,at);
    CREATE INDEX IF NOT EXISTS supplies_by_attempt ON supplies(attempt_id,actor,epoch);
    CREATE INDEX IF NOT EXISTS supplies_by_version ON supplies(version,seq);
    CREATE TRIGGER IF NOT EXISTS bump_access AFTER INSERT ON module_records
      WHEN new.scope IN ('historyGrants','contextShares','projects','learning.policy','learning.assets','agents.bindings','agents.pins','work.releases','grants','room_access')
      BEGIN UPDATE policy_epoch SET value=value+1 WHERE id=1; END;
    CREATE TRIGGER IF NOT EXISTS bump_access_update AFTER UPDATE ON module_records
      WHEN new.scope IN ('historyGrants','contextShares','projects','learning.policy','learning.assets','agents.bindings','agents.pins','work.releases','grants','room_access')
        OR old.scope IN ('historyGrants','contextShares','projects','learning.policy','learning.assets','agents.bindings','agents.pins','work.releases','grants','room_access')
      BEGIN UPDATE policy_epoch SET value=value+1 WHERE id=1; END;
    CREATE TRIGGER IF NOT EXISTS bump_access_delete AFTER DELETE ON module_records
      WHEN old.scope IN ('historyGrants','contextShares','projects','learning.policy','learning.assets','agents.bindings','agents.pins','work.releases','grants','room_access')
      BEGIN UPDATE policy_epoch SET value=value+1 WHERE id=1; END;
    CREATE TRIGGER IF NOT EXISTS bump_work_access AFTER INSERT ON module_records
      WHEN new.scope='work' AND (
        json_extract(new.json,'$.control') IS NOT 'active'
        OR COALESCE(json_extract(new.json,'$.revision'),1)>1
        OR json_extract(new.json,'$.revokedAt') IS NOT NULL
      )
      BEGIN UPDATE policy_epoch SET value=value+1 WHERE id=1; END;
    CREATE TRIGGER IF NOT EXISTS bump_work_access_update AFTER UPDATE ON module_records
      WHEN (new.scope='work' AND (
        json_extract(new.json,'$.control') IS NOT 'active'
        OR COALESCE(json_extract(new.json,'$.revision'),1)>1
        OR json_extract(new.json,'$.revokedAt') IS NOT NULL
      )) OR (old.scope='work' AND new.scope!='work')
      BEGIN UPDATE policy_epoch SET value=value+1 WHERE id=1; END;
    CREATE TRIGGER IF NOT EXISTS bump_work_access_delete AFTER DELETE ON module_records
      WHEN old.scope='work'
      BEGIN UPDATE policy_epoch SET value=value+1 WHERE id=1; END;
    CREATE TRIGGER IF NOT EXISTS bump_message AFTER INSERT ON messages
      WHEN json_extract(new.json,'$.revision')>1
      BEGIN UPDATE policy_epoch SET value=value+1 WHERE id=1; END;
    CREATE TRIGGER IF NOT EXISTS bump_actor AFTER INSERT ON events
      WHEN json_extract(new.json,'$.eventType') IN ('MembershipChanged','SessionUpdated','SessionBindingChanged','SessionCommunicationChanged')
      BEGIN UPDATE policy_epoch SET value=value+1 WHERE id=1; END;
  `);
    // Upgrade legacy triggers that gated epoch bumps on EXISTS(SELECT 1 FROM derivations)
    // or missed DELETE/UPDATE and critical scopes (`contextShares`, `agents.pins`, `work`, `grants`, `room_access`),
    // so existing and cold stores immediately invalidate retrieval/semantic caches on any revocation, work cancel/revision, or deletion.
    const accessScopes =
      "('historyGrants','contextShares','projects','learning.policy','learning.assets','agents.bindings','agents.pins','work.releases','grants','room_access')";
    const existingAccess = db
      .prepare("SELECT sql FROM sqlite_master WHERE type='trigger' AND name='bump_access'")
      .get() as { sql?: string } | undefined;
    if (
      existingAccess?.sql &&
      (!existingAccess.sql.includes("'contextShares'") ||
        !existingAccess.sql.includes("'agents.pins'") ||
        existingAccess.sql.includes("'work',") ||
        !existingAccess.sql.includes("'grants'") ||
        !existingAccess.sql.includes("'room_access'"))
    ) {
      db.exec(`
        DROP TRIGGER IF EXISTS bump_access;
        DROP TRIGGER IF EXISTS bump_access_update;
        DROP TRIGGER IF EXISTS bump_access_delete;
        DROP TRIGGER IF EXISTS bump_agent_binding;
        DROP TRIGGER IF EXISTS bump_work_release;
        CREATE TRIGGER bump_access AFTER INSERT ON module_records
          WHEN new.scope IN ${accessScopes}
          BEGIN UPDATE policy_epoch SET value=value+1 WHERE id=1; END;
      `);
    } else {
      // Remove superseded duplicate single-scope triggers if present on older databases.
      db.exec(`
        DROP TRIGGER IF EXISTS bump_agent_binding;
        DROP TRIGGER IF EXISTS bump_work_release;
      `);
    }
    db.exec(`
      CREATE TRIGGER IF NOT EXISTS bump_access_update AFTER UPDATE ON module_records
        WHEN new.scope IN ${accessScopes} OR old.scope IN ${accessScopes}
        BEGIN UPDATE policy_epoch SET value=value+1 WHERE id=1; END;
      CREATE TRIGGER IF NOT EXISTS bump_access_delete AFTER DELETE ON module_records
        WHEN old.scope IN ${accessScopes}
        BEGIN UPDATE policy_epoch SET value=value+1 WHERE id=1; END;
      CREATE TRIGGER IF NOT EXISTS bump_work_access AFTER INSERT ON module_records
        WHEN new.scope='work' AND (
          json_extract(new.json,'$.control') IS NOT 'active'
          OR COALESCE(json_extract(new.json,'$.revision'),1)>1
          OR json_extract(new.json,'$.revokedAt') IS NOT NULL
        )
        BEGIN UPDATE policy_epoch SET value=value+1 WHERE id=1; END;
      CREATE TRIGGER IF NOT EXISTS bump_work_access_update AFTER UPDATE ON module_records
        WHEN (new.scope='work' AND (
          json_extract(new.json,'$.control') IS NOT 'active'
          OR COALESCE(json_extract(new.json,'$.revision'),1)>1
          OR json_extract(new.json,'$.revokedAt') IS NOT NULL
        )) OR (old.scope='work' AND new.scope!='work')
        BEGIN UPDATE policy_epoch SET value=value+1 WHERE id=1; END;
      CREATE TRIGGER IF NOT EXISTS bump_work_access_delete AFTER DELETE ON module_records
        WHEN old.scope='work'
        BEGIN UPDATE policy_epoch SET value=value+1 WHERE id=1; END;
    `);
    for (const [name, ddl] of [
      [
        "bump_message",
        `CREATE TRIGGER bump_message AFTER INSERT ON messages
         WHEN json_extract(new.json,'$.revision')>1
         BEGIN UPDATE policy_epoch SET value=value+1 WHERE id=1; END;`,
      ],
      [
        "bump_actor",
        `CREATE TRIGGER bump_actor AFTER INSERT ON events
         WHEN json_extract(new.json,'$.eventType') IN ('MembershipChanged','SessionUpdated','SessionBindingChanged','SessionCommunicationChanged')
         BEGIN UPDATE policy_epoch SET value=value+1 WHERE id=1; END;`,
      ],
    ] as const) {
      const existing = db.prepare("SELECT sql FROM sqlite_master WHERE type='trigger' AND name=?").get(name) as
        | { sql?: string }
        | undefined;
      if (existing?.sql && existing.sql.includes("EXISTS(SELECT 1 FROM derivations)")) {
        db.exec(`DROP TRIGGER ${name}; ${ddl}`);
      }
    }
    // Older calls establish activity, never a passing check. Only add
    // nullable columns and leave all previous evidence unchanged.
    const columns = new Set(db.prepare("PRAGMA table_info(supplies)").all().map((r) => r.name));
    const missing = ["authority", "check_hash", "check_verdict", "original", "flagged_refs"].filter((key) => !columns.has(key));
    if (missing.length)
      tx.run(() => {
        for (const column of missing) db.exec(`ALTER TABLE supplies ADD COLUMN ${column} TEXT`);
      });
    // The first open of an older store may have work reads but no indirect
    // exposure ledger. Backfill only exact publications with actual read
    // receipts. Neither a plan nor an acceptance proves who saw a result.
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='indirect_exposures'").get()) {
      tx.run(() => {
        db.exec(`
          CREATE TABLE indirect_exposures(
            actor TEXT NOT NULL, epoch INTEGER NOT NULL, version TEXT NOT NULL,
            first_at TEXT NOT NULL, last_at TEXT NOT NULL, via TEXT NOT NULL,
            PRIMARY KEY(actor,epoch,version));
          INSERT INTO indirect_exposures
          WITH items AS (
            SELECT w.id work_id, json_extract(a.value,'$.id') attempt, i.value item
            FROM module_records w, json_each(w.json,'$.attempts') a,
              json_each(a.value) prop, json_each(prop.value) i
            WHERE w.scope='work' AND prop.key IN ('inputs','items')
              AND json_array_length(i.value,'$.resources')>0
          )
          SELECT r.actor, r.epoch, v.value, min(r.at), max(r.at), 'work'
          FROM items i JOIN read_receipts r ON r.work_id=i.work_id AND r.attempt_id=i.attempt
            AND r.ref=json_extract(i.item,'$.ref'), json_each(i.item,'$.resources') v
          WHERE r.via IN ('work_get','work_open') AND r.actor<>'user'
          GROUP BY r.actor,r.epoch,v.value;
        `);
      });
    }
    db.exec(`CREATE INDEX IF NOT EXISTS supplies_by_original ON supplies(json_extract(original,'$.handle'),actor,epoch)
        WHERE original IS NOT NULL;
      CREATE INDEX IF NOT EXISTS supplies_by_authority ON supplies(coalesce(authority,version),actor,epoch,at);
      CREATE INDEX IF NOT EXISTS indirect_by_version ON indirect_exposures(version,actor,epoch,last_at);`);
    for (const row of db.prepare("SELECT actor FROM supplies UNION SELECT actor FROM indirect_exposures").all())
      this.supplied.add(String(row.actor));
  }

  /** Visibility of a result is not a mount or a usage declaration. Keep
   * the interval per version and reader, never duplicate the result text. */
  inherit(actor: string, epoch: number, versions: Iterable<string>, via: string, unit?: UnitOfWork) {
    if (actor === "user") return;
    const ids = new Set(versions);
    if (!ids.size) return;
    const write = (u: UnitOfWork) => {
      this.tx.require(u);
      const at = new Date().toISOString();
      const record = this.db.prepare(`INSERT INTO indirect_exposures VALUES(?,?,?,?,?,?)
        ON CONFLICT(actor,epoch,version) DO UPDATE SET
          first_at=min(first_at,excluded.first_at), last_at=max(last_at,excluded.last_at),
          via=CASE WHEN last_at<=excluded.last_at THEN excluded.via ELSE via END`);
      for (const id of ids) record.run(actor, epoch, id, at, at, via);
      u.afterCommit(() => this.supplied.add(actor));
    };
    if (unit) write(unit);
    else this.tx.run(write);
  }

  indirect(limit = 100) {
    return this.db
      .prepare(
        `SELECT actor,epoch,version,first_at AS firstAt,last_at AS lastAt,via
      FROM indirect_exposures ORDER BY last_at DESC,actor,version LIMIT ?`,
      )
      .all(limit) as {
      actor: string;
      epoch: number;
      version: string;
      firstAt: string;
      lastAt: string;
      via: string;
    }[];
  }
  get epoch() {
    return Number(this.db.prepare("SELECT value FROM policy_epoch WHERE id=1").get()!.value);
  }
  link(unit: UnitOfWork, version: string, sources: string[]) {
    this.tx.require(unit);
    const add = this.db.prepare("INSERT OR IGNORE INTO derivations(version,source) VALUES(?,?)");
    for (const source of sources) add.run(version, source);
  }
  parents(version: string) {
    return this.db
      .prepare("SELECT source FROM derivations WHERE version=?")
      .all(version)
      .map((r) => String(r.source));
  }
  descendants(source: string) {
    return this.db
      .prepare(
        `WITH RECURSIVE downstream(version) AS (
   SELECT version FROM derivations WHERE source=? UNION
   SELECT d.version FROM derivations d JOIN downstream u ON d.source=u.version
  ) SELECT version FROM downstream`,
      )
      .all(source)
      .map((r) => String(r.version));
  }
  record(input: Exposure[]) {
    if (!input.length) return;
    this.tx.run((tx) => this.append(tx, input));
  }
  append(tx: UnitOfWork, input: Exposure[]) {
    if (!input.length) return;
    this.tx.require(tx);
    const at = new Date().toISOString(),
      epoch = this.epoch;
    tx.afterCommit(() => {
      for (const row of input) this.supplied.add(row.actor);
    });
    const write = this.db.prepare(
      `INSERT INTO supplies(actor,epoch,version,via,work_id,attempt_id,scope,at,policy_epoch,authority,
        check_hash,check_verdict,original,flagged_refs) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    );
    for (const e of input)
      write.run(
        e.actor,
        e.epoch,
        e.version,
        e.via,
        e.workId ?? null,
        e.attemptId ?? null,
        e.scope ?? null,
        at,
        epoch,
        e.authority ?? null,
        e.check?.hash ?? null,
        e.check?.verdict ?? null,
        e.original ? JSON.stringify(e.original) : null,
        e.flaggedRefs ? JSON.stringify(e.flaggedRefs) : null,
      );
  }
  // Return only grouped evidence for this execution. No draft text is
  // stored and the digest is not part of the public supply log.
  checks(actor: string, epoch: number, attemptId: string) {
    return this.db
      .prepare(
        `SELECT version, check_hash AS hash, check_verdict AS verdict, count(*) AS calls
         FROM supplies WHERE attempt_id=? AND actor=? AND epoch=? AND via='individual_review'
         GROUP BY version,check_hash,check_verdict ORDER BY min(seq)`,
      )
      .all(attemptId, actor, epoch) as {
        version: string;
        hash: string | null;
        verdict: AppliedCheck["verdict"] | null;
        calls: number;
      }[];
  }

  // An empty array is an observed clean screen. NULL carries no evidence.
  flaggedRefs(actor: string, epoch: number, attemptId: string, version: string): string[] | undefined {
    const row = this.db.prepare(
      `SELECT flagged_refs FROM supplies WHERE attempt_id=? AND actor=? AND epoch=?
       AND version=? AND via='work_get' ORDER BY seq DESC LIMIT 1`,
    ).get(attemptId, actor, epoch, version);
    if (typeof row?.flagged_refs !== "string") return;
    const refs: unknown = JSON.parse(row.flagged_refs);
    if (!Array.isArray(refs) || !refs.every(r => typeof r === "string")) throw Error("invalid_supply");
    return refs;
  }

  mounted(actor: string, epoch: number, attemptId: string) {
    return this.db
      .prepare("SELECT DISTINCT version FROM supplies WHERE actor=? AND epoch=? AND attempt_id=? ORDER BY version")
      .all(actor, epoch, attemptId)
      .map((r) => String(r.version));
  }
  /** Return distinct `(version, via)` supply channels for an attempt so `recommended` vs explicit lookup are never conflated. */
  mountedByVia(actor: string, epoch: number, attemptId: string) {
    return this.db
      .prepare("SELECT DISTINCT version, via FROM supplies WHERE actor=? AND epoch=? AND attempt_id=? ORDER BY version, via")
      .all(actor, epoch, attemptId)
      .map((r) => ({ version: String(r.version), via: String(r.via) }));
  }
  // One immutable source per excerpt. A repeated response is still the
  // same requirement. Never expose the private grant in public audit rows.
  originals(actor: string, epoch: number, attemptId: string) {
    const rows = this.db
      .prepare(
        `SELECT DISTINCT version,original FROM supplies
      WHERE attempt_id=? AND actor=? AND epoch=? AND original IS NOT NULL ORDER BY version`,
      )
      .all(attemptId, actor, epoch);
    return rows.map((row) => ({
      version: String(row.version),
      original: JSON.parse(String(row.original)) as RequiredOriginal,
    }));
  }
  originalFor(actor: string, epoch: number, handle: string) {
    const row = this.db
      .prepare(
        `SELECT work_id,attempt_id,coalesce(authority,version) AS authority,original
      FROM supplies WHERE original IS NOT NULL AND json_extract(original,'$.handle')=? AND actor=? AND epoch=?`,
      )
      .get(handle, actor, epoch);
    if (!row) return;
    return {
      workId: String(row.work_id),
      attemptId: String(row.attempt_id),
      authority: String(row.authority),
      original: JSON.parse(String(row.original)) as RequiredOriginal,
    };
  }
  messageOrigins(author: string, message: Message) {
    // System receipts have no agent-authored body. Instructions are pinned
    // when the work is defined, not when a delayed assignment is delivered.
    return (
      message.derivedFrom ??
      (message.dispatch ? [] : this.prior(author, message.senderBindingEpoch ?? 1, message.createdAt))
    );
  }
  prior(actor: string, epoch: number, until = "9999") {
    if (!this.supplied.has(actor)) return [];
    return this.db
      .prepare(
        `SELECT COALESCE(authority,version) AS version FROM supplies WHERE actor=? AND epoch=? AND at<=?
        UNION SELECT version FROM indirect_exposures WHERE actor=? AND epoch=? AND first_at<=?`,
      )
      .all(actor, epoch, until, actor, epoch, until)
      .map((r) => String(r.version));
  }
  /** Supply and use are historical facts. Work alone determines which
   * declared attempts still have an effective acceptance. */
  observations(version: string, operation?: string) {
    // Count calls before joining the work. Multiple resources in one
    // declaration must never multiply the number of invocations.
    const rows = this.db
      .prepare(
        `WITH exposure AS (
      SELECT work_id AS w,attempt_id AS a,sum(via=?) AS calls
      FROM supplies WHERE version=? AND work_id IS NOT NULL GROUP BY work_id,attempt_id
    ) SELECT e.w AS workId, e.a AS attemptId, e.calls,
      EXISTS(SELECT 1 FROM json_each(att.value,'$.consumption.resources') u WHERE u.value=?) AS used
    FROM exposure e JOIN module_records w ON w.scope='work' AND w.id=e.w
    JOIN json_each(w.json,'$.attempts') att ON json_extract(att.value,'$.id')=e.a`,
      )
      .all(operation ?? null, version, version);
    const roots = new Map<string, { used: Set<string>; calls: Map<string, number> }>();
    for (const row of rows) {
      const id = String(row.workId),
        attempt = String(row.attemptId);
      const root = roots.get(id) ?? { used: new Set<string>(), calls: new Map<string, number>() };
      if (row.used) root.used.add(attempt);
      if (row.calls) root.calls.set(attempt, Number(row.calls));
      roots.set(id, root);
    }
    return roots;
  }
  // A migrated reader has separate authority for the same immutable
  // version. Filter by the actual access path before grouping recipients.
  contacts(references: ReadonlySet<string>) {
    return this.db
      .prepare(
        `WITH affected(id) AS (SELECT value FROM json_each(?)),
      contacts AS (
       SELECT actor,epoch,
         CASE WHEN via<>'individual_review' THEN at END AS supplied,
         CASE WHEN via='individual_review' THEN at END AS checked,
         NULL AS indirect FROM supplies
         WHERE coalesce(authority,version) IN (SELECT id FROM affected)
       UNION ALL
       SELECT actor,epoch,NULL AS supplied,NULL AS checked,last_at AS indirect FROM indirect_exposures
         WHERE version IN (SELECT id FROM affected)
      )
      SELECT actor,epoch,count(supplied) AS supplies,max(supplied) AS lastSuppliedAt,
        count(checked) AS checks,max(checked) AS lastCheckedAt,max(indirect) AS lastIndirectAt
        FROM contacts GROUP BY actor,epoch`,
      )
      .all(JSON.stringify([...references])) as {
      actor: string;
      epoch: number;
      supplies: number;
      lastSuppliedAt: string | null;
      checks: number;
      lastCheckedAt: string | null;
      lastIndirectAt: string | null;
    }[];
  }
  deliveries(limit = 100) {
    return this.db
      .prepare(
        `SELECT seq,actor,epoch,version,authority,via,at,work_id AS workId,attempt_id AS attemptId,scope,policy_epoch AS policyEpoch
    FROM supplies ORDER BY seq DESC LIMIT ?`,
      )
      .all(limit) as {
      seq: number;
      actor: string;
      epoch: number;
      version: string;
      authority: string | null;
      via: string;
      at: string;
      workId: string | null;
      attemptId: string | null;
      scope: string | null;
      policyEpoch: number;
    }[];
  }
  deliveriesForVersion(versionId: string, since?: string) {
    return this.db
      .prepare(
        `SELECT seq,actor,epoch,version,authority,via,at,work_id AS workId,attempt_id AS attemptId,scope,policy_epoch AS policyEpoch
    FROM supplies WHERE version = ? AND (? IS NULL OR at >= ?) ORDER BY seq ASC`,
      )
      .all(versionId, since ?? null, since ?? null);
  }
  coSuppliedForWorks(excludeVersionId: string, workIds: readonly string[]) {
    if (!workIds.length) return [];
    return this.db
      .prepare(
        `SELECT DISTINCT actor,version,work_id AS workId
    FROM supplies WHERE version <> ? AND work_id IN (SELECT value FROM json_each(?))`,
      )
      .all(excludeVersionId, JSON.stringify([...new Set(workIds)])) as {
      actor: string;
      version: string;
      workId: string;
    }[];
  }
}
