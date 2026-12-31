import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRuntime, type DaemonRuntime, seedDemoRoom } from "./runtime.js";
import { plan } from "./modules/plan.js";
import { z } from "zod";

const roomId = "room_dev";
const agent = "s_lead",
  b = "s_builder",
  c = "s_reviewer";
const first = { effect: "local", id: "s1", assignee: "@builder", title: "Contract", produces: ["contract"] };
const second = {
  effect: "local",
  id: "s2",
  assignee: "@reviewer",
  title: "Check",
  produces: ["review"],
  inputs: [{ stepId: "s1", item: "contract" }],
};
const single = {
  effect: "local",
  roomId,
  objective: "Contract",
  assignee: "@builder",
  requiredItems: ["contract"],
  idempotencyKey: "start",
};
const graph = { roomId, steps: [first, second], objective: "Contract", autoDispatch: true, idempotencyKey: "set" };
let rt: DaemonRuntime;
let home: string;
const old = process.env.KEELBAY_HOME;
const call = async (name: string, body: object, actor = "user"): Promise<any> =>
  rt.modules.call(actor, "keelbay_" + name, body);
const get = (workId: string, actor = "user") => call("work_get", { workId }, actor);
const submit = (workId: string, attemptId: string, name = "contract", actor = b, consumed: string[] = []) =>
  call(
    "work_submit",
    { workId, attemptId, items: [{ name, text: "result-" + name }], consumed, idempotencyKey: "send-" + attemptId },
    actor,
  );
const restart = async (modules?: string[]) => {
  rt.modules.close();
  rt.store.close();
  rt = createRuntime({ hydrate: true, modules });
  await rt.modules.tick();
};
beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), "keelbay-modules-"));
  process.env.KEELBAY_HOME = home;
  rt = createRuntime();
  await seedDemoRoom(rt);
  rt.persist();
});
afterEach(() => {
  rt.modules.close();
  rt.store.close();
  rmSync(home, { force: true, recursive: true });
  if (old) process.env.KEELBAY_HOME = old;
  else delete process.env.KEELBAY_HOME;
});

