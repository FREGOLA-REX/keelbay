import { reviewedPost } from "../../../scripts/fixture-http.js";
/**
 * Room permissions, preset changes and completion policies.
 *
 * Tests real production HTTP endpoints (`/api/rooms/:id/access`, `/api/access/work`,
 * `/api/rooms/:id/wake-mode`), `RoomGrants`, `WorkCommands`, `WorkAccess`, `WorkLifecycle`,
 * `PlanService`, and `Acceptances` at `KEELBAY_LIVE_AUTH_CALLS=0` with isolated `KEELBAY_HOME`.
 */
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { NativeTurnAdapter, codexCli, codexDialect } from "@keelbay/adapters";
import { credentialPath } from "@keelbay/mcp/local";
import { ownerKeyPath } from "./identity.js";
import { startServer } from "./server.js";

let started: Awaited<ReturnType<typeof startServer>>;
let root: string;
let home: string;
let base: string;
let seq = 0;

const nextKey = (prefix = "f1") => `${prefix}-${++seq}`;
const auth = (id?: string, turn?: string) =>
  "Bearer " + readFileSync(id ? credentialPath(home, base, id, turn)! : ownerKeyPath(home), "utf8").trim();

const req = (path: string, credential?: string, body?: object, extra: Record<string, string> = {}) =>
  fetch(base + path, {
    method: body ? "POST" : "GET",
    headers: { "content-type": "application/json", ...(credential ? { authorization: credential } : {}), ...extra },
    body: body ? JSON.stringify(body) : undefined,
  });

const ownerApi = async (path: string, body?: object) => {
  const res = await req(path, auth(), await reviewedPost(base + path, body, { authorization: auth() }));
  const data = (await res.json()) as any;
  expect(res.ok, `${path} failed (${res.status}): ${JSON.stringify(data)}`).toBe(true);
  return data;
};

const call = async (name: string, body: object, actor = "user") =>
  (await started.runtime.modules.call(actor, "keelbay_" + name, body)) as any;

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "keelbay-room-access-preset-"));
  home = join(root, "daemon");
  vi.stubEnv("HOME", root);
  vi.stubEnv("KEELBAY_HOME", home);
  vi.stubEnv("KEELBAY_LIVE_AUTH_CALLS", "0");
  vi.stubEnv("CODEX_HOME", root);
  vi.stubEnv("FAKE_CODEX_MODE", "ok");
  const fake = fileURLToPath(new URL("../../adapters/src/native/fixtures/fake-codex.mjs", import.meta.url));
  started = await startServer(0, {
    seedDemo: true,
    native: (onTurnEnd) => [
      new NativeTurnAdapter({
        id: "codex-native",
        cli: { ...codexCli, binary: async () => fake },
        dialect: codexDialect(join(root, "sessions")),
        mcp: { command: process.execPath, args: [] },
        onTurnEnd,
      }),
    ],
  });
  base = "http://127.0.0.1:" + started.port;
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  started.server.closeAllConnections();
  started.server.close();
  await once(started.server, "close");
  rmSync(root, { recursive: true, force: true });
});

