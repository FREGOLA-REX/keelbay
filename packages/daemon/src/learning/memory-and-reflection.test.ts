import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { setImmediate } from "node:timers/promises";
import { createRuntime, seedDemoRoom, type DaemonRuntime } from "../runtime.js";
import { runIsolated } from "@keelbay/adapters";
import type { Registry } from "../modules/learning/registry.js";
import { routes } from "../modules/learning/model-roles.js";

vi.mock("@keelbay/adapters", async (original) => ({
  ...(await original<typeof import("@keelbay/adapters")>()),
  runIsolated: vi.fn(),
}));
const model = vi.mocked(runIsolated);

const roomId = "room_dev";
const actor = "s_builder";
const key = () => randomUUID();
const pin = (v: any) => ({ assetId: v.assetId, version: v.id, hash: v.hash, expectedRevision: v.revision });

let rt: DaemonRuntime;
let home: string;

const call = async (name: string, args = {}, who = "user"): Promise<any> =>
  rt.modules.call(who, "keelbay_" + name, args);
const reg = () => rt.modules.service<Registry>("learning")!;
const decide = (v: any, action = "adopt") =>
  call("asset_decide", { ...pin(v), action, reason: "Verified" });

async function grantMsg(text: string, recipient = actor) {
  const { message } = await rt.bus.send({
    conversationId: roomId,
    target: { kind: "participant", id: "user" },
    source: "user",
    senderId: "user",
    text,
    idempotencyKey: key(),
  });
  const row = (await call("search", { roomId, query: "" })).matches.find((m: any) => m.messageId === message.id);
  const selection = { refs: [row.ref], recipient, source: roomId, allowLearning: true, objective: "Governance record" };
  const { preview } = await call("context_preview", selection);
  const g = await call("context_grant", { selection, preview, idempotencyKey: key() });
  return g.id as string;
}

async function runModelStep(
  tool: "memory_curate" | "curator",
  args: any,
  output: object,
) {
  const preview = await call(tool + "_preview", args);
  const job = tool === "memory_curate"
    ? await call("memory_curate", { model: { ...args, preview: preview.preview } })
    : await call("curator_run", { ...args, preview: preview.preview });
  model.mockImplementationOnce(async ({ route, authorize }) => {
    authorize("account");
    return { ...route, session: key(), turn: key(), text: JSON.stringify(output), usage: { input: 100, output: 40 } };
  });
  rt.modules.lastForeground = 0;
  await rt.modules.tick();
  await setImmediate();
  return reg().runtime.job(job.id)!;
}

beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), "keelbay-mem-refl-"));
  process.env.KEELBAY_HOME = home;
  model.mockReset();
  rt = createRuntime({ native: () => [], semantic: false });
  await seedDemoRoom(rt);
  await call("learning_configure", {
    expectedRevision: 0,
    enabled: ["memory", "individual", "team"],
    dailySteps: 100,
    idleSeconds: 1,
    paused: false,
    backfill: "on",
    maintenance: "on",
    models: {
      bindings: {
        memory_backfill: routes.memory_backfill[1]!, // gemini-2.5-flash high
        memory_maintenance: routes.memory_maintenance[1]!,
        learning_evaluator: routes.learning_evaluator[0]!, // gemini-2.5-pro high
        learning_study: routes.learning_study[1]!, // explicit gemini-2.5-pro high route
        review: routes.review[0]!,
        adoption_reflection: routes.adoption_reflection[0]!, // gemini-2.5-pro high
        replay_execution: routes.replay_execution[1]!,
        replay_judge: routes.replay_judge[0]!,
      },
      dailyCalls: 50,
      perRoot: 10,
      timeoutSeconds: 60,
    },
  });
});

afterEach(() => {
  rt.modules.close();
  rt.store.close();
  rmSync(home, { recursive: true, force: true });
});

