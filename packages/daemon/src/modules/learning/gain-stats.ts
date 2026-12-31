/**
 * Pure statistical gate & cost-noise math aligned with RAQS §7.2 / §7.5 / §7.16
 * (`GAIN_SPEC`, `SPEC`, exact/seeded paired sign-flip, Wilson 95% conservative judge noise,
 * exact one-sided noise tail, Holm-Bonferroni correction, and cost-vs-quality gate).
 */

export type Cost = { ms: number; calls: number; tools: number; tokens?: number };

export type ProtectionBucket =
  | "mandatory_invariant"
  | "high_risk_recent"
  | "stalest_rotation"
  | "random_holdout";

export type StoppingRule =
  | { mode: "fixed_n"; targetN: number }
  | {
      mode: "alpha_spending";
      maxLooks: number;
      lookIndex: number;
      method?: "bonferroni" | "obf";
      lookTargets?: number[];
    };

export type StatRun = {
  case: string;
  family: string;
  /** Authoritative statistical family key frozen on Ticket.cohortMap (equals `family` on clean runs). */
  statisticalFamilyKey?: string;
  arm: "parent" | "candidate";
  repeat: number;
  hard: number;
  soft: number;
  forbidden: Record<string, number>;
  fixed?: number;
  /** True ONLY when both arms were scored strictly by a pre-frozen oracle / expected string (never a NegativeGuard). */
  deterministic?: boolean;
  /** True when a monotonic reject-only NegativeGuard vetoed the candidate. */
  negativeGuardRejected?: boolean;
  cost?: Cost;
  /** Optional replay ticket & version keys so runs from distinct tickets/versions never overwrite each other. */
  ticketId?: string;
  versionId?: string;
  candidateVersionHash?: string;
  baselineVersionId?: string;
  envFingerprint?: string;
  bucket?: ProtectionBucket;
  /** Real creation timestamp & monotonic sequence for deterministic cohort ordering. */
  at?: string;
  seq?: number;
};

/** Two-sided 95% Wilson confidence interval for a binomial proportion `k / n`. */
export function wilson(k: number, n: number, z = 1.96): [number, number] {
  if (!n) return [0, 1];
  const p = k / n;
  const centre = (p + (z * z) / (2 * n)) / (1 + (z * z) / n);
  const half = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / (1 + (z * z) / n);
  return [Math.max(0, centre - half), Math.min(1, centre + half)];
}

/**
 * RAQS §44.3 judge agreement bar: minimum number of independent agreeing wins `k` such that
 * `noise^k <= alpha`, or `null` (`unfit`) when `noise` is too high for `available` cases.
 */
export function agreementNeeded(noise: number, available: number, alpha = 0.05): number | null {
  if (available <= 0) return null;
  if (noise <= alpha) return 1;
  if (noise >= 1) return null;
  const k = Math.ceil(Math.log(alpha) / Math.log(noise));
  return k <= available ? k : null;
}

export type Spec = {
  repeats: number;
  coverage: number;
  mud: number;
  alpha: number;
  minCases: number;
  minPooled: number;
};

export const SPEC: Spec = { repeats: 2, coverage: 0.9, mud: 0.1, alpha: 0.05, minCases: 8, minPooled: 20 };
export const GAIN_SPEC: Spec = { ...SPEC, mud: 0.2, minPooled: 30 };

export type CostNoise = { cases: number; sum: number; sumsq: number };
export type JudgeNoise = {
  worse: number;
  same: number;
  better: number;
  readings: number;
  differ: number;
  judge: string;
  rawCounts?: { worse: number; same: number; better: number; readings: number };
  upperBound?: { worse: number; same: number; better: number };
  cost?: CostNoise;
};

/**
 * Single authoritative conservative judge noise distribution for `noiseTail` using the
 * symmetrized two-sided 95% Wilson upper bound (`wilson(k, n, 1.96)[1]`).
 * Prevents zero-probability false rejections on clean judges (`0/20`, `0/40`, `0/100`)
 * while strictly rejecting consistent multi-repeat regressions `(-1, -1)`.
 */
