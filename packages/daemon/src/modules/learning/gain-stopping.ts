/**
 * Pre-registered stopping plans & sequential cohort identity verification (`learning/gain-stopping.ts`).
 *
 * Statistical invariants:
 * - Locks the immutable 5-tuple `(actor, versionId, candidateVersionHash, baselineVersionId, envFingerprint)`
 *   using explicit `ROOT_BASELINE_ID = "baseline:none"` for root versions with no parent baseline.
 * - Rejects malformed, non-increasing, or under-minimum `lookTargets` before ticket creation.
 * - Computes `alpha_spending` cumulative cohort signatures strictly over active non-study improvement
 *   runs so late-arriving protection slots never invalidate committed milestones while protection
 *   hard regressions still veto adoption immediately.
 */
import { z } from "zod";
import { fingerprint } from "../catalog.js";
import { alphaForLook, SPEC, type Spec, type StatRun, type StoppingRule } from "./gain-stats.js";

export const ROOT_BASELINE_ID = "baseline:none";

export const stoppingRuleSchema = z
  .discriminatedUnion("mode", [
    z.strictObject({ mode: z.literal("fixed_n"), targetN: z.int().min(1).max(10000) }),
    z.strictObject({
      mode: z.literal("alpha_spending"),
      maxLooks: z.int().min(1).max(32),
      lookIndex: z.int().min(1).max(64).optional(),
      method: z.enum(["bonferroni", "obf"]).optional(),
      lookTargets: z.array(z.int().min(1).max(10000)).min(1).max(32).optional(),
    }),
  ])
  .superRefine((rule, ctx) => {
    if (rule.mode === "alpha_spending" && rule.lookTargets !== undefined) {
      const check = validateLookTargets(rule.maxLooks, rule.lookTargets, SPEC.minPooled);
      if (!check.ok) ctx.addIssue({ code: "custom", path: ["lookTargets"], message: check.reason });
    }
  });

export type StoppingRuleInput =
  | { mode: "fixed_n"; targetN: number }
  | {
    mode: "alpha_spending";
    maxLooks: number;
    lookIndex?: number;
    method?: "bonferroni" | "obf";
    lookTargets?: number[]
  };

export type StoppingPlanIdentity = {
  actor: string; versionId: string; candidateVersionHash: string; baselineVersionId?: string; envFingerprint: string;
};
export type CompleteStoppingIdentity = {
  actor: string; versionId: string; candidateVersionHash: string; baselineVersionId: string; envFingerprint: string;
};
export type TerminalStoppingVerdict = "proven" | "rejected";
export type TerminalStoppingLatch = {
  lookIndex: number;
  verdict: TerminalStoppingVerdict;
  cohortSig?: string;
  specKind: "standard" | "gain";
};
export type CommittedAlphaLook = {
  targetN: number;
  cohortSig: string;
  caseIds: string[];
  verdict?: "proven" | "rejected" | "not_proven" | "inconclusive";
  terminal?: boolean;
  specKind?: "standard" | "gain";
};
export type PersistedStoppingPlan = {
  mode: "fixed_n" | "alpha_spending";
  targetN?: number;
  maxLooks?: number;
  method?: "bonferroni" | "obf";
  lookTargets?: number[];
  registeredBeforeEvidence?: boolean | null;
  registeredAt?: string;
  sealedPrimaryCases?: string[];
  committedLooks?: (CommittedAlphaLook | string)[];
  /** Set atomically when an alpha_spending look's full formal verdict crosses a terminal boundary (proven | rejected). */
  terminalLookIndex?: number;
  terminalVerdict?: TerminalStoppingVerdict;
  terminalCohortSig?: string;
  terminalSpecKind?: "standard" | "gain";
  /** Independent terminal latches. Legacy terminal* fields remain for standard readers. */
  terminalLatches?: Partial<Record<"standard" | "gain", TerminalStoppingLatch>>;
};

