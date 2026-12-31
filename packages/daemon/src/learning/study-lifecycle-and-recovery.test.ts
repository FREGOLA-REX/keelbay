import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { put } from "@keelbay/core";
import { storeArtifact } from "../artifacts.js";
import { fingerprint } from "../modules/catalog.js";
import { canonicalWorkRoot } from "../modules/learning/gain-gate.js";
import { defaultModelBindings } from "../modules/learning/model-roles.js";
import type { Registry } from "../modules/learning/registry.js";
import { parseRankedWindowCursor } from "../modules/search-progress.js";
import {
  builder,
  call,
  configure,
  decide,
  def,
  grant,
  lead,
  overview,
  restart,
  roomId,
  rt,
} from "../../__tests__/fixtures/learning.js";

let fakeHome: string;
beforeEach(() => {
  fakeHome = mkdtempSync(join(tmpdir(), "keelbay-study-lifecycle-and-recovery-"));
  vi.stubEnv("HOME", fakeHome);
  vi.stubEnv("KEELBAY_LIVE_AUTH_CALLS", "0");
});
afterEach(() => {
  rmSync(fakeHome, { recursive: true, force: true });
});

const reg = () => rt.modules.service<Registry>("learning")!;
const bindings = () => defaultModelBindings({ codex: false, antigravity: true })!;

async function waitForJob(key: string, target: string[] = ["finished", "failed", "cancelled"], maxTries = 120) {
  for (let i = 0; i < maxTries; i++) {
    const j = reg().runtime.byKey(key);
    if (j && target.includes(j.state)) return j;
    await new Promise((r) => setTimeout(r, 5));
  }
  return reg().runtime.byKey(key);
}

async function acceptWork(workId: string, note = "Accepted clean work") {
  const view = await call("work_get", { workId });
  await call("work_accept", {
    workId,
    expectedRevision: view.revision,
    selection: view.selection,
    note,
  });
}

async function pickProtectionWork(prefix: string, objective: string, accept = true) {
  for (let i = 0; i < 30; i++) {
    const w = await call("work_start", {
      roomId,
      assignee: builder,
      effect: "local",
      objective: `${objective} ${i}`,
      requiredItems: ["out"],
      idempotencyKey: `${prefix}-w-${i}`,
    });
    await call(
      "work_submit",
      { workId: w.workId, attemptId: w.attemptId, items: [{ name: "out", text: `Clean ${objective} ${i}.` }], idempotencyKey: `${prefix}-s-${i}` },
      builder,
    );
    if (reg().admission.effectivePool(canonicalWorkRoot(w.workId)) === "protection") {
      if (accept) await acceptWork(w.workId, `Accepted ${objective} ${i}`);
      return w;
    }
  }
  throw new Error("no_protection_pool_work");
}