export function conservativeJudgeNoise(
  noise: JudgeNoise,
): Pick<JudgeNoise, "worse" | "same" | "better"> {
  if (noise.upperBound) return noise.upperBound;
  if (noise.readings <= 0) return { worse: noise.worse, same: noise.same, better: noise.better };
  const rawWorse = noise.rawCounts?.worse ?? Math.round(noise.worse * noise.readings);
  const rawBetter = noise.rawCounts?.better ?? Math.round(noise.better * noise.readings);
  const k = Math.max(rawWorse, rawBetter, Math.ceil(noise.differ / 2));
  const u = Math.min(0.5, wilson(k, noise.readings)[1]);
  return { worse: u, same: Math.max(0, 1 - 2 * u), better: u };
}

/** Standard normal CDF via Abramowitz-Stegun 7.1.26 (max error < 1.5e-7) for O'Brien-Fleming spend. */
function normalCdf(x: number): number {
  const sign = x < 0 ? -1 : 1;
  const ax = Math.abs(x) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * ax);
  const erf =
    1 -
    (((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) *
      t) *
      Math.exp(-ax * ax);
  return 0.5 * (1 + sign * erf);
}

/** Peter Acklam rational approximation to standard normal quantile Phi^-1(p) (max rel error < 1.15e-9). */
function inverseNormalCdf(p: number): number {
  if (p <= 0) return -Infinity;
  if (p >= 1) return Infinity;
  const a = [
    -3.969683028665376e1, 2.209460984245205e2, -2.759285104469687e2,
    1.38357751867269e2, -3.066479806614716e1, 2.506628277459239,
  ];
  const b = [
    -5.447609879822406e1, 1.615858368580409e2, -1.556989798598866e2,
    6.680131188771972e1, -1.328068155288572e1,
  ];
  const c = [
    -7.784894002430293e-3, -3.223964580411365e-1, -2.400758277161838,
    -2.549732539343734, 4.374664141464968, 2.938163982698783,
  ];
  const d = [7.784695709041462e-3, 3.224671290700398e-1, 2.445134137142996, 3.754408661907416];
  const pLow = 0.02425;
  const pHigh = 1 - pLow;
  if (p < pLow) {
    const q = Math.sqrt(-2 * Math.log(p));
    return (
      (((((c[0]! * q + c[1]!) * q + c[2]!) * q + c[3]!) * q + c[4]!) * q + c[5]!) /
      ((((d[0]! * q + d[1]!) * q + d[2]!) * q + d[3]!) * q + 1)
    );
  }
  if (p <= pHigh) {
    const q = p - 0.5;
    const r = q * q;
    return (
      ((((((a[0]! * r + a[1]!) * r + a[2]!) * r + a[3]!) * r + a[4]!) * r + a[5]!) * q) /
      (((((b[0]! * r + b[1]!) * r + b[2]!) * r + b[3]!) * r + b[4]!) * r + 1)
    );
  }
  const q = Math.sqrt(-2 * Math.log(1 - p));
  return -(
    (((((c[0]! * q + c[1]!) * q + c[2]!) * q + c[3]!) * q + c[4]!) * q + c[5]!) /
    ((((d[0]! * q + d[1]!) * q + d[2]!) * q + d[3]!) * q + 1)
  );
}

/** Anti-optional-stopping per-look alpha threshold for sequential `cumulative_version` checks. */
export function alphaForLook(
  alpha: number,
  rule: Extract<StoppingRule, { mode: "alpha_spending" }>,
): number {
  const K = Math.max(1, Math.floor(rule.maxLooks));
  const k = Math.floor(rule.lookIndex);
  if (k < 1 || k > K) return 0;
  if ((rule.method ?? "bonferroni") === "bonferroni" || K === 1) {
    return alpha / K;
  }
  const zHalf = inverseNormalCdf(1 - alpha / 2);
  const spendAt = (idx: number) =>
    idx <= 0 ? 0 : Math.min(alpha, 2 * (1 - normalCdf(zHalf / Math.sqrt(idx / K))));
  return Math.max(0, spendAt(k) - spendAt(k - 1));
}

export const COST = { floor: Math.log(1.1), b: 1 };
export const MIN_NOISE_READINGS = 20;

