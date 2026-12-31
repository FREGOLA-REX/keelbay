import { it, expect } from "vitest";
import {
  nextId, roomId, builder, reviewer, lead, rt, call, overview, configure, get, def, grant,
  propose, decide, query, restart, adoptTeam, launch, approvedExcerpt,
} from "../../__tests__/fixtures/learning.js";

it("keeps a fixed team roster on missing results", async () => {
  const { v } = await adoptTeam();
  const workId = await launch(v);
  const view = () => call("work_get", { workId });
  const { current } = (await view()).steps[0];
  const d = rt.bus.deliveries.find(d => rt.bus.getMessage(d.messageId)?.dispatch?.ref === current)!;
  rt.modules.service<import("../modules/work.js").WorkService>("work")!.turnEnded(current, d.submissionId!);
  const step = (await view()).steps[0];
  expect(step.status).toBe("awaiting_submission");
  expect(step.recovery).toBeUndefined();
});

it("rechecks a substitute's private sources against actual readers but not sequence-only dependencies", async () => {
  await configure();
  const v = await propose([await grant(await def("refund exception"))]);
  await decide(v.id);
  const start = async (key: string, transfer: boolean) => {
    const { workId } = await call("plan_set", {
      roomId, objective: "Reconcile", autoDispatch: true, idempotencyKey: key,
      steps: [
        { id: "author", title: "Count", assignee: lead, effect: "local", produces: ["answer"] },
        { id: "check", title: "Check", assignee: reviewer, effect: "local", produces: ["review"],
          ...(transfer ? { inputs: [{ stepId: "author", item: "answer" }] } : { dependsOn: ["author"] }) },
      ],
    });
    const view = async () => (await call("work_get", { workId })).steps[0];
    const { current } = await view();
    const d = rt.bus.deliveries.find(d => rt.bus.getMessage(d.messageId)?.dispatch?.ref === current)!;
    rt.modules.service<import("../modules/work.js").WorkService>("work")!.turnEnded(current, d.submissionId!);
    return { workId, view, current };
  };
  const { workId, view, current } = await start("with-result", true);
  const [choice] = (await view()).recovery.choices;
  expect(choice.sessionId).toBe(builder);
  expect((await query(builder))[0].version).toBe(v.id);
  expect((await view()).recovery.choices).toEqual([]);
  await expect(call("work_dispatch", {
    workId, stepId: "author", expectedRevision: 1, retryOf: current, reason: "Continue",
    replacement: { sessionId: builder, preview: choice.preview }, idempotencyKey: "try",
  })).rejects.toThrow("reassignment_changed");
  expect(rt.bus.deliveries.filter(d => d.recipientSessionId === builder)).toHaveLength(0);
  const sequence = await start("sequence", false);
  expect((await sequence.view()).recovery.choices).toMatchObject([{ sessionId: builder }]);
});

it.each(["private", "shared", "other reader"])("checks the entire feedback audience and withdrawal: %s", async mode => {
  await configure();
  const source = await def("Restricted review basis");
  const root = await grant(source, reviewer);
  const asset = await propose(mode === "private" ? [root] : [root, await grant(source, builder)]);
  await decide(asset.id);
  const write = { id: "draft", assignee: builder, effect: "local", title: "Prepared", produces: ["line"] };
  const read = { id: "review", assignee: reviewer, effect: "local", title: "Review", produces: ["finding"],
    inputs: [{ stepId: "draft", item: "line" }] };
  const { workId } = await call("plan_set", {
    roomId, objective: "Figures", idempotencyKey: "init", autoDispatch: true,
    steps: [write, read, ...(mode === "other reader" ? [{ ...read, id: "others", assignee: lead }] : [])],
  });
  const step = async (actor = "user") => (await call("work_get", { workId }, actor)).steps[0];
  const original = await step(builder);
  await call("work_submit", { ...original.submission.arguments, items: [{ name: "line", text: "19" }] }, builder);
  const next = await step(reviewer);
  await query(reviewer);
  const ref = next.attempt.inputs[0].ref;
  await call("work_submit", {
    ...next.submission.arguments, items: [{ name: "finding", text: "See concern" }],
    changeRequests: [{ ref, reason: "Check authority 234" }],
  }, reviewer);
  const request = (await step()).correction;
  expect(!!request.issues[0].canAttach).toBe(mode === "shared");
  const command = { workId, expectedRevision: 1, stepId: "draft", retryOf: original.current, reason: "Check again.",
    correctionSelection: request.correctionSelection, attachRequests: [{ reviewStepId: "review", ref }], idempotencyKey: "redo" };
  const before = rt.bus.deliveries.length;
  if (mode !== "shared") {
    await expect(call("work_dispatch", command)).rejects.toThrow("feedback_unavailable");
    expect(rt.bus.deliveries).toHaveLength(before);
    expect((await step()).current).toBe(original.current);
    expect(JSON.stringify(await step(builder))).not.toContain("Check authority");
    await call("work_dispatch", { ...command, attachRequests: undefined });
    expect((await step(builder)).reviewNotes).toBeUndefined();
    return;
  }
  await call("work_dispatch", command);
  const revised = await step(builder);
  expect(revised.reviewNotes).toEqual([{ item: "line", reason: "Check authority 234" }]);
  expect(revised.instructionOrigins).toContain(asset.id);
  expect(rt.store.provenance.prior(builder, 1)).toContain(asset.id);
  await call("context_revoke", { grantId: root });
  restart();
  await expect(step(builder)).rejects.toThrow();
  expect(rt.bus.deliveries).toHaveLength(before + 1);
});

