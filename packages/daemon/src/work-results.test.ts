import { writeFileSync } from "node:fs";
import { expect, it, vi } from "vitest";
import { sha } from "./modules/publications.js";
import { storeArtifact } from "./artifacts.js";
import {
  rt, originalRoom, roomId, builder, lead, reviewer, call, get, releaseList, start,
  submit, accept, approved, publish, restart, replaceContract, directory, useReleaseFixture, required,
} from "../__tests__/fixtures/release-fixture.js";

useReleaseFixture();

it("owner result discovery is scoped to linked rooms, separate from reads, adoption and agent permissions", async () => {
  const w = await approved();
  const before = rt.store.reads.forWork(w.workId, 0);
  const wakes = rt.bus.deliveries.length;
  expect((await directory()).results).toEqual([]);
  const { releaseId } = await publish(w);
  const first = await call("project_set", { title: "Original", sources: [originalRoom] });
  const other = await call("project_set", { title: "Team", sources: [roomId] });
  const isolated = await call("project_set", { title: "Member only", sources: [reviewer] });
  for (const projectId of [undefined, first.id, other.id]) {
    const page = await directory({ projectId, query: "COMPATIBILITY  account" });
    expect(page.results).toMatchObject([
      {
        releaseId,
        workId: w.workId,
        objective: w.objective,
        sourceRoomId: originalRoom,
        roomId,
        name: "contract",
        workRevision: 1,
        status: "current",
        attemptId: w.steps[0].current,
        ref: required(w.steps[0].attempt?.items)[0].ref,
        hash: sha('{"unit":"CNY","v":3}'),
      },
    ]);
    expect(JSON.stringify(page)).not.toMatch(/private review|CNY|manifest|bindingsSnapshot/);
  }
  expect((await directory({ projectId: isolated.id })).results).toEqual([]);
  expect((await directory({ query: "CNY" })).results).toEqual([]);
  expect((await directory({ status: "withdrawn" })).results).toEqual([]);
  await expect(call("work_results", {}, lead)).rejects.toMatchObject({ status: 403 });
  await expect(call("work_results", {}, builder)).rejects.toMatchObject({ status: 403 });
  expect(await releaseList()).toEqual([expect.not.objectContaining({ workId: w.workId })]);
  const changed = await call("project_set", {
    projectId: other.id,
    expectedRevision: 1,
    title: "Team",
    sources: [lead],
  });
  expect((await directory({ projectId: other.id })).results).toEqual([]);
  await call("project_set", {
    projectId: other.id,
    expectedRevision: changed.revision,
    title: "Team",
    sources: [roomId],
    archived: true,
  });
  await expect(directory({ projectId: other.id })).rejects.toThrow("project_unavailable");
  expect(rt.store.reads.forWork(w.workId, 0)).toEqual(before);
  expect(rt.bus.deliveries.length).toBe(wakes);
  const input = {
    workId: w.workId,
    attemptId: w.steps[0].current,
    ref: required(w.steps[0].attempt?.items)[0].ref,
    releaseId,
    format: "text",
  };
  expect((await call("work_open", input)).text).toBe('{"unit":"CNY","v":3}');
  expect(rt.store.reads.forWork(w.workId, 0)).toHaveLength(before.length + 1);
  await expect(call("work_open", { ...input, releaseId: "other" })).rejects.toThrow();
  await expect(call("work_open", input, builder)).rejects.toThrow();
  await call("work_withdraw", { releaseId });
  await expect(call("work_open", input)).rejects.toThrow("release_unavailable");
  expect((await directory({ status: "withdrawn" })).results).toMatchObject([
    { releaseId, status: "withdrawn", availableReaders: [] },
  ]);
  expect(rt.store.reads.forWork(w.workId, 0)).toHaveLength(before.length + 1);
});

