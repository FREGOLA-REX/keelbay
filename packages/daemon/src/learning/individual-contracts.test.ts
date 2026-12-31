import { it, expect } from "vitest";
import { DatabaseSync } from "node:sqlite";
import {
  roomId, builder, reviewer, lead, scope, rt, call, overview, configure, get, def, grant, decide,
  restart, skill, contract, individual, proposeMethod, proposalCases, evaluate, report,
  runJob, inspect,
} from "../../__tests__/fixtures/learning.js";

it("checks without an assignment store no draft fingerprint and a failed check write cannot prove use", async () => {
  await configure({ enabled: ["individual"], dailySteps: 10 });
  const v = await individual([await grant(await def("Check currency precision"))]);
  await evaluate(v, await proposalCases());
  await runJob(3);
  await decide(v.id);
  await inspect(v, { amount: "12.30" });
  const { workId, attemptId } = await call("work_start", {
    roomId, assignee: builder, objective: "Review refund", requiredItems: ["line"], effect: "local", idempotencyKey: "once",
  });
  const db = new DatabaseSync(rt.paths.db);
  try {
    const solo = db.prepare("SELECT check_hash, check_verdict FROM supplies WHERE via='individual_review'").all();
    expect(solo).toEqual([{ check_hash: null, check_verdict: null }]);
    const check = { workId, attemptId, version: v.id, draft: '{"amount":"12.30"}' };
    await expect(call("individual_review", { ...check, verdict: "pass" }, builder)).rejects.toMatchObject({ status: 422 });
    db.exec("CREATE TRIGGER refuse_check BEFORE INSERT ON supplies WHEN new.check_hash IS NOT NULL BEGIN SELECT RAISE(ABORT,'write_failed'); END");
    await expect(call("individual_review", check, builder)).rejects.toThrow("write_failed");
    expect((await call("work_evidence", { workId })).attempts[0]).toMatchObject({ supplied: [], checks: [] });
    expect((await report(v)).activity.calls).toBe(0);
    db.exec("DROP TRIGGER refuse_check");
    await call("individual_review", check, builder);
    expect((await report(v)).activity.calls).toBe(1);
  } finally {
    db.close();
  }
});

it("binds check results to exact submitted bytes, including flagged results and drafts superseded before delivery", async () => {
  await configure({ enabled: ["individual"], dailySteps: 10 });
  const grantId = await grant(await def("Use two decimals for money"));
  const v = await individual([grantId]);
  await evaluate(v, await proposalCases());
  await runJob(3);
  await decide(v.id);
  const { workId, attemptId } = await call("work_start", {
    roomId,
    assignee: builder,
    objective: "Review refund formats",
    requiredItems: ["good", "counterexample", "reformatted", "untouched"],
    effect: "local",
    idempotencyKey: "outputs",
  });
  const audit = async () => (await call("work_evidence", { workId })).attempts[0];
  const check = (draft: string) => call("individual_review", { version: v.id, workId, attemptId, draft }, builder);
  const good = '{"amount":"22.70"}', bad = '{"amount":"7.1"}';
  await check(good);
  await check(good);
  await check(bad);
  await check('{"amount":"3.90","note":"private draft"}');
  expect((await audit()).checks).toEqual([{ version: v.id, calls: 4, unknown: 0, inputs: [], outputs: [] }]);
  await call("work_submit", {
    workId, attemptId, usedResources: [v.id], idempotencyKey: "submit",
    items: [
      { name: "good", text: good },
      { name: "counterexample", text: bad },
      { name: "reformatted", text: '{ "amount":"22.70" }' },
      { name: "untouched", text: '{"amount":"3.90"}' },
    ],
  }, builder);
  await expect(check(good)).rejects.toThrow("stale_attempt");
  const view = await call("work_get", { workId });
  const items = view.steps[0].attempt.items;
  const evidence = await audit();
  expect(evidence.checks).toEqual([{
    version: v.id, calls: 4, unknown: 0, inputs: [], outputs: [
      { ref: items[0].ref, verdict: "pass" },
      { ref: items[1].ref, verdict: "flag" },
    ],
  }]);
  expect(JSON.stringify(evidence)).not.toContain("private draft");
  expect((await report(v)).activity.checkedOutputs).toBeUndefined();
  await call("work_accept", {
    workId, attemptIds: [attemptId], expectedRevision: 1,
    note: "The negative example is intentional", idempotencyKey: "accept",
  });
  restart();
  expect((await report(v)).activity).toMatchObject({
    calls: 4, acceptedWithCheck: 1, checkedOutputs: { passed: 1, flagged: 1, unconfirmed: 2 },
  });
  expect((await audit()).checks).toEqual(evidence.checks);
  const db = new DatabaseSync(rt.paths.db);
  try {
    const rows = db.prepare("SELECT * FROM supplies WHERE via='individual_review'").all();
    expect(rows).toHaveLength(4);
    expect(JSON.stringify(rows)).not.toContain("private draft");
    // Restore a pre-evidence layout, retaining the original calls.
    db.exec("ALTER TABLE supplies DROP COLUMN check_hash; ALTER TABLE supplies DROP COLUMN check_verdict");
  } finally {
    db.close();
  }
  restart();
  expect((await audit()).checks).toEqual([{ version: v.id, calls: 4, unknown: 4, inputs: [], outputs: [] }]);
  expect((await report(v)).activity.checkedOutputs).toEqual({ passed: 0, flagged: 0, unconfirmed: 4 });
  await call("context_revoke", { grantId });
  expect((await report(v)).activity).toBeUndefined();
  expect((await audit()).checks[0].unknown).toBe(4);
});