it("retryStatus, canRetryKey, stepStatus, byKey & schedule share single history check; terminal+pause never resurrects; post-send pause non-retryable; legacy no-seq sorts before seq; repeated tick zero spin", async () => {
  expect(process.env.KEELBAY_LIVE_AUTH_CALLS).toBe("0");
  await configure({
    enabled: ["memory", "individual"],
    dailySteps: 200,
    idleSeconds: 1,
    paused: false,
    models: { bindings: bindings(), dailyCalls: 200, perRoot: 40, timeoutSeconds: 60 },
  });
  const jobs = rt.store.records<any>("learning.jobs");
  const bg = reg().runtime;
  const sameTs = "2026-12-20T12:00:00.000Z";

  // Build a real request so we can actually call `bg.schedule()` + `rt.modules.tick()`!
  const wReal = await call("work_start", {
    roomId, assignee: builder, effect: "local", objective: "A31 real retry target", requiredItems: ["out"], idempotencyKey: "a31-w",
  });
  await call("work_submit", { workId: wReal.workId, attemptId: wReal.attemptId, items: [{ name: "out", text: "Output A31" }], idempotencyKey: "a31-s" }, builder);
  const gReal = await grant(await def("Audit A31 real target!"), builder);
  const realReq = reg().curator.research.request({
    operation: "assess", trigger: "feedback", workId: wReal.workId, attemptId: wReal.attemptId, grants: [gReal],
  });
  const pvReal = bg.preview(realReq);
  const realModel = {
    mode: realReq.mode, role: realReq.role, refs: realReq.refs, key: realReq.key, root: realReq.root,
    route: pvReal.route, revision: bg.policy.revision, inputHash: pvReal.inputHash, authorization: pvReal.authorization,
  };

  // 1) Terminal non-retryable failure followed by a pre-send pause MUST NOT resurrect in retryStatus, canRetryKey, stepStatus, byKey, OR schedule()+tick()!
  const termJob = {
    id: "zzzz-term-first",
    mode: "individual", purpose: "learning_evaluator", refs: realReq.refs,
    cursor: 0, steps: 1, startEpoch: 1, provider: "isolated-model", account: "native",
    createdAt: sameTs, seq: 1, state: "failed", reason: "model_result_rejected", rejection: "schema_invalid_type",
    model: { ...realModel, charge: "recorded", accountHash: "acct1" },
  };
  const pauseJob = {
    id: "aaaa-pause-second",
    mode: "individual", purpose: "learning_evaluator", refs: realReq.refs,
    cursor: 0, steps: 1, startEpoch: 1, provider: "isolated-model", account: "native",
    createdAt: "2026-12-20T12:00:01.000Z", seq: 2, state: "cancelled", reason: "paused",
    model: { ...realModel, charge: "not_sent" },
  };
  rt.store.command(rt.bus, (tx) => {
    put(tx, jobs, termJob.id, termJob);
    put(tx, jobs, pauseJob.id, pauseJob);
  });

  expect(bg.retryStatus(realReq.key).retryable).toBe(false);
  expect(bg.canRetryKey(realReq.key)).toBe(false);
  expect(bg.stepStatus(realReq.key, true).stepStatus).toBe("terminal_non_retryable");
  expect(bg.byKey(realReq.key)?.id).toBe(termJob.id);

  // Calling `bg.schedule()` + repeated `rt.modules.tick()` MUST create 0 new jobs and invoke executor 0 times!
  const countBefore = jobs.size;
  let execCalls = 0;
  (bg as any).execute = async () => { execCalls++; throw new Error("must not execute"); };
  const schedRes = rt.store.command(rt.bus, (tx) => bg.schedule(tx, realReq, pvReal.preview, true));
  expect(schedRes.id).toBe(termJob.id);
  expect(jobs.size).toBe(countBefore);
  rt.modules.lastForeground = 0;
  await rt.modules.tick();
  await rt.modules.tick();
  expect(execCalls).toBe(0);
  expect(jobs.size).toBe(countBefore);

  // 1b) Bounded format retry (`wrong_evidence_phase`): allows EXACTLY 1 format retry (2 total attempts);
  // once attempt 2 also fails with `wrong_evidence_phase`, a later pre-send `paused` job MUST NEVER resurrect it!
  const wPhase = await call("work_start", {
    roomId, assignee: builder, effect: "local", objective: "A31 wrong_evidence_phase cap", requiredItems: ["out"], idempotencyKey: "a31-wp-w",
  });
  await call("work_submit", { workId: wPhase.workId, attemptId: wPhase.attemptId, items: [{ name: "out", text: "Output A31 phase" }], idempotencyKey: "a31-wp-s" }, builder);
  const gPhase = await grant(await def("Audit A31 phase retry cap!"), builder);
  const wpReq = reg().curator.research.request({
    operation: "assess", trigger: "feedback", workId: wPhase.workId, attemptId: wPhase.attemptId, grants: [gPhase],
  });
  const pvWp = bg.preview(wpReq);
  const wpModel = {
    mode: wpReq.mode, role: wpReq.role, refs: wpReq.refs, key: wpReq.key, root: wpReq.root,
    route: pvWp.route, revision: bg.policy.revision, inputHash: pvWp.inputHash, authorization: pvWp.authorization,
  };
  rt.store.command(rt.bus, (tx) => {
    put(tx, jobs, "wp-fail-1", {
      ...termJob, id: "wp-fail-1", seq: 201, createdAt: "2026-12-20T12:10:00.000Z",
      refs: wpReq.refs, state: "failed", reason: "model_result_rejected", rejection: "wrong_evidence_phase",
      model: { ...wpModel, charge: "recorded", accountHash: "acct1" },
    });
  });
  // After 1st `wrong_evidence_phase` failure: retryable (exactly 1 format retry allowed)!
  expect(bg.retryStatus(wpReq.key)).toMatchObject({ retryable: true, attempts: 1, maxAttempts: 2 });
  expect(bg.canRetryKey(wpReq.key)).toBe(true);
  expect(bg.stepStatus(wpReq.key, true).stepStatus).toBe("runnable");

  // Once the 1 allowed retry also fails + a later pre-send `paused` job lands -> permanently terminal_non_retryable!
  rt.store.command(rt.bus, (tx) => {
    put(tx, jobs, "wp-fail-2", {
      ...termJob, id: "wp-fail-2", seq: 202, createdAt: "2026-12-20T12:10:01.000Z",
      refs: wpReq.refs, state: "failed", reason: "model_result_rejected", rejection: "wrong_evidence_phase",
      model: { ...wpModel, charge: "recorded", accountHash: "acct1" },
    });
    put(tx, jobs, "wp-pause-after-exhaust", {
      ...pauseJob, id: "wp-pause-after-exhaust", seq: 203, createdAt: "2026-12-20T12:10:02.000Z",
      refs: wpReq.refs, state: "cancelled", reason: "paused",
      model: { ...wpModel, charge: "not_sent" },
    });
  });
  expect(bg.retryStatus(wpReq.key)).toMatchObject({
    retryable: false, retryBlockedReason: "retry_limit_exhausted", attempts: 2, maxAttempts: 2,
  });
  expect(bg.canRetryKey(wpReq.key)).toBe(false);
  expect(bg.stepStatus(wpReq.key, true).stepStatus).toBe("terminal_non_retryable");
  expect(bg.byKey(wpReq.key)?.id).toBe("wp-fail-2");
  const wpCountBefore = jobs.size;
  const wpSched = rt.store.command(rt.bus, (tx) => bg.schedule(tx, wpReq, pvWp.preview, true));
  expect(wpSched.id).toBe("wp-fail-2");
  expect(jobs.size).toBe(wpCountBefore);
  rt.modules.lastForeground = 0;
  await rt.modules.tick();
  expect(execCalls).toBe(0);
  expect(jobs.size).toBe(wpCountBefore);

  // 2) Terminal non-retryable `cancelled` (`authorization_changed`) followed by a later pre-send `paused`:
  // `byKey()` MUST return the blocking terminal `cancelled` job (NOT the later `paused` job)!
  const cancelTermKey = "a31-cancel-term-then-pause";
  rt.store.command(rt.bus, (tx) => {
    put(tx, jobs, "ct-1", {
      ...termJob, id: "ct-1", seq: 10, state: "cancelled", reason: "authorization_changed",
      model: { ...realModel, key: cancelTermKey, charge: "not_sent" },
    });
    put(tx, jobs, "ct-2", {
      ...pauseJob, id: "ct-2", seq: 11, createdAt: "2026-12-20T12:00:02.000Z", state: "cancelled", reason: "paused",
      model: { ...realModel, key: cancelTermKey, charge: "not_sent" },
    });
  });
  expect(bg.canRetryKey(cancelTermKey)).toBe(false);
  expect(bg.byKey(cancelTermKey)?.id).toBe("ct-1");

  // 3) Post-send `paused` (with `charge: "unknown"` OR `charge: "recorded"` OR `accountHash`) MUST be non-retryable!
  for (const [tag, extra] of [
    ["unknown", { charge: "unknown" }],
    ["recorded", { charge: "recorded" }],
    ["acct", { accountHash: "acct_sent", charge: "not_sent" }],
  ] as const) {
    const k = `a31-post-pause-${tag}`;
    rt.store.command(rt.bus, (tx) => {
      put(tx, jobs, `pp-${tag}`, {
        ...pauseJob, id: `pp-${tag}`, state: "cancelled", reason: "paused",
        model: { ...realModel, key: k, ...extra },
      });
    });
    expect(bg.retryStatus(k).retryable).toBe(false);
    expect(bg.canRetryKey(k)).toBe(false);
    expect(bg.stepStatus(k, true).stepStatus).toBe("terminal_non_retryable");
  }

  // 4) Equal `createdAt` tie-breaking: legacy job WITHOUT `seq` MUST sort BEFORE job WITH `seq` (even if legacy UUID > new UUID)!
  const legKey = "a31-legacy-before-seq";
  rt.store.command(rt.bus, (tx) => {
    put(tx, jobs, "zzzz-legacy-no-seq", {
      ...termJob, id: "zzzz-legacy-no-seq", seq: undefined, createdAt: sameTs,
      model: { ...realModel, key: legKey },
    });
    put(tx, jobs, "aaaa-with-seq", {
      ...pauseJob, id: "aaaa-with-seq", seq: 5, createdAt: sameTs,
      model: { ...realModel, key: legKey },
    });
  });
  expect(bg.jobsByKey(legKey).map((j) => j.id)).toEqual(["zzzz-legacy-no-seq", "aaaa-with-seq"]);

  // 5) `finished` and `in_flight` (`queued`/`running`) are consistently non-retryable across all entrypoints!
  const finKey = "a31-fin";
  const infKey = "a31-inf";
  rt.store.command(rt.bus, (tx) => {
    put(tx, jobs, "j-fin", { ...termJob, id: "j-fin", state: "finished", model: { ...realModel, key: finKey } });
    put(tx, jobs, "j-inf", { ...termJob, id: "j-inf", state: "queued", model: { ...realModel, key: infKey } });
  });
  expect(bg.retryStatus(finKey)).toMatchObject({ retryable: false, retryBlockedReason: "already_finished" });
  expect(bg.canRetryKey(finKey)).toBe(false);
  expect(bg.stepStatus(finKey, true).stepStatus).toBe("finished");
  expect(bg.retryStatus(infKey)).toMatchObject({ retryable: false, retryBlockedReason: "in_flight" });
  expect(bg.canRetryKey(infKey)).toBe(false);
  expect(bg.stepStatus(infKey, true).stepStatus).toBe("queued_waiting");

  // 6) Transient failure (`model_unavailable`): 2 retries (3 total attempts) -> 1st & 2nd retryable, 3rd exhausted!
  const trKey = "a31-transient";
  for (let i = 1; i <= 3; i++) {
    rt.store.command(rt.bus, (tx) => {
      put(tx, jobs, `tr-${i}`, {
        ...termJob, id: `tr-${i}`, seq: 100 + i, createdAt: `2026-12-20T12:0${i}:00.000Z`,
        state: "failed", reason: "model_unavailable", rejection: undefined,
        model: { ...realModel, key: trKey, charge: "not_sent", accountHash: undefined },
      });
    });
    expect(bg.retryStatus(trKey).retryable).toBe(i <= 2);
    expect(bg.canRetryKey(trKey)).toBe(i <= 2);
  }

  // 7) Paired allowed control: pure pre-send pause with NO prior terminal error stays retryable!
  const pauseOnlyKey = "a31-pause-only";
  rt.store.command(rt.bus, (tx) => {
    put(tx, jobs, "p-only-1", { ...pauseJob, id: "p-only-1", model: { ...realModel, key: pauseOnlyKey } });
  });
  expect(bg.retryStatus(pauseOnlyKey).retryable).toBe(true);
  expect(bg.canRetryKey(pauseOnlyKey)).toBe(true);
  expect(bg.stepStatus(pauseOnlyKey, true).stepStatus).toBe("runnable");
});

