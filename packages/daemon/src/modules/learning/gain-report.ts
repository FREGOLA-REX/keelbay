/**
 * Pure read-only gain report & cohort projection engine (`single_cohort`, `by_version`,
 * `cumulative_version`, `cumulative_regime`). Zero writes to SQLite and zero mutable state.
 */
import type { LearningSampleEvidenceDto } from "@keelbay/core";
import {
  completeCases, consistentBreaks, GAIN_SPEC, judgeCost, judgeFamily, judgeImprovement,
  MIN_NOISE_READINGS, SPEC, verdictOf,
  type CostNoise, type JudgeNoise, type Spec, type StatRun,
} from "./gain-stats.js";
import {
  computeCumulativeCohortSignature, deterministicCohortTag, evaluatePersistedStoppingPlan,
  isCompleteIdentity, stoppingPlanKey, verifyCohortRowIdentities,
  type IdentityMismatchEntry, type PersistedStoppingPlan, type StoppingPlanIdentity, type StoppingRuleInput,
} from "./gain-stopping.js";
import type {
  CohortMapEntry,
  CoverageReport,
  IntegritySummary,
  RegressionCase,
  RegressionCaseSource,
} from "./gain-gate.js";

export type CohortBucket = {
  ticketId: string; versionId: string; versionIds: string[];
  candidateVersionHash?: string; baselineVersionId?: string; envFingerprint?: string;
  runs: StatRun[]; latestAt: string; latestSeq: number;
};

export type TicketMetaSnapshot = {
  repeats: 1 | 2; envFingerprint?: string; baselineVersionId?: string; candidateVersionHash?: string; independent?: boolean;
};

export type TicketsIndependenceCheck = { independent: boolean; nonIndependentTickets: string[]; reasons: string[] };

export type GainReportDefaults = {
  noise?: JudgeNoise; costNoiseKey?: string; calibrated?: boolean | (() => boolean);
  sampleEvidence?: () => LearningSampleEvidenceDto;
  cohortCases?: (ticketId: string) => string[] | undefined;
  cohortMap?: (ticketId: string) => Record<string, CohortMapEntry> | undefined;
  ticketMeta?: (ticketId: string) => TicketMetaSnapshot | undefined;
  isTicketIndependent?: (ticketId: string) => boolean;
  verifyTicketsIndependent?: (ticketIds: readonly string[]) => TicketsIndependenceCheck;
};

export type GainReportInput = {
  actor?: string; ticketId?: string; versionId?: string; candidateVersionHash?: string;
  baselineVersionId?: string; envFingerprint?: string;
  aggregate?: "single_cohort" | "by_version" | "cumulative_version" | "cumulative_regime";
  stoppingRule?: StoppingRuleInput; spec?: "standard" | "gain";
  noise?: JudgeNoise; calibrated?: boolean; costNoiseKey?: string;
};

export type GainReportDeps = {
  activeCases: readonly RegressionCase[]; allCases: Iterable<RegressionCase>;
  outcomes: Iterable<StatRun>; noiseStore: ReadonlyMap<string, CostNoise>;
  stoppingPlans: ReadonlyMap<string, PersistedStoppingPlan>; coverage: CoverageReport;
  defaults: GainReportDefaults | undefined;
  roleClassOf: (source: RegressionCaseSource) => "protection" | "improvement";
  effectiveFamily: (c: RegressionCase) => string;
};

export function buildCaseResolver(active: readonly RegressionCase[]) {
  const activeById = new Map<string, RegressionCase>();
  const legacyToCanonical = new Map<string, string>();
  for (const c of active) {
    activeById.set(c.id, c);
    for (const lid of c.legacyV1Ids ?? []) if (lid !== c.id) legacyToCanonical.set(lid, c.id);
  }
  const resolveCase = (id: string) => {
    const mapped = legacyToCanonical.get(id);
    return (mapped ? activeById.get(mapped) : undefined) ?? activeById.get(id);
  };
  return { activeById, resolveCase };
}

export function groupOrderedCohorts(
  outcomes: Iterable<StatRun>,
  resolveCase: (runCaseId: string) => RegressionCase | undefined,
  defaults: GainReportDefaults | undefined,
  getTicketMeta?: (ticketId: string) => TicketMetaSnapshot | undefined,
): CohortBucket[] {
  const buckets = new Map<string, CohortBucket>();
  const localMeta = getTicketMeta ? undefined : new Map<string, TicketMetaSnapshot | undefined>();
  const lookupMeta = (tid: string) => {
    if (!tid) return undefined;
    if (getTicketMeta) return getTicketMeta(tid);
    if (!localMeta!.has(tid)) localMeta!.set(tid, defaults?.ticketMeta?.(tid));
    return localMeta!.get(tid);
  };
  let iterIdx = 0;
  for (const r of outcomes) {
    if (!resolveCase(r.case)) continue;
    iterIdx++;
    const tid = r.ticketId ?? "";
    const vid = r.versionId ?? "";
    const ck = tid ? `ticket:${tid}` : `untracked:${vid}`;
    const runAt = r.at ?? "";
    const runSeq = r.seq ?? iterIdx;
    let cur = buckets.get(ck);
    if (!cur) {
      const m = lookupMeta(tid);
      cur = {
        ticketId: tid,
        versionId: vid,
        versionIds: [],
        candidateVersionHash: r.candidateVersionHash ?? m?.candidateVersionHash,
        baselineVersionId: r.baselineVersionId ?? m?.baselineVersionId,
        envFingerprint: r.envFingerprint ?? m?.envFingerprint,
        runs: [],
        latestAt: runAt,
        latestSeq: runSeq,
      };
      buckets.set(ck, cur);
    }
    cur.runs.push(r);
    if (vid && !cur.versionIds.includes(vid)) cur.versionIds.push(vid);
    if (!cur.versionId && vid) cur.versionId = vid;
    if (!cur.candidateVersionHash && r.candidateVersionHash) cur.candidateVersionHash = r.candidateVersionHash;
    if (!cur.baselineVersionId && r.baselineVersionId) cur.baselineVersionId = r.baselineVersionId;
    if (!cur.envFingerprint && r.envFingerprint) cur.envFingerprint = r.envFingerprint;
    if (runAt > cur.latestAt ||
      (runAt === cur.latestAt && runSeq > cur.latestSeq)) {
      cur.latestAt = runAt;
      cur.latestSeq = runSeq;
    }
  }
  return [...buckets.values()].sort((
    a,
    b,
  ) => a.latestAt.localeCompare(b.latestAt) || a.latestSeq - b.latestSeq || a.ticketId.localeCompare(b.ticketId) ||
    a.versionId.localeCompare(b.versionId));
}