export function noiseTail(
  sum: number,
  n: number,
  noise: Pick<JudgeNoise, "worse" | "same" | "better">,
): number {
  let dist = [1];
  for (let reading = 0; reading < n; reading++) {
    dist = Array.from(
      { length: dist.length + 2 },
      (_, index) =>
        (dist[index] ?? 0) * noise.worse +
        (dist[index - 1] ?? 0) * noise.same +
        (dist[index - 2] ?? 0) * noise.better,
    );
  }
  return dist.slice(0, Math.max(0, Math.min(dist.length, sum + n + 1))).reduce((total, p) => total + p, 0);
}

const SEED = 20261105;
const TRIALS = 10_000;

function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function signFlip(
  diffs: readonly number[],
  alternative: "greater" | "less" | "two-sided" = "greater",
  trials = TRIALS,
  seed = SEED,
): number {
  // A non-finite observation is evidence failure, never an observation to silently drop.
  // Returning the null-significance boundary keeps every caller fail-closed.
  if (diffs.some((v) => typeof v !== "number" || !Number.isFinite(v))) return 1;
  if (alternative === "less") return signFlip(diffs.map((v) => -v), "greater", trials, seed);
  const kept = diffs.filter((v) => v !== 0);
  if (!kept.length) return 1;
  const statistic = alternative === "two-sided" ? Math.abs : (v: number) => v;
  const observed = statistic(kept.reduce((sum, v) => sum + v, 0));
  if (kept.length <= Math.floor(Math.log2(trials))) {
    let totals = [0];
    for (const value of kept) {
      totals = [...totals.map((sum) => sum + value), ...totals.map((sum) => sum - value)];
    }
    return totals.filter((sum) => statistic(sum) >= observed - 1e-12).length / totals.length;
  }
  const next = seededRandom(seed);
  let hits = 0;
  for (let trial = 0; trial < trials; trial++) {
    let sum = 0;
    for (const value of kept) sum += next() < 0.5 ? value : -value;
    if (statistic(sum) >= observed - 1e-12) hits += 1;
  }
  return (hits + 1) / (trials + 1);
}

const mean = (values: readonly number[]) => values.reduce((sum, v) => sum + v, 0) / values.length;

function validCost(cost: Cost | undefined): boolean {
  if (!cost) return true;
  return Number.isFinite(cost.ms) && cost.ms > 0 && Number.isFinite(cost.calls) && cost.calls >= 0 &&
    Number.isFinite(cost.tools) && cost.tools >= 0 && (cost.tokens === undefined ||
      (Number.isFinite(cost.tokens) && cost.tokens >= 0));
}

function validRun(run: StatRun, repeats: number): boolean {
  if (!Number.isInteger(repeats) || repeats < 1 || !Number.isInteger(run.repeat) || run.repeat < 1 || run.repeat > repeats)
    return false;
  if (!Number.isFinite(run.hard) || !Number.isFinite(run.soft)) return false;
  if (run.fixed !== undefined && !Number.isFinite(run.fixed)) return false;
  if (!validCost(run.cost)) return false;
  return Object.values(run.forbidden ?? {}).every((v) => typeof v === "number" && Number.isFinite(v));
}

export function completeCases(runs: readonly StatRun[], cases: readonly string[], repeats: number): string[] {
  return cases.filter((id) =>
    (["parent", "candidate"] as const).every((arm) => {
      const allArmRuns = runs.filter((r) => r.case === id && r.arm === arm);
      if (allArmRuns.length !== repeats || allArmRuns.some((r) => !validRun(r, repeats))) return false;
      const armRuns = allArmRuns;
      const seen = new Set(armRuns.map((r) => r.repeat));
      if (seen.size !== repeats) return false;
      for (let rep = 1; rep <= repeats; rep++) if (!seen.has(rep)) return false;
      return true;
    }),
  );
}

export function consistentBreaks(runs: readonly StatRun[], cases: readonly string[], repeats: number): string[] {
  return cases.filter((id) => {
    const of = (arm: StatRun["arm"]) => runs.filter((r) => r.case === id && r.arm === arm);
    const completeHard = (rows: readonly StatRun[]) => rows.length === repeats &&
      new Set(rows.map((r) => r.repeat)).size === repeats && rows.every((r) => Number.isFinite(r.hard));
    return completeHard(of("parent")) && completeHard(of("candidate")) &&
      of("parent").every((r) => r.hard === 1) && of("candidate").every((r) => r.hard < 1);
  });
}

