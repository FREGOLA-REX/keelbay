import { v1 } from "../../__tests__/fixtures/team-policy.js";
import type { Facts } from "../modules/learning/team-policy.js";
import { storeArtifact } from "../artifacts.js";
import { it, expect } from "vitest";
import {
  roomId, builder, reviewer, lead, scope, rt, call, overview, configure, get, def, grant, propose,
  decide, restart, skill, individual, proposeMethod, proposalCases, evaluate, report,
  runJob, inspect, teamPlan, teamProposal, teamCase, teamCases, money, recallTask, contrasts,
} from "../../__tests__/fixtures/learning.js";

it("a directory entry is not a supply; opening the exact memory binds only one live attempt and survives recovery", async () => {
  await configure();
  const content = "仅限本次授权的退款决定。".repeat(120);
  const grantId = await grant(await def(content));
  const v = await propose([grantId], { content });
  await decide(v.id);
  const first = await recallTask("refund one"),
    other = await recallTask("refund two");
  const open = (work: object, actor = builder, extra: object = {}) =>
    call("memory_search", { query: "", version: v.id, ...work, ...extra }, actor);
  const read = async ({ workId }: { workId: string }) => (await call("work_get", { workId }, builder)).steps[0];
  const submit = (work: object, key: string) =>
    call(
      "work_submit",
      { ...work, items: [{ name: "result", text: "Verified the refund" }], usedResources: [v.id], idempotencyKey: key },
      builder,
    );
  const view = await read(first);
  expect(view.resources).toBeUndefined();
  expect(view.additionalResources).toEqual([{ module: "memory", kind: "decision", version: v.id, topic: "refund" }]);
  expect(JSON.stringify(view)).not.toContain("退款决定");
  expect((await overview()).supplies).toEqual([]);
  await expect(submit(first, "only-listed")).rejects.toThrow("resource_not_supplied");
  await expect(open(first, reviewer)).rejects.toThrow("unavailable");
  await expect(open(first, builder, { attemptId: other.attemptId })).rejects.toThrow("stale_attempt");
  await expect(open(first, builder, { roomId: "different" })).rejects.toThrow("wrong_room");
  await expect(open({ attemptId: first.attemptId })).rejects.toThrow("work_scope_required");
  await expect(open(first, builder, { projectId: "different" })).rejects.toThrow("work_scope_required");
  expect((await open({ roomId })).entries[0].version).toBe(v.id);
  await expect(submit(first, "standalone")).rejects.toThrow("resource_not_supplied");
  const exact = (await open(first)).entries[0];
  expect(exact.content).toBe(content);
  expect(exact.readWith).toBe("keelbay_read");
  expect((await call("read", { ref: exact.refs[0] }, builder)).text).toBe(content);
  expect((await overview()).supplies[0]).toMatchObject({
    ...first,
    version: v.id,
    actor: builder,
    via: "memory_search",
  });
  restart();
  await expect(submit(other, "wrong-work")).rejects.toThrow("resource_not_supplied");
  await submit(first, "bound");
  await expect(open(first)).rejects.toThrow("stale_attempt");
  const owner = await call("work_get", { workId: first.workId });
  expect(owner.steps[0].attempt.items[0].text).toEqual("Verified the refund");
  const approved = await call("work_accept", {
    workId: first.workId,
    attemptIds: [first.attemptId],
    expectedRevision: 1,
    idempotencyKey: "ok",
    note: "Checked source",
  });
  expect(approved.workId).toBe(first.workId);
  const ledger = async () => (await call("work_evidence", { workId: first.workId })).attempts[0];
  expect(await ledger()).toMatchObject({ supplied: [v.id], consumption: { resources: [v.id] } });
  expect((await call("work_evidence", { workId: other.workId })).attempts[0].supplied).toEqual([]);
  await call("context_revoke", { grantId });
  expect((await open(other)).entries).toEqual([]);
  expect(await ledger()).toMatchObject({ supplied: [v.id], consumption: { resources: [v.id] } });
  expect((await call("work_get", { workId: first.workId })).state).toBe("blocked");
  expect((await read(other)).additionalResources).toBeUndefined();
  await expect(call("read", { ref: exact.refs[0] }, builder)).rejects.toThrow("unavailable");
});
it("page beyond 12, rank the exact topic, and fence old cursors against authority, room, query and work changes", async () => {
  await configure();
  const originals = [];
  for (let i = 0; i < 15; i++) {
    const g = await grant(await def("退款协议 " + i));
    const v = await propose([g], { topic: i === 14 ? "退款" : "退款业务" + i, content: "退款协议 " + i });
    await decide(v.id);
    originals.push(v);
  }
  const page = (args: object = {}, actor = builder) => call("memory_search", { query: "退款", roomId, ...args }, actor);
  const first = await page();
  expect(first.entries).toHaveLength(12);
  expect(first.entries[0].version).toBe(originals[14].id);
  const cursor = first.nextCursor;
  expect(cursor).toBeTruthy();
  const work = await recallTask("审核退款");
  await expect(page({ cursor, ...work })).rejects.toThrow("stale_cursor");
  await expect(page({ cursor }, lead)).rejects.toThrow("stale_cursor");
  await expect(page({ cursor, roomId: "room_other" })).rejects.toThrow("stale_cursor");
  await expect(page({ cursor, query: "业务" })).rejects.toThrow("stale_cursor");
  restart();
  const second = await page({ cursor });
  expect(second.entries).toHaveLength(3);
  expect(second.nextCursor).toBeNull();
  expect(new Set([...first.entries, ...second.entries].map((v) => v.version))).toEqual(
    new Set(originals.map((v) => v.id)),
  );
  await call("context_revoke", { grantId: originals[0].grants[0] });
  await expect(page({ cursor })).rejects.toThrow("stale_cursor");
  expect((await page({ version: originals[0].id })).entries).toEqual([]);
});
it("active review can use an approved Skill beyond the topic match but cannot carry restricted sources into a bound result", async () => {
  await configure({ enabled: ["memory", "individual"], dailySteps: 10 });
  const local = await propose([await grant(await def("Internal refund"))]);
  await decide(local.id);
  const example = await def("Use money for external amounts");
  const grants = [await grant(example), await grant(example, reviewer)];
  const check = await individual(grants, { topic: "amount validation" });
  const cases = [...(await proposalCases()), ...(await proposalCases(reviewer, 2))];
  await evaluate(check, cases);
  await runJob(cases.length);
  await decide(check.id);
  const { workId } = await call("plan_set", {
    roomId,
    objective: "monthly reconciliation",
    autoDispatch: true,
    idempotencyKey: "audit",
    steps: [
      { id: "draft", title: "draft", assignee: builder, produces: ["line"], effect: "local" },
      {
        id: "audit",
        title: "audit",
        assignee: reviewer,
        produces: ["review"],
        inputs: [{ stepId: "draft", item: "line" }],
        effect: "local",
      },
    ],
  });
  const s = (await call("work_get", { workId }, builder)).steps[0];
  expect(s.resources).toBeUndefined();
  const work = { workId, attemptId: s.current };
  expect((await call("memory_search", { ...work, query: "refund" }, builder)).entries).toEqual([]);
  expect((await call("individual_assets", { ...work, query: "amount" }, builder)).entries[0].version).toBe(check.id);
  const result = await call("individual_review", { ...work, version: check.id, draft: money("11.50") }, builder);
  expect(result.verdict).toBe("pass");
  await call(
    "work_submit",
    { ...work, idempotencyKey: "draft-a", items: [{ name: "line", text: money("11.50") }], usedResources: [check.id] },
    builder,
  );
  const downstream = (await call("work_get", { workId }, reviewer)).steps[0];
  expect(downstream.attempt.inputs[0].resources).toEqual([check.id]);
  expect(downstream.submission.arguments.consumed).toEqual(
    downstream.attempt.inputs.map((i: { ref: string }) => i.ref),
  );
  expect(downstream.submission.arguments).not.toHaveProperty("remainingOriginals");
  expect(downstream.submission.next).toBe("keelbay_work_submit");
  const provided = (await overview()).supplies.filter((x: any) => x.attemptId === s.current);
  expect(provided.map((x: any) => x.via)).toEqual(["individual_review", "individual_assets"]);
  expect(provided.some((x: any) => x.version === local.id)).toBe(false);
  expect((await report(check)).activity).toEqual({ calls: 1, checked: 1, declaredWithCheck: 1, acceptedWithCheck: 0 });
  await expect(
    call("individual_review", { ...work, version: check.id, draft: money("11.50") }, builder),
  ).rejects.toThrow("stale_attempt");
});
it("records two explicit checks, freezes evidence and keeps used holdouts separate across restart and revocation", async () => {
  await configure({ enabled: ["individual"], dailySteps: 25 });
  const input = await contrasts([
    '{"currency":"USD","amount":"8.20"}',
    '{"amount":"7.2","currency":"USD"}',
    '{"amount":"6.00","currency":""}',
  ]);
  const v = await proposeMethod(input, skill(true));
  expect(JSON.parse(v.content).verifier).toEqual(skill(true));
  expect(v.trainingLabels).toEqual(input.labels);
  expect((await proposeMethod({ ...input, grants: input.grants.slice().reverse() }, skill(true))).id).toBe(v.id);
  expect(v.active).toBe(false);
  const cases = await proposalCases();
  await evaluate(v, cases);
  await runJob(3);
  await decide(v.id);
  restart();
  expect((await get(v.id)).trainingLabels).toEqual(input.labels);
  expect((await inspect(v, { currency: "", amount: "50.00" })).issues).toEqual(["currency: nonempty"]);
  expect((await inspect(v, { currency: "CNY", amount: "50.0" })).issues).toEqual(["amount: money"]);
  const clone = await grant(await def('{"currency":"CNY","amount":"1.10"}'));
  const offered = await call("individual_examples", { grants: [...input.grants, ...cases, clone] });
  expect(offered.filter((x: any) => x.holdout).map((x: any) => x.id)).toEqual([...cases, clone]);
  expect(JSON.stringify(offered)).not.toContain("amount");
  await expect(
    proposeMethod({
      ...input,
      grants: [...input.grants, clone],
      labels: { ...input.labels, [clone]: { expected: "pass", protected: true } },
    }),
  ).rejects.toThrow("training_overlap");
  await call("context_revoke", { grantId: input.grants[0] });
  expect((await get(v.id)).trainingLabels).toBeUndefined();
  expect((await call("individual_examples", { grants: input.grants })).length).toBe(2);
  await runJob(2);
  restart();
  expect((await get(v.id)).content).toBeUndefined();
  await expect(inspect(v, { amount: "8.20" })).rejects.toThrow("unavailable");
});
it("declines ambiguous examples, contradictory labels, agent inventions, repeated material and inactive sources", async () => {
  await configure({ enabled: ["individual"] });
  const input = await contrasts(['{"amount":"1.10","tag":"A"}', '{"amount":"1.1","tag":""}']);
  await expect(call("individual_propose", input)).rejects.toThrow("method");
  const clone = await grant(await def('{"tag":"A","amount":"1.10"}'));
  const forged = await grant(await def('{"amount":"3.40"}', "p_lead"));
  const unauthorized = await grant(await def('{"amount":"2.0"}'), builder, false);
  const original = (await proposalCases())[0]!;
  for (const [id, reason] of [
    [clone, "duplicate_training_case"],
    [forged, "independent_owner_case_required"],
    [unauthorized, "learning_source_unavailable"],
    [original, "outcome_already_recorded"],
  ] as const) {
    const args = {
      ...input,
      grants: [...input.grants, id],
      labels: { ...input.labels, [id]: { expected: "flag", protected: false } },
    };
    await expect(proposeMethod(args)).rejects.toThrow(reason);
  }
  expect(await call("individual_examples", { grants: [forged, unauthorized] })).toEqual([]);
  await expect(call("individual_examples", { grants: [original] }, builder)).rejects.toThrow("purpose_denied");
  expect((await overview()).versions).toHaveLength(0);
});
it("applies declared report sections to actual content, with empty and nested fenced headings left unfilled", async () => {
  await configure({ enabled: ["individual"] });
  const input = await contrasts([
    "# Evidence\nchecked\n# Risks\nnetwork failure",
    "# Evidence\nok\n# Risks\n",
    "# Evidence\n~~~~\n~~~\n# Evidence\nfake\n~~~~\n# Risks\nlatency",
  ]);
  const v = await proposeMethod(input, { sections: ["evidence", "risks"] });
  expect(v.kind).toBe("playbook");
  expect(JSON.parse(v.content).verifier).toEqual({ sections: ["evidence", "risks"] });
  const holdout = await contrasts([
    "## Risks\nprice\n## Evidence\nlog",
    "## Evidence\nreport\n~~~\n## Risks\nnone\n~~~",
    "## Risks\nunknown",
  ]);
  holdout.labels[holdout.grants[0]!]!.protected = true;
  await call("individual_evaluate", { version: v.id, hash: v.hash, grants: holdout.grants, labels: holdout.labels });
  await runJob(3);
  await decide(v.id);
  const result = await call(
    "individual_review",
    { roomId, version: v.id, draft: "## Evidence\nActual\n## Risks\n   " },
    builder,
  );
  expect(result.issues).toEqual(["Missing or empty section: risks"]);
  expect(result.findings).toEqual([{ section: "risks", reason: "empty_section" }]);
  const inspect = (draft: string) => call("individual_review", { roomId, version: v.id, draft }, builder);
  const sample = "## EVIDENCE\n~~~~md\n# Risks\nprivate example\n~~~\n# Risks\nunknown\n~~~~\n# Other\ntext";
  const issue = await inspect(sample);
  expect(issue.findings).toEqual([
    { section: "evidence", reason: "empty_section" }, { section: "risks", reason: "missing_heading" },
  ]);
  expect(JSON.stringify(issue)).not.toContain("private example");
  const valid = await inspect(sample + "\n## Risks\nno risks\n## Evidence\nchecked\n## Evidence\n");
  expect(valid.verdict).toBe("pass");
  expect(valid.findings).toBeUndefined();
  const { workId, attemptId } = await call("work_start", {
    roomId, assignee: builder, objective: "Publish report", requiredItems: ["report"],
    effect: "local", idempotencyKey: "report",
  });
  const check = async (ending: string) => {
    const body = "## Evidence\r\n" + "a\n".repeat(50000) +
      "## Risks\r\n   ~~~~csv\r\n~~~\n# Risks\nfake\n~~~~ text\n" + ending;
    const file = storeArtifact(rt, {
      name: "report.md", mime: "text/markdown", content: Buffer.from(body),
      sender: rt.bus.sessions.get(builder)!, conversationId: roomId,
    });
    return call("individual_review", { workId, attemptId, version: v.id, artifactId: file.id }, builder);
  };
  expect((await check("hidden")).issues).toEqual(result.issues);
  expect((await check("~~~~~\r\n \t\r\n# Appendix\nok")).issues).toEqual(result.issues);
  expect((await check("~~~~~\r\n正文")).issues).toEqual([]);
});
it("requires authored contracts, ignores word order, and keeps training separate from evaluation", async () => {
  await configure({ enabled: ["individual", "team"], dailySteps: 25 });
  const training = [await teamCase("Audit external service", "525", ["5.25","5.25"], ["525","525"],false,v1),
    await teamCase("New query","7.00",["7.00","7.00"],["700","700"],true)];
  const propose = (grants:string[])=>call("team_propose",{topic:"refund",scope,grants,policy:teamPlan});
  await expect(call("team_propose",{topic:"refund",scope,grants:training})).rejects.toThrow();
  const v=await propose(training);
  expect(JSON.parse(v.content)).toEqual(teamPlan);
  expect((await propose([...training].reverse())).id).toBe(v.id);
  const available=await call("team_examples",{grants:training});
  expect(available[0].members).toEqual([builder,lead]);
  expect(JSON.stringify(available)).not.toContain("external service");
  expect(await call("individual_examples",{grants:training})).toEqual([]);
  const cases=await teamCases();
  await evaluate(v,cases,"team");
  await runJob(4);
  expect((await report(v,"team")).comparisons.map((x:any)=>x.count)).toEqual([3,3,2,4]);
  await decide(v.id);
  const preview=(objective:string,facts:Facts)=>call("team_preview",{version:v.id,objective,facts,autoDispatch:false});
  expect((await preview("No routing tokens",v1)).contract.primary).toBe(lead);
  expect((await preview("legacy legacy refund",{schema:"v10"})).contract).toBeUndefined();
  restart();
  expect((await get(v.id)).active).toBe(true);
  await call("context_revoke",{grantId:training[0]});
  expect((await get(v.id)).active).toBe(false);
  expect(await call("team_examples",{grants:[training[0]]})).toEqual([]);
});
it("rejects overlapping contracts, invalid local rosters and duplicate duties", async () => {
  await configure({enabled:["team"]});
  const contract=teamPlan.contracts[0]!;
  for(const extra of [
    {contracts:[contract,contract]},
    {contracts:[{...contract,primary:"outside"}]},
    {contracts:[{...contract,duties:[...contract.duties,contract.duties[0]]}]},
    {contracts:[{...contract,review:"self"}]},
  ]) await expect(teamProposal({...teamPlan,...extra} as typeof teamPlan)).rejects.toThrow();
  expect((await overview()).versions).toHaveLength(0);
});