function cohortActorsOf(
  c: CohortBucket,
  resolveCase: (id: string) => RegressionCase | undefined,
  defaults: GainReportDefaults | undefined,
): Set<string> {
  const actors = new Set<string>();
  const add = (id: string) => {
    const rc = resolveCase(id);
    if (rc) actors.add(rc.actor);
  };
  if (c.ticketId) {
    for (const id of Object.keys(defaults?.cohortMap?.(c.ticketId) ?? {})) add(id);
    for (const id of defaults?.cohortCases?.(c.ticketId) ?? []) add(id);
  }
  for (const r of c.runs) add(r.case);
  return actors;
}

/** Shared cohort-merging helper used by BOTH `collectCumulativeVersionCohorts` and `cumulative_regime`. */
function mergeCohortInto(
  c: CohortBucket,
  state: {
    mergedRuns: StatRun[];
    mergedCases: RegressionCase[];
    mergedCohortMap: Record<string, CohortMapEntry>;
    seenImpRoots: Set<string>;
    seenProtIds: Set<string>
  },
  resolveCase: (id: string) => RegressionCase | undefined,
  defaults: GainReportDefaults | undefined,
  roleClassOf: (s: RegressionCaseSource) => "protection" | "improvement",
  targetActor?: string,
): number {
  const cm = c.ticketId ? defaults?.cohortMap?.(c.ticketId) : undefined;
  const frozenIds = c.ticketId ? defaults?.cohortCases?.(c.ticketId) : undefined;
  const frozen = new Map<string, RegressionCase>();
  const add = (cid: string) => {
    const rc = resolveCase(cid);
    if (rc && (!targetActor || rc.actor === targetActor)) frozen.set(rc.id, rc);
  };
  if (cm) for (const cid of Object.keys(cm)) add(cid);
  if (frozenIds) for (const cid of frozenIds) add(cid);
  for (const r of c.runs) add(r.case);
  const remap = new Map<string, string>();
  const tag = deterministicCohortTag(c);
  let accepted = 0;
  for (const rc of frozen.values()) {
    if ((rc.roleClass ?? roleClassOf(rc.source)) === "improvement") {
      if (state.seenImpRoots.has(rc.root)) continue;
      state.seenImpRoots.add(rc.root);
      remap.set(rc.id, rc.id);
      state.mergedCases.push(rc);
      if (cm?.[rc.id]) state.mergedCohortMap[rc.id] = cm[rc.id]!;
    }
    else {
      const obsId = state.seenProtIds.has(rc.id) ? `${rc.id}#t:${tag}` : rc.id;
      state.seenProtIds.add(rc.id);
      remap.set(rc.id, obsId);
      state.mergedCases.push(obsId === rc.id ? rc : { ...rc, id: obsId });
      if (cm?.[rc.id]) state.mergedCohortMap[obsId] = { ...cm[rc.id]! };
    }
    accepted++;
  }
  for (const r of c.runs) {
    const rc = resolveCase(r.case);
    const mapped = rc ? remap.get(rc.id) : undefined;
    if (mapped) state.mergedRuns.push(mapped === r.case ? r : { ...r, case: mapped });
  }
  return accepted;
}

