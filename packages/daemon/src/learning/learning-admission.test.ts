import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { put } from "@keelbay/core";
import { controls } from "../modules/learning/calibration-library.js";
import { canonicalWorkRoot } from "../modules/learning/gain-gate.js";
import { messageKey } from "../modules/history-contract.js";
import { defaultModelBindings } from "../modules/learning/model-roles.js";
import { createStudyToolSpecs, promptSectionKey } from "../modules/learning/study-tools.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { scopedToolServer, withScopedServer } from "@keelbay/mcp";
import type { Registry } from "../modules/learning/registry.js";
import type { MemoryMaintainer } from "../modules/learning/memory-maintainer.js";
import {
  builder,
  call,
  configure,
  decide,
  def,
  grant,
  lead,
  propose,
  restart,
  reviewer,
  roomId,
  rt,
} from "../../__tests__/fixtures/learning.js";

let fakeHome: string;
beforeEach(() => {
  fakeHome = mkdtempSync(join(tmpdir(), "keelbay-learning-admission-"));
  vi.stubEnv("HOME", fakeHome);
  vi.stubEnv("KEELBAY_LIVE_AUTH_CALLS", "0");
});
afterEach(() => {
  rmSync(fakeHome, { recursive: true, force: true });
});

const reg = () => rt.modules.service<Registry>("learning")!;
const maint = () => rt.modules.service<MemoryMaintainer>("memory")!;
const bindings = () => defaultModelBindings({ codex: false, antigravity: true })!;

async function waitForJob(key: string, target: string[] = ["finished", "failed", "cancelled"], maxTries = 120) {
  for (let i = 0; i < maxTries; i++) {
    const j = reg().runtime.byKey(key);
    if (j && target.includes(j.state)) return j;
    await new Promise((r) => setTimeout(r, 5));
  }
  return reg().runtime.byKey(key);
}

async function qualifySyntheticCalibration() {
  let seq = 0;
  (reg().runtime as any).execute = async ({ route, prompt, authorize }: any) => {
    authorize("acct_ag");
    const session = `s_cal_${++seq}`;
    if (prompt.includes("Answer the following work request")) {
      const payload = JSON.parse(prompt.split("\n").at(-1)!);
      const ctrl = controls.find((c) => c.task === payload.task)!;
      return {
        ...route,
        session,
        turn: "t1",
        text: JSON.stringify({ result: ctrl.result, basis: ctrl.good }),
        usage: { input: 20, output: 10 },
      };
    }
    const pair = JSON.parse(prompt.split("\n").at(-1)!);
    const ctrl = controls.find((c) => c.task === pair.task)!;
    const aGood = pair.A.result === ctrl.result && (pair.A.basis === ctrl.good || (ctrl.equal && pair.A.basis === ctrl.other.basis));
    const bGood = pair.B.result === ctrl.result && (pair.B.basis === ctrl.good || (ctrl.equal && pair.B.basis === ctrl.other.basis));
    return {
      ...route,
      session,
      turn: "t1",
      text: JSON.stringify({ winner: aGood === bGood ? "tie" : aGood ? "A" : "B", basis: "Verified.", quote: pair.task.slice(0, 12) }),
      usage: { input: 30, output: 10 },
    };
  };
  reg().runtime.setReadiness({ hosts: { codex: false, antigravity: true }, semantic: { ready: false } });
  for (let i = 0; i < controls.length * 8; i++) {
    const req = reg().curator.calibration.nextPendingRequest();
    if (!req) break;
    const prev = reg().runtime.preview(req);
    rt.store.command(rt.bus, (tx) => reg().runtime.schedule(tx, req, prev.preview, true));
    rt.modules.lastForeground = 0;
    await rt.modules.tick();
    await waitForJob(req.key, ["finished", "failed"]);
  }
  expect(reg().curator.calibration.report().qualified).toBe(true);
}

async function createAcceptedWork(tag: string, opts?: { room?: string; assignee?: string; text?: string }) {
  const targetRoom = opts?.room ?? roomId;
  const assignee = opts?.assignee ?? builder;
  const text = opts?.text ?? `CLEAN_DELIV_${tag} total 3.33 USD repeated 3.33 USD per ref-${tag}-1234 and ref-${tag}-5678.`;
  const w = await call("work_start", {
    roomId: targetRoom,
    assignee,
    effect: "local",
    objective: `Assets reconciliation worksheet ${tag}`,
    requiredItems: ["report"],
    idempotencyKey: `start-${tag}`,
  });
  await call(
    "work_submit",
    {
      workId: w.workId,
      attemptId: w.attemptId,
      items: [{ name: "report", text }],
      idempotencyKey: `submit-${tag}`,
    },
    assignee,
  );
  const view = await call("work_get", { workId: w.workId });
  await call("work_accept", {
    workId: w.workId,
    expectedRevision: view.revision,
    attemptIds: [w.attemptId],
    note: `Approved ${tag}`,
    idempotencyKey: `accept-${tag}`,
  });
  return w as { workId: string; attemptId: string };
}

async function settleMicrotasks() {
  await new Promise((r) => setTimeout(r, 15));
}

it("room captureDisabledScopes blocks protection, calibration, prompt assembly and auto-scheduling while allowed control works", async () => {
  expect(process.env.KEELBAY_LIVE_AUTH_CALLS).toBe("0");
  const b = bindings();
  await configure({
    enabled: ["memory", "individual", "team"],
    dailySteps: 800,
    replayRepeats: 2,
    idleSeconds: 1,
    paused: false,
    autoCapture: true,
    captureDisabledScopes: [],
    models: { bindings: b, dailyCalls: 300, perRoot: 64, timeoutSeconds: 60 },
  });
  await qualifySyntheticCalibration();

  // Disable room_dev before creating denied work; create allowed peer room for paired control.
  const allowedRoom = rt.bus.createRoom({ id: "room_allowed_ctrl", title: "Allowed Control", createdBy: "user" }).id;
  rt.bus.joinRoom({ conversationId: allowedRoom, participantId: "p_builder" });
  await configure({
    enabled: ["memory", "individual", "team"],
    dailySteps: 800,
    replayRepeats: 2,
    idleSeconds: 1,
    paused: false,
    autoCapture: true,
    captureDisabledScopes: [`room:${roomId}`],
    models: { bindings: b, dailyCalls: 300, perRoot: 64, timeoutSeconds: 60 },
  });

  const executeCalls: string[] = [];
  (reg().runtime as any).execute = async () => {
    executeCalls.push("called");
    throw new Error("offline, never run real calibration");
  };

  const denied = await createAcceptedWork("denied_room", {
    room: roomId,
    text: "SECRET_ROOM_DISABLED_PAYLOAD total 3.33 USD repeated 3.33 USD.",
  });
  // Seed enough independent works in allowedRoom so both pools get at least one work.
  const allowedIds: string[] = [];
  for (let i = 0; i < 12; i++) {
    const aw = await createAcceptedWork(`allowed_${i}`, {
      room: allowedRoom,
      text: `ALLOWED_CTRL_PAYLOAD_${i} total 4.44 USD repeated 4.44 USD.`,
    });
    allowedIds.push(aw.workId);
  }
  await settleMicrotasks();
  rt.modules.lastForeground = 0;
  const cal = reg().curator.calibration;
  const adv = reg().curator.pipeline.advancePipeline(false);

  const protections = reg().curator.regression.listCases({ protectionOnly: true });
  const deniedProt = protections.filter((c) => c.sourceWorkId === denied.workId);
  const deniedPlanted = cal.extractRealWorkCases(100).filter((c) => c.workId === denied.workId);
  const nextReq = cal.nextRealCalibrationRequest();
  const deniedInNext = Boolean(nextReq && nextReq.refs.includes(denied.workId));
  let deniedPromptBuilt = false;
  if (deniedInNext && nextReq) {
    try {
      deniedPromptBuilt = cal.prepareReal(nextReq).prompt.includes("SECRET_ROOM_DISABLED_PAYLOAD");
    } catch {
      deniedPromptBuilt = false;
    }
  }
  const deniedScheduled = adv.scheduled.some((s) => s.includes(denied.workId));
  expect(deniedProt).toHaveLength(0);
  expect(deniedPlanted).toHaveLength(0);
  expect(deniedInNext).toBe(false);
  expect(deniedPromptBuilt).toBe(false);
  expect(deniedScheduled).toBe(false);
  expect(executeCalls).toHaveLength(0);

  // Paired allowed control: allowedRoom produces BOTH protection and calibration candidates.
  const allowedProts = protections.filter((c) => c.sourceWorkId && allowedIds.includes(c.sourceWorkId));
  const allowedCalCases = cal.extractRealWorkCases(100).filter((c) => allowedIds.includes(c.workId));
  expect(allowedProts.length).toBeGreaterThan(0);
  expect(allowedCalCases.length).toBeGreaterThan(0);
});

it("autoCapture=false blocks auto-capture, chat keywords and immediate-only triggers, preserves adopted assets and manual grants", async () => {
  const b = bindings();
  await configure({
    enabled: ["memory", "individual", "team"],
    dailySteps: 800,
    idleSeconds: 1,
    paused: false,
    autoCapture: true,
    backfill: "on",
    captureDisabledScopes: [],
    models: { bindings: b, dailyCalls: 300, perRoot: 64, timeoutSeconds: 60 },
  });
  await qualifySyntheticCalibration();

  // Adopt a valid historical asset while autoCapture is ON (manual grant so clean baseline).
  const histGrant = await grant(await def("Historical approved rule for ledger reports."), builder);
  const histMem = await call("memory_propose", {
    topic: "hist-rule",
    kind: "decision",
    scope: { kind: "room", id: roomId },
    content: "Historical approved rule for ledger reports.",
    grants: [histGrant],
  });
  await decide(histMem.id, "adopt");
  expect(reg().usable(reg().version(histMem.id)!)).toBe(true);

  // Turn autoCapture OFF.
  await configure({
    enabled: ["memory", "individual", "team"],
    dailySteps: 800,
    idleSeconds: 1,
    paused: false,
    autoCapture: false,
    backfill: "on",
    captureDisabledScopes: [`room:${roomId}`],
    models: { bindings: b, dailyCalls: 300, perRoot: 64, timeoutSeconds: 60 },
  });

  // Historical adopted asset must remain usable!
  expect(reg().usable(reg().version(histMem.id)!)).toBe(true);

  // New accepted work + chat keyword + immediate trigger without manual grant must NOT enter pools or schedule.
  const wOff = await createAcceptedWork("off_mode", { text: "OFF_MODE_SECRET_TEXT total 5.55 USD repeated 5.55 USD." });
  await def("/learn this task immediately!");
  await def("/remember always keep OFF_MODE_SECRET_TEXT");
  await settleMicrotasks();
  rt.modules.lastForeground = 0;

  const trigRes = await call("learning_trigger", {
    action: "evolve",
    workId: wOff.workId,
    attemptId: wOff.attemptId,
    note: "Immediate without source authorization",
  });
  expect(trigRes.assessKey).toBeUndefined();
  expect(trigRes.scheduled).toEqual([]);
  expect(reg().curator.regression.listCases({ protectionOnly: true }).filter((c) => c.sourceWorkId === wOff.workId)).toHaveLength(0);
  expect(reg().curator.calibration.extractRealWorkCases(100).filter((c) => c.workId === wOff.workId)).toHaveLength(0);
  expect(reg().curator.calibration.nextRealCalibrationRequest()).toBeUndefined();

  // Paired positive control: explicit manual owner grant STILL works even with autoCapture=false AND room in captureDisabledScopes!
  let manualCalls = 0;
  (reg().runtime as any).execute = async ({ route, prompt, authorize }: any) => {
    authorize("acct_manual");
    manualCalls++;
    const p = JSON.parse(prompt.split("\n").at(-1)!);
    const o = p.records.find((r: any) => r.phase.includes("/output/"))!;
    return {
      ...route,
      session: `s_manual_${manualCalls}`,
      turn: "t1",
      text: JSON.stringify({
        hard: 1, align: 0, eff: 0, proc: 0, cause: "practice", mechanism: "manual-check",
        finding: "Manual owner-authorized audit.", first: { ref: o.ref, phase: o.phase, quote: o.text.slice(0, 20) },
        counterevidence: [],
      }),
      usage: { input: 20, output: 10 },
    };
  };
  const manualGrant = await grant(await def("Owner explicitly authorizes auditing off_mode."), builder);
  const manualIntent = { operation: "assess" as const, trigger: "feedback" as const, workId: wOff.workId, attemptId: wOff.attemptId, grants: [manualGrant] };
  const prev = await call("curator_preview", { intent: manualIntent });
  await call("curator_run", { intent: manualIntent, preview: prev.preview, immediate: true });
  rt.modules.lastForeground = 0;
  await rt.modules.tick();
  const manualJob = await waitForJob(prev.key, ["finished", "failed", "cancelled"]);
  expect(manualJob?.state).toBe("finished");
  expect(manualCalls).toBe(1);
});