it("keeps material in the original partition when another proposal races enrollment or its training grant is revoked", async () => {
  await configure({ enabled: ["individual"], dailySteps: 25 });
  const seed = await contrasts(['{"amount":"8.20"}', '{"amount":"6.5"}']);
  const v = await proposeMethod(seed);
  const held = await proposalCases();
  const other = await individual([held[0]!], { topic: "another" });
  await evaluate(v, held);
  const fresh = await proposalCases(builder, 4);
  await expect(evaluate(other, fresh)).rejects.toThrow("training_overlap");
  await call("context_revoke", { grantId: seed.grants[0] });
  await runJob(2);
  restart();
  const copy = await grant(await def('{"amount": "8.20"}'));
  const [meta] = await call("individual_examples", { grants: [copy] });
  expect(meta).toMatchObject({ trained: true, holdout: false });
  const next = await individual([await grant(await def("Another reason"))]);
  const labels = { [copy]: { expected: "pass", protected: true } };
  await expect(
    call("individual_evaluate", { version: next.id, hash: next.hash, grants: [copy, ...fresh], labels }),
  ).rejects.toThrow("training_overlap");
  expect((await report(next)).status).toBe("not_evaluated");
});

it("auto-supplies relevant Skills over 4 KiB via applies matching while excluding unrelated work", async () => {
  await configure({ enabled: ["individual"], dailySteps: 10 });
  const g = await grant(await def("Defensive JavaScript engineering guidelines"));
  const longRef = "Check Object.defineProperty, sparse array length, and BigInt decimals. ".repeat(85);
  const v = await call("individual_propose", {
    topic: "Defensive JS engineering standard",
    scope,
    grants: [g],
    method: {
      kind: "skill",
      instructions: "Verify prototype-safe keys and sparse array structure before submitting JavaScript code.",
      applies: "JavaScript and TypeScript module bug-fix and implementation tasks governed by a specification.",
      excludes: "Non-code JSON configuration lookups.",
      rules: [{ id: "proto-safe", principle: "Use Object.defineProperty", except: "Non-code", verify: "Trace __proto__", stop: "Verified" }],
      references: [{ title: "Reference A", body: longRef.slice(0, 1900) }, { title: "Reference B", body: longRef.slice(0, 1900) }, { title: "Reference C", body: longRef.slice(0, 1900) }],
    },
  });
  expect(Buffer.byteLength(v.content)).toBeGreaterThan(4500);
  await decide(v.id);
  const matching = await recallTask("Fix createUndoBuffer in module.js to satisfy spec.md JavaScript implementation");
  const mView = (await call("work_get", { workId: matching.workId }, builder)).steps[0];
  expect(mView.resources?.map((r: any) => r.version)).toEqual([v.id]);
  expect(mView.additionalResources).toBeUndefined();
  const unrelated = await recallTask("Inspect static staging webhook retry backoff value");
  const uView = (await call("work_get", { workId: unrelated.workId }, builder)).steps[0];
  expect(uView.resources).toBeUndefined();
});
