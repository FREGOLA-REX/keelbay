import { z } from "zod";
import { fingerprint } from "../catalog.js";
import { id, requireThat, text } from "../host.js";
import { planEdges } from "../plan.js";
import type { AssetVersion, Source } from "./asset-contract.js";
import { planSample, teamExample, type PlanSample, type Result } from "./evaluation.js";
import type { Registry } from "./registry.js";
import {
  CANONICAL_TEAM_FACTS_SCHEMA,
  memberIds,
  policyOf,
  portableContract,
  resolveContract,
  type Contract,
  type Policy,
} from "./team-policy.js";
import { noSelection, reviewId, selectAnswer } from "./team-selection.js";

export const scoreInput = {
  expected: text.optional(),
  assessment: z.strictObject({
    criterion: text.max(256),
    marks: z.array(z.strictObject({
      ref: id,
      points: z.number().int().min(0).max(100),
      eligible: z.boolean().optional(),
    })).max(4),
  }).optional(),
};
// HTML maxlength counts UTF-16 units. Supply the actual code point limits
// so the editor can reject overlong input without silently clipping a paste.
export const scoreLimits = {
  expected: scoreInput.expected.unwrap().maxLength,
  criterion: scoreInput.assessment.unwrap().shape.criterion.maxLength,
};

type Binding = { workId: string; attemptId: string; candidates: string[] };
type Decision = { recommended: string; selected: string };
export const answerHash = (work: Pick<Binding, "workId" | "attemptId">, answer: string) =>
  fingerprint([work.workId, work.attemptId, answer]);

function loss(scores: number[], selected: number) {
  const best = Math.max(...scores);
  return { best, loss: selected < 0 ? null : best - scores[selected]! };
}

export function grade(choices: string[], selected: number, expected: string) {
  const scores = choices.map(a => Number(a === expected));
  return { candidate: !!scores[selected], ...loss(scores, selected) };
}

// A common criterion applies to the entire attempt. Bind by original ref,
// never by form order or member name. An incomplete set is not a zero.
export function measure(
  input: Binding & { expected?: string; assessment?: z.infer<typeof scoreInput.assessment> },
  choices: string[],
  { recommended, selected }: Decision,
) {
  const { expected, assessment, candidates } = input;
  const pick = candidates.indexOf(selected);
  const suggested = candidates.indexOf(recommended);
  if (expected && !assessment) {
    const result = grade(choices, pick, expected);
    return {
      rubric: "owner_exact_match" as const,
      targetHash: answerHash(input, expected),
      ...result,
      candidate: selected === noSelection ? null : result.candidate,
      recommendationLoss: grade(choices, suggested, expected).loss,
    };
  }
  if (!assessment || expected || assessment.marks.length !== candidates.length) return;
  const byRef = new Map(assessment.marks.map(m => [m.ref, m]));
  if (byRef.size !== candidates.length || !candidates.every(ref => byRef.has(ref))) return;
  const marks = candidates.map(ref => byRef.get(ref)!);
  const points = marks.map(m => m.points);
  const labels = marks.flatMap(m => m.eligible === undefined ? [] : [m.eligible]);
  if (labels.length && labels.length !== candidates.length) return;
  for (const [i, text] of choices.entries()) {
    const first = choices.indexOf(text);
    if (points[first] !== points[i] || labels[first] !== labels[i]) return;
  }
  return {
    rubric: "owner_points" as const,
    criterion: assessment.criterion,
    ...(labels.length ? { eligible: labels } : {}),
    points,
    ...loss(points, pick),
    recommendationLoss: loss(points, suggested).loss,
  };
}

export type Measurement = NonNullable<ReturnType<typeof measure>>;
export function sameMeasurement(a: Measurement, b: Measurement) {
  if (a.rubric === "owner_exact_match") return b.rubric === a.rubric && a.targetHash === b.targetHash;
  return b.rubric === a.rubric && a.criterion === b.criterion &&
    a.points.length === b.points.length &&
      a.points.every((p, i) => p === b.points[i] && a.eligible?.[i] === b.eligible?.[i]);
}