export function orderedCompleteImprovementCases(
  mergedRuns: readonly StatRun[],
  mergedCases: readonly RegressionCase[],
  seenStudyRoots: ReadonlySet<string>,
  roleClassOf: (source: RegressionCaseSource) => "protection" | "improvement",
  repeats: number,
): string[] {
  const impIds = mergedCases.filter((c) => !c.seenByStudy && !seenStudyRoots.has(c.root) &&
    (c.roleClass ?? roleClassOf(c.source)) === "improvement").map((c) => c.id);
  // v1.1.1-check: Require ALL `repeats` runs on BOTH `parent` and `candidate` arms to carry finite `r.fixed`.
  const fixedArms = new Map<string, { parent: Set<number>; candidate: Set<number> }>();
  const meta = new Map<string, { maxSeq: number; maxAt: string; ticketId: string }>();
  for (const r of mergedRuns) {
    if (typeof r.fixed === "number" && Number.isFinite(r.fixed)) {
      let fa = fixedArms.get(r.case);
      if (!fa) fixedArms.set(r.case, (fa = { parent: new Set(), candidate: new Set() }));
      if (r.arm === "parent") fa.parent.add(r.repeat);
      else if (r.arm === "candidate") fa.candidate.add(r.repeat);
    }
    const prev = meta.get(r.case);
    const seq = r.seq ?? Number.MAX_SAFE_INTEGER;
    const at = r.at ?? "";
    const tid = r.ticketId ?? "";
    if (!prev || seq > prev.maxSeq || (seq === prev.maxSeq && at > prev.maxAt))
      meta.set(r.case, { maxSeq: seq, maxAt: at, ticketId: tid });
  }
  return completeCases(mergedRuns, impIds, repeats)
    .filter((id) => {
      const fa = fixedArms.get(id);
      return Boolean(fa && fa.parent.size >= repeats && fa.candidate.size >= repeats);
    })
    .sort((a, b) => {
      const ma = meta.get(a);
      const mb = meta.get(b);
      return (ma?.maxSeq ?? 0) - (mb?.maxSeq ?? 0) || (ma?.maxAt ?? "").localeCompare(mb?.maxAt ?? "") ||
        (ma?.ticketId ?? "").localeCompare(mb?.ticketId ?? "") ||
        a.localeCompare(b);
    });
}

export function collectCumulativeVersionCohorts(params: {
  orderedCohorts: readonly CohortBucket[]; target: Partial<StoppingPlanIdentity>; spec: Spec;
  resolveCase: (id: string) => RegressionCase | undefined; defaults: GainReportDefaults | undefined;
  roleClassOf: (s: RegressionCaseSource) => "protection" | "improvement"; effectiveFamily: (c: RegressionCase) => string;
  getTicketMeta?: (tid: string) => TicketMetaSnapshot | undefined;
  checkTicketIndependent?: (tid: string, tMeta?: TicketMetaSnapshot) => boolean;
  checkIndependence?: boolean;
}) {
  const { orderedCohorts, target, spec, resolveCase, defaults, roleClassOf, effectiveFamily, getTicketMeta, checkTicketIndependent, checkIndependence = true } = params;
  const { actor: targetActor, versionId: targetVersionId, candidateVersionHash: targetHash, baselineVersionId: targetBaseline, envFingerprint: targetEnv } = target;
  const includedTickets: string[] = [];
  const nonIndependentTickets: string[] = [];
  const excludedCohorts: { ticketId?: string; versionId?: string; reason: string }[] = [];
  const mergeState = {
    mergedRuns: [] as StatRun[],
    mergedCases: [] as RegressionCase[],
    mergedCohortMap: {} as Record<string, CohortMapEntry>,
    seenImpRoots: new Set<string>(),
    seenProtIds: new Set<string>(),
  };
  const quarantinedFamilyMismatches: IntegritySummary["mismatchedRuns"] = [];
  const quarantinedIdentityMismatches: IdentityMismatchEntry[] = [];
  const quarantinedHardBreaks = new Set<string>();
  const targetVersionHardBreakReasons: string[] = [];
  let targetVersionHasFamilyMismatch = false;
  let targetVersionHasIdentityMismatch = false;

  const detectHardBreaks = (runs: readonly StatRun[], tag: string) => {
    const byCase = new Map<string, StatRun[]>();
    for (const r of runs) {
      const cid = resolveCase(r.case)?.id ?? r.case;
      (byCase.get(cid) ?? (byCase.set(cid, []), byCase.get(cid)!)).push(r);
    }
    for (const [cid, list] of byCase) {
      const parents = list.filter((r) => r.arm === "parent");
      const cands = list.filter((r) => r.arm === "candidate");
      if (parents.length && cands.length && parents.every((r) => r.hard === 1) && cands.every((r) => r.hard < 1)) {
        quarantinedHardBreaks.add(cid);
        targetVersionHardBreakReasons.push(`case_level_hard_regression: cohort=${tag} case=${cid} regressed deterministically`);
      }
    }
  };

  for (const c of orderedCohorts) {
    const tMeta = c.ticketId
      ? (getTicketMeta ? getTicketMeta(c.ticketId) : defaults?.ticketMeta?.(c.ticketId))
      : undefined;
    const cActors = cohortActorsOf(c, resolveCase, defaults);
    const idCheck = verifyCohortRowIdentities({
      runs: c.runs, ticketId: c.ticketId ||
        undefined, versionId: c.versionIds.length === 1
        ? c.versionIds[0]
        : undefined,
      ticketMeta: tMeta, cohortActors: cActors, resolveCaseActor: (raw) => resolveCase(raw)?.actor, resolveCaseId: (raw) => resolveCase(raw)?.id ?? raw, expectedTarget: target,
    });
    if (idCheck.intraTicketSplit) {
      excludedCohorts.push({
        ticketId: c.ticketId || undefined,
        versionId: c.versionId || undefined,
        reason: idCheck.reason ?? "intra_ticket_identity_mismatch",
      });
      if ((!targetVersionId || c.versionIds.includes(targetVersionId)) && (!targetActor || cActors.has(targetActor))) {
        targetVersionHasIdentityMismatch = true;
        quarantinedIdentityMismatches.push(...idCheck.mismatches);
        detectHardBreaks(c.runs, c.ticketId || c.versionId || "unknown");
      }
      continue;
    }
    if (!idCheck.ok ||
      !idCheck.resolved) {
      excludedCohorts.push({
        ticketId: c.ticketId || undefined,
        versionId: c.versionId || undefined,
        reason: idCheck.reason ?? "missing_immutable_identity",
      });
      continue;
    }
    const res = idCheck.resolved;
    const mismatchReason = targetActor && res.actor !== targetActor ? "actor_mismatch"
      : targetVersionId && res.versionId !== targetVersionId ? "version_id_mismatch"
      : targetHash && res.candidateVersionHash !== targetHash ? "candidate_version_hash_mismatch"
      : targetBaseline && res.baselineVersionId !== targetBaseline ? "baseline_version_mismatch"
      : targetEnv && res.envFingerprint !== targetEnv ? "env_fingerprint_mismatch" : undefined;
    if (mismatchReason) {
      excludedCohorts.push({
        ticketId: c.ticketId || undefined,
        versionId: c.versionId || undefined,
        reason: mismatchReason,
      });
      continue;
    }
    if ((tMeta?.repeats ?? spec.repeats) < spec.repeats) {
      excludedCohorts.push({
        ticketId: c.ticketId || undefined,
        versionId: c.versionId || undefined,
        reason: "diagnostic_single_repeat",
      });
      detectHardBreaks(c.runs, c.ticketId || c.versionId);
      continue;
    }
    const cm = c.ticketId ? defaults?.cohortMap?.(c.ticketId) : undefined;
    const famMismatches: IntegritySummary["mismatchedRuns"] = [];
    for (const r of c.runs) {
      const rc = resolveCase(r.case);
      if (!rc) continue;
      const expectedFam = cm?.[rc.id]?.statisticalFamilyKey ?? effectiveFamily(rc);
      const actualFam = r.statisticalFamilyKey ?? r.family;
      if (actualFam !== expectedFam)
        famMismatches.push({
          caseId: rc.id,
          caseFamily: expectedFam,
          runFamily: actualFam,
          ...(r.ticketId ? { ticketId: r.ticketId } : {}),
          ...(r.versionId ? { versionId: r.versionId } : {}),
          arm: r.arm,
          repeat: r.repeat,
        });
    }
    if (famMismatches.length) {
      excludedCohorts.push({
        ticketId: c.ticketId || undefined,
        versionId: c.versionId || undefined,
        reason: "family_key_mismatch",
      });
      targetVersionHasFamilyMismatch = true;
      quarantinedFamilyMismatches.push(...famMismatches);
      detectHardBreaks(c.runs, c.ticketId || c.versionId);
      continue;
    }
    if (mergeCohortInto(c, mergeState, resolveCase, defaults, roleClassOf, targetActor) > 0 && c.ticketId) {
      includedTickets.push(c.ticketId);
      if (checkIndependence && !defaults?.verifyTicketsIndependent) {
        const isInd = checkTicketIndependent
          ? checkTicketIndependent(c.ticketId, tMeta)
          : !tMeta
            ? true
            : tMeta.independent !== undefined
              ? tMeta.independent
              : defaults?.isTicketIndependent ? defaults.isTicketIndependent(c.ticketId) : true;
        if (!isInd) nonIndependentTickets.push(c.ticketId);
      } else if (checkIndependence && tMeta?.independent === false) nonIndependentTickets.push(c.ticketId);
    }
  }
  return {
    includedTickets, nonIndependentTickets, excludedCohorts,
    mergedRuns: mergeState.mergedRuns, mergedCases: mergeState.mergedCases, mergedCohortMap: mergeState.mergedCohortMap,
    quarantinedFamilyMismatches, quarantinedIdentityMismatches,
    quarantinedHardBreaks: [...quarantinedHardBreaks].sort(), targetVersionHardBreakReasons,
    targetVersionHasFamilyMismatch, targetVersionHasIdentityMismatch,
  };
}

