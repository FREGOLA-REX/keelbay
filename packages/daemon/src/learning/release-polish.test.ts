import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import {
  bootstrapIntelligence,
  formatStartupReadiness,
  isIntelligenceDisabled,
  PRODUCTION_DEFAULTS,
  probeLocalCapabilities,
} from "../bootstrap.js";
import { defaultModelBindings } from "../modules/learning/model-roles.js";
import { semanticPlugin } from "../modules/semantic.js";
import { research } from "../modules/learning/diagnosis.js";
import {
  builder,
  reviewer,
  call,
  configure,
  decide,
  def,
  get,
  grant,
  lead,
  overview,
  propose,
  query,
  restart,
  roomId,
  rt,
} from "../../__tests__/fixtures/learning.js";

it("auto-bootstraps full intelligence defaults cleanly and respects custom saved policies and --off flags", async () => {
  expect(isIntelligenceDisabled(["--off"], {})).toBe(true);
  expect(isIntelligenceDisabled([], { KEELBAY_DISABLE_INTELLIGENCE: "1" })).toBe(true);
  expect(isIntelligenceDisabled(["--no-open"], {})).toBe(false);

  expect(defaultModelBindings({ codex: true, antigravity: true })?.learning_study?.model).toBe("gpt-5.4");
  expect(defaultModelBindings({ codex: true, antigravity: true })?.replay_judge?.model).toBe("gemini-2.5-pro");
  expect(defaultModelBindings({ codex: false, antigravity: true })?.learning_study?.model).toBe("gemini-2.5-pro");
  expect(defaultModelBindings({ codex: false, antigravity: true })?.memory_backfill?.model).toBe("gemini-2.5-flash");
  expect(defaultModelBindings({ codex: true, antigravity: false })?.replay_judge?.model).toBe("gpt-5.4");
  expect(defaultModelBindings({ codex: false, antigravity: false })).toBeNull();

  // Probe read-only temp home with fake cache & auth
  const fakeHome = mkdtempSync(join(tmpdir(), "keelbay-probe-"));
  try {
    mkdirSync(join(fakeHome, ".gemini"), { recursive: true });
    const missing = await probeLocalCapabilities({
      home: fakeHome,
      env: { HOME: fakeHome, PATH: "" },
      platform: "darwin",
      codexBinary: async () => undefined,
      antigravityBinary: async () => "/usr/bin/true",
      checkPythonMlx: async () => false,
    });
    expect(missing.hosts).toEqual({ codex: false, antigravity: true });
    expect(missing.semantic.ready).toBe(false);
    expect(missing.semantic.reason).toBe("missing_model_cache");
    expect(formatStartupReadiness(false, missing)).toContain("antigravity");

    const cacheDir = join(fakeHome, ".cache", "keelbay", "semantic");
    mkdirSync(join(cacheDir, "jina", "jina-embeddings-v5-text-small-retrieval-mlx", "781222631dc5a740773506791637e47a65f3157c"), { recursive: true });
    mkdirSync(join(cacheDir, "jina", "jina-reranker-v3.5-mlx", "3dd4ac901ccdcac85abe3815df0a0aaaf44e4a21"), { recursive: true });
    writeFileSync(join(cacheDir, "jina", "jina-embeddings-v5-text-small-retrieval-mlx", "781222631dc5a740773506791637e47a65f3157c", "model.safetensors"), "stub");
    writeFileSync(join(cacheDir, "jina", "jina-reranker-v3.5-mlx", "3dd4ac901ccdcac85abe3815df0a0aaaf44e4a21", "model.safetensors"), "stub");
    const fakeCodex = join(fakeHome, "codex-isolated");
    mkdirSync(fakeCodex, { recursive: true });
    writeFileSync(join(fakeCodex, "auth.json"), JSON.stringify({ tokens: { access_token: "tok", account_id: "acct" } }));
    const ready = await probeLocalCapabilities({
      home: fakeHome,
      env: {
        HOME: fakeHome,
        PATH: "",
        KEELBAY_ISOLATED_CODEX_HOME: fakeCodex,
        KEELBAY_SEMANTIC_PYTHON: "/bin/sh",
      },
      platform: "darwin",
      codexBinary: async () => "/usr/bin/true",
      antigravityBinary: async () => "/usr/bin/true",
      checkPythonMlx: async () => true,
    });
    expect(ready.hosts).toEqual({ codex: true, antigravity: true });
    expect(ready.semantic.ready).toBe(true);
    expect(ready.semantic.cacheDir).toBe(cacheDir);

    // Apply bootstrap to fresh runtime WITHOUT explicit outbound model authorization (revision 0 -> 1):
    // zero-cost local intelligence comes online, while outbound paid models await explicit owner approval!
    const first = bootstrapIntelligence(rt, ready);
    expect(first.applied).toBe(true);
    expect(first.pendingModelAuthorization).toBe(true);
    const pendingState = await overview();
    expect(pendingState.policy.enabled).toEqual(["memory", "individual", "team"]);
    expect(pendingState.policy.memoryOnRequest).toBe(false);
    expect(pendingState.policy.sessionInheritance).toBe(true);
    expect(pendingState.policy.backfill).toBe("on");
    expect(pendingState.policy.maintenance).toBe("on");
    expect(pendingState.policy.dailySteps).toBe(PRODUCTION_DEFAULTS.dailySteps);
    expect(pendingState.policy.idleSeconds).toBe(PRODUCTION_DEFAULTS.idleSeconds);
    expect(pendingState.policy.models).toBeNull();
    expect(pendingState.policy.evolutionPaused).toBe(false);
    expect(pendingState.readiness.hosts).toEqual({ codex: true, antigravity: true });
    expect(pendingState.readiness.pendingModelAuthorization).toBe(true);

    // Explicit owner authorization (`authorizeOutboundModels: true`) binds recommended outbound models cleanly (revision 1 -> 2)
    const authorized = bootstrapIntelligence(rt, ready, { authorizeOutboundModels: true });
    expect(authorized.applied).toBe(true);
    expect(authorized.pendingModelAuthorization).toBeFalsy();
    const state = await overview();
    expect(state.policy.models.dailyCalls).toBe(PRODUCTION_DEFAULTS.dailyCalls);
    expect(state.readiness.pendingModelAuthorization).toBe(false);

    // Owner customizes policy -> subsequent bootstrap must NOT overwrite it
    await call("learning_configure", {
      expectedRevision: state.policy.revision,
      enabled: ["memory"],
      dailySteps: 42,
      idleSeconds: 120,
      paused: false,
    });
    const second = bootstrapIntelligence(rt, ready);
    expect(second.applied).toBe(false);
    expect((await overview()).policy.enabled).toEqual(["memory"]);
    expect((await overview()).policy.dailySteps).toBe(42);
  } finally {
    rmSync(fakeHome, { recursive: true, force: true });
  }
});

