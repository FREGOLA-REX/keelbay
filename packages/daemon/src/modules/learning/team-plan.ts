import { z } from "zod";
import { id, text, requireThat } from "../host.js";
import { completionPolicy, projectPin, spec } from "../model.js";
import { resolveCompletionPolicy } from "../work-revision.js";
import type { WorkService } from "../work.js";
import { assignedIndexes, graph, requireSafeDefault } from "./team-scoring.js";
import type { planEdges } from "../plan.js";
import { projectCurrent } from "../work-boundary.js";
import type { Registry } from "./registry.js";
import type { AssetVersion } from "./asset-contract.js";
import {
  assertTeamHardConstraints,
  facts,
  policyOf,
  resolveContract,
  participants,
  type Contract,
} from "./team-policy.js";
import { reviewId } from "./team-selection.js";
import { fingerprint } from "../catalog.js";

export type Roster = (reg: Registry, v: AssetVersion) => string;
export const inputSchema = z.strictObject({
  version: id,
  objective: text,
  facts: facts.default({}),
  project: projectPin,
  blindDraftId: id.optional(),
  autoDispatch: z.boolean().optional(),
  completionPolicy: completionPolicy.optional(),
  requireCandidateReview: z.boolean().optional(),
  withholdRecommendation: z.boolean().optional(),
  inputs: spec.shape.sources,
  approveResults: z.array(id).max(5).optional(),
});
type Input = z.output<typeof inputSchema>;
type Step = Parameters<typeof planEdges>[0][number];

export function toolAccess(reg: Registry, c?: Contract) {
  for (const duty of c?.duties ?? []) {
    if (!duty.tools.length) continue;
    const names = new Set(reg.host.toolNames(duty.member,duty.tools));
    requireThat(duty.tools.every(n=>names.has(n)), "capability_unavailable",403);
  }
}

