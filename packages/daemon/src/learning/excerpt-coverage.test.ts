import { it, expect, vi } from "vitest";
import {
  roomId, builder, reviewer, rt, call, overview, configure, get, def, grant, propose, decide, query,
  restart, assignedWork, readStep, approvedExcerpt,
} from "../../__tests__/fixtures/learning.js";

it("a local suggestion keeps the user's correction and exception together across approval and sharing", async () => {
  let time = Date.now();
  vi.spyOn(Date, "now").mockImplementation(() => time);
  await configure();
  const body = "R91\n旧版约定必须在周五发布。\n更正：仅测试环境允许发布，生产环境禁止。\n签发号 M381。";
  const m = await def(body);
  const first = await grant(m);
  const second = await grant(m, reviewer);
  await call("memory_curate", { grants: [first] });
  time += 3000;
  await rt.modules.tick();
  const out = await overview();
  expect(out.versions).toHaveLength(1);
  const v = out.versions[0];
  expect(v).toMatchObject({ topic: "R91", content: body, status: "candidate", kind: "note" });
  expect(await query(builder, {})).toHaveLength(0);
  await decide(v.id);
  const personal = await query(builder, { query: "M381" });
  expect(personal[0]).toMatchObject({ content: body, appliesTo: "session" });
  expect(await query(reviewer, {})).toHaveLength(0);
  const team = await call("memory_share", { version: v.id, hash: v.hash, roomId, grants: [first, second] });
  expect(await query(reviewer)).toHaveLength(0);
  await decide(team.id);
  expect((await query(reviewer))[0]).toMatchObject({ topic: "R91", content: body, appliesTo: "room" });
  await call("context_revoke", { grantId: second });
  expect(await query(reviewer)).toHaveLength(0);
  expect(await query(builder, {})).toHaveLength(1);
});

it("long suggestions show their limits and require complete source coverage before adoption", async () => {
  let time = Date.now();
  vi.spyOn(Date, "now").mockImplementation(() => time);
  await configure();
  const body =
    "R92\nMust verify the settlement date.\n" +
    "🚀".repeat(1200) +
    " MIDDLE-EXCEPTION " +
    "材料".repeat(1700) +
    "\nFinal exception: hold any local test. X711";
  const grantId = await grant(await def(body));
  await call("memory_curate", { grants: [grantId] });
  time += 2000;
  await rt.modules.tick();
  const v = (await overview()).versions[0];
  expect(v.content).toContain("X711");
  expect(v.content).not.toContain("MIDDLE-EXCEPTION");
  expect(v.content).not.toMatch(/[\ud800-\udfff]/u);
  expect(v.content.length).toBeLessThanOrEqual(1500);
  expect(v).toMatchObject({ partialQuote: true, qualified: false });
  await expect(decide(v.id)).rejects.toThrow("unqualified_candidate");
  const tail = await call("learning_source", { grantId, offset: 4100 });
  expect(tail.nextOffset).toBe(null);
  await call("learning_source", { grantId, offset: 0 });
  restart();
  await expect(decide(v.id)).rejects.toThrow("unqualified_candidate");
  await call("learning_source", { grantId, offset: 4096 });
  expect((await get(v.id)).qualified).toBe(true);
  expect(await query(builder, {})).toHaveLength(0);
  await decide(v.id);
  const hit = (await query(builder, { query: "R92" }))[0];
  expect(hit).toMatchObject({ partialQuote: true, content: v.content, readWith: "keelbay_read" });
  expect((await call("read", { ref: hit.refs[0] }, builder)).text).toBe(body);
  await call("context_revoke", { grantId });
  expect(await query(builder, {})).toHaveLength(0);
  expect((await get(v.id)).content).toBeUndefined();
});

