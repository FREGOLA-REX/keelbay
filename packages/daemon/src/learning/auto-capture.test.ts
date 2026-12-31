import { expect, it } from "vitest";
import { defaultModelBindings } from "../modules/learning/model-roles.js";
import type { MemoryMaintainer } from "../modules/learning/memory-maintainer.js";
import type { Registry } from "../modules/learning/registry.js";
import {
  builder,
  call,
  configure,
  decide,
  overview,
  query,
  roomId,
  rt,
} from "../../__tests__/fixtures/learning.js";

function reg() {
  return rt.modules.service<Registry>("learning")!;
}

function maintainer() {
  return rt.modules.service<MemoryMaintainer>("memory")!;
}

async function waitJobsSettled() {
  for (let round = 0; round < 8; round++) {
    rt.modules.lastForeground = 0;
    await rt.modules.tick();
    for (let i = 0; i < 40; i++) {
      const jobs = (await overview()).jobs as { state: string }[];
      if (jobs.every((j) => j.state !== "queued" && j.state !== "running")) break;
      await new Promise((r) => setTimeout(r, 5));
    }
  }
}

it("auto-captures DM, Project, Room, and Native turns via durable watermarks with RAQS tiered admission, anti-revival, opt-out, and auto-maintenance", async () => {
  const bindings = defaultModelBindings({ codex: false, antigravity: true })!;
  const llmCalls: { role: string; originals: string[]; versions: number }[] = [];
  let forceScope: "workspace" | undefined;
  let forceKind: "decision" | "usercard" | "fact" = "decision";
  let forceTopic = "settlement-rule";

  (reg().runtime as any).execute = async ({ route, prompt, authorize }: any) => {
    authorize("acct_auto");
    const payload = JSON.parse(prompt.split("\n").at(-1)!);
    const isMaint = prompt.includes("Audit the existing memories");
    llmCalls.push({
      role: isMaint ? "memory_maintenance" : "memory_backfill",
      originals: (payload.originals ?? []).map((o: any) => o.text),
      versions: (payload.versions ?? []).length,
    });
    if (isMaint) {
      return {
        provider: route.provider,
        model: route.model,
        effort: route.effort,
        session: "s_m_" + llmCalls.length,
        text: JSON.stringify({ suggestions: [] }),
        usage: { input: 60, output: 10 },
      };
    }
    const entries = (payload.originals as { source: string; text: string }[]).map((o, idx) => ({
      kind: forceKind,
      topic: forceTopic + (payload.originals.length > 1 ? `-${idx + 1}` : ""),
      source: o.source,
      quote: o.text,
      ...(forceScope ? { scope: forceScope } : {}),
    }));
    return {
      provider: route.provider,
      model: route.model,
      effort: route.effort,
      session: "s_bf_" + llmCalls.length,
      text: JSON.stringify({ entries }),
      usage: { input: 80, output: 40 },
    };
  };

  // Pre-capture message while autoCapture is OFF must NOT be retroactively swept later!
  const dm = rt.bus.ensureDirectConversation(builder);
  await rt.bus.send({
    conversationId: dm.id,
    senderId: "user",
    source: "user",
    target: { kind: "participant", id: "p_builder" },
    text: "Historical message before autoCapture enabled.",
    idempotencyKey: "pre-auto-1",
  });

  await configure({
    enabled: ["memory"],
    autoCapture: true,
    sessionInheritance: true,
    backfill: "on",
    maintenance: "on",
    dailySteps: 200,
    idleSeconds: 1,
    models: { bindings, dailyCalls: 100, perRoot: 20, timeoutSeconds: 60 },
  });

  // Flush immediately: pre-capture historical message must NOT trigger any LLM call!
  maintainer().autoCapture.flush(true);
  await waitJobsSettled();
  expect(llmCalls).toHaveLength(0);

  // 1) Low-risk DM (session scope) additive decision -> ZERO sync LLM call on send; auto-activates after flush!
  forceKind = "decision";
  forceTopic = "dm-precision";
  forceScope = undefined;
  await rt.bus.send({
    conversationId: dm.id,
    senderId: "user",
    source: "user",
    target: { kind: "participant", id: "p_builder" },
    text: "Always format monetary outputs to 4 decimal places in DM drafts.",
    idempotencyKey: "dm-low-1",
  });
  // Synchronous send must make 0 LLM calls!
  expect(llmCalls).toHaveLength(0);

  // Agent output & reader session must NEVER be captured!
  await rt.bus.send({
    conversationId: dm.id,
    senderId: "p_builder",
    source: "agent",
    target: { kind: "room", id: dm.id },
    text: "Agent reply should never be captured as user memory.",
    idempotencyKey: "dm-agent-1",
  });
  rt.bus.registerSession({
    session: {
      id: "s_reader_guest",
      alias: "guest",
      provider: "reader",
      harness: "mcp",
      host: "external",
      nativeIdentity: "reader-guest-1",
      displayName: "Guest Reader",
      communicationEnabled: true,
    },
  });
  const guestDm = rt.bus.ensureDirectConversation("s_reader_guest");
  await rt.bus.send({
    conversationId: guestDm.id,
    senderId: "user",
    source: "user",
    target: { kind: "room", id: guestDm.id },
    text: "Reader guest note must never be captured.",
    idempotencyKey: "guest-dm-1",
  });

  maintainer().autoCapture.flush(true);
  await waitJobsSettled();
  expect(llmCalls).toHaveLength(1);
  expect(llmCalls[0]!.originals).toEqual(["Always format monetary outputs to 4 decimal places in DM drafts."]);

  const afterLow = await overview();
  const autoMem = afterLow.versions.find((v: any) => v.topic === "dm-precision");
  expect(autoMem).toBeTruthy();
  expect(autoMem.status).toBe("current");
  expect(autoMem.active).toBe(true);
  expect(autoMem.admission).toBe("auto");
  expect(autoMem.scope).toEqual({ kind: "session", id: builder });
  // Immediately searchable in DM!
  const foundDm = await query(builder, { query: "monetary outputs" });
  expect(foundDm.map((x: any) => x.version)).toContain(autoMem.id);
  expect(foundDm[0].adoption).toBe("auto");

  // 2) High-risk same-scope overwrite/conflict in DM -> HARD-GATED to pending candidate!
  await rt.bus.send({
    conversationId: dm.id,
    senderId: "user",
    source: "user",
    target: { kind: "participant", id: "p_builder" },
    text: "Actually format monetary outputs to 2 decimal places in DM drafts.",
    idempotencyKey: "dm-conflict-1",
  });
  maintainer().autoCapture.flush(true);
  await waitJobsSettled();
  const conflictCand = (await overview()).versions.find(
    (v: any) => v.topic === "dm-precision" && v.status === "candidate",
  );
  expect(conflictCand).toBeTruthy();
  expect(conflictCand.active).toBe(false);
  expect(conflictCand.confirmationReason).toBe("updates_existing_memory");

  // 3) High-risk workspace scope -> HARD-GATED to pending candidate!
  forceTopic = "global-audit";
  forceScope = "workspace";
  await rt.bus.send({
    conversationId: dm.id,
    senderId: "user",
    source: "user",
    target: { kind: "participant", id: "p_builder" },
    text: "Every workspace deliverable must carry an explicit audit trail.",
    idempotencyKey: "dm-ws-1",
  });
  maintainer().autoCapture.flush(true);
  await waitJobsSettled();
  const wsCand = (await overview()).versions.find((v: any) => v.topic === "global-audit");
  expect(wsCand.status).toBe("candidate");
  expect(wsCand.confirmationReason).toBe("workspace_scope");

  // 4) High-risk multi-member shared room -> HARD-GATED to pending candidate!
  forceScope = undefined;
  forceTopic = "shared-room-rule";
  await rt.bus.send({
    conversationId: roomId,
    senderId: "user",
    source: "user",
    target: { kind: "room", id: roomId },
    text: "All team PRs in this room require two reviewers.",
    idempotencyKey: "room-shared-1",
  });
  maintainer().autoCapture.flush(true);
  await waitJobsSettled();
  const roomCand = (await overview()).versions.find((v: any) => v.topic === "shared-room-rule");
  expect(roomCand.status).toBe("candidate");
  expect(roomCand.scope).toEqual({ kind: "room", id: roomId });
  expect(roomCand.confirmationReason).toBe("shared_room_scope");

  // 5) High-risk UserCard -> HARD-GATED to pending candidate!
  forceKind = "usercard";
  forceTopic = "usercard";
  await rt.bus.send({
    conversationId: dm.id,
    senderId: "user",
    source: "user",
    target: { kind: "participant", id: "p_builder" },
    text: "Prefer bullet points over long paragraphs in all summaries.",
    idempotencyKey: "dm-uc-1",
  });
  maintainer().autoCapture.flush(true);
  await waitJobsSettled();
  const ucCand = (await overview()).versions.find((v: any) => v.kind === "usercard");
  expect(ucCand.status).toBe("candidate");
  expect(ucCand.confirmationReason).toBe("usercard_change");

  // 6) One-click forget (withdraw) auto-admitted memory -> anti-revival blocks re-extraction!
  await decide(autoMem.id, "withdraw");
  expect(await query(builder, { query: "monetary outputs" })).toEqual([]);
  forceKind = "decision";
  forceTopic = "dm-precision";
  await rt.bus.send({
    conversationId: dm.id,
    senderId: "user",
    source: "user",
    target: { kind: "participant", id: "p_builder" },
    text: "Always format monetary outputs to 4 decimal places in DM drafts.",
    idempotencyKey: "dm-revive-attempt",
  });
  maintainer().autoCapture.flush(true);
  await waitJobsSettled();
  // Must NOT resurrect an active or candidate version!
  const revived = (await overview()).versions.filter(
    (v: any) =>
      v.topic === "dm-precision" &&
      v.content === "Always format monetary outputs to 4 decimal places in DM drafts." &&
      v.status !== "withdrawn",
  );
  expect(revived).toEqual([]);

  // 7) Per-scope opt-out (`captureDisabledScopes`) skips opted-out room completely!
  const callsBeforeOptOut = llmCalls.length;
  const revOpt = (await overview()).policy.revision;
  await call("learning_configure", {
    expectedRevision: revOpt,
    enabled: ["memory"],
    autoCapture: true,
    captureDisabledScopes: [`room:${roomId}`],
    backfill: "on",
    maintenance: "on",
    dailySteps: 200,
    idleSeconds: 1,
    paused: false,
  });
  await rt.bus.send({
    conversationId: roomId,
    senderId: "user",
    source: "user",
    target: { kind: "room", id: roomId },
    text: "Opted-out room rule must never trigger memory capture.",
    idempotencyKey: "room-opted-out-1",
  });
  maintainer().autoCapture.flush(true);
  await waitJobsSettled();
  expect(llmCalls.length).toBe(callsBeforeOptOut);

  // 8) Auto-maintenance triggers automatically when 3 low-risk memories are admitted!
  forceKind = "fact";
  for (const [idx, [topic, txt]] of [
    ["fact-alpha", "Alpha service listens on port 9101 in staging."],
    ["fact-beta", "Beta warehouse sync runs at 03:00 UTC daily."],
  ].entries()) {
    forceTopic = topic;
    await rt.bus.send({
      conversationId: dm.id,
      senderId: "user",
      source: "user",
      target: { kind: "participant", id: "p_builder" },
      text: txt,
      idempotencyKey: "dm-maint-auto-" + idx,
    });
    maintainer().autoCapture.flush(true);
    await waitJobsSettled();
  }
  // 1 (dm-precision) + 2 (fact-alpha, fact-beta) = 3 admitted -> auto-maintenance scheduled!
  expect(llmCalls.some((c) => c.role === "memory_maintenance")).toBe(true);

  // 9) Regression: a multi-member room linked to a project MUST STILL gate both shared-room
  //    and workspace-requested memories (never silently auto-admit into a multi-member project)!
  await call("learning_configure", {
    expectedRevision: (await overview()).policy.revision,
    enabled: ["memory"],
    autoCapture: true,
    captureDisabledScopes: [],
    backfill: "on",
    maintenance: "on",
    dailySteps: 200,
    idleSeconds: 1,
    paused: false,
  });
  await call("project_set", { title: "Shared Team Project", sources: [roomId] });
  forceKind = "decision";
  forceTopic = "shared-proj-ws";
  forceScope = "workspace";
  await rt.bus.send({
    conversationId: roomId,
    senderId: "user",
    source: "user",
    target: { kind: "room", id: roomId },
    text: "Global deployment freeze applies every Friday after 16:00 UTC.",
    idempotencyKey: "proj-room-ws-1",
  });
  maintainer().autoCapture.flush(true);
  await waitJobsSettled();
  const projWsCand = (await overview()).versions.find((v: any) => v.topic === "shared-proj-ws");
  expect(projWsCand).toBeTruthy();
  expect(projWsCand.status).toBe("candidate");
  expect(projWsCand.active).toBe(false);
  expect(projWsCand.confirmationReason).toBe("workspace_scope");

  forceTopic = "shared-proj-room";
  forceScope = undefined;
  await rt.bus.send({
    conversationId: roomId,
    senderId: "user",
    source: "user",
    target: { kind: "room", id: roomId },
    text: "Shared project room staging resets run every Sunday night.",
    idempotencyKey: "proj-room-shared-1",
  });
  maintainer().autoCapture.flush(true);
  await waitJobsSettled();
  const projRoomCand = (await overview()).versions.find((v: any) => v.topic === "shared-proj-room");
  expect(projRoomCand).toBeTruthy();
  expect(projRoomCand.status).toBe("candidate");
  expect(projRoomCand.active).toBe(false);
  expect(projRoomCand.confirmationReason).toBe("shared_room_scope");
});
