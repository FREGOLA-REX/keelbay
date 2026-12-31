import { it, expect } from "vitest";
import { DatabaseSync } from "node:sqlite";
import {
  roomId, builder, reviewer, lead, rt, call, overview, configure, get, def, grant, propose, decide,
  query, restart,
} from "../../__tests__/fixtures/learning.js";

it("a coordinator reading a memory-backed result cannot relay it to an unauthorized third session", async () => {
  await configure();
  const original = await def("Use decimal yuan");
  const root = await grant(original, builder);
  const approval = await grant(original, lead);
  const m = await propose([root, approval]);
  await decide(m.id);
  rt.modules.authorize({ expectedRevision: rt.modules.roomRevision(roomId), roomId, sessionId: lead, delegate: true, auto: true, accept: true });
  const { workId, attemptId } = await call(
    "work_start",
    {
      roomId,
      objective: "Review refund policy",
      assignee: builder,
      effect: "local",
      requiredItems: ["check"],
      idempotencyKey: "job",
    },
    lead,
  );
  const workerView = await call("work_get", { workId }, builder);
  expect(workerView.steps[0].resources.map((v: any) => v.version)).toEqual([m.id]);
  await call(
    "work_submit",
    {
      workId,
      attemptId,
      items: [{ name: "check", text: "Decision D-319" }],
      usedResources: [m.id],
      idempotencyKey: "submit",
    },
    builder,
  );
  const ordinary = await def("Unrelated topic before inspecting the result", "p_lead");
  // A denied ledger write cannot release the result or leave half a receipt.
  const db = new DatabaseSync(rt.paths.db);
  try {
    db.exec(
      "CREATE TRIGGER block_inheritance BEFORE INSERT ON indirect_exposures BEGIN SELECT RAISE(ABORT,'no_origin'); END",
    );
    await expect(call("work_get", { workId }, lead)).rejects.toThrow("no_origin");
    expect(rt.store.reads.forWork(workId).some((row) => row.actor === lead)).toBe(false);
    expect(rt.store.provenance.prior(lead, 1)).toEqual([]);
    db.exec("DROP TRIGGER block_inheritance");
  } finally {
    db.close();
  }
  await call("work_get", { workId }, lead);
  await call(
    "work_accept",
    {
      workId,
      expectedRevision: 1,
      attemptIds: [attemptId],
      note: "Checked D-319",
      idempotencyKey: "accept",
    },
    lead,
  );
  const access = await call("access_history", { type: "version", id: m.id });
  const indirect = access.recipients.find((t: any) => t.actor === lead);
  expect(indirect.lastIndirectAt).toBeTruthy();
  expect(indirect.supplies).toBe(0);
  expect(access.recipients.find((t: any) => t.actor === builder).supplies).toBe(1);
  expect(access.works[0].workId).toBe(workId);
  const readsBeforeAudit = rt.store.reads.forWork(workId);
  expect((await call("work_evidence", { workId }, lead)).acceptances[0].note).toBe("Checked D-319");
  expect(rt.store.reads.forWork(workId)).toEqual(readsBeforeAudit);
  const message = await def("Confirmed D-319", "p_lead");
  const search = async (actor: string, q = "Confirmed D-319") =>
    (await call("search", { roomId, query: q }, actor)).matches;
  expect(await search(lead)).toHaveLength(1);
  expect(await search(reviewer)).toHaveLength(0);
  expect((await search(reviewer, "Unrelated topic"))[0].messageId).toBe(ordinary.id);
  expect(rt.store.provenance.mounted(lead, 1, attemptId)).toEqual([]);
  expect(rt.store.provenance.prior(lead, 1, message.createdAt)).toEqual([m.id]);
  const g = await grant(message, lead);
  await expect(propose([g], { topic: "next choice", content: "Confirm D-319" })).rejects.toThrow(
    "user_source_required",
  );
  const derived = await propose([g], { kind: "note", topic: "next choice", content: "Confirm D-319" });
  expect(derived.parents).toEqual([m.id]);
  await decide(derived.id);
  expect((await overview()).indirect.some((r: any) => r.actor === lead && r.version === m.id)).toBe(true);
  expect(rt.store.provenance.observations(m.id).get(workId)?.used).toEqual(new Set([attemptId]));
  const old = new DatabaseSync(rt.paths.db);
  const receipts = rt.store.reads.forWork(workId);
  try {
    // Simulate a pre-upgrade store. Only actual, exact work reads may
    // establish earlier exposure. Do not rewrite acceptance or evidence.
    old.exec("DROP TABLE indirect_exposures");
    old.prepare("UPDATE messages SET json=json_remove(json,'$.derivedFrom') WHERE id=?").run(message.id);
  } finally {
    old.close();
  }
  restart();
  expect(rt.store.reads.forWork(workId)).toEqual(receipts);
  expect(rt.store.provenance.prior(lead, 1, message.createdAt)).toEqual([m.id]);
  expect(await search(reviewer)).toEqual([]);
  expect((await get(derived.id)).active).toBe(true);
  await call("context_revoke", { grantId: root });
  expect(await search(lead)).toEqual([]);
  restart();
  expect(await search(lead)).toEqual([]);
  expect(await search(reviewer)).toEqual([]);
  await expect(call("work_get", { workId }, lead)).rejects.toThrow("resource_withdrawn");
  await expect(call("work_evidence", { workId }, lead)).rejects.toThrow("resource_withdrawn");
  await expect(call("work_evidence", { workId, assigneeAttemptId: attemptId }, lead)).rejects.toThrow("resource_withdrawn");
  expect((await call("work_evidence", { workId })).acceptances[0]).toMatchObject({
    status: "suspended",
    note: "Checked D-319",
  });
  expect((await get(derived.id)).active).toBe(false);
});

