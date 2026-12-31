import { comparisonPolicy, v1 } from "../../__tests__/fixtures/team-policy.js";
import { it, expect } from "vitest";
import { DatabaseSync } from "node:sqlite";
import {
  roomId, builder, reviewer, lead, rt, call, configure, get, def, grant, decide, restart,
  skill, individual, proposeMethod, proposalCases, evaluate, report, runJob, inspect, teamPlan,
  teamProposal, launch, pin, jointDecision, money, dual, firstJoint, contrasts,
} from "../../__tests__/fixtures/learning.js";

function legacyEvaluation(version: string, mode = "individual", oldPass?: number) {
  const db = new DatabaseSync(rt.paths.db);
  try {
    const table = "learning.eval." + mode;
    const row = db.prepare("SELECT json FROM module_records WHERE scope = ? AND id = ?").get(table, version)!;
    const run = JSON.parse(String(row.json));
    delete run.inputContract;
    // Recreate the old baseline's acceptance of a negative example.
    if (oldPass !== undefined) run.results[oldPass].baseline = false;
    for (const item of [...run.cases, ...run.results]) delete item.contrast;
    db.prepare("UPDATE module_records SET json = ? WHERE scope = ? AND id = ?")
      .run(JSON.stringify(run), table, version);
  } finally { db.close(); }
  restart();
}

async function consecutivePairs() {
  await configure({ enabled: ["individual", "team"], dailySteps: 32 });
  const original = await grant(await def("Require amount"), reviewer);
  const old = await individual([original]);
  const cases = await proposalCases(reviewer);
  await evaluate(old, cases);
  await runJob(3);
  const prior = await teamProposal(teamPlan, reviewer, { reviewCheck: pin(old) });
  const protect = await dual("normal protected", money("24.10"), money("81.00"), false, true);
  await evaluate(prior, [
    protect, await dual("legacy routing", money("37.00"), money("74.00"), true,false,v1),
    await dual("left invalid", money("bad"), money("19.90"), true),
    await dual("legacy invalid", money("7.00"), money("bad"),false,false,v1),
  ], "team");
  await runJob(4);
  await jointDecision(prior);
  const check = await individual([await grant(await def("New amount and currency"), reviewer)], {
    assetId: old.assetId, expectedRevision: (await get(old.id)).revision, skill: skill(true),
  });
  const missing = await grant(await def(JSON.stringify({
    draft: money("3.00", false), expected: "flag", protected: false,
  })), reviewer);
  await evaluate(check, [...cases, missing]);
  await runJob(4);
  const team = await teamProposal(comparisonPolicy([builder,lead],reviewer,{ schema: "modern" }), reviewer, {
    assetId: prior.assetId, expectedRevision: (await get(prior.id)).revision, reviewCheck: pin(check),
  });
  const extra = '{"amount":"55.00","currency":"CNY","note":1,"note":2}';
  await evaluate(team, [
    protect, await dual("modern routing", extra, money("42.00"), true,false,{schema:"modern"}),
    await dual("no currency", money("8.00", false), money("19.90"), true),
    await dual("modern invalid", money("7.00"), money("7.00", false),false,false,{schema:"modern"}),
  ], "team");
  await runJob(4);
  await jointDecision(team);
  return { original, old, prior, team, check, missing };
}
it("checks integer precision against a rounded counterexample and freezes affected evidence separately", async () => {
  await configure({ enabled: ["individual"], dailySteps: 20 });
  const input = await contrasts(['{"bytes":45}', '{"bytes":2.00000000000000001}']);
  const v = await proposeMethod(input, { checks: [{ field: "bytes", format: "integer" }] });
  expect(JSON.parse(v.content).verifier).toEqual({ checks: [{ field: "bytes", format: "integer" }] });
  const example = async (draft: string, good = false) =>
    grant(await def(JSON.stringify({ draft, expected: good ? "pass" : "flag", protected: good })));
  const cases = [
    await example('{"bytes":4300e-2}', true),
    await example('{"bytes":1e-400}'),
    await example('{"bytes":4,"bytes":5}'),
  ];
  await evaluate(v, cases);
  await runJob(3);
  const evaluated = await report(v);
  expect(evaluated.summary).toMatchObject({ cases: 3, candidate: 3, baseline: 1 });
  expect(evaluated.inputContract).toBe("json-source/v1");
  await decide(v.id);
  restart();
  const draft = '{"bytes":31.00000000000000001}';
  const review = () => call("individual_review", { version: v.id, roomId, draft }, builder);
  expect(await review()).toMatchObject({
    issues: ["bytes: integer"], findings: [{ field: "bytes", format: "integer", reason: "rounded" }],
  });
  // A pre-upgrade evaluation could not certify those two original forms.
  legacyEvaluation(v.id);
  expect((await report(v)).status).toBe("invalidated");
  await expect(review()).rejects.toThrow("unavailable");
});

