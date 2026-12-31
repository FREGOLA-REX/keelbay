import {comparisonPolicy,v1} from "../packages/daemon/__tests__/fixtures/team-policy.ts";
// Synthetic owner-labelled material. Never run against an existing workspace.
import { settlementMethod } from "./verification/practice-fixture.mjs";
import assert from "node:assert/strict";
export async function teamFixture(
  post,
  reviewer,
  members = ["s_builder", "s_lead"],
  size = 4,
  joint = false,
  labelled = false,
) {
  assert(size >= 4 && size <= 96 && members.length === 2);
  const tool = (name, data) => post("tools/keelbay_" + name, data);
  const source = (await post("rooms", { title: "Owner evaluation records" })).id;
  const policy = comparisonPolicy(members,reviewer);
  const grant = async (text, objective) => {
    await post("conversations/" + source + "/send", { text });
    const row = (await tool("search", { source, query: "", limit: 1 })).matches[0];
    const selection = { source, recipient: reviewer, objective, allowLearning: true, refs: [row.ref] };
    const { preview } = await tool("context_preview", selection);
    return (await tool("context_grant", { selection, preview, idempotencyKey: "case-" + row.messageId })).id;
  };
  const example = async (objective, expected, a, b, protect = false, facts={}) =>
    grant(
      JSON.stringify({
        objective, facts,
        expected,
        protected: protect,
        answers: { [members[0]]: a, [members[1]]: b },
      }),
      objective,
    );
  const amount = (value, complete = true) =>
    JSON.stringify({ amount: value, ...(complete ? { currency: "CNY" } : {}) });
  const train = (goal, a, b, second, facts) => {
    const left = joint ? amount(a) : a,
      right = joint ? amount(b) : b;
    return example(goal, second ? right : left, [left, left], [right, right], !second,facts);
  };
  const training = labelled
    ? [
        await train("refund legacy checkout", "61.00", "16.00", true,v1),
        await train("legacy refund transaction", "73.35", "37.35", true,v1),
        await train("refund current client", "9.00", "90.00", false),
      ]
    : await grant("Route legacy refund questions for a second opinion.", "Compatibility concern");
  if (joint) {
    const sample = (draft, expected, protect = false) =>
      grant(
        JSON.stringify({ draft: JSON.stringify(draft), expected, protected: protect }),
        "Check " + expected + " " + draft.amount,
      );
    const checkCases = [
      await sample({ amount: "9.75", currency: "CNY" }, "pass", true),
      await sample({ amount: "2.5", currency: "CNY" }, "flag"),
      await sample({ amount: "7.81" }, "flag"),
    ];
    const checkTraining = [
      await grant(JSON.stringify({ amount: "18.25", currency: "CNY" }), "Approved example"),
      await grant(JSON.stringify({ amount: "11.7", currency: "CNY" }), "Lost precision"),
      await grant(JSON.stringify({ amount: "25.00", currency: "" }), "Empty currency"),
    ];
    const check =
      joint === "ui"
        ? undefined
        : await tool("individual_propose", {
    method: settlementMethod(true),
            scope: { kind: "room", id: "room_dev" },
            topic: "refund",
            grants: checkTraining,
            labels: Object.fromEntries(
              checkTraining.map((id, i) => [id, { expected: i ? "flag" : "pass", protected: false }]),
            ),
          });
    const row = (goal, left, right, second = false, protect = false, facts={}) =>
      example("refund " + goal, second ? right : left, [left, left], [right, right], protect, facts);
    const cases = [
      await row("protected", amount("42.00"), amount("24.00"), false, true),
      await row("legacy routing", amount("37.00"), amount("74.00"), true,false,v1),
      await row("v2", amount("19.90", false), amount("19.90"), true),
      await row("legacy response", amount("7.00"), amount("7.00", false),false,false,v1),
    ];
    for (let k = 4; k < size; k++) cases.push(await row("fixed " + k, amount(k + ".01"), amount(k + ".01")));
    return { training, cases, policy, check, checkCases, checkTraining };
  }
  const cases = [
    await example("refund v2", "42.00", ["42.00", "42.00"], ["4200", "4200"], true),
    await example("refund legacy", "4200", ["42.00", "4200"], ["4200", "4200"],false,v1),
    await example("refund mobile", "18.91", ["18.91", "18.91"], ["18.91", "1891"]),
    await example("legacy refund old", "199", ["1.99", "1.99"], ["199", "1.99"],false,v1),
  ];
  for (let k = 4; k < size; k++)
    cases.push(await example("refund fixed " + k, String(k), [String(k), String(k)], [String(k), String(k)]));
  return { training, cases, policy };
}
export async function activateTeam(post, runtime, reviewer, size = 4, members, joint = false) {
  const tool = (name, data) => post("tools/keelbay_" + name, data);
  await tool("learning_configure", {
    expectedRevision: 0,
    enabled: joint ? ["team", "individual"] : ["team"],
    dailySteps: size + (joint ? 3 : 0),
    idleSeconds: 1,
    paused: false,
  });
  const { training, cases, policy, check, checkCases } = await teamFixture(
    post,
    reviewer,
    members?.slice().sort(),
    size,
    joint,
    true,
  );
  if (check) await qualify(tool, runtime, "individual", check, checkCases);
  const v = await tool("team_propose", {
    scope: { kind: "room", id: "room_dev" },
    topic: "refund",
    grants: training,policy,
    reviewCheck: check
      ? { assetId: check.assetId, version: check.id, hash: check.hash, expectedRevision: check.revision }
      : undefined,
  });
  assert.deepEqual(JSON.parse(v.content), policy);
  const report = await qualify(tool, runtime, "team", v, cases);
  const asset = await tool("asset_decide", {
    companion: v.companion,
    version: v.id,
    assetId: v.assetId,
    hash: v.hash,
    expectedRevision: v.revision,
    action: "adopt",
    reason: "Reviewed independent fixtures",
  });
  return { asset, cases, report, check };
}

