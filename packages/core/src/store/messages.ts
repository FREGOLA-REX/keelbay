import type { MessageLog } from "../bus/message-log.js";
import type { DatabaseSync, StatementSync, SQLInputValue } from "node:sqlite";
import type { Message } from "../types.js";
import type { UnitOfWork } from "../unit-of-work.js";
import type { TransactionManager } from "./transaction.js";
import { rowsOf } from "./rows.js";

// One text part is the common case. Multipart rows stay candidates so a
// match spanning two parts or a legacy representation can never be lost.
// SQLite maintains this expression in the same transaction as the message.
const searchable = `CASE WHEN json_array_length(json,'$.parts')=1 AND instr(json,'\\u0000')=0 THEN json_extract(json,'$.parts[0].text') END`;
const decode = (row: Record<string, unknown>) => JSON.parse(row.json as string) as Message;

/** The writer's connection sees staged messages inside T1. A rollback
 * discards them in SQLite without a second cache of mutable message bodies. */
export class SqliteMessages implements MessageLog {
  private readonly getById: StatementSync;
  private readonly getByKey: StatementSync;
  private readonly getTrace: StatementSync;
  private readonly getTraceAll: StatementSync;
  private readonly getPage: StatementSync;
  private readonly getActivity: StatementSync;
  private readonly agentTimes: StatementSync;
  private readonly write: StatementSync;
  constructor(
    private readonly db: DatabaseSync,
    private readonly tx: TransactionManager,
  ) {
    db.exec(`
      CREATE INDEX IF NOT EXISTS messages_by_body ON messages(conversation_id,seq,${searchable});
      CREATE INDEX IF NOT EXISTS messages_by_request ON messages(json_extract(json,'$.idempotencyKey'));
      CREATE INDEX IF NOT EXISTS messages_by_trace ON messages(json_extract(json,'$.traceId'));
      CREATE INDEX IF NOT EXISTS messages_by_agent_time ON messages(conversation_id,json_extract(json,'$.createdAt'))
        WHERE json_extract(json,'$.source')<>'user';
      CREATE INDEX IF NOT EXISTS messages_with_files ON messages(conversation_id,seq)
        WHERE instr(json,'"artifact_ref"')>0;
    `);
    this.getById = db.prepare("SELECT json FROM messages WHERE id=?");
    this.getByKey = db.prepare("SELECT json FROM messages WHERE json_extract(json,'$.idempotencyKey')=?");
    this.getTrace = db.prepare(
      "SELECT json FROM messages WHERE json_extract(json,'$.traceId')=? AND (json_extract(json,'$.source')<>'user' OR json_extract(json,'$.senderId')<>'user') ORDER BY seq",
    );
    this.getTraceAll = db.prepare(
      "SELECT json FROM messages INDEXED BY messages_by_trace WHERE json_extract(json,'$.traceId')=? ORDER BY seq",
    );
    // ORDER BY seq can otherwise make SQLite scan every message in the room
    // on each owner refresh. Sort just this trace, using the existing index.
    this.getActivity = db.prepare(`SELECT id, json_extract(json,'$.source') AS source,
      json_extract(json,'$.manualWake') AS manualWake FROM messages INDEXED BY messages_by_trace
      WHERE json_extract(json,'$.traceId')=? AND conversation_id=? ORDER BY seq`);
    this.agentTimes = db.prepare(`SELECT json_extract(json,'$.createdAt') AS time FROM messages
      WHERE conversation_id=? AND json_extract(json,'$.source')<>'user'
      AND json_extract(json,'$.createdAt')>? ORDER BY time DESC`);
    this.getPage = db.prepare("SELECT json FROM messages WHERE conversation_id=? AND seq<? ORDER BY seq DESC LIMIT ?");
    this.write = db.prepare("INSERT OR REPLACE INTO messages(id,conversation_id,seq,json) VALUES(?,?,?,?)");
  }

  put(tx: UnitOfWork | undefined, message: Message) {
    if (!tx) throw Error("message_outside_transaction");
    this.tx.require(tx);
    this.write.run(message.id, message.conversationId, message.seq, JSON.stringify(message));
  }

  stats() {
    return this.db
      .prepare(
        `SELECT conversation_id AS room, MAX(seq) AS seq, SUM(json_extract(json,'$.revision')) AS version
      FROM messages GROUP BY conversation_id`,
      )
      .all() as Array<{ room: string; seq: number; version: number }>;
  }

  count() {
    return Number(this.db.prepare("SELECT count(*) n FROM messages").get()!.n);
  }

  get(id: string) {
    const row = this.getById.get(id);
    return row && decode(row);
  }

  lookup(key: string) {
    const row = this.getByKey.get(key);
    return row && decode(row);
  }

  trace(id: string) {
    return this.getTrace.all(id).map(decode);
  }

  traceAll(id: string) {
    return this.getTraceAll.all(id).map(decode);
  }

  *activity(room: string, traceId: string) {
    for (const row of rowsOf(this.getActivity, traceId, room))
      yield { id: row.id as string, source: row.source as Message["source"], manualWake: row.manualWake ? (true as const) : undefined };
  }

  times(room: string, since: number) {
    return this.agentTimes.all(room, new Date(since).toISOString()).map((row) => Date.parse(row.time as string));
  }

  page(room: string, limit: number, before: number) {
    const rows = this.getPage.all(room, Number.isFinite(before) ? before : Number.MAX_SAFE_INTEGER, limit + 1);
    return { messages: rows.slice(0, limit).reverse().map(decode), hasMore: rows.length > limit };
  }

  // A suspended search must keep its own cursor. Do not reuse the prepared
  // statement between two readers or materialize the whole result first.
  private *scan(sql: string, ...args: SQLInputValue[]) {
    for (const row of rowsOf(this.db.prepare(sql), ...args)) yield decode(row);
  }

  latest(room: string, query = "") {
    if (!query || /[\uD800-\uDFFF]/u.test(query))
      return this.scan("SELECT json FROM messages WHERE conversation_id=? ORDER BY seq DESC", room);
    // SQLite's default lower() is ASCII-only. Include all non-ASCII
    // originals when case conversion could affect the result. Context
    // always applies its exact full-text and authorization checks.
    // The combining dot produced by lowercasing İ is not a cased letter.
    // Only skip this fallback for literals unaffected by Unicode folding.
    const unicode = !/^[\p{Script=Han}0-9\s]+$/u.test(query)
      ? `OR length(CAST(${searchable} AS BLOB)) <> length(${searchable})`
      : "";
    return this.scan(
      `SELECT json FROM messages INDEXED BY messages_by_body
      WHERE conversation_id=? AND (${searchable} IS NULL OR instr(lower(${searchable}),?)>0 ${unicode})
      ORDER BY seq DESC`,
      room,
      query.toLowerCase(),
    );
  }

  withFiles(room?: string) {
    if (room !== undefined)
      return this.scan(`SELECT json FROM messages INDEXED BY messages_with_files
        WHERE conversation_id=? AND instr(json,'"artifact_ref"')>0 ORDER BY seq DESC`, room);
    return this.scan(`SELECT json FROM messages WHERE instr(json,'"artifact_ref"')>0`);
  }

  all() {
    return this.scan("SELECT json FROM messages ORDER BY json_extract(json,'$.createdAt'),seq,conversation_id");
  }
}
