import { z } from "zod";
import { id, requireThat } from "../host.js";
import { fingerprint } from "../catalog.js";
import { graph, assignedIndexes, requireSafeDefault } from "./team-scoring.js";
import { assertTeamHardConstraints, resolveContract, policyOf } from "./team-policy.js";
import { planMatches } from "./team-scoring.js";
import { toolAccess, teamMethods } from "./team-plan.js";
import { roster, requireReplayTools } from "./team-scoring.js";
import { reviewId, selectAnswer, noSelection, type CandidateEvidence } from "./team-selection.js";
import type { IndividualChecks } from "./individual.js";
import type { AssetVersion } from "./asset-contract.js";
import { practiceOf, type Practice } from "./practice.js";
import type { Registry } from "./registry.js";
import type { Sample } from "./replay-set.js";

export const answer = z.strictObject({
  result: z.string().min(1).max(8000).refine(s=>!!s.trim()),
  basis: z.string().trim().min(1).max(4096),
});
export const ballot = z.strictObject({selection:id, basis:answer.shape.basis});
type Delivery = z.output<typeof answer>;
export type Stage = {
  id: string;
  actor: string;
  title: string;
  inputs: string[];
  indexes: number[];
  mode: string;
  output: string;
  blind?: boolean;
  selection?: {primary?: string; members: string[]};
  review?: {disagreement: string; refuse: string};
  /** Paired individual `joint_with` reviewCheck practice injected strictly on the reviewer stage. */
  reviewCheck?: Practice;
};
export function graphAuthority(
  r: Registry,
  v: AssetVersion,
  extras?: { teamBaseline?: string; companionSkill?: string },
) {
  const baseTeam = extras?.teamBaseline ? r.version(extras.teamBaseline) : undefined;
  const companion = extras?.companionSkill ? r.version(extras.companionSkill) : undefined;
  if (v.mode !== "team" && !baseTeam) return;
  const teamTarget = v.mode === "team" ? v : baseTeam!;
  const checkHash = teamTarget.reviewCheck ? r.version(teamTarget.reviewCheck)?.hash : undefined;
  return fingerprint([
    "graph/v3",
    roster(r, teamTarget),
    teamMethods(r, teamTarget),
    ...(checkHash ? [checkHash] : []),
    ...(baseTeam ? ["baseTeam", baseTeam.id, baseTeam.hash] : []),
    ...(companion ? ["companion", companion.id, companion.hash] : []),
  ]);
}

