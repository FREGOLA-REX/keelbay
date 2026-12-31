import { expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { scopedToolServer, withScopedServer } from "@keelbay/mcp";
import { messageText } from "../modules/history-contract.js";
import { defaultModelBindings } from "../modules/learning/model-roles.js";
import { extractExplicitQuestionSentence, guardUserTextForBackfill } from "../modules/learning/paste-guard.js";
import {
  COST,
  GAIN_SPEC,
  judgeCost,
  judgeFamily,
  judgeImprovement,
  noiseTail,
  signFlip,
  verdictOf,
  type StatRun,
} from "../modules/learning/gain-gate.js";
import { classifyReruns, REVISIONS, RERUNS } from "../modules/learning/research.js";
import { createStudyToolSpecs, PROBES, promptSectionKey } from "../modules/learning/study-tools.js";
import type { MemoryMaintainer } from "../modules/learning/memory-maintainer.js";
import type { Registry } from "../modules/learning/registry.js";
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
  roomId,
  rt,
} from "../../__tests__/fixtures/learning.js";

function reg() {
  return rt.modules.service<Registry>("learning")!;
}
function maintainer() {
  return rt.modules.service<MemoryMaintainer>("memory")!;
}

async function settleJobs(idleBackdateMs = 0, maxRounds = 50) {
  for (let round = 0; round < maxRounds; round++) {
    if (idleBackdateMs > 0) rt.modules.lastForeground = Date.now() - idleBackdateMs;
    await rt.modules.tick();
    let sawWork = false;
    for (let i = 0; i < 40; i++) {
      const jobs = (await overview()).jobs as { state: string }[];
      const running = jobs.some((j) => j.state === "running");
      if (running || jobs.some((j) => j.state === "queued")) sawWork = true;
      if (!running) break;
      await new Promise((r) => setTimeout(r, 5));
    }
    if (!sawWork && round >= 2) break;
  }
}

it("Paste-Guard (0-token skip + mixed prose preservation) & minimal preceding question extraction", async () => {
  // 1) Pure 6KB log dump -> skipped_bulk_paste (0 LLM calls!)
  const logLines = Array.from({ length: 120 }, (_, i) => `2026-12-18 10:00:${String(i % 60).padStart(2, "0")}.001 [INFO] worker-${i} status=ok latency=12ms req=${i}`).join("\n");
  const pure = guardUserTextForBackfill(logLines);
  expect(pure.mode).toBe("skipped_bulk_paste");
  expect(pure.keptChars).toBe(0);

  // 2) Mixed paste + human instruction -> collapses bulk log while keeping rule intact!
  const mixed = `${logLines}\n\nAlways format export timestamps in UTC ISO-8601.`;
  const guarded = guardUserTextForBackfill(mixed);
  expect(guarded.mode).toBe("guarded_prose");
  expect(guarded.promptText).toContain("Always format export timestamps in UTC ISO-8601.");
  expect(guarded.omittedChars).toBeGreaterThan(2000);

  // 3) Minimal preceding question extracts ONLY final explicit question, stripping code blocks & tables.
  const assistantReply = [
    "Here is the table:",
    "| A | B |",
    "| 1 | 2 |",
    "```ts\nconst x = a ? 1 : 2;\n```",
    "Summary done. Should we always round settlement amounts to 2 decimal places?",
  ].join("\n");
  expect(extractExplicitQuestionSentence(assistantReply)).toBe(
    "Should we always round settlement amounts to 2 decimal places?",
  );
  expect(extractExplicitQuestionSentence("Completed the build with zero warnings.")).toBeNull();

  // 4) Auto-capture skips pure bulk log paste at 0 tokens!
  const bindings = defaultModelBindings({ codex: false, antigravity: true })!;
  let llmCalls = 0;
  (reg().runtime as any).execute = async ({ route, authorize }: any) => {
    llmCalls++;
    authorize("acct_paste");
    return { provider: route.provider, model: route.model, effort: route.effort, session: "s-" + llmCalls, text: '{"entries":[]}', usage: { input: 20, output: 10 } };
  };
  await configure({
    enabled: ["memory"],
    autoCapture: true,
    backfill: "on",
    maintenance: "on",
    dailySteps: 40,
    idleSeconds: 1,
    models: { bindings, dailyCalls: 30, perRoot: 10, timeoutSeconds: 30 },
  });
  await def(logLines);
  await new Promise((r) => setTimeout(r, 15));
  maintainer().autoCapture.flush(true);
  await settleJobs(3_000, 10);
  expect(llmCalls).toBe(0);
});

