import { expect, it, vi } from "vitest";
import {
  useReleaseFixture, required, rt, roomId, builder, lead, reviewer, call, get, key, start, submit, accept,
  approved, publish, restart,
} from "../__tests__/fixtures/release-fixture.js";

import type { WorkService } from "./modules/work.js";

useReleaseFixture();
const roomQuestions = () => rt.modules.service<WorkService>("work")!.roomQuestions()?.[roomId];
const question = {
  question: "Which allocation?", reason: "Only you know the reserve.",
  options: [{ label: "Hold", consequence: "No dispatch" }, { label: "Proceed", consequence: "Use the reserve" }],
};
async function prepare(inputs: { releaseId: string }[] = []) {
  const job = await start(builder, inputs, roomId, lead);
  const { workId } = job;
  expect((await get(workId, lead)).askUser).toBeUndefined();
  await get(workId, builder);
  await submit(job, builder, { text: "109 cartons" }, inputs.map(i => i.releaseId));
  const view = await get(workId, lead);
  const ask = { ...view.askUser, ...question };
  const answer = { workId, expectedRevision: 1, questionId: ask.selection, answer: "Private reserve 23" };
  return { ...job, ask, answer, previous: required(view.actions)[0].arguments };
}
const returns = () => rt.bus.messages.filter(m => m.dispatch?.ref.startsWith("receipt_answer_"));

it("binds a user reply to one decision, wakes only the original owner, and survives both restarts", async () => {
  const { workId, ask, answer, previous } = await prepare();
  const size = rt.bus.deliveries.length;
  const names = (actor: string) => rt.modules.catalog(actor).tools.map(t => t.name);
  expect(names(builder)).not.toContain("keelbay_work_ask");
  expect(names(lead)).toContain("keelbay_work_ask");
  expect(names(lead)).not.toContain("keelbay_work_answer");
  await expect(call("work_ask", ask, builder)).rejects.toThrow("purpose_denied");
  await expect(call("work_ask", ask)).rejects.toThrow("purpose_denied");
  await expect(call("work_ask", { ...ask, options: [question.options[0], question.options[0]] }, lead))
    .rejects.toThrow("duplicate_option");
  await call("work_ask", ask, lead);
  await restart();
  expect((await call("work_ask", ask, lead)).replayed).toBe(true);
  const view = await get(workId);
  expect(roomQuestions()).toEqual({ count: 1, workId });
  expect(view).toMatchObject({ state: "awaiting_answer", userDecision: "answer", questions: [question] });
  expect(required((await call("work_overview", {})).decisions).total).toBe(1);
  expect((await get(workId, lead)).actions).toBeUndefined();
  await expect(accept(workId)).rejects.toThrow("awaiting_user_answer");
  await expect(call("work_answer", answer, lead)).rejects.toThrow("purpose_denied");
  await expect(call("work_answer", { ...answer, questionId: "0".repeat(32) })).rejects.toThrow("question_unavailable");
  expect(rt.bus.deliveries.length).toBe(size);
  await call("work_answer", answer);
  await restart();
  expect((await call("work_answer", answer)).replayed).toBe(true);
  await expect(call("work_answer", { ...answer, answer: "Changed" })).rejects.toThrow("idempotency_conflict");
  const current = await get(workId, lead);
  expect(roomQuestions()).toBeUndefined();
  expect(required(current.clarification?.answer).text).toBe(answer.answer);
  expect(current.state).toBe("awaiting_acceptance");
  expect(current.accepted).toBeUndefined();
  expect(current.askUser).toBeUndefined();
  expect((await call("work_overview", {})).decisions).toBeUndefined();
  expect(returns()).toHaveLength(1);
  expect(rt.bus.deliveries.slice(size)).toMatchObject([{ recipientSessionId: lead, state: "submitted" }]);
  for (const projection of [rt.bus.messages, await get(workId, builder), await call("work_list", { roomId }, lead),
    await call("work_overview", {}), await call("work_evidence", { workId }, lead)]) {
    for (const value of [question.question, answer.answer]) expect(JSON.stringify(projection)).not.toContain(value);
  }
  await expect(accept(workId, lead)).rejects.toThrow("stale_selection");
  await expect(call("work_accept", { ...previous, note: "stale" }, lead)).rejects.toThrow("stale_selection");
  await call("work_accept", { ...required(current.actions)[0].arguments, note: "verified" }, lead);
  await restart();
  expect((await get(workId)).state).toBe("completed");
  expect(required((await get(workId)).accepted).questionId).toBe(answer.questionId);
  expect(rt.bus.deliveries.length).toBe(size + 1);
});

