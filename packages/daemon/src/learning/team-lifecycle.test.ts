import { v1 } from "../../__tests__/fixtures/team-policy.js";
import { it, expect } from "vitest";
import {
  roomId, builder, reviewer, lead, rt, call, overview, configure, get, def, grant, propose, decide,
  restart, individual, proposalCases, evaluate, report, runJob, teamPlan, teamProposal,
  teamCase, teamCases, adoptTeam, launch, pin,
} from "../../__tests__/fixtures/learning.js";

it("allows reversible first team adoption only under a fresh owner decision and live authority", async () => {
  const { v, cases } = await adoptTeam();
  const undo = { ...pin(await get(v.id)), action: "undo", reason: "Review the loss" };
  await expect(call("asset_decide", undo, reviewer)).rejects.toThrow("purpose_denied");
  await call("asset_decide", undo);
  await expect(call("asset_decide", undo)).rejects.toThrow("stale_revision");
  restart();
  expect(await get(v.id)).toMatchObject({ active: false, status: "retired" });
  await expect(launch(v)).rejects.toThrow("team_unavailable");
  await decide(v.id, "rollback");
  expect((await get(v.id)).active).toBe(true);
  await decide(v.id, "undo");
  await call("context_revoke", { grantId: cases[0] });
  await expect(decide(v.id, "rollback")).rejects.toThrow("unqualified_candidate");
  expect((await get(v.id)).active).toBe(false);
  expect(rt.bus.deliveries).toHaveLength(0);
});
it("A12: no grade for missing authority, no promotion for unequal budgets, duplicate roots or a tie with the strongest actor", async () => {
  await configure({ enabled: ["team"], dailySteps: 24 });
  await expect(teamProposal(teamPlan, lead)).rejects.toThrow("independent_reviewer_required");
  const v = await teamProposal();
  const cases = await teamCases();
  const bad = await teamCase("legacy refund wrong", undefined, ["X", "X"], ["Y", "Y"],false,v1);
  await expect(evaluate(v, [...cases, bad], "team")).rejects.toThrow("independent_score_required");
  const uneven = await teamCase("legacy refund tests", "Y", ["X", "X"], ["Y", "Y", "Y"],false,v1);
  await expect(evaluate(v, [...cases, uneven], "team")).rejects.toThrow("equal_attempt_budget_required");
  await expect(evaluate(v, [...cases, cases[0]!], "team")).rejects.toThrow("duplicate_evaluation_root");
  const strong = await teamCase("refund v2 same", "1", ["1", "1"], ["1", "1"], true);
  await evaluate(v, [strong, cases[1]!, cases[2]!], "team");
  await runJob(3);
  expect(await report(v, "team")).toMatchObject({ status: "failed", reason: "control_not_beaten" });
  await expect(decide(v.id)).rejects.toThrow("unqualified_candidate");
  expect((await overview()).versions).toHaveLength(1);
  expect(rt.bus.deliveries).toHaveLength(0);
});
it("group qualification cannot survive a skill change, room rejoin or disabled module while work is queued", async () => {
  const { v } = await adoptTeam();
  await rt.bus.reportExecution(lead, "running");
  const workId = await launch(v);
  expect(rt.bus.deliveries.find((d) => d.recipientSessionId === lead)?.state).toBe("queued");
  rt.modules.remove("team");
  await rt.bus.markSessionReady(lead);
  expect(rt.bus.deliveries.find((d) => d.recipientSessionId === lead)?.state).toBe("held");
  expect((await call("work_get", { workId })).state).toBe("module_unavailable");
  restart();
  // split rosterHash contract: adopting an UNRELATED personal skill for a member
  // MUST NOT invalidate active Team Policies (zero personal-asset avalanche / zero cycle).
  const g = await grant(await def("Rules must check cents"));
  const skill = await individual([g]);
  await evaluate(skill, await proposalCases());
  await runJob(3);
  await decide(skill.id);
  expect((await report(v, "team")).status).toBe("passed");
  expect((await get(v.id)).active).toBe(true);
  await decide(skill.id, "withdraw");
  expect((await get(v.id)).active).toBe(true);
  // Hard membership change (room leave + rejoin) still immediately invalidates the Team Policy!
  await rt.bus.leaveRoom({ conversationId: roomId, participantId: "p_builder" });
  await rt.bus.joinRoom({ conversationId: roomId, participantId: "p_builder" });
  expect((await get(v.id)).active).toBe(false);
});
it("A12: rerunning a candidate with identical text still changes the choice reference; scores are immutable, private and attempt-bound", async () => {
  const { v } = await adoptTeam();
  const workId = await launch(v);
  const getStep = async (actor: string) => (await call("work_get", { workId }, actor)).steps[0];
  const answer = async (actor: string, value: string) => {
    const s = await getStep(actor);
    await call(
      "work_submit",
      { workId, attemptId: s.current, idempotencyKey: s.current, items: [{ name: "answer", text: value }] },
      actor,
    );
    return s.current;
  };
  const first = await answer(builder, "10.02");
  await answer(lead, "1002");
  const review = async (index: number) => {
    const s = await getStep(reviewer);
    const candidates = s.attempt.inputs.map((i: any) => i.ref);
    const args = { workId, attemptId: s.current, candidates };
    await call(
      "work_submit",
      {
        workId,
        attemptId: s.current,
        idempotencyKey: s.current,
        consumed: candidates,
        items: [
          { name: "selection", text: candidates[index] },
          { name: "rationale", text: "checked independently" },
        ],
        usedResources: [v.id],
      },
      reviewer,
    );
    return args;
  };
  const a = await review(0);
  await expect(call("team_outcome", a, lead)).rejects.toThrow("purpose_denied");
  expect(await call("team_outcome", a)).toMatchObject({ status: "unknown", selected: a.candidates[0], loss: null });
  const result = await call("team_score", { ...a, expected: "1002" });
  expect(result).toMatchObject({ best: 1, loss: 1, recommendationLoss: 0, candidate: false, version: v.id });
  restart();
  expect(await call("team_outcome", a)).toEqual(result);
  expect(await call("team_score", { ...a, expected: "1002" })).toEqual(result);
  await expect(call("team_score", { ...a, expected: "10.02" })).rejects.toThrow("score_already_recorded");
  expect((await report(v, "team")).activity).toMatchObject({
    reviewed: 1,
    scored: 1,
    overturned: 1,
    acceptedScored: 0,
  });
  await call("work_dispatch", {
    workId,
    expectedRevision: 1,
    idempotencyKey: "redo",
    stepId: "independent1",
    retryOf: first,
    reason: "recompute independently",
  });
  expect(await call("team_outcome", a)).toEqual({ status: "unknown", loss: null });
  await answer(builder, "10.02");
  expect(await call("team_outcome", a)).toEqual({ status: "unknown", loss: null });
  expect((await report(v, "team")).activity).toMatchObject({ reviewed: 0, scored: 0, recent: [] });
  expect((await report(v, "team")).activity.comparison).toBeUndefined();
  const b = await review(1);
  expect(b.candidates[0]).not.toBe(a.candidates[0]);
  expect(b.attemptId).not.toBe(a.attemptId);
  expect(await call("team_score", { ...b, expected: "no match" })).toMatchObject({
    best: 0,
    loss: 0,
    candidate: false,
  });
  expect((await report(v, "team")).activity).toMatchObject({
    reviewed: 1,
    scored: 1,
    withMatch: 0,
    missed: 0,
    overturned: 0,
    recent: [{ attemptId: b.attemptId, result: "no_match" }],
  });
});
it("roster cannot depend on itself through any member asset, directly or through Memory", async () => {
  const { v } = await adoptTeam();
  const g = await grant(await def("member-specific check"), reviewer);
  await expect(individual([g], { parents: [v.id] })).rejects.toThrow("cyclic_team_dependency");
  await configure({ enabled: ["memory", "individual", "team"] });
  const m = await propose([g], { parents: [v.id] });
  await decide(m.id);
  await expect(individual([g], { parents: [m.id] })).rejects.toThrow("cyclic_team_dependency");
  expect((await get(v.id)).active).toBe(true);
  expect((await overview()).versions).toHaveLength(2);
  const args = { version: v.id, objective: "refund", autoDispatch: false };
  await expect(call("team_preview", { ...args, approveResults: [builder] })).rejects.toThrow(
    "native_result_not_authorized",
  );
  const p = await call("team_preview", args);
  expect(p.steps.every((s: any) => !s.approveResult)).toBe(true);
  const manual = await call("team_start", { ...args, preview: p.preview, idempotencyKey: "manual" });
  expect(rt.bus.deliveries).toHaveLength(0);
  await expect(
    call("plan_set", {
      roomId,
      objective: "replace",
      workId: manual.workId,
      expectedRevision: 1,
      autoDispatch: true,
      idempotencyKey: "evade",
      steps: [{ id: "review", title: "evade", assignee: builder, produces: ["answer"], effect: "local" }],
    }),
  ).rejects.toThrow("different_plan_owner");
  expect(rt.bus.deliveries).toHaveLength(0);
});