// A reserved case limits each seat separately. The ordinary independent
// comparison gets the full authorized subset, never another seat's files.
// The expected plan is only a scoring key and never enters an instruction.
export function replayGraph(
  r: Registry,
  sample: Sample,
  reviewer: string,
  version?: AssetVersion,
  options?: { enforceHardConstraints?: boolean },
) {
  const team = sample.team;
  requireThat(team, "unsupported_replay_graph", 422);
  const config = version ? policyOf(version) : {members:team.members,contracts:[]};
  requireThat(fingerprint(config.members) === fingerprint(team.members), "replay_roster_changed", 403);
  let pairedReviewCheck: Practice | undefined;
  if (version?.reviewCheck) {
    const checkAsset = r.version(version.reviewCheck);
    const parsedCheck = checkAsset && !checkAsset.redacted ? practiceOf(checkAsset) : undefined;
    requireThat(parsedCheck && checkAsset, "baseline_unavailable");
    requireThat(
      checkAsset.readers.some((reader) => reader.id === reviewer) &&
        !config.members.some((m) => checkAsset.readers.some((reader) => reader.id === m)),
      "reviewer_check_reaches_author",
      403,
    );
    pairedReviewCheck = parsedCheck;
  }
  const contract = resolveContract(team.facts,config);
  requireSafeDefault(config,contract);
  const mode = contract?.mode ?? "compare";
  const review = contract?.review ?? "independent";
  if (contract && (options?.enforceHardConstraints ?? Boolean(version))) {
    assertTeamHardConstraints(team.facts, mode, review, team.constraints);
  }
  toolAccess(r,contract);
  const files = sample.files ?? [];
  const members = [...config.members,reviewer];
  requireThat(new Set(members).size === members.length && members.length === Object.keys(team.access).length &&
    members.every(m=>Object.hasOwn(team.access,m) && team.access[m]!.every(i=>i<files.length)),
    "invalid_replay_access",403);
  const used = new Set<number>();
  const stages: Stage[] = [];
  if (contract?.review === "blind") {
    stages.push({id:"sealed",actor:reviewer,mode,inputs:[],indexes:[],blind:true,output:"first",
      title:"Write your independent first answer using only the task. Identify missing evidence. No comparisons."});
  }
  for (const step of graph(config,contract,reviewer,{})) {
    const actor = step.assignee;
    const access = team.access[actor]!;
    const duty = contract?.duties.find(d=>d.member===actor);
    // An isolated file reader cannot stand in for a live execution tool.
    if(duty) requireReplayTools(r,duty);
    const indexes = contract ? assignedIndexes(contract,actor,files.length) : access;
    requireThat(indexes.every(i=>access.includes(i)), "replay_permission_changed",403);
    indexes.forEach(i=>used.add(i));
    const inputs = step.inputs?.map(i=>i.stepId) ?? [];
    const review = step.id === reviewId;
    if (review && contract?.review === "blind") inputs.push("sealed");
    stages.push({
      id:step.id,actor,mode,title:step.title,inputs,indexes,
      output:review && mode==="compare" ? "selection" : step.id==="assemble" ? "draft" :
        !review && mode!=="compare" && mode!=="solo" ? "contribution" : "answer",
      ...(review && contract && {review:{disagreement:contract.disagreement,refuse:contract.refuse}}),
      ...(review && pairedReviewCheck && {reviewCheck:pairedReviewCheck}),
      ...(review && mode==="compare" && {selection:{primary:contract?.primary,members:config.members}}),
    });
  }
  requireThat(used.size===files.length, "unassigned_original",422);
  let matched = true;
  if (team.expectedPlan) {
    matched = planMatches(team, config);
  }
  else if (team.constraints) {
    const actualReview = contract?.review ?? "independent";
    const actualMode = contract?.mode ?? "compare";
    if (team.constraints.requireIndependentReview && actualReview === "self") matched = false;
    if (team.constraints.requiredPrimary && (contract?.primary ?? null) !== team.constraints.requiredPrimary)
      matched = false;
    if (team.constraints.serialDependency && actualMode !== "serial") matched = false;
  }
  return {stages,matched,contract};
}

export function inferCandidateEvidence(sample: Sample, answer: Delivery, sharedCount: number): CandidateEvidence {
  const basis = answer.basis.trim();
  const sampleFiles = sample.files ?? [];
  const fileHits = sampleFiles.filter((f) => basis.includes(f.ref)).length;
  const rawCitations = (answer as unknown as { citations?: unknown }).citations;
  const structuredCitations = Array.isArray(rawCitations)
    ? (rawCitations as Array<{ ref?: unknown }>).filter(
        (c) => typeof c?.ref === "string" && sampleFiles.some((f) => f.ref === c.ref),
      ).length
    : 0;
  const verifiedFacts = fileHits + structuredCitations;
  const substantive = basis.length >= 24 && verifiedFacts > 0;
  return {
    grounded: substantive,
    inputCoverage: sampleFiles.length ? Math.min(1, (sharedCount + fileHits) / sampleFiles.length) : 0,
    verifiedFacts,
    independent: substantive,
    basis,
  };
}