describe("Keelbay capabilities", () => {
  it("isolates modules, checks dependencies, and removes tools and lifecycle registrations", async () => {
    await restart(["communication", "work"]);
    expect(rt.modules.catalog("user").modules).toEqual(["communication", "work"]);
    await expect(call("plan_set", graph)).rejects.toThrow("module_unavailable");
    let disposed = 0;
    rt.modules.mount({
      name: "probe",
      requires: ["work"],
      install(h) {
        h.tool("probe", "Probe", z.strictObject({}), true, () => 42);
        return () => {
          disposed++;
        };
      },
    });
    expect(rt.modules.call("user", "probe", {})).toBe(42);
    rt.modules.remove("probe");
    expect(disposed).toBe(1);
    expect(() => rt.modules.call("user", "probe", {})).toThrow("module_unavailable");
    const w = await call("work_start", single);
    expect(w.attemptId).toBeTruthy();
    rt.modules.mount(plan);
    rt.modules.remove("communication");
    expect(rt.modules.catalog("user").modules).toEqual([]);
    expect(() => rt.modules.mount(plan)).toThrow("missing_service");
    await restart(["context"]);
    expect(rt.modules.catalog(b).tools.map((t) => t.name)).toEqual([
      "keelbay_search",
      "keelbay_read",
      "keelbay_handoff",
      "keelbay_handoffs",
      "keelbay_handoff_update",
    ]);
  });

  it("recovers an interrupted submission by proving the original file instead of dispatching twice", async () => {
    // Keep the actual pre-injection disk state but lose the save after the file reaches the worker.
    const inject = rt.inbox.inject.bind(rt.inbox);
    rt.inbox.inject = async (...args) => {
      const result = await inject(...args);
      rt.store.save = () => {
        throw Error("simulated crash before receipt");
      };
      return result;
    };
    const accepted = await call("work_start", single);
    expect(accepted).toMatchObject({ dispatchPending: true, delivery: { state: "uncertain" } });
    await restart();
    expect(rt.bus.deliveries[0].state).toBe("uncertain");
    const replay = await call("work_start", single);
    expect(replay.replayed).toBe(true);
    await rt.bus.reconcileUncertain();
    expect(rt.bus.deliveries[0].state).toBe("submitted");
    const inbox = rt.inbox.inboxDir(rt.bus.sessions.get(b)!);
    expect(readdirSync(inbox).filter((f) => f.endsWith(".txt"))).toHaveLength(1);
    expect((await get(replay.workId)).attempts).toHaveLength(1);
  });

  it.each(["work_start", "plan_set"])(
    "room discovery for %s follows the real request, never the internal objective or deliverables",
    async (op) => {
      rt.modules.authorize({ expectedRevision: rt.modules.roomRevision(roomId), roomId, sessionId: agent, delegate: true, auto: true, accept: true });
      const { message, deliveries } = await rt.bus.send({
        conversationId: roomId,
        senderId: "user",
        target: { kind: "room", id: roomId },
        text: "Calculate A17 refund",
        idempotencyKey: "discover-user",
      });
      const origin = {
        id: deliveries.find((d) => d.recipientSessionId === agent)!.submissionId!,
        messageId: message.id,
      };
      const payload = {
        ...(op === "work_start" ? single : { ...graph, steps: [first] }),
        objective: "private instructions about invoice 489",
      };
      const create = () => rt.modules.call(agent, "keelbay_" + op, payload, undefined, origin) as Promise<any>;
      const { workId } = await create();
      expect((await create()).replayed).toBe(true);
      const list = () => call("work_list", { roomId, includeRoom: true }, c);
      const reads = () => rt.store.reads.forWork(workId);
      const before = reads(),
        sent = rt.bus.deliveries.length;
      expect(await call("work_list", { roomId }, c)).toEqual([]);
      const summary = {
        access: "summary",
        workId,
        owner: agent,
        ownerAlias: "lead",
        state: "working",
        request: { messageId: message.id, revision: 1, excerpt: "Calculate A17 refund" },
      };
      expect(await list()).toEqual([summary]);
      expect(await call("work_list", { roomId, includeRoom: true }, b)).toMatchObject([
        { objective: payload.objective },
      ]);
      await expect(get(workId, c)).rejects.toThrow("unavailable");
      const w = await get(workId);
      const attemptId = w.steps[0].current;
      await expect(
        call("work_open", { workId, attemptId, ref: "output:" + attemptId + "/contract" }, c),
      ).rejects.toMatchObject({ status: 404 });
      await expect(
        call(
          "work_control",
          { workId, action: "pause", reason: "probe", expectedRevision: 1, idempotencyKey: "change" },
          c,
        ),
      ).rejects.toMatchObject({ status: 403 });
      expect(reads()).toEqual(before);
      expect(rt.bus.deliveries).toHaveLength(sent);
      await submit(workId, attemptId);
      await get(workId, agent);
      await call(
        "work_accept",
        {
          workId,
          expectedRevision: 1,
          attemptIds: [attemptId],
          note: "private verification",
          idempotencyKey: "accept",
        },
        agent,
      );
      await restart();
      expect(await list()).toEqual([{ ...summary, state: "completed" }]);
      await rt.bus.reviseMessage({ messageId: message.id, text: "Revised private question", actorId: "user" });
      expect(await list()).toEqual([]);
      expect((await get(workId, agent)).state).toBe("completed");
    },
  );

  it("discovery requires an authorized room source, not a client claim, DM, explicit target or a prior grant", async () => {
    rt.modules.authorize({ expectedRevision: rt.modules.roomRevision(roomId), roomId, sessionId: agent, delegate: true, auto: true, accept: true });
    const list = () => call("work_list", { roomId, includeRoom: true }, c);
    const launch = async (key: string, conversationId = roomId) => {
      const { message, deliveries } = await rt.bus.send({
        conversationId,
        senderId: "user",
        target: key === "targeted" ? { kind: "participant", id: "p_lead" } : { kind: "room", id: conversationId },
        mentionParticipantIds: key === "mentioned" ? ["p_lead"] : [],
        text: key,
        idempotencyKey: "message-" + key,
      });
      const origin = { id: deliveries[0]!.submissionId!, messageId: message.id };
      await expect(
        call("work_start", { ...single, roomRequest: { messageId: message.id, revision: 1 } }, agent),
      ).rejects.toMatchObject({ status: 422 });
      return rt.modules.call(
        agent,
        "keelbay_work_start",
        { ...single, idempotencyKey: key },
        undefined,
        origin,
      ) as Promise<any>;
    };
    await call("work_start", single, agent);
    await launch("targeted");
    await launch("mentioned");
    await launch("personal", rt.bus.ensureDirectConversation(agent).id);
    expect(await list()).toEqual([]);
    await launch("ordinary");
    expect(await list()).toHaveLength(1);
    await rt.bus.leaveRoom({ conversationId: roomId, participantId: "p_reviewer" });
    expect(await list()).toEqual([]);
    await rt.bus.joinRoom({ conversationId: roomId, participantId: "p_reviewer" });
    expect(await list()).toEqual([]);
    const fresh = await launch("after-join");
    expect(await list()).toMatchObject([{ workId: fresh.workId }]);
    await call(
      "work_revise",
      {
        workId: fresh.workId,
        expectedRevision: 1,
        objective: "new private goal",
        step: first,
        idempotencyKey: "revise",
      },
      agent,
    );
    expect(await list()).toEqual([]);
    await launch("ordinary-again");
    expect(await list()).toHaveLength(1);
    rt.modules.authorize({ expectedRevision: rt.modules.roomRevision(roomId), roomId, sessionId: agent, delegate: false, auto: false, accept: false });
    expect(await list()).toEqual([]);
    rt.modules.authorize({ expectedRevision: rt.modules.roomRevision(roomId), roomId, sessionId: agent, delegate: true, auto: true, accept: true });
    expect(await list()).toEqual([]);
  });

  it("isolates a cross-room origin and rejects a stale or unrelated initiating turn", async () => {
    const other = rt.bus.createRoom({ id: "outside", title: "Other", createdBy: "user" }).id;
    for (const participantId of ["p_lead", "p_builder", "p_reviewer"])
      await rt.bus.joinRoom({ conversationId: other, participantId });
    for (const id of [roomId, other])
      rt.modules.authorize({ expectedRevision: rt.modules.roomRevision(id), roomId: id, sessionId: agent, delegate: true, auto: true, accept: true });
    const { message, deliveries } = await rt.bus.send({
      conversationId: roomId,
      senderId: "user",
      target: { kind: "room", id: roomId },
      text: "Check A17",
      idempotencyKey: "prompt",
    });
    const origin = { id: deliveries[0]!.submissionId!, messageId: message.id };
    const create = (roomId: string, key: string, id = origin.id) =>
      rt.modules.call(agent, "keelbay_work_start", { ...single, roomId, idempotencyKey: key }, undefined, {
        ...origin,
        id,
      }) as Promise<any>;
    const list = (roomId: string) => call("work_list", { roomId, includeRoom: true }, c);
    await expect(create(roomId, "fake", "not-this-turn")).rejects.toThrow("turn_source_unavailable");
    expect(await call("work_list", {})).toEqual([]);
    await create(other, "outside");
    expect(await list(other)).toEqual([]);
    expect(await list(roomId)).toEqual([]);
    const { workId } = await create(roomId, "inside");
    await call(
      "work_control",
      { workId, action: "cancel", reason: "sensitive", expectedRevision: 1, idempotencyKey: "stop" },
      agent,
    );
    expect(await list(roomId)).toMatchObject([{ workId, state: "cancelled" }]);
    expect(JSON.stringify(await list(roomId))).not.toContain("sensitive");
    await rt.bus.reviseMessage({ messageId: message.id, actorId: "user", text: "Check A18" });
    await expect(create(roomId, "outdated")).rejects.toThrow("turn_source_unavailable");
    expect(await list(roomId)).toEqual([]);
  });

  it("resolves a clipped public request through the reader's own context and follows the live owner alias", async () => {
    rt.modules.authorize({ expectedRevision: rt.modules.roomRevision(roomId), roomId, sessionId: agent, delegate: true, auto: true, accept: true });
    const text = "x".repeat(159) + "💡 order-179";
    const { message, deliveries } = await rt.bus.send({
      conversationId: roomId,
      senderId: "user",
      target: { kind: "room", id: roomId },
      text,
      idempotencyKey: "long-request",
    });
    const origin = { id: deliveries[0]!.submissionId!, messageId: message.id };
    const { workId } = (await rt.modules.call(agent, "keelbay_work_start", single, undefined, origin)) as any;
    const list = () => call("work_list", { roomId, includeRoom: true }, c);
    const count = rt.bus.deliveries.length;
    const reads = rt.store.reads.forWork(workId);
    const [entry] = await list();
    expect(entry.request).toEqual({
      excerpt: "x".repeat(159), truncated: true, ref: expect.any(String), messageId: message.id, revision: 1,
    });
    const ref = entry.request.ref;
    expect((await call("search", { roomId, query: "order-179" }, c)).matches[0].ref).toBe(ref);
    expect((await call("read", { ref }, c)).text).toBe(text);
    await expect(call("read", { ref }, b)).rejects.toThrow("unavailable");
    await expect(get(workId, c)).rejects.toThrow("unavailable");
    rt.bus.updateSession({ sessionId: agent, alias: "new-name" });
    expect((await list())[0]).toMatchObject({ owner: agent, ownerAlias: "new-name", request: { ref } });
    expect(await call("work_list", { roomId })).toMatchObject([{ owner: agent, workId }]);
    expect(rt.store.reads.forWork(workId)).toEqual(reads);
    expect(rt.bus.deliveries).toHaveLength(count);
    await restart(["communication", "work"]);
    const [withoutContext] = await list();
    expect(withoutContext.request.truncated).toBe(true);
    expect(withoutContext.request).not.toHaveProperty("ref");
    expect(withoutContext.ownerAlias).toBe("new-name");
    await restart();
    expect((await list())[0].request.ref).toBe(ref);
    await rt.bus.leaveRoom({ conversationId: roomId, participantId: "p_reviewer" });
    await rt.bus.joinRoom({ conversationId: roomId, participantId: "p_reviewer" });
    await expect(call("read", { ref }, c)).rejects.toThrow("unavailable");
    expect(await list()).toEqual([]);
  });

  it("bounds discovery by visible work and retains a stable cursor across restart", async () => {
    rt.modules.authorize({ expectedRevision: rt.modules.roomRevision(roomId), roomId, sessionId: agent, delegate: true, auto: true, accept: true });
    const { message, deliveries } = await rt.bus.send({
      conversationId: roomId,
      senderId: "user",
      target: { kind: "room", id: roomId },
      text: "x".repeat(159) + "💡private suffix",
      idempotencyKey: "long-user",
    });
    const origin = { id: deliveries[0]!.submissionId!, messageId: message.id };
    const launch = (i: number) =>
      rt.modules.call(
        agent,
        "keelbay_plan_set",
        { ...graph, autoDispatch: false, steps: [first], idempotencyKey: "create-" + i },
        undefined,
        origin,
      ) as Promise<any>;
    const ids = new Set<string>();
    for (let i = 0; i < 21; i++) ids.add((await launch(i)).workId);
    const hidden = await call("work_start", single, agent);
    const list = (beforeWorkId?: string) => call("work_list", { roomId, includeRoom: true, beforeWorkId }, c);
    const page = await list();
    expect(page).toHaveLength(20);
    expect(page.every((r: any) => r.request.excerpt === "x".repeat(159))).toBe(true);
    const cursor = page.at(-1).workId;
    for (const before of [hidden.workId, "unknown"]) await expect(list(before)).rejects.toMatchObject({ status: 404 });
    await restart();
    await launch(21);
    const rest = await list(cursor);
    expect(rest).toHaveLength(1);
    expect(new Set([...page, ...rest].map((r) => r.workId))).toEqual(ids);
    expect(await list(rest[0].workId)).toEqual([]);
    await rt.bus.reviseMessage({ messageId: message.id, text: "edited source", actorId: "user" });
    await expect(list(cursor)).rejects.toMatchObject({ status: 404 });
    expect(await list()).toEqual([]);
  });

  it("delegation and assignment are confined to the work room even when the coordinator belongs to two rooms", async () => {
    const other = rt.bus.createRoom({ id: "second_room", title: "Other", createdBy: "user" }).id;
    await rt.bus.joinRoom({ conversationId: other, participantId: "p_lead" });
    rt.modules.authorize({ expectedRevision: rt.modules.roomRevision(roomId), roomId, sessionId: agent, delegate: true, auto: true, accept: true });
    await expect(call("work_start", { ...single, roomId: other }, agent)).rejects.toThrow("delegation_not_granted");
    rt.modules.authorize({ expectedRevision: rt.modules.roomRevision(other), roomId: other, sessionId: agent, delegate: true, auto: true, accept: true });
    await expect(call("work_start", { ...single, roomId: other }, agent)).rejects.toThrow("not_active_member");
    await rt.bus.joinRoom({ conversationId: other, participantId: "p_builder" });
    await expect(call("plan_set", { ...graph, roomId: other }, agent)).rejects.toThrow("not_active_member");
    expect(rt.bus.deliveries).toHaveLength(0);
    expect(await call("work_list", { roomId: other })).toEqual([]);
    const local = await call("work_start", { ...single, roomId: other }, agent);
    expect((await get(local.workId)).roomId).toBe(other);
    expect(await call("work_list", { roomId })).toEqual([]);
    expect(rt.bus.deliveries).toHaveLength(1);
  });

  it("does not revive delegation rights or an old assignment when a session rejoins", async () => {
    rt.modules.authorize({ expectedRevision: rt.modules.roomRevision(roomId), roomId, sessionId: agent, delegate: true, auto: true, accept: true });
    const { workId } = await call("work_start", single, agent);
    for (const participantId of ["p_lead", "p_builder"]) {
      await rt.bus.leaveRoom({ conversationId: roomId, participantId });
      await rt.bus.joinRoom({ conversationId: roomId, participantId });
    }
    expect(rt.modules.canDelegate(agent)).toBe(false);
    await expect(get(workId, b)).rejects.toMatchObject({ status: 404 });
    expect((await get(workId)).steps[0].status).toBe("stale");
  });

  it("search and exact reads enforce shared history, revoke, rebind and never acknowledge messages", async () => {
    rt.bus.recordNativeRead(b, "test", {
      source: "t",
      cursor: 1,
      observations: [
        { nativeEventId: "n", kind: "input", nativeTime: new Date().toISOString(), text: "refund private" },
      ],
    });
    const search = () => call("search", { query: "refund" }, c);
    expect((await search()).matches).toHaveLength(0);
    const ctx = rt.modules.service<import("./modules/context.js").Context>("context")!;
    const grant = { roomId, source: b, recipient: c };
    ctx.share({ ...grant, enabled: true });
    const { ref } = (await search()).matches[0];
    expect((await call("read", { ref }, c)).text).toBe("refund private");
    await expect(call("handoff", { roomId, recipient: b, objective: "x", refs: [ref] }, c)).rejects.toThrow(
      "private_source",
    );
    ctx.share({ ...grant, enabled: false });
    await expect(call("read", { ref }, c)).rejects.toThrow("unavailable");
    ctx.share({ ...grant, enabled: true });
    rt.bus.rebindSession({ sessionId: b, nativeIdentity: "other" });
    expect((await search()).matches).toHaveLength(0);
    expect((await call("search", { query: "refund" }, b)).matches).toHaveLength(0);
    expect(rt.bus.receipts).toHaveLength(0);
    expect(rt.bus.messages).toHaveLength(0);
  });

  it("starts once even across concurrent requests, restart and promotion from L2 to L3", async () => {
    const [a, retry] = await Promise.all([call("work_start", single), call("work_start", single)]);
    expect(retry).toMatchObject({ replayed: true, workId: a.workId, attemptId: a.attemptId });
    await expect(call("work_start", { ...single, objective: "different" })).rejects.toThrow("idempotency_conflict");
    await submit(a.workId, a.attemptId);
    expect((await get(a.workId)).state).toBe("awaiting_acceptance");
    await restart();
    expect((await call("work_start", single)).attemptId).toBe(a.attemptId);
    await call("plan_set", { ...graph, workId: a.workId, expectedRevision: 1 });
    const current = await get(a.workId);
    expect(current.revision).toBe(2);
    expect(current.steps[0].current).toBe(a.attemptId);
    expect(current.steps[1].attempt.inputs[0]).toEqual(current.steps[0].attempt.items[0]);
    expect(rt.bus.deliveries).toHaveLength(2);
    await restart();
    expect(rt.bus.deliveries).toHaveLength(2);
    expect((await get(a.workId)).attempts).toHaveLength(2);
  });

  it("blocks cycles, unavailable inputs, duplicated steps and stale revisions before sending", async () => {
    for (const steps of [
      [{ ...first, dependsOn: ["s2"] }, second],
      [second],
      [first, first],
      [first, { ...second, inputs: [{ stepId: "s1", item: "wrong" }] }],
    ])
      await expect(call("plan_set", { ...graph, steps })).rejects.toThrow();
    expect(rt.bus.deliveries).toHaveLength(0);
    const { workId } = await call("plan_set", graph);
    await expect(call("plan_set", { ...graph, idempotencyKey: "stale", workId, expectedRevision: 2 })).rejects.toThrow(
      "stale_revision",
    );
    expect(rt.bus.deliveries).toHaveLength(1);
  });

  it("enforces review gates, exact consumed inputs, owner acceptance, and isolates worker views", async () => {
    const { workId } = await call("plan_set", { ...graph, steps: [{ ...first, requireReview: true }, second] });
    const attempt = (await get(workId)).steps[0].current;
    await expect(submit(workId, attempt, "contract", c)).rejects.toThrow();
    await submit(workId, attempt);
    expect((await get(workId)).steps[1].status).toBe("waiting");
    await expect(
      call("work_dispatch", { workId, stepId: "s2", expectedRevision: 1, idempotencyKey: "force" }),
    ).rejects.toThrow("missing_input");
    await call("work_review", {
      workId,
      attemptId: attempt,
      verdict: "approve",
      reason: "checked",
      expectedRevision: 1,
      idempotencyKey: "approve",
    });
    const reviewer = await get(workId, c);
    expect(reviewer.steps).toHaveLength(1);
    expect(reviewer.history).toBeUndefined();
    const a = reviewer.steps[0].attempt;
    await expect(submit(workId, a.id, "review", c)).rejects.toThrow("missing_input");
    await submit(workId, a.id, "review", c, [a.inputs[0].ref]);
    const accept = {
      workId,
      expectedRevision: 1,
      idempotencyKey: "accept",
      note: "tested",
      attemptIds: [attempt, a.id],
    };
    await expect(call("work_accept", { ...accept, attemptIds: [attempt] })).rejects.toThrow("insufficient_evidence");
    await expect(call("work_accept", accept, c)).rejects.toThrow("purpose_denied");
    await expect(call("work_accept", accept)).rejects.toThrow("original_not_read");
    await get(workId);
    await call("work_accept", accept);
    expect((await get(workId)).state).toBe("completed");
  });

  it("recovers after disabling the plan plugin without dispatching through a cached tool or the ordinary queue", async () => {
    await rt.bus.reportExecution(c, "running");
    const { workId } = await call("plan_set", graph);
    const a = (await get(workId)).steps[0].attempt;
    await submit(workId, a.id);
    expect((await get(workId)).steps[1].delivery.state).toBe("queued");
    await restart(["communication", "work"]);
    await rt.bus.markSessionReady(c);
    expect((await get(workId)).state).toBe("module_unavailable");
    expect(rt.bus.deliveries[1].state).toBe("held");
    await expect(
      call("work_dispatch", { workId, stepId: "s2", expectedRevision: 1, idempotencyKey: "force" }),
    ).rejects.toThrow("module_unavailable");
    await restart();
    expect(rt.bus.deliveries.map((d) => d.state)).toEqual(["submitted", "submitted"]);
  });

  it("does not dispatch after pause, cancellation, or a coordinator losing authority", async () => {
    const grant = { roomId, sessionId: agent, delegate: true, auto: true, accept: false };
    rt.modules.authorize({ ...grant, expectedRevision: rt.modules.roomRevision(grant.roomId) });
    const { workId } = await call("plan_set", graph, agent);
    const control = async (action: string) =>
      call("work_control", {
        workId,
        expectedRevision: (await get(workId)).revision,
        action,
        reason: "test",
        idempotencyKey: action,
      });
    await control("pause");
    await submit(workId, (await get(workId)).steps[0].current);
    expect(rt.bus.messages).toHaveLength(1);
    rt.modules.authorize({ expectedRevision: rt.modules.roomRevision(grant.roomId), ...grant, auto: false, delegate: false });
    await control("resume");
    await rt.modules.tick();
    expect(rt.bus.messages).toHaveLength(1);
    await control("cancel");
    await restart();
    expect((await get(workId)).state).toBe("cancelled");
    expect(rt.bus.messages).toHaveLength(1);
  });

  it("offers corrections to the accepting owner and never replays against a newer result", async () => {
    const { workId, attemptId } = await call("work_start", single);
    const target = (actor?: string) => get(workId, actor).then((w) => w.steps[0].correction);
    expect(await target()).toBeUndefined();
    await submit(workId, attemptId);
    const action = await target();
    expect(action).toEqual({ stepId: "s1", retryOf: attemptId });
    expect(await target(b)).toBeUndefined();
    await restart();
    expect(await target()).toEqual(action);
    const retry = { workId, expectedRevision: 1, ...action, reason: "Check the missing fee", idempotencyKey: "correct" };
    const before = rt.bus.deliveries.length;
    const corrected = await call("work_dispatch", retry);
    expect(await target()).toBeUndefined();
    await submit(workId, corrected.attemptId);
    expect((await target()).retryOf).toBe(corrected.attemptId);
    await expect(call("work_dispatch", { ...retry, idempotencyKey: "stale" })).rejects.toThrow("attempt_conflict");
    expect(rt.bus.deliveries).toHaveLength(before + 1);
    await call("work_control", { workId, expectedRevision: 1, action: "pause", reason: "Hold", idempotencyKey: "hold" });
    expect(await target()).toBeUndefined();
  });

  it("never offers a local correction for a delivered external step", async () => {
    const { workId } = await call("plan_set", { ...graph, steps: [{ ...first, effect: "external" }] });
    const pending = (await get(workId)).steps[0];
    const { attemptId } = await call("work_dispatch", {
      workId, stepId: "s1", expectedRevision: 1, reviewedInputDigest: pending.release.digest,
      reason: "Approve this one action", idempotencyKey: "release",
    });
    await submit(workId, attemptId);
    const result = await get(workId);
    expect(result.userDecision).toBe("accept");
    expect(result.steps[0].correction).toBeUndefined();
  });

  it("retains rejected evidence but retries with a fresh identity and a visible repair request", async () => {
    const { workId, attemptId } = await call("work_start", single);
    await submit(workId, attemptId);
    const old = { workId, expectedRevision: 1, attemptId };
    await call("work_review", { ...old, reason: "missing legacy case", verdict: "reject", idempotencyKey: "reject" });
    const next = await call("work_dispatch", {
      workId,
      expectedRevision: 1,
      stepId: "s1",
      retryOf: attemptId,
      reason: "add legacy case",
      idempotencyKey: "retry",
    });
    expect(next.attemptId).not.toEqual(attemptId);
    expect((await get(workId, b)).steps[0].attempt.redo).toEqual({ retryOf: attemptId, reason: "add legacy case" });
    await expect(
      call(
        "work_submit",
        { workId, attemptId, items: [{ name: "contract", text: "late" }], idempotencyKey: "late" },
        b,
      ),
    ).rejects.toThrow("stale_attempt");
    await submit(workId, next.attemptId);
    expect((await get(workId)).attempts[0].review.verdict).toBe("reject");
  });

  it("a changed L1 input blocks queued descendants and final acceptance", async () => {
    const { message } = await rt.bus.send({
      conversationId: roomId,
      target: { kind: "room", id: roomId },
      text: "old decision",
      senderId: "user",
      idempotencyKey: "source",
    });
    const sources = [{ messageId: message.id, revision: message.revision }];
    const { workId } = await call("plan_set", { ...graph, steps: [{ ...first, sources }, second] });
    const a = (await get(workId, b)).steps[0].attempt;
    await rt.bus.reportExecution(c, "running");
    await submit(workId, a.id, "contract", b, [a.inputs[0].ref]);
    await rt.bus.reviseMessage({ actorId: "user", messageId: message.id, text: "new decision" });
    await rt.bus.markSessionReady(c);
    const current = await get(workId);
    expect(current.steps.map((s: any) => s.status)).toEqual(["stale", "stale"]);
    expect(current.steps[1].delivery.state).toBe("held");
    await expect(
      call("work_accept", {
        workId,
        expectedRevision: 1,
        attemptIds: [a.id, current.steps[1].current],
        note: "cannot use old version",
        idempotencyKey: "late",
      }),
    ).rejects.toThrow("insufficient_evidence");
  });

  it("waits for both parallel branches and never starts a duplicate join on racing dispatch", async () => {
    const steps = [
      first,
      { id: "parallel", effect: "local", assignee: "@lead", title: "Second", produces: ["test"] },
      { ...second, dependsOn: ["parallel"] },
    ];
    const { workId } = await call("plan_set", { ...graph, steps });
    const initial = (await get(workId)).steps;
    await submit(workId, initial[0].current);
    expect((await get(workId)).steps[2].current).toBeUndefined();
    const [result, race] = await Promise.allSettled([
      submit(workId, initial[1].current, "test", agent),
      call("work_dispatch", { workId, expectedRevision: 1, stepId: "s2", idempotencyKey: "manual-race" }),
    ]);
    expect(result.status).toBe("fulfilled");
    expect(race.status).toBe("rejected");
    expect(rt.bus.deliveries.filter((d) => d.recipientSessionId === c)).toHaveLength(1);
  });

  it("a paused room and a revised automatic plan cannot release an old queued assignment", async () => {
    await rt.bus.reportExecution(b, "running");
    const { workId } = await call("plan_set", graph);
    await call("plan_set", { ...graph, autoDispatch: false, workId, expectedRevision: 1, idempotencyKey: "manual" });
    await rt.bus.markSessionReady(b);
    expect(rt.bus.deliveries[0].state).toBe("cancelled");
    expect(rt.bus.deliveries[0].attemptCount).toBe(0);
    expect((await get(workId)).steps[0].status).toBe("ready");
    await rt.bus.setRoomPaused(roomId, true);
    const w = await call("plan_set", { ...graph, idempotencyKey: "paused" });
    expect((await get(w.workId)).attempts).toHaveLength(0);
    await rt.bus.setRoomPaused(roomId, false);
    await rt.modules.tick();
    expect((await get(w.workId)).attempts).toHaveLength(1);
  });

  it("invalidates only changed branches, refuses late returns, and never auto-runs a manual plan", async () => {
    const steps = [
      first,
      second,
      { id: "third", effect: "local", title: "Independent", assignee: "@lead", produces: ["report"] },
    ];
    const { workId } = await call("plan_set", { ...graph, steps, autoDispatch: false });
    expect(rt.bus.deliveries).toHaveLength(0);
    const dispatch = (stepId: string) =>
      call("work_dispatch", { workId, stepId, expectedRevision: 1, idempotencyKey: "start-" + stepId });
    const a = await dispatch("s1");
    await submit(workId, a.attemptId);
    expect((await get(workId)).steps[1].status).toBe("ready");
    const r = await dispatch("s2");
    const t = await dispatch("third");
    await call("plan_set", {
      ...graph,
      workId,
      expectedRevision: 1,
      idempotencyKey: "edit",
      autoDispatch: false,
      steps: [{ ...first, title: "New requirements" }, second, steps[2]],
    });
    const next = await get(workId);
    expect(next.steps.map((s: any) => s.current)).toEqual([undefined, undefined, t.attemptId]);
    expect(next.steps[1].revision).toBe(2);
    // No remaining assignment grants this session visibility into the new revision.
    await expect(submit(workId, r.attemptId, "review", c)).rejects.toMatchObject({ status: 404 });
    expect((await get(workId)).attempts.find((a: any) => a.id === r.attemptId).items).toBeUndefined();
    expect(rt.bus.deliveries).toHaveLength(3);
  });
});

