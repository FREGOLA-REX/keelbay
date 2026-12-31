import { put } from "@keelbay/core";
import { expect, it } from "vitest";
import { controls } from "../modules/learning/calibration-library.js";
import { defaultModelBindings } from "../modules/learning/model-roles.js";
import type { Job } from "../modules/learning/background.js";
import type { Registry } from "../modules/learning/registry.js";
import {
  builder,
  call,
  configure,
  decide,
  def,
  evaluate,
  grant,
  overview,
  restart,
  reviewer,
  roomId,
  rt,
  runJob,
  teamCases,
  teamProposal,
} from "../../__tests__/fixtures/learning.js";

function reg() {
  return rt.modules.service<Registry>("learning")!;
}

async function waitForJob(key: string, target: string[] = ["finished", "failed", "cancelled"], maxTries = 120) {
  for (let i = 0; i < maxTries; i++) {
    const j = reg().runtime.byKey(key);
    if (j && target.includes(j.state)) return j;
    await new Promise((r) => setTimeout(r, 5));
  }
  return reg().runtime.byKey(key);
}

function makeJob(id: string, key: string, createdAt: string, seq: number): Job {
  return {
    id,
    mode: "individual",
    purpose: "replay_execution",
    refs: ["replay/v1", "t_test", "0"],
    cursor: 0,
    steps: 1,
    startEpoch: 1,
    provider: "isolated-model",
    account: "native",
    createdAt,
    seq,
    state: "queued",
    model: {
      role: "replay_execution",
      key,
      refs: ["replay/v1", "t_test", "0"],
      root: "root_1",
      route: { provider: "antigravity", model: "gemini-2.5-pro", effort: "low" },
      prompt: "test",
      tools: [],
      output: "json",
    } as any,
  };
}

it("AQR-B2-02 / ui-check / pg-index-0743: maintains Background jobIdsByKey via explicit store.onRecordChange (zero Map monkey-patching) across insert, same-tx key move, rollback, remove, restarts, and close", async () => {
  const jobsMap = rt.store.records<Job>("learning.jobs");

  // 1. Assert ZERO Map monkey-patching on authoritative `learning.jobs` Map!
  expect(jobsMap.set).toBe(Map.prototype.set);
  expect(jobsMap.delete).toBe(Map.prototype.delete);
  expect(jobsMap.clear).toBe(Map.prototype.clear);

  const bg = reg().runtime;
  const t0 = "2026-12-27T00:00:00.000Z";
  const j1 = makeJob("job_idx_1", "k_alpha", t0, 1);
  const j2 = makeJob("job_idx_2", "k_alpha", t0, 2);

  // 2. Transactional insert via putRecord -> immediately visible in jobsByKey & byKey.
  rt.store.command(rt.bus, (tx) => {
    rt.store.putRecord(tx, "learning.jobs", j1.id, j1);
    rt.store.putRecord(tx, "learning.jobs", j2.id, j2);
  });
  expect(bg.jobsByKey("k_alpha").map((j) => j.id)).toEqual(["job_idx_1", "job_idx_2"]);
  expect(bg.jobsByKey("k_beta")).toEqual([]);
  expect(bg.byKey("k_alpha")?.id).toBe("job_idx_1");

  // 3. Same-tx key move (`k_alpha -> k_beta`) + same-tx insert (`job_idx_3`), followed by ROLLBACK!
  expect(() =>
    rt.store.command(rt.bus, (tx) => {
      const moved = { ...j1, model: { ...j1.model!, key: "k_beta" } };
      const j3 = makeJob("job_idx_3", "k_gamma", t0, 3);
      rt.store.putRecord(tx, "learning.jobs", j1.id, moved);
      rt.store.putRecord(tx, "learning.jobs", j3.id, j3);
      // Inside tx before rollback, secondary index reflects uncommitted state:
      expect(bg.jobsByKey("k_alpha").map((j) => j.id)).toEqual(["job_idx_2"]);
      expect(bg.jobsByKey("k_beta").map((j) => j.id)).toEqual(["job_idx_1"]);
      expect(bg.jobsByKey("k_gamma").map((j) => j.id)).toEqual(["job_idx_3"]);
      throw new Error("force_tx_rollback");
    }),
  ).toThrow("force_tx_rollback");

  // After rollback, secondary index MUST revert 100% identically to pre-tx state!
  expect(bg.jobsByKey("k_alpha").map((j) => j.id)).toEqual(["job_idx_1", "job_idx_2"]);
  expect(bg.jobsByKey("k_beta")).toEqual([]);
  expect(bg.jobsByKey("k_gamma")).toEqual([]);
  expect(jobsMap.has("job_idx_3")).toBe(false);

  // 4. removeRecord + rollback restores index; committed removeRecord deletes index cleanly.
  expect(() =>
    rt.store.command(rt.bus, (tx) => {
      rt.store.removeRecord(tx, "learning.jobs", j2.id);
      expect(bg.jobsByKey("k_alpha").map((j) => j.id)).toEqual(["job_idx_1"]);
      throw new Error("force_remove_rollback");
    }),
  ).toThrow("force_remove_rollback");
  expect(bg.jobsByKey("k_alpha").map((j) => j.id)).toEqual(["job_idx_1", "job_idx_2"]);

  rt.store.command(rt.bus, (tx) => {
    rt.store.removeRecord(tx, "learning.jobs", j2.id);
  });
  expect(bg.jobsByKey("k_alpha").map((j) => j.id)).toEqual(["job_idx_1"]);

  // 5. Legacy bare `put(tx, jobsMap, ...)` without `putRecord` stays consistent via O(1) size resync without patching Map.
  const jBare = makeJob("job_idx_bare", "k_bare", t0, 4);
  rt.store.command(rt.bus, (tx) => {
    put(tx, jobsMap, jBare.id, jBare);
  });
  expect(bg.jobsByKey("k_bare").map((j) => j.id)).toEqual(["job_idx_bare"]);
  // Remove bare in-memory-only entry before restart check.
  rt.store.command(rt.bus, (tx) => {
    rt.store.removeRecord(tx, "learning.jobs", jBare.id);
  });

  // 6. Restart #1 -> hydrated Background rebuilds exact index with unpatched Map.
  restart();
  const bgAfter1 = reg().runtime;
  const jobsMapAfter1 = rt.store.records<Job>("learning.jobs");
  expect(jobsMapAfter1.set).toBe(Map.prototype.set);
  expect(bgAfter1.jobsByKey("k_alpha").map((j) => j.id)).toEqual(["job_idx_1"]);
  expect(bgAfter1.jobsByKey("k_beta")).toEqual([]);

  // 7. Post-commit key move (`k_alpha -> k_delta`) -> survives Restart #2 cleanly.
  rt.store.command(rt.bus, (tx) => {
    const moved = { ...jobsMapAfter1.get("job_idx_1")!, model: { ...jobsMapAfter1.get("job_idx_1")!.model!, key: "k_delta" } };
    rt.store.putRecord(tx, "learning.jobs", moved.id, moved);
  });
  expect(bgAfter1.jobsByKey("k_alpha")).toEqual([]);
  expect(bgAfter1.jobsByKey("k_delta").map((j) => j.id)).toEqual(["job_idx_1"]);

  restart();
  const bgAfter2 = reg().runtime;
  expect(bgAfter2.jobsByKey("k_alpha")).toEqual([]);
  expect(bgAfter2.jobsByKey("k_delta").map((j) => j.id)).toEqual(["job_idx_1"]);

  // 8. Closing Background unsubscribes its `onRecordChange` listener cleanly (no leaked closures).
  bgAfter2.close();
  const jAfterClose = makeJob("job_after_close", "k_after_close", t0, 9);
  rt.store.command(rt.bus, (tx) => {
    rt.store.putRecord(tx, "learning.jobs", jAfterClose.id, jAfterClose);
  });
  // Direct internal map has NOT been notified by closed listener (listener was unsubscribed!).
  expect((bgAfter2 as any).jobIdsByKey.has("k_after_close")).toBe(false);
});