it("rolls back a reply with a failed dispatch and recovers a committed reply after transport interruption", async () => {
  const { workId, ask, answer } = await prepare();
  await call("work_ask", ask, lead);
  const fail = vi.spyOn(rt.bus, "enqueueDispatch").mockImplementationOnce(() => { throw Error("fail-stage"); });
  try { await expect(call("work_answer", answer)).rejects.toThrow("fail-stage"); } finally { fail.mockRestore(); }
  expect(roomQuestions()).toEqual({ count: 1, workId });
  expect(required((await get(workId)).questions)[0].answer).toBeUndefined();
  await restart();
  expect((await get(workId)).userDecision).toBe("answer");
  expect(returns()).toHaveLength(0);
  const flush = vi.spyOn(rt.bus, "flushPending").mockRejectedValueOnce(Error("interrupted"));
  try { expect((await call("work_answer", answer)).dispatchPending).toBe(true); } finally { flush.mockRestore(); }
  await restart();
  await restart();
  expect(returns()).toHaveLength(1);
  expect(rt.bus.deliveriesForMessage(returns()[0]!.id)).toMatchObject([{ state: "submitted", recipientSessionId: lead }]);
});

it.each(["takeover", "cancel", "pause", "revoke", "revise", "withdraw"])("protects drafts after %s", async action => {
  const shared = await publish(await approved(), [lead, builder]);
  const { workId, ask, answer } = await prepare([{ releaseId: shared.releaseId }]);
  await call("work_ask", ask, lead);
  const common = { workId, expectedRevision: 1, idempotencyKey: key() };
  if (action === "revoke") {
    const grant = { roomId, sessionId: lead, auto: false, accept: false, delegate: false };
    rt.modules.authorize({ ...grant, expectedRevision: rt.modules.roomRevision(grant.roomId) });
    rt.modules.authorize({ expectedRevision: rt.modules.roomRevision(grant.roomId), ...grant, auto: true, accept: true, delegate: true });
  } else if (action === "withdraw") await call("work_withdraw", { releaseId: shared.releaseId });
  else if (action === "revise") await call("work_revise", {
    ...common, objective: "Changed", step: { id: "s1", title: "Changed", effect: "local", assignee: builder, produces: ["contract"] },
  }, lead);
  else await call("work_control", { ...common, action, reason: "Hold" });
  await restart();
  expect(roomQuestions()).toBeUndefined();
  expect((await get(workId)).userDecision).not.toBe("answer");
  await expect(call("work_answer", answer)).rejects.toThrow(/question_unavailable|cancelled|stale_revision|not_active/);
  expect(returns()).toHaveLength(0);
  if (action === "pause") {
    await expect(
      call("work_control", { ...common, action: "resume", reason: "Go", idempotencyKey: key() }),
    ).rejects.toThrow("stale_revision");
    const paused = await get(workId);
    await call("work_control", {
      workId,
      expectedRevision: paused.revision,
      action: "resume",
      reason: "Go",
      idempotencyKey: key(),
    });
    await expect(call("work_answer", answer)).rejects.toThrow("stale_revision");
    const resumed = await get(workId);
    await call("work_answer", { ...answer, expectedRevision: resumed.revision });
    expect(returns()).toHaveLength(1);
  }
});