it("one work cannot join an earlier check to a later declaration or acceptance", async () => {
  await configure({ enabled: ["individual"], dailySteps: 10 });
  const grantId = await grant(await def("Use two decimals for money"));
  const v = await individual([grantId]);
  await evaluate(v, await proposalCases());
  await runJob(3);
  await decide(v.id);
  const { workId, attemptId } = await call("work_start", {
    roomId,
    assignee: builder,
    objective: "Review refund amount",
    requiredItems: ["line"],
    effect: "local",
    idempotencyKey: "amount",
  });
  const worker = async () => (await call("work_get", { workId }, builder)).steps[0];
  const first = await worker();
  const draft = JSON.stringify({ amount: "22.70" });
  const submit = (attemptId: string, usedResources: string[]) =>
    call(
      "work_submit",
      {
        workId,
        attemptId,
        usedResources,
        idempotencyKey: attemptId,
        items: [{ name: "line", text: draft }],
      },
      builder,
    );
  const check = { workId, attemptId, version: v.id, draft };
  await expect(call("individual_review", check, lead)).rejects.toThrow();
  await call("individual_review", check, builder);
  await call("individual_review", check, builder);
  await submit(attemptId, []);
  await call("work_dispatch", {
    workId,
    expectedRevision: 1,
    stepId: first.id,
    idempotencyKey: "again",
    retryOf: attemptId,
    reason: "Independent second pass",
  });
  const second = await worker();
  expect(second.current).not.toBe(attemptId);
  await submit(second.current, [v.id]);
  await call("work_get", { workId });
  await call("work_accept", {
    workId,
    expectedRevision: 1,
    attemptIds: [second.current],
    note: "Verified second pass",
    idempotencyKey: "second",
  });
  restart(["context", "learning", "individual"]);
  const offline = await report(v);
  expect(offline.observations).toEqual({ supplied: 1, declared: 1, accepted: null });
  expect(offline.activity).toBeUndefined();
  restart();
  const online = await report(v);
  expect(online.observations).toEqual({ supplied: 1, declared: 1, accepted: 1 });
  expect(online.activity).toEqual({ calls: 2, checked: 1, declaredWithCheck: 0, acceptedWithCheck: 0 });
  await call("context_revoke", { grantId });
  expect((await report(v)).activity).toBeUndefined();
});

