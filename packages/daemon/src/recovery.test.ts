import { barrier } from "./test-barrier.js";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { storeArtifact } from "./artifacts.js";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createRuntime, seedDemoRoom, snapshotForUi, type DaemonRuntime } from "./runtime.js";

const roomId = "room_dev",
  worker = "s_builder";
const job = {
  roomId,
  objective: "Review requirements",
  assignee: worker,
  requiredItems: ["contract"],
  idempotencyKey: "job",
};
const graph = {
  roomId,
  objective: job.objective,
  autoDispatch: true,
  idempotencyKey: "plan",
  steps: [
    { id: "s1", effect: "local", title: "Build", assignee: worker, produces: ["contract"] },
    {
      id: "s2",
      effect: "local",
      title: "Audit",
      assignee: "s_reviewer",
      produces: ["review"],
      inputs: [{ stepId: "s1", item: "contract" }],
    },
  ],
};
let rt: DaemonRuntime, db: DatabaseSync, home: string;
const old = process.env.KEELBAY_HOME;
const call = async (name: string, args: object, actor = "user"): Promise<any> =>
  rt.modules.call(actor, "keelbay_" + name, args);
const get = (workId: string) => call("work_get", { workId });
const send = (key = "source") =>
  rt.bus.send({
    conversationId: roomId,
    target: { kind: "participant", id: "p_builder" },
    senderId: "user",
    text: "Use cents",
    idempotencyKey: key,
  });
const submit = async (workId: string, attemptId: string, consumed: string[] = [], key = "result") =>
  call(
    "work_submit",
    { workId, attemptId, consumed, items: [{ name: "contract", text: "Integer cents" }], idempotencyKey: key },
    worker,
  );
const count = (table: string) => Number(db.prepare("SELECT count(*) n FROM " + table).get()!.n);
const inbox = () => rt.inbox.inboxDir(rt.bus.sessions.get(worker)!);
const files = () => readdirSync(inbox()).filter((f) => f.endsWith(".txt"));
function open(modules?: string[]) {
  rt = createRuntime({ native: () => [], hydrate: true, modules });
  db = new DatabaseSync(rt.paths.db);
}
function close() {
  db.close();
  rt.modules.close();
  rt.store.close();
}
function restart(modules?: string[]) {
  close();
  open(modules);
}

beforeEach(async () => {
  home = process.env.KEELBAY_HOME = mkdtempSync(join(tmpdir(), "keelbay-recovery-"));
  open();
  await seedDemoRoom(rt);
  rt.persist();
});
afterEach(() => {
  vi.restoreAllMocks();
  close();
  if (old) process.env.KEELBAY_HOME = old;
  else delete process.env.KEELBAY_HOME;
  rmSync(home, { recursive: true, force: true });
});

const automatic = (key: string, traceId = "billing") => rt.bus.send({
  conversationId: roomId, senderId: "p_lead", source: "agent", traceId,
  target: { kind: "participant", id: "p_builder" }, text: key, idempotencyKey: key,
});

it("rollback of a combined room policy leaves no new rules, notifications or deliveries, even after restart", async () => {
  await rt.bus.updateRoomPolicy({ conversationId: roomId, agentMessagesPerMinute: 1 });
  await automatic("first");
  await automatic("pending");
  const visible = () => structuredClone(snapshotForUi(rt.bus).conversations.find(c => c.id === roomId)!);
  const before = visible(), original = files();
  const seen: string[] = [];
  rt.bus.onEvent(e => seen.push(e.eventType));
  const publish = (limit: number) => rt.bus.publishRoomPolicy({
    conversationId: roomId, updatedBy: "user", budgets: { agentMessagesPerMinute: 100 },
    markdown: `---
wake:
  mode: mentions
budget:
  agent_messages_per_minute: ${limit}
---
Check current tax rates`,
  });
  db.exec(`CREATE TRIGGER fail_policy BEFORE INSERT ON events
    WHEN json_extract(NEW.json,'$.eventType')='RoomPolicyChanged'
    BEGIN SELECT RAISE(ABORT,'policy write failed'); END`);
  await expect(publish(2)).rejects.toThrow("policy write failed");
  expect(seen).toEqual([]);
  expect(visible()).toEqual(before);
  rt.persist();
  restart();
  expect(visible()).toEqual(before);
  expect(files()).toEqual(original);
  db.exec("DROP TRIGGER fail_policy");
  // The quick field must never grant a temporary allowance.
  await publish(1);
  expect(files()).toEqual(original);
  const revision = Number(visible().state!.policyRevision);
  await publish(2);
  expect(Number(visible().state!.policyRevision)).toBe(revision + 1);
  expect(files()).toHaveLength(2);
  const sent = readFileSync(join(inbox(), files().find(x => !original.includes(x))!), "utf8");
  expect(sent).toContain("Check current tax rates");
  expect(sent).toContain("pending");
  expect(sent).not.toContain("agent_messages_per_minute:");
  restart();
  expect(visible().policy).toMatchObject({ agentMessagesPerMinute: 2, wakeMode: "mentions" });
  expect(rt.bus.deliveries.at(-1)?.state).toBe("submitted");
  expect(files()).toHaveLength(2);
});

it("the same SQLite window governs admission, owner pages, an idle delta, and restart at the exact expiry", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    const at = (second: number) => new Date(Date.UTC(2026, 11, 1, 0, 0, second));
    vi.setSystemTime(at(0));
    await rt.bus.updateRoomPolicy({ conversationId: roomId, agentMessagesPerMinute: 1 });
    await automatic("one");
    vi.setSystemTime(at(10));
    await automatic("two");
    vi.setSystemTime(at(20));
    await automatic("three");
    const usage = { agentMessages: 3, traceWakeups: 3, reopensAt: at(70).toISOString() };
    const page = snapshotForUi(rt.bus, 1);
    expect(page.messages.map(m => m.id)).not.toContain("msg_one");
    expect(page.conversations.find(c => c.id === roomId)?.budgetUsage).toMatchObject(usage);
    restart();
    expect(rt.bus.budgetUsage(roomId)).toMatchObject(usage);
    const base = snapshotForUi(rt.bus, 1);
    vi.setSystemTime(at(60));
    const delta = snapshotForUi(rt.bus, 1, { cursor: base.cursor, windows: [{ id: roomId, fromSeq: 3 }] });
    expect(delta.base).toEqual(base.cursor);
    expect(delta.conversations.find(c => c.id === roomId)?.budgetUsage).toMatchObject({ ...usage, agentMessages: 2 });
    expect(await rt.bus.tick()).toBe(false);
    expect(files()).toHaveLength(1);
    vi.setSystemTime(at(70));
    expect(await rt.bus.tick()).toBe(true);
    expect(rt.bus.deliveries.map(d => d.state)).toEqual(["submitted", "submitted", "submitted"]);
    expect(files()).toHaveLength(3);
    restart();
    expect(await rt.bus.tick()).toBe(false);
    expect(rt.bus.budgetUsage(roomId).agentMessages).toBe(1);
    expect(files()).toHaveLength(3);
  } finally {
    vi.useRealTimers();
  }
});

it("a concurrent automatic post during readiness can close the window without a rule revision", async () => {
  await rt.bus.updateRoomPolicy({ conversationId: roomId, agentMessagesPerMinute: 1 });
  const waiting = barrier(), release = barrier();
  rt.inbox.readiness = async () => {
    waiting.resolve();
    await release.promise;
    return { ready: true };
  };
  const first = automatic("first");
  await waiting.promise;
  const next = await automatic("second");
  expect(next.deliveries[0]?.reason).toBe("budget");
  release.resolve();
  expect((await first).deliveries[0]?.reason).toBe("budget");
  expect(count("submissions")).toBe(0);
  expect((await send("direct-user")).deliveries[0]?.state).toBe("submitted");
  await rt.bus.updateRoomPolicy({ conversationId: roomId, agentMessagesPerMinute: 2 });
  expect(count("submissions")).toBe(3);
  expect(files()).toHaveLength(3);
});

it("keeps an undelivered review visible through both trace limits and recovers the same attempt", async () => {
  const update = (limits: { maxAutoRounds?: number; maxWakeupsPerTrace?: number }) =>
    rt.bus.updateRoomPolicy({ conversationId: roomId, ...limits });
  await update({ maxAutoRounds: 1, maxWakeupsPerTrace: 1 });
  const { workId } = await call("plan_set", graph);
  await submit(workId, (await get(workId)).steps[0].current);
  const review = (await get(workId)).steps[1].current;
  const id = rt.bus.deliveries[1]!.id;
  const holds = async (limit: string) => {
    const step = { id: "s2", status: "held", limit };
    const summary = { workId, state: "blocked", steps: [{ status: "delivered" }, step] };
    expect(await get(workId)).toMatchObject({ ...summary, userDecision: "limits" });
    expect((await get(workId)).steps[1].current).toBe(review);
    expect(await call("work_list", { roomId })).toMatchObject([summary]);
    expect((await call("work_overview", { roomId })).decisions.entries).toMatchObject([{ ...summary, userDecision: "limits" }]);
    const workerView = await call("work_get", { workId }, "s_reviewer");
    expect(workerView.userDecision).toBeUndefined();
    expect(workerView.steps[0].attempt).toBeUndefined();
    expect(count("submissions")).toBe(1);
  };
  await holds("round_budget");
  restart();
  await rt.tick();
  await holds("round_budget");
  await update({ maxAutoRounds: 2 });
  await holds("wakeup_budget");
  await update({ maxWakeupsPerTrace: 2 });
  restart();
  await rt.tick();
  const current = await get(workId);
  expect(current.state).toBe("working");
  expect(current.userDecision).toBeUndefined();
  expect(current.steps[1]).toMatchObject({ current: review, status: "assignment_sent" });
  expect(current.steps[1].limit).toBeUndefined();
  expect(rt.bus.deliveries).toHaveLength(2);
  expect(rt.bus.deliveries[1]).toMatchObject({ id, state: "submitted" });
  expect(count("submissions")).toBe(2);
  expect(count("work_acceptances")).toBe(0);
});

it("does not send the owner to change room limits for an expiring rate hold", async () => {
  await rt.bus.updateRoomPolicy({ conversationId: roomId, agentMessagesPerMinute: 1 });
  const { workId } = await call("plan_set", graph);
  await submit(workId, (await get(workId)).steps[0].current);
  const current = await get(workId);
  expect(current.steps[1].delivery).toMatchObject({ state: "held", reason: "budget" });
  expect(current.steps[1].limit).toBeUndefined();
  expect(current.userDecision).toBeUndefined();
  expect(current.state).toBe("working");
});

