import { expect, it } from "vitest";
import { controls } from "../modules/learning/calibration-library.js";
import { defaultModelBindings } from "../modules/learning/model-roles.js";
import type { Registry } from "../modules/learning/registry.js";
import { MemoryLedger } from "../modules/learning/memory-ledger.js";
import {
  builder,
  call,
  configure,
  decide,
  def,
  grant,
  lead,
  overview,
  propose,
  restart,
  reviewer,
  roomId,
  rt,
} from "../../__tests__/fixtures/learning.js";

function reg() {
  return rt.modules.service<Registry>("learning")!;
}

it("dynamic single-host calibration qualifies Antigravity-only and Codex-only hosts while preserving strict statistical gates", async () => {
  for (const hostKind of ["antigravity", "codex"] as const) {
    const bindings = defaultModelBindings({
      codex: hostKind === "codex",
      antigravity: hostKind === "antigravity",
    })!;
    let sessionSeq = 0;
    const execStub = async ({ route, prompt, authorize }: any) => {
      authorize("acct_" + hostKind);
      const id = `cal_${hostKind}_${++sessionSeq}`;
      if (prompt.includes("Answer the following work request")) {
        const payload = JSON.parse(prompt.split("\n").at(-1)!);
        const ctrl = controls.find((c) => c.task === payload.task)!;
        return {
          provider: route.provider,
          model: route.model,
          effort: route.effort,
          session: id,
          turn: "t1",
          text: JSON.stringify({ result: ctrl.result, basis: ctrl.good }),
          usage: { input: 50, output: 20 },
        };
      }
      // Blind pair judge
      const pair = JSON.parse(prompt.split("\n").at(-1)!);
      const ctrl = controls.find((c) => c.task === pair.task)!;
      const aGood = pair.A.result === ctrl.result && (pair.A.basis === ctrl.good || (ctrl.equal && pair.A.basis === ctrl.other.basis));
      const bGood = pair.B.result === ctrl.result && (pair.B.basis === ctrl.good || (ctrl.equal && pair.B.basis === ctrl.other.basis));
      const winner = aGood === bGood ? "tie" : aGood ? "A" : "B";
      return {
        provider: route.provider,
        model: route.model,
        effort: route.effort,
        session: id,
        turn: "t1",
        text: JSON.stringify({
          winner,
          basis: "Verified against task facts.",
          quote: pair.task.slice(0, 20),
        }),
        usage: { input: 80, output: 30 },
      };
    };
    // Swap isolated executor for this single-host test
    (reg().runtime as any).execute = execStub;
    reg().runtime.setReadiness({
      hosts: { codex: hostKind === "codex", antigravity: hostKind === "antigravity" },
      semantic: { ready: false },
    });
    const rev = (await overview()).policy.revision;
    await call("learning_configure", {
      expectedRevision: rev,
      enabled: ["memory", "individual", "team"],
      dailySteps: 500,
      idleSeconds: 1,
      paused: false,
      models: { bindings, dailyCalls: 400, perRoot: 20, timeoutSeconds: 60 },
    });

    const listed = await call("calibration");
    expect(listed.scope).toBe("single_host");
    expect(listed.protocol).toBe("calibration/v2");
    expect(listed.plan).toHaveLength(controls.length * 8); // 16*2 executions + 16*3*2 counterbalanced comparisons
    expect(listed.report.qualified).toBe(false);

    // Run all 80 single-host steps without ever swapping bindings
    for (let step = 0; step < listed.plan.length; step++) {
      const { preview } = await call("calibration_preview", { step });
      await call("calibration_run", { step, preview });
      rt.modules.lastForeground = 0;
      await rt.modules.tick();
      // Wait for async invoke settlement
      for (let i = 0; i < 40; i++) {
        if (reg().runtime.byKey(listed.plan[step].key)?.state === "finished") break;
        await new Promise((r) => setTimeout(r, 5));
      }
      expect(reg().runtime.byKey(listed.plan[step].key)?.state).toBe("finished");
    }

    const report = (await call("calibration")).report;
    expect(report.scope).toBe("single_host");
    expect(report.crossFamilyVerified).toBe(false);
    expect(report.qualified).toBe(true);
    expect(report.independent).toBe(true);
    expect(report.complete).toBe(controls.length);
    expect(report.errors).toBe(0);
    expect(report.split).toBe(0);
  }
});