it("turning auto OFF keeps completed acceptances active, keeps delivered awaiting_acceptance, allows in-flight sent submission, and blocks only unsent auto steps (with manual retry continuation)", async () => {
  const roomId = "room_dev";
  await ownerApi("/api/access/work", { expectedRevision: started.runtime.modules.roomRevision(roomId),
    roomId,
    sessionId: "s_lead",
    delegate: true,
    auto: true,
    accept: true,
  });

  // (a) Proxy-accepted completed work
  const wCompleted = await call(
    "work_start",
    { roomId, assignee: "s_builder", objective: "F05 completed", effect: "local", requiredItems: ["out"], idempotencyKey: nextKey() },
    "s_lead",
  );
  await call(
    "work_submit",
    { workId: wCompleted.workId, attemptId: wCompleted.attemptId, consumed: [], items: [{ name: "out", text: "done-a" }], idempotencyKey: nextKey() },
    "s_builder",
  );
  const wCompletedView = await call("work_get", { workId: wCompleted.workId }, "s_lead");
  await call(
    "work_accept",
    {
      workId: wCompleted.workId,
      expectedRevision: wCompletedView.revision,
      attemptIds: [wCompleted.attemptId],
      note: "Verified A",
      idempotencyKey: nextKey(),
    },
    "s_lead",
  );
  expect((await call("work_get", { workId: wCompleted.workId })).state).toBe("completed");

  // (b) Delivered awaiting_acceptance work
  const wDelivered = await call(
    "work_start",
    { roomId, assignee: "s_builder", objective: "F05 delivered", effect: "local", requiredItems: ["out"], idempotencyKey: nextKey() },
    "s_lead",
  );
  await call(
    "work_submit",
    { workId: wDelivered.workId, attemptId: wDelivered.attemptId, consumed: [], items: [{ name: "out", text: "done-b" }], idempotencyKey: nextKey() },
    "s_builder",
  );
  expect((await call("work_get", { workId: wDelivered.workId })).state).toBe("awaiting_acceptance");

  // (c) In-flight sent attempt (dispatched via auto plan, submissionId already created on delivery)
  const wInflightPlan = await call(
    "plan_set",
    {
      roomId,
      objective: "F05 inflight & unsent 2-step",
      autoDispatch: true,
      steps: [
        { id: "s1", assignee: "s_builder", title: "Step 1", effect: "local", produces: ["part1"] },
        { id: "s2", assignee: "s_reviewer", title: "Step 2", effect: "local", produces: ["final"], inputs: [{ stepId: "s1", item: "part1" }] },
      ],
      idempotencyKey: nextKey(),
    },
    "s_lead",
  );
  // Ensure step 1 has an active sent delivery (submissionId) before auto is turned OFF.
  const beforePlan = await call("work_get", { workId: wInflightPlan.workId }, "s_lead");
  const s1Attempt = beforePlan.steps[0].current;
  expect(s1Attempt).toBeTruthy();
  const s1Deliv = started.runtime.bus.deliveries.find((d) => d.messageId === "msg_module_" + s1Attempt);
  if (s1Deliv && !s1Deliv.submissionId) {
    s1Deliv.submissionId = "sub-" + nextKey();
    s1Deliv.state = "submitted";
  }

  // NOW toggle ONLY auto -> false (delegate and accept stay true!)
  await ownerApi("/api/access/work", { expectedRevision: started.runtime.modules.roomRevision(roomId),
    roomId,
    sessionId: "s_lead",
    delegate: true,
    auto: false,
    accept: true,
  });

  // 1. Completed proxy-accepted work MUST stay completed & acceptance MUST stay active (not invalidated!)
  const afterCompleted = await call("work_get", { workId: wCompleted.workId });
  expect(afterCompleted.state).toBe("completed");
  expect(afterCompleted.accepted?.status).toBe("active");

  // 2. Delivered awaiting_acceptance work MUST stay awaiting_acceptance (not permission_changed!)
  const afterDelivered = await call("work_get", { workId: wDelivered.workId });
  expect(afterDelivered.state).toBe("awaiting_acceptance");
  expect(afterDelivered.steps[0].status).toBe("delivered");

  // 3. In-flight already-sent step 1 MUST STILL be submittable and settle cleanly (no 403 purpose_denied!)
  await expect(
    call(
      "work_submit",
      {
        workId: wInflightPlan.workId,
        attemptId: s1Attempt,
        consumed: [],
        items: [{ name: "part1", text: "step1-output" }],
        idempotencyKey: nextKey(),
      },
      "s_builder",
    ),
  ).resolves.toBeTruthy();

  // 4. Step 2 MUST NOT have been auto-dispatched because auto is now OFF!
  const afterS1 = await call("work_get", { workId: wInflightPlan.workId }, "s_lead");
  expect(afterS1.steps[0].status).toBe("delivered");
  expect(afterS1.steps[1].delivery?.submissionId).toBeFalsy();

  // 5. Turning auto back ON MUST NOT retroactively auto-replay step 2 of the older work!
  await ownerApi("/api/access/work", { expectedRevision: started.runtime.modules.roomRevision(roomId),
    roomId,
    sessionId: "s_lead",
    delegate: true,
    auto: true,
    accept: true,
  });
  await started.runtime.modules.tick();
  const afterAutoReon = await call("work_get", { workId: wInflightPlan.workId }, "s_lead");
  expect(afterAutoReon.steps[1].delivery?.submissionId).toBeFalsy();

  // 6. s_lead CAN manually dispatch step 2 cleanly without creating duplicate attempts
  const s2Manual = await call(
    "work_dispatch",
    {
      workId: wInflightPlan.workId,
      stepId: "s2",
      expectedRevision: afterAutoReon.revision,
      ...(afterAutoReon.steps[1].current ? { retryOf: afterAutoReon.steps[1].current, reason: "Manual continuation after auto paused" } : {}),
      idempotencyKey: nextKey(),
    },
    "s_lead",
  );
  expect(s2Manual.attemptId).toBeTruthy();
});