// The owner labels the originals, not the reviewer. A valid refusal of
// every draft must remain distinct from a recommendation of no draft.
type Choices = Decision & Pick<Binding, "candidates">;
type Judgment = { ref: string; eligible: boolean };
export function assessChoices(s: Measurement & Choices, judgments?: readonly Judgment[]) {
  if (s.rubric !== "owner_points" || !s.eligible) return;
  const labels = new Map(s.candidates.map((ref, i) => [ref, s.eligible![i]!]));
  const decision = s.selected === noSelection
    ? s.eligible.some(Boolean) ? "declinedWithEligible" : "declinedNoneEligible"
    : labels.get(s.selected) ? "selectedEligible" : "selectedIneligible";
  const recommendedEligible = s.recommended === noSelection ? null : labels.get(s.recommended)!;
  // A per-answer audit is meaningful only with the complete, same-ref set.
  const reviewed = new Map(judgments?.map(j => [j.ref, j.eligible]));
  const complete = judgments?.length === labels.size && s.candidates.every(ref => reviewed.has(ref));
  const judgmentsCompared = complete ? {
    answers: labels.size,
    approvedIneligible: s.candidates.filter(ref => reviewed.get(ref) && !labels.get(ref)).length,
    rejectedEligible: s.candidates.filter(ref => !reviewed.get(ref) && labels.get(ref)).length,
  } : undefined;
  return { decision, recommendedEligible, ...(judgmentsCompared ? { judgmentsCompared } : {}) } as const;
}

export type Assessment = NonNullable<ReturnType<typeof assessChoices>>;

/** Count observations, never combine points across different rubrics.
 * The same descriptive comparison works when the suggestion was withheld. */
export function choiceSummary() {
  const decisions = { selectedEligible: 0, selectedIneligible: 0, declinedWithEligible: 0, declinedNoneEligible: 0 };
  const recommendations = {
    eligible: 0,
    ineligible: 0,
    none: 0,
    switchedToEligible: 0,
    declinedNoneEligible: 0,
    missedEligible: 0,
  };
  const judgments = { answers: 0, approvedIneligible: 0, rejectedEligible: 0 };
  return {
    add({ decision, recommendedEligible, judgmentsCompared }: Assessment) {
      decisions[decision]++;
      if (recommendedEligible === null) recommendations.none++;
      else if (recommendedEligible) {
        recommendations.eligible++;
        if (decision !== "selectedEligible") recommendations.missedEligible++;
      }
      else {
        recommendations.ineligible++;
        if (decision === "selectedEligible") recommendations.switchedToEligible++;
        if (decision === "declinedNoneEligible") recommendations.declinedNoneEligible++;
      }
      if (judgmentsCompared) {
        judgments.answers += judgmentsCompared.answers;
        judgments.approvedIneligible += judgmentsCompared.approvedIneligible;
        judgments.rejectedEligible += judgmentsCompared.rejectedEligible;
      }
    },
    result() {
      return Object.values(decisions).some(Boolean)
        ? { decisions, recommendations, ...(judgments.answers ? { judgments } : {}) } : {};
    },
  };
}

type PlanStep = Parameters<typeof planEdges>[0][number];

export function requireSafeDefault(config: Policy, contract?: Contract) {
  if (!contract && config.contracts.some(c => c.duties.some(d => d.originals || d.decisions?.length)))
    requireThat(false, "explicit_assignment_required", 422);
}

export function assignedIndexes(contract: Contract | undefined, actor: string, count: number) {
  const indexes = contract?.duties.find(d => d.member === actor)?.originals ??
    Array.from({length:count},(_,i)=>i);
  requireThat(indexes.every(i=>i<count), "missing_required_original", 422);
  return indexes;
}

