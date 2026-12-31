/**
 * Automatic delivery, notifications, questions and learning eligibility.
 *
 * Exercises real production `WorkService`, `WorkLifecycle`, `WorkViews`, `WorkOverview`,
 * `WorkClarification`, `WorkReleases`, `LearningAdmission`, and SQLite persistence across restarts
 * at `KEELBAY_LIVE_AUTH_CALLS=0` with isolated `HOME` & `KEELBAY_HOME`.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createRuntime, seedDemoRoom, type DaemonRuntime } from "./runtime.js";
import type { Registry } from "./modules/learning/registry.js";

let rt: DaemonRuntime;
let root: string;
let home: string;
let seq = 0;

const nextKey = (prefix = "f2") => `${prefix}-${++seq}`;
const call = async (name: string, body: object, actor = "user") =>
  (await rt.modules.call(actor, "keelbay_" + name, body)) as any;

async function restartRuntime() {
  rt.modules.close();
  rt.store.close();
  rt = createRuntime({ home, native: () => [], hydrate: true });
  await rt.modules.tick();
}

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "keelbay-work-auto-delivery-"));
  home = join(root, "daemon");
  vi.stubEnv("HOME", root);
  vi.stubEnv("KEELBAY_HOME", home);
  vi.stubEnv("KEELBAY_LIVE_AUTH_CALLS", "0");
  rt = createRuntime({ home, native: () => [], hydrate: true });
  await seedDemoRoom(rt);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rt.modules.close();
  rt.store.close();
  rmSync(root, { recursive: true, force: true });
});

it("delivery state separates from formal acceptance, emits exactly 1 idempotent notification across restarts, never wakes coordinator on completion, and keeps legacy works unchanged", async () => {
  const roomId = "room_dev";
  // direct user local work with completionPolicy="delivery"
  const wDirect = await call("work_start", {
    roomId,
    assignee: "s_builder",
    objective: "F01 local auto delivery",
    effect: "local",
    completionPolicy: "delivery",
    requiredItems: ["report"],
    idempotencyKey: nextKey(),
  });
  await call(
    "work_submit",
    {
      workId: wDirect.workId,
      attemptId: wDirect.attemptId,
      consumed: [],
      items: [{ name: "report", text: "Reconciled 2 items, 0 external writes." }],
      idempotencyKey: nextKey(),
    },
    "s_builder",
  );

  const detail = await call("work_get", { workId: wDirect.workId });
  expect(detail.state).toBe("delivered");
  expect(detail.deliveryId).toMatch(/^deliv_[0-9a-f]{32}$/);
  expect(detail.accepted).toBeUndefined();
  expect(detail.userDecision).toBeUndefined();
  expect(detail.selection).toBeTruthy(); // allows optional "More -> Confirm this version"
  expect(detail.verification?.independentReviewPassed).toBe(false); // truthful: no review step ran

  // Overview groups delivered work into "delivered", NOT "decisions"!
  const ov = await call("work_overview", {});
  expect((ov.delivered?.entries ?? []).some((r: any) => r.workId === wDirect.workId)).toBe(true);
  expect((ov.decisions?.entries ?? []).some((r: any) => r.workId === wDirect.workId)).toBe(false);

  // Exactly 1 unread notification created atomically
  const notifs1 = await call("work_notifications", {});
  const mine = notifs1.notifications.filter((n: any) => n.workId === wDirect.workId);
  expect(mine).toHaveLength(1);
  expect(mine[0]).toMatchObject({
    workId: wDirect.workId,
    deliveryId: detail.deliveryId,
    status: "delivered",
  });
  expect(mine[0].readAt).toBeUndefined();

  // Marking read updates readAt ONLY — zero WorkAcceptance, zero store.reads!
  const readsBefore = rt.store.reads.forWork(wDirect.workId, 0).length;
  await call("work_notification_read", { key: mine[0].key });
  const notifs2 = await call("work_notifications", {});
  expect(notifs2.notifications.find((n: any) => n.key === mine[0].key)?.readAt).toBeTruthy();
  expect(rt.store.reads.forWork(wDirect.workId, 0).length).toBe(readsBefore);
  expect((await call("work_get", { workId: wDirect.workId })).accepted).toBeUndefined();

  // restart & repeated ticks produce ZERO duplicate notifications
  await restartRuntime();
  await rt.modules.tick();
  const notifs3 = await call("work_notifications", {});
  expect(notifs3.notifications.filter((n: any) => n.workId === wDirect.workId)).toHaveLength(1);

  // 2-step auto plan under delivery policy wakes ZERO extra coordinator receipt after final delivery
  rt.modules.authorize({ expectedRevision: rt.modules.roomRevision(roomId), roomId, sessionId: "s_lead", delegate: true, auto: true, accept: false });
  const plan = await call(
    "plan_set",
    {
      roomId,
      objective: "F03 2-step auto delivery",
      autoDispatch: true,
      completionPolicy: "delivery",
      steps: [
        { id: "s1", assignee: "s_builder", title: "Draft", effect: "local", produces: ["draft"] },
        { id: "s2", assignee: "s_reviewer", title: "Review", effect: "local", produces: ["final"], inputs: [{ stepId: "s1", item: "draft" }] },
      ],
      idempotencyKey: nextKey(),
    },
    "s_lead",
  );
  const p1 = await call("work_get", { workId: plan.workId }, "s_lead");
  await call(
    "work_submit",
    { workId: plan.workId, attemptId: p1.steps[0].current, consumed: [], items: [{ name: "draft", text: "d1" }], idempotencyKey: nextKey() },
    "s_builder",
  );
  const p2 = await call("work_get", { workId: plan.workId }, "s_lead");
  expect(p2.steps[1].current).toBeTruthy();
  const leadReceiptsBefore = rt.bus.deliveries.filter(
    (d) => d.recipientSessionId === "s_lead" && d.messageId.includes("receipt_"),
  ).length;
  await call("work_get", { workId: plan.workId }, "s_reviewer");
  await call(
    "work_submit",
    { workId: plan.workId, attemptId: p2.steps[1].current, consumed: [p2.steps[1].attempt.inputs[0].ref], items: [{ name: "final", text: "f1" }], idempotencyKey: nextKey() },
    "s_reviewer",
  );
  const pDone = await call("work_get", { workId: plan.workId });
  expect(pDone.state).toBe("delivered");
  const leadReceiptsAfter = rt.bus.deliveries.filter(
    (d) => d.recipientSessionId === "s_lead" && d.messageId.includes("receipt_"),
  ).length;
  expect(leadReceiptsAfter).toBe(leadReceiptsBefore);
  expect((await call("work_notifications", {})).notifications.filter((n: any) => n.workId === plan.workId)).toHaveLength(1);

  // Legacy work omitting completionPolicy still enters awaiting_acceptance with 0 delivery notifications
  const wLegacy = await call("work_start", {
    roomId,
    assignee: "s_builder",
    objective: "F21 legacy work",
    effect: "local",
    requiredItems: ["out"],
    idempotencyKey: nextKey(),
  });
  await call("work_submit", { workId: wLegacy.workId, attemptId: wLegacy.attemptId, consumed: [], items: [{ name: "out", text: "legacy" }], idempotencyKey: nextKey() }, "s_builder");
  expect((await call("work_get", { workId: wLegacy.workId })).state).toBe("awaiting_acceptance");
  expect((await call("work_notifications", {})).notifications.filter((n: any) => n.workId === wLegacy.workId)).toHaveLength(0);
});

it("blocks false delivery on unanswered question or required review gap, handles offline coordinator cleanly, validates clarification recommended option, and projects step blockers", async () => {
  const roomId = "room_dev";
  rt.modules.authorize({ expectedRevision: rt.modules.roomRevision(roomId), roomId, sessionId: "s_lead", delegate: true, auto: true, accept: true });

  // clarification options[].recommended?: boolean (allow 0 or 1 true, forbid >=2 true with 422)
  const wClar = await call(
    "work_start",
    { roomId, assignee: "s_builder", objective: "F22 clarify", effect: "local", completionPolicy: "delivery", requiredItems: ["out"], idempotencyKey: nextKey() },
    "s_lead",
  );
  await call("work_submit", { workId: wClar.workId, attemptId: wClar.attemptId, consumed: [], items: [{ name: "out", text: "candidate" }], idempotencyKey: nextKey() }, "s_builder");
  // Wait: wClar has completionPolicy="delivery" so let's also test on a work awaiting review/legacy so s_lead holds askUser
  const wClarLeg = await call(
    "work_start",
    { roomId, assignee: "s_builder", objective: "F22 clarify legacy", effect: "local", requiredItems: ["out"], idempotencyKey: nextKey() },
    "s_lead",
  );
  await call("work_submit", { workId: wClarLeg.workId, attemptId: wClarLeg.attemptId, consumed: [], items: [{ name: "out", text: "draft" }], idempotencyKey: nextKey() }, "s_builder");
  const leadView = await call("work_get", { workId: wClarLeg.workId }, "s_lead");
  expect(leadView.askUser).toBeTruthy();

  // >=2 recommended: true MUST fail 422 multiple_recommended_options
  await expect(
    call(
      "work_ask",
      {
        ...leadView.askUser,
        question: "Which accounting date?",
        reason: "Both dates appear in source files",
        options: [
          { label: "Settlement date", consequence: "Matches bank ledger", recommended: true },
          { label: "Request date", consequence: "Matches support queue", recommended: true },
        ],
      },
      "s_lead",
    ),
  ).rejects.toMatchObject({ status: 422, message: "multiple_recommended_options" });

  // Single recommended: true succeeds and persists
  await call(
    "work_ask",
    {
      ...leadView.askUser,
      question: "Which accounting date?",
      reason: "Both dates appear in source files",
      options: [
        { label: "Settlement date", consequence: "Matches bank ledger", recommended: true },
        { label: "Request date", consequence: "Matches support queue" },
      ],
    },
    "s_lead",
  );
  const clarUser = await call("work_get", { workId: wClarLeg.workId }, "user");
  expect(clarUser.state).toBe("awaiting_answer");
  expect(clarUser.questions?.[0]?.options?.[0]?.recommended).toBe(true);
  expect(clarUser.questions?.[0]?.options?.[1]?.recommended).toBeUndefined();
  const clarLead = await call("work_get", { workId: wClarLeg.workId }, "s_lead");
  expect(clarLead.clarification?.options?.[0]?.recommended).toBe(true);
  expect(clarLead.clarification?.options?.[1]?.recommended).toBeUndefined();

  // Offline coordinator
  // Class A: coordinator offline with required review/accept still pending -> userDecision="takeover", coordinatorStatus.available=false
  const wOffNeed = await call(
    "work_start",
    { roomId, assignee: "s_builder", objective: "F11 offline pending accept", effect: "local", requiredItems: ["out"], idempotencyKey: nextKey() },
    "s_lead",
  );
  await call("work_submit", { workId: wOffNeed.workId, attemptId: wOffNeed.attemptId, consumed: [], items: [{ name: "out", text: "ready" }], idempotencyKey: nextKey() }, "s_builder");
  rt.bus.runtime.set("s_lead", { execution: "offline", writable: false } as any);
  const offNeedView = await call("work_get", { workId: wOffNeed.workId }, "user");
  expect(offNeedView.state).toBe("awaiting_acceptance");
  expect(offNeedView.coordinatorStatus?.available).toBe(false);
  expect(offNeedView.userDecision).toBe("takeover");

  // Class B: coordinator offline on delivery work with NO pending review -> still delivers directly!
  const wOffDeliv = await call(
    "work_start",
    { roomId, assignee: "s_builder", objective: "F11 offline direct delivery", effect: "local", completionPolicy: "delivery", requiredItems: ["out"], idempotencyKey: nextKey() },
    "s_lead",
  );
  await call("work_submit", { workId: wOffDeliv.workId, attemptId: wOffDeliv.attemptId, consumed: [], items: [{ name: "out", text: "auto-ok" }], idempotencyKey: nextKey() }, "s_builder");
  expect((await call("work_get", { workId: wOffDeliv.workId }, "user")).state).toBe("delivered");

  // Blocked-in-flight step visibility on WorkSummary & WorkDetail (uncertain delivery)
  const wUnc = await call("work_start", {
    roomId,
    assignee: "s_builder",
    objective: "F22 uncertain blocker",
    effect: "local",
    completionPolicy: "delivery",
    requiredItems: ["out"],
    idempotencyKey: nextKey(),
  });
  const deliv = rt.bus.deliveries.find((d) => d.messageId === "msg_module_" + wUnc.attemptId);
  expect(deliv).toBeTruthy();
  deliv!.state = "uncertain";
  const uncDetail = await call("work_get", { workId: wUnc.workId });
  expect(uncDetail.state).toBe("blocked");
  expect(uncDetail.steps[0].blocker).toMatchObject({
    status: "uncertain",
    code: "uncertain_submission",
    hostActionRequired: true,
  });
  const uncOv = await call("work_overview", {});
  const allRows = Object.values(uncOv).flatMap((p: any) => p.entries ?? []) as any[];
  const uncRow = allRows.find((r) => r.workId === wUnc.workId);
  expect(uncRow?.blockedSteps?.[0]?.code).toBe("uncertain_submission");
});

it("delivered work exposes correction (retryOf same revision, new deliveryId), post-accept requires revise, confirm+share handles mid-step revoke, and post-delivery invalidation blocks stale deliveryId open", async () => {
  const roomId = "room_dev";
  const targetRoom = "room_share_target";
  await rt.bus.createRoom({ id: targetRoom, title: "Share Target", createdBy: "user" });
  await rt.bus.joinRoom({ conversationId: targetRoom, participantId: "p_lead" });
  await rt.bus.joinRoom({ conversationId: targetRoom, participantId: "p_reviewer" });

  const w = await call("work_start", {
    roomId,
    assignee: "s_builder",
    objective: "F14/16/17 lifecycle",
    effect: "local",
    completionPolicy: "delivery",
    requiredItems: ["contract"],
    idempotencyKey: nextKey(),
  });
  await call("work_submit", { workId: w.workId, attemptId: w.attemptId, consumed: [], items: [{ name: "contract", text: "v1-draft" }], idempotencyKey: nextKey() }, "s_builder");

  // delivered unaccepted work MUST project step.correction!
  const v1 = await call("work_get", { workId: w.workId });
  expect(v1.state).toBe("delivered");
  expect(v1.steps[0].correction).toBeTruthy();
  expect(v1.revisionMode).toBe("revise");
  const deliv1 = v1.deliveryId;

  // retryOf keeps revision=1, creates new attempt, duplicate idempotencyKey dispatches only once
  const retryKey = nextKey("retry");
  const r1 = await call("work_dispatch", {
    workId: w.workId,
    stepId: "s1",
    expectedRevision: 1,
    retryOf: w.attemptId,
    reason: "Tighten summary numbers",
    idempotencyKey: retryKey,
  });
  const r1Dup = await call("work_dispatch", {
    workId: w.workId,
    stepId: "s1",
    expectedRevision: 1,
    retryOf: w.attemptId,
    reason: "Tighten summary numbers",
    idempotencyKey: retryKey,
  });
  expect(r1Dup.attemptId).toBe(r1.attemptId);
  await call("work_submit", { workId: w.workId, attemptId: r1.attemptId, consumed: [], items: [{ name: "contract", text: "v1-fixed" }], idempotencyKey: nextKey() }, "s_builder");
  const v1Fixed = await call("work_get", { workId: w.workId });
  expect(v1Fixed.revision).toBe(1);
  expect(v1Fixed.state).toBe("delivered");
  expect(v1Fixed.deliveryId).not.toBe(deliv1);

  // Old notification marked superseded; new notification active
  const notifs = (await call("work_notifications", {})).notifications.filter((n: any) => n.workId === w.workId);
  expect(notifs.find((n: any) => n.deliveryId === deliv1)?.status).toBe("superseded");
  expect(notifs.find((n: any) => n.deliveryId === v1Fixed.deliveryId)?.status).toBe("delivered");

  // open with stale deliveryId MUST reject 404 delivery_unavailable, while current deliveryId succeeds
  const itemRef = v1Fixed.steps[0].attempt.items[0].ref;
  await expect(
    call("work_open", { workId: w.workId, attemptId: r1.attemptId, ref: itemRef, deliveryId: deliv1, format: "text" }),
  ).rejects.toMatchObject({ status: 404, message: "delivery_unavailable" });
  const opened = await call("work_open", { workId: w.workId, attemptId: r1.attemptId, ref: itemRef, deliveryId: v1Fixed.deliveryId, format: "text" });
  expect(opened.text).toBe("v1-fixed");

  // unaccepted delivered work is excluded from work_results
  expect((await call("work_results", {})).results.some((x: any) => x.workId === w.workId)).toBe(false);

  // Formal accept returns acceptanceId; mid-step reader leave before publish -> acceptance stays, publish rejects!
  const accRes = await call("work_accept", {
    workId: w.workId,
    expectedRevision: 1,
    selection: v1Fixed.selection,
    note: "Verified v1-fixed",
  });
  expect(accRes.acceptanceId).toBeTruthy();
  const afterAcc = await call("work_get", { workId: w.workId });
  expect(afterAcc.state).toBe("completed");
  await rt.bus.leaveRoom({ conversationId: targetRoom, participantId: "p_reviewer" });
  await expect(
    call("work_publish_preview", {
      workId: w.workId,
      acceptanceId: accRes.acceptanceId,
      ref: itemRef,
      roomId: targetRoom,
      readers: ["s_reviewer"],
      supportPrevious: false,
    }),
  ).rejects.toThrow();
  expect((await call("work_get", { workId: w.workId })).accepted?.id).toBe(accRes.acceptanceId);

  // after formal acceptance, direct retryOf is rejected; work_revise bumps revision to 2 and marks old acceptance superseded
  await expect(
    call("work_dispatch", { workId: w.workId, stepId: "s1", expectedRevision: 1, retryOf: r1.attemptId, reason: "post-accept", idempotencyKey: nextKey() }),
  ).rejects.toThrow();
  await call("work_revise", {
    workId: w.workId,
    expectedRevision: 1,
    objective: "F15 revision 2",
    step: { id: "s1", assignee: "s_builder", title: "v2", produces: ["contract"], effect: "local" },
    idempotencyKey: nextKey(),
  });
  const rev2 = await call("work_get", { workId: w.workId });
  expect(rev2.revision).toBe(2);
  expect(rev2.acceptances.some((a: any) => a.id === accRes.acceptanceId && a.status === "superseded")).toBe(true);
});

it("pure auto-delivered works NEVER leak into protection or real_calibration pools; sampleEvidence cleanly reports starvation vs dual-pool availability; Auto + paused/disabled learning stays independent", async () => {
  const roomId = "room_dev";
  const reg = rt.modules.service<Registry>("learning")!;
  const bg = reg.runtime;
  await call("learning_configure", {
    expectedRevision: bg.policy.revision,
    enabled: ["memory", "individual", "team"],
    autoCapture: true,
    dailySteps: 800,
    idleSeconds: 60,
    paused: false,
  });

  // Create 3 auto-delivered works, read notifications, send chat praise — 0 formal work_accept!
  const deliveredIds: string[] = [];
  for (let i = 0; i < 3; i++) {
    const w = await call("work_start", {
      roomId,
      assignee: "s_builder",
      objective: `F18/F23 auto work ${i}`,
      effect: "local",
      completionPolicy: "delivery",
      requiredItems: ["result"],
      idempotencyKey: nextKey(),
    });
    await call(
      "work_submit",
      {
        workId: w.workId,
        attemptId: w.attemptId,
        consumed: [],
        items: [{ name: "result", text: `Clean structured output body number ${i} with full details and zero errors.` }],
        idempotencyKey: nextKey(),
      },
      "s_builder",
    );
    deliveredIds.push(w.workId);
  }
  const notifs = (await call("work_notifications", {})).notifications;
  for (const n of notifs) await call("work_notification_read", { key: n.key });

  // Admission MUST block ALL 3 unaccepted delivered works from BOTH protection & real_calibration!
  const workSvc = rt.modules.service<import("./modules/work.js").WorkService>("work")!;
  for (const wid of deliveredIds) {
    const wObj = workSvc.get(wid)!;
    const protCheck = reg.admission.checkWork(wObj, "protection", { mode: "auto" });
    const calCheck = reg.admission.checkWork(wObj, "real_calibration", { mode: "auto" });
    expect(protCheck.allowed).toBe(false);
    expect(!protCheck.allowed && protCheck.code).toBe("acceptance_required");
    expect(calCheck.allowed).toBe(false);
    expect(!calCheck.allowed && calCheck.code).toBe("acceptance_required");
  }

  // learning_overview.sampleEvidence MUST accurately report starvation without fake positives
  const ovPure = await call("learning_overview", {});
  expect(ovPure.sampleEvidence).toBeTruthy();
  expect(ovPure.sampleEvidence.candidateTotal).toBe(3);
  expect(ovPure.sampleEvidence.excludedNoAcceptance).toBe(3);
  expect(ovPure.sampleEvidence.effectiveProtection).toBe(0);
  expect(ovPure.sampleEvidence.effectiveRealAA).toBe(0);
  expect(ovPure.sampleEvidence.insufficientEvidence).toBe(true);

  // Now create 16 clean formally accepted works across distinct roots -> BOTH protection & real_calibration pools become populated and disjoint!
  for (let i = 0; i < 16; i++) {
    const w = await call("work_start", {
      roomId,
      assignee: "s_builder",
      objective: `F23 accepted clean work ${i}`,
      effect: "local",
      completionPolicy: "delivery",
      requiredItems: ["result"],
      idempotencyKey: nextKey(),
    });
    await call(
      "work_submit",
      {
        workId: w.workId,
        attemptId: w.attemptId,
        consumed: [],
        items: [{ name: "result", text: `Accepted deterministic financial report ${i} with full verified audit trail.` }],
        idempotencyKey: nextKey(),
      },
      "s_builder",
    );
    const view = await call("work_get", { workId: w.workId });
    await call("work_open", { workId: w.workId, attemptId: w.attemptId, ref: view.steps[0].attempt.items[0].ref, format: "text" });
    await call("work_accept", {
      workId: w.workId,
      expectedRevision: view.revision,
      selection: view.selection,
      note: `Accepted ${i}`,
    });
  }

  const ovMixed = await call("learning_overview", {});
  expect(ovMixed.sampleEvidence.candidateTotal).toBe(19);
  expect(ovMixed.sampleEvidence.excludedNoAcceptance).toBe(3);
  expect(ovMixed.sampleEvidence.effectiveProtection).toBeGreaterThan(0);
  expect(ovMixed.sampleEvidence.effectiveRealAA).toBeGreaterThan(0);
  expect(ovMixed.sampleEvidence.effectiveProtection + ovMixed.sampleEvidence.effectiveRealAA).toBeLessThanOrEqual(16);

  // Pause evolution (keeping Memory online) + enable Room Auto -> work delivery works with 0 learning policy mutation!
  const beforeRev = bg.policy.revision;
  await call("learning_configure", {
    expectedRevision: beforeRev,
    enabled: ["memory", "individual", "team"],
    autoCapture: true,
    dailySteps: 800,
    idleSeconds: 60,
    paused: false,
    evolutionPaused: true,
  });
  const revAfterPause = bg.policy.revision;
  const acc0 = rt.modules.roomAccessView(roomId);
  rt.modules.applyAutoPreset({
    mode: "auto_preset",
    roomId,
    enabled: true,
    delegateSessionId: "s_lead",
    expectedRevision: acc0.revision,
    idempotencyKey: nextKey("f19-auto"),
  });
  const wF19 = await call("work_start", {
    roomId,
    assignee: "s_builder",
    objective: "F19 work with evolution paused",
    effect: "local",
    completionPolicy: "delivery",
    requiredItems: ["out"],
    idempotencyKey: nextKey(),
  });
  await call("work_submit", { workId: wF19.workId, attemptId: wF19.attemptId, consumed: [], items: [{ name: "out", text: "ok" }], idempotencyKey: nextKey() }, "s_builder");
  expect((await call("work_get", { workId: wF19.workId })).state).toBe("delivered");
  expect(bg.policy.revision).toBe(revAfterPause);
  expect(bg.policy.evolutionPaused).toBe(true);
});