it("a paired reviewer cannot silently pick the last of two currency fields", async () => {
  const { team, check, examples } = await firstJoint();
  const merged = String.raw`{"amount":"12.00","currency":"USD","curr\u0065ncy":"CNY"}`;
  examples[3] = await dual("legacy merged", money("17.00"), merged,false,false,v1);
  await evaluate(team, examples, "team");
  await runJob(4);
  expect((await report(team, "team")).inputContract).toBe("json-source/v1");
  await jointDecision(team);
  restart();
  const workId = await launch(team);
  const step = async (actor: string) => (await call("work_get", { workId }, actor)).steps[0];
  for (const actor of [builder, lead]) {
    const text = actor === lead ? merged : money("12.00");
    await call("work_submit", { ...(await step(actor)).submission.arguments, items: [{ name: "answer", text }] }, actor);
  }
  const s = await step(reviewer);
  const [left, right] = s.resources[0].refs;
  expect(JSON.parse(s.resources[0].content)).toMatchObject({ recommended: left, flagged: [right] });
  expect((await call("individual_review", {
    version: check.id, workId, attemptId: s.current, inputRef: right,
  }, reviewer)).issues).toEqual(["currency: duplicate"]);
  const args = { workId, attemptId: s.current, candidates: [left, right] };
  const signed = { ...args, expected: money("12.00") };
  await call("work_submit", {
    ...s.submission.arguments, usedResources: [team.id, check.id],
    items: [{ name: "selection", text: left }, { name: "rationale", text: "Second item has conflicting currencies." }],
  }, reviewer);
  restart();
  expect(rt.store.provenance.flaggedRefs(reviewer, 1, s.current, team.id)).toEqual([right]);
  expect(rt.store.provenance.flaggedRefs(reviewer, 2, s.current, team.id)).toBeUndefined();
  expect((await call("team_outcome", args)).recommended).toBe(left);

  // Older, already scored evidence attests to the actual screen. Without
  // either form of evidence, do not assign a new recommendation retroactively.
  const db = new DatabaseSync(rt.paths.db);
  try {
    db.prepare("UPDATE supplies SET flagged_refs=NULL WHERE attempt_id=?").run(s.current);
    await expect(call("team_score", signed)).resolves.toEqual({ status: "unknown", loss: null });
    const unscored = await call("team_outcome", args);
    expect(unscored).toMatchObject({ status: "unknown", selected: left, loss: null });
    expect(unscored.recommended).toBeUndefined();
    expect(unscored.flagged).toBeUndefined();
    expect((await report(team, "team")).activity).toMatchObject({
      reviewed: 1, declared: 1, scored: 0, recent: [{ result: "unscored" }],
    });
    db.prepare("UPDATE supplies SET flagged_refs='[]' WHERE attempt_id=? AND version=?").run(s.current, team.id);
    const prior = await call("team_score", signed);
    expect(prior).toMatchObject({ recommended: right, selected: left, flagged: [], recommendationLoss: 1 });
    db.exec("ALTER TABLE supplies DROP COLUMN flagged_refs");
    restart();
    expect(await call("team_outcome", args)).toEqual(prior);
    expect(await call("team_score", signed)).toEqual(prior);
    expect((await report(team, "team")).activity.corrected).toBe(1);
    await call("context_revoke", { grantId: examples[1] });
    expect(await call("team_outcome", args)).toEqual({ status: "unknown", loss: null });
  } finally { db.close(); }
});

it("keeps a legacy joint screen when only the reason for a flag changed", async () => {
  const { team, examples } = await firstJoint();
  examples[3] = await dual("legacy invalid", money("17.00"), '{"amount":"7.00","currency":"USD","currency":""}',false,false,v1);
  await evaluate(team, examples, "team");
  await runJob(4);
  await jointDecision(team);
  restart();
  const before = await report(team, "team");
  legacyEvaluation(team.id, "team");
  expect(await report(team, "team")).toMatchObject({
    status: "passed", comparisons: before.comparisons, results: before.results,
  });
});