it("codex-only toggle preserves grant epochs & invalidates running turn; role update without codex preserves codex preference; wake-mode never grants work authority", async () => {
  const roomId = "room_dev";
  const { bus, modules } = started.runtime;
  const { session } = bus.registerSession({
    session: {
      id: "s_codex",
      alias: "codexlead",
      displayName: "Codex Lead",
      workdir: root,
      adapterId: "codex-native",
      nativeIdentity: "thread-f06",
      provider: "codex",
      harness: "cli",
      host: "terminal",
      communicationEnabled: true,
    },
    participantId: "p_codex",
  });
  await bus.joinRoom({ conversationId: roomId, participantId: "p_codex" });

  // Changing wake-mode coordinator NEVER grants work authority
  await ownerApi(`/api/rooms/${roomId}/wake-mode`, {
    wakeMode: "coordinator",
    coordinatorParticipantId: "p_codex",
  });
  expect(modules.grant(roomId, "s_codex")).toBeUndefined();

  // Grant delegate + codex enabled
  const acc0 = await ownerApi(`/api/rooms/${roomId}/access`);
  const seat0 = acc0.codex.find((c: any) => c.sessionId === "s_codex");
  const g1 = await ownerApi("/api/access/work", { expectedRevision: started.runtime.modules.roomRevision(roomId),
    roomId,
    sessionId: "s_codex",
    delegate: true,
    auto: true,
    accept: false,
    codex: { enabled: true, revision: seat0.revision },
  });

  // Update roles WITHOUT sending `codex` field MUST preserve existing `codex.enabled === true`!
  const g2 = await ownerApi("/api/access/work", { expectedRevision: started.runtime.modules.roomRevision(roomId),
    roomId,
    sessionId: "s_codex",
    delegate: true,
    auto: false,
    accept: false,
  });
  expect(g2.codex?.enabled).toBe(true);
  expect(g2.generation).toBe(g1.generation);

  // Start a Codex native consent turn, then toggle ONLY codex -> false: running turn consent MUST flip false while generation stays identical
  const { message } = await ownerApi(`/api/conversations/${roomId}/send`, { text: "Check F06" });
  const workSvc = modules.service<import("./modules/work.js").WorkService>("work")!;
  const consent = workSvc.nativeConsent(session, message);
  expect(consent?.current()).toBe(true);

  const acc1 = await ownerApi(`/api/rooms/${roomId}/access`);
  const seat1 = acc1.codex.find((c: any) => c.sessionId === "s_codex");
  const g3 = await ownerApi("/api/access/work", { expectedRevision: started.runtime.modules.roomRevision(roomId),
    roomId,
    sessionId: "s_codex",
    delegate: true,
    auto: false,
    accept: false,
    codex: { enabled: false, revision: seat1.revision },
  });
  expect(g3.generation).toBe(g1.generation);
  expect(consent?.current()).toBe(false);
});

it("per-capability epochs prevent retroactive grants, agent self-elevation on revise, and off->on resurrection; accept-only revoke spares user-accepted works", async () => {
  const roomId = "room_dev";
  // Start with delegate ONLY (no auto, no accept)
  await ownerApi("/api/access/work", { expectedRevision: started.runtime.modules.roomRevision(roomId), roomId, sessionId: "s_lead", delegate: true, auto: false, accept: false });
  const w1 = await call(
    "work_start",
    { roomId, assignee: "s_builder", objective: "F07 delegate-only", effect: "local", requiredItems: ["out"], idempotencyKey: nextKey() },
    "s_lead",
  );
  await call(
    "work_submit",
    { workId: w1.workId, attemptId: w1.attemptId, consumed: [], items: [{ name: "out", text: "v1" }], idempotencyKey: nextKey() },
    "s_builder",
  );

  // Later add accept=true and auto=true -> MUST NOT retroactively let s_lead accept w1!
  await ownerApi("/api/access/work", { expectedRevision: started.runtime.modules.roomRevision(roomId), roomId, sessionId: "s_lead", delegate: true, auto: true, accept: true });
  await call("work_get", { workId: w1.workId }, "s_lead");
  await expect(
    call(
      "work_accept",
      { workId: w1.workId, expectedRevision: 1, attemptIds: [w1.attemptId], note: "retroactive try", idempotencyKey: nextKey() },
      "s_lead",
    ),
  ).rejects.toThrow("acceptance_denied");

  // Agent revising w1 MUST NOT elevate ceiling to inherit new accept/auto epochs!
  await call(
    "work_revise",
    {
      workId: w1.workId,
      expectedRevision: 1,
      objective: "F07 agent empty revise",
      step: { id: "s1", assignee: "s_builder", title: "v2", produces: ["out"], effect: "local" },
      idempotencyKey: nextKey(),
    },
    "s_lead",
  );
  const d2 = await call("work_dispatch", { workId: w1.workId, stepId: "s1", expectedRevision: 2, idempotencyKey: nextKey() }, "s_lead");
  await call(
    "work_submit",
    { workId: w1.workId, attemptId: d2.attemptId, consumed: [], items: [{ name: "out", text: "v2" }], idempotencyKey: nextKey() },
    "s_builder",
  );
  await call("work_get", { workId: w1.workId }, "s_lead");
  await expect(
    call(
      "work_accept",
      { workId: w1.workId, expectedRevision: 2, attemptIds: [d2.attemptId], note: "elevated try", idempotencyKey: nextKey() },
      "s_lead",
    ),
  ).rejects.toThrow("acceptance_denied");

  // Create three works while accept=true:
  // - W_proxy: already signed by s_lead (historical decision)
  // - W_pending: delivered, not yet signed by s_lead
  // - W_user: signed by user
  const wProxy = await call(
    "work_start",
    { roomId, assignee: "s_builder", objective: "F07 proxy acc", effect: "local", requiredItems: ["out"], idempotencyKey: nextKey() },
    "s_lead",
  );
  await call("work_submit", { workId: wProxy.workId, attemptId: wProxy.attemptId, consumed: [], items: [{ name: "out", text: "p" }], idempotencyKey: nextKey() }, "s_builder");
  await call("work_get", { workId: wProxy.workId }, "s_lead");
  await call("work_accept", { workId: wProxy.workId, expectedRevision: 1, attemptIds: [wProxy.attemptId], note: "lead ok", idempotencyKey: nextKey() }, "s_lead");

  const wPending = await call(
    "work_start",
    { roomId, assignee: "s_builder", objective: "F07 pending proxy acc", effect: "local", requiredItems: ["out"], idempotencyKey: nextKey() },
    "s_lead",
  );
  await call("work_submit", { workId: wPending.workId, attemptId: wPending.attemptId, consumed: [], items: [{ name: "out", text: "pending" }], idempotencyKey: nextKey() }, "s_builder");
  await call("work_get", { workId: wPending.workId }, "s_lead");

  const wUser = await call(
    "work_start",
    { roomId, assignee: "s_builder", objective: "F07 user acc", effect: "local", requiredItems: ["out"], idempotencyKey: nextKey() },
    "s_lead",
  );
  await call("work_submit", { workId: wUser.workId, attemptId: wUser.attemptId, consumed: [], items: [{ name: "out", text: "u" }], idempotencyKey: nextKey() }, "s_builder");
  await call("work_get", { workId: wUser.workId }, "user");
  await call("work_accept", { workId: wUser.workId, expectedRevision: 1, attemptIds: [wUser.attemptId], note: "user ok", idempotencyKey: nextKey() }, "user");

  // Revoke ONLY accept (per F0.1 §4):
  // 1) Pending unaccepted W_pending can NO LONGER be proxy-accepted by s_lead!
  // 2) Historically signed W_proxy AND W_user remain completed (decision history & prior valid authority preserved!).
  await ownerApi("/api/access/work", { expectedRevision: started.runtime.modules.roomRevision(roomId), roomId, sessionId: "s_lead", delegate: true, auto: true, accept: false });
  await expect(
    call("work_accept", { workId: wPending.workId, expectedRevision: 1, attemptIds: [wPending.attemptId], note: "revoked accept", idempotencyKey: nextKey() }, "s_lead"),
  ).rejects.toThrow("purpose_denied");
  const wProxyAfter = await call("work_get", { workId: wProxy.workId });
  expect(wProxyAfter.state).toBe("completed");
  expect(wProxyAfter.accepted?.status).toBe("active");
  const wUserAfter = await call("work_get", { workId: wUser.workId });
  expect(wUserAfter.state).toBe("completed");
  expect(wUserAfter.accepted?.status).toBe("active");

  // Re-enabling accept MUST NOT resurrect W_pending's revoked accept epoch!
  await ownerApi("/api/access/work", { expectedRevision: started.runtime.modules.roomRevision(roomId), roomId, sessionId: "s_lead", delegate: true, auto: true, accept: true });
  await expect(
    call("work_accept", { workId: wPending.workId, expectedRevision: 1, attemptIds: [wPending.attemptId], note: "resurrected try", idempotencyKey: nextKey() }, "s_lead"),
  ).rejects.toThrow("acceptance_denied");

  // Revoking delegate DOES invalidate delegate-owned works, and re-enabling delegate NEVER revives invalidated acceptances!
  await ownerApi("/api/access/work", { expectedRevision: started.runtime.modules.roomRevision(roomId), roomId, sessionId: "s_lead", delegate: false, auto: false, accept: false });
  const wProxyAfterDelegateRevoke = await call("work_get", { workId: wProxy.workId });
  expect(wProxyAfterDelegateRevoke.accepted).toBeUndefined();
  expect(wProxyAfterDelegateRevoke.acceptances.some((a: any) => a.status === "invalidated")).toBe(true);
  await ownerApi("/api/access/work", { expectedRevision: started.runtime.modules.roomRevision(roomId), roomId, sessionId: "s_lead", delegate: true, auto: true, accept: true });
  expect((await call("work_get", { workId: wProxy.workId })).accepted).toBeUndefined();
});

