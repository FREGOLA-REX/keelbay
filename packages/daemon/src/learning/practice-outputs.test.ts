import { expect, it } from "vitest";
import { roomId, builder, reviewer, lead, rt, call, configure, get, def, grant, decide,
  individual, contract, skill, pin, restart, nextId, propose } from "../../__tests__/fixtures/learning.js";

async function reviewPin(id: string) {
  const version = pin(await get(id));
  const { preview } = await call("practice_outputs_preview", version);
  return { ...version, preview };
}

async function setup() {
  await configure({ enabled: ["individual", "memory"] });
  const grantId = await grant(await def("Apply the team's review procedure."));
  const { instructions, applies, excludes, rules } = contract(skill());
  const method = { kind: "playbook", instructions, applies, excludes, rules };
  const v = await individual([grantId], { method });
  await decide(v.id);
  const consent = async (recipients: string[]) => call("practice_outputs", {
    ...await reviewPin(v.id), recipients, reason: "Reviewed the entire method for disclosure in this room",
  });
  return { v, grantId, consent, method };
}

async function plan(extra = false) {
  const { workId } = await call("plan_set", {
    roomId, objective: "Contract review", autoDispatch: true, idempotencyKey: "plan" + nextId(),
    steps: [
      { id: "write", title: "Draft", assignee: builder, effect: "local", produces: ["line"] },
      { id: "read", title: "Review", assignee: reviewer, effect: "local", produces: ["check"],
        inputs: [{ stepId: "write", item: "line" }] },
      ...(extra ? [{ id: "release", title: "Close", assignee: lead, effect: "local", produces: ["final"],
        inputs: [{ stepId: "read", item: "check" }] }] : []),
    ],
  });
  return { workId, step: async (actor = builder) => (await call("work_get", { workId }, actor)).steps[0] };
}

it("lets the author apply an approved practice while the next worker receives only the output", async () => {
  const { v, consent, method, grantId } = await setup();
  const { workId, step } = await plan();
  expect((await step()).resources ?? []).toEqual([]);
  const prior = await reviewPin(v.id);
  await consent([reviewer]);
  const revision = (await get(v.id)).revision;
  await consent([reviewer]);
  expect((await get(v.id)).revision).toBe(revision);
  await expect(call("practice_outputs", { ...prior, recipients: [lead], reason: "stale" })).rejects.toThrow("stale_revision");
  restart();
  const author = await step();
  expect(author.resources.map((x: any) => x.version)).toEqual([v.id]);
  expect((await get(v.id)).readers.map((r: any) => r.id)).toEqual([builder]);
  expect(rt.modules.allowedParents(reviewer, [v.id], roomId)).toBe(false);
  await call("work_submit", { ...author.submission.arguments,
    items: [{ name: "line", text: "Reviewable draft" }], usedResources: [v.id] }, builder);
  const review = await step(reviewer);
  expect(review.attempt.inputs).toHaveLength(1);
  expect(JSON.stringify(review)).not.toContain(method.instructions);
  expect((await call("individual_assets", { roomId, query: "" }, reviewer)).entries).toHaveLength(0);
  expect(rt.store.provenance.mounted(reviewer, 1, review.attempt.id)).toEqual([]);
  const evidence = await call("work_evidence", { workId });
  expect(evidence.attempts[0].attribution).toContainEqual(expect.objectContaining({
    version: v.id, supplied: true, readComplete: true, declared: true,
  }));
  const input = { workId, attemptId: review.attempt.id, ref: review.attempt.inputs[0].ref, format: "text" };
  expect(JSON.stringify(await call("work_open", input, reviewer))).toContain("Reviewable draft");
  await call("context_revoke", { grantId });
  await expect(call("work_open", input, reviewer)).rejects.toThrow();
  restart();
  await expect(call("work_open", input, reviewer)).rejects.toThrow();
});

it("requires every downstream recipient and the owner's live review, without changing private memory", async () => {
  const { v, consent } = await setup();
  const m = await propose([await grant(await def("Internal-only currency setting"))]);
  await decide(m.id);
  const { step } = await plan(true);
  await consent([reviewer]);
  expect((await step()).resources ?? []).toEqual([]);
  await consent([reviewer, lead]);
  expect((await step()).resources.map((x: any) => x.version)).toEqual([v.id]);
  await consent([]);
  expect((await step()).resources ?? []).toEqual([]);
  await expect(call("practice_outputs", { ...pin(await get(m.id)), preview: "invalid", recipients: [reviewer], reason: "invalid" }))
    .rejects.toThrow("practice_output_unavailable");
});

it("rejects a private parent and rechecks withdrawal", async () => {
  const { v, consent, method } = await setup();
  const parent = await propose([await grant(await def("Internal rules"))]);
  await decide(parent.id);
  const derived = await individual([await grant(await def("Related rules"))],
    { topic: "derived", parents: [parent.id], method: { ...method, kind: "skill", references: [{ title: "Related", body: "Reference" }] } });
  await decide(derived.id);
  await expect(call("practice_outputs", { ...await reviewPin(derived.id), recipients: [reviewer], reason: "unreadable" }))
    .rejects.toThrow("practice_output_unavailable");
  await expect(call("practice_outputs", { ...await reviewPin(v.id), recipients: [reviewer], reason: "no" }, builder))
    .rejects.toThrow();
  await consent([reviewer]);
  const { step } = await plan();
  expect((await step()).resources.map((x: any) => x.version)).toEqual([v.id]);
  await decide(v.id, "withdraw");
  expect((await step()).resources ?? []).toEqual([]);
});

