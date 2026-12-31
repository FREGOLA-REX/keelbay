import { it, expect, vi } from "vitest";
import { DatabaseSync } from "node:sqlite";
import {
  roomId, builder, reviewer, lead, rt, call, overview, configure, get, def, grant, propose,
  decide, query, restart,
} from "../../__tests__/fixtures/learning.js";

it("A10: normal reads never grant Learn, Propose or Adopt and derived text is absent from audit logs", async () => {
  const m = await def("Owner decision confidential CY-1");
  const view = await grant(m, builder, false);
  expect((await call("search", { query: "CY-1", handoffId: view }, builder)).matches).toHaveLength(1);
  await expect(propose([view])).rejects.toThrow("learning_source_unavailable");
  await configure();
  await expect(call("memory_curate", { grants: [view] })).rejects.toThrow("learning_source_unavailable");
  await expect(propose([view])).rejects.toThrow("learning_source_unavailable");
  await expect(call("asset_decide", {}, builder)).rejects.toThrow("purpose_denied");
  expect((await overview()).versions).toEqual([]);
  expect((await overview()).jobs).toEqual([]);
  expect(JSON.stringify(rt.bus.events)).not.toContain("CY-1");
});

it("source intersections, explicit user approval, per-room bounds and read-time membership checks", async () => {
  await configure();
  const m1 = await def("Amount in yuan"),
    m2 = await def("Two decimal places");
  const a = await grant(m1),
    b = await grant(m1, reviewer),
    c = await grant(m2);
  await expect(propose([a, b, c])).rejects.toThrow("incomplete_share");
  const d = await grant(m2, reviewer);
  const v = await propose([a, b, c, d]);
  expect(await query()).toEqual([]);
  await expect(
    call("asset_decide", {
      assetId: v.assetId,
      version: v.id,
      action: "adopt",
      hash: "wrong",
      reason: "test",
      expectedRevision: v.revision,
    }),
  ).rejects.toThrow("stale_revision");
  await decide(v.id);
  expect(await query(lead)).toEqual([]);
  expect(await query(builder, {})).toEqual([]);
  expect(await query(reviewer, { roomId: "another" })).toEqual([]);
  const [picked] = await query();
  expect(picked.content).toContain("decimal yuan");
  expect(picked.refs).toHaveLength(2);
  const originals = await Promise.all(
    picked.refs.map(async (ref: string) => (await call("read", { ref }, builder)).text),
  );
  expect(originals.sort()).toEqual(["Amount in yuan", "Two decimal places"]);
  await expect(call("read", { ref: picked.refs[0] }, lead)).rejects.toThrow("unavailable");
  expect((await query(reviewer))[0].hash).toBe(v.hash);
  await rt.bus.leaveRoom({ conversationId: roomId, participantId: "p_reviewer" });
  await rt.bus.joinRoom({ conversationId: roomId, participantId: "p_reviewer" });
  expect(await query(reviewer)).toEqual([]);
  expect((await get(v.id)).active).toBe(false);
});

it("opens a shared original once per read while rechecking every reader and revision", async () => {
  await configure();
  const m = await def("Use decimal yuan");
  const a = await grant(m);
  const b = await grant(m, reviewer);
  const v = await propose([a, b]);
  await decide(v.id);
  const opened = vi.spyOn(rt.bus, "getMessage");
  try {
    for (const actor of [builder, reviewer]) {
      expect((await query(actor))[0].hash).toBe(v.hash);
      expect(opened.mock.calls.filter(([id]) => id === m.id)).toHaveLength(1);
      opened.mockClear();
    }
    await rt.bus.reviseMessage({ messageId: m.id, actorId: "user", text: "Use integer cents" });
    expect(await query(builder)).toEqual([]);
    expect(await query(reviewer)).toEqual([]);
    expect((await get(v.id)).active).toBe(false);
  } finally {
    opened.mockRestore();
  }
});

