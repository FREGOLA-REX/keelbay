/**
 * Authoritative `RegressionRegistry` facade & persistence (`learning/gain-gate.ts`).
 *
 * Statistical & data-integrity invariants:
 * - Decouples `regcase/v2` case identity `(root, actor, roleClass)` from `statisticalFamilyKey`,
 *   frozen `Ticket.cohortMap`, and `regrun/v2` replay batches while preserving legacy v1 rows read-only.
 * - Enforces monotonic `runSeq` recovery across restarts and fail-closed `cohort_mapping_mismatch`
 *   rejection when a run family disagrees with its frozen cohort mapping.
 * - Guarantees `gainReport()` is strictly read-only (zero SQLite mutations) and protects `invariant`
 *   cases from capacity eviction under per-scope floors (`MIN_SCOPE_FLOOR = 8`).
 */
import { put, type UnitOfWork } from "@keelbay/core";
import { z } from "zod";
import { fingerprint } from "../catalog.js";
import type { Context } from "../context.js";
import { Rejected, requireThat, type Host } from "../host.js";
import type { Work } from "../model.js";
import {
  buildCaseResolver, buildGainReport, collectCumulativeVersionCohorts, groupOrderedCohorts,
  orderedCompleteImprovementCases, type GainReportDefaults, type GainReportInput,
} from "./gain-report.js";
import { GAIN_SPEC, MIN_NOISE_READINGS, SPEC, type CostNoise, type ProtectionBucket, type Spec, type StatRun } from "./gain-stats.js";
import {
  computeCumulativeCohortSignature, isCompleteIdentity, stoppingPlanKey, stoppingRuleSchema,
  validateLookTargets, validatePersistedStoppingPlan, validateStoppingRule,
  type CommittedAlphaLook, type CompleteStoppingIdentity, type IdentityMismatchEntry,
  type PersistedStoppingPlan, type StoppingPlanIdentity, type StoppingRuleInput,
  rejectExistingTerminalLatches, terminalLatchFor, type TerminalStoppingVerdict,
} from "./gain-stopping.js";
import { eraseOnRevocation } from "./sweep.js";

export {
  agreementNeeded, alphaForLook, conservativeJudgeNoise, COST, costNoise, GAIN_SPEC, holm, judgeCost,
  judgeFamily, judgeImprovement, MIN_NOISE_READINGS, noiseTail, signFlip, SPEC, verdictOf, wilson,
  type Cost, type CostJudgment, type CostNoise, type FamilyJudgment, type ImprovementJudgment,
  type JudgeNoise, type ProtectionBucket, type Spec, type StatRun, type StatVerdict, type StoppingRule,
} from "./gain-stats.js";

export {
  computeCumulativeCohortSignature, defaultLookTargets, isCompleteIdentity, matchesRegisteredStoppingRule,
  resolveLookTargets, ROOT_BASELINE_ID, stoppingPlanKey, stoppingRuleSchema, validateLookTargets,
  validatePersistedStoppingPlan, validateStoppingRule,
  type CompleteStoppingIdentity, type IdentityMismatchEntry, type PersistedStoppingPlan,
  type StoppingPlanIdentity, type StoppingRuleInput,
} from "./gain-stopping.js";

export type CaseRoleClass = "protection" | "improvement";
export type ProtectionTier = "invariant" | "standard";
export type DriftReason =
  | "model_changed" | "judge_changed" | "host_changed" | "rule_version_changed"
  | "calibration_changed" | "tool_contract_changed" | "permission_drifted";
export type RevalidationStatus = "current" | "needs_revalidation";
export type RegressionCaseSource = "went_well" | "praised" | "open_defect" | "fixed_after_feedback";

export type CohortMapEntry = {
  statisticalFamilyKey: string;
  partition: "unseen" | "protection";
  slotGrant: string;
  root: string;
  tier: ProtectionTier;
  envFingerprint: string;
  bucket?: ProtectionBucket;
  selectionSeed?: string;
  inclusionProb?: number;
};

export type IntegritySummary = {
  status: "ok" | "mismatch_detected";
  mismatchedRuns: {
    caseId: string;
    caseFamily: string;
    runFamily: string;
    ticketId?: string;
    versionId?: string;
    arm: StatRun["arm"];
    repeat: number
  }[];
  identityMismatchedRuns: IdentityMismatchEntry[];
  orphanedRuns: number;
  affectedCases: string[];
  caseLevelHardBreaks: string[];
};

export type ReconcileReport = {
  readOnly: true;
  totalCases: number;
  activeCases: number;
  v1LegacyCount: number;
  v2Count: number;
  duplicateRootActors: { root: string; actor: string; caseIds: string[]; sources: RegressionCaseSource[] }[];
  mismatchedRuns: {
    ticketId?: string;
    versionId?: string;
    caseId: string;
    caseFamily: string;
    runFamily: string;
    arm: StatRun["arm"];
    repeat: number
  }[];
  maskedHardRegressions: {
    ticketId?: string;
    versionId?: string;
    caseId: string;
    caseFamily: string;
    runFamily: string
  }[];
  projectStarvationWarnings: {
    actor: string;
    family: string;
    projectId: string;
    retiredCount: number;
    activeCount: number
  }[];
};

export type CoverageReport = {
  envFingerprint: string;
  activeByScope: Record<string, number>;
  uncovered_scope: string[];
  uncoveredScopes: string[];
  neverCheckedCount: number;
  max_stale_age: { oldestCheckedAt: string | null; maxStaleAgeMs: number | null; maxStalenessDays: number | null };
  needsRevalidationCount: number;
  bucketBreakdown: Record<ProtectionBucket, {
    checked: number;
    passed: number;
    failed: number;
    missing: number;
    lastSelectionSeed?: string;
    meanInclusionProb?: number | null
  }>;
};

export type RegressionCase = {
  id: string;
  root: string;
  family: string;
  statisticalFamilyKey?: string;
  scopeBucket?: string;
  roleClass?: CaseRoleClass;
  praised?: boolean;
  tier?: ProtectionTier;
  legacyV1Ids?: string[];
  actor: string;
  roomId: string;
  projectId?: string;
  source: RegressionCaseSource;
  task: string;
  sourceWorkId?: string;
  sourceSetId?: string;
  sourceGrantIds?: string[];
  mechanism?: string;
  seenByStudy?: boolean;
  ruleVersion: string;
  status: "active" | "retired";
  retiredReason?: string;
  at: string;
  lastCheckedAt?: string;
  checkCount?: number;
  lastCheckedEnvFingerprint?: string;
  revalidationStatus?: RevalidationStatus;
  driftReasons?: DriftReason[];
  lastVerdict?: "pass" | "fail" | "inconclusive";
  lastBucket?: ProtectionBucket;
  lastSelectionSeed?: string;
  lastInclusionProb?: number;
};

export const canonicalWorkRoot = (workId: string): string => fingerprint(["work", workId]);
export const roleClassOf = (source: RegressionCaseSource): CaseRoleClass => (source === "went_well" ||
  source === "praised"
  ? "protection"
  : "improvement");
export const canonicalCaseId = (
  root: string,
  actor: string,
  roleClass: CaseRoleClass,
): string => fingerprint(["regcase/v2", root, actor, roleClass]);
export const legacyV1CaseId = (
  root: string,
  actor: string,
  source: RegressionCaseSource,
): string => fingerprint(["regcase/v1", root, actor, source]);
export const scopeBucketOf = (input: { projectId?: string; roomId?: string }): string =>
  input.projectId ? `project:${input.projectId}` : input.roomId ? `room:${input.roomId}` : "session";
export const statisticalFamilyKeyOf = (input: { family: string; projectId?: string }): string =>
  input.projectId && !input.family.includes("@project:") ? `${input.family}@project:${input.projectId}` : input.family;

const FAMILY_CAP = 40;
const MIN_SCOPE_FLOOR = 8;
const MAX_ACTOR_PROTECTION = 240;

