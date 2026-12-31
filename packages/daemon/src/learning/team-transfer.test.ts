import { comparisonPolicy, v1 } from "../../__tests__/fixtures/team-policy.js";
import type { Facts } from "../modules/learning/team-policy.js";
import { it, expect } from "vitest";
import {
  roomId, builder, reviewer, lead, scope, rt, call, get, def, grant, decide, restart, skill,
  individual, proposalCases, evaluate, report, runJob, counter, phone, bothFacts, adoptTeam, launch,
  pin, jointDecision, money, firstJoint, applyAgent, createAgent, follow,
} from "../../__tests__/fixtures/learning.js";

const adaptFixture = async (project = false, condition = "legacy kiosk") => {
  const a = await adoptTeam();
  const source = await get(a.v.id);
  const dest = rt.bus.createRoom({ id: "room_mobile", title: "New refunds", createdBy: "user" }).id;
  for (const member of ["p_lead", "p_builder", "p_reviewer"])
    await rt.bus.joinRoom({ conversationId: dest, participantId: member });
  const projectId = project ? (await call("project_set", { title: "Mobile", sources: [dest, roomId] })).id : undefined;
  const row = async (goal: string, second: boolean, protect = false, facts: Facts={}) => {
    const left = goal + "-A",
      right = goal + "-B";
    const record = {
      objective: "refund " + goal, facts,
      expected: second ? right : left,
      protected: protect,
      answers: { [builder]: [left, left], [reviewer]: [right, right] },
    };
    return grant(await def(JSON.stringify(record)), lead, true, { projectId });
  };
  const conditions=condition==="legacy"?[]:condition==="legacy kiosk"?[counter]:[counter,phone];
  const context=Object.assign({},v1,...conditions);
  const training = [
    await row(condition + " one", true,false,context),
    await row(condition + " two", true,false,context),
    await row("modern web", false),
  ];
  const tests = async (prefix: string, regression = false) => [
    await row(prefix + " current", false, true),
    await row(prefix + " legacy tablet", !regression, regression,v1),
    await row(prefix + " kiosk", false,false,counter),
    await row(prefix + " legacy desktop", true,false,v1),
  ];
  const input = { scope: { kind: "room", id: dest }, topic: "refund", grants: training };
  const adapt = { ...input, policy: comparisonPolicy([builder,reviewer],lead,v1,conditions), transferFrom: pin(source) };
  return { source, a, dest, projectId, input, adapt, tests, row };
};
it("Team migration: adapts an ambiguous condition to new authors without importing a winner, samples or grants", async () => {
  const { a, source, input, adapt, tests } = await adaptFixture();
  await expect(call("team_propose", input)).rejects.toThrow();
  const v = await call("team_propose", adapt);
  expect(v.transferFrom).toBe(source.id);
  expect(v.localMatches).toBe(2);
  expect(JSON.parse(v.content)).toEqual(adapt.policy);
  expect(v.grants).not.toContain(source.grants[0]);
  await expect(decide(v.id)).rejects.toThrow("unqualified_candidate");
  const fresh = await tests("independent");
  await evaluate(v, fresh, "team");
  await runJob(4);
  const result = await report(v, "team");
  expect(result.status).toBe("passed");
  expect(result.comparisons.slice(0, 4).map((c: any) => c.count)).toEqual([2, 2, 2, 4]);
  expect(result.alternativeComparison).toEqual({ rules: 1, strongest: 1, tied: 0, ahead: 0, unseen:{cases:3,strongest:0,candidate:3} });
  await decide(v.id);
  await rt.bus.leaveRoom({ conversationId: roomId, participantId: "p_builder" });
  expect((await get(source.id)).active).toBe(false);
  expect((await get(v.id)).active).toBe(true);
  restart();
  expect((await get(v.id)).active).toBe(true);
  expect(await call("asset_impact", { type: "grant", id: a.cases[0] })).toContain(v.id);
  await call("context_revoke", { grantId: a.cases[0] });
  expect((await get(v.id)).active).toBe(false);
  expect((await get(v.id)).content).toBeUndefined();
});
it.each([
  ["legacy kiosk tablet", 2, 1], // kiosk remains indistinguishable
  ["legacy kiosk handset", 2, 2], // both alternatives match all answers
] as const)("Team migration: do not adopt a perfect score tied with a local alternative (%s)", async (goal, n, tied) => {
  const { source, adapt, row } = await adaptFixture(false, "legacy kiosk handset");
  const v = await call("team_propose", { ...adapt, grants: [...adapt.grants].reverse() });
  expect(v.localMatches).toBe(n + 1);
  const cases = [await row("guard", false, true), await row("stable", false),
    await row(goal + " deposit", true,false,tied===1?bothFacts:{...bothFacts,...phone}), await row(goal + " withdrawal", true,false,tied===1?bothFacts:{...bothFacts,...phone})];
  await evaluate(v, cases, "team");
  await runJob(2);
  const pending = await report(v, "team");
  expect(pending.inputContract).toBe("team-contrast/v2");
  expect(pending.alternativesHash).toBeUndefined();
  expect(pending.alternativeComparison).toBeUndefined();
  restart();
  await runJob(2);
  const final = await report(v, "team");
  expect(final).toMatchObject({
    status: "failed", reason: "transfer_not_distinguished",
    summary: { candidate: 4, baseline: 2 },
    alternativeComparison: { rules: n, strongest: 4, tied, ahead: 0 },
  });
  expect(JSON.stringify(final)).not.toContain("handset");
  expect(JSON.stringify(final)).not.toContain("kiosk");
  await expect(decide(v.id)).rejects.toThrow("unqualified_candidate");
  expect((await get(source.id)).active).toBe(true);
  expect(rt.bus.deliveries).toHaveLength(0);
});
it("Team migration: a local alternative can win despite gains over every member and the original team", async () => {
  const { adapt, row } = await adaptFixture();
  const v = await call("team_propose", adapt);
  await evaluate(v, [await row("guard", false, true), await row("known", false),
    await row("legacy kiosk debit", true,false,bothFacts), await row("legacy kiosk credit", true,false,bothFacts), await row("kiosk only", true,false,counter)], "team");
  await runJob(5);
  expect(await report(v, "team")).toMatchObject({
    status: "failed", reason: "transfer_not_distinguished", summary: { candidate: 4, baseline: 2 },
    alternativeComparison: { rules: 1, strongest: 5, tied: 0, ahead: 1 },
  });
  await expect(decide(v.id)).rejects.toThrow("unqualified_candidate");
});
it("Team migration: compare whole rules, never a different best alternative per case", async () => {
  const { adapt, row, a } = await adaptFixture(false, "legacy kiosk handset");
  const v = await call("team_propose", adapt);
  await evaluate(v, [await row("guard", false, true), await row("other", false),
    await row("legacy kiosk debit", true,false,bothFacts), await row("legacy handset credit", true,false,{...v1,...phone})], "team");
  await runJob(4);
  expect(await report(v, "team")).toMatchObject({
    status: "passed", alternativeComparison: { rules: 2, strongest: 3, tied: 0, ahead: 0 },
  });
  await decide(v.id);
  restart();
  expect((await get(v.id)).active).toBe(true);
  await call("context_revoke", { grantId: a.cases[0] });
  expect(await report(v, "team")).toEqual({ version: v.id, status: "invalidated" });
});
it("Team migration: a unique local explanation needs no alternative score", async () => {
  const { adapt, tests } = await adaptFixture(false, "legacy");
  const v = await call("team_propose", adapt);
  expect(v.localMatches).toBe(1);
  await evaluate(v, await tests("unique"), "team");
  await runJob(4);
  const result = await report(v, "team");
  expect(result.status).toBe("passed");
  expect(result.inputContract).toBe("json-source/v1");
  expect(result.alternativeComparison).toBeUndefined();
  await decide(v.id);
});
it("Team migration: a protected loss cannot be adopted, and the source remains qualified", async () => {
  const { source, adapt, tests } = await adaptFixture();
  await expect(call("team_propose", { ...adapt, transferFrom: { ...pin(source), hash: "wrong" } })).rejects.toThrow(
    "stale_revision",
  );
  await expect(call("team_propose", { ...adapt, parents: [source.id] })).rejects.toThrow("independent_transfer_required");
  const v = await call("team_propose", adapt);
  await evaluate(v, await tests("protected", true), "team");
  await runJob(4);
  expect(await report(v, "team")).toMatchObject({ status: "failed", reason: "protected_or_critical_failure" });
  await expect(decide(v.id)).rejects.toThrow("unqualified_candidate");
  const repeat = await call("team_propose", {
    ...adapt,
    grants: adapt.grants.slice().reverse(),
    expiresAt: new Date(Date.now() + 60000).toISOString(),
  });
  await expect(evaluate(repeat, await tests("replacement"), "team")).rejects.toThrow("protected_case_missing");
  expect((await get(source.id)).active).toBe(true);
});
it("Team migration: target project removal cuts the destination only, and relinking cannot revive it", async () => {
  const { projectId, dest, source, adapt, tests } = await adaptFixture(true);
  const v = await call("team_propose", adapt);
  expect(v.teamProject.id).toBe(projectId);
  await evaluate(v, await tests("project"), "team");
  await runJob(4);
  await decide(v.id);
  expect((await get(v.id)).active).toBe(true);
  const launch={version:v.id,facts:v1,objective:"Review after rename",autoDispatch:false};
  const before=await call("team_preview",launch);
  expect(before.project).toEqual({id:projectId,revision:1});
  const project = { title: "Mobile", projectId };
  await call("project_set", { ...project, title: "Renamed", sources: [dest, roomId], expectedRevision: 1 });
  expect((await get(v.id)).active).toBe(true);
  const after=await call("team_preview",launch);
  expect(after.project).toEqual({id:projectId,revision:2});
  await expect(call("team_preview",{...launch,project:before.project})).rejects.toThrow("project_binding_changed");
  await expect(call("team_start",{...launch,preview:before.preview,idempotencyKey:"old-project"})).rejects.toThrow("preview_changed");
  await call("project_set", { ...project, sources: [roomId], expectedRevision: 2 });
  expect((await get(v.id)).active).toBe(false);
  await call("project_set", { ...project, sources: [roomId, dest], expectedRevision: 3 });
  expect((await get(v.id)).active).toBe(false);
  expect((await get(source.id)).active).toBe(true);
});
it("Team migration: two sessions for one long-lived agent do not count as independent reviewers", async () => {
  const { source, adapt } = await adaptFixture();
  const a = await createAgent();
  await applyAgent(follow(a));
  expect((await get(source.id)).active).toBe(false);
  await expect(call("team_propose", adapt)).rejects.toThrow("independent_agents_required");
  restart(["communication", "context", "work", "plan", "learning", "individual", "team"]);
  expect((await get(source.id)).active).toBe(false);
  await expect(call("team_propose", adapt)).rejects.toThrow("independent_agents_required");
});

