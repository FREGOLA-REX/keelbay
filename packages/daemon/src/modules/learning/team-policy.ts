import { z } from "zod";
import { id, text, requireThat } from "../host.js";
import { fingerprint } from "../catalog.js";
import type { Work } from "../model.js";
import type { AssetVersion } from "./asset-contract.js";

/** Canonical pre-work Team routing facts schema shared across study prompts and ReplaySet reconstruction. */
export const CANONICAL_TEAM_FACTS_SCHEMA = {
  fileAccess: ["single", "shared", "partitioned"],
  dependency: ["independent", "serial"],
  reviewRequirement: ["self", "independent", "blind"],
} as const;

export function deriveWorkTeamFacts(
  w: Pick<Work, "steps" | "rule"> | undefined,
  members: readonly string[],
  access: Record<string, number[]>,
  fileCount: number,
): { facts: Record<string, string>; hasExplicitReview: boolean } {
  const authorSets = members.map((m) => (access[m] ?? []).join(","));
  const allSame = authorSets.length > 0 && authorSets.every((s) => s === authorSets[0]);
  const fileAccess =
    fileCount <= 1
      ? "single"
      : allSame
        ? "shared"
        : "partitioned";
  const ruleData = w?.rule?.data as { edges?: { id: string; dependsOn?: string[] }[] } | undefined;
  const memberSet = new Set(members);
  const stepAssigneeById = new Map((w?.steps ?? []).map((s) => [s.id, s.assignee.sessionId]));
  const hasAuthorToAuthorDep = (ruleData?.edges ?? []).some((e) => {
    const toActor = stepAssigneeById.get(e.id);
    if (!toActor || !memberSet.has(toActor) || e.id === "assemble") return false;
    return (e.dependsOn ?? []).some((dep) => {
      const fromActor = stepAssigneeById.get(dep);
      return Boolean(fromActor && memberSet.has(fromActor) && fromActor !== toActor);
    });
  });
  const dependency = hasAuthorToAuthorDep ? "serial" : "independent";
  const hasBlindReview = Boolean(w?.steps.some((s) => s.reviewMode === "blind"));
  const hasExplicitReview = Boolean(
    w?.steps.some((s) => s.requireReview || s.requireInputReview || s.reviewMode === "independent" ||
      s.reviewMode === "blind"),
  );
  const reviewRequirement = hasBlindReview ? "blind" : hasExplicitReview ? "independent" : "self";
  return {
    facts: { fileAccess, dependency, reviewRequirement },
    hasExplicitReview,
  };
}

// Facts come from the planning request, before any author has worked.
// A policy may test several exact facts. Neither a task title nor any
// answer is a routing input. Ambiguity is an error, never a tie break.
const attribute = z.string().regex(/^[a-z][a-zA-Z0-9_]{0,47}$/).refine(s=>s!=="constructor");
export const facts = z.record(attribute, text.max(100)).refine(o => Object.keys(o).length <= 16);
export type Facts = z.output<typeof facts>;
const when = facts.refine(o => Object.keys(o).length > 0);
export const memberIds = z.array(id).min(2).max(4);
const duty = z.strictObject({
  member: id,
  responsibility: text.max(480),
  tools: z.array(id).max(12),
  originals: z.array(z.int().min(0).max(47)).max(48).optional(),
  decisions: z.array(id).max(6).optional(),
});
export const contract = z.strictObject({
  when,
  mode: z.enum(["solo","parallel","serial","compare"]),
  primary: id,
  review: z.enum(["self","independent","blind"]),
  duties: z.array(duty).min(1).max(5),
  handoff: text.max(640),
  disagreement: text.max(480),
  refuse: text.max(480),
});
export type Contract = z.output<typeof contract>;
export const policy = z.strictObject({
  members: memberIds, contracts: z.array(contract).min(1).max(12),
  alternatives: z.array(z.array(contract).min(1).max(12)).max(12).optional(),
});
export type Policy = z.output<typeof policy>;
export type TeamData = {
  version: string; hash: string; roster: string; facts: Facts; contract?: Contract;
  withholdRecommendation?: true; requireCandidateReview?: true;
};
export const policyOf = (v: AssetVersion) => policy.parse(JSON.parse(v.content));
export function isPolicy(v: AssetVersion) {
  try {
    policyOf(v);
    return true;
  } catch { return false; }
}