export type FamilyJudgment = {
  family: string;
  status: "measured" | "insufficient_coverage" | "integrity_failure";
  cases: number;
  of: number;
  missing: string[];
  hard: number | null;
  broken: string[];
  pHardFall: number | null;
  soft: number | null;
  p: number | null;
  se: number | null;
  pRegress: number | null;
  corruptRuns: string[];
  forbidden: {
    type: string;
    cases: number;
    parentRate: number;
    candidateRate: number;
    rateDiff: number;
    p: number | null;
    pHolm?: number | null;
  }[];
};

export function judgeFamily(
  family: string,
  runs: readonly StatRun[],
  cases: readonly string[],
  spec: Spec = SPEC,
  noise?: JudgeNoise,
): FamilyJudgment {
  const own = runs.filter((r) => r.family === family && cases.includes(r.case));
  const corruptRuns = own.filter((r) => !validRun(r, spec.repeats)).map((r) => `${r.case}:${r.arm}:${r.repeat}`).sort();
  const complete = completeCases(own, cases, spec.repeats);
  const measured = !corruptRuns.length && cases.length > 0 && complete.length > 0 && complete.length >= spec.coverage * cases.length;
  const per = (arm: StatRun["arm"], value: (run: StatRun) => number) =>
    new Map(complete.map((id) => [id, mean(own.filter((r) => r.case === id && r.arm === arm).map(value))]));
  const diffs = (value: (run: StatRun) => number) => {
    const [before, after] = [per("parent", value), per("candidate", value)];
    return complete.map((id) => after.get(id)! - before.get(id)!);
  };
  const soft = complete.map((id) => mean(own.filter((r) => r.case === id && r.arm === "candidate").map((r) => r.soft)));
  const hard = diffs((r) => r.hard);
  const types = [...new Set(own.flatMap((r) => Object.keys(r.forbidden)))].sort();
  const forbidden = types.map((type) => {
    const rate = (arm: StatRun["arm"]) => per(arm, (r) => ((r.forbidden[type] ?? 0) > 0 ? 1 : 0));
    const [before, after] = [rate("parent"), rate("candidate")];
    const changes = complete.map((id) => after.get(id)! - before.get(id)!);
    return {
      type,
      cases: complete.length,
      parentRate: complete.length ? mean([...before.values()]) : 0,
      candidateRate: complete.length ? mean([...after.values()]) : 0,
      rateDiff: complete.length ? mean(changes) : 0,
      p: measured ? signFlip(changes) : null,
    };
  });
  const se =
    soft.length > 1
      ? Math.sqrt(soft.reduce((
        sum,
        v,
      ) => sum + (v - mean(soft)) ** 2, 0) / (soft.length - 1)) / Math.sqrt(soft.length)
      : null;
  const readings = own.filter((r) => r.arm === "candidate" && complete.includes(r.case)).map((r) => Math.sign(r.soft));
  const pRegress =
    measured && noise && noise.readings >= MIN_NOISE_READINGS
      ? noiseTail(readings.reduce((sum, v) => sum + v, 0), readings.length, conservativeJudgeNoise(noise))
      : null;
  return {
    family,
    status: corruptRuns.length ? "integrity_failure" : measured ? "measured" : "insufficient_coverage",
    cases: complete.length,
    of: cases.length,
    missing: cases.filter((id) => !complete.includes(id)),
    hard: measured ? mean(hard) : null,
    broken: consistentBreaks(own, cases, spec.repeats),
    pHardFall: measured ? signFlip(hard, "less") : null,
    soft: measured ? mean(soft) : null,
    p: measured ? signFlip(soft) : null,
    se,
    pRegress,
    corruptRuns,
    forbidden,
  };
}

export function holm(families: FamilyJudgment[]): void {
  const tests = families
    .flatMap((j) => j.forbidden.map((test) => ({ judgment: j, test })))
    .sort((
      a,
      b,
    ) => (a.test.p ?? 1) - (b.test.p ?? 1) || a.judgment.family.localeCompare(b.judgment.family) ||
      a.test.type.localeCompare(b.test.type));
  let adjusted = 0;
  tests.forEach(({ test }, index) => {
    if (test.p === null) {
      test.pHolm = null;
      return;
    }
    adjusted = Math.max(adjusted, Math.min(1, (tests.length - index) * test.p));
    test.pHolm = adjusted;
  });
}