it("stale linked answers stay readable as history but cannot qualify memory or dependent work", async () => {
  await configure();
  const source = await def("Previous rule, T+7 for Xylophone");
  const publish = async (input: string, reader: string, output: string) => {
    const { workId, attemptId } = await call("work_start", {
      roomId,
      objective: output,
      assignee: reader,
      effect: "local",
      requiredItems: ["result"],
      inputs: [{ messageId: input, revision: 1 }],
      idempotencyKey: "job-" + output,
    });
    await call("work_get", { workId }, reader);
    await call(
      "work_submit",
      {
        workId,
        attemptId,
        consumed: ["message:" + input + "@1"],
        items: [{ name: "result", text: output }],
        idempotencyKey: "result-" + output,
      },
      reader,
    );
    await call("work_get", { workId });
    await call("work_accept", {
      workId,
      expectedRevision: 1,
      attemptIds: [attemptId],
      note: output,
      idempotencyKey: "accept-" + output,
    });
    const decision = (await call("work_get", { workId })).accepted;
    return { workId, id: decision.id };
  };
  const first = await publish(source.id, builder, "Signed Xylophone T+7");
  const { message } = await rt.bus.send({
    conversationId: roomId,
    senderId: "p_lead",
    target: { kind: "participant", id: "user" },
    text: "Invoice remains due T+7",
    acceptanceRef: first,
    idempotencyKey: "reply",
  });
  const second = await publish(message.id, reviewer, "Reporting date T+7");
  const g = await grant(message, reviewer);
  const note = await propose([g], { kind: "note", topic: "invoice", content: "Use T+7 for this invoice" });
  await decide(note.id);
  const state = async (yes: boolean) => {
    expect((await get(note.id)).active).toBe(yes);
    expect((await call("work_get", { workId: second.workId })).accepted?.id).toBe(yes ? second.id : undefined);
    expect((await call("work_evidence", { workId: second.workId })).acceptances[0].status).toBe(
      yes ? "active" : "suspended",
    );
  };
  await state(true);
  await rt.bus.setCommunicationEnabled(builder, false);
  await state(false);
  await rt.bus.setCommunicationEnabled(builder, true);
  await state(true);
  await rt.bus.reviseMessage({ messageId: source.id, actorId: "user", text: "Now T+3" });
  await state(false);
  restart();
  await state(false);
  const find = () => call("search", { roomId, query: "Invoice remains" }, reviewer);
  const old = (await find()).matches[0];
  expect(old.relatedAcceptance).toBe("invalidated");
  expect((await call("read", { ref: old.ref }, reviewer)).relatedAcceptance).toBe("invalidated");
  await expect(publish(message.id, reviewer, "Must not be sent")).rejects.toThrow("missing_input");
  await expect(propose([g], { kind: "note", topic: "new copy" })).rejects.toThrow("learning_source_unavailable");
  rt.modules.remove("work");
  expect((await find()).matches[0].relatedAcceptance).toBe("unavailable");
  expect((await get(note.id)).active).toBe(false);
});

