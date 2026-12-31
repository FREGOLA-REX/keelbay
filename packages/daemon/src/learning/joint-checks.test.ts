import { comparisonPolicy, v1 } from "../../__tests__/fixtures/team-policy.js";
import type { Facts } from "../modules/learning/team-policy.js";
import { it, expect } from "vitest";
import { DatabaseSync } from "node:sqlite";
import {
  nextId, roomId, builder, reviewer, lead, scope, rt, call, overview, configure, get, def, grant,
  decide, restart, skill, contract, individual, proposalCases, evaluate, report, runJob,
  teamPlan, teamProposal, launch, pin, jointDecision, money, dual, firstJoint,
} from "../../__tests__/fixtures/learning.js";

it("A11: all flagged, 32 originals, and a failed supply write cannot fabricate a read or truncate the required check", async () => {
  const { team, check, examples } = await firstJoint(32);
  await evaluate(team, examples, "team");
  await runJob(4);
  await jointDecision(team);
  const workId = await launch(team);
  for (const actor of [builder, lead]) {
    const {
      steps: [s],
    } = await call("work_get", { workId }, actor);
    expect(s.resources).toBeUndefined();
    await call(
      "work_submit",
      { workId, attemptId: s.current, idempotencyKey: actor, items: [{ name: "answer", text: money("1.50", false) }] },
      actor,
    );
  }
  const db = new DatabaseSync(rt.paths.db);
  try {
    db.exec(
      "CREATE TRIGGER fail_second BEFORE INSERT ON supplies WHEN new.version='" +
        check.id +
        "' BEGIN SELECT RAISE(ABORT,'supply_fault'); END",
    );
    await expect(call("work_get", { workId }, reviewer)).rejects.toThrow("supply_fault");
    expect(rt.store.reads.forWork(workId).filter((r) => r.actor === reviewer)).toEqual([]);
    expect((await overview()).supplies.filter((e: any) => e.workId === workId)).toEqual([]);
    db.exec("DROP TRIGGER fail_second");
  } finally {
    db.close();
  }
  restart();
  expect(rt.store.reads.forWork(workId).filter((r) => r.actor === reviewer)).toEqual([]);
  const {
    steps: [s],
  } = await call("work_get", { workId }, reviewer);
  const refs = s.attempt.inputs.map((i: any) => i.ref);
  expect(JSON.parse(s.resources[0].content)).toMatchObject({ flagged: refs, recommended: "none", basis: "all_flagged" });
  expect(s.resources).toHaveLength(2);
  expect(Buffer.byteLength(JSON.stringify(s.resources))).toBeLessThanOrEqual(4096);
  expect(s.resources[0].readWith).toBe("keelbay_work_open");
  expect(s.resources[1]).toMatchObject({ version: check.id, content: check.content, refs: [], sourceCount: 32 });
  expect(s.resources[1].readWith).toBeUndefined();
  const args = { roomId, version: check.id, query: "" };
  const {
    entries: [full],
  } = await call("individual_assets", args, reviewer);
  expect(new Set(full.refs).size).toBe(32);
  expect((await call("individual_assets", args, builder)).entries).toEqual([]);
  for (const ref of full.refs)
    expect((await call("read", { ref }, reviewer)).text).toContain("Require amount and currency ");
  expect(
    rt.store.reads
      .forWork(workId)
      .filter((r) => r.actor === reviewer)
      .map((r) => r.ref),
  ).toEqual(refs);
  const submit = {
    workId,
    attemptId: s.current,
    idempotencyKey: "abstain",
    items: [
      { name: "selection", text: "none" },
      { name: "rationale", text: "Neither candidate declares a currency." },
    ],
    usedResources: [team.id, check.id],
  };
  await expect(call("work_submit", { ...submit, consumed: refs.slice(0, 1) }, reviewer)).rejects.toThrow(
    "missing_input",
  );
  expect(s.submission.reviewInstruction).toBeUndefined();
  await expect(
    call(
      "work_submit",
      {
        ...submit,
        consumed: refs,
        changeRequests: [{ ref: refs[0], reason: "Both failed" }],
      },
      reviewer,
    ),
  ).rejects.toThrow("change_requests_not_supported");
  await call("work_submit", { ...submit, consumed: refs }, reviewer);
  const outcome = { workId, attemptId: s.current, candidates: refs };
  expect(await call("team_score", { ...outcome, expected: money("1.50") })).toMatchObject({
    best: 0,
    loss: null,
    recommendationLoss: null,
    candidate: null,
    selected: "none",
    recommended: "none",
  });
  restart();
  expect(await call("team_outcome", outcome)).toMatchObject({
    status: "scored",
    selected: "none",
    recommended: "none",
    loss: null,
  });
  expect((await report(team, "team")).activity).toMatchObject({
    scored: 1,
    withMatch: 0,
    recommended: 0,
    selected: 0,
    corrected: 0,
    overturned: 0,
    missed: 0,
    recent: [{ result: "abstained", declinedWithMatch: false }],
    comparison: {
      objectives: 1, known: 0, repeated: 0, accepted: 0, available: 0, strongest: 0,
      baseline: "vote", baselineMatches: 0, routingOnly: 0, checkOnly: 0,
      recommended: 0, selected: 0, noRecommendation: 1, declined: 1, gained: 0, lost: 0, declinedWithMatch: 0,
      mixed: { objectives: 0, baselineMatches: 0, recommended: 0, selected: 0, corrected: 0, overturned: 0, declined: 0 },
    },
  });
  expect((await call("work_get", { workId })).state).toEqual("awaiting_acceptance");
});