it("owner result pages use stable release cursors and distinguish identical work names and multiple audiences", async () => {
  const ids = new Set<string>();
  for (let i = 0; i < 11; i++) {
    const w = await approved({ text: "opaque-" + i });
    for (const readers of [[lead], [reviewer]]) ids.add((await publish(w, readers)).releaseId);
  }
  const both = await call("project_set", { title: "Both", sources: [originalRoom, roomId] });
  const first = await directory({ projectId: both.id });
  expect(first.results).toHaveLength(20);
  expect(first.nextBeforeReleaseId).toBe(first.results[19].releaseId);
  await call("work_withdraw", { releaseId: first.nextBeforeReleaseId });
  await restart();
  const next = await directory({ projectId: both.id, beforeReleaseId: first.nextBeforeReleaseId });
  expect(next.results).toHaveLength(2);
  expect(next.nextBeforeReleaseId).toBeNull();
  expect(new Set([...first.results, ...next.results].map((r) => r.releaseId))).toEqual(ids);
  await expect(directory({ beforeReleaseId: "unknown" })).rejects.toThrow("unavailable");
  await rt.bus.leaveRoom({ conversationId: roomId, participantId: "p_reviewer" });
  await rt.bus.joinRoom({ conversationId: roomId, participantId: "p_reviewer" });
  const inaccessible = await directory({ status: "unavailable" });
  expect(inaccessible.results.length).toBeGreaterThanOrEqual(10);
  expect(inaccessible.results.every(r => required(r.availableReaders).length === 0)).toBe(true);
  const valid = await directory({ status: "current" });
  expect(valid.results.every(r => required(r.availableReaders).join(",") === lead)).toBe(true);
});

const originals = (query: string, options = {}) => directory({ field: "content", query, ...options });
const adopted = (query: string, options = {}) => originals(query, { ...options, collection: "accepted" });
const inspectResult = ({ workId, acceptanceId, attemptId, releaseId, ref }: {workId: string; acceptanceId?: string; attemptId?: string; releaseId?: string; ref?: string}, offset = 0) =>
  call("work_open", { workId, acceptanceId, attemptId, releaseId, ref, offset, format: "text" });

it("separates accepted outputs, selected releases and effective readers without granting agents a search oracle", async () => {
  const w = await start(builder, [], originalRoom);
  const text = "归档\r\n😀 İ A17 门店金额 285.37";
  await submit(w, builder, { text });
  expect((await adopted("A17")).results).toEqual([]);
  const accepted = await accept(w.workId);
  const neighbor = await approved({ text: "A170 CA17 X-A17" });
  const first = await call("project_set", { title: "source", sources: [originalRoom] });
  const second = await call("project_set", { title: "destination", sources: [roomId] });
  const before = rt.bus.deliveries.length;
  const ledger = () => rt.store.reads.forWork(w.workId).length;
  const reads = ledger();
  const result = await adopted("a17", { projectId: first.id });
  expect(result.coverage).toMatchObject({ checked: 2, unavailable: 0, unsupported: 0 });
  expect(result.results).toHaveLength(1);
  const hit = result.results[0];
  expect(hit).toMatchObject({
    acceptanceId: accepted.accepted.id, workId: w.workId, attemptId: w.attemptId, status: "accepted",
    line: 2, excerpt: text, hash: sha(text),
  });
  expect(text.slice(required(hit.match).start, required(hit.match).end)).toBe("A17");
  expect(JSON.stringify(hit)).not.toMatch(/releaseId|private review|manifest|resources/);
  expect((await adopted("A17", { substring: true })).results).toHaveLength(2);
  expect((await adopted("A17", { projectId: second.id })).results).toEqual([]);
  expect((await adopted("private review")).results).toEqual([]);
  expect((await originals("A17")).results).toEqual([]);
  const { releaseId } = await publish(accepted);
  for (const projectId of [first.id, second.id]) {
    const page = await originals("门店金额", { projectId });
    expect(page.results).toMatchObject([{ releaseId, ref: hit.ref, line: 2, status: "current" }]);
    expect(page.results[0]).not.toHaveProperty("acceptanceId");
    expect(required(page.coverage).checked).toBe(1);
  }
  expect(ledger()).toBe(reads);
  expect((await inspectResult(hit)).text).toBe(text);
  expect(ledger()).toBe(reads + 1);
  for (const actor of [builder, lead, reviewer]) {
    for (const collection of ["shared", "accepted"]) {
      await expect(call("work_results", { field: "content", query: "A17", collection }, actor))
        .rejects.toMatchObject({ status: 403 });
    }
    await expect(call("work_releases", { roomId, query: "A17" }, actor)).rejects.toThrow();
    await expect(call("work_open", { workId: w.workId, attemptId: w.attemptId, acceptanceId: hit.acceptanceId, ref: hit.ref }, actor)).rejects.toThrow();
  }
  await expect(inspectResult({ ...hit, acceptanceId: neighbor.accepted.id })).rejects.toThrow();
  await expect(inspectResult({ ...hit, releaseId })).rejects.toThrow();
  expect((await releaseList()).map(r => r.releaseId)).toEqual([releaseId]);
  expect(rt.store.provenance.prior(lead, 1)).toEqual([]);
  await call("work_withdraw", { releaseId });
  expect((await originals("A17")).results).toEqual([]);
  expect((await adopted("A17")).results).toHaveLength(1);
  expect((await inspectResult(hit)).text).toBe(text);
  expect(rt.bus.deliveries).toHaveLength(before);
  await expect(adopted("  ")).rejects.toThrow("query_required");
});

