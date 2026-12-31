import { it, expect } from "vitest";
import { DatabaseSync } from "node:sqlite";
import {
  roomId, builder, reviewer, lead, rt, call, overview, configure, get, def, grant, propose, decide,
  query, restart, adoptTeam, launch, target, applyAgent, edition, createAgent,
  follow, assignedWork, readStep, asIds, approvedVersion,
} from "../../__tests__/fixtures/learning.js";

it("Access history: separate handoff search from original reads, pin the grant, keep the earlier binding and ignore owner previews", async () => {
  const before = await def("Archived handoff detail");
  const id = await grant(before, builder, false);
  const alternate = await grant(before, builder, false);
  const input = { type: "grant", id };
  const inspect = () => call("access_history", input);
  expect((await inspect()).recipients).toEqual([]);
  await expect(call("access_history", input, builder)).rejects.toThrow("purpose_denied");
  const queryGrant = (query: string) => call("search", { query, handoffId: id }, builder);
  await queryGrant("no matching rows");
  expect((await inspect()).total).toBe(0);
  const [first] = (await queryGrant("Archived")).matches;
  const summary = await inspect();
  expect(summary).toMatchObject({
    total: 1,
    recipients: [{ actor: builder, epoch: 1, excerpts: 1, reads: 0, supplies: 0 }],
  });
  expect(summary.recipients[0].lastExcerptAt).toBeTruthy();
  expect(rt.store.provenance.prior(builder, 1)).toEqual([]);
  expect((await call("access_history", { type: "grant", id: alternate })).total).toBe(0);
  await call("read", { ref: first.ref }, builder);
  await call("context_revoke", { grantId: id });
  rt.bus.rebindSession({ sessionId: builder, nativeIdentity: "replacement" });
  restart(["context"]);
  const after = await inspect();
  expect(after.recipients[0]).toMatchObject({ epoch: 1, reads: 1, excerpts: 1, current: false });
  expect(after.recipients[0].lastReadAt).toBeTruthy();
  expect(JSON.stringify(after)).not.toContain("Archived handoff detail");
  expect(await inspect()).toEqual(after);
});
it("Access history: exact enrollment, contact, downstream work and unrelated grants stay distinct past the recent window", async () => {
  await configure();
  const { v, original, from } = await approvedVersion(),
    a = await createAgent(v.id);
  const grantId = await grant(original, reviewer);
  await applyAgent(follow(a));
  const inspect = (type: string, id: string, extra: object = {}) => call("access_history", { type, id, ...extra });
  expect(await inspect("version", v.id)).toMatchObject({ total: 0, dependentVersions: 0, workCount: 0 });
  const w = await assignedWork("refund approval");
  const step = await readStep(w);
  expect(step.resources[0].version).toBe(v.id);
  await call(
    "work_submit",
    { ...step.submission.arguments, items: [{ name: "check", text: "receipt for ABC" }], usedResources: [v.id] },
    reviewer,
  );
  for (let n = 0; n < 105; n++) await query(builder);
  expect((await overview()).supplies.every((s: any) => s.actor === builder)).toBe(true);
  const inherited = await inspect("grant", grantId);
  expect(inherited).toMatchObject({
    total: 1,
    workCount: 1,
    dependentVersions: 0,
    recipients: [{ actor: reviewer, supplies: 1, reads: 0 }],
  });
  expect(inherited.recipients[0].lastSuppliedAt).toBeTruthy();
  const all = await inspect("grant", from);
  expect(all).toMatchObject({ total: 2, workCount: 1, dependentVersions: 1 });
  expect((await inspect("version", v.id)).recipients).toEqual(all.recipients);
  expect(JSON.stringify(all)).not.toContain(v.content);
  const first = await inspect("grant", from, { limit: 1 });
  const second = await inspect("grant", from, { limit: 1, cursor: first.nextCursor });
  expect([...first.recipients, ...second.recipients]).toEqual(all.recipients);
  await query(builder);
  await expect(inspect("grant", from, { cursor: first.nextCursor })).rejects.toThrow("stale_cursor");
  await call("context_revoke", { grantId });
  restart();
  expect((await inspect("grant", grantId)).recipients).toEqual(inherited.recipients);
});
it("Access history: losing an identity must not replace a pinned in-flight method with a newer local method", async () => {
  await configure();
  const one = await approvedVersion(),
    a = await createAgent(one.v.id);
  const w = await assignedWork("refund at original author", builder);
  const two = await approvedVersion(one.v, "Updated terms for new work only");
  expect(asIds((await readStep(w, builder)).resources)).toEqual([one.v.id]);
  await applyAgent({ action: "detach", ...target(builder), ...edition(a) });
  expect(asIds((await readStep(w, builder)).resources)).toEqual([]);
  expect(asIds(await query(builder))).toEqual([two.v.id]);
  restart(["context", "communication", "work", "learning", "memory"]);
  expect((await call("work_evidence", { workId: w.workId })).attempts[0].agent).toMatchObject({
    name: "Finance",
    revision: 1,
  });
  expect(asIds((await readStep(w, builder)).resources)).toEqual([]);
  expect(asIds(await query(builder))).toEqual([two.v.id]);
});