it("never lets an old confirmation authorize a rejoined member or revive an old handoff", async () => {
  const { v, consent } = await setup();
  await consent([reviewer]);
  const { step } = await plan();
  const author = await step();
  await call("work_submit", { ...author.submission.arguments, items: [{ name: "line", text: "Closed review" }] }, builder);
  await step(reviewer);
  const [origin] = rt.store.provenance.prior(reviewer, 1);
  expect(origin).toMatch(/^practice-output:/);
  const canSee = (actor: string) => rt.modules.allowedParents(actor, [origin!], roomId);
  expect(canSee(reviewer)).toBe(true);
  expect(canSee(lead)).toBe(false);
  await consent([lead, reviewer]);
  expect(canSee(reviewer)).toBe(true);
  expect(canSee(lead)).toBe(false);
  const prior = await reviewPin(v.id);
  await rt.bus.leaveRoom({ conversationId: roomId, participantId: "p_reviewer" });
  await rt.bus.joinRoom({ conversationId: roomId, participantId: "p_reviewer" });
  expect(canSee(reviewer)).toBe(false);
  await expect(call("practice_outputs", { ...prior, recipients: [reviewer], reason: "old" }))
    .rejects.toThrow("practice_output_changed");
  await expect(consent([reviewer])).rejects.toThrow("practice_output_unavailable");
  expect(canSee(reviewer)).toBe(false);
  restart();
  expect(canSee(reviewer)).toBe(false);
});

it("does not infer public provenance from the method's scope or its empty parent list", async () => {
  await configure({ enabled: ["individual"] });
  const source = rt.bus.createRoom({ id: "private", title: "Personal", createdBy: "user" }).id;
  await rt.bus.joinRoom({ conversationId: source, participantId: "p_builder" });
  await rt.bus.send({ conversationId: source, target: { kind: "room", id: source }, senderId: "user",
    text: "Only for the author", idempotencyKey: "private" });
  const row = (await call("search", { roomId: source, query: "Only for the author" })).matches[0];
  const selection = { refs: [row.ref], source, recipient: builder, allowLearning: true, objective: "Private" };
  const { preview } = await call("context_preview", selection);
  const g = await call("context_grant", { selection, preview, idempotencyKey: "private-grant" });
  const { instructions, applies, excludes, rules } = contract(skill());
  const v = await individual([g.id], { method: { kind: "playbook", instructions, applies, excludes, rules } });
  await decide(v.id);
  expect((await get(v.id)).parents).toEqual([]);
  await expect(call("practice_outputs", { ...await reviewPin(v.id), recipients: [reviewer], reason: "bad" }))
    .rejects.toThrow("practice_output_unavailable");
  expect((await (await plan()).step()).resources ?? []).toEqual([]);
});

it("withdraws access during a handoff even when the draft has already been read", async () => {
  const { consent } = await setup();
  await consent([reviewer]);
  const { workId, step } = await plan();
  const author = await step();
  await call("work_submit", { ...author.submission.arguments, items: [{ name: "line", text: "Draft" }] }, builder);
  const review = await step(reviewer);
  const input = { workId, attemptId: review.attempt.id, ref: review.attempt.inputs[0].ref, format: "text" };
  await call("work_open", input, reviewer);
  await consent([]);
  await expect(call("work_submit", { ...review.submission.arguments,
    items: [{ name: "check", text: "Stale" }] }, reviewer)).rejects.toThrow();
  await consent([reviewer]);
  await expect(call("work_open", input, reviewer)).rejects.toThrow();
});

it("distinguishes a standing method's scope summary from a complete read and declared use", async () => {
  await configure({ enabled: ["individual"] });
  const { applies, excludes, rules } = contract(skill());
  const method = { kind: "playbook", instructions: "检查原始记录再输出。".repeat(310), applies, excludes, rules };
  const v = await individual([await grant(await def("Review the original ledger"))], { method });
  await decide(v.id);
  const { workId, attemptId } = await call("work_start", {
    roomId, objective: "Contract review", assignee: builder, effect: "local", requiredItems: ["out"], idempotencyKey: "solo",
  });
  const step = (await call("work_get", { workId }, builder)).steps[0];
  const entry = step.resources.find((r: any) => r.version === v.id);
  const ref = "skill:" + v.id;
  expect(JSON.parse(entry.content)).toMatchObject({ disclosureMode: "summary", applies, excludes, readRef: ref });
  const evidence = async () => (await call("work_evidence", { workId })).attempts[0].attribution[0];
  expect(await evidence()).toMatchObject({ supplied: true, readComplete: false, declared: false });
  const submit = { ...step.submission.arguments, items: [{ name: "out", text: "Reviewed" }], usedResources: [v.id] };
  await expect(call("work_submit", submit, builder)).rejects.toThrow("incomplete_original");
  await expect(call("read", { ref, roomId }, reviewer)).rejects.toThrow("unavailable");
  const first = await call("read", { ref, workId, attemptId, offset: 0 }, builder);
  expect(first.coverage).toBe("partial");
  expect(first.nextOffset).toBeGreaterThan(0);
  restart();
  const next = await call("individual_assets", { workId, attemptId, query: "", version: v.id, offset: first.nextOffset }, builder);
  expect(next.nextOffset).toBeNull();
  expect(next.entries[0].skillPage.coverage).toBe("complete");
  expect(JSON.parse(first.text + next.entries[0].content)).toEqual(method);
  await call("work_submit", submit, builder);
  expect(await evidence()).toMatchObject({ supplied: true, readComplete: true, declared: true });
});
