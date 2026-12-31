import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { MemoryBus } from "../bus/memory-bus.js";
import {
  CURRENT_SCHEMA_VERSION,
  SchemaVersionMismatchError,
  SqliteSnapshotStore,
} from "./sqlite-snapshot.js";

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("SqliteSnapshotStore", () => {
  it("round-trips sessions, room membership, and submitted delivery", async () => {
    const dir = mkdtempSync(join(tmpdir(), "keelbay-sqlite-"));
    dirs.push(dir);
    const path = join(dir, "keelbay.db");

    const bus = new MemoryBus();
    bus.registerSession({
      session: {
        id: "s1",
        provider: "codex",
        harness: "cli",
        host: "terminal",
        nativeIdentity: "n1",
        displayName: "S1",
        alias: "s1",
        communicationEnabled: true,
      },
      participantId: "p1",
    });
    bus.createRoom({
      id: "r1",
      title: "Room",
      createdBy: "user",
      wakeMode: "coordinator",
      coordinatorParticipantId: "p1",
    });
    await bus.joinRoom({ conversationId: "r1", participantId: "p1" });
    await bus.send({
      conversationId: "r1",
      senderId: "user",
      target: { kind: "room", id: "r1" },
      text: "persist me",
      idempotencyKey: "p1",
      source: "user",
    });

    const store = new SqliteSnapshotStore(path);
    store.save(bus);
    store.close();

    const reader = new SqliteSnapshotStore(path);
    const loaded = reader.load(new MemoryBus());
    expect(loaded.sessions.get("s1")?.displayName).toBe("S1");
    expect(loaded.memberships).toHaveLength(1);
    expect(loaded.messages).toHaveLength(1);
    expect(loaded.deliveries[0]?.state).toBe("submitted");
    expect(loaded.policyDocuments.get("room:r1")?.markdown).toContain("Keep your own identity");
    expect(loaded.contextSnapshots.get(loaded.deliveries[0]!.id)?.query).toContain("persist me");
    expect(loaded.events.map((e) => e.eventType)).toContain("DeliverySubmitted");

    // Restart continues seq, keeps idempotency and event ordering.
    const again = await loaded.send({
      conversationId: "r1",
      senderId: "user",
      target: { kind: "room", id: "r1" },
      text: "after restart",
      idempotencyKey: "p2",
      source: "user",
    });
    expect(again.message.seq).toBe(2);
    const replay = await loaded.send({
      conversationId: "r1",
      senderId: "user",
      target: { kind: "room", id: "r1" },
      text: "persist me",
      idempotencyKey: "p1",
      source: "user",
    });
    expect(replay.message.seq).toBe(1);
    expect(loaded.messages).toHaveLength(2);
    const seqs = loaded.events.map((e) => e.seq);
    expect(new Set(seqs).size).toBe(seqs.length);
    reader.close();
  });

  it("saves incrementally: only changed rows are rewritten and a reload sees every change", async () => {
    const dir = mkdtempSync(join(tmpdir(), "keelbay-sqlite-"));
    dirs.push(dir);
    const path = join(dir, "keelbay.db");
    const bus = new MemoryBus();
    bus.registerSession({
      session: { id: "s1", provider: "codex", harness: "cli", host: "terminal", nativeIdentity: "n1", displayName: "S1", alias: "s1", communicationEnabled: true },
      participantId: "p1",
    });
    bus.createRoom({ id: "r1", title: "Room", createdBy: "user", wakeMode: "coordinator", coordinatorParticipantId: "p1" });
    await bus.joinRoom({ conversationId: "r1", participantId: "p1" });
    bus.setSessionExecution("s1", "running");
    const store = new SqliteSnapshotStore(path);
    const queued = await bus.send({
      conversationId: "r1", senderId: "user", target: { kind: "room", id: "r1" }, text: "first", idempotencyKey: "k1", source: "user",
    });
    store.save(bus);
    expect(bus.takeDirty()).toEqual({ messages: [], deliveries: [], events: [], nativeEvents: [] });

    // the delivery changes state after the first save; only it needs writing
    await bus.markSessionReady("s1");
    const changed = bus.takeDirty();
    expect(changed.deliveries).toEqual([queued.deliveries[0]!.id]);
    bus.markDirty(changed);
    bus.reviseMessage({ messageId: queued.message.id, text: "first, revised", actorId: "user" });
    await bus.leaveRoom({ conversationId: "r1", participantId: "p1" });
    store.save(bus);
    store.close();

    const loaded = new SqliteSnapshotStore(path).load(new MemoryBus());
    expect(loaded.deliveries[0]?.state).toBe("submitted");
    expect(loaded.messages[0]?.revision).toBe(2);
    expect(loaded.memberships[0]?.leftAt).toBeTruthy();
    expect(loaded.runtime.get("s1")?.execution).toBe("idle");
    // the coordinator left, so membership change is followed by the automatic coordinator handover
    expect(loaded.events.slice(-2).map((e) => e.eventType)).toEqual(["MembershipChanged", "RoomPolicyChanged"]);
  });

  it("keeps the full EventLog on disk while memory holds only the recent window", async () => {
    const dir = mkdtempSync(join(tmpdir(), "keelbay-sqlite-"));
    dirs.push(dir);
    const path = join(dir, "keelbay.db");
    const bus = new MemoryBus();
    bus.createRoom({ id: "r1", title: "Room", createdBy: "user" });
    const store = new SqliteSnapshotStore(path);
    store.save(bus);
    const firstSeq = bus.events[0]!.seq;
    for (let i = 0; i < 5200; i += 1) await bus.setRoomPaused("r1", i % 2 === 0);
    store.save(bus);
    store.close();

    const reader = new SqliteSnapshotStore(path);
    const loaded = reader.load(new MemoryBus());
    expect(loaded.events.length).toBe(5000);
    expect(loaded.events[0]!.seq).toBeGreaterThan(firstSeq);
    const total = (reader as unknown as { db: { prepare(s: string): { get(): { n: number } } } }).db
      .prepare("SELECT COUNT(*) AS n FROM events")
      .get().n;
    expect(total).toBe(5201);
    reader.close();
  });

  it("persists native records and read cursors; a reload neither loses nor re-imports them", async () => {
    const dir = mkdtempSync(join(tmpdir(), "keelbay-sqlite-"));
    dirs.push(dir);
    const path = join(dir, "keelbay.db");
    const bus = new MemoryBus();
    bus.registerSession({
      session: { id: "s1", provider: "codex", harness: "cli", host: "headless", nativeIdentity: "t1", displayName: "S1", alias: "s1", communicationEnabled: true, adapterId: "codex-native" },
      participantId: "p1",
    });
    const observations = [
      { nativeEventId: "L0", nativeTime: "t0", kind: "input" as const, text: "问" },
      { nativeEventId: "L9", nativeTime: "t1", kind: "output" as const, text: "答" },
    ];
    bus.recordNativeRead("s1", "codex-native", { observations, cursor: 120, source: "/r.jsonl" });
    const store = new SqliteSnapshotStore(path);
    store.save(bus);
    bus.recordNativeRead("s1", "codex-native", { observations: [{ nativeEventId: "L20", nativeTime: "t2", kind: "input", text: "再问" }], cursor: 200, source: "/r.jsonl" });
    store.save(bus);
    store.close();

    const loaded = new SqliteSnapshotStore(path).load(new MemoryBus());
    expect(loaded.listNativeEvents("s1").map((e) => [e.nativeEventId, e.text])).toEqual([
      ["L0", "问"],
      ["L9", "答"],
      ["L20", "再问"],
    ]);
    expect(loaded.nativeCheckpoints.get("s1")).toMatchObject({ cursor: 200, source: "/r.jsonl" });
    expect(loaded.recordNativeRead("s1", "codex-native", { observations, cursor: 120, source: "/r.jsonl" })).toEqual([]);
  });
});