it("multi-project and multi-actor captureDisabledScopes deny when ANY related project or participant is disabled", async () => {
  const b = bindings();
  const pAllowed = await call("project_set", { title: "Project Allowed", sources: [roomId] });
  const pDisabled = await call("project_set", { title: "Project Disabled", sources: [roomId] });
  await configure({
    enabled: ["memory", "individual", "team"],
    dailySteps: 800,
    idleSeconds: 1,
    paused: false,
    autoCapture: true,
    backfill: "on",
    captureDisabledScopes: [`project:${pDisabled.id}`],
    models: { bindings: b, dailyCalls: 300, perRoot: 64, timeoutSeconds: 60 },
  });
  await qualifySyntheticCalibration();

  // Room belongs to BOTH pAllowed and pDisabled -> MUST block auto-capture despite 2 projects!
  const wMultiProj = await createAcceptedWork("multi_proj", { text: "MULTI_PROJ_DISABLED_TEXT total 2.22 USD repeated 2.22 USD." });
  await settleMicrotasks();
  expect(reg().curator.regression.listCases({ protectionOnly: true }).filter((c) => c.sourceWorkId === wMultiProj.workId)).toHaveLength(0);
  expect(reg().curator.calibration.extractRealWorkCases(100).filter((c) => c.workId === wMultiProj.workId)).toHaveLength(0);

  // Also test memory message capture under multi-project room!
  await rt.bus.send({
    conversationId: roomId,
    target: { kind: "room", id: roomId },
    senderId: "user",
    text: "Always record multi-project audit notes in UTC timezone.",
    idempotencyKey: "mp-msg-1",
  });
  maint().autoCapture.flush(true);
  const wmValues = [...rt.store.records<any>("memory.watermarks").values()];
  expect(wmValues.flatMap((w) => w.pendingKeys)).toHaveLength(0);

  // Multi-actor Work: owner=user, step1=lead (allowed), step2=builder (disabled session) -> MUST block!
  const r2 = rt.bus.createRoom({ id: "room_multi_actor", title: "Multi Actor", createdBy: "user" }).id;
  rt.bus.joinRoom({ conversationId: r2, participantId: "p_lead" });
  rt.bus.joinRoom({ conversationId: r2, participantId: "p_builder" });
  await configure({
    enabled: ["memory", "individual", "team"],
    dailySteps: 800,
    idleSeconds: 1,
    paused: false,
    autoCapture: true,
    backfill: "on",
    captureDisabledScopes: [`session:${builder}`],
    models: { bindings: b, dailyCalls: 300, perRoot: 64, timeoutSeconds: 60 },
  });
  const plan = await call("plan_set", {
    roomId: r2,
    objective: "Multi actor reconciliation work",
    autoDispatch: true,
    steps: [
      { id: "prep", title: "Prep", effect: "local", assignee: lead, produces: ["draft"] },
      { id: "exec", title: "Exec", effect: "local", assignee: builder, produces: ["report"], inputs: [{ stepId: "prep", item: "draft" }] },
    ],
    idempotencyKey: "ma-plan-1",
  });
  const viewLead = await call("work_get", { workId: plan.workId }, lead);
  const prepAtt = viewLead.steps.find((s: any) => s.id === "prep").current;
  await call("work_submit", { workId: plan.workId, attemptId: prepAtt, items: [{ name: "draft", text: "MA_LEAD_PART total 1.11 USD repeated 1.11 USD." }], idempotencyKey: "ma-sub-1" }, lead);
  const viewBuilder = await call("work_get", { workId: plan.workId }, builder);
  const execStep = viewBuilder.steps.find((s: any) => s.id === "exec");
  for (const inp of execStep.attempt.inputs) await call("work_open", { workId: plan.workId, attemptId: execStep.current, ref: inp.ref, format: "text" }, builder);
  await call("work_submit", { workId: plan.workId, attemptId: execStep.current, consumed: execStep.attempt.inputs.map((i: any) => i.ref), items: [{ name: "report", text: "MA_BUILDER_DISABLED total 1.11 USD repeated 1.11 USD." }], idempotencyKey: "ma-sub-2" }, builder);
  const ownerView = await call("work_get", { workId: plan.workId });
  await call("work_accept", { workId: plan.workId, expectedRevision: ownerView.revision, attemptIds: [prepAtt, execStep.current], note: "Accepted multi actor", idempotencyKey: "ma-acc-1" });
  await settleMicrotasks();
  expect(reg().curator.regression.listCases({ protectionOnly: true }).filter((c) => c.sourceWorkId === plan.workId)).toHaveLength(0);
  expect(reg().curator.calibration.extractRealWorkCases(100).filter((c) => c.workId === plan.workId)).toHaveLength(0);

  // Paired allowed control: room linked ONLY to pAllowed and lead-only work IS admitted.
  const allowedProjRoom = rt.bus.createRoom({ id: "room_allowed_proj_only", title: "Allowed Project Only", createdBy: "user" }).id;
  rt.bus.joinRoom({ conversationId: allowedProjRoom, participantId: "p_lead" });
  const pOnly = await call("project_set", { title: "Project Allowed Clean", sources: [allowedProjRoom] });
  expect(pOnly.id).toBeTruthy();
  expect(pAllowed.id).toBeTruthy();
  const allowedLeadIds: string[] = [];
  for (let i = 0; i < 12; i++) {
    const wOk = await createAcceptedWork(`allowed_proj_lead_${i}`, {
      room: allowedProjRoom,
      assignee: lead,
      text: `ALLOWED_LEAD_PROJ_${i} total 5.55 USD repeated 5.55 USD.`,
    });
    allowedLeadIds.push(wOk.workId);
  }
  await settleMicrotasks();
  reg().curator.pipeline.advancePipeline(false);
  expect(
    reg().curator.regression.listCases({ protectionOnly: true }).some((c) => c.sourceWorkId && allowedLeadIds.includes(c.sourceWorkId)),
  ).toBe(true);
  expect(
    reg().curator.calibration.extractRealWorkCases(200).some((c) => allowedLeadIds.includes(c.workId)),
  ).toBe(true);
});

it("persisted source eligibility survives restart, blocks reopen backfill and legacy unknown works without storing text copies", async () => {
  const b = bindings();
  await configure({
    enabled: ["memory", "individual", "team"],
    dailySteps: 800,
    idleSeconds: 1,
    paused: false,
    autoCapture: true,
    captureDisabledScopes: [],
    models: { bindings: b, dailyCalls: 300, perRoot: 64, timeoutSeconds: 60 },
  });
  await qualifySyntheticCalibration();

  // Case 1: Created BEFORE disable, submitted & accepted DURING disable.
  const wCreatedBefore = await call("work_start", {
    roomId, assignee: builder, effect: "local", objective: "Created before disable worksheet", requiredItems: ["report"], idempotencyKey: "el-1-start",
  });
  await configure({
    enabled: ["memory", "individual", "team"],
    dailySteps: 800, idleSeconds: 1, paused: false, autoCapture: true,
    captureDisabledScopes: [`room:${roomId}`],
    models: { bindings: b, dailyCalls: 300, perRoot: 64, timeoutSeconds: 60 },
  });
  await call("work_submit", {
    workId: wCreatedBefore.workId, attemptId: wCreatedBefore.attemptId,
    items: [{ name: "report", text: "NO_COPY_SECRET_SUBMIT_1 total 7.77 USD repeated 7.77 USD." }],
    idempotencyKey: "el-1-submit",
  }, builder);
  const v1 = await call("work_get", { workId: wCreatedBefore.workId });
  await call("work_accept", {
    workId: wCreatedBefore.workId, expectedRevision: v1.revision, attemptIds: [wCreatedBefore.attemptId], note: "Accepted during disable", idempotencyKey: "el-1-acc",
  });

  // Case 2: Created DURING disable, then re-opened before submit & accept.
  const wCreatedDuring = await call("work_start", {
    roomId, assignee: builder, effect: "local", objective: "Created during disable worksheet", requiredItems: ["report"], idempotencyKey: "el-2-start",
  });

  // Restart while still disabled.
  await restart();
  // Re-enable capture.
  await configure({
    enabled: ["memory", "individual", "team"],
    dailySteps: 800, idleSeconds: 1, paused: false, autoCapture: true,
    captureDisabledScopes: [],
    models: { bindings: b, dailyCalls: 300, perRoot: 64, timeoutSeconds: 60 },
  });
  // Submit & accept Case 2 AFTER re-enable.
  await call("work_submit", {
    workId: wCreatedDuring.workId, attemptId: wCreatedDuring.attemptId,
    items: [{ name: "report", text: "NO_COPY_SECRET_SUBMIT_2 total 8.88 USD repeated 8.88 USD." }],
    idempotencyKey: "el-2-submit",
  }, builder);
  const v2 = await call("work_get", { workId: wCreatedDuring.workId });
  await call("work_accept", {
    workId: wCreatedDuring.workId, expectedRevision: v2.revision, attemptIds: [wCreatedDuring.attemptId], note: "Accepted after reopen", idempotencyKey: "el-2-acc",
  });

  // Case 3: Legacy DB work with NO eligibility record (simulated directly in store).
  const legacyId = "work_legacy_unknown_001";
  const fakeWork = structuredClone(rt.store.records<any>("work").get(wCreatedDuring.workId));
  fakeWork.workId = legacyId;
  fakeWork.objective = "Legacy unknown eligibility worksheet";
  rt.store.command(rt.bus, (tx) => {
    put(tx, rt.store.records<any>("work"), legacyId, fakeWork);
  });

  // Case 4 (paired positive control): Created, submitted & accepted AFTER re-enable.
  // Because accepted works hash-split into protection (~80%) vs real_calibration (~20%), keep seeding beyond 12
  // (up to 36) until both pools receive >=1 eligible work so random UUID partitioning never flakes.
  const eligibleIds: string[] = [];
  let prots: ReturnType<ReturnType<typeof reg>["curator"]["regression"]["listCases"]> = [];
  let cals: ReturnType<ReturnType<typeof reg>["curator"]["calibration"]["extractRealWorkCases"]> = [];
  for (let i = 0; i < 36; i++) {
    const ok = await createAcceptedWork(`reopened_ok_${i}`, {
      text: `REOPENED_OK_${i} total 9.99 USD repeated 9.99 USD.`,
    });
    eligibleIds.push(ok.workId);
    if (i >= 11) {
      await settleMicrotasks();
      rt.modules.lastForeground = 0;
      reg().curator.pipeline.advancePipeline(false);
      prots = reg().curator.regression.listCases({ protectionOnly: true });
      cals = reg().curator.calibration.extractRealWorkCases(200);
      if (
        prots.some((c) => c.sourceWorkId && eligibleIds.includes(c.sourceWorkId)) &&
        cals.some((c) => eligibleIds.includes(c.workId))
      ) {
        break;
      }
    }
  }
  for (const forbidden of [wCreatedBefore.workId, wCreatedDuring.workId, legacyId]) {
    expect(prots.filter((c) => c.sourceWorkId === forbidden)).toHaveLength(0);
    expect(cals.filter((c) => c.workId === forbidden)).toHaveLength(0);
  }
  expect(prots.filter((c) => c.sourceWorkId && eligibleIds.includes(c.sourceWorkId)).length).toBeGreaterThan(0);
  expect(cals.filter((c) => eligibleIds.includes(c.workId)).length).toBeGreaterThan(0);

  // Confirm eligibility store does NOT copy original text!
  const eligJson = JSON.stringify([...rt.store.records<any>("learning.source_eligibility").values()]);
  expect(eligJson).not.toContain("NO_COPY_SECRET_SUBMIT_1");
  expect(eligJson).not.toContain("NO_COPY_SECRET_SUBMIT_2");
  expect(eligJson).not.toContain("REOPENED_OK_0");
});

