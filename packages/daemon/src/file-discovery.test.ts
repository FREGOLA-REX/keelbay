import { unlinkSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { storeArtifact } from "./artifacts.js";
import { close, open, publish, recipient, reopenAfter, rt, search, source, tool, useHistoryFixture } from "../__tests__/fixtures/history-fixture.js";

useHistoryFixture();

async function room(id: string, member = true) {
  rt.bus.createRoom({ id, title: id, createdBy: "user", wakeMode: "swarm" });
  if (member) await rt.bus.joinRoom({ conversationId: id, participantId: "p_" + recipient });
}

const file = (conversationId: string, name: string, text = "secret content") =>
  storeArtifact(rt, { conversationId, name, content: Buffer.from(text), mime: "text/csv" });

async function post(conversationId: string, id: string, ...artifactIds: string[]) {
  const result = await rt.bus.send({
    conversationId,
    target: { kind: "participant", id: "user" },
    senderId: "user",
    text: "private caption " + id,
    artifactIds,
    idempotencyKey: id,
  });
  return result.message;
}

const find = (name: string, options = {}) => search(name, { field: "attachmentName", ...options });
const read = (item: { ref: string; attachmentOffset: number }) =>
  tool("read", { ref: item.ref, attachmentOffset: item.attachmentOffset, attachmentLimit: 1 }, recipient);

it("finds only posted files across readable rooms, leaving ordinary text searches and receipt counts alone", async () => {
  await room("a");
  await room("b");
  await room("c", false);
  const exact = "收款-Ａ１７.csv";
  const first = file("a", exact);
  await post("a", "first", first.id);
  const second = file("a", exact, "new");
  await post("a", "second", second.id, file("a", "收款-A170.csv").id);
  file("a", exact, "unsent");
  await post("b", "third", file("b", "收款-A17.CSV").id);
  await post("c", "private", file("c", exact).id);
  rt.bus.ensureDirectConversation(recipient);
  await post("dm_" + recipient, "direct", file("dm_" + recipient, exact).id);
  await post("a", "收款-A17.csv");
  rt.persist();
  const db = new DatabaseSync(rt.paths.db, { readOnly: true });
  try {
    const count = () => db.prepare("SELECT count(*) n FROM read_receipts").get()?.n;
    const before = count();
    const page = await find("收款-a17.csv", { limit: 2 });
    expect(page.coverage.map((c: { source: string }) => c.source).sort()).toEqual(["a", "b"]);
    expect(page.matches.map((m: { source: string }) => m.source).sort()).toEqual(["a", "b"]);
    const hit = page.matches.find((m: { source: string }) => m.source === "a");
    expect(hit).toMatchObject({ attachment: { name: exact, version: 2, byteSize: 3 }, attachmentOffset: 0 });
    expect(JSON.stringify(page)).not.toMatch(/private caption|unsent|A170|secret content|artifactId|storageKey/);
    const rest = await find("收款-a17.csv", { cursor: page.nextCursor });
    expect(rest.matches).toHaveLength(1);
    expect((await read(rest.matches[0])).attachments).toMatchObject([{ artifactId: first.id }]);
    expect((await read(hit)).attachments).toMatchObject([{ artifactId: second.id }]);
    expect(count()).toBe(before);
    await expect(search("收款-a17.csv", { cursor: page.nextCursor })).rejects.toThrow("stale_cursor");
    await expect(find("收款-a17.csv", { substring: true, cursor: page.nextCursor })).rejects.toThrow("stale_cursor");
    expect((await find("收款-a17", { substring: true })).matches).toHaveLength(4);
    expect((await search("收款-A17.csv")).matches).toMatchObject([{ text: "private caption 收款-A17.csv" }]);
    expect((await find("收款-a17.csv", { roomId: "c" })).matches).toEqual([]);
    expect(rt.bus.deliveries).toHaveLength(0);
  } finally {
    db.close();
  }
});

it("navigates beyond the first page within one post, distinguishing duplicates, edits, restarts and revoked access", async () => {
  await room("a");
  const ids = Array.from({ length: 15 }, (_, i) => file("a", "batch.csv", String(i)).id);
  const message = await post("a", "bundle", ...ids, file("a", "not-for-review.csv").id);
  const page = await find("batch.csv", { limit: 12 });
  expect(page.matches).toHaveLength(12);
  rt.persist();
  close();
  open();
  const tail = await find("batch.csv", { cursor: page.nextCursor });
  expect(tail.matches.map((m: { attachmentOffset: number }) => m.attachmentOffset)).toEqual([12, 13, 14]);
  const hit = tail.matches[2];
  expect((await read(hit)).attachments).toMatchObject([{ artifactId: ids[14] }]);
  await expect(tool("read", { ref: hit.ref, attachmentLimit: 1 }, recipient)).rejects.toThrow();
  await rt.bus.reviseMessage({ messageId: message.id, actorId: "user", text: "revised" });
  await expect(read(hit)).rejects.toThrow();
  await expect(find("batch.csv", { cursor: page.nextCursor })).rejects.toThrow("stale_cursor");
  const newer = (await find("batch.csv")).matches[0];
  expect(newer.revision).toBe(2);
  const membership = { conversationId: "a", participantId: "p_" + recipient };
  await rt.bus.leaveRoom(membership);
  await rt.bus.joinRoom(membership);
  await expect(read(newer)).rejects.toThrow();
  expect((await find("batch.csv")).matches).toEqual([]);
});

it("keeps text grants and paired connections separate from membership even for a session named reader", async () => {
  await room("a");
  await post("a", "public", file("a", "memo.csv").id);
  const selected = (await search("public", { roomId: "a", forHandoff: true }, "user")).matches[0];
  const grant = await publish({ source: "a", refs: [selected.ref] });
  await expect(find("memo.csv", { handoffId: grant.id })).rejects.toThrow();
  await expect(find("memo.csv", { forHandoff: true })).rejects.toThrow();
  const reader = { id: "paired", mayResume: true };
  expect(() =>
    rt.modules.call(
      recipient,
      "keelbay_search",
      { query: "memo.csv", field: "attachmentName" },
      undefined,
      undefined,
      reader,
    ),
  ).toThrow();
  expect((await find("memo.csv")).matches).toHaveLength(1);
  expect((await search("memo.csv", { field: "attachmentName" }, source)).matches).toHaveLength(0);
  const tools = rt.modules.catalog(recipient).tools;
  expect(tools.find((t) => t.name === "keelbay_search")?.inputSchema.properties).toHaveProperty("field");
  expect(tools.find((t) => t.name === "keelbay_read")?.inputSchema.properties).toHaveProperty("attachmentOffset");
});

const contents = (query: string, options = {}, actor = recipient) =>
  search(query, { field: "attachmentText", ...options }, actor);

it.each(["attachmentName", "attachmentText"])("inherits only returned %s hits and rechecks origins when reading", async field => {
  const query = field === "attachmentText" ? "secret" : "memo.csv";
  const lookup = (options = {}, actor = recipient) => search(query, { field, ...options }, actor);
  await room("a");
  await post("a", "earliest", file("a", "memo.csv").id);
  for (const id of ["other", source]) await rt.bus.joinRoom({ conversationId: "a", participantId: "p_" + id });
  const restricted = "fixture:ledger";
  let allowed = true;
  rt.modules.lineage(
    (version, actor, room) => version === restricted && actor !== "other" && room === "a" && allowed,
    "fixture",
  );
  const secret = file("a", "memo.csv");
  rt.store.provenance.inherit(source, 1, [restricted], "search");
  await rt.bus.send({
    conversationId: "a",
    senderId: "p_" + source,
    source: "agent",
    target: { kind: "participant", id: "user" },
    text: "first",
    idempotencyKey: "restricted",
    artifactIds: [secret.id],
  });
  await post("a", "later", file("a", "memo.csv").id);
  const first = await lookup({ limit: 1 });
  expect(first.nextCursor).toBeTruthy();
  expect(rt.store.provenance.prior(recipient, 1)).toEqual([]);
  const second = await lookup({ limit: 1, cursor: first.nextCursor });
  expect(second.matches).toHaveLength(1);
  expect(rt.store.provenance.prior(recipient, 1)).toEqual([restricted]);
  expect((await lookup({}, "other")).matches).toHaveLength(2);
  // Changing only a parent in the already scanned prefix must not shift
  // the cursor silently past an unrestricted hit on the next page.
  const prefix = await lookup({ limit: 2 });
  expect(prefix.nextCursor).toBeTruthy();
  allowed = false;
  await expect(read(second.matches[0])).rejects.toThrow();
  await expect(lookup({ cursor: prefix.nextCursor })).rejects.toThrow("stale_cursor");
  expect((await lookup()).matches).toHaveLength(2);
  expect((await read(first.matches[0])).attachments).toMatchObject([{ version: 3 }]);
});

it("matches the original bytes rather than a filename, caption, newer version or an adjacent identifier", async () => {
  await room("a");
  await room("b");
  await room("c", false);
  const first = file("a", "旧账.csv", "İ".repeat(8400) + "\r\n第一批😀 A17 退货\n" + "字".repeat(400) + "private tail");
  const newer = file("a", "旧账.csv", "A170 CA17 A17-B");
  await post("a", "initial", newer.id, first.id);
  await post("a", "A17", file("a", "A17", "not here").id);
  await post("b", "B", file("b", "another.txt", "a17").id);
  await post("c", "C", file("c", "hidden", "a17").id);
  file("a", "draft", "A17");
  rt.bus.ensureDirectConversation(recipient);
  await post("dm_" + recipient, "direct", file("dm_" + recipient, "private", "a17").id);
  const page = await contents("A17");
  expect(page.nextCursor).toBeNull();
  expect(page.matches).toHaveLength(2);
  const item = page.matches.find((m: { source: string }) => m.source === "a");
  expect(item).toMatchObject({ attachment: { name: "旧账.csv", version: 1 }, attachmentOffset: 1, line: 2 });
  expect(item.excerpt).toContain("第一批😀 A17 退货");
  const at = "İ".repeat(8400).length + "\r\n第一批😀 ".length;
  expect(item.match).toEqual({ start: at, end: at + 3 });
  expect(JSON.stringify(page)).not.toMatch(/private|hidden|storageKey|artifactId|draft|CA17/);
  expect(page.coverage).toEqual(expect.arrayContaining([
    expect.objectContaining({ source: "a", state: "attachmentText", checked: 3, unavailable: 0, unsupported: 0 }),
    expect.objectContaining({ source: "b", checked: 1 }),
  ]));
  expect((await read(item)).attachments).toMatchObject([{ artifactId: first.id, hash: first.hash }]);
  expect((await contents("A17", { substring: true, roomId: "a" })).matches).toHaveLength(2);
  expect((await contents("第一批😀 A17 退货")).matches).toHaveLength(1);
  expect((await search("第一批😀 A17 退货")).matches).toHaveLength(0);
  await expect(contents("   ")).rejects.toThrow("query_required");
  const db = new DatabaseSync(rt.paths.db, { readOnly: true });
  try {
    expect(db.prepare("SELECT count(*) n FROM read_receipts").get()?.n).toBe(0);
  } finally {
    db.close();
  }
  expect(rt.bus.deliveries).toHaveLength(0);
});

it("does not upgrade paired, handoff or restricted native calls to file content access", async () => {
  await room("a");
  await post("a", "posted", file("a", "memo.csv").id);
  const q = { query: "secret", field: "attachmentText" };
  const selected = (await search("posted", { roomId: "a", forHandoff: true }, "user")).matches[0];
  const grant = await publish({ source: "a", refs: [selected.ref] });
  await expect(contents("secret", { handoffId: grant.id })).rejects.toThrow();
  await expect(contents("secret", { forHandoff: true }, "user")).rejects.toThrow();
  const { modules } = rt;
  const allowed = modules.readTools(recipient);
  const schema = (tools?: string[]) => JSON.stringify(modules.catalog(recipient, tools).tools.find(t => t.name === "keelbay_search"));
  expect(schema()).toContain("attachmentText");
  expect(schema(allowed)).toContain("attachmentName");
  expect(schema(allowed)).not.toContain("attachmentText");
  expect(() => modules.call(recipient, "keelbay_search", q, undefined, { id: "turn", allowed })).toThrow("purpose_denied");
  expect(() => modules.call(recipient, "keelbay_search", q, undefined, undefined, { id: "paired", mayResume: true })).toThrow();
  expect((await contents("secret")).matches).toHaveLength(1);
});

it("distinguishes unreadable originals, non-text and missing registrations from searched files without exposing bytes", async () => {
  await room("a");
  const lost = file("a", "absent", "gone");
  const changed = file("a", "edited", "old");
  const bad = storeArtifact(rt, { conversationId: "a", name: "broken", mime: "text/plain", content: Buffer.from([65, 255]) });
  const originals = [lost, changed, bad, file("a", "data", "A\0B"), file("a", "ok", "A"), file("a", "missing", "A"), file("a", "document", "%PDF-1.4 A")];
  await post("a", "bundle", ...originals.map(f => f.id));
  unlinkSync(lost.storageKey);
  writeFileSync(changed.storageKey, "ABC");
  reopenAfter(db => db.prepare("DELETE FROM artifacts WHERE id=?").run(originals[5]!.id));
  const page = await contents("A");
  expect(page.coverage).toMatchObject([{ checked: 1, unsupported: 3, unavailable: 3 }]);
  expect(page.matches).toMatchObject([{ attachmentOffset: 4, attachment: { name: "ok" } }]);
  expect(JSON.stringify(page.matches)).not.toMatch(/broken|missing|ABC|edited|absent/);
  expect((await find("")).matches).toHaveLength(6);
});

it("can exhaust a byte window with zero hits, resume without opening earlier files, and reject an edited source", async () => {
  await room("a");
  const target = file("a", "old", "late entry");
  const post1 = await post("a", "first", target.id);
  const large = file("a", "large", "x".repeat(8 * 1024 * 1024));
  await post("a", "later", large.id);
  const head = await contents("late");
  expect(head.matches).toEqual([]);
  expect(head.coverage).toMatchObject([{ checked: 1 }]);
  expect(head.nextCursor).toBeTruthy();
  rt.persist();
  close();
  open();
  unlinkSync(large.storageKey);
  const tail = await contents("late", { cursor: head.nextCursor });
  expect(tail.coverage).toMatchObject([{ checked: 1, unavailable: 0 }]);
  expect(tail.matches).toMatchObject([{ attachment: { name: "old" } }]);
  expect(tail.nextCursor).toBeNull();
  await expect(contents("entry", { cursor: head.nextCursor })).rejects.toThrow("stale_cursor");
  await expect(find("late", { cursor: head.nextCursor })).rejects.toThrow("stale_cursor");
  await rt.bus.reviseMessage({ messageId: post1.id, actorId: "user", text: "new caption" });
  await expect(contents("late", { cursor: head.nextCursor })).rejects.toThrow("stale_cursor");
  await expect(read(tail.matches[0])).rejects.toThrow();
});

it("maps a search passage to source code units through BOM, CRLF, astral and expanding characters", async () => {
  await room("a");
  const text = "\uFEFFİ😀\r\n凭证\r工具 İSTANBUL.";
  await post("a", "source", file("a", "long.md", text).id);
  for (const [query, expected] of [["i\u0307stanbul", "İSTANBUL"], ["\u0307STANBUL", "İSTANBUL"], ["工具 i", "工具 İ"]] as const) {
    const { matches } = await contents(query);
    expect(matches).toHaveLength(1);
    const { match, line } = matches[0];
    expect(line).toBe(3);
    expect(text.slice(match.start, match.end)).toBe(expected);
  }
});

it("ranks only readable attachment versions, preserving every code constraint and byte offset across pages", async () => {
  await room("a");
  await room("b", false);
  const prefix = "İ🚲".repeat(3400) + "\n";
  await post("a", "post", file("a", "A17.txt", "ZX-213 A170").id,
    file("a", "second.csv", prefix + "ZX-213 例外处理 A17").id);
  await post("b", "secret", file("b", "hidden.txt", "ZX-213 A17").id);
  const lookup = (cursor?: string) => contents("ZX-213 A17", { ranked: true, limit: 1, cursor });
  const first = await lookup();
  expect(first.matches).toEqual([]);
  expect(first.nextCursor).toBeTruthy();
  const next = await lookup(first.nextCursor);
  expect(next.ranking.engine).toMatch(/bm25/);
  expect(next.matches).toMatchObject([{ source: "a", attachment: { name: "second.csv" },
    startByte: Buffer.byteLength(prefix), reason: "identifier" }]);
  expect(JSON.stringify(next)).not.toMatch(/secret|hidden|A170|storageKey/);
  expect(next.nextCursor).toBeNull();
  const byName = await find("second.csv", { ranked: true });
  expect(byName.matches).toHaveLength(1);
  expect(JSON.stringify(byName)).not.toMatch(/例外处理/);
});
