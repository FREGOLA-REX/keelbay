import { v1 } from "../../__tests__/fixtures/team-policy.js";
import { it, expect, vi } from "vitest";
import { DatabaseSync } from "node:sqlite";
import {
  roomId, builder, reviewer, lead, rt, call, get, decide, restart, evaluate, report, runJob,
  inspect, launch, jointDecision, money, dual, pairExamples, jointSetup, firstJoint,
} from "../../__tests__/fixtures/learning.js";

it("A11: reject partial activation; on joint gain commit both decisions or neither, mount both, and restore the exact previous pair", async () => {
  const { team, check, previous, oldCheck, protectedId, cases } = await jointSetup();
  const examples = await pairExamples(protectedId);
  await expect(evaluate(team, examples, "team")).rejects.toThrow("joint_check_unqualified");
  await evaluate(check, cases);
  await runJob(cases.length);
  expect((await report(check)).status).toBe("passed");
  await expect(decide(check.id)).rejects.toThrow("joint_decision_required");
  await expect(decide(team.id)).rejects.toThrow("joint_confirmation_required");
  await expect(jointDecision(team)).rejects.toThrow("unqualified_candidate");
  expect((await get(previous.id)).active).toBe(true);
  expect((await get(oldCheck.id)).active).toBe(true);
  const reused = await dual("duplicate", money("3.00", false), money("77.00"), true);
  await expect(evaluate(team, [...examples, reused], "team")).rejects.toThrow("joint_sample_overlap");
  await evaluate(team, examples, "team");
  await runJob(2);
  restart();
  await runJob(2);
  const replay = await report(team, "team");
  expect(replay.status).toBe("passed");
  expect(replay.comparisons.map((s: any) => s.count)).toEqual([2, 2, 2, 4, 2, 3]);
  expect(replay.results[3]).toMatchObject({ flagged: [lead], selected: builder });
  const db = new DatabaseSync(rt.paths.db);
  try {
    db.exec(
      "CREATE TRIGGER abort_second BEFORE INSERT ON module_records WHEN new.scope='learning.assets' AND new.id='" +
        check.assetId +
        "' BEGIN SELECT RAISE(ABORT,'joint_fault'); END",
    );
    await expect(jointDecision(team)).rejects.toThrow("joint_fault");
    expect((await get(previous.id)).active).toBe(true);
    expect((await get(check.id)).status).toBe("candidate");
    db.exec("DROP TRIGGER abort_second");
  } finally {
    db.close();
  }
  restart();
  expect((await get(previous.id)).active).toBe(true);
  expect((await get(oldCheck.id)).active).toBe(true);
  await expect(jointDecision(team, "adopt", { companion: { ...team.companion, hash: "wrong" } })).rejects.toThrow(
    "stale_revision",
  );
  await jointDecision(team);
  expect(rt.bus.deliveries).toHaveLength(0);
  const pair = await get(team.id);
  expect(pair.active).toBe(true);
  expect((await get(check.id)).active).toBe(true);
  await expect(decide(oldCheck.id, "rollback")).rejects.toThrow("joint_decision_required");
  await expect(decide(previous.id, "rollback")).rejects.toThrow("joint_decision_required");
  const w = await launch(team);
  for (const [id, value] of [
    [builder, money("85.01")],
    [lead, money("85.01", false)],
  ] as const) {
    const s = (await call("work_get", { workId: w }, id)).steps[0];
    expect(s.resources).toBeUndefined();
    await call(
      "work_submit",
      { workId: w, attemptId: s.current, idempotencyKey: id, items: [{ name: "answer", text: value }] },
      id,
    );
  }
  const r = (await call("work_get", { workId: w }, reviewer)).steps[0];
  expect(r.resources.map((x: any) => x.version)).toEqual([team.id, check.id]);
  const refs = r.attempt.inputs.map((x: any) => x.ref);
  expect(r.resources[0]).toMatchObject({ readWith: "keelbay_work_open", refs });
  expect(r.resources[1].readWith).toBe("keelbay_read");
  for (const ref of refs) {
    await expect(call("read", { ref }, reviewer)).rejects.toThrow();
    const original = await call("work_open", { workId: w, attemptId: r.current, ref, format: "text" }, reviewer);
    expect(original.text).toBe(r.attempt.inputs.find((i: any) => i.ref === ref).text);
  }
  expect((await call("read", { ref: r.resources[1].refs[0] }, reviewer)).text).toBeTruthy();
  expect(JSON.parse(r.resources[0].content)).toMatchObject({
    recommended: refs[0],
    flagged: [refs[1]],
    reviewCheck: check.id,
  });
  expect((await inspect(check, { amount: "85.01" }, reviewer)).issues).toEqual(["currency: nonempty"]);
  await call(
    "work_submit",
    {
      workId: w,
      attemptId: r.current,
      idempotencyKey: "review",
      items: [
        { name: "selection", text: refs[0] },
        { name: "rationale", text: "Missing currency on the recommended member's answer" },
      ],
      consumed: refs,
      usedResources: [team.id, check.id],
    },
    reviewer,
  );
  const view = await call("work_get", { workId: w });
  await call("work_accept", {
    workId: w,
    expectedRevision: 1,
    attemptIds: view.steps.map((s: any) => s.current),
    note: "Original currency checked",
    idempotencyKey: "accept",
  });
  expect((await report(check)).observations.accepted).toBe(1);
  expect((await report(check)).activity).toEqual({ calls: 0, checked: 0, declaredWithCheck: 0, acceptedWithCheck: 0 });
  await jointDecision(pair, "undo");
  restart();
  for (const prior of [previous, oldCheck]) expect((await get(prior.id)).active).toBe(true);
  for (const next of [team, check]) expect((await get(next.id)).status).toBe("retired");
  expect((await call("work_get", { workId: w })).accepted).toBeUndefined();
  expect((await report(check)).observations.accepted).toBe(0);
  expect((await inspect(oldCheck, { amount: "85.01" }, reviewer)).verdict).toBe("pass");
  await jointDecision(await get(team.id), "rollback");
  expect((await get(team.id)).active).toBe(true);
  expect((await get(check.id)).active).toBe(true);
  await call("context_revoke", { grantId: examples[2] });
  expect((await get(team.id)).active).toBe(false);
  expect((await get(check.id)).active).toBe(false);
  await expect(inspect(check, { amount: "85.01" }, reviewer)).rejects.toThrow("unavailable");
  expect((await call("work_get", { workId: w })).accepted).toBeUndefined();
});
it("A11: a joint change no better than the reviewer check alone cannot replace either prior version", async () => {
  const { team, check, previous, oldCheck, protectedId, cases } = await jointSetup();
  await evaluate(check, cases);
  await runJob(cases.length);
  const examples = await pairExamples(protectedId);
  examples[1] = await dual("legacy single", money("37.00", false), money("74.00"), true,false,v1);
  await evaluate(team, examples, "team");
  await runJob(examples.length);
  expect(await report(team, "team")).toMatchObject({ status: "failed", reason: "joint_gain_not_demonstrated" });
  await expect(jointDecision(team)).rejects.toThrow("unqualified_candidate");
  await expect(decide(check.id)).rejects.toThrow("joint_decision_required");
  await jointDecision(team, "reject");
  restart();
  for (const prior of [previous, oldCheck]) expect((await get(prior.id)).active).toBe(true);
  for (const next of [check, team]) expect((await get(next.id)).status).toBe("rejected");
  expect(rt.bus.deliveries).toHaveLength(0);
});
it("A11: the joint check judges only the two answers while the reviewer consumes the entire brief", async () => {
  const { team, check, examples } = await firstJoint();
  await evaluate(team, examples, "team");
  await runJob(4);
  await jointDecision(team);
  const { message } = await rt.bus.send({
    conversationId: roomId, senderId: "user", target: { kind: "room", id: roomId },
    text: "Legacy receipt. Currency CNY, amount 95.11.", idempotencyKey: "receipt",
  });
  const workId = await launch(team, [{ messageId: message.id, revision: message.revision }]);
  const assignment = async (actor: string) => (await call("work_get", { workId }, actor)).steps[0];
  for (const actor of [builder, lead]) {
    const step = await assignment(actor);
    expect(step.resources).toBeUndefined();
    await call("work_submit", { ...step.submission.arguments,
      items: [{ name: "answer", text: money("95.11", actor === builder) }] }, actor);
  }
  const review = await assignment(reviewer);
  const refs = review.submission.arguments.consumed;
  expect(refs).toHaveLength(3);
  expect(review.resources[0].refs).toEqual(refs.slice(1));
  expect(JSON.parse(review.resources[0].content)).toMatchObject({ recommended: refs[1], flagged: [refs[2]] });
  for (const inputRef of review.resources[0].refs) {
    const result = await call("individual_review", {
      workId, attemptId: review.current, inputRef, version: check.id,
    }, reviewer);
    expect(result.verdict).toBe(inputRef === refs[1] ? "pass" : "flag");
  }
  const submit = (consumed: string[]) => call("work_submit", { ...review.submission.arguments, consumed,
    items: [{ name: "selection", text: refs[1] }, { name: "rationale", text: "CNY matches receipt." }],
    usedResources: [team.id, check.id] }, reviewer);
  await expect(submit(refs.slice(1))).rejects.toThrow("missing_input");
  await submit(refs);
  const score = { workId, attemptId: review.current, candidates: refs.slice(1), expected: money("95.11") };
  expect(await call("team_score", score)).toMatchObject({ candidate: true, loss: 0 });
  await rt.bus.reviseMessage({ messageId: message.id, actorId: "user", text: "Invalidated" });
  restart();
  expect((await call("team_score", score)).status).toBe("unknown");
});
it("A11: no prior versions, paired Undo disables both, permission and module changes suspend both after restart", async () => {
  const { team, check, cases, examples } = await firstJoint();
  await evaluate(team, examples, "team");
  await runJob(4);
  await jointDecision(team);
  const pair = [team.id, check.id];
  const verify = async (active: boolean, status = "current") => {
    for (const id of pair) expect(await get(id)).toMatchObject({ status, active });
    if (!active)
      await expect(
        call("team_preview", { version: team.id, objective: "legacy refund", autoDispatch: false }),
      ).rejects.toThrow(rt.modules.has("team") ? "team_unavailable" : "module_unavailable");
  };
  const trace = vi.spyOn(rt.store.provenance, "descendants");
  for (const [id, wanted] of [
    [examples[0], 2],
    [cases[0], 1],
  ] as const) {
    trace.mockClear();
    expect(new Set(await call("asset_impact", { id, type: "grant" }))).toEqual(new Set(pair));
    expect(trace).toHaveBeenCalledTimes(wanted);
  }
  expect(await call("asset_impact", { id: team.id, type: "version" })).toEqual([check.id]);
  expect(await call("asset_impact", { id: check.id, type: "version" })).toEqual([team.id]);
  await jointDecision(await get(team.id), "undo");
  restart();
  await verify(false, "retired");
  await jointDecision(await get(team.id), "rollback");
  await verify(true);
  for (const only of ["team", "individual"]) {
    restart(["communication", "context", "plan", "work", "learning", only]);
    await verify(false);
    restart();
    await verify(true);
  }
  await call("context_revoke", { grantId: cases[0] });
  restart();
  await verify(false);
  await jointDecision(await get(team.id), "withdraw");
  restart();
  await verify(false, "withdrawn");
});
it("A11: a revoked earlier team baseline cannot restore the old check on its own", async () => {
  const { team, check, previous, protectedId, cases } = await jointSetup();
  await evaluate(check, cases);
  await runJob(4);
  await evaluate(team, await pairExamples(protectedId), "team");
  await runJob(4);
  await jointDecision(team);
  await call("context_revoke", { grantId: previous.grants[0] });
  await expect(jointDecision(await get(team.id), "undo")).rejects.toThrow("support_unavailable");
  restart();
  for (const v of [team, check]) expect((await get(v.id)).active).toBe(true);
});
it("A11: individual holdouts cannot train the linked router, even before a team run is frozen", async () => {
  const { team, examples } = await firstJoint(1, true);
  await expect(evaluate(team, examples, "team")).rejects.toThrow("joint_training_overlap");
  expect((await report(team, "team")).status).toBe("not_evaluated");
});
it("withholding the routing advice preserves the paired checks and the exact result after restart", async () => {
  const { team, check, examples } = await firstJoint();
  await evaluate(team, examples, "team");
  await runJob(4);
  await jointDecision(team);
  const args = { version: team.id, facts: v1, objective: "verify legacy refund", autoDispatch: true, withholdRecommendation: true };
  const { preview } = await call("team_preview", args);
  const { workId } = await call("team_start", { ...args, preview, idempotencyKey: "independent" });
  for (const actor of [builder, lead]) {
    const s = (await call("work_get", { workId }, actor)).steps[0];
    await call("work_submit", {
      ...s.submission.arguments, items: [{ name: "answer", text: money("1.50", actor === builder) }],
    }, actor);
  }
  restart();
  await rt.modules.tick();
  const s = (await call("work_get", { workId }, reviewer)).steps[0];
  const refs = s.resources[0].refs;
  const advice = JSON.parse(s.resources[0].content);
  expect(advice.recommended).toBeUndefined();
  expect(advice.basis).toBeUndefined();
  expect(advice).toMatchObject({ reviewCheck: check.id, flagged: [refs[1]] });
  expect(s.resources[1].version).toBe(check.id);
  await call("work_submit", {
    ...s.submission.arguments, usedResources: [team.id, check.id],
    items: [{ name: "selection", text: refs[0] }, { name: "rationale", text: "Only this answer gives a currency" }],
  }, reviewer);
  expect(await call("team_outcome", { workId, attemptId: s.current, candidates: refs }))
    .toMatchObject({ withheld: true, recommended: refs[0], flagged: [refs[1]], selected: refs[0] });
});