export function terminalLatchFor(
  plan: PersistedStoppingPlan,
  specKind: "standard" | "gain",
): TerminalStoppingLatch | undefined {
  const rejected = [
    plan.terminalLatches?.standard,
    plan.terminalLatches?.gain,
    plan.terminalVerdict === "rejected" && plan.terminalLookIndex !== undefined
      ? {
        lookIndex: plan.terminalLookIndex,
        verdict: "rejected" as const,
        cohortSig: plan.terminalCohortSig,
        specKind: plan.terminalSpecKind ?? "standard",
      }
      : undefined,
  ].find((l): l is TerminalStoppingLatch => Boolean(l && l.verdict === "rejected"));
  if (rejected) return rejected;
  const current = plan.terminalLatches?.[specKind];
  if (current) return current;
  if (plan.terminalLookIndex === undefined || !plan.terminalVerdict) return undefined;
  if (plan.terminalSpecKind && plan.terminalSpecKind !== specKind) return undefined;
  return {
    lookIndex: plan.terminalLookIndex,
    verdict: plan.terminalVerdict,
    cohortSig: plan.terminalCohortSig,
    specKind,
  };
}

export function rejectExistingTerminalLatches(
  plan: PersistedStoppingPlan,
  lookIndex: number,
  cohortSig?: string,
): PersistedStoppingPlan {
  const standard = {
    lookIndex,
    verdict: "rejected" as const,
    ...(cohortSig ? { cohortSig } : {}),
    specKind: "standard" as const,
  };
  const existingGain = plan.terminalLatches?.gain;
  return {
    ...plan,
    terminalLookIndex: lookIndex,
    terminalVerdict: "rejected",
    terminalCohortSig: cohortSig,
    terminalSpecKind: "standard",
    terminalLatches: {
      ...(plan.terminalLatches ?? {}),
      standard,
      ...(existingGain ? { gain: { ...existingGain, ...standard, specKind: "gain" as const } } : {}),
    },
  };
}
export type IdentityMismatchEntry = {
  caseId: string; ticketId?: string; versionId?: string; arm: StatRun["arm"]; repeat: number;
  field: "actor" | "versionId" | "candidateVersionHash" | "baselineVersionId" | "envFingerprint";
  expected: string; actual: string;
};
export type LookTargetsValidation = { ok: true; targets: number[] } | { ok: false; reason: string };

const nonEmptyStr = (v: unknown): v is string => typeof v === "string" && v.trim().length > 0;
export function isCompleteIdentity(id: Partial<StoppingPlanIdentity> | undefined): id is CompleteStoppingIdentity {
  return Boolean(id && nonEmptyStr(id.actor) && nonEmptyStr(id.versionId) && nonEmptyStr(id.candidateVersionHash) &&
    nonEmptyStr(id.baselineVersionId) &&
    nonEmptyStr(id.envFingerprint));
}

export function stoppingPlanKey(id: CompleteStoppingIdentity): string {
  return fingerprint([
    "stopping_plan/v1",
    id.actor,
    id.versionId,
    id.candidateVersionHash,
    id.baselineVersionId,
    id.envFingerprint,
  ]);
}

export function defaultLookTargets(maxLooks: number, minPooled = SPEC.minPooled): number[] {
  const K = Math.max(1, Math.floor(maxLooks));
  const step = Math.max(5, Math.ceil(minPooled / Math.max(2, K)));
  return Array.from({ length: K }, (_, i) => minPooled + i * step);
}

export function validateLookTargets(
  maxLooks: number,
  explicit: readonly number[] | undefined,
  minPooled = SPEC.minPooled,
): LookTargetsValidation {
  if (typeof maxLooks !== "number" || !Number.isInteger(maxLooks) || maxLooks < 1 || maxLooks > 32) {
    return { ok: false, reason: `invalid_stopping_plan_max_looks: maxLooks=${String(maxLooks)}` };
  }
  if (explicit === undefined) return { ok: true, targets: defaultLookTargets(maxLooks, minPooled) };
  if (!Array.isArray(explicit) || explicit.length !== maxLooks) {
    return {
      ok: false,
      reason: `invalid_stopping_plan_look_targets: expected length ${maxLooks}, got ${Array.isArray(explicit)
        ? explicit.length
        : typeof explicit}`,
    };
  }
  const clean: number[] = [];
  for (let i = 0; i < explicit.length; i++) {
    const n = explicit[i];
    if (typeof n !== "number" || !Number.isInteger(n) || n < minPooled || n > 10000) {
      return {
        ok: false,
        reason: `invalid_stopping_plan_look_targets: lookTargets[${i}]=${String(n)} must be an integer in [${minPooled}, 10000]`,
      };
    }
    if (i > 0 && n <= clean[i - 1]!) {
      return {
        ok: false,
        reason: `invalid_stopping_plan_look_targets: lookTargets must be strictly increasing (${clean[i - 1]} -> ${n})`,
      };
    }
    clean.push(n);
  }
  return { ok: true, targets: clean };
}