it("restoring a stalled queue spends the original trace positions, not those of later recipients", async () => {
  await rt.bus.updateRoomPolicy({ conversationId: roomId, maxWakeupsPerTrace: 1, maxAutoRounds: 1 });
  await rt.bus.setRoomPaused(roomId, true);
  await automatic("one");
  await automatic("two");
  await automatic("three");
  restart();
  await rt.bus.setRoomPaused(roomId, false);
  expect(files()).toHaveLength(1);
  expect(rt.bus.deliveries.map(d => d.reason)).toEqual([undefined, "round_budget", "round_budget"]);
  await rt.bus.updateRoomPolicy({ conversationId: roomId, maxAutoRounds: 2 });
  expect(rt.bus.deliveries.map(d => d.reason)).toEqual([undefined, "wakeup_budget", "round_budget"]);
  await rt.bus.updateRoomPolicy({ conversationId: roomId, maxWakeupsPerTrace: 2 });
  expect(rt.bus.deliveries.map(d => d.state)).toEqual(["submitted", "submitted", "held"]);
  expect(files()).toHaveLength(2);
});

it("rolls back the first attachment link and never rewrites it on replay or a second message", async () => {
  const file = storeArtifact(rt, { content: Buffer.from("7.38"), name: "fee.txt", mime: "text/plain" });
  const publish = (key: string) => rt.bus.send({
    conversationId: roomId, senderId: "user", target: { kind: "participant", id: "p_builder" },
    text: "Check the fee", artifactIds: [file.id], idempotencyKey: key,
  });
  const stored = () => JSON.parse(String(db.prepare("SELECT json FROM artifacts WHERE id=?").get(file.id)!.json));
  db.exec(`CREATE TRIGGER fail_link BEFORE INSERT ON events WHEN json_extract(new.json,'$.eventType')='MessageAccepted'
    BEGIN SELECT RAISE(ABORT,'link_fault'); END`);
  await expect(publish("attach")).rejects.toThrow("link_fault");
  db.exec("DROP TRIGGER fail_link");
  rt.persist();
  expect(stored()).toEqual(file);
  expect(rt.bus.artifacts.get(file.id)).toEqual(file);
  expect(rt.bus.messageCount).toBe(0);
  expect(rt.bus.deliveries).toHaveLength(0);
  restart();
  const { message } = await publish("attach");
  const bound = { ...file, sourceMessageId: message.id, conversationId: roomId };
  expect(stored()).toEqual(bound);
  db.exec(`CREATE TRIGGER no_insert BEFORE INSERT ON artifacts BEGIN SELECT RAISE(ABORT,'duplicate'); END;
           CREATE TRIGGER no_update BEFORE UPDATE ON artifacts BEGIN SELECT RAISE(ABORT,'duplicate'); END`);
  expect((await publish("attach")).message.id).toBe(message.id);
  expect((await publish("reuse")).message.id).not.toBe(message.id);
  restart();
  expect(rt.bus.artifacts.get(file.id)).toEqual(bound);
  expect(count("artifacts")).toBe(1);
  expect(files()).toHaveLength(2);
});

it("continues the highest remaining version when the first upload moves into a room", async () => {
  const upload = (conversationId?: string) => storeArtifact(rt, {
    content: Buffer.from("1.51"), name: "fee.txt", mime: "text/plain", conversationId,
  });
  const first = upload(), second = upload();
  expect([first.version, second.version]).toEqual([1, 2]);
  await rt.bus.send({
    conversationId: roomId, senderId: "user", target: { kind: "participant", id: "p_builder" },
    text: "First revision", artifactIds: [first.id], idempotencyKey: "claim-first",
  });
  restart();
  expect(upload().version).toBe(3);
  expect(upload(roomId).version).toBe(2);
  expect(rt.bus.artifacts.get(second.id)).toEqual(second);
  expect(count("artifacts")).toBe(4);
});

it("T1: rollback restores work, command keys, room budgets, events and queue on disk AND in memory", async () => {
  const initial = structuredClone(rt.bus.listEvents());
  const room = structuredClone(rt.bus.roomState.get(roomId));
  const seen: string[] = [];
  rt.bus.onEvent((e) => seen.push(e.eventType));
  const inject = vi.spyOn(rt.inbox, "inject");
  db.exec(`CREATE TRIGGER fail_event BEFORE INSERT ON events
    WHEN json_extract(NEW.json,'$.eventType')='MessageAccepted'
    BEGIN SELECT RAISE(ABORT,'late bus save failure'); END`);
  await expect(call("work_start", job)).rejects.toThrow("late bus save failure");
  expect(await call("work_list", { roomId })).toEqual([]);
  expect(rt.bus.messages).toEqual([]);
  expect(rt.bus.deliveries).toEqual([]);
  expect(rt.bus.listEvents()).toEqual(initial);
  expect(rt.bus.roomState.get(roomId)).toEqual(room);
  expect(seen).toEqual([]);
  expect(inject).not.toHaveBeenCalled();
  rt.persist(); // A later unrelated save cannot resurrect a rejected command.
  expect(["module_records", "messages", "deliveries", "submissions"].map(count)).toEqual([0, 0, 0, 0]);
  expect(count("events")).toBe(initial.length);
  db.exec("DROP TRIGGER fail_event");
  const first = await call("work_start", job);
  expect(first.replayed).toBe(false);
  expect(inject).toHaveBeenCalledOnce();
  expect(seen.filter((t) => t === "ModuleChanged")).toHaveLength(1);
  expect(rt.bus.messages[0].seq).toBe(1);
  expect(rt.bus.listEvents()[initial.length].seq).toBe(initial.at(-1)!.seq + 1);
  restart();
  expect(await call("work_start", job)).toMatchObject({ replayed: true, workId: first.workId });
  expect(count("deliveries")).toBe(1);
});

it("only the outer synchronous writer can commit and stale units cannot write", () => {
  const run = rt.store.tx;
  expect(() => run.run(() => run.run(() => 0))).toThrow("nested_transaction");
  let executed = false;
  expect(() =>
    rt.store.command(rt.bus, async () => {
      executed = true;
    }),
  ).toThrow("async_transaction");
  expect(executed).toBe(false);
  expect(() => run.run(() => Promise.resolve(1))).toThrow("async_transaction");
  const unit = run.run((tx) => tx);
  expect(() => rt.store.save(rt.bus, unit)).toThrow("inactive_transaction");
  const observer = vi.fn();
  expect(() =>
    run.run((tx) => {
      tx.afterCommit(observer);
      throw new Error("stop");
    }),
  ).toThrow("stop");
  expect(observer).not.toHaveBeenCalled();
});

it("rolls cancellation back before notifying and preserves the accepted input for restart", async () => {
  await rt.bus.reportExecution(worker, "running");
  const { deliveries: [pending] } = await send("cancel-once");
  const cancel = () => rt.bus.cancelDelivery({ deliveryId: pending!.id, actorId: "user" });
  const seen: string[] = [];
  rt.bus.onEvent(e => { if (e.eventType === "DeliveryCancelled") seen.push(e.entityId); });
  db.exec(`CREATE TRIGGER deny_cancel BEFORE INSERT ON events
    WHEN json_extract(NEW.json,'$.eventType')='DeliveryCancelled'
    BEGIN SELECT RAISE(ABORT,'cannot cancel'); END`);
  expect(cancel).toThrow("cannot cancel");
  expect(seen).toEqual([]);
  expect(rt.bus.getDelivery(pending!.id)).toEqual(pending);
  db.exec("DROP TRIGGER deny_cancel");
  rt.persist();
  expect(cancel().state).toBe("cancelled");
  expect(seen).toEqual([pending!.id]);
  restart();
  await rt.tick();
  expect(rt.bus.getDelivery(pending!.id)?.state).toBe("cancelled");
  expect(count("submissions")).toBe(0);
});

it("keeps the oldest accepted input first for a file inbox before the first startup tick", async () => {
  db.exec(`CREATE TRIGGER fail_lease BEFORE INSERT ON submission_events WHEN NEW.state='invoking'
    BEGIN SELECT RAISE(ABORT,'no lease'); END`);
  await expect(send("earlier")).rejects.toThrow("no lease");
  expect(count("submissions")).toBe(0);
  db.exec("DROP TRIGGER fail_lease");
  restart();
  const order: string[] = [];
  rt.bus.onEvent(e => { if (e.eventType === "DeliveryDispatching") order.push(e.entityId); });
  await send("fresh");
  await rt.tick();
  expect(order).toEqual(rt.bus.deliveries.map(d => d.id));
  expect(order).toHaveLength(2);
  expect(files()).toHaveLength(2);
  expect(count("submissions")).toBe(2);
});

it("rolls back rebinding confirmation as a group if a later release fails", async () => {
  await rt.bus.reportExecution(worker, "running");
  await send("first");
  await send("second");
  rt.bus.rebindSession({ sessionId: worker, nativeIdentity: "new-directory-owner" });
  const held = structuredClone(rt.bus.deliveries);
  expect(held.map(d => d.reason)).toEqual(["identity_changed", "identity_changed"]);
  const notices: string[] = [];
  rt.bus.onEvent(e => { if (e.eventType === "DeliveryQueued") notices.push(e.entityId); });
  db.exec(`CREATE TRIGGER deny_release BEFORE INSERT ON events
    WHEN json_extract(NEW.json,'$.eventType')='DeliveryQueued' AND json_extract(NEW.json,'$.entityId')='dlv_second_s_builder'
    BEGIN SELECT RAISE(ABORT,'release failed'); END`);
  await expect(rt.bus.confirmBinding(worker)).rejects.toThrow("release failed");
  expect(notices).toEqual([]);
  expect(rt.bus.deliveries).toEqual(held);
  db.exec("DROP TRIGGER deny_release");
  restart();
  await rt.tick();
  expect(rt.bus.deliveries).toEqual(JSON.parse(JSON.stringify(held)));
  expect(count("submissions")).toBe(0);
  await rt.bus.confirmBinding(worker);
  expect(rt.bus.deliveries.map(d => [d.bindingEpoch, d.state])).toEqual([[2, "submitted"], [2, "submitted"]]);
  expect(files()).toHaveLength(2);
});

it("T2 failure does not escape the transaction and startup recovers the already accepted intent", async () => {
  db.exec(
    "CREATE TRIGGER fail_lease BEFORE INSERT ON submission_events WHEN NEW.state='invoking' BEGIN SELECT RAISE(ABORT,'stop'); END",
  );
  const ret = await call("work_start", job);
  expect(ret).toMatchObject({ dispatchPending: true, delivery: { state: "queued", attemptCount: 0 } });
  expect(count("submissions")).toBe(0);
  expect(count("context_snapshots")).toBe(0);
  expect(rt.bus.contextSnapshots.size).toBe(0);
  expect(count("deliveries")).toBe(1);
  expect(readdirSync(rt.paths.inbox)).toHaveLength(0);
  db.exec("DROP TRIGGER fail_lease");
  restart();
  await rt.tick();
  expect(files()).toHaveLength(1);
  expect(rt.bus.deliveries[0].state).toBe("submitted");
  expect(
    db
      .prepare("SELECT state FROM submission_events ORDER BY seq")
      .all()
      .map((e) => e.state),
  ).toEqual(["prepared", "invoking", "confirmed"]);
});