it("A11: Playbook revisions keep the original paired baseline, freeze protected cases and support two consecutive undos", async () => {
  await configure({ enabled: ["individual", "team"], dailySteps: 40 });
  const g = await grant(await def("Use evidence and include limitations for audit reports"), reviewer);
  const change = async (v: any) => (v ? { assetId: v.assetId, expectedRevision: (await get(v.id)).revision } : {});
  const sample = async (draft: string, expected: string, protect = false) =>
    grant(await def(JSON.stringify({ draft, expected, protected: protect })), reviewer);
  const both = (t: string) => "## Evidence\n" + t + "\n## Limits\nInternal";
  const holdouts = [
    await sample(both("Archive"), "pass", true),
    await sample("Unverified", "flag"),
    await sample("## Evidence\n", "flag"),
  ];
  const protectedId = await dual("approved", both("Correct"), both("Incorrect"), false, true);
  const publish = async (prior?: { check: any; team: any }) => {
    const trigger = prior ? "report" : "legacy";
    const check = await call("individual_propose", {
      scope,
      topic: "Writing guidance",
      grants: [g],
      method: contract({ sections: prior ? ["Evidence", "Limits"] : ["Evidence"] }),
      ...(await change(prior?.check)),
    });
    const invalid = prior ? "## Evidence\nNo scope" : "## Limits\nNo evidence";
    const cases = prior ? [...holdouts, await sample("## Evidence\nNo constraints", "flag")] : holdouts;
    await evaluate(check, cases);
    await runJob(cases.length);
    const team = await teamProposal(
      comparisonPolicy([builder,lead],reviewer,{ schema: prior ? "report" : "v1" }),
      reviewer,
      { reviewCheck: pin(check), ...(await change(prior?.team)) },
    );
    const examples = [
      protectedId,
      await dual(trigger + " routing", both("wrong"), both("right"), true,false,{schema:prior?"report":"v1"}),
      await dual(trigger + " without evidence", both("supported"), invalid,false,false,{schema:prior?"report":"v1"}),
      await dual("missing material " + (prior ? "rev2" : "rev1"), invalid, both("verified"), true),
    ];
    await evaluate(team, examples, "team");
    await runJob(4);
    expect((await report(team, "team")).comparisons.map((c: any) => c.count)).toEqual([2, 2, 2, 4, 2, 3]);
    await jointDecision(team);
    return { team, check };
  };
  const first = await publish();
  const next = await publish(first);
  restart();
  // Retain the other half of the old pair in each one-change control.
  const observe = async (objective: string, answers: string[], expected: number, facts: Facts) => {
    const args = { version: next.team.id, facts, objective, autoDispatch: true };
    const { preview } = await call("team_preview", args);
    const { workId } = await call("team_start", { ...args, preview, idempotencyKey: "live" + nextId() });
    for (const [i, actor] of [builder, lead].entries()) {
      const [s] = (await call("work_get", { workId }, actor)).steps;
      await call("work_submit", { ...s.submission.arguments, items: [{ name: "answer", text: answers[i] }] }, actor);
    }
    const [s] = (await call("work_get", { workId }, reviewer)).steps;
    const candidates = s.attempt.inputs.map((i: any) => i.ref);
    await call("work_submit", {
      ...s.submission.arguments, usedResources: [next.team.id, next.check.id],
      items: [{ name: "selection", text: candidates[expected] }, { name: "rationale", text: "Checked both reports" }],
    }, reviewer);
    await call("team_score", { workId, attemptId: s.current, candidates, expected: answers[expected] });
  };
  await observe("refund legacy memo", [both("Wrong"), both("Right")], 1, v1);
  await observe("refund report memo", [both("Right"), "## Limits\nNo evidence"], 0, {schema:"report"});
  const actual = (await report(next.team, "team")).activity;
  expect(actual.comparison).toMatchObject({
    baseline: "previous", objectives: 2, baselineMatches: 2, routingOnly: 1, checkOnly: 2,
    recommended: 1, selected: 2, lost: 1, gained: 0,
  });
  const draft = "## Evidence\nNo details";
  const verify = (v: any) => call("individual_review", { roomId, version: v.id, draft }, reviewer);
  expect((await verify(next.check)).issues).toEqual(["Missing or empty section: Limits"]);
  await jointDecision(await get(next.team.id), "undo");
  restart();
  expect((await get(first.team.id)).active).toBe(true);
  expect((await verify(first.check)).verdict).toEqual("pass");
  await jointDecision(await get(first.team.id), "undo");
  expect((await overview()).versions.every((v: any) => v.status === "retired" && !v.active)).toBe(true);
  await expect(verify(first.check)).rejects.toThrow("unavailable");
});
it("A11: forbid reviewer checks shared with an author, or a silent parallel replacement during suspension", async () => {
  const { team, check, examples } = await firstJoint();
  await evaluate(team, examples, "team");
  await runJob(4);
  await jointDecision(team);
  const origin = await def("Both readers may learn this check.");
  const shared = await individual([await grant(origin, builder), await grant(origin, reviewer)], {
    skill: skill(true),
  });
  await expect(teamProposal(teamPlan, reviewer, { reviewCheck: pin(shared) })).rejects.toThrow(
    "reviewer_check_reaches_author",
  );
  await configure({ enabled: ["individual"], dailySteps: 40 });
  const duplicate = await individual([await grant(await def("Another candidate"), reviewer)]);
  const fresh = await proposalCases(reviewer, 4);
  await evaluate(duplicate, fresh);
  await runJob(3);
  expect((await get(duplicate.id)).qualified).toBe(true);
  await expect(decide(duplicate.id)).rejects.toThrow("conflicting_asset");
  await configure({ enabled: ["individual", "team"], dailySteps: 40 });
  expect((await get(check.id)).active).toBe(true);
  expect((await get(team.id)).active).toBe(true);
});
