import { fingerprint } from "../catalog.js";
import {
  scopeBucketOf,
  type ProtectionBucket,
  type RegressionCase,
} from "./gain-gate.js";

export type SelectedProtection = {
  item: RegressionCase;
  bucket: ProtectionBucket;
  selectionSeed: string;
  /** Exact conditional inclusion probability for unbiased `random_holdout` estimation (undefined/1 for deterministic buckets). */
  inclusionProb: number;
};

export type ProtectionSelectionInput = {
  eligible: readonly RegressionCase[];
  budget: number;
  selectionSeed: string;
  currentEnvFingerprint?: string;
  changedScopes?: ReadonlySet<string>;
  changedReaders?: ReadonlySet<string>;
  isHighRisk?: (c: RegressionCase) => boolean;
};

export type ProtectionSelectionResult = {
  selected: SelectedProtection[];
  budgetInsufficientForInvariants: boolean;
  uncoveredInvariants: number;
  availableInvariants: number;
  poolSize: number;
  selectionSeed: string;
  bucketCounts: Record<ProtectionBucket, number>;
};

function mulberry32(seedStr: string): () => number {
  const hex = fingerprint(["prot_rng/v1", seedStr]).slice(0, 8);
  let state = (parseInt(hex, 16) >>> 0) || 0x9e3779b9;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function stableTie(caseId: string, seed: string): string {
  return fingerprint(["prot_tie/v1", caseId, seed]);
}

function effectiveScope(c: RegressionCase): string {
  return c.scopeBucket ?? scopeBucketOf({ projectId: c.projectId, roomId: c.roomId });
}

function effectiveFamily(c: RegressionCase): string {
  return c.statisticalFamilyKey ?? c.family;
}

function compareStalest(a: RegressionCase, b: RegressionCase, seed: string): number {
  const aNever = !a.lastCheckedAt;
  const bNever = !b.lastCheckedAt;
  if (aNever !== bNever) return aNever ? -1 : 1;
  if (a.lastCheckedAt && b.lastCheckedAt && a.lastCheckedAt !== b.lastCheckedAt) {
    return a.lastCheckedAt.localeCompare(b.lastCheckedAt);
  }
  return stableTie(a.id, seed).localeCompare(stableTie(b.id, seed));
}

function isDrifted(c: RegressionCase, currentEnvFingerprint?: string): boolean {
  if (c.revalidationStatus === "needs_revalidation") return true;
  if (
    currentEnvFingerprint &&
    c.lastCheckedEnvFingerprint &&
    c.lastCheckedEnvFingerprint !== currentEnvFingerprint
  ) {
    return true;
  }
  return false;
}

/**
 * Deterministic 4-bucket protection selector (`RSI-HIST-01`, zero new LLM Agents):
 *  1. `mandatory_invariant`: hard floor >= 1 (never silently squeezed out by budget)
 *  2. `high_risk_recent`: drifted `needs_revalidation`, high-risk/shared boundaries, praised/recent (deduped by root+mechanism)
 *  3. `stalest_rotation`: cross-(scopeBucket, statisticalFamilyKey) round-robin ordered by `lastCheckedAt ASC NULLS FIRST`
 *  4. `random_holdout`: seeded uniform sample without replacement recording exact `inclusionProb` for unbiased incidence
 */
export function selectProtectionCases(input: ProtectionSelectionInput): ProtectionSelectionResult {
  const budget = Math.max(0, Math.floor(input.budget));
  const seed = input.selectionSeed;
  const bucketCounts: Record<ProtectionBucket, number> = {
    mandatory_invariant: 0,
    high_risk_recent: 0,
    stalest_rotation: 0,
    random_holdout: 0,
  };

  // Resolve per-root and per-reader obligations ORDER-INDEPENDENTLY (`PG2-R`):
  // 1) Merge exact duplicate `(root, actor)` entries deterministically (preserving `invariant` / `praised`).
  // 2) Within each `root`:
  //    - Every distinct reader holding `tier === "invariant"` is its own mandatory obligation (never
  //      swallowed by an earlier `standard` entry or another reader's `invariant` on the same `root`!).
  //    - If a `root` has >= 1 `invariant` obligation, drop lower-priority `standard` entries on that
  //      same `root` so non-invariant duplicates never inflate the denominator.
  //    - If a `root` has ONLY `standard` entries across multiple readers, keep ONE deterministic
  //      canonical representative prioritized by `changedReaders`/`changedScopes`/drift/praise/staleness/`id`
  //      (100% invariant to input array order!).
  const byRootActor = new Map<string, RegressionCase>();
  const sortedRaw = [...input.eligible].sort((a, b) => a.id.localeCompare(b.id) || a.actor.localeCompare(b.actor));
  for (const c of sortedRaw) {
    const key = `${c.root}\0${c.actor}`;
    const prev = byRootActor.get(key);
    if (!prev) {
      byRootActor.set(key, c);
      continue;
    }
    const tier: RegressionCase["tier"] = prev.tier === "invariant" || c.tier === "invariant" ? "invariant" : "standard";
    const praised = Boolean(prev.praised || prev.source === "praised" || c.praised || c.source === "praised");
    const drifted = isDrifted(prev, input.currentEnvFingerprint) || isDrifted(c, input.currentEnvFingerprint);
    byRootActor.set(key, {
      ...prev,
      tier,
      praised,
      ...(drifted ? { revalidationStatus: "needs_revalidation" as const } : {}),
    });
  }

  const byRoot = new Map<string, RegressionCase[]>();
  for (const c of byRootActor.values()) {
    const grp = byRoot.get(c.root) ?? [];
    grp.push(c);
    byRoot.set(c.root, grp);
  }

  const representativeRank = (c: RegressionCase): number => {
    let score = 0;
    if (c.tier === "invariant") score += 1000;
    if (input.changedReaders?.has(c.actor)) score += 200;
    if (input.changedScopes?.has(effectiveScope(c))) score += 100;
    if (isDrifted(c, input.currentEnvFingerprint)) score += 80;
    if (input.isHighRisk?.(c)) score += 50;
    if (c.praised || c.source === "praised") score += 30;
    if (c.lastVerdict === "fail") score += 20;
    return score;
  };

  const pool: RegressionCase[] = [];
  for (const rootKey of [...byRoot.keys()].sort()) {
    const grp = byRoot.get(rootKey)!;
    const rootInvariants = grp
      .filter((c) => c.tier === "invariant")
      .sort((a, b) => a.actor.localeCompare(b.actor) || a.id.localeCompare(b.id));
    if (rootInvariants.length > 0) {
      // Preserve EVERY distinct reader's mandatory invariant obligation on this root!
      pool.push(...rootInvariants);
    }
    else {
      grp.sort((a, b) => {
        const diff = representativeRank(b) - representativeRank(a);
        if (diff !== 0) return diff;
        const stale = compareStalest(a, b, seed);
        if (stale !== 0) return stale;
        return a.actor.localeCompare(b.actor) || a.id.localeCompare(b.id);
      });
      pool.push(grp[0]!);
    }
  }

  const invariants = pool.filter((c) => c.tier === "invariant");
  if (budget === 0 || pool.length === 0) {
    return {
      selected: [],
      budgetInsufficientForInvariants: invariants.length > 0 && budget === 0,
      uncoveredInvariants: invariants.length,
      availableInvariants: invariants.length,
      poolSize: pool.length,
      selectionSeed: seed,
      bucketCounts,
    };
  }

  const selected: SelectedProtection[] = [];
  const chosenIds = new Set<string>();
  const pick = (item: RegressionCase, bucket: ProtectionBucket, inclusionProb: number) => {
    if (chosenIds.has(item.id) || selected.length >= budget) return false;
    chosenIds.add(item.id);
    selected.push({ item, bucket, selectionSeed: seed, inclusionProb });
    bucketCounts[bucket]++;
    return true;
  };

  // Quota allocation matching blueprint §4.3:
  // Bucket 1 (`mandatory_invariant`) NEVER silently drops mandatory invariants:
  // all available mandatory invariants up to `budget` are covered first; if `invariants.length > budget`,
  // `uncoveredInvariants > 0` and `budgetInsufficientForInvariants = true` force fail-closed handling.
  const invariantQuota = Math.min(invariants.length, budget);
  const remainingAfterInvariants = Math.max(0, budget - invariantQuota);
  const randomQuota =
    remainingAfterInvariants >= 3
      ? Math.max(1, Math.round(budget * 0.2))
      : remainingAfterInvariants >= 1 && budget >= 4
        ? 1
        : 0;
  const remainingAfterFloor = Math.max(0, remainingAfterInvariants - randomQuota);

  // Bucket 1: Mandatory safety invariants (affected scopes/readers first, then stalest).
  const sortedInvariants = [...invariants].sort((a, b) => {
    const aAff =
      Number(Boolean(input.changedScopes?.has(effectiveScope(a)))) +
      Number(Boolean(input.changedReaders?.has(a.actor)));
    const bAff =
      Number(Boolean(input.changedScopes?.has(effectiveScope(b)))) +
      Number(Boolean(input.changedReaders?.has(b.actor)));
    if (aAff !== bAff) return bAff - aAff;
    return compareStalest(a, b, seed);
  });
  for (const inv of sortedInvariants) {
    if (bucketCounts.mandatory_invariant >= invariantQuota) break;
    pick(inv, "mandatory_invariant", 1);
  }
  const uncoveredInvariants = Math.max(0, invariants.length - bucketCounts.mandatory_invariant);
  const budgetInsufficientForInvariants = uncoveredInvariants > 0;

  // Bucket 2: High-risk boundaries, drift revalidation, praised & recent (deduped by `(scope, mechanism)` first pass).
  // Prioritize high-risk/drifted items NOT YET checked under `currentEnvFingerprint` so Bucket 2
  // discovers every high-risk boundary without starving `stalest_rotation` on tight budgets.
  const checkedUnderCurrentEnv = (c: RegressionCase): boolean =>
    Boolean(
      c.lastCheckedAt &&
        (!input.currentEnvFingerprint ||
          !c.lastCheckedEnvFingerprint ||
          c.lastCheckedEnvFingerprint === input.currentEnvFingerprint) &&
        c.revalidationStatus !== "needs_revalidation",
    );
  const highRiskScore = (c: RegressionCase): number => {
    let score = 0;
    if (isDrifted(c, input.currentEnvFingerprint)) score += 100;
    if (input.isHighRisk?.(c)) score += 60;
    if (c.lastVerdict === "fail") score += 50;
    if (c.praised || c.source === "praised") score += 25;
    if (input.changedScopes?.has(effectiveScope(c))) score += 20;
    if (input.changedReaders?.has(c.actor)) score += 15;
    // Discount items already verified under the current environment so unchecked high-risk items go first.
    if (checkedUnderCurrentEnv(c)) score -= 80;
    return score;
  };
  const remainingForHigh = pool.filter((c) => !chosenIds.has(c.id));
  const hasUncheckedHighRisk = remainingForHigh.some(
    (c) =>
      !checkedUnderCurrentEnv(c) &&
      (isDrifted(c, input.currentEnvFingerprint) ||
        Boolean(input.isHighRisk?.(c)) ||
        Boolean(c.praised || c.source === "praised") ||
        c.lastVerdict === "fail"),
  );
  // Avoid `Math.round(1 * 0.45) === 0` starving Bucket 2 when an unchecked high-risk boundary exists:
  // give Bucket 2 at least 1 slot while unchecked high-risk boundaries remain, then yield to Bucket 3 stalest rotation.
  const highRiskQuota =
    remainingAfterFloor <= 0
      ? 0
      : remainingAfterFloor === 1
        ? hasUncheckedHighRisk
          ? 1
          : 0
        : Math.max(hasUncheckedHighRisk ? 1 : 0, Math.round(remainingAfterFloor * 0.45));
  const stalestQuota = Math.max(0, remainingAfterFloor - highRiskQuota);
  const sortedHigh = [...remainingForHigh].sort((a, b) => {
    const sa = highRiskScore(a);
    const sb = highRiskScore(b);
    if (sa !== sb) return sb - sa;
    // Newer boundaries first among equal risk, with deterministic tie break.
    if (a.at !== b.at) return b.at.localeCompare(a.at);
    return stableTie(a.id, seed).localeCompare(stableTie(b.id, seed));
  });
  const usedHighMech = new Set<string>();
  for (const c of sortedHigh) {
    if (bucketCounts.high_risk_recent >= highRiskQuota) break;
    const mk = `${effectiveScope(c)}\0${c.mechanism ?? c.id}`;
    if (usedHighMech.has(mk)) continue;
    usedHighMech.add(mk);
    pick(c, "high_risk_recent", 1);
  }
  // Spillover if distinct mechanisms fewer than quota.
  for (const c of sortedHigh) {
    if (bucketCounts.high_risk_recent >= highRiskQuota) break;
    pick(c, "high_risk_recent", 1);
  }

  // Bucket 3: Stalest-first round-robin across `(scopeBucket, statisticalFamilyKey)` strata.
  // Track per-stratum coverage across the FULL pool (including cases already selected in Buckets 1-2)
  // so uncovered or under-covered strata (e.g. low-frequency readers) are never starved by
  // high-volume strata whose unvisited backlog also has `lastCheckedAt === undefined`.
  const stratumCheckedCount = new Map<string, number>();
  const stratumLatestCheckedAt = new Map<string, string>();
  const strata = new Map<string, RegressionCase[]>();
  for (const c of pool) {
    const key = `${effectiveScope(c)}\0${effectiveFamily(c)}`;
    if (chosenIds.has(c.id) || checkedUnderCurrentEnv(c)) {
      stratumCheckedCount.set(key, (stratumCheckedCount.get(key) ?? 0) + 1);
    }
    if (c.lastCheckedAt) {
      const prev = stratumLatestCheckedAt.get(key) ?? "";
      if (c.lastCheckedAt > prev) stratumLatestCheckedAt.set(key, c.lastCheckedAt);
    }
    if (chosenIds.has(c.id)) continue;
    const list = strata.get(key) ?? [];
    list.push(c);
    strata.set(key, list);
  }
  for (const list of strata.values()) {
    list.sort((a, b) => compareStalest(a, b, seed));
  }
  const stratumKeys = [...strata.keys()].sort((ka, kb) => {
    const covA = stratumCheckedCount.get(ka) ?? 0;
    const covB = stratumCheckedCount.get(kb) ?? 0;
    if (covA !== covB) return covA - covB;
    const latA = stratumLatestCheckedAt.get(ka) ?? "";
    const latB = stratumLatestCheckedAt.get(kb) ?? "";
    if (latA !== latB) return latA.localeCompare(latB);
    return compareStalest(strata.get(ka)![0]!, strata.get(kb)![0]!, seed);
  });
  const stalestTarget = Math.min(
    budget - selected.length - Math.min(randomQuota, Math.max(0, pool.length - selected.length - stalestQuota)),
    stalestQuota + Math.max(0, highRiskQuota - bucketCounts.high_risk_recent),
  );
  let progressed = true;
  while (bucketCounts.stalest_rotation < stalestTarget && selected.length < budget && progressed) {
    progressed = false;
    for (const key of stratumKeys) {
      if (bucketCounts.stalest_rotation >= stalestTarget || selected.length >= budget) break;
      const list = strata.get(key)!;
      while (list.length && chosenIds.has(list[0]!.id)) list.shift();
      const next = list.shift();
      if (next && pick(next, "stalest_rotation", 1)) {
        progressed = true;
      }
    }
  }

  // Bucket 4: Unbiased random holdout without replacement from remaining pool (explicit `inclusionProb`).
  const randomPool = pool
    .filter((c) => !chosenIds.has(c.id))
    .sort((a, b) => a.id.localeCompare(b.id));
  const randomNeed = Math.min(randomPool.length, Math.max(randomQuota, budget - selected.length));
  if (randomNeed > 0 && randomPool.length > 0) {
    const rng = mulberry32(seed);
    const shuffled = [...randomPool];
    for (let i = shuffled.length - 1; i > 0; i--) {
      const j = Math.floor(rng() * (i + 1));
      const tmp = shuffled[i]!;
      shuffled[i] = shuffled[j]!;
      shuffled[j] = tmp;
    }
    const inclusionProb = randomNeed / randomPool.length;
    for (let i = 0; i < randomNeed && selected.length < budget; i++) {
      pick(shuffled[i]!, "random_holdout", inclusionProb);
    }
  }

  return {
    selected,
    budgetInsufficientForInvariants,
    uncoveredInvariants,
    availableInvariants: invariants.length,
    poolSize: pool.length,
    selectionSeed: seed,
    bucketCounts,
  };
}