it("separates Memory sources/support across merge, narrowing rescope, duplicate survival, and partial-revocation split", async () => {
  // 1) Duplicate-claim merge from quoted substrings: revoking one grant keeps memory alive with remaining support.
  const gDup1 = await grantMsg("Context 1: Always quote prices in CNY with two decimals.");
  const gDup2 = await grantMsg("Context 2: Always quote prices in CNY with two decimals.");
  const dupA = await call("memory_propose", {
    topic: "Currency rule A",
    kind: "decision",
    scope: { kind: "room", id: roomId },
    grants: [gDup1],
    content: "Always quote prices in CNY with two decimals.",
  });
  const dupB = await call("memory_propose", {
    topic: "Currency rule B",
    kind: "decision",
    scope: { kind: "room", id: roomId },
    grants: [gDup2],
    content: "Always quote prices in CNY with two decimals.",
  });
  await decide(dupA);
  await decide(dupB);
  const jobDup = await runModelStep(
    "memory_curate",
    { operation: "memory_maintenance", refs: [dupA.id, dupB.id], idempotencyKey: key() },
    {
      suggestions: [{
        action: "merge",
        versions: ["V1", "V2"],
        reason: "Duplicate currency claim",
        source: "S1",
        quote: "Always quote prices in CNY with two decimals.",
      }],
    },
  );
  expect(jobDup.state).toBe("finished");
  const curA = reg().describe(reg().version(dupA.id)!);
  const curB = reg().describe(reg().version(dupB.id)!);
  const mergedDup = (await call("memory_resolve", {
    jobId: jobDup.id,
    suggestion: 0,
    pins: [pin(curA), pin(curB)],
    reason: "Consolidate duplicate currency rule",
    replacement: { topic: "Currency rule", scope: { kind: "room", id: roomId }, order: [dupA.id, dupB.id] },
  })).successor;
  expect(mergedDup.sources).toHaveLength(2);
  expect(mergedDup.support).toHaveLength(2);
  expect(mergedDup.claimSupport).toEqual({ total: 1, live: 1 });

  // Revoke gDup1 -> mergedDup MUST remain active/supported via gDup2; sources stays 2, support shrinks to 1!
  await call("context_revoke", { grantId: gDup1 });
  reg().maintain();
  const afterDupRevoke = reg().describe(reg().version(mergedDup.id)!);
  expect(afterDupRevoke.supported).toBe(true);
  expect(afterDupRevoke.active).toBe(true);
  expect(afterDupRevoke.sources).toHaveLength(2);
  expect(afterDupRevoke.support).toHaveLength(1);
  expect(afterDupRevoke.content).toBe("Always quote prices in CNY with two decimals.");

  // 2) Rescope room -> session narrowing succeeds while widening session -> room is rejected.
  const jobRescope = await runModelStep(
    "memory_curate",
    { operation: "memory_maintenance", refs: [mergedDup.id], idempotencyKey: key() },
    {
      suggestions: [{
        action: "rescope",
        versions: ["V1"],
        reason: "Narrow to builder session only",
        source: "S1",
        quote: "Always quote prices in CNY with two decimals.",
      }],
    },
  );
  expect(jobRescope.state).toBe("finished");
  const rescoped = (await call("memory_resolve", {
    jobId: jobRescope.id,
    suggestion: 0,
    pins: [pin(afterDupRevoke)],
    reason: "Narrow room memory to private session",
    replacement: { topic: "Currency rule", scope: { kind: "session", id: actor }, order: [mergedDup.id] },
  })).successor;
  expect(rescoped.scope).toEqual({ kind: "session", id: actor });
  expect(rescoped.sources).toHaveLength(2); // Historical lineage preserved across rescope!
  expect(rescoped.support).toHaveLength(1);

  // 3) Distinct-claim merge + partial revocation -> immediate block, redaction, precise surviving split candidate, zero collateral damage!
  const gClaim1 = await grantMsg("Policy alpha: verify invoice signatures before ledger entry.");
  const gClaim2 = await grantMsg("Policy beta: archive PDF receipts under monthly folders.");
  const gUnrelated = await grantMsg("Unrelated rule: keep git commit messages concise.");
  const m1 = await call("memory_propose", {
    topic: "Accounting checklist 1",
    kind: "decision",
    scope: { kind: "session", id: actor },
    grants: [gClaim1],
    content: "verify invoice signatures before ledger entry.",
  });
  const m2 = await call("memory_propose", {
    topic: "Accounting checklist 2",
    kind: "decision",
    scope: { kind: "session", id: actor },
    grants: [gClaim2],
    content: "archive PDF receipts under monthly folders.",
  });
  const unrelated = await call("memory_propose", {
    topic: "Git style",
    kind: "decision",
    scope: { kind: "session", id: actor },
    grants: [gUnrelated],
    content: "keep git commit messages concise.",
  });
  await decide(m1);
  await decide(m2);
  await decide(unrelated);

  const jobDistinct = await runModelStep(
    "memory_curate",
    { operation: "memory_maintenance", refs: [m1.id, m2.id], idempotencyKey: key() },
    {
      suggestions: [{
        action: "merge",
        versions: ["V1", "V2"],
        reason: "Combine accounting checklist claims",
        source: "S1",
        quote: "verify invoice signatures before ledger entry.",
      }],
    },
  );
  const curM1 = reg().describe(reg().version(m1.id)!);
  const curM2 = reg().describe(reg().version(m2.id)!);
  const composite = (await call("memory_resolve", {
    jobId: jobDistinct.id,
    suggestion: 0,
    pins: [pin(curM1), pin(curM2)],
    reason: "Combine accounting checklist",
    replacement: { topic: "Accounting checklist", scope: { kind: "session", id: actor }, order: [m1.id, m2.id] },
  })).successor;
  expect(composite.claimSupport).toEqual({ total: 2, live: 2 });

  // Revoke gClaim1 -> composite immediately becomes unsupported; maintain() redacts it AND creates split candidate for surviving claim2!
  await call("context_revoke", { grantId: gClaim1 });
  expect(reg().supported(reg().version(composite.id)!)).toBe(false);
  reg().maintain();
  expect(reg().version(composite.id)!.redacted).toBe(true);
  expect(reg().version(composite.id)!.content).toBe("");

  const overview = await call("learning_overview");
  const split = overview.versions.find((v: any) => v.splitFrom === composite.id);
  expect(split).toBeDefined();
  expect(split.status).toBe("candidate"); // Never auto-adopted!
  expect(split.supported).toBe(true);
  expect(split.content).toBe("archive PDF receipts under monthly folders.");
  expect(split.content).not.toContain("verify invoice signatures");
  expect(split.sources).toHaveLength(2); // Historical lineage preserved
  expect(split.support).toHaveLength(1); // Only surviving grant endorses it

  // Unrelated legitimate memory is completely untouched!
  const unrelatedAfter = reg().describe(reg().version(unrelated.id)!);
  expect(unrelatedAfter.active).toBe(true);
  expect(unrelatedAfter.supported).toBe(true);
  expect(unrelatedAfter.content).toBe("keep git commit messages concise.");
});

