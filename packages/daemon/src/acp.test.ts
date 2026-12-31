import { beforeEach, afterEach, it, expect, vi } from "vitest";
import { once } from "node:events";
import { mkdtempSync, realpathSync, mkdirSync, rmSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { credentialPath } from "@keelbay/mcp/local";
import { NativeTurnAdapter, antigravityCli, antigravityDialect } from "@keelbay/adapters";
import { seedHome } from "../../adapters/src/native/fixtures/antigravity-session.js";
import { fixtureRequest } from "../../../scripts/fixture-http.js";
import { startServer } from "./server.js";

const fake = fileURLToPath(new URL("../../adapters/src/native/fixtures/fake-agy.mjs", import.meta.url));
let root: string, home: string, project: string, base: string, actor: string, roomId: string;
let service: Awaited<ReturnType<typeof startServer>>;
const request = (p: string, b?: object) =>
  fixtureRequest(base + "/api/" + p, b ? { method: "POST", body: JSON.stringify(b) } : {}, root);
const owner = async (path: string, data?: object) => {
  const resp = await request(path, data);
  const result = (await resp.json()) as any;
  expect(resp.status, result.error).toBe(200);
  return result;
};
const events = () =>
  readFileSync(join(home, "events"), "utf8")
    .trim()
    .split("\n")
    .map((v) => JSON.parse(v));
const access = (revision: number, enabled: boolean) =>
  owner("sessions/" + actor + "/native-access", { epoch: 1, revision, enabled });
const start = () =>
  owner("tools/keelbay_work_start", {
    roomId,
    objective: "Check 257 cents",
    assignee: actor,
    effect: "local",
    requiredItems: ["result"],
    idempotencyKey: "one",
  });
async function launch() {
  service = await startServer(0, {
    native: (onTurnEnd, mcp) => [
      new NativeTurnAdapter({
        id: "antigravity-native",
        cli: { ...antigravityCli, binary: async () => fake },
        mcp,
        onTurnEnd,
        dialect: antigravityDialect(home),
        recentWriteMs: 0,
      }),
    ],
  });
  base = "http://127.0.0.1:" + service.port;
}
async function stop() {
  const { server, runtime: r } = service;
  if (actor && r.native[0]?.isRunning(actor)) {
    r.interrupt(actor);
    await vi.waitFor(() => expect(r.native[0].isRunning(actor)).toBe(false), { timeout: 4500 });
  }
  server.closeAllConnections();
  server.close();
  await once(server, "close");
}
beforeEach(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "keelbay-turn-")));
  home = join(root, "antigravity-cli");
  project = join(root, "work");
  mkdirSync(project);
  seedHome(home, "check", { workdir: project });
  vi.stubEnv("FAKE_AGY_HOME", home);
  vi.stubEnv("FAKE_AGY_MODE", "wait");
  vi.stubEnv("FAKE_AGY_ATTACH", "1");
  vi.stubEnv("KEELBAY_HOME", root);
  await launch();
  actor = (
    await owner("sessions", {
      provider: "antigravity",
      host: "terminal",
      adapterId: "antigravity-native",
      nativeIdentity: "check",
      workdir: project,
    })
  ).id;
  roomId = (await owner("rooms", { title: "Accounts" })).id;
  await owner("rooms/" + roomId + "/members", { participantId: "p_" + actor.slice(2) });
});
afterEach(async () => {
  try {
    await stop();
  } finally {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  }
});

it("requires owner consent on the current binding, persists it once and never migrates it to a new destination", async () => {
  const current = async () => (await owner("snapshot")).runtimes[actor].writable;
  expect(await current()).toBe(false);
  expect((await owner("snapshot")).resumeOptions).toContain(actor);
  await access(0, true);
  expect(
    (await request("sessions/" + actor + "/native-access", { enabled: false, revision: 0, epoch: 1 })).status,
  ).toBe(409);
  expect(await current()).toBe(true);
  await stop();
  await launch();
  expect(await current()).toBe(true);
  expect(service.runtime.bus.deliveries).toHaveLength(0);
  await owner("sessions/" + actor + "/rebind", { nativeIdentity: "gone" });
  expect(await current()).toBe(false);
  expect((await request("sessions/" + actor + "/native-access", { enabled: true, revision: 0, epoch: 2 })).status).toBe(
    409,
  );
  expect(existsSync(join(home, "events"))).toBe(false);
});