it.each(["external", "unknown", undefined])(
  "requires an independent owner decision for effect %s, including manual, resume and replay paths",
  async (effect) => {
    rt.modules.authorize({ expectedRevision: rt.modules.roomRevision(roomId), roomId, sessionId: agent, delegate: true, auto: true, accept: true });
    const s = { ...second, title: "Publish to the external service", effect };
    const { workId } = await call("plan_set", { ...graph, steps: [first, s] }, agent);
    const a = (await get(workId)).steps[0].attempt;
    await call(
      "work_submit",
      {
        workId,
        attemptId: a.id,
        items: [{ name: "contract", text: "Build failed: type error" }],
        idempotencyKey: "red",
      },
      b,
    );
    const view = await get(workId);
    expect(view.state).toBe("awaiting_release");
    expect(view.steps[1].release.inputs[0].text).toContain("Build failed");
    expect((await get(workId, agent)).steps[1].release).toBeUndefined();
    expect(rt.bus.deliveries.some((d) => d.recipientSessionId === c)).toBe(false);
    const start = {
      workId,
      stepId: s.id,
      expectedRevision: 1,
      idempotencyKey: "release",
      reason: "Reviewed exact fixtures",
    };
    const approval = { ...start, reviewedInputDigest: view.steps[1].release.digest };
    await expect(call("work_dispatch", start)).rejects.toThrow("owner_release_required");
    await expect(call("work_dispatch", approval, agent)).rejects.toThrow("owner_release_required");
    await get(workId, agent);
    await call(
      "work_review",
      {
        workId,
        expectedRevision: 1,
        attemptId: a.id,
        verdict: "approve",
        reason: "Accurate failure report",
        idempotencyKey: "accurate",
      },
      agent,
    );
    await restart();
    expect(rt.bus.deliveries.some((d) => d.recipientSessionId === c)).toBe(false);
    const redo = await call("work_dispatch", { ...start, stepId: first.id, retryOf: a.id, idempotencyKey: "redo" });
    await submit(workId, redo.attemptId);
    await expect(call("work_dispatch", approval)).rejects.toThrow("owner_release_required");
    const release = { ...approval, reviewedInputDigest: (await get(workId)).steps[1].release.digest };
    const confirmed = await call("work_dispatch", release);
    expect((await call("work_dispatch", release)).attemptId).toBe(confirmed.attemptId);
    const next = (await get(workId, c)).steps[0].attempt;
    expect(next.clearance.actor).toBe("user");
    expect(next.inputs).toMatchObject([{ ref: "output:" + redo.attemptId + "/contract", text: "result-contract" }]);
    expect(rt.bus.deliveries.filter((d) => d.recipientSessionId === c)).toHaveLength(1);
  },
);

it.each([true, false])("routes an Agent review and acceptance to their actual owners, accept=%s", async (accept) => {
  rt.modules.authorize({ expectedRevision: rt.modules.roomRevision(roomId), roomId, sessionId: agent, delegate: true, auto: true, accept });
  const { workId } = await call("plan_set", { ...graph, steps: [{ ...first, requireReview: true }, second] }, agent);
  const firstId = (await get(workId, agent)).steps[0].current;
  await submit(workId, firstId);
  expect((await get(workId)).steps[0].status).toBe("awaiting_review");
  expect((await call("work_list", {}))[0].userDecision).toBeUndefined();
  await get(workId, agent);
  await call(
    "work_review",
    {
      workId,
      attemptId: firstId,
      expectedRevision: 1,
      verdict: "approve",
      reason: "Checked the unit",
      idempotencyKey: "approve",
    },
    agent,
  );
  const review = (await get(workId, c)).steps[0].attempt;
  await submit(workId, review.id, "review", c, [review.inputs[0].ref]);
  const decision = accept ? undefined : "accept";
  expect((await get(workId)).userDecision).toBe(decision);
  expect((await call("work_list", {}))[0].userDecision).toBe(decision);
  expect((await get(workId, agent)).userDecision).toBeUndefined();
  expect((await call("work_list", { roomId }, c))[0]).not.toHaveProperty("userDecision");
  const input = {
    workId,
    expectedRevision: 1,
    idempotencyKey: "accept",
    attemptIds: [firstId, review.id],
    note: "Checked both results",
  };
  if (!accept) await expect(call("work_accept", input, agent)).rejects.toThrow("purpose_denied");
  await call("work_accept", input, accept ? agent : "user");
  expect((await get(workId)).userDecision).toBeUndefined();
  expect((await get(workId)).state).toBe("completed");
});

it("retires a queued return once the still-running owner accepts, preserving committed deliveries", async () => {
  rt.modules.authorize({ expectedRevision: rt.modules.roomRevision(roomId), roomId, sessionId: agent, delegate: true, auto: true, accept: true });
  await rt.bus.reportExecution(agent, "running");
  const { workId, attemptId } = await call("work_start", single, agent);
  await submit(workId, attemptId);
  expect(rt.bus.deliveries.map((d) => d.state)).toEqual(["submitted", "queued"]);
  await get(workId, agent);
  const accept = {
    workId,
    attemptIds: [attemptId],
    note: "Read while still running",
    expectedRevision: 1,
    idempotencyKey: "final",
  };
  await call("work_accept", accept, agent);
  await restart();
  await rt.bus.markSessionReady(agent);
  await rt.modules.tick();
  expect(rt.bus.deliveries.map((d) => d.state)).toEqual(["submitted", "cancelled"]);
  expect((await get(workId)).state).toBe("completed");
});

const endNativeTurn = (attemptId: string, outcome?: import("@keelbay/core").MissingResult) => {
  const service = rt.modules.service<import("./modules/work.js").WorkService>("work")!;
  const delivery = rt.bus.deliveries.find((d) => rt.bus.getMessage(d.messageId)?.dispatch?.ref === attemptId)!;
  expect(delivery.submissionId).toBeTruthy();
  service.turnEnded(attemptId, delivery.submissionId!, outcome);
};

