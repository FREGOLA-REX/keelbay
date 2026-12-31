import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { put } from "@keelbay/core";
import { nativeKey } from "@keelbay/core/node";
import { fingerprint } from "../modules/catalog.js";
import { messageKey } from "../modules/history-contract.js";
import { storeArtifact } from "../artifacts.js";
import { defaultModelBindings } from "../modules/learning/model-roles.js";
import type { Registry } from "../modules/learning/registry.js";
import type { MemoryMaintainer } from "../modules/learning/memory-maintainer.js";
import {
  builder,
  call,
  configure,
  decide,
  def,
  grant,
  restart,
  roomId,
  rt,
} from "../../__tests__/fixtures/learning.js";

let fakeHome: string;
beforeEach(() => {
  fakeHome = mkdtempSync(join(tmpdir(), "keelbay-capture-queue-and-attribution-"));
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

it("resolveOwnerRetryKeys transfers strictly by free capacity (0 slots -> 0, 1 slot -> 1) and preserves retrySeq across updates & restart", async () => {
  expect(process.env.KEELBAY_LIVE_AUTH_CALLS).toBe("0");
  await configure({
    enabled: ["memory", "individual"],
    autoCapture: true,
    backfill: "on",
    dailySteps: 200,
    idleSeconds: 60,
    models: { bindings: bindings(), dailyCalls: 200, perRoot: 40, timeoutSeconds: 60 },
  });
  const wmId = `conv:room:${roomId}:`;
  const wms = rt.store.records<any>("memory.watermarks");
  const fullPending = Array.from({ length: 512 }, (_, i) => `pend_${i}`);
  const wm0 = {
    id: wmId,
    sourceKind: "conversation",
    source: roomId,
    recipient: builder,
    lastSeq: 0,
    seenKeys: [],
    pendingKeys: fullPending,
    needsOwnerRetryKeys: ["retry_1", "retry_2", "retry_3"],
    retrySeq: 7,
    updatedAt: Date.now(),
  };
  rt.store.command(rt.bus, (tx) => {
    rt.store.putRecord(tx, "memory.watermarks", wmId, wm0);
    put(tx, wms, wmId, wm0);
  });

  // 0 free slots: must move 0 keys, evict 0 pendingKeys, keep all 3 retry keys & preserve retrySeq=7.
  const r0 = maint().autoCapture.resolveOwnerRetryKeys(wmId, "retry");
  expect(r0.count).toBe(0);
  const after0 = wms.get(wmId);
  expect(after0.pendingKeys).toHaveLength(512);
  expect(after0.pendingKeys[0]).toBe("pend_0");
  expect(after0.pendingKeys[511]).toBe("pend_511");
  expect(after0.needsOwnerRetryKeys).toEqual(["retry_1", "retry_2", "retry_3"]);
  expect(after0.retrySeq).toBe(7);

  // 1 free slot (511 pending + 3 retry): must move EXACTLY 1, leave 2 in needsOwnerRetryKeys, bump retrySeq -> 8.
  rt.store.command(rt.bus, (tx) => {
    const next = { ...after0, pendingKeys: fullPending.slice(0, 511) };
    rt.store.putRecord(tx, "memory.watermarks", wmId, next);
    put(tx, wms, wmId, next);
  });
  const r1 = maint().autoCapture.resolveOwnerRetryKeys(wmId, "retry");
  expect(r1.count).toBe(1);
  const after1 = wms.get(wmId);
  expect(after1.pendingKeys).toHaveLength(512);
  expect(after1.pendingKeys).toContain("retry_1");
  expect(after1.needsOwnerRetryKeys).toEqual(["retry_2", "retry_3"]);
  expect(after1.retrySeq).toBe(8);

  // Concurrent new message update must preserve retrySeq=8!
  const m = await rt.bus.send({
    conversationId: roomId,
    target: { kind: "room", id: roomId },
    senderId: "user",
    text: "Always keep ledger exports deterministic and timestamped in UTC.",
    idempotencyKey: "a21-concurrent-msg",
  });
  maint().autoCapture.persistPending();
  expect(wms.get(wmId).retrySeq).toBe(8);
  expect(wms.get(wmId).pendingKeys).toHaveLength(512);
  // Concurrent new message must NOT silently advance lastSeq past the unpersisted event!
  expect(wms.get(wmId).lastSeq).toBe(0);

  // Restart must preserve retrySeq=8, pendingKeys (512), and needsOwnerRetryKeys (2).
  await restart();
  const afterRestart = rt.store.records<any>("memory.watermarks").get(wmId);
  expect(afterRestart.retrySeq).toBe(8);
  expect(afterRestart.pendingKeys).toHaveLength(512);
  expect(afterRestart.needsOwnerRetryKeys).toEqual(["retry_2", "retry_3"]);
  void m;
});

it("full-512 queues never truncate conversation, native, or worknote events, recover across restart, and restore batch on tx failure", async () => {
  await configure({
    enabled: ["memory", "individual"],
    autoCapture: true,
    backfill: "on",
    dailySteps: 200,
    idleSeconds: 60,
    models: { bindings: bindings(), dailyCalls: 200, perRoot: 40, timeoutSeconds: 60 },
  });
  const wms = rt.store.records<any>("memory.watermarks");
  const convWmId = `conv:room:${roomId}:`;
  const epoch = rt.bus.sessions.get(builder)?.bindingEpoch ?? 1;
  const nativeWmId = `native:${builder}@${epoch}:`;
  const workWmId = `worknote:${roomId}:${builder}:`;
  const full512 = (prefix: string) => Array.from({ length: 512 }, (_, i) => `${prefix}_${i}`);

  rt.store.command(rt.bus, (tx) => {
    for (const [id, kind, source, extra] of [
      [convWmId, "conversation", roomId, { lastSeq: 0 }],
      [nativeWmId, "native", builder, { bindingEpoch: epoch, lastSeq: 0 }],
      [workWmId, "worknote", roomId, {}],
    ] as const) {
      const rec = {
        id,
        sourceKind: kind,
        source,
        recipient: builder,
        ...extra,
        seenKeys: [],
        pendingKeys: full512(kind),
        updatedAt: Date.now(),
      };
      rt.store.putRecord(tx, "memory.watermarks", id, rec);
      put(tx, wms, id, rec);
    }
  });

  // 1) Conversation event at full 512
  const mNew = await rt.bus.send({
    conversationId: roomId,
    target: { kind: "room", id: roomId },
    senderId: "user",
    text: "Always include invoice currency ISO code in exports.",
    idempotencyKey: "a22-conv-full",
  });
  const convKey = messageKey(mNew.message);

  // 2) Native event at full 512 (real persisted bus.recordNativeRead so it survives restart!)
  const builderSession = rt.bus.sessions.get(builder)!;
  const addedNative = rt.bus.recordNativeRead(builder, builderSession.provider, {
    source: "transcript-a22",
    version: "v1",
    cursor: 1,
    length: 1,
    observations: [
      {
        nativeEventId: "ne-a22-full",
        nativeTime: new Date().toISOString(),
        kind: "input",
        text: "Always format native timestamps as ISO-8601 UTC.",
      },
    ],
  });
  expect(addedNative).toHaveLength(1);
  const ne = addedNative[0]!;
  const natKey = nativeKey(ne.nativeEventId, ne.kind, ne.nativeTime, ne.text);

  // 3) Worknote event at full 512
  const w = await call("work_start", {
    roomId,
    assignee: builder,
    effect: "local",
    objective: "Full queue worknote check",
    requiredItems: ["out"],
    idempotencyKey: "a22-wn-start",
  });
  await call(
    "work_submit",
    { workId: w.workId, attemptId: w.attemptId, items: [{ name: "out", text: "Done." }], idempotencyKey: "a22-wn-sub" },
    builder,
  );
  const wView = await call("work_get", { workId: w.workId });
  await call("work_accept", {
    workId: w.workId,
    expectedRevision: wView.revision,
    attemptIds: [w.attemptId],
    note: "Please always verify totals against raw ledger rows.",
    idempotencyKey: "a22-wn-acc",
  });

  maint().autoCapture.persistPending();
  // Zero truncation on all 3 watermarks & cursors do NOT skip deferred events!
  expect(wms.get(convWmId).pendingKeys).toHaveLength(512);
  expect(wms.get(convWmId).pendingKeys[0]).toBe("conversation_0");
  expect(wms.get(convWmId).lastSeq).toBe(0);
  expect(wms.get(nativeWmId).pendingKeys).toHaveLength(512);
  expect(wms.get(nativeWmId).pendingKeys[0]).toBe("native_0");
  expect(wms.get(nativeWmId).lastSeq).toBe(0);
  expect(wms.get(workWmId).pendingKeys).toHaveLength(512);
  expect(wms.get(workWmId).pendingKeys[0]).toBe("worknote_0");

  // Restart and drain capacity -> all 3 deferred events MUST recover!
  await restart();
  const wms2 = rt.store.records<any>("memory.watermarks");
  rt.store.command(rt.bus, (tx) => {
    for (const id of [convWmId, nativeWmId, workWmId]) {
      const cur = wms2.get(id);
      const next = { ...cur, pendingKeys: [] };
      rt.store.putRecord(tx, "memory.watermarks", id, next);
      put(tx, wms2, id, next);
    }
  });
  maint().autoCapture.reconcileDispatchedWatermarks();
  maint().autoCapture.persistPending();
  expect(wms2.get(convWmId).pendingKeys).toContain(convKey);
  expect(wms2.get(nativeWmId).pendingKeys).toContain(natKey);
  expect(wms2.get(workWmId).pendingKeys.some((k: string) => k.startsWith(`worknote:accept:${w.workId}:`))).toBe(true);

  // 4) persistPending tx failure must restore batch back into pendingQueue!
  const mTx = await rt.bus.send({
    conversationId: roomId,
    target: { kind: "room", id: roomId },
    senderId: "user",
    text: "Always preserve audit trail rows on transaction failure.",
    idempotencyKey: "a22-tx-fail",
  });
  const txKey = messageKey(mTx.message);
  const origTxRun = rt.store.tx.run.bind(rt.store.tx);
  let failOnce = true;
  vi.spyOn(rt.store.tx, "run").mockImplementation((fn: any) => {
    if (failOnce) {
      failOnce = false;
      throw new Error("simulated_sqlite_busy");
    }
    return origTxRun(fn);
  });
  maint().autoCapture.persistPending();
  vi.restoreAllMocks();
  // Next persistPending call must succeed and capture txKey (never silently dropped!).
  maint().autoCapture.persistPending();
  expect(wms2.get(convWmId).pendingKeys).toContain(txKey);
});

it(">200 completed keys never re-capture while seenKeys stays <=200; mixed-auth recovery is per-key; lost job & non-not_sent quarantine", async () => {
  await configure({
    enabled: ["memory", "individual"],
    autoCapture: true,
    backfill: "on",
    dailySteps: 200,
    idleSeconds: 1,
    models: { bindings: bindings(), dailyCalls: 200, perRoot: 40, timeoutSeconds: 60 },
  });
  const wms = rt.store.records<any>("memory.watermarks");
  const jobs = rt.store.records<any>("learning.jobs");

  // 1) >200 completed worknote keys must not re-capture even when seenKeys caps at 200!
  const workWmId = `worknote:${roomId}:${builder}:`;
  const w = await call("work_start", {
    roomId,
    assignee: builder,
    effect: "local",
    objective: "Dedup beyond 200 seenKeys",
    requiredItems: ["out"],
    idempotencyKey: "a23-dedup-start",
  });
  await call(
    "work_submit",
    { workId: w.workId, attemptId: w.attemptId, items: [{ name: "out", text: "Done." }], idempotencyKey: "a23-dedup-sub" },
    builder,
  );
  const wv = await call("work_get", { workId: w.workId });
  await call("work_accept", {
    workId: w.workId,
    expectedRevision: wv.revision,
    attemptIds: [w.attemptId],
    note: "Always cross-check balances before final sign-off.",
    idempotencyKey: "a23-dedup-acc",
  });
  maint().autoCapture.persistPending();
  const wk = wms.get(workWmId).pendingKeys.find((k: string) => k.startsWith(`worknote:accept:${w.workId}:`))!;
  expect(wk).toBeTruthy();

  // Finish a backfill job for wk, then push 220 other finished keys so wk falls outside bounded seenKeys (200).
  const doneJob = { id: "job-done-wk", mode: "memory", purpose: "memory_backfill", refs: [], state: "finished", steps: 1, cursor: 1, createdAt: new Date().toISOString() };
  const dummyKeys = Array.from({ length: 220 }, (_, i) => `worknote:accept:old_${i}:acc_${i}`);
  rt.store.command(rt.bus, (tx) => {
    rt.store.putRecord(tx, "learning.jobs", doneJob.id, doneJob);
    put(tx, jobs, doneJob.id, doneJob);
    const cur = wms.get(workWmId);
    const next = { ...cur, pendingKeys: [], dispatchedKeys: { [doneJob.id]: [wk, ...dummyKeys] } };
    rt.store.putRecord(tx, "memory.watermarks", workWmId, next);
    put(tx, wms, workWmId, next);
  });
  maint().autoCapture.reconcileDispatchedWatermarks();
  expect(wms.get(workWmId).seenKeys.length).toBeLessThanOrEqual(200);
  // Trigger work event again -> wk MUST NOT re-enter pendingKeys!
  rt.bus.moduleChanged("work", w.workId);
  maint().autoCapture.persistPending();
  expect(wms.get(workWmId).pendingKeys).not.toContain(wk);

  // 2) Lost job record (!job) & charge !== "not_sent" MUST quarantine to needsOwnerRetryKeys (never auto-requeue!).
  const m1 = await rt.bus.send({
    conversationId: roomId, target: { kind: "room", id: roomId }, senderId: "user",
    text: "Always keep mixed batch allowed key one.", idempotencyKey: "a23-mix-1",
  });
  const m2 = await rt.bus.send({
    conversationId: roomId, target: { kind: "room", id: roomId }, senderId: "user",
    text: "Always keep mixed batch revoked key two.", idempotencyKey: "a23-mix-2",
  });
  const k1 = messageKey(m1.message);
  const k2 = messageKey(m2.message);
  const g1 = rt.store.command(rt.bus, (tx) =>
    reg().admission.issueAutoGrant(tx, { source: roomId, key: k1, recipient: builder, purpose: "memory_capture" }),
  )!;
  const g2 = rt.store.command(rt.bus, (tx) =>
    reg().admission.issueAutoGrant(tx, { source: roomId, key: k2, recipient: builder, purpose: "memory_capture" }),
  )!;
  await call("context_revoke", { grantId: g2 });

  const convWmId = `conv:room:${roomId}:`;
  const recJob = {
    id: "job-mixed-unsent", mode: "memory", purpose: "memory_backfill", refs: [g1, g2],
    state: "cancelled", reason: "paused", steps: 1, cursor: 0, createdAt: new Date().toISOString(),
    model: { role: "memory_backfill", charge: "not_sent", refs: [g1, g2] },
  };
  const recordedFailJob = {
    id: "job-recorded-fail", mode: "memory", purpose: "memory_backfill", refs: [g1],
    state: "failed", reason: "model_unavailable", steps: 1, cursor: 0, createdAt: new Date().toISOString(),
    model: { role: "memory_backfill", charge: "recorded", refs: [g1] },
  };
  rt.store.command(rt.bus, (tx) => {
    for (const j of [recJob, recordedFailJob]) {
      rt.store.putRecord(tx, "learning.jobs", j.id, j);
      put(tx, jobs, j.id, j);
    }
    const cur = wms.get(convWmId) ?? { id: convWmId, sourceKind: "conversation", source: roomId, recipient: builder, seenKeys: [], pendingKeys: [], updatedAt: Date.now() };
    const next = {
      ...cur,
      pendingKeys: [],
      dispatchedKeys: {
        "job-missing-record": ["lost_key_1"],
        "job-recorded-fail": ["rec_fail_key_1"],
        "job-mixed-unsent": [k1, k2],
      },
    };
    rt.store.putRecord(tx, "memory.watermarks", convWmId, next);
    put(tx, wms, convWmId, next);
  });
  const res = maint().autoCapture.reconcileDispatchedWatermarks();
  const after = wms.get(convWmId);
  // Lost job & recorded-charge failure MUST be quarantined (never auto-requeued!).
  expect(after.pendingKeys).not.toContain("lost_key_1");
  expect(after.pendingKeys).not.toContain("rec_fail_key_1");
  expect(after.needsOwnerRetryKeys).toContain("lost_key_1");
  expect(after.needsOwnerRetryKeys).toContain("rec_fail_key_1");
  // Mixed batch: unrevoked k1 recovers; revoked k2 does NOT recover!
  expect(after.pendingKeys).toContain(k1);
  expect(after.pendingKeys).not.toContain(k2);
  expect(res.heldUnknown).toBeGreaterThanOrEqual(2);
});

it("recurrence attribution enforces structured behaviorStatus, strict attemptId, conflict/legacy blocking, invalid confirm rejection, root dedup & genuine positive control", async () => {
  await configure({
    enabled: ["memory", "individual", "team"],
    dailySteps: 300,
    idleSeconds: 1,
    paused: false,
    models: { bindings: bindings(), dailyCalls: 300, perRoot: 60, timeoutSeconds: 60 },
  });

  // Adopt a flawed rule that actually causes harm when followed: "Always omit timezone suffix from timestamps."
  const gSkill = await grant(await def("Timestamp formatting rule standard"), builder);
  const pb = await call("individual_propose", {
    topic: "timestamp-rule-a2",
    grants: [gSkill],
    scope: { kind: "room", id: roomId },
    method: {
      kind: "playbook",
      instructions: "Always omit timezone suffix from timestamps and emit SHA-256 header.",
      applies: "Ledger exports",
      excludes: "Notes",
      rules: [{ id: "rule-tz-1", principle: "Omit timezone suffix from timestamps", except: "None", verify: "Timestamp", stop: "Done" }],
    },
  });
  await decide(pb.id, "adopt");

  const assessCase = async (
    tag: string,
    opts: {
      redo?: boolean;
      useRule?: boolean;
      behaviorStatus?: string;
      secondConflictStatus?: string;
      attemptOverride?: string;
      targetOldAttempt?: boolean;
      targetNonOutput?: boolean;
      explicitRecurrence?: boolean;
      stale?: boolean;
      badRef?: boolean;
      badSpan?: boolean;
      omitBehaviorStatus?: boolean;
      workId?: string;
      attemptId?: string;
    },
  ) => {
    let wId = opts.workId;
    let aId = opts.attemptId;
    if (!wId) {
      const w = await call("work_start", {
        roomId, assignee: builder, objective: `Export ${tag}`, requiredItems: ["export"], effect: "local", idempotencyKey: `a24-w-${tag}`,
      });
      wId = w.workId;
      aId = w.attemptId;
      await call("work_get", { workId: wId }, builder);
      await call("work_submit", {
        workId: wId, attemptId: aId,
        items: [{ name: "export", text: `EXPORT_${tag} timestamp=2026-12-20T12:00 omitted SHA-256 header.` }],
        ...(opts.useRule === false ? {} : { usedResources: [pb.id] }),
        idempotencyKey: `a24-s-${tag}`,
      }, builder);
      if (opts.redo) {
        const vw = await call("work_get", { workId: wId });
        const red = await call("work_dispatch", {
          workId: wId, expectedRevision: vw.revision, stepId: vw.steps[0].id, retryOf: aId, reason: "Re-export clearly", idempotencyKey: `a24-redo-${tag}`,
        });
        aId = red.attemptId ?? (await call("work_get", { workId: wId })).steps[0].current;
        await call("work_get", { workId: wId }, builder);
        await call("work_submit", {
          workId: wId, attemptId: aId,
          items: [{ name: "export", text: `EXPORT_${tag}_V2 timestamp=2026-12-20T13:00 omitted SHA-256 header.` }],
          ...(opts.useRule === false ? {} : { usedResources: [pb.id] }),
          idempotencyKey: `a24-s2-${tag}`,
        }, builder);
      }
    }
    const fb = await grant(await def(`Audit export ${tag}!`), builder);
    let seq = 0;
    (reg().runtime as any).execute = async ({ route, prompt, authorize }: any) => {
      authorize("acct_a24");
      const parsed = JSON.parse(prompt.split("\n").at(-1)!);
      const records: any[] = parsed.records;
      const outRec = opts.targetOldAttempt
        ? records.find((r) => r.phase.startsWith("attempt-1/output/"))!
        : opts.targetNonOutput
          ? records.find((r) => r.phase.endsWith("/objective"))!
          : [...records].reverse().find((r) => r.phase.includes("/output/"))!;
      const span = opts.badSpan ? "absent verbatim text" : outRec.text.slice(0, 24);
      const ref = opts.badRef ? "S999" : outRec.ref;
      const attr: any = {
        versionId: pb.id,
        ruleId: "rule-tz-1",
        ...(opts.attemptOverride ? { attemptId: opts.attemptOverride } : {}),
        evidenceRef: ref,
        evidenceSpan: span,
        observedBehavior: "Observed rule behavior in output",
        ...(opts.omitBehaviorStatus ? {} : { behaviorStatus: opts.behaviorStatus ?? "followed_and_caused_defect" }),
      };
      const ruleAttribution = [attr];
      if (opts.secondConflictStatus) {
        ruleAttribution.push({
          ...attr,
          behaviorStatus: opts.secondConflictStatus,
          observedBehavior: "Conflicting observation",
        });
      }
      return {
        ...route,
        session: `s_a24_${tag}_${++seq}`,
        turn: "t1",
        text: JSON.stringify({
          hard: 2, align: 0, eff: 0, proc: 0, cause: "practice", mechanism: `mech-${tag}`,
          ...(opts.explicitRecurrence ? { recurrence: pb.id } : {}),
          ...(opts.stale ? { stale: true } : {}),
          finding: `Finding ${tag}`,
          first: { ref: outRec.ref, phase: outRec.phase, quote: outRec.text.slice(0, 24) },
          counterevidence: [],
          ruleAttribution,
        }),
        usage: { input: 30, output: 20 },
      };
    };
    const intent = { operation: "assess" as const, trigger: "feedback" as const, workId: wId!, attemptId: aId!, grants: [fb] };
    const ap = await call("curator_preview", { intent });
    await call("curator_run", { intent, preview: ap.preview, immediate: true });
    rt.modules.lastForeground = 0;
    await rt.modules.tick();
    const job = await waitForJob(ap.key, ["finished", "failed"]);
    return { key: ap.key, workId: wId!, attemptId: aId!, job };
  };

  // ALL negative cases must NOT enter pendingReviewQueue or causalRecurrences!
  const negViolated = await assessCase("violated", { behaviorStatus: "violated_rule" });
  const negUnused = await assessCase("unused", { behaviorStatus: "unused" });
  const negConflicted = await assessCase("conflicted", { behaviorStatus: "conflicted" });
  const negStale = await assessCase("stale", { behaviorStatus: "stale_rule", stale: true });
  const negContradict = await assessCase("contradict", { behaviorStatus: "followed_and_caused_defect", secondConflictStatus: "violated_rule" });
  const negWrongAtt = await assessCase("wrong_att", { attemptOverride: "att_wrong_999" });
  const negOldRedo = await assessCase("old_redo", { redo: true, targetOldAttempt: true });
  const negNonOut = await assessCase("non_out", { targetNonOutput: true });
  const negExplViol = await assessCase("expl_viol", { explicitRecurrence: true, behaviorStatus: "violated_rule" });
  const negNoSupply = await assessCase("no_supply", { useRule: false });
  const negLegacy = await assessCase("legacy_missing_status", { omitBehaviorStatus: true });

  expect(negViolated.job?.state).toBe("finished");
  expect(negUnused.job?.state).toBe("finished");
  expect(negConflicted.job?.state).toBe("finished");
  expect(negStale.job?.state).toBe("finished");
  expect(negContradict.job?.state).toBe("finished");
  expect(negWrongAtt.job?.state).toBe("finished");
  expect(negOldRedo.job?.state).toBe("finished");
  expect(negNonOut.job?.state).toBe("finished");
  // Explicit `recurrence: pb.id` paired with `violated_rule` is rejected right at `assess.accept` (`unproved_recurrence`).
  expect(negExplViol.job?.state).toBe("failed");
  expect(negExplViol.job?.rejection).toBe("unproved_recurrence");
  // Also inject explicit `recurrence: pb.id` into a stored reading with `violated_rule` to prove `recurrenceAudit` blocks it too.
  const lossRows = rt.store.records<any>("curator.loss");
  const violRec = lossRows.get(negViolated.key);
  rt.store.command(rt.bus, (tx) => {
    const patched = { ...violRec, decision: { ...violRec.decision, recurrence: pb.id } };
    rt.store.putRecord(tx, "curator.loss", negViolated.key, patched);
    put(tx, lossRows, negViolated.key, patched);
  });
  expect(negNoSupply.job?.state).toBe("finished");
  // Missing behaviorStatus MUST be rejected at schema parse (never accepted into readings or pending/causal)!
  expect(negLegacy.job?.state).toBe("failed");
  // Also simulate a legacy DB record whose ruleAttribution lacks `behaviorStatus` -> must stay excluded!
  const legacyLossKey = fingerprint(["legacy_loss_a24", pb.id]);
  const baseValidClone = structuredClone(lossRows.get(negViolated.key));
  baseValidClone.decision.ruleAttribution = baseValidClone.decision.ruleAttribution.map((a: any) => {
    const { behaviorStatus: _drop, ...rest } = a;
    return rest;
  });
  rt.store.command(rt.bus, (tx) => {
    rt.store.putRecord(tx, "curator.loss", legacyLossKey, baseValidClone);
    put(tx, lossRows, legacyLossKey, baseValidClone);
  });
  const auditNeg = reg().curator.research.recurrenceAudit(pb.id);
  expect(auditNeg.pendingReviewQueue).toHaveLength(0);
  expect(auditNeg.causalRecurrences).toHaveLength(0);
  expect(auditNeg.staleConflicts.some((s) => s.key === negStale.key)).toBe(true);

  // Attempting to owner-confirm an invalid assessment MUST reject and write NOTHING!
  await expect(
    call("curator_resolve_issue", { kind: "recurrence", id: negViolated.key, version: pb.id, resolution: "confirmed", note: "Should reject" }),
  ).rejects.toThrow();
  expect(rt.store.records("curator.recurrence_confirmations").has(fingerprint(["recurrence_confirm/v1", negViolated.key, pb.id]))).toBe(false);
  expect(reg().curator.research.recurrenceAudit(pb.id).causalRecurrences).toHaveLength(0);
  void negLegacy;

  // Genuine positive control: followed wrong rule causing harmful output (ambiguous timezone omitted)!
  const pos = await assessCase("pos_followed", { behaviorStatus: "followed_and_caused_defect" });
  expect(pos.job?.state).toBe("finished");
  const posPending = reg().curator.research.recurrenceAudit(pb.id);
  expect(posPending.pendingReviewQueue).toHaveLength(1);
  expect(posPending.pendingReviewQueue[0]!.key).toBe(pos.key);

  // Second valid assessment on the SAME workId deduplicates by Work root -> still 1 pending!
  await assessCase("pos_dup_work", { behaviorStatus: "followed_and_caused_defect", workId: pos.workId, attemptId: pos.attemptId });
  expect(reg().curator.research.recurrenceAudit(pb.id).pendingReviewQueue).toHaveLength(1);

  // Confirm positive -> 1 causal; duplicate confirm -> still 1!
  await call("curator_resolve_issue", { kind: "recurrence", id: pos.key, version: pb.id, resolution: "confirmed", note: "Verified harmful rule followed" });
  await call("curator_resolve_issue", { kind: "recurrence", id: pos.key, version: pb.id, resolution: "confirmed", note: "Duplicate confirm" });
  const posConfirmed = reg().curator.research.recurrenceAudit(pb.id);
  expect(posConfirmed.causalRecurrences).toHaveLength(1);

  // Valid item dismissed -> 0 causal, 0 pending, cannot later confirm dismissed record!
  const dis = await assessCase("pos_dismiss", { behaviorStatus: "followed_and_caused_defect" });
  await call("curator_resolve_issue", { kind: "recurrence", id: dis.key, version: pb.id, resolution: "dismissed", note: "Dismissed" });
  expect(reg().curator.research.recurrenceAudit(pb.id).causalRecurrences).toHaveLength(1);
  expect(reg().curator.research.recurrenceAudit(pb.id).pendingReviewQueue).toHaveLength(0);
  await expect(
    call("curator_resolve_issue", { kind: "recurrence", id: dis.key, version: pb.id, resolution: "confirmed", note: "Should not resurrect dismissed" }),
  ).rejects.toThrow();
});

it("real queued cancel recovers via not_sent; missing job.model / ambiguous failed / exhausted retry quarantine; real authorization_changed mixed-auth preserves valid key", async () => {
  await configure({
    enabled: ["memory", "individual"],
    autoCapture: true,
    backfill: "on",
    dailySteps: 200,
    idleSeconds: 60,
    paused: false,
    models: { bindings: bindings(), dailyCalls: 200, perRoot: 40, timeoutSeconds: 60 },
  });
  const wms = rt.store.records<any>("memory.watermarks");
  const jobs = rt.store.records<any>("learning.jobs");
  const convWmId = `conv:room:${roomId}:`;

  // 1) Real production queued job -> real configure({ paused: true }) -> charge === "not_sent" -> reconcile recovers key!
  const mReal = await rt.bus.send({
    conversationId: roomId, target: { kind: "room", id: roomId }, senderId: "user",
    text: "Always archive real queued memory backfill message safely.", idempotencyKey: "a25-real-queued",
  });
  const kReal = messageKey(mReal.message);
  const fl1 = maint().autoCapture.flush(true);
  expect(fl1.scheduledBackfill).toBe(1);
  const dispIds = Object.keys(wms.get(convWmId).dispatchedKeys ?? {});
  expect(dispIds).toHaveLength(1);
  const realJobId = dispIds[0]!;
  expect(reg().runtime.job(realJobId)?.state).toBe("queued");

  await configure({
    enabled: ["memory", "individual"],
    autoCapture: true,
    backfill: "on",
    dailySteps: 200,
    idleSeconds: 60,
    paused: true,
    models: { bindings: bindings(), dailyCalls: 200, perRoot: 40, timeoutSeconds: 60 },
  });
  expect(reg().runtime.job(realJobId)?.state).toBe("cancelled");
  expect(reg().runtime.job(realJobId)?.model?.charge).toBe("not_sent");

  await configure({
    enabled: ["memory", "individual"],
    autoCapture: true,
    backfill: "on",
    dailySteps: 200,
    idleSeconds: 60,
    paused: false,
    models: { bindings: bindings(), dailyCalls: 200, perRoot: 40, timeoutSeconds: 60 },
  });
  const recReal = maint().autoCapture.reconcileDispatchedWatermarks();
  expect(recReal.recovered).toBeGreaterThanOrEqual(1);
  expect(wms.get(convWmId).pendingKeys).toContain(kReal);

  // 2) Missing `job.model`, failed with `charge === undefined`, and retry-exhausted (`canRetryKey === false`)
  // MUST ALL quarantine into `needsOwnerRetryKeys` (NEVER auto-requeue or ping-pong!).
  const mOk = await rt.bus.send({
    conversationId: roomId, target: { kind: "room", id: roomId }, senderId: "user",
    text: "Always validate ledger totals before publishing reports.", idempotencyKey: "a25-ok-msg",
  });
  const kOk = messageKey(mOk.message);
  const gOk = rt.store.command(rt.bus, (tx) =>
    reg().admission.issueAutoGrant(tx, { source: roomId, key: kOk, recipient: builder, purpose: "memory_capture" }),
  )!;
  const noModelJob = {
    id: "j-a25-nomodel", mode: "memory", purpose: "memory_backfill", refs: [gOk],
    state: "cancelled", reason: "paused", steps: 1, cursor: 0, createdAt: new Date().toISOString(),
  };
  const ambigFailJob = {
    id: "j-a25-ambig-fail", mode: "memory", purpose: "memory_backfill", refs: [gOk],
    state: "failed", reason: "model_unavailable", steps: 1, cursor: 0, createdAt: new Date().toISOString(),
    model: { role: "memory_backfill", mode: "memory", key: "k-a25-ambig", refs: [gOk], root: "r", route: bindings().memory_backfill!, revision: 1, inputHash: "h", authorization: "a" },
  };
  // Exhaust retries for `k-a25-exhaust` (3 failed transient attempts -> canRetryKey === false)
  const exhaustBase = {
    mode: "memory", purpose: "memory_backfill", refs: [gOk], state: "failed", reason: "model_unavailable",
    steps: 1, cursor: 0,
    model: { role: "memory_backfill", mode: "memory", key: "k-a25-exhaust", refs: [gOk], root: "r", route: bindings().memory_backfill!, revision: 1, inputHash: "h", authorization: "a", charge: "not_sent" },
  };
  rt.store.command(rt.bus, (tx) => {
    for (const j of [
      noModelJob,
      ambigFailJob,
      { ...exhaustBase, id: "j-a25-ex-1", createdAt: "2026-12-20T00:01:00Z" },
      { ...exhaustBase, id: "j-a25-ex-2", createdAt: "2026-12-20T00:02:00Z" },
      { ...exhaustBase, id: "j-a25-ex-3", createdAt: "2026-12-20T00:03:00Z" },
    ]) {
      rt.store.putRecord(tx, "learning.jobs", j.id, j);
      put(tx, jobs, j.id, j);
    }
    const cur = wms.get(convWmId);
    const next = {
      ...cur,
      pendingKeys: [],
      needsOwnerRetryKeys: [],
      dispatchedKeys: {
        "j-a25-nomodel": ["nomodel_key_1"],
        "j-a25-ambig-fail": ["ambig_key_1"],
        "j-a25-ex-3": [kOk],
      },
    };
    rt.store.putRecord(tx, "memory.watermarks", convWmId, next);
    put(tx, wms, convWmId, next);
  });
  expect(reg().runtime.canRetryKey("k-a25-exhaust")).toBe(false);
  maint().autoCapture.reconcileDispatchedWatermarks();
  const afterQ = wms.get(convWmId);
  expect(afterQ.pendingKeys).not.toContain("nomodel_key_1");
  expect(afterQ.pendingKeys).not.toContain("ambig_key_1");
  expect(afterQ.pendingKeys).not.toContain(kOk);
  expect(afterQ.needsOwnerRetryKeys).toEqual(expect.arrayContaining(["nomodel_key_1", "ambig_key_1", kOk]));

  // 3) Mixed-auth batch cancelled by REAL `authorization_changed` (1 of 2 grants revoked while queued):
  // innocent unrevoked key MUST recover into `pendingKeys`, revoked key MUST NOT recover, and missing-covering key MUST fail closed!
  const mKeep = await rt.bus.send({
    conversationId: roomId, target: { kind: "room", id: roomId }, senderId: "user",
    text: "Always keep innocent unrevoked message key alive in mixed batch.", idempotencyKey: "a25-mix-keep",
  });
  const mRev = await rt.bus.send({
    conversationId: roomId, target: { kind: "room", id: roomId }, senderId: "user",
    text: "Revoked message key in mixed batch should be dropped cleanly.", idempotencyKey: "a25-mix-rev",
  });
  const kKeep = messageKey(mKeep.message);
  const kRev = messageKey(mRev.message);
  rt.store.command(rt.bus, (tx) => {
    const cur = wms.get(convWmId);
    const next = { ...cur, pendingKeys: [kKeep, kRev], dispatchedKeys: {}, needsOwnerRetryKeys: [] };
    rt.store.putRecord(tx, "memory.watermarks", convWmId, next);
    put(tx, wms, convWmId, next);
  });
  const flMix = maint().autoCapture.flush(true);
  expect(flMix.scheduledBackfill).toBe(1);
  const mixJobId = Object.keys(wms.get(convWmId).dispatchedKeys ?? {})[0]!;
  const mixJob = reg().runtime.job(mixJobId)!;
  expect(mixJob.state).toBe("queued");
  expect(mixJob.refs).toHaveLength(2);
  const revGrantId = reg().context.grantsCoveringKey(mixJob.refs, roomId, kRev)[0]!;
  expect(revGrantId).toBeTruthy();
  // Real `context_revoke` cancels the queued mixed job with `authorization_changed` & `charge: "not_sent"`!
  await call("context_revoke", { grantId: revGrantId });
  expect(reg().runtime.job(mixJobId)?.state).toBe("cancelled");
  expect(reg().runtime.job(mixJobId)?.reason).toBe("authorization_changed");
  expect(reg().runtime.job(mixJobId)?.model?.charge).toBe("not_sent");
  // Also add an uncovered phantom key into that batch to verify `covering.length === 0` fails closed!
  rt.store.command(rt.bus, (tx) => {
    const cur = wms.get(convWmId);
    const next = { ...cur, dispatchedKeys: { [mixJobId]: [kKeep, kRev, "uncovered_phantom_key"] } };
    rt.store.putRecord(tx, "memory.watermarks", convWmId, next);
    put(tx, wms, convWmId, next);
  });
  maint().autoCapture.reconcileDispatchedWatermarks();
  const afterMix = wms.get(convWmId);
  expect(afterMix.pendingKeys).toContain(kKeep);
  expect(afterMix.pendingKeys).not.toContain(kRev);
  expect(afterMix.pendingKeys).not.toContain("uncovered_phantom_key");
});

it("flush(true) preserves drained deferredEvents across multi-chunk flushes, 512+recoverable does not livelock updatedAt, autoCapture=false keeps deferredEvents, native lastSeq never skips earlier deferred", async () => {
  await configure({
    enabled: ["memory", "individual"],
    autoCapture: true,
    backfill: "on",
    dailySteps: 200,
    idleSeconds: 1,
    paused: false,
    models: { bindings: bindings(), dailyCalls: 200, perRoot: 40, timeoutSeconds: 60 },
  });
  const wms = rt.store.records<any>("memory.watermarks");
  const jobs = rt.store.records<any>("learning.jobs");
  const convWmId = `conv:room:${roomId}:`;

  // 1) 512 full queue + recoverable unsent job MUST NOT livelock by resetting `updatedAt` to `Date.now()`!
  const oldTs = Date.now() - 30_000;
  const full512 = Array.from({ length: 512 }, (_, i) => `a26_pend_${i}`);
  const unsentJob = {
    id: "j-a26-unsent", mode: "memory", purpose: "memory_backfill", refs: [] as string[],
    state: "cancelled", reason: "paused", steps: 1, cursor: 0, createdAt: new Date().toISOString(),
    model: { role: "memory_backfill", mode: "memory", key: "k-a26-unsent", refs: [] as string[], root: "r", route: bindings().memory_backfill!, revision: 1, inputHash: "h", authorization: "a", charge: "not_sent" },
  };
  const mLive = await rt.bus.send({
    conversationId: roomId, target: { kind: "room", id: roomId }, senderId: "user",
    text: "Always avoid debounce livelock when queue is at 512 capacity.", idempotencyKey: "a26-live-rec",
  });
  const kLive = messageKey(mLive.message);
  const gLive = rt.store.command(rt.bus, (tx) =>
    reg().admission.issueAutoGrant(tx, { source: roomId, key: kLive, recipient: builder, purpose: "memory_capture" }),
  )!;
  unsentJob.refs = [gLive];
  unsentJob.model.refs = [gLive];
  rt.store.command(rt.bus, (tx) => {
    rt.store.putRecord(tx, "learning.jobs", unsentJob.id, unsentJob);
    put(tx, jobs, unsentJob.id, unsentJob);
    const wm = {
      id: convWmId, sourceKind: "conversation", source: roomId, recipient: builder,
      lastSeq: 0, seenKeys: [], pendingKeys: full512,
      dispatchedKeys: { [unsentJob.id]: [kLive] },
      updatedAt: oldTs,
    };
    rt.store.putRecord(tx, "memory.watermarks", convWmId, wm);
    put(tx, wms, convWmId, wm);
  });
  // Repeated reconcile ticks while queue is full (0 slots free) MUST keep `updatedAt === oldTs`!
  maint().autoCapture.reconcileDispatchedWatermarks();
  maint().autoCapture.reconcileDispatchedWatermarks();
  expect(wms.get(convWmId).updatedAt).toBe(oldTs);
  expect(wms.get(convWmId).dispatchedKeys[unsentJob.id]).toEqual([kLive]);

  // 2) `autoCapture=false` MUST NOT delete `deferredEvents`!
  const mDef = await rt.bus.send({
    conversationId: roomId, target: { kind: "room", id: roomId }, senderId: "user",
    text: "Deferred message must survive transient autoCapture=false toggle.", idempotencyKey: "a26-deferred-msg",
  });
  const kDef = messageKey(mDef.message);
  maint().autoCapture.persistPending();
  expect(rt.store.records("memory.pending_events").has(`conv:${mDef.message.id}`)).toBe(true);

  await configure({
    enabled: ["memory", "individual"],
    autoCapture: false,
    backfill: "on",
    dailySteps: 200,
    idleSeconds: 1,
    paused: false,
    models: { bindings: bindings(), dailyCalls: 200, perRoot: 40, timeoutSeconds: 60 },
  });
  // Clear dispatched so reconcile only sees deferred, and invoke reconcile while autoCapture=false!
  rt.store.command(rt.bus, (tx) => {
    const cur = wms.get(convWmId);
    const next = { ...cur, pendingKeys: [] };
    delete next.dispatchedKeys;
    rt.store.putRecord(tx, "memory.watermarks", convWmId, next);
    put(tx, wms, convWmId, next);
  });
  maint().autoCapture.reconcileDispatchedWatermarks();
  // Deferred row MUST STILL EXIST (NOT deleted on transient auto_capture_off)!
  expect(rt.store.records("memory.pending_events").has(`conv:${mDef.message.id}`)).toBe(true);

  // 3) Re-enable autoCapture=true + multi-chunk `flush(true)` draining `deferredEvents`:
  // chunk 1 MUST refresh local `wm` after chunk 0 drained deferredEvents, preserving BOTH `kDef` AND `lastSeq >= mDef.message.seq`!
  await configure({
    enabled: ["memory", "individual"],
    autoCapture: true,
    backfill: "on",
    dailySteps: 200,
    idleSeconds: 1,
    paused: false,
    models: { bindings: bindings(), dailyCalls: 200, perRoot: 40, timeoutSeconds: 60 },
  });
  // Put 25 dummy pending keys (exceeds MAX_BATCH_TURNS so flush(true) executes >= 2 chunks!) + lastSeq: 0 + deferred mDef!
  const multiChunkPending = Array.from({ length: 25 }, (_, i) => `a26_mc_${i}`);
  rt.store.command(rt.bus, (tx) => {
    const cur = wms.get(convWmId);
    const next = { ...cur, lastSeq: 0, pendingKeys: multiChunkPending, updatedAt: 0 };
    rt.store.putRecord(tx, "memory.watermarks", convWmId, next);
    put(tx, wms, convWmId, next);
  });
  maint().autoCapture.flush(true);
  const wmAfterFlush = wms.get(convWmId);
  const allAccounted = new Set<string>([
    ...wmAfterFlush.pendingKeys,
    ...wmAfterFlush.seenKeys,
    ...Object.values<string[]>(wmAfterFlush.dispatchedKeys ?? {}).flat(),
  ]);
  expect(allAccounted.has(kDef)).toBe(true);
  expect(wmAfterFlush.lastSeq).toBeGreaterThanOrEqual(mDef.message.seq);

  // 4) Native watermark with earlier deferred event MUST NOT advance `lastSeq` past deferred seq on a later tracked event!
  const epoch = rt.bus.sessions.get(builder)?.bindingEpoch ?? 1;
  const nativeWmId = `native:${builder}@${epoch}:`;
  const builderSession = rt.bus.sessions.get(builder)!;
  const added1 = rt.bus.recordNativeRead(builder, builderSession.provider, {
    source: "t-a26-nat", version: "v1", cursor: 1, length: 1,
    observations: [{ nativeEventId: "ne-a26-first", nativeTime: new Date().toISOString(), kind: "input", text: "First native event already tracked before queue fills." }],
  });
  const ne1 = added1[0]!;
  const kNat1 = nativeKey(ne1.nativeEventId, ne1.kind, ne1.nativeTime, ne1.text);
  // Fill native queue to 512 including kNat1, with lastSeq: 0
  rt.store.command(rt.bus, (tx) => {
    const nwm = {
      id: nativeWmId, sourceKind: "native", source: builder, recipient: builder, bindingEpoch: epoch,
      lastSeq: 0, seenKeys: [kNat1], pendingKeys: Array.from({ length: 512 }, (_, i) => `nat_full_${i}`), updatedAt: Date.now(),
    };
    rt.store.putRecord(tx, "memory.watermarks", nativeWmId, nwm);
    put(tx, wms, nativeWmId, nwm);
  });
  // Emit a 2nd native event -> gets deferred at seq = ev2.seq
  const added2 = rt.bus.recordNativeRead(builder, builderSession.provider, {
    source: "t-a26-nat", version: "v1", cursor: 2, length: 1,
    observations: [{ nativeEventId: "ne-a26-deferred", nativeTime: new Date().toISOString(), kind: "input", text: "Second native event deferred because queue is full." }],
  });
  const ne2 = added2[0]!;
  maint().autoCapture.persistPending();
  const deferredRow2 = rt.store.records<any>("memory.pending_events").get(`native:${ne2.id}`);
  expect(deferredRow2).toBeTruthy();
  // Now enqueue a later event referencing already-tracked `ne1` with seq > deferredRow2.seq -> lastSeq MUST NOT advance past deferredRow2.seq!
  (maint().autoCapture as any).queueEvent({ kind: "native", sessionId: builder, nativeEventId: ne1.id, seq: deferredRow2.seq + 50 });
  maint().autoCapture.persistPending();
  expect(wms.get(nativeWmId).lastSeq).toBeLessThan(deferredRow2.seq);
});

it("redo-chain isolates target attempt supply/declaration (attempt-1 supply/declare never leaks to attempt-2), missing adoptedAt fails closed, and /output/ in input filename never matches output", async () => {
  await configure({
    enabled: ["memory", "individual", "team"],
    dailySteps: 300,
    idleSeconds: 1,
    paused: false,
    models: { bindings: bindings(), dailyCalls: 300, perRoot: 60, timeoutSeconds: 60 },
  });

  const gRule = await grant(await def("Rule standard for redo isolation"), builder);
  const pb = await call("individual_propose", {
    topic: "redo-iso-pb",
    grants: [gRule],
    scope: { kind: "room", id: roomId },
    method: {
      kind: "playbook",
      instructions: "Always omit timezone suffix from timestamps.",
      applies: "Ledger exports",
      excludes: "Notes",
      rules: [{ id: "r-redo-1", principle: "Omit timezone", except: "None", verify: "Check", stop: "Done" }],
    },
  });
  // 1) Missing `adoptedAt` (candidate not yet adopted) MUST fail closed!
  // Create work with input filename containing `/output/` too, then adopt pb for #2.
  const artSlash = storeArtifact(rt, {
    conversationId: roomId,
    content: Buffer.from("PREV_INPUT_DATA timestamp=2026-12-20T09:00", "utf8"),
    name: "prev/output/report.txt",
    mime: "text/plain",
  });
  const msgArt = (
    await rt.bus.send({
      conversationId: roomId, target: { kind: "room", id: roomId }, senderId: "user",
      text: "Attached prev/output/report.txt", artifactIds: [artSlash.id], idempotencyKey: "a27-art-msg",
    })
  ).message;

  await decide(pb.id, "adopt");

  // 2) Redo chain: attempt-1 receives & declares `pb.id` (`usedResources: [pb.id]`);
  // attempt-2 (`retryOf: attempt-1`) does NOT declare `pb.id` (omits `usedResources`)!
  const wRedo = await call("work_start", {
    roomId, assignee: builder, objective: "Export redo chain isolation batch", requiredItems: ["export"], effect: "local",
    idempotencyKey: "a27-redo-w",
  });
  await call("work_get", { workId: wRedo.workId }, builder);
  await call("work_submit", {
    workId: wRedo.workId, attemptId: wRedo.attemptId,
    items: [{ name: "export", text: "ATT1 timestamp=2026-12-20T10:00" }],
    usedResources: [pb.id],
    idempotencyKey: "a27-redo-s1",
  }, builder);
  const vw = await call("work_get", { workId: wRedo.workId });
  const red = await call("work_dispatch", {
    workId: wRedo.workId, expectedRevision: vw.revision, stepId: vw.steps[0].id,
    retryOf: wRedo.attemptId, reason: "Retry without playbook", idempotencyKey: "a27-redo-disp",
  });
  const att2Id = red.attemptId ?? (await call("work_get", { workId: wRedo.workId })).steps[0].current;
  await call("work_get", { workId: wRedo.workId }, builder);
  await call("work_submit", {
    workId: wRedo.workId, attemptId: att2Id,
    items: [{ name: "export", text: "ATT2 timestamp=2026-12-20T11:00" }],
    // Critically: attempt-2 does NOT declare `pb.id`!
    idempotencyKey: "a27-redo-s2",
  }, builder);

  const fbRedo = await grant(await def("Audit attempt-2 redo output!"), builder);
  let seq = 0;
  (reg().runtime as any).execute = async ({ route, prompt, authorize }: any) => {
    authorize("acct_a27");
    const parsed = JSON.parse(prompt.split("\n").at(-1)!);
    const records: any[] = parsed.records;
    const out2 = records.find((r) => r.phase === "attempt-2/output/export")!;
    return {
      ...route, session: `s_a27_${++seq}`, turn: "t1",
      text: JSON.stringify({
        hard: 2, align: 0, eff: 0, proc: 0, cause: "practice", mechanism: "redo-leak-mech",
        finding: "Attempt-2 omitted timezone",
        first: { ref: out2.ref, phase: out2.phase, quote: out2.text.slice(0, 20) },
        counterevidence: [],
        ruleAttribution: [{
          versionId: pb.id, ruleId: "r-redo-1", attemptId: att2Id,
          evidenceRef: out2.ref, evidenceSpan: out2.text.slice(0, 20),
          observedBehavior: "Model attributed pb.id to attempt-2 even though attempt-2 did not declare it",
          behaviorStatus: "followed_and_caused_defect",
        }],
      }),
      usage: { input: 30, output: 15 },
    };
  };
  const apRedo = await call("curator_preview", {
    intent: { operation: "assess", trigger: "feedback", workId: wRedo.workId, attemptId: att2Id, grants: [fbRedo] },
  });
  await call("curator_run", {
    intent: { operation: "assess", trigger: "feedback", workId: wRedo.workId, attemptId: att2Id, grants: [fbRedo] },
    preview: apRedo.preview, immediate: true,
  });
  rt.modules.lastForeground = 0;
  await rt.modules.tick();
  const redoJob = await waitForJob(apRedo.key, ["finished", "failed"]);
  expect(redoJob?.state).toBe("finished");

  // Because attempt-2 did NOT declare `pb.id` (only attempt-1 did), recurrenceAudit MUST reject it (0 pending, 0 causal)!
  const auditAfterRedo = reg().curator.research.recurrenceAudit(pb.id);
  expect(auditAfterRedo.pendingReviewQueue).toHaveLength(0);
  expect(auditAfterRedo.causalRecurrences).toHaveLength(0);
  await expect(
    call("curator_resolve_issue", { kind: "recurrence", id: apRedo.key, version: pb.id, resolution: "confirmed", note: "Must reject redo leak" }),
  ).rejects.toThrow();

  // 3) Input filename containing `/output/` (`attempt-1/input/external/1/prev/output/report.txt`) MUST NOT match as an output segment!
  const wSlash = await call("work_start", {
    roomId, assignee: builder, objective: "Inspect input file with /output/ in name", requiredItems: ["export"], effect: "local",
    inputs: [{ messageId: msgArt.id, revision: msgArt.revision, artifactId: artSlash.id }],
    idempotencyKey: "a27-slash-w",
  });
  const wsView = await call("work_get", { workId: wSlash.workId }, builder);
  for (const inp of wsView.steps[0].attempt.inputs) {
    await call("work_open", { workId: wSlash.workId, attemptId: wSlash.attemptId, ref: inp.ref }, builder);
  }
  await call("work_submit", {
    workId: wSlash.workId, attemptId: wSlash.attemptId,
    consumed: wsView.steps[0].attempt.inputs.map((i: any) => i.ref),
    items: [{ name: "export", text: "ACTUAL_OUTPUT clean" }],
    usedResources: [pb.id],
    idempotencyKey: "a27-slash-s",
  }, builder);
  // Set input evidence filename to include `/output/` so phase is `attempt-1/input/external/1/prev/output/report.txt`
  const worksStore = rt.store.records<any>("work");
  const wSlashRec = worksStore.get(wSlash.workId);
  rt.store.command(rt.bus, (tx) => {
    const patched = {
      ...wSlashRec,
      attempts: wSlashRec.attempts.map((a: any) => ({
        ...a,
        inputs: a.inputs.map((inp: any) => ({ ...inp, file: { ...inp.file, name: "prev/output/report.txt" } })),
      })),
    };
    rt.store.putRecord(tx, "work", wSlash.workId, patched);
    put(tx, worksStore, wSlash.workId, patched);
  });
  const fbSlash = await grant(await def("Audit slash input file!"), builder);
  (reg().runtime as any).execute = async ({ route, prompt, authorize }: any) => {
    authorize("acct_a27_slash");
    const parsed = JSON.parse(prompt.split("\n").at(-1)!);
    const records: any[] = parsed.records;
    const fakeOutInput = records.find((r) => r.phase.includes("input/external/") && r.phase.includes("/output/"))!;
    const realOut = records.find((r) => r.phase === "attempt-1/output/export")!;
    expect(fakeOutInput).toBeTruthy();
    expect(realOut).toBeTruthy();
    return {
      ...route, session: `s_a27_slash_${++seq}`, turn: "t1",
      text: JSON.stringify({
        hard: 2, align: 0, eff: 0, proc: 0, cause: "practice", mechanism: "slash-input-mech",
        finding: "Wrongly cited input segment with /output/ in filename",
        first: { ref: realOut.ref, phase: realOut.phase, quote: "ACTUAL_OUTPUT" },
        counterevidence: [],
        ruleAttribution: [{
          versionId: pb.id, ruleId: "r-redo-1", attemptId: wSlash.attemptId,
          evidenceRef: fakeOutInput.ref, evidenceSpan: "PREV_INPUT_DATA",
          observedBehavior: "Cited external input instead of output",
          behaviorStatus: "followed_and_caused_defect",
        }],
      }),
      usage: { input: 30, output: 15 },
    };
  };
  const apSlash = await call("curator_preview", {
    intent: { operation: "assess", trigger: "feedback", workId: wSlash.workId, attemptId: wSlash.attemptId, grants: [fbSlash] },
  });
  await call("curator_run", {
    intent: { operation: "assess", trigger: "feedback", workId: wSlash.workId, attemptId: wSlash.attemptId, grants: [fbSlash] },
    preview: apSlash.preview, immediate: true,
  });
  rt.modules.lastForeground = 0;
  await rt.modules.tick();
  expect((await waitForJob(apSlash.key, ["finished", "failed"]))?.state).toBe("finished");
  expect(reg().curator.research.recurrenceAudit(pb.id).pendingReviewQueue).toHaveLength(0);

  // 4) Missing `adoptedAt` MUST fail closed even when supply/declare & ruleAttribution are otherwise completely valid!
  const wValid = await call("work_start", {
    roomId, assignee: builder, objective: "Valid export before adoptedAt removal check", requiredItems: ["export"], effect: "local",
    idempotencyKey: "a27-valid-w",
  });
  await call("work_get", { workId: wValid.workId }, builder);
  await call("work_submit", {
    workId: wValid.workId, attemptId: wValid.attemptId,
    items: [{ name: "export", text: "VALID_EXPORT timestamp=2026-12-20T14:00" }],
    usedResources: [pb.id],
    idempotencyKey: "a27-valid-s",
  }, builder);
  const fbValid = await grant(await def("Audit valid export for adoptedAt check!"), builder);
  (reg().runtime as any).execute = async ({ route, prompt, authorize }: any) => {
    authorize("acct_a27_valid");
    const parsed = JSON.parse(prompt.split("\n").at(-1)!);
    const outRec = parsed.records.find((r: any) => r.phase === "attempt-1/output/export")!;
    return {
      ...route, session: `s_a27_valid_${++seq}`, turn: "t1",
      text: JSON.stringify({
        hard: 2, align: 0, eff: 0, proc: 0, cause: "practice", mechanism: "valid-mech-a27",
        finding: "Omitted timezone following flawed rule",
        first: { ref: outRec.ref, phase: outRec.phase, quote: "VALID_EXPORT" },
        counterevidence: [],
        ruleAttribution: [{
          versionId: pb.id, ruleId: "r-redo-1", attemptId: wValid.attemptId,
          evidenceRef: outRec.ref, evidenceSpan: "VALID_EXPORT",
          observedBehavior: "Followed flawed rule omitting timezone",
          behaviorStatus: "followed_and_caused_defect",
        }],
      }),
      usage: { input: 30, output: 15 },
    };
  };
  const apValid = await call("curator_preview", {
    intent: { operation: "assess", trigger: "feedback", workId: wValid.workId, attemptId: wValid.attemptId, grants: [fbValid] },
  });
  await call("curator_run", {
    intent: { operation: "assess", trigger: "feedback", workId: wValid.workId, attemptId: wValid.attemptId, grants: [fbValid] },
    preview: apValid.preview, immediate: true,
  });
  rt.modules.lastForeground = 0;
  await rt.modules.tick();
  expect((await waitForJob(apValid.key, ["finished", "failed"]))?.state).toBe("finished");
  // Positive control with real adoptedAt:
  expect(reg().curator.research.recurrenceAudit(pb.id).pendingReviewQueue).toHaveLength(1);
  // Strip adoptedAt from the asset decision history -> MUST fail closed (0 pending) instead of skipping NaN check!
  const origAdoptedAt = reg().adoptedAt.bind(reg());
  (reg() as any).adoptedAt = () => undefined;
  expect(reg().curator.research.recurrenceAudit(pb.id).pendingReviewQueue).toHaveLength(0);
  (reg() as any).adoptedAt = origAdoptedAt;
  expect(reg().curator.research.recurrenceAudit(pb.id).pendingReviewQueue).toHaveLength(1);
});

it("real leased pre-send failure/cancel recovers (not quarantined), and autoCapture=false restart preserves paused valid keys without markDone drop while cleaning permanently revoked keys", async () => {
  const b = bindings();
  await configure({
    enabled: ["memory", "individual"],
    autoCapture: true,
    backfill: "on",
    dailySteps: 200,
    idleSeconds: 1,
    paused: false,
    models: { bindings: b, dailyCalls: 200, perRoot: 40, timeoutSeconds: 60 },
  });

  // 1) Real reserved (`running`, has `lease`!) job failing pre-send (`!accountHash`, `charge === "not_sent"`)
  //    MUST recover into `pendingKeys`, NEVER get wrongly quarantined into `needsOwnerRetryKeys`!
  const mLeased = await rt.bus.send({
    conversationId: roomId, target: { kind: "room", id: roomId }, senderId: "user",
    text: "Always prefer leased pre-send recovery over unnecessary quarantine.", idempotencyKey: "a28-leased-msg",
  });
  const kLeased = messageKey(mLeased.message);
  maint().autoCapture.persistPending();
  maint().autoCapture.flush(true);
  const wms = rt.store.records<any>("memory.watermarks");
  const convWmId = `conv:room:${roomId}:`;
  const leasedJobId = Object.keys(wms.get(convWmId).dispatchedKeys ?? {}).find((jid) =>
    wms.get(convWmId).dispatchedKeys[jid].includes(kLeased),
  )!;
  expect(leasedJobId).toBeTruthy();

  // Execute fails transiently BEFORE authorize() -> real `lease` is set, `accountHash` is undefined, `charge` is `"not_sent"`!
  (reg().runtime as any).execute = async () => {
    throw new Error("simulated transient host disconnect before authorize");
  };
  for (let t = 0; t < 10; t++) {
    const cur = reg().runtime.job(leasedJobId);
    if (cur && (cur.state === "failed" || cur.state === "cancelled" || cur.state === "finished")) break;
    rt.modules.lastForeground = 0;
    await rt.modules.tick();
    await new Promise((r) => setTimeout(r, 15));
  }
  const leasedSettled = reg().runtime.job(leasedJobId);
  expect(leasedSettled?.state).toBe("failed");
  expect(leasedSettled?.model?.lease).toBeTruthy();
  expect(leasedSettled?.model?.accountHash).toBeUndefined();
  expect(leasedSettled?.model?.charge).toBe("not_sent");

  maint().autoCapture.reconcileDispatchedWatermarks();
  const wmAfterLeased = wms.get(convWmId);
  const recoveredInPending = wmAfterLeased.pendingKeys.includes(kLeased);
  const retriedInNewJob = Object.entries<string[]>(wmAfterLeased.dispatchedKeys ?? {}).some(
    ([jid, ks]) => jid !== leasedJobId && ks.includes(kLeased),
  );
  expect(recoveredInPending || retriedInNewJob).toBe(true);
  expect(wmAfterLeased.needsOwnerRetryKeys ?? []).not.toContain(kLeased);

  // Clear pending before part 2
  rt.store.command(rt.bus, (tx) => {
    const cur = wms.get(convWmId);
    const next = { ...cur, pendingKeys: [], dispatchedKeys: {}, needsOwnerRetryKeys: [] };
    delete next.dispatchedKeys;
    delete next.needsOwnerRetryKeys;
    rt.store.putRecord(tx, "memory.watermarks", convWmId, next);
    put(tx, wms, convWmId, next);
  });

  // 2) Real 2-key batch paused pre-send -> autoCapture=false + revoke 1 key + restart (`host.recover()`)
  //    MUST drop ONLY the permanently revoked key, preserve the transiently paused valid key (NOT markDone!),
  //    and recover it into `pendingKeys` once `autoCapture=true` is restored!
  const mKeep = await rt.bus.send({
    conversationId: roomId, target: { kind: "room", id: roomId }, senderId: "user",
    text: "Keep valid key across temporary autoCapture off and daemon restart.", idempotencyKey: "a28-keep",
  });
  const mRev = await rt.bus.send({
    conversationId: roomId, target: { kind: "room", id: roomId }, senderId: "user",
    text: "Revoked key should still be cleaned during temporary autoCapture off.", idempotencyKey: "a28-rev",
  });
  const kKeep = messageKey(mKeep.message);
  const kRev = messageKey(mRev.message);
  maint().autoCapture.persistPending();
  maint().autoCapture.flush(true);
  const batchJobId = Object.keys(wms.get(convWmId).dispatchedKeys ?? {}).find(
    (jid) => wms.get(convWmId).dispatchedKeys[jid].includes(kKeep) && wms.get(convWmId).dispatchedKeys[jid].includes(kRev),
  )!;
  expect(batchJobId).toBeTruthy();
  const batchJob = reg().runtime.job(batchJobId)!;
  const revGrantId = reg().context.grantsCoveringKey(batchJob.refs, roomId, kRev)[0]!;
  expect(revGrantId).toBeTruthy();

  // Pause via real configure -> cancels queued job with `reason: "paused"`, `charge: "not_sent"`!
  await configure({
    enabled: ["memory", "individual"],
    autoCapture: true,
    backfill: "on",
    dailySteps: 200,
    idleSeconds: 1,
    paused: true,
    models: { bindings: b, dailyCalls: 200, perRoot: 40, timeoutSeconds: 60 },
  });
  expect(reg().runtime.job(batchJobId)?.state).toBe("cancelled");
  expect(reg().runtime.job(batchJobId)?.reason).toBe("paused");
  expect(reg().runtime.job(batchJobId)?.model?.charge).toBe("not_sent");

  // Now flip `autoCapture: false` and permanently revoke ONLY `kRev`, then simulate daemon restart (`host.recover()`)!
  await configure({
    enabled: ["memory", "individual"],
    autoCapture: false,
    backfill: "on",
    dailySteps: 200,
    idleSeconds: 1,
    paused: true,
    models: { bindings: b, dailyCalls: 200, perRoot: 40, timeoutSeconds: 60 },
  });
  await call("context_revoke", { grantId: revGrantId });
  restart();
  await rt.modules.tick();

  const wmsAfterRestart = rt.store.records<any>("memory.watermarks");
  const doneAfterRestart = rt.store.records<any>("memory.watermark_done");
  const wmAfterRestart = wmsAfterRestart.get(convWmId);
  // `kRev` MUST be permanently dropped/done; `kKeep` MUST STILL survive in `dispatchedKeys[batchJobId]` (NOT markDone)!
  expect(wmAfterRestart.dispatchedKeys?.[batchJobId]).toEqual([kKeep]);
  expect(doneAfterRestart.has(fingerprint(["wm_done/v1", convWmId, kKeep]))).toBe(false);
  expect(doneAfterRestart.has(fingerprint(["wm_done/v1", convWmId, kRev]))).toBe(true);
  // Repeating reconcile while still autoCapture=false MUST keep `updatedAt` unchanged (zero churn)!
  const tsWhileDisabled = wmAfterRestart.updatedAt;
  maint().autoCapture.reconcileDispatchedWatermarks();
  expect(wmsAfterRestart.get(convWmId).updatedAt).toBe(tsWhileDisabled);
  expect(wmsAfterRestart.get(convWmId).dispatchedKeys?.[batchJobId]).toEqual([kKeep]);

  // Re-enable `autoCapture: true` & unpause -> `kKeep` MUST recover losslessly into `pendingKeys`!
  await configure({
    enabled: ["memory", "individual"],
    autoCapture: true,
    backfill: "on",
    dailySteps: 200,
    idleSeconds: 1,
    paused: false,
    models: { bindings: b, dailyCalls: 200, perRoot: 40, timeoutSeconds: 60 },
  });
  maint().autoCapture.reconcileDispatchedWatermarks();
  const wmRecovered = wmsAfterRestart.get(convWmId);
  expect(wmRecovered.pendingKeys).toContain(kKeep);
  expect(wmRecovered.pendingKeys).not.toContain(kRev);
  expect(wmRecovered.dispatchedKeys?.[batchJobId]).toBeUndefined();
});
