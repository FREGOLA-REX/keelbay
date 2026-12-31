import { it, expect, vi } from "vitest";
import {
  roomId, builder, reviewer, lead, scope, rt, call, overview, configure, get, def, grant, propose,
  decide, query, restart, contract, individual, proposalCases, evaluate, report, runJob, inspect,
  target, previewAgent, applyAgent, edition, createAgent, follow, assignedWork, readStep, asIds,
  approvedVersion,
} from "../../__tests__/fixtures/learning.js";

it("Agent identity: owner controlled, only supplies the recipient's own exact originals", async () => {
  await configure();
  const { v, original } = await approvedVersion();
  const before = await assignedWork("refund before sharing");
  const a = await createAgent(v.id);
  const op = follow(a);
  expect((await previewAgent(op)).targets[0].entries[0].status).toBe("permission");
  await expect(call("agent_overview", {}, reviewer)).rejects.toThrow("purpose_denied");
  expect(rt.modules.catalog(reviewer).tools.some((t) => t.name.startsWith("keelbay_agent_"))).toBe(false);
  await applyAgent(op);
  expect(await query(reviewer)).toEqual([]);
  const stale = await previewAgent(op);
  await grant(original, reviewer, false);
  expect((await previewAgent(op)).targets[0].entries[0].status).toBe("permission");
  const grantId = await grant(original, reviewer);
  await expect(applyAgent(op, stale.preview)).rejects.toThrow("preview_changed");
  expect(await query(reviewer)).toEqual([]);
  await applyAgent(op);
  expect((await readStep(before)).resources).toBeUndefined();
  const old = (await query())[0],
    copy = (await query(reviewer))[0];
  expect(copy.content).toBe(v.content);
  expect(copy.refs).not.toEqual(old.refs);
  expect((await call("read", { ref: copy.refs[0] }, reviewer)).text).toEqual("Decision Keep two decimals");
  await expect(call("read", { ref: old.refs[0] }, reviewer)).rejects.toThrow("unavailable");
  expect(await query(lead)).toEqual([]);
  const w = await assignedWork("Check refund amount");
  expect(asIds((await readStep(w)).resources)).toEqual([v.id]);
  await call(
    "work_submit",
    {
      workId: w.workId,
      attemptId: w.attemptId,
      items: [{ name: "check", text: "CNY 790.79" }],
      usedResources: [v.id],
      idempotencyKey: w.attemptId,
    },
    reviewer,
  );
  await call("work_get", { workId: w.workId });
  await call("work_accept", {
    workId: w.workId,
    attemptIds: [w.attemptId],
    expectedRevision: 1,
    idempotencyKey: "valid",
    note: "Checked",
  });
  expect((await call("work_get", { workId: w.workId })).state).toBe("completed");
  restart();
  expect(asIds(await query(reviewer))).toEqual([v.id]);
  await call("context_revoke", { grantId });
  expect(await query(reviewer)).toEqual([]);
  expect(asIds(await query())).toEqual([v.id]);
  expect((await call("work_evidence", { workId: w.workId })).acceptances[0].status).toBe("suspended");
  await grant(original, reviewer);
  await applyAgent(op);
  expect(asIds(await query(reviewer))).toEqual([v.id]);
  expect((await call("work_evidence", { workId: w.workId })).acceptances[0].status).toBe("suspended");
});
it("Agent identity: one compare-and-swap, in-flight reads stay pinned, forks roll back independently", async () => {
  await configure();
  const one = await approvedVersion(),
    a = await createAgent(one.v.id);
  await grant(one.original, reviewer);
  await grant(one.original, lead);
  await applyAgent(follow(a));
  const work = await assignedWork("refund locked");
  const two = await approvedVersion(one.v, "Convert cents, then round once");
  await grant(two.original, reviewer);
  expect(asIds(await query())).toEqual([one.v.id]);
  const adopt = { action: "adopt", ...target(builder), ...edition(a), versions: [two.v.id] };
  const competing = { ...adopt, ...target(reviewer), versions: [] };
  const pending = await previewAgent(competing);
  const next = await applyAgent(adopt);
  await expect(applyAgent(competing, pending.preview)).rejects.toThrow("stale_revision");
  const fork = await applyAgent({ action: "fork", ...edition(next), revision: 1, name: "Research", ...target(lead) });
  expect(asIds(await query(lead))).toEqual([one.v.id]);
  expect(asIds(await query(reviewer))).toEqual([two.v.id]);
  restart();
  expect(asIds((await readStep(work)).resources)).toEqual([one.v.id]);
  expect(asIds(await query(reviewer, { attemptId: work.attemptId, workId: work.workId }))).toEqual([one.v.id]);
  expect(asIds((await readStep(await assignedWork("refund after update"))).resources)).toEqual([two.v.id]);
  const other = await applyAgent({ action: "adopt", ...edition(fork), ...target(lead), versions: [] });
  expect(await query(lead)).toEqual([]);
  await applyAgent({ action: "restore", ...edition(other), revision: 1 });
  expect(asIds(await query(lead))).toEqual([one.v.id]);
  expect(asIds(await query(reviewer))).toEqual([two.v.id]);
  await call("context_revoke", { grantId: one.from });
  expect(await query(lead)).toEqual([]);
  expect((await readStep(work)).resources).toBeUndefined();
  expect(asIds(await query(reviewer))).toEqual([two.v.id]);
});