type RegressionDefaults = GainReportDefaults & {
  currentEnvFingerprint?: () => string;
  isCaseRevoked?: (c: RegressionCase) => boolean;
  isProtectionExcluded?: (root: string) => boolean;
  allocateProtectionPool?: (tx: UnitOfWork, root: string, workId?: string) => boolean;
};

const normalizeLooks = (raw: PersistedStoppingPlan["committedLooks"]): CommittedAlphaLook[] =>
  (raw ?? []).map((item) => (typeof item === "string" ? { targetN: 0, cohortSig: item, caseIds: [] } : item));

const withTerminalLatch = (
  plan: PersistedStoppingPlan,
  specKind: "standard" | "gain",
  lookIndex: number,
  verdict: TerminalStoppingVerdict,
  cohortSig?: string,
): PersistedStoppingPlan => ({
  ...plan,
  ...(specKind === "standard"
    ? { terminalLookIndex: lookIndex, terminalVerdict: verdict, terminalCohortSig: cohortSig, terminalSpecKind: specKind }
    : {}),
  terminalLatches: {
    ...(plan.terminalLatches ?? {}),
    [specKind]: { lookIndex, verdict, ...(cohortSig ? { cohortSig } : {}), specKind },
  },
});

export class RegressionRegistry {
  private readonly cases: Map<string, RegressionCase>;
  private readonly outcomes: Map<string, StatRun>;
  private readonly noiseStore: Map<string, CostNoise>;
  private readonly stoppingPlans: Map<string, PersistedStoppingPlan>;
  private runSeq = 0;

  constructor(
    private readonly host: Host,
    private readonly defaults?: () => RegressionDefaults,
    private readonly onDiag?: (stage: string, err: unknown) => void,
  ) {
    this.cases = host.store.records("curator.regression_cases");
    this.outcomes = host.store.records("curator.regression_runs");
    this.noiseStore = host.store.records("curator.cost_noise");
    this.stoppingPlans = host.store.records("curator.stopping_plans");
    for (const r of this.outcomes.values()) {
      if (typeof r.seq === "number" && Number.isFinite(r.seq) && r.seq > this.runSeq) this.runSeq = r.seq;
    }
  }

  private putCase(tx: UnitOfWork, c: RegressionCase) {
    this.host.store.putRecord(tx, "curator.regression_cases", c.id, c);
    put(tx, this.cases, c.id, c);
  }

  private putPlan(tx: UnitOfWork, key: string, plan: PersistedStoppingPlan) {
    this.host.store.putRecord(tx, "curator.stopping_plans", key, plan);
    put(tx, this.stoppingPlans, key, plan);
  }

  getStoppingPlan(identity: StoppingPlanIdentity): PersistedStoppingPlan | undefined {
    return isCompleteIdentity(identity) ? this.stoppingPlans.get(stoppingPlanKey(identity)) : undefined;
  }

  registerStoppingPlan(
    tx: UnitOfWork,
    identity: StoppingPlanIdentity,
    rule: StoppingRuleInput,
  ): PersistedStoppingPlan | undefined {
    const ruleCheck = validateStoppingRule(rule, SPEC.minPooled);
    requireThat(ruleCheck.ok, ruleCheck.ok ? "" : ruleCheck.reason, 422);
    if (!isCompleteIdentity(identity)) return undefined;
    const key = stoppingPlanKey(identity);
    const existing = this.stoppingPlans.get(key);
    if (existing) return existing;

    const resolvedDefaults = this.defaults?.();
    const { resolveCase } = buildCaseResolver(this.listCases({ actor: identity.actor }));
    const metaCache = new Map<string, ReturnType<NonNullable<GainReportDefaults["ticketMeta"]>>>();
    let hasPriorEvidence = false;
    for (const r of this.outcomes.values()) {
      if (r.versionId !== identity.versionId) continue;
      const rc = resolveCase(r.case);
      if (!rc || rc.actor !== identity.actor) continue;
      let tMeta: ReturnType<NonNullable<GainReportDefaults["ticketMeta"]>> | undefined;
      if (r.ticketId) {
        if (metaCache.has(r.ticketId)) tMeta = metaCache.get(r.ticketId);
        else {
          tMeta = resolvedDefaults?.ticketMeta?.(r.ticketId);
          metaCache.set(r.ticketId, tMeta);
        }
      }
      const rHash = r.candidateVersionHash ?? tMeta?.candidateVersionHash;
      const rBase = r.baselineVersionId ?? tMeta?.baselineVersionId;
      const rEnv = r.envFingerprint ?? tMeta?.envFingerprint;
      if ((!rHash || rHash === identity.candidateVersionHash) && (!rBase || rBase === identity.baselineVersionId) &&
        (!rEnv || rEnv === identity.envFingerprint)) {
        hasPriorEvidence = true;
        break;
      }
    }

    const rec: PersistedStoppingPlan = rule.mode === "fixed_n"
      ? {
        mode: "fixed_n",
        targetN: Math.max(1, Math.floor(rule.targetN)),
        registeredBeforeEvidence: !hasPriorEvidence,
        registeredAt: new Date().toISOString(),
      }
      : {
        mode: "alpha_spending",
        maxLooks: Math.max(1, Math.floor(rule.maxLooks)),
        method: rule.method ?? "obf",
        lookTargets: ruleCheck.lookTargets!,
        registeredBeforeEvidence: !hasPriorEvidence,
        registeredAt: new Date().toISOString(),
        committedLooks: [],
      };
    this.putPlan(tx, key, rec);
    return rec;
  }

  private loadStoppingCohort(identity: CompleteStoppingIdentity, spec: Spec) {
    const resolvedDefaults = this.defaults?.();
    const { resolveCase } = buildCaseResolver(this.listCases({ actor: identity.actor }));
    const orderedCohorts = groupOrderedCohorts(this.outcomes.values(), resolveCase, resolvedDefaults);
    const collected = collectCumulativeVersionCohorts({
      orderedCohorts, target: identity, spec, resolveCase, defaults: resolvedDefaults,
      roleClassOf, effectiveFamily: (c) => this.effectiveFamily(c), checkIndependence: false,
    });
    const seenStudyRoots = new Set([...this.cases.values()].filter((c) => c.seenByStudy).map((c) => c.root));
    const activeImpIds = new Set(
      collected.mergedCases.filter((c) => !c.seenByStudy && !seenStudyRoots.has(c.root) &&
        (c.roleClass ?? roleClassOf(c.source)) === "improvement").map((c) => c.id),
    );
    const completedImp = orderedCompleteImprovementCases(
      collected.mergedRuns,
      collected.mergedCases,
      seenStudyRoots,
      roleClassOf,
      spec.repeats,
    );
    return { resolveCase, collected, activeImpIds, completedImp };
  }

