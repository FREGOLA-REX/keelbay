import { comparison as makeContract, v1 } from "../../__tests__/fixtures/team-policy.js";
import type { Facts } from "../modules/learning/team-policy.js";
import { it, expect } from "vitest";
import {
  nextId, roomId, builder, reviewer, lead, rt, call, get, decide, restart, evaluate, report,
  runJob, teamPlan, phone, teamProposal, teamCase, adoptTeam, reviewedRoot,
} from "../../__tests__/fixtures/learning.js";

it("compares absolute eligibility independently of ties, abstention and owner acceptance on ordinary teams", async () => {
  const { v } = await adoptTeam();
  const run = reviewedRoot(v);
  for (const index of [0, -1]) {
    const key = await run(index);
    const marks = key.candidates.map((ref, i) => ({ ref, points: 90, eligible: i === 1 }));
    const score = await call("team_score", { ...key, assessment: { criterion: "Fit", marks } });
    expect(score.loss).toBe(index < 0 ? null : 0);
    expect(score.decision).toBe(index < 0 ? "declinedWithEligible" : "selectedIneligible");
  }
  const stats = (await report(v, "team")).activity;
  expect(stats.ratings).toMatchObject({
    accepted: 2, belowBest: 0, decisions: { selectedIneligible: 1, declinedWithEligible: 1 },
    recommendations: { eligible: 2, ineligible: 0, missedEligible: 2 },
  });
  expect(stats.ratings.judgments).toBeUndefined();
  expect(stats.scored).toBe(0);
});

it("separates withheld recommendations on the same goal across restarts and loss of support", async () => {
  await rt.bus.updateRoomPolicy({ conversationId: roomId, agentMessagesPerMinute: 40, maxAutoRounds: 10 });
  const { v, cases } = await adoptTeam();
  const plain = { facts:v1, objective: "Refund LEGACY held out", autoDispatch: true, version: v.id };
  const hidden = { ...plain, withholdRecommendation: true };
  const normal = await call("team_preview", plain);
  const preview = await call("team_preview", hidden);
  expect(normal.contract).toEqual(teamPlan.contracts[0]);
  expect(preview.contract).toEqual(normal.contract);
  expect(preview.steps).toEqual(normal.steps);
  expect(preview.preview).not.toBe(normal.preview);
  expect((await call("team_preview", { ...plain, withholdRecommendation: false })).preview).toBe(normal.preview);
  for (const [input, stamp] of [[plain, preview.preview], [hidden, normal.preview]] as const)
    await expect(call("team_start", { ...input, preview: stamp, idempotencyKey: "stale" })).rejects.toThrow("preview_changed");
  expect(rt.bus.deliveries).toHaveLength(0);
  const run = reviewedRoot(v);
  const one = await run(0, "10.02", true, "1002", { objective: plain.objective });
  const two = await run(0, "10.02", true, "1002", { objective: plain.objective, withholdRecommendation: true });
  await run(1, "10.02", true, "1002", { objective: plain.objective, withholdRecommendation: true });
  const points = await run(-1, undefined, true, "1002", { objective: "legacy refund unknown", withholdRecommendation: true });
  const marks = points.candidates.map((ref, i) => ({ ref, points: i * 10 }));
  expect(await call("team_score", { ...points, assessment: { criterion: "audit", marks } })).toMatchObject({
    withheld: true, recommendationLoss: 0, loss: null, selected: "none",
  });
  const count = rt.bus.deliveries.length;
  restart();
  await rt.modules.tick();
  const score = await call("team_outcome", two);
  expect(score).toMatchObject({ withheld: true, recommended: two.candidates[1], selected: two.candidates[0],
    loss: 0, recommendationLoss: 1 });
  expect(await call("team_score", { ...two, expected: "10.02" })).toEqual(score);
  expect((await call("team_outcome", one)).withheld).toBeUndefined();
  await expect(call("team_outcome", two, reviewer)).rejects.toThrow("purpose_denied");
  const result = await report(v, "team");
  expect(result.activity).toMatchObject({
    reviewed: 1, scored: 1, corrected: 1, comparison: { objectives: 1, selected: 1 },
    withheld: {
      reviewed: 3, scored: 2, corrected: 0, overturned: 0,
      comparison: { objectives: 1, repeated: 1, recommended: 0, selected: 1, mixed: { corrected: 0 } },
      ratings: { reviews: 1, selected: 0 },
    },
  });
  expect(result.activity.withheld.ratings.recommendations).toBeUndefined();
  expect(result.activity.withheld.recent.some((r: object) => "assessment" in r)).toBe(false);
  expect(result.observations).toMatchObject({ supplied: 4, declared: 4, accepted: 4 });
  await call("context_revoke", { grantId: cases[0] });
  expect(await call("team_outcome", two)).toEqual({ status: "unknown", loss: null });
  expect((await report(v, "team")).activity).toBeUndefined();
  expect(rt.bus.deliveries).toHaveLength(count);
});