// Work dispatch and isolated replay use exactly the same graph, including
// instruction text, stable IDs and dependency edges.
export function graph(config: Policy, contract: Contract | undefined, reviewer: string,
  input: { reviewCheck?: boolean; requireCandidateReview?: boolean; blindDraftId?: string },
  assignments = new Map<string,Partial<PlanStep>>()) {
  const mode = contract?.mode ?? "compare";
  const blind = contract?.review === "blind";
  const step=(assignee:string,id:string,title:string,produces:string[]):PlanStep=>{
    // Only the instructions shown in this member's owner-confirmed step
    // travel to them. Never expose matching facts, peers' duties, or scores.
    const duty = contract?.duties.find(d => d.member === assignee);
    const citation = "Identify evidence by original name, row or section, and upstream step. State access limits from your own assignment only. Other steps may have different access.";
    const instructions = duty && contract
      ? [title, citation, "Responsibility: " + duty.responsibility, "Handoff: " + contract.handoff,
        ...(mode === "solo" ? ["If uncertain: " + contract.disagreement, "Stop: " + contract.refuse] : [])]
      : [title, citation];
    return { ...assignments.get(assignee), id, title: instructions.join("\n"), assignee, produces, effect:"local" };
  };
  const steps:PlanStep[]=[];
  const link=(s: PlanStep,item:string)=>({stepId:s.id,item,check:{kind:"readable" as const}});
  if(mode==="solo"){
    steps.push(step(
      contract!.primary,
      "direct",
      "Complete the request directly. Check the originals and report any missing evidence.",
      ["answer"],
    ));
  }
  else{
    const comparison=mode==="compare";
    const authors=comparison ? config.members : [
      contract!.primary,
      ...config.members.filter(m=>m!==contract!.primary),
    ];
    const item=comparison?"answer":"contribution";
    for (const [index,author] of authors.entries()) {
      const title=comparison?"Prepare an independent answer without consulting the other authors.":
        mode==="serial" &&
          index ? "Perform the next stage using the bound upstream original. Submit only the contribution at this stage.":
        "Prepare only your own contribution now. The primary assembles a draft in a later step. State uncertainties.";
      const authorStep=step(author,(comparison?"independent":"stage")+(index+1),title,[item]);
      if(mode==="serial" && index)authorStep.inputs=[link(steps[index-1]!,item)];
      steps.push(authorStep);
    }
    const contributions = steps.map(s=>link(s,item));
    if (!comparison) {
      // Assembly is an actual dependency-bearing assignment. The primary
      // sees the scoped handoffs, never a new grant on a peer's sources.
      const draft = step(contract!.primary,"assemble",
        "Assemble a complete draft from all bound contributions. Trace each subtotal or conclusion to its source. Identify any gaps.",
        ["draft"]);
      draft.inputs = [...contributions];
      steps.push(draft);
      contributions.push(link(draft,"draft"));
    }
    const title = comparison
      ? (input.reviewCheck?"Run the linked check on each answer. ":"") +
        "Check every answer independently against the originals. Explain your choice or rejection of all." +
        (input.requireCandidateReview?" Include candidateReviews for every answer.":"")
      : "Independently check the complete draft against every contribution and assigned original. Return the verified answer or reject and identify unresolved gaps.";
    const review=step(reviewer,reviewId,title,comparison?["selection","rationale"]:["answer"]);
    review.inputs=contributions;
    review.reviewMode=blind?"blind":"independent";
    if(!comparison)review.requireInputReview=true;
    if(blind)review.blindDraftId=input.blindDraftId;
    steps.push(review);
  }
  planEdges(steps);
  return steps;
}

export function planMatches(
  test: { facts: PlanSample["facts"]; expectedPlan?: PlanSample["expectedPlan"] },
  config: Policy,
) {
  if (!test.expectedPlan) return true;
  const c = resolveContract(test.facts, config);
  const expected = test.expectedPlan;
  return expected.mode === (c?.mode ?? "compare") && expected.review === (c?.review ?? "independent") &&
    expected.primary === (c?.primary ?? null);
}

