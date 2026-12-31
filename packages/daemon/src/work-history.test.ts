import { it, expect, vi } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { useHistoryFixture, rt, source, recipient, open, close, tool, search, publish } from "../__tests__/fixtures/history-fixture.js";

useHistoryFixture();
const roomId = "audit";
async function setup() {
  rt.bus.createRoom({ id: roomId, title: "Audit", createdBy: "user" });
  for (const actor of [recipient, "other"])
    await rt.bus.joinRoom({ conversationId: roomId, participantId: "p_" + actor });
  const ref = (await search("decision 59", { source }, "user")).matches[0].ref;
  const grant = await publish({ refs: [ref] });
  const other = await publish({ refs: [ref] }, "alternate");
  return { grant, other, ref };
}
const start = (key: string) => tool("work_start", {
  roomId, assignee: recipient, objective: key, effect: "local", requiredItems: ["result"], idempotencyKey: key,
});
type Job = { workId: string; attemptId: string };
const submit = (job: Job) => tool("work_submit", {
  workId: job.workId, attemptId: job.attemptId, items: [{ name: "result", text: "59" }], idempotencyKey: job.attemptId,
}, recipient);
const get = (job: Job) => tool("work_get", { workId: job.workId });
const accept = (job: Job) => tool("work_accept", {
  workId: job.workId, expectedRevision: 1, attemptIds: [job.attemptId], note: "Checked", idempotencyKey: job.workId,
});
const inspect = (id: string) => tool("access_history", { type: "grant", id });
const revoke = (id: string) => tool("context_revoke", { grantId: id });
const restart = () => { rt.persist(); close(); open(); };

it.each([false, true])("binds delivered history to its actual grant through restart (original %s)", async read => {
  const { grant, other } = await setup();
  const clean = await start("Independent");
  await submit(clean);
  await get(clean);
  await accept(clean);
  const job = await start("Reconcile");
  const [row] = (await search("", { handoffId: grant.id })).matches;
  if (read) expect((await tool("read", { ref: row.ref }, recipient)).text).toBe("decision 59");
  restart();
  await submit(job);
  await get(job);
  await accept(job);
  const evidence = await tool("work_evidence", { workId: job.workId });
  expect(evidence.attempts[0].supplied).toEqual([]);
  expect(JSON.stringify(evidence)).not.toContain(grant.id);
  expect((await inspect(other.id)).workCount).toBe(0);
  await revoke(other.id);
  expect((await get(job)).state).toBe("completed");
  await revoke(grant.id);
  restart();
  expect((await inspect(grant.id))).toMatchObject({
    workCount: 1, works: [{ workId: job.workId, state: "blocked" }],
    recipients: [{ actor: recipient, excerpts: 1, reads: Number(read) }],
  });
  expect((await get(job)).acceptances[0].status).toBe("suspended");
  expect((await get(clean)).state).toBe("completed");
  expect(rt.bus.deliveries).toHaveLength(2);
});

it("blocks acceptance after a worker loses its signed original", async () => {
  const { grant } = await setup();
  const job = await start("Check");
  const [row] = (await search("", { handoffId: grant.id })).matches;
  await tool("read", { ref: row.ref }, recipient);
  await submit(job);
  await get(job);
  await revoke(grant.id);
  await expect(accept(job)).rejects.toThrow("insufficient_evidence");
  expect((await get(job)).state).toBe("blocked");
});

it("withdrawal between search and submission refuses a draft without stranding a clean later job", async () => {
  const { grant } = await setup();
  const job = await start("Receipt");
  await search("", { handoffId: grant.id });
  await revoke(grant.id);
  await expect(submit(job)).rejects.toThrow("resource_withdrawn");
  const clean = await start("New");
  await submit(clean);
  expect((await get(clean)).state).toBe("awaiting_acceptance");
});

it("a turn binds only its own assignment, even when the same worker has another open step", async () => {
  const { grant } = await setup();
  const one = await start("One"), two = await start("Two");
  await rt.modules.call(recipient, "keelbay_search", { query: "", handoffId: grant.id }, undefined,
    { id: "native", assignment: two.attemptId });
  await submit(one);
  await submit(two);
  await revoke(grant.id);
  expect((await get(one)).state).toBe("awaiting_acceptance");
  expect((await get(two)).state).toBe("blocked");
});

it("does not bind an empty page, a failed receipt transaction or later browsing after submission", async () => {
  const { grant } = await setup();
  const job = await start("Control");
  await search("absent", { handoffId: grant.id });
  const db = new DatabaseSync(rt.paths.db);
  try {
    db.exec("CREATE TRIGGER deny_search BEFORE INSERT ON search_excerpts BEGIN SELECT RAISE(ABORT,'deny'); END");
    await expect(search("", { handoffId: grant.id })).rejects.toThrow("deny");
    db.exec("DROP TRIGGER deny_search");
  } finally { db.close(); }
  await submit(job);
  await search("", { handoffId: grant.id });
  await revoke(grant.id);
  expect((await inspect(grant.id)).workCount).toBe(0);
  expect((await get(job)).state).toBe("awaiting_acceptance");
});

