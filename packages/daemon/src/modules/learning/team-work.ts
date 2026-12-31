import { z } from "zod";
import { type Host, flaggedRefs, id, key, requireThat } from "../host.js";
import { type Work, type Rules } from "../model.js";
import { planEdges } from "../plan.js";
import type { WorkService } from "../work.js";
import type { IndividualChecks } from "./individual.js";
import type { Registry } from "./registry.js";
import {
  acceptedChoices, reviewId, selection, validateChoice,
} from "./team-selection.js";

import { inputSchema, preview, teamMethods, toolAccess, type Roster } from "./team-plan.js";
import { policyOf, type TeamData } from "./team-policy.js";
const data = (w: Work) => w.rule!.data as TeamData;

function selectionInstruction(withheld: boolean, required: boolean) {
  return [
    required
      ? "Assess each answer in refs independently. Include candidateReviews in work_submit."
      : "Verify every candidate first.",
    ...(withheld ? [] : ["A routing match or tie break is no evidence of correctness."]),
    required
      ? "Select an eligible answer ref, or none. Do not choose a flawed answer just because it ranks first."
      : "Select a current original ref, or none if no answer is suitable.",
    withheld ? "Explain your independent verification in rationale." :
      "Explain your independent verification in rationale, then compare it with the recommendation, including none.",
    "Declare the team version in usedResources if you considered its guidance" + (withheld
      ? "."
      : ", even when you disagree."),
    "Declare a check separately if you used it.",
  ].join(" ");
}

const contractVersion = 7;
const comparison = (w: Work) => (data(w).contract?.mode ?? "compare") === "compare";
function rulesFor(host: Host, reg: Registry, roster: Roster): Rules {
  const plan = host.service<Rules>("plan")!;
  return {
    ...plan,
    versions: [contractVersion],
    exactInputRefs: (s) => s.id === reviewId,
    resourceRefs: w => [data(w).version],
    selectsOriginal: (w,s) => s.id===reviewId && comparison(w),
    candidateReview: (w, s) => s.id === reviewId && !!data(w).requireCandidateReview,
    changeRequests: plan.changeRequests,
    choices: acceptedChoices,
    reassignable: false,
    available(w) {
      // All steps share one frozen roster. Recheck on the next tool call,
      // including after a policy or binding change. Writes have no read frame.
      const input = data(w);
      return host.checkOnce(input, () => {
        const v = reg.version(input.version);
        toolAccess(reg,input.contract);
        if (v) teamMethods(reg,v);
        return !!v && v.hash === input.hash && reg.usable(v) && input.roster === roster(reg, v);
      });
    },
    guidance(w, a) {
      if (a.stepId !== reviewId) return;
      const v = reg.version(data(w).version)!;
      const c=data(w).contract;
      if (!comparison(w)) {
        const nonCmpGuide = {
          kind:"team",module:"team",version:v.id,topic:v.topic,hash:v.hash,
          content:JSON.stringify({
            mode:c!.mode,handoff:c!.handoff,disagreement:c!.disagreement,refuse:c!.refuse,
            ...(v.reviewCheck
              ? {
                  reviewCheck: v.reviewCheck,
                  notice: "Apply the linked reviewCheck practice when verifying the assembled draft against all bound contributions and originals.",
                }
              : {}),
          }),
          readWith:"keelbay_work_open" as const,refs:a.inputs.map(i=>i.ref),
        };
        if (!v.reviewCheck) return [nonCmpGuide];
        const check = reg.recall.individualCheck(
          { actor: a.assignee.sessionId, roomId: w.roomId, query: "" },
          v.reviewCheck,
        );
        requireThat(check, "joint_check_unavailable");
        return [nonCmpGuide, check];
      }
      const withheld = !!data(w).withholdRecommendation;
      const hasMechanicalCheck = Boolean(
        v.reviewCheck && reg.host.service<IndividualChecks>("individual")?.hasVerifier(v.reviewCheck),
      );
      const { originals, recommended, basis, flagged } = selection(reg, v, w, a);
      const hasSources = a.inputs.length > originals.length;
      const teamGuide = {
        [flaggedRefs]: flagged,
        kind: "team",
        module: "team",
        version: v.id,
        topic: v.topic,
        hash: v.hash,
        content: JSON.stringify({
          ...(withheld ? {} : { recommended, basis }),
          ...(c && { handoff:c.handoff,disagreement:c.disagreement,refuse:c.refuse }),
          ...(hasSources ? {
            sources: "Verify answers against the shared work inputs. Only the answer refs listed by this method are candidates. Read and declare all bound inputs.",
          } : {}),
          ...(v.reviewCheck
            ? hasMechanicalCheck
              ? {
                  reviewCheck: v.reviewCheck,
                  flagged,
                  notice:
                    "Flags are preliminary. To verify each issue call keelbay_individual_review for every " +
                    (hasSources ? "candidate in refs" : "original") +
                    ", using reviewCheck as version, each original ref as inputRef, and this workId and attemptId. Verify the substance independently.",
                }
              : {
                  reviewCheck: v.reviewCheck,
                  notice:
                    "Apply the linked behavioral reviewCheck practice rubric (supplied alongside this guidance) independently to every " +
                    (hasSources ? "candidate in refs" : "original") +
                    " against all bound inputs. Do not call keelbay_individual_review because this reviewCheck has no mechanical format verifier.",
                }
            : {}),
          output: selectionInstruction(withheld, !!data(w).requireCandidateReview),
        }),
        readWith: "keelbay_work_open" as const,
        refs: originals.map((i) => i.ref),
      };
      if (!v.reviewCheck) return [teamGuide];
      const check = reg.recall.individualCheck(
        { actor: a.assignee.sessionId, roomId: w.roomId, query: "" },
        v.reviewCheck,
      );
      requireThat(check, "joint_check_unavailable");
      return [teamGuide, check];
    },
    validateResult(w, a, items) {
      requireThat(
        items.every((item) => item.kind === "text"),
        "text_required",
        422,
      );
      if (a.stepId === reviewId && comparison(w)) {
        const v = reg.version(data(w).version)!;
        validateChoice(policyOf(v), a, items.find(i => i.name === "selection")?.text, !!data(w).requireCandidateReview);
      }
    },
  };
}