it.each([undefined, "approval_required", "failed", "authentication_required", "refusal", "cancelled", "connection_lost", "max_tokens", "max_turn_requests"] as const)(
  "sends the owning Agent one missing-result notice, never a replacement assignment (%s)",
  async (error) => {
    rt.modules.authorize({ expectedRevision: rt.modules.roomRevision(roomId), roomId, sessionId: agent, delegate: true, auto: true, accept: true });
    const { workId } = await call("plan_set", graph, agent);
    const attempt = (await get(workId, b)).steps[0].current;
    endNativeTurn(attempt, error);
    endNativeTurn(attempt, error);
    await vi.waitFor(() => expect(rt.bus.deliveries[1]?.state).toBe("submitted"));
    await restart();
    await rt.modules.tick();
    const current = await get(workId, agent);
    expect(current.state).toBe("blocked");
    expect(current.steps.map((s: any) => s.status)).toEqual(["awaiting_submission", "waiting"]);
    expect(current.historyCount).toBe(0);
    expect((await get(workId)).attempts).toHaveLength(1);
    expect(rt.bus.deliveries.map((d) => d.recipientSessionId)).toEqual([b, agent]);
    const msg = rt.bus.getMessage(rt.bus.deliveries[1]!.messageId)!;
    expect(msg.dispatch?.ref).toBe("receipt_missing_" + attempt);
    expect(msg.parts[0]).toMatchObject({ text: expect.stringContaining(error === "connection_lost" ? "lost its connection" : "ended without a result") });
    expect(rt.modules.canReadMessage(agent, msg)).toBe(true);
    const advice = current.steps[0].missingResult;
    expect(msg.parts[0]).toMatchObject({ text: expect.stringContaining(advice) });
    if (!error || error === "failed") expect(current.actions[0].tool).toBe("keelbay_work_dispatch");
    else expect(current.actions).toBeUndefined();
    expect((await get(workId)).userDecision).toBe(error === "approval_required" ? "submission" : error === "authentication_required" ? "signIn" : undefined);
    if (!error) {
      await call(
        "work_dispatch",
        {
          workId,
          expectedRevision: 1,
          stepId: "s1",
          retryOf: attempt,
          reason: "Verified safe local retry",
          idempotencyKey: "repeat",
        },
        agent,
      );
      expect(rt.bus.messages.at(-1)?.parts[0]).toMatchObject({
        text: expect.stringContaining("Verified safe local retry"),
      });
      expect((await get(workId)).attempts).toHaveLength(2);
      await expect(submit(workId, attempt)).rejects.toThrow("stale_attempt");
    }
  },
);

it("retires an undelivered missing-result notice when real evidence arrives, and sends only the actual result", async () => {
  rt.modules.authorize({ expectedRevision: rt.modules.roomRevision(roomId), roomId, sessionId: agent, delegate: true, auto: true, accept: true });
  await rt.bus.reportExecution(agent, "running");
  const { workId, attemptId } = await call("work_start", single, agent);
  endNativeTurn(attemptId);
  await vi.waitFor(() => expect(rt.bus.deliveries[1]?.state).toBe("queued"));
  await submit(workId, attemptId);
  await rt.bus.markSessionReady(agent);
  await restart();
  expect(rt.bus.deliveries.map((d) => d.state)).toEqual(["submitted", "cancelled", "submitted"]);
  expect(rt.bus.messages.at(-1)?.dispatch?.ref).toBe("receipt_" + attemptId);
  expect((await get(workId)).state).toBe("awaiting_acceptance");
});

it("never wakes a revoked coordinator on an ended turn", async () => {
  rt.modules.authorize({ expectedRevision: rt.modules.roomRevision(roomId), roomId, sessionId: agent, delegate: true, auto: true, accept: true });
  const { workId, attemptId } = await call("work_start", single, agent);
  rt.modules.authorize({ expectedRevision: rt.modules.roomRevision(roomId), roomId, sessionId: agent, delegate: false, auto: false, accept: false });
  endNativeTurn(attemptId);
  await restart();
  expect(rt.bus.deliveries).toHaveLength(1);
  expect((await get(workId)).state).toBe("blocked");
});

it("a machine-rejected handoff wakes the coordinator and never starts the consumer", async () => {
  rt.modules.authorize({ expectedRevision: rt.modules.roomRevision(roomId), roomId, sessionId: agent, delegate: true, auto: true, accept: true });
  const verify = { ...second, inputs: [{ stepId: "s1", item: "contract", check: { kind: "json" } }] };
  const { workId } = await call("plan_set", { ...graph, steps: [first, verify] }, agent);
  const a = (await get(workId)).steps[0].attempt;
  await submit(workId, a.id);
  expect(rt.bus.deliveries.map((d) => d.recipientSessionId)).toEqual([b, agent]);
  expect((await get(workId, agent)).steps[1].status).toBe("verification_blocked");
  expect((await get(workId)).userDecision).toBeUndefined();
});

async function finishedPair() {
  await rt.bus.updateRoomPolicy({ conversationId: roomId, maxAutoRounds: 16 });
  rt.modules.authorize({ expectedRevision: rt.modules.roomRevision(roomId), roomId, sessionId: agent, delegate: true, auto: true, accept: true });
  const { workId } = await call("plan_set", graph, agent);
  const producer = (await get(workId, b)).steps[0].attempt;
  await submit(workId, producer.id);
  const review = (await get(workId, c)).steps[0].attempt;
  await submit(workId, review.id, "review", c, [review.inputs[0].ref]);
  const settled = await get(workId, agent);
  expect(settled.state).toBe("awaiting_acceptance");
  return { workId, producer, review };
}
const returnsToLead = () =>
  rt.bus.deliveries
    .filter((d) => d.recipientSessionId === agent)
    .map((d) => [rt.bus.getMessage(d.messageId)?.dispatch?.ref, d.state]);
it("returns the new attempt once when an equivalent repair reuses the final review, including after restart", async () => {
  const { workId, producer, review } = await finishedPair();
  expect(returnsToLead()).toEqual([["receipt_" + review.id, "submitted"]]);
  await rt.bus.reportExecution(agent, "running");
  const redo = {
    workId,
    stepId: first.id,
    expectedRevision: 1,
    retryOf: producer.id,
    reason: "Recalculate from source",
    idempotencyKey: "redo",
  };
  const next = await call("work_dispatch", redo, agent);
  await submit(workId, next.attemptId);
  const after = await get(workId);
  expect(after.state).toBe("awaiting_acceptance");
  expect(after.steps[1].current).toBe(review.id);
  expect(after.reuse.at(-1).reason).toBe("equivalent_version");
  expect(returnsToLead()).toEqual([
    ["receipt_" + review.id, "submitted"],
    ["receipt_" + next.attemptId, "queued"],
  ]);
  await restart();
  await rt.bus.markSessionReady(agent);
  await rt.modules.tick();
  await get(workId, agent);
  await call(
    "work_accept",
    {
      workId,
      expectedRevision: 1,
      attemptIds: [next.attemptId, review.id],
      note: "Recomputed and verified",
      idempotencyKey: "accept-equivalent",
    },
    agent,
  );
  expect((await get(workId)).accepted.attemptIds).toEqual([next.attemptId, review.id]);
  expect(returnsToLead()).toEqual([
    ["receipt_" + review.id, "submitted"],
    ["receipt_" + next.attemptId, "submitted"],
  ]);
  expect(rt.bus.deliveries.filter((d) => d.recipientSessionId === c)).toHaveLength(1);
});
it("tells the owner how to recheck a revised contract instead of telling it to await a nonexistent return", async () => {
  const { workId, review } = await finishedPair();
  const command = {
    ...graph,
    steps: [first, { ...second, criteria: ["Check legacy and v2 independently"] }],
    workId,
    expectedRevision: 1,
    idempotencyKey: "contract-only",
  };
  const changed = await call("plan_set", command, agent);
  const after = await get(workId, agent);
  expect(after.steps[1]).toMatchObject({ status: "needs_recheck", recheck: review.id });
  expect(rt.bus.deliveries).toHaveLength(3);
  expect(changed.guidance).not.toMatch(/end this turn/i);
  expect(changed.guidance).toMatch(/keelbay_work_get/);
  expect(changed.state).toBe("blocked");
  expect(after.actions).toContainEqual(
    expect.objectContaining({
      stepId: second.id,
      reason: "needs_recheck",
      tool: "keelbay_work_dispatch",
      arguments: expect.objectContaining({ retryOf: review.id, expectedRevision: 2 }),
    }),
  );
});

const editPlan = (workId: string, steps: object[], extra: object = {}) =>
  call(
    "plan_set",
    {
      mode: "edit",
      workId,
      expectedRevision: 1,
      roomId,
      steps,
      autoDispatch: true,
      idempotencyKey: "edit",
      ...extra,
    },
    agent,
  );
const reconcileStep = {
  id: "reconcile",
  title: "Reconcile",
  assignee: "@builder",
  effect: "local",
  produces: ["summary"],
  inputs: [
    { stepId: "s1", item: "contract" },
    { stepId: "s2", item: "review" },
  ],
};
it("extends accepted work under one revision fence, keeping both frozen originals through replay and restart", async () => {
  const { workId, producer, review } = await finishedPair();
  await call(
    "work_accept",
    { workId, expectedRevision: 1, attemptIds: [producer.id, review.id], note: "Verified", idempotencyKey: "final" },
    agent,
  );
  await expect(editPlan(workId, [reconcileStep], { objective: "new target" })).rejects.toThrow(
    "edit_preserves_objective",
  );
  await expect(
    call(
      "plan_set",
      { ...graph, workId, expectedRevision: 1, objective: "accidental reword", idempotencyKey: "replace" },
      agent,
    ),
  ).rejects.toThrow("mode edit");
  expect((await get(workId)).accepted).toBeTruthy();
  const [a, b2] = await Promise.all([editPlan(workId, [reconcileStep]), editPlan(workId, [reconcileStep])]);
  expect([a.replayed, b2.replayed].sort()).toEqual([false, true]);
  expect((await get(workId)).accepted).toBeUndefined();
  await restart();
  expect((await editPlan(workId, [reconcileStep])).replayed).toBe(true);
  await expect(editPlan(workId, [{ ...reconcileStep, title: "different" }])).rejects.toThrow("idempotency_conflict");
  const w = await get(workId, agent);
  expect(w.historyCount).toBe(0);
  expect((await get(workId)).attempts).toHaveLength(3);
  expect(w.acceptances[0].status).toBe("superseded");
  expect(w.steps.map((s: any) => s.revision)).toEqual([1, 1, 1]);
  const add = (await get(workId, b)).steps.find((s: any) => s.id === "reconcile").attempt;
  const refs = add.inputs.map((i: any) => i.ref);
  expect(refs).toEqual(["output:" + producer.id + "/contract", "output:" + review.id + "/review"]);
  await submit(workId, add.id, "summary", b, refs);
  await get(workId, agent);
  const accepted = {
    workId,
    expectedRevision: 2,
    attemptIds: [producer.id, review.id, add.id],
    note: "Reconciled",
    idempotencyKey: "accept2",
  };
  await call("work_accept", accepted, agent);
  expect((await get(workId)).acceptances.map((a: any) => a.status)).toEqual(["superseded", "active"]);
  expect(rt.bus.deliveries.filter((d) => d.recipientSessionId !== agent)).toHaveLength(3);
});

it("validates the complete graph when removing or replacing steps and retires only obsolete pending deliveries", async () => {
  rt.modules.authorize({ expectedRevision: rt.modules.roomRevision(roomId), roomId, sessionId: agent, delegate: true, auto: true, accept: true });
  await rt.bus.reportExecution(b, "running");
  const { workId } = await call("plan_set", graph, agent);
  const old = rt.bus.deliveries[0]!;
  expect(old.state).toBe("queued");
  for (const [steps, extra, error] of [
    [[], {}, "empty_plan_edit"],
    [[], { remove: ["s1"] }, "unknown_dependency"],
    [[], { remove: ["s2", "s2"] }, "invalid_removal"],
    [[first], { remove: ["s1"] }, "invalid_removal"],
    [[{ ...first, dependsOn: ["s2"] }], {}, "dependency_cycle"],
    [[{ ...first, produces: ["other"] }], {}, "unknown_output"],
    [[first, first], {}, "duplicate_step"],
    [Array.from({ length: 23 }, (_, n) => ({ ...first, id: "add" + n })), {}, "invalid_plan_size"],
  ] as const)
    await expect(editPlan(workId, [...steps], extra)).rejects.toThrow(error);
  expect(rt.bus.deliveries).toHaveLength(1);
  expect((await get(workId)).revision).toBe(1);
  const updated = { ...first, title: "New contract", assignee: "@reviewer" };
  await editPlan(workId, [updated], { remove: ["s2"] });
  expect(rt.bus.deliveries.map((d) => d.state)).toEqual(["cancelled", "submitted"]);
  await restart();
  await rt.bus.markSessionReady(b);
  expect(rt.bus.deliveries[0]).toMatchObject({ id: old.id, state: "cancelled", attemptCount: 0 });
  expect((await get(workId)).steps).toHaveLength(1);
  await expect(get(workId, b)).rejects.toThrow("unavailable");
  expect((await get(workId, c)).steps[0].title).toBe(updated.title);
});
it("does not use an edit to rebind a kept seat or to act after the old delegation grant is gone", async () => {
  const { workId } = await finishedPair();
  rt.bus.rebindSession({ sessionId: b, nativeIdentity: "changed" });
  await expect(editPlan(workId, [reconcileStep])).rejects.toThrow("explicit_reassignment_required");
  expect((await get(workId)).revision).toBe(1);
  rt.modules.authorize({ expectedRevision: rt.modules.roomRevision(roomId), roomId, sessionId: agent, delegate: false, auto: false, accept: false });
  await expect(editPlan(workId, [first])).rejects.toThrow("purpose_denied");
  expect(rt.bus.deliveries).toHaveLength(3);
});
it("routes a failed input check to the producer, never suggesting automatic release of a gated operation", async () => {
  rt.modules.authorize({ expectedRevision: rt.modules.roomRevision(roomId), roomId, sessionId: agent, delegate: true, auto: true, accept: true });
  const verify = { ...second, inputs: [{ stepId: "s1", item: "contract", check: { kind: "json" } }] };
  const { workId } = await call("plan_set", { ...graph, steps: [first, verify] }, agent);
  const a = (await get(workId, b)).steps[0].attempt;
  await submit(workId, a.id);
  expect((await get(workId, b)).actions).toBeUndefined();
  expect((await get(workId)).actions).toBeUndefined();
  const action = (await get(workId, agent)).actions[0];
  expect(action).toMatchObject({
    stepId: first.id,
    reason: "verification_blocked",
    detail: "Invalid JSON",
    arguments: { retryOf: a.id, expectedRevision: 1 },
  });
  const retry = { ...action.arguments, reason: "Missing closing delimiter" };
  const next = await call("work_dispatch", retry, agent);
  await call(
    "work_submit",
    {
      workId,
      attemptId: next.attemptId,
      items: [{ name: "contract", text: '{"verified":true}' }],
      idempotencyKey: "fixed",
    },
    b,
  );
  expect((await get(workId, c)).steps[0].attempt.inputs[0].text).toBe('{"verified":true}');
  expect((await get(workId, agent)).actions).toBeUndefined();
  const gated = await call(
    "plan_set",
    { ...graph, steps: [{ ...first, effect: "external" }, verify], idempotencyKey: "gated" },
    agent,
  );
  expect(gated.state).toBe("awaiting_release");
  expect((await get(gated.workId, agent)).actions).toBeUndefined();
  expect((await get(gated.workId)).userDecision).toBe("release");
});