it("follows adoption, not a file label, a later revision or the contents of the same result in other grants", async () => {
  const data = "İ😀".repeat(5600) + "\n最后一行 AZ7219 and 541.08";
  const file = storeArtifact(rt, {
    content: Buffer.from(data), name: "evidence.txt", mime: "text/plain",
    sender: rt.bus.sessions.get(builder)!, conversationId: originalRoom,
  });
  const w = await start(builder, [], originalRoom);
  await submit(w, builder, { text: "caption-Q885", kind: "file", artifactId: file.id });
  const input = { ...w, ref: required((await get(w.workId)).steps[0].attempt?.items)[0].ref };
  const page = (offset: number) => call("work_open", { workId: w.workId, attemptId: w.attemptId, ref: input.ref, offset });
  let offset: number | null = 0;
  while (offset !== null) offset = (await page(offset)).nextOffset;
  const accepted = await accept(w.workId);
  const a = await publish(accepted, [lead], true);
  const b = await publish(accepted, [reviewer]);
  const prior = rt.store.reads.forWork(w.workId);
  const hit = (await adopted("az7219")).results[0];
  expect(hit).toMatchObject({ name: file.originalName, line: 2, fileBytes: file.byteSize });
  expect(data.slice(required(hit.match).start, required(hit.match).end)).toEqual("AZ7219");
  expect((await originals("az7219")).results).toHaveLength(2);
  expect((await originals("caption-Q885")).results).toEqual([]);
  expect((await directory({ query: "evidence" })).results).toHaveLength(2);
  expect(rt.store.reads.forWork(w.workId)).toEqual(prior);
  const first = await inspectResult(hit);
  expect(first.nextOffset).toBeGreaterThan(0);
  await restart();
  expect((await adopted("AZ7219")).results[0].acceptanceId).toBe(hit.acceptanceId);
  await replaceContract(accepted);
  await expect(inspectResult(hit, required(first.nextOffset))).rejects.toThrow();
  expect((await adopted("az7219")).results).toEqual([]);
  const older = await originals("AZ7219", { status: "supported" });
  expect(older.results).toMatchObject([{ releaseId: a.releaseId, workRevision: 1 }]);
  expect(JSON.stringify(older)).not.toContain(b.releaseId);
  expect((await inspectResult(older.results[0])).contentHash).toBe(sha(data));
  writeFileSync(file.storageKey, "changed AZ7219");
  expect(await originals("AZ7219")).toMatchObject({ results: [], coverage: { unavailable: 1, checked: 0 } });
  await expect(inspectResult(older.results[0])).rejects.toThrow();
  await call("work_withdraw", { releaseId: a.releaseId });
  expect((await originals("AZ7219")).results).toEqual([]);
});

