import assert from "node:assert/strict";

// A submitted result linked through a real work receipt. Use the HTTP
// endpoints for both the owner and the two assigned participants.
export async function submittedRefund({ owner, call, runtime }) {
  const roomId = "room_dev",
    lead = "s_lead",
    worker = "s_builder";
  const grant = { expectedRevision: runtime.modules.roomRevision(roomId), roomId, sessionId: lead, delegate: true, auto: true, accept: true };
  await owner("/api/access/work", grant);
  const write = (text) =>
    owner("/api/conversations/" + roomId + "/send", { text, target: { kind: "participant", id: "user" } });
  const { message: source } = await write("Refund A17 is 1450 cents.");
  const action = (name, input) => call(lead, name, input);
  const { workId, attemptId } = await action("work_start", {
    roomId,
    objective: "Reconcile refund A17",
    effect: "local",
    assignee: worker,
    inputs: [{ messageId: source.id, revision: 1 }],
    requiredItems: ["amount"],
    idempotencyKey: "assign",
  });
  const attempt = (await call(worker, "work_get", { workId })).steps[0].attempt;
  assert.equal(attempt.inputs[0].text, "Refund A17 is 1450 cents.");
  await call(worker, "work_submit", {
    workId,
    attemptId,
    consumed: [attempt.inputs[0].ref],
    items: [{ name: "amount", text: "CNY 14.50" }],
    idempotencyKey: "produce",
  });
  const receipt = runtime.bus.messages.find((m) => m.dispatch?.ref === "receipt_" + attemptId);
  assert(receipt);
  const view = await action("work_get", { workId });
  return { roomId, lead, worker, write, source, workId, attemptId, action, receipt, view };
}

export async function reviewedRefund(fixture) {
  const { owner, tool } = fixture;
  const { roomId, lead, worker, write, source, workId, attemptId, action, receipt } = await submittedRefund(fixture);
  await action("work_accept", {
    workId,
    expectedRevision: 1,
    attemptIds: [attemptId],
    note: "Confirmed 1450 cents",
    idempotencyKey: "adopt",
  });
  const accepted = (await tool("work_get", { workId })).accepted;
  const reply = {
    roomId,
    replyToMessageId: receipt.id,
    notify: false,
    text: "Refund A17 is CNY 14.50 after review.",
    idempotencyKey: "answer",
  };
  const answer = await owner("/api/agent/" + lead + "/send", reply);
  const forged = await owner("/api/agent/" + lead + "/send", {
    roomId,
    notify: false,
    text: "Separate note",
    acceptanceRef: { workId, id: accepted.id },
  });
  assert(!forged.message.acceptanceRef);
  assert.deepEqual((await owner("/api/agent/" + lead + "/send", reply)).message, answer.message);
  return { roomId, lead, worker, write, source, workId, answer, accepted };
}