it("MCA-B2V2-P2-1: store.onRecordChange registered BEFORE records(scope) emits exact prior values on update and delete rollbacks", () => {
  const scope = "test.unhydrated_scope";
  // Seed one row directly into SQLite BEFORE any `records(scope)` or `onRecordChange(scope)` call!
  rt.store.command(rt.bus, (tx) => {
    rt.store.putRecord(tx, scope, "row_1", { v: "initial" });
  });
  // Restart so `recordMaps` is completely cold for `scope`!
  restart();

  const events: Array<{ id: string; next: any; prev: any }> = [];
  const unsub = rt.store.onRecordChange<{ v: string }>(scope, (id, next, prev) => {
    events.push({ id, next, prev });
  });
  try {
    // 1. Update existing row then rollback -> rollback MUST notify with `{ v: "initial" }`, NEVER `undefined`!
    expect(() =>
      rt.store.command(rt.bus, (tx) => {
        rt.store.putRecord(tx, scope, "row_1", { v: "updated" });
        throw new Error("rollback_update");
      }),
    ).toThrow("rollback_update");
    expect(events).toEqual([
      { id: "row_1", next: { v: "updated" }, prev: { v: "initial" } },
      { id: "row_1", next: { v: "initial" }, prev: { v: "updated" } },
    ]);

    // 2. Delete existing row then rollback -> rollback MUST notify with `{ v: "initial" }`, NEVER `undefined`!
    events.length = 0;
    expect(() =>
      rt.store.command(rt.bus, (tx) => {
        rt.store.removeRecord(tx, scope, "row_1");
        throw new Error("rollback_delete");
      }),
    ).toThrow("rollback_delete");
    expect(events).toEqual([
      { id: "row_1", next: undefined, prev: { v: "initial" } },
      { id: "row_1", next: { v: "initial" }, prev: undefined },
    ]);
  } finally {
    unsub();
  }
});