async function qualify(tool, runtime, mode, version, grants) {
  await tool(mode + "_evaluate", { version: version.id, hash: version.hash, grants });
  for (let k = 0; k < grants.length; k++) {
    runtime.modules.lastForeground = 0;
    await runtime.modules.tick();
  }
  const result = await tool(mode + "_report", { version: version.id });
  assert.equal(result.status, "passed");
  return result;
}

// Keep the web and native acceptance paths on the same target evidence.
// Local members and competing assignment contracts are supplied explicitly.
export async function transferCases(post, room, reader, members, confounded = false) {
  const tool = (name, data) => post("tools/keelbay_" + name, data);
  assert.deepEqual(members, [...members].sort());
  const evidence = (await post("rooms", { title: "Mobile evidence" })).id;
  const project = await tool("project_set", { title: "Payments", sources: [room, evidence] });
  const policy = (await tool("learning_overview")).policy;
  await tool("learning_configure", {
    enabled: policy.enabled,
    expectedRevision: policy.revision,
    dailySteps: 32,
    idleSeconds: 1,
    paused: false,
  });
  const kiosk={channel:"counter"}, both={...kiosk,...v1};
  const sample = async (goal, amount, second, protect = false, facts={}) => {
    const objective = "refund " + goal,
      value = (amount / 100).toFixed(2),
      wrong = String(amount);
    const left = second ? wrong : value,
      right = second ? value : wrong;
    await post("conversations/" + evidence + "/send", {
      text: JSON.stringify({
        objective, facts,
        expected: value,
        answers: { [members[0]]: [left, left], [members[1]]: [right, right] },
        protected: protect,
      }),
    });
    const ref = (await tool("search", { source: evidence, query: "", limit: 1 })).matches[0].ref;
    const selection = { refs: [ref], recipient: reader, allowLearning: true, objective, projectId: project.id };
    const { preview } = await tool("context_preview", selection);
    return (await tool("context_grant", { selection, preview, idempotencyKey: crypto.randomUUID() })).id;
  };
  // Both rules fit training. Keep the two conditions together to test a false win.
  const training = [
    await sample("legacy kiosk order", 514, true,false,both),
    await sample("legacy kiosk retry", 1608, true,false,both),
    await sample("web checkout", 2917, false),
  ];
  const cases = [
    await sample("recent checkout", 537, false, true),
    await sample(confounded ? "legacy kiosk tablet" : "legacy tablet", 820, true,false,confounded?both:v1),
    await sample(confounded ? "modern counter" : "modern kiosk", 1760, false,false,confounded?{}:kiosk),
    await sample(confounded ? "legacy kiosk export" : "legacy export", 4141, true,false,confounded?both:v1),
  ];

  return { project, training, cases, policy:comparisonPolicy(members,reader,v1,[kiosk]) };
}

export async function activateTransfer(post, runtime, room, reader, members) {
  const tool = (name, data) => post("tools/keelbay_" + name, data);
  const source = await activateTeam(post, runtime, "s_reviewer");
  const { project, training, cases, policy } = await transferCases(post, room, reader, members);
  const pin = (v) => ({ assetId: v.assetId, version: v.id, hash: v.hash, expectedRevision: v.revision });
  const input = { scope: { kind: "room", id: room }, topic: "refund", grants: training };
  await assert.rejects(tool("team_propose", input), /policy/);
  const v = await tool("team_propose", { ...input, policy, transferFrom: pin(source.asset) });
  assert.equal(v.teamProject.id, project.id);
  assert.equal(v.transferFrom, source.asset.id);
  assert.equal(v.localMatches, 2);
  assert.deepEqual(JSON.parse(v.content), policy);
  const report = await qualify(tool, runtime, "team", v, cases);
  assert.deepEqual(
    report.comparisons.map((r) => r.count),
    [2, 2, 2, 4],
  );
  assert.equal(report.sourceComparison.candidate, 4);
  const asset = await tool("asset_decide", {
    ...pin(v),
    action: "adopt",
    reason: "Checked separate project cases and protected control",
  });
  console.log(
    JSON.stringify({
      source: source.asset.id,
      transfer: asset.id,
      sourceRule: JSON.parse(source.asset.content),
      rule: JSON.parse(v.content),
      ambiguousWithoutSource: true,
      localMatches: v.localMatches,
      target: report.summary,
    }),
  );
  return { asset, report, source };
}