it("rebuilds channel availability after an intervening start without the adapter, without granting access", async () => {
  const cycle = async () => {
    await stop();
    service = await startServer(0, { native: () => [] });
    base = "http://127.0.0.1:" + service.port;
    expect((await owner("snapshot")).runtimes[actor].writable).toBe(false);
    await stop();
    await launch();
  };
  await access(0, true);
  service.runtime.bus.setSessionExecution(actor, "running");
  await cycle();
  expect((await owner("snapshot")).runtimes[actor]).toMatchObject({ writable: true, execution: "idle" });
  expect(service.runtime.bus.sessions.get(actor)?.nativeResume).toEqual({ enabled: true, revision: 1 });
  expect(service.runtime.bus.deliveries).toHaveLength(0);
  expect(existsSync(join(home, "events"))).toBe(false);

  await access(1, false);
  await cycle();
  expect((await owner("snapshot")).runtimes[actor].writable).toBe(false);
  expect(service.runtime.bus.sessions.get(actor)?.nativeResume).toEqual({ enabled: false, revision: 2 });
  expect(existsSync(join(home, "events"))).toBe(false);
});

function turnClient() {
  const entry = service.runtime.bus.deliveries.find((d) => d.recipientSessionId === actor)!;
  const turn = entry.submissionId!;
  const path = credentialPath(root, base, actor, turn)!;
  const headers = { Authorization: "Bearer " + readFileSync(path, "utf8").trim(), "x-keelbay-turn": turn };
  const client = (p: string, body?: object) =>
    fetch(base + "/api/agent/" + actor + "/" + p, {
      headers,
      ...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
    });
  return { client, path };
}

it("leaving and rejoining a room cannot revive an earlier ACP turn or its tool catalog", async () => {
  await access(0, true);
  await start();
  const { client } = turnClient();
  expect((await client("tools")).status).toBe(200);
  const participantId = "p_" + actor.slice(2);
  await owner("rooms/" + roomId + "/members/" + participantId + "/leave", {});
  expect((await client("tools")).status).toBe(401);
  await owner("rooms/" + roomId + "/members", { participantId });
  expect((await client("room")).status).toBe(401);
  expect((await client("tools")).status).toBe(401);
  expect(events().filter((e) => e.event === "prompt")).toHaveLength(1);
}, 12000);

it("describes the bound work reader separately from local files and uploads in a restricted native turn", async () => {
  await access(0, true);
  const { workId } = await start();
  const { client } = turnClient();
  const list = events().find(v => v.event === "catalog");
  expect(list.names).toContain("keelbay_work_open");
  expect(list.names).not.toContain("keelbay_artifact_put");
  expect(list.names).not.toContain("keelbay_send");
  expect(list.instructions).not.toContain("keelbay_send");
  expect(list.instructions).toContain("keelbay_work_submit");
  for (const notify of [true, false]) {
    expect((await client("send", { roomId, text: "private return", notify })).status).toBe(403);
  }
  expect(service.runtime.bus.messages.filter(m => m.source === "agent")).toHaveLength(0);
  expect(list.submitDescription).not.toContain("keelbay_artifact_put");
  expect(list.submitDescription).toContain("name=text");
  expect(list.submitDescription).not.toContain("ref=reason");
  const directory = await (await client("tools")).json();
  expect(directory).toMatchObject({ tools: expect.arrayContaining([expect.objectContaining({
    name: "keelbay_search",
    inputSchema: expect.objectContaining({ properties: expect.objectContaining({
      field: expect.objectContaining({ enum: ["text", "attachmentName"] }),
    }) }),
  })]) });
  expect((await client("tools/keelbay_search", { field: "attachmentText", query: "A17" })).status).toBe(403);
  const roster = await (await client("room")).json();
  expect(roster).toMatchObject({ rooms: [{ members: [{ isYou: true, nativeInlineOnly: true }] }] });
  expect(directory).toMatchObject({ tools: expect.arrayContaining([expect.objectContaining({
    name: "keelbay_work_get", inputSchema: expect.not.objectContaining({ required: ["workId"] }),
  })]) });
  const brief = await (await client("tools/keelbay_work_get", {})).json();
  expect(brief).toMatchObject({ workId, steps: [{ submission: { arguments: { workId } } }] });
  expect((await client("tools/keelbay_work_get", { work_id: workId })).status).toBe(422);
  const view = await (await client("tools/keelbay_work_get", { workId })).json();
  expect(brief).toMatchObject({ steps: [{ submission: { instruction: expect.stringContaining("No file uploads") } }] });
  expect(view).toMatchObject({
    steps: [{ submission: { instruction: expect.stringContaining("No file uploads in this turn") } }],
  });
  expect(JSON.stringify(view)).not.toContain("keelbay_artifact_put");
  expect((await client("artifacts/put", { name: "check.txt", contentBase64: "YQ==" })).status).toBe(403);
  expect((await client("send", { roomId, text: "check", artifactIds: ["a"], notify: false })).status).toBe(403);
  expect(service.runtime.bus.artifacts.size).toBe(0);
}, 12000);

