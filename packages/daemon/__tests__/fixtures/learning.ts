import { comparisonPolicy, v1 } from "./team-policy.js";
import type { Facts } from "../../src/modules/learning/team-policy.js";
import { expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createRuntime, seedDemoRoom, type DaemonRuntime } from "../../src/runtime.js";

const roomId = "room_dev",
  builder = "s_builder",
  reviewer = "s_reviewer",
  lead = "s_lead";
const scope = { kind: "room", id: roomId };
let home: string,
  rt: DaemonRuntime,
  n = 0;
const nextId = () => ++n;
const call = async (op: string, i: object = {}, actor = "user"): Promise<any> =>
  rt.modules.call(actor, "keelbay_" + op, i);
const overview = () => call("learning_overview");
const configure = async (override: object = {}) =>
  call("learning_configure", {
    expectedRevision: (await overview()).policy.revision,
    enabled: ["memory"],
    dailySteps: 5,
    idleSeconds: 1,
    paused: false,
    ...override,
  });
const get = async (id: string) => (await overview()).versions.find((v: any) => v.id === id);
const def = async (text: string, senderId = "user") => {
  const { message } = await rt.bus.send({
    conversationId: roomId,
    target: { kind: "room", id: roomId },
    senderId,
    text,
    idempotencyKey: "source" + nextId(),
  });
  return message;
};
const grant = async (message: { id: string }, recipient = builder, allowLearning = true, other: object = {}) => {
  const row = (await call("search", { roomId, query: "", limit: 30 })).matches.find(
    (m: any) => m.messageId === message.id,
  );
  const selection = {
    refs: [row.ref],
    source: roomId,
    recipient,
    allowLearning,
    objective: "Check currency",
    ...other,
  };
  const { preview } = await call("context_preview", selection);
  return (await call("context_grant", { selection, preview, idempotencyKey: "grant" + nextId() })).id as string;
};
const propose = (grants: string[], other: object = {}) =>
  call("memory_propose", {
    scope,
    topic: "refund",
    kind: "decision",
    content: "Use decimal yuan for external refunds",
    grants,
    ...other,
  });
const decide = async (id: string, action = "adopt") => {
  const v = await get(id);
  return call("asset_decide", {
    assetId: v.assetId,
    expectedRevision: v.revision,
    version: id,
    hash: v.hash,
    action,
    reason: "Reviewed the original",
  });
};
const query = async (actor = builder, filter: object = { roomId }) =>
  (await call("memory_search", { query: "", ...(!("query" in filter || "version" in filter) && { browse: true }), ...filter }, actor)).entries;
