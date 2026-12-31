import { SqliteNativeRecords } from "./native-records.js";
import { firstDeliveryEvents, indexDeliveryOrder } from "./delivery-order.js";
import { SqliteDeliveries } from "./deliveries.js";
import { SqliteMessages } from "./messages.js";
import { DEFAULT_BUDGETS } from "../budgets.js";
import { rowsOf } from "./rows.js";
import {Provenance} from "./provenance.js";
import {ReadLedger} from "./reads.js";
import { HistoryStore } from "./history.js";
import { Acceptances } from "./acceptances.js";
import { Submissions } from "./submissions.js";
import { lstatSync } from "node:fs";
import { resolve } from "node:path";
import { types } from "node:util";
import { isMemorySqlitePath, WriterLease } from "./writer.js";
import { TransactionManager } from "./transaction.js";
import type { UnitOfWork } from "../unit-of-work.js";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { MemoryBus, type RoomState, type SessionRuntime } from "../bus/memory-bus.js";
import type { ContextSnapshot } from "../context.js";
import type {
  Artifact,
  BusEvent,
  Conversation,
  Delivery,
  DeliveryReceipt,
  Membership,
  Message,
  NativeSyncCheckpoint,
  Participant,
  PolicyDocument,
  RoomPolicy,
  Session,
} from "../types.js";

/** Events kept in memory after load; the database keeps the full EventLog. */
const EVENTS_LOADED = 5000;

/** Monotonic schema version stamped into both `PRAGMA user_version` and `meta.schema_version`. */
export const CURRENT_SCHEMA_VERSION = 1;

const CANONICAL_NON_NEGATIVE_INT = /^(0|[1-9]\d*)$/;

/**
 * Thrown fail-closed before any write or DDL when opening a database whose schema version
 * exceeds `CURRENT_SCHEMA_VERSION` or carries a negative/malformed version marker.
 */
export class SchemaVersionMismatchError extends Error {
  override readonly name = "SchemaVersionMismatchError";
  constructor(
    readonly dbPath: string,
    readonly detectedVersion: string,
    readonly supportedVersion: number = CURRENT_SCHEMA_VERSION,
  ) {
    super(
      `Unsupported Keelbay database schema (${detectedVersion}) at ${dbPath}; this version of Keelbay supports schema version <= ${supportedVersion}. Upgrade Keelbay before opening this database.`,
    );
  }
}

export function assertSupportedSchemaVersion(
  db: DatabaseSync,
  dbPath: string,
): { userVersion: number; metaSchemaVersion: number | null } {
  const uvRow = db.prepare("PRAGMA user_version").get() as { user_version?: unknown } | undefined;
  const rawUv = uvRow?.user_version;
  const userVersion = typeof rawUv === "number" ? rawUv : Number(rawUv ?? 0);
  const userVersionValid =
    Number.isSafeInteger(userVersion) && userVersion >= 0 && userVersion <= CURRENT_SCHEMA_VERSION;

  const hasMeta = Boolean(
    db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'meta'").get(),
  );
  let metaSchemaVersion: number | null = null;
  let metaValid = true;
  let metaRawDisplay = "";
  if (hasMeta) {
    let metaRow: { value?: unknown } | undefined;
    try {
      metaRow = db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get() as
        | { value?: unknown }
        | undefined;
    } catch {
      metaValid = false;
      metaRawDisplay = "<unreadable_schema>";
    }
    if (metaValid && metaRow !== undefined) {
      if (typeof metaRow.value === "string" && CANONICAL_NON_NEGATIVE_INT.test(metaRow.value)) {
        const parsed = Number(metaRow.value);
        if (Number.isSafeInteger(parsed) && parsed >= 0 && parsed <= CURRENT_SCHEMA_VERSION) {
          metaSchemaVersion = parsed;
        } else {
          metaValid = false;
          metaRawDisplay = JSON.stringify(metaRow.value);
        }
      } else {
        metaValid = false;
        metaRawDisplay = JSON.stringify(metaRow.value);
      }
    }
  }

  if (!userVersionValid || !metaValid) {
    const parts: string[] = [];
    if (!userVersionValid) {
      parts.push(
        `user_version=${String(rawUv)}${!Number.isSafeInteger(userVersion) || userVersion < 0 ? " (invalid)" : ""}`,
      );
    }
    if (!metaValid) {
      parts.push(`meta.schema_version=${metaRawDisplay}`);
    }
    throw new SchemaVersionMismatchError(dbPath, parts.join(", "), CURRENT_SCHEMA_VERSION);
  }

  return { userVersion, metaSchemaVersion };
}

