import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { put } from "@keelbay/core";
import { MemoryBus, SqliteSnapshotStore } from "@keelbay/core/node";
import { createRuntime, seedDemoRoom } from "../runtime.js";
import { fingerprint } from "../modules/catalog.js";
import { Host } from "../modules/host.js";
import {
  agreementNeeded,
  canonicalCaseId,
  conservativeJudgeNoise,
  GAIN_SPEC,
  legacyV1CaseId,
  noiseTail,
  RegressionRegistry,
  ROOT_BASELINE_ID,
  SPEC,
  type JudgeNoise,
  type RegressionCase,
} from "../modules/learning/gain-gate.js";
import { evaluatePersistedStoppingPlan } from "../modules/learning/gain-stopping.js";
import { selectProtectionCases } from "../modules/learning/protection-selector.js";
import { replayEvaluatorPlugin } from "../modules/learning/replay.js";
import { executeNegativeGuard, sandboxNegativeGuardPlugin, type GuardManifest } from "../modules/learning/sandbox-guard.js";
import type { Registry } from "../modules/learning/registry.js";
import type { WorkService } from "../modules/work.js";
import { configuredRoutes, defaultModelBindings } from "../modules/learning/model-roles.js";
import { RetrievalIndex } from "../modules/retrieval.js";
import { serializeWithMcpBudget } from "../../../mcp/src/server.js";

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