it("individual skill wins on independent errors, works without Memory, and revision can be rolled back without losing the baseline", async () => {
  await configure({ enabled: ["individual"], dailySteps: 25 });
  const source = await grant(await def("Missed precision in the legacy client"));
  const a = await individual([source]);
  const cases = await proposalCases();
  await expect(decide(a.id)).rejects.toThrow("unqualified_candidate");
  await expect(evaluate({ ...a, hash: "stale" }, cases)).rejects.toThrow("candidate_not_current");
  await expect(evaluate(a, [cases[0]!, cases[0]!, cases[2]!])).rejects.toThrow("duplicate_evaluation_root");
  await expect(evaluate(a, [source, ...cases])).rejects.toThrow("independent_owner_case_required");
  const first = await evaluate(a, cases);
  await runJob(1);
  restart(["context", "learning", "individual"]);
  expect((await report(a)).results).toHaveLength(1);
  expect((await evaluate(a, cases)).jobId).toBe(first.jobId);
  await runJob(2);
  expect(await report(a)).toMatchObject({
    status: "passed",
    summary: { cases: 3, baseline: 1, candidate: 3, protected: 1, regressions: 0 },
  });
  await expect(inspect(a, { amount: "1.00" })).rejects.toThrow("unavailable");
  await decide(a.id);
  expect((await inspect(a, { amount: 10 })).issues).toEqual(["amount: money"]);
  expect((await inspect(a, { amount: "10.00" })).verdict).toBe("pass");
  await expect(inspect(a, { amount: "10.00" }, reviewer)).rejects.toThrow("unavailable");
  expect((await call("individual_assets", { roomId, query: "refund" }, builder)).entries[0].version).toBe(a.id);
  const b = await individual([source], {
    assetId: a.assetId,
    expectedRevision: (await get(a.id)).revision,
    skill: skill(true),
  });
  const extra = await grant(
    await def(JSON.stringify({ draft: JSON.stringify({ amount: "3.00" }), expected: "flag", protected: false })),
  );
  await expect(evaluate(b, cases)).rejects.toThrow("fresh_cases_for_every_reader");
  await expect(evaluate(b, [cases[1]!, cases[2]!, extra])).rejects.toThrow("protected_case_missing");
  await evaluate(b, [...cases, extra]);
  await runJob(4);
  expect((await report(b)).status).toBe("passed");
  await decide(b.id);
  expect((await inspect(b, { amount: "5.00" })).issues).toContain("currency: nonempty");
  await expect(inspect(a, { amount: "5.00" })).rejects.toThrow("unavailable");
  await decide(a.id, "rollback");
  expect((await inspect(a, { amount: "5.00" })).verdict).toBe("pass");
  await call("context_revoke", { grantId: cases[0] });
  expect((await report(a)).status).toBe("invalidated");
  expect((await get(a.id)).active).toBe(false);
  await expect(inspect(a, { amount: "4.00" })).rejects.toThrow("unavailable");
});

it("A11: refuses a shared skill that regresses another reader even when its originator improves", async () => {
  await configure({ enabled: ["individual"], dailySteps: 20 });
  const original = await def("A display error");
  const v = await individual([await grant(original), await grant(original, reviewer)]);
  const own = await proposalCases(),
    others = await proposalCases(reviewer, 8);
  await expect(evaluate(v, own)).rejects.toThrow("fresh_cases_for_every_reader");
  const validLegacy = await grant(
    await def(JSON.stringify({ draft: JSON.stringify({ amount: 751 }), expected: "pass", protected: true })),
    reviewer,
  );
  await evaluate(v, [...own, ...others, validLegacy]);
  await runJob(7);
  const results = await report(v);
  expect(results).toMatchObject({
    status: "failed",
    reason: "protected_or_critical_failure",
    summary: { candidate: 6, baseline: 3 },
  });
  expect(results.readers.find((r: any) => r.actor === reviewer).regressions).toBe(1);
  await expect(decide(v.id)).rejects.toThrow("unqualified_candidate");
  expect((await call("individual_assets", { roomId, query: "refund" }, builder)).entries).toEqual([]);
  expect(rt.bus.deliveries.length).toBe(0);
});
it("disabled and revoked test cases cannot be graded by a queued job, and internal output is not a case", async () => {
  await configure({ enabled: ["individual"] });
  const v = await individual([await grant(await def("Dropped trailing zeros"))]);
  const cases = await proposalCases();
  const invented = await grant(await def(JSON.stringify({ draft: "{}", expected: "flag", protected: true }), "p_lead"));
  await expect(evaluate(v, [...cases, invented])).rejects.toThrow("independent_owner_case_required");
  await evaluate(v, cases);
  await runJob(1);
  await call("context_revoke", { grantId: cases[1] });
  await runJob(2);
  expect((await overview()).spent).toBe(1);
  expect((await overview()).jobs[0].state).toBe("cancelled");
  expect((await report(v)).status).toBe("invalidated");
  await expect(decide(v.id)).rejects.toThrow("unqualified_candidate");
});

