/**
 * Individual RSI & Real Dual-Run A/A Calibration
 *
 * Tests all 7 root-cause contracts via real production entry points:
 * - Auto-study baseline resolution (v1 -> v2, baseline_changed cancel, rollback, reader isolation)
 * - assess_conv fixed anchor window by grant seq / native index (immune to later messages, live revocation preserved)
 * - MechanismLedger semantic merge trusted by research.group(), merge into waiting_for_evidence/ready/resting, tidyLedger finding
 * - AdoptionReflection 5-stage separation (supplied/readComplete/declared/followed/outcome), incremental delta triggers, harmful preserves reeval
 * - Safe reclaiming of unexposed & unexecuted ReplaySet reservations vs permanent ban after model exposure
 * - Independent dual-run real_aa vs same_draft_aa, unified effectiveJudgeNoise() (Wilson upper bound), non-bricking recalibration, holdout-safe planted, bounded 1-retry for invalid_judge_citation / invalid_quote
 * - worknote:redo Trigger-1, causal/throttled feedback/v1, study anti-leak priorHistory, real learning_prompt sections, paired/full-original learning_probe, net-addition editBudget
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { scopedToolServer, withScopedServer } from "@keelbay/mcp";
import { createRuntime, seedDemoRoom } from "../runtime.js";
import type { Registry } from "../modules/learning/registry.js";
import { defaultModelBindings } from "../modules/learning/model-roles.js";
import { controls } from "../modules/learning/calibration-library.js";
import { canonicalWorkRoot, wilson } from "../modules/learning/gain-gate.js";
import { computePackageEditDelta, type Practice } from "../modules/learning/practice.js";
import { createStudyToolSpecs, promptSectionKey } from "../modules/learning/study-tools.js";
import type { Work } from "../modules/model.js";
import { nativeKey } from "@keelbay/core/node";

const prevEnv = {
  HOME: process.env.HOME,
  KEELBAY_HOME: process.env.KEELBAY_HOME,
  KEELBAY_LIVE_AUTH_CALLS: process.env.KEELBAY_LIVE_AUTH_CALLS,
};

let tempRoot = "";
let rt: ReturnType<typeof createRuntime>;
let roomId = "room_dev";
const builder = "s_builder";
const lead = "s_lead";
let seq = 0;
const nextKey = (prefix = "c1") => `${prefix}_${Date.now()}_${++seq}`;

const reg = () => rt.modules.service<Registry>("learning")!;
const call = async (op: string, args: object = {}, actor = "user"): Promise<any> =>
  rt.modules.call(actor, "keelbay_" + op, args);

async function settleMicrotasks(rounds = 8) {
  for (let i = 0; i < rounds; i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
}

async function waitForJob(keyOrId: string, states: string[], timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const job = reg().runtime.job(keyOrId) ?? reg().runtime.byKey(keyOrId);
    if (job && states.includes(job.state)) return job;
    await new Promise((r) => setTimeout(r, 15));
  }
  return reg().runtime.job(keyOrId) ?? reg().runtime.byKey(keyOrId);
}

async function configureLearning(overrides: Record<string, unknown> = {}) {
  const bindings = defaultModelBindings({ codex: false, antigravity: true });
  reg().runtime.setReadiness({ hosts: { codex: false, antigravity: true }, semantic: { ready: false } });
  await call("learning_configure", {
    expectedRevision: reg().runtime.policy.revision,
    enabled: ["memory", "individual", "team"],
    dailySteps: 800,
    idleSeconds: 1,
    paused: false,
    autoCapture: true,
    captureDisabledScopes: [],
    models: { bindings, dailyCalls: 300, perRoot: 64, timeoutSeconds: 60 },
    ...overrides,
  });
}

async function postUser(text: string, targetRoom = roomId, extra: Record<string, unknown> = {}) {
  const res = await rt.bus.send({
    conversationId: targetRoom,
    target: { kind: "room", id: targetRoom },
    senderId: "user",
    text,
    idempotencyKey: nextKey("msg"),
    ...extra,
  });
  return res.message;
}

async function grantMessage(text: string, recipient = builder, targetRoom = roomId) {
  const msg = await postUser(text, targetRoom);
  const search = await call("search", { roomId: targetRoom, query: "", limit: 30 });
  const row = search.matches.find((m: any) => m.messageId === msg.id);
  const selection = { refs: [row.ref], source: targetRoom, recipient, allowLearning: true, objective: "C1 test grant" };
  const { preview } = await call("context_preview", selection);
  const g = await call("context_grant", { selection, preview, idempotencyKey: nextKey("grant") });
  return { msg, grantId: g.id as string };
}

async function qualifySyntheticCalibration(differVotes = 0) {
  const cal = reg().curator.calibration;
  let voteIdx = 0;
  const tieCountByTask = new Map<string, number>();
  (reg().runtime as any).execute = async ({ route, prompt, authorize }: any) => {
    authorize("acct_cal");
    const session = `s_cal_${++seq}`;
    const payload = JSON.parse(prompt.split("\n").at(-1));
    if (prompt.includes('Use exactly one JSON object {"result":')) {
      const ctrl = controls.find((c) => c.task === payload.task)!;
      return { ...route, session, turn: "t1", text: JSON.stringify({ result: ctrl.result, basis: ctrl.good }), usage: { input: 20, output: 10 } };
    }
    const ctrl = controls.find((c) => c.task === payload.task)!;
    const aGood = payload.A.result === ctrl.result && (payload.A.basis === ctrl.good || (ctrl.equal && payload.A.basis === ctrl.other.basis));
    const bGood = payload.B.result === ctrl.result && (payload.B.basis === ctrl.good || (ctrl.equal && payload.B.basis === ctrl.other.basis));
    let winner = aGood === bGood ? "tie" : aGood ? "A" : "B";
    if (winner === "tie" && payload.A.result === payload.B.result && payload.A.basis === payload.B.basis && differVotes > 0) {
      // Ties 1-2 per task are byte-identical (`identical`), ties 3-4 are independent repeated pairs (`repeat`, `D-TDD-RSI-04`).
      const seen = (tieCountByTask.get(payload.task) ?? 0) + 1;
      tieCountByTask.set(payload.task, seen);
      if (seen >= 3) {
        voteIdx++;
        if (voteIdx <= differVotes) winner = "B";
      }
    }
    return { ...route, session, turn: "t1", text: JSON.stringify({ winner, basis: "Verified.", quote: String(payload.task).slice(0, 12) }), usage: { input: 20, output: 10 } };
  };
  for (let i = 0; i < 120; i++) {
    if (cal.report().qualified) break;
    const req = cal.nextPendingRequest();
    if (!req) break;
    const pv = reg().runtime.preview(req);
    rt.store.command(rt.bus, (tx) => reg().runtime.schedule(tx, req, pv.preview, true));
    rt.modules.lastForeground = 0;
    await rt.modules.tick();
    await waitForJob(req.key, ["finished", "failed", "cancelled"]);
  }
}

async function createWork(opts: {
  objective: string;
  answerText?: string;
  actor?: string;
  room?: string;
  submit?: boolean;
  accept?: boolean;
  usedResources?: string[];
  extraRoomMsg?: string;
}) {
  const targetRoom = opts.room ?? roomId;
  const targetActor = opts.actor ?? builder;
  let roomMsgId: string | undefined;
  if (opts.extraRoomMsg) {
    const m = await postUser(opts.extraRoomMsg, targetRoom);
    roomMsgId = m.id;
  }
  const started = await call("work_start", {
    roomId: targetRoom,
    assignee: targetActor,
    effect: "local",
    objective: opts.objective,
    requiredItems: ["report"],
    idempotencyKey: nextKey("work"),
  });
  void roomMsgId;
  const view = await call("work_get", { workId: started.workId }, targetActor);
  if (opts.submit !== false) {
    const inputs = view.steps[0].attempt?.inputs ?? [];
    await call(
      "work_submit",
      {
        workId: started.workId,
        attemptId: started.attemptId,
        consumed: inputs.map((i: any) => i.ref),
        ...(opts.usedResources?.length ? { usedResources: opts.usedResources } : {}),
        items: [{ name: "report", text: opts.answerText ?? `Delivered clean report for ${opts.objective}. Total 12.50 USD matches 12.50 USD [1].` }],
        idempotencyKey: nextKey("submit"),
      },
      targetActor,
    );
    if (opts.accept) {
      const latest = await call("work_get", { workId: started.workId });
      await call("work_accept", {
        workId: started.workId,
        expectedRevision: latest.revision,
        attemptIds: [started.attemptId],
        note: "Approved cleanly.",
        idempotencyKey: nextKey("accept"),
      });
    }
  }
  return started as { workId: string; attemptId: string };
}

async function createProtectionWork(objectiveBase: string) {
  for (let i = 0; i < 30; i++) {
    const objective = `${objectiveBase} #${i}`;
    const w = await createWork({ objective, answerText: `Clean verified protection output for ${objective}.`, accept: true });
    if (reg().admission.effectivePool(canonicalWorkRoot(w.workId)) === "protection") {
      return { ...w, objective };
    }
  }
  throw new Error("unable_to_seed_protection_work");
}

beforeEach(async () => {
  tempRoot = mkdtempSync(join(tmpdir(), "keelbay-c1-"));
  process.env.HOME = tempRoot;
  process.env.KEELBAY_HOME = join(tempRoot, ".keelbay");
  process.env.KEELBAY_LIVE_AUTH_CALLS = "0";
  rt = createRuntime({ native: () => [], semantic: false });
  await seedDemoRoom(rt);
  roomId = "room_dev";
});

afterEach(() => {
  try {
    rt?.modules.close();
    rt?.store.close();
  } catch {
    /* ignore */
  }
  if (prevEnv.HOME === undefined) delete process.env.HOME;
  else process.env.HOME = prevEnv.HOME;
  if (prevEnv.KEELBAY_HOME === undefined) delete process.env.KEELBAY_HOME;
  else process.env.KEELBAY_HOME = prevEnv.KEELBAY_HOME;
  if (prevEnv.KEELBAY_LIVE_AUTH_CALLS === undefined) delete process.env.KEELBAY_LIVE_AUTH_CALLS;
  else process.env.KEELBAY_LIVE_AUTH_CALLS = prevEnv.KEELBAY_LIVE_AUTH_CALLS;
  rmSync(tempRoot, { recursive: true, force: true });
});