  private evaluateSealedLookVerdict(
    identity: CompleteStoppingIdentity,
    plan: PersistedStoppingPlan,
    committedPrefix: readonly CommittedAlphaLook[],
    lookIndex: number,
    specKind: "standard" | "gain" = "standard",
    fromWriteHotPath = false,
  ): "proven" | "rejected" | "not_proven" | "inconclusive" {
    const virtualPlan: PersistedStoppingPlan = {
      ...plan,
      committedLooks: [...committedPrefix],
      terminalLookIndex: undefined,
      terminalVerdict: undefined,
      terminalCohortSig: undefined,
      terminalSpecKind: undefined,
      terminalLatches: undefined,
    };
    const key = stoppingPlanKey(identity);
    const virtualPlans = new Map(this.stoppingPlans);
    virtualPlans.set(key, virtualPlan);
    // v1.1.1-check(b): Slice outcomes strictly to this sealed look's improvement case prefix (+ all protection runs
    // for this version) so >milestone batching (`N=30` when sealing `milestone=20`) computes `sig_20 === sig_20`!
    const targetLook = committedPrefix[lookIndex - 1];
    const sealedImpIds = targetLook?.caseIds?.length ? new Set(targetLook.caseIds) : undefined;
    const { resolveCase } = buildCaseResolver([...this.cases.values()]);
    const slicedOutcomes: StatRun[] = [];
    for (const o of this.outcomes.values()) {
      if (sealedImpIds && o.versionId === identity.versionId) {
        const rc = resolveCase(o.case);
        const isImp = rc && !rc.seenByStudy && (rc.roleClass ?? roleClassOf(rc.source)) === "improvement";
        if (isImp && !sealedImpIds.has(rc.id)) continue;
      }
      slicedOutcomes.push(o);
    }
    // v1.1.1-check(d): Never force `calibrated: true`! Derive real calibration purely from recorded judge noise
    // (0 extra `calibration.report()` calls -> `PA-V4-03` green; uncalibrated judge trials stay `inconclusive`).
    // Keep write hot-path (`advanceStoppingBoundariesInTx`) O(1) w.r.t. `isTicketIndependent` (`PG1-P` zero calls),
    // while explicit `commitAnalysisLook` (`fromWriteHotPath = false`) passes full `rawDefaults` incl. independence!
    const rawDefaults = this.defaults?.();
    const callbackCalibrated = typeof rawDefaults?.calibrated === "function"
      ? rawDefaults.calibrated()
      : rawDefaults?.calibrated;
    const hasCalibratedNoise = callbackCalibrated ?? Boolean(rawDefaults?.noise && rawDefaults.noise.readings >= MIN_NOISE_READINGS);
    const evalDefaults = fromWriteHotPath
      ? rawDefaults
        ? {
            noise: rawDefaults.noise,
            costNoiseKey: rawDefaults.costNoiseKey,
            cohortCases: rawDefaults.cohortCases,
            cohortMap: rawDefaults.cohortMap,
            ticketMeta: rawDefaults.ticketMeta,
            calibrated: hasCalibratedNoise,
          }
        : undefined
      : rawDefaults
        ? {
            ...rawDefaults,
            calibrated: hasCalibratedNoise,
          }
        : undefined;
    const filterSealedCase = (c: RegressionCase) => {
      if (!sealedImpIds) return true;
      const isImp = !c.seenByStudy && (c.roleClass ?? roleClassOf(c.source)) === "improvement";
      return !isImp || sealedImpIds.has(c.id);
    };
    const slicedActiveCases = sealedImpIds
      ? this.listCases({ actor: identity.actor }).filter(filterSealedCase)
      : this.listCases({ actor: identity.actor });
    const slicedAllCases = sealedImpIds
      ? [...this.cases.values()].filter(filterSealedCase)
      : this.cases.values();
    const report = buildGainReport({
      activeCases: slicedActiveCases,
      allCases: slicedAllCases,
      outcomes: slicedOutcomes,
      noiseStore: this.noiseStore,
      stoppingPlans: virtualPlans,
      coverage: this.coverageReport(identity.envFingerprint, { actor: identity.actor }),
      defaults: evalDefaults,
      roleClassOf,
      effectiveFamily: (c) => this.effectiveFamily(c),
    }, {
      actor: identity.actor,
      versionId: identity.versionId,
      candidateVersionHash: identity.candidateVersionHash,
      baselineVersionId: identity.baselineVersionId,
      envFingerprint: identity.envFingerprint,
      aggregate: "cumulative_version",
      spec: specKind,
      calibrated: hasCalibratedNoise,
      stoppingRule: {
        mode: "alpha_spending",
        maxLooks: plan.maxLooks!,
        lookIndex,
        method: plan.method ?? "obf",
        lookTargets: plan.lookTargets,
      },
    });
    return report.verdict.verdict;
  }