it("removes suspended downstream items from search without hiding an independent result", async () => {
  const w = await approved({ text: "first" });
  const link = await publish(w);
  const independent = await approved({ text: "R17 control" });
  const downstream = await start(reviewer, [{ releaseId: link.releaseId }]);
  await get(downstream.workId, reviewer);
  await submit(downstream, reviewer, { text: "R17 dependent" }, [link.releaseId]);
  await accept(downstream.workId);
  const both = (await adopted("R17")).results;
  expect(both).toHaveLength(2);
  await call("work_withdraw", { releaseId: link.releaseId });
  const visible = (await adopted("R17")).results;
  expect(visible).toMatchObject([{ workId: independent.workId }]);
  await expect(inspectResult(required(both.find(r => r.workId === downstream.workId)))).rejects.toThrow();
  expect((await inspectResult(visible[0])).text).toBe("R17 control");
});

it("matches report log bytes and never substitutes a result name, caption, objective or acceptance note", async () => {
  const w = await approved({
    kind: "report", text: "verify", report: {
      outcome: "passed", checker: "ci", testedVersion: "v9", environment: "mac", checkerVersion: "1",
      log: "核对通过\n门店编号 S834 已关闭。",
    },
  });
  const { releaseId } = await publish(w);
  const [hit] = (await originals("S834")).results;
  expect(hit).toMatchObject({ releaseId, kind: "report", line: 1 });
  const { text } = await inspectResult(hit);
  expect(required(text).slice(required(hit.match).start, required(hit.match).end)).toBe("S834");
  expect(JSON.parse(required(text)).report.log).toContain("S834");
  expect((await originals(w.objective)).results).toEqual([]);
  expect((await originals("contract")).results).toEqual([]);
  expect((await originals("private review")).results).toEqual([]);
});

it("pins each result page to the query, project and effective acceptance or share, including after restart", async () => {
  const items = [];
  for (let i = 0; i < 21; i++) {
    const w = await approved({ text: "R943 合同 " + i });
    items.push(await publish(w));
  }
  const project = await call("project_set", { title: "Contracts", sources: [originalRoom] });
  const shared = await originals("R943");
  const accepted = await adopted("R943");
  for (const page of [shared, accepted]) {
    expect(page.results).toHaveLength(20);
    expect(required(page.coverage).checked).toBe(20);
    expect(page.nextCursor).toBeTruthy();
  }
  await restart();
  const cursor = shared.nextCursor;
  const tail = await originals("R943", { cursor });
  expect(tail.results).toHaveLength(1);
  expect(tail.nextCursor).toBeNull();
  expect(new Set([...shared.results, ...tail.results].map(r => r.releaseId))).toEqual(new Set(items.map(r => r.releaseId)));
  await expect(originals("合同", { cursor })).rejects.toThrow("stale_cursor");
  await expect(originals("R943", { cursor, projectId: project.id })).rejects.toThrow("stale_cursor");
  await expect(adopted("R943", { cursor })).rejects.toThrow("stale_cursor");
  await call("work_withdraw", { releaseId: shared.results[2].releaseId });
  await expect(originals("R943", { cursor })).rejects.toThrow("stale_cursor");
  const rest = await adopted("R943", { cursor: accepted.nextCursor });
  expect(rest.results).toHaveLength(1);
  expect((await inspectResult(rest.results[0])).text).toContain("合同");
});