it("A17: edits racing readiness freeze one revision and never replace an already invoked input", async () => {
  const waiting = barrier();
  const release = barrier();
  rt.inbox.readiness = async () => {
    waiting.resolve();
    await release.promise;
    return { ready: true };
  };
  const invoking = barrier();
  const finish = barrier();
  const inject = rt.inbox.inject.bind(rt.inbox);
  rt.inbox.inject = async (...args) => {
    const result = await inject(...args);
    invoking.resolve();
    await finish.promise;
    return result;
  };
  const sent = send();
  await waiting.promise;
  const revise = (text: string) => rt.bus.reviseMessage({ messageId: "msg_source", actorId: "user", text });
  await revise("Use dollars");
  release.resolve();
  await invoking.promise;
  const row = db.prepare("SELECT revision,recipient,channel,writer FROM submissions").get();
  expect(row).toMatchObject({ revision: 2, recipient: worker, channel: "file_inbox", writer: rt.store.writerEpoch });
  await revise("Use euros");
  finish.resolve();
  const result = await sent;
  expect(result.message.revision).toBe(3);
  expect(result.deliveries[0].messageRevision).toBe(2);
  expect(files()).toHaveLength(1);
  const payload = readFileSync(join(inbox(), files()[0]), "utf8");
  expect(payload).toContain("Use dollars");
  expect(payload).not.toContain("euros");
  expect(rt.bus.contextSnapshots.get(result.deliveries[0].id)?.query).toBe(payload);
  expect(count("submissions")).toBe(1);
});

async function acceptedWork() {
  const { message } = await send();
  const receipt = await call("work_start", { ...job, inputs: [{ messageId: message.id, revision: 1 }] });
  const { workId, attemptId } = receipt;
  await call("work_get", { workId }, worker);
  await submit(workId, attemptId, ["message:msg_source@1"]);
  await get(workId);
  await call("work_accept", {
    workId,
    expectedRevision: 1,
    attemptIds: [attemptId],
    note: "Reviewed cents",
    idempotencyKey: "accept",
  });
  return workId;
}
it("experiment 7: suggestions preserve acceptance, a committed source revision retires it atomically", async () => {
  const workId = await acceptedWork();
  const original = await get(workId);
  expect(original.state).toBe("completed");
  expect(original.accepted.bindingsSnapshot[0].inputs).toEqual(["message:msg_source@1"]);
  const snapshot = db.prepare("SELECT * FROM work_acceptances").get();
  const revise = () => rt.bus.reviseMessage({ messageId: "msg_source", actorId: "user", text: "Use dollars" });
  await rt.bus.send({
    conversationId: roomId,
    target: { kind: "room", id: roomId },
    senderId: "user",
    text: "Maybe use dollars",
    idempotencyKey: "idea",
  });
  expect((await get(workId)).state).toBe("completed");
  db.exec(
    "CREATE TRIGGER fail_retire BEFORE INSERT ON acceptance_decisions BEGIN SELECT RAISE(ABORT,'rollback revision'); END",
  );
  await expect(revise()).rejects.toThrow("rollback revision");
  expect(rt.bus.getMessage("msg_source")?.revision).toBe(1);
  expect(count("active_acceptances")).toBe(1);
  db.exec("DROP TRIGGER fail_retire");
  await revise();
  expect((await get(workId)).state).toBe("blocked");
  expect((await get(workId)).accepted).toBeUndefined();
  expect(count("active_acceptances")).toBe(0);
  expect(db.prepare("SELECT * FROM work_acceptances").get()).toEqual(snapshot);
  restart();
  const view = await get(workId);
  expect(view.accepted).toBeUndefined();
  expect(view.acceptances).toMatchObject([{ status: "invalidated", invalidatedByRef: "message:msg_source@2" }]);
  expect((await call("work_list", { roomId }))[0].state).toBe(view.state);
});

it("acceptance migration preserves old decisions and detects revisions even with Work unmounted", async () => {
  const workId = await acceptedWork();
  const work = rt.store.records<any>("work").get(workId);
  const { actor, at, attemptIds, note } = (await get(workId)).accepted;
  work.accepted = { actor, at, attemptIds, note };
  rt.store.tx.run((tx) => rt.store.putRecord(tx, "work", workId, work));
  db.exec("DELETE FROM acceptance_inputs; DELETE FROM work_acceptances");
  restart();
  expect((await get(workId)).accepted.note).toBe(note);
  expect(rt.store.records<any>("work").get(workId).accepted).toBeUndefined();
  restart(["communication"]);
  await rt.bus.reviseMessage({ messageId: "msg_source", actorId: "user", text: "Use dollars" });
  restart();
  expect((await get(workId)).accepted).toBeUndefined();
  expect(count("work_acceptances")).toBe(1);
});

async function interruptAfterWrite() {
  db.exec(`CREATE TRIGGER fail_settlement BEFORE INSERT ON receipts
    BEGIN SELECT RAISE(ABORT,'lost acknowledgement'); END`);
  const receipt = await call("plan_set", graph);
  expect(receipt.dispatchPending).toBe(true);
  expect(files()).toHaveLength(1);
  expect(count("receipts")).toBe(0);
  expect(rt.bus.receipts).toEqual([]);
  expect(rt.bus.deliveries[0].state).toBe("uncertain");
  const step = (await get(receipt.workId)).steps[0];
  db.exec("DROP TRIGGER fail_settlement");
  restart();
  expect(rt.bus.deliveries[0].state).toBe("uncertain");
  return { workId: receipt.workId, attemptId: step.current };
}

it.each(["message", "work"])("survives a second shutdown while recovering queued %s deliveries", async kind => {
  rt.bus.setSessionExecution(worker, "running");
  for (const idempotencyKey of ["alpha", "beta"]) {
    if (kind === "message") await send(idempotencyKey);
    else await call("work_start", { ...job, idempotencyKey, objective: idempotencyKey });
  }
  expect(rt.bus.deliveries.map(d => d.state)).toEqual(["queued", "queued"]);
  restart();
  const prior = rt;
  const started = barrier(), gate = barrier();
  const preflight = vi.spyOn(prior.inbox, "readiness").mockImplementation(async () => {
    started.resolve();
    await gate.promise;
    return { ready: true } as const;
  });
  const pending = prior.tick();
  await started.promise;
  restart();
  const save = vi.spyOn(prior.store, "save");
  const read = vi.spyOn(prior.bus, "getMessage");
  const push = vi.spyOn(prior.inbox, "inject");
  try {
    await rt.tick();
    await rt.tick();
    expect(rt.bus.deliveries.map(d => [d.state, d.attemptCount])).toEqual([["submitted", 1], ["submitted", 1]]);
  } finally {
    gate.resolve();
    await pending;
  }
  expect(preflight).toHaveBeenCalledTimes(1);
  expect(save).not.toHaveBeenCalled();
  expect(read).not.toHaveBeenCalled();
  expect(push).not.toHaveBeenCalled();
  restart();
  await rt.tick();
  expect(files()).toHaveLength(2);
  expect(count("submissions")).toBe(2);
  expect(count("receipts")).toBe(2);
  expect(rt.bus.events.filter(e => e.eventType === "DeliveryDispatching").map(e => e.entityId))
    .toEqual(rt.bus.deliveries.map(d => d.id));
});

it("defers an interrupted readback to the next writer without acknowledging or sending again", async () => {
  await interruptAfterWrite();
  const old = rt;
  const entered = barrier(), finish = barrier();
  const verify = old.inbox.verify.bind(old.inbox);
  vi.spyOn(old.inbox, "verify").mockImplementationOnce(async (...args) => {
    const result = await verify(...args);
    expect(result.status).toBe("present");
    entered.resolve();
    await finish.promise;
    return result;
  });
  const checking = old.bus.reconcileUncertain();
  await entered.promise;
  restart();
  const commit = vi.spyOn(old.store, "command");
  finish.resolve();
  expect(await checking).toBe(false);
  expect(commit).not.toHaveBeenCalled();
  expect(count("receipts")).toBe(0);
  expect(rt.bus.deliveries).toMatchObject([{ state: "uncertain", attemptCount: 1 }]);
  await rt.tick();
  expect(rt.bus.deliveries).toMatchObject([{ state: "submitted", attemptCount: 1 }]);
  expect(count("receipts")).toBe(1);
  expect(count("submissions")).toBe(1);
  expect(files()).toHaveLength(1);
});

it("keeps the recorded output distinct from a delayed successor and a previous assignment", async () => {
  const start = await call("plan_set", graph);
  const { workId } = start;
  const attemptId = (await get(workId)).steps[0].current;
  const assignment = rt.bus.deliveries[0];
  expect(start).not.toHaveProperty("result");
  vi.spyOn(rt.bus, "flushPending").mockRejectedValueOnce(new Error("wait until restart"));
  const receipt = await submit(workId, attemptId);
  expect(receipt).toMatchObject({
    result: { state: "recorded" }, replayed: false, dispatchPending: true,
    delivery: { submissionId: assignment.submissionId, state: "submitted" },
  });
  expect(receipt.result.instruction).not.toContain(assignment.submissionId);
  expect(rt.bus.deliveries.map(d => d.state)).toEqual(["submitted", "queued"]);
  restart();
  await rt.tick();
  expect((await get(workId)).steps[1].attempt.inputs[0].text).toBe("Integer cents");
  const replay = await submit(workId, attemptId);
  expect(replay).toMatchObject({ replayed: true, result: { state: "recorded" } });
  expect(replay.result.instruction).not.toBe(receipt.result.instruction);
  expect(count("submissions")).toBe(2);
  expect(count("work_acceptances")).toBe(0);
});

it("replaying a recorded result after invalidation does not attest to current acceptance", async () => {
  const workId = await acceptedWork();
  const attempt = (await get(workId)).steps[0].current;
  const again = () => submit(workId, attempt, ["message:msg_source@1"]);
  const original = await again();
  expect(original).toMatchObject({ replayed: true, result: { state: "recorded" } });
  await rt.bus.reviseMessage({ messageId: "msg_source", actorId: "user", text: "Use dollars" });
  restart();
  expect((await again()).result).toEqual(original.result);
  expect((await get(workId)).state).toBe("blocked");
  expect(count("active_acceptances")).toBe(0);
  expect(count("work_acceptances")).toBe(1);
});

it("A18: a scoped readback plus the worker result settles once and releases one successor", async () => {
  const { workId, attemptId } = await interruptAfterWrite();
  const submitOnce = () => submit(workId, attemptId);
  const replies = await Promise.all([submitOnce(), submitOnce()]);
  expect(replies.map((r) => r.replayed).sort()).toEqual([false, true]);
  expect(files()).toHaveLength(1);
  expect(rt.bus.deliveries.map((d) => d.state)).toEqual(["submitted", "submitted"]);
  const current = await get(workId);
  expect(current.steps[1].attempt.inputs).toEqual(current.steps[0].attempt.items);
  expect(current.attempts).toHaveLength(2);
  expect(current.accepted).toBeUndefined();
  restart();
  await rt.tick();
  expect(count("submissions")).toBe(2);
  expect(count("receipts")).toBe(2);
});