it("Agent identity: rerun Skill on independent target controls, live withdrawal of protected case", async () => {
  await configure({ enabled: ["individual"], dailySteps: 24 });
  const original = await def("Require two decimals for refunds");
  const from = await grant(original);
  await grant(original, lead);
  const v = await individual([from]);
  await evaluate(v, await proposalCases());
  await runJob(3);
  await decide(v.id);
  const a = await createAgent(v.id),
    op = follow(a, lead);
  expect((await previewAgent(op)).targets[0].entries[0].status).toBe("recheck");
  await applyAgent(op);
  await expect(inspect(v, { amount: 740 }, lead)).rejects.toThrow("unavailable");
  const cases = await proposalCases(lead, 23);
  const trial = await call("agent_recheck", { ...target(lead), version: v.id, cases });
  await runJob(3);
  expect((await report({ id: trial.version })).status).toBe("passed");
  expect((await previewAgent(op)).targets[0].entries[0].status).toBe("available");
  await applyAgent(op);
  expect((await inspect(v, { amount: 740 }, lead)).issues).toEqual(["amount: money"]);
  expect((await inspect(v, { amount: "7.40" }, lead)).verdict).toBe("pass");
  const w = await assignedWork("refund calculation", lead);
  expect(asIds((await readStep(w, lead)).resources)).toEqual([v.id]);
  await call("context_revoke", { grantId: cases[0] });
  await expect(inspect(v, { amount: 740 }, lead)).rejects.toThrow("unavailable");
  expect((await inspect(v, { amount: 740 })).verdict).toBe("flag");
});
it("Agent identity: detach ends all earlier pins, reconnect or disabled module never restores an old binding", async () => {
  await configure();
  const { v, original } = await approvedVersion(),
    a = await createAgent(v.id);
  await grant(original, reviewer);
  await applyAgent(follow(a));
  const w = await assignedWork("refund waiting");
  await expect(applyAgent({ action: "create", ...target(reviewer), name: "New", versions: [] })).rejects.toThrow(
    "already_bound",
  );
  await applyAgent({ action: "detach", ...edition(a), ...target(reviewer) });
  expect(await query(reviewer)).toEqual([]);
  await applyAgent(follow(a));
  expect((await readStep(w)).resources).toBeUndefined();
  restart(["context", "learning", "memory"]);
  expect(await query(reviewer)).toEqual([]);
  restart();
  expect(asIds(await query(reviewer))).toEqual([v.id]);
  rt.bus.rebindSession({ sessionId: reviewer, nativeIdentity: "new-conversation" });
  expect(await query(reviewer)).toEqual([]);
  await expect(previewAgent(follow(a))).rejects.toThrow("session_changed");
  expect((await call("agent_overview")).bindings.map((b: any) => b.sessionId)).toEqual([builder]);
});
it("Agent identity: a failure on the second session rolls back memory and SQLite", async () => {
  await configure();
  const { v, original } = await approvedVersion(),
    a = await createAgent(v.id);
  await grant(original, reviewer);
  await applyAgent(follow(a));
  const before = await call("agent_overview"),
    op = { action: "adopt", ...target(builder), ...edition(a), versions: [] };
  const write = rt.store.putRecord.bind(rt.store);
  const fault = vi.spyOn(rt.store, "putRecord").mockImplementation((tx, table, key, row) => {
    if (table === "agents.bindings" && key === reviewer) throw Error("rollback");
    return write(tx, table, key, row);
  });
  await expect(applyAgent(op)).rejects.toThrow("rollback");
  fault.mockRestore();
  expect(await call("agent_overview")).toEqual(before);
  restart();
  expect(await call("agent_overview")).toEqual(before);
});