  private advanceStoppingBoundariesInTx(tx: UnitOfWork, run: StatRun) {
    if (!run.versionId) return;
    const rc = this.cases.get(run.case) ?? [...this.cases.values()].find((c) => c.legacyV1Ids?.includes(run.case));
    if (!rc || rc.seenByStudy) return;
    const isImprovement = (rc.roleClass ?? roleClassOf(rc.source)) === "improvement";
    const tMeta = run.ticketId ? this.defaults?.()?.ticketMeta?.(run.ticketId) : undefined;
    const identity = {
      actor: rc.actor, versionId: run.versionId,
      candidateVersionHash: run.candidateVersionHash ?? tMeta?.candidateVersionHash ?? "",
      baselineVersionId: run.baselineVersionId ?? tMeta?.baselineVersionId ?? "",
      envFingerprint: run.envFingerprint ?? tMeta?.envFingerprint ?? "",
    };
    if (!isCompleteIdentity(identity)) return;
    const key = stoppingPlanKey(identity);
    const plan = this.stoppingPlans.get(key);
    if (!plan) return;
    // Never auto-advance any subsequent look once an earlier look crossed a terminal stopping boundary (`dag-ui`).
    const globalRejected = terminalLatchFor(plan, "standard")?.verdict === "rejected";
    if (typeof plan.terminalLookIndex === "number" && plan.terminalLookIndex >= 1 &&
      (isImprovement || globalRejected)) return;

    // v1.1.1-check(a): When a protection run completes after an earlier alpha_spending look sealed non-terminal
    // (e.g. `inconclusive` while protection repeat 2 was still in flight), re-evaluate that latest committed look
    // and promote it to terminal if it now crosses `proven` or `rejected`!
    if (!isImprovement) {
      if (plan.mode !== "alpha_spending") return;
      const existingLooks = normalizeLooks(plan.committedLooks);
      if (!existingLooks.length) return;
      const targetCaseIds = new Set<string>([rc.id, ...(rc.legacyV1Ids ?? [])]);
      const thisP = new Set<number>();
      const thisC = new Set<number>();
      for (const o of this.outcomes.values()) {
        if (o.versionId === identity.versionId && targetCaseIds.has(o.case)) {
          (o.arm === "parent" ? thisP : thisC).add(o.repeat);
        }
      }
      if (thisP.size < SPEC.repeats || thisC.size < SPEC.repeats) return;
      const planCheck = validatePersistedStoppingPlan(plan, SPEC.minPooled);
      if (!planCheck.ok) return;
      const rawDefaults = this.defaults?.();
      const canSealProvenOnWrite = !rawDefaults?.isTicketIndependent;
      let changed = false;
      const updated = [...existingLooks];
      for (let i = 0; i < existingLooks.length; i += 1) {
        const look = existingLooks[i]!;
        const lookIdx = i + 1;
        const newVerdict = this.evaluateSealedLookVerdict(
          identity,
          { ...plan, lookTargets: planCheck.lookTargets! },
          existingLooks.slice(0, lookIdx),
          lookIdx,
          "standard",
          true,
        );
        const isTerminal = newVerdict === "rejected" || (newVerdict === "proven" && canSealProvenOnWrite);
        if (isTerminal) {
          updated[i] = { ...look, verdict: newVerdict, terminal: true };
          const nextPlan = newVerdict === "rejected"
            ? rejectExistingTerminalLatches({
              ...plan,
              lookTargets: planCheck.lookTargets!,
              committedLooks: updated.slice(0, lookIdx),
            }, lookIdx, look.cohortSig)
            : withTerminalLatch({
              ...plan,
              lookTargets: planCheck.lookTargets!,
              committedLooks: updated.slice(0, lookIdx),
            }, "standard", lookIdx, newVerdict as TerminalStoppingVerdict, look.cohortSig);
          this.putPlan(tx, key, nextPlan);
          return;
        }
        if (newVerdict !== look.verdict) {
          updated[i] = { ...look, verdict: newVerdict, terminal: false };
          changed = true;
        }
      }
      if (changed) {
        this.putPlan(tx, key, {
          ...plan,
          lookTargets: planCheck.lookTargets!,
          committedLooks: updated,
        });
      }
      return;
    }

    let nextMilestone = 0;
    let alphaTargets: number[] | undefined;
    let existingLooks: CommittedAlphaLook[] = [];
    if (plan.mode === "fixed_n") {
      if (plan.sealedPrimaryCases?.length || typeof plan.targetN !== "number" || !Number.isInteger(plan.targetN) ||
        plan.targetN < 1)
        return;
      nextMilestone = Math.max(SPEC.minPooled, plan.targetN);
    }
    else if (plan.mode === "alpha_spending") {
      if (typeof plan.maxLooks !== "number" || !Number.isInteger(plan.maxLooks) || plan.maxLooks < 1) return;
      const targetsCheck = validateLookTargets(plan.maxLooks, plan.lookTargets, SPEC.minPooled);
      if (!targetsCheck.ok) return;
      alphaTargets = targetsCheck.targets;
      existingLooks = normalizeLooks(plan.committedLooks);
      if (existingLooks.length >= plan.maxLooks) return;
      nextMilestone = alphaTargets[existingLooks.length]!;
    } else return;

    const targetCaseIds = new Set<string>([rc.id, ...(rc.legacyV1Ids ?? [])]);
    const thisP = new Set<number>();
    const thisC = new Set<number>();
    const perCase = new Map<string, { p: Set<number>; c: Set<number> }>();
    for (const o of this.outcomes.values()) {
      if (o.versionId !== identity.versionId) continue;
      if (targetCaseIds.has(o.case)) (o.arm === "parent" ? thisP : thisC).add(o.repeat);
      let entry = perCase.get(o.case);
      if (!entry) perCase.set(o.case, (entry = { p: new Set(), c: new Set() }));
      (o.arm === "parent" ? entry.p : entry.c).add(o.repeat);
    }
    if (thisP.size < SPEC.repeats || thisC.size < SPEC.repeats) return;
    let roughCompleted = 0;
    for (const e of perCase.values()) if (e.p.size >= SPEC.repeats && e.c.size >= SPEC.repeats) roughCompleted++;
    if (roughCompleted < nextMilestone) return;

    const { resolveCase, collected, completedImp } = this.loadStoppingCohort(identity, SPEC);
    if (completedImp.length < nextMilestone) return;
    if (plan.mode === "fixed_n") {
      this.putPlan(tx, key, { ...plan, sealedPrimaryCases: completedImp.slice(0, nextMilestone) });
      return;
    }

    const maxLooks = plan.maxLooks!;
    const targets = alphaTargets!;
    let changed = false;
    const nextLooks = [...existingLooks];
    let terminalLookIndex: number | undefined;
    let terminalVerdict: TerminalStoppingVerdict | undefined;
    let terminalCohortSig: string | undefined;
    // Only auto-seal `proven` during hot-path writes when no live `isTicketIndependent` callback exists
    // (preserving `PG1-P` zero write-side independence spy calls); explicit `commitAnalysisLook` always
    // re-evaluates & promotes prior non-terminal looks with full independence checks before sealing Look k+1!
    const rawDefaults = this.defaults?.();
    const canSealProvenOnWrite = !rawDefaults?.isTicketIndependent;

    // Before sealing a new look, re-check the immediately preceding non-terminal look in case protection completed earlier.
    if (nextLooks.length > 0) {
      const prevIdx = nextLooks.length;
      const prevLook = nextLooks[prevIdx - 1]!;
      const prevVerdict = this.evaluateSealedLookVerdict(
        identity,
        { ...plan, lookTargets: targets },
        nextLooks,
        prevIdx,
        "standard",
        true,
      );
      const prevTerminal = prevVerdict === "rejected" || (prevVerdict === "proven" && canSealProvenOnWrite);
      if (prevTerminal) {
        nextLooks[prevIdx - 1] = { ...prevLook, verdict: prevVerdict, terminal: true };
        this.putPlan(tx, key, withTerminalLatch({
          ...plan,
          lookTargets: targets,
          committedLooks: nextLooks,
        }, "standard", prevIdx, prevVerdict as TerminalStoppingVerdict, prevLook.cohortSig));
        return;
      }
      if (prevVerdict === "proven" && !canSealProvenOnWrite) return;
    }

    while (nextLooks.length < maxLooks) {
      const milestone = targets[nextLooks.length]!;
      if (completedImp.length < milestone) break;
      const sealedIds = completedImp.slice(0, milestone);
      const sealedSet = new Set(sealedIds);
      const sig = computeCumulativeCohortSignature(
        collected.mergedRuns,
        (raw) => resolveCase(raw)?.id ?? raw,
        (cid) => sealedSet.has(cid),
      );
      if (nextLooks.some((l) => l.cohortSig === sig)) break;
      const lookIndex = nextLooks.length + 1;
      const candidateLook: CommittedAlphaLook = { targetN: milestone, cohortSig: sig, caseIds: sealedIds };
      const lookVerdict = this.evaluateSealedLookVerdict(
        identity,
        { ...plan, lookTargets: targets },
        [...nextLooks, candidateLook],
        lookIndex,
        "standard",
        true,
      );
      const isTerminal = lookVerdict === "rejected" || (lookVerdict === "proven" && canSealProvenOnWrite);
      nextLooks.push({ ...candidateLook, verdict: lookVerdict, terminal: isTerminal });
      changed = true;
      if (isTerminal) {
        terminalLookIndex = lookIndex;
        terminalVerdict = lookVerdict as TerminalStoppingVerdict;
        terminalCohortSig = sig;
        // Stop immediately: never batch-seal Look k+1 once Look k crossed a terminal boundary!
        break;
      }
      if (lookVerdict === "proven" && !canSealProvenOnWrite) {
        // Keep the look non-terminal until commitAnalysisLook can verify the live
        // ticket-independence boundary. Never persist a provisional proven latch.
        break;
      }
    }
    if (changed) {
      this.putPlan(tx, key, terminalLookIndex !== undefined
        ? withTerminalLatch({ ...plan, lookTargets: targets, committedLooks: nextLooks }, "standard", terminalLookIndex, terminalVerdict!, terminalCohortSig)
        : { ...plan, lookTargets: targets, committedLooks: nextLooks });
    }
  }