it("keeps ordinary room replies available outside an assignment", async () => {
  await access(0, true);
  await owner("conversations/" + roomId + "/send", {
    text: "Please confirm", target: { kind: "participant", id: "p_" + actor.slice(2) },
  });
  const { client } = turnClient();
  const list = events().find(v => v.event === "catalog");
  expect(list.instructions).toContain("keelbay_send");
  expect(list.sendFields).toContain("text");
  const directory = await (await client("tools")).json();
  expect(directory).toMatchObject({ tools: expect.arrayContaining([expect.objectContaining({
    name: "keelbay_work_get", inputSchema: expect.objectContaining({ required: ["workId"] }),
  })]) });
  expect((await client("tools/keelbay_work_get", {})).status).toBe(422);
  expect(list.sendFields).not.toContain("artifactIds");
  expect((await client("send", { roomId, text: "Confirmed", notify: false })).status).toBe(200);
  expect(service.runtime.bus.messages.filter(m => m.source === "agent")).toHaveLength(1);
  expect(service.runtime.bus.deliveries).toHaveLength(1);
}, 12000);

it("revoking a running assignment invalidates the credential first and records no result against the right attempt", async () => {
  await access(0, true);
  const { workId, attemptId } = await start();
  const catalog = events().find((v) => v.event === "catalog").names;
  expect(catalog).toContain("keelbay_work_submit");
  expect(catalog).toContain("keelbay_work_get");
  for (const name of [
    "keelbay_status",
    "keelbay_artifact_put",
    "keelbay_artifact_get",
    "keelbay_inbox",
    "keelbay_work_start",
    "keelbay_work_accept",
    "keelbay_plan_set",
    "keelbay_access_history",
  ])
    expect(catalog).not.toContain(name);
  const { client, path } = turnClient();
  expect((await client("room")).status).toBe(200);
  expect((await client("artifacts/put", {})).status).toBe(403);
  expect((await client("tools/keelbay_work_start", {})).status).toBe(403);
  expect((await client("tools/keelbay_work_submit", { workId, attemptId: "other" })).status).toBe(403);
  const other = (await owner("rooms", { title: "Private" })).id;
  await owner("rooms/" + other + "/members", { participantId: "p_" + actor.slice(2) });
  expect((await client("send", { roomId: other, text: "not allowed", notify: false })).status).toBe(403);
  await access(1, false);
  expect(existsSync(path)).toBe(false);
  expect((await client("room")).status).toBe(401);
  await vi.waitFor(() => expect(service.runtime.native[0].isRunning(actor)).toBe(false), { timeout: 4000 });
  const view = await owner("tools/keelbay_work_get", { workId });
  expect(view.steps[0]).toMatchObject({
    status: "permission_changed",
    attempt: { id: attemptId, turnEnded: { outcome: "failed" } },
  });
  expect(view.steps[0].attempt.items).toBeUndefined();
  expect(events().filter((e) => e.event === "cancel")).toHaveLength(1);
  await access(2, true);
  expect((await owner("tools/keelbay_work_get", { workId })).steps[0].status).toBe("awaiting_submission");
  expect((await client("room")).status).toBe(401);
  expect(events().filter((e) => e.event === "prompt")).toHaveLength(1);
}, 13000);