it.each(["current", "unchanged", "changed", "erased", "unrelated", "unproven"])("freezes the baseline decision through cleanup · %s", async mode => {
  await configure({ enabled: ["individual"], dailySteps: 20 });
  const first = await grant(await def("Check amount"));
  const a = await individual([first]);
  const cases = await proposalCases();
  await evaluate(a, cases);
  await runJob(3);
  await decide(a.id);
  const second = await grant(await def("Check currency"));
  const b = await individual([second], {
    assetId: a.assetId, expectedRevision: (await get(a.id)).revision,
    skill: { checks: [{ field: "currency", format: "nonempty" }] },
  });
  const example = async (draft: string) => grant(await def(JSON.stringify({ draft, expected: "flag", protected: false })));
  const merged = mode === "unrelated" ? '{"amount":"2.00","currency":"","extra-field":1e-400}'
    : mode === "changed" || mode === "unproven" ? '{"amount":"bad","amount":"2.00","currency":""}'
    : '{"amount":"2.00","amount":"bad","currency":""}';
  const valid = await example('{"amount":"3.00","currency":""}');
  await evaluate(b, [cases[0]!, await example(merged), valid]);
  await runJob(3);
  await decide(b.id);
  const active = mode !== "changed" && mode !== "unproven";
  const upgradeAfterCleanup = ["erased", "unrelated", "unproven"].includes(mode);
  if (!upgradeAfterCleanup && mode !== "current") legacyEvaluation(b.id, "individual", active ? undefined : 1);
  const verify = async () => {
    expect((await report(b)).status).toBe(active ? "passed" : "invalidated");
    expect(await get(b.id)).toMatchObject({ supported: true, active });
    const result = inspect(b, { currency: "CNY" });
    if (active) await expect(result).resolves.toMatchObject({ verdict: "pass" });
    else await expect(result).rejects.toThrow("unavailable");
  };
  if (!upgradeAfterCleanup) await verify();
  await call("context_revoke", { grantId: first });
  await rt.modules.tick();
  restart();
  expect((await get(a.id)).redacted).toBe(true);
  if (upgradeAfterCleanup) legacyEvaluation(b.id, "individual", active ? undefined : 1);
  await verify();
  await call("context_revoke", { grantId: second });
  expect((await report(b)).status).toBe("invalidated");
  await expect(inspect(b, { currency: "CNY" })).rejects.toThrow("unavailable");
});

it("distinguishes source contrasts without admitting them to another partition", async () => {
  await configure({ enabled: ["individual"], dailySteps: 20 });
  const good = '{"bytes":2}';
  const input = await contrasts([good, '{"bytes":2.00000000000000001}', '{"bytes":1,"bytes":2}']);
  const v = await proposeMethod(input, { checks: [{ field: "bytes", format: "integer" }] });
  expect(JSON.parse(v.content).verifier).toEqual({ checks: [{ field: "bytes", format: "integer" }] });
  const row = async (draft: string, protect = false) =>
    grant(await def(JSON.stringify({ draft, expected: protect ? "pass" : "flag", protected: protect })));
  const c = [await row('{"bytes":3}', true), await row('{"bytes":3.00000000000000001}'),
    await row(String.raw`{"bytes":5,"by\u0074es":3}`)];
  await expect(evaluate(v, [...c, await row('{"bytes":20e-1}')])).rejects.toThrow("training_overlap");
  await expect(evaluate(v, [...c, await row('{"bytes":9,"bytes":3}')])).rejects.toThrow("duplicate_evaluation_root");
  await expect(evaluate(v, [...c, await row('{"bytes":30e-1}')])).rejects.toThrow("duplicate_evaluation_root");
  await evaluate(v, c);
  await runJob(3);
  await decide(v.id);
  restart();
  expect((await report(v)).summary).toMatchObject({ cases: 3, baseline: 1, candidate: 3 });
  const clone = await contrasts(['{"bytes":30e-1}', '{"bytes":2.8}']);
  await expect(proposeMethod(clone, { checks: [{ field: "bytes", format: "integer" }] })).rejects.toThrow("training_overlap");
});

