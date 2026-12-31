import { it, expect } from "vitest";
import { DatabaseSync } from "node:sqlite";
import {
  roomId, builder, reviewer, lead, rt, call, overview, configure, get, def, grant, propose,
  decide, query, restart, recallTask,
} from "../../__tests__/fixtures/learning.js";

it("work instructions carry their own audience through dispatch and withdrawal while existing clean work stays usable", async () => {
  await configure();
  const src = await def("D593 local");
  const root = await grant(src, lead);
  const asset = await propose([root, await grant(src, builder)]);
  await decide(asset.id);
  rt.modules.authorize({ expectedRevision: rt.modules.roomRevision(roomId), roomId, sessionId: lead, delegate: true, auto: true, accept: true });
  const start = (assignee: string, objective: string) =>
    call(
      "work_start",
      { roomId, objective, assignee, effect: "local", requiredItems: ["result"], idempotencyKey: objective },
      lead,
    );
  const clean = await start(reviewer, "Clean note");
  await query(lead);
  const w = await start(builder, "Confidential D593");
  expect(rt.store.provenance.prior(builder, 1)).toEqual([asset.id]);
  expect(rt.store.provenance.mounted(builder, 1, w.attemptId)).toEqual([]);
  const relay = await def("I learned D593", "p_builder");
  expect(relay.derivedFrom).toEqual([asset.id]);
  expect((await call("search", { roomId, query: "I learned D593" }, reviewer)).matches).toEqual([]);
  await call("context_revoke", { grantId: root });
  restart();
  await expect(call("work_get", { workId: w.workId }, builder)).rejects.toThrow();
  for (const reader of [builder, lead]) {
    const summary = await call("work_list", { roomId }, reader);
    expect(JSON.stringify(summary)).not.toContain("D593");
  }
  await expect(call("work_get", { workId: w.workId }, lead)).rejects.toThrow("resource_withdrawn");
  await expect(call("work_evidence", { workId: w.workId }, lead)).rejects.toThrow("resource_withdrawn");
  expect((await call("work_get", { workId: clean.workId }, lead)).objective).toBe("Clean note");
  const cleanView = await call("work_get", { workId: clean.workId }, reviewer);
  expect(cleanView.steps[0].attempt.id).toBe(clean.attemptId);
  expect((await call("work_get", { workId: w.workId })).state).toBe("blocked");
});

it("a late private lookup cannot travel in a redo reason or a changed plan, and does not taint a saved clean step", async () => {
  await configure();
  const root = await grant(await def("Restricted note K77"), lead);
  const memory = await propose([root]);
  await decide(memory.id);
  rt.modules.authorize({ expectedRevision: rt.modules.roomRevision(roomId), roomId, sessionId: lead, delegate: true, auto: true, accept: true });
  const spec = { id: "write", title: "Clean draft", assignee: builder, produces: ["line"], effect: "local" };
  const { workId } = await call(
    "plan_set",
    { roomId, objective: "Draft", autoDispatch: false, steps: [spec], idempotencyKey: "setup" },
    lead,
  );
  await query(lead);
  restart();
  const input = { workId, expectedRevision: 1, stepId: "write" };
  const { attemptId } = await call("work_dispatch", { ...input, idempotencyKey: "first" }, lead);
  expect(rt.store.provenance.prior(builder, 1)).toEqual([]);
  await call(
    "work_submit",
    { workId, attemptId, items: [{ name: "line", text: "A clean draft" }], idempotencyKey: "produce" },
    builder,
  );
  const before = rt.bus.deliveries.length;
  await expect(
    call("work_dispatch", { ...input, idempotencyKey: "retry", reason: "Include K77", retryOf: attemptId }, lead),
  ).rejects.toThrow("choose_another_session");
  await expect(
    call(
      "plan_set",
      {
        roomId,
        workId,
        expectedRevision: 1,
        mode: "edit",
        autoDispatch: true,
        steps: [{ ...spec, title: "Revise K77" }],
        idempotencyKey: "edit",
      },
      lead,
    ),
  ).rejects.toThrow("choose_another_session");
  expect(rt.bus.deliveries.length).toBe(before);
  expect((await call("work_get", { workId })).revision).toBe(1);
  expect(JSON.stringify(await call("work_get", { workId }, builder))).not.toContain("K77");
  expect(rt.store.provenance.prior(builder, 1)).toEqual([]);
});