it("queued disable blocks prompt/dispatch; in-flight revoke aborts, preserves unknown charge, drops late receipt across restart", async () => {
  const b = bindings();
  await configure({
    enabled: ["memory", "individual", "team"],
    dailySteps: 800, idleSeconds: 1, paused: false, autoCapture: true,
    captureDisabledScopes: [],
    models: { bindings: b, dailyCalls: 300, perRoot: 64, timeoutSeconds: 60 },
  });
  await qualifySyntheticCalibration();

  // Seed works until we find one allocated to real_calibration.
  let calReq: any;
  let calWorkId = "";
  for (let i = 0; i < 20; i++) {
    const w = await createAcceptedWork(`q_cal_${i}`, {
      text: `QUEUED_CAL_SECRET_${i} total 3.33 USD repeated 3.33 USD.`,
    });
    const req = reg().curator.calibration.nextRealCalibrationRequest();
    if (req && req.refs.includes(w.workId)) {
      calReq = req;
      calWorkId = w.workId;
      break;
    }
  }
  expect(calReq).toBeTruthy();

  // Queue calReq, THEN disable room BEFORE tick -> must NOT build prompt or dispatch!
  const prev = reg().runtime.preview(calReq);
  const queuedJob = rt.store.command(rt.bus, (tx) => reg().runtime.schedule(tx, calReq, prev.preview, false));
  await configure({
    enabled: ["memory", "individual", "team"],
    dailySteps: 800, idleSeconds: 1, paused: false, autoCapture: true,
    captureDisabledScopes: [`room:${roomId}`],
    models: { bindings: b, dailyCalls: 300, perRoot: 64, timeoutSeconds: 60 },
  });
  let sentCount = 0;
  (reg().runtime as any).execute = async () => {
    sentCount++;
    throw new Error("must never dispatch after room disable");
  };
  rt.modules.lastForeground = 0;
  await rt.modules.tick();
  await settleMicrotasks();
  expect(sentCount).toBe(0);
  expect(reg().runtime.job(queuedJob.id)?.state).toBe("cancelled");
  expect(() => reg().curator.calibration.prepareReal(calReq)).toThrow();

  // In-flight revocation test: re-enable on a fresh room, start real_aa step, abort mid-flight via revoke!
  const liveRoom = rt.bus.createRoom({ id: "room_inflight", title: "InFlight", createdBy: "user" }).id;
  rt.bus.joinRoom({ conversationId: liveRoom, participantId: "p_builder" });
  await configure({
    enabled: ["memory", "individual", "team"],
    dailySteps: 800, idleSeconds: 1, paused: false, autoCapture: true,
    captureDisabledScopes: [`room:${roomId}`],
    models: { bindings: b, dailyCalls: 300, perRoot: 64, timeoutSeconds: 60 },
  });
  let inflightReq: any;
  let inflightWorkId = "";
  for (let i = 0; i < 20; i++) {
    const w = await createAcceptedWork(`inf_cal_${i}`, {
      room: liveRoom,
      text: `INFLIGHT_CAL_TEXT_${i} total 6.66 USD repeated 6.66 USD.`,
    });
    const req = reg().curator.calibration.nextRealCalibrationRequest();
    if (req && req.refs.includes(w.workId)) {
      inflightReq = req;
      inflightWorkId = w.workId;
      break;
    }
  }
  expect(inflightReq).toBeTruthy();

  let resolveLate!: (v: any) => void;
  let observedAbort = false;
  (reg().runtime as any).execute = async ({ authorize, signal }: any) => {
    authorize("acct_inflight");
    signal.addEventListener("abort", () => { observedAbort = true; });
    return await new Promise((resolve) => { resolveLate = resolve; });
  };
  const infPrev = reg().runtime.preview(inflightReq);
  const infJob = rt.store.command(rt.bus, (tx) => reg().runtime.schedule(tx, inflightReq, infPrev.preview, true));
  rt.modules.lastForeground = 0;
  await rt.modules.tick();
  await settleMicrotasks();
  expect(reg().runtime.job(infJob.id)?.state).toBe("running");

  // Disable scope mid-flight AFTER authorize/send!
  await configure({
    enabled: ["memory", "individual", "team"],
    dailySteps: 800, idleSeconds: 1, paused: false, autoCapture: true,
    captureDisabledScopes: [`room:${roomId}`, `room:${liveRoom}`],
    models: { bindings: b, dailyCalls: 300, perRoot: 64, timeoutSeconds: 60 },
  });
  expect(observedAbort).toBe(true);
  // Deliver late receipt — must NOT commit any observation or reading!
  resolveLate({
    provider: b.replay_judge!.provider,
    model: b.replay_judge!.model,
    effort: b.replay_judge!.effort,
    session: "s_late_1",
    turn: "t1",
    text: JSON.stringify({ winner: "tie", basis: "Late.", quote: "worksheet" }),
    usage: { input: 15, output: 5 },
  });
  await settleMicrotasks();
  const settledJob = reg().runtime.job(infJob.id)!;
  expect(settledJob.state).toBe("cancelled");
  expect(settledJob.model?.charge).toBe("unknown");
  expect(rt.store.records("curator.calibration").has(inflightReq.key)).toBe(false);
  expect(reg().runtime.canRetryKey(inflightReq.key)).toBe(false);
  await restart();
  expect(reg().runtime.job(infJob.id)?.model?.charge).toBe("unknown");
  expect(rt.store.records("curator.calibration").has(inflightReq.key)).toBe(false);
  void calWorkId;
  void inflightWorkId;
});

it("revocation immediately invalidates protection records, real calibration readings/intermediate votes, and frozen replay sets", async () => {
  const b = bindings();
  await configure({
    enabled: ["memory", "individual", "team"],
    dailySteps: 800, idleSeconds: 1, paused: false, autoCapture: true,
    captureDisabledScopes: [],
    models: { bindings: b, dailyCalls: 300, perRoot: 64, timeoutSeconds: 60 },
  });
  await qualifySyntheticCalibration();

  let protWorkId = "";
  let calWorkId = "";
  let calReq: any;
  for (let i = 0; i < 30 && (!protWorkId || !calWorkId); i++) {
    const w = await createAcceptedWork(`rev_${i}`, {
      text: `REV_WORK_${i} total 2.50 USD repeated 2.50 USD.`,
    });
    const root = canonicalWorkRoot(w.workId);
    const pool = reg().admission.effectivePool(root);
    if (pool === "protection" && !protWorkId) protWorkId = w.workId;
    if (pool === "real_calibration" && !calWorkId) {
      calWorkId = w.workId;
      calReq = reg().curator.calibration.nextRealCalibrationRequest();
    }
  }
  expect(protWorkId).toBeTruthy();
  expect(calWorkId).toBeTruthy();
  await settleMicrotasks();
  reg().curator.pipeline.advancePipeline(false);
  expect(reg().curator.regression.listCases({ protectionOnly: true }).some((c) => c.sourceWorkId === protWorkId)).toBe(true);

  // Run one real_aa step so an intermediate observation exists, AND record a real_aa reading.
  const manifest = reg().curator.calibration.report().manifest;
  (reg().runtime as any).execute = async ({ route, prompt, authorize }: any) => {
    authorize("acct_rev");
    if (String(prompt).includes('Reply with exactly {"result":')) {
      return { ...route, session: "s_rev_v1", turn: "t1", text: JSON.stringify({ result: "2.50 USD", basis: "Verified." }), usage: { input: 10, output: 10 } };
    }
    return { ...route, session: "s_rev_v1", turn: "t1", text: JSON.stringify({ winner: "tie", basis: "Ok.", quote: "worksheet" }), usage: { input: 10, output: 10 } };
  };
  const cp = reg().runtime.preview(calReq);
  rt.store.command(rt.bus, (tx) => reg().runtime.schedule(tx, calReq, cp.preview, true));
  rt.modules.lastForeground = 0;
  await rt.modules.tick();
  await waitForJob(calReq.key, ["finished", "failed"]);
  rt.store.command(rt.bus, (tx) => {
    reg().curator.calibration.recordRealReading(tx, {
      kind: "real_aa", id: `${calWorkId}/aa`, workId: calWorkId, manifest,
      shortfall: "sf", shortfallVerdict: "tie", protectionVerdict: "tie", calledFixed: false, calledWorse: false, at: new Date().toISOString(),
    });
  });
  expect(reg().curator.calibration.realCalibration(1).realAA.n).toBe(1);

  // Revoke participant access (remove builder from room) — MUST immediately invalidate!
  await rt.bus.leaveRoom({ conversationId: roomId, participantId: "p_builder" });
  expect(reg().curator.regression.listCases({ protectionOnly: true }).some((c) => c.sourceWorkId === protWorkId)).toBe(false);
  expect(reg().curator.calibration.realCalibration(1).realAA.n).toBe(0);
  expect(reg().curator.calibration.nextRealCalibrationRequest()).toBeUndefined();
});