it("an identical edit preserves acceptance while an explicit goal replacement fences every old branch", async () => {
  const { workId, producer, review } = await finishedPair();
  const input = {
    workId,
    expectedRevision: 1,
    attemptIds: [producer.id, review.id],
    note: "Accepted",
    idempotencyKey: "final",
  };
  await call("work_accept", input, agent);
  await restart();
  await expect(editPlan(workId, [first])).rejects.toThrow("plan_unchanged");
  const unchanged = await get(workId, agent);
  expect(unchanged.revision).toBe(1);
  expect(unchanged.accepted.attemptIds).toEqual(input.attemptIds);
  const replaced = await call(
    "plan_set",
    {
      ...graph,
      workId,
      mode: "replace",
      objective: "An incompatible goal",
      expectedRevision: 1,
      idempotencyKey: "intentional",
    },
    agent,
  );
  expect(replaced.state).toBe("working");
  const next = await get(workId);
  expect(next.steps[0].current).not.toBe(producer.id);
  expect(next.steps[1].current).toBeUndefined();
  expect(next.history[0].steps.map((s: any) => s.current)).toEqual(input.attemptIds);
  expect(next.accepted).toBeUndefined();
  expect(next.acceptances[0].status).toBe("superseded");
});

it("retiring a paused return on upstream repair still delivers one actionable notice after equivalent reuse", async () => {
  rt.modules.authorize({ expectedRevision: rt.modules.roomRevision(roomId), roomId, sessionId: agent, delegate: true, auto: true, accept: true });
  await rt.bus.updateRoomPolicy({ conversationId: roomId, maxAutoRounds: 12 });
  const { workId } = await call("plan_set", graph, agent);
  const initial = (await get(workId, b)).steps[0].current;
  await submit(workId, initial);
  const review = (await get(workId, c)).steps[0].attempt;
  await rt.bus.reportExecution(agent, "running");
  await submit(workId, review.id, "review", c, [review.inputs[0].ref]);
  expect(returnsToLead()[0]?.[1]).toBe("queued");
  const redo = await call(
    "work_dispatch",
    {
      workId,
      stepId: first.id,
      retryOf: initial,
      reason: "Verify consistency",
      expectedRevision: 1,
      idempotencyKey: "repair",
    },
    agent,
  );
  expect(returnsToLead()[0]?.[1]).toBe("cancelled");
  await submit(workId, redo.attemptId);
  await restart();
  await rt.bus.markSessionReady(agent);
  await rt.modules.tick();
  expect(returnsToLead()).toEqual([
    ["receipt_" + review.id, "cancelled"],
    ["receipt_" + redo.attemptId, "submitted"],
  ]);
});

it("a coordinator receives an explicit review then next action, without a second phantom return", async () => {
  rt.modules.authorize({ expectedRevision: rt.modules.roomRevision(roomId), roomId, sessionId: agent, delegate: true, auto: true, accept: false });
  const { workId } = await call("plan_set", { ...graph, steps: [{ ...first, requireReview: true }] }, agent);
  const a = (await get(workId, b)).steps[0].current;
  await submit(workId, a);
  const [action] = (await get(workId, agent)).actions;
  expect(action.tool).toBe("keelbay_work_review");
  const result = await call(
    "work_review",
    { ...action.arguments, reason: "Checked all originals", verdict: "approve" },
    agent,
  );
  expect(result.state).toBe("awaiting_acceptance");
  expect(result.guidance).toContain("user's acceptance");
  expect((await get(workId, agent)).actions).toBeUndefined();
  expect((await get(workId)).userDecision).toBe("accept");
  expect(returnsToLead()).toHaveLength(1);
});

async function correctionScenario(owner = "user", downstream = false) {
  await rt.bus.updateRoomPolicy({ conversationId: roomId, maxAutoRounds: 16 });
  rt.modules.authorize({ expectedRevision: rt.modules.roomRevision(roomId), roomId, sessionId: agent, delegate: true, auto: true, accept: true });
  const steps = downstream ? [first, second, reconcileStep] : [first, second];
  const { workId } = await call("plan_set", { ...graph, steps }, owner);
  const producer = (await get(workId, b)).steps[0].current;
  await submit(workId, producer);
  const review = (await get(workId, c)).steps[0].attempt;
  const ref = review.inputs[0].ref;
  const body = {
    workId,
    attemptId: review.id,
    consumed: [ref],
    idempotencyKey: "report",
    changeRequests: [{ ref, reason: "One cent short." }],
    items: [{ name: "review", text: "Requires correction." }],
  };
  return { workId, producer, review, ref, body };
}
function forDispatch(ref: string) {
  const message = rt.bus.getMessage("msg_module_" + ref)!;
  const [delivery] = rt.bus.deliveriesForMessage(message.id);
  return { messageId: message.id, id: delivery!.submissionId!,
    ...(!ref.startsWith("receipt_") ? { assignment: ref } : {}) };
}

it("derives one assigned step from the delivered turn, without marking sibling inputs read", async () => {
  await rt.bus.updateRoomPolicy({ conversationId: roomId, maxAutoRounds: 16 });
  const steps = [
    { ...first, produces: ["contract", "invoice"] }, second,
    { ...second, id: "also", inputs: [{ stepId: first.id, item: "invoice" }] },
  ];
  const { workId } = await call("plan_set", { ...graph, steps });
  const author = (await get(workId, b)).steps[0];
  await call("work_submit", {
    ...author.submission.arguments, items: [{ name: "contract", text: "Current" }, { name: "invoice", text: "Other order" }],
  }, b);
  const [, left, right] = (await get(workId)).steps;
  const origin = forDispatch(left.current);
  const read = (actor: string, turn = origin, input = {}) => rt.modules.call(actor, "keelbay_work_get", input, undefined, turn);
  const catalog = (dispatch?: string) => rt.modules.catalog(c, undefined, "agent", undefined, dispatch);
  const key = (dispatch?: string) => catalog(dispatch).tools.find(t => t.name === "keelbay_work_get")!.inputSchema.required;
  expect(key()).toEqual(["workId"]);
  expect(key("work") ?? []).toEqual([]);
  expect(key("other")).toEqual(["workId"]);
  expect(catalog().revision).not.toBe(catalog("work").revision);
  expect(() => read(c, origin, { work_id: workId })).toThrow();
  expect(() => read(c, { ...origin, id: "not-this-turn" })).toThrow();
  expect(() => read(c, { ...origin, assignment: right.current })).toThrow();
  expect(() => read(b)).toThrow();
  await expect(call("work_get", {}, c)).rejects.toThrow();
  const brief = read(c);
  expect(brief).toMatchObject({ workId, steps: [{ current: left.current, submission: { arguments: { attemptId: left.current } } }] });
  expect(JSON.stringify(brief)).not.toContain("Other order");
  const audit = (await call("work_evidence", { workId })).reads.filter((r: { actor: string }) => r.actor === c);
  expect(audit.map((r: { attemptId: string }) => r.attemptId)).toEqual([left.current]);
  expect(read(c, origin, { workId })).toMatchObject({ steps: [{ current: left.current }, { current: right.current }] });
  await call("work_control", { workId, action: "pause", expectedRevision: 1, idempotencyKey: "hold", reason: "Hold for review" });
  expect(() => read(c)).toThrow();
});

it("keeps receipt evidence and actions current without replaying retired attempts or their read receipts", async () => {
  const { workId, producer, review, body } = await correctionScenario(agent);
  await call("work_submit", body, c);
  const origin = forDispatch("receipt_" + review.id);
  const read = (turn = origin) => rt.modules.call(agent, "keelbay_work_get", {}, undefined, turn);
  const before = read();
  expect(before).not.toHaveProperty("attempts");
  expect(before).not.toHaveProperty("history");
  expect(before).toMatchObject({ workId, state: "blocked", steps: [
    { current: producer, attempt: { items: [{ text: "result-contract" }] } },
    { current: review.id, attempt: { changeRequests: body.changeRequests } },
  ] });
  const full = await get(workId, agent);
  expect(before).toMatchObject({ actions: full.actions });
  const redo = await call("work_dispatch", { ...full.actions[0].arguments, reason: "Fix the price" }, agent);
  expect(() => read()).toThrow();
  await call("work_submit", {
    workId, attemptId: redo.attemptId, items: [{ name: "contract", text: "New price" }], idempotencyKey: "fixed",
  }, b);
  const again = (await get(workId, c)).steps[0];
  await call("work_submit", {
    ...again.submission.arguments, items: [{ name: "review", text: "Price verified." }],
  }, c);
  const current = forDispatch("receipt_" + again.current);
  const receipts = async () => (await call("work_evidence", { workId })).reads
    .filter((r: { actor: string }) => r.actor === agent);
  const count = (await receipts()).length;
  const result = read(current);
  expect(JSON.stringify(result)).not.toMatch(/result-contract|One cent short/);
  expect(result).toMatchObject({ actions: [{ tool: "keelbay_work_accept" }] });
  const ids = (await receipts()).slice(count).map((r: { attemptId: string }) => r.attemptId);
  expect(new Set(ids)).toEqual(new Set([again.current, redo.attemptId]));
  expect((await get(workId)).attempts).toHaveLength(4);
  expect((await call("work_get", { workId, includeHistory: true }, agent)).historicalAttempts).toHaveLength(2);
  rt.modules.authorize({ expectedRevision: rt.modules.roomRevision(roomId), roomId, sessionId: agent, delegate: false, auto: false, accept: false });
  expect(() => read(current)).toThrow();
});

const requiredReview = { ...second, requireInputReview: true };
async function unresolvedReview(owner = "user", tail: object[] = []) {
  await rt.bus.updateRoomPolicy({ conversationId: roomId, maxAutoRounds: 16 });
  rt.modules.authorize({ expectedRevision: rt.modules.roomRevision(roomId), roomId, sessionId: agent, delegate: true, auto: true, accept: true });
  const { workId } = await call("plan_set", { ...graph, steps: [first, requiredReview, ...tail] }, owner);
  const producer = (await get(workId, b)).steps[0].current;
  await submit(workId, producer);
  const { submission } = (await get(workId, c)).steps[0];
  const body = {
    ...submission.arguments, items: [{ name: "review", text: "Totals agree. Audit not available." }],
    reviewGap: "Obtain the independent audit for this release.",
  };
  return { workId, producer, body };
}