it("runs adoption_reflection with use thresholds, shared carrier verification, harmful Did-not-hold linkage, and take_back", async () => {
  // Confirm explicit gemini-2.5-pro high route is accepted for learning_study alongside preserved gpt-5.4.
  expect(routes.learning_study.map((r) => r.model)).toEqual(["gpt-5.4", "gemini-2.5-pro"]);
  expect(routes.adoption_reflection.map((r) => r.model)).toEqual(["gemini-2.5-pro", "gpt-5.4"]);

  // Adopt a standing Playbook + an overlapping active room Decision carrier for s_builder.
  const gPlay = await grantMsg("Audit playbook seed: verify invoice headers and decimal precision.");
  const gCard = await grantMsg("Room rule: Always verify decimal precision on invoices.");
  const card = await call("memory_propose", {
    topic: "invoice",
    kind: "decision",
    scope: { kind: "room", id: roomId },
    grants: [gCard],
    content: "Always verify decimal precision on invoices.",
  });
  await decide(card);

  const pbV1 = await call("individual_propose", {
    topic: "Invoice audit",
    scope: { kind: "room", id: roomId },
    grants: [gPlay],
    method: {
      kind: "playbook",
      instructions: "Audit invoices carefully.",
      applies: "invoice",
      excludes: "other",
      rules: [{ id: "r1", principle: "Check header currency", except: "Skip draft", verify: "Match total", stop: "Missing header" }],
    },
  });
  await decide(pbV1);
  // Add a second rule in v2 so we can test keelbay_take_back linkage cleanly!
  const pbV2 = await call("individual_propose", {
    topic: "Invoice audit",
    assetId: pbV1.assetId,
    expectedRevision: reg().describe(reg().version(pbV1.id)!).revision,
    scope: { kind: "room", id: roomId },
    grants: [gPlay],
    method: {
      kind: "playbook",
      instructions: "Audit invoices carefully.",
      applies: "invoice",
      excludes: "other",
      rules: [
        { id: "r1", principle: "Check header currency", except: "Skip draft", verify: "Match total", stop: "Missing header" },
        { id: "r2", principle: "Verify decimal precision on invoices", except: "Integer SKU", verify: "Two decimals", stop: "Truncated cents" },
      ],
    },
  });
  await decide(pbV2);

  // 1) With 0 post-adoption uses, reflection is NOT due and rejects claiming "effective".
  let ov = await call("learning_overview");
  let v2View = ov.versions.find((v: any) => v.id === pbV2.id);
  expect(v2View.reflection.due).toBe(false);
  expect(v2View.reflection.uses).toBe(0);
  const badEffective = await runModelStep(
    "curator",
    { intent: { operation: "reflect", version: pbV2.id } },
    { verdict: "effective", summary: "Claimed effective with zero uses", carriers: [], citations: [], recommendTakeBack: false },
  );
  expect(badEffective.state).toBe("failed");
  expect(badEffective.rejection).toContain("no_observation_opportunity");

  // 2) Supply pbV2 (alongside overlapping UserCard) across 5 independent post-adoption works:
  //    bare unsubmitted `work_get` alone MUST NOT trigger reflection.due; declaring & submitting 5 works triggers due!
  const workHandles: { workId: string; attemptId: string }[] = [];
  for (let i = 0; i < 5; i++) {
    const started = await call("work_start", {
      roomId,
      assignee: actor,
      effect: "local",
      objective: `Audit invoice #${i + 1} for decimal precision`,
      requiredItems: ["result"],
      idempotencyKey: key(),
    });
    const w = await call("work_get", { workId: started.workId }, actor);
    const suppliedIds = w.steps[0].resources.map((r: any) => r.version);
    expect(suppliedIds).toContain(pbV2.id);
    expect(suppliedIds).toContain(card.id);
    workHandles.push({ workId: started.workId, attemptId: started.attemptId });
  }

  ov = await call("learning_overview");
  v2View = ov.versions.find((v: any) => v.id === pbV2.id);
  expect(v2View.reflection.due).toBe(false);
  expect(v2View.reflection.stages.supplied).toBe(5);
  expect(v2View.reflection.stages.declared).toBe(0);

  for (let i = 0; i < workHandles.length; i++) {
    const wh = workHandles[i]!;
    await call(
      "work_submit",
      {
        workId: wh.workId,
        attemptId: wh.attemptId,
        usedResources: [pbV2.id, card.id],
        items: [{ name: "result", text: `Audited invoice #${i + 1} to 2 decimals.` }],
        idempotencyKey: key(),
      },
      actor,
    );
  }

  ov = await call("learning_overview");
  v2View = ov.versions.find((v: any) => v.id === pbV2.id);
  expect(v2View.reflection.due).toBe(true);
  expect(v2View.reflection.dueReason).toBe("use_threshold");
  expect(v2View.reflection.uses).toBe(5);
  expect(v2View.reflection.carriers.map((c: any) => c.version)).toContain(card.id);

  // 3) Claiming "shared" without citing a verified carrier is rejected by code!
  const badShared = await runModelStep(
    "curator",
    { intent: { operation: "reflect", version: pbV2.id } },
    { verdict: "shared", summary: "No carrier cited", carriers: [], citations: [], recommendTakeBack: false },
  );
  expect(badShared.state).toBe("failed");
  expect(badShared.rejection).toContain("shared_verdict_requires_carrier");

  // 4) After one more post-adoption use (6th), valid "shared" reflection citing verified overlapping carrier C1 succeeds!
  const w6 = await call("work_start", {
    roomId,
    assignee: actor,
    effect: "local",
    objective: "Audit invoice #6 decimal precision",
    requiredItems: ["result"],
    idempotencyKey: key(),
  });
  await call("work_get", { workId: w6.workId }, actor);
  await call(
    "work_submit",
    {
      workId: w6.workId,
      attemptId: w6.attemptId,
      usedResources: [pbV2.id, card.id],
      items: [{ name: "result", text: "Audited invoice #6 to 2 decimals." }],
      idempotencyKey: key(),
    },
    actor,
  );

  const sharedJob = await runModelStep(
    "curator",
    { intent: { operation: "reflect", version: pbV2.id } },
    {
      verdict: "shared",
      summary: "Both the adopted rule and UserCard delivered decimal precision guidance in the same works.",
      carriers: ["C1"],
      citations: [{ ref: "C1", quote: "Always verify decimal precision on invoices." }],
      recommendTakeBack: false,
    },
  );
  expect(sharedJob.state).toBe("finished");
  const inspected = await call("curator_record", { key: sharedJob.model!.key });
  expect(inspected.reflection.verdict).toBe("shared");
  expect(inspected.reflection.carriers[0].version).toBe(card.id);

  // Because this observation snapshot is now covered, due resets to false until new uses arrive.
  ov = await call("learning_overview");
  v2View = ov.versions.find((v: any) => v.id === pbV2.id);
  expect(v2View.reflection.due).toBe(false);
  expect(v2View.reflection.latest.verdict).toBe("shared");
  expect(v2View.reflection.didNotHold.flagged).toBe(false);

  // 5) One more use (7th) shifts observation signature -> run a "harmful" reflection -> flags Did not hold & links to keelbay_take_back!
  const w7 = await call("work_start", {
    roomId,
    assignee: actor,
    effect: "local",
    objective: "Audit invoice #7 decimal precision",
    requiredItems: ["result"],
    idempotencyKey: key(),
  });
  await call("work_get", { workId: w7.workId }, actor);
  await call(
    "work_submit",
    {
      workId: w7.workId,
      attemptId: w7.attemptId,
      usedResources: [pbV2.id, card.id],
      items: [{ name: "result", text: "Audited invoice #7 to 2 decimals." }],
      idempotencyKey: key(),
    },
    actor,
  );

  const harmfulJob = await runModelStep(
    "curator",
    { intent: { operation: "reflect", version: pbV2.id } },
    {
      verdict: "harmful",
      summary: "Rule r2 caused over-rejection of valid integer SKU totals.",
      carriers: [],
      citations: [{ ref: "V", quote: "Verify decimal precision on invoices" }],
      recommendTakeBack: true,
    },
  );
  expect(harmfulJob.state).toBe("finished");
  ov = await call("learning_overview");
  v2View = ov.versions.find((v: any) => v.id === pbV2.id);
  expect(v2View.reflection.latest.verdict).toBe("harmful");
  expect(v2View.reflection.didNotHold.flagged).toBe(true);
  expect(v2View.reflection.didNotHold.recommendTakeBack).toBe(true);

  // Revoking cited carrier gCard clears the shared reflection record via eraseOnRevocation while preserving harmful record!
  await call("context_revoke", { grantId: gCard });
  reg().maintain();
  await rt.modules.tick();
  await expect(call("curator_record", { key: sharedJob.model!.key })).rejects.toThrow();

  // Take back rule r2 cleanly!
  const latestV2 = reg().describe(reg().version(pbV2.id)!);
  const takenBack = await call("take_back", {
    ...pin(latestV2),
    introduced: pbV2.id,
    ruleId: "r2",
    reason: "Post-adoption reflection marked harmful",
  });
  expect(takenBack.status).toBe("current");
  expect(JSON.parse(takenBack.content).rules.map((r: any) => r.id)).toEqual(["r1"]);
});