export function validateStoppingRule(
  rule: StoppingRuleInput,
  minPooled = SPEC.minPooled,
): { ok: true; lookTargets?: number[] } | { ok: false; reason: string } {
  if (!rule || (rule.mode !== "fixed_n" && rule.mode !== "alpha_spending"))
    return { ok: false, reason: "invalid_stopping_plan_mode" };
  if (rule.mode === "fixed_n") {
    if (typeof rule.targetN !== "number" || !Number.isInteger(rule.targetN) || rule.targetN < 1 ||
      rule.targetN > 10000) {
      return { ok: false, reason: `invalid_stopping_plan_target_n: targetN=${String(rule.targetN)}` };
    }
    return { ok: true };
  }
  if (rule.method !== undefined && rule.method !== "bonferroni" && rule.method !== "obf") {
    return { ok: false, reason: `invalid_stopping_plan_method: method=${String(rule.method)}` };
  }
  const check = validateLookTargets(rule.maxLooks, rule.lookTargets, minPooled);
  return check.ok ? { ok: true, lookTargets: check.targets } : check;
}

export function validatePersistedStoppingPlan(
  plan: PersistedStoppingPlan,
  minPooled = SPEC.minPooled,
): { ok: true; lookTargets?: number[] } | { ok: false; reason: string } {
  if (plan.mode === "fixed_n") {
    return typeof plan.targetN === "number" && Number.isInteger(plan.targetN) && plan.targetN >= 1 &&
      plan.targetN <= 10000
      ? { ok: true }
      : { ok: false, reason: "corrupt_stopping_plan: fixed_n plan missing valid integer targetN" };
  }
  if (plan.mode === "alpha_spending") {
    if (typeof plan.maxLooks !== "number" || !Number.isInteger(plan.maxLooks) || plan.maxLooks < 1 ||
      plan.maxLooks > 32) {
      return { ok: false, reason: "corrupt_stopping_plan: alpha_spending plan missing valid integer maxLooks" };
    }
    if (plan.method !== undefined && plan.method !== "bonferroni" && plan.method !== "obf") {
      return { ok: false, reason: `corrupt_stopping_plan: invalid method=${String(plan.method)}` };
    }
    const check = validateLookTargets(plan.maxLooks, plan.lookTargets, minPooled);
    return check.ok
      ? { ok: true, lookTargets: check.targets }
      : { ok: false, reason: `corrupt_stopping_plan: ${check.reason}` };
  }
  return { ok: false, reason: "corrupt_stopping_plan: unknown stopping plan mode" };
}