it("protection and real_calibration pools are strictly disjoint, order-invariant, accumulate 10 distinct real_aa roots, handle legacy overlaps and insufficiency", async () => {
  const b = bindings();
  await configure({
    enabled: ["memory", "individual", "team"],
    dailySteps: 800, idleSeconds: 1, paused: false, autoCapture: true,
    captureDisabledScopes: [],
    models: { bindings: b, dailyCalls: 300, perRoot: 64, timeoutSeconds: 60 },
  });
  await qualifySyntheticCalibration();

  // Seed enough independent accepted works so BOTH pools get >= 10 roots deterministically.
  const allWorkIds: string[] = [];
  let protCount = 0;
  let calCount = 0;
  for (let i = 0; i < 80 && (protCount < 10 || calCount < 10); i++) {
    const w = await createAcceptedWork(`pool_${i}`, {
      text: `POOL_CASE_${i} total 3.33 USD repeated 3.33 USD.`,
    });
    allWorkIds.push(w.workId);
    const pool = reg().admission.effectivePool(canonicalWorkRoot(w.workId));
    if (pool === "protection") protCount++;
    else calCount++;
  }
  expect(protCount).toBeGreaterThanOrEqual(10);
  expect(calCount).toBeGreaterThanOrEqual(10);

  await settleMicrotasks();
  // First advance protection, then inspect calibration candidates.
  reg().curator.pipeline.advancePipeline(false);
  const protRoots = new Set(
    reg().curator.regression.listCases({ protectionOnly: true }).map((c) => c.root),
  );
  const calRoots = new Set(
    reg().curator.calibration.extractRealWorkCases(200).map((c) => canonicalWorkRoot(c.workId)),
  );
  const intersection = [...protRoots].filter((r) => calRoots.has(r));
  expect(intersection).toHaveLength(0);
  expect(protRoots.size).toBeGreaterThanOrEqual(10);
  expect(calRoots.size).toBeGreaterThanOrEqual(10);

  // Run controlled dual-run real_aa receipts (2 exec + 4 judge per Work) to accumulate 10 distinct A/A roots with 0 double-counting!
  let seq = 0;
  (reg().runtime as any).execute = async ({ route, prompt, authorize }: any) => {
    authorize("acct_aa");
    if (String(prompt).includes('Reply with exactly {"result":')) {
      return {
        ...route,
        session: `s_aa_pool_${++seq}`,
        turn: "t1",
        text: JSON.stringify({ result: "3.33 USD", basis: "Independent dual-run output." }),
        usage: { input: 10, output: 10 },
      };
    }
    return {
      ...route,
      session: `s_aa_pool_${++seq}`,
      turn: "t1",
      text: JSON.stringify({ winner: "tie", basis: "Identical.", quote: "worksheet" }),
      usage: { input: 10, output: 10 },
    };
  };
  for (let step = 0; step < 160; step++) {
    if (reg().curator.calibration.realCalibration(1).realAA.n >= 10) break;
    const queuedCal = reg().runtime.overview().jobs.find(
      (j) => (j.state === "queued" || j.state === "running") && j.model?.refs?.[0] === "calibration_real/v1",
    );
    const req = reg().curator.calibration.nextRealCalibrationRequest();
    if (!req && !queuedCal) break;
    if (req) {
      expect(protRoots.has(canonicalWorkRoot(req.refs[2]!))).toBe(false);
      const pv = reg().runtime.preview(req);
      rt.store.command(rt.bus, (tx) => reg().runtime.schedule(tx, req, pv.preview, true));
    }
    const targetKey = req?.key ?? queuedCal?.model?.key;
    rt.modules.lastForeground = 0;
    await rt.modules.tick();
    if (targetKey) {
      const job = await waitForJob(targetKey, ["finished", "failed", "cancelled"]);
      expect(job?.state, `${targetKey} ${job?.reason}`).toBe("finished");
    }
  }
  const realSummary = reg().curator.calibration.realCalibration(1).realAA;
  expect(realSummary.n).toBe(10);
  expect(realSummary.barActive).toBe(true);

  // Legacy overlap check: force one protection root into curator.calibration_real (without changing allocation)
  // and verify it is NOT double-counted in realCalibration()!
  const overlapWorkId = allWorkIds.find((wid) => protRoots.has(canonicalWorkRoot(wid)))!;
  const manifest = reg().curator.calibration.report().manifest;
  rt.store.command(rt.bus, (tx) => {
    reg().curator.calibration.recordRealReading(tx, {
      kind: "real_aa", id: `legacy-${overlapWorkId}/aa`, workId: overlapWorkId, manifest,
      shortfall: "sf", shortfallVerdict: "tie", protectionVerdict: "tie", calledFixed: false, calledWorse: false, at: new Date().toISOString(),
    });
  });
  expect(reg().curator.calibration.realCalibration(1).realAA.n).toBe(10);

  // Restart invariance: exact same disjoint allocation & count!
  await restart();
  const afterProtRoots = new Set(reg().curator.regression.listCases({ protectionOnly: true }).map((c) => c.root));
  expect([...afterProtRoots].sort()).toEqual([...protRoots].sort());
  expect(reg().curator.calibration.realCalibration(1).realAA.n).toBe(10);
}, 60_000);

it("order-invariance (calibration-first vs protection-first), insufficient-sample waiting, queued memory_backfill disable, manual-grant mid-flight revoke, and frozen replay report invalidation", async () => {
  const b = bindings();
  await configure({
    enabled: ["memory", "individual", "team"],
    dailySteps: 800, idleSeconds: 1, paused: false, autoCapture: true, backfill: "on",
    captureDisabledScopes: [],
    models: { bindings: b, dailyCalls: 300, perRoot: 64, timeoutSeconds: 60 },
  });
  await qualifySyntheticCalibration();

  // Seed 2 works -> verify <10 A/A roots keeps barActive=false (explicit wait for evidence).
  const earlyIds: string[] = [];
  for (let i = 0; i < 2; i++) {
    const w = await createAcceptedWork(`ord_${i}`, { text: `ORD_WORK_${i} total 4.44 USD repeated 4.44 USD.` });
    earlyIds.push(w.workId);
  }
  // Call calibration selection FIRST (before syncAcceptedProtections / advancePipeline).
  const calFirstRoots = new Set(
    reg().curator.calibration.extractRealWorkCases(100).map((c) => canonicalWorkRoot(c.workId)),
  );
  // Now run protection sync.
  reg().curator.pipeline.advancePipeline(false);
  const protAfterCal = new Set(
    reg().curator.regression.listCases({ protectionOnly: true }).map((c) => c.root),
  );
  // Disjoint & matches pure deterministic preferredPoolForRoot regardless of order, actor, or attempt.
  expect([...calFirstRoots].filter((r) => protAfterCal.has(r))).toHaveLength(0);
  for (const wid of earlyIds) {
    const root = canonicalWorkRoot(wid);
    const pool = reg().admission.effectivePool(root);
    expect(reg().admission.allocatePoolInTx).toBeDefined();
    expect(pool === "protection" ? protAfterCal.has(root) : !protAfterCal.has(root)).toBe(true);
    // Crossing attempt into the opposite pool MUST be denied transactionally.
    const opposite = pool === "protection" ? "real_calibration" : "protection";
    const crossed = rt.store.command(rt.bus, (tx) => reg().admission.allocatePoolInTx(tx, root, opposite, wid));
    expect(crossed.allowed).toBe(false);
    expect(crossed.pool).toBe(pool);
  }
  // Insufficient A/A sample keeps barActive false.
  expect(reg().curator.calibration.realCalibration(1).realAA.barActive).toBe(false);

  // Queued memory_backfill auto job blocked by room disable before prompt/dispatch.
  await rt.bus.send({
    conversationId: roomId, target: { kind: "room", id: roomId }, senderId: "user",
    text: "Always tag quarterly ledger rows with currency ISO code.", idempotencyKey: "a18-mem-msg",
  });
  await configure({
    enabled: ["memory", "individual", "team"],
    dailySteps: 800, idleSeconds: 1, paused: false, autoCapture: true, backfill: "on",
    captureDisabledScopes: [],
    models: { bindings: b, dailyCalls: 300, perRoot: 64, timeoutSeconds: 60 },
  });
  const m2 = await rt.bus.send({
    conversationId: roomId, target: { kind: "room", id: roomId }, senderId: "user",
    text: "Always sign off ledger reconciliations with reviewer initials.", idempotencyKey: "a18-mem-msg-2",
  });
  const autoMemGrant = rt.store.command(rt.bus, (tx) =>
    reg().admission.issueAutoGrant(tx, {
      source: roomId, key: messageKey(m2.message), recipient: builder, purpose: "memory_capture",
    }),
  );
  // Queue a memory_backfill job with the auto grant, then disable room before tick.
  expect(autoMemGrant).toBeTruthy();
  {
    const req = (maint() as any).request({ operation: "memory_backfill", refs: [autoMemGrant!], idempotencyKey: "mem_key_a18" });
    const pv = reg().runtime.preview(req);
    const mj = rt.store.command(rt.bus, (tx) => reg().runtime.schedule(tx, req, pv.preview, false));
    await configure({
      enabled: ["memory", "individual", "team"],
      dailySteps: 800, idleSeconds: 1, paused: false, autoCapture: true, backfill: "on",
      captureDisabledScopes: [`room:${roomId}`],
      models: { bindings: b, dailyCalls: 300, perRoot: 64, timeoutSeconds: 60 },
    });
    let memDispatched = false;
    (reg().runtime as any).execute = async () => { memDispatched = true; throw new Error("must not send"); };
    rt.modules.lastForeground = 0;
    await rt.modules.tick();
    await settleMicrotasks();
    expect(memDispatched).toBe(false);
    expect(reg().runtime.job(mj.id)?.state).toBe("cancelled");
  }

  // Positive control: manual explicit grant memory_capture works even while autoCapture=false and room is disabled!
  await configure({
    enabled: ["memory", "individual", "team"],
    dailySteps: 800, idleSeconds: 1, paused: false, autoCapture: false, backfill: "on",
    captureDisabledScopes: [`room:${roomId}`],
    models: { bindings: b, dailyCalls: 300, perRoot: 64, timeoutSeconds: 60 },
  });
  const manMemMsg = await def("Always preserve original invoice timestamps in UTC.");
  const manMemGrant = await grant(manMemMsg, builder);
  const manMemReq = (maint() as any).request({ operation: "memory_backfill", refs: [manMemGrant], idempotencyKey: "man_mem_key_a18" });
  let manMemCalls = 0;
  let manAborted = false;
  let resolveManLate!: (v: any) => void;
  (reg().runtime as any).execute = async ({ authorize, signal }: any) => {
    authorize("acct_man_mem");
    signal.addEventListener("abort", () => { manAborted = true; });
    manMemCalls++;
    return await new Promise((resolve) => { resolveManLate = resolve; });
  };
  const manPv = reg().runtime.preview(manMemReq);
  const manJob = rt.store.command(rt.bus, (tx) => reg().runtime.schedule(tx, manMemReq, manPv.preview, true));
  rt.modules.lastForeground = 0;
  await rt.modules.tick();
  await settleMicrotasks();
  expect(manMemCalls).toBe(1);
  expect(reg().runtime.job(manJob.id)?.state).toBe("running");
  // Revoke the manual grant mid-flight -> actively aborts immediately without waiting for tick, retains unknown charge, drops late receipt!
  await call("context_revoke", { grantId: manMemGrant });
  expect(manAborted).toBe(true);
  resolveManLate({
    provider: b.memory_backfill!.provider, model: b.memory_backfill!.model, effort: b.memory_backfill!.effort,
    session: "s_man_late", turn: "t1", text: JSON.stringify({ candidates: [] }), usage: { input: 10, output: 5 },
  });
  await settleMicrotasks();
  expect(reg().runtime.job(manJob.id)?.state).toBe("cancelled");
  expect(reg().runtime.job(manJob.id)?.reason).toBe("authorization_changed");
  expect(reg().runtime.job(manJob.id)?.model?.charge).toBe("unknown");
  expect(reg().runtime.canRetryKey(manMemReq.key)).toBe(false);
  expect(rt.store.records("memory.reviews").has("man_mem_key_a18")).toBe(false);

  // Manual explicit grant positive control on memory_backfill (not revoked) completes cleanly under autoCapture=false.
  const manMemGrant2 = await grant(await def("Always archive closed ledger snapshots."), builder);
  const manMemReq2 = (maint() as any).request({ operation: "memory_backfill", refs: [manMemGrant2], idempotencyKey: "man_mem_key_a18_ok" });
  (reg().runtime as any).execute = async ({ route, authorize }: any) => {
    authorize("acct_man_mem_ok");
    return {
      ...route, session: "s_man_ok", turn: "t1",
      text: JSON.stringify({ entries: [{ kind: "decision", topic: "archive", scope: "room", source: "S1", quote: "Always archive closed ledger snapshots." }] }),
      usage: { input: 12, output: 8 },
    };
  };
  const manPv2 = reg().runtime.preview(manMemReq2);
  const manJob2 = rt.store.command(rt.bus, (tx) => reg().runtime.schedule(tx, manMemReq2, manPv2.preview, true));
  rt.modules.lastForeground = 0;
  await rt.modules.tick();
  const doneMan2 = await waitForJob(manMemReq2.key, ["finished", "failed", "cancelled"]);
  expect(doneMan2?.state).toBe("finished");
  expect(reg().runtime.job(manJob2.id)?.model?.charge).toBe("recorded");

  // Frozen replay set revocation immediately removes set & prevents replay.report from using stale data.
  const permitSrc = await grant(await def("keelbay.replay/1 0123456789abcdef0123456789abcdef"), builder);
  const permitUns = await grant(await def("keelbay.replay/1 fedcba9876543210fedcba9876543210"), builder);
  const permitPrt = await grant(await def("keelbay.replay/1 11223344556677889900aabbccddeeff"), builder);
  const frozen = await call("replay_reserve", {
    cases: [
      { partition: "source", grant: permitSrc, sample: { family: "rev-src", task: "Check revocation source case." } },
      { partition: "unseen", grant: permitUns, sample: { family: "rev-uns", task: "Check revocation unseen case." } },
      { partition: "protection", grant: permitPrt, sample: { family: "rev-prt", task: "Check revocation protection case." } },
    ],
  });
  expect(reg().curator.replay.sets.find(frozen.id)).toBeTruthy();
  await call("context_revoke", { grantId: permitUns });
  expect(reg().curator.replay.sets.find(frozen.id)).toBeUndefined();
});