it("A09: transitive withdrawal including a paraphrase, independent control survives, tombstones survive restart", async () => {
  await configure();
  const root = await grant(await def("Use yuan for refund"));
  const a = await propose([root]);
  await decide(a.id);
  const control = await propose([await grant(await def("Do not touch login"))], {
    topic: "login",
    content: "Login flow remains unchanged",
  });
  await decide(control.id);
  const [first] = await (async () => (await call("memory_search", { query: "refund", roomId }, builder)).entries)();
  expect(first.version).toBe(a.id);
  await new Promise((r) => setTimeout(r, 5));
  const echo = await def("The external value is expressed in yuan", "p_builder");
  const derived = await grant(echo);
  const b = await propose([derived], { topic: "currency", kind: "note", content: "Decimal units for API currency" });
  expect(b.parents).toEqual([a.id]);
  await decide(b.id);
  expect((await query()).map((x: any) => x.topic).sort()).toEqual(["currency", "login", "refund"]);
  expect((await call("asset_impact", { type: "grant", id: root })).sort()).toEqual([a.id, b.id].sort());
  const before = await overview();
  const db = new DatabaseSync(rt.paths.db);
  try {
    db.exec(
      "CREATE TRIGGER prevent_revoke BEFORE INSERT ON module_records WHEN NEW.scope='historyGrants' BEGIN SELECT RAISE(ABORT,'reject'); END",
    );
    await expect(call("context_revoke", { grantId: root })).rejects.toThrow("reject");
    expect((await overview()).epoch).toBe(before.epoch);
    db.exec("DROP TRIGGER prevent_revoke");
    await call("context_revoke", { grantId: root });
    expect((await overview()).epoch).toBeGreaterThan(before.epoch);
    expect((await query()).map((x: any) => x.topic)).toEqual(["login"]);
    expect((await call("search", { roomId, query: "external value" }, builder)).matches).toHaveLength(0);
    expect((await get(b.id)).content).toBeUndefined();
    await rt.modules.tick();
    await rt.modules.tick();
    const stored = JSON.stringify(db.prepare("SELECT json FROM module_records WHERE scope='learning.assets'").all());
    expect(stored).not.toContain("Decimal units");
    expect(stored).not.toContain("decimal yuan");
  } finally {
    db.close();
  }
  restart();
  expect((await query()).map((x: any) => x.topic)).toEqual(["login"]);
  expect((await overview()).supplies.some((m: any) => m.version === a.id)).toBe(true);
});

it("passive workspace and room refresh allow a queued memory to run after the foreground goes idle", async () => {
  let time = Date.now();
  vi.spyOn(Date, "now").mockImplementation(() => time);
  await configure();
  const source = await grant(await def("Use decimal yuan for refunds"));
  const job = await call("memory_curate", { grants: [source] });
  const refresh = () => Promise.all([
    call("context_overview"), call("work_overview"), call("work_overview", { roomId }), overview(),
  ]);
  time += 700;
  await refresh();
  await rt.modules.tick();
  expect((await overview()).constraint.reason).toBe("foreground");
  time += 500;
  await refresh();
  await rt.modules.tick();
  const out = await overview();
  expect(out.spent).toBe(1);
  expect(out.jobs[0]).toMatchObject({ id: job.id, cursor: 1 });
  expect(out.versions[0]).toMatchObject({ content: "Use decimal yuan for refunds", status: "candidate" });
  expect(await query()).toEqual([]);
  expect((await overview()).constraint.reason).toBe("foreground");
});

it("background checkpoints yield to live work, survive recovery, enforce the daily cap and recheck the remaining sources", async () => {
  let time = Date.now();
  vi.spyOn(Date, "now").mockImplementation(() => time);
  await configure({ dailySteps: 1 });
  const one = await grant(await def("Decision: currency")),
    two = await grant(await def("Must support decimals"));
  const job = await call("memory_curate", { grants: [one, two] });
  await rt.modules.tick();
  expect((await overview()).constraint.reason).toBe("foreground");
  expect((await overview()).spent).toBe(0);
  await rt.bus.reportExecution(builder, "running");
  time += 3000;
  await rt.modules.tick();
  expect((await overview()).constraint.reason).toBe("assignment");
  await rt.bus.reportExecution(builder, "idle");
  await rt.modules.tick();
  let out = await overview();
  expect(out.spent).toBe(1);
  expect(out.jobs[0]).toMatchObject({ id: job.id, state: "queued", cursor: 1 });
  expect(out.versions[0]).toMatchObject({ content: "Decision: currency", status: "candidate" });
  restart();
  await rt.modules.tick();
  out = await overview();
  expect(out.constraint.reason).toBe("daily_budget");
  expect(out.versions).toHaveLength(1);
  await call("context_revoke", { grantId: two });
  time += 86400000;
  await rt.modules.tick();
  out = await overview();
  expect(out.spent).toBe(0);
  expect(out.jobs[0].state).toBe("cancelled");
  expect(out.versions).toHaveLength(1);
  expect(out.externalCalls).toBe(0);
  expect(await query()).toHaveLength(0);
});