export function matchesRegisteredStoppingRule(
  plan: PersistedStoppingPlan,
  requested: StoppingRuleInput,
  minPooled = SPEC.minPooled,
): { ok: true } | { ok: false; reason: string } {
  const reqCheck = validateStoppingRule(requested, minPooled);
  if (!reqCheck.ok) return reqCheck;
  const planCheck = validatePersistedStoppingPlan(plan, minPooled);
  if (!planCheck.ok) return planCheck;
  if (requested.mode !== plan.mode)
    return {
      ok: false,
      reason: `stopping_plan_mode_mismatch: registered mode=${plan.mode}, requested mode=${requested.mode}`,
    };
  if (plan.mode === "fixed_n" && requested.mode === "fixed_n") {
    return Math.floor(requested.targetN) === plan.targetN
      ? { ok: true }
      : {
        ok: false,
        reason: `stopping_plan_parameter_mismatch: registered targetN=${plan.targetN}, requested targetN=${Math.floor(requested.targetN)}`,
      };
  }
  if (plan.mode === "alpha_spending" && requested.mode === "alpha_spending") {
    const lockedMax = plan.maxLooks!;
    const lockedMethod = plan.method ?? "obf";
    if (Math.floor(requested.maxLooks) !== lockedMax || (requested.method ?? "obf") !== lockedMethod) {
      return {
        ok: false,
        reason: `stopping_plan_parameter_mismatch: registered maxLooks=${lockedMax} method=${lockedMethod}, requested maxLooks=${requested.maxLooks} method=${requested.method ?? "obf"}`,
      };
    }
    if (requested.lookTargets !== undefined) {
      const reg = planCheck.lookTargets!;
      const req = reqCheck.lookTargets!;
      if (req.length !== reg.length || req.some((n, i) => n !== reg[i])) {
        return {
          ok: false,
          reason: `stopping_plan_parameter_mismatch: registered lookTargets=[${reg.join(",")}], requested lookTargets=[${req.join(",")}]`,
        };
      }
    }
    return { ok: true };
  }
  return { ok: false, reason: "stopping_plan_mode_mismatch" };
}

export function resolveLookTargets(
  maxLooks: number,
  explicit?: readonly number[],
  minPooled = SPEC.minPooled,
): number[] {
  const check = validateLookTargets(maxLooks, explicit, minPooled);
  if (!check.ok) throw new Error(check.reason);
  return check.targets;
}