it("decouples Memory lightweight debounce from long RSI idle window, respects evolutionPaused and immediate runs", async () => {
  let time = Date.now();
  vi.spyOn(Date, "now").mockImplementation(() => time);
  const bindings = defaultModelBindings({ codex: false, antigravity: true })!;
  await call("learning_configure", {
    expectedRevision: 0,
    enabled: ["memory", "individual", "team"],
    dailySteps: 500,
    idleSeconds: 90,
    paused: false,
    evolutionPaused: false,
    backfill: "on",
    maintenance: "on",
    models: { bindings, dailyCalls: 80, perRoot: 16, timeoutSeconds: 120 },
  });

  const executed: string[] = [];
  const bg = rt.modules.service<any>("learning").runtime;
  bg.execute = async ({ route, authorize }: any) => {
    authorize("test-acct");
    executed.push(route.model);
    if (route.model === "gemini-2.5-pro") {
      return {
        ...route,
        session: "s-" + executed.length,
        text: JSON.stringify({
          cause: "practice",
          finding: "Missed check",
          mechanism: "omission",
          hard: 2,
          align: 0,
          eff: 0,
          proc: 1,
          first: { ref: "S4", phase: "attempt-1/output/result", quote: "bad output" },
          counterevidence: [],
        }),
        usage: { input: 20, output: 10 },
      };
    }
    return { ...route, session: "s-" + executed.length, text: JSON.stringify({ entries: [] }), usage: { input: 10, output: 5 } };
  };

  // Queue a memory extract job AND an individual RSI assess job
  const memGrant = await grant(await def("Always validate decimals before billing."));
  const memJob = await call("memory_curate", { grants: [memGrant] });

  const { workId, attemptId } = await call("work_start", {
    roomId,
    assignee: builder,
    effect: "local",
    objective: "Compute refund",
    requiredItems: ["result"],
    idempotencyKey: "decouple-work",
  });
  const step = (await call("work_get", { workId }, builder)).steps[0];
  await call("work_submit", { ...step.submission.arguments, items: [{ name: "result", text: "bad output" }] }, builder);
  const fbGrant = await grant(await def("Include units in refund outputs."));
  const intent = { operation: "assess", trigger: "feedback", workId, attemptId, grants: [fbGrant] };
  const prev = await call("curator_preview", { intent });
  const rsiJob = await call("curator_run", { intent, preview: prev.preview });

  // Advance only 3s (< 90s RSI idle window, > 2s Memory debounce): Memory runs, RSI waits!
  time += 3_000;
  await rt.modules.tick();
  const mid = await overview();
  expect(mid.jobs.find((j: any) => j.id === memJob.id).state).toBe("finished");
  expect(mid.jobs.find((j: any) => j.id === rsiJob.id).state).toBe("queued");
  expect(mid.lanes.evolution.constraint.reason).toBe("foreground");
  expect(mid.lanes.memory.constraint).toBeUndefined();

  // Pause evolution only -> new memory job STILL runs, RSI stays paused
  await call("learning_configure", {
    expectedRevision: mid.policy.revision,
    enabled: ["memory", "individual", "team"],
    dailySteps: 500,
    idleSeconds: 90,
    paused: false,
    evolutionPaused: true,
    models: { bindings, dailyCalls: 80, perRoot: 16, timeoutSeconds: 120 },
  });
  const memGrant2 = await grant(await def("Keep receipts archived for 30 days."));
  const memJob2 = await call("memory_curate", { grants: [memGrant2] });
  time += 3_000;
  await rt.modules.tick();
  expect((await overview()).jobs.find((j: any) => j.id === memJob2.id).state).toBe("finished");
  expect((await overview()).lanes.evolution.paused).toBe(true);

  // Resume evolution and trigger explicit immediate RSI run -> skips 90s idle wait!
  const cur = await overview();
  await call("learning_configure", {
    expectedRevision: cur.policy.revision,
    enabled: ["memory", "individual", "team"],
    dailySteps: 500,
    idleSeconds: 90,
    paused: false,
    evolutionPaused: false,
    models: { bindings, dailyCalls: 80, perRoot: 16, timeoutSeconds: 120 },
  });
  const prev2 = await call("curator_preview", { intent });
  const immJob = await call("curator_run", { intent, preview: prev2.preview, immediate: true });
  // Zero idle time elapsed (foreground was just updated by curator_run!)
  await rt.modules.tick();
  await vi.waitFor(() => {
    expect(bg.job(immJob.id)?.state).toBe("finished");
  });
  expect(executed).toContain("gemini-2.5-pro");
});