it("Room Auto preset enforces optimistic concurrency, idempotency, atomic delegate swap, provenance rollback, and custom multi-delegate preservation", async () => {
  const roomId = "room_dev";
  const acc0 = await ownerApi(`/api/rooms/${roomId}/access`);
  expect(typeof acc0.revision).toBe("string");
  expect(acc0.auto?.mode).toBe("off");

  // Enable Auto preset for s_lead -> grants ONLY delegate + auto (NEVER accept!)
  const idem1 = nextKey("preset-on");
  const onRes = await ownerApi("/api/access/work", {
    mode: "auto_preset",
    roomId,
    enabled: true,
    delegateSessionId: "s_lead",
    expectedRevision: acc0.revision,
    idempotencyKey: idem1,
  });
  expect(onRes.auto?.mode).toBe("preset");
  expect(onRes.auto?.delegateSessionId).toBe("s_lead");
  const leadGrant = started.runtime.modules.grant(roomId, "s_lead");
  expect(leadGrant?.delegate).toBe(true);
  expect(leadGrant?.auto).toBe(true);
  expect(leadGrant?.accept).toBe(false);

  // Idempotent replay succeeds with replayed=true; same key + different payload -> 409 idempotency_conflict
  const replayRes = await ownerApi("/api/access/work", {
    mode: "auto_preset",
    roomId,
    enabled: true,
    delegateSessionId: "s_lead",
    expectedRevision: acc0.revision,
    idempotencyKey: idem1,
  });
  expect(replayRes.replayed).toBe(true);
  const conflictRes = await req("/api/access/work", auth(), {
    mode: "auto_preset",
    roomId,
    enabled: true,
    delegateSessionId: "s_builder",
    expectedRevision: acc0.revision,
    idempotencyKey: idem1,
  });
  expect(conflictRes.status).toBe(409);

  // Two concurrent browser tabs read same revision and swap s_lead -> s_builder vs s_lead -> s_reviewer
  const acc1 = await ownerApi(`/api/rooms/${roomId}/access`);
  const swap1 = await ownerApi("/api/access/work", {
    mode: "auto_preset",
    roomId,
    enabled: true,
    delegateSessionId: "s_builder",
    expectedRevision: acc1.revision,
    idempotencyKey: nextKey("swap-b"),
  });
  expect(swap1.auto?.delegateSessionId).toBe("s_builder");
  expect(started.runtime.modules.grant(roomId, "s_lead")?.delegate ?? false).toBe(false);
  expect(started.runtime.modules.grant(roomId, "s_builder")?.auto).toBe(true);

  const staleSwap = await req("/api/access/work", auth(), {
    mode: "auto_preset",
    roomId,
    enabled: true,
    delegateSessionId: "s_reviewer",
    expectedRevision: acc1.revision,
    idempotencyKey: nextKey("swap-r"),
  });
  expect(staleSwap.status).toBe(409);
  expect(started.runtime.modules.grant(roomId, "s_reviewer")).toBeUndefined();

  // Add manual `accept: true` on s_builder, then turn Auto OFF -> preserves delegate + accept, revokes only preset-added auto!
  await ownerApi("/api/access/work", { expectedRevision: started.runtime.modules.roomRevision(roomId), roomId, sessionId: "s_builder", delegate: true, auto: true, accept: true });
  const acc2 = await ownerApi(`/api/rooms/${roomId}/access`);
  const offRes = await ownerApi("/api/access/work", {
    mode: "auto_preset",
    roomId,
    enabled: false,
    expectedRevision: acc2.revision,
    idempotencyKey: nextKey("preset-off"),
  });
  expect(offRes.preservedGrants?.length).toBeGreaterThanOrEqual(1);
  expect(started.runtime.modules.grant(roomId, "s_builder")?.auto).toBe(false);
  expect(started.runtime.modules.grant(roomId, "s_builder")?.accept).toBe(true);
  expect(started.runtime.modules.grant(roomId, "s_builder")?.delegate).toBe(true);

  // Multi-delegate custom room rejects silent overwrite without explicit confirmation
  await ownerApi("/api/access/work", { expectedRevision: started.runtime.modules.roomRevision(roomId), roomId, sessionId: "s_lead", delegate: true, auto: true, accept: false });
  const acc3 = await ownerApi(`/api/rooms/${roomId}/access`);
  expect(acc3.auto?.mode).toBe("custom");
  const customOverwrite = await req("/api/access/work", auth(), {
    mode: "auto_preset",
    roomId,
    enabled: true,
    delegateSessionId: "s_reviewer",
    expectedRevision: acc3.revision,
    idempotencyKey: nextKey("custom-block"),
  });
  expect(customOverwrite.status).toBe(409);

  // Trigger Path B: confirmCustom=true preserves s_builder's manual delegate+accept AND activates preset for s_reviewer!
  const customConfirmed = await ownerApi("/api/access/work", {
    mode: "auto_preset",
    roomId,
    enabled: true,
    delegateSessionId: "s_reviewer",
    confirmCustom: true,
    expectedRevision: acc3.revision,
    idempotencyKey: nextKey("custom-confirm"),
  });
  expect(customConfirmed.auto?.mode).toBe("preset");
  expect(customConfirmed.auto?.enabled).toBe(true);
  expect(customConfirmed.auto?.delegateSessionId).toBe("s_reviewer");
  expect(started.runtime.modules.roomAutoDefault(roomId, "s_reviewer")).toBe(true);
  expect(started.runtime.modules.grant(roomId, "s_builder")?.accept).toBe(true);
  expect(started.runtime.modules.grant(roomId, "s_builder")?.delegate).toBe(true);
  expect(started.runtime.modules.grant(roomId, "s_lead")?.auto).toBe(false);
  expect(customConfirmed.preservedGrants?.some((p: any) => p.sessionId === "s_builder" && p.kept.includes("accept"))).toBe(true);

  // Trigger Path A: room with existing single manual delegate (auto=false) -> enabling Auto for another member activates preset cleanly!
  const roomA = (await ownerApi("/api/rooms", { title: "Single Manual Delegate Room" })).id;
  await ownerApi(`/api/rooms/${roomA}/members`, { participantId: "p_lead" });
  await ownerApi(`/api/rooms/${roomA}/members`, { participantId: "p_builder" });
  await ownerApi("/api/access/work", { expectedRevision: started.runtime.modules.roomRevision(roomA), roomId: roomA, sessionId: "s_lead", delegate: true, auto: false, accept: false });
  const accA = await ownerApi(`/api/rooms/${roomA}/access`);
  expect(accA.auto?.mode).toBe("off");
  const enableB = await ownerApi("/api/access/work", {
    mode: "auto_preset",
    roomId: roomA,
    enabled: true,
    delegateSessionId: "s_builder",
    expectedRevision: accA.revision,
    idempotencyKey: nextKey("single-del-enable-b"),
  });
  expect(enableB.auto?.mode).toBe("preset");
  expect(enableB.auto?.enabled).toBe(true);
  expect(enableB.auto?.delegateSessionId).toBe("s_builder");
  expect(started.runtime.modules.roomAutoDefault(roomA, "s_builder")).toBe(true);
  expect(started.runtime.modules.grant(roomA, "s_lead")?.delegate).toBe(true);
});