export function teamCase(s: Source, config: Policy) {
  const row = teamExample(s);
  const { answers } = row;
  requireThat(Object.keys(answers).length === config.members.length &&
    config.members.every(id => Object.hasOwn(answers,id) && answers[id]!.length === config.members.length),
    "equal_attempt_budget_required",422);
  return row;
}

// Competing policies are authored before seeing the holdouts. Training
// validates their stated applicability, never searches an answer for a rule.
export function validateTransfer(sources: Source[], candidate: Policy, source: AssetVersion) {
  const prior = policyOf(source);
  const accepted = new Set(prior.contracts.map(portableContract));
  requireThat(candidate.contracts.every(c=>accepted.has(portableContract(c))),"condition_not_supported",422);
  const policies = [candidate.contracts,...(candidate.alternatives??[])];
  const keys = policies.map(list=>fingerprint(list.map(c=>[portableContract(c),c.primary]).sort()));
  requireThat(new Set(keys).size===keys.length,"duplicate_local_policy",422);
  const rows = sources.map(s=>planSample(s) ?? teamCase(s,candidate));
  const planning = rows.some(r=>"expectedPlan" in r);
  requireThat(rows.every(r=>("expectedPlan" in r)===planning), "independent_planning_cases_required",422);
  if(planning)
    requireThat(rows.every(r=>"members" in r &&
    fingerprint(r.members)===fingerprint(candidate.members)),"member_set_changed",422);
  for(const contracts of policies){
    const matches=rows.map(r=>resolveContract(r.facts,{contracts}));
    requireThat(contracts.every(c=>matches.filter(m=>m===c).length>=2) &&
      (matches.some(m=>!m) || planning && contracts.length>1),
      "contrasting_team_cases_required",422);
    for(const [i,row] of rows.entries()){
      if ("expectedPlan" in row) {
        requireThat(planMatches(row,{members:candidate.members,contracts}),"condition_not_supported",422);
        continue;
      }
      requireThat(contracts.every(c=>c.mode==="compare" && c.review==="independent"),
        "independent_planning_cases_required",422);
      const selected=matches[i]?.primary??candidate.members[0]!;
      requireThat(row.answers[selected]![0]===row.expected,"condition_not_supported",422);
    }
  }
  return policies.length;
}

export function transferAlternatives(reg: Registry,v: AssetVersion){
  if(!v.transferFrom || !v.localMatches || v.localMatches<2)return;
  const p=policyOf(v);
  const local=p.alternatives;
  requireThat(local && local.length+1===v.localMatches,"transfer_unavailable");
  return {
    hash:fingerprint(local),
    compare(results:Result[]){
      const rows=results.map(r=>{
        const src=reg.source(r.grant);
        const planning=planSample(src);
        if(planning)return (contracts:Policy["contracts"])=>planMatches(planning,{members:p.members,contracts});
        const sample=teamCase(src,p);
        const answers=p.members.map(id=>sample.answers[id]![0]!);
        const flagged=(r.flagged??[]).map(id=>p.members.indexOf(id));
        return (contracts:Policy["contracts"])=>{
          const plan=resolveContract(sample.facts,{contracts});
          const {index}=selectAnswer(answers,flagged,plan?.primary,p.members);
          return answers[index]===sample.expected;
        };
      });
      const scores=local.map(contracts=>rows.map(matches=>matches(contracts)));
      const totals=scores.map(row=>row.filter(Boolean).length);
      const unseen=results.filter(r=>!r.protected);
      const best=Math.max(...scores.map(row=>row.filter((matched,i)=>matched&&!results[i]!.protected).length));
      const hits=results.filter(r=>r.candidate).length;
      return {rules:scores.length,strongest:Math.max(...totals),
        unseen:{cases:unseen.length,strongest:best,candidate:unseen.filter(r=>r.candidate).length},
        tied:totals.filter(n=>n===hits).length,ahead:totals.filter(n=>n>hits).length};
    }
  };
}