it("uses the grant hidden in a direct read even with no search in this attempt", async () => {
  const { grant } = await setup();
  const [record] = (await search("", { handoffId: grant.id })).matches;
  const job = await start("Original alone");
  await tool("read", { ref: record.ref }, recipient);
  expect((await inspect(grant.id)).workCount).toBe(1);
  await submit(job);
  await revoke(grant.id);
  expect((await get(job)).state).toBe("blocked");
});

it("preserves both audience checks through a release and the original worker's revocation", async () => {
  const { grant, ref } = await setup();
  const job = await start("Publication");
  await search("59", { handoffId: grant.id });
  await submit(job);
  const result = (await get(job)).steps[0].attempt.items[0];
  await accept(job);
  const selection = { roomId, workId: job.workId, acceptanceId: (await get(job)).accepted.id,
    ref: result.ref, readers: ["other"] };
  const preview = () => tool("work_publish_preview", selection);
  await expect(preview()).rejects.toThrow("release_audience_denied");
  const second = await publish({ recipient: "other", refs: [ref] }, "independent");
  const { releaseId } = await tool("work_publish", {
    ...selection, preview: (await preview()).preview, idempotencyKey: "release",
  });
  rt.modules.authorize({ expectedRevision: rt.modules.roomRevision(roomId), roomId, sessionId: "other", delegate: true, auto: false, accept: false });
  const available = () => tool("work_releases", { roomId }, "other");
  expect(JSON.stringify(await available())).toContain(releaseId);
  await revoke(second.id);
  expect(await available()).toEqual([]);
  expect((await get(job)).state).toBe("completed");
  await expect(preview()).rejects.toThrow("release_audience_denied");
  await revoke(grant.id);
  await expect(preview()).rejects.toThrow("accepted_output_unavailable");
});

it("keeps the two unscoped in-flight reads conservative, and never reopens a closed assignment", async () => {
  const { grant } = await setup();
  const first = await start("first"), second = await start("second");
  await search("", { handoffId: grant.id });
  expect((await inspect(grant.id)).workCount).toBe(2);
  await submit(first);
  await submit(second);
  const closed = await start("after the search");
  await submit(closed);
  await revoke(grant.id);
  for (const w of [first, second]) expect((await get(w)).state).toBe("blocked");
  expect((await get(closed)).state).toBe("awaiting_acceptance");
});

it("a grant read cannot commit a receipt without the work dependency", async () => {
  const { grant } = await setup();
  const [record] = (await search("", { handoffId: grant.id })).matches;
  const job = await start("atomic");
  const db = new DatabaseSync(rt.paths.db);
  try {
    db.exec("CREATE TRIGGER deny_edge BEFORE INSERT ON derivations BEGIN SELECT RAISE(ABORT,'no_link'); END");
    await expect(tool("read", { ref: record.ref }, recipient)).rejects.toThrow("no_link");
    expect((await inspect(grant.id)).recipients[0].reads).toBe(0);
    expect((await inspect(grant.id)).workCount).toBe(0);
    db.exec("DROP TRIGGER deny_edge");
  } finally { db.close(); }
  await tool("read", { ref: record.ref }, recipient);
  expect((await inspect(grant.id)).recipients[0].reads).toBe(1);
  expect((await inspect(grant.id)).works[0].workId).toBe(job.workId);
});

it("a scoped turn unrelated to Work, and old-grant lookups with no matching rows, cannot bind a step", async () => {
  const { grant } = await setup();
  const job = await start("Unrelated");
  await rt.modules.call(recipient, "keelbay_search", { query: "", handoffId: grant.id }, undefined, { id: "chat" });
  await submit(job);
  await revoke(grant.id);
  expect((await get(job)).state).toBe("awaiting_acceptance");
  expect((await inspect(grant.id)).workCount).toBe(0);
});

it("withdraws a completed decision on expiry without any write or new grant substitution", async () => {
  const { ref } = await setup();
  const deadline = Date.now() + 60_000;
  const grant = await publish({ refs: [ref], expiresAt: new Date(deadline).toISOString() }, "timed");
  const job = await start("Limited");
  await search("", { handoffId: grant.id });
  await submit(job);
  await get(job);
  await accept(job);
  expect((await get(job)).state).toBe("completed");
  const clock = vi.spyOn(Date, "now").mockReturnValue(deadline);
  try {
    expect((await get(job)).acceptances[0].status).toBe("suspended");
  } finally { clock.mockRestore(); }
});