it("a host crash after invoking without a matching input remains uncertain through restart", async () => {
  vi.stubEnv("FAKE_AGY_MODE", "crash");
  await access(0, true);
  const receipt = await start();
  const delivery = () => service.runtime.bus.deliveries.find((d) => d.recipientSessionId === actor)!;
  expect(delivery().state).toBe("uncertain");
  await stop();
  await launch();
  await service.runtime.tick();
  expect((await start()).workId).toBe(receipt.workId);
  expect(delivery().state).toBe("uncertain");
  expect(events().filter((e) => e.event === "prompt")).toHaveLength(1);
}, 12000);

it("a replacement writer distinguishes losing the turn from losing the assignment or its result", async () => {
  await access(0, true);
  const { workId, attemptId } = await start();
  const step = async () => (await owner("tools/keelbay_work_get", { workId })).steps[0];
  await service.runtime.tick();
  expect((await step()).status).toBe("assignment_sent");
  // Close with a live child. No turn-ended callback may write after the store has closed.
  service.server.closeAllConnections();
  service.server.close();
  await once(service.server, "close");
  await vi.waitFor(() => expect(service.runtime.native[0].isRunning(actor)).toBe(false), { timeout: 4500 });
  await launch();
  await service.runtime.tick();
  const recovered = await step();
  expect(recovered).toMatchObject({
    status: "awaiting_submission",
    delivery: { state: "submitted" },
    attempt: { id: attemptId, turnEnded: { outcome: "connection_lost" } },
  });
  expect(recovered.attempt.items).toBeUndefined();
  await stop();
  await launch();
  await service.runtime.tick();
  expect((await step()).attempt.turnEnded).toEqual(recovered.attempt.turnEnded);
  expect((await start()).attemptId).toBe(attemptId);
  expect(events().filter((e) => e.event === "prompt")).toHaveLength(1);
}, 15000);

it("keeps the original turn restriction on a receipt after opt-out and restart", async () => {
  await access(0, true);
  await start();
  const delivery = service.runtime.bus.deliveries.find(d => d.recipientSessionId === actor)!;
  const read = () => owner("deliveries/" + delivery.id + "/context");
  const snapshot = await read();
  expect(snapshot.inlineOnly).toBe(true);
  expect(snapshot.query).toBe(events().find(e => e.event === "prompt").text);
  await access(1, false);
  await stop();
  await launch();
  expect((await owner("snapshot")).runtimes[actor].writable).toBe(false);
  expect(await read()).toEqual(snapshot);
  expect(service.runtime.bus.deliveries).toHaveLength(1);
  expect(events().filter(e => e.event === "prompt")).toHaveLength(1);
}, 12000);

it("refuses original-file production before creating work or starting a restricted native turn", async () => {
  await access(0, true);
  const original = { name: "result", kind: "file" };
  for (const kind of ["file", "patch"]) {
    const input = {
      roomId,
      assignee: actor,
      effect: "local",
      objective: "Prepare evidence",
      requiredItems: [{ ...original, kind }],
      idempotencyKey: "one",
    };
    await expect(owner("tools/keelbay_work_start", input)).rejects.toThrow("upload_unavailable");
  }
  const step = { id: "build", title: "Prepare evidence", assignee: actor, effect: "local", produces: [original] };
  for (const autoDispatch of [true, false])
    await expect(
      owner("tools/keelbay_plan_set", {
        roomId,
        objective: "Review",
        autoDispatch,
        idempotencyKey: "plan",
        steps: [step],
      }),
    ).rejects.toThrow("upload_unavailable");
  expect(await owner("tools/keelbay_work_list", { roomId })).toEqual([]);
  expect(service.runtime.bus.deliveries).toEqual([]);
  expect(existsSync(join(home, "events"))).toBe(false);
  const { workId } = await start();
  expect((await owner("tools/keelbay_work_get", { workId })).steps[0].status).toBe("assignment_sent");
  expect(events().filter((e) => e.event === "prompt")).toHaveLength(1);
}, 12000);