it("learning source pages reach the original ending and attest only complete UTF-8 ranges", async () => {
  await configure();
  const original = "甲".repeat(4095) + "🌳" + "b".repeat(4093) + "🦋" + "\n尾部确认号 M-7319";
  const g = await grant(await def(original));
  const read = (offset?: number) =>
    call("learning_source", offset === undefined ? { grantId: g } : { grantId: g, offset });
  const first = await read();
  expect(first.text).toEqual("甲".repeat(4095));
  expect(first).toMatchObject({ truncated: true, nextOffset: 4095 });
  await expect(read(4096)).rejects.toThrow("invalid_offset");
  await expect(read(original.length + 1)).rejects.toThrow("invalid_offset");
  restart();
  const second = await read(first.nextOffset);
  expect(second.nextOffset).toBe(8190);
  const third = await read(second.nextOffset);
  expect(third).toMatchObject({ truncated: false, nextOffset: null });
  expect(first.text + second.text + third.text).toBe(original);
  const db = new DatabaseSync(rt.paths.db, { readOnly: true });
  try {
    const rows = db
      .prepare("SELECT start,end,total,hash FROM read_receipts WHERE via='learning_source' ORDER BY seq")
      .all();
    const one = Buffer.byteLength(first.text),
      two = one + Buffer.byteLength(second.text),
      size = Buffer.byteLength(original);
    expect(rows.map((r) => [r.start, r.end, r.total])).toEqual([
      [0, one, size],
      [one, two, size],
      [two, size, size],
    ]);
    expect(new Set(rows.map((r) => r.hash)).size).toBe(1);
  } finally {
    db.close();
  }
  await call("context_revoke", { grantId: g });
  await expect(read(first.nextOffset)).rejects.toThrow("learning_source_unavailable");
});

it("automatic memory never confuses a partial order code with the requested one", async () => {
  await configure();
  const m = await propose([await grant(await def("A17 only"))], { topic: "A17", content: "private A17 routing note" });
  await decide(m.id);
  const lookup = async (objective: string) => {
    const { workId } = await recallTask(objective);
    return (await call("work_get", { workId }, builder)).steps[0];
  };
  for (const text of ["核对A170的退款", "invoice A17-B", "CA17 approved", "fee for A17.2", "review M_A17", "A17/2"]) {
    expect((await lookup(text)).resources, text).toBeUndefined();
  }
  expect((await overview()).supplies).toHaveLength(0);
  for (const text of ["核对A17的退款", "invoice A17.", "A17-B and A17", "单号（a17）", "A17，金额按元"]) {
    expect((await lookup(text)).resources[0].version).toBe(m.id);
  }
  expect(await query(builder, { roomId, query: "A1" })).toEqual([]);
  expect((await query(builder, { roomId, query: "A1", substring: true }))[0].version).toBe(m.id);
});

it("does not expose unrequested memory on a blank native lookup, but retains deliberate exposure across restart", async () => {
  await configure();
  const shared = await def("A17 approved");
  const publicVersion = await propose([await grant(shared), await grant(shared, reviewer)], { topic: "A17" });
  const restricted = await propose([await grant(await def("A170 private"))], { topic: "A170" });
  await decide(publicVersion.id);
  await decide(restricted.id);
  const request = await rt.bus.send({
    conversationId: roomId, senderId: "user", source: "user",
    target: { kind: "participant", id: "p_builder" }, text: "Check A17", idempotencyKey: "check",
  });
  const origin = { id: request.deliveries[0]!.submissionId!, messageId: request.message.id };
  const lookup = async (args: object) =>
    rt.modules.call(builder, "keelbay_memory_search", args, undefined, origin) as any;
  const send = async (idempotencyKey: string) => (await rt.bus.send({
    conversationId: roomId, senderId: "p_builder", source: "agent",
    target: { kind: "participant", id: "p_reviewer" }, text: "Check the original", idempotencyKey,
  })).deliveries[0];
  const chosen = await lookup({ query: "", version: publicVersion.id });
  expect(chosen.entries[0].topic).toBe("A17");
  await call("read", { ref: chosen.entries[0].refs[0] }, builder);
  for (const q of ["", "   "]) {
    const result = await lookup({ query: q });
    expect(result).toMatchObject({ entries: [], nextCursor: null, needsQuery: true });
    expect(JSON.stringify(result)).not.toContain(restricted.id);
  }
  expect(rt.modules.prior(builder)).toEqual([publicVersion.id]);
  expect(await send("safe")).toMatchObject({ state: "submitted" });
  const first = await lookup({ query: "", browse: true, limit: 1 });
  await expect(lookup({ query: "", cursor: first.nextCursor })).rejects.toThrow("stale_cursor");
  const next = await lookup({ query: "", browse: true, cursor: first.nextCursor });
  expect([first.entries[0].topic, next.entries[0].topic].sort()).toEqual(["A17", "A170"]);
  restart();
  expect(rt.modules.prior(builder)).toContain(restricted.id);
  expect(await send("restricted")).toMatchObject({ state: "held", reason: "permission_changed" });
  expect(rt.bus.unreadDeliveries(reviewer)).toHaveLength(1);
});