it("real production restudy state machine — salt guards, real curator.study abstain zero-spin (even heldOut>=2 & revoked set), fresh unseen unlock, same-round pause/restart reuse, transient retry cap, round-2 failure non-deadlock & >100 jobs untruncated", async () => {
  await configure({
    enabled: ["memory", "individual", "team"],
    autoCapture: true,
    dailySteps: 600,
    idleSeconds: 90,
    paused: false,
    models: { bindings: bindings(), dailyCalls: 500, perRoot: 100, timeoutSeconds: 60 },
  });

  // Part A: Freeze salt-bypass invariants
  const sets = reg().curator.replay.sets;
  const wSaltSrc = await call("work_start", { roomId, assignee: builder, effect: "local", objective: "A32 salt source", requiredItems: ["out"], idempotencyKey: "a32-salt-s" });
  const wSaltPrt1 = await pickProtectionWork("a32-salt-p1", "A32 salt clean prot one", false);
  const wSaltPrt2 = await pickProtectionWork("a32-salt-p2", "A32 salt clean prot two", false);
  const srcA = { sourceId: `work:${wSaltSrc.workId}:0`, partition: "source" as const, sample: { family: "a32-src-fam", task: "A32 source task summary" } };
  const unsA = { sourceId: "reguns:a32-uns", partition: "unseen" as const, sample: { family: "a32-uns-fam", task: "A32 unseen defect task" } };
  const prtA = { sourceId: `work:${wSaltPrt1.workId}:0`, partition: "protection" as const, sample: { family: "a32-prt-fam", task: "A32 clean protection task" } };

  const s1 = sets.freezeAuto({ actor: builder, room: roomId, salt: "round-1", cases: [srcA, unsA, prtA] });
  expect(s1.cases).toHaveLength(3);
  expect(() => sets.freezeAuto({ actor: builder, room: roomId, salt: "round-2", cases: [srcA, unsA, prtA] })).toThrow();
  const unsFresh = { sourceId: "reguns:a32-uns-2", partition: "unseen" as const, sample: { family: "a32-uns-fam-2", task: "A32 brand new independent unseen task" } };
  expect(() =>
    sets.freezeAuto({
      actor: builder, room: roomId, salt: "round-2",
      cases: [
        { sourceId: `work:${wSaltSrc.workId}:0`, partition: "source" as const, sample: { family: "a32-src-TAMPERED", task: "A32 source task summary" } },
        unsFresh,
        { sourceId: `work:${wSaltPrt2.workId}:0`, partition: "protection" as const, sample: { family: "a32-prt-fam-2", task: "A32 clean protection task two" } },
      ],
    }),
  ).toThrow("inconsistent_test_contract");
  const s2 = sets.freezeAuto({
    actor: builder, room: roomId, salt: "round-2",
    cases: [srcA, unsFresh, { sourceId: `work:${wSaltPrt2.workId}:0`, partition: "protection" as const, sample: { family: "a32-prt-fam-2", task: "A32 clean protection task two" } }],
  });
  expect(s2.id).not.toBe(s1.id);
  expect(() =>
    sets.freezeAuto({
      actor: lead, room: roomId, salt: "other-salt",
      cases: [
        { sourceId: `work:${wSaltSrc.workId}:1`, partition: "source" as const, sample: { family: "a32-src-other", task: "A32 other actor source" } },
        unsA,
        { sourceId: `work:${wSaltPrt2.workId}:1`, partition: "protection" as const, sample: { family: "a32-prt-other", task: "A32 other actor prot" } },
      ],
    }),
  ).toThrow("holdout_family_spent");

  // Helper to create real assessed defects via production `curator_run(assess)`!
  let seq = 0;
  let studyMode: "abstain" | "propose" | "transient_fail" | "terminal_fail" = "abstain";
  const installExecutor = () => {
    (reg().runtime as any).execute = async ({ route, prompt, authorize }: any) => {
      const session = `a32_s_${++seq}`;
      if (prompt.includes("Classify whether the latest user message is feedback")) {
        authorize("acct_a32");
        return { ...route, session, turn: "t1", text: JSON.stringify({ kind: "none", reason: "test" }), usage: { input: 5, output: 3 } };
      }
      if (prompt.includes("Audit a completed task")) {
        authorize("acct_a32");
        const parsed = JSON.parse(prompt.split("\n").at(-1)!);
        const outRec = parsed.records.find((r: any) => r.phase.includes("/output/"))!;
        const mechMatch = outRec.text.match(/MECH=([a-z0-9_-]+)/i);
        const mechName = mechMatch?.[1] ?? "a32-real-abstain";
        return {
          ...route, session, turn: "t1",
          text: JSON.stringify({
            hard: 2, align: 0, eff: 0, proc: 0, cause: "practice", mechanism: mechName,
            finding: `Defect for ${mechName}`,
            first: { ref: outRec.ref, phase: outRec.phase, quote: outRec.text.slice(0, 20) },
            counterevidence: [],
          }),
          usage: { input: 30, output: 15 },
        };
      }
      if (prompt.includes("Independently reconstruct what happened")) {
        if (studyMode === "transient_fail") {
          // Fail BEFORE authorize() -> charge === "not_sent", reason === "model_unavailable" (transient retryable!)
          throw new Error("simulated_transient_outage");
        }
        authorize("acct_a32");
        if (studyMode === "terminal_fail") {
          return { ...route, session, turn: "t1", text: JSON.stringify({ invalid: "schema_mismatch" }), usage: { input: 20, output: 10 } };
        }
        const parsed = JSON.parse(prompt.split("\n").at(-1)!);
        const outRec = parsed.records.find((r: any) => r.phase.includes("/output/"))!;
        if (studyMode === "abstain") {
          return {
            ...route, session, turn: "t1",
            text: JSON.stringify({
              outcome: "abstain",
              why: "Not enough evidence to propose a safe rule yet.",
            }),
            usage: { input: 40, output: 20 },
          };
        }
        return {
          ...route, session, turn: "t1",
          text: JSON.stringify({
            outcome: "propose", title: "a32-prop-pb", change: "local",
            alternatives: [
              { explanation: "Hyp A", test: "Test A", support: { ref: outRec.ref, phase: outRec.phase, quote: outRec.text.slice(0, 18) } },
              { explanation: "Hyp B", test: "Test B", support: { ref: outRec.ref, phase: outRec.phase, quote: outRec.text.slice(0, 18) } },
            ],
            why: "Fix recurring defect.", predicts: "No defect.", boundary: "Reports.",
            method: {
              kind: "playbook", instructions: "Always emit footer checksum.", applies: "Reports", excludes: "Notes",
              rules: [{ id: "r-a32", principle: "Emit footer checksum", except: "None", verify: "Footer", stop: "Done" }],
            },
          }),
          usage: { input: 40, output: 20 },
        };
      }
      authorize("acct_a32");
      return { ...route, session, turn: "t1", text: JSON.stringify({ kind: "none", reason: "fallback" }), usage: { input: 5, output: 3 } };
    };
  };
  installExecutor();

  const createAssessedDefect = async (tag: string, mechName: string) => {
    const w = await call("work_start", {
      roomId, assignee: builder, effect: "local", objective: `A32 ${mechName} task ${tag}`, requiredItems: ["out"], idempotencyKey: `a32-d-${mechName}-${tag}`,
    });
    await call(
      "work_submit",
      { workId: w.workId, attemptId: w.attemptId, items: [{ name: "out", text: `MECH=${mechName} TAG=${tag} missing footer.` }], idempotencyKey: `a32-ds-${mechName}-${tag}` },
      builder,
    );
    const fb = await grant(await def(`Fix ${mechName} ${tag}!`), builder);
    const intent = { operation: "assess" as const, trigger: "feedback" as const, workId: w.workId, attemptId: w.attemptId, grants: [fb] };
    const ap = await call("curator_preview", { intent });
    await call("curator_run", { intent, preview: ap.preview, immediate: true });
    rt.modules.lastForeground = Date.now();
    await rt.modules.tick();
    const job = await waitForJob(ap.key, ["finished", "failed"]);
    expect(job?.state).toBe("finished");
    return { w, key: ap.key };
  };

  // Part B: Real production `abstain` writing `"curator.study"` WITH `heldOutKeys.length === 2` & `neededUnseen === 0`!
  // MUST NOT infinite-spin every 5s, MUST NOT treat revoked old Set as fresh holdout, and MUST unlock ONLY when a genuinely fresh unseen arrives!
  const abProt1 = await pickProtectionWork("a32-abp1", "A32 abstain clean status one", false);
  const abProt2 = await pickProtectionWork("a32-abp2", "A32 abstain clean status two", false);
  await createAssessedDefect("1", "a32-abstain-real");
  await createAssessedDefect("2", "a32-abstain-real");
  await createAssessedDefect("3", "a32-abstain-real"); // 1 train + 2 heldOutKeys while neededUnseen === 0!
  await acceptWork(abProt1.workId, "Accepted abProt1");
  await acceptWork(abProt2.workId, "Accepted abProt2");
  rt.store.command(rt.bus, (tx) => {
    reg().curator.regression.enrollCase(tx, { root: canonicalWorkRoot(abProt1.workId), family: "a32-abp1", actor: builder, roomId, sourceWorkId: abProt1.workId, source: "went_well", task: "A32 abstain clean status one", ruleVersion: "v1" });
    reg().curator.regression.enrollCase(tx, { root: canonicalWorkRoot(abProt2.workId), family: "a32-abp2", actor: builder, roomId, sourceWorkId: abProt2.workId, source: "went_well", task: "A32 abstain clean status two", ruleVersion: "v1" });
  });
  studyMode = "abstain";
  const abAdv1 = reg().curator.pipeline.advancePipeline(true);
  const abStudyKey1 = abAdv1.scheduled.find((s) => s.startsWith("study:"))?.slice("study:".length);
  expect(abStudyKey1).toBeTruthy();
  const abSetId1 = reg().runtime.byKey(abStudyKey1!)!.refs[2]!;
  rt.modules.lastForeground = Date.now();
  await rt.modules.tick();
  expect((await waitForJob(abStudyKey1!, ["finished", "failed"]))?.state).toBe("finished");
  // Verify real `"curator.study"` holds the abstain draft!
  const storedDraft = rt.store.records<any>("curator.study").get(abStudyKey1!);
  expect(storedDraft?.finding?.outcome).toBe("abstain");

  // Clear resting cooldown to prove the fresh-holdout guard ITSELF (not just restingUntil!) blocks spinning even with heldOutKeys.length === 2!
  const mechsStore = rt.store.records<any>("curator.mechanisms");
  const abMech = [...mechsStore.values()].find((m: any) => m.canonical === "a32-abstain-real")!;
  expect(abMech.frozenPartition?.heldOutUnseenKeys).toHaveLength(2);
  rt.store.command(rt.bus, (tx) => {
    const woke = { ...abMech, status: "ready", restingUntil: undefined };
    rt.store.putRecord(tx, "curator.mechanisms", abMech.id, woke);
    put(tx, mechsStore, abMech.id, woke);
  });
  const setsBeforeSpin = rt.store.records("curator.sets").size;
  for (let tick = 0; tick < 3; tick++) {
    const advSpin = reg().curator.pipeline.advancePipeline(false);
    expect(advSpin.scheduled.filter((s) => s.startsWith("study:"))).toHaveLength(0);
  }
  expect(rt.store.records("curator.sets").size).toBe(setsBeforeSpin);

  // Deleting/revoking the old ReplaySet MUST NOT fabricate fake freshness (`priorSeenUnseenCount === 0` bug)!
  rt.store.command(rt.bus, (tx) => {
    const setsMap = rt.store.records<any>("curator.sets");
    const prev = setsMap.get(abSetId1);
    rt.store.removeRecord(tx, "curator.sets", abSetId1);
    tx.rollback(() => { if (prev) setsMap.set(abSetId1, prev); });
    setsMap.delete(abSetId1);
  });
  const advAfterRevoke = reg().curator.pipeline.advancePipeline(false);
  expect(advAfterRevoke.scheduled.filter((s) => s.startsWith("study:"))).toHaveLength(0);

  // Positive control: adding a genuinely FRESH independent unexposed defect MUST unlock a new study round!
  await createAssessedDefect("4-fresh", "a32-abstain-real");
  const advFresh = reg().curator.pipeline.advancePipeline(true);
  const abMechFresh = reg().curator.research.ledger.listMechanisms().find((m) => m.canonical === "a32-abstain-real")!;
  const abStudyKey2 =
    advFresh.scheduled.find((s) => s.startsWith("study:"))?.slice("study:".length) ?? abMechFresh.activeRound?.studyKey;
  expect(abStudyKey2).toBeTruthy();
  expect(abStudyKey2).not.toBe(abStudyKey1);
  // Settle `abStudyKey2` (via abstain) so it doesn't stay active during Parts C, D & E.
  studyMode = "abstain";
  for (let r = 0; r < 10 && reg().runtime.byKey(abStudyKey2!)?.state === "queued"; r++) {
    rt.modules.lastForeground = 0;
    await rt.modules.tick();
    const curRun = reg().runtime.activeJobs().find((j) => j.state === "running");
    if (curRun) await waitForJob(curRun.model!.key, ["finished", "failed", "cancelled"]);
  }
  expect((await waitForJob(abStudyKey2!, ["finished", "failed"]))?.state).toBe("finished");

  // Part C: Same-round pre-send pause & restart MUST reuse EXACT original `Set_1` & `K_1` (NO `Set_2`, NO `no_protection_case`)!
  const regStore = rt.store.records<any>("curator.regression_cases");
  const clearProtections = () => {
    rt.store.command(rt.bus, (tx) => {
      for (const [cid, c] of [...regStore.entries()]) {
        if (c.source === "went_well" || c.source === "praised") {
          if (c.sourceWorkId) rt.store.acceptances.retire(tx, c.sourceWorkId, "test_clear_prot", "invalidated");
          rt.store.removeRecord(tx, "curator.regression_cases", cid);
          tx.rollback(() => regStore.set(cid, c));
          regStore.delete(cid);
        }
      }
    });
  };
  clearProtections();
  const pauseProt = await pickProtectionWork("a32-pausep", "A32 pause recovery clean work", false);
  await createAssessedDefect("1", "a32-same-round-pause");
  await createAssessedDefect("2", "a32-same-round-pause");
  await acceptWork(pauseProt.workId, "Accepted pauseProt");
  // Ensure ONLY 1 protection case is available for this mechanism so creating `Set_2` would fail with `no_protection_case`!
  rt.store.command(rt.bus, (tx) => {
    reg().curator.regression.enrollCase(tx, { root: canonicalWorkRoot(pauseProt.workId), family: "a32-pp", actor: builder, roomId, sourceWorkId: pauseProt.workId, source: "went_well", task: "A32 pause recovery clean work", ruleVersion: "v1" });
  });
  const pStart = reg().curator.pipeline.advancePipeline(true);
  const kPause1 = pStart.scheduled.find((s) => s.startsWith("study:"))?.slice("study:".length);
  expect(kPause1).toBeTruthy();
  const setPause1 = reg().runtime.byKey(kPause1!)!.refs[2]!;
  // Pre-send pause cancels the queued study job cleanly (`charge: "not_sent"`)!
  await configure({
    enabled: ["memory", "individual", "team"], autoCapture: true, dailySteps: 600, idleSeconds: 90, paused: true,
    models: { bindings: bindings(), dailyCalls: 500, perRoot: 100, timeoutSeconds: 60 },
  });
  expect(reg().runtime.byKey(kPause1!)?.state).toBe("cancelled");
  // Restart & unpause -> MUST resume EXACT same `kPause1` & `setPause1` without minting a new ReplaySet!
  await restart();
  installExecutor();
  await configure({
    enabled: ["memory", "individual", "team"], autoCapture: true, dailySteps: 600, idleSeconds: 90, paused: false,
    models: { bindings: bindings(), dailyCalls: 500, perRoot: 100, timeoutSeconds: 60 },
  });
  const setsBeforeResume = rt.store.records("curator.sets").size;
  const pResume = reg().curator.pipeline.advancePipeline(true);
  const kPauseResumed = pResume.scheduled.find((s) => s.startsWith("study:"))?.slice("study:".length);
  expect(kPauseResumed).toBe(kPause1);
  expect(reg().runtime.byKey(kPauseResumed!)!.refs[2]).toBe(setPause1);
  expect(rt.store.records("curator.sets").size).toBe(setsBeforeResume);

  // Part D: Transient failures on that same round stop after `MAX_TRANSIENT_RETRIES` (3 total attempts) with ZERO new Set minted!
  studyMode = "transient_fail";
  for (let attempt = 0; attempt < 6; attempt++) {
    if (attempt > 0) reg().curator.pipeline.advancePipeline(true);
    rt.modules.lastForeground = Date.now();
    await rt.modules.tick();
    await new Promise((r) => setTimeout(r, 15));
  }
  const allPauseRoundJobs = reg().runtime.jobsByKey(kPause1!).filter((j) => j.state === "failed");
  expect(allPauseRoundJobs.length).toBe(3); // 1 initial + MAX_TRANSIENT_RETRIES (2) = 3!
  expect(reg().runtime.canRetryKey(kPause1!)).toBe(false);
  expect(rt.store.records("curator.sets").size).toBe(setsBeforeResume);
  // Subsequent advancePipeline calls MUST schedule 0 new studies on the exhausted mechanism!
  expect(reg().curator.pipeline.advancePipeline(true).scheduled.filter((s) => s.startsWith("study:"))).toHaveLength(0);
  expect(reg().curator.pipeline.advancePipeline(false).scheduled.filter((s) => s.startsWith("study:"))).toHaveLength(0);

  // Part E: Round 2 failure after Round 1 rejected candidate MUST NOT deadlock in `studying`, MUST NOT bypass guard,
  // AND MUST still be remembered after >100 unrelated jobs exist in `learning.jobs`!
  const regStoreAfterRestart = rt.store.records<any>("curator.regression_cases");
  rt.store.command(rt.bus, (tx) => {
    for (const [cid, c] of [...regStoreAfterRestart.entries()]) {
      if (c.source === "went_well" || c.source === "praised") {
        if (c.sourceWorkId) rt.store.acceptances.retire(tx, c.sourceWorkId, "test_clear_prot", "invalidated");
        rt.store.removeRecord(tx, "curator.regression_cases", cid);
        tx.rollback(() => regStoreAfterRestart.set(cid, c));
        regStoreAfterRestart.delete(cid);
      }
    }
  });
  const r2Prot1 = await pickProtectionWork("a32-r2p1", "A32 round two clean prot one", false);
  const r2Prot2 = await pickProtectionWork("a32-r2p2", "A32 round two clean prot two", false);
  const r2Prot3 = await pickProtectionWork("a32-r2p3", "A32 round two clean prot three", false);
  await createAssessedDefect("1", "a32-round2-fail");
  await createAssessedDefect("2", "a32-round2-fail");
  await acceptWork(r2Prot1.workId, "Accepted r2Prot1");
  await acceptWork(r2Prot2.workId, "Accepted r2Prot2");
  await acceptWork(r2Prot3.workId, "Accepted r2Prot3");
  rt.store.command(rt.bus, (tx) => {
    reg().curator.regression.enrollCase(tx, { root: canonicalWorkRoot(r2Prot1.workId), family: "a32-r2p1", actor: builder, roomId, sourceWorkId: r2Prot1.workId, source: "went_well", task: "A32 round two clean prot one", ruleVersion: "v1" });
    reg().curator.regression.enrollCase(tx, { root: canonicalWorkRoot(r2Prot2.workId), family: "a32-r2p2", actor: builder, roomId, sourceWorkId: r2Prot2.workId, source: "went_well", task: "A32 round two clean prot two", ruleVersion: "v1" });
    reg().curator.regression.enrollCase(tx, { root: canonicalWorkRoot(r2Prot3.workId), family: "a32-r2p3", actor: builder, roomId, sourceWorkId: r2Prot3.workId, source: "went_well", task: "A32 round two clean prot three", ruleVersion: "v1" });
  });
  // Round 1 proposes v1 -> owner rejects v1!
  studyMode = "propose";
  const r1Adv = reg().curator.pipeline.advancePipeline(true);
  const r1Key = r1Adv.scheduled.find((s) => s.startsWith("study:"))?.slice("study:".length);
  expect(r1Key).toBeTruthy();
  rt.modules.lastForeground = Date.now();
  await rt.modules.tick();
  expect((await waitForJob(r1Key!, ["finished", "failed"]))?.state).toBe("finished");
  const r1Cand = (await overview()).versions.find((v: any) => v.study === r1Key)!;
  await decide(r1Cand.id, "reject");

  // Round 2 fails TERMINALLY (schema mismatch -> non-retryable)!
  studyMode = "terminal_fail";
  const r2Adv = reg().curator.pipeline.advancePipeline(true);
  const r2Key = r2Adv.scheduled.find((s) => s.startsWith("study:"))?.slice("study:".length);
  expect(r2Key).toBeTruthy();
  expect(r2Key).not.toBe(r1Key);
  rt.modules.lastForeground = Date.now();
  await rt.modules.tick();
  expect((await waitForJob(r2Key!, ["finished", "failed"]))?.state).toBe("failed");

  // Inject >105 newer unrelated jobs into `learning.jobs` so `r2Key` falls outside `overview().jobs.slice(0, 100)`!
  const jobsMap = rt.store.records<any>("learning.jobs");
  rt.store.command(rt.bus, (tx) => {
    for (let i = 0; i < 105; i++) {
      const id = `unrelated-pad-${String(i).padStart(3, "0")}`;
      const rec = {
        id, mode: "individual", purpose: "learning_evaluator", refs: ["pad", id],
        cursor: 1, steps: 1, startEpoch: 1, provider: "isolated-model", account: "native",
        createdAt: `2026-12-21T00:00:${String(i % 60).padStart(2, "0")}.${String(i).padStart(3, "0")}Z`,
        state: "finished",
      };
      rt.store.putRecord(tx, "learning.jobs", id, rec);
      put(tx, jobsMap, id, rec);
    }
  });
  // Next advancePipeline MUST release Round 2 from `studying` (no deadlock!) AND MUST NOT open Round 3 without fresh unseen!
  const afterR2Fail = reg().curator.pipeline.advancePipeline(true);
  expect(afterR2Fail.scheduled.filter((s) => s.startsWith("study:"))).toHaveLength(0);
  const mechR2 = reg().curator.research.ledger.listMechanisms().find((m) => m.canonical === "a32-round2-fail")!;
  expect(mechR2.status).not.toBe("studying");
  expect(reg().curator.pipeline.advancePipeline(false).scheduled.filter((s) => s.startsWith("study:"))).toHaveLength(0);
});