export function stageMaterial(
  sample: Sample,
  stage: Stage,
  load: (id:string)=>{answer:Delivery; stage:Stage} | undefined,
  reg?: Registry,
  version?: AssetVersion,
) {
  const upstream = stage.inputs.map(id => {
    const source = load(id);
    requireThat(source,"upstream_delivery_required");
    const shared = source.stage.indexes.filter(i=>stage.indexes.includes(i)).map(i=>"source-"+i);
    return {id,answer:source.answer,shared};
  });
  const files = [
    ...stage.indexes.map(i=>({...sample.files![i]!,locator:"source-"+i})),
    ...upstream.map(({id,answer})=>({ref:"handoff/"+id+".json",locator:"handoff-"+id,text:JSON.stringify(answer)})),
  ];
  requireThat(new Set(files.map(f=>f.ref)).size === files.length, "duplicate_input",422);
  const assignment = {
    instructions:stage.title,review:stage.review,output:stage.output,
    ...(stage.reviewCheck ? {reviewCheck:stage.reviewCheck} : {}),
    // No metadata about other originals, even their filenames, crosses the boundary.
    handoffs:upstream.map(({id,shared})=>({step:id,ref:"handoff-"+id,commonOriginals:shared})),
  };
  const candidates = upstream.filter(u=>u.id!=="sealed");
  let selection: {
    recommendation?:string;
    basis:string;
    candidates:string[];
    flagged?:string[];
    required:string
  } | undefined;
  if (stage.selection) {
    const {members,primary}=stage.selection;
    // Live <-> Replay parity: apply the exact mechanical `.verifier` from `version.reviewCheck`
    // in compare mode just like live `team-work.ts`, while passing behavioral rules via `assignment.reviewCheck`.
    let flagged: number[] = [];
    if (reg && version?.reviewCheck) {
      const check = reg.version(version.reviewCheck);
      const service = reg.host.service<IndividualChecks>("individual");
      if (check && service) {
        flagged = candidates.flatMap((o, i) =>
          service.check(check, o.answer.result).length > 0 ? [i] : [],
        );
      }
    }
    const candidateEvidence = candidates.map((o) => inferCandidateEvidence(sample, o.answer, o.shared.length));
    const {index,basis}=selectAnswer(candidates.map(o=>o.answer.result),flagged,primary,members,candidateEvidence);
    selection = {
      recommendation:candidates[index]?.id,
      basis,
      candidates:candidates.map(o=>o.id),
      ...(flagged.length ? { flagged: flagged.map((i) => candidates[i]!.id) } : {}),
      required:"Select by candidate ID only. In basis verify it against the evidence and explain any disagreement.",
    };
  }
  requireThat(new Set(files.map(f=>f.locator)).size === files.length, "duplicate_input",422);
  const format = selection ? ballot : answer;
  const instruction = [
    "Use only the listed records. Each source-N refers to original index N, and handoff-ID to the output of step ID.",
    ...(stage.reviewCheck
      ? ["Apply the paired reviewCheck practice in assignment when reviewing, verifying, or selecting among candidates."]
      : []),
    ...(upstream.length ? [
      "Each handoff JSON is a transport envelope. Only the result string inside it is the submitted value for format checks. The basis string is separate evidence. Assess the author's access statements in their own scope.",
    ] : []),
    selection ?
      "Select an existing candidate ID or none if no unedited candidate meets the entire request. Never write a replacement. Give your independent verification in basis." :
      stage.output==="contribution" ?
        "Return only your scoped contribution in result. Give local evidence and limitations in basis. Do not wait for a peer. Assembly runs separately." :
        "Put the bare requested answer in result and concise evidence and reasoning in basis.",
    "Reply with a single JSON object. Every field is a string, including numeric results. Preserve the requested precision and units inside the string. Required schema:",
    JSON.stringify(z.toJSONSchema(format)),
  ].join("\n");
  return {files:files.length ? files : undefined, assignment:{...assignment,selection},instruction,
    select(id:string,basis:string) {
      requireThat(selection,"unexpected_selection",422);
      const chosen=candidates.find(c=>c.id===id);
      requireThat(id===noSelection || chosen, "unknown_selection",422);
      // Keep both the immutable selected work and the independent review.
      return {result:chosen?.answer.result ?? noSelection,
        basis:chosen ? chosen.answer.basis+"\nReview: "+basis : basis};
    }};

}