export function deterministicCohortTag(cohort: {
  ticketId: string;
  versionId: string;
  candidateVersionHash?: string;
  baselineVersionId?: string;
  envFingerprint?: string;
  runs: readonly StatRun[]
}): string {
  if (cohort.ticketId) return cohort.ticketId;
  const runSig = cohort.runs.map((r) => [
    r.case,
    r.arm,
    r.repeat,
    r.hard,
    r.fixed ?? null,
    r.soft,
  ]).sort((
    a,
    b,
  ) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  return fingerprint([
    "prot_cohort/v1",
    cohort.versionId,
    cohort.candidateVersionHash ?? "",
    cohort.baselineVersionId ?? "",
    cohort.envFingerprint ?? "",
    runSig,
  ]).slice(
    0,
    12,
  );
}

export function computeCumulativeCohortSignature(
  runs: readonly StatRun[],
  resolveCaseId: (rawCaseId: string) => string,
  includeCase?: (canonicalCaseId: string) => boolean,
): string {
  const canonical: unknown[][] = [];
  for (const r of runs) {
    const cid = resolveCaseId(r.case);
    if (includeCase && !includeCase(cid)) continue;
    canonical.push([r.ticketId ?? "", r.versionId ?? "", cid, r.arm, r.repeat, r.hard, r.fixed ?? null, r.soft]);
  }
  canonical.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  return fingerprint(["stopping_cohort_sig/v1", canonical]);
}

export type CohortIdentityCheck = {
  ok: boolean;
  intraTicketSplit: boolean;
  missingIdentity: boolean;
  reason?: string;
  resolved?: CompleteStoppingIdentity;
  mismatches: IdentityMismatchEntry[];
};

export function verifyCohortRowIdentities(input: {
  runs: readonly StatRun[];
  ticketId?: string;
  versionId?: string;
  ticketMeta?: { envFingerprint?: string; baselineVersionId?: string; candidateVersionHash?: string };
  cohortActors: ReadonlySet<string>;
  resolveCaseActor: (rawCaseId: string) => string | undefined;
  resolveCaseId: (rawCaseId: string) => string;
  expectedTarget?: Partial<StoppingPlanIdentity>;
}): CohortIdentityCheck {
  const { runs, ticketId, versionId, ticketMeta, cohortActors, resolveCaseActor, resolveCaseId, expectedTarget } = input;
  const mismatches: IdentityMismatchEntry[] = [];
  const sets = {
    actor: new Set<string>(cohortActors),
    versionId: new Set<string>(),
    candidateVersionHash: new Set<string>(ticketMeta?.candidateVersionHash?.trim()
      ? [ticketMeta.candidateVersionHash]
      : []),
    baselineVersionId: new Set<string>(ticketMeta?.baselineVersionId?.trim() ? [ticketMeta.baselineVersionId] : []),
    envFingerprint: new Set<string>(ticketMeta?.envFingerprint?.trim() ? [ticketMeta.envFingerprint] : []),
  };
  let anyMissing = false;

  const rowValues = runs.map((r) => {
    const row = {
      r,
      actor: resolveCaseActor(r.case) ?? "",
      versionId: r.versionId ?? versionId ?? "",
      candidateVersionHash: r.candidateVersionHash ?? ticketMeta?.candidateVersionHash ?? "",
      baselineVersionId: r.baselineVersionId ?? ticketMeta?.baselineVersionId ?? "",
      envFingerprint: r.envFingerprint ?? ticketMeta?.envFingerprint ?? "",
    };
    for (const f of ["actor", "versionId", "candidateVersionHash", "baselineVersionId", "envFingerprint"] as const) {
      if (row[f].trim()) sets[f].add(row[f]);
      else anyMissing = true;
    }
    return row;
  });

  const fieldSpecs: readonly { field: IdentityMismatchEntry["field"]; anchor: string; reason: string }[] = [
    { field: "actor", anchor: expectedTarget?.actor ?? "", reason: "intra_ticket_actor_mismatch" },
    { field: "versionId", anchor: expectedTarget?.versionId ?? "", reason: "intra_ticket_version_id_mismatch" },
    {
      field: "candidateVersionHash",
      anchor: ticketMeta?.candidateVersionHash ?? expectedTarget?.candidateVersionHash ?? "",
      reason: "intra_ticket_candidate_version_hash_mismatch",
    },
    {
      field: "baselineVersionId",
      anchor: ticketMeta?.baselineVersionId ?? expectedTarget?.baselineVersionId ?? "",
      reason: "intra_ticket_baseline_version_mismatch",
    },
    {
      field: "envFingerprint",
      anchor: ticketMeta?.envFingerprint ?? expectedTarget?.envFingerprint ?? "",
      reason: "intra_ticket_env_fingerprint_mismatch",
    },
  ];

  const splitReasons: string[] = [];
  for (const { field, anchor, reason } of fieldSpecs) {
    const observed = sets[field];
    const hasMixedMissing = observed.size > 0 && rowValues.some((row) => !row[field].trim());
    if (observed.size <= 1 && !hasMixedMissing) continue;
    const expected = anchor || [...observed].sort()[0] || "";
    for (const row of rowValues) {
      const actual = row[field];
      if (actual !== expected) {
        mismatches.push({
          caseId: resolveCaseId(row.r.case), ...(ticketId
            ? { ticketId }
            : {}), ...(row.versionId
            ? { versionId: row.versionId }
            : {}),
          arm: row.r.arm, repeat: row.r.repeat, field, expected, actual: actual || "<missing>",
        });
      }
    }
    splitReasons.push(reason);
  }
  if (splitReasons.length)
    return { ok: false, intraTicketSplit: true, missingIdentity: false, reason: splitReasons.join(","), mismatches };
  if (anyMissing || Object.values(sets).some((s) => s.size !== 1)) {
    return {
      ok: false,
      intraTicketSplit: false,
      missingIdentity: true,
      reason: "missing_immutable_identity",
      mismatches: [],
    };
  }
  return {
    ok: true, intraTicketSplit: false, missingIdentity: false, mismatches: [],
    resolved: {
      actor: [...sets.actor][0]!, versionId: [...sets.versionId][0]!, candidateVersionHash: [...sets.candidateVersionHash][0]!,
      baselineVersionId: [...sets.baselineVersionId][0]!, envFingerprint: [...sets.envFingerprint][0]!,
    },
  };
}

export type StoppingPlanEvaluation = {
  allowProven: boolean;
  blockProvenReason?: string;
  forceRejectedReason?: string;
  effectiveSpec: Spec;
  gainAlphaOverride?: number;
  interimLooksUsed: number;
  effectiveRule?: StoppingRule;
  planRegistered: boolean;
  registeredBeforeEvidence: boolean;
  primaryAnalysisCaseIds?: string[];
};

function normalizeCommittedLooks(raw: PersistedStoppingPlan["committedLooks"]): CommittedAlphaLook[] {
  if (!Array.isArray(raw)) return [];
  const out: CommittedAlphaLook[] = [];
  for (const item of raw) {
    if (typeof item === "string") out.push({ targetN: 0, cohortSig: item, caseIds: [] });
    else if (item && typeof item.cohortSig === "string") {
      out.push({
        targetN: typeof item.targetN === "number" ? item.targetN : 0,
        cohortSig: item.cohortSig,
        caseIds: Array.isArray(item.caseIds) ? item.caseIds : [],
        ...(item.verdict ? { verdict: item.verdict } : {}),
        ...(typeof item.terminal === "boolean" ? { terminal: item.terminal } : {}),
      });
    }
  }
  return out;
}

export function evaluatePersistedStoppingPlan(input: {
  persistedPlan: PersistedStoppingPlan | undefined;
  requestedRule?: StoppingRuleInput;
  spec: Spec;
  improvementCount: number;
  cohortSig: string;
  activeImprovementCaseIds?: ReadonlySet<string>;
}): StoppingPlanEvaluation {
  const { persistedPlan, requestedRule, spec, improvementCount, cohortSig, activeImprovementCaseIds } = input;
  if (!persistedPlan) {
    return {
      allowProven: false,
      blockProvenReason: "unregistered_stopping_plan: cumulative_version requires a pre-registered stopping plan before issuing proven",
      effectiveSpec: spec, interimLooksUsed: 0, planRegistered: false, registeredBeforeEvidence: false,
    };
  }

  const registeredBeforeEvidence = persistedPlan.registeredBeforeEvidence === true;
  const committedLooks = normalizeCommittedLooks(persistedPlan.committedLooks);
  const planCheck = validatePersistedStoppingPlan(persistedPlan, SPEC.minPooled);
  const block = (
    blockProvenReason: string,
    extra: Partial<StoppingPlanEvaluation> = {},
  ): StoppingPlanEvaluation => ({
    allowProven: false, blockProvenReason, effectiveSpec: spec, interimLooksUsed: committedLooks.length,
    planRegistered: true, registeredBeforeEvidence, ...extra,
  });

  if (!planCheck.ok) return block(planCheck.reason);

  if (requestedRule) {
    const match = matchesRegisteredStoppingRule(persistedPlan, requestedRule, SPEC.minPooled);
    if (!match.ok) {
      const effectiveRule: StoppingRule = persistedPlan.mode === "fixed_n"
        ? { mode: "fixed_n", targetN: Math.max(spec.minPooled, persistedPlan.targetN!) }
        : {
          mode: "alpha_spending",
          maxLooks: persistedPlan.maxLooks!,
          lookIndex: committedLooks.length,
          method: persistedPlan.method ?? "obf",
          lookTargets: planCheck.lookTargets!,
        };
      return block(match.reason, {
        effectiveSpec: persistedPlan.mode === "fixed_n"
          ? { ...spec, minPooled: Math.max(spec.minPooled, persistedPlan.targetN!) }
          : spec,
        interimLooksUsed: persistedPlan.mode === "fixed_n" ? 1 : committedLooks.length,
        effectiveRule,
      });
    }
  }

  const afterEvidenceMsg = "stopping_plan_registered_after_evidence: stopping plan must be pre-registered before runs exist for this version identity";

  if (persistedPlan.mode === "fixed_n") {
    const targetN = Math.max(spec.minPooled, persistedPlan.targetN!);
    const effectiveSpec: Spec = { ...spec, minPooled: targetN };
    const effectiveRule: StoppingRule = { mode: "fixed_n", targetN };
    const sealed = Array.isArray(persistedPlan.sealedPrimaryCases) && persistedPlan.sealedPrimaryCases.length > 0
      ? persistedPlan.sealedPrimaryCases
      : undefined;
    const base = { effectiveSpec, interimLooksUsed: 1, effectiveRule };

    if (sealed) {
      const liveSealed = activeImprovementCaseIds ? sealed.filter((cid) => activeImprovementCaseIds.has(cid)) : sealed;
      if (liveSealed.length < targetN)
        return block(
          `pre_registered_primary_set_incomplete: ${liveSealed.length}/${targetN} active sealed case(s)`,
          { ...base, primaryAnalysisCaseIds: liveSealed },
        );
      if (!registeredBeforeEvidence)
        return block(
          afterEvidenceMsg,
          { ...base, registeredBeforeEvidence: false, primaryAnalysisCaseIds: liveSealed },
        );
      return {
        allowProven: true,
        ...base,
        planRegistered: true,
        registeredBeforeEvidence: true,
        primaryAnalysisCaseIds: liveSealed,
      };
    }
    if (improvementCount < targetN)
      return block(`pre_registered_target_n_not_reached: ${improvementCount}/${targetN}`, base);
    if (!registeredBeforeEvidence) return block(afterEvidenceMsg, { ...base, registeredBeforeEvidence: false });
    return { allowProven: true, ...base, planRegistered: true, registeredBeforeEvidence: true };
  }

  const lockedMaxLooks = persistedPlan.maxLooks!;
  const lockedMethod: "bonferroni" | "obf" = persistedPlan.method ?? "obf";
  const lookTargets = planCheck.lookTargets!;
  const planDisplayRule = (lookIndex: number): Extract<StoppingRule, { mode: "alpha_spending" }> => ({
    mode: "alpha_spending", maxLooks: lockedMaxLooks, lookIndex, method: lockedMethod, lookTargets,
  });
  const liveOf = (caseIds: readonly string[] | undefined) =>
    caseIds?.length
      ? (activeImprovementCaseIds ? caseIds.filter((cid) => activeImprovementCaseIds.has(cid)) : [...caseIds])
      : undefined;

  // Terminal boundary re-entry & permanent rejection guard (`dag-ui` / `v1.1.1-check`):
  // 1) A permanently rejected terminal look can NEVER be overturned (even if a later pool eviction
  //    removes the broken protection case while `cohortSig === termSig`).
  // 2) Once an earlier look's full formal verdict crossed `proven` or `rejected` (for an applicable spec),
  //    reject any subsequent look (new cohortSig or lookIndex > terminalLookIndex) while still permitting
  //    idempotent readback of the exact terminal look cohort.
  const latch = terminalLatchFor(persistedPlan, spec.minPooled > SPEC.minPooled ? "gain" : "standard");
  if (latch && latch.lookIndex >= 1) {
    const termIdx = latch.lookIndex;
    const termVerdict = latch.verdict;
    const termLook = committedLooks[termIdx - 1];
    const termSig = latch.cohortSig ?? termLook?.cohortSig;
    const reqLookIdx = requestedRule?.mode === "alpha_spending" && requestedRule.lookIndex !== undefined
      ? Math.floor(requestedRule.lookIndex)
      : undefined;
    const termSealed = liveOf(termLook?.caseIds);
    // Safety rejection (`rejected`) is unconditional across ALL specs and cohorts (even if `cohortSig === termSig`).
    if (termVerdict === "rejected") {
      const reason =
        `stopping_boundary_already_crossed: trial permanently rejected at look ${termIdx}/${lockedMaxLooks}; terminal rejection cannot be overturned`;
      return block(reason, {
        forceRejectedReason: reason,
        interimLooksUsed: termIdx,
        effectiveRule: planDisplayRule(termIdx),
        ...(termSealed ? { primaryAnalysisCaseIds: termSealed } : {}),
      });
    }
    // A `proven` seal recorded strictly under `"standard"` (`minPooled=20`) does not falsely deadlock a higher-minPooled
    // spec (`GAIN_SPEC`, `minPooled=30`) whose Look 1 milestone was below `spec.minPooled`.
    const appliesToSpec =
      !(latch.specKind === "standard" && termLook && termLook.targetN > 0 && termLook.targetN < spec.minPooled);
    const isReentry = appliesToSpec && ((termSig && cohortSig !== termSig) || (reqLookIdx !== undefined && reqLookIdx > termIdx));
    if (isReentry) {
      const reason = termIdx >= lockedMaxLooks
        ? `alpha_spending_budget_exhausted: ${committedLooks.length}/${lockedMaxLooks} pre-registered look(s) already consumed (stopping_boundary_already_crossed at look ${termIdx}/${lockedMaxLooks}: ${termVerdict})`
        : `stopping_boundary_already_crossed: trial terminated at look ${termIdx}/${lockedMaxLooks} (${termVerdict}); subsequent look re-entry is forbidden`;
      return block(
        reason,
        {
          interimLooksUsed: termIdx,
          effectiveRule: planDisplayRule(termIdx),
          ...(termSealed ? { primaryAnalysisCaseIds: termSealed } : {}),
        },
      );
    }
  }

  const existingIdx = committedLooks.findIndex((l) => l.cohortSig === cohortSig);
  if (existingIdx < 0) {
    const ruleNow = planDisplayRule(committedLooks.length);
    if (committedLooks.length >= lockedMaxLooks) {
      const liveSealed = liveOf(committedLooks[lockedMaxLooks - 1]?.caseIds);
      return block(
        `alpha_spending_budget_exhausted: ${committedLooks.length}/${lockedMaxLooks} pre-registered look(s) already consumed`,
        { effectiveRule: ruleNow, ...(liveSealed ? { primaryAnalysisCaseIds: liveSealed } : {}) },
      );
    }
    const nextMilestone = Math.max(spec.minPooled, lookTargets[committedLooks.length]!);
    if (improvementCount < nextMilestone)
      return block(
        `pre_registered_look_milestone_not_reached: ${improvementCount}/${nextMilestone} for look ${committedLooks.length + 1}/${lockedMaxLooks}`,
        { effectiveRule: ruleNow },
      );
    return block(
      `uncommitted_alpha_spending_look: milestone ${nextMilestone} not yet sealed for look ${committedLooks.length + 1}/${lockedMaxLooks}`,
      { effectiveRule: ruleNow },
    );
  }

  const sealedLook = committedLooks[existingIdx]!;
  const effectiveLook = existingIdx + 1;
  const effectiveRule = planDisplayRule(effectiveLook);
  const liveSealed = liveOf(sealedLook.caseIds);
  const lookBase = {
    interimLooksUsed: effectiveLook,
    effectiveRule,
    ...(liveSealed ? { primaryAnalysisCaseIds: liveSealed } : {}),
  };

  if (requestedRule?.mode === "alpha_spending" && requestedRule.lookIndex !== undefined &&
    Math.floor(requestedRule.lookIndex) < effectiveLook) {
    return block(
      `optional_stopping_violation: cohort corresponds to persisted look ${effectiveLook}; lookIndex=${requestedRule.lookIndex} cannot reset prior looks`,
      lookBase,
    );
  }
  if (effectiveLook > lockedMaxLooks)
    return block(`alpha_spending_budget_exhausted: look ${effectiveLook}/${lockedMaxLooks}`, lookBase);
  if (liveSealed && sealedLook.targetN > 0 && liveSealed.length < Math.max(spec.minPooled, sealedLook.targetN)) {
    return block(
      `pre_registered_look_set_incomplete: ${liveSealed.length}/${Math.max(
        spec.minPooled,
        sealedLook.targetN,
      )} active sealed case(s)`,
      lookBase,
    );
  }
  const adjAlpha = alphaForLook(spec.alpha, effectiveRule);
  if (adjAlpha <= 0)
    return block(`alpha_spending_budget_exhausted: look ${effectiveLook}/${lockedMaxLooks}`, lookBase);
  if (!registeredBeforeEvidence)
    return block(afterEvidenceMsg, { ...lookBase, gainAlphaOverride: adjAlpha, registeredBeforeEvidence: false });
  return {
    allowProven: true,
    effectiveSpec: spec,
    gainAlphaOverride: adjAlpha,
    ...lookBase,
    planRegistered: true,
    registeredBeforeEvidence: true,
  };
}