it("binds A19 to one project revision and checks the exact original despite an omitted declaration", async () => {
  await configure();
  const topic = "A19";
  const selected = await call("project_set", { title: "A", sources: [roomId] });
  const alternative = await call("project_set", { title: "B", sources: [roomId] });
  const project = { id: selected.id, revision: selected.revision };
  const make = async (projectId: string, content: string) => {
    const source = await grant(await def(content), builder, true, { projectId });
    const v = await propose([source], { topic, content, scope: { kind: "project", id: projectId } });
    await decide(v.id);
    return v;
  };
  const v = await make(project.id, "Require quality release for cold storage");
  const other = await make(alternative.id, "Do not require cold storage");
  const base = { roomId, assignee: builder, effect: "local", requiredItems: ["result"], objective: "A19 release" };
  const work = (options: object) => call("work_start", { ...base, idempotencyKey: "bind" + nextId(), ...options });
  await expect(work({ project: { ...project, revision: 2 } })).rejects.toThrow("project_binding_changed");
  await expect(work({ requiredResources: [v.id] })).rejects.toThrow("required_resource_unavailable");
  await expect(work({ project, requiredResources: [other.id] })).rejects.toThrow("required_resource_unavailable");
  const preview = await call("work_preview", { ...base, project, requiredResources: [v.id] });
  expect(preview.resources).toEqual([expect.objectContaining({ version: v.id, required: true })]);
  expect((await overview()).supplies).toEqual([]);
  const unbound = await work({});
  const step = async (workId: string) => (await call("work_get", { workId }, builder)).steps[0];
  expect((await step(unbound.workId)).resources).toBeUndefined();
  const { workId, attemptId } = await work({ project, requiredResources: [v.id] });
  const search = () => query(builder, { workId, attemptId, query: topic });
  expect((await search()).map((e: any) => e.version)).toEqual([v.id]);
  const assigned = await step(workId);
  expect(assigned.resources.map((e: any) => e.version)).toEqual([v.id]);
  const submit = () => call("work_submit", { workId, attemptId, idempotencyKey: "independent-use",
    items: [{ name: "result", text: "Waiting on quality evidence" }] }, builder);
  await expect(submit()).rejects.toThrow("incomplete_original");
  const ref = assigned.resources[0].refs[0];
  expect((await call("read", { ref }, builder)).text).toBe(v.content);
  await submit();
  expect((await call("work_evidence", { workId })).attempts[0].originals).toEqual([
    { version: v.id, coverage: "complete" },
  ]);
  const pending = await work({ project });
  await call("project_set", { projectId: project.id, expectedRevision: project.revision, title: "A2", sources: [roomId] });
  expect((await step(pending.workId)).status).toBe("permission_changed");
  await expect(query(builder, { workId: pending.workId, attemptId: pending.attemptId, query: topic })).rejects.toThrow();
  expect((await call("work_get", { workId })).steps[0].status).toBe("permission_changed");
});