it("5-part ranked transition cursor requires raw windowStart===0 when rankIndex===0 (unit + E2E keelbay_search, valid cross-window & 2-part cursor)", async () => {
  const validHash = "abcdef0123456789abcdef0123456789";
  // Unit checks:
  const ok = parseRankedWindowCursor(`tok.10.0.0.${validHash}`);
  expect(ok.rankIndex).toBe(0);
  expect(ok.windowStart).toBe(0);
  expect(() => parseRankedWindowCursor(`tok.10.0.5.${validHash}`)).toThrow("stale_cursor");
  // Valid cross-window (`0 < windowStart <= slotOffset`, `rankIndex > 0`):
  const cross = parseRankedWindowCursor(`tok.30.3.20.${validHash}`);
  expect(cross.rankIndex).toBe(3);
  expect(cross.windowStart).toBe(20);

  // E2E `keelbay_search`: multi-page traversal producing real 5-part cursor, rejecting tampered `rankIndex=0, windowStart>0`, plus 2-part literal cursor!
  for (let i = 0; i < 65; i++) {
    const art = storeArtifact(rt, {
      conversationId: roomId,
      content: Buffer.from(`a33_cursor_token row=${i} payload=${"x".repeat(420)}`, "utf8"),
      name: `a33-${String(i).padStart(2, "0")}.txt`,
      mime: "text/plain",
    });
    await rt.bus.send({
      conversationId: roomId, target: { kind: "room", id: roomId }, senderId: "user",
      text: `msg ${i}`, artifactIds: [art.id], idempotencyKey: `a33-att-${i}`,
    });
  }
  const seen = new Set<string>();
  let cursor: string | undefined;
  let fivePartTransition: string | undefined;
  let crossWindowCursor: string | undefined;
  for (let page = 0; page < 40; page++) {
    const res = await call("search", { roomId, query: "a33_cursor_token", field: "attachmentText", limit: 30, ranked: true, ...(cursor ? { cursor } : {}) });
    for (const m of res.matches) {
      expect(seen.has(m.ref)).toBe(false);
      seen.add(m.ref);
    }
    cursor = res.nextCursor;
    if (cursor) {
      const parts = cursor.split(".");
      if (parts.length === 5 && parts[2] === "0" && parts[3] === "0") fivePartTransition = cursor;
      if (parts.length === 5 && Number(parts[2]) > 0 && Number(parts[3]) > 0) crossWindowCursor = cursor;
    } else {
      break;
    }
  }
  expect(seen.size).toBe(65);
  expect(fivePartTransition).toBeTruthy();
  // Tamper `windowStart` on the real 5-part transition cursor (`rankIndex === 0` -> `windowStart = 5`) -> E2E `keelbay_search` MUST reject!
  const tamperedParts = fivePartTransition!.split(".");
  tamperedParts[3] = "5";
  await expect(
    call("search", { roomId, query: "a33_cursor_token", field: "attachmentText", limit: 30, ranked: true, cursor: tamperedParts.join(".") }),
  ).rejects.toThrow("stale_cursor");
  // Valid cross-window cursor (if emitted) or 2-part literal cursor works cleanly:
  if (crossWindowCursor) {
    const okCross = await call("search", { roomId, query: "a33_cursor_token", field: "attachmentText", limit: 30, ranked: true, cursor: crossWindowCursor });
    expect(okCross.matches.length).toBeGreaterThan(0);
  }
  const litPage1 = await call("search", { roomId, query: "a33_cursor_token", field: "attachmentText", limit: 20, ranked: false });
  expect(litPage1.nextCursor?.split(".")).toHaveLength(2);
  const litPage2 = await call("search", { roomId, query: "a33_cursor_token", field: "attachmentText", limit: 20, ranked: false, cursor: litPage1.nextCursor });
  expect(litPage2.matches.length).toBeGreaterThan(0);
});