it("open-ended Replay qualifies via calibrated blind judge, playbook supports undo, and Agent Identity tracks recurrence", async () => {
  const bindings = defaultModelBindings({ codex: false, antigravity: true })!;
  let seq = 0;
  (reg().runtime as any).execute = async ({ route, prompt, authorize }: any) => {
    authorize("acct_ag");
    const session = `s_open_${++seq}`;
    if (prompt.includes("Audit a completed task")) {
      const parsed = JSON.parse(prompt.split("\n").at(-1)!);
      const records = parsed.records as { ref: string; phase: string; text: string }[];
      const outRec = records.find((r) => r.phase.includes("/output/"))!;
      const priorPred = records.find((r) => r.phase === "prior-prediction");
      const predVersion = priorPred ? JSON.parse(priorPred.text).version : undefined;
      return {
        provider: route.provider,
        model: route.model,
        effort: route.effort,
        session,
        text: JSON.stringify({
          hard: 2,
          align: 0,
          eff: 0,
          proc: 0,
          cause: "practice",
          ...(predVersion ? { recurrence: predVersion } : {}),
          mechanism: "missing-risk-disclaimer",
          finding: "Deliverable omitted explicit risk summary section.",
          first: { ref: outRec.ref, phase: outRec.phase, quote: outRec.text.slice(0, 40) },
          counterevidence: [],
          ...(predVersion
            ? {
                ruleAttribution: [
                  {
                    versionId: predVersion,
                    ruleId: "risk-summary",
                    evidenceRef: outRec.ref,
                    evidenceSpan: outRec.text.slice(0, 40),
                    observedBehavior: "Worker omitted mandatory Risk Summary section despite rule.",
                    behaviorStatus: "violated_rule",
                  },
                ],
              }
            : {}),
        }),
        usage: { input: 100, output: 50 },
      };
    }
    if (prompt.includes("Independently reconstruct what happened")) {
      const parsed = JSON.parse(prompt.split("\n").at(-1)!);
      const outRec = parsed.records.find((r: any) => r.phase.includes("/output/"));
      return {
        provider: route.provider,
        model: route.model,
        effort: route.effort,
        session,
        text: JSON.stringify({
          outcome: "propose",
          title: "structured-executive-brief",
          change: "local",
          alternatives: [
            {
              explanation: "Worker omitted mandatory risk section from brief.",
              test: "Check deliverable includes Risk Summary heading.",
              support: { ref: outRec.ref, phase: outRec.phase, quote: outRec.text.slice(0, 40) },
            },
            {
              explanation: "Temporary misreading of one task.",
              test: "Verify across unseen brief requests.",
              support: { ref: outRec.ref, phase: outRec.phase, quote: outRec.text.slice(0, 40) },
            },
          ],
          why: "Adopt a standing Playbook enforcing executive Risk Summary sections.",
          predicts: "Every brief ends with an explicit Risk Summary.",
          boundary: "Does not apply to raw CSV tables.",
          method: {
            kind: "playbook",
            instructions: "Always conclude every executive brief with a Risk Summary section.",
            applies: "Executive summaries and analysis briefs",
            excludes: "Raw tabular exports",
            rules: [
              {
                id: "risk-summary",
                principle: "Include a concrete Risk Summary section citing caveats.",
                except: "Omit when user explicitly requests raw numbers only.",
                verify: "Confirm Risk Summary heading appears before submitting.",
                stop: "Stop and flag if source data has missing caveats.",
              },
            ],
          },
        }),
        usage: { input: 120, output: 80 },
      };
    }
    if (prompt.includes("Check this proposal against the actual evidence")) {
      const parsed = JSON.parse(prompt.split("\n").at(-1)!);
      const outRec = parsed.records.find((r: any) => r.phase.includes("/output/"));
      return {
        provider: route.provider,
        model: route.model,
        effort: route.effort,
        session,
        text: JSON.stringify({
          decision: "pass",
          reason: "Grounded in observed omission with clear exclusions.",
          support: { ref: outRec.ref, phase: outRec.phase, quote: outRec.text.slice(0, 40) },
          unrelated: false,
          permissionRisk: false,
          unsupported: false,
        }),
        usage: { input: 90, output: 40 },
      };
    }
    if (prompt.includes("Perform the work from the supplied task")) {
      const payload = JSON.parse(prompt.split("\n").at(-1)!);
      const hasPlaybook = Boolean(payload.method);
      const isProtection = String(payload.task).includes("tabular CSV");
      const result = isProtection
        ? "col1,col2\n1,2"
        : hasPlaybook
          ? "Executive Summary: Growth +12%.\n\nRisk Summary: FX volatility caveat applies."
          : "Executive Summary: Growth +12%.";
      return {
        provider: route.provider,
        model: route.model,
        effort: route.effort,
        session,
        text: JSON.stringify({ result, basis: "Drafted strictly from supplied evidence." }),
        usage: { input: 80, output: 40 },
      };
    }
    // Blind pair judge for open-ended replay
    const pair = JSON.parse(prompt.split("\n").at(-1)!);
    const aHasRisk = pair.A.result.includes("Risk Summary");
    const bHasRisk = pair.B.result.includes("Risk Summary");
    const winner = aHasRisk === bHasRisk ? "tie" : aHasRisk ? "A" : "B";
    return {
      provider: route.provider,
      model: route.model,
      effort: route.effort,
      session,
      text: JSON.stringify({
        winner,
        basis: "Candidate with explicit Risk Summary is more complete.",
        quote: pair.task.slice(0, 20),
      }),
      usage: { input: 90, output: 30 },
    };
  };

  await configure({
    enabled: ["memory", "individual"],
    sessionInheritance: true,
    dailySteps: 200,
    idleSeconds: 1,
    models: { bindings, dailyCalls: 100, perRoot: 20, timeoutSeconds: 60 },
  });
  // Stub single-host calibration as qualified
  const cal = reg().curator.calibration;
  const baseReport = cal.report();
  (cal as any).report = () => ({ ...baseReport, scope: "single_host", qualified: true });

  const runModelStep = async (tool: string, args: object, keyFn: () => string) => {
    const job = await call(tool, args);
    rt.modules.lastForeground = 0;
    await rt.modules.tick();
    for (let i = 0; i < 40; i++) {
      const cur = reg().runtime.byKey(keyFn());
      if (cur && cur.state !== "queued" && cur.state !== "running") break;
      await new Promise((r) => setTimeout(r, 5));
    }
    return job;
  };

  // Source work that failed
  const w1 = await call("work_start", {
    roomId,
    assignee: builder,
    objective: "Write Q3 executive brief for retail division",
    requiredItems: ["brief"],
    effect: "local",
    idempotencyKey: "open-src-1",
  });
  await call(
    "work_submit",
    {
      workId: w1.workId,
      attemptId: w1.attemptId,
      items: [{ name: "brief", text: "Executive Summary: Retail division grew 12% YoY." }],
      idempotencyKey: "open-sub-1",
    },
    builder,
  );
  const fbMsg = await def("Missing Risk Summary section on the Q3 brief.");
  const fbGrant = await grant(fbMsg);

  // Reserve open-ended replay set (NO expected literal string!)
  const permit = async (hex: string) => grant(await def("keelbay.replay/1 " + hex));
  const set = await call("replay_reserve", {
    cases: [
      {
        grant: await permit("1".repeat(32)),
        partition: "source",
        sample: { family: "exec-brief-src", task: "Write Q3 executive brief for retail division" },
      },
      {
        grant: await permit("2".repeat(32)),
        partition: "unseen",
        sample: { family: "exec-brief-unseen", task: "Write Q4 executive brief for logistics division" },
      },
      {
        grant: await permit("3".repeat(32)),
        partition: "protection",
        sample: { family: "raw-csv-protect", task: "Output raw tabular CSV export for inventory" },
      },
    ],
  });

  // Assess -> Study (proposes Playbook) -> Review -> Open-ended Replay
  const assessIntent = { operation: "assess", trigger: "feedback", workId: w1.workId, attemptId: w1.attemptId, grants: [fbGrant] };
  const ap = await call("curator_preview", { intent: assessIntent });
  await runModelStep("curator_run", { intent: assessIntent, preview: ap.preview, immediate: true }, () => ap.key);

  const studyIntent = { operation: "study", assessments: [ap.key], set: set.id };
  const sp = await call("curator_preview", { intent: studyIntent });
  await runModelStep("curator_run", { intent: studyIntent, preview: sp.preview, immediate: true }, () => sp.key);

  const studied = await call("curator_record", { key: sp.key });
  expect(studied.version.kind).toBe("playbook");
  const playbookId = studied.version.id;

  const reviewIntent = { operation: "review", version: playbookId };
  const rp = await call("curator_preview", { intent: reviewIntent });
  await runModelStep("curator_run", { intent: reviewIntent, preview: rp.preview, immediate: true }, () => rp.key);

  const ticket = await call("replay_begin", { version: playbookId, hash: studied.version.hash, set: set.id });
  const initialRep = await call("replay_report", { ticket: ticket.id });
  expect(initialRep.evidenceType).toBe("unverified");
  for (let i = 0; i < initialRep.steps.length; i++) {
    const pv = await call("replay_preview", { ticket: ticket.id, step: i });
    await call("replay_run", { ticket: ticket.id, step: i, preview: pv.preview, immediate: true });
    rt.modules.lastForeground = 0;
    await rt.modules.tick();
    for (let t = 0; t < 40; t++) {
      const rep = await call("replay_report", { ticket: ticket.id });
      if (rep.steps[i].state === "finished") break;
      await new Promise((r) => setTimeout(r, 5));
    }
  }
  const finalRep = await call("replay_report", { ticket: ticket.id });
  expect(finalRep.qualified).toBe(true);
  expect(finalRep.evidenceType).toBe("blind_judge");
  expect(finalRep.calibrationScope).toBe("single_host");

  // Overview surfaces replayEvidence truthfully
  const ovBeforeAdopt = await overview();
  const pbView = ovBeforeAdopt.versions.find((v: any) => v.id === playbookId);
  expect(pbView.replayEvidence).toMatchObject({
    qualified: true,
    evidenceType: "blind_judge",
    calibrationScope: "single_host",
  });

  // Adopt Playbook
  await decide(playbookId, "adopt");

  // Register a brand-new compatible session s_fresh in room_dev.
  // Orthogonal split: s_fresh does NOT auto-inherit builder's Playbook via sessionInheritance alone;
  // carrying personal Playbook/Skill across sessions goes exclusively through Agent Identity!
  rt.bus.registerSession({
    session: {
      id: "s_fresh",
      alias: "fresh",
      provider: "antigravity",
      harness: "cli",
      host: "local",
      nativeIdentity: "fresh-inherit-1",
      displayName: "Fresh Inheritor",
      communicationEnabled: true,
    },
    participantId: "p_fresh",
  });
  rt.bus.joinRoom({ conversationId: roomId, participantId: "p_fresh" });
  const wBeforeAgent = await call("work_start", {
    roomId,
    assignee: "s_fresh",
    objective: "Write Q1 executive brief before agent identity",
    requiredItems: ["brief"],
    effect: "local",
    idempotencyKey: "fresh-before-agent",
  });
  const beforeStep = (await call("work_get", { workId: wBeforeAgent.workId }, "s_fresh")).steps[0];
  expect((beforeStep.resources ?? []).map((r: any) => r.version)).not.toContain(playbookId);

  // Connect s_fresh via Agent Identity + supporting grant -> now receives Playbook & tracks recurrence!
  await grant(fbMsg, "s_fresh");
  const createOp = {
    action: "create",
    name: "Exec Brief Author",
    sessionId: builder,
    epoch: 1,
    versions: [playbookId],
  };
  const createPrev = await call("agent_preview", { operation: createOp });
  const createdAgent = await call("agent_apply", { operation: createOp, preview: createPrev.preview });
  const followOp = {
    action: "follow",
    agentId: createdAgent.agentId,
    expectedRevision: createdAgent.revision,
    sessionId: "s_fresh",
    epoch: 1,
  };
  const followPrev = await call("agent_preview", { operation: followOp });
  // rsi-check: cross-host relocation of a Curator-evolved Playbook MUST hold at `recheck` until host-local Replay passes!
  expect(followPrev.targets[0].entries[0].status).toBe("recheck");
  await call("agent_apply", { operation: followOp, preview: followPrev.preview });

  // Run host-local Replay recheck on s_fresh so `hostRecheckProof` qualifies the relocation
  const permitFresh = async (hex: string) => grant(await def("keelbay.replay/1 " + hex), "s_fresh");
  const freshRecheckSet = await call("replay_reserve", {
    cases: [
      {
        grant: await permitFresh("a".repeat(32)),
        partition: "source",
        sample: { family: "exec-brief-fresh-src", task: "Write Q1 APAC brief source" },
      },
      {
        grant: await permitFresh("b".repeat(32)),
        partition: "unseen",
        sample: { family: "exec-brief-fresh-unseen", task: "Write Q2 EMEA executive brief" },
      },
      {
        grant: await permitFresh("c".repeat(32)),
        partition: "protection",
        sample: { family: "raw-csv-fresh-protect", task: "Output raw tabular CSV inventory table" },
      },
    ],
  });
  const freshTicket = await call("replay_begin", {
    version: playbookId,
    hash: studied.version.hash,
    set: freshRecheckSet.id,
    targetActor: "s_fresh",
  });
  const freshInit = await call("replay_report", { ticket: freshTicket.id });
  for (let i = 0; i < freshInit.steps.length; i++) {
    const pv = await call("replay_preview", { ticket: freshTicket.id, step: i });
    await call("replay_run", { ticket: freshTicket.id, step: i, preview: pv.preview, immediate: true });
    rt.modules.lastForeground = 0;
    await rt.modules.tick();
    for (let t = 0; t < 40; t++) {
      const rep = await call("replay_report", { ticket: freshTicket.id });
      if (rep.steps[i].state === "finished") break;
      await new Promise((r) => setTimeout(r, 5));
    }
  }
  expect((await call("replay_report", { ticket: freshTicket.id })).qualified).toBe(true);
  const followPrevAfterRecheck = await call("agent_preview", { operation: followOp });
  expect(followPrevAfterRecheck.targets[0].entries[0].status).toBe("available");
  await call("agent_apply", { operation: followOp, preview: followPrevAfterRecheck.preview });
  const wFresh = await call("work_start", {
    roomId,
    assignee: "s_fresh",
    objective: "Write Q1 executive brief for APAC",
    requiredItems: ["brief"],
    effect: "local",
    idempotencyKey: "fresh-inherit-work",
  });
  const freshStep = (await call("work_get", { workId: wFresh.workId }, "s_fresh")).steps[0];
  expect(freshStep.resources.map((r: any) => r.version)).toContain(playbookId);
  await call(
    "work_submit",
    {
      workId: wFresh.workId,
      attemptId: wFresh.attemptId,
      items: [{ name: "brief", text: "Executive Summary: APAC grew 9% without risk note." }],
      usedResources: [playbookId],
      idempotencyKey: "fresh-inherit-sub",
    },
    "s_fresh",
  );
  const freshFb = await grant(await def("Still missed Risk Summary on APAC brief!"), "s_fresh");
  const freshAssessIntent = {
    operation: "assess",
    trigger: "feedback",
    workId: wFresh.workId,
    attemptId: wFresh.attemptId,
    grants: [freshFb],
  };
  const fap = await call("curator_preview", { intent: freshAssessIntent });
  await runModelStep("curator_run", { intent: freshAssessIntent, preview: fap.preview, immediate: true }, () => fap.key);

  // Omitting a required Risk Summary section is `violated_rule` (NOT causal failure of following the rule),
  // so it MUST stay out of both `pendingReviewQueue` and `causalRecurrences`, and owner confirm MUST reject!
  const auditBefore = reg().curator.research.recurrenceAudit(playbookId);
  expect(auditBefore.pendingReviewQueue).toHaveLength(0);
  expect(reg().curator.research.recurrences(playbookId)).toHaveLength(0);
  await expect(
    call("curator_resolve_issue", {
      kind: "recurrence",
      id: fap.key,
      version: playbookId,
      resolution: "confirmed",
      note: "Should reject violated_rule confirmation",
    }),
  ).rejects.toThrow();
  expect(reg().curator.research.recurrences(playbookId)).toHaveLength(0);

  // Curator-studied Playbook supports one-click undo!
  const currentPb = (await overview()).versions.find((v: any) => v.id === playbookId);
  const undone = await call("asset_decide", {
    assetId: currentPb.assetId,
    version: playbookId,
    hash: currentPb.hash,
    expectedRevision: currentPb.revision,
    action: "undo",
    reason: "Roll back playbook revision cleanly",
  });
  expect(undone.status).toBe("retired");
  expect(undone.active).toBe(false);
});