it("A12: validates complete independent scores, keeps abstention unknown and separates points from exact matches", async () => {
  await rt.bus.updateRoomPolicy({ conversationId: roomId, agentMessagesPerMinute: 40, maxAutoRounds: 10 });
  const { v, cases } = await adoptTeam();
  const run = reviewedRoot(v);
  const rated = await run(0);
  const declined = await run(-1);
  const tie = await run(1, undefined, true, "10.02");
  const unused = await run(0, undefined, false);
  const exact = await run(1, "1002");
  const assessment = (r: typeof rated, p = 85, q = 92) => ({
    criterion: "Verified exceptions",
    marks: r.candidates.map((ref, i) => ({ ref, points: i ? q : p })),
  });
  const submit = (r: typeof rated, a = assessment(r)) => call("team_score", { ...r, assessment: a });
  const fields = assessment(rated);
  const [left, right] = fields.marks;
  const invalid = [
    { assessment: { ...fields, marks: [left] } },
    { assessment: { ...fields, marks: [left, left] } },
    { assessment: { ...fields, marks: [right, assessment(declined).marks[0]] } },
    { assessment: fields, candidates: [...rated.candidates].reverse() },
    { assessment: fields, expected: "1002" },
    { assessment: fields, attemptId: declined.attemptId },
  ];
  for (const edit of invalid)
    expect(await call("team_score", { ...rated, ...edit })).toEqual({ status: "unknown", loss: null });
  for (const n of [-1, 101, 33.5]) await expect(submit(rated, assessment(rated, n))).rejects.toThrow();
  await expect(call("team_score", { ...rated, assessment: fields }, reviewer)).rejects.toThrow("purpose_denied");
  expect(await submit(tie)).toEqual({ status: "unknown", loss: null });
  expect(await call("team_outcome", rated)).toMatchObject({
    status: "unknown", limits: { expected: 4096, criterion: 256 },
  });
  const scored = await submit(rated, { ...fields, marks: [...fields.marks].reverse() });
  expect(scored).toMatchObject({
    rubric: "owner_points", points: [85, 92], best: 92, loss: 7, recommendationLoss: 0, selected: rated.candidates[0],
  });
  expect(await submit(declined)).toMatchObject({ loss: null, best: 92, recommendationLoss: 0 });
  expect(await submit(tie, assessment(tie, 0, 0))).toMatchObject({ loss: 0, best: 0 });
  await submit(unused);
  restart();
  // Older readers identify exact scores by top-level work and attempt IDs.
  const persisted = rt.store.records<object>("learning.team.scores");
  expect(persisted.get(rated.attemptId)).not.toHaveProperty("workId");
  expect(persisted.get(exact.attemptId)).toMatchObject({ workId: exact.workId, rubric: "owner_exact_match" });
  expect(await submit(rated)).toEqual(scored);
  expect(await call("team_outcome", rated)).toEqual(scored);
  await expect(submit(rated, assessment(rated, 86))).rejects.toThrow("score_already_recorded");
  await expect(submit(rated, { ...fields, criterion: "Another scale" })).rejects.toThrow("score_already_recorded");
  await expect(submit(exact)).rejects.toThrow("score_already_recorded");
  await expect(call("team_score", { ...rated, expected: "1002" })).rejects.toThrow("score_already_recorded");
  const before = rt.store.reads.forWork(rated.workId);
  const { activity } = await report(v, "team");
  expect(activity).toMatchObject({
    reviewed: 5, declared: 4, scored: 1, acceptedScored: 1, withMatch: 1,
    comparison: { objectives: 1, selected: 1 },
    ratings: { reviews: 3, accepted: 3, selected: 2, belowBest: 1 },
  });
  expect(activity.recent).toContainEqual(expect.objectContaining({ workId: rated.workId, result: "rated", pointLoss: 7 }));
  expect(activity.recent).toContainEqual(expect.objectContaining({ workId: declined.workId, result: "rated", pointLoss: null }));
  expect(JSON.stringify(activity)).not.toMatch(/Verified exceptions|candidates|points|10\.02/);
  expect(rt.store.reads.forWork(rated.workId)).toEqual(before);
  expect(rt.bus.deliveries).toHaveLength(15);
  await call("context_revoke", { grantId: cases[0] });
  expect((await report(v, "team")).activity).toBeUndefined();
  expect(await call("team_outcome", rated)).toEqual({ status: "unknown", loss: null });
  expect(rt.bus.deliveries).toHaveLength(15);
});
it("A12: separate generation, recommendation and reviewer outcomes across independent roots without inferring use or accuracy from acceptance", async () => {
  await rt.bus.updateRoomPolicy({ conversationId: roomId, agentMessagesPerMinute: 40, maxAutoRounds: 10 });
  const { v, cases } = await adoptTeam();
  const run = reviewedRoot(v);
  const corrected = await run(0, "10.02");
  const overturned = await run(0, "1002");
  await run(1, "no match");
  const declined = await run(-1, "1002");
  await run(1);
  await run(0, "10.02", false);
  restart();
  await expect(call("team_report", { version: v.id }, reviewer)).rejects.toThrow("purpose_denied");
  const before = rt.store.reads.forWork(corrected.workId);
  const actual = await report(v, "team");
  expect(actual.observations).toEqual({ supplied: 6, declared: 5, accepted: 5 });
  expect(actual.activity).toMatchObject({
    reviewed: 6,
    declared: 5,
    scored: 4,
    acceptedScored: 4,
    withMatch: 3,
    recommended: 4,
    recommendationMatches: 2,
    selected: 3,
    selectionMatches: 1,
    corrected: 1,
    overturned: 1,
    missed: 1,
    comparison: {
      objectives: 4, known: 0, repeated: 0, accepted: 4, available: 3,
      strongest: 2, baseline: "vote", baselineMatches: 1, recommended: 2, selected: 1,
      gained: 2, lost: 1, noRecommendation: 0, declined: 1, declinedWithMatch: 1,
      mixed: { objectives: 3, baselineMatches: 1, recommended: 2, selected: 1, corrected: 1, overturned: 1, declined: 1 },
    },
  });
  expect(actual.activity.recent).toHaveLength(5);
  expect(actual.activity.recent).toContainEqual(
    expect.objectContaining({ workId: declined.workId, attemptId: declined.attemptId, result: "abstained", declinedWithMatch: true }),
  );
  expect(actual.activity.recent).toContainEqual(expect.objectContaining({ workId: corrected.workId, attemptId: corrected.attemptId, result: "corrected", difference: "lost" }));
  expect(actual.activity.recent).toContainEqual(expect.objectContaining({ workId: overturned.workId, attemptId: overturned.attemptId, result: "overturned", difference: "gained" }));
  expect(JSON.stringify(actual.activity)).not.toMatch(/10\.02|targetHash|candidates|rationale/);
  expect(rt.store.reads.forWork(corrected.workId)).toEqual(before);
  await call("context_revoke", { grantId: cases[0] });
  expect((await report(v, "team")).activity).toBeUndefined();
});
it("compares exact live answers with the frozen prior team, including after restart and loss of baseline evidence", async () => {
  const { v: old, cases } = await adoptTeam();
  const prior = await get(old.id);
  const next = await teamProposal(
    { members: teamPlan.members, contracts: [makeContract(teamPlan.members,reviewer,phone), ...teamPlan.contracts] },
    reviewer,
    { assetId: prior.assetId, expectedRevision: prior.revision },
  );
  const fresh = [
    cases[0], cases[1],
    await teamCase("refund mobile trial", "37", ["3.70", "3.70"], ["37", "37"],false,phone),
    await teamCase("refund web trial", "42", ["42", "42"], ["4.20", "4.20"]),
  ];
  await evaluate(next, fresh, "team");
  await runJob(fresh.length);
  await decide(next.id);
  const run = async (objective: string, facts: Facts) => {
    const args = { version: next.id, facts, objective, autoDispatch: true };
    const { preview } = await call("team_preview", args);
    const { workId } = await call("team_start", { ...args, preview, idempotencyKey: "live" + nextId() });
    for (const [actor, text] of [[builder, "1.07"], [lead, "107"]]) {
      const [s] = (await call("work_get", { workId }, actor)).steps;
      await call("work_submit", { ...s.submission.arguments, items: [{ name: "answer", text }] }, actor);
    }
    const [s] = (await call("work_get", { workId }, reviewer)).steps;
    const refs = s.attempt.inputs.map((i: any) => i.ref);
    await call("work_submit", {
      ...s.submission.arguments, usedResources: [next.id],
      items: [{ name: "selection", text: refs[1] }, { name: "rationale", text: "Confirmed integer cents" }],
    }, reviewer);
    await call("team_score", { workId, attemptId: s.current, candidates: refs, expected: "107" });
    return workId;
  };
  const known = await run("REFUND MOBILE TRIAL", phone);
  const comparison = async () => (await report(next, "team")).activity?.comparison;
  expect(await comparison()).toMatchObject({ objectives: 0, known: 1 });
  await run("legacy refund direct", v1);
  await run("mobile refund direct", phone);
  const result = await comparison();
  expect(result).toMatchObject({
    baseline: "previous", objectives: 2, known: 1, repeated: 0,
    strongest: 2, baselineMatches: 1, recommended: 2, selected: 2, gained: 1, lost: 0, accepted: 0,
  });
  restart();
  expect(await comparison()).toEqual(result);
  // A later experiment must not retroactively remove a previous scored
  // review from the original comparison, even when its goal is reused.
  const future = await teamProposal();
  const later = await teamCase("mobile refund direct", "107", ["1.07", "1.07"], ["107", "107"],false,phone);
  await evaluate(future, [cases[0], cases[1], later], "team");
  expect(await comparison()).toEqual(result);
  const count = rt.bus.deliveries.length;
  const before = rt.store.reads.forWork(known);
  await decide(next.id, "undo");
  expect((await get(old.id)).active).toBe(true);
  expect(await comparison()).toBeUndefined();
  await decide(next.id, "rollback");
  expect(await comparison()).toEqual(result);
  await call("context_revoke", { grantId: prior.grants[0] });
  const cut = await comparison();
  expect(cut).toMatchObject({ baseline: "unavailable", selected: 2, strongest: 2 });
  expect(cut).not.toHaveProperty("baselineMatches");
  expect(result.mixed).toMatchObject({ objectives: 2, baselineMatches: 1, recommended: 2, selected: 2 });
  expect(cut.mixed).not.toHaveProperty("baselineMatches");
  expect(cut.mixed).toMatchObject({ objectives: 2, recommended: 2, selected: 2 });
  expect(cut).not.toHaveProperty("gained");
  expect(cut).not.toHaveProperty("lost");
  expect((await report(next, "team")).activity.recent.map((r: any) => r.difference).filter(Boolean)).toEqual(["known"]);
  await expect(decide(next.id, "undo")).rejects.toThrow("support_unavailable");
  restart();
  expect((await get(next.id)).active).toBe(true);
  expect(await comparison()).toEqual(cut);
  expect(rt.store.reads.forWork(known)).toEqual(before);
  expect(rt.bus.deliveries.length).toBe(count);
});