it("memory_maintenance auto-applies lossless merge/retire/rescope/conflict (reversible via rollback) and gates promote to pending candidate", async () => {
  const bindings = defaultModelBindings({ codex: false, antigravity: true })!;
  const project = await call("project_set", {
    title: "Settlement Core",
    sources: [roomId],
  });
  let callSeq = 0;
  let nextMaintenanceReply: any = { suggestions: [] };
  (reg().runtime as any).execute = async ({ route, authorize }: any) => {
    authorize("acct_maint");
    return {
      provider: route.provider,
      model: route.model,
      effort: route.effort,
      session: "sm-" + ++callSeq,
      text: JSON.stringify(nextMaintenanceReply),
      usage: { input: 50, output: 40 },
    };
  };
  await configure({
    enabled: ["memory"],
    autoCapture: true,
    backfill: "on",
    maintenance: "on",
    dailySteps: 80,
    idleSeconds: 1,
    models: { bindings, dailyCalls: 40, perRoot: 15, timeoutSeconds: 30 },
  });

  // 1) Lossless same-scope duplicate merge -> auto-applied & reversible!
  const g1 = await grant(await def("Use ISO-4217 currency codes for all ledger exports."), builder);
  const g2 = await grant(await def("Use ISO-4217 currency codes for all ledger exports."), builder);
  const v1 = await propose([g1], { kind: "decision", topic: "ISO currency A", content: "Use ISO-4217 currency codes for all ledger exports." });
  const v2 = await propose([g2], { kind: "decision", topic: "ISO currency B", content: "Use ISO-4217 currency codes for all ledger exports." });
  await decide(v1.id);
  await decide(v2.id);

  nextMaintenanceReply = {
    suggestions: [
      {
        action: "merge",
        versions: ["V1", "V2"],
        reason: "Identical currency rule in same scope",
        source: "S1",
        quote: "Use ISO-4217 currency codes for all ledger exports.",
      },
    ],
  };
  const mReq = { operation: "memory_maintenance", refs: [v1.id, v2.id], idempotencyKey: "maint-merge-1" };
  const mp = await call("memory_curate_preview", mReq);
  await call("memory_curate", { model: { ...mReq, preview: mp.preview }, immediate: true });
  await settleJobs(3_000, 10);

  const afterMerge = await overview();
  expect(afterMerge.versions.find((v: any) => v.id === v1.id)?.status).toBe("retired");
  expect(afterMerge.versions.find((v: any) => v.id === v2.id)?.status).toBe("retired");
  const merged = afterMerge.versions.find((v: any) => v.mode === "memory" && v.status === "current" && v.admission === "auto");
  expect(merged).toBeTruthy();
  expect(merged.sources).toHaveLength(2);

  // Reversible: withdraw auto-merged successor & rollback v1!
  await decide(merged.id, "withdraw");
  await decide(v1.id, "rollback");
  expect((await overview()).versions.find((v: any) => v.id === v1.id)?.status).toBe("current");

  // 2) Project -> Workspace promote MUST NEVER auto-adopt; creates pending candidate with confirmationReason="workspace_scope"!
  const gProj = await grant(await def("Always emit checksum headers on CSV downloads."), builder, true, { projectId: project.id });
  const vProj = await propose([gProj], {
    scope: { kind: "project", id: project.id },
    kind: "decision",
    topic: "CSV checksum",
    content: "Always emit checksum headers on CSV downloads.",
  });
  await decide(vProj.id);

  nextMaintenanceReply = {
    suggestions: [
      {
        action: "promote",
        versions: ["V1"],
        reason: "General CSV checksum rule applies workspace-wide",
        source: "S1",
        quote: "Always emit checksum headers on CSV downloads.",
      },
    ],
  };
  const pReq = { operation: "memory_maintenance", refs: [vProj.id], idempotencyKey: "maint-promote-1" };
  const pp = await call("memory_curate_preview", pReq);
  await call("memory_curate", { model: { ...pReq, preview: pp.preview }, immediate: true });
  await settleJobs(3_000, 10);

  const afterPromote = await overview();
  const wsCand = afterPromote.versions.find(
    (v: any) => v.scope.kind === "workspace" && v.topic === "CSV checksum",
  );
  expect(wsCand).toBeTruthy();
  expect(wsCand.status).toBe("candidate"); // NEVER auto-adopted!
  expect(wsCand.confirmationReason).toBe("workspace_scope");
});