it("keeps an unchanged save read-only and persists a changed workspace key", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const dir = mkdtempSync(join(tmpdir(), "keelbay-sqlite-"));
  dirs.push(dir);
  const path = join(dir, "keelbay.db");
  const store = new SqliteSnapshotStore(path);
  const reader = new DatabaseSync(path, { readOnly: true });
  try {
    const version = () => reader.prepare("PRAGMA data_version").get()!.data_version;
    const bus = new MemoryBus({ workspaceId: "first" });
    store.save(bus);
    const initial = version();
    store.save(bus);
    expect(version()).toBe(initial);
    store.save(new MemoryBus({ workspaceId: "second" }));
    expect(version()).not.toBe(initial);
    expect(reader.prepare("SELECT value FROM meta WHERE key='workspaceId'").get()?.value).toBe("second");
  } finally {
    reader.close();
    store.close();
  }
});

it("retries pending attachment rows and exports a complete in-memory catalog into a second store", () => {
  const dir = mkdtempSync(join(tmpdir(), "keelbay-sqlite-"));
  dirs.push(dir);
  const bus = new MemoryBus();
  const file = bus.createArtifact({
    originalName: "a", mime: "text/plain", byteSize: 1, hash: "hash", storageKey: "/tmp/a", createdBy: "user",
  });
  const store = new SqliteSnapshotStore(join(dir, "first.db"));
  const copy = new SqliteSnapshotStore(join(dir, "second.db"));
  try {
    store.save(bus);
    const newer = bus.createArtifact({ ...file, hash: "changed" });
    expect(() => store.tx.run(tx => {
      store.save(bus, tx);
      throw Error("interrupt");
    })).toThrow("interrupt");
    store.save(bus);
    copy.save(bus);
    for (const source of [store, copy]) {
      expect([...source.load().artifacts.values()]).toEqual([file, newer]);
    }
  } finally {
    store.close();
    copy.close();
  }
});