it("room copies of an excerpt carry the same limits into matching work and withdraw with the source", async () => {
  const { copy, first, second, readerRef, body } = await approvedExcerpt();
  const start = (objective: string) =>
    call("work_start", {
      roomId,
      assignee: reviewer,
      objective,
      effect: "local",
      requiredItems: ["result"],
      idempotencyKey: objective,
    });
  const related = await start("Check CN-28");
  const other = await start("Check CN-280");
  const step = async (w: any) => (await call("work_get", { workId: w.workId }, reviewer)).steps[0];
  expect((await step(other)).resources).toBeUndefined();
  const assigned = await step(related);
  expect(assigned.resourceNotice).toContain("partialQuote");
  const resource = assigned.resources[0];
  expect(resource).toMatchObject({ partialQuote: true, version: copy.id, appliesTo: "room" });
  expect(resource.content).not.toContain("ZX-213");
  expect(resource.refs[0]).not.toBe(readerRef);
  await expect(call("read", { ref: readerRef }, reviewer)).rejects.toThrow();
  const submit = (text: string) =>
    call(
      "work_submit",
      {
        workId: related.workId,
        attemptId: related.attemptId,
        items: [{ name: "result", text }],
        usedResources: [copy.id],
        idempotencyKey: "report",
      },
      reviewer,
    );
  await expect(submit("No exceptions")).rejects.toThrow("incomplete_original");
  const evidence = async () => (await call("work_evidence", { workId: related.workId })).attempts[0];
  expect((await evidence()).consumption).toBeUndefined();
  expect((await evidence()).originals).toEqual([{ version: copy.id, coverage: "none" }]);
  const standalone = (await query(reviewer))[0].refs[0];
  expect((await call("read", { ref: standalone }, reviewer)).text).toBe(body);
  const concurrent = await start("Also check CN-28");
  const sibling = (await step(concurrent)).resources[0].refs[0];
  expect((await call("read", { ref: sibling }, reviewer)).text).toBe(body);
  await expect(submit("Other work")).rejects.toThrow("incomplete_original");
  const ref = resource.refs[0];
  expect(ref).toMatch(/^quote:[a-f0-9]{64}$/);
  expect(ref).not.toBe(standalone);
  expect(ref).not.toBe(sibling);
  await expect(call("read", { ref }, builder)).rejects.toThrow();
  expect(() =>
    rt.modules.call(reviewer, "keelbay_read", { ref }, undefined, undefined, { id: "reader", mayResume: true }),
  ).toThrow("unavailable");
  expect(() =>
    rt.modules.call(reviewer, "keelbay_read", { ref }, undefined, { id: "another", assignment: concurrent.attemptId }),
  ).toThrow("turn_assignment_required");
  expect(() => rt.modules.call(reviewer, "keelbay_read", { ref }, undefined, { id: "dm" })).toThrow(
    "turn_assignment_required",
  );
  expect((await call("read", { ref, offset: body.length }, reviewer)).text).toBe("");
  expect((await evidence()).originals[0].coverage).toBe("none");
  expect((await call("read", { ref, offset: 5 }, reviewer)).text).toBe(body.slice(5));
  restart(["communication", "context", "work"]);
  await expect(call("read", { ref }, reviewer)).rejects.toThrow();
  await expect(submit("While disabled")).rejects.toThrow();
  restart();
  expect((await evidence()).originals).toEqual([{ version: copy.id, coverage: "partial" }]);
  await expect(submit("Only tail")).rejects.toThrow("incomplete_original");
  expect((await step(related)).resources[0].refs[0]).toBe(ref);
  const full = await call("read", { ref }, reviewer);
  expect(full).toMatchObject({ ref, text: body });
  expect(JSON.stringify(full)).not.toContain(second);
  expect((await evidence()).originals).toEqual([{ version: copy.id, coverage: "complete" }]);
  for (const value of [ref, standalone, second])
    await expect(submit("Source: " + value)).rejects.toThrow("private_source_ref");
  expect((await evidence()).consumption).toBeUndefined();
  await submit("ZX-213");
  await submit("ZX-213");
  await expect(call("read", { ref }, reviewer)).rejects.toThrow();
  await call("work_get", { workId: related.workId });
  await call("work_accept", {
    workId: related.workId,
    attemptIds: [related.attemptId],
    expectedRevision: 1,
    idempotencyKey: "adopt",
    note: "Matches the exception",
  });
  await call("context_revoke", { grantId: first });
  restart();
  await expect(call("read", { ref: sibling }, reviewer)).rejects.toThrow();
  expect((await call("work_evidence", { workId: related.workId })).acceptances[0].status).toBe("suspended");
  expect(await query(reviewer)).toEqual([]);
});