it("an evidence gap survives replay, blocks acceptance and cannot be overruled as a disputed correction", async () => {
  const { workId, producer, body } = await unresolvedReview();
  const review = body.attemptId;
  for (const changeRequests of [[], [{ ref: body.consumed[0], reason: "Conflicting verdict." }]]) {
    await expect(call("work_submit", { ...body, changeRequests }, c)).rejects.toThrow("conflicting_review_decision");
  }
  expect((await get(workId)).rule.version).toBe(2);
  const { result } = await call("work_submit", body, c);
  expect(result).toMatchObject({ state: "recorded", reviewIncomplete: true });
  expect(result).not.toHaveProperty("changeRequestCount");
  await restart();
  expect(await call("work_submit", body, c)).toMatchObject({ replayed: true, result: { reviewIncomplete: true } });
  const view = await get(workId);
  expect(view).toMatchObject({ rule: { version: 3 }, state: "blocked", userDecision: "review" });
  expect(view.steps[1].attempt).toMatchObject({ reviewGap: body.reviewGap, consumption: { refs: body.consumed } });
  expect(view.steps[1].recovery.choices.some((x: { sessionId: string }) => x.sessionId === agent)).toBe(true);
  const audit = await call("work_evidence", { workId });
  expect(audit.attempts[1].reviewIncomplete).toBe(true);
  expect(JSON.stringify(audit)).not.toContain(body.reviewGap);
  const base = { workId, expectedRevision: 1, idempotencyKey: "bypass" };
  for (const overrideChanges of [undefined, true]) {
    await expect(call("work_review", {
      ...base, attemptId: review, reason: "approve", verdict: "approve", overrideChanges,
    })).rejects.toThrow("review_incomplete");
  }
  await expect(call("work_accept", { ...base, attemptIds: [producer, review], note: "skip" }))
    .rejects.toThrow("insufficient_evidence");
  await restart(["communication", "work"]);
  expect((await get(workId)).state).toBe("module_unavailable");
  await restart();
  expect((await get(workId)).state).toBe("blocked");
  expect(rt.bus.deliveries).toHaveLength(2);
  const replacement = { sessionId: agent, preview: view.steps[1].recovery.choices.find((x: { sessionId: string }) => x.sessionId === agent).preview };
  await call("work_dispatch", { ...base, replacement, stepId: second.id, retryOf: review, reason: "Audit now available" });
  const next = (await get(workId, agent)).steps[0];
  expect(next.current).not.toBe(review);
  expect(next.submission.arguments.consumed).toEqual(body.consumed);
  await call("work_submit", { ...next.submission.arguments, items: [{ name: "review", text: "Verified" }], changeRequests: [] }, agent);
  expect((await get(workId)).state).toBe("awaiting_acceptance");
  expect((await get(workId)).steps[0].current).toBe(producer);
});

it("keeps the same review mandatory during a retry, even if plan edits try to drop it in stages", async () => {
  const { workId, body, producer } = await unresolvedReview(agent);
  await call("work_submit", body, c);
  const view = await get(workId, agent);
  expect(view.actions).toHaveLength(1);
  const action = view.actions[0];
  expect(action).toMatchObject({
    reason: "review_incomplete", detail: body.reviewGap, tool: "keelbay_work_dispatch",
    arguments: { stepId: second.id, retryOf: body.attemptId },
  });
  expect(view.askUser).toBeDefined();
  expect(returnsToLead()).toEqual([["receipt_" + body.attemptId, "submitted"]]);
  await expect(editPlan(workId, [], { remove: [second.id] })).rejects.toThrow("review_incomplete");
  await call("work_dispatch", { ...action.arguments, reason: "Recheck after restoring access" }, agent);
  await expect(editPlan(workId, [second])).rejects.toThrow("review_incomplete");
  const alt = { ...first, id: "other" };
  await expect(editPlan(workId, [alt, { ...requiredReview, inputs: [{ stepId: alt.id, item: "contract" }] }]))
    .rejects.toThrow("review_incomplete");
  await editPlan(workId, [alt]);
  const changed = await get(workId, agent);
  expect(changed.rule.version).toBe(3);
  expect(changed.steps[0].current).toBe(producer);
  await expect(editPlan(workId, [], { expectedRevision: 2, idempotencyKey: "remove", remove: [second.id] }))
    .rejects.toThrow("review_incomplete");
  const next = (await get(workId, c)).steps[0];
  await call("work_submit", { ...next.submission.arguments, items: body.items, changeRequests: [] }, c);
  expect((await get(workId)).steps[1].status).toBe("delivered");
});

it("withholds dependent local attempts and external clearance until fresh review of exact replacement inputs", async () => {
  const { workId, body, producer } = await unresolvedReview("user", [
    reconcileStep, { ...reconcileStep, id: "publish", effect: "external" },
  ]);
  await call("work_submit", body, c);
  const held = await get(workId);
  expect(held.steps.slice(2).map((s: { status: string }) => s.status)).toEqual(["waiting", "waiting"]);
  expect(held.steps[3].release).toBeUndefined();
  const { attemptId } = await call("work_dispatch", {
    workId, expectedRevision: 1, stepId: first.id, retryOf: producer, reason: "Refresh source", idempotencyKey: "refresh",
  });
  await submit(workId, attemptId);
  const next = (await get(workId, c)).steps[0];
  expect(next.submission.arguments.consumed).not.toEqual(body.consumed);
  expect(next.attempt.reviewGap).toBeUndefined();
  await call("work_submit", { ...next.submission.arguments, items: body.items, changeRequests: [] }, c);
  const available = await get(workId);
  expect(available.steps[2].current).toBeTruthy();
  expect(available.steps[3].status).toBe("awaiting_release");
  expect(available.steps[3].release).toBeDefined();
});

it("a review contract needs real upstream outputs and an explicit decision, even after reopening", async () => {
  await expect(call("plan_set", { ...graph, steps: [{ ...first, requireInputReview: true }] }))
    .rejects.toThrow("review_requires_step_outputs");
  expect(rt.bus.deliveries).toHaveLength(0);
  const { workId } = await call("plan_set", { ...graph, steps: [first, { ...second, requireInputReview: true }] });
  const producer = (await get(workId, b)).steps[0].current;
  await submit(workId, producer);
  await restart();
  const read = async () => (await get(workId, c)).steps[0];
  const { current, submission } = await read();
  expect(submission).toMatchObject({ requiredDecision: { oneOf: ["attestations", "changeRequests", "reviewGap"] }, next: "keelbay_work_submit" });
  expect(submission.arguments.changeRequests).toBeUndefined();
  const service = rt.modules.service<import("./modules/work.js").WorkService>("work")!;
  const omit = service.assignmentOmissions(c, current);
  expect(omit).toEqual({
    keelbay_work_submit: ["candidateReviews", "blindDigest"],
    keelbay_work_open: ["table"],
    keelbay_work_get: ["includeHistory", "historyOffset", "historyLimit"],
  });
  const send = rt.modules.catalog(c, ["keelbay_work_submit"], "agent", omit).tools[0]!;
  expect(send.inputSchema.properties).toHaveProperty("changeRequests");
  expect(send.inputSchema.properties).toHaveProperty("reviewGap");
  expect(send.inputSchema.properties).not.toHaveProperty("candidateReviews");
  const body = { ...submission.arguments, items: [{ name: "review", text: "This document requires changes" }] };
  await expect(call("work_submit", body, c)).rejects.toThrow("input_review_required");
  await expect(call("work_submit", { ...body, changeRequests: [{ ref: "wrong", reason: "wrong" }] }, c))
    .rejects.toThrow("invalid_change_target");
  expect((await read()).attempt.items).toBeUndefined();
  expect((await get(workId)).accepted).toBeUndefined();
  const input = { ...body, changeRequests: [{ ref: submission.arguments.consumed[0], reason: "Wrong source." }] };
  const result = await call("work_submit", input, c);
  expect(result.result).toMatchObject({ state: "recorded", changeRequestCount: 1 });
  expect((await get(workId)).state).toBe("blocked");
  await restart();
  expect(await call("work_submit", input, c)).toMatchObject({ replayed: true, result: { changeRequestCount: 1 } });
  expect((await get(workId)).steps[1]).toMatchObject({
    current, requireInputReview: true, status: "awaiting_review", attempt: { changeRequests: input.changeRequests },
  });
  expect(rt.bus.deliveries).toHaveLength(2);
});

it("explicitly clearing the exact inputs keeps negative findings valid, separate from owner approval", async () => {
  const { workId } = await call("plan_set", {
    ...graph, steps: [first, { ...second, requireInputReview: true, requireReview: true }],
  });
  await submit(workId, (await get(workId, b)).steps[0].current);
  const review = (await get(workId, c)).steps[0];
  const answer = {
    ...review.submission.arguments, items: [{ name: "review", text: "Negative result, evidence is sound" }],
    changeRequests: [],
  };
  expect(await call("work_submit", answer, c)).toMatchObject({ result: { state: "recorded", changeRequestCount: 0 } });
  await restart();
  const v = await get(workId);
  expect(v.steps[1]).toMatchObject({ status: "awaiting_review", attempt: { changeRequests: [] } });
  expect(v.userDecision).toBe("review");
  await call("work_review", {
    workId, expectedRevision: v.revision, attemptId: review.current, verdict: "approve",
    reason: "The negative finding follows from the evidence", idempotencyKey: "ack",
  });
  expect((await get(workId)).state).toBe("awaiting_acceptance");
});

it("adding an input decision invalidates the old report but not its producer", async () => {
  const { workId, body, producer } = await correctionScenario(agent);
  const { changeRequests, ...ordinary } = body;
  await expect(call("work_submit", { ...ordinary, reviewGap: "Not a review" }, c))
    .rejects.toThrow("review_gap_not_supported");
  await expect(call("work_submit", { ...ordinary, changeRequests: [] }, c)).rejects.toThrow("invalid_change_target");
  const result = await call("work_submit", ordinary, c);
  expect(result.result.changeRequestCount).toBe(0);
  expect((await get(workId)).state).toBe("awaiting_acceptance");
  await editPlan(workId, [{ ...second, requireInputReview: true }]);
  const w = await get(workId);
  expect(w.steps[0].current).toBe(producer);
  expect(w.steps[1].current).not.toBe(body.attemptId);
  const step = (await get(workId, c)).steps[0];
  await expect(call("work_submit", { ...step.submission.arguments, items: body.items }, c))
    .rejects.toThrow("input_review_required");
});

it.each(["clear", "gap", "support", "unmentioned", "ordinary"])(
  "binds a late %s report only to the disputed review subject", async kind => {
    await rt.bus.updateRoomPolicy({ conversationId: roomId, maxAutoRounds: 16 });
    const produce = { ...first, produces: ["contract", "bill"] };
    const other = { ...second, id: "parallel", assignee: agent, inputs: [
      { stepId: first.id, item: "contract", ...(kind === "support" || kind === "ordinary" ? {} : { review: "target" }) },
      { stepId: first.id, item: "bill", ...(kind === "ordinary" ? {} : { review: "target" }) },
    ] };
    const { workId } = await call("plan_set", { ...graph, steps: [produce, requiredReview, other] });
    const author = (await get(workId, b)).steps[0];
    await call("work_submit", {
      ...author.submission.arguments, items: produce.produces.map(name => ({ name, text: "same" })),
    }, b);
    const left = (await get(workId, c)).steps[0];
    const [contract, bill] = (await get(workId, agent)).steps[0].attempt.inputs;
    await call("work_submit", {
      ...left.submission.arguments, items: [{ name: "review", text: "Concern." }],
      changeRequests: [{ ref: contract.ref, reason: "Wrong unit." }],
    }, c);
    const offer = async () => (await get(workId)).steps[0].correction;
    const before = await offer();
    const right = (await get(workId, agent)).steps[0];
    expect(JSON.stringify(right)).not.toContain("Wrong unit.");
    await call("work_submit", {
      ...right.submission.arguments, items: [{ name: "review", text: "Private report." }],
      ...(kind === "gap" ? { reviewGap: "No audit." } : kind === "ordinary" ? {} :
        { changeRequests: kind === "unmentioned" ? [{ ref: bill.ref, reason: "Recheck bill." }] : [] }),
    }, agent);
    const after = await offer();
    const dispatch = (selection: string) => call("work_dispatch", {
      workId, expectedRevision: 1, stepId: first.id, retryOf: author.current, reason: "Use cents.",
      correctionSelection: selection, idempotencyKey: "retry",
    });
    const count = rt.bus.deliveries.length;
    if (kind === "support" || kind === "ordinary") {
      expect(after).toEqual(before);
    } else {
      await expect(dispatch(before.correctionSelection)).rejects.toThrow("correction_changed");
      expect(after.correctionSelection).not.toBe(before.correctionSelection);
      expect(after.comparisons).toEqual([{
        ref: contract.ref, reviews: [
          { reviewStepId: left.id, finding: "requested" },
          { reviewStepId: right.id, finding: kind },
        ],
      }]);
    }
    await restart();
    expect(await offer()).toEqual(after);
    expect(rt.bus.deliveries).toHaveLength(count);
    await dispatch(after.correctionSelection);
    expect(JSON.stringify(await get(workId, b))).not.toMatch(/Private report|Wrong unit|comparisons/);
    expect(rt.bus.deliveries).toHaveLength(count + 1);
  },
);