it.each(["known", "legacy", "rounded", "old-rounded"])("refuses copied originals relabelled under new rules · %s", async mode => {
  await configure({ enabled: ["individual"], dailySteps: 20 });
  const g = await grant(await def("Review refund"));
  const a = await individual([g]);
  const examples = await proposalCases();
  examples[0] = await grant(await def(JSON.stringify({
    draft: '{"amount":"1.00","currency":"CNY","bytes":1}', expected: "pass", protected: true,
  })));
  const integer = mode.includes("rounded");
  const original = integer ? '{"amount":"2.00","bytes":2.00000000000000001}'
    : '{"amount":"2.00","currency":"USD","currency":""}';
  const row = async (draft: string, expected: string) =>
    grant(await def(JSON.stringify({ draft, expected, protected: false })));
  await evaluate(a, [...examples, await row(original, "pass")]);
  await runJob(4);
  await decide(a.id);
  if (mode === "legacy" || mode === "old-rounded") legacyEvaluation(a.id);
  const next = integer ? { checks: [...skill().checks, { field: "bytes", format: "integer" }] } : skill(true);
  const b = await individual([g], { assetId: a.assetId, expectedRevision: (await get(a.id)).revision, skill: next });
  const copy = await row(original, "flag");
  const fresh = await row('{"amount":"3.00","currency":"EUR","bytes":3}', "pass");
  await expect(evaluate(b, [examples[0]!, copy, fresh])).rejects.toThrow("case_label_changed");
  expect((await report(b)).status).toBe("not_evaluated");
  expect((await get(a.id)).active).toBe(true);
});

it("does not count an unchecked duplicate field as another holdout", async () => {
  await configure({ enabled: ["individual"] });
  const v = await individual([await grant(await def("Review amount"))]);
  const cases = await proposalCases();
  const copy = await grant(await def(JSON.stringify({
    draft: '{"amount":"1.10","currency":"USD","currency":"CNY"}', expected: "pass", protected: false,
  })));
  await expect(evaluate(v, [...cases, copy])).rejects.toThrow("duplicate_evaluation_root");
});

it.each(["disabled", "unloaded"])("preserves a retired check's evidence while Team is %s", async mode => {
  const { original, old, team, missing } = await consecutivePairs();
  legacyEvaluation(team.id, "team");
  if (mode === "disabled") await configure({ enabled: ["individual"] });
  else restart(["context", "learning", "individual"]);
  await call("context_revoke", { grantId: original });
  await rt.modules.tick();
  restart();
  await configure({ enabled: ["individual", "team"] });
  expect((await get(old.id)).redacted).toBe(true);
  expect((await get(team.id)).active).toBe(true);
  const input = { version: team.id, objective: "refund fresh", autoDispatch: true };
  await expect(call("team_preview", input)).resolves.toHaveProperty("preview");
  await call("context_revoke", { grantId: missing });
  await expect(call("team_preview", input)).rejects.toThrow("team_unavailable");
});

it.each(["legacy", "current"])("compares both sides using the screening available to a %s review", async mode => {
  const { team, check } = await consecutivePairs();
  const args = { version: team.id, objective: "refund live memo", autoDispatch: true };
  const { preview } = await call("team_preview", args);
  const { workId } = await call("team_start", { ...args, preview, idempotencyKey: "observe" });
  const answers = ['{"amount":"0.00","amount":"88.00","currency":"CNY"}', money("33.00")];
  for (const [index, actor] of [builder, lead].entries()) {
    const [step] = (await call("work_get", { workId }, actor)).steps;
    await call("work_submit", {
      ...step.submission.arguments, items: [{ name: "answer", text: answers[index] }],
    }, actor);
  }
  const [s] = (await call("work_get", { workId }, reviewer)).steps;
  const candidates = s.resources[0].refs;
  await call("work_submit", {
    ...s.submission.arguments, usedResources: [team.id, check.id],
    items: [{ name: "selection", text: candidates[0] }, { name: "rationale", text: "First receipt" }],
  }, reviewer);
  const input = { workId, attemptId: s.current, candidates };
  const db = new DatabaseSync(rt.paths.db);
  const set = (values: string | null) =>
    db.prepare("UPDATE supplies SET flagged_refs=? WHERE attempt_id=? AND version=?").run(values, s.current, team.id);
  try {
    if (mode === "legacy") set("[]");
    const score = await call("team_score", { ...input, expected: answers[1] });
    if (mode === "legacy") set(null);
    restart();
    expect(await call("team_outcome", input)).toEqual(score);
    const matches = Number(mode === "current");
    expect((await report(team, "team")).activity.comparison).toMatchObject({
      objectives: 1, recommended: matches, baselineMatches: matches, gained: 0, lost: 0,
      routingOnly: matches, checkOnly: matches,
    });
  } finally { db.close(); }
});
