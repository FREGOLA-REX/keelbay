import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { put } from "@keelbay/core";
import { createRuntime, seedDemoRoom } from "../runtime.js";
import { ROOT_BASELINE_ID } from "../modules/learning/gain-gate.js";
import { configuredRoutes, defaultModelBindings } from "../modules/learning/model-roles.js";
import type { Registry } from "../modules/learning/registry.js";

const dirs: string[] = [];
function tempDir(prefix: string) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  while (dirs.length) {
    rmSync(dirs.pop()!, { recursive: true, force: true });
  }
});

describe("PG1-D: Unified Semantic Experiment Environment Equivalence across Continuation, Promotion & Adopted Revalidation", () => {
  let rt: ReturnType<typeof createRuntime>;
  let homeDir: string;
  let roomId: string;
  let builder: string;

  const reg = () => rt.modules.service("learning") as Registry;
  const call = (name: string, body: Record<string, unknown> = {}, actor = "user") =>
    rt.modules.call(actor, "keelbay_" + name, body) as Promise<any>;

  beforeEach(async () => {
    homeDir = tempDir("keelbay-pg1d-");
    vi.stubEnv("KEELBAY_HOME", homeDir);
    rt = createRuntime({
      native: () => [],
      hydrate: true,
    });
    await seedDemoRoom(rt);
    rt.persist();
    builder = "s_builder";
    roomId = "room_dev";
  });

  afterEach(() => {
    rt?.modules.close();
    rt?.store.close();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  async function restartRuntime() {
    rt.persist();
    rt.modules.close();
    rt.store.close();
    rt = createRuntime({
      native: () => [],
      hydrate: true,
    });
  }

  /**
   * Build the real production 2-batch (2x10 unseen + source + protection) candidate fixture
   * matching Codex's PG1-D verification matrix without mocking `.qualified`, `gainReport`,
   * `eligibility`, `adoption`, or `needsRevalidation`.
   */
  async function setupTwoBatchFixture(opts?: { dualProviders?: boolean; skillExecutionTools?: string[] }) {
    const bindings = opts?.dualProviders
      ? defaultModelBindings({ codex: true, antigravity: true })!
      : defaultModelBindings({ codex: false, antigravity: true })!;
    await call("learning_configure", {
      enabled: ["individual"],
      autoCapture: true,
      dailySteps: 400,
      idleSeconds: 1,
      paused: false,
      expectedRevision: 0,
      models: { bindings, dailyCalls: 200, perRoot: 50, timeoutSeconds: 30 },
    });

    const msg = await rt.bus.send({
      conversationId: roomId,
      target: { kind: "room", id: roomId },
      senderId: "user",
      text: "Always emit exact integer totals",
      idempotencyKey: "pg1d-msg",
    });
    const sr = (await call("search", { roomId, query: "", limit: 30 })) as any;
    const msgRow = sr.matches.find((m: any) => m.messageId === msg.message.id);
    const sel = {
      refs: [msgRow.ref],
      source: roomId,
      recipient: builder,
      allowLearning: true,
      objective: "PG1-D env equivalence test",
    };
    const { preview } = (await call("context_preview", sel)) as any;
    const grant = (await call("context_grant", {
      selection: sel,
      preview,
      idempotencyKey: "pg1d-grant",
    })) as any;

    const mkBatchSet = (batchNum: number, unseenStart: number) =>
      reg().curator.replay.sets.freezeAuto({
        actor: builder,
        room: roomId,
        salt: `pg1d-batch-${batchNum}`,
        cases: [
          {
            sourceId: "pg1d-src-0",
            partition: "source",
            sample: { family: "pg1d-src", task: "Source sum task", expected: "OK" },
          },
          {
            sourceId: "pg1d-prot-0",
            specimenKey: "pg1d-prot-0",
            partition: "protection",
            sample: { family: "pg1d-prot", task: "Protection invariant task", expected: "OK" },
          },
          ...Array.from({ length: 10 }, (_, k) => ({
            sourceId: `pg1d-uns-${unseenStart + k}`,
            specimenKey: `pg1d-uns-${unseenStart + k}`,
            partition: "unseen" as const,
            sample: { family: "pg1d-unseen", task: `Unseen defect task ${unseenStart + k}`, expected: "OK" },
          })),
        ],
      });

    const set1 = mkBatchSet(1, 0);
    const set2 = mkBatchSet(2, 10);

    let candId = "";
    let candHash = "";
    rt.store.command(rt.bus, (tx) => {
      const isSkill = Boolean(opts?.skillExecutionTools?.length);
      const v = reg().propose(
        tx,
        "individual",
        { grants: [grant.id], topic: isSkill ? "PG1-D Skill" : "PG1-D PB", scope: { kind: "room", id: roomId } },
        isSkill ? "skill" : "playbook",
        JSON.stringify(
          isSkill
            ? {
                kind: "skill",
                instructions: "Return exact integer totals using audit_probe.",
                applies: "Totals",
                excludes: "Chat",
                references: [{ title: "Ref", body: "Totals specification." }],
                execution: opts!.skillExecutionTools,
                rules: [{ id: "r1", principle: "Emit OK", except: "None", verify: "Exact match", stop: "Empty" }],
              }
            : {
                kind: "playbook",
                instructions: "Return exact integer totals.",
                applies: "Totals",
                excludes: "Chat",
                rules: [{ id: "r1", principle: "Emit OK", except: "None", verify: "Exact match", stop: "Empty" }],
              },
        ),
        { study: "study-pg1d" },
      );
      candId = v.id;
      candHash = v.hash;
      reg().curator.replay.sets.bind(tx, set1.id, "study-pg1d");
      const akRow = {
        refs: ["assess_conv", roomId, "conv-pg1d", builder, grant.id],
        root: "pg1d-src-root",
        originals: [{ task: "Source sum task" }],
        decision: {
          hard: 1,
          align: 0,
          eff: 0,
          proc: 0,
          cause: "practice",
          mechanism: "pg1d_sum_mech",
          finding: "Missing exact integer total check.",
        },
      };
      rt.store.putRecord(tx, "curator.loss", "ak1", akRow);
      put(tx, rt.store.records<any>("curator.loss"), "ak1", akRow);
      const jobObj = {
        id: "job-study-pg1d",
        mode: "individual",
        purpose: "learning_study",
        refs: ["study", "", set1.id, "ak1"],
        cursor: 0,
        steps: 1,
        startEpoch: 1,
        provider: "isolated-model",
        account: "native",
        createdAt: new Date().toISOString(),
        state: "finished",
        model: {
          mode: "individual",
          role: "learning_study",
          refs: ["study", "", set1.id, "ak1"],
          key: "study-pg1d",
          root: "r",
          route: bindings.learning_study!,
          revision: 1,
          inputHash: "h",
          authorization: "a",
          charge: "recorded",
        },
      };
      rt.store.putRecord(tx, "learning.jobs", jobObj.id, jobObj);
      put(tx, rt.store.records<any>("learning.jobs"), jobObj.id, jobObj);
    });

    const keys = new Set<string>();
    const bindControlledPreconditions = () => {
      vi.spyOn(reg().curator.research, "reviewed").mockReturnValue(true);
      vi.spyOn(reg().curator.research, "retained").mockReturnValue(true);
      const cal = reg().curator.calibration;
      const realCal = cal.report.bind(cal);
      vi.spyOn(cal, "report").mockImplementation((...args) => ({ ...realCal(...args), qualified: true }));
      const realByKey = reg().runtime.byKey.bind(reg().runtime);
      vi.spyOn(reg().runtime, "byKey").mockImplementation((k: string) =>
        keys.has(k) ? ({ model: { receipt: { session: "fixture-" + k } } } as any) : realByKey(k),
      );
    };
    bindControlledPreconditions();

    const driveTicket = async (ticketId: string) => {
      const rep = (await call("replay_report", { ticket: ticketId })) as any;
      const setObj = reg().curator.replay.sets.get(rep.ticket.set);
      const execSteps = rep.steps.filter((s: any) => s.choice === "base" || s.choice === "candidate");
      const voteSteps = rep.steps.filter((s: any) => s.choice === "forward" || s.choice === "reverse");
      for (const s of execSteps) {
        const slot = setObj.cases[s.index]!;
        const req = reg().curator.replay.stepRequest(ticketId, s.step);
        keys.add(req.key);
        const step = reg().curator.replay.prepare(req);
        const resVal = s.choice === "candidate" || slot.partition === "protection" ? "OK" : "WRONG";
        const acceptMeta = opts?.skillExecutionTools?.length
          ? { durationMs: 1, readRefs: [`skill/${candId}`] }
          : undefined;
        rt.store.command(rt.bus, (tx) =>
          step.accept(JSON.stringify({ result: resVal, basis: "verified" }), tx, undefined, acceptMeta),
        );
      }
      for (const s of voteSteps) {
        const slot = setObj.cases[s.index]!;
        const req = reg().curator.replay.stepRequest(ticketId, s.step);
        keys.add(req.key);
        const step = reg().curator.replay.prepare(req);
        const winner = slot.partition === "protection" ? "tie" : s.choice === "reverse" ? "A" : "B";
        rt.store.command(rt.bus, (tx) =>
          step.accept(JSON.stringify({ winner, basis: "exact match", quote: "task" }), tx),
        );
      }
    };

    const configure = async (overrides?: {
      idleSeconds?: number;
      replay_execution?: { provider: "codex" | "antigravity"; model: string; effort: "medium" | "high" };
      replay_judge?: { provider: "codex" | "antigravity"; model: string; effort: "medium" | "high" };
    }) => {
      const cur = reg().runtime.policy;
      const nextBindings = {
        ...cur.models!.bindings,
        ...(overrides?.replay_execution ? { replay_execution: overrides.replay_execution } : {}),
        ...(overrides?.replay_judge ? { replay_judge: overrides.replay_judge } : {}),
      };
      await call("learning_configure", {
        enabled: ["individual"],
        autoCapture: true,
        dailySteps: 400,
        idleSeconds: overrides?.idleSeconds ?? cur.idleSeconds,
        paused: false,
        expectedRevision: cur.revision,
        models: { bindings: nextBindings, dailyCalls: 200, perRoot: 50, timeoutSeconds: 30 },
      });
    };

    const adoptCandidate = async (overridePin?: { assetId: string; revision: number; id: string; hash: string }) => {
      const row = overridePin ?? (await call("learning_overview")).versions.find((x: any) => x.id === candId);
      return call("asset_decide", {
        assetId: row.assetId,
        expectedRevision: row.revision,
        version: row.id,
        hash: row.hash,
        action: "adopt",
        reason: "PG1-D verification",
      });
    };

    const batch1 = (await call("replay_begin", {
      version: candId,
      hash: candHash,
      set: set1.id,
      repeats: 2,
    })) as any;
    await driveTicket(batch1.id);

    return {
      bindings,
      grant,
      set1,
      set2,
      candId,
      candHash,
      batch1,
      driveTicket,
      configure,
      adoptCandidate,
      bindControlledPreconditions,
    };
  }

  it.each(["normal", "reconfirm-before", "idle-before", "member-before"] as const)(
    "Window 1 (between tickets) · no-semantic-change (%s): policy_epoch still bumps for cache invalidation, yet env matches and continuation + adoption succeed",
    async (scenario) => {
      const fx = await setupTwoBatchFixture();
      const epochBefore = rt.store.provenance.epoch;
      const manifestBefore = reg().curator.calibration.activeManifest();
      expect(reg().curator.replay.currentEnvFingerprint()).toBe(fx.batch1.envFingerprint);

      if (scenario === "reconfirm-before") await fx.configure();
      if (scenario === "idle-before") await fx.configure({ idleSeconds: 2 });
      if (scenario === "member-before") {
        await rt.bus.leaveRoom({ conversationId: roomId, participantId: "p_reviewer" });
      }

      if (scenario !== "normal") {
        // Prove provenance.ts policy_epoch trigger was NOT weakened!
        expect(rt.store.provenance.epoch).toBeGreaterThan(epochBefore);
      }
      expect(reg().curator.calibration.activeManifest()).toBe(manifestBefore);
      expect(reg().curator.replay.currentEnvFingerprint()).toBe(fx.batch1.envFingerprint);

      const batch2 = (await call("replay_begin", {
        version: fx.candId,
        hash: fx.candHash,
        set: fx.set2.id,
        repeats: 2,
        continuation: true,
      })) as any;
      expect(batch2.envFingerprint).toBe(fx.batch1.envFingerprint);
      await fx.driveTicket(batch2.id);

      const gain = (await call("learning_gain_report", {
        actor: builder,
        versionId: fx.candId,
        candidateVersionHash: fx.candHash,
        baselineVersionId: ROOT_BASELINE_ID,
        envFingerprint: fx.batch1.envFingerprint,
        aggregate: "cumulative_version",
        spec: "standard",
      })) as any;
      expect(gain.verdict.verdict).toBe("proven");

      const v = reg().version(fx.candId)!;
      const overviewRow = (await call("learning_overview")).versions.find((x: any) => x.id === fx.candId);
      expect(overviewRow.qualified).toBe(true);
      expect(reg().curator.replay.summary(v)?.qualified).toBe(true);

      const adopted = await fx.adoptCandidate();
      expect(adopted.status).toBe("current");
      expect(reg().status(v)).toBe("current");
      expect(reg().usable(v)).toBe(true);
    },
  );

  it.each(["model-before", "revoke-before", "beneficiary-rebind-before"] as const)(
    "Window 1 (between tickets) · substantive change (%s): rejects continuation while preserving batch1 as historical evidence",
    async (scenario) => {
      const fx = await setupTwoBatchFixture();
      if (scenario === "model-before") {
        await fx.configure({ replay_execution: { provider: "codex", model: "gpt-5.4-mini", effort: "high" } });
        expect(reg().curator.replay.currentEnvFingerprint()).not.toBe(fx.batch1.envFingerprint);
      } else if (scenario === "revoke-before") {
        await call("context_revoke", { grantId: fx.grant.id });
      } else if (scenario === "beneficiary-rebind-before") {
        rt.bus.rebindSession({ sessionId: builder, nativeIdentity: "native-builder-rebound" });
      }

      const expectedErr =
        scenario === "revoke-before" || scenario === "beneficiary-rebind-before"
          ? /independent_review_required/
          : /continuation_identity_mismatch/;
      expect(() =>
        call("replay_begin", {
          version: fx.candId,
          hash: fx.candHash,
          set: fx.set2.id,
          repeats: 2,
          continuation: true,
        }),
      ).toThrow(expectedErr);

      // Prior ticket remains preserved as read-only historical evidence when unrevoked.
      if (scenario === "model-before") {
        const hist = (await call("learning_gain_report", {
          actor: builder,
          versionId: fx.candId,
          candidateVersionHash: fx.candHash,
          baselineVersionId: ROOT_BASELINE_ID,
          envFingerprint: fx.batch1.envFingerprint,
          aggregate: "cumulative_version",
          spec: "standard",
        })) as any;
        expect(hist.improvementHoldoutCount).toBe(10);
      }
    },
  );

  it("Window 1 (between tickets) · beneficiary communication disabled blocks continuation, restoring it permits continuation", async () => {
    const fx = await setupTwoBatchFixture();
    await rt.bus.setCommunicationEnabled(builder, false);
    expect(() =>
      call("replay_begin", {
        version: fx.candId,
        hash: fx.candHash,
        set: fx.set2.id,
        repeats: 2,
        continuation: true,
      }),
    ).toThrow(/replay_set_required|continuation_identity_mismatch/);

    await rt.bus.setCommunicationEnabled(builder, true);
    const batch2 = (await call("replay_begin", {
      version: fx.candId,
      hash: fx.candHash,
      set: fx.set2.id,
      repeats: 2,
      continuation: true,
    })) as any;
    expect(batch2.envFingerprint).toBe(fx.batch1.envFingerprint);
    await fx.driveTicket(batch2.id);
    const adopted = await fx.adoptCandidate();
    expect(adopted.status).toBe("current");
    expect(reg().usable(reg().version(fx.candId)!)).toBe(true);
  });

  it.each(["normal", "reconfirm-after", "idle-after", "member-after"] as const)(
    "Window 2 (pre-adoption) · no-semantic-change (%s): stays consistent with continuation and allows promotion",
    async (scenario) => {
      const fx = await setupTwoBatchFixture();
      const batch2 = (await call("replay_begin", {
        version: fx.candId,
        hash: fx.candHash,
        set: fx.set2.id,
        repeats: 2,
        continuation: true,
      })) as any;
      await fx.driveTicket(batch2.id);

      const epochBefore = rt.store.provenance.epoch;
      if (scenario === "reconfirm-after") await fx.configure();
      if (scenario === "idle-after") await fx.configure({ idleSeconds: 2 });
      if (scenario === "member-after") {
        await rt.bus.leaveRoom({ conversationId: roomId, participantId: "p_reviewer" });
      }
      if (scenario !== "normal") expect(rt.store.provenance.epoch).toBeGreaterThan(epochBefore);
      expect(reg().curator.replay.currentEnvFingerprint()).toBe(fx.batch1.envFingerprint);

      const v = reg().version(fx.candId)!;
      const overviewRow = (await call("learning_overview")).versions.find((x: any) => x.id === fx.candId);
      expect(overviewRow.qualified).toBe(true);
      expect(reg().curator.replay.summary(v)?.qualified).toBe(true);
      const adopted = await fx.adoptCandidate();
      expect(adopted.status).toBe("current");
      expect(reg().usable(v)).toBe(true);
    },
  );

  it.each([
    "revoke-after",
    "model-after",
    "legacy-route-same-manifest-after",
    "beneficiary-rebind-after",
    "beneficiary-leave-rejoin-after",
  ] as const)(
    "Window 2 (pre-adoption) · substantive drift or revocation (%s): unified rule blocks promotion",
    async (scenario) => {
      const fx = await setupTwoBatchFixture({
        dualProviders: scenario === "legacy-route-same-manifest-after",
      });
      const batch2 = (await call("replay_begin", {
        version: fx.candId,
        hash: fx.candHash,
        set: fx.set2.id,
        repeats: 2,
        continuation: true,
      })) as any;
      await fx.driveTicket(batch2.id);

      const prePin = (await call("learning_overview")).versions.find((x: any) => x.id === fx.candId);
      const manifestBefore = reg().curator.calibration.activeManifest();

      if (scenario === "revoke-after") {
        await call("context_revoke", { grantId: fx.grant.id });
      } else if (scenario === "model-after") {
        await fx.configure({ replay_execution: { provider: "codex", model: "gpt-5.4-mini", effort: "high" } });
        expect(reg().curator.calibration.activeManifest()).not.toBe(manifestBefore);
      } else if (scenario === "legacy-route-same-manifest-after") {
        // Switches legacyTerra -> legacyPeer at calibration epoch 0: activeManifest stays IDENTICAL,
        // yet unified semantic environment equivalence STILL catches `host_changed`!
        const antigravityExec = configuredRoutes().replay_execution.find((r) => r.provider === "antigravity")!;
        await fx.configure({ replay_execution: antigravityExec });
        expect(reg().curator.calibration.activeManifest()).toBe(manifestBefore);
        expect(reg().curator.replay.currentEnvFingerprint()).not.toBe(fx.batch1.envFingerprint);
      } else if (scenario === "beneficiary-rebind-after") {
        rt.bus.rebindSession({ sessionId: builder, nativeIdentity: "native-builder-v2" });
      } else if (scenario === "beneficiary-leave-rejoin-after") {
        await rt.bus.leaveRoom({ conversationId: roomId, participantId: "p_builder" });
        await rt.bus.joinRoom({ conversationId: roomId, participantId: "p_builder" });
      }

      const v = reg().version(fx.candId)!;
      const overviewRow = (await call("learning_overview")).versions.find((x: any) => x.id === fx.candId);
      expect(overviewRow.qualified).toBe(false);
      expect(reg().curator.replay.summary(v)?.qualified).toBe(false);

      const expectedErr =
        scenario === "revoke-after" ||
        scenario === "beneficiary-leave-rejoin-after" ||
        scenario === "beneficiary-rebind-after"
          ? /support_unavailable/
          : /unqualified_candidate/;
      await expect(fx.adoptCandidate(prePin)).rejects.toThrow(expectedErr);
      expect(reg().status(v)).toBe("candidate");
      expect(reg().usable(v)).toBe(false);
    },
  );

  it("Window 3 (post-adoption) · zero false positive at adoption & no-semantic changes, accurate needsRevalidation on model/judge/calibration/permission drift, recovery & restart persistence", async () => {
    const fx = await setupTwoBatchFixture();
    const batch2 = (await call("replay_begin", {
      version: fx.candId,
      hash: fx.candHash,
      set: fx.set2.id,
      repeats: 2,
      continuation: true,
    })) as any;
    await fx.driveTicket(batch2.id);

    const epochBeforeAdopt = rt.store.provenance.epoch;
    const adopted = await fx.adoptCandidate();
    expect(adopted.status).toBe("current");
    // Normal adoption bumps policy_epoch (learning.assets write) — MUST NOT cause false-positive drift!
    expect(rt.store.provenance.epoch).toBeGreaterThan(epochBeforeAdopt);

    const v = reg().version(fx.candId)!;
    const snap = reg().admissionSnapshot(fx.candId);
    expect(snap?.envFingerprint).toBe(fx.batch1.envFingerprint);
    expect(snap?.envSnapshot?.fingerprint).toBe(fx.batch1.envFingerprint);
    expect(snap?.authPostureFingerprint).toBeTruthy();

    const inspectOverview = async () => {
      const row = (await call("learning_overview")).versions.find((x: any) => x.id === fx.candId);
      return {
        status: row.status,
        qualified: row.qualified,
        active: row.active,
        needs: row.needsRevalidation,
        snapEnv: row.admissionSnapshot?.envFingerprint,
      };
    };

    // 1) Immediately after adoption (policy_epoch 7 -> 8): zero false-positive needsRevalidation!
    expect(reg().curator.replay.currentEnvFingerprint()).toBe(fx.batch1.envFingerprint);
    expect(reg().usable(v)).toBe(true);
    expect(reg().needsRevalidation(v)).toEqual({ needed: false, reasons: [] });
    expect(await inspectOverview()).toEqual({
      status: "current",
      qualified: true,
      active: true,
      needs: { needed: false, reasons: [] },
      snapEnv: fx.batch1.envFingerprint,
    });

    // 2) No-semantic-change config re-save, idleSeconds 1->2, and non-beneficiary room departure: zero false positives!
    await fx.configure();
    await fx.configure({ idleSeconds: 2 });
    await rt.bus.leaveRoom({ conversationId: roomId, participantId: "p_reviewer" });
    expect(reg().usable(v)).toBe(true);
    expect(reg().needsRevalidation(v)).toEqual({ needed: false, reasons: [] });
    expect((await inspectOverview()).needs).toEqual({ needed: false, reasons: [] });

    // 3) Execution host/model swap (Antigravity -> Codex Terra): stays current/active/usable AND flags needsRevalidation!
    const origExec = fx.bindings.replay_execution!;
    const origJudge = fx.bindings.replay_judge!;
    await fx.configure({ replay_execution: { provider: "codex", model: "gpt-5.4-mini", effort: "high" } });
    expect(reg().status(v)).toBe("current");
    expect(reg().usable(v)).toBe(true);
    const afterHostSwap = await inspectOverview();
    expect(afterHostSwap.status).toBe("current");
    expect(afterHostSwap.active).toBe(true);
    expect(afterHostSwap.qualified).toBe(true);
    expect(afterHostSwap.needs.needed).toBe(true);
    expect(afterHostSwap.needs.reasons).toContain("host_changed");
    expect(afterHostSwap.needs.reasons).toContain("calibration_changed");
    expect(reg().needsRevalidation(v)).toEqual(afterHostSwap.needs);

    // 4) Daemon restart persistence: reloaded AdmissionSnapshot & policy MUST keep identical status + needsRevalidation!
    await restartRuntime();
    fx.bindControlledPreconditions();
    const vRestarted = reg().version(fx.candId)!;
    expect(reg().admissionSnapshot(fx.candId)?.envFingerprint).toBe(fx.batch1.envFingerprint);
    expect(reg().status(vRestarted)).toBe("current");
    expect(reg().usable(vRestarted)).toBe(true);
    const afterRestart = await inspectOverview();
    expect(afterRestart.active).toBe(true);
    expect(afterRestart.qualified).toBe(true);
    expect(afterRestart.needs.needed).toBe(true);
    expect(afterRestart.needs.reasons).toContain("host_changed");
    expect(afterRestart.needs.reasons).toContain("calibration_changed");

    // 5) Restoring original execution route clears model/host drift cleanly!
    await fx.configure({ replay_execution: origExec, replay_judge: origJudge });
    expect(reg().needsRevalidation(vRestarted)).toEqual({ needed: false, reasons: [] });
    expect((await inspectOverview()).needs).toEqual({ needed: false, reasons: [] });

    // 6) Judge route swap flags `judge_changed`, then restore clears it!
    const altJudge = configuredRoutes().replay_judge.find((r) => r.model !== origJudge.model)!;
    await fx.configure({ replay_judge: altJudge });
    expect(reg().usable(vRestarted)).toBe(true);
    expect(reg().needsRevalidation(vRestarted).needed).toBe(true);
    expect(reg().needsRevalidation(vRestarted).reasons).toContain("judge_changed");
    await fx.configure({ replay_judge: origJudge });
    expect(reg().needsRevalidation(vRestarted)).toEqual({ needed: false, reasons: [] });

    // 7) Beneficiary communication disabled -> immediately unusable & permission_drifted; restoring -> usable & clean!
    await rt.bus.setCommunicationEnabled(builder, false);
    expect(reg().usable(vRestarted)).toBe(false);
    expect(reg().needsRevalidation(vRestarted).needed).toBe(true);
    expect(reg().needsRevalidation(vRestarted).reasons).toContain("permission_drifted");
    await rt.bus.setCommunicationEnabled(builder, true);
    expect(reg().usable(vRestarted)).toBe(true);
    expect(reg().needsRevalidation(vRestarted)).toEqual({ needed: false, reasons: [] });

    // 8) Calibration recalibration (epoch 0 -> 1) flags `calibration_changed` while remaining active/usable!
    reg().curator.calibration.recalibrate("pg1d_recal");
    expect(reg().usable(vRestarted)).toBe(true);
    expect(reg().needsRevalidation(vRestarted)).toEqual({ needed: true, reasons: ["calibration_changed"] });

    // 9) Direct grant revocation immediately deactivates (`active=false`, `qualified=false`, `usable=false`)!
    await call("context_revoke", { grantId: fx.grant.id });
    expect(reg().supported(vRestarted)).toBe(false);
    expect(reg().usable(vRestarted)).toBe(false);
    const afterRevoke = await inspectOverview();
    expect(afterRevoke.active).toBe(false);
    expect(afterRevoke.qualified).toBe(false);
  });

  it("Window 3 (post-adoption) · beneficiary leave & rejoin stays fail-closed (membershipEpoch incremented) and legacy pre-v5 AdmissionSnapshot stays backward-compatible", async () => {
    const fx = await setupTwoBatchFixture();
    const batch2 = (await call("replay_begin", {
      version: fx.candId,
      hash: fx.candHash,
      set: fx.set2.id,
      repeats: 2,
      continuation: true,
    })) as any;
    await fx.driveTicket(batch2.id);
    await fx.adoptCandidate();

    // Simulate a legacy pre-v5 AdmissionSnapshot on disk (omits envFingerprint/envSnapshot/authPosture, keeps calibrationManifest).
    const existingSnap = reg().admissionSnapshot(fx.candId)!;
    const { envFingerprint: _e, envSnapshot: _es, authPostureFingerprint: _apf, authPosture: _ap, ...legacySnap } = existingSnap;
    rt.store.command(rt.bus, (tx) => {
      rt.store.putRecord(tx, "curator.admissions", fx.candId, legacySnap);
      put(tx, rt.store.records<any>("curator.admissions"), fx.candId, legacySnap);
    });
    await restartRuntime();
    fx.bindControlledPreconditions();

    const vLegacy = reg().version(fx.candId)!;
    // Unchanged environment with legacy snapshot: ZERO false positives!
    expect(reg().usable(vLegacy)).toBe(true);
    expect(reg().needsRevalidation(vLegacy)).toEqual({ needed: false, reasons: [] });

    // Model swap with legacy snapshot: STILL detected via ticket.route + calibrationManifest!
    await fx.configure({ replay_execution: { provider: "codex", model: "gpt-5.4-mini", effort: "high" } });
    expect(reg().usable(vLegacy)).toBe(true);
    const legacyDrift = reg().needsRevalidation(vLegacy);
    expect(legacyDrift.needed).toBe(true);
    expect(legacyDrift.reasons).toContain("host_changed");
    expect(legacyDrift.reasons).toContain("calibration_changed");

    // Beneficiary leaves & rejoins room: membershipEpoch bumps 1 -> 2, MUST stay fail-closed!
    await rt.bus.leaveRoom({ conversationId: roomId, participantId: "p_builder" });
    expect(reg().usable(vLegacy)).toBe(false);
    await rt.bus.joinRoom({ conversationId: roomId, participantId: "p_builder" });
    expect(reg().supported(vLegacy)).toBe(false);
    expect(reg().usable(vLegacy)).toBe(false);
  });

  it("All 3 windows · non-revoking beneficiary room permission change & restoration behaves identically across continuation, pre-adoption, and post-adoption needsRevalidation", async () => {
    const fx = await setupTwoBatchFixture();
    const member = reg().host.member(roomId, builder)!;
    expect(member.historyScope).toBe("full");
    expect(member.permissions).toEqual(["read", "write"]);

    // Window 1 (between tickets): narrowing beneficiary permissions while keeping support live blocks continuation!
    member.permissions = ["read"];
    expect(reg().supported(reg().version(fx.candId)!)).toBe(true);
    expect(() =>
      call("replay_begin", {
        version: fx.candId,
        hash: fx.candHash,
        set: fx.set2.id,
        repeats: 2,
        continuation: true,
      }),
    ).toThrow(/continuation_identity_mismatch/);

    // Restore permissions -> continuation succeeds cleanly!
    member.permissions = ["read", "write"];
    const batch2 = (await call("replay_begin", {
      version: fx.candId,
      hash: fx.candHash,
      set: fx.set2.id,
      repeats: 2,
      continuation: true,
    })) as any;
    await fx.driveTicket(batch2.id);

    // Window 2 (pre-adoption): narrowing beneficiary historyScope ("full" -> "since_join") blocks promotion via same rule!
    const prePin = (await call("learning_overview")).versions.find((x: any) => x.id === fx.candId);
    member.historyScope = "since_join";
    const v = reg().version(fx.candId)!;
    expect(reg().supported(v)).toBe(true);
    expect((await call("learning_overview")).versions.find((x: any) => x.id === fx.candId).qualified).toBe(false);
    expect(reg().curator.replay.summary(v)?.qualified).toBe(false);
    await expect(fx.adoptCandidate(prePin)).rejects.toThrow(/unqualified_candidate/);

    // Restore historyScope -> promotion succeeds cleanly!
    member.historyScope = "full";
    expect((await fx.adoptCandidate()).status).toBe("current");
    expect(reg().needsRevalidation(v)).toEqual({ needed: false, reasons: [] });

    // Window 3 (post-adoption): narrowing beneficiary historyScope keeps adopted asset active/usable AND flags permission_drifted!
    member.historyScope = "since_join";
    expect(reg().usable(v)).toBe(true);
    expect(reg().needsRevalidation(v)).toEqual({ needed: true, reasons: ["permission_drifted"] });
    const rowDrifted = (await call("learning_overview")).versions.find((x: any) => x.id === fx.candId);
    expect(rowDrifted.active).toBe(true);
    expect(rowDrifted.qualified).toBe(true);
    expect(rowDrifted.needsRevalidation).toEqual({ needed: true, reasons: ["permission_drifted"] });

    // Restore historyScope -> clears revalidation advisory cleanly!
    member.historyScope = "full";
    expect(reg().needsRevalidation(v)).toEqual({ needed: false, reasons: [] });
  });

  it.each(["same", "shape", "readonly", "extra", "projected", "remove"] as const)(
    "Tool contract boundary (consumed skill tool · %s): catches shape/readonly/projected/remove drift while ignoring unrelated extra tools",
    async (scenario) => {
      const mount = (next = false) => {
        rt.modules.mount({
          name: "probe",
          install(h) {
            const shape =
              next && scenario === "shape"
                ? z.strictObject({ items: z.array(z.number()) })
                : z.strictObject({ count: z.number() });
            h.tool(
              "audit_probe",
              "Audit probe",
              shape,
              !(next && scenario === "readonly"),
              () => 42,
              undefined,
              next && scenario === "projected"
                ? (_s, _audience) => z.strictObject({ entry: z.string() })
                : undefined,
            );
            if (next && scenario === "extra") {
              h.tool("extra_probe", "Unrelated extra tool", z.strictObject({}), true, () => 42);
            }
          },
        });
      };
      mount(false);
      const fx = await setupTwoBatchFixture({ skillExecutionTools: ["audit_probe"] });
      const batch2 = (await call("replay_begin", {
        version: fx.candId,
        hash: fx.candHash,
        set: fx.set2.id,
        repeats: 2,
        continuation: true,
      })) as any;
      await fx.driveTicket(batch2.id);

      const v = reg().version(fx.candId)!;
      const prePin = (await call("learning_overview")).versions.find((x: any) => x.id === fx.candId);
      expect(prePin.qualified).toBe(true);

      rt.modules.remove("probe");
      if (scenario !== "remove") mount(true);

      const shouldStayEquivalent = scenario === "same" || scenario === "extra";
      const envNow = reg().curator.replay.currentExperimentEnvironment();
      const authNow = reg().curator.replay.versionAuthorizationPosture(v);
      // Global replay env only covers REPLAY_SUPPLIED_TOOLS, so unrelated or skill-only tools never disturb it.
      expect(envNow.toolCatalogDigest).toBe(fx.batch1.envSnapshot.toolCatalogDigest);
      expect(authNow.fingerprint === fx.batch1.authPosture.fingerprint).toBe(shouldStayEquivalent);

      const afterRow = (await call("learning_overview")).versions.find((x: any) => x.id === fx.candId);
      expect(afterRow.qualified).toBe(shouldStayEquivalent);
      expect(reg().curator.replay.summary(v)?.qualified).toBe(shouldStayEquivalent);

      if (shouldStayEquivalent) {
        expect((await fx.adoptCandidate(prePin)).status).toBe("current");
        expect(reg().needsRevalidation(v)).toEqual({ needed: false, reasons: [] });
      } else {
        await expect(fx.adoptCandidate(prePin)).rejects.toThrow(/unqualified_candidate/);
        expect(reg().status(v)).toBe("candidate");

        // Restore original contract -> adopt -> mutate again post-adoption -> needsRevalidation flags `tool_contract_changed`!
        rt.modules.remove("probe");
        mount(false);
        expect((await fx.adoptCandidate()).status).toBe("current");
        expect(reg().needsRevalidation(v)).toEqual({ needed: false, reasons: [] });

        rt.modules.remove("probe");
        if (scenario !== "remove") mount(true);
        expect(reg().usable(v)).toBe(true);
        expect(reg().needsRevalidation(v)).toEqual({ needed: true, reasons: ["tool_contract_changed"] });
      }
    },
  );

  it("Tool contract boundary (unrelated tools & replay-supplied keelbay_read): adding/removing/changing unrelated tools never blocks learning, while replay tool contract drift is detected", async () => {
    const mountUnrelated = (extra = false) => {
      rt.modules.mount({
        name: "unrelated_probe",
        install(h) {
          h.tool("audit_probe", "Unrelated probe", z.strictObject({ count: z.number() }), true, () => 42);
          if (extra) h.tool("extra_probe", "Extra probe", z.strictObject({}), true, () => 42);
        },
      });
    };
    mountUnrelated(false);
    const fx = await setupTwoBatchFixture();
    const batch2 = (await call("replay_begin", {
      version: fx.candId,
      hash: fx.candHash,
      set: fx.set2.id,
      repeats: 2,
      continuation: true,
    })) as any;
    await fx.driveTicket(batch2.id);

    const v = reg().version(fx.candId)!;
    // Adding an unrelated tool or removing unrelated_probe leaves env, toolCatalogDigest, authPosture, and qualification 100% invariant!
    rt.modules.remove("unrelated_probe");
    mountUnrelated(true);
    expect(reg().curator.replay.currentEnvFingerprint()).toBe(fx.batch1.envFingerprint);
    expect(reg().curator.replay.versionAuthorizationPosture(v).fingerprint).toBe(fx.batch1.authPosture.fingerprint);
    expect((await call("learning_overview")).versions.find((x: any) => x.id === fx.candId).qualified).toBe(true);

    rt.modules.remove("unrelated_probe");
    expect(reg().curator.replay.currentEnvFingerprint()).toBe(fx.batch1.envFingerprint);
    expect(reg().curator.replay.versionAuthorizationPosture(v).fingerprint).toBe(fx.batch1.authPosture.fingerprint);
    expect((await fx.adoptCandidate()).status).toBe("current");
    expect(reg().needsRevalidation(v)).toEqual({ needed: false, reasons: [] });

    // Mutating a replay-supplied tool contract (`keelbay_work_get` in REPLAY_SUPPLIED_TOOLS)
    // MUST immediately change toolCatalogDigest AND trigger `tool_contract_changed` on needsRevalidation!
    const digestBefore = reg().curator.replay.currentExperimentEnvironment().toolCatalogDigest;
    const prevWorkGet = reg().host.toolContractDigest("user", ["keelbay_work_get"]);
    rt.modules.remove("work");
    rt.modules.mount({
      name: "work_contract_override",
      install(h) {
        h.tool(
          "keelbay_work_get",
          "Altered keelbay_work_get",
          z.strictObject({ items: z.array(z.string()) }),
          false,
          () => ({}),
          undefined,
          (_s, _aud) => z.strictObject({ entry: z.string() }),
        );
      },
    });
    const digestAfter = reg().curator.replay.currentExperimentEnvironment().toolCatalogDigest;
    expect(digestAfter).not.toBe(digestBefore);
    expect(reg().host.toolContractDigest("user", ["keelbay_work_get"])).not.toBe(prevWorkGet);
    expect(reg().usable(v)).toBe(true);
    expect(reg().needsRevalidation(v)).toEqual({ needed: true, reasons: ["tool_contract_changed"] });
    const eq = reg().curator.replay.compareRecordedEnvironment(
      { envSnapshot: fx.batch1.envSnapshot, envFingerprint: fx.batch1.envFingerprint },
      { env: reg().curator.replay.currentExperimentEnvironment() },
    );
    expect(eq.equivalent).toBe(false);
    expect(eq.reasons).toContain("tool_contract_changed");
  });

  it("In-ticket step boundaries (pg1d-ticket-0506): pre-dispatch drift, queued-before-tick drift, in-flight drift+restore (preserves charge/exposure, zero wash/silent-retry), post-completion drift+restore (preserves valid evidence), and unrelated mid-ticket changes", async () => {
    const waitJobSettled = async (jobId: string) => {
      const runtime = reg().runtime;
      for (let i = 0; i < 250; i++) {
        const st = runtime.job(jobId)?.state;
        if (st === "finished" || st === "failed" || st === "cancelled") return runtime.job(jobId)!;
        await new Promise((r) => setTimeout(r, 4));
      }
      return runtime.job(jobId)!;
    };

    // --- Sub-case A: Pre-dispatch drift, queued-before-tick drift, and in-flight drift+restore ---
    const fxA = await setupTwoBatchFixture();
    const b2A = (await call("replay_begin", {
      version: fxA.candId,
      hash: fxA.candHash,
      set: fxA.set2.id,
      repeats: 2,
      continuation: true,
    })) as any;
    const runtimeA = reg().runtime;
    runtimeA.setReadiness({ hosts: { codex: false, antigravity: true }, semantic: { ready: false } });
    const memberA = reg().host.member(roomId, builder)!;
    const stepsA = (await call("replay_report", { ticket: b2A.id })).steps as any[];
    const frozenA = reg().curator.replay.sets.get(b2A.set);
    const unseenCandStep = stepsA.find(
      (s: any) => frozenA.cases[s.index]!.partition === "unseen" && s.choice === "candidate",
    )!;
    const baseStep = stepsA.find(
      (s: any) => frozenA.cases[s.index]!.partition === "unseen" && s.choice === "base",
    )!;

    let sentA = 0;
    let driftInFlight = false;
    (runtimeA as any).execute = async ({ route, authorize }: any) => {
      authorize("acct_pg1d_a");
      sentA++;
      if (driftInFlight) {
        // Drift happens AFTER authorize() sent to model, BEFORE settlement returns!
        memberA.permissions = ["read"];
      }
      return {
        ...route,
        session: `isolated-a-${sentA}`,
        turn: "t1",
        text: JSON.stringify({ result: "OK", basis: "verified" }),
        usage: { input: 20, output: 10 },
      };
    };

    // A1) Drift BEFORE preview -> immediately rejected with `replay_environment_changed`, 0 sent!
    memberA.permissions = ["read"];
    expect(() => call("replay_preview", { ticket: b2A.id, step: baseStep.step })).toThrow(/replay_environment_changed/);
    expect(sentA).toBe(0);
    memberA.permissions = ["read", "write"];

    // A2) Queued BEFORE tick -> drift before tick cancels with `authorization_changed` & `charge="not_sent"`, 0 sent!
    const pvQueued = await call("replay_preview", { ticket: b2A.id, step: baseStep.step });
    const jQueued = await call("replay_run", { ticket: b2A.id, step: baseStep.step, preview: pvQueued.preview, immediate: true });
    memberA.permissions = ["read"];
    rt.modules.lastForeground = Date.now();
    runtimeA.tick();
    const settledQueued = runtimeA.job(jQueued.id)!;
    expect(settledQueued.state).toBe("cancelled");
    expect(settledQueued.reason).toBe("authorization_changed");
    expect(settledQueued.model?.charge).toBe("not_sent");
    expect(sentA).toBe(0);
    memberA.permissions = ["read", "write"];

    // A3) In-flight drift AFTER authorize() -> settlement rejects, preserves real charge/receipt/exposure,
    //     writes ZERO replay/regression rows, and EVEN AFTER RESTORE refuses silent retry & blocks adoption!
    const pvFlight = await call("replay_preview", { ticket: b2A.id, step: unseenCandStep.step });
    const jFlight = await call("replay_run", {
      ticket: b2A.id,
      step: unseenCandStep.step,
      preview: pvFlight.preview,
      immediate: true,
    });
    driftInFlight = true;
    rt.modules.lastForeground = Date.now();
    runtimeA.tick();
    const settledFlight = await waitJobSettled(jFlight.id);
    driftInFlight = false;
    expect(sentA).toBe(1);
    expect(settledFlight.state).toBe("cancelled");
    expect(settledFlight.reason).toBe("authorization_changed");
    expect(settledFlight.rejection).toBe("replay_environment_changed");
    expect(settledFlight.model?.charge).toBe("recorded");
    expect(settledFlight.model?.receipt?.session).toBe("isolated-a-1");
    expect(reg().curator.replay.sets.get(b2A.set).exposed).toBe(true);
    const b2ARuns = [...rt.store.records<any>("curator.regression_runs").values()].filter((r: any) => r.ticketId === b2A.id);
    expect(b2ARuns).toHaveLength(0);

    // Restore permissions -> MUST NOT silently re-send the cancelled step or allow promotion!
    memberA.permissions = ["read", "write"];
    const pvAfterRestore = await call("replay_preview", { ticket: b2A.id, step: unseenCandStep.step });
    const retryRes = await call("replay_run", {
      ticket: b2A.id,
      step: unseenCandStep.step,
      preview: pvAfterRestore.preview,
      immediate: true,
    });
    expect(retryRes.id).toBe(jFlight.id);
    expect(retryRes.state).toBe("cancelled");
    expect((await call("learning_overview")).versions.find((x: any) => x.id === fxA.candId).qualified).toBe(false);
    await expect(fxA.adoptCandidate()).rejects.toThrow(/unqualified_candidate/);

    // --- Sub-case B: Positive control — unrelated changes mid-ticket + drift ONLY AFTER completion & restore ---
    await restartRuntime();
    rt.modules.close();
    rt.store.close();
    homeDir = tempDir("keelbay-pg1d-pos-");
    vi.stubEnv("KEELBAY_HOME", homeDir);
    rt = createRuntime({ native: () => [], hydrate: true });
    await seedDemoRoom(rt);
    rt.persist();

    const fxB = await setupTwoBatchFixture();
    const b2B = (await call("replay_begin", {
      version: fxB.candId,
      hash: fxB.candHash,
      set: fxB.set2.id,
      repeats: 2,
      continuation: true,
    })) as any;
    const runtimeB = reg().runtime;
    runtimeB.setReadiness({ hosts: { codex: false, antigravity: true }, semantic: { ready: false } });
    const memberB = reg().host.member(roomId, builder)!;
    const stepsB = (await call("replay_report", { ticket: b2B.id })).steps as any[];
    const frozenB = reg().curator.replay.sets.get(b2B.set);

    let sentB = 0;
    let nextOutputB = "";
    (runtimeB as any).execute = async ({ route, authorize }: any) => {
      authorize("acct_pg1d_b");
      sentB++;
      return {
        ...route,
        session: `isolated-b-${sentB}`,
        turn: "t1",
        text: nextOutputB,
        usage: { input: 20, output: 10 },
      };
    };

    // Execute ALL 96 steps through real replay_preview -> replay_run -> tick() while applying unrelated mid-ticket changes
    // (adding/removing unrelated tool, non-beneficiary leaving room, idleSeconds 1->2): 0 steps drifted!
    for (let idx = 0; idx < stepsB.length; idx++) {
      const row = stepsB[idx]!;
      if (idx === 0) {
        rt.modules.mount({
          name: "unrelated_mid_ticket",
          install(h) {
            h.tool("unrelated_probe", "Unrelated", z.strictObject({ x: z.number() }), true, () => 1);
          },
        });
      }
      if (idx === 1) {
        await rt.bus.leaveRoom({ conversationId: roomId, participantId: "p_reviewer" });
      }
      if (idx === 2) {
        await fxB.configure({ idleSeconds: 2 });
        rt.modules.remove("unrelated_mid_ticket");
      }
      const prot = frozenB.cases[row.index]!.partition === "protection";
      nextOutputB =
        row.choice === "base" || row.choice === "candidate"
          ? JSON.stringify({ result: row.choice === "candidate" || prot ? "OK" : "WRONG", basis: "verified" })
          : JSON.stringify({ winner: prot ? "tie" : row.choice === "reverse" ? "A" : "B", basis: "exact match", quote: "task" });
      const pv = await call("replay_preview", { ticket: b2B.id, step: row.step });
      const j = await call("replay_run", { ticket: b2B.id, step: row.step, preview: pv.preview, immediate: true });
      rt.modules.lastForeground = Date.now();
      runtimeB.tick();
      const done = await waitJobSettled(j.id);
      expect(done.state).toBe("finished");
    }
    expect(sentB).toBe(stepsB.length);

    // Drift ONLY AFTER all 96 steps validly finished -> blocked while drifted, then restored -> valid evidence preserved & adopts!
    const prePinB = (await call("learning_overview")).versions.find((x: any) => x.id === fxB.candId);
    expect(prePinB.qualified).toBe(true);
    memberB.permissions = ["read"];
    expect((await call("learning_overview")).versions.find((x: any) => x.id === fxB.candId).qualified).toBe(false);
    await expect(fxB.adoptCandidate(prePinB)).rejects.toThrow(/unqualified_candidate/);

    memberB.permissions = ["read", "write"];
    expect((await call("learning_overview")).versions.find((x: any) => x.id === fxB.candId).qualified).toBe(true);
    expect((await fxB.adoptCandidate()).status).toBe("current");
    expect(reg().usable(reg().version(fxB.candId)!)).toBe(true);
  }, 60_000);
});