export function buildGainReport(deps: GainReportDeps, input?: GainReportInput) {
  const spec = input?.spec === "gain" ? GAIN_SPEC : SPEC;
  const { activeCases: active, allCases, outcomes, noiseStore, stoppingPlans, coverage, defaults, roleClassOf, effectiveFamily } = deps;
  const noise = input?.noise ?? defaults?.noise;
  const defaultCal = typeof defaults?.calibrated === "function" ? defaults.calibrated() : defaults?.calibrated;
  const calibrated = input?.calibrated ?? defaultCal ?? (!!noise && noise.readings >= MIN_NOISE_READINGS);
  const sampleEvidence = defaults?.sampleEvidence?.();
  const costKey = input?.costNoiseKey ?? defaults?.costNoiseKey;
  const { resolveCase } = buildCaseResolver(active);
  const metaCache = new Map<string, TicketMetaSnapshot | undefined>();
  const indCache = new Map<string, boolean>();
  const getTicketMeta = (tid: string) => {
    if (!metaCache.has(tid)) metaCache.set(tid, defaults?.ticketMeta?.(tid));
    return metaCache.get(tid);
  };
  const checkTicketIndependent = (tid: string, tMeta?: TicketMetaSnapshot): boolean => {
    if (indCache.has(tid)) return indCache.get(tid)!;
    const m = tMeta ?? getTicketMeta(tid);
    const val = !m
      ? true
      : m.independent !== undefined
        ? m.independent
        : defaults?.verifyTicketsIndependent
          ? defaults.verifyTicketsIndependent([tid]).independent
          : defaults?.isTicketIndependent ? defaults.isTicketIndependent(tid) : true;
    indCache.set(tid, val);
    return val;
  };
  const orderedCohorts = groupOrderedCohorts(outcomes, resolveCase, defaults, getTicketMeta);
  const availableCohorts = orderedCohorts.map(({ ticketId, versionId, candidateVersionHash, baselineVersionId, envFingerprint, runs }) => ({
    ticketId: ticketId || undefined, versionId: versionId || undefined,
    ...(candidateVersionHash
      ? { candidateVersionHash }
      : {}), ...(baselineVersionId
      ? { baselineVersionId }
      : {}), ...(envFingerprint
      ? { envFingerprint }
      : {}),
    runCount: runs.length,
  }));
  const seenStudyRoots = new Set([...allCases].filter((c) => c.seenByStudy).map((c) => c.root));

  const dedupByRoot = (list: RegressionCase[], cohortRuns: StatRun[]) => {
    const runCaseIds = new Set(cohortRuns.map((r) => resolveCase(r.case)?.id ?? r.case));
    const seen = new Set<string>();
    const out: RegressionCase[] = [];
    for (const c of [...list].sort((a, b) => Number(runCaseIds.has(b.id)) - Number(runCaseIds.has(a.id)))) {
      if (!seen.has(c.root)) {
        seen.add(c.root);
        out.push(c);
      }
    }
    return out;
  };

  const evaluateCohort = (
    cohortRuns: StatRun[], lockedTicketId?: string, lockedVersionId?: string,
    opts?: {
      specOverride?: Spec; gainAlphaOverride?: number; scopeMode?: "single_cohort" | "cumulative_version" | "regime";
      extraScope?: Record<string, unknown>; allowProven?: boolean; blockProvenReason?: string; forceRejectedReasons?: string[];
      extraFamilyMismatches?: IntegritySummary["mismatchedRuns"]; extraIdentityMismatches?: IdentityMismatchEntry[];
      extraCaseLevelHardBreaks?: string[]; scopedActiveOverride?: RegressionCase[]; skipRootDedup?: boolean;
      frozenCohortMapOverride?: Record<string, CohortMapEntry>; primaryAnalysisCaseIds?: string[];
    },
  ) => {
    const ticketMeta = lockedTicketId ? getTicketMeta(lockedTicketId) : undefined;
    const baseSpec = opts?.specOverride ?? spec;
    const effectiveRepeats = ticketMeta?.repeats ?? baseSpec.repeats;
    const evalSpec: Spec = effectiveRepeats !== baseSpec.repeats
      ? { ...baseSpec, repeats: effectiveRepeats }
      : baseSpec;
    const diagnosticSingleRepeat = effectiveRepeats < spec.repeats;
    const ticketFrozenIds = !opts?.scopedActiveOverride && lockedTicketId && defaults?.cohortCases
      ? defaults.cohortCases(lockedTicketId)
      : undefined;
    const frozenCohortMap = opts?.frozenCohortMapOverride ?? (lockedTicketId && defaults?.cohortMap
      ? defaults.cohortMap(lockedTicketId)
      : undefined);
    const idSet = ticketFrozenIds ? new Set(ticketFrozenIds) : undefined;
    const scopedActive = opts?.scopedActiveOverride ?? (idSet
      ? active.filter((c) => idSet.has(c.id) || Boolean(c.legacyV1Ids?.some((lid) => idSet.has(lid))))
      : active);
    const scopedById = new Map(scopedActive.map((c) => [c.id, c]));
    const nonStudy = scopedActive.filter((c) => !c.seenByStudy && !seenStudyRoots.has(c.root));
    const holdoutAll = opts?.skipRootDedup ? nonStudy : dedupByRoot(nonStudy, cohortRuns);
    const studyExcludedCount = scopedActive.length - nonStudy.length;
    const authFamById = new Map(holdoutAll.map((c) => [
      c.id,
      frozenCohortMap?.[c.id]?.statisticalFamilyKey ?? effectiveFamily(c),
    ]));

    const normalizedRuns: StatRun[] = [];
    const mismatchedRuns: IntegritySummary["mismatchedRuns"] = [...(opts?.extraFamilyMismatches ?? [])];
    const identityMismatchedRuns: IdentityMismatchEntry[] = [...(opts?.extraIdentityMismatches ?? [])];
    const affectedCases = new Set<string>([
      ...mismatchedRuns.map((m) => m.caseId),
      ...identityMismatchedRuns.map((m) => m.caseId),
    ]);
    let orphanedRuns = 0;

    if (opts?.scopeMode !== "cumulative_version" && opts?.scopeMode !== "regime" && cohortRuns.length) {
      const actors = new Set<string>(cohortRuns.flatMap((r) => {
        const a = resolveCase(r.case)?.actor;
        return a ? [a] : [];
      }));
      const sc = verifyCohortRowIdentities({
        runs: cohortRuns, ticketId: lockedTicketId, ticketMeta, cohortActors: actors,
        resolveCaseActor: (raw) => resolveCase(raw)?.actor, resolveCaseId: (raw) => resolveCase(raw)?.id ?? raw,
        expectedTarget: {
          ...(input?.actor ? { actor: input.actor } : {}), ...(lockedVersionId ? { versionId: lockedVersionId } : {}),
          ...(input?.candidateVersionHash ? { candidateVersionHash: input.candidateVersionHash } : {}),
          ...(input?.baselineVersionId ? { baselineVersionId: input.baselineVersionId } : {}),
          ...(input?.envFingerprint ? { envFingerprint: input.envFingerprint } : {}),
        },
      });
      if (sc.intraTicketSplit)
        for (const m of sc.mismatches) {
          identityMismatchedRuns.push(m);
          affectedCases.add(m.caseId);
        }
    }
    for (const r of cohortRuns) {
      const resolved = scopedById.get(r.case) ?? resolveCase(r.case);
      if (!resolved || !scopedById.has(resolved.id)) {
        orphanedRuns++;
        continue;
      }
      const runFam = r.statisticalFamilyKey ?? r.family;
      const authFam = authFamById.get(resolved.id);
      if (authFam !== undefined && runFam !== authFam) {
        mismatchedRuns.push({
          caseId: resolved.id,
          caseFamily: authFam,
          runFamily: runFam,
          ...(r.ticketId ? { ticketId: r.ticketId } : {}),
          ...(r.versionId ? { versionId: r.versionId } : {}),
          arm: r.arm,
          repeat: r.repeat,
        });
        affectedCases.add(resolved.id);
      }
      normalizedRuns.push(resolved.id === r.case && r.family === runFam
        ? r
        : { ...r, case: resolved.id, family: runFam });
    }

    const localHardBreaks = consistentBreaks(normalizedRuns, holdoutAll.map((c) => c.id), evalSpec.repeats);
    const integrity: IntegritySummary = {
      status: mismatchedRuns.length || identityMismatchedRuns.length ? "mismatch_detected" : "ok",
      mismatchedRuns, identityMismatchedRuns, orphanedRuns, affectedCases: [...affectedCases].sort(),
      caseLevelHardBreaks: [...new Set([...localHardBreaks, ...(opts?.extraCaseLevelHardBreaks ?? [])])].sort(),
    };
    const byFamily = new Map<string, RegressionCase[]>();
    for (const c of holdoutAll) {
      const fam = authFamById.get(c.id)!;
      (byFamily.get(fam) ?? (byFamily.set(fam, []), byFamily.get(fam)!)).push(c);
    }
    const families = [...byFamily.entries()].map(([fam, items]) => judgeFamily(
      fam,
      normalizedRuns,
      items.map((x) => x.id),
      evalSpec,
      noise,
    ));
    const allImpCases = holdoutAll.filter((c) => (c.roleClass ?? roleClassOf(c.source)) === "improvement").map((c) => c.id);
    const primarySet = opts?.primaryAnalysisCaseIds ? new Set(opts.primaryAnalysisCaseIds) : undefined;
    const improvementCases = primarySet ? allImpCases.filter((id) => primarySet.has(id)) : allImpCases;
    const improvement = judgeImprovement(normalizedRuns, improvementCases, evalSpec);
    const cost = judgeCost(
      normalizedRuns,
      holdoutAll.map((c) => c.id),
      evalSpec,
      (costKey ? noiseStore.get(costKey) : undefined) ?? noise?.cost,
    );
    const deterministicOnly = normalizedRuns.length > 0 &&
      normalizedRuns.every((r) => r.deterministic === true && !r.negativeGuardRejected);

    let verdict = verdictOf(
      families,
      evalSpec,
      calibrated,
      improvement,
      cost,
      { deterministicOnly, ...(opts?.gainAlphaOverride !== undefined ? { gainAlpha: opts.gainAlphaOverride } : {}) },
    );
    const famBroken = new Set(families.flatMap((f) => f.broken));
    const backstop = localHardBreaks.filter((id) => !famBroken.has(id));
    if (backstop.length)
      verdict = {
        ...verdict,
        verdict: "rejected",
        reasons: [
          `case_level_hard_regression: ${backstop.length} consistently broken case(s) detected across family mismatch (${backstop.slice(
            0,
            3,
          ).join(", ")})`,
          ...verdict.reasons,
        ],
      };
    if (opts?.forceRejectedReasons?.length)
      verdict = { ...verdict, verdict: "rejected", reasons: [...opts.forceRejectedReasons, ...verdict.reasons] };
    if (identityMismatchedRuns.length) {
      const reason = `row_identity_mismatch: ${identityMismatchedRuns.length} run(s) disagreed on (${[...new Set(identityMismatchedRuns.map((m) => m.field))].sort().join(",")})`;
      verdict = {
        ...verdict,
        verdict: verdict.verdict === "rejected" ? "rejected" : "inconclusive",
        reasons: verdict.reasons.includes(reason) ? verdict.reasons : [reason, ...verdict.reasons],
      };
    }
    if (mismatchedRuns.length) {
      const reason = `family_key_mismatch: ${mismatchedRuns.length} run(s) disagreed with authoritative statisticalFamilyKey`;
      verdict = {
        ...verdict,
        verdict: verdict.verdict === "rejected" ? "rejected" : "inconclusive",
        reasons: verdict.reasons.includes(reason) ? verdict.reasons : [reason, ...verdict.reasons],
      };
    }
    if (diagnosticSingleRepeat && verdict.verdict === "proven") {
      verdict = {
        ...verdict,
        verdict: "inconclusive",
        reasons: ["diagnostic_single_repeat: repeats=1 cannot issue formal proven verdict", ...verdict.reasons],
      };
    }
    if (opts?.scopeMode !== "cumulative_version" && opts?.scopeMode !== "regime" && lockedTicketId &&
      verdict.verdict === "proven" &&
      !checkTicketIndependent(lockedTicketId, ticketMeta)) {
      verdict = {
        ...verdict,
        verdict: "inconclusive",
        reasons: [
          `execution_independence_unverified: replay ticket (${lockedTicketId}) lacks verified independent per-lane session receipts`,
          ...verdict.reasons,
        ],
      };
    }
    if (opts?.allowProven === false) {
      const reason = opts.blockProvenReason ?? "proven_blocked_by_scope_policy";
      if (verdict.verdict === "proven")
        verdict = { ...verdict, verdict: "not_proven", reasons: [reason, ...verdict.reasons] };
      else if (verdict.verdict !== "rejected" && !identityMismatchedRuns.length && !mismatchedRuns.length &&
        opts.blockProvenReason &&
        !verdict.reasons.includes(opts.blockProvenReason)) {
        verdict = { ...verdict, reasons: [opts.blockProvenReason, ...verdict.reasons] };
      }
    }
    return {
      scope: {
        mode: opts?.scopeMode ?? ("single_cohort" as const),
        ...(lockedTicketId ? { ticketId: lockedTicketId } : {}),
        ...(lockedVersionId ? { versionId: lockedVersionId } : {}),
        ...(primarySet ? { totalObservedImprovementCases: allImpCases.length } : {}),
        ...(opts?.extraScope ?? {}),
      },
      calibrated, evidenceMode: verdict.evidenceMode, diagnosticSingleRepeat, integrity,
      totalCases: active.length, totalRuns: normalizedRuns.length, improvementHoldoutCount: improvementCases.length, studyExcludedCount,
      protectionCount: holdoutAll.filter((c) => (c.roleClass ?? roleClassOf(c.source)) === "protection").length, verdict,
    };
  };

  const envelope = (thresholds: Spec) => ({
    spec: input?.spec === "gain" ? "GAIN_SPEC" : "SPEC", thresholds, availableCohorts, coverage,
    ...(sampleEvidence ? { sampleEvidence } : {}),
    ...(noise ? { judgeNoiseReadings: noise.readings, judgeNoiseDiffer: noise.differ } : {}),
  });

  if (input?.aggregate === "by_version") {
    const byVersion = orderedCohorts.map((c) => evaluateCohort(
      c.runs,
      c.ticketId || undefined,
      c.versionId || undefined,
    ));
    return { ...envelope(spec), ...(byVersion.at(-1) ?? evaluateCohort([])), byVersion };
  }

  if (input?.aggregate === "cumulative_version") {
    const anchor = orderedCohorts.find((c) =>
      (!input.versionId || c.versionIds.includes(input.versionId)) &&
        (!input.candidateVersionHash || c.candidateVersionHash === input.candidateVersionHash) &&
      (!input.baselineVersionId || c.baselineVersionId === input.baselineVersionId) &&
        (!input.envFingerprint || c.envFingerprint === input.envFingerprint) &&
      (!input.actor || cohortActorsOf(c, resolveCase, defaults).has(input.actor)),
    ) ?? orderedCohorts.at(-1);
    const anchorActors = anchor ? cohortActorsOf(anchor, resolveCase, defaults) : new Set<string>();
    const targetIdentity: Partial<StoppingPlanIdentity> = {
      actor: input.actor ?? (anchorActors.size === 1 ? [...anchorActors][0] : undefined),
      versionId: input.versionId ?? anchor?.versionId, candidateVersionHash: input.candidateVersionHash ?? anchor?.candidateVersionHash,
      baselineVersionId: input.baselineVersionId ?? anchor?.baselineVersionId, envFingerprint: input.envFingerprint ?? anchor?.envFingerprint,
    };
    const collected = collectCumulativeVersionCohorts({
      orderedCohorts,
      target: targetIdentity,
      spec,
      resolveCase,
      defaults,
      roleClassOf,
      effectiveFamily,
      getTicketMeta,
      checkTicketIndependent,
      checkIndependence: true,
    });
    const activeImpIds = new Set(collected.mergedCases.filter((c) => !c.seenByStudy && !seenStudyRoots.has(c.root) &&
      (c.roleClass ?? roleClassOf(c.source)) === "improvement").map((c) => c.id));
    const completedImp = orderedCompleteImprovementCases(
      collected.mergedRuns,
      collected.mergedCases,
      seenStudyRoots,
      roleClassOf,
      spec.repeats,
    );
    const completedImpSet = new Set(completedImp);
    const cohortSig = computeCumulativeCohortSignature(
      collected.mergedRuns,
      (raw) => resolveCase(raw)?.id ?? raw,
      (cid) => completedImpSet.has(cid),
    );
    let nonInd = [...collected.nonIndependentTickets];
    let indReasons: string[] = [];
    const realTids = collected.includedTickets.filter((tid) => {
      const m = getTicketMeta(tid);
      return m !== undefined && m.independent === undefined;
    });
    if (realTids.length && defaults?.verifyTicketsIndependent) {
      const cc = defaults.verifyTicketsIndependent(realTids);
      if (!cc.independent) {
        nonInd = [...new Set([...nonInd, ...cc.nonIndependentTickets])];
        indReasons = cc.reasons;
      }
    }
    let effectiveSpec: Spec = spec;
    let gainAlphaOverride: number | undefined;
    let allowProven = false;
    let blockProvenReason: string | undefined;
    let interimLooksUsed = 0;
    let planRegistered = false;
    let registeredBeforeEvidence = false;
    let effectiveRule = input.stoppingRule;
    let primaryAnalysisCaseIds: string[] | undefined;
    if (!isCompleteIdentity(targetIdentity))
      blockProvenReason = "missing_immutable_identity: cumulative_version requires non-empty (actor, versionId, candidateVersionHash, baselineVersionId, envFingerprint)";
    else if (collected.targetVersionHasIdentityMismatch)
      blockProvenReason = "row_identity_mismatch: cannot issue proven while a cohort for this version has intra-ticket identity mismatch";
    else if (collected.targetVersionHasFamilyMismatch)
      blockProvenReason = "target_version_has_family_key_mismatch: cannot issue proven while a cohort for this version has family_key_mismatch";
    else {
      const pe = evaluatePersistedStoppingPlan({
        persistedPlan: stoppingPlans.get(stoppingPlanKey(targetIdentity)),
        requestedRule: input.stoppingRule,
        spec,
        improvementCount: completedImp.length,
        cohortSig,
        activeImprovementCaseIds: activeImpIds,
      });
      ({
        effectiveSpec,
        gainAlphaOverride,
        allowProven,
        blockProvenReason,
        interimLooksUsed,
        planRegistered,
        registeredBeforeEvidence,
        primaryAnalysisCaseIds,
      } = pe);
      if (pe.effectiveRule) effectiveRule = pe.effectiveRule;
      if (pe.forceRejectedReason) {
        collected.targetVersionHardBreakReasons.push(pe.forceRejectedReason);
      }
      if (allowProven && nonInd.length) {
        allowProven = false;
        blockProvenReason = `execution_independence_unverified${indReasons.length
          ? ` (${indReasons.join(",")})`
          : ""}: replay ticket(s) (${nonInd.join(", ")}) lack verified independent per-lane session receipts`;
      }
    }
    return {
      ...envelope(effectiveSpec),
      ...evaluateCohort(collected.mergedRuns, undefined, targetIdentity.versionId || undefined, {
        specOverride: effectiveSpec, gainAlphaOverride, scopeMode: "cumulative_version", scopedActiveOverride: collected.mergedCases, skipRootDedup: true,
        frozenCohortMapOverride: Object.keys(collected.mergedCohortMap).length ? collected.mergedCohortMap : undefined,
        allowProven, blockProvenReason, forceRejectedReasons: collected.targetVersionHardBreakReasons.length
          ? collected.targetVersionHardBreakReasons
          : undefined,
        extraFamilyMismatches: collected.quarantinedFamilyMismatches, extraIdentityMismatches: collected.quarantinedIdentityMismatches,
        extraCaseLevelHardBreaks: collected.quarantinedHardBreaks, primaryAnalysisCaseIds,
        extraScope: {
          ...(targetIdentity.actor
            ? { actor: targetIdentity.actor }
            : {}), ...(targetIdentity.candidateVersionHash
            ? { candidateVersionHash: targetIdentity.candidateVersionHash }
            : {}),
          ...(targetIdentity.baselineVersionId
            ? { baselineVersionId: targetIdentity.baselineVersionId }
            : {}), ...(targetIdentity.envFingerprint
            ? { envFingerprint: targetIdentity.envFingerprint }
            : {}),
          includedTickets: collected.includedTickets, excludedCohorts: collected.excludedCohorts, executionIndependent: nonInd.length === 0,
          ...(nonInd.length
            ? { nonIndependentTickets: nonInd }
            : {}), ...(indReasons.length
            ? { independenceReasons: indReasons }
            : {}),
          ...(effectiveRule
            ? { stoppingRule: effectiveRule }
            : {}), planRegistered, registeredBeforeEvidence, interimLooksUsed,
          safetyAlpha: spec.alpha, gainAlpha: gainAlphaOverride ?? spec.alpha, effectiveAlpha: gainAlphaOverride ?? spec.alpha,
        },
      }),
    };
  }

  if (input?.aggregate === "cumulative_regime") {
    const mergeState = {
      mergedRuns: [] as StatRun[],
      mergedCases: [] as RegressionCase[],
      mergedCohortMap: {} as Record<string, CohortMapEntry>,
      seenImpRoots: new Set<string>(),
      seenProtIds: new Set<string>(),
    };
    for (const c of orderedCohorts) mergeCohortInto(c, mergeState, resolveCase, defaults, roleClassOf);
    return {
      ...envelope(spec),
      ...evaluateCohort(mergeState.mergedRuns, undefined, undefined, {
        scopeMode: "regime", scopedActiveOverride: mergeState.mergedCases, skipRootDedup: true,
        frozenCohortMapOverride: Object.keys(mergeState.mergedCohortMap).length
          ? mergeState.mergedCohortMap
          : undefined,
        allowProven: false, blockProvenReason: "regime_mode_cannot_issue_version_proven",
        extraScope: { ...(input.actor ? { actor: input.actor } : {}), includedCohortCount: orderedCohorts.length },
      }),
    };
  }

  const selected = input?.ticketId || input?.versionId
    ? orderedCohorts.find((c) => (!input.ticketId || c.ticketId === input.ticketId) &&
      (!input.versionId || c.versionIds.includes(input.versionId)))
    : orderedCohorts.at(-1);
  return {
    ...envelope(spec),
    ...evaluateCohort(
      selected?.runs ?? [],
      input?.ticketId ?? (selected?.ticketId || undefined),
      input?.versionId ?? (selected?.versionId || undefined),
    ),
  };
}