it("allows owner-confirmed project -> workspace promotion after stripping local identifiers while preserving live revocation", async () => {
  await configure({ sessionInheritance: true });
  const project = await call("project_set", { title: "Acme Billing Portal", sources: [roomId] });
  const srcMsg = await def("In Acme Billing Portal, always format currency as ISO-4217 with 2 decimals.");
  const srcGrant = await grant(srcMsg, builder, true, { projectId: project.id });

  // Unpromoted workspace proposal from a project grant is still strictly blocked
  await expect(
    propose([srcGrant], { scope: { kind: "workspace" }, topic: "currency", content: "Format currency as ISO-4217 with 2 decimals." }),
  ).rejects.toThrow("project_boundary");

  const projMem = await propose([srcGrant], {
    scope: { kind: "project", id: project.id },
    topic: "currency",
    content: "In Acme Billing Portal, always format currency as ISO-4217 with 2 decimals.",
  });
  await decide(projMem.id);
  const adopted = await get(projMem.id);
  const pin = { assetId: adopted.assetId, version: adopted.id, hash: adopted.hash, expectedRevision: adopted.revision };

  // Rejects promotion if project title, project ID, room ID, or local filesystem path remains
  for (const badContent of [
    "In Acme Billing Portal, always use 2 decimals.",
    `Rule for ${project.id}: use 2 decimals.`,
    `Room ${roomId} requires 2 decimals.`,
    "See /home/alice/billing/spec.md for currency rules.",
  ]) {
    await expect(
      call("memory_promote", { pin, topic: "currency-format", content: badContent, reason: "Promote", confirmGeneral: true }),
    ).rejects.toThrow("project_local_identifier_detected");
  }

  // Clean general promotion succeeds and becomes visible in workspace across rooms
  const { promoted } = await call("memory_promote", {
    pin,
    topic: "currency-format",
    content: "Always format currency as ISO-4217 with 2 decimals.",
    reason: "Applies across all projects",
    confirmGeneral: true,
    retireSource: true,
  });
  expect(promoted.active).toBe(true);
  expect(promoted.scope).toEqual({ kind: "workspace" });
  expect(promoted.promotedFrom).toEqual({ version: projMem.id, projectId: project.id });
  expect((await get(projMem.id)).status).toBe("retired");

  const otherRoom = rt.bus.createRoom({ id: "room_other", title: "Other", createdBy: "user", wakeMode: "swarm" }).id;
  await rt.bus.joinRoom({ conversationId: otherRoom, participantId: "p_builder" });
  const hits = await query(builder, { roomId: otherRoom, query: "currency-format" });
  expect(hits.map((h: any) => h.version)).toEqual([promoted.id]);

  // Revoking the original project grant immediately revokes and redacts the promoted workspace memory!
  await call("context_revoke", { grantId: srcGrant });
  expect(await query(builder, { roomId: otherRoom, query: "currency-format" })).toEqual([]);
  expect((await get(promoted.id)).active).toBe(false);
  await rt.modules.tick();
  expect((await get(promoted.id)).redacted).toBe(true);
});