it("dual-control (base + initial) protection case deduplicates shared candidate unknown job to 1, counts 2 distinct unknown jobs as 2, and independent initial-only unknown blocks costPassed", async () => {
  await configure({
    enabled: ["memory", "individual"],
    dailySteps: 200,
    idleSeconds: 1,
    paused: false,
    models: { bindings: bindings(), dailyCalls: 200, perRoot: 40, timeoutSeconds: 60 },
  });
  const mkPermit = async () => grant(await def("keelbay.replay/1 " + Math.random().toString(16).slice(2).padEnd(32, "0").slice(0, 32)), builder);
  const set = await call("replay_reserve", {
    cases: [
      { partition: "source", grant: await mkPermit(), sample: { family: "a34-src", task: "A34 source task" } },
      { partition: "unseen", grant: await mkPermit(), sample: { family: "a34-uns", task: "A34 unseen task" } },
      { partition: "protection", grant: await mkPermit(), sample: { family: "a34-prt", task: "A34 protection task" } },
    ],
  });
  const gBase = await grant(await def("Base rule for A34"), builder);
  const vBase = await call("individual_propose", {
    topic: "a34-base", grants: [gBase], scope: { kind: "room", id: roomId },
    method: { kind: "playbook", instructions: "Base A34.", applies: "A34", excludes: "None", rules: [{ id: "r1", principle: "Base", except: "None", verify: "V", stop: "S" }] },
  });
  await decide(vBase.id, "adopt");
  const gCand = await grant(await def("Cand rule for A34"), builder);
  const vCand = await call("individual_propose", {
    topic: "a34-cand", grants: [gCand], scope: { kind: "room", id: roomId }, parents: [vBase.id],
    method: { kind: "playbook", instructions: "Cand A34.", applies: "A34", excludes: "None", rules: [{ id: "r1", principle: "Cand", except: "None", verify: "V", stop: "S" }] },
  });

  const replayMod = reg().curator.replay as any;
  const vRec = reg().version(vCand.id)!;
  vRec.baseline = vBase.id;
  vRec.study = "study-a34";
  const setRec = replayMod.sets.get(set.id);
  setRec.study = "study-a34";
  const route = bindings().replay_execution!;
  const ticketId = vCand.id;
  const ticket = {
    id: ticketId, version: vCand.id, set: set.id, protections: [] as string[],
    hash: replayMod.digest(vRec, setRec, [], undefined, route, 1), route, repeats: 1 as const,
  };
  const revSpy = vi.spyOn(reg().curator.research, "reviewed").mockReturnValue(true);
  try {
    const jobs = rt.store.records<any>("learning.jobs");
    const today = new Date().toISOString().slice(0, 10);
    const protIndex = setRec.cases.findIndex((c: any) => c.partition === "protection");
    const unsIndex = setRec.cases.findIndex((c: any) => c.partition === "unseen");
    const candProtKey = fingerprint(["replay/v1", ticketId, { index: protIndex, choice: "candidate", control: "base" }]);
    const initProtKey = fingerprint(["replay/v1", ticketId, { index: protIndex, choice: "initial", control: "initial" }]);
    const candUnsKey = fingerprint(["replay/v1", ticketId, { index: unsIndex, choice: "candidate", control: "base" }]);
    rt.store.command(rt.bus, (tx) => {
      rt.store.putRecord(tx, "curator.tickets", ticketId, ticket);
      replayMod.tickets.set(ticketId, ticket);
      // 0) Independent `initial`-only unknown charge (`cand=0, base=1`) MUST block `costPassed === false` on its own!
      put(tx, jobs, "job-init-only-unk", {
        id: "job-init-only-unk", mode: "individual", purpose: "replay_execution", refs: ["replay/v1", ticketId, String(protIndex)],
        cursor: 0, steps: 1, startEpoch: 1, provider: "isolated-model", account: "native", createdAt: new Date().toISOString(),
        state: "failed", reason: "model_timeout",
        model: { mode: "individual", role: "replay_execution", refs: ["replay/v1", ticketId, String(protIndex)], key: initProtKey, root: "r", route, revision: 1, inputHash: "h", authorization: "a", lease: { id: "l0", day: today, until: Date.now() + 60_000 }, charge: "unknown", accountHash: "acct1" },
      });
    });
    const repInitOnly = replayMod.report(ticketId);
    expect(repInitOnly.costSummary.candidateUnknownChargeCount).toBe(0);
    expect(repInitOnly.costSummary.baselineUnknownChargeCount).toBe(1);
    expect(repInitOnly.costSummary.costPassed).toBe(false);

    // 1) Replace with 1 unknown candidate job on protection (visited TWICE under base + initial controls -> MUST count 1, NOT 2!)
    rt.store.command(rt.bus, (tx) => {
      rt.store.removeRecord(tx, "learning.jobs", "job-init-only-unk");
      jobs.delete("job-init-only-unk");
      put(tx, jobs, "job-cand-prot-unk", {
        id: "job-cand-prot-unk", mode: "individual", purpose: "replay_execution", refs: ["replay/v1", ticketId, String(protIndex)],
        cursor: 0, steps: 1, startEpoch: 1, provider: "isolated-model", account: "native", createdAt: new Date().toISOString(),
        state: "failed", reason: "model_timeout",
        model: { mode: "individual", role: "replay_execution", refs: ["replay/v1", ticketId, String(protIndex)], key: candProtKey, root: "r", route, revision: 1, inputHash: "h", authorization: "a", lease: { id: "l1", day: today, until: Date.now() + 60_000 }, charge: "unknown", accountHash: "acct1" },
      });
    });

    const rep1 = replayMod.report(ticketId);
    expect(rep1.costSummary.candidateUnknownChargeCount).toBe(1);
    expect(rep1.costSummary.baselineUnknownChargeCount).toBe(0);
    expect(rep1.costSummary.costPassed).toBe(false);

    // 2) Add 2nd DISTINCT unknown candidate job + 1 independent initial-baseline unknown job -> cand=2, base=1!
    rt.store.command(rt.bus, (tx) => {
      put(tx, jobs, "job-cand-uns-unk", {
        id: "job-cand-uns-unk", mode: "individual", purpose: "replay_execution", refs: ["replay/v1", ticketId, String(unsIndex)],
        cursor: 0, steps: 1, startEpoch: 1, provider: "isolated-model", account: "native", createdAt: new Date().toISOString(),
        state: "failed", reason: "model_timeout",
        model: { mode: "individual", role: "replay_execution", refs: ["replay/v1", ticketId, String(unsIndex)], key: candUnsKey, root: "r", route, revision: 1, inputHash: "h", authorization: "a", lease: { id: "l2", day: today, until: Date.now() + 60_000 }, charge: "unknown", accountHash: "acct1" },
      });
      put(tx, jobs, "job-init-prot-unk", {
        id: "job-init-prot-unk", mode: "individual", purpose: "replay_execution", refs: ["replay/v1", ticketId, String(protIndex)],
        cursor: 0, steps: 1, startEpoch: 1, provider: "isolated-model", account: "native", createdAt: new Date().toISOString(),
        state: "failed", reason: "model_timeout",
        model: { mode: "individual", role: "replay_execution", refs: ["replay/v1", ticketId, String(protIndex)], key: initProtKey, root: "r", route, revision: 1, inputHash: "h", authorization: "a", lease: { id: "l3", day: today, until: Date.now() + 60_000 }, charge: "unknown", accountHash: "acct1" },
      });
    });
    const rep2 = replayMod.report(ticketId);
    expect(rep2.costSummary.candidateUnknownChargeCount).toBe(2);
    expect(rep2.costSummary.baselineUnknownChargeCount).toBe(1);
    expect(rep2.costSummary.costPassed).toBe(false);
  } finally {
    revSpy.mockRestore();
  }
});

