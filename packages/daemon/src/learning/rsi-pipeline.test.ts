import { expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { opensAtOnce, type Loss } from "../modules/learning/diagnosis.js";
import { MechanismLedger, mechanismsCompatible } from "../modules/learning/mechanism-ledger.js";
import { defaultModelBindings } from "../modules/learning/model-roles.js";
import { detectExplicitTrigger } from "../modules/learning/rsi-pipeline.js";
import type { Registry } from "../modules/learning/registry.js";
import {
  builder,
  call,
  configure,
  decide,
  def,
  grant,
  overview,
  propose,
  reviewer,
  roomId,
  rt,
  teamPlan,
  teamProposal,
  teamCases,
  evaluate,
} from "../../__tests__/fixtures/learning.js";

function reg() {
  return rt.modules.service<Registry>("learning")!;
}

async function settleJobs(idleBackdateMs = 0) {
  for (let round = 0; round < 90; round++) {
    if (idleBackdateMs > 0) rt.modules.lastForeground = Date.now() - idleBackdateMs;
    await rt.modules.tick();
    let sawWork = false;
    for (let i = 0; i < 200; i++) {
      const jobs = (await overview()).jobs as { state: string }[];
      const running = jobs.some((j) => j.state === "running");
      if (running || jobs.some((j) => j.state === "queued")) sawWork = true;
      if (!running) break;
      await new Promise((r) => setTimeout(r, 5));
    }
    if (!sawWork && round >= 2) break;
  }
}

it("opensAtOnce and MechanismLedger enforce RAQS §4.3 gating, synonym clustering, eff exclusion, and exponential cooldown", () => {
  const base: Loss = {
    hard: 0,
    align: 0,
    eff: 0,
    proc: 0,
    cause: "practice",
    mechanism: "m",
    finding: "f",
    first: { ref: "S1", phase: "p", quote: "q" },
    counterevidence: [],
  };
  // task_specific -> never opens
  expect(opensAtOnce({ ...base, hard: 3, task_specific: true }, true)).toBe(false);
  // platform / permissions / memory / none -> never opens Curator study
  expect(opensAtOnce({ ...base, hard: 3, cause: "platform" }, true)).toBe(false);
  expect(opensAtOnce({ ...base, hard: 3, cause: "permissions" }, true)).toBe(false);
  expect(opensAtOnce({ ...base, hard: 3, cause: "memory" }, true)).toBe(false);
  expect(opensAtOnce({ ...base, hard: 0, cause: "none" }, true)).toBe(false);
  // Pure eff -> never opens cost-blind replay
  expect(opensAtOnce({ ...base, eff: 3, standing: true }, true)).toBe(false);
  // Immediate open cases
  expect(opensAtOnce({ ...base, hard: 2 }, false)).toBe(true);
  expect(opensAtOnce({ ...base, align: 1, standing: true }, false)).toBe(true);
  expect(opensAtOnce({ ...base, proc: 1, stale: true }, false)).toBe(true);
  expect(opensAtOnce({ ...base, align: 1, redo: "unverified" }, false)).toBe(true);
  expect(opensAtOnce({ ...base, align: 1, redo: "still_wrong" }, false, "stable")).toBe(true);
  expect(opensAtOnce({ ...base, align: 1, redo: "still_wrong" }, false, "chance")).toBe(false);
  // Minor non-feedback defect pools instead of opening immediately
  expect(opensAtOnce({ ...base, align: 1 }, false)).toBe(false);

  // Synonym mechanism compatibility
  expect(mechanismsCompatible("skipped decimal validation check", "missing decimal validation checks")).toBe(true);
  expect(mechanismsCompatible("omitted footnote disclaimers", "wrong file encoding")).toBe(false);

  // Durable ledger pooling (3 distinct roots -> ready), pure eff excluded, exponential backoff on empty study
  const ledger = new MechanismLedger(rt.modules);
  rt.store.tx.run((tx) => {
    // Pure eff stays pooling even across 3 roots!
    for (let i = 1; i <= 3; i++) {
      ledger.recordAssessment(tx, {
        assessmentKey: "eff-" + i,
        root: "root-eff-" + i,
        layer: "individual",
        actor: builder,
        scopeKey: "room_dev",
        cause: "practice",
        mechanism: "extra verbose search calls",
        finding: "Took extra steps",
        hard: 0,
        align: 0,
        eff: 2,
        proc: 0,
        opensAtOnce: false,
      });
    }
    expect(ledger.readyMechanisms()).toHaveLength(0);

    // Synonym mechanisms merge across 3 distinct roots -> ready!
    const phrases = [
      "skipped decimal validation check",
      "missing decimal validation checks",
      "omitted decimal validation check",
    ];
    for (let i = 0; i < 3; i++) {
      ledger.recordAssessment(tx, {
        assessmentKey: "dec-" + i,
        root: "root-dec-" + i,
        layer: "individual",
        actor: builder,
        scopeKey: "room_dev",
        cause: "practice",
        mechanism: phrases[i]!,
        finding: "Decimal parse bug",
        hard: 0,
        align: 1,
        eff: 0,
        proc: 0,
        opensAtOnce: false,
      });
    }
    const ready = ledger.readyMechanisms();
    expect(ready).toHaveLength(1);
    expect(ready[0]!.roots).toHaveLength(3);
    expect(ready[0]!.aliases).toHaveLength(3);

    // Empty study -> exponential resting cooldown (2h, then 4h)
    ledger.markEmptyStudy(tx, ["dec-0"]);
    expect(ledger.readyMechanisms()).toHaveLength(0);
    const resting1 = ledger.listMechanisms().find((m) => m.id === ready[0]!.id)!;
    expect(resting1.status).toBe("resting");
    expect(resting1.emptyStreak).toBe(1);
    const delay1 = resting1.restingUntil! - Date.now();
    expect(delay1).toBeGreaterThan(1.5 * 3600_000);
    expect(delay1).toBeLessThanOrEqual(2.1 * 3600_000);

    ledger.markEmptyStudy(tx, ["dec-0"]);
    const resting2 = ledger.listMechanisms().find((m) => m.id === ready[0]!.id)!;
    expect(resting2.emptyStreak).toBe(2);
    expect(resting2.restingUntil! - Date.now()).toBeGreaterThan(3.5 * 3600_000);

    // Platform issue logged separately without polluting mechanisms
    ledger.recordAssessment(tx, {
      assessmentKey: "plat-1",
      root: "root-plat",
      layer: "individual",
      actor: builder,
      scopeKey: "room_dev",
      cause: "platform",
      mechanism: "mcp-timeout",
      finding: "Local MCP bridge timed out",
      hard: 2,
      align: 0,
      eff: 0,
      proc: 0,
      opensAtOnce: false,
    });
    expect(ledger.listPlatformIssues()).toHaveLength(1);
  });
});

it("disciplined feedback capture, 90s idle auto-pipeline (assess -> study -> review -> replay -> stop before adopt), explicit immediate trigger, DM assess, and bidirectional Curator<->Maintainer", async () => {
  expect(detectExplicitTrigger("/learn optimize this workflow")).toBe("evolve");
  expect(detectExplicitTrigger("/evolve skill")).toBe("evolve");
  expect(detectExplicitTrigger("不要立即优化这个 skill")).toBeNull();
  expect(detectExplicitTrigger("/remember always use UTC")).toBe("memory");
  expect(detectExplicitTrigger("Thanks, looks fine")).toBeNull();

  const bindings = defaultModelBindings({ codex: false, antigravity: true })!;
  let seq = 0;
  let unreachedTargetId = "";
  let maintenanceTriggered = false;

  (reg().runtime as any).execute = async ({ route, prompt, tools, authorize }: any) => {
    authorize("acct_rsi");
    const session = "s_rsi_" + ++seq;
    if (prompt.includes("Classify whether the latest user message is feedback")) {
      const payload = JSON.parse(prompt.split("\n").at(-1)!);
      const txt = String(payload.latestUserMessage);
      const kind = txt.includes("Great job")
        ? "praise"
        : txt.includes("forgot") || txt.includes("always include")
          ? "correction"
          : "none";
      return {
        provider: route.provider,
        model: route.model,
        effort: route.effort,
        session,
        text: JSON.stringify({ kind, reason: `Classified as ${kind}` }),
        usage: { input: 50, output: 20 },
      };
    }
    if (prompt.includes("Audit the existing memories")) {
      maintenanceTriggered = true;
      return {
        provider: route.provider,
        model: route.model,
        effort: route.effort,
        session,
        text: JSON.stringify({ suggestions: [] }),
        usage: { input: 50, output: 10 },
      };
    }
    if (prompt.includes("Extract only enduring requirements")) {
      return {
        provider: route.provider,
        model: route.model,
        effort: route.effort,
        session,
        text: JSON.stringify({ entries: [] }),
        usage: { input: 50, output: 10 },
      };
    }
    if (prompt.includes("Audit a completed task")) {
      const parsed = JSON.parse(prompt.split("\n").at(-1)!);
      const records = parsed.records as { ref: string; phase: string; text: string }[];
      const outRec = records.find((r) => r.phase.includes("/output/")) ?? records[0]!;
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
          mechanism: "missing-checksum-footer",
          finding: "Deliverable omitted required checksum footer.",
          first: { ref: outRec.ref, phase: outRec.phase, quote: outRec.text.slice(0, 32) },
          counterevidence: [],
          standing: true,
          ...(unreachedTargetId ? { unreached: [unreachedTargetId] } : {}),
        }),
        usage: { input: 80, output: 40 },
      };
    }
    if (prompt.includes("Independently reconstruct what happened")) {
      const parsed = JSON.parse(prompt.split("\n").at(-1)!);
      const outRec = parsed.records.find((r: any) => r.phase.includes("/output/")) ?? parsed.records[0];
      return {
        provider: route.provider,
        model: route.model,
        effort: route.effort,
        session,
        text: JSON.stringify({
          outcome: "propose",
          title: "checksum-footer-practice",
          change: "local",
          alternatives: [
            {
              explanation: "Worker omitted checksum footer in export.",
              test: "Verify footer appears on unseen export.",
              support: { ref: outRec.ref, phase: outRec.phase, quote: outRec.text.slice(0, 32) },
            },
            {
              explanation: "One-off oversight.",
              test: "Check protection task unaffected.",
              support: { ref: outRec.ref, phase: outRec.phase, quote: outRec.text.slice(0, 32) },
            },
          ],
          why: "Enforce explicit checksum footer on structured exports.",
          predicts: "Every export includes a Checksum footer.",
          boundary: "Not needed for plain greetings.",
          method: {
            kind: "skill",
            instructions: "Append a Checksum footer to every structured export.",
            applies: "Structured data exports",
            excludes: "Casual chat messages",
            rules: [
              {
                id: "checksum-footer",
                principle: "Include Checksum footer before submitting.",
                except: "Plain greetings.",
                verify: "Check final line starts with Checksum:",
                stop: "Stop if input data is empty.",
              },
            ],
            references: [{ title: "Format", body: "Checksum: SHA256-OK" }],
          },
        }),
        usage: { input: 100, output: 80 },
      };
    }
    if (prompt.includes("Check this proposal against the actual evidence")) {
      const parsed = JSON.parse(prompt.split("\n").at(-1)!);
      const outRec = parsed.records.find((r: any) => r.phase.includes("/output/")) ?? parsed.records[0];
      return {
        provider: route.provider,
        model: route.model,
        effort: route.effort,
        session,
        text: JSON.stringify({
          decision: "pass",
          reason: "Evidence supports checksum rule.",
          support: { ref: outRec.ref, phase: outRec.phase, quote: outRec.text.slice(0, 32) },
          unrelated: false,
          permissionRisk: false,
          unsupported: false,
        }),
        usage: { input: 80, output: 30 },
      };
    }
    if (prompt.includes("Perform the work from the supplied task")) {
      const payload = JSON.parse(prompt.split("\n").at(-1)!);
      const isProt = String(payload.task).includes("greeting");
      let hasSkill = Boolean(payload.method);
      if (!isProt && tools?.url && Array.isArray(payload.availableSkills) && payload.availableSkills[0]?.ref) {
        const client = new Client({ name: "test-rsi-replay", version: "1.0.0" });
        await client.connect(new StreamableHTTPClientTransport(new URL(tools.url)));
        try {
          let offset: number | null = 0;
          let fullText = "";
          while (offset !== null) {
            const res = await client.callTool({ name: "keelbay_read", arguments: { ref: payload.availableSkills[0].ref, offset } });
            const body = JSON.parse((res.content as any)[0].text);
            fullText += body.text;
            offset = body.nextOffset;
          }
          hasSkill = fullText.includes("Checksum");
        } finally {
          await client.close();
        }
      }
      const result = isProt
        ? "Hello team!"
        : hasSkill
          ? "Export rows: 42\nChecksum: SHA256-OK"
          : "Export rows: 42";
      return {
        provider: route.provider,
        model: route.model,
        effort: route.effort,
        session,
        text: JSON.stringify({ result, basis: "Produced strictly from task." }),
        usage: { input: 60, output: 30 },
      };
    }
    // Blind pair judge
    const pair = JSON.parse(prompt.split("\n").at(-1)!);
    const aOk = pair.A.result.includes("Checksum:");
    const bOk = pair.B.result.includes("Checksum:");
    const winner = aOk === bOk ? "tie" : aOk ? "A" : "B";
    return {
      provider: route.provider,
      model: route.model,
      effort: route.effort,
      session,
      text: JSON.stringify({ winner, basis: "Checksum footer satisfies requirement.", quote: pair.task.slice(0, 16) }),
      usage: { input: 70, output: 20 },
    };
  };

  await configure({
    enabled: ["memory", "individual", "team"],
    autoCapture: true,
    sessionInheritance: true,
    backfill: "on",
    maintenance: "on",
    dailySteps: 300,
    idleSeconds: 90,
    models: { bindings, dailyCalls: 150, perRoot: 25, timeoutSeconds: 60 },
  });
  // Mark single-host calibration qualified
  const cal = reg().curator.calibration;
  const calBase = cal.report();
  (cal as any).report = () => ({ ...calBase, scope: "single_host", qualified: true });

  // Active memory that will be flagged `unreached` during assess -> triggers MemoryMaintainer!
  const unreachedMem = await propose([await grant(await def("Export checksum standard v2."))], {
    kind: "fact",
    topic: "export-checksum",
    content: "Export checksum standard v2.",
  });
  await decide(unreachedMem.id);
  unreachedTargetId = unreachedMem.id;

  // 1) Seed praised works until deterministic mutually-exclusive pool allocation enrolls at least 1 protection case in room_dev
  //    (user praise records into protection pool without triggering RSI assess!).
  for (let i = 1; i <= 20 && reg().curator.regression.listCases({ protectionOnly: true }).length < 1; i++) {
    const wProt = await call("work_start", {
      roomId,
      assignee: builder,
      objective: `Send a friendly greeting note for Friday standup ${i}`,
      requiredItems: ["note"],
      effect: "local",
      idempotencyKey: `rsi-prot-${i}`,
    });
    await call(
      "work_submit",
      { workId: wProt.workId, attemptId: wProt.attemptId, items: [{ name: "note", text: `Hello team ${i}!` }], idempotencyKey: `rsi-prot-sub-${i}` },
      builder,
    );
    const wProtView = await call("work_get", { workId: wProt.workId });
    await call("work_accept", {
      workId: wProt.workId,
      expectedRevision: wProtView.revision,
      selection: wProtView.selection,
      note: `Accepted greeting note ${i}`,
    });
    await def(`Great job on note ${i}, that greeting note was exactly right!`);
    await settleJobs(3_000); // Memory lane (<2s) runs feedback classifier; evolution still waiting on 90s idle
  }
  expect(reg().curator.regression.listCases({ protectionOnly: true }).length).toBeGreaterThanOrEqual(1);

  const wUnseen = await call("work_start", {
    roomId,
    assignee: builder,
    objective: "Generate Q4 structured inventory export table",
    requiredItems: ["export"],
    effect: "local",
    idempotencyKey: "rsi-unseen-1",
  });
  await call(
    "work_submit",
    { workId: wUnseen.workId, attemptId: wUnseen.attemptId, items: [{ name: "export", text: "Export rows: 10" }], idempotencyKey: "rsi-unseen-sub" },
    builder,
  );
  // Enroll independent unseen open-defect holdout (`D-TDD-RSI-01`: unseenAvail > 0 required for qualification)
  rt.store.command(rt.bus, (tx) => {
    reg().curator.regression.enrollCase(tx, {
      root: `work:${wUnseen.workId}`,
      family: "export-checksum-unseen-q4",
      actor: builder,
      roomId,
      source: "open_defect",
      sourceWorkId: wUnseen.workId,
      mechanism: "missing-checksum-footer",
      task: "Generate Q4 structured inventory export table",
      ruleVersion: "v1",
    });
  });

  // 2) Failed source work + user correction feedback
  const wSrc = await call("work_start", {
    roomId,
    assignee: builder,
    objective: "Generate Q3 structured revenue export table",
    requiredItems: ["export"],
    effect: "local",
    idempotencyKey: "rsi-src-1",
  });
  await call(
    "work_submit",
    { workId: wSrc.workId, attemptId: wSrc.attemptId, items: [{ name: "export", text: "Export rows: 42" }], idempotencyKey: "rsi-src-sub" },
    builder,
  );
  await def("You forgot the Checksum footer, always include Checksum on structured exports!");

  // Before 90s idle window elapses: feedback classifier runs on memory lane (<=2s),
  // but heavy RSI evolution (`assess` -> `study` -> `review` -> `replay`) stays paused!
  await settleJobs(5_000);
  const midOverview = await overview();
  expect(midOverview.versions.filter((v: any) => v.mode === "individual")).toHaveLength(0);

  // Once 90s idle window elapses -> auto-pipeline runs assess -> study -> review -> replay AND STOPS before Adopt!
  await settleJobs(95_000);
  const afterIdle = await overview();
  const evolvedSkill = afterIdle.versions.find((v: any) => v.mode === "individual" && v.kind === "skill");
  expect(evolvedSkill).toBeTruthy();
  expect(evolvedSkill.status).toBe("candidate"); // NEVER auto-adopted!
  expect(evolvedSkill.qualified).toBe(true);
  expect(evolvedSkill.replayEvidence?.evidenceType).toBe("blind_judge");
  // Bidirectional Curator -> MemoryMaintainer handoff ran maintenance for the unreached memory!
  expect(maintenanceTriggered).toBe(true);

  // 3) Explicit DM conversation assess via keelbay_learning_trigger (immediate: true skips 90s idle wait!)
  const dm = rt.bus.ensureDirectConversation(builder);
  await rt.bus.send({
    conversationId: dm.id,
    senderId: "user",
    source: "user",
    target: { kind: "participant", id: "p_builder" },
    text: "Draft a brief release checklist",
    idempotencyKey: "dm-req-1",
  });
  await rt.bus.send({
    conversationId: dm.id,
    senderId: "p_builder",
    source: "agent",
    target: { kind: "room", id: dm.id },
    text: "Checklist: deploy.",
    idempotencyKey: "dm-ans-1",
  });
  await rt.bus.send({
    conversationId: dm.id,
    senderId: "user",
    source: "user",
    target: { kind: "participant", id: "p_builder" },
    text: "You missed rollback steps, please always include rollback checks.",
    idempotencyKey: "dm-fb-1",
  });
  // Foreground is fresh (0s idle), yet explicit immediate trigger runs RIGHT NOW!
  rt.modules.foreground();
  const trig = await call("learning_trigger", { action: "evolve", sessionId: builder });
  expect(trig.immediate).toBe(true);
  expect(trig.assessKey).toBeTruthy();
  await rt.modules.tick();
  for (let i = 0; i < 40; i++) {
    if (reg().runtime.byKey(trig.assessKey)?.state === "finished") break;
    await new Promise((r) => setTimeout(r, 5));
  }
  expect(reg().runtime.byKey(trig.assessKey)?.state).toBe("finished");

  // 4) Cross-layer dependent re-evaluation: adopting team policy & then adopting member's individual skill flags team for reeval!
  unreachedTargetId = "";
  const tp = await teamProposal(teamPlan, reviewer);
  await evaluate(tp, await teamCases(), "team");
  await settleJobs(95_000);
  await decide(tp.id, "adopt");

  // Now adopt evolvedSkill (read by builder, who is in teamPlan.members!) -> flags tp for dependent re-evaluation!
  await decide(evolvedSkill.id, "adopt");
  const ovCross = await overview();
  const tpView = ovCross.versions.find((v: any) => v.id === tp.id);
  expect(tpView.needsReevaluation).toBeTruthy();
  expect(tpView.needsReevaluation.triggerVersion).toBe(evolvedSkill.id);
  expect(tpView.needsReevaluation.triggerMode).toBe("individual");
});