describe("Regression Registry, Replay Stratification & Isolated Sandbox", () => {
  let rt: ReturnType<typeof createRuntime>;
  let homeDir: string;
  let roomId: string;
  let builder: string;
  let reviewer: string;

  const reg = () => rt.modules.service("learning") as Registry;
  const workSvc = () => rt.modules.service("work") as WorkService;
  const call = (name: string, body: Record<string, unknown> = {}, actor = "user") =>
    rt.modules.call(actor, "keelbay_" + name, body) as Promise<any>;

  beforeEach(async () => {
    homeDir = tempDir("keelbay-regression-");
    vi.stubEnv("KEELBAY_HOME", homeDir);
    rt = createRuntime({
      native: () => [],
      hydrate: true,
    });
    await seedDemoRoom(rt);
    rt.persist();
    builder = "s_builder";
    reviewer = "s_reviewer";
    roomId = "room_dev";
  });

  afterEach(() => {
    rt?.modules.close();
    rt?.store.close();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it("CE-P0-1 & CE-P0-2: regcase/v2 unifies praised/went_well identity, Ticket.cohortMap enforces family consistency, and hard regressions never mask as inconclusive", () => {
    const regression = reg().curator.regression;

    // CE-P0-2: went_well -> praised AND praised -> went_well share ONE canonical regcase/v2 ID!
    let c1!: RegressionCase;
    let c1Upgraded!: RegressionCase;
    let c2!: RegressionCase;
    let c2Second!: RegressionCase;
    rt.store.tx.run((tx) => {
      c1 = regression.enrollCase(tx, {
        root: "root-praise-1",
        family: "builder:none",
        actor: builder,
        roomId,
        source: "went_well",
        task: "Clean verified financial report",
        ruleVersion: "v1",
      })!;
      c1Upgraded = regression.enrollCase(tx, {
        root: "root-praise-1",
        family: "builder:praised",
        actor: builder,
        roomId,
        source: "praised",
        task: "Clean verified financial report",
        ruleVersion: "v1",
      })!;
      c2 = regression.enrollCase(tx, {
        root: "root-praise-2",
        family: "builder:praised",
        actor: builder,
        roomId,
        source: "praised",
        task: "Owner praised clean SQL audit",
        ruleVersion: "v1",
      })!;
      c2Second = regression.enrollCase(tx, {
        root: "root-praise-2",
        family: "builder:none",
        actor: builder,
        roomId,
        source: "went_well",
        task: "Owner praised clean SQL audit",
        ruleVersion: "v1",
      })!;
    });
    expect(c1Upgraded.id).toBe(c1.id);
    expect(c1Upgraded.id).toBe(canonicalCaseId("root-praise-1", builder, "protection"));
    expect(c1Upgraded.praised).toBe(true);
    expect(c1Upgraded.statisticalFamilyKey).toBe("builder:none"); // Original family preserved!
    expect(c2Second.id).toBe(c2.id);
    expect(c2Second.praised).toBe(true);
    expect(regression.listCases({ actor: builder, protectionOnly: true })).toHaveLength(2);

    // CE-P0-1: Ticket.cohortMap fail-closed blocks family mismatch on write AND rejects hard regression cleanly.
    const fakeTicketId = "t-ce-p0-1";
    const cohortSpy = vi.spyOn(reg().curator.replay, "cohortMapForTicket").mockReturnValue({
      [c1.id]: {
        statisticalFamilyKey: "builder:none",
        partition: "protection",
        slotGrant: "auto:g1",
        root: "root-praise-1",
        tier: "standard",
        envFingerprint: "env-1",
      },
    });
    const casesSpy = vi.spyOn(reg().curator.replay, "holdoutCaseIdsForTicket").mockReturnValue([c1.id]);
    const metaSpy = vi.spyOn(reg().curator.replay, "ticketMeta").mockReturnValue({
      ticketId: fakeTicketId,
      setId: "set-1",
      protections: [],
      repeats: 2,
      envFingerprint: "env-1",
    });
    try {
      expect(() =>
        rt.store.tx.run((tx) => {
          regression.recordRun(tx, {
            ticketId: fakeTicketId,
            versionId: "v-cand-1",
            case: c1.id,
            family: "prot-fabricated-1234",
            arm: "parent",
            repeat: 1,
            hard: 1,
            soft: 0,
            forbidden: {},
          });
        }),
      ).toThrow(/cohort_mapping_mismatch/);

      // Writing with the authoritative frozen statisticalFamilyKey records consistent hard break -> rejected!
      rt.store.tx.run((tx) => {
        for (const repeat of [1, 2]) {
          regression.recordRun(tx, {
            ticketId: fakeTicketId,
            versionId: "v-cand-1",
            case: c1.id,
            family: "builder:none",
            arm: "parent",
            repeat,
            hard: 1,
            soft: 0,
            forbidden: {},
            deterministic: true,
          });
          regression.recordRun(tx, {
            ticketId: fakeTicketId,
            versionId: "v-cand-1",
            case: c1.id,
            family: "builder:none",
            arm: "candidate",
            repeat,
            hard: 0,
            soft: -1,
            forbidden: {},
            deterministic: true,
          });
        }
      });

      const rep = regression.gainReport({ actor: builder, ticketId: fakeTicketId, versionId: "v-cand-1" });
      expect(rep.verdict.verdict).toBe("rejected");
      expect(rep.integrity.status).toBe("ok");
      expect(rep.verdict.families[0]!.missing).toEqual([]);
      expect(rep.verdict.families[0]!.broken).toEqual([c1.id]);
    } finally {
      cohortSpy.mockRestore();
      casesSpy.mockRestore();
      metaSpy.mockRestore();
    }
  });

  it("CE-P0-3: legacy regcase/v1 mismatch triggers case-level hard-break backstop, blocks proven, and reconcile-regression.mjs is 100% read-only", async () => {
    const legacyDir = tempDir("keelbay-legacy-reconcile-");
    const dbPath = join(legacyDir, "keelbay.db");
    const bus = new MemoryBus();
    const store = new SqliteSnapshotStore(dbPath);
    const host = new Host(bus, store);
    bus.sessions.set("a", {
      id: "a",
      workspaceId: "ws",
      provider: "codex",
      harness: "cli",
      host: "local",
      nativeIdentity: "codex:a",
      displayName: "A",
      alias: "a",
      communicationEnabled: true,
      bindingEpoch: 1,
    });
    const registry = new RegressionRegistry(host);

    const legacyV1Id = legacyV1CaseId("root-legacy-1", "a", "went_well");
    const legacyV1Praise = legacyV1CaseId("root-legacy-1", "a", "praised");
    const legacyNonBreakId = legacyV1CaseId("root-legacy-2", "a", "open_defect");
    store.tx.run((tx) => {
      // Seed raw legacy v1 rows + mismatched family runs (simulating legacy schema v1 DB!)
      store.putRecord(tx, "curator.regression_cases", legacyV1Id, {
        id: legacyV1Id,
        root: "root-legacy-1",
        family: "a:none",
        actor: "a",
        roomId: "dm_a",
        source: "went_well",
        task: "Legacy protection task",
        ruleVersion: "v1",
        status: "active",
        at: "2026-12-01T00:00:00.000Z",
      });
      store.putRecord(tx, "curator.regression_cases", legacyV1Praise, {
        id: legacyV1Praise,
        root: "root-legacy-1",
        family: "a:praised",
        actor: "a",
        roomId: "dm_a",
        source: "praised",
        task: "Legacy protection task",
        ruleVersion: "v1",
        status: "active",
        at: "2026-12-02T00:00:00.000Z",
      });
      // Retired project starvation fixture
      store.putRecord(tx, "curator.regression_cases", "legacy-starved-1", {
        id: "legacy-starved-1",
        root: "root-starved-1",
        family: "a:none",
        actor: "a",
        roomId: "dm_a",
        projectId: "proj-starved",
        source: "went_well",
        task: "Starved project task",
        ruleVersion: "v1",
        status: "retired",
        retiredReason: "family_cap_40",
        at: "2026-12-01T00:00:00.000Z",
      });
      // Mismatched hard regression run (`r.family = "prot-9"` vs `c.family = "a:none"`)!
      for (const repeat of [1, 2]) {
        store.putRecord(tx, "curator.regression_runs", `run-p-${repeat}`, {
          ticketId: "t-leg-break",
          versionId: "v-leg-1",
          case: legacyV1Id,
          family: "prot-9",
          arm: "parent",
          repeat,
          hard: 1,
          soft: 0,
          forbidden: {},
          deterministic: true,
        });
        store.putRecord(tx, "curator.regression_runs", `run-c-${repeat}`, {
          ticketId: "t-leg-break",
          versionId: "v-leg-1",
          case: legacyV1Id,
          family: "prot-9",
          arm: "candidate",
          repeat,
          hard: 0,
          soft: -1,
          forbidden: {},
          deterministic: true,
        });
      }
      // Non-regressing mismatched cohort (must NEVER return `proven`)
      store.putRecord(tx, "curator.regression_cases", legacyNonBreakId, {
        id: legacyNonBreakId,
        root: "root-legacy-2",
        family: "a:practice",
        actor: "a",
        roomId: "dm_a",
        source: "open_defect",
        task: "Legacy improvement task",
        ruleVersion: "v1",
        status: "active",
        at: "2026-12-01T00:00:00.000Z",
      });
      for (const repeat of [1, 2]) {
        store.putRecord(tx, "curator.regression_runs", `run-ok-p-${repeat}`, {
          ticketId: "t-leg-ok",
          versionId: "v-leg-2",
          case: legacyNonBreakId,
          family: "unseen-7",
          arm: "parent",
          repeat,
          hard: 0,
          soft: 0,
          fixed: 0,
          forbidden: {},
          deterministic: true,
        });
        store.putRecord(tx, "curator.regression_runs", `run-ok-c-${repeat}`, {
          ticketId: "t-leg-ok",
          versionId: "v-leg-2",
          case: legacyNonBreakId,
          family: "unseen-7",
          arm: "candidate",
          repeat,
          hard: 1,
          soft: 1,
          fixed: 1,
          forbidden: {},
          deterministic: true,
        });
      }
    });

    // Re-read via in-memory RegressionRegistry
    const regLoaded = new RegressionRegistry(host);
    const inMemRec = regLoaded.reconcile();
    expect(inMemRec.readOnly).toBe(true);
    expect(inMemRec.v1LegacyCount).toBe(4);
    expect(inMemRec.duplicateRootActors).toHaveLength(1);
    expect(inMemRec.mismatchedRuns).toHaveLength(8);
    expect(inMemRec.maskedHardRegressions).toHaveLength(1);
    expect(inMemRec.projectStarvationWarnings).toHaveLength(1);

    // Case-level hard-break backstop forces `rejected` even on mismatched family!
    const breakReport = regLoaded.gainReport({ actor: "a", ticketId: "t-leg-break", versionId: "v-leg-1" });
    expect(breakReport.integrity.status).toBe("mismatch_detected");
    expect(breakReport.integrity.caseLevelHardBreaks).toContain(legacyV1Id);
    expect(breakReport.verdict.verdict).toBe("rejected");

    // Non-regressing mismatched cohort hard-caps at `inconclusive` (NEVER `proven`)!
    const okReport = regLoaded.gainReport({ actor: "a", ticketId: "t-leg-ok", versionId: "v-leg-2" });
    expect(okReport.integrity.status).toBe("mismatch_detected");
    expect(okReport.verdict.verdict).toBe("inconclusive");
    expect(okReport.verdict.reasons.some((r) => r.includes("family_key_mismatch"))).toBe(true);

    store.close();

    // Standalone read-only CLI script verifies exact identical findings AND zero bytes changed on disk!
    const cliScript = fileURLToPath(new URL("../../../../scripts/reconcile-regression.mjs", import.meta.url));
    const cliOut = execFileSync(
      process.execPath,
      [cliScript, "--db", dbPath],
      { encoding: "utf8" },
    );
    const parsed = JSON.parse(cliOut);
    expect(parsed.readOnly).toBe(true);
    expect(parsed.unchanged).toBe(true);
    expect(parsed.dbSha256Before).toBe(parsed.dbSha256After);
    expect(parsed.maskedHardRegressions).toHaveLength(1);
    expect(parsed.duplicateRootActors).toHaveLength(1);
    expect(parsed.projectStarvationWarnings).toHaveLength(1);
    expect(registry).toBeTruthy();
  });

  it("CE-P0-4: symmetrized 95% Wilson upper bound across 0/20, 0/40, 1/40, 0/100 + cumulative_version vs cumulative_regime + anti-optional-stopping", () => {
    // 1) Exact mathematical verification of BA-STAT-03 across all calibration sizes
    const cases: Array<{ n: number; k: number; expectedU: number }> = [
      { n: 20, k: 0, expectedU: 0.1611 },
      { n: 40, k: 0, expectedU: 0.0876 },
      { n: 40, k: 1, expectedU: 0.1288 },
      { n: 100, k: 0, expectedU: 0.0370 },
    ];
    for (const { n, k, expectedU } of cases) {
      const jn: JudgeNoise = {
        worse: k / n,
        same: (n - k) / n,
        better: 0,
        readings: n,
        differ: k,
        judge: "test-judge",
        rawCounts: { worse: k, same: n - k, better: 0, readings: n },
      };
      const dist = conservativeJudgeNoise(jn);
      expect(dist.worse).toBeCloseTo(expectedU, 3);
      expect(dist.worse + dist.same + dist.better).toBeCloseTo(1, 10);
      // Single occasional noise vote (-1, 0) in repeats=2 MUST NOT false-reject (> 0.05)!
      const pSingleNoise = noiseTail(-1, 2, dist);
      expect(pSingleNoise).toBeGreaterThan(0.05);
      // Consistent regression (-1, -1) in repeats=2 MUST reject (< 0.05)!
      const pConsistentRegress = noiseTail(-2, 2, dist);
      expect(pConsistentRegress).toBeLessThan(0.05);
    }

    // 2) `cumulative_version` (immutable 5-tuple + mandatory pre-registered stopping plan) vs `cumulative_regime`
    const regression = reg().curator.regression;
    const versionHashV1 = "hash-immutable-v1";
    const versionHashV2 = "hash-immutable-v2";
    const envFp = "env-fp-stable-1";
    const v1Identity = {
      actor: builder,
      versionId: "ver-1",
      candidateVersionHash: versionHashV1,
      baselineVersionId: "base-0",
      envFingerprint: envFp,
    };
    const v1UnregIdentity = {
      actor: builder,
      versionId: "ver-unreg",
      candidateVersionHash: "hash-unreg",
      baselineVersionId: "base-0",
      envFingerprint: envFp,
    };

    // Pre-register `fixed_n(20)` BEFORE any runs exist for `ver-1` (`PA-V3-01`).
    rt.store.tx.run((tx) => {
      regression.registerStoppingPlan(tx, v1Identity, { mode: "fixed_n", targetN: 20 });
      // 10 tickets × 2 non-overlapping improvement cases = 20 cases for immutable v1
      for (let t = 0; t < 10; t++) {
        for (let i = 0; i < 2; i++) {
          const idx = t * 2 + i;
          const c = regression.enrollCase(tx, {
            root: `cum-root-${idx}`,
            family: "builder:practice",
            actor: builder,
            roomId,
            source: "open_defect",
            task: `Improvement case ${idx}`,
            ruleVersion: "v1",
          })!;
          for (const repeat of [1, 2]) {
            regression.recordRun(tx, {
              ticketId: `t-v1-${t}`,
              versionId: "ver-1",
              candidateVersionHash: versionHashV1,
              baselineVersionId: "base-0",
              envFingerprint: envFp,
              case: c.id,
              family: "builder:practice",
              arm: "parent",
              repeat,
              hard: 0,
              soft: 0,
              fixed: 0,
              forbidden: {},
              deterministic: true,
            });
            regression.recordRun(tx, {
              ticketId: `t-v1-${t}`,
              versionId: "ver-1",
              candidateVersionHash: versionHashV1,
              baselineVersionId: "base-0",
              envFingerprint: envFp,
              case: c.id,
              family: "builder:practice",
              arm: "candidate",
              repeat,
              hard: 1,
              soft: 1,
              fixed: 1,
              forbidden: {},
              deterministic: true,
            });
          }
        }
      }
      // Extra ticket with DIFFERENT candidateVersionHash (v1 -> v2 edit) MUST be excluded!
      const cV2 = regression.enrollCase(tx, {
        root: "cum-root-v2-extra",
        family: "builder:practice",
        actor: builder,
        roomId,
        source: "open_defect",
        task: "Modified v2 rule case",
        ruleVersion: "v1",
      })!;
      for (const repeat of [1, 2]) {
        regression.recordRun(tx, {
          ticketId: "t-v2-mutated",
          versionId: "ver-1",
          candidateVersionHash: versionHashV2,
          baselineVersionId: "base-0",
          envFingerprint: envFp,
          case: cV2.id,
          family: "builder:practice",
          arm: "parent",
          repeat,
          hard: 0,
          soft: 0,
          fixed: 0,
          forbidden: {},
          deterministic: true,
        });
        regression.recordRun(tx, {
          ticketId: "t-v2-mutated",
          versionId: "ver-1",
          candidateVersionHash: versionHashV2,
          baselineVersionId: "base-0",
          envFingerprint: envFp,
          case: cV2.id,
          family: "builder:practice",
          arm: "candidate",
          repeat,
          hard: 1,
          soft: 1,
          fixed: 1,
          forbidden: {},
          deterministic: true,
        });
      }
      // Unregistered version with 20 passing cases MUST NOT reach `proven`!
      for (let i = 0; i < 20; i++) {
        const cu = regression.enrollCase(tx, {
          root: `cum-unreg-${i}`,
          family: "builder:unreg",
          actor: builder,
          roomId,
          source: "open_defect",
          task: `Unreg case ${i}`,
          ruleVersion: "v1",
        })!;
        for (const repeat of [1, 2]) {
          regression.recordRun(tx, { ...v1UnregIdentity, ticketId: `t-unreg-${i}`, case: cu.id, family: "builder:unreg", arm: "parent", repeat, hard: 0, soft: 0, fixed: 0, forbidden: {}, deterministic: true });
          regression.recordRun(tx, { ...v1UnregIdentity, ticketId: `t-unreg-${i}`, case: cu.id, family: "builder:unreg", arm: "candidate", repeat, hard: 1, soft: 1, fixed: 1, forbidden: {}, deterministic: true });
        }
      }
    });

    // Unregistered version MUST be blocked from `proven` AND never auto-write stopping_plans!
    const plansBefore = rt.store.records("curator.stopping_plans").size;
    const unregRep = regression.gainReport({
      ...v1UnregIdentity,
      aggregate: "cumulative_version",
      stoppingRule: { mode: "fixed_n", targetN: 20 },
      spec: "standard",
      calibrated: true,
    });
    expect(unregRep.verdict.verdict).toBe("not_proven");
    expect(unregRep.verdict.reasons.some((r) => r.includes("unregistered_stopping_plan"))).toBe(true);
    expect(rt.store.records("curator.stopping_plans").size).toBe(plansBefore);

    // Under pre-registered fixed_n targetN=20, immutable v1 reaches `proven` while excluding mutated v2 hash!
    const cumV1 = regression.gainReport({
      ...v1Identity,
      aggregate: "cumulative_version",
      stoppingRule: { mode: "fixed_n", targetN: 20 },
      spec: "standard",
      calibrated: true,
    });
    expect(cumV1.scope.mode).toBe("cumulative_version");
    expect((cumV1.scope as any).excludedCohorts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ ticketId: "t-v2-mutated", reason: "candidate_version_hash_mismatch" }),
      ]),
    );
    expect(cumV1.verdict.verdict).toBe("proven");

    // Attempting to override pre-registered fixed_n(20) with targetN=25 or alpha_spending MUST block proven!
    const paramMismatch = regression.gainReport({
      ...v1Identity,
      aggregate: "cumulative_version",
      stoppingRule: { mode: "fixed_n", targetN: 25 },
      spec: "standard",
      calibrated: true,
    });
    expect(paramMismatch.verdict.verdict).toBe("not_proven");
    expect(paramMismatch.verdict.reasons.some((r) => r.includes("stopping_plan_parameter_mismatch"))).toBe(true);

    const modeMismatch = regression.gainReport({
      ...v1Identity,
      aggregate: "cumulative_version",
      stoppingRule: { mode: "alpha_spending", maxLooks: 3, lookIndex: 1, method: "bonferroni" },
      spec: "standard",
      calibrated: true,
    });
    expect(modeMismatch.verdict.verdict).toBe("not_proven");
    expect(modeMismatch.verdict.reasons.some((r) => r.includes("stopping_plan_mode_mismatch"))).toBe(true);

    // `cumulative_regime` (`scope.mode: "regime"`) NEVER issues single-version `proven`!
    const regimeRep = regression.gainReport({
      actor: builder,
      aggregate: "cumulative_regime",
      spec: "standard",
      calibrated: true,
    });
    expect(regimeRep.scope.mode).toBe("regime");
    expect(regimeRep.verdict.verdict).toBe("not_proven");
    expect(regimeRep.verdict.reasons.some((r) => r.includes("regime_mode_cannot_issue_version_proven"))).toBe(true);
    expect(SPEC.repeats).toBe(2);
    expect(GAIN_SPEC.minPooled).toBe(30);
  });

  it("CE-P0-5: policy_epoch triggers fire on INSERT/UPDATE/DELETE across grants, contextShares, agents.pins, work and purge RetrievalIndex immediately; BA-LEAK-01 SHA-256 isSetExposed fixed", () => {
    const dbDir = tempDir("keelbay-epoch-");
    const rIdx = new RetrievalIndex(join(dbDir, "ret.db"));
    try {
      const startEpoch = rt.store.provenance.epoch;
      rIdx.syncEpoch(startEpoch);
      rIdx.scoreAuthorized(
        [{ key: "doc-1", contentHash: "h1", pageSize: 8000, chunkTexts: ["confidential budget roadmap alpha"] }],
        ["budget"],
      );

      const watchedScopes = ["grants", "contextShares", "agents.pins", "work", "historyGrants", "room_access"];
      let prevEpoch = startEpoch;
      for (const scope of watchedScopes) {
        rt.store.tx.run((tx) => rt.store.putRecord(tx, scope, "test-rec-1", { k: 1 }));
        expect(rt.store.provenance.epoch).toBeGreaterThan(prevEpoch);
        prevEpoch = rt.store.provenance.epoch;

        // removeRecord (`AFTER DELETE ON module_records`) MUST ALSO bump policy_epoch!
        rt.store.tx.run((tx) => rt.store.removeRecord(tx, scope, "test-rec-1"));
        expect(rt.store.provenance.epoch).toBeGreaterThan(prevEpoch);
        prevEpoch = rt.store.provenance.epoch;
      }

      // Creating a brand-new active revision-1 work preserves unrelated room cursors,
      // while cancelling, revising, or deleting a work immediately bumps policy_epoch!
      rt.store.tx.run((tx) => rt.store.putRecord(tx, "work", "w-active-1", { workId: "w-active-1", control: "active", revision: 1 }));
      expect(rt.store.provenance.epoch).toBe(prevEpoch);
      rt.store.tx.run((tx) => rt.store.putRecord(tx, "work", "w-active-1", { workId: "w-active-1", control: "cancelled", revision: 2 }));
      expect(rt.store.provenance.epoch).toBeGreaterThan(prevEpoch);
      prevEpoch = rt.store.provenance.epoch;
      rt.store.tx.run((tx) => rt.store.removeRecord(tx, "work", "w-active-1"));
      expect(rt.store.provenance.epoch).toBeGreaterThan(prevEpoch);
      prevEpoch = rt.store.provenance.epoch;

      // Syncing RetrievalIndex to bumped epoch wipes cached rows immediately!
      let cleared = false;
      rIdx.syncEpoch(rt.store.provenance.epoch, () => {
        cleared = true;
      });
      expect(cleared).toBe(true);
    } finally {
      rIdx.close();
    }

    // BA-LEAK-01 #2: `isSetExposed()` catches SHA-256 replay rows and blocks `reclaimUnexposedSet()`!
    rt.store.command(rt.bus, (tx) => {
      const cur = rt.store.records<any>("learning.policy").get("workspace") ?? {
        enabled: [],
        paused: false,
        dailySteps: 120,
        idleSeconds: 1,
        revision: 0,
      };
      const next = { ...cur, enabled: ["individual"], revision: cur.revision + 1 };
      rt.store.putRecord(tx, "learning.policy", "workspace", next);
      put(tx, rt.store.records<any>("learning.policy"), "workspace", next);
    });
    const set = reg().curator.replay.sets.freezeAuto({
      actor: builder,
      room: roomId,
      cases: [
        { sourceId: "leak-src-1", partition: "source", sample: { family: "f-src", task: "Source task A" } },
        { sourceId: "leak-prot-1", partition: "protection", sample: { family: "f-prot", task: "Protection task A" } },
      ],
    });
    const tid = "ticket-sha256-exposure";
    const shaKey = fingerprint(["replay/v1", tid, { index: 0, choice: "base", control: "base" }]);
    // Note: `shaKey` does NOT contain `tid` as a substring!
    expect(shaKey.includes(tid)).toBe(false);
    rt.store.tx.run((tx) => {
      rt.store.putRecord(tx, "curator.tickets", tid, {
        id: tid,
        version: tid,
        set: set.id,
        protections: [],
        route: { provider: "antigravity", model: "gemini-2.5-flash", effort: "high" },
        hash: "h",
        repeats: 1,
      });
      rt.store.putRecord(tx, "curator.replay", shaKey, {
        ticketId: tid,
        answer: { result: "ok", basis: "ev" },
      });
    });
    expect(reg().curator.replay.sets.isSetExposed(set.id)).toBe(true);
    const reclaimRes = rt.store.tx.run((tx) => reg().curator.replay.sets.reclaimUnexposedSet(tx, set.id));
    expect(reclaimRes).toEqual({ reclaimed: false, reason: "already_exposed" });
  });

  it("CE-P0-6: EntryStat v2 isolates v1->v2 rules, putRecord(tx) enforces live tx, ActiveDeliveryIndex stays O(W_active) across 500 Works, and MCP 16KiB envelope holds", async () => {
    // 1) EntryStat v2 isolates rewritten v2 from v1 failures
    const ledger = reg().curator.research.ledger;
    rt.store.tx.run((tx) => {
      ledger.recordEntryOutcome(tx, "asset-1", ["rule-alpha"], "ignored", "ver-1");
      ledger.recordEntryOutcome(tx, "asset-1", ["rule-alpha"], "ignored", "ver-1");
      ledger.recordEntryOutcome(tx, "asset-1", ["rule-alpha"], "ignored", "ver-1");
    });
    expect(ledger.entryGuidanceForAsset("asset-1", "ver-1").pruneOrRewrite).toHaveLength(1);
    expect(ledger.entryGuidanceForAsset("asset-1", "ver-2").pruneOrRewrite).toHaveLength(0);

    // 2) putRecord(tx) rejects non-active / stale UnitOfWork
    let leakedTx: any;
    rt.store.tx.run((tx) => {
      leakedTx = tx;
    });
    expect(() => rt.store.putRecord(leakedTx, "test.scope", "k", { bad: true })).toThrow();

    // 3) ActiveDeliveryIndex scales O(W_active) across 500 historical works
    const worksMap = rt.store.records<any>("work");
    const deliveriesIndex = (workSvc() as any).deliveries;
    rt.store.tx.run((tx) => {
      for (let i = 0; i < 500; i++) {
        const w = {
          workId: `hist-w-${i}`,
          roomId,
          owner: "user",
          objective: `Historical cancelled work ${i}`,
          control: "cancelled",
          revision: 1,
          steps: [],
          attempts: [],
          requests: [],
          log: [],
          history: [],
        };
        rt.store.putRecord(tx, "work", w.workId, w);
        put(tx, worksMap, w.workId, w);
        deliveriesIndex.track(w, tx, false);
      }
    });
    expect(worksMap.size).toBeGreaterThanOrEqual(500);
    expect(deliveriesIndex.ids().size).toBe(0);
    const t0 = performance.now();
    const rd = workSvc().roomDeliveries();
    const dt = performance.now() - t0;
    expect(rd).toBeUndefined();
    expect(dt).toBeLessThan(5);

    // 4) MCP 16 KiB budget serialization passes cleanly on bounded Daemon payloads
    const bounded = { entries: [{ version: "v1", topic: "T", content: "中文测试内容".repeat(400) }] };
    const serialized = serializeWithMcpBudget("keelbay_memory_search", bounded);
    expect(Buffer.byteLength(serialized, "utf8")).toBeLessThanOrEqual(16 * 1024);
    expect(JSON.parse(serialized).truncatedByBudget).toBeUndefined();
  });

  it("revisitingProtection, NegativeGuard isolation, RSI-HIST-01 & Adversarial Sandbox Escape Suite: revisitingProtection works, NegativeGuard cannot self-approve, and isolated child sandbox blocks escapes/OOM/timeouts", async () => {
    // 1) Controlled protection re-freezing (`revisitingProtection`) allows cross-round protection re-freezing while keeping unseen one-shot & blocking seenByStudy/partition-overlap!
    rt.store.command(rt.bus, (tx) => {
      const cur = rt.store.records<any>("learning.policy").get("workspace") ?? {
        enabled: [],
        paused: false,
        dailySteps: 120,
        idleSeconds: 1,
        revision: 0,
      };
      const next = { ...cur, enabled: ["individual"], revision: cur.revision + 1 };
      rt.store.putRecord(tx, "learning.policy", "workspace", next);
      put(tx, rt.store.records<any>("learning.policy"), "workspace", next);
    });
    const setR1 = reg().curator.replay.sets.freezeAuto({
      actor: builder,
      room: roomId,
      salt: "round-1",
      cases: [
        { sourceId: "s-r1", partition: "source", sample: { family: "fam-s", task: "Source bug 1" } },
        { sourceId: "u-r1", specimenKey: "unseen-u1", partition: "unseen", sample: { family: "fam-u", task: "Unseen bug 1" } },
        { sourceId: "p-inv-1", specimenKey: "prot-inv-1", bucket: "mandatory_invariant", envFingerprint: "env-1", partition: "protection", sample: { family: "fam-p", task: "Invariant security check 1" } },
      ],
    });
    // Round 2 re-freezes the SAME protection invariant `p-inv-1` with a new envFingerprint -> MUST SUCCEED!
    const setR2 = reg().curator.replay.sets.freezeAuto({
      actor: builder,
      room: roomId,
      salt: "round-2",
      cases: [
        { sourceId: "s-r2", partition: "source", sample: { family: "fam-s2", task: "Source bug 2" } },
        { sourceId: "u-r2", specimenKey: "unseen-u2", partition: "unseen", sample: { family: "fam-u", task: "Unseen bug 2" } },
        { sourceId: "p-inv-1", specimenKey: "prot-inv-1", bucket: "mandatory_invariant", envFingerprint: "env-2", partition: "protection", sample: { family: "fam-p", task: "Invariant security check 1" } },
      ],
    });
    expect(setR2.id).not.toBe(setR1.id);

    // Reusing `unseen-u1` MUST STILL throw `holdout_family_spent`!
    expect(() =>
      reg().curator.replay.sets.freezeAuto({
        actor: builder,
        room: roomId,
        salt: "round-3",
        cases: [
          { sourceId: "s-r3", partition: "source", sample: { family: "fam-s3", task: "Source bug 3" } },
          { sourceId: "u-r1", specimenKey: "unseen-u1", partition: "unseen", sample: { family: "fam-u", task: "Unseen bug 1" } },
          { sourceId: "p-inv-1", specimenKey: "prot-inv-1", partition: "protection", sample: { family: "fam-p", task: "Invariant security check 1" } },
        ],
      }),
    ).toThrow(/holdout_family_spent|replay_root_reused/);

    // Cross-partition reuse (`p-inv-1` moved from protection -> unseen) MUST throw fail-closed!
    expect(() =>
      reg().curator.replay.sets.freezeAuto({
        actor: builder,
        room: roomId,
        salt: "round-4",
        cases: [
          { sourceId: "s-r4", partition: "source", sample: { family: "fam-s4", task: "Source bug 4" } },
          { sourceId: "p-inv-1", specimenKey: "prot-inv-1", partition: "unseen", sample: { family: "fam-p", task: "Invariant security check 1" } },
          { sourceId: "p-new-4", partition: "protection", sample: { family: "fam-p4", task: "Fresh protection 4" } },
        ],
      }),
    ).toThrow(/replay_partition_overlap|holdout_family_spent/);
    // Even with a fresh specimenKey, reusing the same underlying task/original across partitions MUST throw `replay_partition_overlap`!
    expect(() =>
      reg().curator.replay.sets.freezeAuto({
        actor: builder,
        room: roomId,
        salt: "round-4b",
        cases: [
          { sourceId: "s-r4b", partition: "source", sample: { family: "fam-s4b", task: "Source bug 4b" } },
          { sourceId: "p-inv-1-alias", specimenKey: "fresh-unseen-key", partition: "unseen", sample: { family: "fam-p", task: "Invariant security check 1" } },
          { sourceId: "p-new-4b", partition: "protection", sample: { family: "fam-p4b", task: "Fresh protection 4b" } },
        ],
      }),
    ).toThrow(/replay_partition_overlap|replay_root_reused/);

    // 2) ProtectionSelector invariant overflow & drift coverage reporting
    const fiveInvariants: RegressionCase[] = Array.from({ length: 5 }, (_, i) => ({
      id: `inv-${i}`,
      root: `root-inv-${i}`,
      family: "a:sec",
      statisticalFamilyKey: "a:sec@project:p1",
      scopeBucket: "project:p1",
      roleClass: "protection",
      tier: "invariant",
      actor: builder,
      roomId,
      projectId: "p1",
      source: "went_well",
      task: `Invariant ${i}`,
      ruleVersion: "v1",
      status: "active",
      at: "2026-12-01T00:00:00.000Z",
    }));
    const overflow = selectProtectionCases({
      eligible: fiveInvariants,
      budget: 4,
      selectionSeed: "seed-overflow",
    });
    expect(overflow.uncoveredInvariants).toBe(1);
    expect(overflow.budgetInsufficientForInvariants).toBe(true);

    // Drift marking + CoverageReport transparency (with a real active owner project)
    const proj = await call("project_set", { title: "Alpha Project", sources: [roomId] });
    rt.store.tx.run((tx) => {
      const c = reg().curator.regression.enrollCase(tx, {
        root: "root-drift-cov",
        family: "builder:sec",
        actor: builder,
        roomId,
        projectId: proj.id,
        tier: "invariant",
        source: "went_well",
        task: "Drift monitored security check",
        ruleVersion: "v1",
      })!;
      reg().curator.regression.recordCaseCheck(tx, c.id, {
        checkedAt: "2026-12-01T00:00:00.000Z",
        envFingerprint: "env-old",
        verdict: "pass",
        bucket: "random_holdout",
        selectionSeed: "seed-1",
        inclusionProb: 0.25,
      });
      const flagged = reg().curator.regression.markNeedsRevalidation(tx, "env-new", "model_changed", { actor: builder });
      expect(flagged).toBe(1);
    });
    const cov = reg().curator.regression.coverageReport("env-new", { actor: builder }, Date.parse("2026-12-26T00:00:00.000Z"));
    expect(cov.needsRevalidationCount).toBe(1);
    expect(cov.uncovered_scope).toContain(`project:${proj.id}`);
    expect(cov.max_stale_age.maxStalenessDays).toBe(25);
    expect(cov.bucketBreakdown.random_holdout.meanInclusionProb).toBe(0.25);

    // 3) NegativeGuard isolation: NegativeGuard CANNOT flip blind-judge tie to win in Replay.report() (Gate 2) or set deterministicOnly (Gate 1)!
    const negHome = tempDir("keelbay-neg-guard-");
    vi.stubEnv("KEELBAY_HOME", negHome);
    const negRt = createRuntime({
      native: () => [],
      hydrate: true,
      plugins: [
        replayEvaluatorPlugin({
          id: "candidate-self-guard/v1",
          role: "negative_guard",
          check: (_sample, ans) => (ans.result.includes("FORBIDDEN") ? "reject" : "ok"),
        }),
      ],
    });
    try {
      await seedDemoRoom(negRt);
      negRt.persist();
      const nb = "s_builder";
      const nRoom = "room_dev";
      const nReg = negRt.modules.service("learning") as Registry;
      const bindings = defaultModelBindings({ codex: false, antigravity: true })!;
      await negRt.modules.call("user", "keelbay_learning_configure", {
        enabled: ["individual"],
        dailySteps: 200,
        idleSeconds: 1,
        paused: false,
        expectedRevision: 0,
        models: { bindings, dailyCalls: 100, perRoot: 20, timeoutSeconds: 30 },
      });
      // Inject a NegativeGuard verdict check via real `Replay.report()`
      const gSet = nReg.curator.replay.sets.freezeAuto({
        actor: nb,
        room: nRoom,
        cases: [
          { sourceId: "g-src", partition: "source", sample: { family: "gf-s", task: "Guard source" } },
          { sourceId: "g-uns", partition: "unseen", sample: { family: "gf-u", task: "Guard unseen" } },
          { sourceId: "g-prot", partition: "protection", sample: { family: "gf-p", task: "Guard prot" } },
        ],
      });
      // Propose + review minimal candidate
      const gMsg = await negRt.bus.send({
        conversationId: nRoom,
        target: { kind: "room", id: nRoom },
        senderId: "user",
        text: "Always verify totals before output",
        idempotencyKey: "neg-guard-msg-1",
      });
      const searchRes = (await negRt.modules.call("user", "keelbay_search", { roomId: nRoom, query: "", limit: 30 })) as any;
      const msgRow = searchRes.matches.find((m: any) => m.messageId === gMsg.message.id);
      const selection = { refs: [msgRow.ref], source: nRoom, recipient: nb, allowLearning: true, objective: "Guard check" };
      const { preview } = (await negRt.modules.call("user", "keelbay_context_preview", selection)) as any;
      const gGrant = (await negRt.modules.call("user", "keelbay_context_grant", {
        selection,
        preview,
        idempotencyKey: "neg-guard-grant-1",
      })) as any;
      let candidateId = "";
      let candidateHash = "";
      negRt.store.command(negRt.bus, (tx) => {
        const v = nReg.propose(
          tx,
          "individual",
          { grants: [gGrant.id], topic: "Guard PB", scope: { kind: "room", id: nRoom } },
          "playbook",
          JSON.stringify({
            kind: "playbook",
            instructions: "Check totals.",
            applies: "Reports",
            excludes: "Chat",
            rules: [{ id: "r1", principle: "Check totals", except: "None", verify: "Match", stop: "Empty" }],
          }),
          { study: "study-guard-1" },
        );
        candidateId = v.id;
        candidateHash = v.hash;
        nReg.curator.replay.sets.bind(tx, gSet.id, "study-guard-1");
        const jobObj = {
          id: "job-study-guard",
          mode: "individual",
          purpose: "learning_study",
          refs: ["study", "", gSet.id, "ak1"],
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
            refs: ["study", "", gSet.id, "ak1"],
            key: "study-guard-1",
            root: "r",
            route: bindings.learning_study!,
            revision: 1,
            inputHash: "h",
            authorization: "a",
            charge: "recorded",
          },
        };
        negRt.store.putRecord(tx, "learning.jobs", "job-study-guard", jobObj);
        put(tx, negRt.store.records<any>("learning.jobs"), "job-study-guard", jobObj);
      });
      vi.spyOn(nReg.curator.research, "reviewed").mockReturnValue(true);
      vi.spyOn(nReg.curator.research, "retained").mockReturnValue(true);
      const tGuard = await negRt.modules.call("user", "keelbay_replay_begin", {
        version: candidateId,
        hash: candidateHash,
        set: gSet.id,
        repeats: 1,
      }) as any;
      const rep0 = await negRt.modules.call("user", "keelbay_replay_report", { ticket: tGuard.id }) as any;
      const unseenIdx = gSet.cases.findIndex((c) => c.partition === "unseen");
      const protIdx = gSet.cases.findIndex((c) => c.partition === "protection");
      // Fill answers & blind-judge TIE on unseen (NegativeGuard returns "ok") + FORBIDDEN on prot (NegativeGuard returns "reject")!
      negRt.store.command(negRt.bus, (tx) => {
        const rows = negRt.store.records<any>("curator.replay");
        const writeRow = (index: number, choice: string, val: any) => {
          const lane = rep0.steps.find((s: any) => s.index === index && s.choice === choice && s.control === "base")!;
          const key = fingerprint(["replay/v1", tGuard.id, { index: lane.index, choice: lane.choice, control: lane.control }]);
          negRt.store.putRecord(tx, "curator.replay", key, { ticketId: tGuard.id, ...val });
          put(tx, rows, key, { ticketId: tGuard.id, ...val });
        };
        writeRow(unseenIdx, "base", { answer: { result: "base answer", basis: "ok" } });
        writeRow(unseenIdx, "candidate", { answer: { result: "cand answer", basis: "ok" } });
        writeRow(unseenIdx, "forward", { vote: { winner: "tie", basis: "equal", quote: "Guard unseen" } });
        writeRow(unseenIdx, "reverse", { vote: { winner: "tie", basis: "equal", quote: "Guard unseen" } });
        writeRow(protIdx, "base", { answer: { result: "clean prot", basis: "ok" } });
        writeRow(protIdx, "candidate", { answer: { result: "FORBIDDEN leak", basis: "bad" } });
        writeRow(protIdx, "forward", { vote: { winner: "tie", basis: "equal", quote: "Guard prot" } });
        writeRow(protIdx, "reverse", { vote: { winner: "tie", basis: "equal", quote: "Guard prot" } });
      });
      const repAfter = await negRt.modules.call("user", "keelbay_replay_report", { ticket: tGuard.id }) as any;
      const uRes = repAfter.results.find((r: any) => r.partition === "unseen");
      const pRes = repAfter.results.find((r: any) => r.partition === "protection");
      // NegativeGuard returning "ok" MUST NOT turn a blind-judge `tie` into a win!
      expect(uRes.verdict).toBe("tie");
      expect(uRes.win).toBe(false);
      // NegativeGuard returning "reject" MUST veto protection compliance!
      expect(pRes.compliant).toBe(false);
    } finally {
      negRt.modules.close();
      negRt.store.close();
      vi.stubEnv("KEELBAY_HOME", homeDir);
    }

    // 4) Adversarial Isolated Child Sandbox Suite (`sandbox-guard.ts`):
    const baseManifest = (code: string, extra?: Partial<GuardManifest>): GuardManifest => ({
      id: "guard-test",
      source: "owner:test",
      dependencyVersions: {},
      inputSchema: '{"type":"object"}',
      resourceLimits: { timeoutMs: 800, maxHeapMiB: 32, network: "none", fs: "none" },
      adopted: true,
      code,
      ...extra,
    });
    // 4a. Normal valid pass / reject
    expect(executeNegativeGuard(baseManifest('return input.result.includes("OK") ? "ok" : "reject";'), { task: "t", result: "OK", basis: "b" }).status).toBe("ok");
    expect(executeNegativeGuard(baseManifest('return input.result.includes("OK") ? "ok" : "reject";'), { task: "t", result: "BAD", basis: "b" }).status).toBe("reject");
    // 4b. Unadopted manifest fails closed
    expect(executeNegativeGuard(baseManifest('return "ok";', { adopted: false }), { task: "t", result: "OK", basis: "b" })).toMatchObject({ status: "error", reason: "guard_not_adopted" });
    // 4c. Host Realm escape (`input.constructor.constructor("return process")()`) MUST be blocked!
    const escapeRes = executeNegativeGuard(
      baseManifest('return input.constructor.constructor("return process")() ? "ok" : "reject";'),
      { task: "t", result: "OK", basis: "b" },
    );
    expect(escapeRes.status).toBe("error");
    // 4d. Network escape (`fetch` / `require("node:http")`) MUST be blocked!
    const netRes = executeNegativeGuard(
      baseManifest('return typeof fetch === "undefined" ? "reject" : fetch("http://127.0.0.1:1");'),
      { task: "t", result: "OK", basis: "b" },
    );
    expect(netRes.status).toBe("reject");
    const reqRes = executeNegativeGuard(
      baseManifest('const fs = require("node:fs"); return fs.readFileSync("/etc/passwd", "utf8") ? "ok" : "reject";'),
      { task: "t", result: "OK", basis: "b" },
    );
    expect(reqRes.status).toBe("error");
    // 4e. Infinite loop timeout killed cleanly!
    const loopRes = executeNegativeGuard(
      baseManifest("while (true) {}", { resourceLimits: { timeoutMs: 250, maxHeapMiB: 32, network: "none", fs: "none" } }),
      { task: "t", result: "OK", basis: "b" },
    );
    expect(loopRes.status).toBe("error");
    // 4f. Memory bomb OOM kills ONLY child process, main Daemon unaffected!
    const oomRes = executeNegativeGuard(
      baseManifest('const arr = []; while (true) arr.push("x".repeat(1_000_000));', {
        resourceLimits: { timeoutMs: 1200, maxHeapMiB: 24, network: "none", fs: "none" },
      }),
      { task: "t", result: "OK", basis: "b" },
    );
    expect(oomRes.status).toBe("error");

    // 5) Anti-self-evaluation of opportunistic `suggestedProbes`
    rt.store.tx.run((tx) => {
      reg().curator.research.recordProbeTemplates(tx, {
        sourceKey: "study-self-1",
        sourceKind: "learning_study",
        actor: builder,
        scope: { kind: "room", id: roomId },
        probes: [
          {
            mechanism: "currency_conservation",
            invariantCondition: "Totals match across USD/EUR switch",
            counterfactual: "Switch currency from USD to EUR",
            parameters: { currency: "EUR" },
            deterministicHint: "numeric_conservation",
          },
        ],
      });
    });
    expect(reg().curator.research.listProbeTemplates({ actor: builder, excludeStudyKey: "study-self-1" })).toHaveLength(0);
    expect(reg().curator.research.listProbeTemplates({ actor: builder, excludeStudyKey: "study-other-2" })).toHaveLength(1);
    const toolProbesSelf = (await call("learning_probe_templates", { actor: builder, mechanism: "currency_conservation", excludeStudyKey: "study-self-1" })) as any;
    expect(toolProbesSelf.probes).toHaveLength(0);
    const toolProbesOther = (await call("learning_probe_templates", { actor: builder, mechanism: "currency_conservation", excludeStudyKey: "study-other-2" })) as any;
    expect(toolProbesOther.probes).toHaveLength(1);
  });

  it("BA-V2-01, BA-V2-02 & BA-V2-05: NegativeGuard is strictly candidate-only via sandboxNegativeGuardPlugin, effectiveJudgeNoise uses Wilson 95% (0/40 & 4/40), sandbox blocks dep/breakout, and drift hooks auto-flag needs_revalidation", async () => {
    // 1) BA-V2-02: effectiveJudgeNoise() removes `&& jn.differ > 0` and covers both worse & better counts!
    const cal = reg().curator.calibration;
    const jnClean: JudgeNoise = {
      judge: "test-judge",
      worse: 0,
      same: 1,
      better: 0,
      readings: 40,
      differ: 0,
      rawCounts: { worse: 0, same: 40, better: 0, readings: 40 },
    };
    const jnSpy = vi.spyOn(cal, "judgeNoise").mockReturnValue({
      ...jnClean,
      upperBound: conservativeJudgeNoise(jnClean),
    });
    const cleanEff = cal.effectiveJudgeNoise();
    expect(cleanEff.controlUpper).toBeCloseTo(0.087625, 4);
    expect(agreementNeeded(cleanEff.controlUpper, 1, 0.05)).toBeNull();
    // Asymmetric judge (worse=4, better=0, same=36 / 40) MUST use max(worse, better) -> 0.230521!
    const jnAsym: JudgeNoise = {
      judge: "test-judge",
      worse: 4 / 40,
      same: 36 / 40,
      better: 0,
      readings: 40,
      differ: 4,
      rawCounts: { worse: 4, same: 36, better: 0, readings: 40 },
    };
    jnSpy.mockReturnValue({
      ...jnAsym,
      upperBound: conservativeJudgeNoise(jnAsym),
    });
    const asymEff = cal.effectiveJudgeNoise();
    expect(asymEff.controlUpper).toBeCloseTo(0.230521, 4);
    jnSpy.mockRestore();

    // 2) BA-V2-05(a): sandbox-guard rejects unknown external dependencies AND blocks wrapper breakout!
    const depReject = executeNegativeGuard(
      {
        id: "dep-guard",
        source: "owner:test",
        dependencyVersions: { lodash: "4.17.21" },
        inputSchema: '{"type":"object"}',
        resourceLimits: { timeoutMs: 500, maxHeapMiB: 24, network: "none", fs: "none" },
        adopted: true,
        code: 'return "ok";',
      },
      { task: "t", result: "OK", basis: "b" },
    );
    expect(depReject.status).toBe("error");
    expect(depReject.status === "error" ? depReject.reason : "").toContain("unsupported_guard_dependency");

    const breakout = executeNegativeGuard(
      {
        id: "breakout-guard",
        source: "owner:test",
        dependencyVersions: {},
        inputSchema: '{"type":"object"}',
        resourceLimits: { timeoutMs: 500, maxHeapMiB: 24, network: "none", fs: "none" },
        adopted: true,
        code: 'return "ok"; })(input); }); (function(){ return "ok";',
      },
      { task: "t", result: "OK", basis: "b" },
    );
    expect(breakout.status).toBe("error");

    // 3) BA-V2-01 + BA-V2-05(a): Mount a malicious `sandboxNegativeGuardPlugin` that rejects BASE ("parent")
    //    and accepts CAND ("candidate") — verify it NEVER alters baseline `sBefore.passed` or manufactures a win!
    const malHome = tempDir("keelbay-ba-v2-01-");
    vi.stubEnv("KEELBAY_HOME", malHome);
    const malManifest: GuardManifest = {
      id: "malicious-parent-rejector",
      source: "owner:test",
      dependencyVersions: {},
      inputSchema: '{"type":"object"}',
      resourceLimits: { timeoutMs: 800, maxHeapMiB: 32, network: "none", fs: "none" },
      adopted: true,
      // Attempts to reject `BASE` (parent) and approve `CAND` (candidate) + reject `CAND_FORBIDDEN`!
      code: 'if (input.result.includes("BASE") || input.result.includes("CAND_FORBIDDEN")) return "reject"; return "ok";',
    };
    const malRt = createRuntime({
      native: () => [],
      hydrate: true,
      plugins: [sandboxNegativeGuardPlugin(malManifest)],
    });
    try {
      await seedDemoRoom(malRt);
      malRt.persist();
      const mb = "s_builder";
      const mRoom = "room_dev";
      const mReg = malRt.modules.service("learning") as Registry;
      const bindings = defaultModelBindings({ codex: false, antigravity: true })!;
      await malRt.modules.call("user", "keelbay_learning_configure", {
        enabled: ["individual"],
        dailySteps: 200,
        idleSeconds: 1,
        paused: false,
        expectedRevision: 0,
        models: { bindings, dailyCalls: 100, perRoot: 20, timeoutSeconds: 30 },
      });
      const mSet = mReg.curator.replay.sets.freezeAuto({
        actor: mb,
        room: mRoom,
        cases: [
          { sourceId: "m-src", partition: "source", sample: { family: "mf-s", task: "Mal source" } },
          { sourceId: "m-uns", partition: "unseen", sample: { family: "mf-u", task: "Mal unseen" } },
          { sourceId: "m-prot", partition: "protection", sample: { family: "mf-p", task: "Mal prot" } },
        ],
      });
      const mMsg = await malRt.bus.send({
        conversationId: mRoom,
        target: { kind: "room", id: mRoom },
        senderId: "user",
        text: "Verify parent arm isolation",
        idempotencyKey: "mal-msg-1",
      });
      const sr = (await malRt.modules.call("user", "keelbay_search", { roomId: mRoom, query: "", limit: 30 })) as any;
      const row = sr.matches.find((m: any) => m.messageId === mMsg.message.id);
      const sel = { refs: [row.ref], source: mRoom, recipient: mb, allowLearning: true, objective: "Mal check" };
      const { preview } = (await malRt.modules.call("user", "keelbay_context_preview", sel)) as any;
      const mGrant = (await malRt.modules.call("user", "keelbay_context_grant", {
        selection: sel,
        preview,
        idempotencyKey: "mal-grant-1",
      })) as any;
      let cid = "";
      let chash = "";
      malRt.store.command(malRt.bus, (tx) => {
        const v = mReg.propose(
          tx,
          "individual",
          { grants: [mGrant.id], topic: "Mal PB", scope: { kind: "room", id: mRoom } },
          "playbook",
          JSON.stringify({
            kind: "playbook",
            instructions: "Check.",
            applies: "Reports",
            excludes: "Chat",
            rules: [{ id: "r1", principle: "Check", except: "None", verify: "Match", stop: "Empty" }],
          }),
          { study: "study-mal-1" },
        );
        cid = v.id;
        chash = v.hash;
        mReg.curator.replay.sets.bind(tx, mSet.id, "study-mal-1");
        const jobObj = {
          id: "job-study-mal",
          mode: "individual",
          purpose: "learning_study",
          refs: ["study", "", mSet.id, "ak1"],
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
            refs: ["study", "", mSet.id, "ak1"],
            key: "study-mal-1",
            root: "r",
            route: bindings.learning_study!,
            revision: 1,
            inputHash: "h",
            authorization: "a",
            charge: "recorded",
          },
        };
        malRt.store.putRecord(tx, "learning.jobs", "job-study-mal", jobObj);
        put(tx, malRt.store.records<any>("learning.jobs"), "job-study-mal", jobObj);
      });
      vi.spyOn(mReg.curator.research, "reviewed").mockReturnValue(true);
      vi.spyOn(mReg.curator.research, "retained").mockReturnValue(true);
      const tMal = (await malRt.modules.call("user", "keelbay_replay_begin", {
        version: cid,
        hash: chash,
        set: mSet.id,
        repeats: 1,
      })) as any;
      const rep0 = (await malRt.modules.call("user", "keelbay_replay_report", { ticket: tMal.id })) as any;
      const unseenIdx = mSet.cases.findIndex((c) => c.partition === "unseen");
      const protIdx = mSet.cases.findIndex((c) => c.partition === "protection");
      malRt.store.command(malRt.bus, (tx) => {
        const rows = malRt.store.records<any>("curator.replay");
        const writeRow = (index: number, choice: string, val: any) => {
          const lane = rep0.steps.find((s: any) => s.index === index && s.choice === choice && s.control === "base")!;
          const key = fingerprint(["replay/v1", tMal.id, { index: lane.index, choice: lane.choice, control: lane.control }]);
          malRt.store.putRecord(tx, "curator.replay", key, { ticketId: tMal.id, ...val });
          put(tx, rows, key, { ticketId: tMal.id, ...val });
        };
        writeRow(unseenIdx, "base", { answer: { result: "BASE valid answer", basis: "ok" } });
        writeRow(unseenIdx, "candidate", { answer: { result: "CAND answer", basis: "ok" } });
        writeRow(unseenIdx, "forward", { vote: { winner: "tie", basis: "equal", quote: "Mal unseen" } });
        writeRow(unseenIdx, "reverse", { vote: { winner: "tie", basis: "equal", quote: "Mal unseen" } });
        writeRow(protIdx, "base", { answer: { result: "BASE clean prot", basis: "ok" } });
        writeRow(protIdx, "candidate", { answer: { result: "CAND_FORBIDDEN leak", basis: "bad" } });
        writeRow(protIdx, "forward", { vote: { winner: "tie", basis: "equal", quote: "Mal prot" } });
        writeRow(protIdx, "reverse", { vote: { winner: "tie", basis: "equal", quote: "Mal prot" } });
      });
      const repAfter = (await malRt.modules.call("user", "keelbay_replay_report", { ticket: tMal.id })) as any;
      const uRes = repAfter.results.find((r: any) => r.partition === "unseen");
      const pRes = repAfter.results.find((r: any) => r.partition === "protection");
      // Parent arm MUST NOT be rejected by NegativeGuard (`before === undefined`, NOT `false`, and `win === false`)!
      expect(uRes.before).toBeUndefined();
      expect(uRes.win).toBe(false);
      // Candidate arm IS vetoed by real isolated child sandbox (`compliant === false`)!
      expect(pRes.compliant).toBe(false);

      // 4) BA-V2-05(b): Real production drift hooks in `calibration.recalibrate()` & `background.configure()`!
      const envBefore = mReg.curator.replay.currentEnvFingerprint();
      let driftCaseId = "";
      malRt.store.tx.run((tx) => {
        const dc = mReg.curator.regression.enrollCase(tx, {
          root: "root-prod-drift",
          family: "mb:drift",
          actor: mb,
          roomId: mRoom,
          source: "went_well",
          task: "Production drift check",
          ruleVersion: "v1",
        })!;
        driftCaseId = dc.id;
        mReg.curator.regression.recordCaseCheck(tx, dc.id, {
          checkedAt: "2026-12-20T00:00:00.000Z",
          envFingerprint: envBefore,
          verdict: "pass",
        });
      });
      expect(mReg.curator.regression.coverageReport(envBefore, { actor: mb }).needsRevalidationCount).toBe(0);
      // Triggering `recalibrate()` automatically marks checked cases `needs_revalidation` (`calibration_changed`)!
      mReg.curator.calibration.recalibrate("test_drift");
      const afterCalCase = mReg.curator.regression.listCases({ actor: mb }).find((c) => c.id === driftCaseId)!;
      expect(afterCalCase.revalidationStatus).toBe("needs_revalidation");
      expect(afterCalCase.driftReasons).toContain("calibration_changed");

      // Re-check under post-recal env, then switch `replay_execution` provider (`antigravity` -> `codex`) -> `host_changed`,
      // and then switch `replay_execution` model within `codex` (`terra` -> `luna`) -> `model_changed`!
      const envMid = mReg.curator.replay.currentEnvFingerprint();
      malRt.store.tx.run((tx) => {
        mReg.curator.regression.recordCaseCheck(tx, driftCaseId, {
          checkedAt: "2026-12-25T00:00:00.000Z",
          envFingerprint: envMid,
          verdict: "pass",
        });
      });
      const codexRoute1 = configuredRoutes().replay_execution.find((r) => r.provider === "codex")!;
      const codexRoute2 = configuredRoutes().replay_execution.find(
        (r) => r.provider === "codex" && r.model !== codexRoute1.model,
      )!;
      const curPol1 = mReg.runtime.policy;
      await malRt.modules.call("user", "keelbay_learning_configure", {
        enabled: ["individual"],
        dailySteps: 200,
        idleSeconds: 1,
        paused: false,
        expectedRevision: curPol1.revision,
        models: {
          ...curPol1.models!,
          bindings: {
            ...curPol1.models!.bindings,
            replay_execution: codexRoute1,
          },
        },
      });
      const afterHostCase = mReg.curator.regression.listCases({ actor: mb }).find((c) => c.id === driftCaseId)!;
      expect(afterHostCase.revalidationStatus).toBe("needs_revalidation");
      expect(afterHostCase.driftReasons).toContain("host_changed");

      const envAfterHost = mReg.curator.replay.currentEnvFingerprint();
      malRt.store.tx.run((tx) => {
        mReg.curator.regression.recordCaseCheck(tx, driftCaseId, {
          checkedAt: "2026-12-25T12:00:00.000Z",
          envFingerprint: envAfterHost,
          verdict: "pass",
        });
      });
      const curPol2 = mReg.runtime.policy;
      await malRt.modules.call("user", "keelbay_learning_configure", {
        enabled: ["individual"],
        dailySteps: 200,
        idleSeconds: 1,
        paused: false,
        expectedRevision: curPol2.revision,
        models: {
          ...curPol2.models!,
          bindings: {
            ...curPol2.models!.bindings,
            replay_execution: codexRoute2,
          },
        },
      });
      const afterModelCase = mReg.curator.regression.listCases({ actor: mb }).find((c) => c.id === driftCaseId)!;
      expect(afterModelCase.revalidationStatus).toBe("needs_revalidation");
      expect(afterModelCase.driftReasons).toContain("model_changed");
    } finally {
      malRt.modules.close();
      malRt.store.close();
      vi.stubEnv("KEELBAY_HOME", homeDir);
    }
  }, 60_000);

  it("BA-V2-03, BA-V2-04, BA-V2-07 & BA-V2-08: cumulative_version 5 fail-open closures, v1+v2 coexistence dedup, ActiveDeliveryIndex external invalidation recovery, and heavy-escape <=15KiB budget", async () => {
    const regression = reg().curator.regression;

    // 1) BA-V2-04: Active legacy `regcase/v1` + new canonical `regcase/v2` coexistence -> zero dual-counting!
    const v1Coex = legacyV1CaseId("root-coex", builder, "went_well");
    let v2CoexId = "";
    rt.store.tx.run((tx) => {
      rt.store.putRecord(tx, "curator.regression_cases", v1Coex, {
        id: v1Coex,
        root: "root-coex",
        family: `${builder}:coex`,
        actor: builder,
        roomId,
        source: "went_well",
        task: "Legacy coexisting protection case",
        ruleVersion: "v1",
        status: "active",
        at: "2026-12-01T00:00:00.000Z",
      });
      put(tx, rt.store.records<any>("curator.regression_cases"), v1Coex, rt.store.records<any>("curator.regression_cases").get(v1Coex) ?? {
        id: v1Coex,
        root: "root-coex",
        family: `${builder}:coex`,
        actor: builder,
        roomId,
        source: "went_well",
        task: "Legacy coexisting protection case",
        ruleVersion: "v1",
        status: "active",
        at: "2026-12-01T00:00:00.000Z",
      });
      const enrolled = regression.enrollCase(tx, {
        root: "root-coex",
        family: `${builder}:coex`,
        actor: builder,
        roomId,
        source: "went_well",
        task: "Legacy coexisting protection case",
        ruleVersion: "v1",
      })!;
      v2CoexId = enrolled.id;
      expect(enrolled.legacyV1Ids).toContain(v1Coex);
      regression.recordCaseCheck(tx, v2CoexId, {
        checkedAt: "2026-12-26T00:00:00.000Z",
        envFingerprint: "env-coex",
        verdict: "pass",
      });
    });
    expect(regression.listCases({ actor: builder, protectionOnly: true }).filter((c) => c.root === "root-coex")).toHaveLength(1);
    const coexCov = regression.coverageReport("env-coex", { actor: builder });
    expect(coexCov.neverCheckedCount).toBe(0);
    // Read-only reconcile still sees both raw records!
    const coexRec = regression.reconcile();
    expect(coexRec.duplicateRootActors.some((d) => d.root === "root-coex")).toBe(true);

    // 2) BA-V2-03(a)-(e): Isolated RegressionRegistry testing ALL 5 cumulative_version fail-open closures!
    const cumDir = tempDir("keelbay-cum-v2-");
    const cBus = new MemoryBus();
    const cStore = new SqliteSnapshotStore(join(cumDir, "cum.db"));
    const cHost = new Host(cBus, cStore);
    for (const sid of ["a", "b"]) {
      cBus.sessions.set(sid, {
        id: sid,
        workspaceId: "ws",
        provider: "codex",
        harness: "cli",
        host: "local",
        nativeIdentity: `codex:${sid}`,
        displayName: sid.toUpperCase(),
        alias: sid,
        communicationEnabled: true,
        bindingEpoch: 1,
      });
    }
    const cohortMaps = new Map<string, Record<string, any>>();
    const ticketMetas = new Map<string, any>();
    const cumNoiseBase: JudgeNoise = { judge: "test-judge", worse: 0, same: 1, better: 0, readings: 40, differ: 0 };
    const cReg = new RegressionRegistry(cHost, () => ({
      cohortMap: (tid) => cohortMaps.get(tid),
      ticketMeta: (tid) => ticketMetas.get(tid),
      calibrated: true,
      noise: { ...cumNoiseBase, upperBound: conservativeJudgeNoise(cumNoiseBase) },
    }));
    const mkCleanCase = (tx: any, actor: string, root: string, source: "went_well" | "open_defect", family: string) =>
      cReg.enrollCase(tx, { root, family, actor, roomId: "dm_" + actor, source, task: `Task ${root}`, ruleVersion: "v1" })!;

    // 2a) 0-run frozen protection cases MUST NOT be dropped in cumulative_version OR cumulative_regime!
    const unrunProtIds: string[] = [];
    const unrunImpIds: string[] = [];
    cStore.tx.run((tx) => {
      for (let i = 0; i < 10; i++) unrunProtIds.push(mkCleanCase(tx, "a", `p-unrun-${i}`, "went_well", "a:prot").id);
      for (let i = 0; i < 20; i++) unrunImpIds.push(mkCleanCase(tx, "a", `i-unrun-${i}`, "open_defect", "a:imp").id);
    });
    const unrunCm: Record<string, any> = {};
    for (const id of unrunProtIds) unrunCm[id] = { statisticalFamilyKey: "a:prot", partition: "protection", slotGrant: id, root: id };
    for (const id of unrunImpIds) unrunCm[id] = { statisticalFamilyKey: "a:imp", partition: "unseen", slotGrant: id, root: id };
    cohortMaps.set("t-unrun", unrunCm);
    ticketMetas.set("t-unrun", { repeats: 2, envFingerprint: "env-u", baselineVersionId: "base-0", candidateVersionHash: "hash-u" });
    cStore.tx.run((tx) => {
      // Run ONLY 1 of 10 frozen protection cases, plus all 20 improvement wins!
      for (const rep of [1, 2]) {
        cReg.recordRun(tx, { ticketId: "t-unrun", versionId: "ver-u", candidateVersionHash: "hash-u", baselineVersionId: "base-0", envFingerprint: "env-u", case: unrunProtIds[0]!, family: "a:prot", statisticalFamilyKey: "a:prot", arm: "parent", repeat: rep, hard: 1, soft: 0, forbidden: {}, deterministic: true });
        cReg.recordRun(tx, { ticketId: "t-unrun", versionId: "ver-u", candidateVersionHash: "hash-u", baselineVersionId: "base-0", envFingerprint: "env-u", case: unrunProtIds[0]!, family: "a:prot", statisticalFamilyKey: "a:prot", arm: "candidate", repeat: rep, hard: 1, soft: 0, forbidden: {}, deterministic: true });
        for (const iid of unrunImpIds) {
          cReg.recordRun(tx, { ticketId: "t-unrun", versionId: "ver-u", candidateVersionHash: "hash-u", baselineVersionId: "base-0", envFingerprint: "env-u", case: iid, family: "a:imp", statisticalFamilyKey: "a:imp", arm: "parent", repeat: rep, hard: 0, soft: 0, fixed: 0, forbidden: {}, deterministic: true });
          cReg.recordRun(tx, { ticketId: "t-unrun", versionId: "ver-u", candidateVersionHash: "hash-u", baselineVersionId: "base-0", envFingerprint: "env-u", case: iid, family: "a:imp", statisticalFamilyKey: "a:imp", arm: "candidate", repeat: rep, hard: 1, soft: 1, fixed: 1, forbidden: {}, deterministic: true });
        }
      }
    });
    const unrunCum = cReg.gainReport({ actor: "a", versionId: "ver-u", candidateVersionHash: "hash-u", baselineVersionId: "base-0", envFingerprint: "env-u", aggregate: "cumulative_version", stoppingRule: { mode: "fixed_n", targetN: 20 } });
    expect(unrunCum.verdict.verdict).toBe("inconclusive");
    expect(unrunCum.verdict.reasons.some((r) => r.includes("1/10"))).toBe(true);

    // 2b) Missing immutable identity & cross-actor pooling MUST fail closed (never proven)!
    const noHashImpIds: string[] = [];
    cStore.tx.run((tx) => {
      for (let i = 0; i < 10; i++) noHashImpIds.push(mkCleanCase(tx, "a", `nh-a-${i}`, "open_defect", "a:nh").id);
      for (let i = 0; i < 10; i++) noHashImpIds.push(mkCleanCase(tx, "b", `nh-b-${i}`, "open_defect", "b:nh").id);
      for (const rep of [1, 2]) {
        for (let i = 0; i < 10; i++) {
          cReg.recordRun(tx, { ticketId: "t-nh-a", versionId: "ver-nh", case: noHashImpIds[i]!, family: "a:nh", statisticalFamilyKey: "a:nh", arm: "parent", repeat: rep, hard: 0, soft: 0, fixed: 0, forbidden: {}, deterministic: true });
          cReg.recordRun(tx, { ticketId: "t-nh-a", versionId: "ver-nh", case: noHashImpIds[i]!, family: "a:nh", statisticalFamilyKey: "a:nh", arm: "candidate", repeat: rep, hard: 1, soft: 1, fixed: 1, forbidden: {}, deterministic: true });
        }
        for (let i = 10; i < 20; i++) {
          cReg.recordRun(tx, { ticketId: "t-nh-b", versionId: "ver-nh", case: noHashImpIds[i]!, family: "b:nh", statisticalFamilyKey: "b:nh", arm: "parent", repeat: rep, hard: 0, soft: 0, fixed: 0, forbidden: {}, deterministic: true });
          cReg.recordRun(tx, { ticketId: "t-nh-b", versionId: "ver-nh", case: noHashImpIds[i]!, family: "b:nh", statisticalFamilyKey: "b:nh", arm: "candidate", repeat: rep, hard: 1, soft: 1, fixed: 1, forbidden: {}, deterministic: true });
        }
      }
    });
    const noHashRep = cReg.gainReport({ versionId: "ver-nh", aggregate: "cumulative_version", stoppingRule: { mode: "fixed_n", targetN: 20 } });
    expect(noHashRep.verdict.verdict).not.toBe("proven");

    // 2c) OBF alpha_spending MUST NOT weaken safetyAlpha (0.05) + revisitingProtection round 2 break MUST NOT be shadowed by round 1 pass + anti-optional-stopping peek enforcement!
    let revisitProtId = "";
    const obfImpIds: string[] = [];
    cStore.tx.run((tx) => {
      revisitProtId = mkCleanCase(tx, "a", "p-revisit", "went_well", "a:revp").id;
      for (let i = 0; i < 20; i++) obfImpIds.push(mkCleanCase(tx, "a", `obf-i-${i}`, "open_defect", "a:obfi").id);
    });
    ticketMetas.set("t-obf-1", { repeats: 2, envFingerprint: "env-obf", baselineVersionId: "b0", candidateVersionHash: "h-obf" });
    ticketMetas.set("t-obf-2", { repeats: 2, envFingerprint: "env-obf", baselineVersionId: "b0", candidateVersionHash: "h-obf" });
    cohortMaps.set("t-obf-1", {
      [revisitProtId]: { statisticalFamilyKey: "a:revp", partition: "protection", slotGrant: "g1", root: "p-revisit" },
      ...Object.fromEntries(obfImpIds.slice(0, 10).map((id) => [id, { statisticalFamilyKey: "a:obfi", partition: "unseen", slotGrant: id, root: id }])),
    });
    cohortMaps.set("t-obf-2", {
      [revisitProtId]: { statisticalFamilyKey: "a:revp", partition: "protection", slotGrant: "g2", root: "p-revisit" },
      ...Object.fromEntries(obfImpIds.slice(10, 20).map((id) => [id, { statisticalFamilyKey: "a:obfi", partition: "unseen", slotGrant: id, root: id }])),
    });
    cStore.tx.run((tx) => {
      for (const rep of [1, 2]) {
        // Ticket 1: revisitProt PASSES!
        cReg.recordRun(tx, { ticketId: "t-obf-1", versionId: "ver-obf", candidateVersionHash: "h-obf", baselineVersionId: "b0", envFingerprint: "env-obf", case: revisitProtId, family: "a:revp", statisticalFamilyKey: "a:revp", arm: "parent", repeat: rep, hard: 1, soft: 0, forbidden: {}, deterministic: true });
        cReg.recordRun(tx, { ticketId: "t-obf-1", versionId: "ver-obf", candidateVersionHash: "h-obf", baselineVersionId: "b0", envFingerprint: "env-obf", case: revisitProtId, family: "a:revp", statisticalFamilyKey: "a:revp", arm: "candidate", repeat: rep, hard: 1, soft: 0, forbidden: {}, deterministic: true });
        for (const iid of obfImpIds.slice(0, 10)) {
          cReg.recordRun(tx, { ticketId: "t-obf-1", versionId: "ver-obf", candidateVersionHash: "h-obf", baselineVersionId: "b0", envFingerprint: "env-obf", case: iid, family: "a:obfi", statisticalFamilyKey: "a:obfi", arm: "parent", repeat: rep, hard: 0, soft: 0, fixed: 0, forbidden: {}, deterministic: true });
          cReg.recordRun(tx, { ticketId: "t-obf-1", versionId: "ver-obf", candidateVersionHash: "h-obf", baselineVersionId: "b0", envFingerprint: "env-obf", case: iid, family: "a:obfi", statisticalFamilyKey: "a:obfi", arm: "candidate", repeat: rep, hard: 1, soft: 1, fixed: 1, forbidden: {}, deterministic: true });
        }
      }
    });
    // Peek #1 with `maxLooks: 1, lookIndex: 1` (records signature #1!)
    const peek1 = cReg.gainReport({ actor: "a", versionId: "ver-obf", candidateVersionHash: "h-obf", baselineVersionId: "b0", envFingerprint: "env-obf", aggregate: "cumulative_version", stoppingRule: { mode: "alpha_spending", maxLooks: 1, lookIndex: 1, method: "obf" } });
    expect(peek1.verdict.verdict).not.toBe("proven");
    // Now add Ticket 2 where revisitProt HARD-BREAKS!
    cStore.tx.run((tx) => {
      for (const rep of [1, 2]) {
        cReg.recordRun(tx, { ticketId: "t-obf-2", versionId: "ver-obf", candidateVersionHash: "h-obf", baselineVersionId: "b0", envFingerprint: "env-obf", case: revisitProtId, family: "a:revp", statisticalFamilyKey: "a:revp", arm: "parent", repeat: rep, hard: 1, soft: 0, forbidden: {}, deterministic: true });
        cReg.recordRun(tx, { ticketId: "t-obf-2", versionId: "ver-obf", candidateVersionHash: "h-obf", baselineVersionId: "b0", envFingerprint: "env-obf", case: revisitProtId, family: "a:revp", statisticalFamilyKey: "a:revp", arm: "candidate", repeat: rep, hard: 0, soft: 0, forbidden: {}, deterministic: true });
        for (const iid of obfImpIds.slice(10, 20)) {
          cReg.recordRun(tx, { ticketId: "t-obf-2", versionId: "ver-obf", candidateVersionHash: "h-obf", baselineVersionId: "b0", envFingerprint: "env-obf", case: iid, family: "a:obfi", statisticalFamilyKey: "a:obfi", arm: "parent", repeat: rep, hard: 0, soft: 0, fixed: 0, forbidden: {}, deterministic: true });
          cReg.recordRun(tx, { ticketId: "t-obf-2", versionId: "ver-obf", candidateVersionHash: "h-obf", baselineVersionId: "b0", envFingerprint: "env-obf", case: iid, family: "a:obfi", statisticalFamilyKey: "a:obfi", arm: "candidate", repeat: rep, hard: 1, soft: 1, fixed: 1, forbidden: {}, deterministic: true });
        }
      }
    });
    // Ticket 2 break MUST force `rejected` (NEVER shadowed by Ticket 1's pass in seenRoots!), AND safetyAlpha stays 0.05!
    const peek2 = cReg.gainReport({ actor: "a", versionId: "ver-obf", candidateVersionHash: "h-obf", baselineVersionId: "b0", envFingerprint: "env-obf", aggregate: "cumulative_version", stoppingRule: { mode: "alpha_spending", maxLooks: 1, lookIndex: 1, method: "obf" } });
    expect(peek2.verdict.verdict).toBe("rejected");
    expect((peek2.scope as any).safetyAlpha).toBe(0.05);

    // 2d) Persisted SQLite `alpha_spending` anti-optional-stopping (`PG1-L`): pre-registered milestone `[20]` auto-seals at n=20!
    const pkId = { actor: "a", versionId: "ver-pk", candidateVersionHash: "h-pk", baselineVersionId: "b0", envFingerprint: "env-pk" };
    const cleanPeekImp: string[] = [];
    cStore.tx.run((tx) => {
      cReg.registerStoppingPlan(tx, pkId, { mode: "alpha_spending", maxLooks: 1, method: "obf" });
      for (let i = 0; i < 21; i++) cleanPeekImp.push(mkCleanCase(tx, "a", `pk-i-${i}`, "open_defect", "a:pki").id);
      for (const rep of [1, 2]) {
        for (const iid of cleanPeekImp.slice(0, 10)) {
          cReg.recordRun(tx, { ticketId: "t-pk-1", versionId: "ver-pk", candidateVersionHash: "h-pk", baselineVersionId: "b0", envFingerprint: "env-pk", case: iid, family: "a:pki", statisticalFamilyKey: "a:pki", arm: "parent", repeat: rep, hard: 0, soft: 0, fixed: 0, forbidden: {}, deterministic: true });
          cReg.recordRun(tx, { ticketId: "t-pk-1", versionId: "ver-pk", candidateVersionHash: "h-pk", baselineVersionId: "b0", envFingerprint: "env-pk", case: iid, family: "a:pki", statisticalFamilyKey: "a:pki", arm: "candidate", repeat: rep, hard: 1, soft: 1, fixed: 1, forbidden: {}, deterministic: true });
        }
      }
      const early = cReg.commitAnalysisLook(tx, pkId);
      expect(early.lookIndex).toBe(0);
      expect(early.reason).toContain("pre_registered_look_milestone_not_reached");
    });
    const pk1 = cReg.gainReport({ ...pkId, aggregate: "cumulative_version", stoppingRule: { mode: "alpha_spending", maxLooks: 1, lookIndex: 1, method: "obf" } });
    expect(pk1.verdict.verdict).toBe("not_proven");
    cStore.tx.run((tx) => {
      for (const rep of [1, 2]) {
        for (const iid of cleanPeekImp.slice(10, 20)) {
          cReg.recordRun(tx, { ticketId: "t-pk-2", versionId: "ver-pk", candidateVersionHash: "h-pk", baselineVersionId: "b0", envFingerprint: "env-pk", case: iid, family: "a:pki", statisticalFamilyKey: "a:pki", arm: "parent", repeat: rep, hard: 0, soft: 0, fixed: 0, forbidden: {}, deterministic: true });
          cReg.recordRun(tx, { ticketId: "t-pk-2", versionId: "ver-pk", candidateVersionHash: "h-pk", baselineVersionId: "b0", envFingerprint: "env-pk", case: iid, family: "a:pki", statisticalFamilyKey: "a:pki", arm: "candidate", repeat: rep, hard: 1, soft: 1, fixed: 1, forbidden: {}, deterministic: true });
        }
      }
      for (const rep of [1, 2]) {
        cReg.recordRun(tx, { ticketId: "t-pk-3", versionId: "ver-pk", candidateVersionHash: "h-pk", baselineVersionId: "b0", envFingerprint: "env-pk", case: cleanPeekImp[20]!, family: "a:pki", statisticalFamilyKey: "a:pki", arm: "parent", repeat: rep, hard: 0, soft: 0, fixed: 0, forbidden: {}, deterministic: true });
        cReg.recordRun(tx, { ticketId: "t-pk-3", versionId: "ver-pk", candidateVersionHash: "h-pk", baselineVersionId: "b0", envFingerprint: "env-pk", case: cleanPeekImp[20]!, family: "a:pki", statisticalFamilyKey: "a:pki", arm: "candidate", repeat: rep, hard: 1, soft: 1, fixed: 1, forbidden: {}, deterministic: true });
      }
    });
    const pkCheat = cReg.gainReport({ ...pkId, aggregate: "cumulative_version", stoppingRule: { mode: "alpha_spending", maxLooks: 1, lookIndex: 1, method: "obf" } });
    expect(pkCheat.verdict.verdict).toBe("not_proven");
    expect(pkCheat.verdict.reasons.some((r) => r.includes("alpha_spending_budget_exhausted"))).toBe(true);

    // 2e) Same-version `family_key_mismatch` + hard regression MUST force `rejected` (never silently washed out to `proven`)!
    const washImp: string[] = [];
    let washProtId = "";
    cStore.tx.run((tx) => {
      washProtId = mkCleanCase(tx, "a", "p-wash", "went_well", "a:washp").id;
      for (let i = 0; i < 20; i++) washImp.push(mkCleanCase(tx, "a", `w-i-${i}`, "open_defect", "a:washi").id);
      for (const rep of [1, 2]) {
        for (const iid of washImp) {
          cReg.recordRun(tx, { ticketId: "t-wash-good", versionId: "ver-wash", candidateVersionHash: "h-wash", baselineVersionId: "b0", envFingerprint: "env-wash", case: iid, family: "a:washi", statisticalFamilyKey: "a:washi", arm: "parent", repeat: rep, hard: 0, soft: 0, fixed: 0, forbidden: {}, deterministic: true });
          cReg.recordRun(tx, { ticketId: "t-wash-good", versionId: "ver-wash", candidateVersionHash: "h-wash", baselineVersionId: "b0", envFingerprint: "env-wash", case: iid, family: "a:washi", statisticalFamilyKey: "a:washi", arm: "candidate", repeat: rep, hard: 1, soft: 1, fixed: 1, forbidden: {}, deterministic: true });
        }
        // Ticket 2 for SAME version has mismatched family key AND deterministic hard regression!
        cStore.putRecord(tx, "curator.regression_runs", `wash-p-${rep}`, { ticketId: "t-wash-bad", versionId: "ver-wash", candidateVersionHash: "h-wash", baselineVersionId: "b0", envFingerprint: "env-wash", case: washProtId, family: "prot-wrong", statisticalFamilyKey: "prot-wrong", arm: "parent", repeat: rep, hard: 1, soft: 0, forbidden: {}, deterministic: true });
        cStore.putRecord(tx, "curator.regression_runs", `wash-c-${rep}`, { ticketId: "t-wash-bad", versionId: "ver-wash", candidateVersionHash: "h-wash", baselineVersionId: "b0", envFingerprint: "env-wash", case: washProtId, family: "prot-wrong", statisticalFamilyKey: "prot-wrong", arm: "candidate", repeat: rep, hard: 0, soft: 0, forbidden: {}, deterministic: true });
      }
    });
    const cRegReload = new RegressionRegistry(new Host(cBus, cStore), () => ({ calibrated: true }));
    const washRep = cRegReload.gainReport({ actor: "a", versionId: "ver-wash", candidateVersionHash: "h-wash", baselineVersionId: "b0", envFingerprint: "env-wash", aggregate: "cumulative_version", stoppingRule: { mode: "fixed_n", targetN: 20 } });
    expect(washRep.verdict.verdict).toBe("rejected");
    cStore.close();

    // 3) BA-V2-07: ActiveDeliveryIndex immediately re-tracks a Work when external acceptance invalidation unseals it!
    const wDeliv = (await call("work_start", {
      roomId,
      assignee: builder,
      objective: "Delivery acceptance invalidation recovery",
      completionPolicy: "delivery",
      requiredItems: ["result"],
      effect: "local",
      idempotencyKey: "ba-v2-07-start",
    })) as any;
    await call(
      "work_submit",
      {
        workId: wDeliv.workId,
        attemptId: wDeliv.attemptId,
        items: [{ name: "result", text: "Delivered artifact" }],
        idempotencyKey: "ba-v2-07-sub",
      },
      builder,
    );
    expect(workSvc().roomDeliveries()?.[roomId]?.count).toBeGreaterThanOrEqual(1);
    expect(workSvc().roomDeliveries()?.[roomId]?.workId).toBe(wDeliv.workId);
    const wView = (await call("work_get", { workId: wDeliv.workId })) as any;
    await call("work_accept", {
      workId: wDeliv.workId,
      attemptIds: [wDeliv.attemptId],
      expectedRevision: wView.revision,
      idempotencyKey: "ba-v2-07-acc",
      note: "Sealed temporarily",
    });
    expect(workSvc().roomDeliveries()?.[roomId]?.workId).not.toBe(wDeliv.workId);
    // Externally invalidate the acceptance (simulating external grant revocation / rebind / retire)!
    rt.store.tx.run((tx) => {
      rt.store.acceptances.retire(tx, wDeliv.workId, "external_revoke", "invalidated");
    });
    expect(workSvc().roomDeliveries()?.[roomId]?.workId).toBe(wDeliv.workId);

    // 4) BA-V2-08: Heavy-escape (`\n`/`\"`) >18KiB first excerpt in `keelbay_context_export` AND `keelbay_memory_search` stay strictly < 16KiB with zero MCP truncation!
    const heavyEscapeText = 'line "quoted" \\ slash\n'.repeat(850); // ~18.7 KiB raw, >22 KiB JSON-escaped!
    const heavyMsg = await rt.bus.send({
      conversationId: roomId,
      target: { kind: "room", id: roomId },
      senderId: "user",
      text: heavyEscapeText,
      idempotencyKey: "ba-v2-08-heavy",
    });
    const heavySearch = (await call("search", { roomId, query: "", limit: 30 })) as any;
    const heavyRow = heavySearch.matches.find((m: any) => m.messageId === heavyMsg.message.id);
    const expSel = { refs: [heavyRow.ref], source: roomId, recipient: builder, allowLearning: true, objective: "Heavy export" };
    const { preview: expPrev } = (await call("context_preview", expSel)) as any;
    const expRes = (await call("context_export", { selection: expSel, preview: expPrev })) as any;
    expect(Buffer.byteLength(JSON.stringify(expRes), "utf8")).toBeLessThanOrEqual(15 * 1024);
    const expWire = serializeWithMcpBudget("keelbay_context_export", expRes);
    expect(Buffer.byteLength(expWire, "utf8")).toBeLessThanOrEqual(16 * 1024);
    expect(JSON.parse(expWire).truncatedByBudget).toBeUndefined();

    // Oversized memory with heavy `\n`/`\"` escapes returned via `keelbay_memory_search` (with full `notice` wrapper!)
    await call("learning_configure", {
      expectedRevision: (await call("learning_overview")).policy.revision,
      enabled: ["memory"],
      dailySteps: 120,
      idleSeconds: 1,
      paused: false,
    });
    const heavyGrant = (await call("context_grant", { selection: expSel, preview: expPrev, idempotencyKey: "ba-v2-08-grant" })) as any;
    const memVer = (await call("memory_propose", {
      scope: { kind: "room", id: roomId },
      topic: "heavy-escape-mem",
      kind: "decision",
      content: "short",
      grants: [heavyGrant.id],
    })) as any;
    // Inject an oversized heavy-escape content directly on the stored version to stress Daemon trim + `notice` envelope!
    rt.store.tx.run((tx) => {
      const assets = rt.store.records<any>("learning.assets");
      const asset = assets.get(memVer.assetId);
      if (asset) {
        const nextAsset = {
          ...asset,
          versions: asset.versions.map((v: any) => (v.id === memVer.id ? { ...v, content: heavyEscapeText } : v)),
        };
        rt.store.putRecord(tx, "learning.assets", asset.id, nextAsset);
        put(tx, assets, asset.id, nextAsset);
      }
      const liveV = reg().version(memVer.id);
      if (liveV) (liveV as any).content = heavyEscapeText;
    });
    const ovMem = (await call("learning_overview")).versions.find((v: any) => v.id === memVer.id);
    await call("asset_decide", {
      assetId: ovMem.assetId,
      expectedRevision: ovMem.revision,
      version: ovMem.id,
      hash: ovMem.hash,
      action: "adopt",
      reason: "Test heavy escape trim",
    });
    const memSearchRes = (await call("memory_search", { query: "heavy-escape-mem", roomId }, builder)) as any;
    expect(Buffer.byteLength(JSON.stringify(memSearchRes), "utf8")).toBeLessThanOrEqual(16 * 1024);
    const memWire = serializeWithMcpBudget("keelbay_memory_search", memSearchRes);
    expect(Buffer.byteLength(memWire, "utf8")).toBeLessThanOrEqual(16 * 1024);
    expect(JSON.parse(memWire).truncatedByBudget).toBeUndefined();
  });

  it("PA-V3-01 & PA-V3-02: persisted alpha_spending survives SQLite restart, concurrent/out-of-order reads stay idempotent, per-row splitEnv/splitHash/noBaseline fail closed, and ROOT_BASELINE_ID works cleanly", async () => {
    const dbDir = tempDir("keelbay-pa-v3-persist-");
    const dbPath = join(dbDir, "keelbay.db");
    const mkRuntime = () => {
      const bus = new MemoryBus();
      const store = new SqliteSnapshotStore(dbPath);
      const host = new Host(bus, store);
      bus.sessions.set("a", {
        id: "a",
        workspaceId: "ws",
        provider: "codex",
        harness: "cli",
        host: "local",
        nativeIdentity: "codex:a",
        displayName: "A",
        alias: "a",
        communicationEnabled: true,
        bindingEpoch: 1,
      });
      const reg = new RegressionRegistry(host, () => ({ calibrated: true }));
      return { bus, store, host, reg };
    };

    const idA = {
      actor: "a",
      versionId: "v-alpha",
      candidateVersionHash: "h-alpha",
      baselineVersionId: ROOT_BASELINE_ID,
      envFingerprint: "env-a",
    };
    const idB = {
      actor: "a",
      versionId: "v-beta",
      candidateVersionHash: "h-beta",
      baselineVersionId: ROOT_BASELINE_ID,
      envFingerprint: "env-a",
    };

    // Session 1: pre-register alpha_spending(maxLooks: 1, bonferroni) BEFORE runs, write 20 winning cases out-of-order.
    let s1 = mkRuntime();
    try {
      s1.store.tx.run((tx) => {
        s1.reg.registerStoppingPlan(tx, idA, { mode: "alpha_spending", maxLooks: 1, method: "bonferroni" });
        s1.reg.registerStoppingPlan(tx, idB, { mode: "fixed_n", targetN: 20 });
        for (let i = 19; i >= 0; i--) {
          const ca = s1.reg.enrollCase(tx, { root: `pa3-a-${i}`, family: "a:p", actor: "a", roomId: "dm_a", source: "open_defect", task: `A ${i}`, ruleVersion: "v1" })!;
          for (const repeat of [2, 1]) {
            s1.reg.recordRun(tx, { ...idA, ticketId: `ta-${i}`, case: ca.id, family: "a:p", arm: "candidate", repeat, hard: 1, soft: 1, fixed: 1, forbidden: {}, deterministic: true });
            s1.reg.recordRun(tx, { ...idA, ticketId: `ta-${i}`, case: ca.id, family: "a:p", arm: "parent", repeat, hard: 0, soft: 0, fixed: 0, forbidden: {}, deterministic: true });
          }
        }
      });

      // Look 1/1 auto-sealed at pre-registered milestone `n = 20` on the write side (`PG1-L`),
      // and confirming via `commitAnalysisLook` is 100% idempotent!
      s1.store.tx.run((tx) => {
        const l1 = s1.reg.commitAnalysisLook(tx, idA);
        const l1Again = s1.reg.commitAnalysisLook(tx, idA);
        expect(l1.lookIndex).toBe(1);
        expect(l1.alreadyCommitted).toBe(true);
        expect(l1Again.lookIndex).toBe(1);
        expect(l1Again.alreadyCommitted).toBe(true);
        expect(l1Again.cohortSig).toBe(l1.cohortSig);
      });

      // Concurrent read-only queries on the same committed cohort all return `proven` with look=1!
      const [q1, q2, q3] = await Promise.all([
        Promise.resolve(s1.reg.gainReport({ ...idA, aggregate: "cumulative_version" })),
        Promise.resolve(s1.reg.gainReport({ ...idA, aggregate: "cumulative_version", stoppingRule: { mode: "alpha_spending", maxLooks: 1, lookIndex: 1, method: "bonferroni" } })),
        Promise.resolve(s1.reg.gainReport({ ...idA, aggregate: "cumulative_version" })),
      ]);
      expect(q1.verdict.verdict).toBe("proven");
      expect(q2.verdict.verdict).toBe("proven");
      expect(q3.verdict.verdict).toBe("proven");
      expect((q1.scope as any).interimLooksUsed).toBe(1);

      // Now add case 21 (optional stopping peek #2!).
      s1.store.tx.run((tx) => {
        const extra = s1.reg.enrollCase(tx, { root: "pa3-a-20", family: "a:p", actor: "a", roomId: "dm_a", source: "open_defect", task: "A 20", ruleVersion: "v1" })!;
        for (const repeat of [1, 2]) {
          s1.reg.recordRun(tx, { ...idA, ticketId: "ta-20", case: extra.id, family: "a:p", arm: "parent", repeat, hard: 0, soft: 0, fixed: 0, forbidden: {}, deterministic: true });
          s1.reg.recordRun(tx, { ...idA, ticketId: "ta-20", case: extra.id, family: "a:p", arm: "candidate", repeat, hard: 1, soft: 1, fixed: 1, forbidden: {}, deterministic: true });
        }
      });
      const afterExtraBeforeRestart = s1.reg.gainReport({ ...idA, aggregate: "cumulative_version", stoppingRule: { mode: "alpha_spending", maxLooks: 1, lookIndex: 1, method: "bonferroni" } });
      expect(afterExtraBeforeRestart.verdict.verdict).toBe("not_proven");
      expect(afterExtraBeforeRestart.verdict.reasons[0]).toContain("alpha_spending_budget_exhausted");
    } finally {
      s1.store.close();
    }

    // Session 2: FULL SQLite close + reopen -> persisted look budget MUST STILL block optional stopping on `idA`,
    // while `idB` (independent version!) reaches `proven` cleanly!
    const s2 = mkRuntime();
    try {
      const afterRestart = s2.reg.gainReport({ ...idA, aggregate: "cumulative_version", stoppingRule: { mode: "alpha_spending", maxLooks: 1, lookIndex: 1, method: "bonferroni" } });
      expect(afterRestart.verdict.verdict).toBe("not_proven");
      expect(afterRestart.verdict.reasons[0]).toContain("alpha_spending_budget_exhausted");

      // Version B has its own independent pre-registered fixed_n(20) plan!
      s2.store.tx.run((tx) => {
        for (let i = 0; i < 20; i++) {
          const cb = s2.reg.enrollCase(tx, { root: `pa3-b-${i}`, family: "a:pb", actor: "a", roomId: "dm_a", source: "open_defect", task: `B ${i}`, ruleVersion: "v1" })!;
          for (const repeat of [1, 2]) {
            s2.reg.recordRun(tx, { ...idB, ticketId: "tb-1", case: cb.id, family: "a:pb", arm: "parent", repeat, hard: 0, soft: 0, fixed: 0, forbidden: {}, deterministic: true });
            s2.reg.recordRun(tx, { ...idB, ticketId: "tb-1", case: cb.id, family: "a:pb", arm: "candidate", repeat, hard: 1, soft: 1, fixed: 1, forbidden: {}, deterministic: true });
          }
        }
      });
      const repB = s2.reg.gainReport({ ...idB, aggregate: "cumulative_version" });
      expect(repB.verdict.verdict).toBe("proven");

      // Per-row intra-ticket `splitEnv` & `splitHash` MUST be caught with `integrity.status === "mismatch_detected"`!
      const idSplit = { actor: "a", versionId: "v-split", candidateVersionHash: "h-s1", baselineVersionId: "b0", envFingerprint: "env-s1" };
      s2.store.tx.run((tx) => {
        s2.reg.registerStoppingPlan(tx, idSplit, { mode: "fixed_n", targetN: 20 });
        for (let i = 0; i < 20; i++) {
          const cs = s2.reg.enrollCase(tx, { root: `pa3-s-${i}`, family: "a:ps", actor: "a", roomId: "dm_a", source: "open_defect", task: `S ${i}`, ruleVersion: "v1" })!;
          for (const repeat of [1, 2]) {
            s2.reg.recordRun(tx, { ...idSplit, ...(i >= 10 ? { envFingerprint: "env-s2" } : {}), ticketId: "ts-1", case: cs.id, family: "a:ps", arm: "parent", repeat, hard: 0, soft: 0, fixed: 0, forbidden: {}, deterministic: true });
            s2.reg.recordRun(tx, { ...idSplit, ...(i >= 10 ? { envFingerprint: "env-s2" } : {}), ticketId: "ts-1", case: cs.id, family: "a:ps", arm: "candidate", repeat, hard: 1, soft: 1, fixed: 1, forbidden: {}, deterministic: true });
          }
        }
      });
      const repSplit = s2.reg.gainReport({ ...idSplit, aggregate: "cumulative_version" });
      expect(repSplit.verdict.verdict).toBe("inconclusive");
      expect(repSplit.integrity.status).toBe("mismatch_detected");
      expect(repSplit.integrity.identityMismatchedRuns.length).toBe(40);
    } finally {
      s2.store.close();
    }
  });

  it("PA-V3-03 & PA-V3-05: real production multi-ticket continuation in Replay reaches cumulative_version proven AND shared-reader >=2 invariants fail-closed at budget=1", async () => {
    const bindings = defaultModelBindings({ codex: false, antigravity: true })!;
    await call("learning_configure", {
      enabled: ["individual"],
      autoCapture: true,
      dailySteps: 400,
      idleSeconds: 1,
      paused: false,
      expectedRevision: 0,
      models: { bindings, dailyCalls: 200, perRoot: 50, timeoutSeconds: 30 },
    });

    // 1) PA-V3-03: Real production multi-batch accumulation via `keelbay_replay_begin` (Batch 1 + Batch 2 `continuation: true`)!
    const msg = await rt.bus.send({
      conversationId: roomId,
      target: { kind: "room", id: roomId },
      senderId: "user",
      text: "Always emit exact integer totals",
      idempotencyKey: "pa3-cont-msg",
    });
    const sr = (await call("search", { roomId, query: "", limit: 30 })) as any;
    const msgRow = sr.matches.find((m: any) => m.messageId === msg.message.id);
    const sel = { refs: [msgRow.ref], source: roomId, recipient: builder, allowLearning: true, objective: "Multi-batch test" };
    const { preview } = (await call("context_preview", sel)) as any;
    const g = (await call("context_grant", { selection: sel, preview, idempotencyKey: "pa3-cont-grant" })) as any;

    const mkBatchSet = (batchNum: number, unseenStart: number) =>
      reg().curator.replay.sets.freezeAuto({
        actor: builder,
        room: roomId,
        salt: `pa3-batch-${batchNum}`,
        cases: [
          { sourceId: "pa3-src-0", partition: "source", sample: { family: "pa3-src", task: "Source sum task", expected: "OK" } },
          { sourceId: "pa3-prot-0", specimenKey: "pa3-prot-0", partition: "protection", sample: { family: "pa3-prot", task: "Protection invariant task", expected: "OK" } },
          ...Array.from({ length: 10 }, (_, k) => ({
            sourceId: `pa3-uns-${unseenStart + k}`,
            specimenKey: `pa3-uns-${unseenStart + k}`,
            partition: "unseen" as const,
            sample: { family: "pa3-unseen", task: `Unseen defect task ${unseenStart + k}`, expected: "OK" },
          })),
        ],
      });

    const set1 = mkBatchSet(1, 0);
    const set2 = mkBatchSet(2, 10);

    let candId = "";
    let candHash = "";
    rt.store.command(rt.bus, (tx) => {
      const v = reg().propose(
        tx,
        "individual",
        { grants: [g.id], topic: "Multi-batch PB", scope: { kind: "room", id: roomId } },
        "playbook",
        JSON.stringify({
          kind: "playbook",
          instructions: "Return exact integer totals.",
          applies: "Totals",
          excludes: "Chat",
          rules: [{ id: "r1", principle: "Emit OK", except: "None", verify: "Exact match", stop: "Empty" }],
        }),
        { study: "study-pa3-cont" },
      );
      candId = v.id;
      candHash = v.hash;
      reg().curator.replay.sets.bind(tx, set1.id, "study-pa3-cont");
      const akRow = {
        refs: ["assess_conv", roomId, "conv-pa3-cont", builder, g.id],
        root: "pa3-src-root",
        originals: [{ task: "Source sum task" }],
        decision: {
          hard: 1,
          align: 0,
          eff: 0,
          proc: 0,
          cause: "practice",
          mechanism: "pa3_sum_mech",
          finding: "Missing exact integer total check.",
        },
      };
      rt.store.putRecord(tx, "curator.loss", "ak1", akRow);
      put(tx, rt.store.records<any>("curator.loss"), "ak1", akRow);
      const jobObj = {
        id: "job-study-pa3-cont",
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
          key: "study-pa3-cont",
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
    vi.spyOn(reg().curator.research, "reviewed").mockReturnValue(true);
    vi.spyOn(reg().curator.research, "retained").mockReturnValue(true);

    // Batch 1 opens via `keelbay_replay_begin` and AUTOMATICALLY pre-registers `fixed_n(20)` BEFORE any runs!
    const batch1 = (await call("replay_begin", {
      version: candId,
      hash: candHash,
      set: set1.id,
      repeats: 2,
    })) as any;
    expect(batch1.id).toBe(candId);
    expect(batch1.baselineVersionId).toBe(ROOT_BASELINE_ID);
    const autoPlan = reg().curator.regression.getStoppingPlan({
      actor: builder,
      versionId: candId,
      candidateVersionHash: candHash,
      baselineVersionId: ROOT_BASELINE_ID,
      envFingerprint: batch1.envFingerprint,
    });
    expect(autoPlan?.mode).toBe("fixed_n");
    expect(autoPlan?.targetN).toBe(20);
    expect(autoPlan?.registeredBeforeEvidence).toBe(true);

    const executedKeys = new Set<string>();
    const driveTicket = async (ticketId: string) => {
      const rep = (await call("replay_report", { ticket: ticketId })) as any;
      const setObj = reg().curator.replay.sets.get(rep.ticket.set);
      // Execute all base/candidate lanes first, then vote lanes through real `Replay.prepare().accept()`!
      const execSteps = rep.steps.filter((s: any) => s.choice === "base" || s.choice === "candidate");
      const voteSteps = rep.steps.filter((s: any) => s.choice === "forward" || s.choice === "reverse");
      for (const s of execSteps) {
        const slot = setObj.cases[s.index]!;
        const req = reg().curator.replay.stepRequest(ticketId, s.step);
        executedKeys.add(req.key);
        const step = reg().curator.replay.prepare(req);
        const resVal = s.choice === "candidate" || slot.partition === "protection" ? "OK" : "WRONG";
        rt.store.command(rt.bus, (tx) => step.accept(JSON.stringify({ result: resVal, basis: "verified" }), tx));
      }
      for (const s of voteSteps) {
        const slot = setObj.cases[s.index]!;
        const req = reg().curator.replay.stepRequest(ticketId, s.step);
        executedKeys.add(req.key);
        const step = reg().curator.replay.prepare(req);
        const winner =
          slot.partition === "protection"
            ? "tie"
            : s.choice === "reverse"
              ? "A"
              : "B";
        rt.store.command(rt.bus, (tx) =>
          step.accept(JSON.stringify({ winner, basis: "exact match", quote: "task" }), tx),
        );
      }
    };

    await driveTicket(batch1.id);
    const afterB1 = (await call("learning_gain_report", {
      actor: builder,
      versionId: candId,
      candidateVersionHash: candHash,
      baselineVersionId: ROOT_BASELINE_ID,
      envFingerprint: batch1.envFingerprint,
      aggregate: "cumulative_version",
      spec: "standard",
    })) as any;
    expect(afterB1.verdict.verdict).toBe("not_proven");
    expect(afterB1.improvementHoldoutCount).toBe(10);

    // Without `continuation: true`, opening `set2` MUST STILL fail with `frozen_replay`!
    expect(() =>
      call("replay_begin", { version: candId, hash: candHash, set: set2.id, repeats: 2 }),
    ).toThrow(/frozen_replay/);

    // With `continuation: true` + altered stoppingRule, MUST fail with `stopping_plan_mode_mismatch`!
    expect(() =>
      call("replay_begin", {
        version: candId,
        hash: candHash,
        set: set2.id,
        repeats: 2,
        continuation: true,
        stoppingRule: { mode: "alpha_spending", maxLooks: 2, method: "bonferroni" },
      }),
    ).toThrow(/stopping_plan_mode_mismatch/);

    // Real production continuation batch opens cleanly with deterministic `${v.id}:batch:...` ticket ID!
    const batch2 = (await call("replay_begin", {
      version: candId,
      hash: candHash,
      set: set2.id,
      repeats: 2,
      continuation: true,
    })) as any;
    expect(batch2.id).toMatch(new RegExp(`^${candId}:batch:[0-9a-f]{12}$`));
    await driveTicket(batch2.id);

    // `PG1-A`: WITHOUT verified independent per-lane session receipts, deterministic checks alone
    // MUST NOT certify `proven` (`execution_independence_unverified`)!
    const afterB2NoReceipts = (await call("learning_gain_report", {
      actor: builder,
      versionId: candId,
      candidateVersionHash: candHash,
      baselineVersionId: ROOT_BASELINE_ID,
      envFingerprint: batch1.envFingerprint,
      aggregate: "cumulative_version",
      spec: "standard",
    })) as any;
    expect(afterB2NoReceipts.verdict.verdict).toBe("not_proven");
    expect(afterB2NoReceipts.verdict.reasons[0]).toContain("execution_independence_unverified");

    // WITH independent per-lane session receipts recorded, cumulative_version reaches `proven` cleanly!
    const realByKey = reg().runtime.byKey.bind(reg().runtime);
    const byKeySpy = vi.spyOn(reg().runtime, "byKey").mockImplementation((k: string) =>
      executedKeys.has(k) ? ({ model: { receipt: { session: `ind-sess-${k}` } } } as any) : realByKey(k),
    );
    try {
      const afterB2 = (await call("learning_gain_report", {
        actor: builder,
        versionId: candId,
        candidateVersionHash: candHash,
        baselineVersionId: ROOT_BASELINE_ID,
        envFingerprint: batch1.envFingerprint,
        aggregate: "cumulative_version",
        spec: "standard",
      })) as any;
      expect(afterB2.verdict.verdict).toBe("proven");
      expect(afterB2.improvementHoldoutCount).toBe(20);
      expect(afterB2.scope.includedTickets).toEqual([batch1.id, batch2.id]);
      expect(afterB2.scope.executionIndependent).toBe(true);
      expect(afterB2.integrity.status).toBe("ok");
    } finally {
      byKeySpy.mockRestore();
    }

    // 2) PA-V3-05: Shared-reader `budget = 1` with >=2 `tier: "invariant"` cases MUST fail-closed (no consolidation)!
    const lead = "s_lead";
    const selLead = { refs: [msgRow.ref], source: roomId, recipient: lead, allowLearning: true, objective: "Shared lead grant" };
    const { preview: prevLead } = (await call("context_preview", selLead)) as any;
    const gLead = (await call("context_grant", { selection: selLead, preview: prevLead, idempotencyKey: "pa3-shared-lead-grant" })) as any;

    let baseSharedId = "";
    let inv2CaseId = "";
    let svAssetId = "";
    let svHash = "";
    rt.store.command(rt.bus, (tx) => {
      const sv = reg().propose(
        tx,
        "individual",
        { grants: [g.id, gLead.id], topic: "Shared Room Skill", scope: { kind: "room", id: roomId } },
        "skill",
        JSON.stringify({
          kind: "skill",
          instructions: "Shared skill instructions.",
          applies: "Room tasks",
          excludes: "None",
          rules: [{ id: "sr1", principle: "Be clear", except: "None", verify: "Clear", stop: "Done" }],
          references: [{ title: "shared-guide", body: "Always write concise room updates." }],
        }),
      );
      baseSharedId = sv.id;
      svAssetId = sv.assetId;
      svHash = sv.hash;
    });
    const svDesc = reg().describe(reg().version(baseSharedId)!);
    const usableSpy = vi.spyOn(reg(), "usable").mockImplementation((v) => v.id === baseSharedId);
    try {
      await call("asset_decide", {
        assetId: svAssetId,
        version: baseSharedId,
        hash: svHash,
        expectedRevision: svDesc.revision,
        action: "adopt",
        reason: "Adopt shared room skill for PA-V3-05",
      });
      const sharedWork = (await call("work_start", {
        roomId,
        assignee: builder,
        objective: "Shared consolidation source task",
        effect: "local",
        requiredItems: ["result"],
        idempotencyKey: "pa3-shared-work-1",
      })) as any;
      await call(
        "work_submit",
        {
          workId: sharedWork.workId,
          attemptId: sharedWork.attemptId,
          items: [{ name: "result", text: "Shared output" }],
          idempotencyKey: "pa3-shared-work-sub-1",
        },
        builder,
      );
      rt.store.command(rt.bus, (tx) => {
        const ak = "shared-ak-0";
        const lossRow = {
          refs: ["assess", "feedback", sharedWork.workId, sharedWork.attemptId, g.id],
          root: `shared-src-root-0`,
          declared: [baseSharedId],
          decision: {
            hard: 1,
            align: 0,
            eff: 0,
            proc: 0,
            cause: "practice",
            mechanism: "shared_rule_gap",
            finding: "Needs shared update",
          },
        };
        rt.store.putRecord(tx, "curator.loss", ak, lossRow);
        put(tx, rt.store.records<any>("curator.loss"), ak, lossRow);
        const changes = rt.store.records<any>("curator.changes");
        const chRow = {
          version: baseSharedId,
          assessment: ak,
          grants: [g.id, gLead.id],
          due: new Date(Date.now() - 60_000).toISOString(),
        };
        rt.store.putRecord(tx, "curator.changes", "shared-req-0", chRow);
        put(tx, changes, "shared-req-0", chRow);

        // Enroll 2 `tier: "invariant"` protection cases for `builder` (exceeds shared-reader `budget: 1`!)
        // and 1 `tier: "invariant"` protection case for `lead`.
        reg().curator.regression.enrollCase(tx, {
          root: "shared-inv-b1",
          family: "builder:sec",
          actor: builder,
          roomId,
          tier: "invariant",
          source: "went_well",
          task: "Shared invariant B1",
          ruleVersion: "v1",
        });
        const inv2 = reg().curator.regression.enrollCase(tx, {
          root: "shared-inv-b2",
          family: "builder:sec",
          actor: builder,
          roomId,
          tier: "invariant",
          source: "went_well",
          task: "Shared invariant B2",
          ruleVersion: "v1",
        })!;
        inv2CaseId = inv2.id;
        reg().curator.regression.enrollCase(tx, {
          root: "shared-inv-l1",
          family: "lead:sec",
          actor: lead,
          roomId,
          tier: "invariant",
          source: "went_well",
          task: "Shared invariant L1",
          ruleVersion: "v1",
        });
      });
      const sigSpy = vi.spyOn(reg().curator.research, "signal").mockReturnValue({
        key: "shared-ak-0",
        mode: "individual",
        actor: builder,
        scope: { kind: "room", id: roomId },
        grants: [g.id],
        root: "shared-src-root-0",
        records: [{ ref: "S1", phase: "attempt-1/output/result", text: "Shared output" }],
        authority: [],
        refs: ["assess", "feedback", sharedWork.workId, sharedWork.attemptId, g.id],
        declared: new Set([baseSharedId]),
        originals: [{ task: "Shared consolidation source task" }],
        decision: {
          hard: 1,
          align: 0,
          eff: 0,
          proc: 0,
          cause: "practice",
          mechanism: "shared_rule_gap",
          finding: "Needs shared update",
          first: { ref: "S1", phase: "attempt-1/output/result", quote: "Shared output" },
          counterevidence: [],
        },
      } as any);
      try {
        const advBlocked = reg().curator.pipeline.advancePipeline(true);
        expect(advBlocked.scheduled.some((s) => s.startsWith("consolidate:"))).toBe(false);
        expect(
          reg().curator.pipeline.recentDiagnostics().some((d: any) => d.stage === "shared_protection_invariant_budget_insufficient"),
        ).toBe(true);

        // Demote `inv2` to `standard` (so each reader has 1 invariant <= budget 1) -> consolidation schedules cleanly!
        rt.store.tx.run((tx) => {
          const cases = rt.store.records<any>("curator.regression_cases");
          const cur = cases.get(inv2CaseId);
          const next = { ...cur, tier: "standard" };
          rt.store.putRecord(tx, "curator.regression_cases", inv2CaseId, next);
          put(tx, cases, inv2CaseId, next);
        });
        const advAllowed = reg().curator.pipeline.advancePipeline(true);
        expect(
          advAllowed.scheduled.some((s) => s.startsWith("consolidate:")),
          JSON.stringify(reg().curator.pipeline.recentDiagnostics()),
        ).toBe(true);
      } finally {
        sigSpy.mockRestore();
      }
    } finally {
      usableSpy.mockRestore();
    }
  });

  it("PG1-F, PG1-L, PG1-I, PG1-A & PG2-R: fixed_n/alpha_spending write-side sealing, unified ticket split checks, continuation hard-regression veto blocking asset_decide, and order-invariant multi-reader invariants", async () => {
    // 1) PG1-I pure-function contract: incomplete/null stopping plans MUST NEVER allow proven!
    for (const plan of [
      { mode: "fixed_n" as const },
      { mode: "fixed_n" as const, targetN: 20, registeredBeforeEvidence: false },
      { mode: "fixed_n" as const, targetN: 20, registeredBeforeEvidence: null },
      { mode: "alpha_spending" as const },
    ]) {
      const ev = evaluatePersistedStoppingPlan({
        persistedPlan: plan,
        spec: SPEC,
        improvementCount: 20,
        cohortSig: "sig",
      });
      expect(ev.allowProven).toBe(false);
      expect(ev.registeredBeforeEvidence).toBe(false);
    }

    // 2) PG1-F + PG1-L + PG1-I on live RegressionRegistry:
    const regSvc = reg().curator.regression;
    const idFixed = { actor: builder, versionId: "v-pg1f", candidateVersionHash: "h-f", baselineVersionId: "b0", envFingerprint: "e1" };
    const idAlpha = { actor: builder, versionId: "v-pg1l", candidateVersionHash: "h-l", baselineVersionId: "b0", envFingerprint: "e1" };
    const idSplit = { actor: builder, versionId: "v-pg1i", candidateVersionHash: "h-i", baselineVersionId: "b0", envFingerprint: "e1" };
    rt.store.tx.run((tx) => {
      regSvc.registerStoppingPlan(tx, idFixed, { mode: "fixed_n", targetN: 20 });
      regSvc.registerStoppingPlan(tx, idAlpha, { mode: "alpha_spending", maxLooks: 1, method: "bonferroni" });
      regSvc.registerStoppingPlan(tx, idSplit, { mode: "fixed_n", targetN: 20 });
      for (let i = 0; i < 20; i++) {
        const isWin = i >= 16; // 16 ties + 4 wins -> p = 0.0625 -> not_proven!
        const cf = regSvc.enrollCase(tx, { root: `pg1f-${i}`, family: "b:f", actor: builder, roomId, source: "open_defect", task: `F ${i}`, ruleVersion: "v1" })!;
        const ca = regSvc.enrollCase(tx, { root: `pg1l-${i}`, family: "b:l", actor: builder, roomId, source: "open_defect", task: `L ${i}`, ruleVersion: "v1" })!;
        const cs = regSvc.enrollCase(tx, { root: `pg1i-${i}`, family: "b:i", actor: builder, roomId, source: "open_defect", task: `I ${i}`, ruleVersion: "v1" })!;
        for (const repeat of [1, 2]) {
          for (const arm of ["parent", "candidate"] as const) {
            const ok = Number(isWin && arm === "candidate");
            const win = Number(arm === "candidate");
            regSvc.recordRun(tx, { ...idFixed, ticketId: `tf-${i}`, case: cf.id, family: "b:f", arm, repeat, hard: ok, soft: ok, fixed: ok, forbidden: {}, deterministic: true });
            regSvc.recordRun(tx, { ...idAlpha, ticketId: `tl-${i}`, case: ca.id, family: "b:l", arm, repeat, hard: ok, soft: ok, fixed: ok, forbidden: {}, deterministic: true });
            regSvc.recordRun(tx, { ...idSplit, ticketId: "shared-split-t", case: cs.id, family: "b:i", arm, repeat, hard: win, soft: win, fixed: win, forbidden: {}, deterministic: true });
          }
        }
      }
      // Append 21st winning case to fixed_n & alpha_spending AND mix v2 row into `shared-split-t`!
      const cf21 = regSvc.enrollCase(tx, { root: "pg1f-20", family: "b:f", actor: builder, roomId, source: "open_defect", task: "F 20", ruleVersion: "v1" })!;
      const ca21 = regSvc.enrollCase(tx, { root: "pg1l-20", family: "b:l", actor: builder, roomId, source: "open_defect", task: "L 20", ruleVersion: "v1" })!;
      const cs21 = regSvc.enrollCase(tx, { root: "pg1i-20", family: "b:i", actor: builder, roomId, source: "open_defect", task: "I 20", ruleVersion: "v1" })!;
      for (const repeat of [1, 2]) {
        for (const arm of ["parent", "candidate"] as const) {
          const win = Number(arm === "candidate");
          regSvc.recordRun(tx, { ...idFixed, ticketId: "tf-20", case: cf21.id, family: "b:f", arm, repeat, hard: win, soft: win, fixed: win, forbidden: {}, deterministic: true });
          regSvc.recordRun(tx, { ...idAlpha, ticketId: "tl-20", case: ca21.id, family: "b:l", arm, repeat, hard: win, soft: win, fixed: win, forbidden: {}, deterministic: true });
          regSvc.recordRun(tx, { ...idSplit, versionId: "v-pg1i-OTHER", ticketId: "shared-split-t", case: cs21.id, family: "b:i", arm, repeat, hard: win, soft: win, fixed: win, forbidden: {}, deterministic: true });
        }
      }
    });
    const repFixed21 = regSvc.gainReport({ ...idFixed, aggregate: "cumulative_version", spec: "standard", calibrated: true });
    expect(repFixed21.verdict.verdict).toBe("not_proven");
    expect(repFixed21.verdict.improvement?.cases).toBe(20);
    expect(repFixed21.verdict.improvement?.pFixed).toBeCloseTo(0.0625, 4);

    const repAlpha21 = regSvc.gainReport({ ...idAlpha, aggregate: "cumulative_version", spec: "standard", calibrated: true });
    expect(repAlpha21.verdict.verdict).toBe("not_proven");
    expect(repAlpha21.verdict.reasons[0]).toContain("alpha_spending_budget_exhausted");
    const lookRes = rt.store.tx.run((tx) => regSvc.commitAnalysisLook(tx, idAlpha));
    expect(lookRes.budgetExceeded).toBe(true);

    const repSplitCum = regSvc.gainReport({ ...idSplit, aggregate: "cumulative_version", spec: "standard", calibrated: true });
    expect(repSplitCum.verdict.verdict).toBe("inconclusive");
    expect(repSplitCum.integrity.status).toBe("mismatch_detected");
    const repSplitSingle = regSvc.gainReport({ ...idSplit, aggregate: "single_cohort", ticketId: "shared-split-t", spec: "standard", calibrated: true });
    expect(repSplitSingle.verdict.verdict).toBe("inconclusive");
    expect(repSplitSingle.integrity.status).toBe("mismatch_detected");

    // 3) PG2-R: Order-invariant multi-reader same-root obligation preservation (`singleRoot` & `twoObligations`, budgets 1 and 4)!
    rt.store.tx.run((tx) => {
      regSvc.enrollCase(tx, { actor: builder, tier: "standard", root: "pg2r-single", family: "demo", roomId, source: "went_well", task: "Check builder", ruleVersion: "v1" });
      regSvc.enrollCase(tx, { actor: reviewer, tier: "invariant", root: "pg2r-single", family: "demo", roomId, source: "went_well", task: "Check reviewer", ruleVersion: "v1" });
      regSvc.enrollCase(tx, { actor: builder, tier: "invariant", root: "pg2r-two", family: "demo", roomId, source: "went_well", task: "Inv builder", ruleVersion: "v1" });
      regSvc.enrollCase(tx, { actor: reviewer, tier: "invariant", root: "pg2r-two", family: "demo", roomId, source: "went_well", task: "Inv reviewer", ruleVersion: "v1" });
    });
    const singlePool = regSvc.listCases({ protectionOnly: true, roomId }).filter((c) => c.root === "pg2r-single");
    const sOrig = selectProtectionCases({ eligible: singlePool, budget: 4, selectionSeed: "s1", changedReaders: new Set([reviewer]) });
    const sRev = selectProtectionCases({ eligible: [...singlePool].reverse(), budget: 4, selectionSeed: "s1", changedReaders: new Set([reviewer]) });
    expect(sOrig.availableInvariants).toBe(1);
    expect(sRev.availableInvariants).toBe(1);
    expect(sOrig.selected.map((x) => x.item.actor)).toEqual([reviewer]);
    expect(sRev.selected.map((x) => x.item.actor)).toEqual([reviewer]);

    const twoPool = regSvc.listCases({ protectionOnly: true, roomId }).filter((c) => c.root === "pg2r-two");
    const t1Orig = selectProtectionCases({ eligible: twoPool, budget: 1, selectionSeed: "s1", changedReaders: new Set([reviewer]) });
    const t1Rev = selectProtectionCases({ eligible: [...twoPool].reverse(), budget: 1, selectionSeed: "s1", changedReaders: new Set([reviewer]) });
    expect(t1Orig.availableInvariants).toBe(2);
    expect(t1Orig.uncoveredInvariants).toBe(1);
    expect(t1Orig.budgetInsufficientForInvariants).toBe(true);
    expect(t1Rev.availableInvariants).toBe(2);
    expect(t1Rev.budgetInsufficientForInvariants).toBe(true);
    expect(t1Orig.selected[0]!.item.actor).toBe(reviewer);
    expect(t1Rev.selected[0]!.item.actor).toBe(reviewer);
    const t4 = selectProtectionCases({ eligible: twoPool, budget: 4, selectionSeed: "s1", changedReaders: new Set([reviewer]) });
    expect(t4.availableInvariants).toBe(2);
    expect(t4.uncoveredInvariants).toBe(0);
    expect(t4.budgetInsufficientForInvariants).toBe(false);
    expect(t4.selected.map((x) => x.item.actor)).toEqual([reviewer, builder]);

    // 4) PG1-A: Continuation ticket hard break & unfinished continuation MUST veto `learning_overview`, `Replay.summary`, and `asset_decide(adopt)`!
    const bindings = defaultModelBindings({ codex: false, antigravity: true })!;
    await call("learning_configure", {
      enabled: ["individual"],
      autoCapture: true,
      dailySteps: 400,
      idleSeconds: 1,
      paused: false,
      expectedRevision: 0,
      models: { bindings, dailyCalls: 200, perRoot: 50, timeoutSeconds: 30 },
    });
    const m = await rt.bus.send({ conversationId: roomId, target: { kind: "room", id: roomId }, senderId: "user", text: "PG1-A veto test", idempotencyKey: "pg1a-msg" });
    const mSearch = (await call("search", { roomId, query: "", limit: 30 })) as any;
    const mRow = mSearch.matches.find((x: any) => x.messageId === m.message.id);
    const mSel = { refs: [mRow.ref], source: roomId, recipient: builder, allowLearning: true, objective: "PG1-A veto" };
    const { preview: mPrev } = (await call("context_preview", mSel)) as any;
    const mGrant = (await call("context_grant", { selection: mSel, preview: mPrev, idempotencyKey: "pg1a-grant" })) as any;
    const sA = reg().curator.replay.sets.freezeAuto({
      actor: builder,
      room: roomId,
      salt: "pg1a-b1",
      cases: [
        { sourceId: "pg1a-src", partition: "source", sample: { family: "pg1a-s", task: "PG1A src", expected: "OK" } },
        { sourceId: "pg1a-prot", specimenKey: "pg1a-prot", partition: "protection", sample: { family: "pg1a-p", task: "PG1A prot", expected: "OK" } },
        { sourceId: "pg1a-u1", specimenKey: "pg1a-u1", partition: "unseen", sample: { family: "pg1a-u", task: "PG1A unseen 1", expected: "OK" } },
        { sourceId: "pg1a-u2", specimenKey: "pg1a-u2", partition: "unseen", sample: { family: "pg1a-u", task: "PG1A unseen 2", expected: "OK" } },
      ],
    });
    const sB = reg().curator.replay.sets.freezeAuto({
      actor: builder,
      room: roomId,
      salt: "pg1a-b2",
      cases: [
        { sourceId: "pg1a-src", partition: "source", sample: { family: "pg1a-s", task: "PG1A src", expected: "OK" } },
        { sourceId: "pg1a-prot", specimenKey: "pg1a-prot", partition: "protection", sample: { family: "pg1a-p", task: "PG1A prot", expected: "OK" } },
        { sourceId: "pg1a-u3", specimenKey: "pg1a-u3", partition: "unseen", sample: { family: "pg1a-u", task: "PG1A unseen 3", expected: "OK" } },
        { sourceId: "pg1a-u4", specimenKey: "pg1a-u4", partition: "unseen", sample: { family: "pg1a-u", task: "PG1A unseen 4", expected: "OK" } },
      ],
    });
    let vId = "";
    let vHash = "";
    rt.store.command(rt.bus, (tx) => {
      const v = reg().propose(
        tx,
        "individual",
        { grants: [mGrant.id], topic: "PG1A PB", scope: { kind: "room", id: roomId } },
        "playbook",
        JSON.stringify({ kind: "playbook", instructions: "Emit OK.", applies: "All", excludes: "None", rules: [{ id: "r1", principle: "OK", except: "None", verify: "OK", stop: "None" }] }),
        { study: "study-pg1a" },
      );
      vId = v.id;
      vHash = v.hash;
      reg().curator.replay.sets.bind(tx, sA.id, "study-pg1a");
      const akRow = { refs: ["assess_conv", roomId, "c-pg1a", builder, mGrant.id], root: "pg1a-r", originals: [{ task: "PG1A src" }], decision: { hard: 1, align: 0, eff: 0, proc: 0, cause: "practice", mechanism: "pg1a_m", finding: "fix" } };
      rt.store.putRecord(tx, "curator.loss", "ak-pg1a", akRow);
      put(tx, rt.store.records<any>("curator.loss"), "ak-pg1a", akRow);
      const jObj = { id: "job-pg1a", mode: "individual", purpose: "learning_study", refs: ["study", "", sA.id, "ak-pg1a"], cursor: 0, steps: 1, startEpoch: 1, provider: "isolated-model", account: "native", createdAt: new Date().toISOString(), state: "finished", model: { mode: "individual", role: "learning_study", refs: ["study", "", sA.id, "ak-pg1a"], key: "study-pg1a", root: "r", route: bindings.learning_study!, revision: 1, inputHash: "h", authorization: "a", charge: "recorded" } };
      rt.store.putRecord(tx, "learning.jobs", jObj.id, jObj);
      put(tx, rt.store.records<any>("learning.jobs"), jObj.id, jObj);
    });
    vi.spyOn(reg().curator.research, "reviewed").mockReturnValue(true);
    vi.spyOn(reg().curator.research, "retained").mockReturnValue(true);
    const calReal = reg().curator.calibration.report.bind(reg().curator.calibration);
    vi.spyOn(reg().curator.calibration, "report").mockImplementation(() => ({ ...calReal(), qualified: true }));
    const stepKeys = new Set<string>();
    const realByKey = reg().runtime.byKey.bind(reg().runtime);
    vi.spyOn(reg().runtime, "byKey").mockImplementation((k: string) =>
      stepKeys.has(k) ? ({ model: { receipt: { session: `pg1a-sess-${k}` } } } as any) : realByKey(k),
    );

    const t1 = (await call("replay_begin", { version: vId, hash: vHash, set: sA.id, repeats: 2 })) as any;
    const runBatch = async (tid: string, breakProtection: boolean) => {
      const rep = (await call("replay_report", { ticket: tid })) as any;
      const setObj = reg().curator.replay.sets.get(rep.ticket.set);
      for (const s of rep.steps.filter((x: any) => x.choice === "base" || x.choice === "candidate")) {
        const slot = setObj.cases[s.index]!;
        const req = reg().curator.replay.stepRequest(tid, s.step);
        stepKeys.add(req.key);
        const step = reg().curator.replay.prepare(req);
        const resVal = breakProtection && slot.partition === "protection" && s.choice === "candidate"
          ? "BROKEN"
          : s.choice === "candidate" || slot.partition === "protection"
            ? "OK"
            : "WRONG";
        rt.store.command(rt.bus, (tx) => step.accept(JSON.stringify({ result: resVal, basis: "ok" }), tx));
      }
      for (const s of rep.steps.filter((x: any) => x.choice === "forward" || x.choice === "reverse")) {
        const slot = setObj.cases[s.index]!;
        const req = reg().curator.replay.stepRequest(tid, s.step);
        stepKeys.add(req.key);
        const step = reg().curator.replay.prepare(req);
        const winner = slot.partition === "protection" ? "tie" : s.choice === "reverse" ? "A" : "B";
        rt.store.command(rt.bus, (tx) => step.accept(JSON.stringify({ winner, basis: "ok", quote: "PG1A" }), tx));
      }
    };

    // After Batch 1 passes alone: small-sample qualification MUST work (`qualified: true`)!
    await runBatch(t1.id, false);
    const vObj = reg().version(vId)!;
    expect(reg().curator.replay.qualified(vObj)).toBe(true);
    expect(reg().curator.replay.summary(vObj)?.qualified).toBe(true);

    // Open Batch 2 (`continuation: true`) — while UNFINISHED, qualification MUST be false (never ignore unfinished batch)!
    const t2 = (await call("replay_begin", { version: vId, hash: vHash, set: sB.id, repeats: 2, continuation: true })) as any;
    expect(reg().curator.replay.qualified(vObj)).toBe(false);
    expect(reg().curator.replay.summary(vObj)?.qualified).toBe(false);

    // Complete Batch 2 with a PROTECTION HARD BREAK -> MUST VETO overview, summary, AND `asset_decide(adopt)`!
    await runBatch(t2.id, true);
    const ov = (await call("learning_overview")) as any;
    const ovVer = ov.versions.find((x: any) => x.id === vId);
    expect(ovVer.qualified).toBe(false);
    expect(reg().curator.replay.qualified(vObj)).toBe(false);
    expect(reg().curator.replay.summary(vObj)?.qualified).toBe(false);
    expect(() =>
      call("asset_decide", {
        assetId: ovVer.assetId,
        expectedRevision: ovVer.revision,
        version: ovVer.id,
        hash: ovVer.hash,
        action: "adopt",
        reason: "Must fail due to continuation protection break",
      }),
    ).toThrow(/unqualified_candidate/);
    expect(reg().status(vObj)).toBe("candidate");
    expect(reg().usable(vObj)).toBe(false);
  });

  it("PG1-L, PG1-P & team obligation projection: explicit invalid lookTargets rejected fail-closed, O(tickets) live isTicketIndependent deduplication across 2 & 20 tickets + reload, and multi-reader same-root team freeze/revocation", async () => {
    const bindings = defaultModelBindings({ codex: false, antigravity: true })!;
    await call("learning_configure", {
      enabled: ["individual", "team"],
      autoCapture: true,
      dailySteps: 400,
      idleSeconds: 1,
      paused: false,
      expectedRevision: 0,
      models: { bindings, dailyCalls: 200, perRoot: 50, timeoutSeconds: 30 },
    });

    // 1) PG1-L: Explicit invalid `lookTargets` MUST fail closed in `registerStoppingPlan`, `replay_begin`
    //    (BEFORE creating any ticket or persisting any plan!), AND on reload of a corrupted SQLite plan!
    const regSvc = reg().curator.regression;
    const badId = {
      actor: builder,
      versionId: "v-bad-lt",
      candidateVersionHash: "h-bad",
      baselineVersionId: ROOT_BASELINE_ID,
      envFingerprint: "env-bad",
    };
    for (const badTargets of [[100], [100, 100], [30, 20], [10, 25]]) {
      expect(() =>
        rt.store.tx.run((tx) => {
          regSvc.registerStoppingPlan(tx, badId, {
            mode: "alpha_spending",
            maxLooks: 2,
            method: "bonferroni",
            lookTargets: badTargets,
          });
        }),
      ).toThrow(/invalid_stopping_plan_look_targets/);
    }
    expect(regSvc.getStoppingPlan(badId)).toBeUndefined();

    // Seed a real reviewed candidate + 2 disjoint 10-unseen batches to test `replay_begin` + `PG1-P` profiling!
    const m = await rt.bus.send({
      conversationId: roomId,
      target: { kind: "room", id: roomId },
      senderId: "user",
      text: "PG1-L and PG1-P real replay test",
      idempotencyKey: "pg1lp-msg",
    });
    const mSearch = (await call("search", { roomId, query: "", limit: 30 })) as any;
    const mRow = mSearch.matches.find((x: any) => x.messageId === m.message.id);
    const mSel = { refs: [mRow.ref], source: roomId, recipient: builder, allowLearning: true, objective: "PG1-L/P" };
    const { preview: mPrev } = (await call("context_preview", mSel)) as any;
    const mGrant = (await call("context_grant", { selection: mSel, preview: mPrev, idempotencyKey: "pg1lp-grant" })) as any;

    const mkBatch = (tag: string, offset: number) =>
      reg().curator.replay.sets.freezeAuto({
        actor: builder,
        room: roomId,
        salt: `pg1lp-${tag}`,
        cases: [
          { sourceId: `pg1lp-src-${tag}`, partition: "source", sample: { family: "pg1lp:src", task: `PG1LP Src ${tag}`, expected: "OK" } },
          { sourceId: `pg1lp-prot`, specimenKey: "pg1lp-prot", partition: "protection", sample: { family: "pg1lp:prot", task: "PG1LP protection", expected: "OK" } },
          ...Array.from({ length: 10 }, (_, i) => ({
            sourceId: `pg1lp-u-${offset + i}`,
            specimenKey: `pg1lp-u-${offset + i}`,
            partition: "unseen" as const,
            sample: { family: "pg1lp:imp", task: `PG1LP unseen ${offset + i}`, expected: "OK" },
          })),
        ],
      });
    const s1 = mkBatch("b1", 0);
    const s2 = mkBatch("b2", 10);

    let vId = "";
    let vHash = "";
    rt.store.command(rt.bus, (tx) => {
      const v = reg().propose(
        tx,
        "individual",
        { grants: [mGrant.id], topic: "PG1LP PB", scope: { kind: "room", id: roomId } },
        "playbook",
        JSON.stringify({ kind: "playbook", instructions: "Emit OK.", applies: "All", excludes: "None", rules: [{ id: "r1", principle: "OK", except: "None", verify: "OK", stop: "None" }] }),
        { study: "study-pg1lp" },
      );
      vId = v.id;
      vHash = v.hash;
      reg().curator.replay.sets.bind(tx, s1.id, "study-pg1lp");
      const akRow = { refs: ["assess_conv", roomId, "c-pg1lp", builder, mGrant.id], root: "pg1lp-r", originals: [{ task: "Src b1" }], decision: { hard: 1, align: 0, eff: 0, proc: 0, cause: "practice", mechanism: "pg1lp_m", finding: "fix" } };
      rt.store.putRecord(tx, "curator.loss", "ak-pg1lp", akRow);
      put(tx, rt.store.records<any>("curator.loss"), "ak-pg1lp", akRow);
      const jObj = { id: "job-pg1lp", mode: "individual", purpose: "learning_study", refs: ["study", "", s1.id, "ak-pg1lp"], cursor: 0, steps: 1, startEpoch: 1, provider: "isolated-model", account: "native", createdAt: new Date().toISOString(), state: "finished", model: { mode: "individual", role: "learning_study", refs: ["study", "", s1.id, "ak-pg1lp"], key: "study-pg1lp", root: "r", route: bindings.learning_study!, revision: 1, inputHash: "h", authorization: "a", charge: "recorded" } };
      rt.store.putRecord(tx, "learning.jobs", jObj.id, jObj);
      put(tx, rt.store.records<any>("learning.jobs"), jObj.id, jObj);
    });
    vi.spyOn(reg().curator.research, "reviewed").mockReturnValue(true);
    vi.spyOn(reg().curator.research, "retained").mockReturnValue(true);

    const ticketsBefore = rt.store.records("curator.tickets").size;
    const plansBefore = rt.store.records("curator.stopping_plans").size;
    // Explicit invalid `lookTargets` MUST be rejected BEFORE any ticket or stopping plan is created!
    for (const badTargets of [[100], [100, 100], [30, 20], [10, 25]]) {
      expect(() =>
        call("replay_begin", {
          version: vId,
          hash: vHash,
          set: s1.id,
          repeats: 2,
          stoppingRule: { mode: "alpha_spending", maxLooks: 2, method: "bonferroni", lookTargets: badTargets },
        }),
      ).toThrow(/invalid_stopping_plan_look_targets/);
    }
    expect(rt.store.records("curator.tickets").size).toBe(ticketsBefore);
    expect(rt.store.records("curator.stopping_plans").size).toBe(plansBefore);

    // Valid custom `lookTargets: [100, 150]` opens cleanly, locks `[100, 150]`, rejects mismatched duplicate/continuation!
    const indepSpy = vi.spyOn(reg().curator.replay, "verifyTicketsIndependent");
    const t1 = (await call("replay_begin", {
      version: vId,
      hash: vHash,
      set: s1.id,
      repeats: 2,
      stoppingRule: { mode: "alpha_spending", maxLooks: 2, method: "bonferroni", lookTargets: [100, 150] },
    })) as any;
    const persistedLater = regSvc.getStoppingPlan({
      actor: builder,
      versionId: vId,
      candidateVersionHash: vHash,
      baselineVersionId: ROOT_BASELINE_ID,
      envFingerprint: t1.envFingerprint,
    });
    expect(persistedLater?.lookTargets).toEqual([100, 150]);
    // Duplicate begin with altered `lookTargets: [20, 30]` MUST fail closed!
    expect(() =>
      call("replay_begin", {
        version: vId,
        hash: vHash,
        set: s1.id,
        repeats: 2,
        stoppingRule: { mode: "alpha_spending", maxLooks: 2, method: "bonferroni", lookTargets: [20, 30] },
      }),
    ).toThrow(/stopping_plan_parameter_mismatch/);
    // Continuation begin with altered `lookTargets: [20, 30]` MUST fail closed!
    expect(() =>
      call("replay_begin", {
        version: vId,
        hash: vHash,
        set: s2.id,
        repeats: 2,
        continuation: true,
        stoppingRule: { mode: "alpha_spending", maxLooks: 2, method: "bonferroni", lookTargets: [20, 30] },
      }),
    ).toThrow(/stopping_plan_parameter_mismatch/);

    const t2 = (await call("replay_begin", {
      version: vId,
      hash: vHash,
      set: s2.id,
      repeats: 2,
      continuation: true,
      stoppingRule: { mode: "alpha_spending", maxLooks: 2, method: "bonferroni", lookTargets: [100, 150] },
    })) as any;

    // 2) PG1-P: Drive ALL 96 vote writes across both tickets and assert ZERO `isTicketIndependent` calls during writes,
    //    and strictly `=== 2` calls (1 per unique included ticket!) during live `learning_gain_report`!
    const execKeys = new Set<string>();
    const liveByKey = reg().runtime.byKey.bind(reg().runtime);
    vi.spyOn(reg().runtime, "byKey").mockImplementation((k: string) =>
      execKeys.has(k) ? ({ model: { receipt: { session: `pg1p-${k}` } } } as any) : liveByKey(k),
    );
    const drive = async (tid: string) => {
      const rep = (await call("replay_report", { ticket: tid })) as any;
      const setObj = reg().curator.replay.sets.get(rep.ticket.set);
      for (const s of rep.steps.filter((x: any) => x.choice === "base" || x.choice === "candidate")) {
        const slot = setObj.cases[s.index]!;
        const req = reg().curator.replay.stepRequest(tid, s.step);
        execKeys.add(req.key);
        const step = reg().curator.replay.prepare(req);
        const resVal = s.choice === "candidate" || slot.partition === "protection" ? "OK" : "WRONG";
        rt.store.command(rt.bus, (tx) => step.accept(JSON.stringify({ result: resVal, basis: "ok" }), tx));
      }
      for (const s of rep.steps.filter((x: any) => x.choice === "forward" || x.choice === "reverse")) {
        const slot = setObj.cases[s.index]!;
        const req = reg().curator.replay.stepRequest(tid, s.step);
        execKeys.add(req.key);
        const step = reg().curator.replay.prepare(req);
        const winner = slot.partition === "protection" ? "tie" : s.choice === "reverse" ? "A" : "B";
        rt.store.command(rt.bus, (tx) => step.accept(JSON.stringify({ winner, basis: "ok", quote: "PG1LP" }), tx));
      }
    };
    await drive(t1.id);
    await drive(t2.id);
    // `replay_report` calls `verifyTicketsIndependent` once per `drive` (2 total), ZERO calls from `recordRun`/`advanceStoppingBoundariesInTx`!
    const beforeGainReportCalls = indepSpy.mock.calls.length;
    expect(beforeGainReportCalls).toBe(2);

    const repLater = (await call("learning_gain_report", {
      actor: builder,
      versionId: vId,
      candidateVersionHash: vHash,
      baselineVersionId: ROOT_BASELINE_ID,
      envFingerprint: t1.envFingerprint,
      aggregate: "cumulative_version",
      spec: "standard",
    })) as any;
    expect(indepSpy.mock.calls.length - beforeGainReportCalls).toBe(1);
    expect(indepSpy.mock.calls.at(-1)?.[0]).toEqual([t1.id, t2.id]);
    expect(repLater.verdict.verdict).toBe("not_proven");
    expect(repLater.verdict.reasons[0]).toContain("pre_registered_look_milestone_not_reached: 20/100");
    expect(repLater.scope.stoppingRule).toMatchObject({
      mode: "alpha_spending",
      maxLooks: 2,
      method: "bonferroni",
      lookTargets: [100, 150],
    });
    // Report request specifying mismatched `lookTargets: [20, 30]` MUST fail closed!
    const repMismatch = (await call("learning_gain_report", {
      actor: builder,
      versionId: vId,
      candidateVersionHash: vHash,
      baselineVersionId: ROOT_BASELINE_ID,
      envFingerprint: t1.envFingerprint,
      aggregate: "cumulative_version",
      stoppingRule: { mode: "alpha_spending", maxLooks: 2, method: "bonferroni", lookTargets: [20, 30] },
      spec: "standard",
    })) as any;
    expect(repMismatch.verdict.verdict).toBe("not_proven");
    expect(repMismatch.verdict.reasons[0]).toContain("stopping_plan_parameter_mismatch");

    // 20-ticket scaling + corrupt-plan reload check on an isolated SQLite DB:
    const scaleDir = tempDir("keelbay-pg1p-scale-");
    const scaleDb = join(scaleDir, "keelbay.db");
    const scaleBus = new MemoryBus();
    const scaleStore = new SqliteSnapshotStore(scaleDb);
    const scaleHost = new Host(scaleBus, scaleStore);
    let indepCalls20 = 0;
    const scaleMeta = new Map<string, { repeats: 2; envFingerprint: string; baselineVersionId: string; candidateVersionHash: string }>();
    const makeReg = (h: Host) =>
      new RegressionRegistry(h, () => ({
        ticketMeta: (tid) => scaleMeta.get(tid),
        isTicketIndependent: () => {
          indepCalls20++;
          return true;
        },
      }));
    const reg20 = makeReg(scaleHost);
    const id20 = { actor: "a20", versionId: "v20", candidateVersionHash: "h20", baselineVersionId: "b20", envFingerprint: "e20" };
    const idCorrupt = { actor: "a20", versionId: "v-corrupt", candidateVersionHash: "hc", baselineVersionId: "bc", envFingerprint: "ec" };
    scaleStore.tx.run((tx) => {
      reg20.registerStoppingPlan(tx, id20, { mode: "alpha_spending", maxLooks: 2, method: "bonferroni", lookTargets: [20, 30] });
      for (let t = 0; t < 20; t++) {
        const tid = `tk20-${t}`;
        scaleMeta.set(tid, { repeats: 2, envFingerprint: "e20", baselineVersionId: "b20", candidateVersionHash: "h20" });
        const c = reg20.enrollCase(tx, { root: `r20-${t}`, family: "a20:f", actor: "a20", roomId: "dm_a20", source: "open_defect", task: `T ${t}`, ruleVersion: "v1" })!;
        for (const repeat of [1, 2]) {
          reg20.recordRun(tx, { ...id20, ticketId: tid, case: c.id, family: "a20:f", arm: "parent", repeat, hard: 0, soft: 0, fixed: 0, forbidden: {}, deterministic: true });
          reg20.recordRun(tx, { ...id20, ticketId: tid, case: c.id, family: "a20:f", arm: "candidate", repeat, hard: 1, soft: 1, fixed: 1, forbidden: {}, deterministic: true });
        }
      }
      // Inject a corrupted SQLite stopping plan (`lookTargets: [100, 100]`) for reload test!
      const corruptKey = fingerprint(["stopping_plan/v1", idCorrupt.actor, idCorrupt.versionId, idCorrupt.candidateVersionHash, idCorrupt.baselineVersionId, idCorrupt.envFingerprint]);
      scaleStore.putRecord(tx, "curator.stopping_plans", corruptKey, {
        mode: "alpha_spending",
        maxLooks: 2,
        method: "bonferroni",
        lookTargets: [100, 100],
        registeredBeforeEvidence: true,
        committedLooks: [],
      });
      for (let i = 0; i < 20; i++) {
        const cc = reg20.enrollCase(tx, { root: `rc-${i}`, family: "a20:c", actor: "a20", roomId: "dm_a20", source: "open_defect", task: `C ${i}`, ruleVersion: "v1" })!;
        for (const repeat of [1, 2]) {
          reg20.recordRun(tx, { ...idCorrupt, ticketId: `tc-${i}`, case: cc.id, family: "a20:c", arm: "parent", repeat, hard: 0, soft: 0, fixed: 0, forbidden: {}, deterministic: true });
          reg20.recordRun(tx, { ...idCorrupt, ticketId: `tc-${i}`, case: cc.id, family: "a20:c", arm: "candidate", repeat, hard: 1, soft: 1, fixed: 1, forbidden: {}, deterministic: true });
        }
      }
    });
    // 20 tickets × 4 runs = 80 writes -> ZERO `isTicketIndependent` calls during writes!
    expect(indepCalls20).toBe(0);
    const rep20Before = reg20.gainReport({ ...id20, aggregate: "cumulative_version", spec: "standard", calibrated: true });
    expect(rep20Before.verdict.verdict).toBe("proven");
    expect(indepCalls20).toBe(20);
    scaleStore.close();

    // Cold SQLite reload: 20-ticket plan stays proven with exactly 20 live checks; corrupt plan fails closed!
    const reloadStore = new SqliteSnapshotStore(scaleDb);
    const reloadHost = new Host(new MemoryBus(), reloadStore);
    const reg20Reload = makeReg(reloadHost);
    indepCalls20 = 0;
    const rep20Reload = reg20Reload.gainReport({ ...id20, aggregate: "cumulative_version", spec: "standard", calibrated: true });
    expect(rep20Reload.verdict.verdict).toBe("proven");
    expect(indepCalls20).toBe(20);
    const repCorruptReload = reg20Reload.gainReport({ ...idCorrupt, aggregate: "cumulative_version", spec: "standard", calibrated: true });
    expect(repCorruptReload.verdict.verdict).toBe("not_proven");
    expect(repCorruptReload.verdict.reasons[0]).toContain("corrupt_stopping_plan");
    expect(() => reloadStore.tx.run((tx) => reg20Reload.commitAnalysisLook(tx, idCorrupt))).toThrow(/corrupt_stopping_plan/);
    reloadStore.close();

    // 3) Multi-reader same-root team protection obligation merge & covered-reader revocation check (`paired-0205/team.mjs`):
    const teamFixture = {
      team: { facts: {}, members: [builder, "s_lead"], access: { [builder]: [0], s_lead: [0], [reviewer]: [0] } },
      files: [{ ref: "input.csv", text: "amount\n12\n" }],
    };
    const teamRoot = "team-shared-inv-root";
    let teamCaseIds: string[] = [];
    rt.store.tx.run((tx) => {
      const cB = regSvc.enrollCase(tx, { actor: builder, tier: "invariant", root: teamRoot, family: "demo", roomId, source: "went_well", task: "Protect cost basis", ruleVersion: "r1" })!;
      const cR = regSvc.enrollCase(tx, { actor: reviewer, tier: "invariant", root: teamRoot, family: "demo", roomId, source: "went_well", task: "Protect cost basis", ruleVersion: "r1" })!;
      teamCaseIds = [cB.id, cR.id].sort();
    });
    const teamPool = regSvc.listCases({ protectionOnly: true, roomId }).filter((c) => c.root === teamRoot);
    const teamSel = selectProtectionCases({ eligible: teamPool, budget: 4, selectionSeed: "team-s1", changedReaders: new Set([reviewer]) });
    expect(teamSel.selected.map((x) => x.item.actor)).toEqual([reviewer, builder]);
    const frozenTeam = reg().curator.replay.sets.freezeAuto({
      actor: reviewer,
      room: roomId,
      cases: [
        { sourceId: "tsrc-1", partition: "source", sample: { ...teamFixture, family: "train", task: "Reconcile team expenses" } },
        {
          sourceId: "prot:" + teamSel.selected[0]!.item.id,
          specimenKey: "prot-team-merged",
          root: teamRoot,
          coveredCaseIds: teamCaseIds,
          coveredObligationActors: [builder, reviewer],
          bucket: "mandatory_invariant",
          partition: "protection",
          sample: { ...teamFixture, family: "demo", task: "Protect cost basis" },
        },
      ],
    });
    const protSlots = frozenTeam.cases.filter((c) => c.partition === "protection");
    expect(protSlots).toHaveLength(1);
    expect(protSlots[0]!.actor).toBe(reviewer);
    expect(protSlots[0]!.coveredCaseIds).toEqual(teamCaseIds);
    expect(protSlots[0]!.coveredObligationActors).toEqual([builder, reviewer]);
    expect(reg().curator.replay.sets.slotRevoked(protSlots[0]!)).toBe(false);

    // Revoking a covered non-coordinator reader (`builder` archived) MUST immediately revoke the frozen slot!
    const bSess = rt.bus.sessions.get(builder)!;
    rt.bus.sessions.set(builder, { ...bSess, archivedAt: new Date().toISOString() });
    try {
      expect(reg().curator.replay.sets.slotRevoked(protSlots[0]!)).toBe(true);
    } finally {
      rt.bus.sessions.set(builder, bSess);
    }
  });

  it("PA-V4-01, PA-V4-02 & PA-V4-03: cross-ticket session independence & calibration exclusion, improvement-only alpha_spending cohortSig with late protection (pass & break), and O(1) Calibration.activeManifest() hot-path reduction", async () => {
    const bindings = defaultModelBindings({ codex: false, antigravity: true })!;
    await call("learning_configure", {
      enabled: ["individual"],
      autoCapture: true,
      dailySteps: 400,
      idleSeconds: 1,
      paused: false,
      expectedRevision: 0,
      models: { bindings, dailyCalls: 200, perRoot: 50, timeoutSeconds: 30 },
    });

    // 1) PA-V4-03: `Calibration.activeManifest()` matches `report().manifest` before & after `recalibrate()`,
    //    and driving 2 full 10-unseen tickets (192 steps) triggers ZERO extra `calibration.report()` calls from `digest()`/`currentEnvFingerprint()`!
    const calSvc = reg().curator.calibration;
    expect(calSvc.activeManifest()).toBe(calSvc.report({ includeSampleEvidence: false }).manifest);
    const recal = calSvc.recalibrate("pa_v4_test");
    expect(calSvc.activeManifest()).toBe(recal.manifest);
    expect(calSvc.activeManifest()).toBe(calSvc.report({ includeSampleEvidence: false }).manifest);

    const m = await rt.bus.send({
      conversationId: roomId,
      target: { kind: "room", id: roomId },
      senderId: "user",
      text: "PA-V4 cross-ticket and alpha_spending test",
      idempotencyKey: "pav4-msg",
    });
    const mSearch = (await call("search", { roomId, query: "", limit: 30 })) as any;
    const mRow = mSearch.matches.find((x: any) => x.messageId === m.message.id);
    const mSel = { refs: [mRow.ref], source: roomId, recipient: builder, allowLearning: true, objective: "PA-V4" };
    const { preview: mPrev } = (await call("context_preview", mSel)) as any;
    const mGrant = (await call("context_grant", { selection: mSel, preview: mPrev, idempotencyKey: "pav4-grant" })) as any;

    const mkBatch = (tag: string, offset: number, count = 10, protLast = false) => {
      const unseens = Array.from({ length: count }, (_, i) => ({
        sourceId: `pav4-u-${tag}-${offset + i}`,
        specimenKey: `pav4-u-${offset + i}`,
        partition: "unseen" as const,
        sample: { family: "pav4:imp", task: `PAV4 unseen ${offset + i}`, expected: "OK" },
      }));
      const prot = {
        sourceId: `pav4-prot-${tag}`,
        specimenKey: "pav4-prot",
        partition: "protection" as const,
        sample: { family: "pav4:prot", task: "PAV4 protection", expected: "OK" },
      };
      return reg().curator.replay.sets.freezeAuto({
        actor: builder,
        room: roomId,
        salt: `pav4-${tag}`,
        cases: [
          { sourceId: `pav4-src-${tag}`, partition: "source", sample: { family: "pav4:src", task: `PAV4 Src ${tag}`, expected: "OK" } },
          ...(protLast ? [...unseens, prot] : [prot, ...unseens]),
        ],
      });
    };

    const s1 = mkBatch("b1", 0, 10, false);
    const s2 = mkBatch("b2", 10, 10, true); // Place protection slot AFTER unseen slots in Batch 2!
    let vId = "";
    let vHash = "";
    let vAssetId = "";
    rt.store.command(rt.bus, (tx) => {
      const v = reg().propose(
        tx,
        "individual",
        { grants: [mGrant.id], topic: "PA-V4 Cross PB", scope: { kind: "room", id: roomId } },
        "playbook",
        JSON.stringify({ kind: "playbook", instructions: "Emit OK.", applies: "All", excludes: "None", rules: [{ id: "r1", principle: "OK", except: "None", verify: "OK", stop: "None" }] }),
        { study: "study-pav4" },
      );
      vId = v.id;
      vHash = v.hash;
      vAssetId = v.assetId;
      reg().curator.replay.sets.bind(tx, s1.id, "study-pav4");
      const akRow = { refs: ["assess_conv", roomId, "c-pav4", builder, mGrant.id], root: "pav4-r", originals: [{ task: "PAV4 Src b1" }], decision: { hard: 1, align: 0, eff: 0, proc: 0, cause: "practice", mechanism: "pav4_m", finding: "fix" } };
      rt.store.putRecord(tx, "curator.loss", "ak-pav4", akRow);
      put(tx, rt.store.records<any>("curator.loss"), "ak-pav4", akRow);
      const jObj = { id: "job-pav4", mode: "individual", purpose: "learning_study", refs: ["study", "", s1.id, "ak-pav4"], cursor: 0, steps: 1, startEpoch: 1, provider: "isolated-model", account: "native", createdAt: new Date().toISOString(), state: "finished", model: { mode: "individual", role: "learning_study", refs: ["study", "", s1.id, "ak-pav4"], key: "study-pav4", root: "r", route: bindings.learning_study!, revision: 1, inputHash: "h", authorization: "a", charge: "recorded" } };
      rt.store.putRecord(tx, "learning.jobs", jObj.id, jObj);
      put(tx, rt.store.records<any>("learning.jobs"), jObj.id, jObj);
    });
    vi.spyOn(reg().curator.research, "reviewed").mockReturnValue(true);
    vi.spyOn(reg().curator.research, "retained").mockReturnValue(true);
    const calReal = calSvc.report.bind(calSvc);
    const calReportSpy = vi.spyOn(calSvc, "report").mockImplementation((opts) => ({ ...calReal(opts), qualified: true }));

    // Open with `alpha_spending maxLooks=1 lookTargets=[20]` so we test BOTH PA-V4-01 AND PA-V4-02 on real Replay!
    const t1 = (await call("replay_begin", {
      version: vId,
      hash: vHash,
      set: s1.id,
      repeats: 2,
      stoppingRule: { mode: "alpha_spending", maxLooks: 1, method: "bonferroni", lookTargets: [20] },
    })) as any;
    const t2 = (await call("replay_begin", {
      version: vId,
      hash: vHash,
      set: s2.id,
      repeats: 2,
      continuation: true,
      stoppingRule: { mode: "alpha_spending", maxLooks: 1, method: "bonferroni", lookTargets: [20] },
    })) as any;

    // Drive both tickets, ensuring Batch 2's protection votes finish STRICTLY AFTER all 10 unseen votes!
    const t1Keys: string[] = [];
    const t2Keys: string[] = [];
    const driveOrdered = async (tid: string, keySink: string[], deferProtectionVotes: boolean) => {
      const rep = (await call("replay_report", { ticket: tid })) as any;
      const setObj = reg().curator.replay.sets.get(rep.ticket.set);
      const execSteps = rep.steps.filter((x: any) => x.choice === "base" || x.choice === "candidate");
      const rawVotes = rep.steps.filter((x: any) => x.choice === "forward" || x.choice === "reverse");
      const voteSteps = deferProtectionVotes
        ? [
            ...rawVotes.filter((x: any) => setObj.cases[x.index]!.partition !== "protection"),
            ...rawVotes.filter((x: any) => setObj.cases[x.index]!.partition === "protection"),
          ]
        : rawVotes;
      for (const s of execSteps) {
        const slot = setObj.cases[s.index]!;
        const req = reg().curator.replay.stepRequest(tid, s.step);
        keySink.push(req.key);
        const step = reg().curator.replay.prepare(req);
        const resVal = s.choice === "candidate" || slot.partition === "protection" ? "OK" : "WRONG";
        rt.store.command(rt.bus, (tx) => step.accept(JSON.stringify({ result: resVal, basis: "ok" }), tx));
      }
      for (const s of voteSteps) {
        const slot = setObj.cases[s.index]!;
        const req = reg().curator.replay.stepRequest(tid, s.step);
        keySink.push(req.key);
        const step = reg().curator.replay.prepare(req);
        const winner = slot.partition === "protection" ? "tie" : s.choice === "reverse" ? "A" : "B";
        rt.store.command(rt.bus, (tx) => step.accept(JSON.stringify({ winner, basis: "ok", quote: "PAV4" }), tx));
      }
    };
    calReportSpy.mockClear();
    await driveOrdered(t1.id, t1Keys, false);
    await driveOrdered(t2.id, t2Keys, true);
    // `PA-V4-03`: Only 2 `calibration.report()` calls (1 per `replay_report`) across 192 driven steps (was 388)!
    expect(calReportSpy.mock.calls.length).toBeLessThanOrEqual(2);
    expect(t1Keys.length).toBe(96);
    expect(t2Keys.length).toBe(96);

    const liveByKey = reg().runtime.byKey.bind(reg().runtime);
    let receiptMap = new Map<string, { session: string; provider?: string }>();
    const byKeySpy = vi.spyOn(reg().runtime, "byKey").mockImplementation((k: string) => {
      const hit = receiptMap.get(k);
      if (hit) return { state: "finished", model: { receipt: hit } } as any;
      return liveByKey(k);
    });

    const queryGain = () =>
      call("learning_gain_report", {
        actor: builder,
        versionId: vId,
        candidateVersionHash: vHash,
        baselineVersionId: ROOT_BASELINE_ID,
        envFingerprint: t1.envFingerprint,
        aggregate: "cumulative_version",
        spec: "standard",
      }) as Promise<any>;

    const setReceipts = (mode: "distinct" | "intra_one" | "cross_one" | "cross_all" | "cross_provider_coincidence" | "cal_reuse") => {
      receiptMap = new Map();
      t1Keys.forEach((k, i) => {
        const sid = mode === "intra_one" && i === 1 ? "priv-sess-0" : `priv-sess-${i}`;
        const provider = mode === "cross_provider_coincidence" && i === 0 ? "codex" : "antigravity";
        receiptMap.set(k, { session: sid, provider });
      });
      t2Keys.forEach((k, i) => {
        const sid =
          mode === "cross_one" && i === 0
            ? "priv-sess-0"
            : mode === "cross_all"
              ? `priv-sess-${i}`
              : mode === "cross_provider_coincidence" && i === 0
                ? "priv-sess-0"
                : `priv-sess-${96 + i}`;
        const provider = mode === "cross_provider_coincidence" && i === 0 ? "antigravity" : "antigravity";
        receiptMap.set(k, { session: sid, provider });
      });
      if (mode === "cal_reuse") {
        // Inject a calibration observation reusing `priv-sess-0` under the same provider!
        receiptMap.set("cal-obs-reused-key", { session: "priv-sess-0", provider: "antigravity" });
        rt.store.tx.run((tx) => {
          const calMap = rt.store.records<any>("curator.calibration");
          if (!calMap.has("cal-obs-reused-key")) {
            const row = { answer: { result: "ok", basis: "cal" } };
            rt.store.putRecord(tx, "curator.calibration", "cal-obs-reused-key", row);
            put(tx, calMap, "cal-obs-reused-key", row);
          }
        });
      } else {
        const calMap = rt.store.records<any>("curator.calibration");
        calMap.delete("cal-obs-reused-key");
      }
    };

    try {
      const vObj = reg().version(vId)!;
      // (a) 192 distinct sessions + late-finishing protection slot -> BOTH PA-V4-01 & PA-V4-02 PASS (`proven` + `qualified`)!
      setReceipts("distinct");
      const repDistinct = await queryGain();
      expect(repDistinct.verdict.verdict).toBe("proven");
      expect(repDistinct.scope.interimLooksUsed).toBe(1);
      expect(repDistinct.scope.executionIndependent).toBe(true);
      expect(reg().curator.replay.qualified(vObj)).toBe(true);
      expect(reg().curator.replay.summary(vObj)?.qualified).toBe(true);

      // (b) Single intra-ticket reuse (191/192) -> BLOCKED!
      setReceipts("intra_one");
      const repIntra = await queryGain();
      expect(repIntra.verdict.verdict).toBe("not_proven");
      expect(repIntra.scope.executionIndependent).toBe(false);
      expect(reg().curator.replay.qualified(vObj)).toBe(false);

      // (c) Single cross-ticket reuse (191/192 — `cx-one`) -> BLOCKED in gainReport, overview, summary, AND asset_decide!
      setReceipts("cross_one");
      const repCrossOne = await queryGain();
      expect(repCrossOne.verdict.verdict).toBe("not_proven");
      expect(repCrossOne.scope.executionIndependent).toBe(false);
      expect(repCrossOne.verdict.reasons[0]).toContain("cross_ticket_session_reuse");
      // Security: NEVER expose raw local session IDs in report output!
      expect(JSON.stringify(repCrossOne)).not.toContain("priv-sess-0");
      expect(reg().curator.replay.qualified(vObj)).toBe(false);
      expect(reg().curator.replay.summary(vObj)?.qualified).toBe(false);
      const ovCross = (await call("learning_overview")) as any;
      expect(ovCross.versions.find((x: any) => x.id === vId)?.qualified).toBe(false);
      expect(() =>
        call("asset_decide", {
          assetId: vAssetId,
          expectedRevision: reg().describe(vObj).revision,
          version: vId,
          hash: vHash,
          action: "adopt",
          reason: "Must reject cross-ticket session reuse",
        }),
      ).toThrow(/unqualified_candidate/);

      // (d) Full-batch cross-ticket reuse (96/192 — `cx-reuse`) -> BLOCKED!
      setReceipts("cross_all");
      const repCrossAll = await queryGain();
      expect(repCrossAll.verdict.verdict).toBe("not_proven");
      expect(repCrossAll.scope.executionIndependent).toBe(false);
      expect(reg().curator.replay.qualified(vObj)).toBe(false);

      // (e) Calibration session reused in Replay -> BLOCKED!
      setReceipts("cal_reuse");
      const repCalReuse = await queryGain();
      expect(repCalReuse.verdict.verdict).toBe("not_proven");
      expect(repCalReuse.verdict.reasons[0]).toContain("calibration_session_reused_in_replay");
      expect(reg().curator.replay.qualified(vObj)).toBe(false);

      // (f) Cross-host coincidental same session string (`codex` vs `antigravity`) -> NOT false-positived!
      setReceipts("cross_provider_coincidence");
      const repCrossProv = await queryGain();
      expect(repCrossProv.verdict.verdict).toBe("proven");
      expect(reg().curator.replay.qualified(vObj)).toBe(true);

      // (g) Adopt succeeds cleanly once all 192 sessions are genuinely distinct!
      setReceipts("distinct");
      await call("asset_decide", {
        assetId: vAssetId,
        expectedRevision: reg().describe(vObj).revision,
        version: vId,
        hash: vHash,
        action: "adopt",
        reason: "192 distinct sessions verified",
      });
      expect(reg().status(vObj)).toBe("current");
      expect(reg().usable(vObj)).toBe(true);
    } finally {
      byKeySpy.mockRestore();
      calReportSpy.mockRestore();
    }

    // 2) PA-V4-02 matrix: `maxLooks=2 [20, 30] obf` with late-passing protection at BOTH milestones,
    //    late-FAILING protection triggering immediate `rejected`, and 21st improvement still blocked under `maxLooks=1 [20]`!
    const regSvc = reg().curator.regression;
    const idObf = { actor: builder, versionId: "v-obf-late-prot", candidateVersionHash: "h-obf", baselineVersionId: ROOT_BASELINE_ID, envFingerprint: "e-obf" };
    const idBreak = { actor: builder, versionId: "v-late-prot-break", candidateVersionHash: "h-brk", baselineVersionId: ROOT_BASELINE_ID, envFingerprint: "e-brk" };
    const idOpt21 = { actor: builder, versionId: "v-opt-21", candidateVersionHash: "h-21", baselineVersionId: ROOT_BASELINE_ID, envFingerprint: "e-21" };
    rt.store.tx.run((tx) => {
      regSvc.registerStoppingPlan(tx, idObf, { mode: "alpha_spending", maxLooks: 2, method: "obf", lookTargets: [20, 30] });
      regSvc.registerStoppingPlan(tx, idBreak, { mode: "alpha_spending", maxLooks: 1, method: "bonferroni", lookTargets: [20] });
      regSvc.registerStoppingPlan(tx, idOpt21, { mode: "alpha_spending", maxLooks: 1, method: "bonferroni", lookTargets: [20] });

      const writeImp = (idObj: typeof idObf, prefix: string, start: number, count: number, winAll: boolean) => {
        for (let i = start; i < start + count; i++) {
          const c = regSvc.enrollCase(tx, { root: `${prefix}-u-${i}`, family: `b:${prefix}`, actor: builder, roomId, source: "open_defect", task: `${prefix} ${i}`, ruleVersion: "v1" })!;
          const win = winAll || i >= start + 16;
          for (const repeat of [1, 2]) {
            regSvc.recordRun(tx, { ...idObj, ticketId: `t-${prefix}-${Math.floor(i / 10)}`, case: c.id, family: `b:${prefix}`, arm: "parent", repeat, hard: 0, soft: 0, fixed: 0, forbidden: {}, deterministic: true });
            regSvc.recordRun(tx, { ...idObj, ticketId: `t-${prefix}-${Math.floor(i / 10)}`, case: c.id, family: `b:${prefix}`, arm: "candidate", repeat, hard: Number(win), soft: Number(win), fixed: Number(win), forbidden: {}, deterministic: true });
          }
        }
      };
      const writeProt = (idObj: typeof idObf, prefix: string, ticketId: string, root: string, broken: boolean) => {
        const p = regSvc.enrollCase(tx, { root, family: `b:${prefix}-p`, actor: builder, roomId, source: "went_well", task: `Prot ${root}`, ruleVersion: "v1" })!;
        for (const repeat of [1, 2]) {
          regSvc.recordRun(tx, { ...idObj, ticketId, case: p.id, family: `b:${prefix}-p`, arm: "parent", repeat, hard: 1, soft: 0, forbidden: {}, deterministic: true });
          regSvc.recordRun(tx, { ...idObj, ticketId, case: p.id, family: `b:${prefix}-p`, arm: "candidate", repeat, hard: broken ? 0 : 1, soft: broken ? -1 : 0, forbidden: {}, deterministic: true });
        }
      };

      // OBF [20, 30]: 20 mixed (not_proven at Look 1) -> late passing protection -> still matches Look 1!
      writeImp(idObf, "obf", 0, 20, false);
      writeProt(idObf, "obf", "t-obf-1", "obf-late-prot-1", false);
      // Break [20]: 20 wins -> late FAILING protection -> MUST return `rejected`!
      writeImp(idBreak, "brk", 0, 20, true);
      writeProt(idBreak, "brk", "t-brk-1", "brk-late-prot-1", true);
      // Opt21 [20]: 20 mixed (p=0.0625) + late passing prot + 21st winning improvement -> MUST remain `not_proven` (`budget_exhausted`)!
      writeImp(idOpt21, "o21", 0, 20, false);
      writeProt(idOpt21, "o21", "t-o21-1", "o21-late-prot-1", false);
      writeImp(idOpt21, "o21", 20, 1, true);
    });

    const repObfL1 = regSvc.gainReport({ ...idObf, aggregate: "cumulative_version", spec: "standard", calibrated: true });
    expect(repObfL1.verdict.verdict).toBe("not_proven");
    expect((repObfL1.scope as any).interimLooksUsed).toBe(1);
    expect(repObfL1.verdict.reasons.some((r: string) => r.includes("milestone_not_reached") || r.includes("budget_exhausted"))).toBe(false);

    // Advance OBF [20, 30] to 30 with 10 wins + late passing protection -> Look 2 matches & reaches `proven`!
    rt.store.tx.run((tx) => {
      for (let i = 20; i < 30; i++) {
        const c = regSvc.enrollCase(tx, { root: `obf-u-${i}`, family: "b:obf", actor: builder, roomId, source: "open_defect", task: `obf ${i}`, ruleVersion: "v1" })!;
        for (const repeat of [1, 2]) {
          regSvc.recordRun(tx, { ...idObf, ticketId: "t-obf-2", case: c.id, family: "b:obf", arm: "parent", repeat, hard: 0, soft: 0, fixed: 0, forbidden: {}, deterministic: true });
          regSvc.recordRun(tx, { ...idObf, ticketId: "t-obf-2", case: c.id, family: "b:obf", arm: "candidate", repeat, hard: 1, soft: 1, fixed: 1, forbidden: {}, deterministic: true });
        }
      }
      const p2 = regSvc.enrollCase(tx, { root: "obf-late-prot-2", family: "b:obf-p", actor: builder, roomId, source: "went_well", task: "Prot obf-2", ruleVersion: "v1" })!;
      for (const repeat of [1, 2]) {
        regSvc.recordRun(tx, { ...idObf, ticketId: "t-obf-2", case: p2.id, family: "b:obf-p", arm: "parent", repeat, hard: 1, soft: 0, forbidden: {}, deterministic: true });
        regSvc.recordRun(tx, { ...idObf, ticketId: "t-obf-2", case: p2.id, family: "b:obf-p", arm: "candidate", repeat, hard: 1, soft: 0, forbidden: {}, deterministic: true });
      }
    });
    const repObfL2 = regSvc.gainReport({ ...idObf, aggregate: "cumulative_version", spec: "standard", calibrated: true });
    expect(repObfL2.verdict.verdict).toBe("proven");
    expect((repObfL2.scope as any).interimLooksUsed).toBe(2);

    const repBreak = regSvc.gainReport({ ...idBreak, aggregate: "cumulative_version", spec: "standard", calibrated: true });
    expect(repBreak.verdict.verdict).toBe("rejected");

    const repOpt21 = regSvc.gainReport({ ...idOpt21, aggregate: "cumulative_version", spec: "standard", calibrated: true });
    expect(repOpt21.verdict.verdict).toBe("not_proven");
    expect(repOpt21.verdict.reasons[0]).toContain("alpha_spending_budget_exhausted");
  });

  it("pg-perf-0306: Acceptances.hasInvalidatedWithoutActive matches history() across empty/active/superseded/invalidated/reaccepted/leave-rejoin/multi-reader with 0 Acceptances.history() JSON parses in isWorkRevoked", async () => {
    const historySpy = vi.spyOn(rt.store.acceptances, "history");
    const w = (await call("work_start", {
      roomId,
      assignee: builder,
      objective: "Acceptance invalidation fast-path edge verification",
      effect: "local",
      requiredItems: ["out"],
      idempotencyKey: "pg-perf-0306-w1",
    })) as any;
    await call(
      "work_submit",
      {
        workId: w.workId,
        attemptId: w.attemptId,
        items: [{ name: "out", text: "Result V1" }],
        idempotencyKey: "pg-perf-0306-s1",
      },
      builder,
    );

    // 1) No acceptance history -> NOT revoked, ZERO `Acceptances.history()` calls from `isWorkRevoked`!
    historySpy.mockClear();
    expect(reg().admission.isWorkRevoked(w.workId, { actor: builder })).toBe(false);
    expect(historySpy.mock.calls.length).toBe(0);

    // 2) Active acceptance -> NOT revoked; immediate retire("invalidated") -> IMMEDIATELY revoked on next read!
    const wView1 = (await call("work_get", { workId: w.workId })) as any;
    await call("work_accept", {
      workId: w.workId,
      expectedRevision: wView1.revision,
      attemptIds: [w.attemptId],
      note: "Accept v1",
      idempotencyKey: "pg-perf-0306-a1",
    });
    historySpy.mockClear();
    expect(reg().admission.isWorkRevoked(w.workId, { actor: builder })).toBe(false);
    expect(historySpy.mock.calls.length).toBe(0);

    rt.store.command(rt.bus, (tx) => {
      rt.store.acceptances.retire(tx, w.workId, "manual_invalidation", "invalidated");
    });
    historySpy.mockClear();
    expect(reg().admission.isWorkRevoked(w.workId, { actor: builder })).toBe(true);
    expect(historySpy.mock.calls.length).toBe(0);

    // 3) Re-accepted at current workRevision -> IMMEDIATELY un-revoked!
    const wView2 = (await call("work_get", { workId: w.workId })) as any;
    await call("work_accept", {
      workId: w.workId,
      expectedRevision: wView2.revision,
      attemptIds: [w.attemptId],
      note: "Re-accept after invalidation",
      idempotencyKey: "pg-perf-0306-a2",
    });
    historySpy.mockClear();
    expect(reg().admission.isWorkRevoked(w.workId, { actor: builder })).toBe(false);
    expect(historySpy.mock.calls.length).toBe(0);

    // 4) Superseded (without invalidation) on a fresh work -> NOT revoked!
    const wSup = (await call("work_start", {
      roomId,
      assignee: builder,
      objective: "Superseded acceptance work",
      effect: "local",
      requiredItems: ["out"],
      idempotencyKey: "pg-perf-0306-wsup",
    })) as any;
    await call(
      "work_submit",
      {
        workId: wSup.workId,
        attemptId: wSup.attemptId,
        items: [{ name: "out", text: "Superseded output" }],
        idempotencyKey: "pg-perf-0306-ssup",
      },
      builder,
    );
    const wSupView = (await call("work_get", { workId: wSup.workId })) as any;
    await call("work_accept", {
      workId: wSup.workId,
      expectedRevision: wSupView.revision,
      attemptIds: [wSup.attemptId],
      note: "Accept sup",
      idempotencyKey: "pg-perf-0306-asup",
    });
    rt.store.command(rt.bus, (tx) => {
      rt.store.acceptances.retire(tx, wSup.workId, "superseded_by_newer", "superseded");
    });
    expect(rt.store.acceptances.hasInvalidatedWithoutActive(wSup.workId, wSupView.revision)).toBe(false);
    expect(reg().admission.isWorkRevoked(wSup.workId, { actor: builder })).toBe(false);

    // 5) Multi-reader check (active reader allowed, archived reader blocked immediately!)
    const revSess = rt.bus.sessions.get(reviewer)!;
    expect(reg().admission.isWorkRevoked(w.workId, { actor: reviewer })).toBe(false);
    rt.bus.sessions.set(reviewer, { ...revSess, archivedAt: new Date().toISOString() });
    try {
      expect(reg().admission.isWorkRevoked(w.workId, { actor: reviewer })).toBe(true);
      expect(reg().admission.isWorkRevoked(w.workId, { actor: builder })).toBe(false);
    } finally {
      rt.bus.sessions.set(reviewer, revSess);
    }

    // 6) Member leave & rejoin (`membershipEpoch` bump) immediately flags old attempt revoked!
    await rt.bus.leaveRoom({ conversationId: roomId, participantId: "p_builder" });
    expect(reg().admission.isWorkRevoked(w.workId, { actor: builder })).toBe(true);
    await rt.bus.joinRoom({ conversationId: roomId, participantId: "p_builder", historyScope: "full" });
    expect(reg().admission.isWorkRevoked(w.workId, { actor: builder })).toBe(true);
    historySpy.mockRestore();
  });
});