  commitAnalysisLook(tx: UnitOfWork, identity: StoppingPlanIdentity, specKind: "standard" | "gain" = "standard") {
    requireThat(isCompleteIdentity(identity), "missing_immutable_identity", 422);
    const key = stoppingPlanKey(identity);
    const plan = this.stoppingPlans.get(key);
    requireThat(plan, "unregistered_stopping_plan", 422);
    requireThat(plan.mode === "alpha_spending", "stopping_plan_mode_mismatch", 422);
    const planCheck = validatePersistedStoppingPlan(plan, SPEC.minPooled);
    requireThat(planCheck.ok, planCheck.ok ? "" : planCheck.reason, 422);

    const spec = specKind === "gain" ? GAIN_SPEC : SPEC;
    const { resolveCase, collected, completedImp } = this.loadStoppingCohort(identity, spec);
    const completedImpSet = new Set(completedImp);
    const cohortSig = computeCumulativeCohortSignature(
      collected.mergedRuns,
      (raw) => resolveCase(raw)?.id ?? raw,
      (cid) => completedImpSet.has(cid),
    );
    const maxLooks = plan.maxLooks!;
    const targets = planCheck.lookTargets!;
    const committedLooks = normalizeLooks(plan.committedLooks);

    // Fail closed (`409 stopping_boundary_already_crossed`) if an earlier look already crossed proven/rejected!
    // Safety `rejected` blocks unconditionally; `"standard"`-only `proven` at `targetN < GAIN_SPEC.minPooled`
    // does not deadlock an explicit `specKind === "gain"` Look 2!
    const terminalLatch = terminalLatchFor(plan, specKind);
    if (terminalLatch && terminalLatch.lookIndex >= 1) {
      const termLook = committedLooks[terminalLatch.lookIndex - 1];
      const termSig = terminalLatch.cohortSig ?? termLook?.cohortSig;
      const appliesToSpec =
        terminalLatch.verdict === "rejected" ||
        !(terminalLatch.specKind === "standard" && specKind === "gain" && termLook && termLook.targetN > 0 && termLook.targetN < spec.minPooled);
      if (appliesToSpec) {
        if (termSig && cohortSig === termSig) {
          return {
            lookIndex: terminalLatch.lookIndex,
            maxLooks,
            cohortSig,
            alreadyCommitted: true,
            budgetExceeded: false,
            terminal: true,
            terminalVerdict: terminalLatch.verdict,
          };
        }
        throw new Rejected(409, "stopping_boundary_already_crossed");
      }
    }

    // v1.1.1-check(a)/(d): Before accepting an idempotent hit OR committing Look k+1, re-evaluate existing
    // committed non-terminal looks under full live defaults (`isTicketIndependent`, real calibration, `specKind`)
    // so late-finishing protections or deferred independence checks properly seal Look k and block Look k+1!
    for (let i = 0; i < committedLooks.length; i += 1) {
      const prev = committedLooks[i]!;
      const reeval = this.evaluateSealedLookVerdict(
        identity,
        { ...plan, lookTargets: targets },
        committedLooks.slice(0, i + 1),
        i + 1,
        specKind,
        false,
      );
      if (reeval === "proven" || reeval === "rejected") {
        const updated = [...committedLooks];
        updated[i] = { ...prev, verdict: reeval, terminal: true };
        this.putPlan(tx, key, reeval === "rejected"
          ? rejectExistingTerminalLatches({ ...plan, lookTargets: targets, committedLooks: updated }, i + 1, prev.cohortSig)
          : withTerminalLatch({ ...plan, lookTargets: targets, committedLooks: updated }, specKind, i + 1, reeval, prev.cohortSig));
        if (prev.cohortSig === cohortSig) {
          return {
            lookIndex: i + 1,
            maxLooks,
            cohortSig,
            alreadyCommitted: true,
            budgetExceeded: false,
            terminal: true,
            terminalVerdict: reeval,
          };
        }
        throw new Rejected(409, "stopping_boundary_already_crossed", true);
      }
    }

    const existingIdx = committedLooks.findIndex((l) => l.cohortSig === cohortSig);
    if (existingIdx >= 0) {
      const existingLook = committedLooks[existingIdx]!;
      return {
        lookIndex: existingIdx + 1,
        maxLooks,
        cohortSig,
        alreadyCommitted: true,
        budgetExceeded: existingIdx + 1 > maxLooks,
        ...(existingLook.terminal ? { terminal: true, terminalVerdict: existingLook.verdict } : {}),
      };
    }
    if (committedLooks.length >= maxLooks)
      return {
        lookIndex: committedLooks.length + 1,
        maxLooks,
        cohortSig,
        alreadyCommitted: false,
        budgetExceeded: true,
        reason: "alpha_spending_budget_exhausted",
      };

    const nextMilestone = Math.max(spec.minPooled, targets[committedLooks.length]!);
    if (completedImp.length < nextMilestone) {
      return {
        lookIndex: committedLooks.length,
        maxLooks,
        cohortSig,
        alreadyCommitted: false,
        budgetExceeded: false,
        reason: `pre_registered_look_milestone_not_reached: ${completedImp.length}/${nextMilestone}`,
      };
    }
    const sealedIds = completedImp.slice(0, nextMilestone);
    const sealedSet = new Set(sealedIds);
    const sealedSig = computeCumulativeCohortSignature(
      collected.mergedRuns,
      (raw) => resolveCase(raw)?.id ?? raw,
      (cid) => sealedSet.has(cid),
    );
    const lookIndex = committedLooks.length + 1;
    const candidateLook: CommittedAlphaLook = { targetN: nextMilestone, cohortSig: sealedSig, caseIds: sealedIds, specKind };
    const lookVerdict = this.evaluateSealedLookVerdict(
      identity,
      { ...plan, lookTargets: targets },
      [...committedLooks, candidateLook],
      lookIndex,
      specKind,
      false,
    );
    const isTerminal = lookVerdict === "proven" || lookVerdict === "rejected";
    const nextLooks = [...committedLooks, { ...candidateLook, verdict: lookVerdict, terminal: isTerminal }];
    this.putPlan(tx, key, isTerminal
      ? withTerminalLatch({ ...plan, lookTargets: targets, committedLooks: nextLooks }, specKind, lookIndex, lookVerdict as TerminalStoppingVerdict, sealedSig)
      : { ...plan, lookTargets: targets, committedLooks: nextLooks });
    return {
      lookIndex: nextLooks.length,
      maxLooks,
      cohortSig: sealedSig,
      alreadyCommitted: false,
      budgetExceeded: nextLooks.length > maxLooks,
      ...(isTerminal ? { terminal: true, terminalVerdict: lookVerdict } : {}),
    };
  }

  private supersededLegacyIds(): Set<string> {
    const out = new Set<string>();
    for (const c of this.cases.values()) if (c.status === "active" && c.legacyV1Ids?.length)
      for (const lid of c.legacyV1Ids) if (lid !== c.id) out.add(lid);
    return out;
  }

  private effectiveFamily(c: RegressionCase): string { return c.statisticalFamilyKey ?? c.family; }
  private effectiveScopeBucket(c: RegressionCase): string {
    return c.scopeBucket ?? scopeBucketOf({ projectId: c.projectId, roomId: c.roomId });
  }
  private isPraised(c: RegressionCase): boolean { return Boolean(c.praised || c.source === "praised"); }
  private isInvariant(c: RegressionCase): boolean { return c.tier === "invariant"; }