it("Background.prepare enforces unified admission on tidy_ledger, adoption_reflection, replay/v1, revoked study & authorize() revocation is terminal cancelled", async () => {
  const b = bindings();
  await configure({
    enabled: ["memory", "individual", "team"],
    dailySteps: 800, idleSeconds: 1, paused: false, autoCapture: false,
    captureDisabledScopes: [`room:${roomId}`],
    models: { bindings: b, dailyCalls: 300, perRoot: 64, timeoutSeconds: 60 },
  });

  // 1) tidy_ledger/v1 under autoCapture=false / disabled room MUST NOT preview or schedule!
  const ledger = reg().curator.research.ledger;
  let m1Id = "";
  let m2Id = "";
  rt.store.command(rt.bus, (tx) => {
    const m1 = ledger.recordAssessment(tx, {
      assessmentKey: "ak-tidy-1", root: "r-tidy-1", layer: "individual", actor: builder, scopeKey: "sc-tidy-a19",
      scopeKind: "room", scopeId: roomId, cause: "practice", mechanism: "漏掉小数位数校验",
      finding: "f1", hard: 1, align: 0, eff: 0, proc: 0, opensAtOnce: false,
    })!;
    const m2 = ledger.recordAssessment(tx, {
      assessmentKey: "ak-tidy-2", root: "r-tidy-2", layer: "individual", actor: builder, scopeKey: "sc-tidy-a19",
      scopeKind: "room", scopeId: roomId, cause: "practice", mechanism: "skipped fractional rounding",
      finding: "f2", hard: 1, align: 0, eff: 0, proc: 0, opensAtOnce: false,
    })!;
    m1Id = m1.id;
    m2Id = m2.id;
  });
  const groups = ledger.poolingGroupsForTidy();
  expect(groups).toHaveLength(1);
  const tidyReq = {
    role: "learning_evaluator" as const,
    mode: "individual" as const,
    refs: ["tidy_ledger/v1", groups[0]!.groupKey, groups[0]!.signature, m1Id, m2Id],
    key: "tidy-key-a19",
    root: "tidy-root-a19",
  };
  expect(reg().admission.checkRequest(tidyReq).allowed).toBe(false);
  expect(() => reg().runtime.preview(tidyReq)).toThrow();
  const advOff = reg().curator.pipeline.advancePipeline(true);
  expect(advOff.scheduled.filter((s) => s.startsWith("tidy:"))).toHaveLength(0);

  // 2) adoption_reflection under autoCapture=false / disabled room MUST NOT auto-schedule (even immediate=true),
  // while manual owner reflection on unrevoked version works (positive control) and revoking its grant blocks manual too!
  const gRef = await grant(await def("Adopted rule for reflection check."), builder);
  const vRef = await call("individual_propose", {
    topic: "reflect-a19", grants: [gRef], scope: { kind: "room", id: roomId },
    method: { kind: "playbook", instructions: "Include ref code.", applies: "Reports", excludes: "Notes", rules: [{ id: "r1", principle: "Ref code", except: "None", verify: "Check", stop: "Done" }] },
  });
  await decide(vRef.id, "adopt");
  // Backdate adoption decision on `learning.assets` so `reflection.status(vRef).due === true` via period elapsed.
  const assets = rt.store.records<{ id: string; decisions: { version: string; action: string; at: string; [k: string]: unknown }[]; [k: string]: unknown }>("learning.assets");
  const vRefObj = reg().version(vRef.id)!;
  const assetRow = assets.get(vRefObj.assetId)!;
  const backdatedAsset = {
    ...assetRow,
    decisions: assetRow.decisions.map((d) =>
      d.version === vRef.id && d.action === "adopt" ? { ...d, at: new Date(Date.now() - 20 * 86_400_000).toISOString() } : d,
    ),
  };
  rt.store.command(rt.bus, (tx) => { rt.store.putRecord(tx, "learning.assets", assetRow.id, backdatedAsset); });
  assets.set(assetRow.id, backdatedAsset);
  expect(reg().curator.reflection.status(reg().version(vRef.id)!).due).toBe(true);
  // Auto-schedule via pipeline (even with immediate=true!) MUST NOT schedule reflection under autoCapture=false!
  const advRefOff = reg().curator.pipeline.advancePipeline(true);
  expect(advRefOff.scheduled.filter((s) => s.startsWith("reflect:"))).toHaveLength(0);
  expect(reg().admission.checkReflection(vRef.id, true).allowed).toBe(false);
  // Manual reflection positive control on unrevoked version under autoCapture=false:
  const reflectReq = reg().curator.reflection.request(vRef.id);
  expect(reg().admission.checkRequest(reflectReq).allowed).toBe(true);
  // Marking as auto-reflection key MUST fail closed in checkRequest & Background.preview:
  rt.store.command(rt.bus, (tx) => reg().admission.markAutoReflectionKey(tx, reflectReq.key));
  expect(reg().admission.checkRequest(reflectReq).allowed).toBe(false);
  expect(() => reg().runtime.preview(reflectReq)).toThrow();

  // 3) learning_study with revoked/missing assessKey (!rd) MUST fail-closed in checkRequest!
  const missingStudyReq = {
    role: "learning_study" as const,
    mode: "individual" as const,
    refs: ["study", "", "set-missing", "assess-erased-by-revocation"],
    key: "study-erased-a19",
    root: "study-root-a19",
  };
  expect(reg().admission.checkRequest(missingStudyReq).allowed).toBe(false);

  // 4) replay/v1 with missing version/studyJob MUST fail-closed AND replay/v1 with auto: slot under autoCapture=false MUST be denied!
  const missingReplayReq = {
    role: "replay_execution" as const,
    mode: "individual" as const,
    refs: ["replay/v1", "nonexistent-ticket", "0"],
    key: "replay-missing-a19",
    root: "replay-root-a19",
  };
  expect(reg().admission.checkRequest(missingReplayReq).allowed).toBe(false);
  // Real replay/v1 ticket backed by an auto: ReplaySet frozen while autoCapture was on, then blocked when autoCapture=false:
  await configure({
    enabled: ["memory", "individual", "team"],
    dailySteps: 800, idleSeconds: 1, paused: false, autoCapture: true,
    captureDisabledScopes: [],
    models: { bindings: b, dailyCalls: 300, perRoot: 64, timeoutSeconds: 60 },
  });
  const wA19Src = await call("work_start", { roomId, assignee: builder, objective: "A19 replay source task text", requiredItems: ["out"], effect: "local", idempotencyKey: "a19-src-w" });
  await call("work_submit", { workId: wA19Src.workId, attemptId: wA19Src.attemptId, items: [{ name: "out", text: "ok" }], idempotencyKey: "a19-src-s" }, builder);
  let wA19PrtId = "";
  for (let i = 0; i < 30 && !wA19PrtId; i++) {
    const w = await call("work_start", { roomId, assignee: builder, objective: `A19 replay protection task text ${i}`, requiredItems: ["out"], effect: "local", idempotencyKey: `a19-prt-w-${i}` });
    await call("work_submit", { workId: w.workId, attemptId: w.attemptId, items: [{ name: "out", text: "ok" }], idempotencyKey: `a19-prt-s-${i}` }, builder);
    if (reg().admission.effectivePool(canonicalWorkRoot(w.workId)) === "protection") {
      const vw = await call("work_get", { workId: w.workId });
      await call("work_accept", { workId: w.workId, expectedRevision: vw.revision, selection: vw.selection, note: `Accepted A19 prot ${i}` });
      wA19PrtId = w.workId;
    }
  }
  expect(wA19PrtId).toBeTruthy();
  const autoSetA19 = rt.store.command(rt.bus, (tx) =>
    reg().curator.replay.sets.freezeAutoInTx(tx, {
      actor: builder,
      room: roomId,
      cases: [
        { sourceId: `work:${wA19Src.workId}:0`, partition: "source", sample: { family: "a19-src", task: "A19 replay source task text" } },
        { sourceId: `work:${wA19PrtId}:0`, partition: "protection", sample: { family: "a19-prt", task: "A19 replay protection task text" } },
      ],
    }),
  );
  const gRepCand = await grant(await def("Candidate for auto replay/v1 check."), builder);
  const vRepCand = await call("individual_propose", {
    topic: "rep-auto-a19", grants: [gRepCand], scope: { kind: "room", id: roomId },
    method: { kind: "playbook", instructions: "Keep units explicit.", applies: "Metrics", excludes: "Chat", rules: [{ id: "r1", principle: "Units", except: "None", verify: "Check", stop: "Done" }] },
  });
  rt.store.command(rt.bus, (tx) => {
    const t = { id: vRepCand.id, version: vRepCand.id, set: autoSetA19.id, protections: [], at: new Date().toISOString(), repeats: 1 };
    rt.store.putRecord(tx, "curator.tickets", vRepCand.id, t);
    rt.store.records("curator.tickets").set(vRepCand.id, t);
  });
  const autoReplayReq = {
    role: "replay_execution" as const,
    mode: "individual" as const,
    refs: ["replay/v1", vRepCand.id, "0"],
    key: "replay-auto-a19-key",
    root: autoSetA19.cases[0]!.root,
  };
  // Positive control while autoCapture=true:
  expect(reg().admission.checkRequest(autoReplayReq).allowed).toBe(true);
  // Flip autoCapture=false -> auto: slot MUST be blocked with capture_disabled BEFORE replay.prepare runs!
  await configure({
    enabled: ["memory", "individual", "team"],
    dailySteps: 800, idleSeconds: 1, paused: false, autoCapture: false, backfill: "on",
    captureDisabledScopes: [],
    models: { bindings: b, dailyCalls: 300, perRoot: 64, timeoutSeconds: 60 },
  });
  const repDenied = reg().admission.checkRequest(autoReplayReq);
  expect(repDenied.allowed).toBe(false);
  expect(!repDenied.allowed && repDenied.code).toBe("capture_disabled");
  expect(() => reg().runtime.preview(autoReplayReq)).toThrow("capture_disabled");

  // 5) authorize() throwing revocation (`source_revoked` / `authorization_changed`) MUST settle as terminal `cancelled` (canRetryKey === false), NEVER retryable `failed/model_unavailable`!
  const gAuth = await grant(await def("Always stamp ledger currency."), builder);
  const memReq = (maint() as any).request({ operation: "memory_backfill", refs: [gAuth], idempotencyKey: "auth-revoke-a19" });
  const pv = reg().runtime.preview(memReq);
  const job = rt.store.command(rt.bus, (tx) => reg().runtime.schedule(tx, memReq, pv.preview, true));
  // Case 5a: revocation inside authorize() BEFORE send (without active cancel firing first — directly hitting authorize()'s this.live() throw!)
  const origCheckReq = reg().admission.checkRequest.bind(reg().admission);
  let tripInAuthorize = false;
  (reg().admission as any).checkRequest = (r: any) => {
    if (tripInAuthorize && r.key === memReq.key) {
      return { allowed: false, mode: "manual", purpose: "memory_capture", code: "source_revoked" };
    }
    return origCheckReq(r);
  };
  (reg().runtime as any).execute = async ({ authorize }: any) => {
    tripInAuthorize = true;
    authorize("acct_revoked_in_authorize");
    throw new Error("should have thrown in authorize");
  };
  rt.modules.lastForeground = 0;
  await rt.modules.tick();
  const settled = await waitForJob(memReq.key, ["finished", "failed", "cancelled"]);
  (reg().admission as any).checkRequest = origCheckReq;
  expect(settled?.id).toBe(job.id);
  expect(settled?.state).toBe("cancelled");
  expect(settled?.reason).toBe("authorization_changed");
  expect(settled?.model?.charge).toBe("not_sent");
  expect(reg().runtime.canRetryKey(memReq.key)).toBe(false);
  // Case 5b: revoking gRef blocks even manual reflection!
  await call("context_revoke", { grantId: gRef });
  expect(reg().admission.checkReflection(vRef.id, false).allowed).toBe(false);
});