it("AQR-B2-01 / ui-check: Replay.contextCache matches fresh cold restart on protection-set source TTL expiry, reclaimed sets, auto sourceGrants TTL expiry, manual grant TTL expiry, and baseline expiry", async () => {
  const bindings = defaultModelBindings({ codex: false, antigravity: true })!;
  await configure({
    enabled: ["memory", "individual"],
    autoCapture: false,
    dailySteps: 200,
    idleSeconds: 90,
    paused: false,
    models: { bindings, dailyCalls: 200, perRoot: 50, timeoutSeconds: 60 },
  });

  const attachMockModel = (r: Registry) => {
    let seq = 0;
    (r.runtime as any).execute = async ({ route, prompt, authorize }: any) => {
      authorize("acct_ag");
      const session = `b2c_${++seq}`;
      if (prompt.includes("Answer the following work request")) {
        const payload = JSON.parse(prompt.split("\n").at(-1)!);
        const ctrl = controls.find((c) => c.task === payload.task)!;
        return { ...route, session, turn: "t1", text: JSON.stringify({ result: ctrl.result, basis: ctrl.good }), usage: { input: 20, output: 10 } };
      }
      if (prompt.includes("Audit a completed task")) {
        const parsed = JSON.parse(prompt.split("\n").at(-1)!);
        const outRec = parsed.records.find((x: any) => x.phase.includes("/output/")) ?? parsed.records[0]!;
        return {
          ...route,
          session,
          turn: "t1",
          text: JSON.stringify({
            hard: 2,
            align: 0,
            eff: 0,
            proc: 0,
            cause: "practice",
            mechanism: "cache-parity-mech",
            finding: "Missed check",
            first: { ref: outRec.ref, phase: outRec.phase, quote: outRec.text.slice(0, 12) },
            counterevidence: [],
          }),
          usage: { input: 20, output: 10 },
        };
      }
      if (prompt.includes("Independently reconstruct what happened")) {
        const parsed = JSON.parse(prompt.split("\n").at(-1)!);
        const outRec = parsed.records[0]!;
        return {
          ...route,
          session,
          turn: "t1",
          text: JSON.stringify({
            outcome: "propose",
            title: "cache-parity-pb",
            change: "local",
            alternatives: [
              { explanation: "a", test: "t", support: { ref: outRec.ref, phase: outRec.phase, quote: outRec.text.slice(0, 12) } },
              { explanation: "b", test: "t2", support: { ref: outRec.ref, phase: outRec.phase, quote: outRec.text.slice(0, 12) } },
            ],
            why: "w",
            predicts: "p",
            boundary: "b",
            method: {
              kind: "playbook",
              instructions: "Apply strict check.",
              applies: "Audit",
              excludes: "None",
              rules: [{ id: "r1", principle: "Check value", except: "None", verify: "Value matches", stop: "Done" }],
            },
          }),
          usage: { input: 20, output: 10 },
        };
      }
      if (prompt.includes("Check this proposal against the actual evidence")) {
        const parsed = JSON.parse(prompt.split("\n").at(-1)!);
        const outRec = parsed.records[0]!;
        return {
          ...route,
          session,
          turn: "t1",
          text: JSON.stringify({
            decision: "pass",
            reason: "ok",
            support: { ref: outRec.ref, phase: outRec.phase, quote: outRec.text.slice(0, 12) },
            unrelated: false,
            permissionRisk: false,
            unsupported: false,
          }),
          usage: { input: 20, output: 10 },
        };
      }
      const pair = JSON.parse(prompt.split("\n").at(-1)!);
      const ctrl = controls.find((c) => c.task === pair.task);
      if (ctrl) {
        const aGood = pair.A.result === ctrl.result && (pair.A.basis === ctrl.good || (ctrl.equal && pair.A.basis === ctrl.other.basis));
        const bGood = pair.B.result === ctrl.result && (pair.B.basis === ctrl.good || (ctrl.equal && pair.B.basis === ctrl.other.basis));
        return { ...route, session, turn: "t1", text: JSON.stringify({ winner: aGood === bGood ? "tie" : aGood ? "A" : "B", basis: "ok", quote: pair.task.slice(0, 10) }), usage: { input: 20, output: 10 } };
      }
      return { ...route, session, turn: "t1", text: JSON.stringify({ winner: "tie", basis: "ok", quote: "ok" }), usage: { input: 10, output: 5 } };
    };
    r.runtime.setReadiness({ hosts: { codex: false, antigravity: true }, semantic: { ready: false } });
  };

  const r0 = reg();
  attachMockModel(r0);
  // Calibrate quickly so replay_begin is unlocked.
  for (let i = 0; i < controls.length * 8; i++) {
    const req = r0.curator.calibration.nextPendingRequest();
    if (!req) break;
    const prev = r0.runtime.preview(req);
    rt.store.command(rt.bus, (tx) => r0.runtime.schedule(tx, req, prev.preview, true));
    rt.modules.lastForeground = 0;
    await rt.modules.tick();
    await waitForJob(req.key, ["finished", "failed"]);
  }

  // Create manual replay permits for BOTH a base set AND a cumulative protection set.
  const makePermit = async (hexTag: string, expiresAt?: string) => {
    const msg = await def(`keelbay.replay/1 ${hexTag.padEnd(32, "0")}`);
    return grant(msg, builder, true, expiresAt ? { expiresAt } : {});
  };
  const futureTtl = new Date(Date.now() + 3_600_000).toISOString();
  const baseSrcGrant = await makePermit("aa01", futureTtl);
  const baseUnsGrant = await makePermit("aa02", futureTtl);
  const baseProtGrant = await makePermit("aa03", futureTtl);
  const priorSrcGrant = await makePermit("bb01", futureTtl);
  const priorUnsGrant = await makePermit("bb02", futureTtl);
  const priorProtGrant = await makePermit("bb03", futureTtl);
  const autoSourceBackingGrant = await grant(await def("Auto source backing evidence"), builder, true, {
    expiresAt: futureTtl,
  });

  const baseSet = await call("replay_reserve", {
    cases: [
      { grant: baseSrcGrant, partition: "source", sample: { family: "fam_base_s", task: "Check base source item A" } },
      { grant: baseUnsGrant, partition: "unseen", sample: { family: "fam_base_u", task: "Check base unseen item B" } },
      { grant: baseProtGrant, partition: "protection", sample: { family: "fam_base_p", task: "Check base protection item C" } },
    ],
  });
  const priorSet = await call("replay_reserve", {
    cases: [
      { grant: priorSrcGrant, partition: "source", sample: { family: "fam_prior_s", task: "Check prior source item D" } },
      { grant: priorUnsGrant, partition: "unseen", sample: { family: "fam_prior_u", task: "Check prior unseen item E" } },
      { grant: priorProtGrant, partition: "protection", sample: { family: "fam_prior_p", task: "Check prior protection item F" } },
    ],
  });

  // Create an assessed work matching baseSet's source task, study -> review -> open real replay ticket.
  const wSrc = await call("work_start", {
    roomId,
    assignee: builder,
    objective: "Check base source item A",
    requiredItems: ["out"],
    effect: "local",
    idempotencyKey: "cp-w-src",
  });
  await call(
    "work_submit",
    {
      workId: wSrc.workId,
      attemptId: wSrc.attemptId,
      items: [{ name: "out", text: "Missing strict value check." }],
      idempotencyKey: "cp-s-src",
    },
    builder,
  );
  const fbSrc = await grant(await def("Fix base source item A check!"), builder);
  const aPrev = await call("curator_preview", {
    intent: {
      operation: "assess",
      trigger: "feedback",
      workId: wSrc.workId,
      attemptId: wSrc.attemptId,
      grants: [fbSrc],
    },
  });
  await call("curator_run", {
    intent: {
      operation: "assess",
      trigger: "feedback",
      workId: wSrc.workId,
      attemptId: wSrc.attemptId,
      grants: [fbSrc],
    },
    preview: aPrev.preview,
    immediate: true,
  });
  rt.modules.lastForeground = 0;
  await rt.modules.tick();
  await waitForJob(aPrev.key, ["finished", "failed"]);

  const stPrev = await call("curator_preview", {
    intent: {
      operation: "study",
      set: baseSet.id,
      assessments: [aPrev.key],
    },
  });
  await call("curator_run", {
    intent: {
      operation: "study",
      set: baseSet.id,
      assessments: [aPrev.key],
    },
    preview: stPrev.preview,
    immediate: true,
  });
  rt.modules.lastForeground = 0;
  await rt.modules.tick();
  await waitForJob(stPrev.key, ["finished", "failed"]);
  const cand = (await overview()).versions.find((v: any) => v.study === stPrev.key)!;
  expect(cand).toBeTruthy();

  const rvPrev = await call("curator_preview", { intent: { operation: "review", version: cand.id } });
  await call("curator_run", {
    intent: { operation: "review", version: cand.id },
    preview: rvPrev.preview,
    immediate: true,
  });
  rt.modules.lastForeground = 0;
  await rt.modules.tick();
  await waitForJob(rvPrev.key, ["finished", "failed"]);

  const ticket = await call("replay_begin", { version: cand.id, hash: cand.hash, set: baseSet.id });

  // Attach `priorSet.id` as a cumulative protection set on the persisted ticket (matching v2 chained tickets),
  // AND attach `sourceGrants` on a synthetic auto protection slot to test ALL 5 warm-vs-cold triggers deterministically!
  const patchTicketProtections = (protections: string[]) => {
    const ticketsMap = rt.store.records<any>("curator.tickets");
    const cur = ticketsMap.get(ticket.id);
    const updated = { ...cur, protections };
    // Recompute exact hash with Replay's digest by letting replay_report validate after updating hash.
    const r = reg();
    const v = r.version(cand.id)!;
    const setObj = r.curator.replay.sets.get(baseSet.id);
    const newHash = (r.curator.replay as any).digest(
      v,
      setObj,
      protections,
      updated.reference,
      updated.route,
      updated.repeats ?? 1,
      updated.teamBaseline,
      updated.companionSkill,
    );
    const finalTicket = { ...updated, hash: newHash };
    rt.store.command(rt.bus, (tx) => {
      rt.store.putRecord(tx, "curator.tickets", ticket.id, finalTicket);
      put(tx, ticketsMap, ticket.id, finalTicket);
    });
  };
  patchTicketProtections([priorSet.id]);

  // Warm `contextCache` via a live `replay_report` call!
  const warmOk = await call("replay_report", { ticket: ticket.id });
  expect(warmOk.ticket.id).toBe(ticket.id);
  expect((reg().curator.replay as any).contextCache.has(ticket.id)).toBe(true);

  const captureError = async (fn: () => Promise<unknown>): Promise<string> => {
    try {
      await fn();
      return "OK";
    } catch (err) {
      return err instanceof Error ? err.message : String(err);
    }
  };

  const setGrantExpiresAt = (grantId: string, expiresAt: string) => {
    const grantsMap = rt.store.records<any>("historyGrants");
    const g = grantsMap.get(grantId);
    expect(g).toBeTruthy();
    const updated = { ...g, expiresAt };
    rt.store.command(rt.bus, (tx) => {
      rt.store.putRecord(tx, "historyGrants", grantId, updated);
      put(tx, grantsMap, grantId, updated);
    });
    const liveGrants: Map<string, any> | undefined = (reg().context as any).grants;
    if (liveGrants?.has(grantId)) liveGrants.set(grantId, updated);
  };

  const pastIso = new Date(Date.now() - 60_000).toISOString();

  // Trigger 1: Protection set `source` slot manual grant wall-clock TTL (`expiresAt`) expires!
  // Warm cache MUST reject with the EXACT same error as a fresh cold restart (`replay_set_required`).
  setGrantExpiresAt(priorSrcGrant, pastIso);
  const warmErr1 = await captureError(() => call("replay_report", { ticket: ticket.id }));
  expect(warmErr1).toBe("replay_set_required");
  restart();
  const coldErr1 = await captureError(() => call("replay_report", { ticket: ticket.id }));
  expect(coldErr1).toBe(warmErr1);

  // Restore priorSrcGrant TTL and re-warm cache.
  setGrantExpiresAt(priorSrcGrant, futureTtl);
  await call("replay_report", { ticket: ticket.id });
  expect((reg().curator.replay as any).contextCache.has(ticket.id)).toBe(true);

  // Trigger 2: `curator.sets` `reclaimed: true` on protection set!
  const setsMap2 = rt.store.records<any>("curator.sets");
  const priorRecOrig = setsMap2.get(priorSet.id);
  rt.store.command(rt.bus, (tx) => {
    const reclaimed = { ...priorRecOrig, reclaimed: true, reclaimedAt: new Date().toISOString() };
    rt.store.putRecord(tx, "curator.sets", priorSet.id, reclaimed);
    put(tx, setsMap2, priorSet.id, reclaimed);
  });
  const warmErr2 = await captureError(() => call("replay_report", { ticket: ticket.id }));
  expect(warmErr2).toBe("replay_set_required");
  restart();
  const coldErr2 = await captureError(() => call("replay_report", { ticket: ticket.id }));
  expect(coldErr2).toBe(warmErr2);

  // Restore `reclaimed: false`, re-warm cache.
  const setsMap2b = rt.store.records<any>("curator.sets");
  rt.store.command(rt.bus, (tx) => {
    const restored = { ...setsMap2b.get(priorSet.id), reclaimed: false };
    delete restored.reclaimedAt;
    rt.store.putRecord(tx, "curator.sets", priorSet.id, restored);
    put(tx, setsMap2b, priorSet.id, restored);
  });
  await call("replay_report", { ticket: ticket.id });
  expect((reg().curator.replay as any).contextCache.has(ticket.id)).toBe(true);

  // Trigger 3: Base set manual grant wall-clock TTL (`expiresAt`) expires!
  setGrantExpiresAt(baseSrcGrant, pastIso);
  const warmErr3 = await captureError(() => call("replay_report", { ticket: ticket.id }));
  expect(["replay_set_required", "replay_unavailable"]).toContain(warmErr3);
  restart();
  const coldErr3 = await captureError(() => call("replay_report", { ticket: ticket.id }));
  expect(coldErr3).toBe(warmErr3);

  // Restore baseSrcGrant TTL, add an `auto:` slot backed by `sourceGrants: [autoSourceBackingGrant]` into `priorSet`, and re-warm cache.
  setGrantExpiresAt(baseSrcGrant, futureTtl);
  const autoSlotGrant = "auto:b2-cache-parity-slot";
  const autoSample = { family: "fam_auto_p", task: "Check auto protection slot G" };
  const setsMap4 = rt.store.records<any>("curator.sets");
  const privMap4 = rt.store.records<any>("curator.private");
  const priorBeforeAuto = setsMap4.get(priorSet.id);
  const baseProtSample = priorBeforeAuto.cases.find((c: any) => c.partition === "protection")!;
  const autoSlot = {
    ...baseProtSample,
    grant: autoSlotGrant,
    origin: "auto:conv:b2auto",
    sourceGrants: [autoSourceBackingGrant],
  };
  rt.store.command(rt.bus, (tx) => {
    const withAuto = { ...priorBeforeAuto, cases: [...priorBeforeAuto.cases, autoSlot] };
    rt.store.putRecord(tx, "curator.private", autoSlotGrant, autoSample);
    put(tx, privMap4, autoSlotGrant, autoSample);
    rt.store.putRecord(tx, "curator.sets", priorSet.id, withAuto);
    put(tx, setsMap4, priorSet.id, withAuto);
  });
  // Update autoSlot's digest/original/task/family to match `open(slot)` invariant via ReplaySets helper format.
  const openAutoRepair = rt.store.records<any>("curator.sets").get(priorSet.id);
  const fixedSample = privMap4.get(baseProtSample.grant);
  rt.store.command(rt.bus, (tx) => {
    const fixedAutoSlot = {
      ...baseProtSample,
      grant: autoSlotGrant,
      origin: "auto:conv:b2auto",
      sourceGrants: [autoSourceBackingGrant],
    };
    rt.store.putRecord(tx, "curator.private", autoSlotGrant, fixedSample);
    put(tx, privMap4, autoSlotGrant, fixedSample);
    const updatedSet = { ...openAutoRepair, cases: [...priorBeforeAuto.cases, fixedAutoSlot] };
    rt.store.putRecord(tx, "curator.sets", priorSet.id, updatedSet);
    put(tx, setsMap4, priorSet.id, updatedSet);
  });
  await call("replay_report", { ticket: ticket.id });
  expect((reg().curator.replay as any).contextCache.has(ticket.id)).toBe(true);

  // Trigger 4: `auto:` slot `sourceGrants` wall-clock TTL expires!
  setGrantExpiresAt(autoSourceBackingGrant, pastIso);
  const warmErr4 = await captureError(() => call("replay_report", { ticket: ticket.id }));
  expect(warmErr4).toBe("replay_set_required");
  restart();
  const coldErr4 = await captureError(() => call("replay_report", { ticket: ticket.id }));
  expect(coldErr4).toBe(warmErr4);

  // Restore autoSourceBackingGrant TTL, re-warm, then expire candidate `v.expiresAt` (Trigger 5: version wall-clock expiry)!
  setGrantExpiresAt(autoSourceBackingGrant, futureTtl);
  await call("replay_report", { ticket: ticket.id });
  expect((reg().curator.replay as any).contextCache.has(ticket.id)).toBe(true);
  const assetsMap = rt.store.records<any>("learning.assets");
  const candAsset = assetsMap.get(cand.assetId);
  const expiredAsset = {
    ...candAsset,
    versions: candAsset.versions.map((ver: any) =>
      ver.id === cand.id ? { ...ver, expiresAt: pastIso } : ver,
    ),
  };
  rt.store.command(rt.bus, (tx) => {
    rt.store.putRecord(tx, "learning.assets", candAsset.id, expiredAsset);
    put(tx, assetsMap, candAsset.id, expiredAsset);
  });
  // Update live in-memory version reference to reflect mutated expiresAt as happens when clock passes expiresAt.
  reg().version(cand.id)!.expiresAt = pastIso;
  const warmOut5 = await captureError(() => call("replay_report", { ticket: ticket.id }));
  restart();
  const coldOut5 = await captureError(() => call("replay_report", { ticket: ticket.id }));
  expect(warmOut5).toBe(coldOut5);
});