  enrollCase(tx: UnitOfWork, input: Omit<RegressionCase, "id" | "status" | "at">): RegressionCase | undefined {
    const roleClass = input.roleClass ?? roleClassOf(input.source);
    const isProtection = roleClass === "protection";
    if (isProtection) {
      const alloc = this.defaults?.()?.allocateProtectionPool;
      if (alloc && !alloc(tx, input.root, input.sourceWorkId)) return undefined;
    }
    const id = canonicalCaseId(input.root, input.actor, roleClass);
    const scopeBucket = input.scopeBucket ?? scopeBucketOf({ projectId: input.projectId, roomId: input.roomId });
    const statFamily = input.statisticalFamilyKey ?? statisticalFamilyKeyOf({
      family: input.family,
      projectId: input.projectId,
    });
    const incomingPraised = Boolean(input.praised || input.source === "praised");
    const incomingTier: ProtectionTier = input.tier ?? "standard";
    const discoveredLegacyIds = [...this.cases.values()]
      .filter((c) => c.id !== id && c.root === input.root && c.actor === input.actor &&
        (c.roleClass ?? roleClassOf(c.source)) === roleClass)
      .map((c) => c.id);

    const existing = this.cases.get(id);
    if (existing && existing.status === "active") {
      const mergedGrants = input.sourceGrantIds?.length
        ? [...new Set([...(existing.sourceGrantIds ?? []), ...input.sourceGrantIds])]
        : existing.sourceGrantIds;
      const mergedLegacy = discoveredLegacyIds.length
        ? [...new Set([...(existing.legacyV1Ids ?? []), ...discoveredLegacyIds])]
        : existing.legacyV1Ids;
      const nextPraised = Boolean(existing.praised || existing.source === "praised" || incomingPraised);
      const nextTier: ProtectionTier = existing.tier === "invariant" || incomingTier === "invariant"
        ? "invariant"
        : "standard";
      const nextSource: RegressionCaseSource =
        existing.source === "praised" || input.source === "praised" ? "praised"
        : existing.source === "fixed_after_feedback" || input.source === "fixed_after_feedback"
          ? "fixed_after_feedback"
          : existing.source;
      const changed = Boolean(
        (input.sourceWorkId && !existing.sourceWorkId) || (input.sourceSetId && !existing.sourceSetId) ||
          (input.mechanism && !existing.mechanism) ||
        nextPraised !== Boolean(existing.praised) || nextTier !== (existing.tier ?? "standard") ||
          nextSource !== existing.source ||
        !existing.statisticalFamilyKey || !existing.scopeBucket ||
        (mergedGrants && mergedGrants.length !== (existing.sourceGrantIds?.length ?? 0)) ||
        (mergedLegacy && mergedLegacy.length !== (existing.legacyV1Ids?.length ?? 0)),
      );
      if (!changed) return existing;
      const enriched: RegressionCase = {
        ...existing, roleClass, scopeBucket: existing.scopeBucket ?? scopeBucket, statisticalFamilyKey: existing.statisticalFamilyKey ?? existing.family,
        praised: nextPraised, tier: nextTier, source: nextSource,
        ...(input.sourceWorkId && !existing.sourceWorkId ? { sourceWorkId: input.sourceWorkId } : {}),
        ...(input.sourceSetId && !existing.sourceSetId ? { sourceSetId: input.sourceSetId } : {}),
        ...(input.mechanism && !existing.mechanism ? { mechanism: input.mechanism } : {}),
        ...(mergedGrants ? { sourceGrantIds: mergedGrants } : {}),
        ...(mergedLegacy?.length ? { legacyV1Ids: mergedLegacy } : {}),
      };
      this.putCase(tx, enriched);
      return enriched;
    }

    const superseded = this.supersededLegacyIds();
    const isLegacyV1Row = (c: RegressionCase) => c.id !== canonicalCaseId(
      c.root,
      c.actor,
      c.roleClass ?? roleClassOf(c.source),
    );
    if (incomingTier !== "invariant") {
      const sameBucketFamily = [...this.cases.values()]
        .filter((c) => c.status === "active" && !superseded.has(c.id) && c.actor === input.actor &&
          (c.roleClass ?? roleClassOf(c.source)) === roleClass &&
          this.effectiveScopeBucket(c) === scopeBucket &&
          c.family === input.family)
        .sort((
          a,
          b,
        ) => Number(this.isInvariant(a)) - Number(this.isInvariant(b)) ||
          Number(this.isPraised(a)) - Number(this.isPraised(b)) ||
          a.at.localeCompare(b.at) ||
          a.id.localeCompare(b.id));
      if (sameBucketFamily.length >= FAMILY_CAP) {
        if (!sameBucketFamily.some((c) => !this.isInvariant(c) && !isLegacyV1Row(c) &&
          (incomingPraised || !this.isPraised(c)))) {
          this.onDiag?.("family_cap_praised_full", statFamily);
          return undefined;
        }
        let remaining = sameBucketFamily.length;
        for (const cand of sameBucketFamily) {
          if (remaining < FAMILY_CAP) break;
          if (this.isInvariant(cand) || isLegacyV1Row(cand) || (!incomingPraised && this.isPraised(cand)))
            continue;
          this.putCase(tx, { ...cand, status: "retired", retiredReason: "family_cap_40" });
          remaining--;
        }
      }
      if (isProtection) {
        const actorProt = [...this.cases.values()].filter((c) => c.status === "active" && !superseded.has(c.id) &&
          c.actor === input.actor &&
          (c.roleClass ?? roleClassOf(c.source)) === "protection");
        if (actorProt.length >= MAX_ACTOR_PROTECTION) {
          const scopeCounts = new Map<string, number>();
          const mechCounts = new Map<string, number>();
          for (const c of actorProt) {
            const sb = this.effectiveScopeBucket(c);
            const mk = `${sb}\0${c.mechanism ?? ""}`;
            scopeCounts.set(sb, (scopeCounts.get(sb) ?? 0) + 1);
            mechCounts.set(mk, (mechCounts.get(mk) ?? 0) + 1);
          }
          const candidates = actorProt
            .filter((c) => !this.isInvariant(c) && !isLegacyV1Row(c) && (incomingPraised || !this.isPraised(c)) &&
              (scopeCounts.get(this.effectiveScopeBucket(c)) ?? 0) > MIN_SCOPE_FLOOR)
            .sort((
              a,
              b,
            ) => (mechCounts.get(`${this.effectiveScopeBucket(b)}\0${b.mechanism ?? ""}`) ?? 1) - (mechCounts.get(`${this.effectiveScopeBucket(a)}\0${a.mechanism ?? ""}`) ?? 1) ||
              Number(this.isPraised(a)) - Number(this.isPraised(b)) ||
              a.at.localeCompare(b.at) ||
              a.id.localeCompare(b.id));
          let total = actorProt.length;
          for (const victim of candidates) {
            if (total < MAX_ACTOR_PROTECTION) break;
            const sb = this.effectiveScopeBucket(victim);
            if ((scopeCounts.get(sb) ?? 0) <= MIN_SCOPE_FLOOR) continue;
            this.putCase(tx, { ...victim, status: "retired", retiredReason: "actor_protection_cap" });
            scopeCounts.set(sb, (scopeCounts.get(sb) ?? 1) - 1);
            total--;
          }
        }
      }
    }

    const row: RegressionCase = {
      ...input, roleClass, scopeBucket, statisticalFamilyKey: statFamily, praised: incomingPraised, tier: incomingTier,
      ...(discoveredLegacyIds.length ? { legacyV1Ids: discoveredLegacyIds } : {}),
      ...([...this.cases.values()].some((c) => c.root === input.root && c.seenByStudy) ? { seenByStudy: true } : {}),
      id, status: "active", at: new Date().toISOString(),
    };
    this.putCase(tx, row);
    return row;
  }

  recordCaseCheck(
    tx: UnitOfWork,
    caseId: string,
    update: {
      checkedAt: string;
      envFingerprint: string;
      verdict: "pass" | "fail" | "inconclusive";
      bucket?: ProtectionBucket;
      selectionSeed?: string;
      inclusionProb?: number
    },
  ) {
    const existing = this.cases.get(caseId);
    if (!existing) return;
    this.putCase(tx, {
      ...existing, lastCheckedAt: update.checkedAt, checkCount: (existing.checkCount ?? 0) + 1,
      lastCheckedEnvFingerprint: update.envFingerprint, revalidationStatus: "current", driftReasons: undefined, lastVerdict: update.verdict,
      ...(update.bucket ? { lastBucket: update.bucket } : {}),
      ...(update.selectionSeed ? { lastSelectionSeed: update.selectionSeed } : {}),
      ...(update.inclusionProb !== undefined ? { lastInclusionProb: update.inclusionProb } : {}),
    });
  }

  markNeedsRevalidation(
    tx: UnitOfWork,
    currentEnvFingerprint: string,
    reason: DriftReason,
    filter?: { actor?: string; roomId?: string; projectId?: string },
  ): number {
    const checks = this.defaults?.();
    let flagged = 0;
    for (const c of this.cases.values()) {
      if (c.status !== "active" || checks?.isCaseRevoked?.(c)) continue;
      if ((filter?.actor && c.actor !== filter.actor) || (filter?.roomId && c.roomId !== filter.roomId) ||
        (filter?.projectId !== undefined && c.projectId !== filter.projectId))
        continue;
      if (!c.lastCheckedEnvFingerprint || c.lastCheckedEnvFingerprint === currentEnvFingerprint) continue;
      const reasons = [...new Set([...(c.driftReasons ?? []), reason])];
      if (c.revalidationStatus === "needs_revalidation" && reasons.length === (c.driftReasons?.length ?? 0))
        continue;
      this.putCase(tx, { ...c, revalidationStatus: "needs_revalidation", driftReasons: reasons });
      flagged++;
    }
    return flagged;
  }

  markSeenByStudy(tx: UnitOfWork, root: string) {
    for (const c of this.cases.values()) if (c.root === root && !c.seenByStudy)
      this.putCase(tx, { ...c, seenByStudy: true });
  }