it("waits for a plan decision before review, then dispatches the dependent without the private answer", async () => {
  const contract = { id: "base", title: "Base", effect: "local", assignee: builder, produces: ["contract"], requireReview: true };
  const audit = { id: "audit", title: "Audit", effect: "local", assignee: reviewer, produces: ["review"],
    inputs: [{ stepId: "base", item: "contract" }] };
  const { workId } = await call("plan_set", { roomId, objective: "Review", steps: [contract, audit], autoDispatch: true, idempotencyKey: key() }, lead);
  const attemptId = required((await get(workId)).steps[0].current);
  await submit({ workId, attemptId }, builder, { text: "120" });
  const before = await get(workId, lead);
  await call("work_ask", { ...before.askUser, ...question }, lead);
  const review = { ...required(before.actions)[0].arguments, reason: "Verified", verdict: "approve" };
  await expect(call("work_review", review, lead)).rejects.toThrow("awaiting_user_answer");
  await call("work_answer", { workId, expectedRevision: 1, questionId: required(before.askUser).selection, answer: "Private choice" });
  expect((await get(workId)).attempts).toHaveLength(1);
  await call("work_review", review, lead);
  const next = await get(workId, reviewer);
  expect(required(next.steps[0].attempt).inputs[0].text).toBe("120");
  expect(JSON.stringify(next)).not.toContain("Private choice");
  expect((await get(workId, lead)).clarification).toBeUndefined();
});

it("keeps final acceptance with the human when the coordinator can only ask", async () => {
  rt.modules.authorize({ expectedRevision: rt.modules.roomRevision(roomId), roomId, sessionId: lead, delegate: true, auto: true, accept: false });
  const job = await start(builder, [], roomId, lead);
  const { workId } = job;
  await submit(job, builder, { text: "94 cartons" });
  const initial = await get(workId);
  const before = await get(workId, lead);
  await call("work_ask", { ...before.askUser, ...question }, lead);
  await call("work_answer", { workId, expectedRevision: 1, questionId: required(before.askUser).selection, answer: "Hold" });
  const ready = await get(workId);
  expect(ready.selection).not.toBe(initial.selection);
  expect(ready.userDecision).toBe("accept");
  expect((await get(workId, lead)).actions).toBeUndefined();
  const args = { workId, expectedRevision: 1, selection: ready.selection, note: "Correct" };
  await expect(call("work_accept", args, lead)).rejects.toThrow("purpose_denied");
  await expect(call("work_accept", { ...args, selection: initial.selection })).rejects.toThrow("stale_selection");
  await call("work_accept", args);
  expect((await get(workId)).accepted).toMatchObject({ actor: "user", questionId: required(before.askUser).selection });
});

it("requires approval on direct agent requests that omit effect and disallows substituting a question", async () => {
  const held = await call("work_start", { roomId, assignee: builder, objective: "Review", requiredItems: ["result"], idempotencyKey: key() }, lead);
  expect(held.state).toBe("awaiting_release");
  expect(held.guidance).toContain("approval");
  expect((await get(held.workId, lead)).askUser).toBeUndefined();
  expect((await get(held.workId)).userDecision).toBe("release");
});

it("derives the room shortcut from live decisions without reading results or exposing question text", async () => {
  const a = await prepare();
  const b = await prepare();
  const reads = () => [a,b].map(job => rt.store.reads.forWork(job.workId).length);
  await call("work_ask", a.ask, lead);
  await call("work_ask", b.ask, lead);
  await restart();
  const before = reads();
  expect(roomQuestions()).toEqual({ count: 2 });
  expect(reads()).toEqual(before);
  const pause = { workId: b.workId, expectedRevision: 1, action: "pause", reason: "Wait", idempotencyKey: key() };
  await call("work_control", pause);
  expect(roomQuestions()).toEqual({ count: 1, workId: a.workId });
  await call("work_answer", a.answer);
  expect(roomQuestions()).toBeUndefined();
  await call("work_control", { ...pause, expectedRevision: (await get(b.workId)).revision, action: "resume", idempotencyKey: key() });
  expect(roomQuestions()).toEqual({ count: 1, workId: b.workId });
  rt.modules.authorize({ expectedRevision: rt.modules.roomRevision(roomId), roomId, sessionId: lead, delegate: false, accept: false, auto: false });
  expect(roomQuestions()).toBeUndefined();
});