it("completionPolicy enforces owner_acceptance (no proxy accept, no agent downgrade), blocks delivery on external/unknown/omitted/mixed effect, supports empty-room direct delivery, and fences takeover against late coordinator", async () => {
  const roomId = "room_dev";
  await ownerApi("/api/access/work", { expectedRevision: started.runtime.modules.roomRevision(roomId), roomId, sessionId: "s_lead", delegate: true, auto: true, accept: true });

  // owner_acceptance blocks proxy accept even when s_lead has accept=true, AND blocks agent downgrade on revise!
  const wOwner = await call(
    "work_start",
    {
      roomId,
      assignee: "s_builder",
      objective: "F04 owner sign-off",
      effect: "local",
      completionPolicy: "owner_acceptance",
      requiredItems: ["out"],
      idempotencyKey: nextKey(),
    },
    "s_lead",
  );
  await call("work_submit", { workId: wOwner.workId, attemptId: wOwner.attemptId, consumed: [], items: [{ name: "out", text: "sig" }], idempotencyKey: nextKey() }, "s_builder");
  const ownerView = await call("work_get", { workId: wOwner.workId }, "user");
  expect(ownerView.userDecision).toBe("accept");
  expect(ownerView.completionPolicy).toBe("owner_acceptance");
  await expect(
    call("work_accept", { workId: wOwner.workId, expectedRevision: 1, attemptIds: [wOwner.attemptId], note: "proxy try", idempotencyKey: nextKey() }, "s_lead"),
  ).rejects.toThrow("owner_acceptance_required");
  await expect(
    call(
      "work_revise",
      {
        workId: wOwner.workId,
        expectedRevision: 1,
        objective: "Downgrade attempt",
        completionPolicy: "delivery",
        step: { id: "s1", assignee: "s_builder", title: "s1", produces: ["out"], effect: "local" },
        idempotencyKey: nextKey(),
      },
      "s_lead",
    ),
  ).rejects.toThrow("completion_policy_downgrade");
  await call("work_accept", { workId: wOwner.workId, expectedRevision: 1, attemptIds: [wOwner.attemptId], note: "owner signed", idempotencyKey: nextKey() }, "user");
  expect((await call("work_get", { workId: wOwner.workId })).state).toBe("completed");

  // completionPolicy="delivery" MUST reject external / unknown / omitted effect and mixed local+external plan!
  for (const badEffect of ["external", "unknown", undefined]) {
    await expect(
      call(
        "work_start",
        {
          roomId,
          assignee: "s_builder",
          objective: "F09 bad delivery",
          ...(badEffect ? { effect: badEffect } : {}),
          completionPolicy: "delivery",
          requiredItems: ["out"],
          idempotencyKey: nextKey(),
        },
        "user",
      ),
    ).rejects.toThrow("delivery_policy_requires_local_steps");
  }
  await expect(
    call(
      "plan_set",
      {
        roomId,
        objective: "F09 mixed plan",
        completionPolicy: "delivery",
        steps: [
          { id: "s1", assignee: "s_builder", title: "local", effect: "local", produces: ["a"] },
          { id: "s2", assignee: "s_reviewer", title: "ext", effect: "external", produces: ["b"], inputs: [{ stepId: "s1", item: "a" }] },
        ],
        idempotencyKey: nextKey(),
      },
      "s_lead",
    ),
  ).rejects.toThrow("delivery_policy_requires_local_steps");

  // omitted effect on new path (`owner_acceptance`) triggers awaiting_release instead of unconditional dispatch!
  const wOmitted = await call(
    "work_start",
    {
      roomId,
      assignee: "s_builder",
      objective: "F09 omitted effect",
      completionPolicy: "owner_acceptance",
      requiredItems: ["out"],
      idempotencyKey: nextKey(),
    },
    "user",
  );
  const wOmittedView = await call("work_get", { workId: wOmitted.workId });
  expect(wOmittedView.state).toBe("awaiting_release");

  // Direct local delivery in a brand-new room with NO coordinator / NO grants
  const emptyRoom = (await ownerApi("/api/rooms", { title: "No Coord Room" })).id;
  await ownerApi(`/api/rooms/${emptyRoom}/members`, { participantId: "p_builder" });
  const wDirect = await call(
    "work_start",
    {
      roomId: emptyRoom,
      assignee: "s_builder",
      objective: "F01 empty room direct",
      effect: "local",
      completionPolicy: "delivery",
      requiredItems: ["out"],
      idempotencyKey: nextKey(),
    },
    "user",
  );
  expect((await call("work_get", { workId: wDirect.workId })).completionPolicy).toBe("delivery");

  // owner takeover fences late coordinator commands with 0 extra attempts
  const wTake = await call(
    "work_start",
    { roomId, assignee: "s_builder", objective: "F12 takeover race", effect: "local", requiredItems: ["out"], idempotencyKey: nextKey() },
    "s_lead",
  );
  await call("work_submit", { workId: wTake.workId, attemptId: wTake.attemptId, consumed: [], items: [{ name: "out", text: "r1" }], idempotencyKey: nextKey() }, "s_builder");
  const attemptsBefore = (await call("work_get", { workId: wTake.workId })).attempts.length;
  await call("work_control", { workId: wTake.workId, action: "takeover", expectedRevision: 1, reason: "Lead offline", idempotencyKey: nextKey() }, "user");
  await expect(
    call("work_accept", { workId: wTake.workId, expectedRevision: 1, attemptIds: [wTake.attemptId], note: "late lead", idempotencyKey: nextKey() }, "s_lead"),
  ).rejects.toThrow();
  await expect(
    call("work_review", { workId: wTake.workId, attemptId: wTake.attemptId, expectedRevision: 1, verdict: "approve", reason: "late", idempotencyKey: nextKey() }, "s_lead"),
  ).rejects.toThrow();
  expect((await call("work_get", { workId: wTake.workId })).attempts.length).toBe(attemptsBefore);
});