it("orthogonally splits sessionInheritance (memory + controlled same-room citation refs) from Agent Identity (personal skills)", async () => {
  await call("learning_configure", {
    expectedRevision: 0,
    enabled: ["memory", "individual"],
    sessionInheritance: true,
    dailySteps: 50,
    idleSeconds: 1,
    paused: false,
  });

  const project = await call("project_set", { title: "Alpha Project", sources: [roomId] });
  const roomMsg = await def("Room rule: always quote invoice numbers.");
  const roomGrant = await grant(roomMsg, builder);
  const wsGrant = await grant(await def("Workspace rule: use UTC ISO-8601 dates."), builder);
  const sessGrant = await grant(await def("Private session note: draft scratchpad."), builder);
  const projGrant = await grant(await def("Project rule: keep ledger precision 4."), builder, true, { projectId: project.id });

  const roomMem = await propose([roomGrant], { scope: { kind: "room", id: roomId }, topic: "invoices", content: "Always quote invoice numbers." });
  const wsMem = await propose([wsGrant], { scope: { kind: "workspace" }, topic: "timestamps", content: "Use UTC ISO-8601 dates." });
  const sessMem = await propose([sessGrant], { scope: { kind: "session", id: builder }, topic: "scratchpad", content: "Draft scratchpad." });
  const projMem = await propose([projGrant], { scope: { kind: "project", id: project.id }, topic: "precision", content: "Keep ledger precision 4." });
  const skill = await call("individual_propose", {
    scope: { kind: "room", id: roomId },
    topic: "invoice-skill",
    grants: [roomGrant],
    method: {
      kind: "skill",
      applies: "Invoice reconciliation",
      excludes: "Unrelated chat",
      instructions: "Always quote invoice numbers verbatim.",
      references: [{ title: "Invoice guide", body: "Always quote verbatim invoice IDs." }],
      rules: [{ id: "r1", principle: "Quote invoice numbers", except: "None", verify: "Check string", stop: "Missing number" }],
      verifier: { checks: [{ field: "invoice", format: "nonempty" }] },
    },
  });
  const mkCases = async (actor: string, tag: string) => {
    const ids: string[] = [];
    for (const [draftObj, expected, protect] of [
      [{ invoice: `INV-${tag}-100`, batch: tag }, "pass", true],
      [{ invoice: "", batch: `${tag}-empty` }, "flag", false],
      [{ invoice: "   ", batch: `${tag}-blank` }, "flag", false],
    ] as const) {
      const m = await def(JSON.stringify({ draft: JSON.stringify(draftObj), expected, protected: protect }));
      ids.push(await grant(m, actor));
    }
    return ids;
  };
  await call("individual_evaluate", { version: skill.id, hash: skill.hash, grants: await mkCases(builder, "B") });
  for (let i = 0; i < 3; i++) {
    rt.modules.lastForeground = 0;
    await rt.modules.tick();
  }
  for (const v of [roomMem, wsMem, sessMem, projMem, skill]) await decide(v.id);

  // Register a brand-new compatible session in room_dev, another session outside room_dev, and a read-only external reader
  rt.bus.registerSession({
    session: { id: "s_fresh", provider: "antigravity", harness: "cli", host: "terminal", nativeIdentity: "fresh-1", displayName: "Fresh", alias: "fresh", communicationEnabled: true },
    participantId: "p_fresh",
  });
  await rt.bus.joinRoom({ conversationId: roomId, participantId: "p_fresh" });

  rt.bus.registerSession({
    session: { id: "s_outsider", provider: "antigravity", harness: "cli", host: "terminal", nativeIdentity: "out-1", displayName: "Outsider", alias: "outsider", communicationEnabled: true },
    participantId: "p_outsider",
  });
  const otherRoom = rt.bus.createRoom({ id: "room_isolated", title: "Isolated", createdBy: "user", wakeMode: "swarm" }).id;
  await rt.bus.joinRoom({ conversationId: otherRoom, participantId: "p_outsider" });

  rt.bus.registerSession({
    session: { id: "s_guest", provider: "reader", harness: "mcp", host: "external", nativeIdentity: "guest-1", displayName: "Guest", alias: "guest", communicationEnabled: true },
    participantId: "p_guest",
  });
  await rt.bus.joinRoom({ conversationId: roomId, participantId: "p_guest" });

  // s_fresh inherits room, workspace, project memories AND receives its OWN controlled roomReference
  // (never builder's private grant handle!) so it can verify same-room originals via keelbay_read.
  const freshRoomHits = await query("s_fresh", { roomId, query: "invoices" });
  expect(freshRoomHits.map((e: any) => e.version)).toEqual([roomMem.id]);
  expect(freshRoomHits[0].refs).toHaveLength(1);
  expect(freshRoomHits[0].refs[0]).not.toContain(roomGrant);
  const verifiedOrig = await call("read", { ref: freshRoomHits[0].refs[0] }, "s_fresh");
  expect(verifiedOrig.text).toBe("Room rule: always quote invoice numbers.");

  const freshWsHits = await query("s_fresh", { roomId, query: "timestamps" });
  expect(freshWsHits.map((e: any) => e.version)).toEqual([wsMem.id]);
  expect(freshWsHits[0].refs).toEqual([]); // workspace rules NEVER derive cross-room original refs

  expect((await query("s_fresh", { projectId: project.id, query: "precision" })).map((e: any) => e.version)).toEqual([projMem.id]);

  // Orthogonal separation: sessionInheritance NEVER auto-inherits personal individual skills/playbooks!
  const freshSkillsBeforeAgent = (await call("individual_assets", { roomId, query: "invoice" }, "s_fresh")).entries;
  expect(freshSkillsBeforeAgent).toEqual([]);

  // Automatic work_get supplies inherited memories to s_fresh, but NOT builder's private skill
  const { workId } = await call("work_start", {
    roomId,
    assignee: "s_fresh",
    effect: "local",
    objective: "Verify invoices, invoice reconciliation, and timestamps",
    requiredItems: ["result"],
    idempotencyKey: "fresh-work",
  });
  const freshWork = (await call("work_get", { workId }, "s_fresh")).steps[0];
  expect(freshWork.resources.map((r: any) => r.version)).toEqual(expect.arrayContaining([roomMem.id, wsMem.id]));
  expect(freshWork.resources.map((r: any) => r.version)).not.toContain(skill.id);

  // Carrying personal skill to s_fresh works explicitly via Agent Identity!
  const freshRoomGrant = await grant(roomMsg, "s_fresh");
  expect(freshRoomGrant).toBeTruthy();
  const createOp = {
    action: "create",
    name: "Invoice Specialist",
    sessionId: builder,
    epoch: 1,
    versions: [skill.id],
  };
  const createPrev = await call("agent_preview", { operation: createOp });
  const agentCreated = await call("agent_apply", { operation: createOp, preview: createPrev.preview });
  const followOp = {
    action: "follow",
    agentId: agentCreated.agentId,
    expectedRevision: agentCreated.revision,
    sessionId: "s_fresh",
    epoch: 1,
  };
  const followPrev = await call("agent_preview", { operation: followOp });
  // rsi-check: cross-host follow holds skill at `recheck` until verified on s_fresh!
  expect(followPrev.targets[0].entries[0].status).toBe("recheck");
  await call("agent_apply", { operation: followOp, preview: followPrev.preview });
  expect((await call("individual_assets", { roomId, query: "invoice" }, "s_fresh")).entries).toEqual([]);
  await call("agent_recheck", { sessionId: "s_fresh", epoch: 1, version: skill.id, cases: await mkCases("s_fresh", "F") });
  for (let i = 0; i < 3; i++) {
    rt.modules.lastForeground = 0;
    await rt.modules.tick();
  }
  const followPrev2 = await call("agent_preview", { operation: followOp });
  expect(followPrev2.targets[0].entries[0].status).toBe("available");
  await call("agent_apply", { operation: followOp, preview: followPrev2.preview });
  const freshSkillsViaAgent = (await call("individual_assets", { roomId, query: "invoice" }, "s_fresh")).entries;
  expect(freshSkillsViaAgent.map((e: any) => e.version)).toEqual([skill.id]);

  // Strict boundaries: session-private NEVER leaks, outsider NEVER sees room_dev or Alpha Project, guest reader NEVER inherits!
  expect(await query("s_fresh", { query: "scratchpad" })).toEqual([]);
  expect(await query("s_outsider", { roomId: otherRoom, query: "invoices" })).toEqual([]);
  expect(await query("s_outsider", { projectId: project.id, query: "precision" })).toEqual([]);
  const outsiderWs = await query("s_outsider", { roomId: otherRoom, query: "timestamps" });
  expect(outsiderWs).toHaveLength(1);
  expect(outsiderWs[0].refs).toEqual([]); // outsider gets ZERO original refs from room_dev!
  expect(await query("s_guest", { roomId, query: "invoices" })).toEqual([]);
  expect(await query("s_guest", { roomId, query: "timestamps" })).toEqual([]);

  // Overview approval/active cards expose exact inheritedReaders impact preview (memories only, never individual skills)!
  const ovInherit = await overview();
  const roomMeta = ovInherit.versions.find((x: any) => x.id === roomMem.id);
  const wsMeta = ovInherit.versions.find((x: any) => x.id === wsMem.id);
  const sessMeta = ovInherit.versions.find((x: any) => x.id === sessMem.id);
  const skillMeta = ovInherit.versions.find((x: any) => x.id === skill.id);
  expect(roomMeta.inheritedReaders).toContain("s_fresh");
  expect(roomMeta.inheritedReaders).not.toContain("s_outsider");
  expect(roomMeta.inheritedReaders).not.toContain("s_guest");
  expect(wsMeta.inheritedReaders).toContain("s_fresh");
  expect(wsMeta.inheritedReaders).toContain("s_outsider");
  expect(wsMeta.inheritedReaders).not.toContain("s_guest");
  expect(sessMeta.inheritedReaders).toBeUndefined();
  expect(skillMeta.inheritedReaders).toBeUndefined();

  // Instant revocation penetration: revoking roomGrant cuts off s_fresh immediately
  await call("context_revoke", { grantId: roomGrant });
  expect(await query("s_fresh", { roomId, query: "invoices" })).toEqual([]);
  expect((await call("individual_assets", { roomId, query: "invoice" }, "s_fresh")).entries).toEqual([]);
  restart();
  expect(await query("s_fresh", { roomId, query: "invoices" })).toEqual([]);

  // Toggling sessionInheritance=false restores strict per-reader pinning
  const cur = await overview();
  await call("learning_configure", {
    expectedRevision: cur.policy.revision,
    enabled: ["memory", "individual"],
    sessionInheritance: false,
    dailySteps: 50,
    idleSeconds: 1,
    paused: false,
  });
  expect(await query("s_fresh", { roomId, query: "timestamps" })).toEqual([]);
  expect(await query(lead, { roomId, query: "timestamps" })).toEqual([]);
  expect(await query(builder, { roomId, query: "timestamps" })).toHaveLength(1);
  const ovNoInherit = await overview();
  expect(ovNoInherit.versions.find((x: any) => x.id === wsMem.id).inheritedReaders).toBeUndefined();
});