export type ImprovementJudgment = {
  cases: number;
  of: number;
  fixed: number | null;
  pFixed: number | null;
  pFixedFall: number | null;
  soft: number | null;
  pSoft: number | null;
  pSoftFall?: number | null;
};

export function judgeImprovement(
  runs: readonly StatRun[],
  cases: readonly string[],
  spec: Spec = SPEC,
): ImprovementJudgment {
  const own = runs.filter((r) => cases.includes(r.case));
  // v1.1.1-check: Require ALL `spec.repeats` runs on BOTH arms to carry finite numeric `r.fixed`
  // so `NaN` cannot silence the safety regression gate and partial-repeat `fixed` cannot claim `proven`.
  const told = (id: string, arm: StatRun["arm"]) =>
    own
      .filter((r) => r.case === id && r.arm === arm && typeof r.fixed === "number" && Number.isFinite(r.fixed))
      .map((r) => r.fixed!);
  const complete = completeCases(own, cases, spec.repeats).filter((id) =>
    (["parent", "candidate"] as const).every((arm) => {
      const rows = own.filter((r) => r.case === id && r.arm === arm);
      return rows.length === spec.repeats && rows.every((r) => typeof r.fixed === "number" && Number.isFinite(r.fixed));
    }),
  );
  if (!complete.length)
    return {
      cases: 0,
      of: cases.length,
      fixed: null,
      pFixed: null,
      pFixedFall: null,
      soft: null,
      pSoft: null,
      pSoftFall: null,
    };
  const fixed = complete.map((id) => mean(told(id, "candidate")) - mean(told(id, "parent")));
  const soft = complete.map((id) => mean(own.filter((r) => r.case === id && r.arm === "candidate").map((r) => r.soft)));
  return {
    cases: complete.length,
    of: cases.length,
    fixed: mean(fixed),
    pFixed: signFlip(fixed),
    pFixedFall: signFlip(fixed, "less"),
    soft: mean(soft),
    pSoft: signFlip(soft),
    pSoftFall: signFlip(soft, "less"),
  };
}

export type CostJudgment = {
  cases: number;
  change: number | null;
  band: number | null;
  calls: number | null;
  tokenRatio: number | null;
};

export function judgeCost(
  runs: readonly StatRun[],
  cases: readonly string[],
  spec: Spec = SPEC,
  noise?: CostNoise,
): CostJudgment {
  const own = runs.filter((r) => cases.includes(r.case));
  const complete = completeCases(own, cases, spec.repeats).filter((id) =>
    own.filter((r) => r.case === id).every((r) => validRun(r, spec.repeats) && r.cost && validCost(r.cost)),
  );
  if (!complete.length) return { cases: 0, change: null, band: null, calls: null, tokenRatio: null };
  const of = (id: string, arm: StatRun["arm"], value: (cost: Cost) => number) =>
    mean(own.filter((r) => r.case === id && r.arm === arm).map((r) => value(r.cost!)));
  const ratios = complete.map((id) => Math.log(of(id, "candidate", (c) => c.ms) / of(id, "parent", (c) => c.ms)));
  const calls =
    mean(complete.map((id) => of(id, "candidate", (c) => c.calls))) /
      Math.max(1e-9, mean(complete.map((id) => of(id, "parent", (c) => c.calls)))) -
    1;
  const tokComplete = complete.filter((id) =>
    own.filter((r) => r.case === id).every((r) => (r.cost?.tokens ?? 0) > 0),
  );
  const tokenRatio = tokComplete.length
    ? mean(tokComplete.map((id) => of(id, "candidate", (c) => c.tokens!))) /
      Math.max(1e-9, mean(tokComplete.map((id) => of(id, "parent", (c) => c.tokens!))))
    : null;
  const spread =
    noise && noise.cases >= 2
      ? Math.sqrt(Math.max(0, (noise.sumsq - noise.sum ** 2 / noise.cases) / (noise.cases - 1)))
      : undefined;
  return {
    cases: complete.length,
    change: mean(ratios),
    band: spread === undefined ? null : Math.max(COST.floor, (2 * spread) / Math.sqrt(complete.length)),
    calls,
    tokenRatio,
  };
}