it("study-tools MCP (probe/prompt), tidyLedger, RERUNS=3, REVISIONS=2 + §7.13 UserCard, gain-gate stats, decoupled feedback & zero chat pollution", async () => {
  // 1) Pure gain-gate & RERUNS math
  expect(classifyReruns(["no", "no", "no"])).toBe("chance");
  expect(classifyReruns(["yes", "no", "no"])).toBe("intermittent");
  expect(classifyReruns(["yes", "yes", "yes"])).toBe("stable");
  expect(classifyReruns(["unclear", "unclear", "yes"])).toBe("unclear");

  expect(signFlip([1, 1, 1, 1, 1])).toBeCloseTo(1 / 32, 6);
  expect(noiseTail(-5, 5, { worse: 0.1, same: 0.8, better: 0.1 })).toBeLessThan(0.001);

  const runs: StatRun[] = [];
  const caseIds = Array.from({ length: 8 }, (_, i) => "c" + i);
  for (const cid of caseIds) {
    for (const rep of [1, 2]) {
      runs.push({
        case: cid, family: "export", arm: "parent", repeat: rep, hard: 0, soft: 0,
        forbidden: {}, fixed: 0, cost: { ms: 1000, calls: 1, tools: 1, tokens: 200 },
      });
      runs.push({
        case: cid, family: "export", arm: "candidate", repeat: rep, hard: 1, soft: 1,
        forbidden: {}, fixed: 1, cost: { ms: 1050, calls: 1, tools: 1, tokens: 210 },
      });
    }
  }
  const fam = judgeFamily("export", runs, caseIds);
  expect(fam.status).toBe("measured");
  expect(fam.hard).toBe(1);
  expect(fam.p).toBeLessThan(0.01);
  const imp = judgeImprovement(runs, caseIds);
  expect(imp.fixed).toBe(1);
  const cost = judgeCost(runs, caseIds, GAIN_SPEC, { cases: 10, sum: 0, sumsq: 0.04 });
  expect(cost.change!).toBeLessThan(COST.floor);
  const verd = verdictOf([fam], { ...GAIN_SPEC, minPooled: 8 }, true, imp, cost);
  expect(verd.verdict).toBe("proven");

  // 2) Real MCP read-only study-tools (`learning_prompt` attribution & `learning_probe` max PROBES=2 + `by` swap + auth check)
  const bindings = defaultModelBindings({ codex: false, antigravity: true })!;
  let seq = 0;
  let reviewRejectCount = 0;
  let seenRevisionPrompt = false;
  (reg().runtime as any).execute = async ({ route, prompt, tools, authorize }: any) => {
    authorize("acct_raqs");
    const session = "sr-" + ++seq;
    if (prompt.includes("Perform this read-only diagnostic probe")) {
      const payload = JSON.parse(prompt.split("\n").at(-1)!);
      const ans = payload.swappedMember
        ? `Swapped to ${payload.swappedMember}: solved cleanly`
        : payload.temporaryGuidance
          ? `With temporary ${payload.temporaryGuidance.kind}: solved cleanly`
          : "Baseline output";
      return { provider: route.provider, model: route.model, effort: route.effort, session, text: JSON.stringify({ result: ans }), usage: { input: 30, output: 20 } };
    }
    if (prompt.includes("Group together mechanism IDs")) {
      const payload = JSON.parse(prompt.split("\n").at(-1)!);
      const ids = payload.mechanisms.map((m: any) => m.id);
      return { provider: route.provider, model: route.model, effort: route.effort, session, text: JSON.stringify({ merges: [ids] }), usage: { input: 40, output: 20 } };
    }
    if (prompt.includes("Classify whether the latest user message is feedback")) {
      const p = JSON.parse(prompt.split("\n").at(-1)!);
      const kind = p.latestUserMessage.includes("Great") ? "praise" : "correction";
      return { provider: route.provider, model: route.model, effort: route.effort, session, text: JSON.stringify({ kind, reason: "Classified" }), usage: { input: 30, output: 15 } };
    }
    if (prompt.includes("Audit a completed task")) {
      const parsed = JSON.parse(prompt.split("\n").at(-1)!);
      const outRec = parsed.records.find((r: any) => r.phase.includes("/output/")) ?? parsed.records[0];
      return {
        provider: route.provider, model: route.model, effort: route.effort, session,
        text: JSON.stringify({
          hard: 2, align: 0, eff: 0, proc: 1, cause: "practice", mechanism: "missing checksum",
          finding: "Missing footer", first: { ref: outRec.ref, phase: outRec.phase, quote: outRec.text.slice(0, 12) },
          counterevidence: [], standing: true, redo: "none",
        }),
        usage: { input: 50, output: 40 },
      };
    }
    if (prompt.includes("Independently reconstruct what happened")) {
      if (prompt.includes("REVISION REQUIRED")) seenRevisionPrompt = true;
      const parsed = JSON.parse(prompt.split("\n").at(-1)!);
      const outRec = parsed.records.find((r: any) => r.phase.includes("/output/")) ?? parsed.records[0];
      const fbRec = parsed.records.find((r: any) => r.phase === "user-feedback") ?? parsed.records[0];
      return {
        provider: route.provider, model: route.model, effort: route.effort, session,
        text: JSON.stringify({
          outcome: "propose",
          title: seenRevisionPrompt ? "checksum-revised-practice" : "checksum-initial-practice",
          change: "local",
          alternatives: [
            { explanation: "Missing rule", test: "Output omits footer", support: { ref: outRec.ref, phase: outRec.phase, quote: outRec.text.slice(0, 12) } },
            { explanation: "Wrong input", test: "User requested footer", support: { ref: fbRec.ref, phase: fbRec.phase, quote: fbRec.text.slice(0, 12) } },
          ],
          why: seenRevisionPrompt ? "Addressed reviewer UserCard feedback" : "Initial proposal",
          predicts: "Always verify checksum footer on exports",
          boundary: "Skip on greetings",
          method: {
            kind: "skill",
            instructions: seenRevisionPrompt ? "Verify checksum on exports (revised)." : "Verify checksum on exports.",
            applies: "Structured exports",
            excludes: "Greetings",
            rules: [{ id: "ck", principle: "Append checksum.", except: "Greetings", verify: "Check last line", stop: "Empty input" }],
            references: [{ title: "Spec", body: "Checksum: OK" }],
          },
        }),
        usage: { input: 80, output: 60 },
      };
    }
    if (prompt.includes("Check this proposal against the actual evidence")) {
      const parsed = JSON.parse(prompt.split("\n").at(-1)!);
      const outRec = parsed.records.find((r: any) => r.phase.includes("/output/")) ?? parsed.records[0];
      reviewRejectCount++;
      // Reject round 0 citing §7.13 duplicatesUserCard, pass round 1 revision!
      const pass = reviewRejectCount >= 2;
      return {
        provider: route.provider, model: route.model, effort: route.effort, session,
        text: JSON.stringify({
          decision: pass ? "pass" : "reject",
          reason: pass ? "Revision cleanly resolves UserCard overlap." : "Duplicates UserCard preference; narrow to structural verification.",
          support: { ref: outRec.ref, phase: outRec.phase, quote: outRec.text.slice(0, 12) },
          unrelated: false, permissionRisk: false, unsupported: false, duplicatesUserCard: !pass,
        }),
        usage: { input: 50, output: 30 },
      };
    }
    if (prompt.includes("Perform the work from the supplied task")) {
      const payload = JSON.parse(prompt.split("\n").at(-1)!);
      const isProt = String(payload.task).includes("greeting");
      let hasSkill = Boolean(payload.method);
      if (!isProt && tools?.url && Array.isArray(payload.availableSkills) && payload.availableSkills[0]?.ref) {
        const client = new Client({ name: "test-raqs-replay", version: "1.0.0" });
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
          hasSkill = fullText.includes("checksum");
        } finally {
          await client.close();
        }
      }
      const result = isProt
        ? "Hello!"
        : hasSkill
          ? "Rows: 10\nChecksum: OK"
          : "Rows: 10";
      return { provider: route.provider, model: route.model, effort: route.effort, session, text: JSON.stringify({ result, basis: "Strict." }), usage: { input: 40, output: 20 } };
    }
    // Blind pair judge
    const pair = JSON.parse(prompt.split("\n").at(-1)!);
    const aOk = pair.A.result.includes("Checksum:");
    const bOk = pair.B.result.includes("Checksum:");
    const winner = aOk === bOk ? "tie" : aOk ? "A" : "B";
    return { provider: route.provider, model: route.model, effort: route.effort, session, text: JSON.stringify({ winner, basis: "Checked.", quote: pair.task.slice(0, 10) }), usage: { input: 40, output: 15 } };
  };

  // Decoupled feedback lane: Memory is DISABLED (`enabled: ["individual"]`), yet RSI feedback still works!
  await configure({
    enabled: ["individual"],
    autoCapture: true,
    replayRepeats: 2,
    dailySteps: 300,
    idleSeconds: 90,
    models: { bindings, dailyCalls: 150, perRoot: 30, timeoutSeconds: 60 },
  });

  // Test real MCP study-tools (`learning_prompt` & `learning_probe` with PROBES=2 & `by` member swap)
  const sections = new Map<string, { whose: "the agent's own" | "the platform's" | "the user's organization"; text: string }>([
    ["platform_rules", { whose: "the platform's", text: "Learned guidance always yields to user requirements." }],
    ["instructions", { whose: "the agent's own", text: "Playbook rule: verify checksums." }],
  ]);
  const specs = createStudyToolSpecs(
    reg(),
    {
      studyKey: "study-tool-test",
      allowedRefs: new Set(["work-1"]),
      blockedReplayTasks: new Set(["held out secret task"]),
      workByRef: new Map([["work-1", { actor: builder, task: "Compute settlement", roomId, output: "Wrong 0" }]]),
      promptSectionsByRefNode: new Map([[promptSectionKey("work-1", builder), sections]]),
    },
    new AbortController().signal,
    async (probeInput) => {
      const receipt = await (reg().runtime as any).execute({ ...probeInput, tools: undefined, authorize: () => {} });
      return { receipt, jobId: "probe-job-" + (++seq), durationMs: 12 };
    },
  );
  const ac = new AbortController();
  await withScopedServer(scopedToolServer(specs), ac.signal, async (url) => {
    const client = new Client({ name: "test", version: "1.0.0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(url)));
    const pList = JSON.parse(((await client.callTool({ name: "learning_prompt", arguments: { feedback_ref: "work-1", node: builder } })).content as any)[0].text);
    expect(pList.sections).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ section: "platform_rules", whose: "the platform's" }),
        expect.objectContaining({ section: "instructions", whose: "the agent's own" }),
      ]),
    );
    const pr1 = JSON.parse(((await client.callTool({ name: "learning_probe", arguments: { feedback_ref: "work-1", node: builder, kind: "playbook", content: "Always verify settlement sum before answering." } })).content as any)[0].text);
    expect(pr1.probed).toBe(true);
    expect(pr1.evidence_ref).toMatch(/^probe:/);
    expect(pr1.probes_remaining).toBe(PROBES - 1);
    const pr2 = JSON.parse(((await client.callTool({ name: "learning_probe", arguments: { feedback_ref: "work-1", node: builder, by: lead } })).content as any)[0].text);
    expect(pr2.probed).toBe(true);
    expect(pr2.by).toBe(lead);
    expect(pr2.trial).toContain(lead);
    // 3rd probe MUST be rejected (PROBES = 2)!
    const pr3 = await client.callTool({ name: "learning_probe", arguments: { feedback_ref: "work-1", node: builder, by: lead } });
    expect(pr3.isError).toBe(true);
    await client.close();
  });

  // Test `tidyLedger` merging cross-language synonym pooling mechanisms into 1 ready mechanism!
  const ledger = reg().curator.research.ledger;
  rt.store.tx.run((tx) => {
    ledger.recordAssessment(tx, {
      assessmentKey: "ak-zh", root: "r-1", layer: "individual", actor: builder, scopeKey: "sc-tidy",
      cause: "practice", mechanism: "漏掉小数位数校验", finding: "f1", hard: 1, align: 0, eff: 0, proc: 0, opensAtOnce: false,
    });
    ledger.recordAssessment(tx, {
      assessmentKey: "ak-en1", root: "r-2", layer: "individual", actor: builder, scopeKey: "sc-tidy",
      cause: "practice", mechanism: "skipped decimal precision check", finding: "f2", hard: 1, align: 0, eff: 0, proc: 0, opensAtOnce: false,
    });
    ledger.recordAssessment(tx, {
      assessmentKey: "ak-en2", root: "r-3", layer: "individual", actor: builder, scopeKey: "sc-tidy",
      cause: "practice", mechanism: "forgot fractional rounding verification", finding: "f3", hard: 1, align: 0, eff: 0, proc: 0, opensAtOnce: false,
    });
  });
  expect(ledger.poolingGroupsForTidy()).toHaveLength(1);
  await settleJobs(95_000, 10);
  // Strong model `tidyLedger` merged all 3 cross-language synonyms into 1 READY mechanism (roots=3)!
  const readyAfterTidy = ledger.readyMechanisms().filter((m) => m.scopeKey === "sc-tidy");
  expect(readyAfterTidy).toHaveLength(1);
  expect(readyAfterTidy[0]!.roots).toHaveLength(3);

  // Test `REVISIONS = 2` review-rejection revision loop + 2x repeat replay + ZERO chat-room pollution!
  const cal = reg().curator.calibration;
  const calBase = cal.report();
  (cal as any).report = () => ({ ...calBase, scope: "single_host", qualified: true });

  for (let i = 1; i <= 20 && reg().curator.regression.listCases({ protectionOnly: true }).length < 1; i++) {
    const wProt = await call("work_start", { roomId, assignee: builder, objective: `Write a warm Friday greeting ${i}`, requiredItems: ["out"], effect: "local", idempotencyKey: `rp-prot-${i}` });
    await call("work_submit", { workId: wProt.workId, attemptId: wProt.attemptId, items: [{ name: "out", text: `Hello ${i}!` }], idempotencyKey: `rp-prot-s-${i}` }, builder);
    const wProtView = await call("work_get", { workId: wProt.workId });
    await call("work_accept", { workId: wProt.workId, expectedRevision: wProtView.revision, selection: wProtView.selection, note: `Accepted greeting ${i}` });
    await def(`Great job on greeting ${i}, that greeting was spot on!`);
    await settleJobs(3_000, 10);
  }
  expect(reg().curator.regression.listCases({ protectionOnly: true }).length).toBeGreaterThanOrEqual(1);

  const wUnseen = await call("work_start", { roomId, assignee: builder, objective: "Build Q4 invoice export table", requiredItems: ["out"], effect: "local", idempotencyKey: "rp-uns" });
  await call("work_submit", { workId: wUnseen.workId, attemptId: wUnseen.attemptId, items: [{ name: "out", text: "Rows: 10" }], idempotencyKey: "rp-uns-s" }, builder);
  // Enroll independent unseen open-defect holdout (`D-TDD-RSI-01`: unseenAvail > 0 required for qualification)
  rt.store.command(rt.bus, (tx) => {
    reg().curator.regression.enrollCase(tx, {
      root: `work:${wUnseen.workId}`,
      family: "invoice-checksum-unseen-q4",
      actor: builder,
      roomId,
      source: "open_defect",
      sourceWorkId: wUnseen.workId,
      mechanism: "missing checksum",
      task: "Build Q4 invoice export table",
      ruleVersion: "v1",
    });
  });

  const wSrc = await call("work_start", { roomId, assignee: builder, objective: "Build Q3 invoice export table", requiredItems: ["out"], effect: "local", idempotencyKey: "rp-src" });
  await call("work_submit", { workId: wSrc.workId, attemptId: wSrc.attemptId, items: [{ name: "out", text: "Rows: 10" }], idempotencyKey: "rp-src-s" }, builder);
  await def("You omitted the Checksum footer on the invoice export, always include Checksum!");

  const beforeRoomCount = [...rt.bus.latestMessages(roomId)].length;
  await settleJobs(95_000, 70);
  const afterRoomMsgs = [...rt.bus.latestMessages(roomId)];
  // Bug 1 check: ZERO synthetic `keelbay.replay/1` messages polluted the user's room!
  expect(afterRoomMsgs.some((m) => messageText(m).startsWith("keelbay.replay/1 "))).toBe(false);
  expect(afterRoomMsgs.length).toBe(beforeRoomCount);

  // REVISIONS = 2 check: first review rejected -> revised study ran -> second review passed -> 2x repeat replay qualified!
  expect(seenRevisionPrompt).toBe(true);
  expect(reviewRejectCount).toBe(2);
  const ov = await overview();
  const revisedSkill = ov.versions.find((v: any) => v.topic === "checksum-revised-practice");
  expect(revisedSkill).toBeTruthy();
  expect(revisedSkill.status).toBe("candidate");
  expect(revisedSkill.qualified).toBe(true);
  expect(revisedSkill.replayEvidence?.repeats).toBe(2);
  expect(revisedSkill.replayEvidence?.costSummary?.costPassed).toBe(true);

  // Gain report tool is callable by owner and reports enrolled regression cases!
  const gainRep = await call("learning_gain_report", { spec: "gain" });
  expect(gainRep.spec).toBe("GAIN_SPEC");
  expect(gainRep.totalCases).toBeGreaterThanOrEqual(1);
  expect(REVISIONS).toBe(2);
  expect(RERUNS).toBe(3);
});