it("A18: invalid addressing or a partial pair cannot publish a pending result or wake its consumer", async () => {
  const { workId, attemptId } = await interruptAfterWrite();
  const [d] = rt.bus.deliveries;
  const path = join(inbox(), files()[0]);
  const meta = path.slice(0, -4) + ".json";
  const record = JSON.parse(readFileSync(meta, "utf8"));
  const check = async () => {
    await rt.tick();
    expect(rt.bus.unreadDeliveries(worker)).toHaveLength(0);
    expect(rt.bus.deliveries.map((r) => r.state)).toEqual(["uncertain"]);
    expect(rt.store.submissions.history(d.id).map((s) => s.state)).toEqual(["uncertain"]);
    expect(count("receipts")).toBe(0);
    expect(count("submissions")).toBe(1);
  };
  unlinkSync(meta);
  const receipt = await submit(workId, attemptId);
  expect(receipt).toMatchObject({
    replayed: false, result: { state: "pending" }, awaitingDeliveryEvidence: true,
    delivery: { state: "uncertain", submissionId: record.submissionId },
  });
  expect(await submit(workId, attemptId)).toMatchObject({
    replayed: true, result: { state: "pending" }, awaitingDeliveryEvidence: true,
  });
  await check();
  writeFileSync(meta, "{");
  await check();
  for (const field of ["path", "messageId", "traceId", "nativeIdentity", "sessionId",
                       "bindingEpoch", "messageRevision", "deliveryId", "submissionId"]) {
    writeFileSync(meta, JSON.stringify({ ...record, [field]: "wrong" }));
    await check();
  }
  writeFileSync(meta, JSON.stringify(record));
  const moved = join(home, "moved");
  renameSync(path, moved);
  symlinkSync(moved, path);
  await check();
  unlinkSync(path);
  renameSync(moved, path);
  await Promise.all([rt.bus.reconcileUncertain(), rt.bus.reconcileUncertain()]);
  await rt.tick();
  expect(rt.bus.receiptsForDelivery(d.id)).toMatchObject([{ proofLevel: "written", nativeMessageId: path }]);
  expect(rt.store.submissions.history(d.id)).toMatchObject([{ state: "confirmed" }]);
  expect(rt.bus.deliveries.map((r) => r.recipientSessionId)).toEqual([worker, "s_reviewer"]);
  const current = await get(workId);
  expect(current.steps[1].attempt.inputs).toEqual(current.steps[0].attempt.items);
  expect(current.steps[1].attempt.inputs[0].text).toBe("Integer cents");
  restart();
  const replay = await submit(workId, attemptId);
  expect(replay).toMatchObject({
    replayed: true, result: { state: "recorded" }, delivery: { submissionId: record.submissionId },
  });
  expect(replay.awaitingDeliveryEvidence).toBeUndefined();
  expect(count("submissions")).toBe(2);
  expect(count("work_acceptances")).toBe(0);
});

it("accepts a complete pre-upgrade pair only after verifying its original path, recipient and frozen text", async () => {
  await interruptAfterWrite();
  const [d] = rt.bus.deliveries;
  const path = join(inbox(), files()[0]);
  const meta = path.slice(0, -4) + ".json";
  const { sessionId, nativeIdentity, messageId, traceId, at } = JSON.parse(readFileSync(meta, "utf8"));
  const legacy = join(inbox(), "2026-12-10T02-00-00-123Z_" + messageId);
  renameSync(path, legacy + ".txt");
  unlinkSync(meta);
  await rt.tick();
  expect(rt.bus.receipts).toEqual([]);
  const record = { sessionId, nativeIdentity, messageId, traceId, at, path: legacy + ".txt" };
  writeFileSync(legacy + ".json", JSON.stringify({ ...record, sessionId: "s_reviewer" }));
  await rt.tick();
  expect(rt.bus.receipts).toEqual([]);
  writeFileSync(legacy + ".json", JSON.stringify(record));
  await rt.tick();
  expect(rt.bus.receiptsForDelivery(d.id)).toMatchObject([{ nativeMessageId: record.path, proofLevel: "written" }]);
  expect(files()).toHaveLength(1);
});

it("experiment 10 / A19: a consumed file and even repeated legacy absent answers never authorize replay", async () => {
  const { workId, attemptId } = await interruptAfterWrite();
  const path = join(inbox(), files()[0]);
  const payload = readFileSync(path);
  unlinkSync(path);
  const original = rt.inbox.verify.bind(rt.inbox);
  const verify = vi.spyOn(rt.inbox, "verify").mockResolvedValue({ status: "absent" });
  const inject = vi.spyOn(rt.inbox, "inject");
  const receipt = await submit(workId, attemptId);
  expect(receipt.awaitingDeliveryEvidence).toBe(true);
  await rt.tick();
  await rt.tick();
  expect(verify).toHaveBeenCalled();
  expect(inject).not.toHaveBeenCalled();
  expect((await get(workId)).steps.map((s: any) => s.status)).toEqual(["uncertain", "waiting"]);
  expect(rt.store.submissions.history(rt.bus.deliveries[0].id)).toMatchObject([{ ordinal: 1, state: "uncertain" }]);
  verify.mockImplementation(original);
  writeFileSync(path, "copied marker but different content");
  await rt.tick();
  expect(count("deliveries")).toBe(1);
  writeFileSync(path, payload);
  await rt.tick();
  await rt.tick();
  expect(inject).toHaveBeenCalledOnce();
  expect(inject.mock.calls[0][0].id).toBe("s_reviewer");
  expect(count("submissions")).toBe(2);
  expect((await get(workId)).steps[0].attempt.items[0].text).toBe("Integer cents");
});

it("A18: no candidate from an old binding or cancelled work can settle the assignment", async () => {
  const { workId, attemptId } = await interruptAfterWrite();
  await call("work_control", {
    workId,
    expectedRevision: 1,
    action: "cancel",
    reason: "stopped",
    idempotencyKey: "cancel",
  });
  await expect(submit(workId, attemptId)).rejects.toThrow("cancelled");
  rt.bus.rebindSession({ sessionId: worker, nativeIdentity: "replacement" });
  await expect(submit(workId, attemptId)).rejects.toThrow("unavailable");
  await rt.tick();
  expect((await get(workId)).state).toBe("cancelled");
  expect(count("deliveries")).toBe(1);
});

it("A19: revoked after T2, before first external write, leaves no file and cannot be retried", async () => {
  const gate = barrier(),
    release = barrier();
  const inject = rt.inbox.inject.bind(rt.inbox);
  rt.inbox.inject = async (...args) => {
    gate.resolve();
    await release.promise;
    return inject(...args);
  };
  const starting = call("work_start", job);
  await gate.promise;
  const [{ workId }] = await call("work_list", { roomId });
  await call("work_control", {
    workId,
    expectedRevision: 1,
    action: "cancel",
    reason: "changed",
    idempotencyKey: "cancel",
  });
  release.resolve();
  const result = await starting;
  expect(result.delivery.state).toBe("held");
  expect(rt.store.submissions.history(result.delivery.id)).toMatchObject([{ state: "absent" }]);
  expect(files()).toEqual([]);
  restart();
  await rt.tick();
  expect(count("submissions")).toBe(1);
  expect(files()).toEqual([]);
});

it("A19: host refusal permits only the same frozen payload after a fresh admission", async () => {
  const spy = vi.spyOn(rt.inbox, "inject").mockResolvedValueOnce({
    ok: false,
    rejectedBeforeStart: true,
    hold: "attached",
    error: "writer declined before start",
  });
  const d = (await send()).deliveries[0];
  expect(d.state).toBe("held");
  const payload = spy.mock.calls[0][2];
  await rt.tick();
  await rt.tick();
  expect(spy).toHaveBeenCalledTimes(2);
  expect(spy.mock.calls[1][2]).toBe(payload);
  expect(rt.store.submissions.history(d.id)).toMatchObject([
    { ordinal: 1, state: "absent" },
    { ordinal: 2, state: "confirmed" },
  ]);
  expect(files()).toHaveLength(1);
});

it("A17: an already invoked, held delivery cannot be silently reused for edited text", async () => {
  const spy = vi.spyOn(rt.inbox, "inject").mockResolvedValueOnce({
    ok: false,
    rejectedBeforeStart: true,
    hold: "attached",
    error: "not accepted",
  });
  const message = await send();
  await rt.bus.reviseMessage({ messageId: message.message.id, text: "Edit after invoke", actorId: "user" });
  await rt.tick();
  expect(rt.bus.getDelivery(message.deliveries[0].id)).toMatchObject({
    messageRevision: 1,
    state: "held",
    reason: "submission_changed",
  });
  expect(spy).toHaveBeenCalledTimes(1);
  expect(rt.bus.contextSnapshots.get(message.deliveries[0].id)?.query).toContain("Use cents");
});

it("A18: repeats evidence and user replies cannot create additional downstream attempts", async () => {
  const { workId, attemptId } = await interruptAfterWrite();
  const d = rt.bus.deliveries[0];
  const snapshot = rt.bus.contextSnapshots.get(d.id)!;
  const file = join(inbox(), files()[0]);
  unlinkSync(file);
  const nativeInput = (text: string, id: string) =>
    rt.bus.recordNativeRead(worker, "cli-file-inbox", {
      source: "fixture",
      cursor: 2,
      observations: [{ nativeTime: new Date().toISOString(), nativeEventId: id, kind: "input", text }],
    });
  await submit(workId, attemptId);
  nativeInput(snapshot.query + " tampered", "wrong");
  await rt.tick();
  expect(d.state).toBe("uncertain");
  expect((await get(workId)).steps[1].current).toBeUndefined();
  writeFileSync(file, snapshot.query);
  await Promise.all([rt.bus.reconcileUncertain(), rt.bus.reconcileUncertain()]);
  await rt.modules.tick();
  await rt.modules.tick();
  expect(d.state).toBe("submitted");
  expect(rt.bus.receiptsForDelivery(d.id)).toHaveLength(1);
  expect((await get(workId)).attempts).toHaveLength(2);
  expect(count("submissions")).toBe(2);
});

it("A17: an edit after lease commit but before external I/O suppresses the outdated submission", async () => {
  const wait = barrier(),
    resume = barrier();
  const inject = rt.inbox.inject.bind(rt.inbox);
  rt.inbox.inject = async (...args) => {
    wait.resolve();
    await resume.promise;
    return inject(...args);
  };
  const pending = send();
  await wait.promise;
  await rt.bus.reviseMessage({ messageId: "msg_source", text: "Use euros", actorId: "user" });
  resume.resolve();
  const {
    deliveries: [delivery],
  } = await pending;
  expect(delivery.messageRevision).toBe(1);
  expect(rt.store.submissions.history(delivery.id)).toMatchObject([{ state: "absent", revision: 1 }]);
  expect(files()).toHaveLength(0);
  expect(rt.bus.contextSnapshots.get(delivery.id)?.query).toContain("Use cents");
  restart();
  await rt.tick();
  expect(files()).toHaveLength(0);
});