it("keeps unrelated identifiers out of default memory results and the recipient's exposure history", async () => {
  await configure();
  const topics = ["A17", "A170", "A17.2", "A17-B", "M_A17", "CA17", "A17/2", "X-A17"];
  const ids = new Map<string, string>();
  for (const topic of topics) {
    const original = await def(topic + " 签发记录");
    const grants = [await grant(original)];
    if (topic === "A17") grants.push(await grant(original, reviewer));
    const v = await propose(grants, { topic, content: topic === "A17" ? "见已批准签发原件" : topic + " 人民币退款" });
    await decide(v.id);
    ids.set(topic, v.id);
  }
  for (const q of ["a17", "A17.", "-A17", "A17/", "A17 人民币退款", "订单A17退款到账规则"]) {
    const response = await call("memory_search", { query: q, roomId }, builder);
    expect(response.entries.map((v: any) => v.version), q).toEqual([ids.get("A17")]);
    if (q !== "a17") {
      expect(response.matchedBy).toBe("topic_identifier");
      expect(response.notice).toContain("full phrase did not match");
    }
  }
  expect((await overview()).supplies.map((s: any) => s.version)).toEqual(Array(6).fill(ids.get("A17")));
  const send = async (idempotencyKey: string) => (await rt.bus.send({
    conversationId: roomId, senderId: "p_builder", source: "agent",
    target: { kind: "participant", id: "p_reviewer" }, text: "Please check the receipt", idempotencyKey,
  })).deliveries[0];
  expect((await send("checked")).state).toBe("submitted");
  for (const t of topics.slice(1)) {
    const [hit] = await query(builder, { roomId, query: "核对 " + t + " 的原件" });
    expect(hit.version).toBe(ids.get(t));
  }
  const partial = await query(builder, { roomId, query: "a17", substring: true });
  expect(new Set(partial.map((v: { version: string }) => v.version))).toEqual(new Set(ids.values()));
  expect(await send("expanded")).toMatchObject({ state: "held", reason: "permission_changed" });
  expect(rt.bus.unreadDeliveries(reviewer)).toHaveLength(1);
});

it("prefers permitted phrases and fences topic hints by scope, version, paging and revocation", async () => {
  await configure();
  const q = "A17 人民币退款";
  const create = async (topic: string, content: string, actor = builder, global = false) => {
    const v = await propose([await grant(await def(content), actor)], {
      topic, content, ...(global ? { scope: { kind: "workspace" } } : {}),
    });
    await decide(v.id);
    return v;
  };
  const local = await create("A17", "Room terms");
  const global = await create("a17", "General terms", builder, true);
  const hidden = await create("Other contract", q, reviewer);
  await create("Unrelated topic", "See A17 in a note");
  const find = (options: object = {}) => call("memory_search", { query: q, roomId, limit: 1, ...options }, builder);
  for (const query of ["A17 A170", "A17 2027", "A17/B refund", "A-17 中文", "A1 未知", "invoice 17"]) {
    const none = await find({ query });
    expect(none.entries).toEqual([]);
    expect(none.matchedBy).toBeUndefined();
  }
  expect((await find({ version: local.id })).entries).toEqual([]);
  expect((await find({ substring: true })).entries).toEqual([]);
  const first = await find();
  expect(first.nextCursor).toBeTruthy();
  expect(first.matchedBy).toBe("topic_identifier");
  expect(JSON.stringify(first)).not.toContain(hidden.id);
  expect((await overview()).supplies.map((s: any) => s.version)).toEqual([first.entries[0].version]);
  const cursor = first.nextCursor;
  restart();
  await expect(find({ cursor, substring: true })).rejects.toThrow("stale_cursor");
  const next = await find({ cursor });
  expect(next.nextCursor).toBeNull();
  expect(next.matchedBy).toBe("topic_identifier");
  expect(first.entries[0].compareWith).toEqual([next.entries[0].version]);
  expect(new Set([first.entries[0].version, next.entries[0].version])).toEqual(new Set([local.id, global.id]));
  const exact = await create("Finance", "批准 " + q + " 见凭据");
  const current = await find();
  expect(current.entries.map((v: any) => v.version)).toEqual([exact.id]);
  expect(current.nextCursor).toBeNull();
  expect(current.matchedBy).toBeUndefined();
  await expect(find({ cursor })).rejects.toThrow("stale_cursor");
  await call("context_revoke", { grantId: exact.grants[0] });
  await call("context_revoke", { grantId: global.grants[0] });
  const after = await find();
  expect(after.entries.map((v: any) => v.version)).toEqual([local.id]);
  expect(after.entries[0].compareWith).toBeUndefined();
  expect(after.matchedBy).toBe("topic_identifier");
});