it("a coordinator can verify coverage without receiving any work reader's original, grant or lookup handle", async () => {
  const { copy, first, second, body } = await approvedExcerpt();
  rt.modules.authorize({ expectedRevision: rt.modules.roomRevision(roomId), roomId, sessionId: builder, delegate: true, auto: true, accept: true });
  const { workId } = await call(
    "work_start",
    {
      roomId,
      assignee: reviewer,
      objective: "Check CN-28",
      requiredItems: ["check"],
      effect: "local",
      idempotencyKey: "coordinated",
    },
    builder,
  );
  const s = await readStep({ workId });
  const ref = s.resources[0].refs[0];
  expect((await call("read", { ref }, reviewer)).text).toBe(body);
  await call(
    "work_submit",
    {
      ...s.submission.arguments,
      items: [{ name: "check", text: "Approved exception" }],
      usedResources: [copy.id],
    },
    reviewer,
  );
  const audit = await call("work_evidence", { workId }, builder);
  expect(audit.attempts[0].originals).toEqual([{ version: copy.id, coverage: "complete" }]);
  expect(audit.reads).toEqual([]);
  for (const secret of [first, second, ref, "ZX-213"]) expect(JSON.stringify(audit)).not.toContain(secret);
  const history = await call("access_history", { type: "grant", id: second });
  expect(history.recipients.find((entry: any) => entry.actor === reviewer)).toMatchObject({ reads: 1 });
});

it("opening optional guidance never obliges the assignee to use it or to read the original", async () => {
  const { copy } = await approvedExcerpt();
  const w = await assignedWork("CN-28 availability");
  const s = await readStep(w);
  expect(s.resources[0].version).toBe(copy.id);
  await call(
    "work_submit",
    {
      ...s.submission.arguments,
      items: [{ name: "check", text: "No signed date needed for this status check" }],
    },
    reviewer,
  );
  const audit = (await call("work_evidence", { workId: w.workId })).attempts[0];
  expect(audit.originals[0].coverage).toBe("none");
  expect(audit.consumption.resources).toBeUndefined();
});

it("keeps search-only memory out of work without disabling approved lookups or reverting it on older clients", async () => {
  await configure({ memoryOnRequest: true });
  const g = await grant(await def("Use yuan"));
  const v = await propose([g]);
  await decide(v.id);
  const { workId, attemptId } = await call("work_start", {
    roomId, assignee: builder, effect: "local", objective: "Review refund", requiredItems: ["line"], idempotencyKey: "search-only",
  });
  const view = async () => (await call("work_get", { workId }, builder)).steps[0];
  await configure({ dailySteps: 7 });
  restart();
  expect((await overview()).policy.memoryOnRequest).toBe(true);
  expect((await view()).resources).toBeUndefined();
  expect((await overview()).supplies).toHaveLength(0);
  const search = () => call("memory_search", { query: "refund", workId, attemptId }, builder);
  expect((await search()).entries[0].version).toBe(v.id);
  expect((await overview()).supplies.map((r: {via:string}) => r.via)).toEqual(["memory_search"]);
  await configure({ memoryOnRequest: false });
  expect((await view()).resources[0].version).toBe(v.id);
  await call("context_revoke", { grantId: g });
  expect((await search()).entries).toHaveLength(0);
  expect((await view()).resources).toBeUndefined();
});