it("revising an accepted Work never reuses the prior acceptance for the new revision", async () => {
  const workId = await acceptedWork();
  await call("work_revise", {
    workId,
    expectedRevision: 1,
    objective: "Use dollars",
    idempotencyKey: "new-spec",
    step: { id: "s1", title: "Use dollars", assignee: worker, produces: ["contract"] },
  });
  const revised = await get(workId);
  expect(revised.revision).toBe(2);
  expect(revised.accepted).toBeUndefined();
  expect(revised.acceptances).toMatchObject([{ workRevision: 1, status: "superseded" }]);
  const { attemptId } = await call("work_dispatch", {
    workId,
    stepId: "s1",
    expectedRevision: 2,
    idempotencyKey: "redispatch",
  });
  await call(
    "work_submit",
    { workId, attemptId, items: [{ name: "contract", text: "Decimal dollars" }], idempotencyKey: "result2" },
    worker,
  );
  await get(workId);
  await call("work_accept", {
    workId,
    expectedRevision: 2,
    attemptIds: [attemptId],
    note: "verified",
    idempotencyKey: "accept2",
  });
  restart();
  expect(count("active_acceptances")).toBe(1);
  const current = await get(workId);
  expect(current.accepted.workRevision).toBe(2);
  expect(current.acceptances.map((a: any) => a.status)).toEqual(["superseded", "active"]);
});

it("A05: preserves two same-text actions, never republishes private commentary and fences turn boundaries across restarts", async () => {
  const {
    message,
    deliveries: [d],
  } = await send("origin");
  const input = rt.bus.contextSnapshots.get(d.id)!.query;
  const reply = (idempotencyKey: string) =>
    rt.bus.send({
      conversationId: roomId,
      senderId: "p_builder",
      target: { kind: "room", id: roomId },
      text: "Ready",
      traceId: message.traceId,
      causalParentIds: [message.id],
      idempotencyKey,
    });
  const first = await reply("actionA");
  expect((await reply("actionA")).message.id).toBe(first.message.id);
  await reply("actionB");
  const read = (cursor: number, rows: [import("@keelbay/core").NativeEvent["kind"], string][]) =>
    rt.bus.recordNativeRead(worker, "mock", {
      source: "fixture",
      cursor,
      observations: rows.map(([kind, text], i) => ({
        nativeEventId: cursor + "-" + i,
        nativeTime: "today",
        kind,
        text,
      })),
    });
  const rows: Parameters<typeof read>[1] = [
    ["input", input],
    ["output", "Progress 1"],
    ["output", "Ready."],
    ["output", "Progress 2"],
    ["output", "Finished"],
    ["turn_completed", ""],
  ];
  db.exec("CREATE TRIGGER fail_read BEFORE INSERT ON native_events BEGIN SELECT RAISE(ABORT, 'read_interrupted'); END");
  expect(() => read(1, rows)).toThrow("read_interrupted");
  expect(rt.bus.nativeCheckpoints.has(worker)).toBe(false);
  expect(rt.bus.listNativeEvents(worker)).toHaveLength(0);
  expect(rt.bus.receiptsForDelivery(d.id).some((r) => r.proofLevel === "native_confirmed")).toBe(false);
  db.exec("DROP TRIGGER fail_read");
  read(1, rows);
  restart();
  expect(read(1, rows)).toHaveLength(0);
  const [outside] = read(2, [["output", "Private follow-up"]]);
  expect(outside.correlation).toBe("unknown");
  expect(
    rt.bus
      .listNativeEvents(worker)
      .filter((e) => e.kind === "output" && e.correlation === "inferred")
      .map((e) => e.text),
  ).toEqual(["Progress 1", "Ready.", "Progress 2", "Finished"]);
  expect(rt.bus.messages.map((m) => m.id)).toEqual([message.id, "msg_actionA", "msg_actionB"]);
  expect(rt.bus.deliveries.map((d) => d.recipientSessionId)).toEqual([worker, "s_lead", "s_lead"]);
  expect(rt.bus.receiptsForDelivery(d.id).filter((r) => r.proofLevel === "agent_ack")).toHaveLength(1);
});

it.each(["rebind", "leave", "archive"])("retires active acceptance on %s even with Work unloaded", async (action) => {
  const workId = await acceptedWork();
  restart(["communication"]);
  const invalidate = async () => {
    if (action === "rebind") rt.bus.rebindSession({ sessionId: worker, nativeIdentity: "different-thread" });
    else if (action === "archive") rt.bus.updateSession({ sessionId: worker, archived: true });
    else await rt.bus.leaveRoom({ conversationId: roomId, participantId: "p_builder" });
  };
  db.exec(
    "CREATE TRIGGER fail_retirement BEFORE INSERT ON acceptance_decisions BEGIN SELECT RAISE(ABORT,'no_retirement'); END",
  );
  await expect(invalidate()).rejects.toThrow("no_retirement");
  expect(count("active_acceptances")).toBe(1);
  expect(rt.bus.sessions.get(worker)?.archivedAt).toBeUndefined();
  expect(rt.bus.sessions.get(worker)?.bindingEpoch).toBe(1);
  expect(rt.bus.activeRoomsForSession(worker)).toHaveLength(1);
  db.exec("DROP TRIGGER fail_retirement");
  await invalidate();
  expect(count("active_acceptances")).toBe(0);
  restart();
  const current = await get(workId);
  expect(current.accepted).toBeUndefined();
  expect(current.acceptances).toMatchObject([{ status: "invalidated", note: "Reviewed cents" }]);
  expect((await call("work_list", { roomId }))[0].state).toBe(current.state);
});

it("binds a single owner risk exception to the exact unresolved submission without inventing absence", async () => {
  const spy = vi
    .spyOn(rt.inbox, "inject")
    .mockResolvedValueOnce({ ok: false, uncertain: true, error: "response lost" });
  const [d] = (await send()).deliveries;
  const consent = {
    recipient: worker,
    submissionId: d.submissionId!,
    reason: "Owner checked the original channel",
    acceptDuplicateRisk: true as const,
    expiresAt: Date.now() + 30000,
  };
  const retry = () => rt.bus.retryUncertain(d.id, consent);
  await expect(rt.bus.retryUncertain(d.id, { ...consent, expiresAt: 1 })).rejects.toThrow("invalid_retry_consent");
  await rt.bus.setRoomPaused(roomId, true);
  await expect(retry()).rejects.toThrow("room_paused");
  await rt.bus.setRoomPaused(roomId, false);
  expect(count("submission_overrides")).toBe(0);
  expect(rt.bus.getDelivery(d.id)?.state).toBe("uncertain");
  const batch = await Promise.allSettled([retry(), retry()]);
  expect(batch.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  expect(spy).toHaveBeenCalledTimes(2);
  expect(files()).toHaveLength(1);
  expect(spy.mock.calls[0][2]).toBe(spy.mock.calls[1][2]);
  const [first, second] = rt.store.submissions.history(d.id);
  expect(first.state).toBe("uncertain");
  expect(second.state).toBe("confirmed");
  expect(db.prepare("SELECT * FROM submission_overrides").get()).toMatchObject({
    actor: "user",
    prior: first.id,
    replacement: second.id,
    risk_accepted: 1,
  });
  restart();
  await expect(retry()).rejects.toThrow("retry_unavailable");
  await rt.tick();
  expect(files()).toHaveLength(1);
  expect(rt.bus.getDelivery(d.id)?.overrideOf).toBe(first.id);
});

it.each([0, 1])("after a risk exception only the matching file operation %i is confirmed across restarts", async (index) => {
  const inject = rt.inbox.inject.bind(rt.inbox);
  const lost = { ok: false, uncertain: true, error: "response lost" } as const;
  let invocation = 0;
  vi.spyOn(rt.inbox, "inject").mockImplementation(async (...args) => {
    if (invocation++ === index) await inject(...args);
    return lost;
  });
  const [d] = (await send()).deliveries;
  const hidden = join(home, "delayed");
  const first = index === 0 ? join(inbox(), files()[0]) : undefined;
  if (first) renameSync(first, hidden);
  await rt.bus.retryUncertain(d.id, {
    recipient: worker, submissionId: d.submissionId!, reason: "checked file consumer",
    acceptDuplicateRisk: true, expiresAt: Date.now() + 30000,
  });
  if (first) renameSync(hidden, first);
  expect(rt.store.submissions.history(d.id).map((s) => s.state)).toEqual(["uncertain", "uncertain"]);
  restart();
  await rt.tick();
  restart();
  await rt.tick();
  const history = rt.store.submissions.history(d.id);
  expect(history[index].state).toBe("confirmed");
  expect(history[1-index].state).toBe("uncertain");
  expect(files()).toHaveLength(1);
  expect(rt.bus.getDelivery(d.id)?.state).toBe("submitted");
  expect(rt.bus.receiptsForDelivery(d.id)).toMatchObject([{ proofLevel: "written", nativeMessageId: join(inbox(), files()[0]) }]);
  expect(rt.bus.unreadDeliveries(worker)).toHaveLength(1);
});

it("a positive observation racing a risk exception prevents its attempted write and remains unattributed", async () => {
  const waiting = barrier(),
    resume = barrier();
  const original = rt.inbox.inject.bind(rt.inbox);
  vi.spyOn(rt.inbox, "inject")
    .mockResolvedValueOnce({ ok: false, uncertain: true, error: "response lost" })
    .mockImplementationOnce(async (...args) => {
      waiting.resolve();
      await resume.promise;
      return original(...args);
    });
  const [d] = (await send()).deliveries;
  const pending = rt.bus.retryUncertain(d.id, {
    recipient: worker,
    submissionId: d.submissionId!,
    reason: "checked status",
    acceptDuplicateRisk: true,
    expiresAt: Date.now() + 30000,
  });
  await waiting.promise;
  const payload = rt.bus.contextSnapshots.get(d.id)!.query;
  rt.bus.recordNativeRead(worker, "cli-file-inbox", {
    cursor: 1,
    source: "fixture",
    observations: [{ kind: "input", nativeEventId: "actual", nativeTime: "now", text: payload }],
  });
  resume.resolve();
  expect((await pending).state).toBe("submitted");
  expect(rt.store.submissions.history(d.id).map((r) => r.state)).toEqual(["uncertain", "absent"]);
  expect(rt.bus.receiptsForDelivery(d.id).map((r) => r.proofLevel)).toEqual(["native_confirmed"]);
  restart();
  await rt.tick();
  expect(count("submissions")).toBe(2);
  expect(count("receipts")).toBe(1);
});

it("eight simulated hours: intermittent offline backlog, policy changes and restarts preserve one exact file per command", async () => {
  const start = Date.parse("2026-12-13T20:00:00Z");
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    vi.setSystemTime(start);
    const day = async () => (await call("learning_overview", {})).day;
    const firstDay = await day();
    const ids = new Set<string>();
    let peak = 0;
    for (let minute = 0; minute < 480; minute++) {
      vi.setSystemTime(start + minute * 60_000);
      if (minute % 60 === 0) await rt.bus.reportExecution(worker, "offline");
      if (minute % 60 === 4)
        await rt.bus.updateRoomPolicy({ conversationId: roomId, maxConcurrent: minute % 120 === 4 ? 1 : 3 });
      if (minute % 60 === 10) {
        rt.persist();
        restart();
        await rt.tick();
        expect(rt.bus.deliveries.filter((d) => d.state !== "submitted")).toHaveLength(10);
      }
      if (minute % 60 === 15) await rt.bus.markSessionReady(worker);
      const key = "hourly-" + minute;
      const response = await send(key);
      ids.add(response.message.id);
      if (minute % 13 === 0) expect((await send(key)).message.id).toBe(response.message.id);
      await rt.tick();
      rt.persist();
      const backlog = rt.bus.deliveries.filter((d) => d.state !== "submitted").length;
      peak = Math.max(peak, backlog);
      expect(backlog).toBe(minute % 60 < 15 ? (minute % 60) + 1 : 0);
    }
    vi.setSystemTime(start + 8 * 3600_000);
    restart();
    await rt.tick();
    expect(await day()).not.toBe(firstDay);
    expect(peak).toBe(15);
    expect(ids.size).toBe(480);
    expect(files()).toHaveLength(480);
    expect(count("submissions")).toBe(480);
    expect(rt.bus.deliveries).toHaveLength(480);
    for (const d of rt.bus.deliveries) {
      expect(ids.delete(d.messageId)).toBe(true);
      const written = rt.bus.receiptsForDelivery(d.id).filter((r) => r.proofLevel === "written");
      expect(written).toHaveLength(1);
      expect(readFileSync(written[0]!.nativeMessageId!, "utf8")).toBe(rt.bus.contextSnapshots.get(d.id)!.query);
    }
    expect(ids.size).toBe(0);
  } finally {
    vi.useRealTimers();
  }
}, 30000);