it.each(["search", "delivery"])(
  "inherited access from %s restricts the next relay, without creating a mount",
  async (via) => {
    await configure();
    const src = await def("Use decimal yuan for refund");
    const g = await grant(src, builder);
    const v = await propose([g, await grant(src, lead)]);
    await decide(v.id);
    await query(builder);
    const { message } = await rt.bus.send({
      conversationId: roomId,
      senderId: "p_builder",
      target: { kind: "participant", id: via === "delivery" ? "p_lead" : "user" },
      text: "Single-use settlement note",
      idempotencyKey: "first",
    });
    if (via === "search") {
      const result = await call("search", { roomId, query: "settlement note" }, lead);
      expect(result.matches[0].messageId).toBe(message.id);
      expect(result.matches[0]).not.toHaveProperty("parents");
    }
    const list = (await overview()).indirect;
    expect(list).toMatchObject([{ actor: lead, version: v.id, via }]);
    const out = await def("A second rewording", "p_lead");
    expect(out.derivedFrom).toEqual([v.id]);
    expect((await call("search", { roomId, query: "second rewording" }, reviewer)).matches).toEqual([]);
    expect((await call("search", { roomId, query: "second rewording" }, builder)).matches).toHaveLength(1);
    await call("context_revoke", { grantId: g });
    expect((await call("search", { roomId, query: "second rewording" }, builder)).matches).toEqual([]);
  },
);

it("independent recall limits the audience of a later deliverable without faking a work supply", async () => {
  await configure();
  const g = await grant(await def("Confidential settlement rule"), builder);
  const v = await propose([g]);
  await decide(v.id);
  rt.modules.authorize({ expectedRevision: rt.modules.roomRevision(roomId), roomId, sessionId: lead, delegate: true, auto: true, accept: true });
  const start = (actor: string) =>
    call(
      "work_start",
      {
        roomId,
        objective: "Write a note",
        assignee: builder,
        effect: "local",
        requiredItems: ["result"],
        idempotencyKey: actor,
      },
      actor,
    );
  const submit = (w: any) =>
    call(
      "work_submit",
      {
        workId: w.workId,
        attemptId: w.attemptId,
        items: [{ name: "result", text: "Confidential settlement rule" }],
        idempotencyKey: w.attemptId,
      },
      builder,
    );
  // The original delegation pre-dates the lookup. Even a valid dispatch
  // cannot justify releasing content acquired afterwards.
  const other = await start(lead);
  expect((await query(builder))[0].version).toBe(v.id);
  restart();
  const own = await start("user");
  await submit(own);
  const audit = (await call("work_evidence", { workId: own.workId })).attempts[0];
  expect(audit.supplied).toEqual([]);
  expect(audit.consumption.resources).toBeUndefined();
  await expect(submit(other)).rejects.toThrow("resource_withdrawn");
  expect(JSON.stringify(await call("work_get", { workId: other.workId }, lead))).not.toContain(
    "Confidential settlement rule",
  );
  const item = (await call("work_get", { workId: own.workId })).steps[0].attempt.items[0];
  expect(item.resources).toEqual([v.id]);
  await call("context_revoke", { grantId: g });
  expect((await call("work_get", { workId: own.workId })).state).toBe("blocked");
});

it("an owner preview cannot export restricted material to a reader excluded by a parent version", async () => {
  await configure();
  const root = await grant(await def("Restricted settlement rule"), builder);
  const v = await propose([root]);
  await decide(v.id);
  await query(builder);
  const msg = await def("Derived note ER-171", "p_builder");
  const row = (await call("search", { roomId, query: "Derived note" })).matches[0];
  expect(row.messageId).toBe(msg.id);
  const selection = { source: roomId, recipient: reviewer, objective: "settlement", refs: [row.ref] };
  const count = rt.store.records("historyGrants").size;
  await expect(call("context_preview", selection)).rejects.toThrow("recipient_restricted");
  const permitted = { ...selection, recipient: builder };
  const { preview } = await call("context_preview", permitted);
  expect((await call("context_export", { selection: permitted, preview })).excerpts[0].text).toBe(
    "Derived note ER-171",
  );
  await call("context_revoke", { grantId: root });
  restart();
  await expect(call("context_export", { selection: permitted, preview })).rejects.toThrow("recipient_restricted");
  await expect(call("context_grant", { selection: permitted, preview, idempotencyKey: "late" })).rejects.toThrow(
    "recipient_restricted",
  );
  expect(rt.store.records("historyGrants").size).toBe(count);
  const whole = { source: roomId, recipient: reviewer, objective: "settlement", all: true };
  const safe = await call("context_preview", whole);
  expect(safe.excluded).toBe(1);
  expect(JSON.stringify(safe)).not.toContain("ER-171");
  const view = await call("context_grant", { selection: whole, preview: safe.preview, idempotencyKey: "whole" });
  expect(view.count).toBe(safe.count);
  expect((await call("search", { handoffId: view.id, query: "ER-171" }, reviewer)).matches).toHaveLength(0);
});