function normalizeFactValue(key: string, value: string): string {
  if (key === "fileAccess" && value === "split") return "partitioned";
  return value;
}

export function resolveContract(input: Facts, config: Pick<Policy,"contracts">) {
  const matching = config.contracts.filter(c => Object.entries(c.when).every(([k,v]) =>
    Object.hasOwn(input,k) && normalizeFactValue(k, input[k]!) === normalizeFactValue(k, v)));
  requireThat(matching.length <= 1, "ambiguous_team_rule", 422);
  return matching[0];
}

/**
 * Host-enforced Team hard constraints that learned policies may NEVER override in live planning or Replay:
 * - `reviewRequirement === "blind"` requires `review === "blind"` and a non-solo mode (`blind_review_required`)
 * - `reviewRequirement === "independent"` (or `constraints.requireIndependentReview`) forbids `mode === "solo"` and `review === "self"` (`independent_review_required`)
 * - `dependency === "serial"` (or `constraints.serialDependency`) requires `mode === "serial"` (`serial_dependency_required`)
 */
export function assertTeamHardConstraints(
  inputFacts: Facts,
  mode: Contract["mode"],
  review: Contract["review"],
  constraints?: { requireIndependentReview?: boolean; serialDependency?: boolean },
) {
  const reviewRequirement = Object.hasOwn(inputFacts, "reviewRequirement")
    ? normalizeFactValue("reviewRequirement", inputFacts.reviewRequirement!)
    : undefined;
  const dependency = Object.hasOwn(inputFacts, "dependency")
    ? normalizeFactValue("dependency", inputFacts.dependency!)
    : undefined;
  if (reviewRequirement === "blind") {
    requireThat(review === "blind" && mode !== "solo", "blind_review_required", 422);
  }
  if (reviewRequirement === "independent" || constraints?.requireIndependentReview === true) {
    requireThat(review !== "self" && mode !== "solo", "independent_review_required", 422);
  }
  if (dependency === "serial" || constraints?.serialDependency === true) {
    requireThat(mode === "serial", "serial_dependency_required", 422);
  }
}

export function participants(config: Policy, c: Contract, reviewer: string) {
  if(c.mode === "solo") return [c.primary];
  return [...config.members,reviewer];
}
export function validatePolicy(p: Policy, reviewer: string) {
  const members=p.members;
  requireThat(new Set(members).size===members.length && !members.includes(reviewer),
    "independent_reviewer_required",422);
  for(const contracts of [p.contracts,...(p.alternatives??[])]){
    for(const c of contracts){
      const seats=participants(p,c,reviewer);
      requireThat(members.includes(c.primary) && (c.mode==="solo") === (c.review==="self") &&
        c.duties.length === seats.length && seats.every(m=>c.duties.some(d=>d.member===m)),
        "invalid_team",422);
      for(const duty of c.duties) for(const list of [duty.tools,duty.originals,duty.decisions]){
        requireThat(!list || new Set<string|number>(list).size === list.length,"duplicate_requirement",422);
      }
      // Refuse a shadowed condition here and any ambiguous combination
      // of independent dimensions when the actual request is supplied.
      resolveContract(c.when, { contracts });
    }
  }
  requireThat(Buffer.byteLength(JSON.stringify(p))<=48000,"team_policy_size",422);
}
export function portableContract(c: Contract) {
  // A transfer carries only a situation and how to organize the work.
  // Local assignments, grants and example answers never cross scopes.
  return fingerprint([Object.entries(c.when).sort(),c.mode,c.review]);
}