it("groups all current objections by exact producer and expires the shortcut on a second opinion or override", async () => {
  await rt.bus.updateRoomPolicy({ conversationId: roomId, maxAutoRounds: 16 });
  rt.modules.authorize({ expectedRevision: rt.modules.roomRevision(roomId), roomId, sessionId: agent, delegate: true, auto: true, accept: true });
  const two = { ...first, produces: ["contract", "bill"] };
  const both = { ...requiredReview, inputs: two.produces.map(item => ({ stepId: first.id, item })) };
  const { workId } = await call("plan_set", {
    ...graph, steps: [two, both, { ...requiredReview, id: "parallel" }],
  }, agent);
  const author = (await get(workId, b)).steps[0];
  await call("work_submit", {
    ...author.submission.arguments, items: two.produces.map(name => ({ name, text: "same" })),
  }, b);
  const [left, right] = (await get(workId, c)).steps;
  const [contract, bill] = left.attempt.inputs;
  const inspect = (step: typeof left, issues: { ref: string; reason: string }[]) => call("work_submit", {
    ...step.submission.arguments, items: [{ name: "review", text: "Needs review" }], changeRequests: issues,
  }, c);
  await inspect(left, [{ ref: bill.ref, reason: "Check totals." }, { ref: contract.ref, reason: "Check dates." }]);
  const actions = async () => (await get(workId, agent)).actions;
  const [single] = await actions();
  expect(single.issues).toEqual([
    { reviewStepId: left.id, item: "bill", ref: bill.ref },
    { reviewStepId: left.id, item: "contract", ref: contract.ref },
  ]);
  expect(single.detail).toBeUndefined();
  await inspect(right, [{ ref: contract.ref, reason: "Different terms." }]);
  const [all] = await actions();
  expect(await actions()).toHaveLength(1);
  expect(all.issues).toEqual([...single.issues, { reviewStepId: right.id, item: "contract", ref: contract.ref }]);
  expect(all.arguments.correctionSelection).not.toBe(single.arguments.correctionSelection);
  expect(JSON.stringify(await get(workId, b))).not.toContain("Different terms.");
  const command = (action: typeof all) => call("work_dispatch", { ...action.arguments, reason: "Owner checked both." }, agent);
  const deliveries = rt.bus.deliveries.length;
  await expect(command(single)).rejects.toThrow("correction_changed");
  await restart();
  expect(await actions()).toEqual([all]);
  await call("work_review", {
    workId, expectedRevision: 1, attemptId: left.current, verdict: "approve", overrideChanges: true,
    reason: "No change needed for these two points.", idempotencyKey: "exception",
  }, agent);
  await expect(command(all)).rejects.toThrow("correction_changed");
  const [last] = await actions();
  expect(last.issues).toEqual([all.issues[2]]);
  expect(last.detail).toBe("Different terms.");
  expect(last.comparisons).toEqual([{
    ref: contract.ref, reviews: [
      { reviewStepId: left.id, finding: "overruled" },
      { reviewStepId: right.id, finding: "requested" },
    ],
  }]);
  await expect(command({ arguments: { ...last.arguments, stepId: left.id } })).rejects.toThrow("correction_changed");
  expect(rt.bus.deliveries).toHaveLength(deliveries);
  const receipt = await command(last);
  expect(await command(last)).toMatchObject({ attemptId: receipt.attemptId, replayed: true });
  expect((await get(workId, b)).steps[0].attempt.redo).toEqual({ retryOf: author.current, reason: "Owner checked both." });
  expect(rt.bus.deliveries).toHaveLength(deliveries + 1);
});

it("a consumer can flag only its own bound outputs; the issue survives restart and blocks further consumption", async () => {
  const { workId, producer, review, body, ref } = await correctionScenario(agent, true);
  for (const changeRequests of [
    [{ ref: "output:someone-else/contract", reason: "fraud" }],
    [...body.changeRequests, ...body.changeRequests],
  ]) {
    await expect(call("work_submit", { ...body, changeRequests }, c)).rejects.toThrow("invalid_change_target");
  }
  expect((await get(workId, agent)).steps[1].attempt.changeRequests).toBeUndefined();
  await call("work_submit", body, c);
  await restart();
  const before = await get(workId, agent);
  expect(before.state).toBe("blocked");
  expect(before.steps[1].status).toBe("awaiting_review");
  expect(before.steps[2].current).toBeUndefined();
  expect(before.actions).toHaveLength(1);
  expect(before.actions[0]).toMatchObject({
    stepId: first.id,
    reason: "changes_requested",
    detail: "One cent short.",
    arguments: { retryOf: producer },
  });
  expect((await get(workId)).userDecision).toBeUndefined();
  expect(returnsToLead()).toEqual([["receipt_" + review.id, "submitted"]]);
  const audit = await call("work_evidence", { workId });
  expect(audit.attempts[1].requestedChanges).toEqual([ref]);
  expect(JSON.stringify(audit)).not.toContain("One cent short.");
  await expect(
    call(
      "work_dispatch",
      { workId, stepId: reconcileStep.id, expectedRevision: 1, idempotencyKey: "premature" },
      agent,
    ),
  ).rejects.toThrow("missing_input");
  const command = { ...before.actions[0].arguments, reason: "Confirm whether there is an error" };
  const repeat = await call("work_dispatch", command, agent);
  await submit(workId, repeat.attemptId);
  const updated = await get(workId, c);
  expect(updated.steps[0].current).not.toBe(review.id);
  expect(updated.steps[0].attempt.inputs[0].ref).not.toBe(ref);
  expect((await get(workId)).reuse.at(-1)).toMatchObject({ state: "stale", reason: "reference_changed" });
  await submit(workId, updated.steps[0].current, "review", c, [updated.steps[0].attempt.inputs[0].ref]);
  expect((await get(workId)).steps[2].current).toBeTruthy();
});
it("a returned original cannot enter acceptance, even after appending a new correction beside it", async () => {
  const { workId, producer, review, body } = await correctionScenario(agent);
  await call("work_submit", body, c);
  const accept = {
    workId,
    expectedRevision: 1,
    attemptIds: [producer, review.id],
    note: "premature",
    idempotencyKey: "wrong",
  };
  await expect(call("work_accept", accept, agent)).rejects.toThrow("insufficient_evidence");
  await editPlan(workId, [{ ...first, id: "other", title: "Parallel correction" }]);
  const extra = (await get(workId, agent)).steps[2].current;
  await submit(workId, extra);
  await get(workId, agent);
  await expect(
    call("work_accept", { ...accept, expectedRevision: 2, attemptIds: [producer, review.id, extra] }, agent),
  ).rejects.toThrow("insufficient_evidence");
  expect((await get(workId)).acceptances).toHaveLength(0);
});
it("overruling a request needs owner authority and an explicit reasoned exception tied to the exact review", async () => {
  const { workId, producer, review, body } = await correctionScenario();
  await call("work_submit", body, c);
  const before = await get(workId);
  expect(before.userDecision).toBe("review");
  const input = {
    workId,
    attemptId: review.id,
    verdict: "approve",
    reason: "I checked the amount against the signed contract",
    idempotencyKey: "exception",
    expectedRevision: 1,
  };
  await expect(call("work_review", input)).rejects.toThrow("unresolved_change_request");
  // A delegate on a different work cannot discover this one. The reviewer
  // can see their attempt but cannot grant an exception to themselves.
  await expect(call("work_review", { ...input, overrideChanges: true }, agent)).rejects.toThrow("unavailable");
  await expect(call("work_review", { ...input, overrideChanges: true }, c)).rejects.toThrow("purpose_denied");
  await expect(call("work_review", { ...input, attemptId: producer, overrideChanges: true })).rejects.toThrow(
    "unexpected_override",
  );
  await call("work_review", { ...input, overrideChanges: true });
  const result = await get(workId);
  expect(result.steps[1].attempt.review).toMatchObject({ actor: "user", overrideChanges: true, reason: input.reason });
  expect(result.state).toBe("awaiting_acceptance");
  expect(result.userDecision).toBe("accept");
  expect((await call("work_evidence", { workId })).attempts[1].overriddenBy).toBe("user");
});

it("an edit cannot discard a formal objection while retaining the disputed publication", async () => {
  const { workId, producer, review, body } = await correctionScenario(agent);
  await call("work_submit", body, c);
  await expect(editPlan(workId, [], { remove: [second.id] })).rejects.toThrow("unresolved_change_request");
  await expect(editPlan(workId, [{ ...second, inputs: [] }])).rejects.toThrow("unresolved_change_request");
  await restart();
  const retained = await get(workId, agent);
  expect(retained.revision).toBe(1);
  expect(retained.steps.map((s: any) => s.current)).toEqual([producer, review.id]);
  expect(retained.actions[0].arguments.retryOf).toBe(producer);
  await editPlan(workId, [{ ...first, title: "Recalculate instead" }]);
  expect((await get(workId, agent)).steps[0].current).not.toBe(producer);
});

it("late feedback on an equivalent binding still reaches the active producer and keeps the exact original", async () => {
  const { workId, producer, review, ref, body } = await correctionScenario(agent);
  const redo = await call(
    "work_dispatch",
    {
      workId,
      stepId: first.id,
      expectedRevision: 1,
      retryOf: producer,
      reason: "Recheck the price",
      idempotencyKey: "retry-price",
    },
    agent,
  );
  await submit(workId, redo.attemptId);
  expect((await get(workId, c)).steps[0].current).toBe(review.id);
  await call("work_submit", body, c);
  await restart();
  const current = await get(workId, agent);
  expect(current.steps[1].status).toBe("awaiting_review");
  expect(current.steps[1].attempt.changeRequests[0].ref).toBe(ref);
  expect(current.actions[0].arguments.retryOf).toBe(redo.attemptId);
  expect(current.actions[0].issues).toEqual([{
    reviewStepId: second.id, ref, currentRef: current.steps[0].attempt.items[0].ref, item: "contract",
  }]);
  expect(returnsToLead()).toContainEqual(["receipt_" + review.id, "submitted"]);
});
it.each(["changes", "gap"])("a held %s receipt cannot reach a revoked coordinator or a later seat", async kind => {
  const { workId, body } = kind === "gap" ? await unresolvedReview(agent) : await correctionScenario(agent);
  await rt.bus.reportExecution(agent, "running");
  await call("work_submit", body, c);
  expect(returnsToLead()).toEqual([["receipt_" + body.attemptId, "queued"]]);
  rt.modules.authorize({ expectedRevision: rt.modules.roomRevision(roomId), roomId, sessionId: agent, delegate: false, auto: false, accept: false });
  await restart();
  await rt.bus.markSessionReady(agent);
  rt.modules.authorize({ expectedRevision: rt.modules.roomRevision(roomId), roomId, sessionId: agent, delegate: true, auto: true, accept: true });
  await rt.modules.tick();
  await expect(get(workId, agent)).rejects.toThrow("unavailable");
  expect(returnsToLead().map(([, state]) => state)).not.toContain("submitted");
  const attempt = (await get(workId)).steps[1].attempt;
  if ("reviewGap" in body) expect(attempt.reviewGap).toBe(body.reviewGap);
  else expect(attempt.changeRequests).toEqual(body.changeRequests);
});

it("offers the exact current acceptance set only to an authorized coordinator, with no suggested judgment", async () => {
  const { workId, producer, review } = await finishedPair();
  const [choice] = (await get(workId, agent)).actions;
  expect(choice.tool).toBe("keelbay_work_accept");
  expect(choice.arguments).toEqual({ workId, expectedRevision: 1, selection: expect.stringMatching(/^[a-f0-9]{32}$/) });
  const bad = {
    ...choice.arguments,
    note: "old copy",
    selection: choice.arguments.selection.replace(/^./, (x: string) => (x === "0" ? "1" : "0")),
  };
  await expect(call("work_accept", bad, agent)).rejects.toThrow("stale_selection");
  await expect(call("work_accept", { workId, expectedRevision: 1, note: "no pin" }, agent)).rejects.toThrow(
    "use_selection",
  );
  await expect(
    call("work_accept", { ...choice.arguments, attemptIds: [producer.id, review.id], note: "mixed" }, agent),
  ).rejects.toThrow("use_selection");
  await expect(call("work_accept", { ...choice.arguments, note: "forged" }, c)).rejects.toThrow();
  expect((await get(workId)).accepted).toBeUndefined();
  expect(choice.arguments).not.toHaveProperty("note");
  expect((await get(workId, c)).actions).toBeUndefined();
  await expect(call("work_accept", choice.arguments, agent)).rejects.toThrow("note");
  const redo = await call(
    "work_dispatch",
    {
      workId,
      stepId: first.id,
      expectedRevision: 1,
      retryOf: producer.id,
      reason: "Check again",
      idempotencyKey: "retry",
    },
    agent,
  );
  await submit(workId, redo.attemptId);
  await expect(call("work_accept", { ...choice.arguments, note: "old copy" }, agent)).rejects.toThrow(
    "stale_selection_read_work_get",
  );
  const [fresh] = (await get(workId, agent)).actions;
  expect(fresh.arguments.selection).not.toBe(choice.arguments.selection);
  const current = { ...fresh.arguments, note: "Recomputed and verified" };
  await call("work_accept", current, agent);
  expect((await call("work_accept", current, agent)).replayed).toBe(true);
  await expect(call("work_accept", { ...current, note: "changed note" }, agent)).rejects.toThrow(
    "idempotency_conflict",
  );
  const accepted = await get(workId, agent);
  expect(accepted.accepted.attemptIds).toEqual([redo.attemptId, review.id]);
  expect(accepted.actions).toBeUndefined();
});