it("leaveRoom / historyScope=none immediately revokes room auto-grants and actively aborts in-flight jobs without waiting for tick", async () => {
  const b = bindings();
  await configure({
    enabled: ["memory", "individual", "team"],
    dailySteps: 800, idleSeconds: 1, paused: false, autoCapture: true, backfill: "on",
    captureDisabledScopes: [],
    models: { bindings: b, dailyCalls: 300, perRoot: 64, timeoutSeconds: 60 },
  });
  const m = await rt.bus.send({
    conversationId: roomId, target: { kind: "room", id: roomId }, senderId: "user",
    text: "Always keep settlement batch IDs monotonic across restarts.", idempotencyKey: "a110-msg-1",
  });
  const gid = rt.store.command(rt.bus, (tx) =>
    reg().admission.issueAutoGrant(tx, {
      source: roomId, key: messageKey(m.message), recipient: builder, purpose: "memory_capture",
    }),
  )!;
  expect(gid).toBeTruthy();
  expect(reg().admission.checkGrant(gid, "memory_capture").allowed).toBe(true);

  const memReq = (maint() as any).request({ operation: "memory_backfill", refs: [gid], idempotencyKey: "a110-inflight" });
  let abortedImmediately = false;
  let resolveLate!: (v: any) => void;
  (reg().runtime as any).execute = async ({ authorize, signal }: any) => {
    authorize("acct_a110");
    signal.addEventListener("abort", () => { abortedImmediately = true; });
    return await new Promise((resolve) => { resolveLate = resolve; });
  };
  const pv = reg().runtime.preview(memReq);
  const job = rt.store.command(rt.bus, (tx) => reg().runtime.schedule(tx, memReq, pv.preview, true));
  rt.modules.lastForeground = 0;
  await rt.modules.tick();
  await settleMicrotasks();
  expect(reg().runtime.job(job.id)?.state).toBe("running");

  // leaveRoom MUST immediately revoke the room auto-grant AND actively abort in-flight execution (no tick needed)!
  await rt.bus.leaveRoom({ conversationId: roomId, participantId: "p_builder" });
  expect(reg().context.learningRevoked(gid)).toBe(true);
  expect(reg().admission.checkGrant(gid, "memory_capture").allowed).toBe(false);
  expect(abortedImmediately).toBe(true);
  resolveLate({
    provider: b.memory_backfill!.provider, model: b.memory_backfill!.model, effort: b.memory_backfill!.effort,
    session: "s_a110_late", turn: "t1", text: JSON.stringify({ entries: [] }), usage: { input: 5, output: 5 },
  });
  await settleMicrotasks();
  expect(reg().runtime.job(job.id)?.state).toBe("cancelled");
  expect(rt.store.records("memory.reviews").has("a110-inflight")).toBe(false);
});

it("revoking replay_reserve immediately invalidates gainReport, regression_cases, and ReplaySets.slotRevoked fails closed on missing work / shared-src / conv", async () => {
  const b = bindings();
  await configure({
    enabled: ["memory", "individual", "team"],
    dailySteps: 800, idleSeconds: 1, paused: false, autoCapture: true,
    captureDisabledScopes: [],
    models: { bindings: b, dailyCalls: 300, perRoot: 64, timeoutSeconds: 60 },
  });

  // 1) Manual replay_reserve enrolled into RegressionRegistry via replay_begin -> revoking permit MUST clear listCases AND gainReport({ ticketId })!
  const pSrc = await grant(await def("keelbay.replay/1 11111111111111111111111111111111"), builder);
  const pUns = await grant(await def("keelbay.replay/1 22222222222222222222222222222222"), builder);
  const pPrt = await grant(await def("keelbay.replay/1 33333333333333333333333333333333"), builder);
  const fset = await call("replay_reserve", {
    cases: [
      { partition: "source", grant: pSrc, sample: { family: "a111-src", task: "A111 source case task." } },
      { partition: "unseen", grant: pUns, sample: { family: "a111-uns", task: "A111 unseen case task." } },
      { partition: "protection", grant: pPrt, sample: { family: "a111-prt", task: "A111 protection case task." } },
    ],
  });
  // Also enroll an unrelated active case so we prove gainReport({ ticketId }) does NOT fall back to unfiltered `active`!
  const unrelatedRoot = "unrelated-active-root-a111";
  rt.store.command(rt.bus, (tx) => {
    reg().curator.regression.enrollCase(tx, {
      root: unrelatedRoot, family: "unrel-fam", actor: builder, roomId, source: "open_defect", task: "Unrelated open defect task", ruleVersion: "v1",
    });
  });

  const gCand = await grant(await def("A111 candidate rule"), builder);
  const vCand = await call("individual_propose", {
    topic: "a111-cand", grants: [gCand], scope: { kind: "room", id: roomId },
    method: { kind: "playbook", instructions: "A111 rule.", applies: "A111", excludes: "None", rules: [{ id: "r1", principle: "P", except: "None", verify: "V", stop: "S" }] },
  });
  const vRec = reg().version(vCand.id)!;
  vRec.study = "study-a111";
  const setRec = reg().curator.replay.sets.get(fset.id);
  setRec.study = "study-a111";
  const jobs = rt.store.records<any>("learning.jobs");
  rt.store.command(rt.bus, (tx) => {
    put(tx, jobs, "job-study-a111", {
      id: "job-study-a111", mode: "individual", purpose: "learning_study", refs: ["study", "", fset.id],
      cursor: 1, steps: 1, startEpoch: 1, provider: "isolated-model", account: "native", createdAt: new Date().toISOString(), state: "finished",
      model: { mode: "individual", role: "learning_study", refs: ["study", "", fset.id], key: "study-a111", root: "r", route: b.learning_study!, revision: 1, inputHash: "h", authorization: "a" },
    });
  });
  const revSpy = vi.spyOn(reg().curator.research, "reviewed").mockReturnValue(true);
  const retSpy = vi.spyOn(reg().curator.research, "retained").mockReturnValue(true);
  try {
    const ticket = await call("replay_begin", { version: vCand.id, hash: vRec.hash, set: fset.id });
    expect(reg().curator.regression.listCases().some((c) => c.task === "A111 unseen case task.")).toBe(true);
    const beforeGain = reg().curator.regression.gainReport({ ticketId: ticket.id });
    expect(beforeGain.improvementHoldoutCount).toBeGreaterThanOrEqual(1);

    // Revoke unseen permit!
    await call("context_revoke", { grantId: pUns });
    // replay.report MUST immediately reject; manual regression_cases MUST immediately vanish; gainReport({ ticketId }) MUST return 0 (NOT fall back to unrelated active cases)!
    expect(() => reg().curator.replay.report(ticket.id)).toThrow("replay_set_required");
    expect(reg().curator.regression.listCases().some((c) => c.task === "A111 unseen case task.")).toBe(false);
    const afterGain = reg().curator.regression.gainReport({ ticketId: ticket.id });
    expect(afterGain.improvementHoldoutCount).toBe(0);
    expect(afterGain.protectionCount).toBe(0);
  } finally {
    revSpy.mockRestore();
    retSpy.mockRestore();
  }

  // 2) ReplaySets.slotRevoked MUST fail-closed on missing work:, missing shared-src:, and revoked conv:!
  const sets = reg().curator.replay.sets;
  const fakeBase = {
    grant: "auto:test-grant", root: "r", family: "f", task: "t", digest: "d", original: "o",
    actor: builder, room: roomId, partition: "protection" as const,
  };
  expect(sets.slotRevoked({ ...fakeBase, origin: "auto:work:deleted-work-id-999" })).toBe(true);
  expect(sets.slotRevoked({ ...fakeBase, origin: "auto:teamprot:deleted-team-work-999" })).toBe(true);
  expect(sets.slotRevoked({ ...fakeBase, origin: "auto:shared-src:erasedprefix12:0" })).toBe(true);
  const convGrant = await grant(await def("Conv assess source for A111"), builder);
  await call("context_revoke", { grantId: convGrant });
  expect(sets.slotRevoked({ ...fakeBase, origin: `auto:conv:${convGrant}:0` })).toBe(true);
});