it("marks differing same-topic memory across eligible scopes even for an exact lookup or when a counterpart exceeds budget", async () => {
  await configure();
  const base = await propose([await grant(await def("Workspace contract"))], {
    scope: { kind: "workspace" },
    topic: "A17",
    content: "Confirm workspace policy",
  });
  const details = "超".repeat(1380);
  const g = await grant(await def("A17 room terms"));
  const local = await propose([g], { topic: "a17", content: details });
  await decide(base.id);
  await decide(local.id);
  const task = await recallTask("review A17.");
  const current = async () => (await call("work_get", { workId: task.workId }, builder)).steps[0];
  const step = await current();
  expect(step.resources).toHaveLength(1);
  expect(step.resources[0]).toMatchObject({ version: base.id, appliesTo: "workspace", compareWith: [local.id] });
  expect(step.additionalResources.map((x: any) => x.version)).toEqual([local.id]);
  expect(step.resourceNotice).toContain("compareWith");
  expect((await overview()).supplies.map((s: any) => s.version)).toEqual([base.id]);
  expect((await query(builder, { version: base.id }))[0].compareWith).toBeUndefined();
  const fromWork = async (version: string) => (await query(builder, { ...task, version }))[0];
  expect(await fromWork(local.id)).toMatchObject({ version: local.id, appliesTo: "room", compareWith: [base.id] });
  expect((await fromWork(base.id)).compareWith).toEqual([local.id]);
  expect((await get(base.id)).overlaps).toEqual([local.id]);
  restart();
  expect((await current()).resources[0].compareWith).toEqual([local.id]);
  await call("context_revoke", { grantId: g });
  const after = await current();
  expect(after.resources[0].compareWith).toBeUndefined();
  expect(after.resourceNotice).not.toContain("compareWith");
  expect(JSON.stringify(after)).not.toContain(local.id);
  expect((await get(base.id)).overlaps ?? []).toEqual([]);
});

it("does not signal an inaccessible, unadopted or identical same-topic memory", async () => {
  await configure();
  const m = await def("Same rule");
  const global = await propose([await grant(m)], { scope: { kind: "workspace" } });
  const same = await propose([await grant(m)]);
  const other = await propose([await grant(m, reviewer)], { content: "Private version" });
  await decide(global.id);
  await decide(other.id);
  const check = async () => {
    const items = await query();
    expect(items.every((v: any) => !v.compareWith)).toBe(true);
    expect(JSON.stringify(items)).not.toContain(other.id);
  };
  await check();
  await decide(same.id);
  await check();
  expect((await get(global.id)).overlaps ?? []).toEqual([]);
});

it("a verified room lookup defaults to its actual delivery, with no session fallback on stale or foreign turns", async () => {
  await configure();
  const visible = await propose([await grant(await def("A17 room instruction"))], {
    topic: "A17",
    content: "A17 room instruction",
  });
  const privateNote = await propose([await grant(await def("Personal note"))], {
    topic: "A17",
    content: "Do not mix this personal example into the room",
    scope: { kind: "session", id: builder },
  });
  await decide(visible.id);
  await decide(privateNote.id);
  const other = rt.bus.createRoom({ id: "more", title: "Second", createdBy: "user" });
  await rt.bus.joinRoom({ conversationId: other.id, participantId: "p_builder" });
  const { message: msg } = await rt.bus.send({
    senderId: "user",
    conversationId: roomId,
    target: { kind: "participant", id: "p_builder" },
    text: "A17 request",
    idempotencyKey: "room-query",
  });
  const sent = rt.bus.deliveriesForMessage(msg.id).find((d) => d.recipientSessionId === builder)!;
  const origin = { id: sent.submissionId!, messageId: msg.id };
  expect(origin.id).toBeTruthy();
  const ask = async (actor: string, source: { id: string; messageId?: string } | undefined, extra: object = {}) =>
    rt.modules.call(actor, "keelbay_memory_search", { query: "A17", ...extra }, undefined, source) as any;
  expect((await ask(builder, origin)).entries.map((r: any) => r.version)).toEqual([visible.id]);
  expect((await ask(builder, origin, { roomId: other.id })).entries).toEqual([]);
  expect((await ask(builder, origin, { projectId: "unknown" })).entries).toEqual([]);
  await expect(ask(reviewer, origin)).rejects.toThrow("turn_source_unavailable");
  await expect(ask(builder, { id: origin.id })).rejects.toThrow("turn_source_unavailable");
  await expect(ask(builder, { ...origin, id: "stale" })).rejects.toThrow("turn_source_unavailable");
  await expect(ask(builder, undefined, { origin })).rejects.toThrow();
  await rt.bus.leaveRoom({ conversationId: roomId, participantId: "p_builder" });
  await rt.bus.joinRoom({ conversationId: roomId, participantId: "p_builder" });
  await expect(ask(builder, origin)).rejects.toThrow("turn_source_unavailable");
  expect((await ask(builder, undefined)).entries.map((r: any) => r.version)).toEqual([privateNote.id]);
  expect((await overview()).supplies).toHaveLength(2);
});