it.each([
  ["auth", "authentication_required"], ["refusal", "refusal"], ["cancelled", "cancelled"],
  ["max_tokens", "max_tokens"], ["max_turn_requests", "max_turn_requests"],
  ["end_turn", "no_result"], ["new_reason", "failed"],
])("only the active ACP prompt can report a stop (%s)", async (reason, outcome) => {
  vi.stubEnv("FAKE_AGY_MODE", "stop-" + reason);
  await access(0, true);
  const { workId } = await start();
  const view = () => owner("tools/keelbay_work_get", { workId });
  await vi.waitFor(async () => {
    expect((await view()).steps[0]).toMatchObject({
      status: "awaiting_submission", attempt: { turnEnded: { outcome } },
    });
  }, { timeout: 5000 });
  const current = await view();
  expect(current.steps[0].blocker.availableActions).toContain("check_host");
  expect(current.userDecision).toBe(reason === "auth" ? "signIn" : "missing");
  expect(JSON.stringify(current)).not.toMatch(/private-account-reply|stale session|quota reached/);
  await stop();
  await launch();
  await service.runtime.tick();
  expect((await view()).steps[0].attempt.turnEnded).toEqual(current.steps[0].attempt.turnEnded);
  expect(service.runtime.bus.deliveries).toHaveLength(1);
  expect(events().filter(e => e.event === "prompt")).toHaveLength(1);
  expect(existsSync(join(home, "checks"))).toBe(false);
}, 12000);

it("keeps current usage behind owner access, redacts both outcomes, and never starts a turn", async () => {
  const path = "sessions/" + actor + "/usage";
  const read = (revision: number) => request(path, { epoch: 1, revision });
  expect((await read(0)).status).toBe(409);
  await access(0, true);
  expect((await read(0)).status).toBe(409);
  expect((await fetch(base + "/api/" + path, { method: "POST", body: "{}" })).status).toBe(401);
  // Turn-only seats have no standing token. Use another authenticated
  // FileInbox session rather than creating a native turn to check denial.
  const peer = await owner("sessions", { provider: "file", nativeIdentity: "observer" });
  const agent = readFileSync(credentialPath(root, base, peer.id)!, "utf8").trim();
  expect((await fetch(base + "/api/" + path, {
    method: "POST", headers: { authorization: "Bearer " + agent }, body: JSON.stringify({ epoch: 1, revision: 1 }),
  })).status).toBe(403);
  expect(existsSync(join(home, "checks"))).toBe(false);
  const quota = await owner(path, { epoch: 1, revision: 1 });
  expect(quota).toEqual({ pool: "Gemini", checkedAt: expect.any(Number), windows: [
    { minutes: 10080, remainingPercent: 0, resetsAt: expect.any(Number) },
  ] });
  expect(JSON.stringify(await owner("snapshot"))).not.toMatch(/remainingPercent|private-account/);
  vi.stubEnv("FAKE_AGY_USAGE", "fail");
  const noQuota = await read(1);
  expect(noQuota.status).toBe(503);
  expect(await noQuota.json()).toEqual({ error: "usage_unavailable" });
  expect(readFileSync(join(home, "checks"), "utf8").trim().split("\n")).toEqual(Array(2).fill('["usage","--json"]'));
  expect(existsSync(join(home, "events"))).toBe(false);
  expect(service.runtime.bus.deliveries).toHaveLength(0);
  expect(service.runtime.bus.messages).toHaveLength(0);
});

it.each(["revoke", "rebind"])("drops a late usage observation on %s", async change => {
  await access(0, true);
  const { barrier } = await import("./test-barrier.js");
  const entered = barrier(), finish = barrier();
  const adapter = service.runtime.native[0]!;
  vi.spyOn(adapter, "checkUsage").mockImplementationOnce(async () => {
    entered.resolve();
    await finish.promise;
    return { pool: "Gemini", checkedAt: Date.now(), windows: [{ minutes: 10080, remainingPercent: 50, resetsAt: Date.now() + 30000 }] };
  });
  const pending = request("sessions/" + actor + "/usage", { epoch: 1, revision: 1 });
  await entered.promise;
  if (change === "revoke") await access(1, false);
  else await owner("sessions/" + actor + "/rebind", { nativeIdentity: "new-session" });
  finish.resolve();
  const response = await pending;
  expect(response.status).toBe(409);
  expect(await response.text()).not.toContain("remainingPercent");
});