it("Playbook applies on unrelated topics for its reader, Skill runs only for its topic; neither changes the native agent", async () => {
  await configure({ enabled: ["individual"], dailySteps: 20 });
  const user = structuredClone(rt.bus.sessions.get(builder));
  const g = await grant(await def("Reports must explain trade-offs"));
  const p = await call("individual_propose", {
    scope,
    topic: "Report format",
    grants: [g],
    method: contract({ sections: ["Evidence", "Limits"] }),
  });
  const example = async (draft: string, expected: string, protect = false) =>
    grant(await def(JSON.stringify({ draft, expected, protected: protect })));
  const cases = [
    await example("## Evidence\nLogs\n## Limits\nOne run", "pass", true),
    await example("## Evidence\nRun", "flag"),
    await example("## Evidence\nLogs\n## Limits\n", "flag"),
  ];
  const first = await evaluate(p, cases);
  await runJob(1);
  await call("learning_stop", { jobId: first.jobId });
  expect((await report(p)).status).toBe("cancelled");
  await evaluate(p, cases);
  await runJob(2);
  expect((await report(p)).status).toBe("passed");
  expect((await overview()).spent).toBe(3);
  await decide(p.id);
  const a = await individual([g]);
  await evaluate(a, await proposalCases());
  await runJob(3);
  await decide(a.id);
  const actual = async (objective: string, actor = builder) => {
    const { workId } = await call("work_start", {
      roomId,
      assignee: actor,
      objective,
      requiredItems: ["report"],
      effect: "local",
      idempotencyKey: objective + actor,
    });
    return (await call("work_get", { workId }, actor)).steps[0].resources?.map((x: any) => x.kind) ?? [];
  };
  expect(await actual("Review login")).toEqual(["playbook"]);
  expect(await actual("Review refund")).toEqual(["playbook", "skill"]);
  expect(await actual("Review refund", reviewer)).toEqual([]);
  expect(rt.bus.sessions.get(builder)).toEqual(user);
  const draft = "## Evidence\nLog\n~~~\n## Limits\nHidden\n~~~";
  expect((await call("individual_review", { roomId, version: p.id, draft }, builder)).issues).toEqual([
    "Missing or empty section: Limits",
  ]);
  await expect(individual([g], { assetId: p.assetId, expectedRevision: (await get(p.id)).revision })).rejects.toThrow(
    "asset_kind_changed",
  );
});

it("checks an explicit Skill against contrasting originals but never reuses those drafts as holdout evidence", async () => {
  await configure({ enabled: ["individual"] });
  const learn = async (draft: string, expected: string) =>
    grant(await def(JSON.stringify({ draft, expected, protected: false })));
  const good = await learn('{"amount":"9.00","tag":"x"}', "pass");
  const bad = await learn('{"amount":"9.0","tag":"x"}', "flag");
  const v = await proposeMethod({ topic: "refund", scope, grants: [good, bad] });
  expect(v.kind).toBe("skill");
  expect(JSON.parse(v.content).verifier).toEqual(skill());
  const clone = await learn('{"tag":"x","amount":"9.0"}', "flag");
  const cases = await proposalCases();
  await expect(evaluate(v, [clone, ...cases])).rejects.toThrow("training_overlap");
  expect((await overview()).jobs).toHaveLength(0);
  await evaluate(v, cases);
  await runJob(3);
  await decide(v.id);
  expect((await inspect(v, { amount: "70.1" })).verdict).toBe("flag");
  expect((await inspect(v, { amount: "70.10" })).verdict).toBe("pass");
});