it("manual assess went_well respects autoCapture/disabled, auto maintenance does not clear counter on reject, unseen defects not 50% dropped, and isWorkRevoked checks input grants & roomRequest revision", async () => {
  const b = bindings();
  await configure({
    enabled: ["memory", "individual", "team"],
    dailySteps: 800, idleSeconds: 1, paused: false, autoCapture: false, maintenance: "on",
    captureDisabledScopes: [`room:${roomId}`],
    models: { bindings: b, dailyCalls: 300, perRoot: 64, timeoutSeconds: 60 },
  });

  // 1) Manual assess returning went_well: true under autoCapture=false + disabled room MUST NOT enroll into protection pool!
  const wOff = await createAcceptedWork("a112_manual_ww", { text: "Clean output under off mode." });
  const manG = await grant(await def("Audit wOff manually"), builder);
  (reg().runtime as any).execute = async ({ route, prompt, authorize }: any) => {
    authorize("acct_a112");
    const p = JSON.parse(prompt.split("\n").at(-1)!);
    const o = p.records.find((r: any) => r.phase.includes("/output/"))!;
    return {
      ...route, session: "s_a112_1", turn: "t1",
      text: JSON.stringify({
        hard: 0, align: 0, eff: 0, proc: 0, cause: "none", mechanism: "clean",
        finding: "Clean.", went_well: true,
        first: { ref: o.ref, phase: o.phase, quote: o.text.slice(0, 15) }, counterevidence: [],
      }),
      usage: { input: 10, output: 10 },
    };
  };
  const intent = { operation: "assess" as const, trigger: "feedback" as const, workId: wOff.workId, attemptId: wOff.attemptId, grants: [manG] };
  const ap = await call("curator_preview", { intent });
  await call("curator_run", { intent, preview: ap.preview, immediate: true });
  rt.modules.lastForeground = 0;
  await rt.modules.tick();
  const job = await waitForJob(ap.key, ["finished", "failed"]);
  expect(job?.state).toBe("finished");
  expect(reg().curator.regression.listCases({ protectionOnly: true }).filter((c) => c.sourceWorkId === wOff.workId)).toHaveLength(0);

  // 2) isWorkRevoked MUST immediately return true when a Work's supporting input grant is revoked!
  const inpMsg = await def("Confidential supporting input for A112 work.");
  const inpGrant = await grant(inpMsg, builder);
  const wWithInp = await call("work_start", {
    roomId, assignee: builder, effect: "local", objective: "Work depending on granted input", requiredItems: ["out"], idempotencyKey: "a112-inp-w",
  });
  const gInp = await call("work_get", { workId: wWithInp.workId }, builder);
  await call("search", { roomId, query: "Confidential supporting input" }, builder);
  await call("work_submit", { ...gInp.steps[0].submission.arguments, items: [{ name: "out", text: "Done using input." }] }, builder);
  expect(reg().admission.isWorkRevoked(wWithInp.workId)).toBe(false);
  await call("context_revoke", { grantId: inpGrant });
  expect(reg().admission.isWorkRevoked(wWithInp.workId)).toBe(true);

  // 3) Unseen defects MUST NOT suffer 50% protection-pool drop (both real_calibration & protection hash buckets allowed for research!).
  const openRoom = rt.bus.createRoom({ id: "room_a112_open", title: "Open Unseen", createdBy: "user" }).id;
  rt.bus.joinRoom({ conversationId: openRoom, participantId: "p_builder" });
  await configure({
    enabled: ["memory", "individual", "team"],
    dailySteps: 800, idleSeconds: 1, paused: false, autoCapture: true, maintenance: "on",
    captureDisabledScopes: [`room:${roomId}`],
    models: { bindings: b, dailyCalls: 300, perRoot: 64, timeoutSeconds: 60 },
  });
  let calPoolDefectCount = 0;
  let protPoolDefectCount = 0;
  for (let i = 0; i < 16; i++) {
    const dw = await createAcceptedWork(`a112_unseen_def_${i}`, { room: openRoom, text: `Defect sample ${i}` });
    const wObj = rt.store.records<any>("work").get(dw.workId)!;
    const pool = reg().admission.effectivePool(canonicalWorkRoot(dw.workId));
    if (pool === "real_calibration") calPoolDefectCount++;
    else protPoolDefectCount++;
    // Both pools MUST pass research unseen check with checkPool: false (zero 50% drop!).
    expect(reg().admission.checkWork(wObj, "research", { mode: "auto", checkPool: false }).allowed).toBe(true);
  }
  expect(calPoolDefectCount).toBeGreaterThan(0);
  expect(protPoolDefectCount).toBeGreaterThan(0);

  // 4) Auto-maintenance rejection MUST throw & rollback WITHOUT clearing `admittedSinceLast`!
  const memG = await grant(await def("Manual memory in disabled room for maintenance counter test."), builder);
  const memV = await propose([memG], {
    kind: "fact", topic: "a112-maint-counter", content: "Manual memory in disabled room for maintenance counter test.",
  });
  await decide(memV.id);
  const maintStore = rt.store.records<any>("memory.maintenance_state");
  rt.store.command(rt.bus, (tx) => {
    const nextState = { admittedSinceLast: 100, unreachedIds: [], lastScheduledAt: 0 };
    rt.store.putRecord(tx, "memory.maintenance_state", "workspace", nextState);
    put(tx, maintStore, "workspace", nextState);
  });
  maint().autoCapture.flush(true);
  expect(maintStore.get("workspace")?.admittedSinceLast).toBe(100);

  // 5) Revising a Work's `roomRequest` source message MUST mark `isWorkRevoked(workId) === true`!
  const reqMsg = await def("Original room request for A112 revision check.");
  const wReq = await call("work_start", {
    roomId, assignee: builder, effect: "local", objective: "Work bound to roomRequest", requiredItems: ["out"], idempotencyKey: "a112-req-w",
  });
  const wReqObj = rt.store.records<any>("work").get(wReq.workId)!;
  rt.store.command(rt.bus, (tx) => {
    const bound = { ...wReqObj, roomRequest: { messageId: reqMsg.id, revision: reqMsg.revision } };
    rt.store.putRecord(tx, "work", wReq.workId, bound);
    put(tx, rt.store.records<any>("work"), wReq.workId, bound);
  });
  expect(reg().admission.isWorkRevoked(wReq.workId)).toBe(false);
  await rt.bus.reviseMessage({ messageId: reqMsg.id, actorId: "user", text: "Revised room request for A112!" });
  expect(reg().admission.isWorkRevoked(wReq.workId)).toBe(true);
});