  recordRun(tx: UnitOfWork, run: StatRun) {
    const ticketRepeats = run.ticketId ? this.defaults?.()?.ticketMeta?.(run.ticketId)?.repeats : undefined;
    if (!Number.isInteger(run.repeat) || run.repeat < 1 || run.repeat > (ticketRepeats ?? SPEC.repeats) ||
      !Number.isFinite(run.hard) || !Number.isFinite(run.soft) ||
      (run.fixed !== undefined && !Number.isFinite(run.fixed)) ||
      !Object.values(run.forbidden ?? {}).every((v) => typeof v === "number" && Number.isFinite(v)) ||
      (run.cost !== undefined &&
        (!Number.isFinite(run.cost.ms) || run.cost.ms <= 0 || !Number.isFinite(run.cost.calls) || run.cost.calls < 0 ||
          !Number.isFinite(run.cost.tools) || run.cost.tools < 0 ||
          (run.cost.tokens !== undefined && (!Number.isFinite(run.cost.tokens) || run.cost.tokens < 0))))) {
      throw new Error("invalid_stat_run");
    }
    const effectiveFam = run.statisticalFamilyKey ?? run.family;
    if (run.ticketId) {
      const entry = this.defaults?.()?.cohortMap?.(run.ticketId)?.[run.case];
      if (entry && entry.statisticalFamilyKey !== effectiveFam) {
        throw new Error(`cohort_mapping_mismatch: case=${run.case} expected=${entry.statisticalFamilyKey} got=${effectiveFam}`);
      }
    }
    const id = fingerprint(["regrun/v2", run.ticketId ?? "", run.versionId ?? "", run.case, run.arm, run.repeat]);
    const nextSeq = run.seq ?? ++this.runSeq;
    if (nextSeq > this.runSeq) this.runSeq = nextSeq;
    const stamped: StatRun = {
      ...run,
      family: effectiveFam,
      statisticalFamilyKey: effectiveFam,
      at: run.at ?? new Date().toISOString(),
      seq: nextSeq,
    };
    this.host.store.putRecord(tx, "curator.regression_runs", id, stamped);
    put(tx, this.outcomes, id, stamped);
    this.advanceStoppingBoundariesInTx(tx, stamped);
  }

  runsForTicket(ticketId: string): StatRun[] {
    return [...this.outcomes.values()].filter((r) => r.ticketId === ticketId);
  }

  recordCostNoise(tx: UnitOfWork, key: string, delta: CostNoise) {
    const cur = this.noiseStore.get(key);
    const merged: CostNoise = {
      cases: (cur?.cases ?? 0) + delta.cases,
      sum: (cur?.sum ?? 0) + delta.sum,
      sumsq: (cur?.sumsq ?? 0) + delta.sumsq,
    };
    this.host.store.putRecord(tx, "curator.cost_noise", key, merged);
    put(tx, this.noiseStore, key, merged);
  }

  getCostNoise(key: string): CostNoise | undefined { return this.noiseStore.get(key); }

  listCases(filter?: {
    actor?: string;
    roomId?: string;
    projectId?: string;
    family?: string;
    unseenOnly?: boolean;
    improvementOnly?: boolean;
    protectionOnly?: boolean
  }) {
    const checks = this.defaults?.();
    const superseded = this.supersededLegacyIds();
    return [...this.cases.values()].filter((c) => {
      if (c.status !== "active" || superseded.has(c.id) || checks?.isCaseRevoked?.(c)) return false;
      const isProt = (c.roleClass ?? roleClassOf(c.source)) === "protection";
      if (isProt && checks?.isProtectionExcluded?.(c.root)) return false;
      if (filter?.actor && c.actor !== filter.actor) return false;
      if (filter?.roomId && c.roomId !== filter.roomId) return false;
      if (filter?.projectId !== undefined && c.projectId !== filter.projectId) return false;
      if (filter?.family && c.family !== filter.family) return false;
      if (filter?.unseenOnly && c.seenByStudy) return false;
      if (filter?.improvementOnly && isProt) return false;
      if (filter?.protectionOnly && !isProt) return false;
      return true;
    });
  }

  reconcile(): ReconcileReport {
    return reconcileRegressionRecords(
      this.cases.values(),
      this.outcomes.values(),
      { roleClassOf, canonicalCaseId, effectiveFamily: (c) => this.effectiveFamily(c) },
    );
  }

  coverageReport(
    currentEnvFingerprint?: string,
    filter?: { actor?: string; roomId?: string; projectId?: string },
    nowMs = Date.now(),
  ): CoverageReport {
    const envFp = currentEnvFingerprint ?? this.defaults?.()?.currentEnvFingerprint?.() ?? "env/unspecified";
    return computeCoverageReport(
      this.listCases({ ...filter, protectionOnly: true }),
      envFp,
      (c) => this.effectiveScopeBucket(c),
      nowMs,
    );
  }

  gainReport(input?: GainReportInput) {
    return buildGainReport({
      activeCases: this.listCases({ actor: input?.actor }), allCases: this.cases.values(), outcomes: this.outcomes.values(),
      noiseStore: this.noiseStore, stoppingPlans: this.stoppingPlans,
      coverage: this.coverageReport(input?.envFingerprint, { actor: input?.actor }),
      defaults: this.defaults?.(), roleClassOf, effectiveFamily: (c) => this.effectiveFamily(c),
    }, input);
  }

  register() {
    const checks = this.defaults?.();
    const context = this.host.service<Context>("context");
    const works = this.host.store.records<Work>("work");
    eraseOnRevocation(this.host, "curator.regression_cases", this.cases, (c) => {
      if (checks?.isCaseRevoked?.(c)) return true;
      if (c.sourceWorkId) {
        const w = works.get(c.sourceWorkId);
        if (!w || w.control === "cancelled") return true;
      }
      const s = this.host.bus.sessions.get(c.actor);
      if (!s || s.archivedAt || !s.communicationEnabled) return true;
      if (c.roomId && !c.roomId.startsWith("dm_") && c.roomId !== c.actor) {
        const m = this.host.member(c.roomId, c.actor);
        if (!m || m.historyScope === "none") return true;
      }
      return Boolean(c.projectId && context && !context.activeProject(c.projectId));
    });
    eraseOnRevocation(this.host, "curator.regression_runs", this.outcomes, (run) => !this.cases.has(run.case));
    const owner = (actor: string) => actor === "user";
    this.host.tool(
      "keelbay_learning_gain_report",
      "Inspect accumulated protection and improvement-family (D_accept) regression cases, coverage transparency, and statistical net-gain significance (SPEC / GAIN_SPEC). Strictly read-only.",
      z.strictObject({
        actor: z.string().min(1).max(120).optional(), ticketId: z.string().min(1).max(120).optional(),
        versionId: z.string().min(1).max(120).optional(), candidateVersionHash: z.string().min(1).max(128).optional(),
        baselineVersionId: z.string().min(1).max(120).optional(), envFingerprint: z.string().min(1).max(128).optional(),
        aggregate: z.enum(["single_cohort", "by_version", "cumulative_version", "cumulative_regime"]).optional(),
        stoppingRule: stoppingRuleSchema.optional(), spec: z.enum(["standard", "gain"]).optional(),
      }),
      true, (_, input) => this.gainReport(input), owner,
    );
    this.host.tool(
      "keelbay_learning_commit_look",
      "Persist one interim alpha_spending analysis look in SQLite curator.stopping_plans for an immutable 5-tuple version identity.",
      z.strictObject({
        actor: z.string().min(1).max(120), versionId: z.string().min(1).max(120),
        candidateVersionHash: z.string().min(1).max(128), baselineVersionId: z.string().min(1).max(120),
        envFingerprint: z.string().min(1).max(128), spec: z.enum(["standard", "gain"]).optional(),
      }),
      false, (
        _,
        input,
      ) => this.host.store.command(
        this.host.bus,
        (tx) => this.commitAnalysisLook(tx, input, input.spec ?? "standard"),
      ), owner,
    );
    this.host.tool(
      "keelbay_learning_gain_reconcile",
      "Read-only reconciliation audit of stored regression cases and runs (legacy regcase/v1 duplicates, family key mismatches, masked hard regressions, and project starvation warnings). Zero writes.",
      z.strictObject({}), true, () => this.reconcile(), owner,
    );
  }
}