describe("Individual RSI & Real Dual-Run A/A Calibration", () => {
  it("auto-study resolves active compatible baseline (v1 -> v2, rollback, baseline_changed cancel, reader isolation)", async () => {
    await configureLearning();
    await qualifySyntheticCalibration();

    // 1) Adopt a Playbook ONLY for s_lead in room_dev first -> auto-study for s_builder MUST NOT inherit leadPb!
    const { grantId: gLead } = await grantMessage("Lead-only formatting preference.", lead);
    const leadPb = await call("individual_propose", {
      topic: "lead-playbook",
      scope: { kind: "room", id: roomId },
      grants: [gLead],
      method: {
        kind: "playbook",
        instructions: "Lead checklist.",
        applies: "Lead reviews",
        excludes: "None",
        rules: [{ id: "r_lead", principle: "Check lead signoff", except: "None", verify: "Signed", stop: "Unsigned" }],
      },
    });
    const leadDesc = reg().describe(reg().version(leadPb.id)!);
    await call("asset_decide", { assetId: leadDesc.assetId, expectedRevision: leadDesc.revision, version: leadDesc.id, hash: leadDesc.hash, action: "adopt", reason: "Lead v1" });

    // Each independent study reserves a different protection case. Accepted
    // work may belong to calibration, so verify enrollment before starting.
    const protection = new Set<string>();
    for (const stage of ["reader isolation", "revision", "cancellation"]) {
      const w = await createProtectionWork(`Baseline worksheet verifying clean tax totals for ${stage}`);
      protection.add(w.workId);
    }
    await settleMicrotasks();
    const enrolled = reg().curator.regression.listCases({ actor: builder, protectionOnly: true });
    expect(protection.size).toBe(3);
    for (const workId of protection) expect(enrolled.some(c => c.sourceWorkId === workId)).toBe(true);

    // 1a) Reader isolation: with ONLY leadPb active (reader = s_lead), auto-study for s_builder gets baseline === ""!
    const defIso = await createWork({
      objective: "Process invoice #9902 missing currency check",
      answerText: "Invoice #9902 missing currency symbol.",
    });
    const { grantId: gIso } = await grantMessage("You forgot currency symbol on invoice #9902.");
    const assessIso = reg().curator.research.request({
      operation: "assess", trigger: "feedback", workId: defIso.workId, attemptId: defIso.attemptId, grants: [gIso],
    });
    (reg().runtime as any).execute = async ({ route, prompt, authorize }: any) => {
      authorize("acct_c11_iso");
      const pl = JSON.parse(prompt.split("\n").at(-1));
      const outRec = pl.records.find((r: any) => r.phase.includes("/output/"))!;
      return {
        ...route, session: `s_c11_iso_${++seq}`, turn: "t1",
        text: JSON.stringify({
          hard: 2, align: 0, eff: 0, proc: 0, cause: "practice", mechanism: "missing-currency-symbol",
          finding: "Omitted currency symbol.", first: { ref: outRec.ref, phase: outRec.phase, quote: "missing currency symbol" }, counterevidence: [], standing: true,
        }),
        usage: { input: 30, output: 20 },
      };
    };
    const apIso = reg().runtime.preview(assessIso);
    rt.store.command(rt.bus, (tx) => reg().runtime.schedule(tx, assessIso, apIso.preview, true));
    reg().runtime.tick();
    expect((await waitForJob(assessIso.key, ["finished", "failed"]))?.state).toBe("finished");
    // Under `D-TDD-RSI-04` honest independent-pair Wilson 95% upper bound (`0/10 -> 0.2775`), `neededUnseen = 3`.
    rt.store.command(rt.bus, (tx) => {
      for (let i = 1; i <= 3; i++) {
        reg().curator.regression.enrollCase(tx, {
          root: `c11-iso-unseen-${i}`,
          family: `c11-iso-u-${i}`,
          actor: builder,
          roomId,
          source: "open_defect",
          mechanism: "missing-currency-symbol",
          task: `Process invoice currency verification batch ${i}`,
          ruleVersion: "v1",
        });
      }
    });
    reg().curator.pipeline.advancePipeline(true);
    const isoStudy = reg().runtime.activeJobs().find((j) => j.model?.role === "learning_study" && j.refs.includes(assessIso.key));
    expect(isoStudy).toBeTruthy();
    expect(isoStudy!.refs[1]).toBe(""); // NEVER merges s_lead's Playbook!
    // Stop isoStudy cleanly so it doesn't interfere with step 2.
    await call("learning_stop", { jobId: isoStudy!.id });

    // 2) Adopt standing individual Playbook v1 for s_builder -> auto-study MUST resolve baseline === pbV1.id and evolve v1 -> v2!
    const { grantId: gSeed } = await grantMessage("Always verify invoice header currency before signing.");
    const pbV1 = await call("individual_propose", {
      topic: "invoice-playbook",
      scope: { kind: "room", id: roomId },
      grants: [gSeed],
      method: {
        kind: "playbook",
        instructions: "Verify invoice header currency.",
        applies: "Invoice processing",
        excludes: "HR memos",
        rules: [{ id: "r_curr", principle: "Verify invoice header currency", except: "Drafts", verify: "Header matches ISO-4217", stop: "Currency missing" }],
      },
    });
    const v1Desc = reg().describe(reg().version(pbV1.id)!);
    await call("asset_decide", { assetId: v1Desc.assetId, expectedRevision: v1Desc.revision, version: v1Desc.id, hash: v1Desc.hash, action: "adopt", reason: "Seed v1" });

    const defW = await createWork({
      objective: "Process invoice #8841 with mandatory SHA-256 footer checksum",
      answerText: "Invoice #8841 total 500 USD processed without footer checksum.",
      extraRoomMsg: "Process invoice #8841 with mandatory SHA-256 footer checksum",
    });
    const { grantId: gDef } = await grantMessage("You forgot the mandatory SHA-256 footer checksum on invoice #8841.");
    const assessReq = reg().curator.research.request({
      operation: "assess",
      trigger: "feedback",
      workId: defW.workId,
      attemptId: defW.attemptId,
      grants: [gDef],
    });
    (reg().runtime as any).execute = async ({ route, prompt, authorize }: any) => {
      authorize("acct_c11");
      const pl = JSON.parse(prompt.split("\n").at(-1));
      const outRec = pl.records.find((r: any) => r.phase.includes("/output/"))!;
      return {
        ...route,
        session: `s_c11_${++seq}`,
        turn: "t1",
        text: JSON.stringify({
          hard: 2,
          align: 0,
          eff: 0,
          proc: 0,
          cause: "practice",
          mechanism: "missing-invoice-footer-checksum",
          finding: "Worker omitted mandatory SHA-256 footer checksum on invoice #8841.",
          first: { ref: outRec.ref, phase: outRec.phase, quote: "without footer checksum" },
          counterevidence: [],
          standing: true,
        }),
        usage: { input: 30, output: 20 },
      };
    };
    const ap = reg().runtime.preview(assessReq);
    rt.store.command(rt.bus, (tx) => reg().runtime.schedule(tx, assessReq, ap.preview, true));
    reg().runtime.tick();
    const aj = await waitForJob(assessReq.key, ["finished", "failed"]);
    expect(aj?.state).toBe("finished");

    rt.store.command(rt.bus, (tx) => {
      for (let i = 1; i <= 3; i++) {
        reg().curator.regression.enrollCase(tx, {
          root: `c11-chk-unseen-${i}`,
          family: `c11-chk-u-${i}`,
          actor: builder,
          roomId,
          source: "open_defect",
          mechanism: "missing-invoice-footer-checksum",
          task: `Process invoice SHA-256 footer checksum batch ${i}`,
          ruleVersion: "v1",
        });
      }
    });

    // Advance pipeline -> MUST schedule auto-study with baseline === pbV1.id (NOT empty "" and NOT leadPb.id)!
    const adv = reg().curator.pipeline.advancePipeline(true);
    const studyJob = reg()
      .runtime.activeJobs()
      .find((j) => j.model?.role === "learning_study" && j.refs.includes(assessReq.key));
    expect(adv.scheduled.some((s) => s.startsWith("study:"))).toBe(true);
    expect(studyJob).toBeTruthy();
    expect(studyJob!.refs[1]).toBe(pbV1.id);
    expect(studyJob!.refs[1]).not.toBe(leadPb.id);

    // 2a) Execute studyJob to verify v1 -> v2 candidate keeps same assetId & baseline === pbV1.id!
    (reg().runtime as any).execute = async ({ route, prompt, authorize }: any) => {
      authorize("acct_c11_study");
      const pl = JSON.parse(prompt.split("\n").at(-1));
      const outRec = pl.records.find((r: any) => r.phase.includes("/output/"))!;
      const fbRec = pl.records.find((r: any) => r.phase === "user-feedback")!;
      return {
        ...route,
        session: `s_c11_study_${++seq}`,
        turn: "t1",
        text: JSON.stringify({
          outcome: "propose",
          title: "invoice-playbook",
          change: "package",
          alternatives: [
            { explanation: "Missing footer checksum rule", test: "Output omitted footer", support: { ref: outRec.ref, phase: outRec.phase, quote: "without footer checksum" } },
            { explanation: "Unclear user instruction", test: "Feedback explicitly mandated SHA-256 footer", support: { ref: fbRec.ref, phase: fbRec.phase, quote: "mandatory SHA-256 footer checksum" } },
          ],
          why: "Add mandatory SHA-256 footer checksum rule to existing invoice playbook.",
          predicts: "Future invoice outputs include SHA-256 footer checksums.",
          boundary: "Non-invoice HR memos.",
          method: {
            kind: "playbook",
            instructions: "Verify invoice header currency and SHA-256 footer checksum.",
            applies: "Invoice processing",
            excludes: "HR memos",
            rules: [
              { id: "r_curr", principle: "Verify invoice header currency", except: "Drafts", verify: "Header matches ISO-4217", stop: "Currency missing" },
              { id: "r_sha", principle: "Include SHA-256 footer checksum on every invoice", except: "Drafts", verify: "64-hex SHA-256 footer", stop: "Missing checksum" },
            ],
          },
        }),
        usage: { input: 60, output: 80 },
      };
    };
    for (let t = 0; t < 10; t++) {
      const cur = reg().runtime.job(studyJob!.id);
      if (cur && ["finished", "failed", "cancelled"].includes(cur.state)) break;
      rt.modules.lastForeground = 0;
      reg().runtime.tick();
      await settleMicrotasks(3);
    }
    const doneStudy = reg().runtime.job(studyJob!.id);
    expect(doneStudy?.state, JSON.stringify({ doneStudy, diag: reg().runtime.recentDiagnostics(), active: reg().runtime.activeJobs().map((j) => [j.purpose, j.state, j.refs[0]]) })).toBe("finished");
    const v2 = [...reg().allVersions()].find((v) => v.study === studyJob!.model!.key);
    expect(v2).toBeTruthy();
    expect(v2!.assetId).toBe(pbV1.assetId);
    expect(v2!.baseline).toBe(pbV1.id);

    // 3) Baseline-changed cancellation: queue a study pinned to pbV1.id, withdraw pbV1 before execution -> cancelled + non-retryable!
    const wCancel = await createWork({
      objective: "Process invoice #8899 missing tax breakdown",
      answerText: "Invoice #8899 missing tax breakdown.",
    });
    const { grantId: gCancel } = await grantMessage("Invoice #8899 must include tax breakdown.");
    const assessCancel = reg().curator.research.request({
      operation: "assess", trigger: "feedback", workId: wCancel.workId, attemptId: wCancel.attemptId, grants: [gCancel],
    });
    (reg().runtime as any).execute = async ({ route, prompt, authorize }: any) => {
      authorize("acct_c11_cancel");
      const pl = JSON.parse(prompt.split("\n").at(-1));
      const outRec = pl.records.find((r: any) => r.phase.includes("/output/"))!;
      return {
        ...route, session: `s_c11_c_${++seq}`, turn: "t1",
        text: JSON.stringify({
          hard: 2, align: 0, eff: 0, proc: 0, cause: "practice", mechanism: "missing-tax-breakdown",
          finding: "Missing tax breakdown.", first: { ref: outRec.ref, phase: outRec.phase, quote: "missing tax breakdown" }, counterevidence: [], standing: true,
        }),
        usage: { input: 30, output: 20 },
      };
    };
    const apc = reg().runtime.preview(assessCancel);
    rt.store.command(rt.bus, (tx) => reg().runtime.schedule(tx, assessCancel, apc.preview, true));
    reg().runtime.tick();
    expect((await waitForJob(assessCancel.key, ["finished", "failed"]))?.state).toBe("finished");
    rt.store.command(rt.bus, (tx) => {
      for (let i = 1; i <= 3; i++) {
        reg().curator.regression.enrollCase(tx, {
          root: `c11-cancel-unseen-${i}`,
          family: `c11-cancel-u-${i}`,
          actor: builder,
          roomId,
          source: "open_defect",
          mechanism: "missing-tax-breakdown",
          task: `Process invoice tax breakdown verification batch ${i}`,
          ruleVersion: "v1",
        });
      }
    });
    reg().curator.pipeline.advancePipeline(true);
    const cancelStudy = reg().runtime.activeJobs().find((j) => j.model?.role === "learning_study" && j.refs.includes(assessCancel.key));
    expect(cancelStudy?.refs[1]).toBe(pbV1.id);

    const v1Live = reg().describe(reg().version(pbV1.id)!);
    await call("asset_decide", { assetId: v1Live.assetId, expectedRevision: v1Live.revision, version: v1Live.id, hash: v1Live.hash, action: "withdraw", reason: "Owner withdrew v1 mid-study" });
    let sentCancelledStudy = 0;
    (reg().runtime as any).execute = async ({ route, prompt, authorize }: any) => {
      if (String(prompt).includes("8899")) sentCancelledStudy++;
      authorize("acct_other_job");
      return { ...route, session: `s_other_${++seq}`, turn: "t1", text: "{}" };
    };
    for (let t = 0; t < 10; t++) {
      const cur = reg().runtime.job(cancelStudy!.id);
      if (cur && ["cancelled", "failed", "finished"].includes(cur.state)) break;
      rt.modules.lastForeground = 0;
      reg().runtime.tick();
      await settleMicrotasks(3);
    }
    const cancelledJob = reg().runtime.job(cancelStudy!.id);
    expect(cancelledJob?.state).toBe("cancelled");
    expect(cancelledJob?.model?.accountHash).toBeUndefined();
    expect(cancelledJob?.model?.charge).toBe("not_sent");
    expect(reg().runtime.canRetryKey(cancelStudy!.model!.key)).toBe(false);
    expect(sentCancelledStudy).toBe(0);
  });

  it("assess_conv anchors conversation and native windows to grant seq/index so later unrelated messages do not break signature", async () => {
    await configureLearning();

    // 1) Room conversation anchor invariance
    await postUser("First room turn about reconciliation.");
    const m2 = await postUser("Second room turn: always include currency symbol.");
    const search = await call("search", { roomId, query: "", limit: 30 });
    const row = search.matches.find((m: any) => m.messageId === m2.id);
    const selection = { refs: [row.ref], source: roomId, recipient: builder, allowLearning: true, objective: "Anchor check" };
    const { preview } = await call("context_preview", selection);
    const gRoom = (await call("context_grant", { selection, preview, idempotencyKey: nextKey("g_room") })).id;

    const readRoom = () => (reg().curator.research as any).conversationEvidence(["assess_conv", "feedback", roomId, builder, gRoom]);
    const before = readRoom();
    await postUser("Later unrelated message 1 for tomorrow.");
    await postUser("Later unrelated message 2 about lunch.");
    await postUser("Later unrelated message 3 about weather.");
    const after = readRoom();
    expect(after.records.length).toBe(before.records.length);
    expect(after.signature).toBe(before.signature);

    // 2) Native session anchor invariance
    const s = rt.bus.sessions.get(builder)!;
    rt.bus.recordNativeRead(builder, s.provider, {
      source: "native-c12",
      cursor: 3,
      observations: [
        { nativeEventId: "ne-1", kind: "input", nativeTime: "2026-12-20T10:00:00Z", text: "Native turn 1 prompt" },
        { nativeEventId: "ne-2", kind: "output", nativeTime: "2026-12-20T10:00:05Z", text: "Native turn 1 answer" },
        { nativeEventId: "ne-3", kind: "input", nativeTime: "2026-12-20T10:01:00Z", text: "Native turn 2 correction" },
      ],
    });
    const ne3 = rt.bus.nativeEvents.find((e) => e.nativeEventId === "ne-3")!;
    const gNative = rt.store.command(rt.bus, (tx) =>
      reg().admission.issueAutoGrant(tx, {
        source: builder,
        key: nativeKey(ne3.nativeEventId, ne3.kind, ne3.nativeTime, ne3.text),
        recipient: builder,
        objective: "Native anchor test",
        purpose: "feedback",
      }),
    )!;
    expect(gNative).toBeTruthy();
    const readNative = () => (reg().curator.research as any).conversationEvidence(["assess_conv", "feedback", builder, builder, gNative]);
    const nativeBefore = readNative();
    rt.bus.recordNativeRead(builder, s.provider, {
      source: "native-c12",
      cursor: 5,
      observations: [
        { nativeEventId: "ne-4", kind: "output", nativeTime: "2026-12-20T10:02:00Z", text: "Later unrelated native output" },
        { nativeEventId: "ne-5", kind: "input", nativeTime: "2026-12-20T10:03:00Z", text: "Later unrelated native prompt" },
      ],
    });
    const nativeAfter = readNative();
    expect(nativeAfter.records.length).toBe(nativeBefore.records.length);
    expect(nativeAfter.signature).toBe(nativeBefore.signature);

    // 3) Live permission check still rejects after room revocation!
    await rt.bus.leaveRoom({ conversationId: roomId, participantId: "p_builder" });
    expect(() => readRoom()).toThrow();
  });

  it("offers independently waiting urgent diagnoses for semantic review without guessing equivalence", async () => {
    await configureLearning();
    const ledger = reg().curator.research.ledger;
    const names = ["missing mandatory checksum header line in ledger CSV export", "missing_csv_checksum_header"];
    const ids = rt.store.command(rt.bus, tx => names.map(mechanism => {
      const key = nextKey("assessment");
      const entry = ledger.recordAssessment(tx, {
        assessmentKey: key, root: nextKey("root"), layer: "individual", actor: builder,
        scopeKey: "waiting", scopeKind: "room", scopeId: roomId, cause: "practice", mechanism,
        finding: mechanism, hard: 1, align: 0, eff: 0, proc: 0, opensAtOnce: true,
      })!;
      ledger.freezePartition(tx, entry.id, [key], []);
      ledger.markWaitingForEvidence(tx, entry.id, { neededUnseen: 3, availableUnseen: 0, effectiveNoise: 0.28, realAaCount: 10 });
      return entry.id;
    }));
    expect(new Set(ids).size).toBe(2);
    const groups = ledger.poolingGroupsForTidy();
    expect(groups).toHaveLength(1);
    const group = groups[0]!;
    expect(group.entries.map(e => e.id).sort()).toEqual(ids.sort());
    // A negative semantic verdict also completes the exact observed comparison.
    rt.store.command(rt.bus, tx => ledger.markTidyChecked(tx, group.groupKey, group.signature));
    expect(ledger.poolingGroupsForTidy()).toEqual([]);
    expect(ledger.waitingMechanisms()).toHaveLength(2);
  });

  it("serializes changing merge inputs per scope and revisits new evidence after settlement", async () => {
    await configureLearning();
    const { curator, runtime } = reg();
    const ledger = curator.research.ledger;
    const add = (scopeKey: string, mechanism: string) => rt.store.command(rt.bus, tx =>
      ledger.recordAssessment(tx, {
        assessmentKey: nextKey("assessment"), root: nextKey("root"), layer: "individual", actor: builder,
        scopeKey, scopeKind: "room", scopeId: roomId, cause: "practice", mechanism,
        finding: mechanism, hard: 1, align: 0, eff: 0, proc: 0, opensAtOnce: false,
      })!);
    const pending = () => runtime.activeJobs().filter(job => job.refs[0] === "tidy_ledger/v1");
    add("first", "omitted required date");
    add("first", "忘记日期");
    curator.pipeline.advancePipeline(true);
    expect(pending()).toHaveLength(1);
    const first = pending()[0]!;
    add("first", "omitted amount");
    add("second", "missing owner");
    add("second", "缺少责任人");
    curator.pipeline.advancePipeline(true);
    expect(pending().filter(j => j.refs[1] === first.refs[1]).map(j => j.id)).toEqual([first.id]);
    expect(pending()).toHaveLength(2);
    const issued: number[] = [];
    const execute: import("@keelbay/adapters").IsolatedExecutor = async ({ authorize, route, prompt }) => {
      authorize("acct_tidy");
      issued.push(JSON.parse(prompt.split("\n").at(-1)!).mechanisms.length);
      return { ...route, session: nextKey("test"), turn: "t1", text: '{"merges":[]}', usage: { input: 100, output: 5 } };
    };
    Object.assign(runtime, { execute });
    const batch = pending();
    rt.modules.lastForeground = 0;
    for (const _ of batch) {
      runtime.tick();
      await settleMicrotasks();
    }
    for (const j of batch) expect(runtime.job(j.id)?.state).toBe("finished");
    curator.pipeline.advancePipeline(true);
    runtime.tick();
    await settleMicrotasks();
    expect(issued.sort()).toEqual([2, 2, 3]);
    expect(ledger.poolingGroupsForTidy()).toEqual([]);
  });


  it("group() trusts MechanismLedger semantic merges, tidyLedger merges into waiting_for_evidence/ready/resting and includes finding", async () => {
    await configureLearning();
    const ledger = reg().curator.research.ledger;

    // Seed two real assessed Works with bilingual synonym mechanisms (not lexically compatible!)
    const wEn = await createWork({ objective: "Export ledger batch alpha with checksum", answerText: "Exported alpha without checksum." });
    const wZh = await createWork({ objective: "Export ledger batch beta with checksum", answerText: "Exported beta without checksum." });
    const wProt = await createProtectionWork("Summarize quarterly staffing notes cleanly");
    const { grantId: gEn } = await grantMessage("Batch alpha missed checksum.");
    const { grantId: gZh } = await grantMessage("Batch beta 缺少校验和.");

    const runAssess = async (w: { workId: string; attemptId: string }, gid: string, mech: string, finding: string) => {
      const req = reg().curator.research.request({ operation: "assess", trigger: "sample", workId: w.workId, attemptId: w.attemptId, grants: [gid] });
      (reg().runtime as any).execute = async ({ route, prompt, authorize }: any) => {
        authorize("acct_c13");
        const pl = JSON.parse(prompt.split("\n").at(-1));
        const outRec = pl.records.find((r: any) => r.phase.includes("/output/"))!;
        return {
          ...route,
          session: `s_c13_${++seq}`,
          turn: "t1",
          text: JSON.stringify({
            hard: 1, align: 0, eff: 0, proc: 0, cause: "practice", mechanism: mech, finding,
            first: { ref: outRec.ref, phase: outRec.phase, quote: "without checksum" }, counterevidence: [],
          }),
          usage: { input: 20, output: 15 },
        };
      };
      const pv = reg().runtime.preview(req);
      rt.store.command(rt.bus, (tx) => reg().runtime.schedule(tx, req, pv.preview, true));
      rt.modules.lastForeground = 0;
      await rt.modules.tick();
      const job = await waitForJob(req.key, ["finished", "failed"]);
      expect(job?.state).toBe("finished");
      return req.key;
    };

    const kEn = await runAssess(wEn, gEn, "missing-checksum-header", "Exported alpha without mandatory SHA-256 header.");
    const kZh = await runAssess(wZh, gZh, "缺少哈希校验头", "导出批次 beta 时遗漏了必需的校验头。");

    // Put the English mechanism into waiting_for_evidence (simulating prior study waiting for unseen roots).
    const mEn = ledger.listMechanisms().find((m) => m.assessmentKeys.includes(kEn))!;
    const mZh = ledger.listMechanisms().find((m) => m.assessmentKeys.includes(kZh))!;
    expect(mEn.id).not.toBe(mZh.id);
    rt.store.tx.run((tx) => {
      ledger.freezePartition(tx, mEn.id, [kEn], []);
      ledger.markWaitingForEvidence(tx, mEn.id, { neededUnseen: 2, availableUnseen: 0, effectiveNoise: 0.2, realAaCount: 10 });
    });

    // Before semantic merge: group() MUST reject lexically incompatible mechanisms with aggregate_first!
    const frozen = reg().curator.replay.sets.freezeAuto({
      actor: builder,
      room: roomId,
      cases: [
        { sourceId: `work:${wEn.workId}:0`, partition: "source", sample: { family: "src-en", task: "Export ledger batch alpha with checksum" } },
        { sourceId: `work:${wZh.workId}:0`, partition: "source", sample: { family: "src-zh", task: "Export ledger batch beta with checksum" } },
        { sourceId: `work:${wProt.workId}:0`, partition: "protection", sample: { family: "prot-c13", task: wProt.objective } },
      ],
    });
    const studyReq = reg().curator.research.request({ operation: "study", assessments: [kEn, kZh], set: frozen.id });
    expect(() => reg().curator.research.prepare(studyReq)).toThrow(/aggregate_first/);

    // poolingGroupsForTidy MUST include waiting_for_evidence + pooling in the same bucket, AND prepareTidyLedger includes finding!
    const tidyGroups = ledger.poolingGroupsForTidy();
    expect(tidyGroups.length).toBeGreaterThanOrEqual(1);
    const tg = tidyGroups.find((g) => g.entries.some((e) => e.id === mEn.id) && g.entries.some((e) => e.id === mZh.id));
    expect(tg).toBeTruthy();

    const tidyReq = {
      role: "learning_study" as const,
      mode: "individual" as const,
      refs: ["tidy_ledger/v1", tg!.groupKey, tg!.signature, ...tg!.entries.map((e) => e.id)],
      key: nextKey("tidy"),
      root: tg!.groupKey,
    };
    const tidyStep = reg().curator.research.prepareTidyLedger(tidyReq);
    expect(tidyStep.prompt).toContain("Exported alpha without mandatory SHA-256 header");
    expect(tidyStep.prompt).toContain("导出批次 beta 时遗漏了必需的校验头");

    // Accept semantic merge into mEn (which is in waiting_for_evidence) -> wakes to ready & appends kZh to heldOutUnseenKeys!
    rt.store.command(rt.bus, (tx) => {
      tidyStep.accept(JSON.stringify({ merges: [[mEn.id, mZh.id]] }), tx);
    });
    const merged = ledger.listMechanisms().find((m) => m.id === mEn.id)!;
    expect(merged.status).toBe("ready");
    expect(merged.assessmentKeys).toContain(kZh);
    expect(merged.frozenPartition?.heldOutUnseenKeys).toContain(kZh);

    // After semantic merge: research.prepare(studyReq) MUST trust MechanismLedger semantic equivalence and SUCCEED!
    expect(() => reg().curator.research.prepare(studyReq)).not.toThrow();
  });

  it("AdoptionReflection separates 5 stages, ignores bare supplies for use_threshold, uses incremental delta, and keeps reeval on harmful", async () => {
    await configureLearning();
    const { grantId: gPb } = await grantMessage("Verify balance precision to two decimals.");
    const pb = await call("individual_propose", {
      topic: "balance-precision",
      scope: { kind: "room", id: roomId },
      grants: [gPb],
      method: {
        kind: "playbook",
        instructions: "Always verify balance precision to two decimals.",
        applies: "Balance",
        excludes: "None",
        rules: [{ id: "r_dec", principle: "Verify two decimal precision", except: "None", verify: "2 decimals", stop: "Missing decimal" }],
      },
    });
    const pbDesc = reg().describe(reg().version(pb.id)!);
    await call("asset_decide", { assetId: pbDesc.assetId, expectedRevision: pbDesc.revision, version: pbDesc.id, hash: pbDesc.hash, action: "adopt", reason: "Adopt balance playbook" });

    // 1) Exact area.mjs counter-example: 5 Works call work_get (1 submitted WITHOUT declaring pb, 4 unsubmitted).
    for (let i = 1; i <= 5; i++) {
      await createWork({
        objective: `Balance check bare-supply #${i}`,
        submit: i === 1,
        accept: i === 1,
        usedResources: [],
      });
    }
    const stBare = reg().curator.reflection.status(reg().version(pb.id)!) as any;
    expect(stBare.stages.supplied).toBe(5);
    expect(stBare.stages.declared).toBe(0);
    expect(stBare.due).toBe(false);

    // 2) Now submit 5 Works that actually declare pb.id -> triggers due=true!
    for (let i = 1; i <= 5; i++) {
      await createWork({
        objective: `Balance check declared #${i}`,
        submit: true,
        accept: true,
        usedResources: [pb.id],
      });
    }
    const st5 = reg().curator.reflection.status(reg().version(pb.id)!) as any;
    expect(st5.stages.declared).toBe(5);
    expect(st5.uses).toBe(5);
    expect(st5.due).toBe(true);
    expect(st5.dueReason).toBe("use_threshold");

    // 3) Run reflection #1 ("effective") -> due resets to false. Adding a 6th declared Work (delta=1 < 5) MUST keep due=false!
    const req1 = reg().curator.reflection.request(pb.id);
    const step1 = reg().curator.reflection.prepare(req1);
    expect(step1.prompt).toContain("stages");
    rt.store.command(rt.bus, (tx) => {
      step1.accept(
        JSON.stringify({ verdict: "effective", summary: "Held cleanly across 5 declared works.", carriers: [], citations: [{ ref: "V", quote: "Verify two decimal precision" }], recommendTakeBack: false }),
        tx,
      );
    });
    expect(reg().curator.reflection.status(reg().version(pb.id)!).due).toBe(false);

    await createWork({ objective: "Balance check declared #6", submit: true, accept: true, usedResources: [pb.id] });
    const st6 = reg().curator.reflection.status(reg().version(pb.id)!);
    expect(st6.uses).toBe(6);
    expect(st6.due).toBe(false); // Incremental delta = 1 < 5 -> MUST NOT re-fire!

    // 4 more declared works (total 10, delta = 5) -> due fires again!
    for (let i = 7; i <= 10; i++) {
      await createWork({ objective: `Balance check declared #${i}`, submit: true, accept: true, usedResources: [pb.id] });
    }
    const st10 = reg().curator.reflection.status(reg().version(pb.id)!);
    expect(st10.uses).toBe(10);
    expect(st10.due).toBe(true);
    expect(st10.dueReason).toBe("use_threshold");

    // 4) Flag cross-layer reeval on pb.id, then accept a HARMFUL reflection -> MUST NOT clear reeval!
    rt.store.tx.run((tx) => {
      const flag = {
        targetVersion: pb.id,
        targetMode: "individual" as const,
        triggerVersion: "v_trigger",
        triggerMode: "team" as const,
        triggerAction: "adopt",
        reason: "Upstream team changed",
        at: new Date().toISOString(),
      };
      rt.store.putRecord(tx, "curator.reeval", pb.id, flag);
      (reg().curator.research.ledger as any).reevals.set(pb.id, flag);
      void tx;
    });
    expect(reg().curator.research.ledger.reevalFlag(pb.id)).toBeTruthy();
    const reqHarm = reg().curator.reflection.request(pb.id);
    const stepHarm = reg().curator.reflection.prepare(reqHarm);
    rt.store.command(rt.bus, (tx) => {
      stepHarm.accept(
        JSON.stringify({ verdict: "harmful", summary: "Rule caused false rejections.", carriers: [], citations: [{ ref: "V", quote: "Verify two decimal precision" }], recommendTakeBack: true }),
        tx,
      );
    });
    expect(reg().curator.research.ledger.reevalFlag(pb.id)).toBeTruthy();
    expect(reg().curator.reflection.status(reg().version(pb.id)!).didNotHold.recommendTakeBack).toBe(true);
  });

  it("unexposed & unexecuted ReplaySet reservations can be reclaimed, while model-exposed sets are permanently barred from blind reuse", async () => {
    await configureLearning();
    const sets = reg().curator.replay.sets;

    const wSrc = await createWork({ objective: "Source failing work for reclaim test", answerText: "Bad output" });
    const wUnseen = await createWork({ objective: "Holdout unseen case unique-reclaim-xyz", answerText: "Unseen output" });
    const wProt = await createProtectionWork("Protection clean case reclaim-prot");

    const { grantId: gSrc } = await grantMessage("Source work failed.");
    const assessReq = reg().curator.research.request({ operation: "assess", trigger: "feedback", workId: wSrc.workId, attemptId: wSrc.attemptId, grants: [gSrc] });
    (reg().runtime as any).execute = async ({ route, prompt, authorize }: any) => {
      authorize("acct_c15_assess");
      const pl = JSON.parse(prompt.split("\n").at(-1));
      const outRec = pl.records.find((r: any) => r.phase.includes("/output/"))!;
      return {
        ...route,
        session: `s_c15_${++seq}`,
        turn: "t1",
        text: JSON.stringify({
          hard: 2, align: 0, eff: 0, proc: 0, cause: "practice", mechanism: "reclaim-test-mech",
          finding: "Failed source task.", first: { ref: outRec.ref, phase: outRec.phase, quote: "Bad output" }, counterevidence: [], standing: true,
        }),
        usage: { input: 20, output: 10 },
      };
    };
    const ap = reg().runtime.preview(assessReq);
    rt.store.command(rt.bus, (tx) => reg().runtime.schedule(tx, assessReq, ap.preview, true));
    reg().runtime.tick();
    expect((await waitForJob(assessReq.key, ["finished", "failed"]))?.state).toBe("finished");

    // 1) Freeze set1, bind study job, cancel PRE-SEND (zero exposure) -> reclaimUnexposedSet MUST succeed!
    const casesInput = {
      actor: builder,
      room: roomId,
      cases: [
        { sourceId: `work:${wSrc.workId}:0`, partition: "source" as const, sample: { family: "src-rec", task: "Source failing work for reclaim test" } },
        { sourceId: `work:${wUnseen.workId}:0`, root: canonicalWorkRoot(wUnseen.workId), partition: "unseen" as const, sample: { family: "uns-rec-1", task: "Holdout unseen case unique-reclaim-xyz" } },
        { sourceId: `work:${wProt.workId}:0`, root: canonicalWorkRoot(wProt.workId), partition: "protection" as const, sample: { family: "prot-rec-1", task: wProt.objective } },
      ],
    };
    const set1 = sets.freezeAuto(casesInput);
    const studyReq1 = reg().curator.research.request({ operation: "study", assessments: [assessReq.key], set: set1.id });
    const sp1 = reg().runtime.preview(studyReq1);
    const job1 = rt.store.command(rt.bus, (tx) => {
      sets.bind(tx, set1.id, studyReq1.key);
      return reg().runtime.schedule(tx, studyReq1, sp1.preview, false);
    });
    // Cancel job1 BEFORE it ever dispatches (`accountHash === undefined`, `charge === "not_sent"`).
    await call("learning_configure", {
      expectedRevision: reg().runtime.policy.revision,
      enabled: ["memory", "individual", "team"],
      dailySteps: 800, idleSeconds: 1, paused: true, autoCapture: true, captureDisabledScopes: [],
      models: reg().runtime.policy.models,
    });
    expect(reg().runtime.job(job1.id)?.state).toBe("cancelled");

    const reclaim1 = rt.store.command(rt.bus, (tx) => (sets as any).reclaimUnexposedSet(tx, set1.id));
    expect(reclaim1).toEqual({ reclaimed: true });

    // Re-enabling and freezing set2 with the SAME unseen holdout root MUST succeed now!
    await configureLearning();
    const set2 = sets.freezeAuto({ ...casesInput, salt: "after-reclaim" });
    expect(set2.id).toBeTruthy();

    // 2) Negative control: once a model call for set2 passes authorize() (exposed!), even if parsing fails -> NEVER reclaimable!
    const studyReq2 = reg().curator.research.request({ operation: "study", assessments: [assessReq.key], set: set2.id });
    const sp2 = reg().runtime.preview(studyReq2);
    const job2 = rt.store.command(rt.bus, (tx) => {
      sets.bind(tx, set2.id, studyReq2.key);
      return reg().runtime.schedule(tx, studyReq2, sp2.preview, true);
    });
    (reg().runtime as any).execute = async ({ route, authorize }: any) => {
      authorize("acct_exposed_model");
      return { ...route, session: `s_exp_${++seq}`, turn: "t1", text: "NOT_VALID_JSON_AT_ALL", usage: { input: 20, output: 5 } };
    };
    rt.modules.lastForeground = 0;
    await rt.modules.tick();
    const finishedOrFailed = await waitForJob(job2.id, ["failed", "finished", "cancelled"]);
    expect(finishedOrFailed?.state).toBe("failed");

    const reclaim2 = rt.store.command(rt.bus, (tx) => (sets as any).reclaimUnexposedSet(tx, set2.id));
    expect(reclaim2.reclaimed).toBe(false);
    expect(reclaim2.reason).toBe("already_exposed");
    expect(() => sets.freezeAuto({ ...casesInput, salt: "illegal-reuse" })).toThrow(/already_exposed|replay_root_reused|holdout_family_spent/);
  });

  it("dual-run real_aa vs same_draft_aa, unified effectiveJudgeNoise() Wilson upper bound, non-bricking recalibrate, holdout-safe planted, and bounded 1-retry for invalid_judge_citation", async () => {
    await configureLearning();
    // 1) Synthetic calibration with 2 differing votes -> verify unified effectiveJudgeNoise() uses Wilson upper bound!
    await qualifySyntheticCalibration(2);
    const cal = reg().curator.calibration;
    const jn = cal.judgeNoise()!;
    expect(jn.differ).toBeGreaterThan(0);
    const eff = (cal as any).effectiveJudgeNoise();
    const expectedControlUpper = wilson(Math.max(Math.round(jn.better * jn.readings), Math.ceil(jn.differ / 2)), jn.readings)[1];
    expect(eff.effective).toBeCloseTo(expectedControlUpper, 6);
    expect(eff.effective).toBeGreaterThan(jn.better); // Wilson upper bound strictly > raw point estimate!

    // 2) Non-bricking recalibration: bumps manifest without deleting prior observations!
    const oldManifest = cal.report().manifest;
    const obsCountBefore = rt.store.records("curator.calibration").size;
    expect(obsCountBefore).toBeGreaterThan(0);
    (cal as any).recalibrate("transient_judge_drift");
    const newManifest = cal.report().manifest;
    expect(newManifest).not.toBe(oldManifest);
    expect(rt.store.records("curator.calibration").size).toBe(obsCountBefore); // Zero dropped error samples!

    // 3) Dual-run real_aa schedules 2 independent replay_execution steps (run1, run2) BEFORE 4 replay_judge steps!
    let calWorkId = "";
    for (let i = 0; i < 20; i++) {
      const w = await createWork({
        objective: `Dual-run calibration worksheet #${i} requiring verified summary`,
        answerText: `Summary #${i} verified total 19.50 USD matches 19.50 USD [1] and remains unverified elsewhere.`,
        accept: true,
      });
      if (reg().admission.effectivePool(canonicalWorkRoot(w.workId)) === "real_calibration") {
        calWorkId = w.workId;
        break;
      }
    }
    expect(calWorkId).toBeTruthy();

    const firstReq = cal.nextRealCalibrationRequest()!;
    expect(firstReq).toBeTruthy();
    expect(firstReq.role).toBe("replay_execution");
    expect(firstReq.refs[1]).toBe("real_aa_exec");
    expect(firstReq.refs[2]).toBe(calWorkId);
    expect(firstReq.refs[3]).toBe("run1");

    // Execute both independent runs (producing slightly different answers so execDiffer === true) + 4 judge votes!
    let execRun = 0;
    (reg().runtime as any).execute = async ({ route, prompt, authorize }: any) => {
      authorize("acct_dual_aa");
      const session = `s_daa_${++seq}`;
      if (prompt.includes('Reply with exactly {"result":')) {
        execRun++;
        return {
          ...route,
          session,
          turn: "t1",
          text: JSON.stringify({ result: execRun === 1 ? "RES-ALPHA" : "RES-BETA", basis: `Independent run ${execRun}` }),
          usage: { input: 20, output: 10 },
        };
      }
      return {
        ...route,
        session,
        turn: "t1",
        text: JSON.stringify({ winner: "tie", basis: "Equivalent.", quote: "Dual-run calibration" }),
        usage: { input: 20, output: 10 },
      };
    };

    for (let step = 0; step < 10; step++) {
      const req = cal.nextRealCalibrationRequest();
      if (!req || req.refs[2] !== calWorkId) break;
      const pv = reg().runtime.preview(req);
      rt.store.command(rt.bus, (tx) => reg().runtime.schedule(tx, req, pv.preview, true));
      rt.modules.lastForeground = 0;
      await rt.modules.tick();
      expect((await waitForJob(req.key, ["finished", "failed"]))?.state).toBe("finished");
    }
    const realSum = cal.realCalibration(1) as any;
    expect(realSum.realAA.n).toBe(1);
    const savedReal = [...rt.store.records<any>("curator.calibration_real").values()].find((r) => r.kind === "real_aa" && r.workId === calWorkId);
    expect(savedReal?.protocol).toBe("dual_run_aa/v1");
    expect(savedReal?.execDiffer).toBe(true);

    // Same-draft symmetry check is kept separate under sameDraftAA!
    const sameReq = (cal as any).nextSameDraftCalibrationRequest();
    expect(sameReq).toBeTruthy();
    expect(sameReq.refs[1]).toBe("same_draft_aa");

    // 4) Bounded 1-retry for invalid_judge_citation (format-repair hint on retry #1, exhausted after 1 retry!)
    const badQuoteReq = cal.nextRealCalibrationRequest()!; // next planted step
    expect(badQuoteReq).toBeTruthy();
    let sawRepairHint = false;
    let attempts = 0;
    (reg().runtime as any).execute = async ({ route, prompt, authorize }: any) => {
      authorize("acct_quote_retry");
      attempts++;
      if (attempts === 2 && /FORMAT REPAIR|invalid_judge_citation/i.test(prompt)) sawRepairHint = true;
      return {
        ...route,
        session: `s_qr_${++seq}`,
        turn: "t1",
        text: JSON.stringify({ winner: "B", basis: "Bad quote on purpose.", quote: "NONEXISTENT_PHRASE_XYZ" }),
        usage: { input: 20, output: 10 },
      };
    };
    const pv1 = reg().runtime.preview(badQuoteReq);
    rt.store.command(rt.bus, (tx) => reg().runtime.schedule(tx, badQuoteReq, pv1.preview, true));
    rt.modules.lastForeground = 0;
    await rt.modules.tick();
    await waitForJob(badQuoteReq.key, ["failed"]);
    expect(reg().runtime.canRetryKey(badQuoteReq.key)).toBe(true);
    expect(reg().runtime.retryStatus(badQuoteReq.key).maxAttempts).toBe(2);

    // Retry #1 -> still returns bad quote -> now MUST be exhausted (canRetryKey === false)!
    const pv2 = reg().runtime.preview(badQuoteReq);
    rt.store.command(rt.bus, (tx) => reg().runtime.schedule(tx, badQuoteReq, pv2.preview, true));
    rt.modules.lastForeground = 0;
    await rt.modules.tick();
    await settleMicrotasks(15);
    expect(attempts).toBe(2);
    expect(sawRepairHint).toBe(true);
    expect(reg().runtime.canRetryKey(badQuoteReq.key)).toBe(false);
  });

  it("worknote:redo Trigger-1, causal/throttled feedback/v1, anti-leak priorHistory, real learning_prompt, paired full-original learning_probe, and net-addition editBudget", async () => {
    await configureLearning();

    // 1) Net-addition editBudget: removing 8 rules is FREE (delta === 0), adding 4 net rules gives delta === 4!
    const mkRule = (id: string) => ({ id, principle: `Principle ${id}`, except: "None", verify: "Verify", stop: "Stop" });
    const base10: Practice = {
      kind: "playbook",
      instructions: "Base instructions.",
      applies: "Finance",
      excludes: "Other",
      rules: Array.from({ length: 10 }, (_, i) => mkRule(`r${i + 1}`)),
    };
    const simplified2: Practice = { ...base10, rules: [mkRule("r1"), mkRule("r2")] };
    const delDelta = computePackageEditDelta(base10, simplified2);
    expect(delDelta.removedRules).toHaveLength(8);
    expect(delDelta.delta).toBe(0); // Deleting bloated rules is FREE!

    const bloated14: Practice = {
      ...base10,
      rules: [...base10.rules, mkRule("r11"), mkRule("r12"), mkRule("r13"), mkRule("r14")],
    };
    expect(computePackageEditDelta(base10, bloated14).delta).toBe(4); // Net +4 additions still strictly counted!

    // 2) Causal & throttled feedback/v1: 3-week-old Work + unrelated "thanks" MUST NOT attribute or schedule feedback/v1!
    const oldW = await createWork({ objective: "Three week old quarterly tax draft", answerText: "Old tax draft complete." });
    // Backdate oldW submittedAt by 21 days!
    const worksMap = rt.store.records<Work>("work");
    const rawOld = worksMap.get(oldW.workId)!;
    const oldTs = new Date(Date.now() - 21 * 86_400_000).toISOString();
    rawOld.attempts[0]!.submittedAt = oldTs;
    rt.store.tx.run((tx) => rt.store.putRecord(tx, "work", oldW.workId, rawOld));

    const jobsBeforeThanks = reg().runtime.jobsMatching((j) => j.refs[0] === "feedback/v1").length;
    await postUser("thanks");
    await settleMicrotasks();
    const jobsAfterThanks = reg().runtime.jobsMatching((j) => j.refs[0] === "feedback/v1");
    expect(jobsAfterThanks.length).toBe(jobsBeforeThanks);

    // 3) worknote:redo Trigger-1: owner redo reason automatically feeds Trigger-1 feedback!
    const redoW = await createWork({
      objective: "Generate payroll summary with audit footer",
      answerText: "Payroll summary missing footer.",
      extraRoomMsg: "Generate payroll summary with audit footer",
    });
    const redoView = await call("work_get", { workId: redoW.workId });
    const stepId = redoView.steps[0].id;
    const redone = await call("work_dispatch", {
      workId: redoW.workId,
      expectedRevision: redoView.revision,
      stepId,
      retryOf: redoW.attemptId,
      reason: "You omitted the mandatory audit footer hash on the payroll summary.",
      idempotencyKey: nextKey("redo"),
    });
    const redoAttemptId = redone.attemptId ?? (await call("work_get", { workId: redoW.workId })).steps[0].attempt.id;
    await call("work_get", { workId: redoW.workId }, builder);
    await call(
      "work_submit",
      {
        workId: redoW.workId,
        attemptId: redoAttemptId,
        items: [{ name: "report", text: "Payroll summary with audit footer SHA-256: abc123." }],
        idempotencyKey: nextKey("redo_sub"),
      },
      builder,
    );
    await settleMicrotasks();
    reg().curator.pipeline.advancePipeline(false);
    const redoFb = [...rt.store.records<any>("curator.feedback").values()].find(
      (f) => f.workId === redoW.workId && f.kind === "correction",
    );
    expect(redoFb).toBeTruthy();

    // 4) Real learning_prompt sections + anti-leak priorHistory in study + paired full-original learning_probe!
    const longOriginal = "FULL_ORIGINAL_HEAD_" + "X".repeat(4500) + "_FULL_ORIGINAL_TAIL_MARKER";
    const { grantId: gProbe } = await grantMessage("Check full original tail marker.");
    const studyW = await createWork({
      objective: "Audit long reconciliation file",
      answerText: "Short wrong answer.",
    });
    const probeAssess = reg().curator.research.request({
      operation: "assess",
      trigger: "feedback",
      workId: studyW.workId,
      attemptId: studyW.attemptId,
      grants: [gProbe],
    });
    (reg().runtime as any).execute = async ({ route, prompt, authorize }: any) => {
      authorize("acct_c17");
      const pl = JSON.parse(prompt.split("\n").at(-1));
      const outRec = pl.records.find((r: any) => r.phase.includes("/output/"))!;
      return {
        ...route,
        session: `s_c17_${++seq}`,
        turn: "t1",
        text: JSON.stringify({
          hard: 2, align: 0, eff: 0, proc: 0, cause: "practice", mechanism: "missed-tail-marker",
          finding: "Missed tail marker in long original.",
          first: { ref: outRec.ref, phase: outRec.phase, quote: "Short wrong answer." }, counterevidence: [], standing: true,
        }),
        usage: { input: 20, output: 10 },
      };
    };
    const pap = reg().runtime.preview(probeAssess);
    rt.store.command(rt.bus, (tx) => reg().runtime.schedule(tx, probeAssess, pap.preview, true));
    rt.modules.lastForeground = 0;
    await rt.modules.tick();
    expect((await waitForJob(probeAssess.key, ["finished", "failed"]))?.state).toBe("finished");

    // Seed a prior abstained study draft on the same assessment -> next study prompt MUST include priorHistory without holdout leakage!
    const protW = await createProtectionWork("SECRET_HOLDOUT_PROT_NEVER_IN_PRIOR_HISTORY");
    const setPrior = reg().curator.replay.sets.freezeAuto({
      actor: builder,
      room: roomId,
      cases: [
        { sourceId: `work:${studyW.workId}:0`, partition: "source", sample: { family: "src-ph", task: "Audit long reconciliation file" } },
        { sourceId: `work:${protW.workId}:0`, partition: "protection", sample: { family: "prot-ph", task: protW.objective } },
      ],
    });
    const priorStudyReq = reg().curator.research.request({ operation: "study", assessments: [probeAssess.key], set: setPrior.id });
    const priorStep = reg().curator.research.prepare(priorStudyReq);
    rt.store.command(rt.bus, (tx) => {
      priorStep.accept(JSON.stringify({ outcome: "abstain", why: "First attempt lacked tail-check proof." }), tx);
    });

    const protW2 = await createProtectionWork("Protection work #2 for priorHistory check");
    const setNext = reg().curator.replay.sets.freezeAuto({
      actor: builder,
      room: roomId,
      salt: "round2-ph",
      cases: [
        { sourceId: `work:${studyW.workId}:0`, partition: "source", sample: { family: "src-ph", task: "Audit long reconciliation file" } },
        { sourceId: `work:${protW2.workId}:0`, partition: "protection", sample: { family: "prot-ph-2", task: protW2.objective } },
      ],
    });
    const nextStudyReq = reg().curator.research.request({ operation: "study", assessments: [probeAssess.key], set: setNext.id });
    const nextStep = reg().curator.research.prepare(nextStudyReq);
    expect(nextStep.prompt).toContain("priorHistory");
    expect(nextStep.prompt).toContain("First attempt lacked tail-check proof.");
    expect(nextStep.prompt).not.toContain("SECRET_HOLDOUT_PROT_NEVER_IN_PRIOR_HISTORY");

    // Verify real learning_prompt sections contain actual platform_dispatch and work_brief!
    const seenProbePrompts: string[] = [];
    const specs = nextStep.studyTools!(new AbortController().signal, async (probeIn) => {
      seenProbePrompts.push(probeIn.prompt);
      return {
        receipt: { provider: "antigravity", model: "gemini-2.5-flash", effort: "high", session: `sp_${++seq}`, text: JSON.stringify({ result: "FIXED" }), usage: { input: 10, output: 5 } } as any,
        jobId: `pj_${seq}`,
        durationMs: 5,
      };
    });
    const promptTool = specs.find((s) => s.name === "learning_prompt")!;
    const sectionList = (await promptTool.handler({ feedback_ref: studyW.workId, node: builder })) as any;
    const names = sectionList.sections.map((s: any) => s.section);
    expect(names).toContain("platform_dispatch");
    expect(names).toContain("work_brief");
    const dispatchSec = (await promptTool.handler({ feedback_ref: studyW.workId, node: builder, section: "platform_dispatch" })) as any;
    expect(dispatchSec.whose).toBe("the platform's");
    expect(dispatchSec.text).toContain(studyW.workId);

    // Verify paired full-original learning_probe does NOT slice 4500+ char originals at 3000 AND runs paired base+trial!
    const seenPairedPrompts: string[] = [];
    const pairedSpecs = createStudyToolSpecs(
      reg(),
      {
        studyKey: "c17-paired-probe",
        allowedRefs: new Set([studyW.workId]),
        workByRef: new Map([[studyW.workId, { actor: builder, task: "Audit long reconciliation file", roomId, output: "Short wrong answer.", inputs: [{ ref: "doc.txt", text: longOriginal }] }]]),
        promptSectionsByRefNode: new Map([[promptSectionKey(studyW.workId, builder), new Map()]]),
      },
      new AbortController().signal,
      async (probeIn) => {
        seenPairedPrompts.push(probeIn.prompt);
        return {
          receipt: { provider: "antigravity", model: "gemini-2.5-flash", effort: "high", session: `spp_${++seq}`, text: JSON.stringify({ result: "PAIRED_OK" }), usage: { input: 10, output: 5 } } as any,
          jobId: `ppj_${seq}`,
          durationMs: 5,
        };
      },
    );
    const ac = new AbortController();
    await withScopedServer(scopedToolServer(pairedSpecs), ac.signal, async (url) => {
      const client = new Client({ name: "c17-probe-test", version: "1.0.0" });
      await client.connect(new StreamableHTTPClientTransport(new URL(url)));
      const res = JSON.parse(((await client.callTool({
        name: "learning_probe",
        arguments: { feedback_ref: studyW.workId, node: builder, kind: "playbook", content: "Always check tail marker.", paired: true },
      })).content as any)[0].text);
      expect(res.probed).toBe(true);
      expect(seenPairedPrompts).toHaveLength(2); // Paired base + trial!
      expect(seenPairedPrompts[0]).toContain("_FULL_ORIGINAL_TAIL_MARKER"); // Full original preserved past 3000 chars!
      expect(seenPairedPrompts[1]).toContain("_FULL_ORIGINAL_TAIL_MARKER");
      await client.close();
    });
  });
});