it("Team migration: a joint source needs a distinct local check. Its authorization and undo cover both versions", async () => {
  const src = await firstJoint();
  await evaluate(src.team, src.examples, "team");
  await runJob(4);
  await jointDecision(src.team);
  const source = await get(src.team.id);
  const id = rt.bus.createRoom({ id: "room_next", title: "Next", createdBy: "user" }).id;
  const next = { kind: "room", id };
  for (const participantId of ["p_lead", "p_builder", "p_reviewer"])
    await rt.bus.joinRoom({ conversationId: id, participantId });
  const row = async (name: string, left: string, right: string, best = false, protect = false, facts:Facts={}) =>
    grant(
      await def(
        JSON.stringify({
          objective: "refund " + name, facts,
          expected: best ? right : left,
          protected: protect,
          answers: { [builder]: [left, left], [reviewer]: [right, right] },
        }),
      ),
      lead,
    );
  const training = [
    await row("legacy desk first", money("38.10"), money("83.10"), true,false,bothFacts),
    await row("legacy desk second", money("23.50"), money("32.50"), true,false,bothFacts),
    await row("web platform", money("99.00"), money("77.00")),
  ];
  const proposed = { scope: next, topic: "refund", grants: training, policy:comparisonPolicy([builder,reviewer],lead,v1,[counter]), transferFrom: pin(source) };
  await expect(call("team_propose", proposed)).rejects.toThrow("joint_transfer_required");
  const check = await individual([await grant(await def("Validate cash and currency on the new client"), lead)], {
    scope: next,
    skill: skill(true),
  });
  await evaluate(check, await proposalCases(lead, 52));
  await runJob(3);
  const pair = await call("team_propose", { ...proposed, reviewCheck: pin(check) });
  const tests = [
    await row("modern protective", money("95.10"), money("80.20"), false, true),
    await row("legacy old client", money("83.10"), money("23.40"), true,false,v1),
    await row("desk currency", money("26.10", false), money("26.10"), true,false,counter),
    await row("legacy document", money("71.00"), money("71.00", false),false,false,v1),
  ];
  await evaluate(pair, tests, "team");
  await runJob(4);
  const results = await report(pair, "team");
  expect(results.comparisons.map((i: any) => i.count)).toEqual([2, 2, 2, 4, 2, 3]);
  // The alternate route must see the same two disqualifications.
  expect(results.alternativeComparison).toMatchObject({ rules: 1, strongest: 3, tied: 0, ahead: 0 });
  await jointDecision(pair);
  const verify = async (enabled: boolean) => {
    for (const v of [check, pair]) expect((await get(v.id)).active).toBe(enabled);
  };
  await verify(true);
  await jointDecision(await get(pair.id), "undo");
  await verify(false);
  expect((await get(source.id)).active).toBe(true);
  await jointDecision(await get(pair.id), "rollback");
  await verify(true);
  await jointDecision(await get(source.id), "undo");
  await verify(false);
  await jointDecision(await get(source.id), "rollback");
  await verify(true);
  await call("context_revoke", { grantId: src.cases[0] });
  restart();
  await verify(false);
  expect((await get(source.id)).active).toBe(false);
});
it("Team migration: same room, new author, same reviewer. Old evidence is admissible, the old roster cannot run", async () => {
  const { v: old } = await adoptTeam();
  const extra = "s_writer";
  rt.bus.registerSession({
    session: { ...rt.bus.sessions.get(lead)!, id: extra, alias: "writer", nativeIdentity: "independent-author" },
    participantId: "p_writer",
  });
  await rt.bus.joinRoom({ conversationId: roomId, participantId: "p_writer" });
  await rt.bus.leaveRoom({ conversationId: roomId, participantId: "p_lead" });
  const current = await get(old.id);
  expect(current.active).toBe(false);
  expect(current.transferable).toBe(true);
  const row = async (name: string, best = false, protect = false, facts:Facts={}) =>
    grant(
      await def(
        JSON.stringify({
          objective: "refund " + name, facts,
          expected: best ? "right" : "left",
          protected: protect,
          answers: { [builder]: ["left", "left"], [extra]: ["right", "right"] },
        }),
      ),
      reviewer,
    );
  const grants = [
    await row("legacy iphone debit", true,false,{...v1,...phone}),
    await row("legacy iphone credit", true,false,{...v1,...phone}),
    await row("modern app"),
  ];
  const v = await call("team_propose", {
    scope,
    topic: "refund",
    grants,
    assetId: current.assetId,
    expectedRevision: current.revision,
    policy:comparisonPolicy([builder,extra],reviewer,v1,[phone]),
    transferFrom: pin(current),
  });
  const cases = [
    await row("new control", false, true),
    await row("iphone standard",false,false,phone),
    await row("legacy pro", true,false,v1),
    await row("legacy light", true,false,v1),
  ];
  await evaluate(v, cases, "team");
  await runJob(4);
  await decide(v.id);
  expect((await get(v.id)).active).toBe(true);
  expect((await get(old.id)).status).toBe("retired");
  await expect(launch(old)).rejects.toThrow("team_unavailable");
  await launch(v);
});
it("Team migration: source validation cannot be supplied again as an independent target case", async () => {
  const { adapt, tests } = await adaptFixture();
  const v = await call("team_propose", adapt);
  const repeat = await grant(
    await def(
      JSON.stringify({
        objective: "refund v2",
        expected: "1",
        protected: true,
        answers: { [builder]: ["1", "1"], [reviewer]: ["0", "0"] },
      }),
    ),
    lead,
  );
  const cases = await tests("local");
  await expect(evaluate(v, [repeat, ...cases], "team")).rejects.toThrow("source_evaluation_overlap");
});
