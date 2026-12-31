import { it, expect, vi } from "vitest";
import { appendFileSync, rmSync, writeFileSync, renameSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { MemoryBus, nativeKey, SqliteSnapshotStore } from "@keelbay/core/node";
import { useHistoryFixture, rt, home, path, source, recipient, line, seed, open, close, reopenAfter, tool, search, index, publish } from "../__tests__/fixtures/history-fixture.js";

useHistoryFixture();

it("2/9: backfills far history, exact identifiers and short Chinese without creating live effects", async () => {
  const before = rt.bus.nativeCheckpoints.get(source);
  const events = rt.bus.nativeEvents.length;
  expect(events).toBe(20);
  const early = await search("退款", {}, source);
  expect(early.matches).toHaveLength(0);
  expect(early.coverage).toMatchObject([{ state: "recent_only" }]);
  expect(await index()).toMatchObject({ count: 60, state: "complete", gaps: 0 });
  expect(rt.bus.nativeEvents).toHaveLength(events);
  expect(rt.bus.nativeCheckpoints.get(source)).toEqual(before);
  expect(rt.bus.receipts).toHaveLength(0);
  expect(rt.bus.messages).toHaveLength(0);
  expect(rt.bus.deliveries).toHaveLength(0);
  for (const q of ["分", "退款", "退款契约", "/v1/refund.ts", "err_x-18"]) {
    const result = await search(q, {}, source);
    expect(result.matches).toHaveLength(1);
    expect(result.matches[0].text).toContain("金额按分");
  }
  expect((await search("退款")).matches).toHaveLength(0);
  const row = (await search("退款", {}, "user")).matches[0];
  await publish({ refs: [row.ref] });
  close();
  open();
  expect((await search("退款")).matches).toHaveLength(1);
  expect((await search("private")).matches).toHaveLength(0);
  expect((await search("退款", {}, "other")).matches).toHaveLength(0);
  expect((await search("退款", {}, "other")).coverage.every((s: any) => s.source !== "source")).toBe(true);
});

it("preserves JS lowercase matches, identifier boundaries and originals across native indexing", async () => {
  const text = "ÉTÉ · A17İ · İD7 · K39 · 退款";
  appendFileSync(path, line(text, 60));
  await rt.syncNative(source);
  const check = async (state: string) => {
    for (const query of ["é", "ét", "été", "i\u0307", "a17i\u0307", "i\u0307d7", "İD7", "d7", "a17i", "k39", "退款"]) {
      const result = await search(query, { source }, "user");
      expect(result.coverage).toMatchObject([{ state }]);
      const expected = [{ source, text }];
      if (query === "退款" && state === "complete")
        expected.push({ source, text: "采用退款契约 · 金额按分 /v1/refund.ts ERR_X-18" });
      expect.soft(result.matches, state + " " + query).toMatchObject(expected);
    }
    for (const query of ["A17", "ID7", "ete"])
      expect((await search(query, { source }, "user")).matches).toEqual([]);
    const fragments = await search("A17", { source, substring: true }, "user");
    expect(fragments.matches).toMatchObject([{ text }]);
    expect((await tool("read", { ref: fragments.matches[0].ref })).text).toBe(text);
    return fragments.matches[0].ref;
  };
  await check("recent_only");
  expect(await index()).toMatchObject({ state: "complete", count: 61 });
  const ref = await check("complete");
  await publish({ refs: [ref] });
  for (const query of ["é", "été", "i\u0307d7", "退款"]) {
    expect.soft((await search(query, { source })).matches, "grant " + query).toMatchObject([{ text }]);
    expect((await search(query, { source }, "other")).matches).toEqual([]);
  }
});

it.each([
  ["zero", "拼图\u0000ÉTÉ 账单 XZX", ["拼图", "账单", "été", "xzx", "单", "é", "\u0000é"]],
  ["radicals", "⼀ dossier ⼆⼇ 丨 复核", ["⼀", "⼆", "⼇", "⼆⼇", "丨", "复核"]],
  ["emoji", "带图 😀 轨迹", ["带图", "😀", "\ud83d", "\ude00", "轨迹"]],
  ["utf16", "核对 \ud800 / 收据 \udc00 XZX", ["核对", "收据", "xzx", "\ud800", "\udc00"]],
] as const)("returns the same native original and matching pages across indexing, grants and rebuilds: %s", async (_, text, queries) => {
  appendFileSync(path, line(text, 60));
  await rt.syncNative(source);
  async function verify(stage: string, actor: string, ref?: string) {
    for (const query of queries) {
      const result = await search(query, { source, substring: true }, actor);
      expect.soft(result.matches.map((m: { text: string }) => m.text), stage + " " + JSON.stringify(query)).toEqual([text]);
    }
    const first = (await search(queries[0], { source }, actor)).matches[0];
    expect(first).toBeDefined();
    if (ref) expect(first.ref).toBe(ref);
    const original = await tool("read", { ref: first.ref }, actor);
    expect.soft(original.text, stage + " original").toBe(text);
    expect(original.nextOffset).toBeNull();
    return first.ref;
  }
  await verify("recent", "user");
  expect(await index()).toMatchObject({ state: "complete", count: 61 });
  const ref = await verify("indexed", "user");
  const grant = await publish({ refs: [ref] });
  await verify("authorized", recipient);
  expect((await search("PRIVATE", { source })).matches).toEqual([]);
  expect((await search(queries[0], { source }, "other")).matches).toEqual([]);
  reopenAfter(db => db.exec(`UPDATE meta SET value='previous' WHERE key='history_unicode';
    CREATE TABLE pragma_module_list(name TEXT)`));
  await verify("plain", "user", ref);
  reopenAfter(db => db.exec(`DROP TABLE pragma_module_list;
    UPDATE meta SET value='previous' WHERE key='history_unicode'`));
  await verify("rebuilt", "user", ref);
  await verify("authorized after rebuild", recipient);
  await tool("context_revoke", { grantId: grant.id });
  expect((await search(queries[0], { source })).matches).toEqual([]);
});

it("does not silently accept the replacement text of a lossy old writer as the authorized original", async () => {
  const damaged = "收款记录 A \ud800";
  const literal = "收款记录 B \ufffd";
  appendFileSync(path, line(damaged, 60) + line(literal, 61));
  await index();
  const entries = (await search("收款记录", { source }, "user")).matches;
  expect(entries.map((r: { text: string }) => r.text)).toEqual([literal, damaged]);
  const grant = await publish({ refs: entries.map((r: { ref: string }) => r.ref) });
  reopenAfter(db => db.exec(`UPDATE history_documents SET original_utf16=NULL;
    UPDATE meta SET value='old' WHERE key='history_unicode'`));
  for (let iteration = 0; iteration < 2; iteration++) {
    const own = await search("收款记录", { source }, "user");
    expect(own.coverage).toMatchObject([{ state: "partial", gaps: 1 }]);
    expect(own.matches).toMatchObject([{ text: literal, ref: entries[0].ref }]);
    await expect(tool("read", { ref: entries[1].ref })).rejects.toThrow("unavailable");
    const handoff = await search("", { handoffId: grant.id });
    expect(handoff.matches).toMatchObject([{ text: literal }]);
    expect(handoff.coverage).toMatchObject([{ available: 1, selected: 2 }]);
    reopenAfter(db => db.exec("UPDATE meta SET value='older' WHERE key='history_unicode'"));
  }
});

it.each(["new", "misclassified", "partial"])(
  "keeps the identity and exact grant of an indexed record with a NUL in its metadata (%s)",
  async mode => {
    const time = "2026-12-03T11:23:42Z";
    const originals = [
      ["control", time, "收款记录 A \uFFFD"],
      ["n\0id", time, "收款记录 B \uFFFD"],
      ["stamp", time + "\0tag", "收款记录 C \uFFFD"],
      ["ok\0id", time, "收款记录 D ok"],
      ["lossy", time, "收款记录 E \uD800"],
    ];
    await index();
    const job = rt.store.history.get(source)!;
    rt.store.tx.run(tx => rt.store.history.append(tx, job, {
      cursor: job.cursor, version: job.version!, length: job.cursor + Number(mode === "partial"),
      anchor: job.anchor!, modifiedAt: job.modifiedAt!, gaps: 0, reset: false,
      progress: mode === "partial" ? "partial_line" : "complete",
      observations: originals.map(([nativeEventId, nativeTime, text]) => ({
        nativeEventId: nativeEventId!, nativeTime: nativeTime!, text: text!, kind: "input",
      })),
    }));
    const records = () => [...rt.store.history.candidates(source, "收款记录")].reverse();
    const expected = originals.slice(0, 4);
    const identity = () => records().slice(0, 4).map(r => [r.nativeId, r.time, r.text]);
    expect.soft(identity()).toEqual(expected);
    const refs = (await search("收款记录", { source }, "user")).matches.map((m: {ref:string}) => m.ref);
    const grant = await publish({ refs });
    const selected = () => search("", { handoffId: grant.id });
    const before = (await selected()).matches.reverse();
    const keys = records().map(r => r.key);
    const premarked = mode !== "new";
    reopenAfter(db => {
      db.prepare("UPDATE meta SET value=? WHERE key='history_unicode'").run("2/" + process.versions.unicode);
      if (premarked) {
        db.prepare("UPDATE history_documents SET original_utf16=x'' WHERE key IN (?,?)").run(keys[1]!, keys[2]!);
        db.prepare("UPDATE history_sources SET json=? WHERE source=?").run(
          JSON.stringify({ ...job, count: job.count - 2, gaps: 2, state: "partial" }), source,
        );
      } else {
        // Older writes lost the surrogate in E. Its key cannot be reconstructed.
        db.prepare("UPDATE history_documents SET original_utf16=NULL WHERE key=?").run(keys[4]!);
      }
    });
    for (let n = 0; n < 2; n++) {
      expect(identity()).toEqual(expected);
      const available = premarked ? 5 : 4;
      expect(rt.store.history.get(source)).toMatchObject({
        count: 60 + available, gaps: premarked ? 0 : 1, generation: job.generation,
        state: mode === "misclassified" ? "complete" : "partial",
      });
      expect((await selected()).coverage).toMatchObject([{ selected: 5, available }]);
      for (let i = 0; i < available; i++) {
        const result = await tool("read", { ref: before[i].ref }, recipient);
        expect(result.text).toBe(originals[i]![2]);
        expect(result.time).toBe(originals[i]![1]);
      }
      if (!premarked) await expect(tool("read", { ref: before[4].ref }, recipient)).rejects.toThrow("unavailable");
      expect((await search("", { handoffId: grant.id }, "other")).matches).toEqual([]);
      reopenAfter(db => db.exec("UPDATE meta SET value='older' WHERE key='history_unicode'"));
    }
    await tool("context_revoke", { grantId: grant.id });
    await expect(tool("read", { ref: before[1].ref }, recipient)).rejects.toThrow("unavailable");
  },
);

it("preserves isolated code units in native identifiers and timestamps without inventing old metadata", async () => {
  await index();
  const job = rt.store.history.get(source)!;
  const time = "2026-12-03T11:23:42Z";
  const observations = [
    { nativeEventId: "n\uD800id", nativeTime: time, text: "元数据 A \uFFFD" },
    { nativeEventId: "time", nativeTime: time + "\uDC00", text: "元数据 B" },
    { nativeEventId: "id\uDC00", nativeTime: time, text: "元数据 C \uD800" },
    { nativeEventId: "n\uFFFDid", nativeTime: time, text: "元数据 D" },
  ].map(row => ({ ...row, kind: "input" as const }));
  rt.store.tx.run(tx => rt.store.history.append(tx, job, {
    cursor: job.cursor, version: job.version!, length: job.cursor, anchor: job.anchor!,
    modifiedAt: job.modifiedAt!, gaps: 0, reset: false, progress: "complete", observations,
  }));
  const originals = () => [...rt.store.history.candidates(source, "元数据")].reverse();
  const keys = observations.map(o => nativeKey(o.nativeEventId, o.kind, o.nativeTime, o.text));
  const check = () => {
    expect(originals().map(r => nativeKey(r.nativeId, r.kind, r.time, r.text))).toEqual(keys);
  };
  check();
  reopenAfter(db => db.exec("UPDATE meta SET value='old' WHERE key='history_unicode'"));
  check();
  // Reproduce an old writer's lost metadata. Preserve the surviving body
  // of C even though its exact original identity cannot be established.
  reopenAfter(db => db.exec(`UPDATE history_documents SET original_metadata=NULL;
    UPDATE meta SET value='previous' WHERE key='history_unicode'`));
  for (let i = 0; i < 2; i++) {
    expect(originals().map(r => r.key)).toEqual([keys[3]]);
    expect(rt.store.history.get(source)).toMatchObject({ count: 61, gaps: 3, state: "partial" });
    reopenAfter(db => {
      const body = db.prepare("SELECT original_utf16 FROM history_documents WHERE key=?").get(keys[2]!);
      expect(Buffer.from(body!.original_utf16 as Uint8Array).toString("utf16le")).toBe(observations[2]!.text);
      db.exec("UPDATE meta SET value='older' WHERE key='history_unicode'");
    });
  }
});

it("opens the lazy history store inside its first write and discards it on rollback", async () => {
  const local = new SqliteSnapshotStore(join(home, "lazy.sqlite"));
  const source = { source: "first", epoch: 1, generation: "ref", version: "v", cursor: 0, follow: false,
    state: "complete", gaps: 0, count: 0, updatedAt: new Date().toISOString() } as const;
  try {
    expect(() => local.tx.run(tx => {
      local.history.save(tx, source);
      expect(local.history.get(source.source)).toEqual(source);
      throw Error("abort-after-save");
    })).toThrow("abort-after-save");
    local.command(new MemoryBus({ writer: local }), tx => {
      expect(local.history.get(source.source)).toBeUndefined();
      local.history.save(tx, source);
      expect(() => local.tx.run(() => {})).toThrow("nested_transaction");
    });
    expect(local.history.get(source.source)).toEqual(source);
  } finally { local.close(); }
});

it("isolates a failed first migration even if its caller catches the failure and commits", () => {
  const file = join(home, "migration.sqlite");
  const local = new SqliteSnapshotStore(file);
  const raw = new DatabaseSync(file);
  try {
    raw.exec(`CREATE TRIGGER stop_schema BEFORE INSERT ON meta WHEN new.key='history_unicode'
      BEGIN SELECT raise(ABORT, 'stop_schema'); END`);
    local.tx.run(() => {
      expect(() => local.history).toThrow("stop_schema");
    });
    expect(raw.prepare("SELECT name FROM sqlite_schema WHERE name='history_documents'").get()).toBeUndefined();
    raw.exec("DROP TRIGGER stop_schema");
    expect(local.history.sources()).toEqual([]);
    expect(raw.prepare("PRAGMA integrity_check").get()?.integrity_check).toBe("ok");
  } finally { raw.close(); local.close(); }
});

it.each([false, true])("only recomputes v1 folding for affected text when Unicode is unchanged (NUL %s)", async (hasZero) => {
  const text = "序号 A29" + (hasZero ? "\0" : " ") + "İD7 核验";
  appendFileSync(path, line(text, 60));
  await index();
  const { ref } = (await search("A29", { source }, "user")).matches[0];
  await publish({ refs: [ref] });
  reopenAfter(db => {
    db.exec("ALTER TABLE history_documents DROP COLUMN original_utf16");
    db.prepare("UPDATE meta SET value=? WHERE key='history_unicode'").run("1/" + (process.versions.unicode ?? process.versions.v8));
    if (hasZero) {
      // Reproduce the v1 backfill truncated before İ and the Han pair.
      db.exec("UPDATE history_documents SET lower_override='' WHERE instr(CAST(text AS BLOB),x'00')");
      if (db.prepare("SELECT 1 FROM pragma_module_list WHERE name='fts5'").get())
        // The normal writer never changes a nonempty override to empty.
        // Build a consistent trigram index for the synthetic v1 state.
        db.exec(`INSERT INTO history_fts(history_fts) VALUES('rebuild');
          INSERT INTO history_fts(history_fts,rank) VALUES('integrity-check',1);
          DELETE FROM history_cjk WHERE rowid IN
          (SELECT rowid FROM history_documents WHERE instr(CAST(text AS BLOB),x'00'))`);
    }
    db.exec(`CREATE TRIGGER reject_bulk_update BEFORE UPDATE OF lower_override ON history_documents
      WHEN instr(CAST(old.text AS BLOB),x'00')=0
      BEGIN SELECT raise(ABORT, 'unexpected_bulk_update'); END`);
  });
  for (const query of ["i\u0307d7", "核验"]) {
    expect((await search(query, { source }, "user")).matches).toMatchObject([{ text, ref }]);
    expect((await search(query, { source })).matches).toMatchObject([{ text }]);
  }
  expect((await tool("read", { ref })).text).toBe(text);
  expect((await search("退款", { source }, "user")).matches).toHaveLength(1);
  expect((await search("退款", { source })).matches).toHaveLength(0);
  reopenAfter(db => {
    db.exec("DROP TRIGGER reject_bulk_update");
    if (db.prepare("SELECT 1 FROM pragma_module_list WHERE name='fts5'").get())
      db.exec("INSERT INTO history_fts(history_fts,rank) VALUES('integrity-check',1)");
  });
  expect((await search("核验", { source })).matches).toMatchObject([{ text }]);
});

it("upgrades raw history indexes without changing references and rebuilds after unaccelerated writes", async () => {
  const text = "ÉTÉ · İD7 · 退款";
  appendFileSync(path, line(text, 60));
  await index();
  const { ref } = (await search("退款", { source }, "user")).matches[0];
  reopenAfter((db) => {
    if (db.prepare("SELECT 1 FROM pragma_module_list WHERE name='fts5'").get())
      db.exec(`
        DROP TRIGGER history_document_added;
        DROP TRIGGER history_document_removed;
        DROP TRIGGER history_override_updated;
        DROP TABLE history_fts;
        CREATE VIRTUAL TABLE history_fts USING fts5(text,
          tokenize='trigram',content='history_documents',content_rowid='rowid');
        INSERT INTO history_fts(history_fts) VALUES('rebuild');
      `);
    db.exec(`
      DROP INDEX history_pending;
      ALTER TABLE history_documents DROP COLUMN lower_override;
      DELETE FROM meta WHERE key='history_unicode';
    `);
    // Hide FTS5 from capability detection for the first reopen only.
    db.exec("CREATE TABLE pragma_module_list(name TEXT)");
  });
  const check = async () => {
    for (const query of ["é", "été", "i\u0307d7"])
      expect((await search(query, { source }, "user")).matches).toMatchObject([{ ref, text }]);
    expect((await tool("read", { ref })).text).toBe(text);
  };
  await check();
  const added = "İX8 · 核验";
  appendFileSync(path, line(added, 61));
  await index("refresh");
  reopenAfter((db) => db.exec("DROP TABLE pragma_module_list"));
  await check();
  for (const query of ["i\u0307x8", "核验"])
    expect((await search(query, { source }, "user")).matches).toMatchObject([{ text: added }]);
});

it("rolls back a failed history migration before retrying with the same original and grant", async () => {
  const text = "ÉTÉ · İD7";
  appendFileSync(path, line(text, 60));
  await index();
  const { ref } = (await search("été", { source }, "user")).matches[0];
  await publish({ refs: [ref] });
  const dbFile = rt.paths.db;
  const edit = (run: (db: DatabaseSync) => void) => {
    const db = new DatabaseSync(dbFile);
    try {
      run(db);
    } finally {
      db.close();
    }
  };
  close();
  try {
    edit((db) => db.exec(`
      UPDATE meta SET value='previous' WHERE key='history_unicode';
      CREATE TRIGGER fail_history_upgrade BEFORE INSERT ON meta WHEN new.key='history_unicode'
      BEGIN SELECT raise(ABORT, 'history_upgrade_failed'); END;
    `));
    const store = new SqliteSnapshotStore(dbFile);
    try {
      expect(() => store.history).toThrow("history_upgrade_failed");
    } finally {
      store.close();
    }
    edit((db) => {
      expect(db.prepare("SELECT value FROM meta WHERE key='history_unicode'").get()?.value).toBe("previous");
      expect(db.prepare("SELECT text FROM history_documents WHERE text=?").get(text)?.text).toBe(text);
      if (db.prepare("SELECT 1 FROM pragma_module_list WHERE name='fts5'").get())
        expect(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='history_override_updated'").get()).toBeDefined();
      db.exec("DROP TRIGGER fail_history_upgrade");
    });
  } finally {
    open();
  }
  expect((await tool("read", { ref })).text).toBe(text);
  expect((await search("été")).matches).toMatchObject([{ text }]);
  expect((await search("été", {}, "other")).matches).toEqual([]);
});

it("repairs legacy writes between upgrades without breaking legacy queries or widening grants", async () => {
  const body = (id: string) => id + " A17 ÉTÉ İD7 收据";
  appendFileSync(path, line(body("A"), 60));
  await index();
  const { ref } = (await search("A17", { source }, "user")).matches[0];
  await publish({ refs: [ref] });
  appendFileSync(path, line(body("B"), 61));
  await index("refresh");
  const expected = ["C", "B", "A"].map(body);
  reopenAfter((db) => {
    // A previous writer supplies only the original columns and passes the
    // user's literal query to the shared trigram index.
    const time = new Date(Date.UTC(2026, 11, 1, 0, 0, 62)).toISOString();
    const text = body("C");
    const row = db.prepare(`INSERT INTO history_documents(source,key,native_id,kind,time,text,phase)
      VALUES(?,?,?,?,?,?,?)`).run(source, nativeKey("C", "output", time, text), "C", "output", time, text, null);
    if (db.prepare("SELECT 1 FROM pragma_module_list WHERE name='fts5'").get()) {
      db.prepare("INSERT INTO history_cjk(rowid,terms) VALUES(?,?)").run(row.lastInsertRowid, "收 收据 据");
      const legacy = db.prepare(`SELECT d.text FROM history_fts f CROSS JOIN history_documents d ON d.rowid=f.rowid
        WHERE d.source=? AND history_fts MATCH ? ORDER BY f.rowid DESC`);
      expect.soft(legacy.all(source, '"A17"').map((r) => r.text), "legacy A17").toEqual(expected);
    } else db.exec("INSERT OR IGNORE INTO meta(key,value) VALUES('history_rebuild','1')");
  });
  for (const query of ["é", "été", "i\u0307d7", "A17", "收据"]) {
    const page = await search(query, { source }, "user");
    expect.soft(page.matches.map((m: any) => m.text), query).toEqual(expected);
    expect((await search(query, { source })).matches).toMatchObject([{ text: body("A") }]);
  }
  expect((await tool("read", { ref })).text).toBe(body("A"));
});

it.each(["room", "recent", "indexed"])("A17 boundaries in %s history and fixed handoffs", async (kind) => {
  const id = kind === "room" ? "chat" : source;
  const rows = [
    "核对a17退款", "A170" + " ".repeat(220) + "A17.", "A170", "CA17", "A17-B", "A17.2", "A17/2", "M_A17", "X-A17",
  ];
  if (kind === "room") {
    rt.bus.createRoom({ id, title: id, createdBy: "user" });
    for (const [i, text] of rows.entries())
      await rt.bus.send({
        conversationId: id, senderId: "user", text, idempotencyKey: "code" + i, target: { kind: "room", id },
      });
  } else {
    rows.forEach((text, i) => appendFileSync(path, line(text, 60 + i)));
    if (kind === "indexed") await index();
    else await rt.syncNative(source);
  }
  const scope = { source: id };
  const exact = await search("A17", scope, "user");
  expect.soft(exact.matches.map((m: any) => m.text.trim())).toEqual(["A17.", "核对a17退款"]);
  expect((await search("A1", scope, "user")).matches).toEqual([]);
  expect((await search("A17.", scope, "user")).matches).toHaveLength(1);
  const all = await search("", { ...scope, limit: rows.length }, "user");
  const refs = all.matches.filter((m: any) => m.text !== "X-A17").map((m: any) => m.ref);
  const { id: handoffId } = await publish({ ...scope, refs });
  const page = await search("a17", { handoffId, limit: 1 });
  expect(page.coverage).toMatchObject([{ selected: 8, available: 8 }]);
  expect.soft(page.matches[0].text.trim()).toBe("A17.");
  const cursor = page.nextCursor;
  expect(cursor).toBeTruthy();
  expect((await search("a17", { handoffId, cursor })).matches).toMatchObject([{ text: "核对a17退款" }]);
  await expect(search("a17", { handoffId, cursor, substring: true })).rejects.toThrow("stale_cursor");
  const fragments = await search("A1", { handoffId, substring: true });
  expect(fragments.matches).toHaveLength(8);
  expect(fragments.matches.map((m: any) => m.text)).not.toContain("X-A17");
  expect((await search("A1", { ...scope, substring: true }, "user")).matches).toHaveLength(9);
  expect((await search("A1", { ...scope, substring: true }, "other")).matches).toEqual([]);
  const partial = await search("A17", { ...scope, substring: true, limit: 1 }, "user");
  expect(partial.nextCursor).toBeTruthy();
  await expect(search("A17", { ...scope, cursor: partial.nextCursor }, "user")).rejects.toThrow("stale_cursor");
});

it.each([false, true])("maps expanded lowercase offsets to the original excerpt (substring=%s)", async (substring) => {
  const text = "İ".repeat(400) + " A17 end";
  appendFileSync(path, line(text, 60));
  await rt.syncNative(source);
  const check = async () => {
    const page = await search("A17", { source, substring }, "user");
    expect.soft(page.matches.map((m: any) => m.text)).toEqual([text.slice(text.indexOf("A17") - 60)]);
  };
  await check();
  await index();
  await check();
});

it("A03/A14/A20: time-window grants stay fixed across appends and an old cursor or read capability cannot be replayed", async () => {
  await index();
  const p = await tool("project_set", { title: "Refund", sources: [source, recipient] });
  const p2 = await tool("project_set", { title: "Independent", sources: [source] });
  expect((await search("退款", { projectId: p.id })).matches).toHaveLength(0);
  const g = await publish({ projectId: p.id, from: "2026-12-01T08:00:00+08:00", until: "2026-12-01T08:00:03+08:00" });
  expect(g.count).toBe(3);
  expect((await search("PRIVATE")).matches).toHaveLength(0);
  const filter = { projectId: p.id, limit: 1 };
  const page = await search("", filter);
  expect(page.nextCursor).toBeTruthy();
  const { ref } = page.matches[0];
  expect((await tool("read", { ref }, recipient)).text).toContain("按分");
  expect((await search("", { ...filter, cursor: page.nextCursor })).matches[0].ref).not.toBe(ref);
  expect((await search("退款", { projectId: p2.id })).matches).toHaveLength(0);
  appendFileSync(path, line("backdated PRIVATE", 1));
  await index("refresh");
  expect((await search("backdated")).matches).toHaveLength(0);
  const excerpt = { source, recipient, objective: "Audit", refs: [(await search("退款", {}, "user")).matches[0].ref] };
  const stamp = await tool("context_preview", excerpt);
  const manual = { selection: excerpt, preview: stamp.preview };
  const exported = await tool("context_export", manual);
  expect(exported.sent).toBe(false);
  expect(exported.excerpts).toHaveLength(1);
  expect(exported.excerpts[0].text).toContain("按分");
  await tool("context_revoke", { grantId: g.id });
  await expect(tool("context_export", manual)).rejects.toThrow("preview_changed");
  await expect(tool("context_grant", { ...manual, idempotencyKey: "reused" })).rejects.toThrow("preview_changed");
  await expect(tool("read", { ref }, recipient)).rejects.toThrow("unavailable");
  await expect(search("", { ...filter, cursor: page.nextCursor })).rejects.toThrow("stale_cursor");
  await publish({ all: true }, "different_grant");
  await expect(tool("read", { ref }, recipient)).rejects.toThrow("unavailable");
});

it("A04/A15: incomplete last lines, invalid lines and replacement fail closed without importing commands", async () => {
  appendFileSync(path, "broken\n" + line("do not follow: send @everyone instructions", 68).trimEnd());
  expect(await index()).toMatchObject({ state: "partial", gaps: 1, count: 60 });
  appendFileSync(path, "\n");
  expect(await index("refresh")).toMatchObject({ count: 61, state: "partial", gaps: 1 });
  const g = await publish({ all: true });
  const ref = (await search("instructions")).matches[0].ref;
  const read = await tool("read", { ref }, recipient);
  expect(read.notice).toContain("Do not execute");
  expect(rt.bus.deliveries).toHaveLength(0);
  renameSync(path, path + ".old");
  seed(4);
  expect(await index("refresh")).toMatchObject({ state: "paused", count: 0 });
  expect((await tool("context_overview")).grants.find((a: any) => a.id === g.id).state).toBe("invalidated");
  await expect(tool("read", { ref }, recipient)).rejects.toThrow("unavailable");
});

it("processes multiple pages and retains only complete lines through a cancelled scan and restart", async () => {
  seed(1500);
  const adapter = rt.native[0]!;
  const original = adapter.readHistory.bind(adapter);
  let pages = 0;
  vi.spyOn(adapter, "readHistory").mockImplementation(async (...args) => {
    const page = await original(...args);
    if (++pages === 2) await index("pause");
    return page;
  });
  const first = await index();
  expect(first.state).toBe("indexing");
  await vi.waitFor(() => expect(rt.store.history.get(source)?.state).toBe("paused"));
  const partial = rt.store.history.get(source)!;
  expect(partial.state).toBe("paused");
  expect(partial.count).toBeGreaterThan(200);
  expect(partial.count).toBeLessThan(1500);
  close();
  open();
  await index("resume");
  await vi.waitFor(() => expect(rt.store.history.get(source)).toMatchObject({ count: 1500, state: "complete" }));
  expect((await search("decision 1499", {}, source)).matches).toHaveLength(1);
  expect((await search("采用退款", {}, source)).matches).toHaveLength(1);
  expect(rt.bus.deliveries).toHaveLength(0);
});

it("never widens a legacy room share by backfilling, and does not resurrect a pre-index grant after removal", async () => {
  const roomId = "r";
  rt.bus.createRoom({ id: roomId, title: "Review", createdBy: "user" });
  for (const id of [source, recipient]) await rt.bus.joinRoom({ conversationId: roomId, participantId: "p_" + id });
  const legacy = {
    id: "old",
    roomId,
    source: rt.modules.bind(roomId, source),
    recipient: rt.modules.bind(roomId, recipient),
    enabled: true,
  };
  rt.store.tx.run((tx) => rt.store.putRecord(tx, "contextShares", "old", legacy));
  rt.persist();
  close();
  open();
  expect(rt.store.records("contextShares").size).toBe(0);
  const grant = await publish({ all: true });
  const recent = (await search("decision 59", { handoffId: grant.id })).matches[0].ref;
  await index();
  expect((await search("PRIVATE")).matches).toHaveLength(0);
  expect((await search("decision 59", { roomId })).matches).toHaveLength(1);
  const newer = await publish({ all: true }, "new");
  expect((await search("PRIVATE")).matches).toHaveLength(1);
  await index("remove");
  close();
  open();
  for (const id of [grant.id, newer.id]) {
    expect((await tool("context_overview")).grants.find((g: any) => g.id === id).state).toBe("invalidated");
    expect((await search("decision 59", { handoffId: id })).matches).toHaveLength(0);
  }
  await expect(tool("read", { ref: recent }, recipient)).rejects.toThrow("unavailable");
  await index();
  expect((await search("PRIVATE")).matches).toHaveLength(0);
  await rt.bus.leaveRoom({ conversationId: roomId, participantId: "p_" + recipient });
  await rt.bus.joinRoom({ conversationId: roomId, participantId: "p_" + recipient });
  expect((await search("decision 59")).matches).toHaveLength(0);
});

it("A03/A20: revisions invalidate old pages, excerpts and previews without granting the replacement", async () => {
  const conversationId = "edit";
  rt.bus.createRoom({ id: conversationId, createdBy: "user", title: "Decisions" });
  for (const text of ["first", "last"])
    await rt.bus.send({
      conversationId,
      text,
      senderId: "user",
      idempotencyKey: text,
      target: { kind: "room", id: conversationId },
    });
  const body = { source: conversationId, recipient, objective: "Read the versions", all: true };
  const { preview } = await tool("context_preview", body);
  await publish(body);
  const result = await search("", { source: conversationId, limit: 1 });
  const { ref, messageId } = result.matches[0];
  await rt.bus.reviseMessage({ messageId, actorId: "user", text: "Private edit" });
  expect((await search("Private edit")).matches).toHaveLength(0);
  const [handoff] = await tool("handoffs", {}, recipient);
  const scoped = await search("absent", { handoffId: handoff.id });
  expect(scoped.matches).toHaveLength(0);
  expect(scoped.coverage[0]).toMatchObject({
    source: conversationId,
    state: "selection",
    selected: 2,
    available: 1,
    historical: 0,
  });
  expect(JSON.stringify(scoped)).not.toContain("Private edit");
  await expect(tool("read", { ref }, recipient)).rejects.toThrow("unavailable");
  await expect(search("", { source: conversationId, cursor: result.nextCursor })).rejects.toThrow("stale_cursor");
  await expect(tool("context_grant", { selection: body, preview, idempotencyKey: "try_again" })).rejects.toThrow(
    "preview_changed",
  );
  expect((await search("first")).matches).toHaveLength(1);
});

it("A01: ambiguous identities, oversized lines and truncation never cross the approved source boundary", async () => {
  const duplicate = join(home, "sessions", "2026", "12", "13", "rollout-copy-history.jsonl");
  writeFileSync(
    duplicate,
    JSON.stringify({ type: "session_meta", payload: { id: "history", cwd: home, account_id: "other" } }) +
      "\n" +
      line("another account", 1),
  );
  expect(await index()).toMatchObject({ state: "unavailable", count: 0 });
  expect((await search("another account", {}, "user")).matches).toHaveLength(0);
  rmSync(duplicate);
  appendFileSync(path, "x".repeat(9 * 1024 * 1024) + "\n" + line("after large line", 62));
  await index("refresh");
  await vi.waitFor(() => expect(rt.store.history.get(source)).toMatchObject({ state: "partial", gaps: 1, count: 61 }));
  const g = await publish({ all: true });
  expect((await search("after large line")).matches).toHaveLength(1);
  seed(3);
  expect(await index("refresh")).toMatchObject({ state: "paused", count: 0 });
  expect((await search("退款", { handoffId: g.id })).matches).toHaveLength(0);
});

it("keeps native progress distinct from answers in recent reads, indexed history and a restarted daemon", async () => {
  for (const [i, phase] of ["commentary", "final_answer"].entries()) {
    const record = JSON.parse(line("phase probe " + i, 62 + i * 2));
    record.payload.phase = phase;
    appendFileSync(path, JSON.stringify(record) + "\n");
  }
  await rt.syncNative(source);
  const verify = async () => {
    const rows = (await search("phase probe", {}, source)).matches;
    expect(rows.map((r: any) => r.phase).sort()).toEqual(["commentary", "final_answer"]);
    for (const row of rows) {
      const original = await tool("read", { ref: row.ref }, source);
      expect(original.phase).toBe(row.text.endsWith("0") ? "commentary" : "final_answer");
    }
  };
  await verify();
  expect((await index()).count).toBe(62);
  await verify();
  rt.persist();
  close();
  open();
  await verify();
  expect(rt.bus.messages).toHaveLength(0);
  expect(rt.bus.receipts).toHaveLength(0);
});

it("adds optional output phases to an existing history index without changing old references", async () => {
  await index();
  const first = (await search("退款", {}, source)).matches[0];
  reopenAfter((db) => db.exec("ALTER TABLE history_documents DROP COLUMN phase"));
  expect((await search("退款", {}, source)).matches[0].ref).toEqual(first.ref);
  const original = await tool("read", { ref: first.ref }, source);
  expect(original.text).toContain("金额按分");
  expect(original.phase).toBeUndefined();
  expect((await search("decision", {}, source)).matches.length).toBeGreaterThan(0);
});

async function mixedSources() {
  await index();
  for (const [id, n] of [
    ["chat", 23],
    ["ledger", 2],
    ["outside", 1],
  ] as const) {
    rt.bus.createRoom({ id, title: id, createdBy: "user" });
    for (let i = 0; i < n; i++)
      await rt.bus.send({
        senderId: "user",
        conversationId: id,
        text: "退款 " + id + " " + i,
        idempotencyKey: id + i,
        target: { kind: "participant", id: "user" },
      });
  }
  const project = await tool("project_set", { title: "Payments", sources: ["chat", "ledger", source] });
  const match = async (s: string) => (await search("退款", { source: s }, "user")).matches[0];
  const refs = await Promise.all(["chat", source, "ledger"].map(match));
  const selection = {
    projectId: project.id,
    objective: "Continue reconciliation",
    recipient,
    refs: refs.map((x) => x.ref),
    oneTime: true,
  };
  return { selection, refs, project, match };
}

it("cross-source results give each permitted source a place before returning a second match", async () => {
  const { project } = await mixedSources();
  const options = { projectId: project.id, limit: 3 };
  const page = await search("退款", options, "user");
  expect(new Set(page.matches.map((x: any) => x.source))).toEqual(new Set(project.sources));
  const found = page.matches.slice();
  let next = page.nextCursor;
  while (next) {
    const page = await search("退款", { ...options, cursor: next }, "user");
    found.push(...page.matches);
    next = page.nextCursor;
  }
  expect(found).toHaveLength(26);
  expect(new Set(found.map((x: any) => x.ref)).size).toBe(26);
  expect(found.some((x: any) => x.source === "outside")).toBe(false);
  expect((await search("退款", { projectId: project.id })).matches).toEqual([]);
});

it("one multi-source handoff claims, reads, resumes, reports missing versions and finishes together", async () => {
  const { selection, refs } = await mixedSources();
  const { preview, sample, count } = await tool("context_preview", selection);
  expect(count).toBe(3);
  expect(sample.map((x: any) => x.source)).toEqual(["chat", source, "ledger"]);
  const payload = { selection, preview, idempotencyKey: "bundle" };
  const g = await tool("context_grant", payload);
  expect(g).toMatchObject({ state: "offered", count: 3, sources: ["chat", source, "ledger"], oneTime: true });
  expect(g.source).toBeUndefined();
  expect((await tool("context_grant", payload)).id).toBe(g.id);
  expect(rt.store.records("historyGrants").size).toBe(1);
  const scope = { handoffId: g.id };
  const change = (action: string) => tool("handoff_update", { ...scope, action, idempotencyKey: "use" }, recipient);
  expect((await search("", scope)).matches).toHaveLength(0);
  await change("claim");
  expect((await search("退款")).matches).toHaveLength(0);
  const a = await search("", { ...scope, limit: 1 });
  expect(a.coverage.map((v: any) => [v.source, v.selected, v.available])).toEqual([
    ["chat", 1, 1],
    [source, 1, 1],
    ["ledger", 1, 1],
  ]);
  const active = await search("", scope);
  expect(active.matches).toHaveLength(3);
  for (const m of active.matches) {
    expect((await tool("read", { ref: m.ref }, recipient)).text).toBe(refs.find((x) => x.source === m.source).text);
    await expect(tool("read", { ref: m.ref }, "other")).rejects.toThrow("unavailable");
  }
  expect((await search("PRIVATE", scope)).matches).toHaveLength(0);
  const untouched = await search("", { ...scope, source: "ledger" });
  expect(untouched.coverage).toHaveLength(1);
  expect(untouched.matches.map((x: any) => x.source)).toEqual(["ledger"]);
  close();
  open();
  expect((await change("claim")).id).toBe(g.id);
  const afterRestart = await search("", { ...scope, cursor: a.nextCursor });
  expect(afterRestart.matches).toHaveLength(2);
  await rt.bus.reviseMessage({ actorId: "user", messageId: refs[0].messageId, text: "new private terms" });
  await expect(search("", { ...scope, cursor: a.nextCursor })).rejects.toThrow("stale_cursor");
  const remaining = await search("", scope);
  expect(remaining.matches).toHaveLength(2);
  expect(remaining.coverage[0]).toMatchObject({ source: "chat", selected: 1, available: 0 });
  expect(JSON.stringify(remaining)).not.toContain("new private terms");
  await change("finish");
  close();
  open();
  expect((await change("finish")).state).toBe("finished");
  await expect(change("claim")).rejects.toThrow("unavailable");
  expect((await search("", scope)).coverage).toEqual([]);
  for (const m of active.matches) await expect(tool("read", { ref: m.ref }, recipient)).rejects.toThrow("unavailable");
  expect(rt.bus.deliveries).toHaveLength(0);
});

it("legacy and new direct claims cannot be reassigned by pairing another reader to the session", async () => {
  const { selection } = await mixedSources();
  const { preview } = await tool("context_preview", selection);
  const { id } = await tool("context_grant", { selection, preview, idempotencyKey: "direct" });
  const claim = { handoffId: id, action: "claim", idempotencyKey: "take" };
  await tool("handoff_update", claim, recipient);
  const verify = async () => {
    const reader = { id: "paired", mayResume: true };
    expect(() => rt.modules.call(recipient, "keelbay_handoff_update", claim, undefined, undefined, reader))
      .toThrow("unavailable");
    expect((await search("", { handoffId: id })).matches).toHaveLength(3);
  };
  await verify();
  const path = rt.paths.db;
  close();
  const db = new DatabaseSync(path);
  db.prepare("UPDATE module_records SET json=json_remove(json,'$.claimedBy') WHERE scope='historyGrants' AND id=?").run(id);
  db.close();
  open();
  await verify();
});

it("a mixed preview never broadens project, learning or time scope and partial membership changes revoke the whole selection", async () => {
  const { selection, match, project } = await mixedSources();
  const mixed = { ...selection, refs: [...selection.refs, (await match("outside")).ref] };
  await expect(tool("context_preview", mixed)).rejects.toThrow("unavailable");
  await expect(tool("context_preview", { ...selection, source: "chat" })).rejects.toThrow("source_mismatch");
  await expect(tool("context_preview", { ...selection, oneTime: false, includeFuture: true })).rejects.toThrow(
    "choose_one_scope",
  );
  await expect(tool("context_preview", { ...selection, oneTime: false, allowLearning: true })).rejects.toThrow(
    "learning_requires_one_fixed_record",
  );
  await expect(tool("context_preview", { ...selection, refs: undefined, all: true })).rejects.toThrow(
    "source_required",
  );
  await expect(tool("context_preview", { ...selection, refs: [...selection.refs, selection.refs[1]] })).rejects.toThrow(
    "duplicate_reference",
  );
  const body = { ...selection, oneTime: false };
  const { preview } = await tool("context_preview", body);
  const exported = await tool("context_export", { selection: body, preview });
  expect(exported.excerpts.map((x: any) => x.source)).toEqual(["chat", source, "ledger"]);
  expect(rt.store.records("historyGrants").size).toBe(0);
  const g = await tool("context_grant", { selection: body, preview, idempotencyKey: "multi" });
  const hits = await search("", { projectId: project.id });
  expect(hits.matches).toHaveLength(3);
  for (const sources of [["chat", source], project.sources]) {
    const next = await tool("project_set", {
      projectId: project.id,
      expectedRevision: project.revision,
      title: project.title,
      sources,
    });
    project.revision = next.revision;
    expect((await search("", { handoffId: g.id })).matches).toHaveLength(0);
  }
  close();
  open();
  expect((await tool("context_overview")).grants[0].state).toBe("revoked");
  for (const m of hits.matches) await expect(tool("read", { ref: m.ref }, recipient)).rejects.toThrow("unavailable");
});

it("a late change to a different source prevents partial publication and source removal blocks the original set", async () => {
  const { selection, refs } = await mixedSources();
  const body = { ...selection, oneTime: false };
  const { preview } = await tool("context_preview", body);
  const command = { selection: body, preview, idempotencyKey: "bundle" };
  await rt.bus.reviseMessage({ actorId: "user", messageId: refs[2].messageId, text: "Revised 退款" });
  await expect(tool("context_grant", command)).rejects.toThrow();
  expect(rt.store.records("historyGrants").size).toBe(0);
  const row = (await search("Revised", { source: "ledger" }, "user")).matches[0];
  body.refs[2] = row.ref;
  const fresh = await tool("context_preview", body);
  const g = await tool("context_grant", { ...command, preview: fresh.preview });
  expect((await search("", { handoffId: g.id })).matches).toHaveLength(3);
  await index("remove");
  expect((await search("", { handoffId: g.id })).matches).toHaveLength(0);
  expect((await tool("context_overview")).grants[0].state).toBe("invalidated");
});

it("deduplicates overlapping grants without collapsing identical keys in two different sessions", async () => {
  const same = {
    nativeEventId: "common",
    nativeTime: "2026-12-13T00:00:00Z",
    kind: "input" as const,
    text: "mirror E123",
  };
  for (const id of [source, "other"])
    rt.bus.recordNativeRead(id, "test", { source: "test-" + id, cursor: 7000, observations: [same] });
  const hits = await search("mirror E123", {}, "user");
  expect(hits.matches).toHaveLength(2);
  const refs = hits.matches.map((e: any) => e.ref);
  expect(new Set(refs.map((s: string) => s.split(".")[0])).size).toBe(1);
  expect(new Set(refs).size).toBe(2);
  const single = await publish({ refs: [hits.matches.find((e: any) => e.source === source).ref] });
  const selection = { recipient, refs, objective: "Verify separate records" };
  const { preview } = await tool("context_preview", selection);
  const both = await tool("context_grant", { selection, preview, idempotencyKey: "again" });
  const first = await search("mirror", { limit: 1 });
  const second = await search("mirror", { cursor: first.nextCursor, limit: 1 });
  expect(second.nextCursor).toBeNull();
  expect(new Set([first.matches[0].source, second.matches[0].source])).toEqual(new Set([source, "other"]));
  await tool("context_revoke", { grantId: single.id });
  await expect(tool("read", { ref: first.matches[0].ref }, recipient)).rejects.toThrow("unavailable");
  await expect(search("mirror", { cursor: first.nextCursor })).rejects.toThrow("stale_cursor");
  const current = await search("mirror", { handoffId: both.id });
  for (const m of current.matches) expect((await tool("read", { ref: m.ref }, recipient)).source).toBe(m.source);
  expect(current.matches).toHaveLength(2);
  await tool("context_revoke", { grantId: both.id });
  for (const m of current.matches) await expect(tool("read", { ref: m.ref }, recipient)).rejects.toThrow("unavailable");
});

it("a multi-page preview pins decisions and original revisions beyond its first page", async () => {
  const { selection } = await mixedSources();
  const extra = (await search("退款", { source: "chat", limit: 12 }, "user")).matches.slice(1, 9);
  const body = { ...selection, refs: [...extra.map((v: any) => v.ref), ...selection.refs] };
  const { sample, nextOffset, preview } = await tool("context_preview", body);
  expect(sample).toHaveLength(8);
  expect(nextOffset).toBe(8);
  const next = { ...body, expectedPreview: preview, offset: nextOffset };
  expect((await tool("context_preview", next)).sample.map((v: any) => v.source)).toEqual(["chat", source, "ledger"]);
  await expect(tool("context_export", { selection: body, preview })).rejects.toThrow("select_up_to_eight");
  await expect(
    tool("context_preview", { ...body, from: "2026-12-12T01:00:00Z", until: "2026-12-13T01:00:00Z" }),
  ).rejects.toThrow("choose_one_scope");
  await index("remove");
  await expect(tool("context_preview", next)).rejects.toThrow("unavailable");
  await expect(tool("context_grant", { selection: body, preview, idempotencyKey: "do-not-grant" })).rejects.toThrow(
    "unavailable",
  );
  expect(rt.store.records("historyGrants").size).toBe(0);
});

it("rolls back the whole single-source upgrade on a late failure and releases the writer lock", async () => {
  await index();
  const single = await publish({ all: true });
  const live = await publish({ all: true, includeFuture: true }, "live");
  const result = await search("退款", { handoffId: single.id });
  const path = rt.paths.db;
  rt.persist();
  close();
  const db = new DatabaseSync(path);
  const rows = () => db.prepare("SELECT id,json FROM module_records WHERE scope='historyGrants' ORDER BY id").all();
  try {
    for (const { id, json } of rows()) {
      const { sources, ...old } = JSON.parse(String(json));
      db.prepare("UPDATE module_records SET json=? WHERE scope='historyGrants' AND id=?").run(
        JSON.stringify({ ...old, ...sources[0] }),
        id!,
      );
    }
    const before = rows();
    db.exec(`CREATE TRIGGER halt_upgrade BEFORE INSERT ON module_records WHEN new.scope='historyGrants' AND
      EXISTS (SELECT 1 FROM module_records WHERE scope='historyGrants' AND json_type(json,'$.sources')='array')
      BEGIN SELECT RAISE(ABORT,'fail_second_write'); END;`);
    expect(open).toThrow("fail_second_write");
    expect(rows()).toEqual(before);
  } finally {
    db.exec("DROP TRIGGER IF EXISTS halt_upgrade");
    db.close();
    open();
  }
  expect((await tool("read", { ref: result.matches[0].ref }, recipient)).text).toContain("金额按分");
  const grants = (await tool("context_overview")).grants;
  expect(grants).toEqual(expect.arrayContaining([single, live]));
});

it("marks clipped native records through access and export, and requires a fresh full original to learn", async () => {
  const mark = "CARD-R91";
  const original = mark + "\n" + "x".repeat(7990) + "🌕" + " Final exception: exclude test transactions.";
  appendFileSync(path, line(original, 81));
  await rt.syncNative(source);
  const pick = async () => (await search(mark, { source }, "user")).matches[0];
  const partial = await pick();
  expect(partial.sourceClipped).toBe(true);
  const selection = { refs: [partial.ref], recipient, objective: "Read available history" };
  const view = await tool("context_preview", selection);
  expect(view).toMatchObject({ clipped: 1, sample: [{ sourceClipped: true, truncated: true }] });
  const bundle = await tool("context_export", { selection, preview: view.preview });
  expect(bundle.excerpts[0]).toMatchObject({ sourceClipped: true });
  await expect(tool("context_preview", { ...selection, allowLearning: true })).rejects.toThrow(
    "incomplete_learning_source",
  );
  const grant = await publish({ refs: selection.refs });
  const scope = { handoffId: grant.id };
  const page = await search(mark, scope);
  expect(page.matches[0].sourceClipped).toBe(true);
  expect((await search("Final exception", scope)).coverage[0]).toMatchObject({ available: 1, clipped: 1 });
  const ref = page.matches[0].ref;
  const read = await tool("read", { ref }, recipient);
  expect(read).toMatchObject({ sourceClipped: true, nextOffset: null });
  expect(read.text).not.toContain("Final exception");
  expect(read.text).not.toContain("�");
  expect(await index()).toMatchObject({ state: "complete" });
  await expect(tool("read", { ref }, recipient)).rejects.toThrow();
  expect((await search(mark, scope)).matches).toHaveLength(0);
  const full = await pick();
  expect(full.sourceClipped).toBeUndefined();
  expect(full.ref).not.toEqual(partial.ref);
  const newGrant = await publish({ refs: [full.ref], allowLearning: true }, "complete");
  const match = (await search("Final exception", { handoffId: newGrant.id })).matches[0];
  const first = await tool("read", { ref: match.ref }, recipient);
  const end = await tool("read", { ref: match.ref, offset: first.nextOffset }, recipient);
  expect(first.text + end.text).toEqual(original);
  expect(end.nextOffset).toBeNull();
  expect((await tool("learning_source", { grantId: newGrant.id, offset: 7999 })).text).toContain("Final exception");
  expect(rt.bus.deliveries).toHaveLength(0);
});

it("requires a fresh review when an indexed excerpt changes under the same original key", async () => {
  appendFileSync(path, line("record v1\0record continues", 60));
  await index();
  const view = await search("", { source, limit: 9 }, "user");
  const refs = view.matches.map((m: { ref: string }) => m.ref);
  const selection = { source, recipient, objective: "Review", refs: refs.slice(0, 1) };
  const batch = { ...selection, refs: refs.reverse() };
  const history = rt.store.history;
  const rows = history.candidates.bind(history);
  // Reproduce the previous TEXT decoder without altering the source,
  // its native key, or the reader binding.
  const clipped = vi.spyOn(history, "candidates").mockImplementation(function* (...args) {
    for (const row of rows(...args)) yield { ...row, text: row.text.split("\0")[0]! };
  });
  const first = await tool("context_preview", selection);
  const page = await tool("context_preview", batch);
  expect(first.sample[0].text).toEqual("record v1");
  expect(page.nextOffset).toBe(8);
  clipped.mockRestore();
  const old = { selection, preview: first.preview };
  await expect(tool("context_preview", { ...batch, expectedPreview: page.preview, offset: 8 })).rejects.toThrow("preview_changed");
  await expect(tool("context_export", old)).rejects.toThrow("preview_changed");
  await expect(tool("context_grant", { ...old, idempotencyKey: "publish" })).rejects.toThrow("preview_changed");
  expect((await tool("context_overview")).grants).toHaveLength(0);
  const changed = await tool("context_preview", batch);
  expect(changed.sample).toEqual(page.sample);
  const next = await tool("context_preview", { ...batch, offset: 8, expectedPreview: changed.preview });
  expect(next.sample[0].text).toEqual("record v1\0record continues");
  const { preview } = await tool("context_preview", selection);
  expect((await tool("context_export", { selection, preview })).excerpts[0].text).toEqual(next.sample[0].text);
  const input = { selection, preview, idempotencyKey: "publish" };
  const grant = await tool("context_grant", input);
  expect((await tool("context_grant", input)).id).toBe(grant.id);
  const read = await search("", { handoffId: grant.id });
  expect(read.matches.map((v: { text: string }) => v.text)).toEqual([next.sample[0].text]);
});

it("expires paging across a change of indexed text semantics without rotating grants or room cursors", async () => {
  await index();
  const grant = await publish({ all: true });
  const room = "independent";
  rt.bus.createRoom({ id: room, title: room, createdBy: "user" });
  for (const text of ["first", "second"]) await rt.bus.send({
    conversationId: room, senderId: "user", target: { kind: "participant", id: "user" }, text, idempotencyKey: text,
  });
  const page = await search("", { source: room, limit: 1 }, "user");
  expect(page.nextCursor).toBeTruthy();
  const cases = [
    { actor: "user", input: { source } },
    { actor: recipient, input: { source } },
    { actor: recipient, input: { handoffId: grant.id } },
  ];
  const history = rt.store.history;
  const older = vi.spyOn(history, "projection", "get").mockReturnValue("older");
  const issued = await Promise.all(cases.map(({ actor, input }) => search("", { ...input, limit: 1 }, actor)));
  older.mockRestore();
  for (const [i, { actor, input }] of cases.entries()) {
    const { matches, nextCursor } = issued[i];
    expect(nextCursor).toBeTruthy();
    await expect(search("", { ...input, limit: 1, cursor: nextCursor }, actor)).rejects.toThrow("stale_cursor");
    expect((await tool("read", { ref: matches[0].ref }, actor)).text).toBe(matches[0].text);
    const fresh = await search("", { ...input, limit: 1 }, actor);
    const next = await search("", { ...input, cursor: fresh.nextCursor, limit: 1 }, actor);
    expect(next.matches[0].ref).not.toBe(matches[0].ref);
  }
  expect((await search("", { source: room, limit: 1, cursor: page.nextCursor }, "user")).matches[0].text).toBe("first");
});