it("Access history: an active team is linked before a review but its workers are not counted as recipients", async () => {
  const { v } = await adoptTeam();
  const workId = await launch(v);
  const report = await call("access_history", { type: "version", id: v.id });
  expect(report).toMatchObject({
    total: 0,
    workCount: 1,
    recipients: [],
    works: [{ roomId, workId, state: "working" }],
  });
  expect(JSON.stringify(report)).not.toContain("legacy");
  expect(rt.store.reads.forWork(workId)).toHaveLength(0);
});
it("Access history: failed excerpt accounting cannot return a preview or persist a partial prior", async () => {
  await configure();
  const original = await def("Policy for orders");
  const v = await propose([await grant(original), await grant(original, lead)]);
  await decide(v.id);
  await query(builder);
  const message = await def("Do not share this summary", "p_builder");
  const handoffId = await grant(message, lead, false);
  const search = () => call("search", { query: "summary", handoffId }, lead);
  const inspect = () => call("access_history", { type: "grant", id: handoffId });
  const db = new DatabaseSync(rt.paths.db);
  try {
    db.exec("CREATE TRIGGER fail_search BEFORE INSERT ON search_excerpts BEGIN SELECT RAISE(ABORT,'no_excerpt'); END");
    const before = rt.store.provenance.indirect();
    await expect(search()).rejects.toThrow("no_excerpt");
    expect(rt.store.provenance.indirect()).toEqual(before);
    expect((await inspect()).total).toBe(0);
    db.exec("DROP TRIGGER fail_search");
  } finally {
    db.close();
  }
  expect((await search()).matches).toHaveLength(1);
  expect((await inspect()).recipients).toMatchObject([{ actor: lead, excerpts: 1, reads: 0 }]);
  expect(rt.store.provenance.prior(lead, 1)).toContain(v.id);
});

it("Access history: the original reader can keep working with its explicitly pinned version after a catalog update", async () => {
  await configure();
  const one = await approvedVersion();
  expect(asIds(await query(builder))).toEqual([one.v.id]);
  await createAgent(one.v.id);
  const w = await assignedWork("refund chosen by the original reader", builder);
  const two = await approvedVersion(one.v, "Updated draft after the original reader started");
  expect((await get(two.v.id)).active).toBe(true);
  const current = await readStep(w, builder);
  expect(asIds(current.resources)).toEqual([one.v.id]);
  await call(
    "work_submit",
    {
      ...current.submission.arguments,
      items: [{ name: "check", text: "Old approved terms" }],
      usedResources: [one.v.id],
    },
    builder,
  );
  expect((await call("work_get", { workId: w.workId })).state).toBe("awaiting_acceptance");
  await call("context_revoke", { grantId: one.from });
  expect((await call("work_get", { workId: w.workId })).state).toBe("blocked");
});

it("Access history: advancing the identity keeps the exact in-flight authority through restart, not blanket rights to retired versions", async () => {
  await configure();
  const one = await approvedVersion();
  await query(builder);
  const a = await createAgent(one.v.id);
  const w = await assignedWork("refund before advancing the identity", builder);
  const two = await approvedVersion(one.v, "New calculation for future work");
  const check = (actor = builder, refs = [one.v.id], room = roomId) => rt.modules.allowedParents(actor, refs, room);
  expect(check()).toBe(true);
  expect(check(reviewer)).toBe(false);
  expect(check(builder, [one.v.id], "unrelated")).toBe(false);
  const next = await applyAgent({ action: "adopt", ...target(builder), ...edition(a), versions: [two.v.id] });
  restart();
  expect(check()).toBe(false);
  const current = await readStep(w, builder);
  expect(asIds(current.resources)).toEqual([one.v.id]);
  const recorded = rt.modules.prior(builder);
  expect(recorded).toContain(one.v.id);
  expect(recorded).toHaveLength(2);
  expect(check(builder, recorded)).toBe(true);
  expect(check(reviewer, recorded)).toBe(false);
  expect(check(builder, recorded, "unrelated")).toBe(false);
  expect(asIds(await query(builder))).toEqual([two.v.id]);
  const result = { ...current.submission.arguments, items: [{ name: "check", text: "Keep two decimals" }] };
  await expect(call("work_submit", { ...result, usedResources: [two.v.id] }, builder)).rejects.toThrow(
    "resource_not_supplied",
  );
  await call("work_submit", { ...result, usedResources: [one.v.id] }, builder);
  const state = async () => (await call("work_get", { workId: w.workId })).state;
  expect(await state()).toBe("awaiting_acceptance");
  expect(asIds((await readStep(await assignedWork("refund next week", builder), builder)).resources)).toEqual([
    two.v.id,
  ]);
  restart();
  expect(await state()).toBe("awaiting_acceptance");
  await applyAgent({ action: "detach", ...edition(next), ...target(builder) });
  expect(check(builder, recorded)).toBe(false);
  expect(await state()).toBe("blocked");
  await applyAgent(follow(next, builder));
  expect(check(builder, recorded)).toBe(false);
  expect(await state()).toBe("blocked");
});
it.each(["withdraw", "dispute"])(
  "Access history: %s ends both direct and pinned access without erasing the original receipt",
  async (action) => {
    await configure();
    const one = await approvedVersion();
    await query(builder);
    await createAgent(one.v.id);
    await approvedVersion(one.v, "New refund rules");
    expect(asIds(await query(builder))).toEqual([one.v.id]);
    const prior = rt.modules.prior(builder);
    expect(rt.modules.allowedParents(builder, prior, roomId)).toBe(true);
    await decide(one.v.id, action);
    restart();
    expect(rt.modules.allowedParents(builder, prior, roomId)).toBe(false);
    expect(rt.modules.allowedParents(builder, [one.v.id], roomId)).toBe(false);
    expect(await query(builder)).toEqual([]);
    expect((await call("access_history", { type: "version", id: one.v.id })).recipients).toMatchObject([
      { actor: builder, supplies: 2 },
    ]);
  },
);
