import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Context } from "./modules/context.js";
import { ownerKeyPath } from "./identity.js";
import { startServer } from "./server.js";

let home: string, service: Awaited<ReturnType<typeof startServer>>;
beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), "keelbay-audience-"));
  vi.stubEnv("KEELBAY_HOME", home);
  service = await startServer(0, { seedDemo: true, native: () => [] });
});
afterEach(async () => {
  await new Promise<void>(resolve => service.server.close(() => resolve()));
  rmSync(home, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

async function http(path: string, body?: object) {
  const token = readFileSync(ownerKeyPath(home), "utf8").trim();
  const result = await fetch("http://127.0.0.1:" + service.port + "/api/" + path, {
    method: body ? "POST" : "GET",
    headers: { authorization: "Bearer " + token, "content-type": "application/json" },
    body: body && JSON.stringify(body),
  });
  return { code: result.status, data: await result.json() as any };
}
async function setup() {
  const roomId = (await http("rooms", { title: "Accounts" })).data.id;
  const join = (id: string, historyScope = "since_join") =>
    http("rooms/" + roomId + "/members", { participantId: id, historyScope });
  const leave = (id: string) => http("rooms/" + roomId + "/members/" + id + "/leave", {});
  const send = (args: object) => http("conversations/" + roomId + "/send", { text: "confidential", ...args });
  const audience = async () => (await http("rooms/" + roomId + "/audience")).data;
  await join("p_builder");
  return { roomId, join, leave, send, audience };
}

it("rejects old clients before writing a new room post", async () => {
  const { send } = await setup();
  const before = service.runtime.bus.messageCount;
  expect((await send({ expectedRecipients: [] })).code).toBe(409);
  expect(service.runtime.bus.messageCount).toBe(before);
});

it.each([false,true])("checks readers even if the wake target did not change (targeted %s)", async targeted => {
  const { roomId, join, send, audience } = await setup();
  const view = await audience();
  const input = {
    expectedAudience: view.revision, idempotencyKey: "review",
    ...(targeted ? { target: { kind:"participant", id:"p_builder" } } : {}),
    expectedRecipients: targeted ? [{recipientSessionId:"s_builder", bindingEpoch:1, membershipEpoch:1}] : [],
  };
  const bus = service.runtime.bus;
  await join("p_reviewer");
  const before = [bus.messageCount, bus.deliveries.length];
  const res = await send(input);
  expect(res.code).toBe(409);
  expect(res.data.error).toBe("room_audience_changed");
  expect([bus.messageCount, bus.deliveries.length]).toEqual(before);
  const current = await audience();
  expect(current.readers.map((r: {id:string}) => r.id)).toEqual(["s_builder","s_reviewer"]);
  expect((await http("snapshot")).data.roomAudiences[roomId]).toEqual(current);
  const ok = await send({ ...input, expectedAudience: current.revision });
  expect(ok.code).toBe(200);
  expect(ok.data.deliveries).toHaveLength(Number(targeted));
  await join("p_lead");
  const same = await send(input);
  expect(same.code).toBe(200);
  expect(same.data.message.id).toBe(ok.data.message.id);
  expect(bus.messageCount).toBe(before[0]!+1);
});

it("pins identity, not the count, and excludes members without room history", async () => {
  const { join, leave, send, audience } = await setup();
  const first = await audience();
  await join("p_reviewer", "none");
  expect(await audience()).toEqual(first);
  await leave("p_builder");
  await join("p_builder");
  expect((await send({expectedAudience:first.revision})).code).toBe(409);
  const next = await audience();
  expect(next.revision).not.toBe(first.revision);
  const other = await setup();
  expect((await send({expectedAudience:(await other.audience()).revision})).code).toBe(409);
  expect((await send({expectedAudience:next.revision})).code).toBe(200);
});

it("counts independent grants over future messages and drops revoked grants", async () => {
  const { roomId, send, audience } = await setup();
  const original = await audience();
  expect((await send({expectedAudience: original.revision})).code).toBe(200);
  const selection = {
    source: roomId, recipient: "s_reviewer", all: true, includeFuture: true, objective: "Review invoices",
  };
  const preview = await http("tools/keelbay_context_preview", selection);
  expect(preview.data.error).toBeUndefined();
  const grant = await http("tools/keelbay_context_grant", {
    selection, preview: preview.data.preview, idempotencyKey: "open-review",
  });
  expect(grant.data.error).toBeUndefined();
  expect(grant.data.automatic).toBe(false);
  const overview = await http("tools/keelbay_context_overview", {});
  expect(overview.data.grants).toContainEqual(expect.objectContaining({ id: grant.data.id, automatic: false }));
  expect((await audience()).readers.map((r: {id:string}) => r.id)).toContain("s_reviewer");
  expect((await send({expectedAudience: original.revision})).code).toBe(409);
  expect((await http("tools/keelbay_context_revoke", { grantId: grant.data.id })).code).toBe(200);
  expect(await audience()).toEqual(original);
});

it("separates automatic learning access from handoffs without granting future history", async () => {
  const { roomId, send, audience } = await setup();
  const view = await audience();
  const receipt = await send({ expectedAudience: view.revision });
  const { modules, store } = service.runtime;
  const context = modules.service<Context>("context")!;
  const id = store.tx.run(tx => context.issueAutoLearningGrant(tx, {
    source: roomId, recipient: "s_builder", key: receipt.data.message.id,
  }));
  expect(id).toBeTruthy();
  const overview = await http("tools/keelbay_context_overview", {});
  expect(overview.data.grants).toContainEqual(expect.objectContaining({ id, automatic: true, includeFuture: false }));
  const entry = context.handoffs("s_builder").find(g => g.id === id);
  expect(entry).toBeDefined();
  expect(entry).not.toHaveProperty("automatic");
  expect([...context.futureReaders()]).toEqual([]);
  expect(await audience()).toEqual(view);
});