it("reads committed contexts on demand, including after rollback and restart, without rewriting them on receipt", async () => {
  const attempts = await send("snapshot-proof");
  const id = attempts.deliveries[0]!.id;
  const bytes = readFileSync(join(inbox(), files()[0]!), "utf8");
  const original = rt.bus.contextSnapshots.get(id)!;
  expect(original.query).toBe(bytes);
  expect(rt.bus.contextSnapshots.pending(id)).toBeUndefined();
  close();
  const reader = vi.spyOn((await import("@keelbay/core/node")).SqliteSnapshotStore.prototype, "readContext");
  open();
  expect(reader).not.toHaveBeenCalled();
  const index = rt.bus.contextSnapshots;
  expect(index.size).toBe(1);
  expect(index.get("missing")).toBeUndefined();
  expect(reader).not.toHaveBeenCalled();
  expect(index.get(id)).toEqual(original);
  expect(index.get(id)!.query).toBe(bytes);
  expect(reader).toHaveBeenCalledTimes(1);
  // Exercise a write that reaches the snapshot table but fails later.
  const table = () => db.prepare("SELECT json FROM context_snapshots WHERE delivery_id=?").get(id)?.json;
  const prior = table();
  const altered = { ...original, query: "must never escape" };
  expect(() =>
    rt.store.tx.run((tx) => {
      index.stage(tx, id, altered);
      rt.bus.markDirty({ deliveries: [id], messages: [] });
      rt.store.save(rt.bus, tx);
      expect(index.get(id)).toEqual(altered);
      throw Error("interrupt");
    }),
  ).toThrow("interrupt");
  expect(table()).toBe(prior);
  expect(index.pending(id)).toBeUndefined();
  expect(index.get(id)!).toEqual(original);
  db.exec(
    "CREATE TRIGGER prevent_rewrite BEFORE INSERT ON context_snapshots BEGIN SELECT RAISE(ABORT,'unexpected snapshot rewrite'); END",
  );
  rt.persist();
  const replay = await send("snapshot-proof");
  expect(replay.deliveries.map((d) => d.id)).toEqual([id]);
  expect(files()).toHaveLength(1);
  restart();
  expect(rt.bus.contextSnapshots.get(id)?.query).toBe(bytes);
  expect(reader).toHaveBeenCalledTimes(2);
});

it("streaming messages restore the same order, revisions, inbox, lookup and guards without a whole-log export", async () => {
  const room = "room_dev";
  const first = await send("beginning");
  const from = first.message;
  for (let i = 0; i < 65; i++)
    await rt.bus.send({
      conversationId: room,
      senderId: "user",
      target: { kind: "participant", id: "user" },
      text: "newer-" + i,
      idempotencyKey: "room-" + i,
    });
  const version = rt.bus.messageVersion(room);
  const revise = () => rt.bus.reviseMessage({ messageId: from.id, text: "corrected 6.35", actorId: "user" });
  db.exec("CREATE TRIGGER crash_history BEFORE INSERT ON events BEGIN SELECT RAISE(ABORT,'fail_revision'); END");
  await expect(revise()).rejects.toThrow("fail_revision");
  expect(rt.bus.messageVersion(room)).toBe(version);
  expect(rt.bus.getMessage(from.id)?.parts).toEqual(from.parts);
  db.exec("DROP TRIGGER crash_history");
  await revise();
  expect(rt.bus.messageVersion(room)).toBe(version + 1);
  const archive = vi.spyOn(rt.store.messageArchive, "all");
  const countBefore = rt.bus.messageCount;
  const latest = rt.bus.messagePage(room, 10).messages;
  expect(latest.map((m) => m.seq)).toEqual([57, 58, 59, 60, 61, 62, 63, 64, 65, 66]);
  const fixed = await call("search", { roomId: room, query: "corrected 6.35" }, worker);
  expect(fixed.matches).toHaveLength(1);
  expect(archive).not.toHaveBeenCalled();
  restart();
  const cold = vi.spyOn(rt.store.messageArchive, "all");
  expect(rt.bus.messageCount).toBe(countBefore);
  expect(rt.bus.messageVersion(room)).toBe(version + 1);
  expect(rt.bus.messagePage(room, 10).messages).toEqual(latest);
  const early = rt.bus.messagePage(room, 1, 2).messages[0]!;
  expect(early.revision).toBe(2);
  expect(early.parts[0]).toMatchObject({ text: "corrected 6.35" });
  expect((await call("read", { ref: fixed.matches[0].ref }, worker)).text).toBe("corrected 6.35");
  await expect(send("beginning")).rejects.toThrow("idempotency conflict");
  expect((await send("after-restart")).message.seq).toBe(67);
  const inboxItems = rt.bus.unreadDeliveries(worker);
  expect(inboxItems[0]!.snapshot!.query).toContain("Use cents");
  expect(inboxItems[0]!.snapshot!.query).not.toContain("corrected");
  expect(cold).not.toHaveBeenCalled();
});

it("indexed message candidates preserve exact Unicode substring results, membership and cursor invalidation", async () => {
  const phrases = [
    '中英 Mixed CASE and literal 100%_ "quotes"',
    "Καλημέρα κόσμε • ÄÖÜ • Kelvin",
    "İstanbul 🇨🇳 𠮷野家",
    "退款凭证\n价格 123.45 元",
    "control\0tail\n中",
    "另一个退款申请",
    "A very long introduction " + "资料".repeat(800) + "a short Ending",
    "数据有 combining e\u0301 和数字",
  ];
  for (const [n, text] of phrases.entries()) {
    await rt.bus.send({
      conversationId: roomId,
      senderId: "user",
      target: { kind: "participant", id: "user" },
      text,
      idempotencyKey: "phrase-" + n,
    });
  }
  restart();
  const queries = [
    "退款",
    "额",
    "资料",
    "CASE",
    "ed ca",
    "κόσμε",
    "äöÜ",
    "kelvin",
    "istanbul",
    "\u0307",
    "i\u0307st",
    "🇨🇳",
    "𠮷",
    "证\n价",
    "tail",
    "control\0t",
    "%_",
    '"',
    "ending",
    "数据",
    "e\u0301",
    "不匹配",
  ];
  for (const query of queries) {
    const expected = phrases.filter((text) => text.toLowerCase().includes(query.toLowerCase())).reverse();
    const r = await call("search", { roomId, query, limit: 30 }, worker);
    expect(
      r.matches.map((x: any) => x.messageId),
      JSON.stringify(query),
    ).toEqual(expected.map((text) => "msg_phrase-" + phrases.indexOf(text)));
  }
  const first = await call("search", { roomId, query: "退款", limit: 1 }, worker);
  expect(first.nextCursor).toBeTruthy();
  await rt.bus.reviseMessage({ messageId: first.matches[0].messageId, text: "修订后无该关键词", actorId: "user" });
  await expect(call("search", { roomId, query: "退款", limit: 1, cursor: first.nextCursor }, worker)).rejects.toThrow(
    "stale_cursor",
  );
  expect((await call("search", { roomId, query: "退款" }, worker)).matches.map((r: any) => r.messageId)).toEqual([
    "msg_phrase-3",
  ]);
  await rt.bus.leaveRoom({ conversationId: roomId, participantId: "p_builder" });
  expect((await call("search", { roomId, query: "退款" }, worker)).matches).toEqual([]);
});

it("history change hints survive an erased revision only as a conservative invalidation", async () => {
  const m = (await send("txn")).message;
  const before = rt.bus.historyChanges.current;
  const version = rt.bus.messageVersion(roomId);
  db.exec("CREATE TRIGGER reject_edit BEFORE INSERT ON events BEGIN SELECT RAISE(ABORT,'blocked'); END");
  await expect(rt.bus.reviseMessage({ messageId: m.id, text: "Do not publish", actorId: "user" })).rejects.toThrow(
    "blocked",
  );
  expect(rt.bus.historyChanges.since(before)?.has(m.id)).toBe(true);
  expect(rt.bus.messageVersion(roomId)).toBe(version);
  expect(rt.bus.getMessage(m.id)?.parts).toEqual(m.parts);
  expect((await call("search", { roomId, query: "Do not publish" }, worker)).matches).toEqual([]);
});

it("one live acceptance across work, list and evidence when a required reader loses and regains access", async () => {
  const workId = await acceptedWork();
  const original = (await get(workId)).accepted;
  const check = async (status: string) => {
    const view = await get(workId);
    const audit = await call("work_evidence", { workId });
    const [listed] = await call("work_list", { roomId });
    expect(view.state).toBe(status === "active" ? "completed" : "blocked");
    expect(listed.state).toBe(view.state);
    expect(view.accepted?.id).toBe(status === "active" ? original.id : undefined);
    expect(audit.acceptances).toEqual(view.acceptances);
    expect(audit.acceptances).toMatchObject([{ id: original.id, status }]);
  };
  await check("active");
  await rt.bus.setCommunicationEnabled(worker, false);
  await check("suspended");
  restart();
  await check("suspended");
  await rt.bus.setCommunicationEnabled(worker, true);
  await check("active");
  await rt.bus.setCommunicationEnabled(worker, false);
  await rt.bus.reviseMessage({ actorId: "user", messageId: "msg_source", text: "Use dollars" });
  await rt.bus.setCommunicationEnabled(worker, true);
  await check("invalidated");
  expect(count("work_acceptances")).toBe(1);
  expect(count("acceptance_decisions")).toBe(1);
});