it("automatic supply respects every recipient of a bound output but excludes unrelated branches from the audience", async () => {
  await configure();
  const privateGrant = await grant(await def("A private correction"), builder);
  const personal = await propose([privateGrant], { topic: "refund internal" });
  await decide(personal.id);
  const sharedRecord = await def("Version 2 uses yuan");
  const shared = await propose([
    await grant(sharedRecord, builder),
    await grant(sharedRecord, lead),
    await grant(sharedRecord, reviewer),
  ]);
  await decide(shared.id);
  const partial = await def("Not for reviewer");
  const other = await propose([await grant(partial, builder), await grant(partial, lead)], { topic: "internal audit" });
  await decide(other.id);
  const step = (id: string, assignee: string, parent?: string) => ({
    id,
    assignee,
    effect: "local",
    title: "refund internal audit",
    produces: ["value"],
    inputs: parent ? [{ stepId: parent, item: "value" }] : [],
  });
  const { workId } = await call("plan_set", {
    roomId,
    objective: "refund view",
    autoDispatch: true,
    idempotencyKey: "scope",
    steps: [
      step("one", builder),
      step("two", lead, "one"),
      step("three", reviewer, "two"),
      { ...step("four", builder), dependsOn: ["three"] },
    ],
  });
  for (const actor of [builder, lead, reviewer]) {
    const active = (await call("work_get", { workId }, actor)).steps.find((s: any) => s.submission);
    expect(active.resources.map((s: any) => s.version)).toEqual([shared.id]);
    await call(
      "work_submit",
      {
        workId,
        attemptId: active.current,
        items: [{ name: "value", text: "1.00" }],
        consumed: active.attempt.inputs.map((i: any) => i.ref),
        usedResources: [shared.id],
        idempotencyKey: active.current,
      },
      actor,
    );
  }
  const last = (await call("work_get", { workId }, builder)).steps.find((s: any) => s.submission);
  expect(last.id).toBe("four");
  expect(last.resources.map((s: any) => s.version).sort()).toEqual([personal.id, shared.id, other.id].sort());
});
