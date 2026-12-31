import { roster } from "./team-scoring.js";
import { resolveContract, policy, policyOf, validatePolicy } from "./team-policy.js";
import { planSample, example, firstAnswers, teamExample } from "./evaluation.js";
import type { IndividualChecks } from "./individual.js";
import { z } from "zod";
import { type Plugin, requireThat } from "../host.js";
import { fingerprint } from "../catalog.js";
import { installTeamWork } from "./team-work.js";
import { type WorkService } from "../work.js";
import { type AssetVersion, proposal, versionPin } from "./asset-contract.js";
import { Registry } from "./registry.js";
import { Evaluation } from "./evaluation.js";
import { type Result, type TestHarness } from "./evaluation.js";
import { planMatches, validateTransfer, teamCase, transferAlternatives } from "./team-scoring.js";
import { grade } from "./team-scoring.js";
import { teamResults } from "./team-results.js";
import {
  checkOf, choose, material, singleChanges, vote,
} from "./team-selection.js";

const owner = (actor: string) => actor === "user";

function comparisons(results: Result[], v: AssetVersion) {
  const count = (key: string) => results.filter((r) => r.controls?.[key]).length;
  if (results.some(r=>r.controls?.planning))
    return [
    {label:"Prior plan matches",count:results.filter(r=>r.baseline).length},
    {label:"Proposed plan matches",count:results.filter(r=>r.candidate).length},
  ];
  const members = policyOf(v).members;
  return [
    { label: "Strongest individual", count: Math.max(...members.map((id) => count("one:" + id))) },
    {
      label: "Strongest repeated individual · equal attempts",
      count: Math.max(...members.map((id) => count("repeat:" + id))),
    },
    { label: "Original collaboration", count: results.filter((r) => r.baseline).length },
    { label: "Proposed collaboration", count: results.filter((r) => r.candidate).length },
    ...(v.reviewCheck
      ? [
          { label: "New routing alone", count: count("routing") },
          { label: "New reviewer check alone", count: count("reviewCheck") },
        ]
      : []),
  ];
}
function harness(registry: Registry, activity: TestHarness["activity"]): TestHarness {
  return {
    mode: "team",
    activity,
    example(source) {
      const plan = planSample(source);
      if(plan){
        requireThat(!plan.members.includes(source.actor) && new Set(plan.members).size === plan.members.length,
          "independent_reviewer_required",422);
        return { kind:"team",material:material(plan.objective),members:plan.members,labelled:true };
      }
      const row = teamExample(source);
      const members = Object.keys(row.answers).sort();
      requireThat(
        members.length >= 2 && members.length <= 4 && !members.includes(source.actor),
        "independent_reviewer_required",
        422,
      );
      requireThat(
        members.every((id) => row.answers[id]!.length === members.length),
        "equal_attempt_budget_required",
        422,
      );
      return { kind: "team", material: material(row.objective), members, labelled: true };
    },
    version: "preflight-contract/v2",
    environment: (v) => {
      const check = checkOf(registry, v)?.check;
      const family = roster(registry, v);
      return check ? [family, check.id, check.hash, "joint-check/v1"] : family;
    },
    validateCases(sources, v) {
      const config = policyOf(v);
      const plans=sources.map(planSample).filter(p=>p!==undefined);
      if(v.localMatches)
        requireThat(v.grants.every(g=>!!planSample(registry.source(g))===(plans.length>0)),
        "independent_planning_cases_required",422);
      const operational=config.contracts.some(c=>c.mode!=="compare" || c.review==="blind");
      if(operational || plans.length) {
        requireThat(!v.reviewCheck && plans.length===sources.length,
          "independent_planning_cases_required",422);
        const seen=new Set(plans.map(p=>resolveContract(p.facts,config)));
        requireThat(config.contracts.every(c=>seen.has(c)), "untested_contract",422);
        return;
      }
      const reviewer = checkOf(registry, v);
      if (!reviewer) return;
      const independent = reviewer.service.independent(reviewer.check);
      const answers = (row: z.output<typeof example>) => [row.expected, ...Object.values(row.answers).flat()];
      // The team proposal may cite a full labelled team case, an individual
      // draft or a narrative. No individual holdout may train the routing.
      for (const grant of v.grants) {
        const source = registry.source(grant);
        let drafts: string[] = [];
        try {
          drafts = answers(teamCase(source, config));
        } catch {
          /* non-team source */
        }
        requireThat(independent(source, drafts, false), "joint_training_overlap", 422);
      }
      for (const source of sources) {
        const row = teamCase(source, config);
        requireThat(independent(source, answers(row), true), "joint_sample_overlap", 422);
      }
    },
    profile(source, v) {
      const plan=planSample(source);
      if(plan){
        requireThat(fingerprint(plan.members)===fingerprint(policyOf(v).members),"member_set_changed",422);
        return { material:material(plan.objective), profile:fingerprint(plan) };
      }
      const row = teamCase(source, policyOf(v));

      return {
        material: material(row.objective),
        profile: fingerprint([
          row.facts, row.expected,
          policyOf(v).members.map((id) => row.answers[id]),
          row.protected,
          !!row.critical,
        ]),
      };
    },
    legacyCompatible(source, v, prior) {
      if (!v.reviewCheck && !prior?.reviewCheck) return true;
      const service = registry.host.service<IndividualChecks>("individual");
      if (!service) return false;
      const row = teamCase(source, policyOf(v));
      const answers = firstAnswers(row);
      // Only the proposed method is applied to the expected answer.
      return (!v.reviewCheck || !service.changedScreen(registry.version(v.reviewCheck)!, [
        ...answers,
        row.expected,
      ])) &&
        (!prior?.reviewCheck || !service.changedScreen(registry.version(prior.reviewCheck)!, answers));
    },
    evaluate(source, v, baseline) {
      const config = policyOf(v);
      const plan=planSample(source);
      if(plan) {
        const previous=baseline?policyOf(baseline):{members:config.members,contracts:[]};
        const candidate=planMatches(plan,config);
        return { candidate,baseline:planMatches(plan,previous),protected:plan.protected,critical:!!plan.critical,
          controls:{planning:true},loss:candidate?0:1,selected:resolveContract(plan.facts,config)?.primary };
      }
      const test = teamCase(source, config);
      const choices = config.members.map((id) => test.answers[id]![0]!);
      const previous = baseline ? policyOf(baseline) : { members: config.members, contracts: [] };
      const prior = checkOf(registry, baseline);
      const proposed = checkOf(registry, v);
      const baselineChoice = choose(test.facts, choices, previous, prior);
      const { index, flagged } = choose(test.facts, choices, config, proposed);
      const controls: Record<string, boolean> = {};
      if (proposed) {
        const changes = singleChanges(test.facts, choices, previous, baselineChoice.flagged, config, flagged);
        controls.routing = choices[changes.routing] === test.expected;
        controls.reviewCheck = choices[changes.reviewCheck] === test.expected;
        controls.admitsExpected = proposed.service.check(proposed.check, test.expected).length === 0;
      }
      for (const id of config.members) {
        const independent = test.answers[id]!;
        controls["one:" + id] = independent[0] === test.expected;
        controls["repeat:" + id] = independent[vote(independent).pick] === test.expected;
      }
      return {
        baseline: choices[baselineChoice.index] === test.expected,
        ...grade(choices, index, test.expected),
        protected: test.protected,
        critical: !!test.critical,
        controls,
        selected: config.members[index],
        ...(proposed ? { flagged: flagged.map((i) => config.members[i]!) } : {}),
        candidates: choices.map((x, i) => fingerprint([config.members[i], x])),
      };
    },
    comparisons,
    alternatives: v => transferAlternatives(registry, v),
    qualify(rows, v, alternatives) {
      const unseen=alternatives?.unseen;
      const distinguished = !alternatives || (alternatives.strongest < rows.filter(r=>r.candidate).length &&
        !!unseen && unseen.strongest < unseen.candidate);
      if(rows.some(r=>r.controls?.planning)){
        if(!rows.every(r=>r.controls?.planning && r.candidate))return "planning_mismatch";
        return distinguished ? undefined : "transfer_not_distinguished";
      }
      const [single, independent, current, candidate, ...changes] = comparisons(rows, v);
      if (rows.some((r) => r.controls?.admitsExpected === false)) return "expected_answer_rejected";
      if (changes.some((c) => c.count >= candidate!.count)) return "joint_gain_not_demonstrated";
      if (candidate!.count <= Math.max(single!.count, independent!.count, current!.count))
        return "control_not_beaten";
      if (!distinguished) return "transfer_not_distinguished";
      if (rows.some((x) => !x.candidates || x.loss == null)) return "unattributed";
    },
  };
}
export const team: Plugin = {
  name: "team",
  requires: ["learning", "plan"],
  install(host) {
    const reg = host.service<Registry>("learning")!,
      work = host.service<WorkService>("work")!;
    installTeamWork(host, reg, work, roster, owner);
    const results = teamResults(host, reg, work, owner);
    const evaluation = new Evaluation(reg, harness(reg, results.activity));
    const release = evaluation.register(v => v.study ? reg.curator.replay.qualified(v) : undefined);
    host.tool(
      "keelbay_team_propose",
      "Submit an explicit team policy with pre-work facts, duties, handoffs, review, disagreement and refusal criteria. Transfer requires separately approved local mappings and comparisons.",
      proposal.extend({
        policy,
        reviewCheck: versionPin.optional(),
        transferFrom: versionPin.optional(),
      }),
      false,
      (_, i) => {
        requireThat(reg.runtime.enabled("team"), "capability_disabled");
        const base = i.assetId ? reg.revisionBase(i.assetId) : undefined;
        if (i.assetId) requireThat(base?.mode === "team" && !base.redacted, "member_set_changed");
        const current = base && reg.status(base) === "current" ? base : undefined;
        const transfer = i.transferFrom ? reg.pinned(i.transferFrom) : undefined;
        if (transfer) {
          requireThat(
            !i.parents?.length && (!base || current?.id === transfer.id),
            "independent_transfer_required",
            422,
          );
          requireThat(
            reg.transferable(transfer) &&
              reg.status(transfer) === "current" &&
              i.topic.toLowerCase() === transfer.topic.toLowerCase(),
            "transfer_unavailable",
          );
          requireThat(!transfer.reviewCheck || i.reviewCheck, "joint_transfer_required");
        }
        const proposed = i.policy;
        const members = proposed.members;
        requireThat(i.scope.kind === "room","invalid_team",422);
        requireThat(transfer || !proposed.alternatives,"independent_transfer_required",422);
        const localMatches = transfer ? validateTransfer(evaluation.training(i.grants),proposed,transfer) : undefined;
        if (base && !transfer)
          requireThat(fingerprint(policyOf(base).members) === fingerprint(members), "member_set_changed");
        const v = host.store.command(host.bus, (tx) => {
          const reviewCheck = i.reviewCheck ? reg.pinned(i.reviewCheck) : undefined;
          requireThat(!reviewCheck?.readers.some((r) => members.includes(r.id)), "reviewer_check_reaches_author", 422);
          const candidate = reg.propose(tx, "team", i, "team", JSON.stringify(proposed), {
            reviewCheck,
            transfer,
            localMatches,
          });
          if (transfer) {
            const sameReader = transfer.readers[0]?.id === candidate.readers[0]?.id;
            const sameRoom = transfer.scope.id === i.scope.id;
            requireThat(
              sameRoom && sameReader
                ? i.assetId === transfer.assetId && fingerprint(policyOf(transfer).members) !== fingerprint(members)
                : !i.assetId,
              "different_team_required",
              422,
            );
            requireThat(
              candidate.support.every((key) => !transfer.support.includes(key)),
              "source_training_overlap",
              422,
            );
          }
          requireThat(
            candidate.readers.length === 1 && !members.includes(candidate.readers[0]!.id),
            "independent_reviewer_required",
            422,
          );
          validatePolicy(proposed,candidate.readers[0]!.id);
          roster(reg, candidate);
          return candidate;
        });
        return reg.describe(v);
      },
      owner,
    );
    results.register();
    return release;
  },
};