// Compile the owner's or delegated Coordinator's pre-work facts to ordinary Plan inputs.
// Private policy text stays with the authorized reviewer. Authors receive only their approved
// assignment and its exact subset of originals. Coordinator compilation NEVER amplifies
// owner-only `approveResults` consent or `project` ownership.
export function preview(
  reg: Registry,
  work: WorkService,
  input: Input,
  roster: Roster,
  dispatch = false,
  actor = "user",
) {
  const v = reg.version(input.version);
  requireThat(v?.mode==="team" && reg.usable(v),"team_unavailable",404);
  const config = policyOf(v);
  const roomId = v.scope.id!;
  if (actor !== "user") {
    requireThat(
      Boolean(reg.host.grant(roomId, actor)?.delegate) && v.readers.some((r) => r.id === actor),
      "purpose_denied",
      403,
    );
    requireThat(!input.approveResults?.length, "native_result_not_authorized", 403);
    if (!v.teamProject) {
      requireThat(input.project === undefined, "project_owner_required", 403);
    }
  }
  // A continuing room link authorizes this team after a project rename.
  // A new dispatch must still bind the current full project revision — including for a
  // delegated Coordinator executing an owner-adopted project-bound Team Policy (never strip project!).
  const bound = v.teamProject && reg.context.activeProject(v.teamProject.id);
  const project = bound
    ? { id: bound.id, revision: bound.revision }
    : actor !== "user" ? undefined : input.project ?? undefined;
  if (actor !== "user" && v.teamProject) {
    requireThat(
      input.project === undefined || (!!bound && fingerprint(project) === fingerprint(input.project)),
      "project_owner_required",
      403,
    );
    requireThat(!!bound && projectCurrent(reg.host, roomId, project), "project_binding_changed");
    requireThat(reg.canRead(v, actor, { roomId, projectId: bound.id }), "purpose_denied", 403);
  }
  else {
    requireThat(
      (!v.teamProject ||
        (!!bound && (input.project === undefined || fingerprint(project) === fingerprint(input.project)))) &&
        projectCurrent(reg.host, roomId, project),
      "project_binding_changed",
    );
  }
  const contract = resolveContract(input.facts, config);
  const reviewer = v.readers[0]!.id;
  const coordinatorOwnedReview = actor !== "user" && actor === reviewer;
  const mode = contract?.mode ?? "compare";
  const review = contract?.review ?? "independent";
  const blind = review === "blind";
  requireSafeDefault(config, contract);
  assertTeamHardConstraints(input.facts, mode, review);
  // Blind review requires owner-sealed isolation and a host-bound review step; an interactive
  // Coordinator who owns the review step cannot self-certify blind isolation or leave blindDraftId unbound.
  requireThat(!(blind && coordinatorOwnedReview), "blind_owner_required", 403);
  requireThat(blind === !!input.blindDraftId, blind ? "blind_isolation_unproven" : "unexpected_blind_draft",422);
  // A fresh preview cannot reuse a sealed answer. At start, the Work
  // transaction checks and consumes the seal after idempotency resolution.
  if (blind && !dispatch)
    requireThat(reg.blind.open(
    { owner: actor, objective: input.objective, roomId, project },
    { id: reviewId, assignee: reg.host.bind(roomId, reviewer), blindDraftId: input.blindDraftId },
  ), "blind_isolation_unproven", 422);
  requireThat(mode==="compare" || !(input.requireCandidateReview || input.withholdRecommendation),
    "comparison_required",422);
  const members = contract ? participants(config,contract,reviewer) : [...config.members,reviewer];
  toolAccess(reg,contract);
  const methods = teamMethods(reg, v);
  const approvals = new Set(input.approveResults);
  requireThat([...approvals].every(a => actor === "user" && members.includes(a) &&
    reg.host.bus.sessions.get(a)?.adapterId==="codex-native"), "native_result_not_authorized",403);
  const inputs=input.inputs??[];
  const sourceMap=new Map<number,string[]>();
  const assignments=new Map<string,Partial<Step>>();
  for(const member of members){
    const duty=contract?.duties.find(d=>d.member===member);
    const indexes=assignedIndexes(contract,member,inputs.length);
    const sources=indexes.map(i=>{
      const source=inputs[i];
      requireThat(source,"missing_required_original",422);
      const readers=sourceMap.get(i)??[];
      readers.push(member);
      sourceMap.set(i,readers);
      return source;
    });
    const requiredResources=duty?.decisions;
    if(requiredResources?.length)
      reg.recall.required({
      roomId,projectId:project?.id,actor:member,query:input.objective,requiredResources,
      recipients:new Set([reviewer,"user"]),
    });
    assignments.set(member,{
      ...(approvals.has(member)?{approveResult:true}:{}),
      ...(sources.length?{sources}:{}),
      ...(requiredResources?.length?{requiredResources}:{}),
    });
  }
  requireThat(sourceMap.size===inputs.length,"unassigned_original",422);
  requireThat(new Set(inputs.map(fingerprint)).size===inputs.length,"duplicate_input",422);
  const materials=inputs.map((source,i)=>{
    const readers=sourceMap.get(i)!;
    return {...work.previewInputs(roomId,readers,[source])[0]!,readers};
  });
  const compiledSteps = graph(config, contract, reviewer, { ...input, reviewCheck: !!v.reviewCheck }, assignments);
  // When the delegated Coordinator IS the policy's reviewer, the Coordinator owns the Work and
  // directly reviews delivered author/assembly outputs — never self-delegating the review step.
  const steps = coordinatorOwnedReview ? compiledSteps.filter((s) => s.id !== reviewId) : compiledSteps;
  const coordinatorReview = coordinatorOwnedReview
    ? {
        role: "reviewer" as const,
        mode,
        ...(contract
          ? { handoff: contract.handoff, disagreement: contract.disagreement, refuse: contract.refuse }
          : {}),
        ...(v.reviewCheck ? { reviewCheck: v.reviewCheck } : {}),
      }
    : undefined;
  const roomAutoDefault = reg.host.roomAutoDefault(roomId, actor);
  const autoDispatch = input.autoDispatch !== undefined ? input.autoDispatch : roomAutoDefault;
  const resolvedCompletionPolicy = resolveCompletionPolicy({
    actor,
    roomId,
    specs: steps,
    requested: input.completionPolicy,
    roomAutoDefault,
  });
  const { withholdRecommendation, requireCandidateReview, completionPolicy: _cp, autoDispatch: _ad, ...params } = input;
  const plan = {
    ...params,
    autoDispatch,
    ...(resolvedCompletionPolicy !== undefined ? { completionPolicy: resolvedCompletionPolicy } : {}),
    ...(methods.length ? { methods } : {}),
    roomId,
    project,
    contract,
    mode,
    hash: v.hash,
    roster: roster(reg, v),
    steps,
    ...(coordinatorReview ? { coordinatorReview } : {}),
    ...(materials.length ? { materials } : {}),
    ...(withholdRecommendation ? { withholdRecommendation: true as const } : {}),
    ...(requireCandidateReview ? { requireCandidateReview: true as const } : {}),
  };
  return { ...plan, preview: fingerprint(plan) };
}


export function teamMethods(reg: Registry, v: AssetVersion) {
  const ids = v.parents.filter(id => reg.version(id)?.kind === "method");
  return reg.recall.planningMethods(v.scope.id!, v.readers[0]!.id, ids);
}
