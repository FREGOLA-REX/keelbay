import { rowsOf } from "./rows.js";
import { createHash, randomUUID } from "node:crypto";
import type { NativeEvent } from "../types.js";
import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import { hasNativeText, type HistoryPage, type NativeCursor } from "../adapter.js";
import type { UnitOfWork } from "../unit-of-work.js";
import type { TransactionManager } from "./transaction.js";

export type HistorySource = NativeCursor & {
  source: string;
  epoch: number;
  generation: string;
  operation?: string;
  follow: boolean;
  state: "indexing" | "paused" | "complete" | "partial" | "unavailable";
  gaps: number;
  count: number;
  updatedAt: string;
  first?: string;
  last?: string;
};
export type Document = { key: string; nativeId: string; kind: "input" | "output"; phase?: NativeEvent["phase"] | null; time: string; text: string };
export function nativeKey(nativeId: string, kind: string, time: string, body: string) {
  return createHash("sha256")
    .update(JSON.stringify([nativeId, kind, time, body]))
    .digest("hex");
}

// node:sqlite can stop decoding TEXT at a zero byte, including in
// callbacks. Fetch complete UTF-8 bytes for display and index maintenance.
// An isolated UTF-16 surrogate has no UTF-8 encoding. Only those exceptional
// records need the original code units alongside the searchable projection.
function decodeBytes(bytes: SQLOutputValue | undefined, utf16?: SQLOutputValue) {
  const data = utf16 ?? bytes;
  if (!(data instanceof Uint8Array)) throw Error("history_text_unavailable");
  return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString(utf16 ? "utf16le" : "utf8");
}

// The native key covers the entire record. TEXT decoding can also truncate
// the native event id or timestamp, changing identity or the apparent time.
const originalColumns = `d.key,CAST(d.native_id AS BLOB) AS eventId,d.kind,
  CAST(d.time AS BLOB) AS timestamp,CAST(d.text AS BLOB) AS body,d.original_utf16,d.original_metadata,d.phase`;

type StoredRow = Record<string, SQLOutputValue>;

// SQLite TEXT cannot retain lone surrogate code units. The two optional
// originals are independent: never discard an intact UTF-16 body to mark
// missing metadata. An empty override denotes unrecoverable legacy data.
function withheld(row: StoredRow) {
  return (row.original_utf16 instanceof Uint8Array && !row.original_utf16.byteLength) || row.original_metadata === "";
}

function original(row: StoredRow): Document {
  const raw = row.original_utf16;
  const [nativeId, time] = row.original_metadata
    ? JSON.parse(String(row.original_metadata)) as [string, string]
    : [decodeBytes(row.eventId), decodeBytes(row.timestamp)];
  return {
    key: String(row.key),
    nativeId,
    kind: row.kind as Document["kind"],
    time,
    text: decodeBytes(row.body, raw instanceof Uint8Array && raw.byteLength ? raw : undefined),
    phase: row.phase as Document["phase"],
  };
}

// NULL identifies an insert from a writer that predates this column. An
// empty string means SQLite lower() suffices. Fold the entire string for
// context-sensitive mappings, storing text only for non-ASCII case changes.
function lowerOverride(text: string) {
  const lower = text.toLowerCase();
  if (lower === text) return "";
  return /(?![A-Z])\p{Changes_When_Lowercased}/u.test(text) ? lower : "";
}

// Trigram FTS misses one- and two-character Han queries. Keep adjacent
// pairs as single tokens: intersecting separate characters degenerates to
// a corpus scan when two common characters never occur together.
const hasZeroByte = "instr(CAST(text AS BLOB),x'00')>0";
const loneSurrogate = /[\uD800-\uDFFF]/u;
const han = /\p{Script=Han}/u;
function shortTerms(text: string) {
  if (!han.test(text)) return "";
  const unique = new Set<string>();
  let previous = "";
  for (const character of text) {
    if (!han.test(character)) {
      previous = "";
      continue;
    }
    unique.add(character);
    if (previous) unique.add(previous + character);
    previous = character;
  }
  return [...unique].join(" ");
}

/** An owner-authorized historical index. It has no access to communication
 * transitions or receipts. A page and its next byte offset commit together. */
export class HistoryStore {
  private readonly unicode = process.versions.unicode ?? process.versions.v8;
  // The reader's text semantics, not the identity of the native source.
  get projection() {
    return "3/" + this.unicode;
  }