function close() {
  rt.modules.close();
  rt.store.close();
}
function restart(modules?: string[]) {
  close();
  rt = createRuntime({ native: () => [], hydrate: true, modules });
}
beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), "keelbay-memory-"));
  vi.stubEnv("KEELBAY_HOME", home);
  rt = createRuntime({ native: () => [] });
  await seedDemoRoom(rt);
  rt.persist();
  await rt.bus.setWakeMode({ conversationId: roomId, mode: "swarm", actorId: "user" });
});
afterEach(() => {
  close();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

const skill = (currency = false) => ({
  checks: [{ field: "amount", format: "money" }, ...(currency ? [{ field: "currency", format: "nonempty" }] : [])],
});
const contract = (verifier: object) => ({
  kind: "sections" in verifier ? "playbook" : "skill",
  instructions: "Compare each observation against its signed original.",
  applies: "Contract review", excludes: "Missing specification",
  rules: [{ id: "a", principle: "Verify before reporting.", except: "Keep signed exceptions.",
    verify: "Match units and identifiers first.", stop: "Report conflicting terms." }],
  ...("sections" in verifier ? {} : { references: [{ title: "Authority", body: "The signed specification controls." }] }),
  verifier,
});
const individual = (grants: string[], extra: { skill?: object; [key: string]: unknown } = {}) => {
  const { skill: checks = skill(), ...args } = extra;
  return call("individual_propose", { grants, topic: "refund", scope, method: contract(checks), ...args });
};
const proposeMethod = (input: object, checks: object = skill()) =>
  call("individual_propose", { ...input, method: contract(checks) });
const proposalCases = async (actor = builder, offset = 1) => {
  const make = async (draft: object, expected: string, protect = false) =>
    grant(await def(JSON.stringify({ draft: JSON.stringify(draft), expected, protected: protect })), actor);
  return [
    await make({ amount: offset + ".10", currency: "CNY" }, "pass", true),
    await make({ amount: offset + ".1", currency: "CNY" }, "flag"),
    await make({ amount: offset * 100, currency: "CNY" }, "flag"),
  ];
};
const evaluate = (v: any, grants: string[], mode = "individual") =>
  call(mode + "_evaluate", { version: v.id, hash: v.hash, grants });
const report = (v: any, mode = "individual") => call(mode + "_report", { version: v.id });
const runJob = async (steps: number) => {
  for (let i = 0; i < steps; i++) {
    rt.modules.lastForeground = 0;
    await rt.modules.tick();
  }
};
const inspect = (v: any, draft: object, actor = builder) =>
  call("individual_review", { roomId, version: v.id, draft: JSON.stringify(draft) }, actor);

const teamPlan = comparisonPolicy([builder,lead],reviewer);
const counter = { channel: "counter" }, phone = { device: "mobile" };
const bothFacts = { ...v1, ...counter };
const teamProposal = async (policy = teamPlan, recipient = reviewer, extra: object = {}) =>
  call("team_propose", {
    scope,
    topic: "refund",
    grants: [await grant(await def("An old integration needs separate review."), recipient)],
    policy,
    ...extra,
  });
const teamCase = async (objective: string, expected: string | undefined, a: string[], b: string[], protect = false, facts: Facts = {}) =>
  grant(
    await def(JSON.stringify({ objective, facts, expected, answers: { [builder]: a, [lead]: b }, protected: protect })),
    reviewer,
  );
const teamCases = async () => [
  await teamCase("refund v2", "42.00", ["42.00", "42.00"], ["4200", "4200"], true),
  await teamCase("refund legacy", "4200", ["42.00", "4200"], ["4200", "4200"],false,v1),
  await teamCase("refund mobile", "18.91", ["18.91", "18.91"], ["18.91", "1891"],false,phone),
  await teamCase("legacy refund old", "199", ["1.99", "1.99"], ["199", "1.99"],false,v1),
];
const adoptTeam = async () => {
  await configure({ enabled: ["team", "individual"], dailySteps: 25 });
  const v = await teamProposal();
  const cases = await teamCases();
  const job = await evaluate(v, cases, "team");
  expect(job.status).toBe("pending");
  await runJob(4);
  const replay = await report(v, "team");
  expect(replay.summary).toMatchObject({ cases: 4, candidate: 4, baseline: 2, regressions: 0 });
  expect(replay.comparisons.map((c: any) => c.count)).toEqual([3, 3, 2, 4]);
  expect(replay.results.every((r: any) => r.loss === 0)).toBe(true);
  await decide(v.id);
  return { v, cases };
};
const launch = async (v: any, inputs?: object[]) => {
  const args = { version: v.id, facts: v1, objective: "verify legacy refund amount", autoDispatch: true, inputs };
  const preview = await call("team_preview", args);
  const launch = { ...args, preview: preview.preview, idempotencyKey: "launch" };
  await expect(call("team_start", { ...launch, objective: "other refund" })).rejects.toThrow("preview_changed");
  await expect(call("team_start", launch, reviewer)).rejects.toThrow("purpose_denied");
  const w = await call("team_start", launch);
  expect((await call("team_start", launch)).replayed).toBe(true);
  return w.workId;
};
const reviewedRoot = (v: { id: string }) =>
  async (index: number, expected?: string, declare = true, second = "1002",
    review?: { objective: string; withholdRecommendation?: boolean }) => {
    const args = { version: v.id, facts: v1, objective: "verify legacy refund " + nextId(), autoDispatch: true, ...review };
    const { preview } = await call("team_preview", args);
    const { workId } = await call("team_start", { ...args, preview, idempotencyKey: "live" + n });
    for (const [actor, text] of [
      [builder, "10.02"],
      [lead, second],
    ] as const) {
      const step = (await call("work_get", { workId }, actor)).steps[0];
      await call(
        "work_submit",
        { workId, attemptId: step.current, idempotencyKey: step.current, items: [{ name: "answer", text }] },
        actor,
      );
    }
    const r = (await call("work_get", { workId }, reviewer)).steps[0];
    const candidates = r.attempt.inputs.map((x: any) => x.ref);
    const attemptId = r.current;
    const request = {
      workId,
      attemptId,
      idempotencyKey: attemptId,
      consumed: candidates,
      items: [
        { name: "selection", text: candidates[index] ?? "none" },
        { name: "rationale", text: "Reviewed both sources" },
      ],
      usedResources: declare ? [v.id] : [],
    };
    await call("work_submit", request, reviewer);
    await call("work_submit", request, reviewer);
    const w = await call("work_get", { workId });
    await call("work_accept", {
      workId,
      attemptIds: w.steps.map((s: any) => s.current),
      expectedRevision: 1,
      note: "Receipt only",
      idempotencyKey: "accept" + n,
    });
    if (expected) await call("team_score", { workId, attemptId, candidates, expected });
    return { workId, attemptId, candidates: candidates as string[] };
  };

// A11: a reviewer check and a routing change must each matter, and go live together.
const pin = (v: any) => ({ assetId: v.assetId, version: v.id, hash: v.hash, expectedRevision: v.revision });
const jointDecision = async (v: any, action = "adopt", extra: object = {}) =>
  call("asset_decide", { ...pin(v), companion: v.companion, action, reason: "Compared all six controls", ...extra });
const money = (amount: string, currency = true) => JSON.stringify({ amount, ...(currency ? { currency: "CNY" } : {}) });
const dual = async (objective: string, a: string, b: string, right = false, protect = false, facts: Facts = {}) =>
  teamCase("refund " + objective, right ? b : a, [a, a], [b, b], protect, facts);
const pairExamples = async (protectedId?: string) => [
  protectedId ?? (await dual("normal protected", money("24.10"), money("81.00"), false, true)),
  await dual("legacy routing", money("37.00"), money("74.00"), true,false,v1),
  await dual("new scale", money("19.90", false), money("19.90"), true),
  await dual("legacy validation", money("7.00"), money("7.00", false),false,false,v1),
];
const jointSetup = async () => {
  await configure({ enabled: ["individual", "team"], dailySteps: 96 });
  const g = await grant(await def("Require currency in reports"), reviewer);
  const oldCheck = await individual([g]);
  const cases = await proposalCases(reviewer);
  await evaluate(oldCheck, cases);
  await runJob(3);
  await decide(oldCheck.id);
  const previous = await teamProposal(comparisonPolicy([builder,lead],reviewer,{ schema: "archive" }));
  const protectedId = await dual("normal protected", money("24.10"), money("81.00"), false, true);
  const previousCases = [
    protectedId,
    await dual("archive one", money("10.00"), money("22.00"), true,false,{schema:"archive"}),
    await dual("archive two", money("31.00"), money("16.00"), true,false,{schema:"archive"}),
    await dual("normal old", money("4.01"), money("4.02")),
  ];
  await evaluate(previous, previousCases, "team");
  await runJob(4);
  await decide(previous.id);
  const check = await individual([g], {
    assetId: oldCheck.assetId,
    expectedRevision: (await get(oldCheck.id)).revision,
    skill: skill(true),
  });
  const team = await teamProposal(teamPlan, reviewer, {
    assetId: previous.assetId,
    expectedRevision: (await get(previous.id)).revision,
    reviewCheck: pin(check),
  });
  const missingCurrency = await grant(
    await def(JSON.stringify({ draft: money("3.00", false), expected: "flag", protected: false })),
    reviewer,
  );
  return { g, team, check, previous, oldCheck, protectedId, cases: [...cases, missingCurrency] };
};

const firstJoint = async (count = 1, leak = false) => {
  await configure({ enabled: ["individual", "team"], dailySteps: 96 });
  const grants = [];
  for (let i = 0; i < count; i++) grants.push(await grant(await def("Require amount and currency " + i), reviewer));
  const check = await individual(grants, { skill: skill(true) });
  const cases = await proposalCases(reviewer);
  await evaluate(check, cases);
  await runJob(3);
  const team = await teamProposal(teamPlan, reviewer, {
    reviewCheck: pin(check),
    ...(leak ? { grants: [cases[1]] } : {}),
  });
  const examples = await pairExamples();
  return { team, check, cases, examples };
};

const recallTask = async (objective: string) => {
  const { workId, attemptId } = await call("work_start", {
    roomId,
    assignee: builder,
    objective,
    requiredItems: ["result"],
    effect: "local",
    idempotencyKey: objective,
  });
  return { workId, attemptId };
};

const contrasts = async (examples: string[]) => {
  const grants: string[] = [];
  for (const example of examples) grants.push(await grant(await def(example)));
  const labels = Object.fromEntries(
    grants.map((id, i) => [id, { expected: i === 0 ? "pass" : "flag", protected: false }]),
  );
  return { topic: "refund", scope, grants, labels };
};

// A session may stay independent. Only the owner can promote a selection
// and each reader must hold separate grants on the exact originals.
const target = (sessionId: string) => ({ sessionId, epoch: 1 });
const previewAgent = (operation: object) => call("agent_preview", { operation });
const applyAgent = async (operation: object, digest?: string) =>
  call("agent_apply", { operation, preview: digest ?? (await previewAgent(operation)).preview });
const edition = (a: any) => ({ agentId: a.agentId, expectedRevision: a.revision });
const createAgent = (...versions: string[]) =>
  applyAgent({ action: "create", ...target(builder), name: "Finance", versions });
const follow = (a: any, sessionId = reviewer) => ({ action: "follow", ...edition(a), ...target(sessionId) });
const assignedWork = (objective: string, assignee = reviewer) =>
  call("work_start", {
    roomId,
    assignee,
    objective,
    requiredItems: ["check"],
    effect: "local",
    idempotencyKey: objective + assignee,
  });
const readStep = async (w: any, actor = reviewer) => (await call("work_get", { workId: w.workId }, actor)).steps[0];
const asIds = (items: any[] = []) => items.map((i) => i.version);
const approvedVersion = async (prev?: any, detail = "Keep two decimals") => {
  const original = await def("Decision " + detail);
  const from = await grant(original);
  const v = await propose([from], {
    content: detail,
    ...(prev ? { assetId: prev.assetId, expectedRevision: (await get(prev.id)).revision } : {}),
  });
  await decide(v.id);
  return { original, from, v };
};

async function approvedExcerpt() {
  let time = Date.now();
  vi.spyOn(Date, "now").mockImplementation(() => time);
  await configure();
  const body = "# CN-28\n" + "Approved record.\n".repeat(70) + "Signed exception ZX-213\n" + "Context.\n".repeat(105);
  const m = await def(body);
  const first = await grant(m);
  await call("memory_curate", { grants: [first] });
  time += 2000;
  await rt.modules.tick();
  const v = (await overview()).versions[0];
  expect(v).toMatchObject({ topic: "CN-28", partialQuote: true, qualified: false });
  const readerRef = (await call("search", { query: "", handoffId: first }, builder)).matches[0].ref;
  expect((await call("read", { ref: readerRef }, builder)).text).toBe(body);
  expect((await get(v.id)).qualified).toBe(false);
  await call("learning_source", { grantId: first });
  await decide(v.id);
  const second = await grant(m, reviewer);
  const copy = await call("memory_share", { version: v.id, hash: v.hash, grants: [first, second], roomId });
  expect(copy).toMatchObject({ partialQuote: true, qualified: true, active: false });
  await decide(copy.id);
  return { copy, first, second, readerRef, body };
}

export {
  roomId, builder, reviewer, lead, scope, rt, call, overview, configure, get, def, grant, propose,
  decide, query, close, restart, skill, contract, individual, proposeMethod, proposalCases, evaluate,
  report, runJob, inspect, adoptTeam, launch, target, nextId, teamPlan, phone, teamProposal, teamCase,
  reviewedRoot, teamCases, pin, jointDecision, money, dual, pairExamples, jointSetup, firstJoint,
  recallTask, contrasts, previewAgent, applyAgent, edition, createAgent, follow, assignedWork,
  readStep, asIds, approvedVersion, counter, bothFacts, approvedExcerpt,
};