/**
 * Stage 1 zero-write preflight before acquiring `WriterLease` or opening read-write SQLite:
 * guarantees a future-version or malformed-version DB is rejected fail-closed without
 * modifying a single byte or creating `-wal`/`-shm`/`.writer` sidecar files (including on
 * `0444` files and `0555` directories).
 */
export function preflightSchemaVersion(dbPath: string): void {
  if (isMemorySqlitePath(dbPath) || dbPath.trim().startsWith("file:")) return;
  const info = lstatSync(dbPath, { throwIfNoEntry: false });
  if (!info || !info.isFile() || info.nlink !== 1 || info.size === 0) return;
  const walInfo = lstatSync(dbPath + "-wal", { throwIfNoEntry: false });
  const hasActiveWal = Boolean(walInfo && walInfo.isFile() && walInfo.size > 0);
  let probe: DatabaseSync | undefined;
  try {
    if (!hasActiveWal) {
      const absPath = resolve(dbPath);
      const uri = `file:${encodeURI(absPath).replace(/#/g, "%23").replace(/\?/g, "%3F")}?mode=ro&immutable=1`;
      probe = new DatabaseSync(uri, { readOnly: true });
    } else {
      probe = new DatabaseSync(dbPath, { readOnly: true });
    }
    probe.exec("PRAGMA busy_timeout = 5000;");
    assertSupportedSchemaVersion(probe, dbPath);
  } catch (error) {
    if (error instanceof SchemaVersionMismatchError) throw error;
    // Non-version errors (e.g. corrupt non-DB file, permission edge) defer to Stage 2 under WriterLease.
  } finally {
    probe?.close();
  }
}

type KeyedTable =
  | "sessions"
  | "participants"
  | "conversations"
  | "memberships"
  | "policies"
  | "room_state"
  | "runtime"
  | "policy_documents"
  | "native_checkpoints";

/**
 * Durable store for MemoryBus using Node's built-in sqlite (WAL).
 *
 * `save` writes only what changed since the previous save, in one transaction: messages and
 * deliveries the bus marked dirty, events and receipts appended since last time, and rows of the
 * small keyed tables whose content changed. The daemon calls it before answering a mutating
 * request, so `accepted` is only returned once the change is on disk.
 */
export class SqliteSnapshotStore {
  private db: DatabaseSync;
  private readonly statements = new Map<string, StatementSync>();
  private statement(sql: string) {
    let prepared = this.statements.get(sql);
    if (!prepared) this.statements.set(sql, prepared = this.db.prepare(sql));
    return prepared;
  }
  private savedHashes = new Map<string, string>();
  private savedReceipts = 0;
  private primed = false;
  /** Single-writer live Map cache per module_records scope, kept strictly in sync with SQLite & tx rollbacks. */
  private readonly recordMaps = new Map<string, Map<string, unknown>>();
  /** Explicit record-layer mutation/rollback subscriptions per `module_records` scope (no Map monkey-patching). */
  private readonly recordListeners = new Map<string, Set<(id: string, next: unknown, prev: unknown) => void>>();

  private readonly lease: WriterLease;
  readonly tx: TransactionManager;
  private historyIndex?: HistoryStore;
  get history() {
    if (!this.historyIndex) {
      this.assertWriter();
      this.historyIndex = this.tx.initializeStore(
        unit => new HistoryStore(this.db, this.tx, unit),
        () => { this.historyIndex = undefined; },
      );
    }
    return this.historyIndex;
  }
  readonly messageArchive: SqliteMessages;
  readonly deliveryArchive: SqliteDeliveries;
  readonly nativeArchive: SqliteNativeRecords;
  readonly provenance:Provenance;
  readonly reads:ReadLedger;
  readonly submissions: Submissions;
  readonly acceptances: Acceptances;
  private closed = false;
  get isClosed() { return this.closed; }