  private readonly accelerated: boolean;
  constructor(
    private readonly db: DatabaseSync,
    private readonly tx: TransactionManager,
    unit: UnitOfWork,
  ) {
    tx.require(unit);
    db.exec(`
      CREATE TABLE IF NOT EXISTS history_sources (source TEXT PRIMARY KEY, json TEXT NOT NULL);
      CREATE TRIGGER IF NOT EXISTS bump_history_policy AFTER INSERT ON history_sources
        WHEN json_extract(new.json,'$.cursor')=0 OR json_extract(new.json,'$.state')='unavailable'
        BEGIN UPDATE policy_epoch SET value=value+1 WHERE id=1; END;
      CREATE TRIGGER IF NOT EXISTS remove_history_policy AFTER UPDATE ON history_sources
        BEGIN UPDATE policy_epoch SET value=value+1 WHERE id=1; END;
      CREATE TRIGGER IF NOT EXISTS delete_history_policy AFTER DELETE ON history_sources
        BEGIN UPDATE policy_epoch SET value=value+1 WHERE id=1; END;
      CREATE TABLE IF NOT EXISTS history_documents (
        rowid INTEGER PRIMARY KEY, source TEXT NOT NULL, key TEXT NOT NULL,
        native_id TEXT NOT NULL, kind TEXT NOT NULL, time TEXT NOT NULL, text TEXT NOT NULL, phase TEXT,
        UNIQUE(source,key));
      CREATE INDEX IF NOT EXISTS history_documents_scan ON history_documents(source,rowid);
    `);
    for (const [name, ddl] of [
      [
        "bump_history_policy",
        `CREATE TRIGGER bump_history_policy AFTER INSERT ON history_sources
         WHEN json_extract(new.json,'$.cursor')=0 OR json_extract(new.json,'$.state')='unavailable'
         BEGIN UPDATE policy_epoch SET value=value+1 WHERE id=1; END;`,
      ],
      [
        "remove_history_policy",
        `CREATE TRIGGER remove_history_policy AFTER UPDATE ON history_sources
         BEGIN UPDATE policy_epoch SET value=value+1 WHERE id=1; END;`,
      ],
      [
        "delete_history_policy",
        `CREATE TRIGGER delete_history_policy AFTER DELETE ON history_sources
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
    if (!db.prepare("SELECT 1 FROM pragma_table_info('history_documents') WHERE name='phase'").get())
      db.exec("ALTER TABLE history_documents ADD COLUMN phase TEXT");
    // Some supported node:sqlite builds omit FTS5. The authorized source
    // documents remain canonical, regardless of the available accelerator.
    this.accelerated = !!db.prepare("SELECT 1 FROM pragma_module_list WHERE name='fts5'").get();
    this.prepareSearch(unit);
  }

  private prepareSearch(unit: UnitOfWork) {
    const db = this.db;
    const { projection, unicode } = this;
    const version = db.prepare("SELECT value FROM meta WHERE key='history_unicode'").get();
    if (!version) db.exec("ALTER TABLE history_documents ADD COLUMN lower_override TEXT");
    if (!db.prepare("SELECT 1 FROM pragma_table_info('history_documents') WHERE name='original_utf16'").get())
      db.exec("ALTER TABLE history_documents ADD COLUMN original_utf16 BLOB");
    if (!db.prepare("SELECT 1 FROM pragma_table_info('history_documents') WHERE name='original_metadata'").get())
      db.exec("ALTER TABLE history_documents ADD COLUMN original_metadata TEXT");
    const changed = version?.value !== projection;
    // V1 may have folded only a prefix after decoding TEXT. V2 already
    // folded complete bodies. Neither needs a new Unicode table.
    const v1 = version?.value === "1/" + unicode
      ? db.prepare(`SELECT count(*) AS total, count(*) FILTER (WHERE ${hasZeroByte}) AS affected FROM history_documents`).get()
      : undefined;
    const backfill = v1
      ? !!v1.affected && v1.affected === v1.total
      : changed && version?.value !== "2/" + unicode;
    // A build without FTS5 removes the shared triggers. A legacy build
    // may then reinstall raw-only triggers and consume history_rebuild.
    const rebuild = this.accelerated && (
      backfill ||
      db.prepare("SELECT 1 FROM meta WHERE key='history_rebuild'").get() ||
      !db.prepare("SELECT 1 FROM sqlite_schema WHERE name='history_document_removed' AND instr(sql,'lower_override')").get()
    );
    if (!this.accelerated || rebuild) {
      db.exec(`
        DROP TRIGGER IF EXISTS history_cjk_removed;
        DROP TRIGGER IF EXISTS history_document_added;
        DROP TRIGGER IF EXISTS history_document_removed;
        DROP TRIGGER IF EXISTS history_override_updated;
      `);
    }
    this.checkOriginals(unit, changed);
    // Only this connection's backfill uses JS. Persistent triggers must
    // also work on legacy connections that have no such function.
    db.function("history_lower_override", { directOnly: true }, (bytes) => lowerOverride(decodeBytes(bytes)));
    if (backfill) {
      db.exec(`
        UPDATE history_documents SET lower_override=history_lower_override(CAST(text AS BLOB));
        CREATE INDEX IF NOT EXISTS history_pending ON history_documents(rowid) WHERE lower_override IS NULL;
      `);
    } else {
      db.exec(`UPDATE history_documents INDEXED BY history_pending
        SET lower_override=history_lower_override(CAST(text AS BLOB)) WHERE lower_override IS NULL`);
    }
    if (v1?.affected && !backfill) {
      // Existing triggers replace trigram entries on a changed override.
      // A v1 rebuild may also have omitted Han terms beyond the NUL.
      db.exec(`UPDATE history_documents SET lower_override=history_lower_override(CAST(text AS BLOB))
        WHERE ${hasZeroByte}`);
      if (this.accelerated && !rebuild) this.indexHanTerms("repair");
    }
    if (changed) db.prepare("INSERT OR REPLACE INTO meta(key,value) VALUES('history_unicode',?)").run(projection);
    if (!this.accelerated) return;
    // Keep the original column and tokenizer for older literal MATCH queries.
    // Either column can supply candidates. Context verifies the original.
    if (rebuild) db.exec("DROP TABLE IF EXISTS history_fts");
    db.exec(`
      CREATE VIRTUAL TABLE IF NOT EXISTS history_fts USING fts5(text,lower_override,
        tokenize='trigram',content='history_documents',content_rowid='rowid');
      CREATE VIRTUAL TABLE IF NOT EXISTS history_cjk USING fts5(
        terms,content='',contentless_delete=1,detail=none);
      CREATE TRIGGER IF NOT EXISTS history_cjk_removed AFTER DELETE ON history_documents BEGIN
        DELETE FROM history_cjk WHERE rowid=old.rowid;
      END;
      CREATE TRIGGER IF NOT EXISTS history_document_added AFTER INSERT ON history_documents BEGIN
        INSERT INTO history_fts(rowid,text,lower_override) VALUES(new.rowid,new.text,new.lower_override);
      END;
      CREATE TRIGGER IF NOT EXISTS history_document_removed AFTER DELETE ON history_documents BEGIN
        INSERT INTO history_fts(history_fts,rowid,text,lower_override) VALUES('delete',old.rowid,old.text,old.lower_override);
      END;
      CREATE TRIGGER IF NOT EXISTS history_override_updated AFTER UPDATE OF lower_override ON history_documents
        WHEN new.lower_override<>'' BEGIN
        INSERT INTO history_fts(history_fts,rowid,text,lower_override) VALUES('delete',old.rowid,old.text,old.lower_override);
        INSERT INTO history_fts(rowid,text,lower_override) VALUES(new.rowid,new.text,new.lower_override);
      END;
    `);
    if (rebuild) {
      db.exec(`INSERT INTO history_fts(history_fts) VALUES('rebuild');
               INSERT INTO history_cjk(history_cjk) VALUES('delete-all');`);
      this.indexHanTerms("rebuild");
      db.exec("DELETE FROM meta WHERE key='history_rebuild'");
    }
  }

  private indexHanTerms(mode: "repair" | "rebuild") {
    const repair = mode === "repair";
    const db = this.db;
    const remove = repair ? db.prepare("DELETE FROM history_cjk WHERE rowid=?") : undefined;
    const insert = db.prepare("INSERT INTO history_cjk(rowid,terms) VALUES(?,?)");
    const affected = repair ? " WHERE " + hasZeroByte : "";
    for (const row of rowsOf(db.prepare("SELECT rowid,CAST(text AS BLOB) AS body FROM history_documents" + affected))) {
      remove?.run(row.rowid!);
      const terms = shortTerms(decodeBytes(row.body));
      if (terms) insert.run(row.rowid!, terms);
    }
  }

  // A zero-length original_utf16 marks a lost surrogate from a legacy
  // writer. V2 also marked genuine U+FFFD records if their native id or
  // timestamp contained NUL. Restore only on an exact original-key match.
  private checkOriginals(unit: UnitOfWork, all: boolean) {
    const db = this.db;
    const scope = all ? "WHERE" : "INDEXED BY history_pending WHERE lower_override IS NULL AND";
    const suspect = db.prepare(`SELECT CAST(d.source AS BLOB) AS source,d.rowid,${originalColumns}
      FROM history_documents d ${scope}
      (original_utf16=x'' OR original_metadata='' OR
        (original_utf16 IS NULL AND instr(CAST(text AS BLOB),x'efbfbd')>0) OR
        (original_metadata IS NULL AND
          (instr(CAST(native_id AS BLOB),x'efbfbd')>0 OR instr(CAST(time AS BLOB),x'efbfbd')>0)))`);
    const changes = new Map<string, number>();
    const restore = db.prepare(`UPDATE history_documents SET
      original_utf16=nullif(original_utf16,x''),original_metadata=nullif(original_metadata,'') WHERE rowid=?`);
    const markText = db.prepare("UPDATE history_documents SET original_utf16=x'' WHERE rowid=?");
    const markMetadata = db.prepare("UPDATE history_documents SET original_metadata='' WHERE rowid=?");
    for (const row of rowsOf(suspect)) {
      const doc = original(row);
      const valid = nativeKey(doc.nativeId, doc.kind, doc.time, doc.text) === doc.key;
      const hidden = withheld(row);
      if (valid && !hidden || !valid && hidden) continue;
      if (valid) restore.run(row.rowid!);
      // Retain the legacy text marker for old readers when the body may
      // have been lossy. Never overwrite either non-empty original.
      else if (row.original_utf16 === null && doc.text.includes("\uFFFD")) markText.run(row.rowid!);
      else markMetadata.run(row.rowid!);
      const source = decodeBytes(row.source);
      changes.set(source, (changes.get(source) ?? 0) + (valid ? 1 : -1));
    }
    for (const [source, delta] of changes) {
      const job = this.get(source);
      if (!job) continue;
      const gaps = Math.max(0, job.gaps - delta);
      let state = job.state;
      if (state === "complete" && gaps) state = "partial";
      // An unfinished line is independent of a missing original. Do not
      // promote it, paused jobs, or unavailable sources on recovery.
      if (state === "partial" && delta > 0 && !gaps && job.cursor === job.length) state = "complete";
      this.save(unit, { ...job, state, gaps, count: Math.max(0, job.count + delta) });
    }
  }

  private documentsChanged() {
    if (!this.accelerated) this.db.exec("INSERT OR IGNORE INTO meta(key,value) VALUES('history_rebuild','1')");
  }

  sources(): HistorySource[] {
    return this.db
      .prepare("SELECT json FROM history_sources WHERE json_extract(json,'$.removed') IS NULL")
      .all()
      .map((r) => JSON.parse(String(r.json)));
  }
  private sourceRecord(source: string): HistorySource | { removed: true; generation: string } | undefined {
    const row = this.db.prepare("SELECT json FROM history_sources WHERE source=?").get(source);
    return row ? JSON.parse(String(row.json)) : undefined;
  }
  get(source: string): HistorySource | undefined {
    const value = this.sourceRecord(source);
    return value && !("removed" in value) ? value : undefined;
  }
  generation(source: string) {
    return this.sourceRecord(source)?.generation;
  }
  remove(unit: UnitOfWork, source: string) {
    this.tx.require(unit);
    if (this.db.prepare("DELETE FROM history_documents WHERE source=?").run(source).changes) this.documentsChanged();
    // An empty index still fences references issued before the first scan.
    this.db
      .prepare("UPDATE history_sources SET json=? WHERE source=?")
      .run(JSON.stringify({ removed: true, generation: randomUUID() }), source);
  }
  save(unit: UnitOfWork, job: HistorySource) {
    this.tx.require(unit);
    this.db
      .prepare("INSERT OR REPLACE INTO history_sources (source,json) VALUES(?,?)")
      .run(job.source, JSON.stringify(job));
  }
  append(unit: UnitOfWork, job: HistorySource, page: HistoryPage) {
    this.tx.require(unit);
    const insert = this.db.prepare(`INSERT OR IGNORE INTO history_documents
      (source,key,native_id,kind,time,text,phase,lower_override,original_utf16,original_metadata) VALUES(?,?,?,?,?,?,?,?,?,?)`);
    const addTerms = this.accelerated ? this.db.prepare("INSERT INTO history_cjk(rowid,terms) VALUES(?,?)") : undefined;
    const previousCount = job.count;
    const { observations, progress, gaps, reset, ...cursor } = page;
    if (reset || (job.version && job.version !== cursor.version)) throw Error("source_reset");
    for (const row of observations) {
      if (!hasNativeText(row)) continue;
      const { nativeEventId: id, kind, nativeTime: time, text } = row;
      const key = nativeKey(id, kind, time, text);
      const raw = loneSurrogate.test(text) ? Buffer.from(text, "utf16le") : null;
      const metadata = loneSurrogate.test(id) || loneSurrogate.test(time) ? JSON.stringify([id, time]) : null;
      const rowid = insert.run(job.source, key, id, kind, time, text, row.phase ?? null, lowerOverride(text), raw, metadata);
      if (rowid.changes) {
        if (addTerms) {
          const terms = shortTerms(text);
          if (terms) addTerms.run(rowid.lastInsertRowid, terms);
        }
        job.count++;
      }
      const timestamp = Date.parse(time);
      if (!Number.isFinite(timestamp)) continue;
      if (!job.first || timestamp < Date.parse(job.first)) job.first = time;
      if (!job.last || timestamp > Date.parse(job.last)) job.last = time;
    }
    if (previousCount !== job.count) this.documentsChanged();
    Object.assign(job, cursor);
    job.updatedAt = new Date().toISOString();
    job.gaps += gaps;
    job.state = progress === "more" ? "indexing" : job.gaps || progress !== "complete" ? "partial" : "complete";
    this.save(unit, job);
    return job;
  }

  *candidates(source: string, rawQuery = "", key?: string, keys?: string[]): Generator<Document> {
    // A query ending halfway through a surrogate pair can match a valid
    // non-BMP character in recent history. UTF-8 parameter binding would
    // replace it, so preserve the source and key filters but compare in JS.
    const needle = rawQuery.toLowerCase();
    const query = loneSurrogate.test(needle) ? "" : needle;
    // FTS5 does not emit terms shorter than three code points. Keep an exact
    // substring path for CJK short words, punctuation and symbols.
    const useFts = this.accelerated && !key && !keys && [...query].length >= 3 && !query.includes("\0");
    // unicode61 treats some Han symbols (e.g. Kangxi radicals) as separators.
    // They cannot narrow the candidate set. Keep the exact scan for those.
    const terms = this.accelerated && !key && !keys && !useFts
      ? query.match(/\p{Unified_Ideograph}{1,2}/u)?.[0] : undefined;
    let from = "history_documents d",
      order = "d.rowid DESC";
    const clauses = ["d.source=?"];
    const args: string[] = [];
    // Pin the driving table. SQLite may otherwise scan every document in
    // source order, evaluating a full-text lookup once per document.
    if (useFts) {
      from = "history_fts f CROSS JOIN history_documents d ON d.rowid=f.rowid";
      order = "f.rowid DESC";
      clauses.push("history_fts MATCH ?");
    } else if (terms) {
      from = "history_cjk f CROSS JOIN history_documents d ON d.rowid=f.rowid";
      order = "f.rowid DESC";
      clauses.push("history_cjk MATCH ?");
    } else if (keys && !key) {
      from = "json_each(?) selected CROSS JOIN history_documents d ON d.key=selected.value";
      args.push(JSON.stringify(keys));
    }
    args.push(source);
    if (key) {
      if (keys && !keys.includes(key)) return;
      clauses.push("d.key=?");
      args.push(key);
    }
    if (terms) args.push(terms);
    if (useFts) args.push('"' + query.replaceAll('"', '""') + '"');
    else if (query) {
      clauses.push("instr(coalesce(nullif(d.lower_override,''),lower(d.text)),?)>0");
      args.push(query);
    }
    const statement = this.db.prepare(`SELECT ${originalColumns} FROM ${from} WHERE ${clauses.join(" AND ")} ORDER BY ${order}`);
    for (const row of rowsOf(statement, ...args)) {
      if (withheld(row)) continue;
      const doc = original(row);
      if (!query && needle && !doc.text.toLowerCase().includes(needle)) continue;
      yield doc;
    }
  }
}