describe("SqliteSnapshotStore schema version downgrade guard (a11y-check)", () => {
  const sha256File = (filePath: string) =>
    createHash("sha256").update(readFileSync(filePath)).digest("hex");

  it("stamps fresh databases with CURRENT_SCHEMA_VERSION=1 in both PRAGMA user_version and meta.schema_version", () => {
    const dir = mkdtempSync(join(tmpdir(), "keelbay-schema-fresh-"));
    dirs.push(dir);
    const dbPath = join(dir, "keelbay.db");

    expect(CURRENT_SCHEMA_VERSION).toBe(1);
    const store = new SqliteSnapshotStore(dbPath);
    store.close();

    const probe = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const uv = (probe.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
      const meta = probe.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get() as { value: string } | undefined;
      expect(uv).toBe(CURRENT_SCHEMA_VERSION);
      expect(meta?.value).toBe(String(CURRENT_SCHEMA_VERSION));
    } finally {
      probe.close();
    }

    // Reopening an already-v1 database remains idempotent and preserves data.
    const reopened = new SqliteSnapshotStore(dbPath);
    reopened.close();
  });

  it("smoothly upgrades legacy user_version=0 databases without meta.schema_version while preserving all rows", async () => {
    const dir = mkdtempSync(join(tmpdir(), "keelbay-schema-legacy-"));
    dirs.push(dir);
    const dbPath = join(dir, "keelbay.db");

    // Seed a legacy-style v1.0 database (user_version=0, no meta.schema_version, old key columns).
    const seed = new DatabaseSync(dbPath);
    seed.exec(`
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO meta(key, value) VALUES ('workspaceId', 'ws_legacy_upgrade');
      CREATE TABLE sessions (id TEXT PRIMARY KEY, json TEXT NOT NULL);
      CREATE TABLE participants (id TEXT PRIMARY KEY, json TEXT NOT NULL);
      CREATE TABLE conversations (id TEXT PRIMARY KEY, json TEXT NOT NULL);
      CREATE TABLE memberships (id INTEGER PRIMARY KEY AUTOINCREMENT, json TEXT NOT NULL);
      CREATE TABLE policies (conversationId TEXT PRIMARY KEY, json TEXT NOT NULL);
      CREATE TABLE room_state (conversationId TEXT PRIMARY KEY, json TEXT NOT NULL);
      CREATE TABLE runtime (sessionId TEXT PRIMARY KEY, json TEXT NOT NULL);
      CREATE TABLE policy_documents (key TEXT PRIMARY KEY, json TEXT NOT NULL);
      CREATE TABLE artifacts (id TEXT PRIMARY KEY, json TEXT NOT NULL);
      CREATE TABLE messages (id TEXT PRIMARY KEY, json TEXT NOT NULL);
      CREATE TABLE deliveries (id TEXT PRIMARY KEY, json TEXT NOT NULL);
      CREATE TABLE context_snapshots (deliveryId TEXT PRIMARY KEY, json TEXT NOT NULL);
      CREATE TABLE receipts (id TEXT PRIMARY KEY, json TEXT NOT NULL);
      CREATE TABLE events (seq INTEGER PRIMARY KEY, json TEXT NOT NULL);
      CREATE TABLE native_events (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, json TEXT NOT NULL);
      CREATE TABLE native_checkpoints (id TEXT PRIMARY KEY, json TEXT NOT NULL);
      INSERT INTO conversations(id, json) VALUES ('room_leg', '${JSON.stringify({ id: "room_leg", kind: "room", title: "Legacy Room", createdBy: "user", createdAt: "2026-01-01T00:00:00Z" })}');
      INSERT INTO messages(id, json) VALUES ('msg_leg_1', '${JSON.stringify({ id: "msg_leg_1", workspaceId: "ws_legacy_upgrade", conversationId: "room_leg", seq: 1, senderId: "user", target: { kind: "room", id: "room_leg" }, mentions: [], parts: [{ type: "text", text: "legacy row preserved" }], causalParentIds: [], traceId: "tr_leg_1", source: "user", createdAt: "2026-01-01T00:00:01Z", revision: 1 })}');
      PRAGMA user_version = 0;
    `);
    seed.close();

    const upgraded = new SqliteSnapshotStore(dbPath);
    try {
      const bus = upgraded.load(new MemoryBus());
      expect(bus.workspaceId).toBe("ws_legacy_upgrade");
      expect(bus.conversations.get("room_leg")?.title).toBe("Legacy Room");
      expect(bus.messages).toHaveLength(1);
      expect(bus.messages[0]?.parts[0]).toEqual({ type: "text", text: "legacy row preserved" });
    } finally {
      upgraded.close();
    }

    const probe = new DatabaseSync(dbPath, { readOnly: true });
    try {
      expect((probe.prepare("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(CURRENT_SCHEMA_VERSION);
      expect((probe.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get() as { value: string }).value).toBe(
        String(CURRENT_SCHEMA_VERSION),
      );
    } finally {
      probe.close();
    }
  });

  it("rejects future and malformed schema versions fail-closed with zero-byte file mutation and zero sidecar creation", () => {
    const cases: Array<{
      name: string;
      userVersion: number;
      metaSchemaVersion: string | null;
      walMode?: boolean;
      readOnlyFile?: boolean;
      readOnlyDir?: boolean;
      expectedToken: string;
    }> = [
      { name: "both future (999, '999')", userVersion: 999, metaSchemaVersion: "999", expectedToken: "user_version=999" },
      { name: "future WAL (999, '999')", userVersion: 999, metaSchemaVersion: "999", walMode: true, expectedToken: "user_version=999" },
      { name: "meta-only future (0, '999')", userVersion: 0, metaSchemaVersion: "999", expectedToken: 'meta.schema_version="999"' },
      { name: "pragma-only future (999, null)", userVersion: 999, metaSchemaVersion: null, expectedToken: "user_version=999" },
      { name: "negative pragma (-1, null)", userVersion: -1, metaSchemaVersion: null, expectedToken: "user_version=-1" },
      { name: "negative meta (0, '-1')", userVersion: 0, metaSchemaVersion: "-1", expectedToken: 'meta.schema_version="-1"' },
      { name: "malformed suffix (0, '999x')", userVersion: 0, metaSchemaVersion: "999x", expectedToken: 'meta.schema_version="999x"' },
      { name: "malformed string (1, 'future-v2')", userVersion: 1, metaSchemaVersion: "future-v2", expectedToken: 'meta.schema_version="future-v2"' },
      { name: "NaN meta (0, 'NaN')", userVersion: 0, metaSchemaVersion: "NaN", expectedToken: 'meta.schema_version="NaN"' },
      { name: "empty meta (0, '')", userVersion: 0, metaSchemaVersion: "", expectedToken: 'meta.schema_version=""' },
      { name: "leading-zero meta (1, '01')", userVersion: 1, metaSchemaVersion: "01", expectedToken: 'meta.schema_version="01"' },
      { name: "readonly 0444 future DB", userVersion: 999, metaSchemaVersion: "999", walMode: true, readOnlyFile: true, expectedToken: "user_version=999" },
      { name: "readonly 0444 in 0555 dir", userVersion: 999, metaSchemaVersion: "999", walMode: true, readOnlyFile: true, readOnlyDir: true, expectedToken: "user_version=999" },
    ];

    for (const tc of cases) {
      const dir = mkdtempSync(join(tmpdir(), "keelbay-schema-reject-"));
      dirs.push(dir);
      const dbPath = join(dir, "keelbay.db");
      const seed = new DatabaseSync(dbPath);
      if (tc.walMode) seed.exec("PRAGMA journal_mode = WAL;");
      seed.exec("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);");
      if (tc.metaSchemaVersion !== null) {
        seed.prepare("INSERT INTO meta(key, value) VALUES ('schema_version', ?)").run(tc.metaSchemaVersion);
      }
      seed.exec(`PRAGMA user_version = ${tc.userVersion};`);
      seed.close();

      if (tc.readOnlyFile) chmodSync(dbPath, 0o444);
      if (tc.readOnlyDir) chmodSync(dir, 0o555);

      const shaBefore = sha256File(dbPath);
      try {
        let caught: unknown;
        try {
          new SqliteSnapshotStore(dbPath);
        } catch (err) {
          caught = err;
        }
        expect(caught, tc.name).toBeInstanceOf(SchemaVersionMismatchError);
        const err = caught as SchemaVersionMismatchError;
        expect(err.dbPath, tc.name).toBe(dbPath);
        expect(err.supportedVersion, tc.name).toBe(CURRENT_SCHEMA_VERSION);
        expect(err.message, tc.name).toContain(tc.expectedToken);
        expect(err.message, tc.name).toContain(dbPath);
        expect(err.message, tc.name).toContain("Upgrade Keelbay");

        // Zero-byte mutation and zero sidecars left behind.
        expect(sha256File(dbPath), `${tc.name}: byte-identical sha256`).toBe(shaBefore);
        expect(existsSync(dbPath + ".writer"), `${tc.name}: no .writer`).toBe(false);
        expect(existsSync(dbPath + "-wal"), `${tc.name}: no -wal`).toBe(false);
        expect(existsSync(dbPath + "-shm"), `${tc.name}: no -shm`).toBe(false);
      } finally {
        if (tc.readOnlyDir) chmodSync(dir, 0o755);
        if (tc.readOnlyFile) chmodSync(dbPath, 0o644);
      }
    }
  });

  it("rejects an uncheckpointed WAL future-schema database fail-closed without mutating db or -wal bytes", () => {
    const dir = mkdtempSync(join(tmpdir(), "keelbay-schema-wal-unckpt-"));
    dirs.push(dir);
    const dbPath = join(dir, "keelbay.db");

    // Hold a passive reader while a writer commits schema_version='999' in WAL mode so -wal remains uncheckpointed.
    const writer = new DatabaseSync(dbPath);
    writer.exec("PRAGMA journal_mode = WAL; CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL); PRAGMA user_version = 1;");
    const readerHold = new DatabaseSync(dbPath, { readOnly: true });
    readerHold.exec("BEGIN;");
    readerHold.prepare("SELECT COUNT(*) FROM meta").get();
    writer.exec("PRAGMA wal_autocheckpoint = 0; INSERT INTO meta(key, value) VALUES ('schema_version', '999');");
    const walPath = dbPath + "-wal";
    expect(existsSync(walPath)).toBe(true);
    const dbShaBefore = sha256File(dbPath);
    const walShaBefore = sha256File(walPath);
    try {
      let caught: unknown;
      try {
        new SqliteSnapshotStore(dbPath);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(SchemaVersionMismatchError);
      expect((caught as Error).message).toContain('meta.schema_version="999"');
      expect(sha256File(dbPath)).toBe(dbShaBefore);
      expect(sha256File(walPath)).toBe(walShaBefore);
      expect(existsSync(dbPath + ".writer")).toBe(false);
    } finally {
      readerHold.exec("ROLLBACK;");
      readerHold.close();
      writer.close();
    }
  });

  it("rejects evolved future meta table columns (KEELBAY-V7-Q-P1-01) fail-closed without leaking .writer or raw SQL errors", () => {
    for (const uv of [2, 0]) {
      const dir = mkdtempSync(join(tmpdir(), "keelbay-schema-evolved-meta-"));
      dirs.push(dir);
      const dbPath = join(dir, "keelbay.db");

      const seed = new DatabaseSync(dbPath);
      seed.exec(`
        CREATE TABLE meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
        INSERT INTO meta VALUES ('schema_version', '2');
        PRAGMA user_version = ${uv};
      `);
      seed.close();

      const shaBefore = sha256File(dbPath);
      let caught: unknown;
      try {
        new SqliteSnapshotStore(dbPath);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(SchemaVersionMismatchError);
      const err = caught as SchemaVersionMismatchError;
      expect(err.message).toContain("meta.schema_version=<unreadable_schema>");
      if (uv === 2) expect(err.message).toContain("user_version=2");
      expect(err.message).not.toContain("no such column");
      expect(sha256File(dbPath)).toBe(shaBefore);
      expect(existsSync(dbPath + ".writer")).toBe(false);
      expect(existsSync(dbPath + "-wal")).toBe(false);
      expect(existsSync(dbPath + "-shm")).toBe(false);
    }
  });
});