it("can resume past a full scan with no match without opening, publishing, or counting unsupported documents", async () => {
  const text = "Balance M73 settled";
  await approved({ text });
  const content = Buffer.alloc(8 * 1024 * 1024, 0);
  const file = storeArtifact(rt, { content, name: "opaque.dat", mime: "application/octet-stream",
    conversationId: originalRoom, sender: rt.bus.sessions.get(builder)! });
  const w = await start(builder, [], originalRoom);
  await submit(w, builder, { text: "M73", kind: "file", artifactId: file.id });
  const ref = required((await get(w.workId)).steps[0].attempt?.items)[0].ref;
  let offset: number | null = 0;
  while (offset !== null)
    offset = (await call("work_open", { workId: w.workId, attemptId: w.attemptId, ref, offset })).nextOffset;
  await accept(w.workId);
  const before = rt.store.reads.forWork(w.workId);
  const first = await adopted("M73");
  expect(first).toMatchObject({ results: [], coverage: { checked: 0, unsupported: 1, unavailable: 0 } });
  expect(first.nextCursor).toBeTruthy();
  const tail = await adopted("M73", { cursor: first.nextCursor });
  expect(tail.results).toMatchObject([{ excerpt: text }]);
  expect(tail.nextCursor).toBeNull();
  expect(rt.store.reads.forWork(w.workId)).toEqual(before);
  expect((await directory()).results).toEqual([]);
}, 12000);

it.each([true, false])("reuses only the source check across grants within a read (message bound: %s)", async bound => {
  const makeSource = async () => {
    if (!bound) return approved();
    const { message } = await rt.bus.send({
      conversationId: originalRoom, senderId: "user", target: { kind: "participant", id: "p_builder" },
      text: "Exact refund rule", idempotencyKey: "source",
    });
    const row = await start(builder, [{ messageId: message.id, revision: 1 }], originalRoom);
    const source = required((await get(row.workId, builder)).steps[0].attempt).inputs[0];
    await submit(row, builder, { text: "Current rule" }, [source.ref]);
    return accept(row.workId);
  };
  const w = await makeSource();
  const a = await publish(w, [lead]);
  const b = await publish(w, [reviewer]);
  const before = rt.store.reads.forWork(w.workId, 0);
  const deliveries = rt.bus.deliveries.length;
  const current = vi.spyOn(rt.modules, "current");
  const browse = async () => {
    current.mockClear();
    const page = await directory();
    const checks = current.mock.calls.filter(([room, binding]) => room === originalRoom && binding.sessionId === builder);
    expect(checks).toHaveLength(1);
    return Object.fromEntries(page.results.map(row =>
      [required(row.releaseId), [row.status, row.availableReaders]],
    ));
  };
  const released = { [a.releaseId]: ["current", [lead]], [b.releaseId]: ["current", [reviewer]] };
  try {
    expect(await browse()).toEqual(released);
    await rt.bus.setCommunicationEnabled(builder, false);
    expect(await browse()).toEqual(bound
      ? { [a.releaseId]: ["unavailable", []], [b.releaseId]: ["unavailable", []] }
      : released);
    expect((await directory({ collection: "accepted" })).results).toHaveLength(bound ? 0 : 1);
    await rt.bus.setCommunicationEnabled(builder, true);
    expect(await browse()).toEqual(released);
    await call("work_withdraw", { releaseId: a.releaseId });
    expect(await browse()).toEqual({ ...released, [a.releaseId]: ["withdrawn", []] });
    expect(await releaseList()).toEqual([]);
    expect(rt.store.reads.forWork(w.workId, 0)).toEqual(before);
    expect(rt.bus.deliveries.length).toBe(deliveries);
  } finally {
    current.mockRestore();
  }
});

it("ranks authorized report originals and preserves the ability to reopen their exact bytes", async () => {
  for (const id of ["S834", "S8340"]) {
    const w = await approved({ kind: "report", text: "unrelated", report: {
      outcome: "passed", checker: "ci", testedVersion: "v9", environment: "mac", checkerVersion: "1",
      log: "核对通过\n门店编号 " + id + " 已关闭。",
    } });
    await publish(w);
  }
  for (const source of [originals, adopted]) {
    const page = await source("S834", { ranked: true });
    expect(page.ranking?.engine).toMatch(/bm25/);
    expect(page.results).toHaveLength(1);
    const [hit] = page.results;
    const { text } = await inspectResult(hit);
    if (!("startByte" in hit)) throw Error("missing ranked location");
    expect(Buffer.from(required(text)).subarray(hit.startByte, hit.startByte + 4).toString()).toBe("S834");
  }
});
