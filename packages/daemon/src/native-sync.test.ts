import { it, expect, vi } from "vitest";
import { appendFileSync, writeFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import { codexDialect } from "@keelbay/adapters";
import { DatabaseSync } from "node:sqlite";
import { useHistoryFixture, rt, home, path, source, line, open, close, tool, search, index } from "../__tests__/fixtures/history-fixture.js";

useHistoryFixture();

it("publishes and persists lost and restored transcript access without moving the cursor or producing reads", async () => {
  const cp = () => rt.bus.nativeCheckpoints.get(source)!;
  const before = cp(),
    count = rt.bus.nativeEvents.length;
  const events: string[] = [];
  const un = rt.bus.onEvent((e) => {
    if (e.eventType === "NativeSyncChanged") events.push(String(e.payload.state));
  });
  const moved = path + ".unavailable";
  renameSync(path, moved);
  await rt.tick();
  expect(cp().cursor).toBe(before.cursor);
  expect(cp().error).toBeTruthy();
  expect(events).toEqual(["interrupted"]);
  const failure = cp();
  await rt.tick();
  expect(cp()).toBe(failure);
  expect(events).toEqual(["interrupted"]);
  un();
  close();
  open();
  expect(cp().error).toBe(failure.error);
  expect(cp().lastSuccessAt).toEqual(before.lastSuccessAt);
  rt.bus.onEvent((e) => {
    if (e.eventType === "NativeSyncChanged") events.push(String(e.payload.state));
  });
  renameSync(moved, path);
  await rt.tick();
  expect(cp().error).toBeUndefined();
  expect(cp().cursor).toBe(before.cursor);
  expect(events).toEqual(["interrupted", "restored"]);
  expect(rt.bus.nativeEvents.length).toBe(count);
  expect(rt.bus.receipts.length).toBe(0);
  expect(rt.bus.deliveries.length).toBe(0);
  close();
  open();
  expect(cp().error).toBeUndefined();
});

it("tracks actual recent coverage, partial lines, skipped records, replacement and binding boundaries", async () => {
  const cp = () => rt.bus.nativeCheckpoints.get(source)!;
  expect(cp()).toMatchObject({ recentOnly: true, progress: "complete", gaps: 0 });
  const previous = cp().cursor;
  const entry = line("after newline", 70);
  appendFileSync(path, entry.slice(0, -1));
  await rt.syncNative(source);
  expect(cp()).toMatchObject({ recentOnly: true, progress: "partial_line", cursor: previous });
  const partial = cp();
  await rt.syncNative(source);
  expect(cp()).toBe(partial);
  appendFileSync(path, "\nmalformed\n" + line("continued", 71));
  await rt.syncNative(source);
  expect(cp()).toMatchObject({ recentOnly: true, progress: "complete", gaps: 1 });
  await rt.syncNative(source);
  expect(cp().gaps).toBe(1);
  expect(
    rt.bus
      .listNativeEvents(source)
      .slice(-2)
      .map((e) => e.text),
  ).toEqual(["after newline", "continued"]);
  const next = path + ".new";
  writeFileSync(
    next,
    JSON.stringify({ type: "session_meta", payload: { id: "history", cwd: home } }) +
      "\n" +
      line("only replacement", 1),
  );
  renameSync(next, path);
  await rt.syncNative(source);
  expect(cp()).toMatchObject({ recentOnly: false, gaps: 0, progress: "complete" });
  expect(cp().version).not.toBe(partial.version);
  expect(rt.bus.listNativeEvents(source).map((e) => e.text)).toEqual(["only replacement"]);
  rt.bus.rebindSession({ sessionId: source, nativeIdentity: "another-thread" });
  expect(rt.bus.listNativeEvents(source)).toEqual([]);
});

it("rolls back a failed checkpoint update without emitting sync status or turning a DB error into a host error", async () => {
  const before = rt.bus.nativeCheckpoints.get(source),
    seen: string[] = [];
  rt.bus.onEvent((e) => seen.push(e.eventType));
  const db = new DatabaseSync(rt.paths.db);
  try {
    db.exec(
      "CREATE TRIGGER reject_sync BEFORE INSERT ON native_checkpoints BEGIN SELECT RAISE(ABORT,'checkpoint_failed'); END",
    );
    appendFileSync(path, line("new input", 123));
    await expect(rt.syncNative(source)).rejects.toThrow("checkpoint_failed");
    expect(rt.bus.nativeCheckpoints.get(source)).toBe(before);
    expect(rt.bus.listNativeEvents(source).some((e) => e.text === "new input")).toBe(false);
    expect(seen).toEqual([]);
    db.exec("DROP TRIGGER reject_sync");
  } finally {
    db.close();
  }
  await rt.syncNative(source);
  expect(rt.bus.listNativeEvents(source).filter((e) => e.text === "new input")).toHaveLength(1);
});

it("does not trust the old file name after the embedded native identity changes", async () => {
  const eventCount = rt.bus.nativeEvents.length;
  const version = rt.bus.nativeCheckpoints.get(source)!.version;
  const other = path + ".new";
  writeFileSync(
    other,
    JSON.stringify({ type: "session_meta", payload: { id: "not-history", cwd: home } }) +
      "\n" +
      line("other private chat", 77),
  );
  renameSync(other, path);
  await rt.syncNative(source);
  expect(rt.bus.nativeCheckpoints.get(source)).toMatchObject({ version, error: "native_identity_changed" });
  expect(rt.bus.nativeEvents).toHaveLength(eventCount);
  expect((await search("other private chat", {}, source)).matches).toHaveLength(0);
});

it("reports incremental backlog and recovers every complete entry without duplicate observations", async () => {
  appendFileSync(path, Array.from({ length: 313 }, (_, i) => line("increment " + i, 100 + i)).join(""));
  await rt.syncNative(source);
  expect(rt.bus.nativeCheckpoints.get(source)).toMatchObject({ progress: "more", recentOnly: true });
  await rt.syncNative(source);
  expect(rt.bus.nativeCheckpoints.get(source)).toMatchObject({ progress: "complete", recentOnly: true });
  const rows = rt.bus.listNativeEvents(source, 500);
  expect(rows).toHaveLength(333);
  expect(new Set(rows.map((r) => r.id)).size).toBe(333);
  expect(rows.at(-1)?.text).toBe("increment 312");
  close();
  open();
  await rt.syncNative(source);
  expect(rt.bus.listNativeEvents(source, 500).map((r) => r.id)).toEqual(rows.map((r) => r.id));
});

it("discards an in-flight read failure after an identity change", async () => {
  const adapter = rt.native[0]!;
  let fail!: (e: Error) => void;
  vi.spyOn(adapter, "readNative").mockImplementationOnce(
    () =>
      new Promise((_r, reject) => {
        fail = reject;
      }),
  );
  const p = rt.syncNative(source);
  rt.bus.rebindSession({ sessionId: source, nativeIdentity: "fresh-identity" });
  fail(new Error("delayed read"));
  await p;
  expect(rt.bus.nativeCheckpoints.has(source)).toBe(false);
  expect(rt.bus.listNativeEvents(source)).toEqual([]);
});

it("serializes concurrent reads and follows a turn-end signal from the committed cursor", async () => {
  const adapter = rt.native[0]!;
  const actual = adapter.readNative.bind(adapter);
  let release!: () => void;
  const barrier = new Promise<void>((resolve) => { release = resolve; });
  const reader = vi.spyOn(adapter, "readNative").mockImplementationOnce(async (...args) => {
    const page = await actual(...args);
    await barrier;
    return page;
  });
  appendFileSync(path, line("first page", 60));
  const first = rt.syncNative(source);
  await vi.waitFor(() => expect(reader).toHaveBeenCalledOnce());
  const more = Array.from({ length: 20 }, () => rt.syncNative(source));
  expect(reader).toHaveBeenCalledOnce();
  appendFileSync(path, line("late final", 61));
  release();
  await Promise.all([first, ...more]);
  expect(reader).toHaveBeenCalledTimes(2);
  expect(reader.mock.calls[1]![1]).toBeGreaterThan(reader.mock.calls[0]![1]);
  expect(rt.bus.listNativeEvents(source).slice(-2).map((e) => e.text)).toEqual(["first page", "late final"]);
});

it("watches restored sessions, drains a multi-page burst and recovers from a replaced record", async () => {
  close();
  open(true);
  const adapter = rt.native[0]!;
  const watcher = vi.spyOn(adapter, "watchNative");
  const read = vi.spyOn(adapter, "readNative");
  await vi.waitFor(() => expect(watcher).toHaveBeenCalledOnce());
  for (let k = 0; k < 551; k++) appendFileSync(path, line("burst " + k, k + 70));
  await vi.waitFor(() => expect(rt.bus.listNativeEvents(source).at(-1)?.text).toBe("burst 550"), { timeout: 3000 });
  const rows = rt.bus.listNativeEvents(source, 900);
  expect(rows.length).toBe(571);
  expect(new Set(rows.map((e) => e.id)).size).toBe(571);
  expect(read.mock.calls.length).toBeLessThan(12);
  const previous = rt.bus.nativeCheckpoints.get(source)!;
  const replace = (name: string, text: string) => {
    writeFileSync(path + ".new", JSON.stringify({ type: "session_meta", payload: { id: name, cwd: home } }) + "\n" + line(text, 1));
    renameSync(path + ".new", path);
  };
  replace("different", "never display this");
  await vi.waitFor(() => expect(rt.bus.nativeCheckpoints.get(source)?.error).toBe("native_identity_changed"), { timeout: 2500 });
  expect(rt.bus.nativeEvents.some((e) => e.text === "never display this")).toBe(false);
  expect(rt.bus.nativeCheckpoints.get(source)?.version).toBe(previous.version);
  replace("history", "current");
  await rt.tick();
  expect(rt.bus.nativeCheckpoints.get(source)?.error).toBeUndefined();
  expect(rt.bus.listNativeEvents(source).map((e) => e.text)).toEqual(["current"]);
  appendFileSync(path, line("after recovery", 3));
  await vi.waitFor(() => expect(rt.bus.listNativeEvents(source).at(-1)?.text).toBe("after recovery"));
  expect(rt.bus.deliveries).toHaveLength(0);
  expect(rt.bus.receipts).toHaveLength(0);
  expect(rt.bus.messages).toHaveLength(0);
});

it("falls back to reconciliation on watch failure without changing coverage, then releases watchers on retirement", async () => {
  close();
  open(true);
  const adapter = rt.native[0]!;
  const stop = vi.fn();
  const watch = vi.spyOn(adapter, "watchNative").mockReturnValue(stop)
    .mockImplementationOnce(() => { throw new Error("watcher_limit"); });
  await rt.syncNative(source);
  expect(watch).toHaveBeenCalledOnce();
  expect(rt.bus.nativeCheckpoints.get(source)?.error).toBeUndefined();
  appendFileSync(path, line("by periodic check", 62));
  await rt.tick();
  expect(rt.bus.listNativeEvents(source).at(-1)?.text).toBe("by periodic check");
  expect(watch).toHaveBeenCalledTimes(2);
  const notify = watch.mock.calls[1]![1];
  notify("unavailable");
  expect(stop).toHaveBeenCalledOnce();
  await rt.tick();
  expect(watch).toHaveBeenCalledTimes(3);
  const pending = watch.mock.calls[2]![1];
  pending("changed");
  rt.bus.updateSession({ sessionId: source, archived: true });
  expect(stop).toHaveBeenCalledTimes(2);
  pending("changed");
  expect(rt.bus.nativeCheckpoints.has(source)).toBe(false);
  rt.bus.updateSession({ sessionId: source, archived: false });
  await vi.waitFor(() => expect(watch).toHaveBeenCalledTimes(4));
  const stale = watch.mock.calls[3]![1];
  rt.bus.rebindSession({ sessionId: source, nativeIdentity: "other-binding" });
  expect(stop).toHaveBeenCalledTimes(3);
  stale("changed");
  await rt.syncNative(source);
  expect(rt.bus.listNativeEvents(source)).toEqual([]);
  expect(rt.bus.nativeCheckpoints.get(source)?.lastSuccessAt).toBeUndefined();
  rt.bus.rebindSession({ sessionId: source, nativeIdentity: "history" });
  await rt.syncNative(source);
  const last = watch.mock.calls.at(-1)![1];
  close();
  expect(stop).toHaveBeenCalledTimes(4);
  last("changed");
  expect(stop).toHaveBeenCalledTimes(4);
});

async function twoQuestions() {
  const adapter = rt.native[0]!;
  vi.spyOn(adapter, "readiness").mockResolvedValue({ ready: true });
  vi.spyOn(adapter, "inject").mockResolvedValue({ ok: true, proof: "submitted" });
  const dm = rt.bus.ensureDirectConversation(source).id;
  const send = async (text: string) => {
    const sent = await rt.bus.send({
      senderId: "user", conversationId: dm, target: { kind: "participant", id: "p_source" },
      text, idempotencyKey: text,
    });
    const { id } = sent.deliveries[0]!;
    return { id, query: rt.bus.contextSnapshots.get(id)!.query };
  };
  const first = await send("original");
  const second = await send("next-question");
  const check = (id: string) => rt.store.nativeArchive.turn(rt.bus, id)?.events.map(e => e.text);
  const proofs = (id: string) => rt.bus.receiptsForDelivery(id).map(r => r.proofLevel);
  return { first, second, check, proofs };
}

it.each(["same page", "split before", "split after", "gap alone", "partial line"])(
  "only mirrors uninterrupted native replies and never infers an Agent read receipt (%s)", async (split) => {
    const { first, second, check, proofs } = await twoQuestions();
    const write = async (bytes: string) => {
      appendFileSync(path, bytes);
      await rt.syncNative(source);
    };
    const input = line(first.query, 61);
    const gap = '{"type":"response_item","payload":{"role":"user","content":[broken]}\n';
    const unrelated = line("unrelated record after damaged input", 62);
    if (split === "partial line") {
      await write(input + line("completed entry", 62).trimEnd());
      expect(rt.bus.nativeCheckpoints.get(source)?.progress).toBe("partial_line");
      expect(check(first.id)).toEqual([]);
      await write("\n");
      expect(check(first.id)).toEqual(["completed entry"]);
      expect(proofs(first.id)).toEqual(["submitted", "native_confirmed"]);
      expect(rt.bus.messageCount).toBe(3);
      expect(rt.bus.nativeCheckpoints.get(source)?.gaps).toBe(0);
      return;
    }
    if (split === "split before" || split === "gap alone") await write(input);
    if (split === "split after" || split === "gap alone") {
      if (split === "gap alone") {
        const previous = rt.bus.nativeCheckpoints.get(source);
        const probe = new DatabaseSync(rt.paths.db);
        try {
          probe.exec("CREATE TRIGGER fault BEFORE INSERT ON native_checkpoints BEGIN SELECT RAISE(ABORT, 'gap_failed'); END");
          await expect(write(gap)).rejects.toThrow("gap_failed");
          expect(rt.bus.nativeCheckpoints.get(source)).toBe(previous);
          probe.exec("DROP TRIGGER fault");
        } finally {
          probe.close();
        }
        close();
        open();
        expect(rt.bus.nativeCheckpoints.get(source)).toEqual(previous);
        await rt.syncNative(source);
      } else await write(input + gap);
      expect(rt.bus.nativeCheckpoints.get(source)).toMatchObject({ gaps: 1, pendingInputId: null });
      close();
      open();
    }
    const prefix = split === "same page" ? input + gap : split === "split before" ? gap : "";
    await write(prefix + unrelated + line(second.query, 63));
    expect(rt.bus.nativeCheckpoints.get(source)?.gaps).toBe(1);
    expect(rt.bus.listNativeEvents(source).at(-2)).toMatchObject({ kind: "output", correlation: "unknown" });
    expect(proofs(first.id)).toEqual(["submitted", "native_confirmed"]);
    expect(check(first.id)).toEqual([]);
    expect(rt.bus.messageCount).toBe(2);
    close();
    open();
    await write(line("genuine final", 64) + gap + line("another unrelated answer", 66));
    expect(check(second.id)).toEqual(["genuine final"]);
    expect(proofs(second.id)).toEqual(["submitted", "native_confirmed"]);
    expect(rt.bus.messageCount).toBe(3);
    expect(rt.bus.messages.at(-1)?.parts).toEqual([{ kind: "text", text: "genuine final" }]);
    expect(rt.bus.deliveries).toHaveLength(2);
    expect(rt.bus.nativeCheckpoints.get(source)?.gaps).toBe(2);
    expect(await index()).toMatchObject({ state: "partial", gaps: 2, count: 65 });
    const found = await search("unrelated record", { source }, "user");
    expect(found.matches).toHaveLength(1);
    expect(found.coverage).toMatchObject([{ state: "partial", gaps: 2 }]);
    expect((await tool("read", { ref: found.matches[0].ref })).text).toBe("unrelated record after damaged input");
    expect((await search("unrelated record", { source })).matches).toHaveLength(0);
    expect(rt.bus.messageCount).toBe(3);
  },
);

it("keeps a replaced transcript out of indexes and uncertain delivery recovery until the right file returns", async () => {
  close();
  const dialect = codexDialect(join(home, "sessions"));
  open(false, dialect);
  const adapter = rt.native[0]!;
  vi.spyOn(adapter, "readiness").mockResolvedValue({ ready: true });
  const inject = vi.spyOn(adapter, "inject").mockResolvedValue({ ok: false, uncertain: true, error: "lost result" });
  const result = await rt.bus.send({
    senderId: "user", conversationId: rt.bus.ensureDirectConversation(source).id,
    target: { kind: "participant", id: "p_source" }, text: "Verify the receipt", idempotencyKey: "verify-check",
  });
  const id = result.deliveries[0]!.id;
  const query = rt.bus.contextSnapshots.get(id)!.query;
  const unconfirmed = () => {
    expect(rt.bus.getDelivery(id)).toMatchObject({ state: "uncertain", attemptCount: 1 });
    expect(rt.bus.receiptsForDelivery(id)).toEqual([]);
    expect(rt.bus.messageCount).toBe(1);
    expect(rt.store.submissions.history(id)).toMatchObject([{ state: "uncertain" }]);
  };
  unconfirmed();
  const describe = dialect.describe.bind(dialect);
  const swap = vi.spyOn(dialect, "describe");
  const replace = () => swap.mockImplementationOnce(async (...args) => {
    const meta = await describe(...args);
    renameSync(path, path + ".saved");
    writeFileSync(path, JSON.stringify({ type: "session_meta", payload: { id: "other", cwd: home } }) +
      "\n" + line(query, 61) + line("other private material", 62));
    return meta;
  });
  replace();
  expect(await index()).toMatchObject({ state: "unavailable", count: 0, cursor: 0 });
  expect((await search("private material", { source }, "user")).matches).toEqual([]);
  renameSync(path + ".saved", path);
  replace();
  expect(await rt.bus.reconcileUncertain()).toBe(false);
  await rt.syncNative(source);
  expect(rt.bus.nativeCheckpoints.get(source)?.error).toBe("native_identity_changed");
  unconfirmed();
  expect(inject).toHaveBeenCalledOnce();
  close();
  open();
  expect(await rt.bus.reconcileUncertain()).toBe(false);
  unconfirmed();
  expect((await search("private material", { source }, "user")).matches).toEqual([]);
  renameSync(path + ".saved", path);
  appendFileSync(path, line(query, 63) + line("verified here", 64));
  expect(await rt.bus.reconcileUncertain()).toBe(true);
  await rt.syncNative(source);
  expect(rt.bus.getDelivery(id)).toMatchObject({ state: "submitted", attemptCount: 1 });
  expect(rt.bus.receiptsForDelivery(id)).toMatchObject([{ proofLevel: "native_confirmed" }]);
  expect(rt.store.nativeArchive.turn(rt.bus, id)?.events.map(e => e.text)).toEqual(["verified here"]);
  expect(rt.store.submissions.history(id)).toMatchObject([{ state: "confirmed" }]);
  expect(rt.bus.messageCount).toBe(2);
  expect(await index("refresh")).toMatchObject({ state: "complete", count: 62 });
  expect((await search("private material", { source }, "user")).matches).toEqual([]);
  expect((await search("verified here", { source }, "user")).matches).toHaveLength(1);
});

it.each(["single page", "across restart"])("a textless input ends reply inference without creating an empty original (%s)", async split => {
  const { first, second, check, proofs } = await twoQuestions();
  const msg = JSON.parse(line("", 63));
  msg.payload.content = [{ type: "input_image", image_url: "private-pixels" }];
  appendFileSync(path, line(first.query, 61) + JSON.stringify(msg) + "\n");
  if (split === "across restart") {
    await rt.syncNative(source);
    expect(rt.bus.nativeCheckpoints.get(source)?.pendingInputId).toBeNull();
    close();
    open();
  }
  appendFileSync(path, line("separate answer", 64) + line(second.query, 65) + line("confirmed context", 66));
  await rt.syncNative(source);
  expect(check(first.id)).toEqual([]);
  expect(check(second.id)).toEqual(["confirmed context"]);
  expect(rt.bus.messageCount).toBe(3);
  expect(rt.bus.messages.at(-1)?.parts).toEqual([{ kind: "text", text: "confirmed context" }]);
  expect(proofs(first.id)).toEqual(["submitted", "native_confirmed"]);
  const tail = rt.bus.listNativeEvents(source).slice(-4);
  expect(tail.map(e => [e.kind, e.correlation])).toEqual([
    ["input", "unknown"], ["output", "unknown"], ["input", "exact"], ["output", "inferred"],
  ]);
  expect(tail[0]?.text).toBe("");
  expect(JSON.stringify(tail)).not.toContain("private-pixels");
  const verify = async () => {
    expect((await search("", { source, limit: 8 }, "user")).matches.every((r: {text:string}) => r.text)).toBe(true);
    expect((await search("separate answer", { source }, "user")).matches).toHaveLength(1);
    expect((await search("separate answer", { source })).matches).toEqual([]);
  };
  await verify();
  expect(await index()).toMatchObject({ state: "complete", gaps: 0, count: 64 });
  await verify();
});