  constructor(readonly path: string) {
    // Stage 1 fail-closed check before creating WriterLease or opening rw SQLite (zero-byte pollution).
    preflightSchemaVersion(path);
    this.lease = new WriterLease(path);
    let db: DatabaseSync | undefined;
    try {
      this.db = db = new DatabaseSync(path);
      this.tx = new TransactionManager(this.db, this.lease);
      this.initialize();
      this.messageArchive = new SqliteMessages(db,this.tx);
      this.deliveryArchive = new SqliteDeliveries(db);
      this.nativeArchive = new SqliteNativeRecords(db, this.tx);
      this.reads = new ReadLedger(this.db, this.tx);
      this.provenance = new Provenance(this.db, this.tx);
      this.submissions = new Submissions(this.db, this.tx);
      this.acceptances = new Acceptances(this.db, this.tx);
    } catch (error) {
      db?.close();
      this.lease.close();
      throw error;
    }
  }

  get writerEpoch() { return this.lease.epoch; }
  isCurrentWriter(epoch?: string) { return !this.closed && epoch === this.writerEpoch; }
  assertWriter(epoch?: string) { this.lease.check(epoch); }

  private initialize() {
    // Stage 2 authoritative fail-closed check under WriterLease BEFORE any write PRAGMA (`journal_mode=WAL`) or DDL.
    this.db.exec("PRAGMA busy_timeout = 5000;");
    const { userVersion, metaSchemaVersion } = assertSupportedSchemaVersion(this.db, this.path);

    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS module_records (
        scope TEXT NOT NULL, id TEXT NOT NULL, json TEXT NOT NULL, PRIMARY KEY (scope, id)
      );
      CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS participants (id TEXT PRIMARY KEY, json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS conversations (id TEXT PRIMARY KEY, json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS memberships (id TEXT PRIMARY KEY, json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS policies (id TEXT PRIMARY KEY, json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS room_state (id TEXT PRIMARY KEY, json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS runtime (id TEXT PRIMARY KEY, json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS policy_documents (id TEXT PRIMARY KEY, json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS artifacts (id TEXT PRIMARY KEY, json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS messages (id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, seq INTEGER NOT NULL, json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS deliveries (id TEXT PRIMARY KEY, recipient_session_id TEXT NOT NULL, state TEXT NOT NULL, json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS context_snapshots (delivery_id TEXT PRIMARY KEY, json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS receipts (id TEXT PRIMARY KEY, delivery_id TEXT NOT NULL, json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS events (seq INTEGER PRIMARY KEY, trace_id TEXT, json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS native_events (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS native_checkpoints (id TEXT PRIMARY KEY, json TEXT NOT NULL);
    `);
    this.migrateLegacySnapshot();
    this.tx.run(() => indexDeliveryOrder(this.db));
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS messages_by_conversation ON messages(conversation_id, seq);
      CREATE INDEX IF NOT EXISTS deliveries_by_recipient ON deliveries(recipient_session_id, state);
      CREATE INDEX IF NOT EXISTS events_by_trace ON events(trace_id);
      CREATE INDEX IF NOT EXISTS native_events_by_session ON native_events(session_id);
    `);
    if (userVersion !== CURRENT_SCHEMA_VERSION || metaSchemaVersion !== CURRENT_SCHEMA_VERSION) {
      this.tx.run(() => {
        this.statement(
          `INSERT INTO meta(key,value) VALUES('schema_version',?)
           ON CONFLICT(key) DO UPDATE SET value=excluded.value WHERE meta.value IS NOT excluded.value`,
        ).run(String(CURRENT_SCHEMA_VERSION));
        if (userVersion !== CURRENT_SCHEMA_VERSION) {
          this.db.exec(`PRAGMA user_version = ${CURRENT_SCHEMA_VERSION};`);
        }
      });
    }
  }

  command<T>(bus: MemoryBus, action: (tx: UnitOfWork) => T, scope?: "delivery"): T {
    if (types.isAsyncFunction(action)) throw new Error("async_transaction");
    return this.tx.run(tx => {
      try {
        const result = bus.change(tx, action);
        // W15-OBS-P3-04: Also reject non-async functions returning a Promise/thenable so SQLite
        // never commits before async work completes.
        if (
          result !== null &&
          (typeof result === "object" || typeof result === "function") &&
          typeof (result as { then?: unknown }).then === "function"
        ) {
          throw new Error("async_transaction");
        }
        this.save(bus, tx, scope);
        return result;
      } catch (error) {
        if (error && typeof error === "object" && (error as { commitBeforeThrow?: unknown }).commitBeforeThrow === true) {
          this.save(bus, tx, scope);
        }
        throw error;
      }
    });
  }

  readContext(id: string): ContextSnapshot | undefined {
    const row = this.statement("SELECT json FROM context_snapshots WHERE delivery_id=?").get(id);
    return row && (JSON.parse(row.json as string) as ContextSnapshot);
  }

  readContextCount(): number {
    return this.deliveryArchive.contextCount();
  }

  save(bus: MemoryBus, tx?: UnitOfWork, scope?: "delivery"): void {
    if (!tx) return this.tx.run(unit => this.save(bus, unit));
    this.tx.require(tx);
    const committedHashes = this.savedHashes;
    // A store that never loaded starts from whatever is on disk: write everything once.
    const fullPass = !this.primed;
    const dirty = bus.takeDirty();
    const pendingReceipts = bus.takeUnsavedReceipts(fullPass);
    const attached = bus.usesMessages(this.messageArchive);
    const messageIds = fullPass && !attached ? bus.messages.map((m) => m.id) : dirty.messages;
    const deliveryIds = fullPass ? bus.deliveries.map((d) => d.id) : dirty.deliveries;

    const count = this.savedReceipts, primed = this.primed;
    tx.rollback(() => {
      this.savedHashes = committedHashes;
      this.savedReceipts = count;
      this.primed = primed;
      bus.markDirty(dirty);
      if (!fullPass) bus.restoreUnsavedReceipts(pendingReceipts);
    });
    // T2 and T3 usually change only the delivery, snapshot, receipts and audit log.
    // Do not serialize the entire workspace per recipient. A pending non-transport change
    // (including a running-state transition or empty dirty.events) still saves the complete keyed projection.
    // W15-OBS-P3-05: Require non-empty `dirty.events` so `every()` cannot be vacuously true on non-event mutations.
    const transportOnly = scope === "delivery" && !fullPass && !dirty.messages.length &&
      !dirty.nativeEvents.length && dirty.events.length > 0 &&
      dirty.events.every(event => event.eventType.startsWith("Delivery"));
    if (!transportOnly) {
      this.savedHashes = new Map(committedHashes);
      this.statement(`INSERT INTO meta(key,value) VALUES('workspaceId',?)
        ON CONFLICT(key) DO UPDATE SET value=excluded.value WHERE meta.value IS NOT excluded.value`).run(bus.workspaceId);
      this.syncKeyed("sessions", bus.sessions);
      this.syncKeyed("participants", bus.participants);
      this.syncKeyed("conversations", bus.conversations);
      this.syncKeyed("memberships", new Map(bus.memberships.map((m) => [`${m.conversationId}|${m.participantId}`, m])));
      this.syncKeyed("policies", bus.policies);
      this.syncKeyed("room_state", bus.roomState);
      this.syncKeyed("runtime", bus.runtime);
      this.syncKeyed("policy_documents", bus.policyDocuments);
      this.syncKeyed("native_checkpoints", bus.nativeCheckpoints);
    }

    for (const file of bus.takeArtifacts(tx, fullPass)) {
      this.statement("INSERT OR REPLACE INTO artifacts(id, json) VALUES(?, ?)").run(file.id, JSON.stringify(file));
    }
    for (const event of dirty.events) {
      if (event.eventType === "SessionBindingChanged" || (event.eventType==="SessionUpdated" && event.payload.archived)) {
        this.acceptances.bindingChanged(tx,event.entityId,"session:"+event.entityId);
      }
      if (event.eventType==="MembershipChanged" && event.payload.action==="left") {
        const id=bus.participants.get(event.entityId)?.sessionId;
        if (id) this.acceptances.bindingChanged(tx,id,"membership:"+event.entityId,event.conversationId);
      }
    }
    for (const id of messageIds) {
      // A writer-backed bus has already staged the row in this same T1.
      // An independent in-memory bus is persisted here at snapshot time.
      const message = bus.getMessage(id);
      if (message && message.revision > 1) this.acceptances.revised(tx, message.id, message.revision);
      if (message && !attached) this.messageArchive.put(tx,message);
    }

    const events = fullPass ? [...bus.events, ...dirty.events] : dirty.events;
    const positions = firstDeliveryEvents(events);
    const upsertDelivery = this.statement(`
      INSERT INTO deliveries(id,recipient_session_id,state,json,accepted_seq) VALUES(?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET recipient_session_id=excluded.recipient_session_id,
        state=excluded.state,json=excluded.json`);
    const upsertSnapshot = this.statement("INSERT OR REPLACE INTO context_snapshots(delivery_id, json) VALUES(?, ?)");
    for (const id of deliveryIds) {
      const delivery = bus.getDelivery(id);
      if (!delivery) continue;
      upsertDelivery.run(id, delivery.recipientSessionId, delivery.state, JSON.stringify(delivery), positions.get(id) ?? 0);
      const snapshot = fullPass ? bus.contextSnapshots.get(id) : bus.contextSnapshots.pending(id);
      if (snapshot) upsertSnapshot.run(id, JSON.stringify(snapshot));
    }

    const insertReceipt = this.statement("INSERT OR REPLACE INTO receipts(id, delivery_id, json) VALUES(?, ?, ?)");
    for (const receipt of pendingReceipts) {
      insertReceipt.run(`${receipt.deliveryId}|${receipt.proofLevel}|${receipt.observedAt}`, receipt.deliveryId, JSON.stringify(receipt));
    }

    const insertEvent = this.statement("INSERT OR IGNORE INTO events(seq, trace_id, json) VALUES(?, ?, ?)");
    for (const event of events) {
      insertEvent.run(event.seq, event.traceId ?? null, JSON.stringify(event));
    }

    this.nativeArchive.append(tx, fullPass ? bus.nativeEvents : dirty.nativeEvents);
    this.savedReceipts = bus.receipts.length;
    this.primed = true;
  }

  load(bus = new MemoryBus(), locate?: (file: Readonly<Artifact>) => string): MemoryBus {
    const workspace = this.db.prepare("SELECT value FROM meta WHERE key = ?").get("workspaceId") as
      | { value?: string }
      | undefined;
    if (workspace?.value) (bus as { workspaceId: string }).workspaceId = workspace.value;

    const rows = (table: KeyedTable) => {
      const result = this.db.prepare(`SELECT id, json FROM ${table}`).all() as Array<{ id: string; json: string }>;
      for (const row of result) this.savedHashes.set(`${table}:${row.id}`, row.json);
      return result.map((row) => [row.id, JSON.parse(row.json)] as const);
    };

    for (const [id, value] of rows("sessions")) bus.sessions.set(id, value as Session);
    for (const [id, value] of rows("participants")) bus.participants.set(id, value as Participant);
    for (const [id, value] of rows("conversations")) bus.conversations.set(id, value as Conversation);
    bus.memberships = rows("memberships").map(([, value]) => value as Membership);
    for (const [id, value] of rows("policies")) bus.policies.set(id, { ...DEFAULT_BUDGETS, ...value } as RoomPolicy);
    for (const [id, value] of rows("room_state")) {
      const state = value as Partial<RoomState>;
      bus.roomState.set(id, {
        paused: Boolean(state.paused),
        rounds: state.rounds ?? 0,
        activeTraceId: state.activeTraceId,
        traceRounds: state.traceRounds ?? {},
        policyRevision: state.policyRevision ?? "1",
      });
    }
    for (const [id, value] of rows("runtime")) bus.runtime.set(id, value as SessionRuntime);
    for (const [id, value] of rows("policy_documents")) bus.policyDocuments.set(id, value as PolicyDocument);
    for (const row of rowsOf(this.db.prepare("SELECT id, json FROM artifacts"))) {
      const file = JSON.parse(row.json as string) as Artifact;
      if (row.id !== file.id) throw Error("artifact_id_mismatch");
      bus.restoreArtifact(file, locate);
    }
    for (const [id, value] of rows("native_checkpoints")) bus.nativeCheckpoints.set(id, value as NativeSyncCheckpoint);
    // Stream large tables. Materializing all JSON strings before parsing
    // them keeps a second full copy of the history alive during hydration.
    const readRows = <T>(sql: string, ...args: number[]): T[] => {
      const items: T[] = [];
      for (const row of rowsOf(this.db.prepare(sql), ...args)) items.push(JSON.parse(row.json as string) as T);
      return items;
    };
    bus.restoreNativeEvents(this.nativeArchive.recent());
    bus.restoreMessages(this.messageArchive);
    bus.restoreDeliveries(this.deliveryArchive);
    const contexts = bus.contextSnapshots;
    if (!contexts.backed) {
      for (const row of rowsOf(this.db.prepare("SELECT delivery_id, json FROM context_snapshots")))
        contexts.restore(row.delivery_id as string, JSON.parse(row.json as string));
    } else if (this.deliveryArchive.contextCount() <= 2048) {
      const ids: string[] = [];
      for (const row of rowsOf(this.db.prepare("SELECT delivery_id FROM context_snapshots")))
        ids.push(row.delivery_id as string);
      contexts.setKnownIds(ids);
    }
    bus.events = readRows<BusEvent>(
      "SELECT json FROM (SELECT seq, json FROM events ORDER BY seq DESC LIMIT ?) ORDER BY seq",
      EVENTS_LOADED,
    );
    const maxSeq = this.db.prepare("SELECT MAX(seq) AS seq FROM events").get() as { seq: number | null };

    bus.takeDirty();
    bus.takeUnsavedReceipts(false);
    bus.restoreIndexes(maxSeq.seq ?? 0);
    this.savedReceipts = bus.receipts.length;
    this.primed = true;
    this.tx.run(tx => {
      this.submissions.interrupted(tx);
      if (bus.deliveries.some(d => d.state === "uncertain")) this.save(bus, tx);
    });
    return bus;
  }

  /** One aggregate per row. Its outstanding command intents and receipts commit together. */
  records<T>(scope: string): Map<string, T> {
    let cached = this.recordMaps.get(scope);
    if (!cached) {
      const rows = this.statement("SELECT id,json FROM module_records WHERE scope=?").all(scope);
      cached = new Map(rows.map(row => [String(row.id), JSON.parse(String(row.json)) as T]));
      this.recordMaps.set(scope, cached);
      const tx = this.tx.active;
      if (tx) {
        tx.rollback(() => {
          this.recordMaps.delete(scope);
        });
      }
    }
    return cached as Map<string, T>;
  }

  /** Subscribe to transactional `putRecord`/`removeRecord` writes and rollbacks for one `module_records` scope. */
  onRecordChange<T>(
    scope: string,
    listener: (id: string, next: T | undefined, prev: T | undefined) => void,
  ): () => void {
    // Hydrate `recordMaps` eagerly so rollback handlers always observe exact prior values even if
    // callers register `onRecordChange` before invoking `records(scope)` (MCA-B2V2-P2-1).
    this.records<T>(scope);
    let listeners = this.recordListeners.get(scope);
    if (!listeners) {
      listeners = new Set();
      this.recordListeners.set(scope, listeners);
    }
    const wrapped = listener as (id: string, next: unknown, prev: unknown) => void;
    listeners.add(wrapped);
    return () => {
      const current = this.recordListeners.get(scope);
      if (!current) return;
      current.delete(wrapped);
      if (current.size === 0) this.recordListeners.delete(scope);
    };
  }

  private notifyRecordListeners(scope: string, id: string, next: unknown, prev: unknown) {
    const listeners = this.recordListeners.get(scope);
    if (!listeners || listeners.size === 0) return;
    for (const listener of [...listeners]) {
      listener(id, next, prev);
    }
  }

  removeRecord(tx: UnitOfWork, scope: string, id: string) {
    this.tx.require(tx);
    this.statement("DELETE FROM module_records WHERE scope=? AND id=?").run(scope, id);
    const cached = this.recordMaps.get(scope);
    if (cached) {
      const existed = cached.has(id);
      const previous = cached.get(id);
      tx.rollback(() => {
        if (existed) cached.set(id, previous);
        else cached.delete(id);
        this.notifyRecordListeners(scope, id, existed ? previous : undefined, undefined);
      });
      cached.delete(id);
      this.notifyRecordListeners(scope, id, undefined, existed ? previous : undefined);
    }
  }

  putRecord(tx: UnitOfWork, scope: string, id: string, value: unknown) {
    this.tx.require(tx);
    this.statement("INSERT OR REPLACE INTO module_records(scope,id,json) VALUES(?,?,?)")
      .run(scope, id, JSON.stringify(value));
    const cached = this.recordMaps.get(scope);
    if (cached) {
      const existed = cached.has(id);
      const previous = cached.get(id);
      tx.rollback(() => {
        if (existed) cached.set(id, previous);
        else cached.delete(id);
        this.notifyRecordListeners(scope, id, existed ? previous : undefined, value);
      });
      cached.set(id, value);
      this.notifyRecordListeners(scope, id, value, existed ? previous : undefined);
    }
  }

  /** Full EventLog for one trace, including events no longer held in memory. */
  traceEvents(traceId: string): BusEvent[] {
    return (this.db.prepare("SELECT json FROM events WHERE trace_id = ? ORDER BY seq").all(traceId) as Array<{ json: string }>).map(
      (row) => JSON.parse(row.json) as BusEvent,
    );
  }

  /**
   * Read-only persisted EventLog backfill for SSE `Last-Event-ID` catchup when `sinceSeq`
   * predates `MemoryBus`'s in-memory ring. Bounded by `limit` so a lagging subscriber cannot
   * exhaust memory; sets `truncated = true` when more rows exist beyond `limit`.
   */
  eventsSince(
    sinceSeq: number,
    limit: number,
  ): {
    events: BusEvent[];
    truncated: boolean;
    earliestStoredSeq: number | null;
    latestStoredSeq: number | null;
  } {
    const safeSince = Number.isSafeInteger(sinceSeq) && sinceSeq >= 0 ? sinceSeq : 0;
    const safeLimit = Number.isSafeInteger(limit) && limit > 0 ? limit : 0;
    const bounds = this.statement("SELECT MIN(seq) AS minSeq, MAX(seq) AS maxSeq FROM events").get() as
      | { minSeq: number | null; maxSeq: number | null }
      | undefined;
    const earliestStoredSeq = typeof bounds?.minSeq === "number" ? bounds.minSeq : null;
    const latestStoredSeq = typeof bounds?.maxSeq === "number" ? bounds.maxSeq : null;
    if (latestStoredSeq === null || safeSince >= latestStoredSeq) {
      return { events: [], truncated: false, earliestStoredSeq, latestStoredSeq };
    }
    if (safeLimit === 0) {
      return { events: [], truncated: true, earliestStoredSeq, latestStoredSeq };
    }
    const rows = this.statement("SELECT json FROM events WHERE seq > ? ORDER BY seq ASC LIMIT ?").all(
      safeSince,
      safeLimit + 1,
    ) as Array<{ json: string }>;
    const truncated = rows.length > safeLimit;
    const slice = truncated ? rows.slice(0, safeLimit) : rows;
    return {
      events: slice.map((row) => JSON.parse(row.json) as BusEvent),
      truncated,
      earliestStoredSeq,
      latestStoredSeq,
    };
  }

  private readonly disposers: (() => void)[] = [];
  beforeClose(action: () => void) {
    this.assertWriter();
    this.disposers.push(action);
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.statements.clear();
    this.recordMaps.clear();
    this.recordListeners.clear();
    try {
      for (const dispose of this.disposers.splice(0)) dispose();
    } finally {
      try { this.db.close(); } finally { this.lease.close(); }
    }
  }

  private syncKeyed(table: KeyedTable, values: Map<string, unknown>) {
    const upsert = this.statement(`INSERT OR REPLACE INTO ${table}(id, json) VALUES(?, ?)`);
    const prefix = `${table}:`;
    for (const [id, value] of values) {
      const json = JSON.stringify(value);
      const key = prefix + id;
      if (this.savedHashes.get(key) === json) continue;
      upsert.run(id, json);
      this.savedHashes.set(key, json);
    }
    const remove = this.statement(`DELETE FROM ${table} WHERE id = ?`);
    for (const key of [...this.savedHashes.keys()]) {
      if (!key.startsWith(prefix)) continue;
      const id = key.slice(prefix.length);
      if (values.has(id)) continue;
      remove.run(id);
      this.savedHashes.delete(key);
    }
  }

  /** Databases written by the v1.0 full-rewrite snapshot used other key columns; move them over once. */
  private migrateLegacySnapshot() {
    const columns = (table: string) =>
      (this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name);
    const legacy: Array<[string, string]> = [
      ["policies", "conversationId"],
      ["room_state", "conversationId"],
      ["runtime", "sessionId"],
      ["policy_documents", "key"],
      ["context_snapshots", "deliveryId"],
    ];
    const needs = (table: string, column: string) => columns(table).includes(column);
    const legacyMessages = !columns("messages").includes("conversation_id");
    const legacyDeliveries = !columns("deliveries").includes("recipient_session_id");
    const legacyReceipts = !columns("receipts").includes("delivery_id");
    const legacyMemberships = columns("memberships").includes("id") && this.isIntegerKey("memberships");
    const legacyEvents = !columns("events").includes("trace_id");
    if (!legacy.some(([t, c]) => needs(t, c)) && !legacyMessages && !legacyDeliveries && !legacyReceipts && !legacyMemberships && !legacyEvents) return;

    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const [table, column] of legacy) {
        if (!needs(table, column)) continue;
        const rows = this.db.prepare(`SELECT ${column} AS id, json FROM ${table}`).all() as Array<{ id: string; json: string }>;
        this.db.exec(`DROP TABLE ${table}`);
        const key = table === "context_snapshots" ? "delivery_id" : "id";
        this.db.exec(`CREATE TABLE ${table} (${key} TEXT PRIMARY KEY, json TEXT NOT NULL)`);
        const insert = this.db.prepare(`INSERT INTO ${table}(${key}, json) VALUES(?, ?)`);
        for (const row of rows) insert.run(row.id, row.json);
      }
      if (legacyMemberships) {
        const rows = this.db.prepare("SELECT json FROM memberships").all() as Array<{ json: string }>;
        this.db.exec("DROP TABLE memberships; CREATE TABLE memberships (id TEXT PRIMARY KEY, json TEXT NOT NULL)");
        const insert = this.db.prepare("INSERT OR REPLACE INTO memberships(id, json) VALUES(?, ?)");
        for (const row of rows) {
          const m = JSON.parse(row.json) as Membership;
          insert.run(`${m.conversationId}|${m.participantId}`, row.json);
        }
      }
      if (legacyMessages) {
        const rows = this.db.prepare("SELECT json FROM messages").all() as Array<{ json: string }>;
        this.db.exec(
          "DROP TABLE messages; CREATE TABLE messages (id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, seq INTEGER NOT NULL, json TEXT NOT NULL); CREATE INDEX IF NOT EXISTS messages_by_conversation ON messages(conversation_id, seq)",
        );
        const insert = this.db.prepare("INSERT INTO messages(id, conversation_id, seq, json) VALUES(?, ?, ?, ?)");
        for (const row of rows) {
          const m = JSON.parse(row.json) as Message;
          insert.run(m.id, m.conversationId, m.seq, row.json);
        }
      }
      if (legacyDeliveries) {
        const rows = this.db.prepare("SELECT json FROM deliveries").all() as Array<{ json: string }>;
        this.db.exec(
          "DROP TABLE deliveries; CREATE TABLE deliveries (id TEXT PRIMARY KEY, recipient_session_id TEXT NOT NULL, state TEXT NOT NULL, json TEXT NOT NULL); CREATE INDEX IF NOT EXISTS deliveries_by_recipient ON deliveries(recipient_session_id, state)",
        );
        const insert = this.db.prepare("INSERT INTO deliveries(id, recipient_session_id, state, json) VALUES(?, ?, ?, ?)");
        for (const row of rows) {
          const d = JSON.parse(row.json) as Delivery;
          insert.run(d.id, d.recipientSessionId, d.state, row.json);
        }
      }
      if (legacyReceipts) {
        const rows = this.db.prepare("SELECT json FROM receipts").all() as Array<{ json: string }>;
        this.db.exec("DROP TABLE receipts; CREATE TABLE receipts (id TEXT PRIMARY KEY, delivery_id TEXT NOT NULL, json TEXT NOT NULL)");
        const insert = this.db.prepare("INSERT OR REPLACE INTO receipts(id, delivery_id, json) VALUES(?, ?, ?)");
        for (const row of rows) {
          const r = JSON.parse(row.json) as DeliveryReceipt;
          insert.run(`${r.deliveryId}|${r.proofLevel}|${r.observedAt}`, r.deliveryId, row.json);
        }
      }
      if (legacyEvents) {
        const rows = this.db.prepare("SELECT seq, json FROM events").all() as Array<{ seq: number; json: string }>;
        this.db.exec(
          "DROP TABLE events; CREATE TABLE events (seq INTEGER PRIMARY KEY, trace_id TEXT, json TEXT NOT NULL); CREATE INDEX IF NOT EXISTS events_by_trace ON events(trace_id)",
        );
        const insert = this.db.prepare("INSERT INTO events(seq, trace_id, json) VALUES(?, ?, ?)");
        for (const row of rows) insert.run(row.seq, (JSON.parse(row.json) as BusEvent).traceId ?? null, row.json);
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  private isIntegerKey(table: string) {
    const info = this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string; type: string; pk: number }>;
    return info.some((c) => c.pk === 1 && c.type.toUpperCase() === "INTEGER");
  }
}