it("includes whole-package consolidation and anti-bloat guidance in diagnosis.research only when revising a baseline", () => {
  const sampleRecords = [{ ref: "S1", phase: "attempt-1/output/result", text: "bad", version: "v1" }];
  const sampleLoss = [{
    hard: 2, align: 0, eff: 0, proc: 0, cause: "practice" as const, mechanism: "m", finding: "f",
    first: { ref: "S1", phase: "attempt-1/output/result", quote: "bad" }, counterevidence: [],
  }];
  const fresh = research(sampleRecords, sampleLoss);
  expect(fresh.prompt).not.toContain("When revising an existing baseline");
  const revision = research(sampleRecords, sampleLoss, {
    kind: "skill",
    applies: "JS",
    excludes: "none",
    instructions: "do",
    rules: [{ id: "r1", principle: "p", except: "e", verify: "v", stop: "s" }],
    references: [{ title: "t", body: "b" }],
  });
  expect(revision.prompt).toContain("When revising an existing baseline");
  expect(revision.prompt).toContain("whole-package refactor");
  expect(revision.prompt).toContain("does not bloat beyond the baseline");
});

it("pins standing decisions/pitfalls, wires semantic channels into automatic supply, enriches episodes and grouped unified search", async () => {
  // Mount a deterministic semantic channel stub so we verify real semantic automatic supply & default-ranked search.
  rt.modules.mount(
    semanticPlugin({
      revision: "test-semantic/v1",
      vectors: (q, texts) =>
        texts.map((t) =>
          q.toLowerCase().includes("foreign exchange") && t.includes("外币汇率") ? 0.85 : 0,
        ),
      rerank: (q, texts) =>
        texts.map((t) =>
          q.toLowerCase().includes("foreign exchange") && t.includes("外币汇率") ? 0.92 : 0,
        ),
    }),
  );
  await configure({ enabled: ["memory", "individual"], semantic: true });

  const standingDecision = await propose([await grant(await def("All reports must state currency ISO codes."))], {
    topic: "reporting-currency",
    kind: "decision",
    content: "All reports must state currency ISO codes.",
  });
  await decide(standingDecision.id);

  const standingPitfall = await propose([await grant(await def("Never parse decimal amounts with parseInt."))], {
    topic: "decimal-pitfall",
    kind: "pitfall",
    content: "Never parse decimal amounts with parseInt.",
  });
  await decide(standingPitfall.id);

  const idBound = await propose([await grant(await def("A17 special waiver"))], {
    topic: "A17",
    kind: "decision",
    content: "A17 special waiver only",
  });
  await decide(idBound.id);

  const crossLangFact = await propose([await grant(await def("外币汇率按当日中间价四舍五入保留两位小数"))], {
    topic: "外币结算口径",
    kind: "fact",
    content: "外币汇率按当日中间价四舍五入保留两位小数",
  });
  await decide(crossLangFact.id);

  // Unrelated English query with 0 lexical overlap:
  // - standing pitfall & decision are PINNED automatically
  // - cross-lingual fact is retrieved via MLX/semantic automatic supply
  // - identifier-bound A17 is NOT supplied on A170
  const work = await call("work_start", {
    roomId,
    assignee: builder,
    objective: "Compute foreign exchange ledger for A170",
    requiredItems: ["report"],
    effect: "local",
    idempotencyKey: "stage11-auto",
  });
  const step = (await call("work_get", { workId: work.workId }, builder)).steps[0];
  const ids = step.resources.map((r: any) => r.version);
  expect(ids).toContain(standingPitfall.id);
  expect(ids).toContain(standingDecision.id);
  expect(ids).toContain(crossLangFact.id);
  expect(ids).not.toContain(idBound.id);

  // Default natural-language memory_search (without passing ranked: true) uses semantic ranking
  const memSearch = await call("memory_search", { roomId, query: "foreign exchange rate rule" }, builder);
  expect(memSearch.ranking?.semantic?.status).toBe("applied");
  expect(memSearch.entries.map((e: any) => e.version)).toContain(crossLangFact.id);

  // Default natural-language keelbay_search (without passing ranked: true) uses semantic ranking
  const msgSearch = await call("search", { roomId, query: "foreign exchange rate rule" }, builder);
  expect(msgSearch.ranking?.semantic?.status).toBe("applied");
  expect(msgSearch.matches.some((m: any) => m.text.includes("外币汇率"))).toBe(true);

  // Submit deliverable and redo so episode indexes deliverable summary + redo reason, accessible to authorized builder but isolated from reviewer
  await call(
    "work_submit",
    {
      workId: work.workId,
      attemptId: work.attemptId,
      items: [{ name: "report", text: "FX ledger finalized with EUR/USD ISO currency tags." }],
      idempotencyKey: "stage11-sub1",
    },
    builder,
  );
  const epBuilder = await call("work_episodes", { roomId, query: "EUR/USD ISO currency" }, builder);
  expect(epBuilder.episodes).toHaveLength(1);
  expect(epBuilder.episodes[0].stages[0].outputs[0].summary).toContain("EUR/USD ISO currency tags");
  // Reviewer did not participate in this work -> must not see builder's episode
  const epReviewer = await call("work_episodes", { roomId, query: "EUR/USD ISO currency" }, reviewer);
  expect(epReviewer.episodes).toEqual([]);

  // Unified grouped search returns messages, memories, and episodes together under strict authorization
  const unified = await call("unified_search", { roomId, query: "foreign exchange ledger" }, builder);
  expect(unified.groups.messages.length).toBeGreaterThan(0);
  expect(unified.groups.memories.map((m: any) => m.version)).toContain(crossLangFact.id);
  expect(unified.groups.episodes.length).toBeGreaterThan(0);
});