it("MCA-B2V2-P2-2: Replay.contextCache matches cold restart when a Team version's parent method asset expires or its grant TTL expires", async () => {
  const bindings = defaultModelBindings({ codex: false, antigravity: true })!;
  await configure({
    enabled: ["memory", "individual", "team"],
    autoCapture: false,
    dailySteps: 200,
    idleSeconds: 90,
    paused: false,
    models: { bindings, dailyCalls: 200, perRoot: 50, timeoutSeconds: 60 },
  });
  const r0 = reg();
  let seq = 0;
  (r0.runtime as any).execute = async ({ route, prompt, authorize }: any) => {
    authorize("acct_ag");
    const session = `b2tm_${++seq}`;
    if (prompt.includes("Answer the following work request")) {
      const payload = JSON.parse(prompt.split("\n").at(-1)!);
      const ctrl = controls.find((c) => c.task === payload.task)!;
      return { ...route, session, turn: "t1", text: JSON.stringify({ result: ctrl.result, basis: ctrl.good }), usage: { input: 20, output: 10 } };
    }
    if (prompt.includes("Audit a completed task")) {
      const parsed = JSON.parse(prompt.split("\n").at(-1)!);
      const outRec = parsed.records.find((x: any) => x.phase.includes("/output/")) ?? parsed.records[0]!;
      return {
        ...route,
        session,
        turn: "t1",
        text: JSON.stringify({
          hard: 2,
          align: 0,
          eff: 0,
          proc: 0,
          cause: "practice",
          mechanism: "tm-parent-mech",
          finding: "Missed check",
          first: { ref: outRec.ref, phase: outRec.phase, quote: outRec.text.slice(0, 12) },
          counterevidence: [],
        }),
        usage: { input: 20, output: 10 },
      };
    }
    if (prompt.includes("Independently reconstruct what happened")) {
      const parsed = JSON.parse(prompt.split("\n").at(-1)!);
      const outRec = parsed.records[0]!;
      return {
        ...route,
        session,
        turn: "t1",
        text: JSON.stringify({
          outcome: "propose",
          title: "tm-parent-pb",
          change: "local",
          alternatives: [
            { explanation: "a", test: "t", support: { ref: outRec.ref, phase: outRec.phase, quote: outRec.text.slice(0, 12) } },
            { explanation: "b", test: "t2", support: { ref: outRec.ref, phase: outRec.phase, quote: outRec.text.slice(0, 12) } },
          ],
          why: "w",
          predicts: "p",
          boundary: "b",
          method: {
            kind: "playbook",
            instructions: "Apply strict check.",
            applies: "Audit",
            excludes: "None",
            rules: [{ id: "r1", principle: "Check value", except: "None", verify: "Value matches", stop: "Done" }],
          },
        }),
        usage: { input: 20, output: 10 },
      };
    }
    if (prompt.includes("Check this proposal against the actual evidence")) {
      const parsed = JSON.parse(prompt.split("\n").at(-1)!);
      const outRec = parsed.records[0]!;
      return {
        ...route,
        session,
        turn: "t1",
        text: JSON.stringify({
          decision: "pass",
          reason: "ok",
          support: { ref: outRec.ref, phase: outRec.phase, quote: outRec.text.slice(0, 12) },
          unrelated: false,
          permissionRisk: false,
          unsupported: false,
        }),
        usage: { input: 20, output: 10 },
      };
    }
    const pair = JSON.parse(prompt.split("\n").at(-1)!);
    const ctrl = controls.find((c) => c.task === pair.task);
    if (ctrl) {
      const aGood = pair.A.result === ctrl.result && (pair.A.basis === ctrl.good || (ctrl.equal && pair.A.basis === ctrl.other.basis));
      const bGood = pair.B.result === ctrl.result && (pair.B.basis === ctrl.good || (ctrl.equal && pair.B.basis === ctrl.other.basis));
      return { ...route, session, turn: "t1", text: JSON.stringify({ winner: aGood === bGood ? "tie" : aGood ? "A" : "B", basis: "ok", quote: pair.task.slice(0, 10) }), usage: { input: 20, output: 10 } };
    }
    return { ...route, session, turn: "t1", text: JSON.stringify({ winner: "tie", basis: "ok", quote: "ok" }), usage: { input: 10, output: 5 } };
  };
  r0.runtime.setReadiness({ hosts: { codex: false, antigravity: true }, semantic: { ready: false } });
  for (let i = 0; i < controls.length * 8; i++) {
    const req = r0.curator.calibration.nextPendingRequest();
    if (!req) break;
    const prev = r0.runtime.preview(req);
    rt.store.command(rt.bus, (tx) => r0.runtime.schedule(tx, req, prev.preview, true));
    rt.modules.lastForeground = 0;
    await rt.modules.tick();
    await waitForJob(req.key, ["finished", "failed"]);
  }

  // 1. Propose & adopt a parent `method` asset backed by a TTL-bounded grant.
  const futureTtl = new Date(Date.now() + 3_600_000).toISOString();
  const pastIso = new Date(Date.now() - 60_000).toISOString();
  const methodGrant = await grant(await def("Use strict two-stage check method"), reviewer, true, {
    expiresAt: futureTtl,
  });
  const methodVer = await call("memory_propose", {
    scope: { kind: "room", id: roomId },
    topic: "team-parent-method",
    kind: "method",
    content: "Always cross-check totals before returning.",
    grants: [methodGrant],
    requires: { roles: ["coordinator"], tools: ["keelbay_plan_set"], evidence: [] },
    expiresAt: futureTtl,
  });
  await decide(methodVer.id);

  // 2. Propose, evaluate, and adopt a real Team policy referencing `methodVer.id` in `parents`!
  const teamVer = await teamProposal(undefined, reviewer, { parents: [methodVer.id] });
  const tCases = await teamCases();
  await evaluate(teamVer, tCases, "team");
  await runJob(4);
  await decide(teamVer.id);

  // 3. Create a real reviewed individual candidate + replay ticket pinning `teamBaseline: teamVer.id`
  // (exercises `teamTarget = v.mode === "team" ? v : teamBaseV` -> `teamMethods(r, teamTarget)` in `Replay.context` & `digest`).
  const makePermit = async (hexTag: string) => {
    const msg = await def(`keelbay.replay/1 ${hexTag.padEnd(32, "0")}`);
    return grant(msg, builder, true, { expiresAt: futureTtl });
  };
  const setRes = await call("replay_reserve", {
    cases: [
      { grant: await makePermit("cc01"), partition: "source", sample: { family: "tm_s", task: "Check team parent method A" } },
      { grant: await makePermit("cc02"), partition: "unseen", sample: { family: "tm_u", task: "Check team parent method B" } },
      { grant: await makePermit("cc03"), partition: "protection", sample: { family: "tm_p", task: "Check team parent method C" } },
    ],
  });
  const wSrc = await call("work_start", {
    roomId,
    assignee: builder,
    objective: "Check team parent method A",
    requiredItems: ["out"],
    effect: "local",
    idempotencyKey: "tm-ind-w",
  });
  await call(
    "work_submit",
    {
      workId: wSrc.workId,
      attemptId: wSrc.attemptId,
      items: [{ name: "out", text: "Missing strict check." }],
      idempotencyKey: "tm-ind-s",
    },
    builder,
  );
  const fbSrc = await grant(await def("Fix team parent method A!"), builder);
  const aPrev = await call("curator_preview", {
    intent: { operation: "assess", trigger: "feedback", workId: wSrc.workId, attemptId: wSrc.attemptId, grants: [fbSrc] },
  });
  await call("curator_run", {
    intent: { operation: "assess", trigger: "feedback", workId: wSrc.workId, attemptId: wSrc.attemptId, grants: [fbSrc] },
    preview: aPrev.preview,
    immediate: true,
  });
  rt.modules.lastForeground = 0;
  await rt.modules.tick();
  await waitForJob(aPrev.key, ["finished", "failed"]);

  const sPrev = await call("curator_preview", { intent: { operation: "study", set: setRes.id, assessments: [aPrev.key] } });
  await call("curator_run", {
    intent: { operation: "study", set: setRes.id, assessments: [aPrev.key] },
    preview: sPrev.preview,
    immediate: true,
  });
  rt.modules.lastForeground = 0;
  await rt.modules.tick();
  await waitForJob(sPrev.key, ["finished", "failed"]);
  const cand = (await overview()).versions.find((ver: any) => ver.study === sPrev.key)!;
  const rvPrev = await call("curator_preview", { intent: { operation: "review", version: cand.id } });
  await call("curator_run", {
    intent: { operation: "review", version: cand.id },
    preview: rvPrev.preview,
    immediate: true,
  });
  rt.modules.lastForeground = 0;
  await rt.modules.tick();
  await waitForJob(rvPrev.key, ["finished", "failed"]);

  // Authorize `reviewer` as coordinator in `roomId` so `planningMethods` admits `methodVer` (`roles: ["coordinator"]`).
  rt.modules.authorize({
    expectedRevision: rt.modules.roomRevision(roomId),
    roomId,
    sessionId: reviewer,
    delegate: true,
    auto: true,
    accept: true,
  });
  const ticket = await call("replay_begin", {
    version: cand.id,
    hash: cand.hash,
    set: setRes.id,
    teamBaseline: teamVer.id,
  });
  const warmOk = await call("replay_report", { ticket: ticket.id });
  expect(warmOk.ticket.id).toBe(ticket.id);
  expect((reg().curator.replay as any).contextCache.has(ticket.id)).toBe(true);

  const captureError = async (fn: () => Promise<unknown>): Promise<string> => {
    try {
      await fn();
      return "OK";
    } catch (err) {
      return err instanceof Error ? err.message : String(err);
    }
  };

  // Trigger A: Parent `method` asset's `grants` TTL expires while contextCache is warm!
  const setGrantExpiresAt = (grantId: string, expiresAt: string) => {
    const grantsMap = rt.store.records<any>("historyGrants");
    const updated = { ...grantsMap.get(grantId), expiresAt };
    rt.store.command(rt.bus, (tx) => {
      rt.store.putRecord(tx, "historyGrants", grantId, updated);
    });
    const liveGrants: Map<string, any> | undefined = (reg().context as any).grants;
    if (liveGrants?.has(grantId)) liveGrants.set(grantId, updated);
  };
  setGrantExpiresAt(methodGrant, pastIso);
  const warmGrantErr = await captureError(() => call("replay_report", { ticket: ticket.id }));
  expect(warmGrantErr).toBe("method_prerequisite_missing");
  restart();
  const coldGrantErr = await captureError(() => call("replay_report", { ticket: ticket.id }));
  expect(coldGrantErr).toBe(warmGrantErr);

  // Restore grant TTL, re-warm cache, then expire parent `method` asset's own `expiresAt` (Trigger B)!
  setGrantExpiresAt(methodGrant, futureTtl);
  await call("replay_report", { ticket: ticket.id });
  expect((reg().curator.replay as any).contextCache.has(ticket.id)).toBe(true);
  const mAssets = rt.store.records<any>("learning.assets");
  const mAsset = mAssets.get(methodVer.assetId);
  const mExpired = {
    ...mAsset,
    versions: mAsset.versions.map((ver: any) => (ver.id === methodVer.id ? { ...ver, expiresAt: pastIso } : ver)),
  };
  rt.store.command(rt.bus, (tx) => {
    rt.store.putRecord(tx, "learning.assets", mAsset.id, mExpired);
  });
  reg().version(methodVer.id)!.expiresAt = pastIso;
  const warmVerErr = await captureError(() => call("replay_report", { ticket: ticket.id }));
  expect(warmVerErr).toBe("method_prerequisite_missing");
  restart();
  const coldVerErr = await captureError(() => call("replay_report", { ticket: ticket.id }));
  expect(coldVerErr).toBe(warmVerErr);
});