export function installTeamWork(
  host: Host, reg: Registry, work: WorkService, roster: Roster, owner: (actor: string) => boolean,
) {
  host.provide(rulesFor(host, reg, roster));
  const canPlan = (actor: string) => owner(actor) || host.canDelegate(actor);
  host.tool(
    "keelbay_team_policies",
    "Discover active, authorized Team Policies for a room so an owner or delegated Coordinator can inspect pre-work routing facts, member rosters and contracts before compiling a plan.",
    z.strictObject({ roomId: id }),
    true,
    (actor, { roomId }) => {
      requireThat(host.bus.conversations.get(roomId)?.kind === "room", "unavailable", 404);
      if (actor !== "user") {
        requireThat(Boolean(host.grant(roomId, actor)?.delegate), "purpose_denied", 403);
      }
      const policies = [];
      for (const v of reg.allVersions()) {
        if (v.mode !== "team" || v.redacted) continue;
        if (v.scope.kind !== "room" || v.scope.id !== roomId) continue;
        if (reg.status(v) !== "current" || !reg.usable(v)) continue;
        if (actor !== "user" && !v.readers.some((r) => r.id === actor)) continue;
        if (actor !== "user" && v.teamProject && !reg.canRead(v, actor, { roomId, projectId: v.teamProject.id }))
          continue;
        const cfg = policyOf(v);
        policies.push({
          assetId: v.assetId,
          version: v.id,
          hash: v.hash,
          topic: v.topic,
          roomId,
          members: cfg.members,
          reviewer: v.readers[0]?.id,
          ...(v.teamProject ? { teamProject: v.teamProject } : {}),
          ...(v.reviewCheck ? { reviewCheck: v.reviewCheck } : {}),
          contracts: cfg.contracts.map((c) => ({
            when: c.when,
            mode: c.mode,
            review: c.review,
            primary: c.primary,
            duties: c.duties.map((d) => ({ member: d.member, originals: d.originals, tools: d.tools })),
          })),
        });
      }
      return { roomId, policies };
    },
    canPlan,
  );
  host.tool(
    "keelbay_team_preview",
    "Compile the contract from explicit facts before dispatch. Check each participant against their assigned originals, approval and tool requirements.",
    inputSchema,
    true,
    (actor, i) => preview(reg, work, i, roster, false, actor),
    canPlan,
  );
  host.tool(
    "keelbay_team_start",
    "Start the exact reviewed solo, parallel, serial or comparison plan. Revalidates approvals, member capabilities and the preview digest.",
    inputSchema.extend({ preview: id, idempotencyKey: key }),
    false,
    (actor, { preview: stamp, idempotencyKey, ...i }) => {
      const current = preview(reg, work, i, roster, true, actor);
      requireThat(stamp === current.preview, "preview_changed");
      const edges = planEdges(current.steps);
      const specs = current.steps.map((s) => {
        if (!("inputs" in s)) return s;
        const { inputs, ...spec } = s;
        return spec;
      });
      const { hash, roster: rosterHash, roomId, version, objective, autoDispatch, completionPolicy } = current;
      const reviewMode = {
        ...(current.withholdRecommendation ? { withholdRecommendation: true as const } : {}),
        ...(current.requireCandidateReview ? { requireCandidateReview: true as const } : {}),
      };
      return work.define(
        actor,
        "team_start",
        {
          roomId,
          project: current.project,
          objective,
          idempotencyKey,
          version,
          autoDispatch,
          ...(completionPolicy !== undefined ? { completionPolicy } : {}),
          preview: stamp,
          ...reviewMode,
        },
        {
          objective,
          specs,
          completionPolicy,
          explicitAutoDispatch: i.autoDispatch === true,
          rule: {
            module: "team",
            version: contractVersion,
            data: {
              edges,
              autoDispatch,
              version,
              hash,
              roster: rosterHash,
              facts:current.facts,
              contract:current.contract,
              ...reviewMode,
            },
          },
        },
      );
    },
    canPlan,
  );
}