it("Agent identity: a dormant session cannot silently come back on an obsolete edition", async () => {
  await configure();
  const { v, original } = await approvedVersion(),
    a = await createAgent(v.id);
  await grant(original, reviewer);
  await applyAgent(follow(a));
  await rt.bus.setCommunicationEnabled(reviewer, false);
  const next = await applyAgent({ action: "adopt", ...edition(a), ...target(builder), versions: [] });
  await rt.bus.setCommunicationEnabled(reviewer, true);
  expect(await query(reviewer)).toEqual([]);
  await applyAgent(follow(next));
  expect(await query(reviewer)).toEqual([]);
});
it("Agent identity: a revoked in-flight version cannot fall through to its successor on the original session", async () => {
  await configure();
  const one = await approvedVersion();
  await createAgent(one.v.id);
  const w = await assignedWork("refund in progress", builder);
  const two = await approvedVersion(one.v, "Keep cents separate");
  await call("context_revoke", { grantId: one.from });
  expect((await readStep(w, builder)).resources).toBeUndefined();
  expect((await get(two.v.id)).active).toBe(true);
});
it("Agent identity: inherited evidence can support a scoped derivative but not a wider grant", async () => {
  await configure();
  const { v, original } = await approvedVersion(),
    a = await createAgent(v.id);
  const grantId = await grant(original, reviewer);
  await applyAgent(follow(a));
  expect(asIds(await query(reviewer))).toEqual([v.id]);
  const echo = await def("Two decimals for yuan", "p_reviewer");
  const g = await grant(echo, reviewer);
  const draft = await propose([g], { kind: "note", topic: "rounding", content: "Round amounts only once" });
  expect(draft.parents).toHaveLength(1);
  await decide(draft.id);
  expect(asIds(await query(reviewer))).toContain(draft.id);
  await expect(propose([g], { scope: { kind: "workspace" }, kind: "note", topic: "all rooms" })).rejects.toThrow(
    "parent_unavailable",
  );
  await call("context_revoke", { grantId });
  expect(await query(reviewer)).toEqual([]);
  expect((await get(draft.id)).active).toBe(false);
});
it("Agent identity: inherited checks cannot cherry-pick away a failed protected case", async () => {
  await configure({ enabled: ["individual"], dailySteps: 24 });
  const original = await def("Require precision");
  const v = await individual([await grant(original)]);
  await grant(original, lead);
  await evaluate(v, await proposalCases());
  await runJob(3);
  await decide(v.id);
  const a = await createAgent(v.id),
    op = follow(a, lead);
  await applyAgent(op);
  const controls = await proposalCases(lead, 7);
  const loss = await grant(
    await def(JSON.stringify({ draft: JSON.stringify({ amount: "7" }), expected: "pass", protected: true })),
    lead,
  );
  const replay = (cases: string[]) => call("agent_recheck", { ...target(lead), version: v.id, cases });
  const bad = await replay([...controls, loss]);
  await runJob(4);
  expect((await report({ id: bad.version })).status).toBe("failed");
  const replacement = await proposalCases(lead, 14);
  await expect(replay(replacement)).rejects.toThrow("protected_case_missing");
});