export function roster(reg: Registry, v: AssetVersion) {
  const config = policyOf(v);
  const room = v.scope.id!;
  const participants = [...config.members, ...v.readers.map((t) => t.id)];
  return rosterHash(reg, room, participants, v.reviewCheck, v.parents);
}

function rosterHash(
  reg: Registry,
  room: string,
  participants: string[],
  reviewCheck?: string,
  parents?: readonly string[],
) {
  const native = new Set<string>();
  const agents = new Set<string>();
  const check = reviewCheck ? reg.version(reviewCheck) : undefined;
  const explicitParents = (parents ?? [])
    .slice()
    .sort()
    .map((pid) => {
      const pv = reg.version(pid);
      return [pid, pv?.hash ?? ""];
    });
  return fingerprint([
    participants.map((id) => {
      const s = reg.host.bus.sessions.get(id);
      const member = reg.host.member(room, id);
      requireThat(
        s &&
          s.communicationEnabled && s.nativeIdentity && reg.host.bus.runtime.get(id)?.writable &&
          !s.archivedAt &&
          member &&
          member.permissions.includes("write") &&
          member.historyScope !== "none",
        "member_unavailable",
        403,
      );
      const instance = fingerprint([s.provider, s.nativeIdentity]);
      const identity = reg.agentHistory.active(id)?.agentId;
      requireThat(!native.has(instance) && (!identity || !agents.has(identity)), "independent_agents_required", 422);
      native.add(instance);
      if (identity) agents.add(identity);
      return [
        id,
        s.nativeIdentity,
        s.bindingEpoch ?? 1,
        s.provider,
        s.harness,
        s.host,
        s.adapterId,
        member.membershipEpoch ?? 1,
        member.permissions,
        ...(identity ? [identity] : []),
      ];
    }),
    // Only explicit hard dependencies (`reviewCheck` and explicit `parents`) enter `rosterHash`.
    // Unrelated personal individual assets are excluded so personal evolution never triggers
    // team-policy avalanches or recursive `usable -> roster -> individualVersions` cycles.
    ...(check ? [[
      "reviewCheck",
      check.id,
      check.hash,
      check.readers.map((r) => [r.id, r.epoch, r.membership]),
    ]] : []),
    ...(explicitParents.length ? [["parents", explicitParents]] : []),
  ]);
}

// A team handoff is a dependency on a submitted Work output. The
// context-sharing tools have a different authority and cannot implement it.
const replayable = ["keelbay_work_get","keelbay_work_open","keelbay_read","keelbay_work_submit"] as const;
function stageTools(reg:Registry, actor:string) {
  return reg.host.toolNames(actor,replayable).sort();
}
export function requireReplayTools(reg:Registry, duty:Contract["duties"][number]) {
  const available=stageTools(reg,duty.member);
  requireThat(!duty.decisions?.length && duty.tools.every(t=>available.includes(t)), "replay_capability_missing",403);
}

// Only an explicit local roster and permitted method pins may enter a
// study. No destinations, tasks, training text or scores live in job refs.
export const teamScope = z.strictObject({
  members: memberIds,
  methods: z.array(id).max(4).optional(),
});
export type TeamScope = z.output<typeof teamScope>;
export function participantsForStudy(reg: Registry, scope: TeamScope, room: string, reviewer: string) {
  const participants = [...scope.members,reviewer];
  const environment = rosterHash(reg, room, participants);
  const methods = reg.recall.planningMethods(room, reviewer, scope.methods ?? []);
  const members = participants.map(member => ({
    member, tools: stageTools(reg,member),
  }));
  return { environment, members, reviewer, methods, factsSchema: CANONICAL_TEAM_FACTS_SCHEMA };
}