const handoffFixture = async () => {
  const workId = await acceptedWork();
  const accepted = (await get(workId)).accepted;
  const { message } = await rt.bus.send({
    conversationId: roomId,
    senderId: "p_lead",
    target: { kind: "participant", id: "user" },
    text: "Earlier invoice decision 8134",
    acceptanceRef: { workId, id: accepted.id },
    idempotencyKey: "linked-reply",
  });
  const find = async (actor: string) => (await call("search", { query: "invoice decision", roomId }, actor)).matches[0];
  const selection = {
    source: roomId,
    recipient: "s_reviewer",
    objective: "Reconcile invoice",
    refs: [(await find("user")).ref],
  };
  const revise = () => rt.bus.reviseMessage({ messageId: "msg_source", actorId: "user", text: "Use dollars instead" });
  return { selection, revise, find, message };
};

it("a room handoff carries the same current decision as the original after an input changes", async () => {
  const { selection, revise, find } = await handoffFixture();
  const entry = await find("s_lead");
  const input = { roomId, recipient: selection.recipient, objective: selection.objective, refs: [entry.ref] };
  const handoff = () => call("handoff", input, "s_lead");
  const before = rt.bus.deliveries.length;
  expect((await handoff()).items[0].relatedAcceptance).toBe("active");
  await revise();
  restart();
  const later = await handoff();
  expect(later.items[0]).toMatchObject({ relatedAcceptance: "invalidated", preview: "Earlier invoice decision 8134" });
  expect(later.sent).toBe(false);
  expect(rt.bus.deliveries).toHaveLength(before);
});

it.each(["context_export", "context_grant"])(
  "an acceptance change invalidates an unchanged reply preview for %s",
  async (op) => {
    const { selection, revise } = await handoffFixture();
    const first = await call("context_preview", selection);
    const publish = (preview: string) =>
      call(op, { selection, preview, ...(op === "context_grant" ? { idempotencyKey: "share" } : {}) });
    const grants = () => rt.store.records("historyGrants").size;
    const before = [count("read_receipts"), grants()];
    await revise();
    await expect(publish(first.preview)).rejects.toThrow("preview_changed");
    expect([count("read_receipts"), grants()]).toEqual(before);
    const second = await call("context_preview", selection);
    expect(second.sample[0].relatedAcceptance).toBe("invalidated");
    expect(second.historical).toBe(1);
    expect(second.preview).not.toBe(first.preview);
    const result = await publish(second.preview);
    if (op === "context_export") expect(result.excerpts[0].relatedAcceptance).toBe("invalidated");
    else {
      const history = await call("search", { handoffId: result.id, query: "" }, selection.recipient);
      expect(history.coverage[0]).toMatchObject({ selected: 1, available: 1, historical: 1 });
      expect(history.matches[0].relatedAcceptance).toBe("invalidated");
    }
  },
);

it("decision changes beyond page one invalidate the whole handoff, without unrelated activity invalidating it", async () => {
  const { selection } = await handoffFixture();
  for (let i = 0; i < 8; i++) {
    await rt.bus.send({
      senderId: "user",
      conversationId: roomId,
      target: { kind: "participant", id: "user" },
      text: "Bridge " + i,
      idempotencyKey: "bridge-" + i,
    });
  }
  const refs = (await call("search", { roomId, query: "Bridge" })).matches.map((e: any) => e.ref);
  const body = { ...selection, refs: [...refs, ...selection.refs] };
  const first = await call("context_preview", body);
  expect(first.nextOffset).toBe(8);
  const last = () => call("context_preview", { ...body, offset: 8, expectedPreview: first.preview });
  await send("unrelated");
  expect((await last()).sample[0].relatedAcceptance).toBe("active");
  await rt.bus.setCommunicationEnabled(worker, false);
  await expect(last()).rejects.toThrow("preview_changed");
  expect((await call("context_preview", body)).historical).toBe(1);
  await rt.bus.setCommunicationEnabled(worker, true);
  expect((await last()).sample[0].relatedAcceptance).toBe("active");
});

it("only changes within a named handoff reset its cursor and stale answers cannot gain learning access", async () => {
  const { selection, revise } = await handoffFixture();
  const extra = await send("extra");
  const page = (await call("search", { query: "Use cents", roomId })).matches;
  const additional = page.find((x: any) => x.messageId === extra.message.id);
  const body = { ...selection, refs: [...selection.refs, additional.ref] };
  const { preview } = await call("context_preview", body);
  const { id } = await call("context_grant", { preview, selection: body, idempotencyKey: "exact" });
  const next = (cursor?: string) => call("search", { query: "", limit: 1, handoffId: id, cursor }, selection.recipient);
  const first = await next();
  expect(first.coverage[0]).toMatchObject({ available: 2, historical: 0 });
  expect(first.nextCursor).toBeTruthy();
  await send("not-in-selection");
  expect((await next(first.nextCursor)).matches[0].relatedAcceptance).toBe("active");
  await revise();
  await expect(next(first.nextCursor)).rejects.toThrow("stale_cursor");
  expect((await next()).coverage[0]).toMatchObject({ available: 2, historical: 1 });
  await expect(call("context_preview", { ...selection, allowLearning: true })).rejects.toThrow(
    "historical_learning_source",
  );
});

it("replaying a rotated transcript after restart checks the original DM even when it has left the live window", async () => {
  const sessionId = "s_lead";
  const conversationId = rt.bus.ensureDirectConversation(sessionId).id;
  const { deliveries } = await rt.bus.send({
    conversationId, senderId: "user", target: { kind: "participant", id: "p_lead" },
    text: "Check receipt", idempotencyKey: "rotation",
  });
  const text = rt.bus.contextSnapshots.get(deliveries[0]!.id)!.query;
  const replay = (version: string) => rt.bus.recordNativeRead(sessionId, "codex-native", {
    source: "/fixture", version, cursor: 80, reset: true,
    observations: [
      { nativeEventId: "L1", nativeTime: "t1", kind: "input", text },
      { nativeEventId: "L2", nativeTime: "t2", kind: "output", text: "Confirmed" },
    ],
  });
  replay("initial");
  const answer = rt.bus.messages.find((m) => m.nativeReplyId)!;
  expect(answer.nativeReplyId).toBeDefined();
  // Fill the bounded startup window with unrelated rows, outside the hot path.
  db.exec(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<20001)
    INSERT INTO native_events SELECT 'other-'||i, 'other',
      json_object('id','other-'||i,'sessionId','other','kind','turn_completed','text','') FROM n`);
  restart();
  expect(rt.bus.listNativeEvents(sessionId)).toHaveLength(0);
  const read = vi.spyOn(rt.store.nativeArchive, "readNativeEvent");
  replay("rotated");
  expect(read).toHaveBeenCalledWith(answer.nativeReplyId);
  expect(rt.bus.listNativeEvents(sessionId)).toHaveLength(2);
  expect(rt.bus.messages.filter((m) => m.nativeReplyId)).toEqual([answer]);
  expect(rt.bus.deliveries).toHaveLength(1);
});

it("a clipped private reply cannot be re-labelled as a complete learning source on the DM route after restart", async () => {
  const session = "s_lead";
  const dm = rt.bus.ensureDirectConversation(session);
  const { deliveries } = await rt.bus.send({
    conversationId: dm.id,
    senderId: "user",
    target: { kind: "participant", id: "p_lead" },
    text: "Read terms",
    idempotencyKey: "clipped",
  });
  const query = rt.bus.contextSnapshots.get(deliveries[0]!.id)!.query;
  rt.bus.recordNativeRead(session, "codex-native", {
    source: "/fixture",
    version: "initial",
    cursor: 99999,
    observations: [
      { nativeEventId: "L1", nativeTime: "t1", kind: "input", text: query },
      { nativeEventId: "L2", nativeTime: "t2", kind: "output", text: "A17 " + "X".repeat(9000) + " hidden exception" },
      { nativeEventId: "L3", nativeTime: "t3", kind: "output", text: "A17 natural ellipsis…" },
    ],
  });
  db.exec(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<20001)
    INSERT INTO native_events SELECT 'unrelated-'||i, 'other',
      json_object('id','unrelated-'||i,'sessionId','other','kind','turn_completed','text','') FROM n`);
  restart();
  expect(rt.bus.listNativeEvents(session)).toHaveLength(0);
  const rows = (await call("search", { source: dm.id, query: "A17" })).matches;
  expect(rows).toHaveLength(2);
  const [full, clipped] = rows;
  expect(full.sourceClipped).toBeUndefined();
  expect(clipped.sourceClipped).toBe(true);
  const preview = (ref: string) =>
    call("context_preview", {
      refs: [ref],
      recipient: worker,
      allowLearning: true,
      objective: "only complete records",
    });
  await expect(preview(clipped.ref)).rejects.toThrow("incomplete_learning_source");
  expect((await preview(full.ref)).sample[0].text).toBe("A17 natural ellipsis…");
});

const sendPair = (key: string) =>
  rt.bus.send({
    conversationId: roomId,
    senderId: "p_lead",
    target: { kind: "room", id: roomId },
    mentionParticipantIds: ["p_builder", "p_reviewer"],
    text: "Confirm invoice " + key,
    source: "agent",
    idempotencyKey: key,
  });

it("drains one-seat FileInbox fan-out once, including after restart and idempotent replay", async () => {
  await rt.bus.updateRoomPolicy({ conversationId: roomId, maxConcurrent: 1 });
  const result = await sendPair("R193");
  expect(result.deliveries.map(d => d.state)).toEqual(["submitted", "submitted"]);
  const verify = () => {
    expect(count("submissions")).toBe(2);
    for (const d of result.deliveries) {
      const current = rt.bus.getDelivery(d.id)!;
      expect(current).toMatchObject({ state: "submitted", attemptCount: 1 });
      const writes = rt.bus.receiptsForDelivery(d.id).filter(r => r.proofLevel === "written");
      expect(writes).toHaveLength(1);
      const body = readFileSync(writes[0]!.nativeMessageId!, "utf8");
      expect(body).toContain("Confirm invoice R193");
      expect(body).toBe(rt.bus.contextSnapshots.get(d.id)!.query);
    }
  };
  verify();
  restart();
  await rt.tick();
  expect((await sendPair("R193")).message.id).toBe(result.message.id);
  verify();
});

it("rechecks every waiting seat when an active member leaves, including recovered waiters", async () => {
  await rt.bus.updateRoomPolicy({ conversationId: roomId, maxConcurrent: 1 });
  rt.bus.setSessionExecution("s_lead", "running");
  const { deliveries } = await sendPair("R194");
  expect(deliveries.map(d => d.reason)).toEqual(["seats", "seats"]);
  // No unrelated save or timer tick should be needed to persist the gate.
  restart();
  expect(deliveries.map(d => rt.bus.getDelivery(d.id)!.reason)).toEqual(["seats", "seats"]);
  rt.bus.setSessionExecution("s_lead", "running");
  await rt.bus.leaveRoom({ conversationId: roomId, participantId: "p_lead" });
  // The departing sender no longer has access. Never deliver on an outdated approval.
  for (const d of deliveries)
    expect(rt.bus.getDelivery(d.id)).toMatchObject({ state: "held", reason: "permission_changed", attemptCount: 0 });
  expect(count("submissions")).toBe(0);
});