it("keeps review and acceptance authors pinned across replacement, restored roles and restart", async () => {
  const roles = { roomId, sessionId: agent, delegate: true, auto: true, accept: true };
  rt.modules.authorize({ ...roles, expectedRevision: rt.modules.roomRevision(roles.roomId) });
  const { workId } = await call("plan_set", { ...graph, steps: [{ ...first, requireReview: true }] }, agent);
  const attemptId = (await get(workId, b)).steps[0].current;
  await submit(workId, attemptId);
  await get(workId, agent);
  await call("work_review", {
    workId, expectedRevision: 1, attemptId, verdict: "approve", reason: "Reviewed", idempotencyKey: "review",
  }, agent);
  await call("work_accept", {
    workId, expectedRevision: 1, attemptIds: [attemptId], note: "Approved", idempotencyKey: "accept",
  }, agent);
  const check = async (current: boolean) => {
    const view = await get(workId);
    expect(view.ownerCurrent).toBe(current);
    expect(view.steps[0].attempt.review).toMatchObject({ actor: agent, actorEpoch: 1 });
    expect(view.acceptances).toMatchObject([{
      actor: agent, actorEpoch: 1, status: current ? "active" : "invalidated",
      bindingsSnapshot: [{ reviewer: agent, reviewerEpoch: 1 }],
    }]);
    const [row] = await call("work_list", { roomId });
    expect(row).toMatchObject({ workId, owner: agent, ownerCurrent: current });
  };
  await check(true);
  rt.bus.updateSession({ sessionId: agent, alias: "same-binding" });
  await check(true);
  rt.bus.rebindSession({ sessionId: agent, nativeIdentity: "new-session" });
  rt.modules.authorize({ ...roles, expectedRevision: rt.modules.roomRevision(roles.roomId) });
  await check(false);
  await expect(get(workId, agent)).rejects.toThrow("unavailable");
  await restart();
  await check(false);
  await expect(get(workId, agent)).rejects.toThrow("unavailable");
});

const recoveryRequest = (work: { workId: string; revision: number }, step: {
  id: string; current: string; recovery: { choices: { sessionId: string; preview: string }[] };
}, sessionId: string) => {
  const choice = step.recovery.choices.find(option => option.sessionId === sessionId)!;
  return {
    workId: work.workId, expectedRevision: work.revision, stepId: step.id, retryOf: step.current,
    replacement: { sessionId, preview: choice.preview },
    idempotencyKey: "replace-" + step.current, reason: "Reconcile the original without repeating other work",
  };
};

it("lets the owner replace a concluded local assignment without changing the input graph or replaying the other author", async () => {
  const { workId } = await call("plan_set", {
    ...graph, steps: [first, { ...second, criteria: ["Use signed evidence"], requireReview: true }],
  });
  const firstId = (await get(workId, b)).steps[0].current;
  await submit(workId, firstId);
  const initial = await get(workId);
  const missing = initial.steps[1].current;
  expect(initial.steps[1].recovery).toBeUndefined();
  endNativeTurn(missing);
  const before = JSON.parse(JSON.stringify(await get(workId))); // Compare the wire representation across restart.
  expect(before.userDecision).toBe("missing");
  expect(before.steps[1].recovery).toMatchObject({
    choices: [{ sessionId: agent }], affected: [], automatic: true, renew: [],
  });
  expect((await call("work_overview", { roomId })).decisions.entries[0].userDecision).toBe("missing");
  expect(JSON.stringify(await get(workId, c))).not.toContain("recovery");
  const req = recoveryRequest(before, before.steps[1], agent);
  await expect(call("work_dispatch", req, c)).rejects.toThrow("purpose_denied");
  for (const input of [
    { reason: undefined }, { retryOf: firstId },
    { replacement: { ...req.replacement, sessionId: b } },
    { replacement: { ...req.replacement, approveResults: ["s1"] } },
    { replacement: { ...req.replacement, approveResults: ["s2"] } },
  ]) await expect(call("work_dispatch", { ...req, ...input })).rejects.toThrow();
  expect(rt.bus.deliveries).toHaveLength(2);
  expect((await get(workId)).revision).toBe(1);
  const next = await call("work_dispatch", req);
  expect(next).toMatchObject({ revision: 2, stepId: "s2", replayed: false });
  await restart();
  expect(JSON.parse(JSON.stringify(await call("work_dispatch", req)))).toStrictEqual({
    ...JSON.parse(JSON.stringify(next)), replayed: true,
  });
  const live = await get(workId);
  expect(live.rule).toEqual(before.rule);
  expect(live.attempts.slice(0, 2)).toEqual(before.attempts);
  expect(live.steps[0].current).toBe(firstId);
  const step = (await get(workId, agent)).steps[0];
  expect(step).toMatchObject({
    requireReview: true, criteria: ["Use signed evidence"],
    attempt: { inputs: before.steps[1].attempt.inputs, redo: { retryOf: missing, reason: req.reason } },
  });
  await expect(submit(workId, missing, "review", c)).rejects.toThrow();
  await submit(workId, next.attemptId, "review", agent, [step.attempt.inputs[0].ref]);
  expect((await get(workId)).steps[1].status).toBe("awaiting_review");
  expect(rt.bus.deliveries.map(d => d.recipientSessionId)).toEqual([b, c, agent]);
});

it("invalidates the recipient preview on leave and rejoin, rebinding or a late submission, even at the same revision", async () => {
  const { workId, attemptId } = await call("work_start", single);
  endNativeTurn(attemptId);
  const request = async () => {
    const view = await get(workId);
    return recoveryRequest(view, view.steps[0], c);
  };
  const first = await request();
  await rt.bus.leaveRoom({ conversationId: roomId, participantId: "p_reviewer" });
  await rt.bus.joinRoom({ conversationId: roomId, participantId: "p_reviewer" });
  await expect(call("work_dispatch", first)).rejects.toThrow("reassignment_changed");
  const second = await request();
  rt.bus.rebindSession({ sessionId: c, nativeIdentity: "different" });
  await expect(call("work_dispatch", second)).rejects.toThrow("reassignment_changed");
  const last = await request();
  await submit(workId, attemptId);
  await expect(call("work_dispatch", last)).rejects.toThrow("reassignment_changed");
  expect((await get(workId)).state).toBe("awaiting_acceptance");
  expect(rt.bus.deliveries).toHaveLength(1);
});

it("replaces a single step even without Plan and leaves no partial revision when the writer rolls back", async () => {
  await restart(["communication", "work"]);
  const { workId, attemptId } = await call("work_start", single);
  endNativeTurn(attemptId);
  const w = await get(workId);
  const req = recoveryRequest(w, w.steps[0], c);
  const fail = vi.spyOn(rt.bus, "enqueueDispatch").mockImplementationOnce(() => { throw Error("reject write"); });
  await expect(call("work_dispatch", req)).rejects.toThrow("reject write");
  fail.mockRestore();
  expect((await get(workId)).steps).toEqual(w.steps);
  expect(rt.bus.deliveries).toHaveLength(1);
  await restart(["communication", "work"]);
  const run = await call("work_dispatch", req);
  await submit(workId, run.attemptId, "contract", c);
  const result = await get(workId);
  expect(result).toMatchObject({ state: "awaiting_acceptance", revision: 2 });
  expect(result.rule).toBeUndefined();
  expect(rt.bus.deliveries).toHaveLength(2);
});

it("leaves a missing Agent assignment with its coordinator and preserves the Agent tool schema", async () => {
  rt.modules.authorize({ expectedRevision: rt.modules.roomRevision(roomId), roomId, sessionId: agent, delegate: true, auto: true, accept: true });
  const { workId, attemptId } = await call("work_start", single, agent);
  endNativeTurn(attemptId);
  const view = await get(workId);
  expect(view.userDecision).toBeUndefined();
  expect(view.steps[0].recovery).toBeUndefined();
  const tool = rt.modules.catalog(agent).tools.find(t => t.name === "keelbay_work_dispatch");
  expect(tool?.inputSchema.properties).not.toHaveProperty("replacement");
  const req = { workId, expectedRevision: 1, stepId: "s1", retryOf: attemptId, reason: "Switch",
    replacement: { sessionId: c, preview: "0".repeat(64) }, idempotencyKey: "steal" };
  await expect(call("work_dispatch", req, agent)).rejects.toThrow("purpose_denied");
  await expect(call("work_dispatch", req)).rejects.toThrow("reassignment_changed");
});

it("does not reassign across a paused room, read-only seat or existing external approval", async () => {
  const { workId, attemptId } = await call("work_start", single);
  endNativeTurn(attemptId);
  const view = await get(workId);
  const req = recoveryRequest(view, view.steps[0], c);
  await rt.bus.setRoomPaused(roomId, true);
  expect((await get(workId)).steps[0].recovery).toBeUndefined();
  await expect(call("work_dispatch", req)).rejects.toThrow("reassignment_changed");
  await rt.bus.setRoomPaused(roomId, false);
  const member = rt.bus.memberships.find(m => m.conversationId === roomId && m.participantId === "p_reviewer")!;
  const saved = member.permissions;
  member.permissions = ["read"];
  expect((await get(workId)).steps[0].recovery.choices).toMatchObject([{ sessionId: agent }]);
  await expect(call("work_dispatch", req)).rejects.toThrow("reassignment_changed");
  member.permissions = saved;
  const plan = await call("plan_set", {
    ...graph, steps: [first, { ...second, inputs: [], effect: "external" }],
  });
  const read = () => get(plan.workId);
  endNativeTurn((await read()).steps[0].current);
  const before = await read();
  const switchWorker = recoveryRequest(before, before.steps[0], agent);
  const external = await call("work_dispatch", {
    workId: plan.workId, stepId: second.id, expectedRevision: 1, reason: "Publish once",
    reviewedInputDigest: before.steps[1].release.digest, idempotencyKey: "release-independent",
  });
  endNativeTurn(external.attemptId);
  expect((await read()).steps.map((s: { recovery?: unknown }) => s.recovery)).toEqual([undefined, undefined]);
  await expect(call("work_dispatch", switchWorker)).rejects.toThrow("reassignment_changed");
  expect((await read()).revision).toBe(1);
});

it("binds only selected review reasons to a user's redo and keeps raw comments outside the wake", async () => {
  const { workId, producer, review, ref, body } = await correctionScenario();
  const reason = "A <comment> about money.\nCheck cents.";
  await call("work_submit", {
    ...body, items: [{ name: "review", text: "private reviewer report" }],
    changeRequests: [{ ref, reason, quote: "result-contract" }],
  }, c);
  const author = (await get(workId)).steps[0];
  const pick = { reviewStepId: second.id, ref };
  expect(author.correction.issues).toEqual([{ ...pick, item: "contract", canAttach: true }]);
  const data = {
    workId, stepId: first.id, expectedRevision: 1, idempotencyKey: "attach",
    retryOf: producer, correctionSelection: author.correction.correctionSelection, reason: "Verify and fix.",
    attachRequests: [pick],
  };
  const before = rt.bus.deliveries.length;
  for (const patch of [
    { correctionSelection: undefined }, { retryOf: undefined }, { reason: undefined },
    { attachRequests: [] }, { attachRequests: [pick, pick] }, { attachRequests: [{ ...pick, ref: "wrong" }] },
    { attachRequests: [{ ...pick, reviewStepId: first.id }] }, { attachRequests: [{ ...pick, reason: "substitute" }] },
    { stepId: second.id }, { correctionSelection: "x".repeat(32) },
  ]) await expect(call("work_dispatch", { ...data, ...patch })).rejects.toThrow();
  expect(rt.bus.deliveries).toHaveLength(before);
  const result = await call("work_dispatch", data);
  expect((await call("work_dispatch", data)).replayed).toBe(true);
  await expect(call("work_dispatch", { ...data, attachRequests: undefined })).rejects.toThrow("idempotency_conflict");
  expect(rt.bus.deliveries).toHaveLength(before + 1);
  const wake = rt.bus.messages.find(m => m.dispatch?.ref === result.attemptId);
  expect(JSON.stringify(wake)).toContain("reviewNotes");
  expect(JSON.stringify(wake)).not.toContain("<comment>");
  await restart();
  const read = await get(workId, b);
  expect(read.steps[0].reviewNotes).toEqual([{ item: "contract", reason }]);
  expect(read.steps[0].attempt.redo).toEqual({ retryOf: producer, reason: data.reason });
  expect(JSON.stringify(read)).not.toContain("private reviewer report");
  expect(JSON.stringify(read)).not.toContain("result-contract");
  const w = await get(workId);
  expect(w.rule.version).toBe(5);
  expect(w.attempts.at(-1).redo.attached).toEqual([{ reviewAttemptId: review.id, ref }]);
  expect(w.steps[1].status).toBe("waiting");
  await submit(workId, result.attemptId);
  const next = (await get(workId, c)).steps[0];
  expect(next.current).not.toBe(review.id);
  expect(next.reviewNotes).toBeUndefined();
  expect(next.attempt.inputs[0].ref).not.toBe(ref);
  expect(JSON.stringify(next)).not.toContain("<comment>");
});

it("does not give a coordinator the owner's review attachment control", async () => {
  const { workId, body, ref } = await correctionScenario(agent);
  await call("work_submit", body, c);
  const action = (await get(workId, agent)).actions[0];
  expect(action.issues[0]).not.toHaveProperty("canAttach");
  const entry = rt.modules.catalog(agent).tools.find(t => t.name === "keelbay_work_dispatch")!;
  expect(entry.inputSchema.properties).not.toHaveProperty("attachRequests");
  await expect(call("work_dispatch", {
    ...action.arguments, reason: "Retry", attachRequests: [{ reviewStepId: second.id, ref }],
  }, agent)).rejects.toThrow();
  expect((await get(workId)).steps[1].status).toBe("awaiting_review");
});