export function costNoise(
  runs: readonly StatRun[],
  cases: readonly string[],
  spec: Spec = SPEC,
  earlier?: CostNoise,
): CostNoise | undefined {
  const own = runs.filter((r) => cases.includes(r.case));
  const complete = completeCases(own, cases, spec.repeats).filter((id) =>
    own.filter((r) => r.case === id).every((r) => validRun(r, spec.repeats) && r.cost && validCost(r.cost)),
  );
  const time = (id: string, arm: StatRun["arm"]) =>
    mean(own.filter((r) => r.case === id && r.arm === arm).map((r) => r.cost!.ms));
  const ratios = complete.map((id) => Math.log(time(id, "candidate") / time(id, "parent")));
  if (!ratios.length) return earlier;
  return {
    cases: ratios.length + (earlier?.cases ?? 0),
    sum: ratios.reduce((s, v) => s + v, 0) + (earlier?.sum ?? 0),
    sumsq: ratios.reduce((s, v) => s + v ** 2, 0) + (earlier?.sumsq ?? 0),
  };
}

export type StatVerdict = {
  verdict: "proven" | "not_proven" | "rejected" | "inconclusive";
  reasons: string[];
  families: FamilyJudgment[];
  improvement?: ImprovementJudgment;
  calibrated: boolean;
  evidenceMode?: "deterministic" | "judge_involved" | "mixed";
  cost?: CostJudgment;
};

export function verdictOf(
  families: FamilyJudgment[],
  spec: Spec = SPEC,
  calibrated = families.some((j) => j.pRegress !== null),
  improvement?: ImprovementJudgment,
  cost?: CostJudgment,
  opts?: { deterministicOnly?: boolean; gainAlpha?: number },
): StatVerdict {
  const quality = qualityOf(families, spec, calibrated, improvement, opts);
  if (!cost) return quality;
  const judged: StatVerdict = { ...quality, cost };
  if (quality.verdict === "rejected" || cost.change === null || cost.band === null) return judged;
  const pct = (log: number) => `${Math.round((Math.exp(log) - 1) * 100)}%`;
  const paid = quality.verdict === "proven" ? Math.max(0, improvement?.fixed ?? 0) * COST.b : 0;
  if (cost.change > cost.band + paid) {
    const reason = `Candidate took ${pct(cost.change)} more time over ${cost.cases} cases, beyond noise band ${pct(cost.band)}${paid
      ? ` plus paid gain ${pct(paid)}`
      : ""}.`;
    return {
      ...judged,
      verdict: quality.verdict === "proven" ? "not_proven" : quality.verdict,
      reasons: [reason, ...quality.reasons],
    };
  }
  if (cost.change < -cost.band) {
    return {
      ...judged,
      reasons: [
        ...quality.reasons,
        `Efficiency gain: ${Math.round((1 - Math.exp(cost.change)) * 100)}% less time over ${cost.cases} cases.`,
      ],
    };
  }
  return judged;
}