it("studying ignores recordAssessment status overwrite, evolutionPaused preserves activeRound, paused->finished round-1 allows round-2, Step 3b queued revision never marks exhausted, and markProposed/joint preserve unseenRoots", async () => {
  await configure({
    enabled: ["memory", "individual", "team"],
    autoCapture: true,
    dailySteps: 600,
    idleSeconds: 90,
    paused: false,
    models: { bindings: bindings(), dailyCalls: 500, perRoot: 100, timeoutSeconds: 60 },
  });

  // Seed 2 protection works (enrolled AFTER a1..a3 so Round 1 freezes with a2,a3 as held-out unseen!).
  const wPrt1 = await pickProtectionWork("a35-p1", "A35 clean prot one", false);
  const wPrt2 = await pickProtectionWork("a35-p2", "A35 clean prot two", false);

  let seq = 0;
  const studyOutcome = "propose" as "propose" | "abstain";
  const reviewDecision = "reject" as "pass" | "reject";
  const installExec = () => {
    (reg().runtime as any).execute = async ({ route, prompt, authorize }: any) => {
      authorize("acct_a35");
      const session = `a35_s_${++seq}`;
      if (prompt.includes("Audit a completed task")) {
        const parsed = JSON.parse(prompt.split("\n").at(-1)!);
        const outRec = parsed.records.find((r: any) => r.phase.includes("/output/"))!;
        const mechMatch = outRec.text.match(/MECH=([a-z0-9_-]+)/i);
        const mechName = mechMatch?.[1] ?? "a35-mech";
        return {
          ...route, session, turn: "t1",
          text: JSON.stringify({
            hard: 2, align: 0, eff: 0, proc: 0, cause: "practice", mechanism: mechName,
            finding: `Defect for ${mechName}`,
            first: { ref: outRec.ref, phase: outRec.phase, quote: outRec.text.slice(0, 20) },
            counterevidence: [],
          }),
          usage: { input: 20, output: 10 },
        };
      }
      if (prompt.includes("Independently reconstruct what happened")) {
        const parsed = JSON.parse(prompt.split("\n").at(-1)!);
        const outRec = parsed.records.find((r: any) => r.phase.includes("/output/"))!;
        if (studyOutcome === "abstain") {
          return { ...route, session, turn: "t1", text: JSON.stringify({ outcome: "abstain", why: "Insufficient pattern." }), usage: { input: 20, output: 10 } };
        }
        return {
          ...route, session, turn: "t1",
          text: JSON.stringify({
            outcome: "propose", title: "a35-prop-pb", change: "local",
            alternatives: [
              { explanation: "Hyp A", test: "Test A", support: { ref: outRec.ref, phase: outRec.phase, quote: outRec.text.slice(0, 15) } },
              { explanation: "Hyp B", test: "Test B", support: { ref: outRec.ref, phase: outRec.phase, quote: outRec.text.slice(0, 15) } },
            ],
            why: "Verify settlement rounding.", predicts: "No rounding errors.", boundary: "Financial summaries.",
            method: {
              kind: "playbook", instructions: "Always verify 2-decimal rounding.",
              applies: "Financial summaries", excludes: "Draft scratchpads",
              rules: [{ id: "r-a35", principle: "Check 2-decimal rounding.", except: "None", verify: "Re-sum", stop: "Missing" }],
            },
          }),
          usage: { input: 30, output: 20 },
        };
      }
      if (prompt.includes("Check this proposal against the actual evidence")) {
        const parsed = JSON.parse(prompt.split("\n").at(-1)!);
        const outRec = parsed.records.find((r: any) => r.phase.includes("/output/")) ?? parsed.records[0];
        return {
          ...route, session, turn: "t1",
          text: JSON.stringify({
            decision: reviewDecision,
            reason: reviewDecision === "pass" ? "Grounded." : "Needs narrower scope.",
            support: { ref: outRec.ref, phase: outRec.phase, quote: outRec.text.slice(0, 14) },
            unrelated: false, permissionRisk: false, unsupported: reviewDecision !== "pass",
          }),
          usage: { input: 15, output: 10 },
        };
      }
      return { ...route, session, turn: "t1", text: JSON.stringify({ kind: "none", reason: "test" }), usage: { input: 5, output: 3 } };
    };
  };
  installExec();

  const createAssessed = async (tag: string, mech: string) => {
    const w = await call("work_start", { roomId, assignee: builder, effect: "local", objective: `A35 task ${tag}`, requiredItems: ["out"], idempotencyKey: `a35-w-${tag}` });
    await call("work_submit", { workId: w.workId, attemptId: w.attemptId, items: [{ name: "out", text: `MECH=${mech} wrong output ${tag} 9.9 USD` }], idempotencyKey: `a35-sub-${tag}` }, builder);
    const fb = await grant(await def(`A35 feedback ${tag}`), builder);
    const ap = await call("curator_preview", { intent: { operation: "assess", trigger: "feedback", workId: w.workId, attemptId: w.attemptId, grants: [fb] } });
    await call("curator_run", { intent: { operation: "assess", trigger: "feedback", workId: w.workId, attemptId: w.attemptId, grants: [fb] }, preview: ap.preview, immediate: true });
    rt.modules.lastForeground = Date.now();
    await rt.modules.tick();
    expect((await waitForJob(ap.key, ["finished", "failed"]))?.state).toBe("finished");
    return { key: ap.key, workId: w.workId };
  };

  // Seed 3 assessments for mechanism `a35-m1` (1 train + 2 held-out unseen) and open Round 1!
  const a1 = await createAssessed("1", "a35-m1");
  const a2 = await createAssessed("2", "a35-m1");
  const a3 = await createAssessed("3", "a35-m1");
  expect([a1.key, a2.key, a3.key].every(Boolean)).toBe(true);
  await acceptWork(wPrt1.workId, "Accepted wPrt1");
  await acceptWork(wPrt2.workId, "Accepted wPrt2");
  rt.store.command(rt.bus, (tx) => {
    reg().curator.regression.enrollCase(tx, {
      root: canonicalWorkRoot(wPrt1.workId), family: "a35-pf1", actor: builder, roomId, sourceWorkId: wPrt1.workId, source: "went_well", task: "A35 clean prot one", ruleVersion: "v1",
    });
    reg().curator.regression.enrollCase(tx, {
      root: canonicalWorkRoot(wPrt2.workId), family: "a35-pf2", actor: builder, roomId, sourceWorkId: wPrt2.workId, source: "went_well", task: "A35 clean prot two", ruleVersion: "v1",
    });
  });
  rt.modules.lastForeground = 0;
  const adv1 = reg().curator.pipeline.advancePipeline(false);
  const k1 = adv1.scheduled.find((s) => s.startsWith("study:"))?.slice("study:".length);
  expect(k1, JSON.stringify({ adv1, mechs: reg().curator.research.ledger.listMechanisms(), diag: reg().runtime.recentDiagnostics() })).toBeTruthy();
  const mech1Before = reg().curator.research.ledger.listMechanisms().find((m) => m.canonical === "a35-m1")!;
  expect(mech1Before.status).toBe("studying");
  expect(mech1Before.activeRound?.studyKey).toBe(k1);
  const set1Id = mech1Before.activeRound!.setId;

  // 1) New assessment arriving while mechanism is `studying` MUST NOT clobber `status` to `"ready"`!
  const a4 = await createAssessed("4", "a35-m1");
  const mech1AfterNewAssess = reg().curator.research.ledger.listMechanisms().find((m) => m.canonical === "a35-m1")!;
  expect(mech1AfterNewAssess.status).toBe("studying");
  expect(mech1AfterNewAssess.activeRound?.studyKey).toBe(k1);
  expect(mech1AfterNewAssess.assessmentKeys).toContain(a4.key);

  // 2) Pre-send pause + `evolutionPaused: true` + `advancePipeline(false)` MUST preserve `activeRound`
  //    (NEVER burn it into `terminal_failed`!), and unpausing MUST resume exact `Set_1`/`K_1`!
  await configure({
    enabled: ["memory", "individual", "team"],
    autoCapture: true,
    dailySteps: 600,
    idleSeconds: 90,
    paused: false,
    evolutionPaused: true,
    models: { bindings: bindings(), dailyCalls: 500, perRoot: 100, timeoutSeconds: 60 },
  });
  // `evolutionPaused: true` cancelled queued `k1` pre-send!
  expect(reg().runtime.byKey(k1!)?.state).toBe("cancelled");
  reg().curator.pipeline.advancePipeline(false);
  const mechDuringPause = reg().curator.research.ledger.listMechanisms().find((m) => m.canonical === "a35-m1")!;
  expect(mechDuringPause.status).toBe("studying");
  expect(mechDuringPause.activeRound?.studyKey).toBe(k1);
  expect(mechDuringPause.activeRound?.setId).toBe(set1Id);
  expect(mechDuringPause.completedRounds ?? []).toHaveLength(0);

  // Unpause -> Step 1c resumes exact `Set_1`/`K_1` and runs Round 1 to `finished` (`propose`)!
  await configure({
    enabled: ["memory", "individual", "team"],
    autoCapture: true,
    dailySteps: 600,
    idleSeconds: 90,
    paused: false,
    evolutionPaused: false,
    models: { bindings: bindings(), dailyCalls: 500, perRoot: 100, timeoutSeconds: 60 },
  });
  const advResume = reg().curator.pipeline.advancePipeline(false);
  expect(advResume.scheduled).toContain(`study:${k1}`);
  rt.modules.lastForeground = 0;
  await rt.modules.tick();
  expect((await waitForJob(k1!, ["finished", "failed"]))?.state).toBe("finished");

  // 3) (Step 3b queued revision): let pipeline record draft -> run review (`revise`) -> schedule revision 1!
  //    Then call `advancePipeline(false)` AGAIN while revision 1 is STILL `queued` -> MUST NOT mark `exhaustedRevisions`!
  reg().curator.pipeline.advancePipeline(false); // records version & schedules review
  const draft1 = reg().curator.research.getDraft(k1!)!;
  expect(draft1.version).toBeTruthy();
  const revJobKey = reg().runtime.activeJobs().find((j) => j.refs[0] === "review")?.model?.key;
  expect(revJobKey).toBeTruthy();
  rt.modules.lastForeground = 0;
  await rt.modules.tick();
  expect((await waitForJob(revJobKey!, ["finished", "failed"]))?.state).toBe("finished");
  // Step 3b schedules revision round 1 (`study_rev/1/...`) (queued, NOT yet run!)
  reg().curator.pipeline.advancePipeline(false);
  expect(reg().runtime.activeJobs().some((j) => j.refs[0]?.startsWith("study_rev/1/"))).toBe(true);
  // Immediately call `advancePipeline(false)` twice more while revision round 1 is STILL `queued`!
  reg().curator.pipeline.advancePipeline(false);
  reg().curator.pipeline.advancePipeline(false);
  const draft1AfterSecondTick = reg().curator.research.getDraft(k1!)!;
  expect(draft1AfterSecondTick.exhaustedRevisions).not.toBe(true);

  // 4) (`markProposed` preserves `unseenRoots`): when revisions exhaust via `markEmptyStudy(..., "exhausted")`,
  //    `completedRounds` MUST preserve Round 1's `unseenRoots`!
  const mechProposed = reg().curator.research.ledger.listMechanisms().find((m) => m.canonical === "a35-m1")!;
  expect(mechProposed.lastProposedRound?.unseenRoots.length).toBeGreaterThan(0);
  const savedProposedRoots = [...mechProposed.lastProposedRound!.unseenRoots];

  // 5) (Step 2b paused->finished round-1 MUST NOT block round-2!):
  //    Owner rejects Round 1's candidate version (and cancel the queued revision job cleanly), then run `advancePipeline(false)`:
  //    Because Round 1 `k1` paused once BEFORE succeeding (`stepStatus === "finished"`, NOT `"terminal_non_retryable"`),
  //    AND `a4` is a fresh unseen root, Round 2 MUST be allowed to start!
  await decide(draft1.version!, "reject");
  // Cancel queued revision job so it doesn't hold the active slot
  const qRev = reg().runtime.activeJobs().find((j) => j.model?.role === "learning_study");
  if (qRev) {
    rt.store.command(rt.bus, (tx) => {
      const next = { ...qRev, state: "cancelled" as const, reason: "owner", model: { ...qRev.model!, charge: "not_sent" as const } };
      rt.store.putRecord(tx, "learning.jobs", next.id, next);
      put(tx, rt.store.records<any>("learning.jobs"), next.id, next);
    });
  }
  const advRound2 = reg().curator.pipeline.advancePipeline(false);
  const k2 = advRound2.scheduled.find((s) => s.startsWith("study:"))?.slice("study:".length);
  expect(k2).toBeTruthy();
  expect(k2).not.toBe(k1);

  // Verify `markEmptyStudy(..., "exhausted")` transfers preserved `lastProposedRound.unseenRoots` into `completedRounds`!
  // Create a fresh mechanism to exercise `markProposed` -> `markEmptyStudy(..., "exhausted")` directly:
  rt.store.command(rt.bus, (tx) => {
    const mEx = reg().curator.research.ledger.recordAssessment(tx, {
      assessmentKey: "ak-ex-1", root: "r-ex-1", layer: "individual", actor: builder, scopeKey: `room:${roomId}`,
      scopeKind: "room", scopeId: roomId, cause: "practice", mechanism: "a35-exhaust-test", finding: "f",
      hard: 2, align: 0, eff: 0, proc: 0, opensAtOnce: true,
    })!;
    reg().curator.research.ledger.markStudying(tx, mEx.id, {
      setId: "set-ex-1", studyKey: "k-ex-1", roundFingerprint: "fp-ex-1", trainKeys: ["ak-ex-1"],
      joint: false, unseenRoots: savedProposedRoots, startedAt: new Date().toISOString(),
    });
    reg().curator.research.ledger.markProposed(tx, ["ak-ex-1"]);
    reg().curator.research.ledger.markEmptyStudy(tx, ["ak-ex-1"], "exhausted");
  });
  const mExAfter = reg().curator.research.ledger.listMechanisms().find((m) => m.canonical === "a35-exhaust-test")!;
  expect(mExAfter.completedRounds?.some((r) => r.outcome === "exhausted" && savedProposedRoots.every((rtId) => r.unseenRoots.includes(rtId)))).toBe(true);

  // 6) (joint study aggregates `completedRounds` across ALL participating `mechIds`):
  //    Verify joint study with completed `abstain` on BOTH participating mechanisms and no fresh unseen is blocked!
  const jb1 = await createAssessed("jb1", "decimal_rounding_mismatch");
  const jb2 = await createAssessed("jb2", "currency_symbol_omission");
  const jbUnseen = await createAssessed("jb3", "decimal_rounding_mismatch");
  const mJa = reg().curator.research.ledger.listMechanisms().find((m) => m.assessmentKeys.includes(jb1.key))!;
  const mJb = reg().curator.research.ledger.listMechanisms().find((m) => m.assessmentKeys.includes(jb2.key))!;
  expect(mJa).toBeTruthy();
  expect(mJb).toBeTruthy();
  expect(mJa.id).not.toBe(mJb.id);
  rt.store.command(rt.bus, (tx) => {
    reg().curator.research.ledger.markStudying(tx, mJa.id, {
      setId: "set-j-1", studyKey: "k-j-1", roundFingerprint: "fp-j-1", trainKeys: [jb1.key, jb2.key],
      unseenRoots: [canonicalWorkRoot(jbUnseen.workId)], joint: true, startedAt: new Date().toISOString(),
    });
    reg().curator.research.ledger.finishRound(tx, mJa.id, "abstain", "ready");
    reg().curator.research.ledger.markStudying(tx, mJb.id, {
      setId: "set-j-1", studyKey: "k-j-1", roundFingerprint: "fp-j-1", trainKeys: [jb1.key, jb2.key],
      unseenRoots: [canonicalWorkRoot(jbUnseen.workId)], joint: true, startedAt: new Date().toISOString(),
    });
    reg().curator.research.ledger.finishRound(tx, mJb.id, "abstain", "ready");
  });
  // `advancePipeline` MUST NOT open a joint study when the only held-out unseen root is already in both mechanisms' `completedRounds`!
  const advJointBlocked = reg().curator.pipeline.advancePipeline(false);
  expect(advJointBlocked.scheduled.some((s) => s.startsWith("joint_study:"))).toBe(false);
});