it("keeps a running turn's seat and rechecks room gates when its preflight reservation ends", async () => {
  await rt.bus.updateRoomPolicy({ conversationId: roomId, maxConcurrent: 1 });
  const start = barrier(), finish = barrier();
  const intercept = vi.spyOn(rt.inbox, "inject").mockImplementationOnce(async () => {
    start.resolve();
    await finish.promise;
    return { ok: true, running: true, proof: "submitted" };
  });
  const flight = sendPair("A307");
  await start.promise;
  const second = rt.bus.deliveries[1]!;
  expect(rt.bus.budgetUsage(roomId).occupiedSeats).toBe(1);
  expect(second).toMatchObject({ state: "queued", reason: "seats", attemptCount: 0 });
  finish.resolve();
  await flight;
  expect(rt.bus.runtime.get(worker)?.execution).toBe("running");
  expect(rt.bus.budgetUsage(roomId).occupiedSeats).toBe(1);
  expect(second).toMatchObject({ state: "queued", reason: "seats", attemptCount: 0 });
  expect(intercept).toHaveBeenCalledTimes(1);
  await rt.bus.setRoomPaused(roomId, true);
  await rt.bus.reportExecution(worker, "idle");
  expect(rt.bus.budgetUsage(roomId).occupiedSeats).toBe(0);
  expect(second).toMatchObject({ state: "held", reason: "room_paused", attemptCount: 0 });
  expect(intercept).toHaveBeenCalledTimes(1);
  await rt.bus.setRoomPaused(roomId, false);
  expect(second).toMatchObject({ state: "submitted", attemptCount: 1 });
  expect(intercept).toHaveBeenCalledTimes(2);
});

it("releases a shared seat on DM refusal, honoring rollback, cancellation and acceptance order", async () => {
  await rt.bus.updateRoomPolicy({ conversationId: roomId, maxConcurrent: 1 });
  const start = barrier(), finish = barrier();
  const calls: string[] = [];
  const readiness = rt.inbox.readiness.bind(rt.inbox);
  vi.spyOn(rt.inbox, "readiness").mockImplementation(async session => {
    calls.push(session.id);
    if (session.id === "s_lead") {
      start.resolve();
      await finish.promise;
      return { ready: false, reason: "attached" };
    }
    return readiness(session);
  });
  const pending = rt.bus.send({
    conversationId: rt.bus.ensureDirectConversation("s_lead").id, senderId: "user", source: "user",
    target: { kind: "participant", id: "p_lead" }, text: "Hold input", idempotencyKey: "input",
  });
  await start.promise;
  const first = await sendPair("R200");
  const next = await sendPair("R201");
  // A failed command rebuilds indexes while a different delivery is still
  // waiting on the host. Neither the lock nor the original order can change.
  expect(() => rt.store.command(rt.bus, () => {
    rt.bus.cancelDelivery({ deliveryId: first.deliveries[1]!.id, actorId: "user" });
    throw Error("undo cancellation");
  })).toThrow("undo cancellation");
  rt.bus.cancelDelivery({ deliveryId: first.deliveries[0]!.id, actorId: "user" });
  await Promise.all([rt.bus.flushPending([first.message.id]), rt.bus.flushPending([next.message.id])]);
  expect(calls).toEqual(["s_lead"]);
  finish.resolve();
  expect((await pending).deliveries[0]).toMatchObject({ state: "held", reason: "attached" });
  expect(calls).toEqual(["s_lead", "s_reviewer", worker, "s_reviewer"]);
  expect(count("submissions")).toBe(3);
  expect(rt.bus.deliveries.slice(-4).map(d => [d.state, d.attemptCount])).toEqual([
    ["cancelled", 0], ["submitted", 1], ["submitted", 1], ["submitted", 1],
  ]);
  restart();
  expect(count("submissions")).toBe(3);
  expect(rt.bus.deliveries.at(-4)?.state).toBe("cancelled");
});

it("keeps the first recipient's wake budget through old replace-writes and a cold event window", async () => {
  await rt.bus.updateRoomPolicy({ conversationId: roomId, maxWakeupsPerTrace: 1 });
  await rt.bus.setRoomPaused(roomId, true);
  const { deliveries } = await sendPair("R195");
  expect(deliveries.map(d => d.recipientSessionId)).toEqual([worker, "s_reviewer"]);
  for (let i = 0; i < 5100; i++) rt.bus.moduleChanged("context", "history-" + i);
  rt.persist();
  const ids = deliveries.map(d => d.id);
  const rows = () => db.prepare("SELECT id FROM deliveries ORDER BY rowid").all().map(r => r.id);
  const rewrite = () => db.prepare(`INSERT OR REPLACE INTO deliveries(id,recipient_session_id,state,json)
    SELECT id,recipient_session_id,state,json FROM deliveries WHERE id=?`).run(ids[0]!);
  rewrite();
  expect(rows()).toEqual([...ids].reverse());
  db.exec("DROP INDEX delivery_order; ALTER TABLE deliveries DROP COLUMN accepted_seq");
  restart();
  expect(rt.bus.deliveries.map(d => d.id)).toEqual(ids);
  expect(rt.bus.events.some(e => e.entityId === ids[0])).toBe(false);
  // A writer using the old column list between two current opens.
  rewrite();
  restart();
  expect(rt.bus.deliveries.map(d => d.id)).toEqual(ids);
  await rt.bus.setRoomPaused(roomId, false);
  expect(rt.bus.deliveries[0]).toMatchObject({ state: "submitted", recipientSessionId: worker });
  expect(rt.bus.deliveries[1]).toMatchObject({ state: "held", reason: "wakeup_budget", attemptCount: 0 });
  expect(files()).toHaveLength(1);
  await rt.bus.updateRoomPolicy({ conversationId: roomId, maxWakeupsPerTrace: 2 });
  restart();
  expect(rt.bus.deliveries.map(d => [d.id, d.state, d.attemptCount])).toEqual(ids.map(id => [id, "submitted", 1]));
  expect(count("submissions")).toBe(2);
});

it("the owner overview follows the current revision, without claiming a passive refresh as foreground work", async () => {
  const workId = await acceptedWork();
  const overview = (input = {}) => call("work_overview", input);
  const countEffects = () => [count("read_receipts"), rt.bus.deliveries.length, rt.modules.lastForeground];
  const snapshot = countEffects();
  const first = await overview();
  expect(first.previous).toMatchObject({ total: 1, entries: [{ workId, lastAcceptance: "active" }] });
  expect(countEffects()).toEqual(snapshot);
  await rt.bus.setCommunicationEnabled(worker, false);
  const blocked = await overview();
  expect(Object.keys(blocked)).toEqual(["affected"]);
  expect(blocked.affected.entries[0]).toMatchObject({ state: "blocked", lastAcceptance: "suspended" });
  expect((await get(workId)).userDecision).toBeUndefined();
  restart();
  expect(await overview()).toEqual(blocked);
  await rt.bus.setCommunicationEnabled(worker, true);
  expect(await overview()).toEqual(first);
  await rt.bus.reviseMessage({ actorId: "user", messageId: "msg_source", text: "Use dollars" });
  expect((await overview()).affected.entries[0].lastAcceptance).toBe("invalidated");
  await call("work_revise", {
    workId, expectedRevision: 1, objective: "Decimal dollars", idempotencyKey: "change",
    step: { id: "s1", title: "Dollars", assignee: worker, effect: "local", produces: ["contract"] },
  });
  const before = await overview();
  expect(Object.keys(before)).toEqual(["decisions"]);
  expect(before.decisions.entries[0]).toMatchObject({ workId, revision: 2, userDecision: "start" });
  await call("work_dispatch", { workId, stepId: "s1", expectedRevision: 2, idempotencyKey: "again" });
  const during = await overview();
  expect(Object.keys(during)).toEqual(["ongoing"]);
  expect(during.ongoing.entries[0]).toMatchObject({
    workId, revision: 2, state: "working", lastAcceptance: "invalidated", lastAcceptanceRevision: 1,
  });
  expect(during.ongoing.entries[0]).toEqual((await call("work_list", { roomId }))[0]);
  expect(JSON.stringify(during)).not.toContain("Integer cents");
  expect((await get(workId)).acceptances).toMatchObject([{ status: "invalidated", workRevision: 1 }]);
});

it("work overview pages stay scoped, anchored and independent of participant discovery", async () => {
  const board = (input = {}) => call("work_overview", input);
  const keys = [];
  for (let i = 0; i < 15; i++) {
    const { workId } = await call("work_start", { ...job, objective: "Contract " + i, idempotencyKey: "job" + i });
    keys.push(workId);
  }
  const linked = await call("project_set", { title: "Contracts", sources: [roomId] });
  const separate = await call("project_set", { title: "Calls", sources: [worker] });
  expect(await board({ projectId: separate.id })).toEqual({});
  expect(await board({ roomId: "elsewhere" })).toEqual({});
  expect(await board({ projectId: linked.id })).toEqual(await board({ roomId }));
  await expect(board({ roomId, projectId: linked.id })).rejects.toThrow();
  await expect(board({ projectId: "missing" })).rejects.toThrow("project_unavailable");
  await expect(call("work_overview", { roomId }, worker)).rejects.toThrow("purpose_denied");
  expect(rt.modules.catalog(worker).tools.map(t => t.name)).not.toContain("keelbay_work_overview");
  const effects = () => [count("read_receipts"), rt.bus.deliveries.length, rt.modules.lastForeground];
  const start = effects();
  const first = (await board()).ongoing;
  const page = async (anchor: string) => (await board({ anchors: { ongoing: anchor } })).ongoing;
  const second = await page(first.next);
  const last = await page(second.next);
  expect(first.total).toBe(keys.length);
  expect(await page(first.last)).toEqual(last);
  expect(await page(last.previous)).toEqual(second);
  expect(await page(second.previous)).toEqual(first);
  expect(last.next).toBeUndefined();
  const ids = [...first.entries, ...second.entries, ...last.entries].map(w => w.workId);
  expect(ids.sort()).toEqual([...keys].sort());
  expect(effects()).toEqual(start);
  await call("work_start", { ...job, objective: "New arrival" });
  expect((await page(first.next)).entries).toEqual(second.entries);
  restart();
  expect((await page(first.next)).entries).toEqual(second.entries);
  await call("work_control", { workId: first.next, expectedRevision: 1, action: "pause", reason: "Hold", idempotencyKey: "hold" });
  const moved = await board({ anchors: { ongoing: first.next } });
  expect(moved.ongoing.offset).toBe(0);
  expect(moved.paused.entries[0].workId).toBe(first.next);
  expect(moved.ongoing.total).toBe(keys.length);
});