it("unsent held auto attempt supports manual retry without duplicate delivery, takeover retires unsent coordinator receipt, and auto toggle does not revoke learning admission", async () => {
  const roomId = "room_dev";
  await ownerApi("/api/access/work", { expectedRevision: started.runtime.modules.roomRevision(roomId), roomId, sessionId: "s_lead", delegate: true, auto: true, accept: true });

  // 1. Unsent held auto attempt: pause worker execution so s1 auto-attempt is created and queued/held without submissionId
  await started.runtime.bus.reportExecution("s_builder", "running");
  const wUnsent = await call(
    "plan_set",
    {
      roomId,
      objective: "Unsent auto attempt",
      autoDispatch: true,
      steps: [{ id: "s1", assignee: "s_builder", title: "Step 1", effect: "local", produces: ["out"] }],
      idempotencyKey: nextKey(),
    },
    "s_lead",
  );
  const viewBefore = await call("work_get", { workId: wUnsent.workId }, "s_lead");
  const unsentAttemptId = viewBefore.steps[0].current;
  expect(unsentAttemptId).toBeTruthy();
  const unsentDeliv = started.runtime.bus.deliveries.find((d) => d.messageId === "msg_module_" + unsentAttemptId);
  expect(unsentDeliv?.submissionId).toBeFalsy();

  // Toggle auto -> false BEFORE s_builder becomes idle so unsentAttemptId stays unsent
  await ownerApi("/api/access/work", { expectedRevision: started.runtime.modules.roomRevision(roomId), roomId, sessionId: "s_lead", delegate: true, auto: false, accept: true });
  await started.runtime.bus.reportExecution("s_builder", "idle");

  // Unsent auto attempt MUST be blocked as permission_changed and allow manual retryOf without duplicating deliveries
  const viewAfterOff = await call("work_get", { workId: wUnsent.workId }, "s_lead");
  expect(viewAfterOff.steps[0].delivery?.submissionId).toBeFalsy();
  expect(viewAfterOff.steps[0].status).toBe("permission_changed");
  const retried = await call(
    "work_dispatch",
    {
      workId: wUnsent.workId,
      stepId: "s1",
      expectedRevision: viewAfterOff.revision,
      retryOf: unsentAttemptId,
      reason: "Manual takeover of blocked auto step",
      idempotencyKey: nextKey(),
    },
    "s_lead",
  );
  expect(retried.attemptId).not.toBe(unsentAttemptId);
  const oldDeliv = started.runtime.bus.deliveries.find((d) => d.messageId === "msg_module_" + unsentAttemptId);
  expect(oldDeliv?.state).toBe("cancelled");

  // 2. Learning admission isWorkRevoked stays false on auto-only toggle and flips true on delegate revocation
  await ownerApi("/api/access/work", { expectedRevision: started.runtime.modules.roomRevision(roomId), roomId, sessionId: "s_lead", delegate: true, auto: true, accept: true });
  const wLearn = await call(
    "work_start",
    { roomId, assignee: "s_builder", objective: "Admission epoch check", effect: "local", requiredItems: ["out"], idempotencyKey: nextKey() },
    "s_lead",
  );
  const learning = started.runtime.modules.service<import("./modules/learning/registry.js").Registry>("learning")!;
  expect(learning.admission.isWorkRevoked(wLearn.workId)).toBe(false);
  await ownerApi("/api/access/work", { expectedRevision: started.runtime.modules.roomRevision(roomId), roomId, sessionId: "s_lead", delegate: true, auto: false, accept: true });
  expect(learning.admission.isWorkRevoked(wLearn.workId)).toBe(false);

  // 3. Owner takeover retires any unsent coordinator receipt queued for s_lead
  await started.runtime.bus.reportExecution("s_lead", "running");
  await call(
    "work_submit",
    { workId: wLearn.workId, attemptId: wLearn.attemptId, consumed: [], items: [{ name: "out", text: "done" }], idempotencyKey: nextKey() },
    "s_builder",
  );
  const receiptDelivBefore = started.runtime.bus.deliveries.find((d) => d.messageId === "msg_module_receipt_" + wLearn.attemptId);
  expect(receiptDelivBefore?.recipientSessionId).toBe("s_lead");
  expect(["queued", "held"]).toContain(receiptDelivBefore?.state);
  await call("work_control", { workId: wLearn.workId, action: "takeover", expectedRevision: 1, reason: "Owner taking over", idempotencyKey: nextKey() }, "user");
  const receiptDelivAfter = started.runtime.bus.deliveries.find((d) => d.messageId === "msg_module_receipt_" + wLearn.attemptId);
  expect(receiptDelivAfter?.state).toBe("cancelled");

  // Delegate revocation flips isWorkRevoked true on another s_lead-owned work
  const wRevoke = await call(
    "work_start",
    { roomId, assignee: "s_builder", objective: "Delegate revoke check", effect: "local", requiredItems: ["out"], idempotencyKey: nextKey() },
    "s_lead",
  );
  expect(learning.admission.isWorkRevoked(wRevoke.workId)).toBe(false);
  await ownerApi("/api/access/work", { expectedRevision: started.runtime.modules.roomRevision(roomId), roomId, sessionId: "s_lead", delegate: false, auto: false, accept: false });
  expect(learning.admission.isWorkRevoked(wRevoke.workId)).toBe(true);
});