it("Agent identity: native turn credentials pin the active edition, and follow-up tools cannot choose another binding", async () => {
  await configure();
  const { v, original } = await approvedVersion();
  const a = await createAgent(v.id);
  await grant(original, reviewer);
  await applyAgent(follow(a));
  const { message } = await rt.bus.send({
    senderId: "user",
    conversationId: roomId,
    target: { kind: "participant", id: "p_reviewer" },
    text: "refund",
    idempotencyKey: "bound-request",
  });
  const id = rt.bus.deliveriesForMessage(message.id)[0]!.submissionId!;
  rt.bindings.startTurn(rt.bus.sessions.get(reviewer)!, id, undefined, undefined, rt.modules.agentPin(reviewer));
  const origin = { id, messageId: message.id, agentPin: rt.bindings.agentPin(id) };
  await applyAgent({ action: "adopt", ...target(builder), ...edition(a), versions: [] });
  const ask = () => rt.modules.call(reviewer, "keelbay_memory_search", { query: "refund" }, undefined, origin) as any;
  expect(asIds(ask().entries)).toEqual([v.id]);
  expect(await query(reviewer)).toEqual([]);
  expect((await overview()).supplies[0].agent).toMatchObject({ name: "Finance", revision: 1 });
  await expect(call("memory_search", { query: "refund", agentPin: origin.agentPin }, reviewer)).rejects.toThrow();
  rt.bindings.endTurn(id);
  expect(rt.bindings.agentPin(id)).toBeNull();
});
it("Agent identity: a Playbook must use new positive and negative examples, with the same room membership generation", async () => {
  await configure({ enabled: ["individual"], dailySteps: 25 });
  const original = await def("Every review should explain its limits");
  const v = await call("individual_propose", {
    scope,
    topic: "Report format",
    grants: [await grant(original)],
    method: contract({ sections: ["Limits"] }),
  });
  const cases = async (actor: string, prefix: string) => {
    const sample = async (draft: string, expected: string, protect = false) =>
      grant(await def(JSON.stringify({ draft, expected, protected: protect })), actor);
    return [
      await sample("## Limits\n" + prefix, "pass", true),
      await sample("## Evidence\n" + prefix, "flag"),
      await sample("## Scope\n" + prefix + "\n## Limits\n", "flag"),
    ];
  };
  await evaluate(v, await cases(builder, "First case"));
  await runJob(3);
  await decide(v.id);
  await grant(original, reviewer);
  const a = await createAgent(v.id);
  await applyAgent(follow(a));
  const run = (cases: string[]) => call("agent_recheck", { ...target(reviewer), version: v.id, cases });
  await expect(run(await cases(reviewer, "First case"))).rejects.toThrow("source_evaluation_overlap");
  const trial = await run(await cases(reviewer, "Fresh case"));
  await runJob(1);
  restart();
  await runJob(2);
  expect((await report({ id: trial.version })).status).toBe("passed");
  await applyAgent(follow(a));
  const w = await assignedWork("Unrelated login review");
  expect(asIds((await readStep(w)).resources)).toEqual([v.id]);
  const check = (draft: string) => call("individual_review", { version: v.id, draft, roomId }, reviewer);
  expect((await check("## Evidence\nLog")).issues).toEqual(["Missing or empty section: Limits"]);
  expect((await check("## Limits\nSynthetic data only")).verdict).toBe("pass");
  await rt.bus.leaveRoom({ conversationId: roomId, participantId: "p_reviewer" });
  await rt.bus.joinRoom({ conversationId: roomId, participantId: "p_reviewer" });
  await expect(check("## Limits\nLog")).rejects.toThrow("unavailable");
  expect((await previewAgent(follow(a))).targets[0].entries[0].status).not.toBe("available");
});