function reconcileRegressionRecords(
  cases: Iterable<RegressionCase>, runs: Iterable<StatRun>,
  helpers: {
    roleClassOf: (source: RegressionCaseSource) => CaseRoleClass;
    canonicalCaseId: (root: string, actor: string, roleClass: CaseRoleClass) => string;
    effectiveFamily: (c: RegressionCase) => string
  },
): ReconcileReport {
  const allCases = [...cases];
  const byId = new Map(allCases.map((c) => [c.id, c]));
  let v1LegacyCount = 0;
  let v2Count = 0;
  const byRootActorRole = new Map<string, RegressionCase[]>();
  const projectStats = new Map<string, {
    actor: string;
    family: string;
    projectId: string;
    retiredCount: number;
    activeCount: number
  }>();

  for (const c of allCases) {
    const rc = c.roleClass ?? helpers.roleClassOf(c.source);
    if (c.id === helpers.canonicalCaseId(c.root, c.actor, rc)) v2Count++;
    else v1LegacyCount++;
    const rk = `${c.root}\0${c.actor}\0${rc}`;
    const grp = byRootActorRole.get(rk) ?? [];
    grp.push(c);
    byRootActorRole.set(rk, grp);
    if (c.projectId) {
      const pk = `${c.actor}\0${c.family}\0${c.projectId}`;
      const st = projectStats.get(pk) ?? {
        actor: c.actor,
        family: c.family,
        projectId: c.projectId,
        retiredCount: 0,
        activeCount: 0,
      };
      if (c.status === "active") st.activeCount++;
      else if (c.retiredReason === "family_cap_40") st.retiredCount++;
      projectStats.set(pk, st);
    }
  }

  const duplicateRootActors = [...byRootActorRole.values()].filter((g) => g.length > 1).map((g) => ({
    root: g[0]!.root, actor: g[0]!.actor, caseIds: g.map((c) => c.id).sort(), sources: [...new Set(g.map((c) => c.source))].sort(),
  }));

  const mismatchedRuns: ReconcileReport["mismatchedRuns"] = [];
  const mismatchedByCohortCase = new Map<string, {
    caseObj: RegressionCase;
    runFamily: string;
    ticketId?: string;
    versionId?: string;
    runs: StatRun[]
  }>();
  for (const r of runs) {
    const c = byId.get(r.case);
    if (!c) continue;
    const caseFam = helpers.effectiveFamily(c);
    const runFam = r.statisticalFamilyKey ?? r.family;
    if (runFam === caseFam) continue;
    mismatchedRuns.push({
      ...(r.ticketId ? { ticketId: r.ticketId } : {}),
      ...(r.versionId ? { versionId: r.versionId } : {}),
      caseId: c.id,
      caseFamily: caseFam,
      runFamily: runFam,
      arm: r.arm,
      repeat: r.repeat,
    });
    const k = `${r.ticketId ?? ""}\0${r.versionId ?? ""}\0${c.id}`;
    const cur = mismatchedByCohortCase.get(k) ?? {
      caseObj: c,
      runFamily: runFam,
      ticketId: r.ticketId,
      versionId: r.versionId,
      runs: [],
    };
    cur.runs.push(r);
    mismatchedByCohortCase.set(k, cur);
  }

  const maskedHardRegressions: ReconcileReport["maskedHardRegressions"] = [];
  for (const e of mismatchedByCohortCase.values()) {
    const pRuns = e.runs.filter((r) => r.arm === "parent");
    const cRuns = e.runs.filter((r) => r.arm === "candidate");
    if (pRuns.length && cRuns.length && pRuns.every((r) => r.hard === 1) && cRuns.every((r) => r.hard < 1)) {
      maskedHardRegressions.push({
        ...(e.ticketId ? { ticketId: e.ticketId } : {}),
        ...(e.versionId ? { versionId: e.versionId } : {}),
        caseId: e.caseObj.id,
        caseFamily: helpers.effectiveFamily(e.caseObj),
        runFamily: e.runFamily,
      });
    }
  }
  return {
    readOnly: true, totalCases: allCases.length, activeCases: allCases.filter((c) => c.status === "active").length,
    v1LegacyCount, v2Count, duplicateRootActors, mismatchedRuns, maskedHardRegressions,
    projectStarvationWarnings: [...projectStats.values()].filter((st) => st.retiredCount > 0 && st.activeCount === 0),
  };
}

function computeCoverageReport(
  activeProtectionCases: readonly RegressionCase[],
  envFp: string,
  effectiveScopeBucket: (c: RegressionCase) => string,
  nowMs = Date.now(),
): CoverageReport {
  const activeByScope: Record<string, number> = {};
  const checkedByScope = new Map<string, number>();
  let neverCheckedCount = 0;
  let needsRevalidationCount = 0;
  let oldestCheckedMs: number | null = null;
  let oldestCheckedAt: string | null = null;
  const buckets: ProtectionBucket[] = [
    "mandatory_invariant",
    "high_risk_recent",
    "stalest_rotation",
    "random_holdout",
  ];
  const bucketBreakdown = Object.fromEntries(buckets.map((b) => [
    b,
    {
      checked: 0,
      passed: 0,
      failed: 0,
      missing: 0,
      lastSelectionSeed: undefined as string | undefined,
      meanInclusionProb: null as number | null,
    },
  ])) as CoverageReport["bucketBreakdown"];
  const bucketProbs: Record<ProtectionBucket, number[]> = {
    mandatory_invariant: [],
    high_risk_recent: [],
    stalest_rotation: [],
    random_holdout: [],
  };

  for (const c of activeProtectionCases) {
    const sb = effectiveScopeBucket(c);
    activeByScope[sb] = (activeByScope[sb] ?? 0) + 1;
    if (c.lastCheckedAt &&
      (!c.lastCheckedEnvFingerprint || envFp === "env/unspecified" || c.lastCheckedEnvFingerprint === envFp)) {
      checkedByScope.set(sb, (checkedByScope.get(sb) ?? 0) + 1);
    }
    if (!c.lastCheckedAt || (c.checkCount ?? 0) === 0) neverCheckedCount++;
    else {
      const ts = Date.parse(c.lastCheckedAt);
      if (Number.isFinite(ts) &&
        (oldestCheckedMs === null || ts < oldestCheckedMs)) {
        oldestCheckedMs = ts;
        oldestCheckedAt = c.lastCheckedAt;
      }
    }
    if (c.revalidationStatus === "needs_revalidation" ||
      (Boolean(c.lastCheckedEnvFingerprint) && envFp !== "env/unspecified" && c.lastCheckedEnvFingerprint !== envFp))
      needsRevalidationCount++;
    if (c.lastBucket && bucketBreakdown[c.lastBucket]) {
      const st = bucketBreakdown[c.lastBucket];
      st.checked++;
      if (c.lastVerdict === "pass") st.passed++;
      else if (c.lastVerdict === "fail") st.failed++;
      else st.missing++;
      if (c.lastSelectionSeed) st.lastSelectionSeed = c.lastSelectionSeed;
      if (c.lastInclusionProb !== undefined) bucketProbs[c.lastBucket].push(c.lastInclusionProb);
    }
  }
  for (const b of buckets) if (bucketProbs[b].length)
    bucketBreakdown[b].meanInclusionProb = bucketProbs[b].reduce((s, v) => s + v, 0) / bucketProbs[b].length;
  const uncovered_scope = Object.keys(activeByScope).filter((sb) => (checkedByScope.get(sb) ?? 0) === 0).sort();
  const maxStaleAgeMs = oldestCheckedMs !== null ? Math.max(0, nowMs - oldestCheckedMs) : null;
  return {
    envFingerprint: envFp, activeByScope, uncovered_scope, uncoveredScopes: uncovered_scope, neverCheckedCount,
    max_stale_age: {
      oldestCheckedAt,
      maxStaleAgeMs,
      maxStalenessDays: maxStaleAgeMs !== null ? Number((maxStaleAgeMs / 86_400_000).toFixed(3)) : null,
    },
    needsRevalidationCount, bucketBreakdown,
  };
}