it("lifts MemoryMaintainer multi-scope/multi-reader lock, routes room backfill to room scope, and enforces anti-revival ledger", async () => {
  const bindings = defaultModelBindings({ codex: false, antigravity: true })!;
  let modelPayload: any;
  let modeReply: "backfill" | "maintenance" = "maintenance";
  (reg().runtime as any).execute = async ({ route, prompt, authorize }: any) => {
    authorize("acct_mem");
    modelPayload = JSON.parse(prompt.split("\n").at(-1)!);
    if (modeReply === "maintenance") {
      return {
        provider: route.provider,
        model: route.model,
        effort: route.effort,
        session: "s_maint_" + Math.random().toString(36).slice(2),
        text: JSON.stringify({
          suggestions: [
            {
              action: "mark_conflict",
              versions: ["V1", "V2"],
              reason: "Workspace default conflicts directly with room rule without scope exception.",
              source: "S2",
              quote: modelPayload.originals[1].text,
            },
          ],
        }),
        usage: { input: 80, output: 30 },
      };
    }
    return {
      provider: route.provider,
      model: route.model,
      effort: route.effort,
      session: "s_bf_" + Math.random().toString(36).slice(2),
      text: JSON.stringify({
        entries: [
          {
            kind: "decision",
            topic: "billing-currency",
            source: "S1",
            quote: modelPayload.originals[0].text,
          },
        ],
      }),
      usage: { input: 80, output: 30 },
    };
  };

  await configure({
    enabled: ["memory"],
    backfill: "on",
    maintenance: "on",
    sessionInheritance: true,
    dailySteps: 50,
    idleSeconds: 1,
    models: { bindings, dailyCalls: 50, perRoot: 10, timeoutSeconds: 60 },
  });

  // 1) Cross-scope + multi-reader MemoryMaintainer audit: workspace rule + shared room rule
  const wsText = "All settlement invoices default to USD.";
  const roomText = "All settlement invoices default to EUR.";
  const msgWs = await def(wsText);
  const msgRoom = await def(roomText);
  const gWs = await grant(msgWs, builder);
  const gRoomB = await grant(msgRoom, builder);
  const gRoomR = await grant(msgRoom, reviewer);
  const vWs = await propose([gWs], { scope: { kind: "workspace" }, topic: "currency", content: wsText });
  const vRoomShared = await propose([gRoomB, gRoomR], {
    scope: { kind: "room", id: roomId },
    topic: "currency",
    content: roomText,
  });
  await decide(vWs.id);
  await decide(vRoomShared.id);

  // Previously this failed with incompatible_memory_scope! Now cross-scope + multi-reader works seamlessly.
  const maintReq = { operation: "memory_maintenance", refs: [vWs.id, vRoomShared.id], idempotencyKey: "cross-scope-1" };
  const mp = await call("memory_curate_preview", maintReq);
  const mj = await call("memory_curate", { model: { ...maintReq, preview: mp.preview }, immediate: true });
  rt.modules.lastForeground = 0;
  await rt.modules.tick();
  for (let i = 0; i < 40; i++) {
    if (reg().runtime.job(mj.id)?.state === "finished") break;
    await new Promise((r) => setTimeout(r, 5));
  }
  expect(reg().runtime.job(mj.id)?.state).toBe("finished");
  const findings = await call("memory_findings", { jobId: mj.id });
  expect(findings.findings.suggestions).toHaveLength(1);
  expect(findings.findings.suggestions[0].action).toBe("mark_conflict");

  // Disjoint private sessions must STILL be rejected (even with sessionInheritance=true)!
  const privateBuilder = await propose([await grant(await def("Builder private only"), builder)], {
    scope: { kind: "session", id: builder },
    topic: "builder-only",
    content: "Builder private only",
  });
  await decide(privateBuilder.id);
  const privateLead = await propose([await grant(await def("Lead private only"), lead)], {
    scope: { kind: "session", id: lead },
    topic: "lead-only",
    content: "Lead private only",
  });
  await decide(privateLead.id);
  await expect(
    call("memory_curate_preview", {
      operation: "memory_maintenance",
      refs: [privateBuilder.id, privateLead.id],
      idempotencyKey: "disjoint-fail",
    }),
  ).rejects.toThrow("incompatible_memory_scope");

  // 2) Room backfill defaults to room scope (inheritable!) + Anti-revival ledger blocks resurrection after withdrawal
  modeReply = "backfill";
  const ruleMsg = await def("Always bill enterprise accounts in CHF.");
  const gRule = await grant(ruleMsg, builder);
  const bfReq1 = { operation: "memory_backfill", refs: [gRule], idempotencyKey: "bf-room-1" };
  const bp1 = await call("memory_curate_preview", bfReq1);
  const bj1 = await call("memory_curate", { model: { ...bfReq1, preview: bp1.preview }, immediate: true });
  rt.modules.lastForeground = 0;
  await rt.modules.tick();
  for (let i = 0; i < 40; i++) {
    if (reg().runtime.job(bj1.id)?.state === "finished") break;
    await new Promise((r) => setTimeout(r, 5));
  }
  const f1 = await call("memory_findings", { jobId: bj1.id });
  expect(f1.candidates).toHaveLength(1);
  const extracted = (await overview()).versions.find((v: any) => v.id === f1.candidates[0]);
  expect(extracted.scope).toEqual({ kind: "room", id: roomId });

  // Owner adopts then withdraws (forgets) the memory -> ledger records cryptographic fingerprint (zero plaintext!)
  await decide(extracted.id, "adopt");
  await decide(extracted.id, "withdraw");
  const ledgerEntries = reg().ledger.list();
  expect(ledgerEntries).toHaveLength(1);
  expect(JSON.stringify(ledgerEntries)).not.toContain("CHF");
  expect(JSON.stringify(ledgerEntries)).not.toContain("enterprise");

  // Re-running backfill on the same source must HARD-SKIP exact match (never resurrect!)
  const bfReq2 = { operation: "memory_backfill", refs: [gRule], idempotencyKey: "bf-room-2" };
  const bp2 = await call("memory_curate_preview", bfReq2);
  const bj2 = await call("memory_curate", { model: { ...bfReq2, preview: bp2.preview }, immediate: true });
  rt.modules.lastForeground = 0;
  await rt.modules.tick();
  for (let i = 0; i < 40; i++) {
    if (reg().runtime.job(bj2.id)?.state === "finished") break;
    await new Promise((r) => setTimeout(r, 5));
  }
  const f2 = await call("memory_findings", { jobId: bj2.id });
  expect(f2.candidates).toEqual([]);
  expect(f2.skippedRevival).toHaveLength(1);

  // Verify ledger survives restart AND distinguishes match / ambiguous / distinct
  restart();
  const ledger = new MemoryLedger(rt.modules);
  const origin = reg().source(gRule).origin;
  expect(
    ledger.classify({
      origins: [origin],
      text: "Always bill enterprise accounts in CHF.",
      topic: "billing-currency",
      scope: { kind: "room", id: roomId },
    }).status,
  ).toBe("match");
  expect(
    ledger.classify({
      origins: [origin],
      text: "Enterprise billing uses CHF or EUR depending on contract.",
      topic: "billing-currency",
      scope: { kind: "room", id: roomId },
    }).status,
  ).toBe("ambiguous");
  expect(
    ledger.classify({
      origins: ["different-message-id"],
      text: "Always bill enterprise accounts in CHF.",
      topic: "Enterprise Billing Currency Rule",
      scope: { kind: "room", id: roomId },
    }).status,
  ).toBe("match");
  expect(
    ledger.classify({
      origins: ["unrelated-origin"],
      text: "Use ISO-8601 UTC timestamps in all export headers.",
      topic: "timestamps",
      scope: { kind: "room", id: roomId },
    }).status,
  ).toBe("distinct");
});