it.each(["outbound", "return"])(
  "checks both directions before waking a worker for an incompatible %s audience",
  async (side) => {
    await configure();
    const actor = side === "outbound" ? lead : builder;
    const g = await grant(await def("Restricted eligibility"), actor);
    const v = await propose([g]);
    await decide(v.id);
    await query(actor);
    restart();
    rt.modules.authorize({ expectedRevision: rt.modules.roomRevision(roomId), roomId, sessionId: lead, delegate: true, auto: true, accept: true });
    const input = {
      roomId,
      objective: "Restricted eligibility",
      assignee: builder,
      effect: "local",
      requiredItems: ["result"],
      idempotencyKey: "scope",
    };
    const before = rt.bus.deliveries.length;
    await expect(call("work_start", input, lead)).rejects.toThrow("choose_another_session");
    await expect(
      call(
        "plan_set",
        {
          roomId,
          objective: input.objective,
          autoDispatch: true,
          idempotencyKey: "scope-plan",
          steps: [
            { id: "one", title: "Restricted eligibility", assignee: builder, effect: "local", produces: ["result"] },
            {
              id: "two",
              title: "Use result",
              inputs: [{ stepId: "one", item: "result" }],
              assignee: reviewer,
              effect: "local",
              produces: ["decision"],
            },
          ],
        },
        lead,
      ),
    ).rejects.toThrow("choose_another_session");
    expect(rt.bus.deliveries).toHaveLength(before);
    expect(await call("work_list", { roomId })).toHaveLength(0);
    if (side === "return") {
      const clean = await call("work_start", { ...input, assignee: reviewer }, lead);
      expect(clean.attemptId).toBeTruthy();
      expect(rt.bus.deliveries).toHaveLength(before + 1);
    }
  },
);

it("room discovery respects restricted instructions even when the original request is readable", async () => {
  await configure();
  const source = await def("K29 protected method");
  const root = await grant(source, lead);
  const asset = await propose([root, await grant(source, builder)]);
  await decide(asset.id);
  rt.modules.authorize({ expectedRevision: rt.modules.roomRevision(roomId), roomId, sessionId: lead, delegate: true, auto: true, accept: true });
  await rt.bus.setWakeMode({
    conversationId: roomId,
    mode: "coordinator",
    coordinatorParticipantId: "p_lead",
    actorId: "user",
  });
  const launch = async (question: string) => {
    const message = await def(question);
    const turn = rt.bus.deliveriesForMessage(message.id)[0]!.submissionId!;
    return rt.modules.call(
      lead,
      "keelbay_work_start",
      {
        roomId,
        objective: "Internal calculation",
        assignee: builder,
        effect: "local",
        requiredItems: ["result"],
        idempotencyKey: message.id,
      },
      undefined,
      { id: turn, messageId: message.id },
    ) as Promise<{ workId: string }>;
  };
  const clean = await launch("Please check order 1");
  expect((await query(lead))[0].version).toBe(asset.id);
  expect(rt.store.provenance.prior(lead, 1)).toEqual([asset.id]);
  const restricted = await launch("Please check order 2");
  const list = () => call("work_list", { roomId, includeRoom: true }, reviewer);
  expect((await call("search", { roomId, query: "Please check order 2" }, reviewer)).matches).toHaveLength(1);
  expect(await list()).toMatchObject([{ access: "summary", workId: clean.workId }]);
  await expect(
    call("work_list", { roomId, includeRoom: true, beforeWorkId: restricted.workId }, reviewer),
  ).rejects.toMatchObject({ status: 404 });
  await call("context_revoke", { grantId: root });
  restart();
  expect(await list()).toMatchObject([{ access: "summary", workId: clean.workId }]);
  expect((await call("work_get", { workId: restricted.workId })).state).toBe("blocked");
});
