import type { Contract, Facts, Policy } from "../../src/modules/learning/team-policy.js";

// Explicit owner contracts for mechanism fixtures. No topic, objective,
// opinion or answer is inspected to pick the intended assignment.
export const v1 = { schema: "v1" };
export function comparison(members: string[], reviewer: string, when: Facts = v1): Contract {
  return {
    when, mode: "compare", primary: members[1]!, review: "independent",
    duties: [...members,reviewer].map((member,i)=>({
      member, responsibility: i===members.length?"Verify the exact sources and all outputs.":
        i===1?"Check protocol compatibility and units.":"Reconcile the ledger.", tools:["keelbay_work_get"],
    })),
    handoff: "State the applicable units and cite the original entry.",
    disagreement: "Request the signed contract from the owner.",
    refuse: "Reject all unsupported amounts or inconsistent units.",
  };
}
export function comparisonPolicy(members:string[], reviewer:string, when:Facts=v1, alternatives:Facts[]=[]):Policy{
  return {
    members,contracts:[comparison(members,reviewer,when)],
    ...(alternatives.length ? {alternatives: alternatives.map(f=>[comparison(members,reviewer,f)])} : {}),
  };
}