it("probe/v1 delegates parent study, team tidy_ledger skips team hash actor, blind_draft/verify/manual-maint/manual-assess check revocation, probe auth codes settle terminal cancelled, learning_prompt checks workRef.work.workId", async () => {
  const b = bindings();
  await configure({
    enabled: ["memory", "individual", "team"],
    dailySteps: 800, idleSeconds: 1, paused: false, autoCapture: true, maintenance: "on",
    captureDisabledScopes: [],
    models: { bindings: b, dailyCalls: 300, perRoot: 64, timeoutSeconds: 60 },
  });

  // 1) `probe/v1` child job MUST delegate admission to its parent study job
  //    (MUST NOT be killed as `unknown_learning_request` by unrelated configure/recheckInFlight;
  //     MUST be killed when parent study authorization is revoked!).
  const wStudy = await createAcceptedWork("a113_probe_study", { text: "Study source work with defect 42." });
  const studyG = await grant(await def("Manual grant for A113 study"), builder);
  (reg().runtime as any).execute = async ({ route, prompt, authorize }: any) => {
    authorize("acct_a113_assess");
    const p = JSON.parse(prompt.split("\n").at(-1)!);
    const o = p.records.find((r: any) => r.phase.includes("/output/"))!;
    return {
      ...route, session: "s_a113_assess", turn: "t1",
      text: JSON.stringify({
        hard: 1, align: 0, eff: 0, proc: 0, cause: "practice", mechanism: "probe_parent_mech",
        finding: "Defect 42.", went_well: false,
        first: { ref: o.ref, phase: o.phase, quote: o.text.slice(0, 15) }, counterevidence: [],
      }),
      usage: { input: 10, output: 10 },
    };
  };
  const assessIntent = { operation: "assess" as const, trigger: "feedback" as const, workId: wStudy.workId, attemptId: wStudy.attemptId, grants: [studyG] };
  const ap = await call("curator_preview", { intent: assessIntent });
  await call("curator_run", { intent: assessIntent, preview: ap.preview, immediate: true });
  rt.modules.lastForeground = 0;
  await rt.modules.tick();
  expect((await waitForJob(ap.key, ["finished", "failed"]))?.state).toBe("finished");

  const setG1 = await grant(await def("keelbay.replay/1 aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"), builder);
  const setG2 = await grant(await def("keelbay.replay/1 bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"), builder);
  const setG3 = await grant(await def("keelbay.replay/1 cccccccccccccccccccccccccccccccc"), builder);
  const a113Set = await call("replay_reserve", {
    cases: [
      { partition: "source", grant: setG1, sample: { family: "a113-src", task: "Assets reconciliation worksheet a113_probe_study" } },
      { partition: "unseen", grant: setG2, sample: { family: "a113-uns", task: "A113 unseen task" } },
      { partition: "protection", grant: setG3, sample: { family: "a113-prt", task: "A113 prot task" } },
    ],
  });
  const studyReq = reg().curator.research.request({ operation: "study", assessments: [ap.key], set: a113Set.id });
  const studyPrev = reg().runtime.preview(studyReq);
  const studyJob = rt.store.command(rt.bus, (tx) => reg().runtime.schedule(tx, studyReq, studyPrev.preview, true));
  const probeReq = {
    role: "replay_execution" as const,
    mode: "individual" as const,
    refs: ["probe/v1", studyReq.key, "probe:test1"],
    key: "probe-key-a113",
  };
  // Allowed while parent study is valid!
  expect(reg().admission.checkRequest(probeReq).allowed).toBe(true);
  // Seed a running child probe job referencing `studyReq.key`, then fire unrelated `configure()` -> MUST survive!
  const fakeProbeId = "probe-job-a113-live";
  const jobsMap = rt.store.records<any>("learning.jobs");
  rt.store.command(rt.bus, (tx) => {
    const probeJob = {
      id: fakeProbeId, mode: "individual", purpose: "learning_probe", refs: probeReq.refs,
      state: "running", steps: 1, cursor: 0, provider: "isolated-model", account: "native",
      startEpoch: 1, createdAt: new Date().toISOString(), seq: 9999,
      model: { ...probeReq, parentJobId: studyJob.id, root: studyReq.root, route: b.replay_execution, revision: 1, inputHash: "h1", authorization: "a1", charge: "reserved" },
    };
    rt.store.putRecord(tx, "learning.jobs", fakeProbeId, probeJob);
    put(tx, jobsMap, fakeProbeId, probeJob);
  });
  await configure({
    enabled: ["memory", "individual", "team"],
    dailySteps: 801, idleSeconds: 1, paused: false, autoCapture: true, backfill: "on", maintenance: "on",
    captureDisabledScopes: [],
    models: { bindings: b, dailyCalls: 300, perRoot: 64, timeoutSeconds: 60 },
  });
  expect(reg().runtime.job(fakeProbeId)?.state).toBe("running");

  // 2) Team-layer `tidy_ledger/v1` MUST NOT treat team fingerprint hash `m.actor` as a sessionId!
  const mechsMap = rt.store.records<any>("curator.mechanisms");
  const tm1 = {
    id: "tm_a113_1", layer: "team", actor: "team_fingerprint_hash_deadbeef1234",
    scopeKey: `room:${roomId}`, scopeKind: "room", scopeId: roomId,
    memberIds: [builder, lead], reviewer,
    cause: "team", canonical: "handoff_check_a", aliases: ["handoff_check_a"],
    components: { hard: 1, align: 0, eff: 0, proc: 0 }, roots: ["r1"], assessmentKeys: [ap.key],
    status: "pooling", emptyStreak: 0, urgent: false, updatedAt: new Date().toISOString(),
  };
  const tm2 = { ...tm1, id: "tm_a113_2", canonical: "handoff_check_b", aliases: ["handoff_check_b"], roots: ["r2"] };
  rt.store.command(rt.bus, (tx) => {
    rt.store.putRecord(tx, "curator.mechanisms", tm1.id, tm1);
    put(tx, mechsMap, tm1.id, tm1);
    rt.store.putRecord(tx, "curator.mechanisms", tm2.id, tm2);
    put(tx, mechsMap, tm2.id, tm2);
  });
  const teamTidyReq = {
    role: "learning_study" as const, mode: "team" as const,
    refs: ["tidy_ledger/v1", "team-group", "sig", tm1.id, tm2.id], key: "tidy-team-a113",
  };
  expect(reg().admission.checkRequest(teamTidyReq).allowed).toBe(true);
  // Disabled room control MUST still deny team tidy_ledger!
  await configure({
    enabled: ["memory", "individual", "team"],
    dailySteps: 801, idleSeconds: 1, paused: false, autoCapture: true, maintenance: "on",
    captureDisabledScopes: [`room:${roomId}`],
    models: { bindings: b, dailyCalls: 300, perRoot: 64, timeoutSeconds: 60 },
  });
  const tidyDenied = reg().admission.checkRequest(teamTidyReq);
  expect(tidyDenied.allowed).toBe(false);
  expect(!tidyDenied.allowed && tidyDenied.code).toBe("capture_disabled");
  await configure({
    enabled: ["memory", "individual", "team"],
    dailySteps: 801, idleSeconds: 1, paused: false, autoCapture: true, backfill: "on", maintenance: "on",
    captureDisabledScopes: [],
    models: { bindings: b, dailyCalls: 300, perRoot: 64, timeoutSeconds: 60 },
  });

  // 3) `blind_draft`, `verify`, manual `checkMaintenance` (non-independentSupport), and manual `assess` on cancelled Work!
  const bvGrant = await grant(await def("Blind/verify original text for A113."), builder);
  const blindReq = { role: "blind_draft" as const, mode: "team" as const, refs: [bvGrant], key: "blind-a113" };
  const verifyReq = { role: "verify" as const, mode: "memory" as const, refs: [bvGrant], key: "verify-a113" };
  expect(reg().admission.checkRequest(blindReq).allowed).toBe(true);
  expect(reg().admission.checkRequest(verifyReq).allowed).toBe(true);
  const manMem = await propose([bvGrant], {
    kind: "fact", topic: "a113-manual-maint-rev", content: "Blind/verify original text for A113.",
  });
  await decide(manMem.id);
  expect(reg().admission.checkMaintenance([manMem.id], false).allowed).toBe(true);
  await call("context_revoke", { grantId: bvGrant });
  expect(reg().admission.checkRequest(blindReq).allowed).toBe(false);
  expect(reg().admission.checkRequest(verifyReq).allowed).toBe(false);
  expect(reg().admission.checkMaintenance([manMem.id], false).allowed).toBe(false);

  // Manual `assess` on a cancelled Work MUST be rejected!
  const wCan = await call("work_start", {
    roomId, assignee: builder, effect: "local", objective: "Work to be cancelled before manual assess", requiredItems: ["report"], idempotencyKey: "a113-can-w",
  });
  await call("work_submit", { workId: wCan.workId, attemptId: wCan.attemptId, items: [{ name: "report", text: "draft" }], idempotencyKey: "a113-can-sub" }, builder);
  const manCanG = await grant(await def("Manual assess grant for cancelled work"), builder);
  const manCanReq = reg().curator.research.request({
    operation: "assess", trigger: "feedback", workId: wCan.workId, attemptId: wCan.attemptId, grants: [manCanG],
  });
  expect(reg().admission.checkRequest(manCanReq).allowed).toBe(true);
  const wCanView = await call("work_get", { workId: wCan.workId });
  await call("work_control", { workId: wCan.workId, expectedRevision: wCanView.revision, action: "cancel", reason: "cancelled_owner", idempotencyKey: "a113-can-ctl" });
  expect(reg().admission.checkRequest(manCanReq).allowed).toBe(false);

  // 4) `learning_prompt` with `feedback_ref = assessmentHash` (NOT workId!) MUST check `workRef.work.workId`!
  const wPrompt = await call("work_start", {
    roomId, assignee: builder, effect: "local", objective: "Prompt target work.", requiredItems: ["report"], idempotencyKey: "a113-prompt-w",
  });
  await call("work_submit", { workId: wPrompt.workId, attemptId: wPrompt.attemptId, items: [{ name: "report", text: "Prompt target output." }], idempotencyKey: "a113-prompt-sub" }, builder);
  const wPromptObj = rt.store.records<any>("work").get(wPrompt.workId)!;
  const assessHashRef = "a113_assess_hash_not_work_id";
  const sections = new Map<string, { whose: "the agent's own" | "the platform's" | "the user's organization"; text: string }>([
    ["instructions", { whose: "the agent's own", text: "Secret prompt instruction" }],
  ]);
  const specs = createStudyToolSpecs(
    reg(),
    {
      studyKey: "synthetic-a113-prompt-study",
      allowedRefs: new Set([assessHashRef]),
      workByRef: new Map([[assessHashRef, { work: wPromptObj, actor: builder, task: "Prompt target", roomId, output: "out" }]]),
      promptSectionsByRefNode: new Map([[promptSectionKey(assessHashRef, builder), sections]]),
    },
    new AbortController().signal,
    async () => { throw new Error("not used"); },
  );
  const ac = new AbortController();
  await withScopedServer(scopedToolServer(specs), ac.signal, async (url) => {
    const client = new Client({ name: "a113-prompt", version: "1" });
    await client.connect(new StreamableHTTPClientTransport(new URL(url)));
    // Live control: allowed before cancel!
    const okRes = await client.callTool({ name: "learning_prompt", arguments: { feedback_ref: assessHashRef, node: builder } });
    expect(okRes.isError).not.toBe(true);
    // Cancel the underlying Work -> `learning_prompt` MUST immediately fail with source_revoked even though feedback_ref !== workId!
    const pv = await call("work_get", { workId: wPrompt.workId });
    await call("work_control", { workId: wPrompt.workId, expectedRevision: pv.revision, action: "cancel", reason: "revoked_work", idempotencyKey: "a113-prompt-cancel" });
    const deniedRes = await client.callTool({ name: "learning_prompt", arguments: { feedback_ref: assessHashRef, node: builder } });
    expect(deniedRes.isError).toBe(true);
    await client.close();
  });

  // 5) + revocation side: revoking parent study grant cancels probe/v1 AND `capability_disabled` inside authorize settles terminal `cancelled`!
  await call("context_revoke", { grantId: studyG });
  expect(reg().admission.checkRequest(probeReq).allowed).toBe(false);
  expect(reg().runtime.job(fakeProbeId)?.state).toBe("cancelled");
  expect(reg().runtime.canRetryKey(probeReq.key)).toBe(false);

  // Also prove runner auth code (`capability_disabled`) thrown during `invoke` authorize() settles as terminal `cancelled` (never retryable `failed`)!
  const capG = await grant(await def("Manual memory for capability_disabled invoke test."), builder);
  const capReq = (maint() as any).request({ operation: "memory_backfill", refs: [capG], idempotencyKey: "a113-cap-disabled" });
  const capPrev = reg().runtime.preview(capReq);
  const capJob = rt.store.command(rt.bus, (tx) => reg().runtime.schedule(tx, capReq, capPrev.preview, true));
  (reg().runtime as any).execute = async ({ authorize }: any) => {
    // Flip memory capability off right before authorize() triggers this.live() -> throws Rejected("capability_disabled")!
    rt.store.command(rt.bus, (tx) => {
      const cur = rt.store.records<any>("learning.policy").get("workspace");
      const next = { ...cur, enabled: ["individual", "team"] };
      rt.store.putRecord(tx, "learning.policy", "workspace", next);
      put(tx, rt.store.records<any>("learning.policy"), "workspace", next);
    });
    authorize("acct_cap_disabled");
    throw new Error("unreachable");
  };
  rt.modules.lastForeground = 0;
  await rt.modules.tick();
  const capSettled = await waitForJob(capReq.key, ["finished", "failed", "cancelled"]);
  expect(capSettled?.id).toBe(capJob.id);
  expect(capSettled?.state).toBe("cancelled");
  expect(reg().runtime.canRetryKey(capReq.key)).toBe(false);
});