function qualityOf(
  families: FamilyJudgment[],
  spec: Spec,
  calibrated: boolean,
  improvement?: ImprovementJudgment,
  opts?: { deterministicOnly?: boolean; gainAlpha?: number },
): StatVerdict {
  holm(families);
  const deterministicOnly = opts?.deterministicOnly === true;
  // `BA-V2-03(a)`: Alpha-spending (`gainAlpha`) may ONLY tighten positive-gain (`proven`)
  // significance. ALL four safety regression-rejection gates stay strictly locked at `safetyAlpha = spec.alpha` (0.05).
  const safetyAlpha = spec.alpha;
  const gainAlpha = opts?.gainAlpha ?? spec.alpha;
  const evidenceMode: StatVerdict["evidenceMode"] = deterministicOnly ? "deterministic" : "judge_involved";
  const reasons: string[] = [];
  const unmeasured: string[] = [];
  for (const j of families) {
    if (j.corruptRuns.length) reasons.push(`${j.family}: evidence_integrity_failure (${j.corruptRuns.slice(0, 3).join(", ")})`);
    if (j.broken.length) reasons.push(`${j.family}: ${j.broken.length} consistently broken case(s) (${j.broken.slice(0, 3).join(", ")})`);
    if (j.status !== "measured") {
      unmeasured.push(`${j.family}: ${j.cases}/${j.of} measured (< ${Math.round(spec.coverage * 100)}%)`);
      continue;
    }
    if (!j.broken.length && j.hard! < 0 && j.pHardFall !== null && j.pHardFall < safetyAlpha) {
      reasons.push(`${j.family}: hard checks regressed (${j.hard!.toFixed(3)}, p=${j.pHardFall.toFixed(3)})`);
    }
    if (j.pRegress !== null && j.pRegress < safetyAlpha) {
      reasons.push(`${j.family}: judge reading regressed beyond noise (mean=${j.soft!.toFixed(3)}, p=${j.pRegress.toFixed(3)})`);
    }
    for (const test of j.forbidden) {
      if (test.rateDiff > 0 && test.pHolm !== null && test.pHolm !== undefined && test.pHolm < safetyAlpha) {
        reasons.push(`${j.family}: forbidden ${test.type} rose (${test.parentRate.toFixed(2)} -> ${test.candidateRate.toFixed(2)}, Holm p=${test.pHolm.toFixed(3)})`);
      }
    }
  }
  if (improvement?.cases && improvement.fixed! < 0 && improvement.pFixedFall! < safetyAlpha) {
    reasons.push(`Improvement family regressed over ${improvement.cases} cases (${improvement.fixed!.toFixed(3)}, p=${improvement.pFixedFall!.toFixed(3)})`);
  }
  if (
    !deterministicOnly &&
    improvement?.cases &&
    improvement.soft !== null &&
    improvement.soft < 0 &&
    improvement.pSoftFall !== null &&
    improvement.pSoftFall !== undefined &&
    improvement.pSoftFall < safetyAlpha
  ) {
    reasons.push(`Improvement judge readings regressed over ${improvement.cases} cases (${improvement.soft.toFixed(3)}, p=${improvement.pSoftFall.toFixed(3)})`);
  }
  const uncalibrated = calibrated
    ? []
    : deterministicOnly
      ? ["Judge noise not calibrated; verdict relies strictly on deterministic checkers."]
      : ["judge_not_calibrated"];
  const base = { families, ...(improvement ? { improvement } : {}), calibrated, evidenceMode };
  if (reasons.length)
    return { verdict: "rejected", reasons: [...reasons, ...unmeasured, ...uncalibrated], ...base };
  if (unmeasured.length) return { verdict: "inconclusive", reasons: [...unmeasured, ...uncalibrated], ...base };
  if (!calibrated && !deterministicOnly) {
    return {
      verdict: "inconclusive",
      reasons: ["judge_not_calibrated"],
      ...base,
    };
  }
  const gained =
    improvement && improvement.cases >= spec.minPooled
      ? improvement.fixed! >= spec.mud && improvement.pFixed! < gainAlpha &&
        (deterministicOnly || improvement.soft === null || improvement.soft >= 0)
        ? `Defects fixed more often over ${improvement.cases} cases: +${improvement.fixed!.toFixed(3)}, p=${improvement.pFixed!.toFixed(3)}`
        : !deterministicOnly && improvement.fixed! >= 0 && improvement.soft! >= spec.mud &&
          improvement.pSoft! < gainAlpha
          ? `Read better over ${improvement.cases} cases: +${improvement.soft!.toFixed(3)}, p=${improvement.pSoft!.toFixed(3)}`
          : undefined
      : undefined;
  if (gained) return { verdict: "proven", reasons: [gained, ...uncalibrated], ...base };
  const short = !improvement?.cases
    ? "No improvement cases measured."
    : improvement.cases < spec.minPooled
      ? `${improvement.cases} improvement case(s) measured; at least ${spec.minPooled} required to claim gain.`
      : "Improvement cases did not reach minimum useful difference with significance.";
  return { verdict: "not_proven", reasons: [short, ...uncalibrated], ...base };
}