it("a native assignment cannot drop the consumer set or expose a same-topic peer outside it", async () => {
  await configure();
  const a = await def("A17 workspace retention rule");
  const base = await propose([await grant(a), await grant(a, reviewer)], {
    topic: "A17",
    scope: { kind: "workspace" },
    content: "Use approved receipt",
  });
  const other = await propose([await grant(await def("A17 restricted"))], {
    topic: "A17",
    content: "Private decision A17 人民币退款",
  });
  await decide(base.id);
  await decide(other.id);
  const task = await call("plan_set", {
    roomId,
    objective: "A17",
    autoDispatch: true,
    idempotencyKey: "two-readers",
    steps: [
      { id: "one", title: "draft", assignee: builder, effect: "local", produces: ["evidence"] },
      {
        id: "two",
        title: "check",
        assignee: reviewer,
        effect: "local",
        inputs: [{ stepId: "one", item: "evidence" }],
        produces: ["proof"],
      },
    ],
  });
  const workId = task.workId;
  const attemptId = (await call("work_get", { workId })).steps[0].current;
  const allocation = rt.bus.messages.find((m) => m.dispatch?.ref === attemptId)!;
  const delivery = rt.bus.deliveriesForMessage(allocation.id).find((d) => d.recipientSessionId === builder)!;
  const origin = { id: delivery.submissionId!, messageId: allocation.id, assignment: attemptId };
  const lookup = async (input: object) =>
    rt.modules.call(builder, "keelbay_memory_search", { query: "", ...input }, undefined, origin) as any;
  await expect(lookup({})).rejects.toThrow("turn_assignment_required");
  await expect(lookup({ roomId })).rejects.toThrow("turn_assignment_required");
  await expect(lookup({ workId, attemptId: "elsewhere" })).rejects.toThrow("turn_assignment_required");
  const result = await lookup({ workId, attemptId });
  expect(result.entries.map((v: any) => v.version)).toEqual([base.id]);
  expect(result.entries[0].compareWith).toBeUndefined();
  expect(JSON.stringify(result)).not.toContain(other.id);
  const hinted = await lookup({ workId, attemptId, query: "A17 人民币退款" });
  expect(hinted.matchedBy).toBe("topic_identifier");
  expect(hinted.entries.map((v: any) => v.version)).toEqual([base.id]);
  expect(JSON.stringify(hinted)).not.toContain(other.id);
  expect((await lookup({ workId, attemptId, query: "A17 人民币退款", substring: true })).entries).toEqual([]);
  const step = (await call("work_get", { workId }, builder)).steps[0];
  expect(step.resources[0].compareWith).toBeUndefined();
  expect(step.resourceNotice).not.toContain("compareWith");
  expect((await overview()).supplies.every((r: any) => r.version === base.id)).toBe(true);
});

it("preview and local export never replace one half of a UTF-16 pair", async () => {
  const text = "x".repeat(499) + "🌳tail";
  const msg = await def(text);
  const row = (await call("search", { query: "tail", roomId })).matches.find((v: any) => v.messageId === msg.id);
  const selection = { recipient: builder, refs: [row.ref], objective: "Limit" };
  const { preview, sample } = await call("context_preview", selection);
  expect(sample[0].text).toEqual(text.slice(0, 499));
  expect(sample[0].truncated).toBe(true);
  const exported = await call("context_export", { selection, preview });
  expect(exported.excerpts[0].text).toEqual(sample[0].text);
});