it("Room Auto preset drives default autoDispatch & delivery completionPolicy, respects explicit autoDispatch:false, and validates delegate epochs & preview digests", async () => {
  const roomId = "room_dev";
  const acc0 = await ownerApi(`/api/rooms/${roomId}/access`);
  expect(acc0.auto.suggestedDelegate?.sessionId).toBe("s_lead");
  expect(acc0.auto.suggestedDelegate?.eligible).toBe(true);

  // Stale delegateEpoch rejected with 409 refresh_room_access
  const badEpoch = await req("/api/access/work", auth(), {
    mode: "auto_preset",
    roomId,
    enabled: true,
    delegateSessionId: "s_lead",
    delegateEpoch: 999,
    expectedRevision: acc0.revision,
    idempotencyKey: nextKey("bad-epoch"),
  });
  expect(badEpoch.status).toBe(409);

  // Unknown member rejected with 422 member_not_eligible
  const badMember = await req("/api/access/work", auth(), {
    mode: "auto_preset",
    roomId,
    enabled: true,
    delegateSessionId: "s_nonexistent",
    expectedRevision: acc0.revision,
    idempotencyKey: nextKey("bad-member"),
  });
  expect(badMember.status).toBe(422);

  // Enable Auto preset for s_lead
  const onRes = await ownerApi("/api/access/work", {
    mode: "auto_preset",
    roomId,
    enabled: true,
    delegateSessionId: "s_lead",
    delegateEpoch: acc0.auto.suggestedDelegate.epoch,
    delegateMembershipEpoch: acc0.auto.suggestedDelegate.membershipEpoch,
    expectedRevision: acc0.revision,
    idempotencyKey: nextKey("auto-on"),
  });
  expect(onRes.auto.mode).toBe("preset");

  // Plan created by s_lead omitting autoDispatch and completionPolicy defaults to autoDispatch=true & completionPolicy="delivery"
  const pDefault = await call(
    "plan_set",
    {
      roomId,
      objective: "Auto preset default plan",
      steps: [{ id: "s1", assignee: "s_builder", title: "Local work", effect: "local", produces: ["out"] }],
      idempotencyKey: nextKey(),
    },
    "s_lead",
  );
  const pDefaultView = await call("work_get", { workId: pDefault.workId });
  expect(pDefaultView.completionPolicy).toBe("delivery");
  expect(pDefaultView.rule.data.autoDispatch).toBe(true);
  expect(pDefaultView.steps[0].current).toBeTruthy();

  // Explicit autoDispatch: false stays manual even with Auto preset ON
  const pManual = await call(
    "plan_set",
    {
      roomId,
      objective: "Explicit manual plan",
      autoDispatch: false,
      steps: [{ id: "s1", assignee: "s_builder", title: "Manual work", effect: "local", produces: ["out"] }],
      idempotencyKey: nextKey(),
    },
    "s_lead",
  );
  const pManualView = await call("work_get", { workId: pManual.workId });
  expect(pManualView.rule.data.autoDispatch).toBe(false);
  expect(pManualView.steps[0].current).toBeUndefined();

  // Preview includes resolved completionPolicy and invalidates if Room Auto preset changes before start
  const prev = await call(
    "work_preview",
    { roomId, assignee: "s_builder", objective: "Preview policy check", effect: "local", requiredItems: ["out"] },
    "user",
  );
  expect(prev.completionPolicy).toBe("delivery");
  const acc1 = await ownerApi(`/api/rooms/${roomId}/access`);
  expect(acc1.auto.affectedActiveWorkCount).toBeGreaterThanOrEqual(1);
  await ownerApi("/api/access/work", {
    mode: "auto_preset",
    roomId,
    enabled: false,
    expectedRevision: acc1.revision,
    idempotencyKey: nextKey("auto-off"),
  });
  await expect(
    call(
      "work_start",
      { roomId, assignee: "s_builder", objective: "Preview policy check", effect: "local", requiredItems: ["out"], preview: prev.preview, idempotencyKey: nextKey() },
      "user",
    ),
  ).rejects.toThrow("preview_changed");
});