it("gates independent reviews on the actual author and rejects unsupported blind claims", async () => {
  const plan = (assignee: string, reviewMode: string) => call("plan_set", {
    roomId, objective: "895 cents", autoDispatch: false, idempotencyKey: "review" + nextId(),
    steps: [
      { id: "write", title: "Convert", assignee: builder, produces: ["amount"], effect: "local" },
      { id: "check", title: "Verify", assignee, produces: ["review"], effect: "local",
        reviewMode, inputs: [{ stepId: "write", item: "amount" }] },
    ],
  });
  await expect(plan(builder, "independent")).rejects.toThrow("independent_reviewer_required");
  await expect(plan(reviewer, "blind")).rejects.toThrow("blind_isolation_unproven");
  await expect(plan(builder, "self")).resolves.toHaveProperty("workId");
  const { workId } = await plan(reviewer, "independent");
  const session = rt.bus.sessions.get(reviewer)!;
  const author = rt.bus.sessions.get(builder)!;
  Object.assign(session, { provider: author.provider, nativeIdentity: author.nativeIdentity });
  await expect(plan(reviewer, "independent")).rejects.toThrow("independent_reviewer_required");
  const current = await call("work_get", { workId });
  expect(current.steps.every((s: any) => s.status === "permission_changed")).toBe(true);
});

it("locates omitted source text with UTF-8 positions without rewriting the adopted memory or fabricating a read", async () => {
  const { copy, body, second } = await approvedExcerpt();
  const hits = await query(reviewer, { roomId, query: "ZX-213" });
  expect(hits).toHaveLength(1);
  const [found] = hits;
  expect(found.version).toBe(copy.id);
  expect(found.content).not.toContain("ZX-213");
  expect(Buffer.from(body).subarray(found.sourceHit.start, found.sourceHit.end).toString()).toBe("ZX-213");
  expect((await call("access_history", { type: "grant", id: second })).recipients[0].reads).toBe(0);
  await call("context_revoke", { grantId: second });
  expect(await query(reviewer, { roomId, query: "ZX-213" })).toEqual([]);
});

it("ranks only currently visible originals and retains simultaneous identifiers across both search tools", async () => {
  await configure();
  const good = await def("A17 and A19 share a cold-chain clearance. 质检放行。");
  const goodGrant = await grant(good);
  const v = await propose([goodGrant], { topic: "A17", content: "Also check A19 and 质检放行" });
  await decide(v.id);
  const other = await propose([await grant(await def("A170 A19"))], { topic: "A170", content: "A19" });
  await decide(other.id);
  const input = { query: "A17 A19", roomId, ranked: true };
  const memory = await call("memory_search", input, builder);
  expect(memory.entries.map((e: any) => e.version)).toEqual([v.id]);
  expect(memory.ranking.engine).toMatch(/bm25/);
  const history = await call("search", input, builder);
  expect(history.matches.map((m: any) => m.messageId)).toContain(good.id);
  expect(history.matches.every((m: any) => !m.text.includes("A170"))).toBe(true);
  await call("context_revoke", { grantId: goodGrant });
  expect(await query(builder, input)).toEqual([]);
});

it("protects a verbatim usercard, enforces method prerequisites and leaves independently supported facts alive", async () => {
  await configure();
  const content = "Please keep original units.";
  const g1 = await grant(await def(content));
  const g2 = await grant(await def(content));
  const card = (raw: string) =>
    propose([g1], { kind: "usercard", topic: "preferences", scope: { kind: "session", id: builder }, content: raw });
  await expect(card("Convert all units.")).rejects.toThrow("usercard_quote_required");
  await expect(card(Array(13).fill(content).join("\n"))).rejects.toThrow("usercard_quote_required");
  const v = await card(content);
  await decide(v.id);
  const fact = await propose([g1, g2], { kind: "fact", topic: "units", content });
  await decide(fact.id);
  const method = { kind: "method", topic: "audit", content: "Have a separate reader check the invoice." };
  await expect(propose([g2], method)).rejects.toThrow("method_requirements");
  const m = await propose([g2], { ...method, requires: { roles: ["coordinator"], tools: ["keelbay_plan_set"], evidence: [] } });
  await decide(m.id);
  expect(await query(builder, { roomId, query: "audit" })).toEqual([]);
  await expect(query(builder, { roomId, query: "audit", planning: true })).rejects.toThrow("planning_scope_required");
  rt.modules.authorize({ expectedRevision: rt.modules.roomRevision(roomId), roomId, sessionId: builder, delegate: true, auto: true, accept: true });
  expect(await query(builder, { roomId, query: "audit", planning: true })).toMatchObject([{ version: m.id }]);
  await call("context_revoke", { grantId: g1 });
  await rt.modules.tick();
  restart();
  expect((await get(v.id)).active).toBe(false);
  expect((await get(fact.id)).activeGrants).toEqual([g2]);
  expect(await query(builder, { roomId, query: "units" })).toMatchObject([{ version: fact.id }]);
  await call("context_revoke", { grantId: g2 });
  expect(await query(builder, { roomId, query: "units" })).toEqual([]);
});