it("memory attaches only to matching actual work reads, preserves distinct declarations and refuses stale propagation", async () => {
  await configure();
  const id = await grant(await def("Use yuan"));
  const m = await propose([id], { kind: "fact" });
  await decide(m.id);
  const start = (objective: string, assignee = builder) =>
    call("work_start", {
      roomId,
      assignee,
      objective,
      requiredItems: ["check"],
      effect: "local",
      idempotencyKey: objective + assignee,
    });
  const work = await start("Review refund policy");
  const unrelated = await start("Check login");
  const other = await start("Review refund policy", lead);
  const assigned = async (w: any, actor = builder) => (await call("work_get", { workId: w.workId }, actor)).steps[0];
  expect((await assigned(other, lead)).resources).toBeUndefined();
  expect((await assigned(unrelated)).resources).toBeUndefined();
  expect((await overview()).supplies).toHaveLength(0);
  const supplied = await assigned(work);
  expect(supplied).toMatchObject({
    status: "assignment_sent",
    delivery: { state: "submitted" },
    submission: { state: "result_required", next: "keelbay_work_submit" },
  });
  expect(supplied.resources[0]).toMatchObject({ adoption: "owner_approved", appliesTo: "room" });
  expect(supplied.resources[0].content).toContain("decimal yuan");
  expect(supplied.resources[0].readWith).toBe("keelbay_read");
  expect(supplied.resourceNotice).toContain("keelbay_read({ref})");
  const receipt = (await overview()).supplies[0];
  expect(receipt).toMatchObject({
    actor: builder,
    workId: work.workId,
    attemptId: work.attemptId,
    version: m.id,
    via: "work_get",
  });
  const returnResult = (w: any) =>
    call(
      "work_submit",
      {
        workId: w.workId,
        attemptId: w.attemptId,
        items: [{ name: "check", text: "Used yuan for 38.50" }],
        usedResources: [m.id],
        idempotencyKey: w.attemptId,
      },
      builder,
    );
  await expect(returnResult(unrelated)).rejects.toThrow("resource_not_supplied");
  await returnResult(work);
  expect((await call("work_evidence", { workId: work.workId })).attempts[0].consumption.resources).toEqual([m.id]);
  await call("work_get", { workId: work.workId });
  await call("work_accept", {
    workId: work.workId,
    attemptIds: [work.attemptId],
    expectedRevision: 1,
    idempotencyKey: "adopt",
    note: "verified",
  });
  expect((await call("work_get", { workId: work.workId })).state).toBe("completed");
  await call("context_revoke", { grantId: id });
  const history = (await call("work_evidence", { workId: work.workId })).acceptances;
  expect(history[0].status).toBe("suspended");
  const after = await assigned(work);
  expect(after.status).toBe("stale");
  expect(after.attempt).toBeUndefined();
  expect((await assigned(unrelated)).attempt.id).toBe(unrelated.attemptId);
});

it("independent switches, disputed and superseded memories, rollback and changed source revision", async () => {
  await configure();
  const orig = await def("Contract v1"),
    g = await grant(orig);
  const a = await propose([g]);
  await decide(a.id);
  const contender = await propose([g], { content: "Use cents" });
  expect((await get(contender.id)).conflict).toBe(true);
  const other = await propose([g], { topic: "REFUND", scope: { kind: "session", id: builder } });
  expect((await get(other.id)).conflict).toBe(false);
  const same = await propose([g], { topic: "REFUND" });
  expect((await get(same.id)).conflict).toBe(true);
  await expect(decide(contender.id)).rejects.toThrow("conflicting_asset");
  const b = await propose([g], {
    content: "Use yuan to 2 decimals",
    assetId: a.assetId,
    expectedRevision: (await get(a.id)).revision,
  });
  await decide(b.id);
  expect((await query())[0].version).toBe(b.id);
  await decide(a.id, "rollback");
  expect((await query())[0].version).toBe(a.id);
  await configure({ enabled: [] });
  await expect(query()).rejects.toThrow("purpose_denied");
  await configure();
  restart(["context", "communication", "work"]);
  await expect(query()).rejects.toThrow("module_unavailable");
  restart();
  expect((await query())[0].version).toBe(a.id);
  await rt.bus.reviseMessage({ messageId: orig.id, text: "Contract v2", actorId: "user" });
  expect(await query()).toEqual([]);
  expect((await get(a.id)).supported).toBe(false);
});

it("a personal memory can enter a room only as an independently reviewed version with complete source permissions", async () => {
  await configure();
  const source = await def("Amount scale"),
    unrelated = await def("Other record");
  const first = await grant(source),
    other = await grant(unrelated, reviewer);
  const personal = await propose([first], { scope: { kind: "session", id: builder } });
  await decide(personal.id);
  const share = (second: string, actor = "user") =>
    call("memory_share", { version: personal.id, hash: personal.hash, roomId, grants: [first, second] }, actor);
  await expect(share(other)).rejects.toThrow("incomplete_share");
  const permitted = await grant(source, reviewer);
  await expect(share(permitted, lead)).rejects.toThrow("purpose_denied");
  const candidate = await share(permitted);
  expect(candidate.parents).toEqual([personal.id]);
  expect(await query(reviewer)).toHaveLength(0);
  await decide(candidate.id);
  expect((await query(reviewer))[0].version).toBe(candidate.id);
  expect(await query(reviewer, {})).toHaveLength(0);
  expect(await query(lead)).toHaveLength(0);
  await decide(personal.id, "withdraw");
  expect(await query(reviewer)).toEqual([]);
});
