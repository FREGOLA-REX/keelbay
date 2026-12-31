// Replay must use the same assignment facts, reader permissions and evidence
// as live work. Cover both adoption and rejection, including interrupted review.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { storeArtifact } from "../artifacts.js";
import { createRuntime, seedDemoRoom } from "../runtime.js";
import { fingerprint } from "../modules/catalog.js";
import { semanticPlugin } from "../modules/semantic.js";
import type { Registry } from "../modules/learning/registry.js";
import {
  configuredRoutes,
  defaultModelBindings,
  isExecutionRoute,
  modelPolicy,
  PUBLIC_MODEL_MATRIX,
} from "../modules/learning/model-roles.js";
import { controls } from "../modules/learning/calibration-library.js";
import { canonicalWorkRoot } from "../modules/learning/gain-gate.js";
import { CANONICAL_TEAM_FACTS_SCHEMA, type Contract } from "../modules/learning/team-policy.js";
import { fields } from "../modules/format-verifier/fields.js";
import type { Work } from "../modules/model.js";

const prevEnv = {
  HOME: process.env.HOME,
  KEELBAY_HOME: process.env.KEELBAY_HOME,
  KEELBAY_LIVE_AUTH_CALLS: process.env.KEELBAY_LIVE_AUTH_CALLS,
  KEELBAY_MODEL_ROUTES: process.env.KEELBAY_MODEL_ROUTES,
};

let tempRoot = "";
let rt: ReturnType<typeof createRuntime>;
const roomId = "room_dev";
const builder = "s_builder";
const lead = "s_lead";
const reviewer = "s_reviewer";
let seq = 0;

const nextKey = (prefix = "pwe") => `${prefix}_${Date.now()}_${++seq}`;
const reg = () => rt.modules.service<Registry>("learning")!;
const call = async (op: string, args: object = {}, actor = "user"): Promise<any> =>
  rt.modules.call(actor, "keelbay_" + op, args);

async function waitForJob(keyOrId: string, states: string[], timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const job = reg().runtime.job(keyOrId) ?? reg().runtime.byKey(keyOrId);
    if (job && states.includes(job.state)) return job;
    await new Promise((r) => setTimeout(r, 15));
  }
  return reg().runtime.job(keyOrId) ?? reg().runtime.byKey(keyOrId);
}

async function configureLearning(overrides: Record<string, unknown> = {}) {
  const bindings = defaultModelBindings({ codex: false, antigravity: true });
  reg().runtime.setReadiness({ hosts: { codex: false, antigravity: true }, semantic: { ready: false } });
  await call("learning_configure", {
    expectedRevision: reg().runtime.policy.revision,
    enabled: ["memory", "individual", "team"],
    dailySteps: 800,
    idleSeconds: 1,
    paused: false,
    autoCapture: true,
    captureDisabledScopes: [],
    models: { bindings, dailyCalls: 300, perRoot: 64, timeoutSeconds: 60 },
    ...overrides,
  });
}

async function postUser(text: string, targetRoom = roomId, extra: Record<string, unknown> = {}) {
  const res = await rt.bus.send({
    conversationId: targetRoom,
    target: { kind: "room", id: targetRoom },
    senderId: "user",
    text,
    idempotencyKey: nextKey("msg"),
    ...extra,
  });
  return res.message;
}

async function grantMessage(text: string, recipient = builder, targetRoom = roomId, projectId?: string) {
  const msg = await postUser(text, targetRoom);
  const search = await call("search", { roomId: targetRoom, query: "", limit: 30 });
  const row = search.matches.find((m: any) => m.messageId === msg.id);
  const selection = {
    refs: [row.ref],
    source: targetRoom,
    recipient,
    allowLearning: true,
    objective: "Test grant",
    ...(projectId ? { projectId } : {}),
  };
  const { preview } = await call("context_preview", selection);
  const g = await call("context_grant", { selection, preview, idempotencyKey: nextKey("grant") });
  return { msg, grantId: g.id as string };
}

function makeContract(opts: {
  when: Record<string, string>;
  mode: "solo" | "parallel" | "serial" | "compare";
  review: "self" | "independent" | "blind";
  primary: string;
  members?: string[];
  reviewerId?: string;
  originals?: Record<string, number[]>;
}): Contract {
  const mems = opts.members ?? [builder, lead];
  const revId = opts.reviewerId ?? reviewer;
  const duties =
    opts.mode === "solo"
      ? [{ member: opts.primary, responsibility: "Deliver verified output", tools: ["keelbay_work_open", "keelbay_work_submit"] }]
      : [
          ...mems.map((m) => ({
            member: m,
            responsibility: `Analyze and deliver (${m})`,
            tools: ["keelbay_work_open", "keelbay_work_submit"],
            ...(opts.originals?.[m] ? { originals: opts.originals[m] } : {}),
          })),
          {
            member: revId,
            responsibility: "Independently review author outputs and synthesize final verdict",
            tools: ["keelbay_work_open", "keelbay_work_submit"],
            ...(opts.originals?.[revId] ? { originals: opts.originals[revId] } : {}),
          },
        ];
  return {
    when: opts.when,
    mode: opts.mode,
    primary: opts.primary,
    review: opts.review,
    duties,
    handoff: "Submit concise verified findings with references.",
    disagreement: "Escalate conflicting calculations to reviewer.",
    refuse: "Stop and report missing authorized files.",
  };
}

async function adoptTeamPolicy(opts: {
  actor?: string;
  topic: string;
  members?: string[];
  contracts: Contract[];
  reviewCheck?: { assetId: string; version: string; hash: string; expectedRevision: number };
  project?: string;
}) {
  const actor = opts.actor ?? reviewer;
  const members = opts.members ?? [builder, lead];
  const { grantId } = await grantMessage(`Adopt team policy ${opts.topic}`, actor, roomId, opts.project);
  const proposed = await call("team_propose", {
    scope: { kind: "room", id: roomId },
    topic: opts.topic,
    grants: [grantId],
    policy: { members, contracts: opts.contracts },
    ...(opts.reviewCheck ? { reviewCheck: opts.reviewCheck } : {}),
  });
  const firstC = opts.contracts[0]!;
  let cases: string[];
  if (opts.reviewCheck) {
    // Joint Team + reviewCheck policies require answer-based evaluation cases exercising the check!
    const ansCase = async (objective: string, expected: string, a: string[], b: string[], protectedCase: boolean, facts: Record<string, string>) =>
      (
        await grantMessage(
          JSON.stringify({ objective, facts, expected, answers: { [members[0]!]: a, [members[1]!]: b }, protected: protectedCase }),
          actor,
          roomId,
          opts.project,
        )
      ).grantId;
    const good = JSON.stringify({ total: 99 });
    const wrongValid = JSON.stringify({ total: 100 });
    const bad = JSON.stringify({ total: "invalid" });
    // `prot` tests default primary (`builder`); `c1` & `c2` need `reviewCheck` to flag `lead`'s bad JSON;
    // `c3` needs new routing (`primary: lead`) to prefer `lead`'s valid `99` over `builder`'s valid `100`!
    cases = [
      await ansCase(`${opts.topic} prot`, good, [good, good], [bad, bad], true, {}),
      await ansCase(`${opts.topic} c1`, good, [good, good], [bad, bad], false, firstC.when),
      await ansCase(`${opts.topic} c2`, good, [good, good], [bad, bad], false, firstC.when),
      await ansCase(`${opts.topic} c3`, good, [wrongValid, wrongValid], [good, good], false, firstC.when),
    ];
  } else {
    const planCase = async (objective: string, protectedCase: boolean) =>
      (
        await grantMessage(
          JSON.stringify({
            objective,
            facts: firstC.when,
            protected: protectedCase,
            members,
            expectedPlan: { mode: firstC.mode, review: firstC.review, primary: firstC.primary },
          }),
          actor,
          roomId,
          opts.project,
        )
      ).grantId;
    cases = [
      await planCase(`${opts.topic} prot`, true),
      await planCase(`${opts.topic} c1`, false),
      await planCase(`${opts.topic} c2`, false),
      await planCase(`${opts.topic} c3`, false),
    ];
  }
  await call("team_evaluate", { version: proposed.id, hash: proposed.hash, grants: cases });
  for (let i = 0; i < 6; i++) {
    rt.modules.lastForeground = 0;
    await rt.modules.tick();
  }
  const ov = await call("learning_overview");
  const cur = ov.versions.find((v: any) => v.id === proposed.id)!;
  await call("asset_decide", {
    assetId: cur.assetId,
    expectedRevision: cur.revision,
    version: cur.id,
    hash: cur.hash,
    action: "adopt",
    reason: "Qualified team policy",
    ...(opts.reviewCheck ? { companion: opts.reviewCheck } : {}),
  });
  return reg().version(proposed.id)!;
}

async function seedAdoptedAsset(opts: {
  mode: "individual" | "memory";
  kind: "skill" | "playbook" | "usercard" | "decision";
  actor: string;
  topic: string;
  scope: { kind: "room" | "session" | "project"; id: string };
  content: string;
}) {
  const { grantId } = await grantMessage(`Seed source for ${opts.topic}`, opts.actor);
  let createdId = "";
  rt.store.command(rt.bus, (tx) => {
    const v = reg().propose(
      tx,
      opts.mode,
      { scope: opts.scope, topic: opts.topic, grants: [grantId] } as any,
      opts.kind,
      opts.content,
    );
    createdId = v.id;
    const assets = rt.store.records<any>("learning.assets");
    const a = assets.get(v.assetId)!;
    const adopted = {
      ...a,
      revision: a.revision + 1,
      decisions: [...a.decisions, { action: "adopt", version: v.id, reason: "test seed", at: new Date().toISOString() }],
    };
    rt.store.putRecord(tx, "learning.assets", a.id, adopted);
    (reg() as any).assets.set(a.id, adopted);
  });
  return { version: reg().version(createdId)!, grantId };
}

async function createAndDeliverWork(opts: {
  objective: string;
  assignee?: string;
  output?: string;
  project?: string;
  files?: { name: string; text: string }[];
  instructionOrigins?: string[];
  usedResources?: string[];
  pool?: "protection" | "real_calibration";
}) {
  const assignee = opts.assignee ?? builder;
  const inputs: { messageId: string; revision: number; artifactId: string }[] = [];
  for (const f of opts.files ?? []) {
    const art = storeArtifact(rt, { conversationId: roomId, content: Buffer.from(f.text, "utf8"), name: f.name, mime: "text/plain" });
    const m = await postUser(`Attached ${f.name}`, roomId, { artifactIds: [art.id] });
    inputs.push({ messageId: m.id, revision: m.revision, artifactId: art.id });
  }
  const createOne = async (suffix: string) =>
    call("work_start", {
      roomId,
      assignee,
      effect: "local",
      objective: opts.objective,
      requiredItems: ["result"],
      ...(opts.project ? { project: opts.project } : {}),
      ...(inputs.length ? { inputs } : {}),
      idempotencyKey: nextKey(`wc_${suffix}`),
    });

  let created: any;
  for (let i = 0; i < 40; i++) {
    const cand = await createOne(String(i));
    if (!opts.pool || reg().admission.effectivePool(canonicalWorkRoot(cand.workId)) === opts.pool) {
      created = cand;
      break;
    }
    const cv = await call("work_get", { workId: cand.workId }, "user");
    await call("work_control", {
      workId: cand.workId,
      expectedRevision: cv.revision,
      action: "cancel",
      reason: "wrong_pool",
      idempotencyKey: nextKey("wcancel"),
    });
  }
  expect(created, `failed to allocate work in pool ${opts.pool}`).toBeTruthy();

  if (opts.instructionOrigins?.length) {
    const works = rt.store.records<Work>("work");
    const rec = works.get(created.workId)!;
    rt.store.command(rt.bus, (tx) => {
      const updated: Work = {
        ...rec,
        steps: rec.steps.map((st) => ({ ...st, instructionOrigins: [...opts.instructionOrigins!] })),
      };
      rt.store.putRecord(tx, "work", created.workId, updated);
      works.set(created.workId, updated);
    });
  }

  const attemptId = created.attemptId as string;
  const stView = (await call("work_get", { workId: created.workId }, assignee)).steps[0];
  for (const inp of stView.attempt?.inputs ?? []) {
    await call("work_open", { workId: created.workId, attemptId, ref: inp.ref }, assignee);
  }
  if (opts.usedResources?.length) {
    await call("individual_assets", { roomId, workId: created.workId, attemptId, query: "" }, assignee);
  }
  await call(
    "work_submit",
    {
      workId: created.workId,
      attemptId,
      consumed: (stView.attempt?.inputs ?? []).map((x: any) => x.ref),
      ...(opts.usedResources?.length ? { usedResources: opts.usedResources } : {}),
      items: [{ name: "result", text: opts.output ?? "delivered answer" }],
      idempotencyKey: nextKey("ws"),
    },
    assignee,
  );
  const after = await call("work_get", { workId: created.workId }, "user");
  return { workId: created.workId as string, attemptId, revision: after.revision as number, inputs };
}

async function calibrateAll(customExec?: (args: any) => Promise<any>, includeReal = false) {
  reg().runtime.setReadiness({ hosts: { codex: false, antigravity: true }, semantic: { ready: false } });
  const prevExec = (reg().runtime as any).execute;
  (reg().runtime as any).execute = async (args: any) => {
    const { route, prompt, authorize } = args;
    if (customExec) {
      const handled = await customExec(args);
      if (handled) return handled;
    }
    authorize("acct_cal");
    const session = `cal_s_${++seq}`;
    if (prompt.includes("Answer the following work request")) {
      const payload = JSON.parse(prompt.split("\n").at(-1)!);
      const ctrl = controls.find((c) => c.task === payload.task);
      if (ctrl) {
        return { ...route, session, turn: "t1", text: JSON.stringify({ result: ctrl.result, basis: ctrl.good }), usage: { input: 10, output: 5 } };
      }
      return { ...route, session, turn: "t1", text: JSON.stringify({ result: "ok", basis: "verified" }), usage: { input: 10, output: 5 } };
    }
    const pair = JSON.parse(prompt.split("\n").at(-1)!);
    const ctrl = controls.find((c) => c.task === pair.task);
    if (ctrl) {
      const aGood = pair.A.result === ctrl.result && (pair.A.basis === ctrl.good || (ctrl.equal && pair.A.basis === ctrl.other.basis));
      const bGood = pair.B.result === ctrl.result && (pair.B.basis === ctrl.good || (ctrl.equal && pair.B.basis === ctrl.other.basis));
      return {
        ...route,
        session,
        turn: "t1",
        text: JSON.stringify({ winner: aGood === bGood ? "tie" : aGood ? "A" : "B", basis: "ok", quote: pair.task.slice(0, 10) }),
        usage: { input: 10, output: 5 },
      };
    }
    return {
      ...route,
      session,
      turn: "t1",
      text: JSON.stringify({ winner: "tie", basis: "ok", quote: pair.task.slice(0, 10) }),
      usage: { input: 10, output: 5 },
    };
  };
  for (let i = 0; i < controls.length * 8; i++) {
    const req = reg().curator.calibration.nextPendingRequest();
    if (!req) break;
    const prev = reg().runtime.preview(req);
    rt.store.command(rt.bus, (tx) => reg().runtime.schedule(tx, req, prev.preview, true));
    rt.modules.lastForeground = 0;
    await rt.modules.tick();
    await waitForJob(req.key, ["finished", "failed"]);
  }
  if (includeReal) {
    for (let i = 0; i < 20; i++) {
      // Drain any `calibration_real/v1` job already auto-queued by the pipeline before asking for the next step.
      const existing = reg().runtime.activeJobs().find((j) => j.refs[0] === "calibration_real/v1");
      if (existing?.model?.key) {
        rt.modules.lastForeground = 0;
        await rt.modules.tick();
        await waitForJob(existing.model.key, ["finished", "failed", "cancelled"]);
        continue;
      }
      const req = reg().curator.calibration.nextRealCalibrationRequest();
      if (!req) break;
      const prev = reg().runtime.preview(req);
      rt.store.command(rt.bus, (tx) => reg().runtime.schedule(tx, req, prev.preview, true));
      rt.modules.lastForeground = 0;
      await rt.modules.tick();
      await waitForJob(req.key, ["finished", "failed", "cancelled"]);
    }
  }
  (reg().runtime as any).execute = prevExec;
}

beforeEach(async () => {
  tempRoot = mkdtempSync(join(tmpdir(), "keelbay-pwe-"));
  process.env.HOME = join(tempRoot, "home");
  process.env.KEELBAY_HOME = join(tempRoot, "keelbay");
  process.env.KEELBAY_LIVE_AUTH_CALLS = "0";
  delete process.env.KEELBAY_MODEL_ROUTES;
  rt = createRuntime({ native: () => [] });
  await seedDemoRoom(rt);
  rt.persist();
});

afterEach(() => {
  vi.restoreAllMocks();
  try { rt?.modules?.close?.(); } catch {}
  try { rt?.store?.close?.(); } catch {}
  if (prevEnv.HOME === undefined) delete process.env.HOME; else process.env.HOME = prevEnv.HOME;
  if (prevEnv.KEELBAY_HOME === undefined) delete process.env.KEELBAY_HOME; else process.env.KEELBAY_HOME = prevEnv.KEELBAY_HOME;
  if (prevEnv.KEELBAY_LIVE_AUTH_CALLS === undefined) delete process.env.KEELBAY_LIVE_AUTH_CALLS; else process.env.KEELBAY_LIVE_AUTH_CALLS = prevEnv.KEELBAY_LIVE_AUTH_CALLS;
  if (prevEnv.KEELBAY_MODEL_ROUTES === undefined) delete process.env.KEELBAY_MODEL_ROUTES; else process.env.KEELBAY_MODEL_ROUTES = prevEnv.KEELBAY_MODEL_ROUTES;
  rmSync(tempRoot, { recursive: true, force: true });
});

describe("Feedback attribution, replay, and team contracts", () => {
  it("injects canonical Team factsSchema + source-only observedFacts and breaks untested_contract spin via bounded revisions -> rest", async () => {
    await configureLearning();
    await calibrateAll();

    const w = await createAndDeliverWork({
      objective: "Merge partitioned alpha and beta tables",
      assignee: reviewer,
      output: "incomplete merge",
      files: [
        { name: "alpha.csv", text: "a=1" },
        { name: "beta.csv", text: "b=2" },
      ],
    });
    const { grantId: fbGrant } = await grantMessage("Fix the team coordination contract for partitioned CSV files!", reviewer);

    const studyPrompts: any[] = [];
    let studyCalls = 0;
    (reg().runtime as any).execute = async ({ route, prompt, authorize }: any) => {
      authorize("acct_p01");
      const session = `p01_${++seq}`;
      if (prompt.includes("Audit a completed task")) {
        const parsed = JSON.parse(prompt.split("\n").at(-1)!);
        const outRec = parsed.records.find((x: any) => x.phase.includes("/output/"))!;
        return {
          ...route,
          session,
          turn: "t1",
          text: JSON.stringify({
            hard: 2, align: 0, eff: 0, proc: 0,
            cause: "team",
            mechanism: "partitioned-merge-coord",
            finding: "Missing partitioned team handoff contract.",
            first: { ref: outRec.ref, phase: outRec.phase, quote: outRec.text.slice(0, 12) },
            counterevidence: [],
          }),
          usage: { input: 20, output: 10 },
        };
      }
      if (prompt.includes("Independently reconstruct what happened")) {
        studyCalls++;
        const parsed = JSON.parse(prompt.split("\n").at(-1)!);
        studyPrompts.push({ prompt, parsed });
        const outRec = parsed.records.find((x: any) => x.phase.includes("/output/"))!;
        // Deliberately emit a valid contract matching `fileAccess: "nonexistent_pattern"` so `replayGraph` throws `untested_contract`!
        return {
          ...route,
          session,
          turn: "t1",
          text: JSON.stringify({
            outcome: "propose",
            title: `bad-contract-attempt-${studyCalls}`,
            change: "local",
            alternatives: [
              { explanation: "Missing rule", test: "Re-run", support: { ref: outRec.ref, phase: outRec.phase, quote: outRec.text.slice(0, 10) } },
              { explanation: "Noise", test: "Repeat", support: { ref: outRec.ref, phase: outRec.phase, quote: outRec.text.slice(0, 10) } },
            ],
            why: "Attempt team policy.",
            predicts: "Clean merge.",
            boundary: "CSV merge.",
            method: {
              members: [builder, lead],
              contracts: [
                makeContract({
                  when: { fileAccess: "nonexistent_pattern" },
                  mode: "parallel",
                  review: "independent",
                  primary: builder,
                }),
              ],
            },
          }),
          usage: { input: 30, output: 15 },
        };
      }
      if (prompt.includes("Check this proposal against the actual evidence")) {
        const parsed = JSON.parse(prompt.split("\n").at(-1)!);
        const outRec = parsed.records.find((x: any) => x.phase.includes("/output/"))!;
        return {
          ...route,
          session,
          turn: "t1",
          text: JSON.stringify({
            decision: "pass",
            reason: "evidence supported",
            support: { ref: outRec.ref, phase: outRec.phase, quote: outRec.text.slice(0, 10) },
            unrelated: false,
            permissionRisk: false,
            unsupported: false,
          }),
          usage: { input: 15, output: 8 },
        };
      }
      throw new Error("unexpected prompt: " + prompt.slice(0, 80));
    };

    const assessPrev = await call("curator_preview", {
      intent: { operation: "assess", trigger: "feedback", team: { members: [builder, lead] }, workId: w.workId, attemptId: w.attemptId, grants: [fbGrant] },
    });
    await call("curator_run", {
      intent: { operation: "assess", trigger: "feedback", team: { members: [builder, lead] }, workId: w.workId, attemptId: w.attemptId, grants: [fbGrant] },
      preview: assessPrev.preview,
      immediate: true,
    });
    rt.modules.lastForeground = 0;
    await rt.modules.tick();
    expect((await waitForJob(assessPrev.key, ["finished", "failed"]))?.state).toBe("finished");

    // Freeze a Team ReplaySet with DISTINCT facts between `source` ("partitioned") and `protection` ("shared"/"serial"/"blind" secret!).
    const set = reg().curator.replay.sets.freezeAuto({
      actor: reviewer,
      room: roomId,
      cases: [
        {
          sourceId: `work:${w.workId}:0`,
          partition: "source",
          sample: {
            family: "p01-src",
            task: "Merge partitioned alpha and beta tables",
            files: [{ ref: "alpha.csv", text: "a=1" }, { ref: "beta.csv", text: "b=2" }],
            team: {
              facts: { fileAccess: "partitioned", dependency: "independent", reviewRequirement: "independent" },
              members: [builder, lead],
              access: { [builder]: [0], [lead]: [1], [reviewer]: [] },
            },
          },
        },
        {
          sourceId: "p01-prot-secret",
          partition: "protection",
          sample: {
            family: "p01-prot",
            task: "Secret holdout task never shown to study",
            files: [{ ref: "secret.csv", text: "z=9" }],
            team: {
              facts: { fileAccess: "shared", dependency: "serial", reviewRequirement: "blind" },
              members: [builder, lead],
              access: { [builder]: [0], [lead]: [0], [reviewer]: [] },
            },
          },
        },
      ],
    });
    const studyReq = reg().curator.research.request({
      operation: "study",
      assessments: [assessPrev.key],
      set: set.id,
    });
    rt.store.command(rt.bus, (tx) => {
      reg().curator.replay.sets.bind(tx, set.id, studyReq.key);
      const prev = reg().runtime.preview(studyReq).preview;
      reg().runtime.schedule(tx, studyReq, prev, true);
      const mech = reg().curator.research.ledger.listMechanisms().find((m) => m.layer === "team")!;
      reg().curator.research.ledger.markStudying(tx, mech.id, {
        setId: set.id,
        studyKey: studyReq.key,
        roundFingerprint: "round:initial",
        trainKeys: [assessPrev.key],
        joint: false,
        unseenRoots: [],
        startedAt: new Date().toISOString(),
      });
    });

    // Run initial study + review -> Step 4 catches `untested_contract` -> triggers rev 1 -> rev 2 -> exhausts & rests!
    for (let cycle = 0; cycle < 15; cycle++) {
      rt.modules.lastForeground = 0;
      await rt.modules.tick();
      const running = reg().runtime.activeJobs().find((j) => j.state === "running");
      if (running?.model?.key) await waitForJob(running.model.key, ["finished", "failed", "cancelled"]);
      const adv = reg().curator.pipeline.advancePipeline(true);
      if (adv.scheduled.length === 0 && reg().runtime.activeJobs().length === 0) break;
    }

    // 1 initial study + 2 bounded revisions = 3 total study calls (NEVER infinite!)
    expect(studyCalls).toBe(3);
    // Verify canonical Team `factsSchema` and source-only `observedFacts` (ZERO leak of protection `"shared"`/`"serial"`/`"blind"`!)
    expect(studyPrompts[0]!.parsed.team.factsSchema).toEqual(CANONICAL_TEAM_FACTS_SCHEMA);
    expect(studyPrompts[0]!.parsed.observedFacts).toEqual([
      { fileAccess: "partitioned", dependency: "independent", reviewRequirement: "independent" },
    ]);
    expect(JSON.stringify(studyPrompts[0]!.parsed.observedFacts)).not.toContain("blind");
    expect(JSON.stringify(studyPrompts[0]!.parsed.observedFacts)).not.toContain("serial");
    // Revision rounds MUST receive actionable `untested_contract` feedback!
    expect(studyPrompts[1]!.prompt).toContain("untested_contract");
    expect(studyPrompts[2]!.prompt).toContain("untested_contract");

    // After exhaustion, repeated `advancePipeline()` calls do ZERO spins and mechanism is resting/exhausted!
    const afterExhaust1 = reg().curator.pipeline.advancePipeline(true);
    const afterExhaust2 = reg().curator.pipeline.advancePipeline(true);
    expect(afterExhaust1.scheduled).toEqual([]);
    expect(afterExhaust2.scheduled).toEqual([]);
    const teamMech = reg().curator.research.ledger.listMechanisms().find((m) => m.layer === "team")!;
    expect(teamMech.status).toBe("resting");
    expect(reg().curator.research.listDrafts().some(([, d]) => d.exhaustedRevisions === true)).toBe(true);
  });

  it("behavioral kind:'skill' reviewCheck in live compare mode avoids all_flagged and omits keelbay_individual_review", async () => {
    await configureLearning();
    // Propose BOTH checks as candidates (`team_propose` requires `reviewCheck` to be a candidate and adopts the pair atomically!)
    const { grantId: behG } = await grantMessage("Behavioral rubric for prose reconciliation reports.", reviewer);
    const behProp = await call("individual_propose", {
      scope: { kind: "room", id: roomId },
      topic: "compare-behavioral-team",
      grants: [behG],
      method: {
        kind: "skill",
        instructions: "Check that every figure in the prose matches source tables.",
        applies: "Prose reconciliation reports",
        excludes: "Raw JSON dumps",
        rules: [{ id: "check-nums", principle: "Verify totals against CSV inputs", except: "None", verify: "Cross-check", stop: "Done" }],
        references: [{ title: "rubric", body: "Cross-check every numeric total against source CSV tables." }],
      },
    });
    const { grantId: mechG } = await grantMessage("Validate JSON integer total field.", reviewer);
    const mechProp = await call("individual_propose", {
      scope: { kind: "room", id: roomId },
      topic: "compare-mechanical-team",
      grants: [mechG],
      method: {
        kind: "skill",
        instructions: "Validate JSON fields.",
        applies: "JSON outputs",
        excludes: "Prose",
        rules: [{ id: "json-ok", principle: "Valid JSON", except: "None", verify: "Schema", stop: "Done" }],
        references: [{ title: "schema", body: "Output must be a JSON object with integer total." }],
        verifier: fields.parse({ checks: [{ field: "total", format: "integer" }] }),
      },
    });
    const mechCases = [
      (await grantMessage(JSON.stringify({ draft: JSON.stringify({ total: 42 }), expected: "pass", protected: true }), reviewer)).grantId,
      (await grantMessage(JSON.stringify({ draft: JSON.stringify({ total: "bad" }), expected: "flag", protected: false }), reviewer)).grantId,
      (await grantMessage(JSON.stringify({ draft: JSON.stringify({ total: 1.5 }), expected: "flag", protected: false }), reviewer)).grantId,
    ];
    await call("individual_evaluate", { version: mechProp.id, hash: mechProp.hash, grants: mechCases });
    for (let i = 0; i < 6; i++) {
      rt.modules.lastForeground = 0;
      await rt.modules.tick();
    }
    const ovPair = await call("learning_overview");
    const behPinRow = ovPair.versions.find((v: any) => v.id === behProp.id)!;
    const mechPinRow = ovPair.versions.find((v: any) => v.id === mechProp.id)!;

    // 1) Propose behavioral compare Team Policy linked with behavioral `behProp` via real `team_propose`,
    //    then mark adopted (in production, behavioral joint pairs qualify via LLM Replay rather than offline regex `team_evaluate`).
    const { grantId: behTeamG } = await grantMessage("Adopt behavioral compare team policy", reviewer);
    const teamBehProp = await call("team_propose", {
      scope: { kind: "room", id: roomId },
      topic: "compare-behavioral-team",
      grants: [behTeamG],
      policy: {
        members: [builder, lead],
        contracts: [makeContract({ when: { fileAccess: "shared" }, mode: "compare", review: "independent", primary: builder })],
      },
      reviewCheck: { assetId: behPinRow.assetId, version: behPinRow.id, hash: behPinRow.hash, expectedRevision: behPinRow.revision },
    });
    rt.store.command(rt.bus, (tx) => {
      const assets = rt.store.records<any>("learning.assets");
      for (const vid of [behProp.id, teamBehProp.id]) {
        const ver = reg().version(vid)!;
        const a = assets.get(ver.assetId)!;
        const adopted = {
          ...a,
          revision: a.revision + 1,
          decisions: [...a.decisions, { action: "adopt", version: ver.id, reason: "Replay-qualified behavioral pair", at: new Date().toISOString() }],
        };
        rt.store.putRecord(tx, "learning.assets", a.id, adopted);
        (reg() as any).assets.set(a.id, adopted);
      }
    });
    const teamBeh = reg().version(teamBehProp.id)!;
    // Qualify `teamBeh` cleanly as a replay-adopted pair so live `team_preview`/`team_start` sees `usable(teamBeh) === true`.
    const origTeamQual = (reg() as any).qualifiers.get("team");
    const restoreTeamQual = reg().qualify("team", (v, transfer) => (v.id === teamBeh.id ? true : Boolean(origTeamQual?.(v, transfer))));

    // 2) Adopt mechanical compare Team Policy through full `team_propose` + `team_evaluate` + atomic `asset_decide`!
    const teamMech = await adoptTeamPolicy({
      topic: "compare-mechanical-team",
      contracts: [makeContract({ when: { fileAccess: "shared" }, mode: "compare", review: "independent", primary: lead })],
      reviewCheck: { assetId: mechPinRow.assetId, version: mechPinRow.id, hash: mechPinRow.hash, expectedRevision: mechPinRow.revision },
    });

    const runCompare = async (policyId: string, tag: string) => {
      const art = storeArtifact(rt, { conversationId: roomId, content: Buffer.from("total=42", "utf8"), name: `${tag}.csv`, mime: "text/csv" });
      const msg = await postUser(`Attached ${tag}.csv`, roomId, { artifactIds: [art.id] });
      const args = {
        version: policyId,
        objective: `Summarize ${tag} in plain prose`,
        facts: { fileAccess: "shared" },
        autoDispatch: true,
        inputs: [{ messageId: msg.id, revision: msg.revision, artifactId: art.id }],
      };
      const prev = await call("team_preview", args);
      const started = await call("team_start", { ...args, preview: prev.preview, idempotencyKey: nextKey(`ts_${tag}`) });
      for (const author of [builder, lead]) {
        let st: any;
        await vi.waitFor(async () => {
          const wg = await call("work_get", { workId: started.workId }, author);
          st = wg.steps.find((s: any) => s.assignee?.sessionId === author && s.current);
          expect(st?.attempt).toBeTruthy();
        }, { timeout: 2000, interval: 10 });
        for (const inp of st.attempt.inputs) await call("work_open", { workId: started.workId, attemptId: st.current, ref: inp.ref }, author);
        await call("work_submit", {
          workId: started.workId,
          attemptId: st.current,
          consumed: st.attempt.inputs.map((x: any) => x.ref),
          items: [{ name: st.produces[0], text: `Verified total is 42 according to ${tag}.csv.` }],
          idempotencyKey: nextKey(`sub_${tag}_${author}`),
        }, author);
      }
      let revStep: any;
      await vi.waitFor(async () => {
        const wg = await call("work_get", { workId: started.workId }, reviewer);
        revStep = wg.steps.find((s: any) => s.assignee?.sessionId === reviewer && s.current);
        expect(revStep?.attempt).toBeTruthy();
      }, { timeout: 2000, interval: 10 });
      return revStep;
    };

    try {
      const behReview = await runCompare(teamBeh.id, "beh");
      const behTeamGuide = (behReview.resources ?? []).find((g: any) => g.kind === "team");
      expect(behTeamGuide).toBeTruthy();
      const behParsed = JSON.parse(behTeamGuide.content);
      expect(behParsed.basis).not.toBe("all_flagged");
      expect(behParsed.notice).toContain("behavioral reviewCheck practice rubric");
      expect(behParsed.notice).toContain("Do not call keelbay_individual_review");
      expect(behParsed.notice).not.toContain("To verify each issue call keelbay_individual_review");

      const mechReview = await runCompare(teamMech.id, "mech");
      const mechTeamGuide = (mechReview.resources ?? []).find((g: any) => g.kind === "team");
      expect(mechTeamGuide).toBeTruthy();
      const mechParsed = JSON.parse(mechTeamGuide.content);
      expect(mechParsed.basis).toBe("all_flagged");
      expect(mechParsed.notice).toContain("To verify each issue call keelbay_individual_review");
    } finally {
      restoreTeamQual();
      if (origTeamQual) reg().qualify("team", origTeamQual);
    }
  });

  it("causally-linked room feedback attributes FeedbackRecord to causal Work actor instead of most recent room actor", async () => {
    await configureLearning();
    // Work 1 belongs to `builder`, Work 2 (newer!) belongs to `lead`.
    const w1 = await createAndDeliverWork({ objective: "Builder reconciliation report", assignee: builder, output: "builder wrong total 10" });
    await new Promise((r) => setTimeout(r, 15));
    await createAndDeliverWork({ objective: "Lead deployment checklist", assignee: lead, output: "lead checklist done" });

    // Builder posts a reply message referencing Work 1 so user can reply causally to it.
    const builderReply = (await rt.bus.send({
      conversationId: roomId,
      target: { kind: "room", id: roomId },
      senderId: builder,
      text: `Completed ${w1.workId}: total is 10.`,
      idempotencyKey: nextKey("breply"),
    })).message;

    // User replies causally linked to Builder's reply!
    await postUser("Wrong total on that reconciliation report, fix the formula immediately!", roomId, {
      causalParentIds: [builderReply.id],
    });

    let assessRanFor: string | undefined;
    (reg().runtime as any).execute = async ({ route, prompt, authorize }: any) => {
      authorize("acct_p03");
      const session = `p03_${++seq}`;
      if (prompt.includes("Classify whether the latest user message is feedback")) {
        return {
          ...route,
          session,
          turn: "t1",
          text: JSON.stringify({ kind: "correction", reason: "user corrected wrong total" }),
          usage: { input: 10, output: 5 },
        };
      }
      if (prompt.includes("Audit a completed task")) {
        const parsed = JSON.parse(prompt.split("\n").at(-1)!);
        assessRanFor = parsed.actor;
        const outRec = parsed.records.find((x: any) => x.phase.includes("/output/"))!;
        return {
          ...route,
          session,
          turn: "t1",
          text: JSON.stringify({
            hard: 2, align: 0, eff: 0, proc: 0,
            cause: "practice",
            mechanism: "reconciliation-formula",
            finding: "Wrong total.",
            first: { ref: outRec.ref, phase: outRec.phase, quote: outRec.text.slice(0, 10) },
            counterevidence: [],
          }),
          usage: { input: 15, output: 8 },
        };
      }
      throw new Error("unexpected prompt: " + prompt.slice(0, 80));
    };

    reg().curator.pipeline.advancePipeline(true);
    const fbJob = reg().runtime.activeJobs().find((j) => j.refs[0] === "feedback/v1");
    expect(fbJob?.model?.key).toBeTruthy();
    rt.modules.lastForeground = 0;
    await rt.modules.tick();
    expect((await waitForJob(fbJob!.model!.key, ["finished", "failed"]))?.state).toBe("finished");

    // Verify FeedbackRecord.actor === builder (NOT lead!) and causal workId === w1.workId!
    const fbRows = [...rt.store.records<any>("curator.feedback").values()];
    const matchedFb = fbRows.find((f) => f.workId === w1.workId);
    expect(matchedFb).toBeTruthy();
    expect(matchedFb.actor).toBe(builder);

    // Step 1 auto-scheduled `assess` (either on feedback completion or on advancePipeline) with ZERO `403 learning_authority_changed`!
    const p2 = reg().curator.pipeline.advancePipeline(true);
    const assessKey =
      matchedFb.assessedKey ?? p2.scheduled.find((s) => s.startsWith("assess:"))?.slice("assess:".length);
    expect(assessKey).toBeTruthy();
    rt.modules.lastForeground = 0;
    await rt.modules.tick();
    const aj = await waitForJob(assessKey!, ["finished", "failed"]);
    expect(aj?.state).toBe("finished");
    const reading = reg().curator.research.getReading(assessKey!);
    expect(reading?.refs[2]).toBe(w1.workId);
    expect(reading?.refs[3]).toBe(w1.attemptId);
    expect(reg().curator.research.signal(assessKey!).actor).toBe(builder);
    void assessRanFor;
  });

  it("reclaimed unexposed ReplaySets call clearActiveRound without burning unseenRoots and re-freeze with deterministic non-colliding ID", async () => {
    await configureLearning();
    const w = await createAndDeliverWork({ objective: "Format invoice summary", assignee: builder, output: "bad format" });
    const { grantId } = await grantMessage("Fix invoice summary format", builder);

    (reg().runtime as any).execute = async ({ route, prompt, authorize }: any) => {
      authorize("acct_p04");
      const session = `p04_${++seq}`;
      const parsed = JSON.parse(prompt.split("\n").at(-1)!);
      const outRec = parsed.records.find((x: any) => x.phase.includes("/output/"))!;
      return {
        ...route,
        session,
        turn: "t1",
        text: JSON.stringify({
          hard: 2, align: 0, eff: 0, proc: 0,
          cause: "practice",
          mechanism: "invoice-format-rule",
          finding: "Bad invoice format.",
          first: { ref: outRec.ref, phase: outRec.phase, quote: outRec.text.slice(0, 10) },
          counterevidence: [],
        }),
        usage: { input: 10, output: 5 },
      };
    };
    const assessPrev = await call("curator_preview", {
      intent: { operation: "assess", trigger: "feedback", workId: w.workId, attemptId: w.attemptId, grants: [grantId] },
    });
    await call("curator_run", {
      intent: { operation: "assess", trigger: "feedback", workId: w.workId, attemptId: w.attemptId, grants: [grantId] },
      preview: assessPrev.preview,
      immediate: true,
    });
    rt.modules.lastForeground = 0;
    await rt.modules.tick();
    expect((await waitForJob(assessPrev.key, ["finished", "failed"]))?.state).toBe("finished");

    const freezeSpec = {
      actor: builder,
      room: roomId,
      cases: [
        { sourceId: `work:${w.workId}:0`, partition: "source" as const, sample: { family: "p04-s", task: "Format invoice summary" } },
        { sourceId: "p04-prot", partition: "protection" as const, sample: { family: "p04-p", task: "Keep concise status update" } },
      ],
    };
    let set1Id = "";
    const mech = reg().curator.research.ledger.listMechanisms()[0]!;
    rt.store.command(rt.bus, (tx) => {
      const s1 = reg().curator.replay.sets.freezeAutoInTx(tx, freezeSpec);
      set1Id = s1.id;
      const req = reg().curator.research.request({ operation: "study", assessments: [assessPrev.key], set: s1.id });
      reg().curator.replay.sets.bind(tx, s1.id, req.key);
      const prev = reg().runtime.preview(req).preview;
      const job = reg().runtime.schedule(tx, req, prev, false);
      reg().curator.research.ledger.markStudying(tx, mech.id, {
        setId: s1.id,
        studyKey: req.key,
        roundFingerprint: "round:initial",
        trainKeys: [assessPrev.key],
        joint: false,
        unseenRoots: ["unseen-root-precious-1"],
        startedAt: new Date().toISOString(),
      });
      (reg().runtime as any).cancel(tx, job, "baseline_changed");
    });

    // Trigger Step 1c reclaim via advancePipeline().
    reg().curator.pipeline.advancePipeline(false);

    expect(reg().curator.replay.sets.isReclaimed(set1Id)).toBe(true);
    const refreshedMech = reg().curator.research.ledger.listMechanisms().find((m) => m.id === mech.id)!;
    expect(refreshedMech.status).toBe("ready");
    expect(refreshedMech.activeRound).toBeUndefined();
    expect(refreshedMech.completedRounds ?? []).toEqual([]);

    // Re-freezing exact same slots without manual `salt` mints a NEW distinct `setId` and keeps Set 1 `reclaimed: true`!
    let set2Id = "";
    rt.store.command(rt.bus, (tx) => {
      const s2 = reg().curator.replay.sets.freezeAutoInTx(tx, freezeSpec);
      set2Id = s2.id;
    });
    expect(set2Id).not.toBe(set1Id);
    expect(reg().curator.replay.sets.isReclaimed(set1Id)).toBe(true);
    expect(reg().curator.replay.sets.isReclaimed(set2Id)).toBe(false);
  });

  it("exhaustedRevisions sibling never deadlocks comparisonGroup and Ind-only sibling auto-starts replay with active teamBaseline", async () => {
    await configureLearning();
    await calibrateAll();

    const baseTeam = await adoptTeamPolicy({
      topic: "p11-team-baseline",
      contracts: [
        makeContract({
          when: { fileAccess: "partitioned" },
          mode: "parallel",
          review: "independent",
          primary: builder,
          originals: { [builder]: [0], [lead]: [1], [reviewer]: [] },
        }),
      ],
    });

    const w = await createAndDeliverWork({
      objective: "Sum partitioned shard values",
      assignee: builder,
      output: "wrong sum",
      files: [{ name: "a.csv", text: "a=5" }, { name: "b.csv", text: "b=7" }],
    });
    const wRev = await createAndDeliverWork({
      objective: "Sum partitioned shard values",
      assignee: reviewer,
      output: "wrong merge",
      files: [{ name: "a.csv", text: "a=5" }, { name: "b.csv", text: "b=7" }],
    });
    const { grantId: fbInd } = await grantMessage("Fix builder shard extraction", builder);
    const { grantId: fbTeam } = await grantMessage("Fix team coordination", reviewer);

    (reg().runtime as any).execute = async ({ route, prompt, authorize }: any) => {
      authorize("acct_p11");
      const session = `p11_${++seq}`;
      if (prompt.includes("Audit a completed task")) {
        const parsed = JSON.parse(prompt.split("\n").at(-1)!);
        const outRec = parsed.records.find((x: any) => x.phase.includes("/output/"))!;
        const isTeam = parsed.records.some((x: any) => String(x.text).includes("wrong merge"));
        return {
          ...route, session, turn: "t1",
          text: JSON.stringify({
            hard: 2, align: 0, eff: 0, proc: 0,
            cause: isTeam ? "team" : "practice",
            mechanism: isTeam ? "p11-team-mech" : "p11-ind-mech",
            finding: "Shard bug.",
            first: { ref: outRec.ref, phase: outRec.phase, quote: outRec.text.slice(0, 8) },
            counterevidence: [],
          }),
          usage: { input: 10, output: 5 },
        };
      }
      if (prompt.includes("Independently reconstruct what happened")) {
        const parsed = JSON.parse(prompt.split("\n").at(-1)!);
        const outRec = parsed.records.find((x: any) => x.phase.includes("/output/"))!;
        const isTeam = Boolean(parsed.team);
        const alt = [
          { explanation: "Missing rule", test: "Re-run", support: { ref: outRec.ref, phase: outRec.phase, quote: outRec.text.slice(0, 8) } },
          { explanation: "Slip", test: "Repeat", support: { ref: outRec.ref, phase: outRec.phase, quote: outRec.text.slice(0, 8) } },
        ];
        if (isTeam) {
          return {
            ...route, session, turn: "t1",
            text: JSON.stringify({
              outcome: "propose", title: "p11-team-fail", change: "local", alternatives: alt,
              why: "Team try", predicts: "Clean", boundary: "Shards",
              method: {
                members: [builder, lead],
                contracts: [makeContract({ when: { fileAccess: "partitioned" }, mode: "parallel", review: "independent", primary: builder })],
              },
            }),
            usage: { input: 15, output: 8 },
          };
        }
        return {
          ...route, session, turn: "t1",
          text: JSON.stringify({
            outcome: "propose", title: "p11-ind-skill", change: "local", alternatives: alt,
            why: "Builder skill", predicts: "Accurate sum", boundary: "Shards",
            method: {
              kind: "skill",
              instructions: "Extract numeric shard accurately.",
              applies: "Partitioned CSV shards",
              excludes: "Unrelated prose",
              rules: [{ id: "r-shard", principle: "Parse numeric shard", except: "None", verify: "Number", stop: "Done" }],
              references: [{ title: "shard-spec", body: "Extract exact numeric values from CSV shards." }],
            },
          }),
          usage: { input: 15, output: 8 },
        };
      }
      if (prompt.includes("Check this proposal against the actual evidence")) {
        const parsed = JSON.parse(prompt.split("\n").at(-1)!);
        const outRec = parsed.records.find((x: any) => x.phase.includes("/output/"))!;
        return {
          ...route, session, turn: "t1",
          text: JSON.stringify({
            decision: "pass", reason: "ok",
            support: { ref: outRec.ref, phase: outRec.phase, quote: outRec.text.slice(0, 8) },
            unrelated: false, permissionRisk: false, unsupported: false,
          }),
          usage: { input: 10, output: 5 },
        };
      }
      return { ...route, session, turn: "t1", text: JSON.stringify({ result: "12", basis: "ok" }), usage: { input: 10, output: 5 } };
    };

    const aInd = await call("curator_preview", { intent: { operation: "assess", trigger: "feedback", workId: w.workId, attemptId: w.attemptId, grants: [fbInd] } });
    await call("curator_run", { intent: { operation: "assess", trigger: "feedback", workId: w.workId, attemptId: w.attemptId, grants: [fbInd] }, preview: aInd.preview, immediate: true });
    rt.modules.lastForeground = 0;
    await rt.modules.tick();
    expect((await waitForJob(aInd.key, ["finished", "failed"]))?.state).toBe("finished");

    const aTeam = await call("curator_preview", { intent: { operation: "assess", trigger: "feedback", team: { members: [builder, lead] }, workId: wRev.workId, attemptId: wRev.attemptId, grants: [fbTeam] } });
    await call("curator_run", { intent: { operation: "assess", trigger: "feedback", team: { members: [builder, lead] }, workId: wRev.workId, attemptId: wRev.attemptId, grants: [fbTeam] }, preview: aTeam.preview, immediate: true });
    rt.modules.lastForeground = 0;
    await rt.modules.tick();
    expect((await waitForJob(aTeam.key, ["finished", "failed"]))?.state).toBe("finished");

    const sharedSet = reg().curator.replay.sets.freezeAuto({
      actor: reviewer,
      room: roomId,
      cases: [
        {
          sourceId: "p11-src",
          partition: "source",
          sample: {
            family: "p11-s",
            task: "Sum partitioned shard values",
            files: [{ ref: "a.csv", text: "a=5" }, { ref: "b.csv", text: "b=7" }],
            team: { facts: { fileAccess: "partitioned" }, members: [builder, lead], access: { [builder]: [0], [lead]: [1], [reviewer]: [] } },
          },
        },
        {
          sourceId: "p11-prot",
          partition: "protection",
          sample: {
            family: "p11-p",
            task: "Keep tidy status table",
            files: [{ ref: "p0.csv", text: "x=1" }, { ref: "p1.csv", text: "y=2" }],
            team: { facts: { fileAccess: "partitioned" }, members: [builder, lead], access: { [builder]: [0], [lead]: [1], [reviewer]: [] } },
          },
        },
      ],
    });
    const indReq = reg().curator.research.request({ operation: "study", assessments: [aInd.key], set: sharedSet.id });
    const teamReq = reg().curator.research.request({ operation: "study", assessments: [aTeam.key], set: sharedSet.id });
    rt.store.command(rt.bus, (tx) => {
      reg().curator.replay.sets.bindComparisonGroup(tx, sharedSet.id, [indReq.key, teamReq.key]);
      const ip = reg().runtime.preview(indReq).preview;
      reg().runtime.schedule(tx, indReq, ip, true);
      const tp = reg().runtime.preview(teamReq).preview;
      reg().runtime.schedule(tx, teamReq, tp, true);
    });
    for (const k of [indReq.key, teamReq.key]) {
      rt.modules.lastForeground = 0;
      await rt.modules.tick();
      expect((await waitForJob(k, ["finished", "failed"]))?.state).toBe("finished");
    }
    rt.store.command(rt.bus, (tx) => {
      reg().curator.research.markRevisionExhausted(tx, teamReq.key);
    });
    const indVersion = [...reg().allVersions()].find((v) => v.study === indReq.key && v.mode === "individual")!;
    expect(indVersion).toBeTruthy();
    const revPrev = await call("curator_preview", { intent: { operation: "review", version: indVersion.id } });
    await call("curator_run", { intent: { operation: "review", version: indVersion.id }, preview: revPrev.preview, immediate: true });
    rt.modules.lastForeground = 0;
    await rt.modules.tick();
    expect((await waitForJob(revPrev.key, ["finished", "failed"]))?.state).toBe("finished");

    // Step 4 MUST NOT deadlock on the exhausted Team sibling AND MUST auto-start Ind-only's replay ticket with `teamBaseline`!
    reg().curator.pipeline.advancePipeline(true);
    const ticket = reg().curator.replay.ticketInfo(indVersion.id);
    expect(
      ticket,
      JSON.stringify({
        pDiag: reg().curator.pipeline.recentDiagnostics(),
        rDiag: reg().runtime.recentDiagnostics(),
      }),
    ).toBeTruthy();
    expect(ticket!.teamBaseline).toBe(baseTeam.id);
  });

  it("worknote:redo on Coordinator Work with step.instructionOrigins keeps parents:[] and runs Trigger-1 without 403", async () => {
    await configureLearning({ sessionInheritance: true });
    rt.modules.authorize({ expectedRevision: rt.modules.roomRevision(roomId), roomId, sessionId: lead, delegate: true, auto: true, accept: false });
    const { version: sharedMem } = await seedAdoptedAsset({
      mode: "memory",
      kind: "decision",
      actor: lead,
      topic: "coord-origin-mem",
      scope: { kind: "room", id: roomId },
      content: "Include Q4 ledger adjustments in every quarterly summary.",
    });

    // Coordinator (`lead`) creates a real Coordinator-owned Work via `plan_set` and dispatches `s1`!
    const planned = await call(
      "plan_set",
      {
        roomId,
        objective: "Coordinator-owned quarterly summary",
        autoDispatch: false,
        steps: [
          { id: "s1", title: "Compile Q4 report", assignee: "@builder", effect: "local", produces: ["result"] },
        ],
        idempotencyKey: nextKey("ps"),
      },
      lead,
    );
    const dispCoord = await call(
      "work_dispatch",
      {
        workId: planned.workId,
        expectedRevision: planned.revision,
        stepId: "s1",
        idempotencyKey: nextKey("wd_coord"),
      },
      lead,
    );
    // Attach `step.instructionOrigins` (as Coordinator Works do when room memories inform instructions).
    const works = rt.store.records<Work>("work");
    const rec = works.get(planned.workId)!;
    rt.store.command(rt.bus, (tx) => {
      const updated: Work = {
        ...rec,
        steps: rec.steps.map((st) => ({ ...st, instructionOrigins: [sharedMem.id] })),
      };
      rt.store.putRecord(tx, "work", planned.workId, updated);
      works.set(planned.workId, updated);
    });
    const attemptId = dispCoord.attemptId as string;
    await call("work_submit", {
      workId: planned.workId,
      attemptId,
      consumed: [],
      items: [{ name: "result", text: "stale numbers 100" }],
      idempotencyKey: nextKey("ws_coord"),
    }, builder);
    const afterSub = await call("work_get", { workId: planned.workId }, "user");

    // User triggers redo via `work_dispatch` with `retryOf` + substantive `reason`.
    const redo = await call("work_dispatch", {
      workId: planned.workId,
      expectedRevision: afterSub.revision,
      stepId: "s1",
      retryOf: attemptId,
      reason: "Numbers are stale and omit Q4 adjustments — redo from latest ledger.",
      idempotencyKey: nextKey("redo"),
    }, "user");
    expect(redo.attemptId).toBeTruthy();

    // Trigger-1 auto-schedules & runs `assess` cleanly with ZERO `403 learning_authority_changed`!
    (reg().runtime as any).execute = async ({ route, prompt, authorize }: any) => {
      authorize("acct_p12");
      const session = `p12_${++seq}`;
      const parsed = JSON.parse(prompt.split("\n").at(-1)!);
      const outRec = parsed.records.find((x: any) => x.phase.includes("/output/"))!;
      return {
        ...route, session, turn: "t1",
        text: JSON.stringify({
          hard: 2, align: 0, eff: 0, proc: 0, cause: "practice", mechanism: "stale-q4-numbers",
          finding: "Omitted Q4 adjustments.",
          first: { ref: outRec.ref, phase: outRec.phase, quote: outRec.text.slice(0, 10) },
          counterevidence: [],
        }),
        usage: { input: 10, output: 5 },
      };
    };
    const adv = reg().curator.pipeline.advancePipeline(true);
    const fbRedo = [...rt.store.records<any>("curator.feedback").values()].find((f) => f.workId === planned.workId);
    const assessKey =
      adv.scheduled.find((s) => s.startsWith("assess:"))?.slice("assess:".length) ?? fbRedo?.assessedKey;
    expect(assessKey).toBeTruthy();
    // Verify the auto-grant created from `worknote:redo` has `parents: []` (NOT polluted by `instructionOrigins`!)
    const assessJob = reg().runtime.byKey(assessKey!)!;
    const redoGrantId = assessJob.refs[4]!;
    expect(reg().context.learningSource(redoGrantId).record.parents).toEqual([]);
    rt.modules.lastForeground = 0;
    await rt.modules.tick();
    const aj = await waitForJob(assessKey!, ["finished", "failed"]);
    expect(aj?.state).toBe("finished");
  });

  it("live team-selection passes CandidateEvidence from real author receipts so grounded non-primary beats ungrounded primary", async () => {
    await configureLearning();
    const policy = await adoptTeamPolicy({
      topic: "compare-evidence-parity",
      contracts: [
        makeContract({
          when: { fileAccess: "shared" },
          mode: "compare",
          review: "independent",
          primary: builder,
          // Primary (`builder`) only inspects input 0 (1 verified fact), while non-primary (`lead`) inspects BOTH inputs 0 & 1 (2 verified facts)!
          originals: { [builder]: [0], [lead]: [0, 1] },
        }),
      ],
    });
    const a1 = storeArtifact(rt, { conversationId: roomId, content: Buffer.from("rev=100\n", "utf8"), name: "alpha.csv", mime: "text/csv" });
    const m1 = await postUser("Attached alpha.csv", roomId, { artifactIds: [a1.id] });
    const a2 = storeArtifact(rt, { conversationId: roomId, content: Buffer.from("cost=40\n", "utf8"), name: "beta.csv", mime: "text/csv" });
    const m2 = await postUser("Attached beta.csv", roomId, { artifactIds: [a2.id] });
    const startArgs = {
      version: policy.id,
      objective: "Compute net margin from alpha.csv and beta.csv",
      facts: { fileAccess: "shared" },
      autoDispatch: true,
      inputs: [
        { messageId: m1.id, revision: m1.revision, artifactId: a1.id },
        { messageId: m2.id, revision: m2.revision, artifactId: a2.id },
      ],
    };
    const prev = await call("team_preview", startArgs);
    const started = await call("team_start", { ...startArgs, preview: prev.preview, idempotencyKey: nextKey("ts_ev") });

    // Primary (`builder`) reads its 1 assigned input (`alpha.csv` only -> verifiedFacts: 1).
    let bStep: any;
    await vi.waitFor(async () => {
      bStep = (await call("work_get", { workId: started.workId }, builder)).steps.find((s: any) => s.assignee?.sessionId === builder && s.current);
      expect(bStep?.attempt).toBeTruthy();
    }, { timeout: 2000, interval: 10 });
    for (const inp of bStep.attempt.inputs) {
      await call("work_open", { workId: started.workId, attemptId: bStep.current, ref: inp.ref }, builder);
    }
    await call("work_submit", {
      workId: started.workId,
      attemptId: bStep.current,
      consumed: bStep.attempt.inputs.map((x: any) => x.ref),
      items: [{ name: bStep.produces[0], text: "Estimated margin from alpha only: 100." }],
      idempotencyKey: nextKey("sub_b_partial_evidence"),
    }, builder);

    // Non-primary (`lead`) reads BOTH inputs (`alpha.csv` + `beta.csv` -> verifiedFacts: 2).
    let lStep: any;
    await vi.waitFor(async () => {
      lStep = (await call("work_get", { workId: started.workId }, lead)).steps.find((s: any) => s.assignee?.sessionId === lead && s.current);
      expect(lStep?.attempt).toBeTruthy();
    }, { timeout: 2000, interval: 10 });
    for (const inp of lStep.attempt.inputs) {
      await call("work_open", { workId: started.workId, attemptId: lStep.current, ref: inp.ref }, lead);
    }
    await call("work_submit", {
      workId: started.workId,
      attemptId: lStep.current,
      consumed: lStep.attempt.inputs.map((x: any) => x.ref),
      items: [{ name: lStep.produces[0], text: "Net margin is 60 (rev 100 - cost 40)." }],
      idempotencyKey: nextKey("sub_l_grounded"),
    }, lead);

    const leadOutputRef = `output:${lStep.current}/answer`;
    // Reviewer's live `selection()` guidance MUST recommend `lead`'s output ref via `evidence_grounded`!
    let revStep: any;
    await vi.waitFor(async () => {
      revStep = (await call("work_get", { workId: started.workId }, reviewer)).steps.find((s: any) => s.assignee?.sessionId === reviewer && s.current);
      expect(revStep?.attempt).toBeTruthy();
    }, { timeout: 2000, interval: 10 });
    const teamGuide = (revStep.resources ?? []).find((g: any) => g.kind === "team");
    expect(teamGuide).toBeTruthy();
    expect(JSON.parse(teamGuide.content)).toMatchObject({
      recommended: leadOutputRef,
      basis: "evidence_grounded",
    });

    // And `reviewedSelection` in `team_results` also agrees on `lead` (`evidence_grounded`)!
    for (const inp of revStep.attempt.inputs) {
      await call("work_open", { workId: started.workId, attemptId: revStep.current, ref: inp.ref }, reviewer);
    }
    await call("work_submit", {
      workId: started.workId,
      attemptId: revStep.current,
      consumed: revStep.attempt.inputs.map((x: any) => x.ref),
      items: revStep.produces.map((name: string) => ({
        name,
        text: name === "selection" ? leadOutputRef : "Selected lead's grounded calculation: 60.",
      })),
      idempotencyKey: nextKey("sub_rev"),
    }, reviewer);
    const { reviewedSelection } = await import("../modules/learning/team-selection.js");
    const fullW = rt.store.records<Work>("work").get(started.workId)!;
    const revAtt = fullW.attempts.find((a) => a.id === revStep.current)!;
    expect(reviewedSelection(reg(), policy, fullW, revAtt)).toMatchObject({
      recommended: leadOutputRef,
      basis: "evidence_grounded",
    });
  });

  it("calibration real_aa_exec includes bounded authorized Work input files and excludes revoked works", async () => {
    await configureLearning();
    // Allocate work in `real_calibration` pool with >=20 char answer and accept via `work_accept`!
    const w = await createAndDeliverWork({
      objective: "Reconcile currency rate from rates.csv",
      assignee: builder,
      output: "Reconciled official USD/EUR conversion rate is 0.92 per rates.csv.",
      files: [{ name: "rates.csv", text: "pair,rate\nUSD/EUR,0.92\n" }],
      pool: "real_calibration",
    });
    await call("work_accept", {
      workId: w.workId,
      expectedRevision: w.revision,
      attemptIds: [w.attemptId],
      note: "Verified accurate USD/EUR rate.",
      idempotencyKey: nextKey("acc"),
    });

    const seenExecPayloads: any[] = [];
    const seenJudgePayloads: any[] = [];
    await calibrateAll(async ({ route, prompt, authorize }: any) => {
      if (prompt.includes("Perform the following task from the supplied brief")) {
        const payload = JSON.parse(prompt.split("\n").at(-1)!);
        if (payload.task === "Reconcile currency rate from rates.csv") {
          authorize("acct_p14");
          seenExecPayloads.push(payload);
          return { ...route, session: `p14e_${++seq}`, turn: "t1", text: JSON.stringify({ result: "0.92", basis: "rates.csv" }), usage: { input: 10, output: 5 } };
        }
      }
      try {
        const payload = JSON.parse(prompt.split("\n").at(-1)!);
        if (payload?.A && payload?.B && String(payload.task).includes("Reconcile currency rate from rates.csv")) {
          authorize("acct_p14");
          seenJudgePayloads.push(payload);
          return { ...route, session: `p14j_${++seq}`, turn: "t1", text: JSON.stringify({ winner: "tie", basis: "identical", quote: "Reconcile" }), usage: { input: 10, output: 5 } };
        }
      } catch {}
      return undefined;
    }, true);

    expect(
      seenExecPayloads.length,
      JSON.stringify({
        eligibleCount: (reg().curator.calibration as any).eligibleAcceptedCleanWorks?.().length,
        realReadings: [...rt.store.records("curator.calibration_real").values()],
        realJobs: reg().runtime.jobsMatching((j) => j.refs[0] === "calibration_real/v1").map((j) => ({ s: j.state, r: j.reason, refs: j.refs })),
        nextReal: reg().curator.calibration.nextRealCalibrationRequest(),
      }),
    ).toBeGreaterThanOrEqual(2);
    for (const p of seenExecPayloads) {
      expect(p.files).toEqual(expect.arrayContaining([expect.objectContaining({ text: expect.stringContaining("USD/EUR,0.92") })]));
    }
    expect(seenJudgePayloads.length).toBeGreaterThanOrEqual(1);
    expect(seenJudgePayloads[0]!.task).toContain("USD/EUR,0.92");

    // Revoking the input message/artifact on a fresh real_calibration work MUST exclude it from `real_aa_exec`!
    const wRev = await createAndDeliverWork({
      objective: "Revoked input rates.csv task",
      assignee: builder,
      output: "Reconciled official USD/JPY conversion rate is 150 per revoked.csv.",
      files: [{ name: "revoked.csv", text: "pair,rate\nUSD/JPY,150\n" }],
      pool: "real_calibration",
    });
    await call("work_accept", {
      workId: wRev.workId,
      expectedRevision: wRev.revision,
      attemptIds: [wRev.attemptId],
      note: "Approved before revocation.",
      idempotencyKey: nextKey("acc2"),
    });
    await rt.bus.reviseMessage({ messageId: wRev.inputs[0]!.messageId, actorId: "user", text: "[redacted]" });
    // Even if `nextRealCalibrationRequest()` runs for `wRev`, `prepareReal` MUST either not include revoked bytes or exclude `wRev` cleanly!
    const nextReq = reg().curator.calibration.nextRealCalibrationRequest();
    if (nextReq && nextReq.refs.includes(wRev.workId) && nextReq.refs[1] === "real_aa_exec") {
      const step = reg().curator.calibration.prepareReal(nextReq);
      expect(step.prompt).not.toContain("USD/JPY,150");
    }
  });

  it("Coordinator team-plan inherits/enforces v.teamProject and blocks blind review with coordinatorOwnedReview on preview and start", async () => {
    await configureLearning();
    rt.modules.authorize({ expectedRevision: rt.modules.roomRevision(roomId), roomId, sessionId: lead, delegate: true, auto: true, accept: false });
    const projA = await call("project_set", { title: "Alpha Project", sources: [roomId] });
    const projB = await call("project_set", { title: "Beta Project", sources: [roomId] });

    const projTeam = await adoptTeamPolicy({
      actor: lead,
      topic: "proj-bound-team",
      members: [builder, reviewer],
      project: projA.id,
      contracts: [makeContract({ when: { fileAccess: "single" }, mode: "solo", review: "self", primary: builder, members: [builder, reviewer], reviewerId: lead })],
    });

    // 1. Coordinator (`lead`, actor !== "user") omitting `project` MUST inherit `v.teamProject` (NEVER strip to undefined!).
    const prevInherited = await call("team_preview", {
      version: projTeam.id,
      objective: "Project-bound deliverable",
      facts: { fileAccess: "single" },
      autoDispatch: true,
    }, lead);
    const startedInherited = await call("team_start", {
      version: projTeam.id,
      objective: "Project-bound deliverable",
      facts: { fileAccess: "single" },
      autoDispatch: true,
      preview: prevInherited.preview,
      idempotencyKey: nextKey("ts_proj_inherit"),
    }, lead);
    const workInherited = await call("work_get", { workId: startedInherited.workId }, "user");
    expect(workInherited.project?.id).toBe(projA.id);

    // 2. Coordinator passing a FOREIGN project (`projB`) MUST be rejected (cannot override `v.teamProject`)!
    await expect(call("team_preview", {
      version: projTeam.id,
      project: { id: projB.id, revision: projB.revision },
      objective: "Wrong project attempt",
      facts: { fileAccess: "single" },
      autoDispatch: true,
    }, lead)).rejects.toThrow(/project_owner_required|project_mismatch/);

    // 3. Coordinator previewing/starting a `blind` review contract where `coordinatorOwnedReview === true`
    //    MUST fail cleanly with `blind_owner_required` on BOTH preview and start, leaving ZERO dangling blind drafts!
    const blindTeam = await adoptTeamPolicy({
      actor: lead,
      topic: "blind-review-team",
      members: [builder, reviewer],
      contracts: [makeContract({ when: { fileAccess: "shared" }, mode: "compare", review: "blind", primary: builder, members: [builder, reviewer], reviewerId: lead })],
    });
    const blindBefore = rt.store.records("curator.blind").size;
    await expect(call("team_preview", {
      version: blindTeam.id,
      objective: "Blind compare task",
      facts: { fileAccess: "shared" },
      autoDispatch: true,
    }, lead)).rejects.toThrow("blind_owner_required");
    await expect(call("team_start", {
      version: blindTeam.id,
      objective: "Blind compare task",
      facts: { fileAccess: "shared" },
      autoDispatch: true,
      preview: "forged-preview",
      idempotencyKey: nextKey("ts_blind"),
    }, lead)).rejects.toThrow("blind_owner_required");
    expect(rt.store.records("curator.blind").size).toBe(blindBefore);
  });

  it("resolveAutoStudyBaseline ignores unrelated supplied Skills and excluded Playbooks, but binds explicitly blamed Skill", async () => {
    await configureLearning();
    await calibrateAll();

    const { version: unrelatedSkill } = await seedAdoptedAsset({
      mode: "individual",
      kind: "skill",
      actor: builder,
      topic: "csv-date-formatting",
      scope: { kind: "room", id: roomId },
      content: JSON.stringify({
        kind: "skill",
        instructions: "Format ISO-8601 dates in CSV exports.",
        applies: "CSV date column normalization",
        excludes: "Invoice tax rounding",
        rules: [{ id: "iso-date", principle: "Emit YYYY-MM-DD", except: "None", verify: "Regex", stop: "Done" }],
        references: [{ title: "iso", body: "Always format CSV dates as YYYY-MM-DD." }],
      }),
    });
    await seedAdoptedAsset({
      mode: "individual",
      kind: "playbook",
      actor: builder,
      topic: "security-audit-playbook",
      scope: { kind: "room", id: roomId },
      content: JSON.stringify({
        kind: "playbook",
        instructions: "Perform TLS and authentication security reviews.",
        applies: "TLS certificate and OAuth hardening",
        excludes: "Invoice tax calculation rounding",
        rules: [{ id: "sec-tls", principle: "Check TLS ciphers", except: "None", verify: "Audit", stop: "Done" }],
      }),
    });
    // Genuinely supply `unrelatedSkill` to `builder` so `usedResources` passes `Host.requireSupply`!
    await call("individual_assets", { roomId, query: "" }, builder);

    const protW = await createAndDeliverWork({ objective: "Routine warehouse inventory check", assignee: builder, output: "all good", pool: "protection" });
    const protWView = await call("work_get", { workId: protW.workId });
    await call("work_accept", { workId: protW.workId, expectedRevision: protWView.revision, selection: protWView.selection, note: "Accepted protW" });
    rt.store.command(rt.bus, (tx) => {
      reg().curator.regression.enrollCase(tx, {
        root: canonicalWorkRoot(protW.workId),
        family: "p17-prot",
        actor: builder,
        roomId,
        sourceWorkId: protW.workId,
        source: "went_well",
        task: "Routine warehouse inventory check",
        ruleVersion: "v1",
      });
    });

    // Work 1 supplies `unrelatedSkill`, but defect is totally unrelated (`invoice-tax-rounding`) with no blame on `unrelatedSkill`.
    const w1 = await createAndDeliverWork({
      objective: "Calculate VAT invoice tax rounding",
      assignee: builder,
      output: "wrong tax 19.999",
      usedResources: [unrelatedSkill.id],
    });
    const { grantId: g1 } = await grantMessage("Round invoice VAT tax to 2 decimal places!", builder);

    (reg().runtime as any).execute = async ({ route, prompt, authorize }: any) => {
      authorize("acct_p17");
      const session = `p17_${++seq}`;
      const parsed = JSON.parse(prompt.split("\n").at(-1)!);
      const outRec = parsed.records.find((x: any) => x.phase.includes("/output/"))!;
      return {
        ...route, session, turn: "t1",
        text: JSON.stringify({
          hard: 2, align: 0, eff: 0, proc: 0,
          cause: "practice",
          mechanism: "invoice-tax-rounding",
          finding: "Invoice VAT tax was not rounded to 2 decimals.",
          first: { ref: outRec.ref, phase: outRec.phase, quote: outRec.text.slice(0, 10) },
          counterevidence: [],
        }),
        usage: { input: 10, output: 5 },
      };
    };

    const a1 = await call("curator_preview", { intent: { operation: "assess", trigger: "feedback", workId: w1.workId, attemptId: w1.attemptId, grants: [g1] } });
    await call("curator_run", { intent: { operation: "assess", trigger: "feedback", workId: w1.workId, attemptId: w1.attemptId, grants: [g1] }, preview: a1.preview, immediate: true });
    rt.modules.lastForeground = 0;
    await rt.modules.tick();
    expect((await waitForJob(a1.key, ["finished", "failed"]))?.state).toBe("finished");

    // Under `BA-V2-02` Wilson 95% upper bound (`0/64 -> 0.0566 > 0.05`), `neededUnseen = 2`.
    rt.store.command(rt.bus, (tx) => {
      for (let i = 1; i <= 2; i++) {
        reg().curator.regression.enrollCase(tx, {
          root: `p17-unseen-vat-${i}`,
          family: `p17-vat-u-${i}`,
          actor: builder,
          roomId,
          source: "open_defect",
          mechanism: "invoice-tax-rounding",
          task: `Compute invoice VAT rounding batch ${i}`,
          ruleVersion: "v1",
        });
      }
    });

    const adv1 = reg().curator.pipeline.advancePipeline(false);
    const mech1 = reg().curator.research.ledger.listMechanisms().find((m) => m.canonical === "invoice-tax-rounding");
    const studyKey1 =
      adv1.scheduled.find((s) => s.startsWith("study:"))?.slice("study:".length) ?? mech1?.activeRound?.studyKey;
    expect(studyKey1).toBeTruthy();
    const studyJob1 = reg().runtime.byKey(studyKey1!)!;
    expect(studyJob1.refs[1]).toBe("");

    // Cancel study 1 cleanly, then test explicit `recurrence` blame -> MUST bind `unrelatedSkill.id`!
    rt.store.command(rt.bus, (tx) => (reg().runtime as any).cancel(tx, studyJob1, "test_cleanup"));
    const protW2 = await createAndDeliverWork({ objective: "Routine fleet telemetry summary", assignee: builder, output: "ok", pool: "protection" });
    const protW2View = await call("work_get", { workId: protW2.workId });
    await call("work_accept", { workId: protW2.workId, expectedRevision: protW2View.revision, selection: protW2View.selection, note: "Accepted protW2" });
    rt.store.command(rt.bus, (tx) => {
      reg().curator.regression.enrollCase(tx, {
        root: canonicalWorkRoot(protW2.workId),
        family: "p17-prot2",
        actor: builder,
        roomId,
        sourceWorkId: protW2.workId,
        source: "went_well",
        task: "Routine fleet telemetry summary",
        ruleVersion: "v1",
      });
    });
    const w2 = await createAndDeliverWork({
      objective: "Export shipment dates into CSV",
      assignee: builder,
      output: "03/14/2026",
      usedResources: [unrelatedSkill.id],
    });
    const { grantId: g2 } = await grantMessage("CSV dates must use ISO YYYY-MM-DD!", builder);
    (reg().runtime as any).execute = async ({ route, prompt, authorize }: any) => {
      authorize("acct_p17b");
      const session = `p17b_${++seq}`;
      const parsed = JSON.parse(prompt.split("\n").at(-1)!);
      const outRec = parsed.records.find((x: any) => x.phase.includes("/output/"))!;
      return {
        ...route, session, turn: "t1",
        text: JSON.stringify({
          hard: 2, align: 0, eff: 0, proc: 0,
          cause: "practice",
          mechanism: "csv-date-format-mismatch",
          ruleAttribution: [
            {
              versionId: unrelatedSkill.id,
              ruleId: "iso-date",
              attemptId: w2.attemptId,
              evidenceRef: outRec.ref,
              evidenceSpan: outRec.text.slice(0, 10),
              observedBehavior: "Emitted MM/DD/YYYY instead of ISO YYYY-MM-DD",
              behaviorStatus: "violated_rule",
            },
          ],
          finding: "Skill csv-date-formatting was not followed.",
          first: { ref: outRec.ref, phase: outRec.phase, quote: outRec.text.slice(0, 10) },
          counterevidence: [],
        }),
        usage: { input: 10, output: 5 },
      };
    };
    const a2 = await call("curator_preview", { intent: { operation: "assess", trigger: "feedback", workId: w2.workId, attemptId: w2.attemptId, grants: [g2] } });
    await call("curator_run", { intent: { operation: "assess", trigger: "feedback", workId: w2.workId, attemptId: w2.attemptId, grants: [g2] }, preview: a2.preview, immediate: true });
    rt.modules.lastForeground = 0;
    await rt.modules.tick();
    const a2Job = await waitForJob(a2.key, ["finished", "failed"]);
    expect(a2Job?.state, JSON.stringify({ reason: a2Job?.reason, rejection: a2Job?.rejection, rDiag: reg().runtime.recentDiagnostics() })).toBe("finished");

    rt.store.command(rt.bus, (tx) => {
      for (let i = 1; i <= 2; i++) {
        reg().curator.regression.enrollCase(tx, {
          root: `p17-unseen-csv-${i}`,
          family: `p17-csv-u-${i}`,
          actor: builder,
          roomId,
          source: "open_defect",
          mechanism: "csv-date-format-mismatch",
          task: `Export ISO shipment dates CSV batch ${i}`,
          ruleVersion: "v1",
        });
      }
    });

    const adv2 = reg().curator.pipeline.advancePipeline(false);
    const mech2 = reg().curator.research.ledger.listMechanisms().find((m) => m.canonical === "csv-date-format-mismatch");
    const studyKey2 =
      adv2.scheduled.find((s) => s.startsWith("study:"))?.slice("study:".length) ?? mech2?.activeRound?.studyKey;
    expect(studyKey2).toBeTruthy();
    expect(reg().runtime.byKey(studyKey2!)!.refs[1]).toBe(unrelatedSkill.id);
  });

  it("replay protection judge excludes UserCards on multi-member room & shared project while allowing private single-reader session", async () => {
    await configureLearning();
    const secretPref = "PRIVATE_USERCARD_PREF_NEVER_LEAK_TO_ROOM";
    await seedAdoptedAsset({
      mode: "memory",
      kind: "usercard",
      actor: builder,
      topic: "private-style-pref",
      scope: { kind: "session", id: builder },
      content: JSON.stringify({
        kind: "usercard",
        subject: "owner-style",
        body: secretPref,
        applies: "Private sessions",
      }),
    });
    const proj = await call("project_set", { title: "Shared Proj", sources: [roomId] });

    const runProtectionJudgeCheck = async (label: string, scope: { kind: "room" | "session" | "project"; id: string }, slotRoom: string, slotProject?: string) => {
      const { grantId } = await grantMessage(`Candidate source ${label}`, builder, roomId, slotProject);
      const set = reg().curator.replay.sets.freezeAuto({
        actor: builder,
        room: slotRoom,
        ...(slotProject ? { project: slotProject } : {}),
        cases: [
          { sourceId: `src-${label}`, partition: "source", sample: { family: `f-s-${label}`, task: `Source task ${label}` } },
          { sourceId: `prot-${label}`, partition: "protection", sample: { family: `f-p-${label}`, task: `Protection task ${label}` } },
        ],
      });
      const studyKey = nextKey(`study_${label}`);
      let candId = "";
      rt.store.command(rt.bus, (tx) => {
        reg().curator.replay.sets.bind(tx, set.id, studyKey);
        const v = reg().propose(
          tx,
          "individual",
          { scope, topic: `skill-${label}`, grants: [grantId] } as any,
          "skill",
          JSON.stringify({
            kind: "skill",
            instructions: `Follow ${label} rules.`,
            applies: "Test tasks",
            excludes: "None",
            rules: [{ id: "r1", principle: "Be accurate", except: "None", verify: "Check", stop: "Done" }],
            references: [{ title: "ref", body: "Follow test accuracy rules." }],
          }),
          { study: studyKey },
        );
        candId = v.id;
      });
      // Spy on `research.reviewed`, `registry.supported`, and `admission.assertRequestAllowed` ONLY so we isolate
      // and directly exercise `replay.prepare()`'s `protection` judge `UserCard` privacy boundary across all 3 scopes.
      const spyRev = vi.spyOn(reg().curator.research, "reviewed").mockImplementation((v) => v.id === candId);
      const spySup = vi.spyOn(reg(), "supported").mockImplementation((v) => v.id === candId || v.kind === "usercard");
      const spyAdm = vi.spyOn(reg().admission, "assertRequestAllowed").mockImplementation(() => {});
      try {
        const cand = reg().version(candId)!;
        const route = defaultModelBindings({ codex: false, antigravity: true })!.replay_execution!;
        const ticketHash = (reg().curator.replay as any).digest(cand, set, [], undefined, route, 1, undefined, undefined);
        const ticket = {
          id: cand.id,
          version: cand.id,
          hash: ticketHash,
          set: set.id,
          protections: [],
          route,
          repeats: 1 as const,
          at: new Date().toISOString(),
        };
        rt.store.command(rt.bus, (tx) => {
          rt.store.putRecord(tx, "curator.tickets", ticket.id, ticket);
          (reg().curator.replay as any).tickets.set(ticket.id, ticket);
        });
        const ctx = (reg().curator.replay as any).context(ticket.id);
        const protIndex = set.cases.findIndex((c) => c.partition === "protection");
        const judgeStepIdx = ctx.plan.findIndex((l: any) => l.index === protIndex && l.choice === "forward");
        const baseLane = ctx.plan.find((l: any) => l.index === protIndex && l.choice === "base")!;
        const candLane = ctx.plan.find((l: any) => l.index === protIndex && l.choice === "candidate")!;
        rt.store.command(rt.bus, (tx) => {
          for (const [lane, labelTxt] of [[baseLane, "answer-base"], [candLane, "answer-cand"]] as const) {
            const outKey = fingerprint(["replay/v1", ticket.id, lane]);
            const rec = { answer: { result: labelTxt, basis: "ok" } };
            rt.store.putRecord(tx, "curator.replay", outKey, rec);
            (reg().curator.replay as any).rows.set(outKey, rec);
          }
        });
        const req = (reg().curator.replay as any).request({ ticket: ticket.id, step: judgeStepIdx });
        return reg().curator.replay.prepare(req).prompt;
      } finally {
        spyRev.mockRestore();
        spySup.mockRestore();
        spyAdm.mockRestore();
      }
    };

    const roomPrompt = await runProtectionJudgeCheck("room", { kind: "room", id: roomId }, roomId);
    expect(roomPrompt).not.toContain(secretPref);

    const projectPrompt = await runProtectionJudgeCheck("project", { kind: "project", id: proj.id }, roomId, proj.id);
    expect(projectPrompt).not.toContain(secretPref);

    const sessionPrompt = await runProtectionJudgeCheck("session", { kind: "session", id: builder }, "dm_" + builder);
    expect(sessionPrompt).toContain(secretPref);
  });

  it("honors KEELBAY_MODEL_ROUTES end-to-end, surfaces PUBLIC_MODEL_MATRIX & pendingModelAuthorization, and approves via authorizeOutboundModels", async () => {
    const customRoute = { provider: "antigravity" as const, model: "custom-route-pro", effort: "high" as const };
    process.env.KEELBAY_MODEL_ROUTES = JSON.stringify({
      verify: [customRoute],
      replay_execution: [customRoute],
    });
    expect(configuredRoutes().verify).toEqual([customRoute]);
    expect(configuredRoutes().replay_execution).toEqual([customRoute]);
    expect(isExecutionRoute(customRoute)).toBe(true);
    expect(
      modelPolicy.safeParse({
        dailyCalls: 10,
        perRoot: 5,
        timeoutSeconds: 30,
        bindings: { verify: customRoute, replay_execution: customRoute },
      }).success,
    ).toBe(true);

    reg().runtime.setReadiness({ hosts: { codex: false, antigravity: true }, semantic: { ready: false } });
    const ovBefore = await call("learning_overview");
    expect(ovBefore.modelMatrix).toEqual(PUBLIC_MODEL_MATRIX);
    expect(ovBefore.roleRoutes.verify).toEqual([customRoute]);
    expect(ovBefore.roleRoutes.replay_execution).toEqual([customRoute]);
    expect(ovBefore.readiness.pendingModelAuthorization).toBe(true);
    expect(ovBefore.readiness.recommendedBindings?.verify).toEqual(customRoute);

    await call("learning_configure", {
      expectedRevision: ovBefore.policy.revision,
      enabled: ovBefore.policy.enabled,
      dailySteps: ovBefore.policy.dailySteps,
      idleSeconds: ovBefore.policy.idleSeconds,
      paused: ovBefore.policy.paused,
      authorizeOutboundModels: true,
    });
    const ovAfter = await call("learning_overview");
    expect(ovAfter.readiness.pendingModelAuthorization).toBe(false);
    expect(reg().runtime.policyMeta.modelsSource).toBe("owner");
    expect(ovAfter.policy.models?.bindings?.verify).toEqual(customRoute);
    expect(ovAfter.policy.models?.bindings?.replay_execution).toEqual(customRoute);
    expect(ovAfter.policy.models?.bindings?.learning_study).toBeTruthy();
  });

  it("episode.ts post-await revocation strips revoked outputs BEFORE snippet extraction", async () => {
    rt.modules.close();
    rt.store.close();
    const secretNeedle = "TOP_SECRET_REVOKED_OUTPUT_XYZ987";
    let onRerankHook: (() => Promise<void>) | undefined;
    rt = createRuntime({
      native: () => [],
      plugins: [
        semanticPlugin({
          revision: "async-rev-test",
          rerank: async (_query, texts) => {
            if (onRerankHook) await onRerankHook();
            return texts.map(() => 0.9);
          },
        }),
      ],
    });
    await seedDemoRoom(rt);
    rt.persist();
    await configureLearning({ semantic: true });

    // Seed an adopted room memory backed by `grantId`, supply it genuinely to `builder`, and cite it in deliverable!
    const { version: mem, grantId } = await seedAdoptedAsset({
      mode: "memory",
      kind: "decision",
      actor: builder,
      topic: "confidential-audit-rule",
      scope: { kind: "room", id: roomId },
      content: "Use confidential quarterly ledger adjustments.",
    });
    // Create a Work, supply `mem` scoped directly to its attempt so `resultResources` records `mem.id` on `item.resources`!
    const started = await call("work_start", {
      roomId,
      assignee: builder,
      effect: "local",
      objective: "Audit quarterly disclosure report",
      requiredItems: ["result"],
      idempotencyKey: nextKey("ep_ws"),
    });
    await call("memory_search", { roomId, workId: started.workId, attemptId: started.attemptId, query: "", browse: true }, builder);
    await call(
      "work_submit",
      {
        workId: started.workId,
        attemptId: started.attemptId,
        consumed: [],
        usedResources: [mem.id],
        items: [{ name: "result", text: `Summary containing ${secretNeedle} inside deliverable` }],
        idempotencyKey: nextKey("ep_sub"),
      },
      builder,
    );
    const w = { workId: started.workId };

    // Mid-await during async rerank, owner revokes `grantId` -> `mem.id` loses support -> output becomes unauthorized!
    let revokedMidAwait = false;
    onRerankHook = async () => {
      await call("context_revoke", { grantId });
      revokedMidAwait = true;
    };

    // Use a natural-language query (not an exact identifier) so async semantic rerank executes!
    const res = await call("work_episodes", { roomId, query: "quarterly disclosure audit summary", limit: 10 }, builder);
    expect(revokedMidAwait).toBe(true);
    const ep = (res.episodes ?? []).find((e: any) => e.workId === w.workId);
    expect(ep).toBeTruthy();
    expect(ep.stages.flatMap((s: any) => s.outputs)).toEqual([]);
    expect(ep.snippet ?? "").not.toContain(secretNeedle);
    expect(JSON.stringify(ep)).not.toContain(secretNeedle);
  });

  it("end-to-end wrong_evidence_phase 1-retry recovery via curator_run + tick AND curator_run reviseFrom rebinds ReplaySet without replay_set_spent", async () => {
    await configureLearning();
    const bg = reg().runtime;

    // (a) Real work_start -> work_submit -> context_grant -> curator_preview -> curator_run -> Background.tick()
    // Attempt 1 returns a citation with a wrong `phase` -> real `tick()` fails with `wrong_evidence_phase` ->
    // `bg.canRetryKey(key) === true` -> Attempt 2 via curator_preview + curator_run + tick() receives FORMAT REPAIR
    // and commits `curator.loss` assessment cleanly!
    const w = await createAndDeliverWork({
      objective: "Compute invoice checksum for order K9",
      assignee: builder,
      output: "99.00 dollars without checksum",
    });
    const { grantId: fbGrant } = await grantMessage(
      "Standing rule: always verify checksums and report integer cents.",
      builder,
    );

    let assessCalls = 0;
    let sawFormatRepairOnAttempt2 = false;
    let studyCalls = 0;
    let sawRevisionFeedbackOnRound1 = false;
    (bg as any).execute = async ({ route, prompt, authorize }: any) => {
      authorize("acct_we1");
      const session = `we1_${++seq}`;
      if (prompt.includes("Audit a completed task")) {
        assessCalls++;
        const payloadLine = prompt.split("\n").find((l: string) => l.startsWith('{"records":'))!;
        const parsed = JSON.parse(payloadLine);
        const outRec = parsed.records.find((r: any) => r.phase.includes("/output/"))!;
        if (assessCalls === 1) {
          return {
            ...route,
            session,
            turn: "t1",
            text: JSON.stringify({
              hard: 2,
              align: 0,
              eff: 0,
              proc: 0,
              cause: "practice",
              mechanism: "checksum-cents-rule",
              finding: "Missing checksum verification and integer cents format.",
              first: { ref: outRec.ref, phase: "attempt-1/input/wrong-phase", quote: outRec.text.slice(0, 12) },
              counterevidence: [],
            }),
            usage: { input: 20, output: 10 },
          };
        }
        if (prompt.includes("FORMAT REPAIR") && prompt.includes("wrong_evidence_phase")) {
          sawFormatRepairOnAttempt2 = true;
        }
        return {
          ...route,
          session,
          turn: "t1",
          text: JSON.stringify({
            hard: 2,
            align: 0,
            eff: 0,
            proc: 0,
            cause: "practice",
            mechanism: "checksum-cents-rule",
            finding: "Missing checksum verification and integer cents format.",
            first: { ref: outRec.ref, phase: outRec.phase, quote: outRec.text.slice(0, 12) },
            counterevidence: [],
          }),
          usage: { input: 20, output: 10 },
        };
      }
      if (prompt.includes("Independently reconstruct what happened")) {
        studyCalls++;
        if (studyCalls === 2 && prompt.includes("REVISION REQUIRED") && prompt.includes("Must verify checksum before converting to cents")) {
          sawRevisionFeedbackOnRound1 = true;
        }
        const parsed = JSON.parse(prompt.split("\n").at(-1)!);
        const outRec = parsed.records.find((r: any) => r.phase.includes("/output/"))!;
        return {
          ...route,
          session,
          turn: "t1",
          text: JSON.stringify({
            outcome: "propose",
            title: `Invoice checksum & cents skill r${studyCalls}`,
            change: "local",
            alternatives: [
              { explanation: "Missing standing procedure", test: "Re-run with explicit rule", support: { ref: outRec.ref, phase: outRec.phase, quote: outRec.text.slice(0, 10) } },
              { explanation: "Transient slip", test: "Repeat same task", support: { ref: outRec.ref, phase: outRec.phase, quote: outRec.text.slice(0, 10) } },
            ],
            why: `Round ${studyCalls}: enforce standing checksum verification and integer cents formatting.`,
            predicts: "Outputs verified checksum and integer cents.",
            boundary: "Non-invoice prose.",
            method: {
              kind: "skill",
              instructions: studyCalls === 1
                ? "Report invoice totals in integer cents."
                : "Verify invoice checksum first, then report totals strictly in integer cents.",
              applies: "Invoice billing calculations",
              excludes: "Unrelated prose",
              rules: [
                {
                  id: "checksum-cents",
                  principle: studyCalls === 1
                    ? "Return integer cents."
                    : "Verify checksum before returning integer cents.",
                  except: "Explicit dollar-display requests",
                  verify: "Confirm checksum match and integer-only cents.",
                  stop: "Report checksum mismatch if invalid.",
                },
              ],
              references: [{ title: "Billing Format", body: "Always verify checksums before converting totals to integer cents." }],
            },
          }),
          usage: { input: 35, output: 20 },
        };
      }
      if (prompt.includes("Check this proposal against the actual evidence")) {
        const parsed = JSON.parse(prompt.split("\n").at(-1)!);
        const outRec = parsed.records.find((r: any) => r.phase.includes("/output/"))!;
        return {
          ...route,
          session,
          turn: "t1",
          text: JSON.stringify({
            decision: "reject",
            reason: "Must verify checksum before converting to cents.",
            support: { ref: outRec.ref, phase: outRec.phase, quote: outRec.text.slice(0, 10) },
            unrelated: false,
            permissionRisk: false,
            unsupported: false,
            duplicatesUserCard: false,
          }),
          usage: { input: 15, output: 8 },
        };
      }
      throw new Error("unexpected prompt: " + prompt.slice(0, 80));
    };

    const assessIntent = {
      operation: "assess",
      trigger: "feedback",
      workId: w.workId,
      attemptId: w.attemptId,
      grants: [fbGrant],
    } as const;
    const assessPrev1 = await call("curator_preview", { intent: assessIntent });
    const assessJob1 = await call("curator_run", { intent: assessIntent, preview: assessPrev1.preview, immediate: true });
    rt.modules.lastForeground = 0;
    await rt.modules.tick();
    const afterAttempt1 = await waitForJob(assessJob1.id, ["failed", "finished"]);
    expect(afterAttempt1?.state).toBe("failed");
    expect(afterAttempt1?.reason).toBe("model_result_rejected");
    expect(afterAttempt1?.rejection).toBe("wrong_evidence_phase");
    expect(reg().curator.research.getReading(assessPrev1.key)).toBeUndefined();
    expect(bg.canRetryKey(assessPrev1.key)).toBe(true);
    expect(bg.retryStatus(assessPrev1.key)).toMatchObject({ retryable: true, attempts: 1, maxAttempts: 2 });

    // Real attempt 2 via curator_preview + curator_run + tick() recovers & commits `curator.loss` cleanly!
    const assessPrev2 = await call("curator_preview", { intent: assessIntent });
    const assessJob2 = await call("curator_run", { intent: assessIntent, preview: assessPrev2.preview, immediate: true });
    expect(assessJob2.id).not.toBe(assessJob1.id);
    rt.modules.lastForeground = 0;
    await rt.modules.tick();
    const afterAttempt2 = await waitForJob(assessJob2.id, ["finished", "failed"]);
    expect(afterAttempt2?.state).toBe("finished");
    expect(sawFormatRepairOnAttempt2).toBe(true);
    const committedLoss = reg().curator.research.getReading(assessPrev1.key);
    expect(committedLoss).toBeTruthy();
    expect(committedLoss?.decision.cause).toBe("practice");
    expect(committedLoss?.decision.mechanism).toBe("checksum-cents-rule");

    // (b) Real end-to-end `keelbay_curator_run({ intent: { operation: "study", reviseFrom, reviseRound: 1, ... } })`
    // after a real review rejection: verifies `curator.ts:98` passes `priorStudy` to `replay.sets.bind()` cleanly
    // without throwing `replay_set_spent`!
    const permit = async (hexChar: string) =>
      (await grantMessage(`keelbay.replay/1 ${hexChar.repeat(32)}`, builder)).grantId;
    const set = await call("replay_reserve", {
      cases: [
        { grant: await permit("a"), partition: "source", sample: { family: "we1-src", task: "Compute invoice checksum for order K9" } },
        { grant: await permit("b"), partition: "unseen", sample: { family: "we1-uns", task: "Compute invoice checksum for unseen order M4" } },
        { grant: await permit("c"), partition: "protection", sample: { family: "we1-prot", task: "Format plain greeting banner for release" } },
      ],
    });

    // Round 0 study -> produces candidate v1
    const study0Intent = { operation: "study", assessments: [assessPrev1.key], set: set.id } as const;
    const study0Prev = await call("curator_preview", { intent: study0Intent });
    const study0Job = await call("curator_run", { intent: study0Intent, preview: study0Prev.preview, immediate: true });
    rt.modules.lastForeground = 0;
    await rt.modules.tick();
    expect((await waitForJob(study0Job.id, ["finished", "failed"]))?.state).toBe("finished");
    const draft0 = reg().curator.research.getDraft(study0Prev.key);
    expect(draft0?.version).toBeTruthy();
    const v1Id = draft0!.version!;

    // Independent review rejects v1
    const revIntent = { operation: "review", version: v1Id } as const;
    const revPrev = await call("curator_preview", { intent: revIntent });
    const revJob = await call("curator_run", { intent: revIntent, preview: revPrev.preview, immediate: true });
    rt.modules.lastForeground = 0;
    await rt.modules.tick();
    expect((await waitForJob(revJob.id, ["finished", "failed"]))?.state).toBe("finished");
    expect(reg().curator.research.getReview(v1Id)?.result.decision).toBe("reject");

    // Negative control: an unrelated study WITHOUT `reviseFrom` trying to reuse the bound set MUST still throw `replay_set_spent`!
    await expect(
      call("curator_preview", { intent: { operation: "study", assessments: [assessPrev1.key], set: set.id, joint: true } }),
    ).rejects.toThrow("replay_set_spent");

    // Revision round 1 via real `keelbay_curator_preview` + `keelbay_curator_run` with `reviseFrom` + `reviseRound: 1`
    const study1Intent = {
      operation: "study",
      assessments: [assessPrev1.key],
      set: set.id,
      reviseFrom: v1Id,
      reviseRound: 1,
    } as const;
    const study1Prev = await call("curator_preview", { intent: study1Intent });
    const study1Job = await call("curator_run", { intent: study1Intent, preview: study1Prev.preview, immediate: true });
    rt.modules.lastForeground = 0;
    await rt.modules.tick();
    expect((await waitForJob(study1Job.id, ["finished", "failed"]))?.state).toBe("finished");
    expect(sawRevisionFeedbackOnRound1).toBe(true);
    const draft1 = reg().curator.research.getDraft(study1Prev.key);
    expect(draft1?.version).toBeTruthy();
    expect(draft1?.version).not.toBe(v1Id);
    expect(reg().curator.replay.sets.get(set.id).study).toBe(study1Prev.key);
  });

  it("enforces Team hard constraints non-overridably in BOTH keelbay_team_preview AND keelbay_replay_begin (plus rsi-pipeline revision feedback) and compiles all 6 multi-dimensional combinations cleanly", async () => {
    await configureLearning();
    await calibrateAll();

    // Prepare 2 real artifact inputs for live `keelbay_team_preview` tests
    const art0 = storeArtifact(rt, { conversationId: roomId, content: Buffer.from("shard-0-data", "utf8"), name: "shard0.txt", mime: "text/plain" });
    const m0 = await postUser("Attach shard0", roomId, { artifactIds: [art0.id] });
    const art1 = storeArtifact(rt, { conversationId: roomId, content: Buffer.from("shard-1-data", "utf8"), name: "shard1.txt", mime: "text/plain" });
    const m1 = await postUser("Attach shard1", roomId, { artifactIds: [art1.id] });
    const oneInput = [{ messageId: m0.id, revision: m0.revision, artifactId: art0.id }];
    const twoInputs = [...oneInput, { messageId: m1.id, revision: m1.revision, artifactId: art1.id }];

    // Helper: produce a real studied & independently-reviewed Team candidate via curator_run(assess -> study -> review)
    const buildReviewedTeamCandidate = async (opts: {
      tag: string;
      contracts: Contract[];
      replayCases: {
        partition: "source" | "unseen" | "protection";
        family: string;
        task: string;
        files: { ref: string; text: string }[];
        facts: Record<string, string>;
        access: Record<string, number[]>;
        constraints?: { requireIndependentReview?: boolean; serialDependency?: boolean };
      }[];
    }) => {
      const srcCase = opts.replayCases.find((c) => c.partition === "source")!;
      const w = await createAndDeliverWork({
        objective: srcCase.task,
        assignee: reviewer,
        output: `output-${opts.tag}`,
        files: srcCase.files.map((f) => ({ name: f.ref, text: f.text })),
      });
      const { grantId: fbGrant } = await grantMessage(`Improve team policy for ${opts.tag}`, reviewer);
      (reg().runtime as any).execute = async ({ route, prompt, authorize }: any) => {
        authorize("acct_p03");
        const session = `p03_${++seq}`;
        if (prompt.includes("Audit a completed task")) {
          const parsed = JSON.parse(prompt.split("\n").at(-1)!);
          const outRec = parsed.records.find((r: any) => r.phase.includes("/output/"))!;
          return {
            ...route,
            session,
            turn: "t1",
            text: JSON.stringify({
              hard: 2, align: 0, eff: 0, proc: 0, cause: "team", mechanism: `mech-${opts.tag}`,
              finding: `Team defect ${opts.tag}`,
              first: { ref: outRec.ref, phase: outRec.phase, quote: outRec.text.slice(0, 10) },
              counterevidence: [],
            }),
            usage: { input: 20, output: 10 },
          };
        }
        if (prompt.includes("Independently reconstruct what happened")) {
          const parsed = JSON.parse(prompt.split("\n").at(-1)!);
          const outRec = parsed.records.find((r: any) => r.phase.includes("/output/"))!;
          return {
            ...route,
            session,
            turn: "t1",
            text: JSON.stringify({
              outcome: "propose",
              title: `team-policy-${opts.tag}`,
              change: "local",
              alternatives: [
                { explanation: "Routing mismatch", test: "Check mode", support: { ref: outRec.ref, phase: outRec.phase, quote: outRec.text.slice(0, 8) } },
                { explanation: "Noise", test: "Repeat", support: { ref: outRec.ref, phase: outRec.phase, quote: outRec.text.slice(0, 8) } },
              ],
              why: `Policy for ${opts.tag}`,
              predicts: "Deterministic routing.",
              boundary: "Non-team tasks.",
              method: { members: [builder, lead], contracts: opts.contracts },
            }),
            usage: { input: 30, output: 15 },
          };
        }
        if (prompt.includes("Check this proposal against the actual evidence")) {
          const parsed = JSON.parse(prompt.split("\n").at(-1)!);
          const outRec = parsed.records.find((r: any) => r.phase.includes("/output/"))!;
          return {
            ...route,
            session,
            turn: "t1",
            text: JSON.stringify({
              decision: "pass",
              reason: "Evidence matches",
              support: { ref: outRec.ref, phase: outRec.phase, quote: outRec.text.slice(0, 8) },
              unrelated: false, permissionRisk: false, unsupported: false, duplicatesUserCard: false,
            }),
            usage: { input: 15, output: 8 },
          };
        }
        throw new Error("unexpected prompt: " + prompt.slice(0, 80));
      };

      const assessIntent = {
        operation: "assess", trigger: "feedback", team: { members: [builder, lead] },
        workId: w.workId, attemptId: w.attemptId, grants: [fbGrant],
      } as const;
      const aPrev = await call("curator_preview", { intent: assessIntent });
      const aJob = await call("curator_run", { intent: assessIntent, preview: aPrev.preview, immediate: true });
      rt.modules.lastForeground = 0;
      reg().runtime.tick();
      expect((await waitForJob(aJob.id, ["finished", "failed"]))?.state).toBe("finished");

      const set = reg().curator.replay.sets.freezeAuto({
        actor: reviewer,
        room: roomId,
        cases: opts.replayCases.map((c, idx) => ({
          sourceId: idx === 0 ? `work:${w.workId}:0` : `p03:${opts.tag}:${idx}`,
          partition: c.partition,
          sample: {
            family: c.family,
            task: c.task,
            files: c.files,
            team: {
              facts: c.facts,
              members: [builder, lead],
              access: c.access,
              ...(c.constraints ? { constraints: c.constraints } : {}),
            },
          },
        })),
      });

      const sIntent = { operation: "study", assessments: [aPrev.key], set: set.id } as const;
      const sPrev = await call("curator_preview", { intent: sIntent });
      const sJob = await call("curator_run", { intent: sIntent, preview: sPrev.preview, immediate: true });
      rt.modules.lastForeground = 0;
      reg().runtime.tick();
      expect((await waitForJob(sJob.id, ["finished", "failed"]))?.state).toBe("finished");
      const versionId = reg().curator.research.getDraft(sPrev.key)!.version!;

      const rIntent = { operation: "review", version: versionId } as const;
      const rPrev = await call("curator_preview", { intent: rIntent });
      const rJob = await call("curator_run", { intent: rIntent, preview: rPrev.preview, immediate: true });
      rt.modules.lastForeground = 0;
      reg().runtime.tick();
      expect((await waitForJob(rJob.id, ["finished", "failed"]))?.state).toBe("finished");

      return { version: reg().version(versionId)!, set, studyKey: sPrev.key };
    };

    // 1) Single-fact `{ fileAccess: "single" } -> solo/self` MUST be rejected with `independent_review_required`
    //    on `{ fileAccess: "single", reviewRequirement: "independent" }` in BOTH `keelbay_team_preview` AND `keelbay_replay_begin`!
    const soloContracts = [
      makeContract({ when: { fileAccess: "single" }, mode: "solo", review: "self", primary: builder }),
    ];
    const adoptedSolo = await adoptTeamPolicy({ topic: "p03-solo-broad", contracts: soloContracts });
    await expect(
      call("team_preview", {
        version: adoptedSolo.id,
        objective: "Single file task requiring independent review",
        facts: { fileAccess: "single", reviewRequirement: "independent" },
        autoDispatch: false,
        inputs: oneInput,
      }),
    ).rejects.toThrow("independent_review_required");
    // Same policy on `reviewRequirement: "blind"` MUST fail with `blind_review_required`!
    await expect(
      call("team_preview", {
        version: adoptedSolo.id,
        objective: "Single file task requiring blind review",
        facts: { fileAccess: "single", reviewRequirement: "blind" },
        autoDispatch: false,
        inputs: oneInput,
      }),
    ).rejects.toThrow("blind_review_required");

    const soloStudy = await buildReviewedTeamCandidate({
      tag: "solo-indep",
      contracts: soloContracts,
      replayCases: [
        {
          partition: "source",
          family: "p03-solo-src",
          task: "Audit single ledger file with independent review",
          files: [{ ref: "ledger.txt", text: "solo-indep-0" }],
          facts: { fileAccess: "single", dependency: "independent", reviewRequirement: "independent" },
          access: { [builder]: [0], [lead]: [0], [reviewer]: [0] },
        },
        {
          partition: "protection",
          family: "p03-solo-prot",
          task: "Quick single file self check",
          files: [{ ref: "quick.txt", text: "solo-prot-0" }],
          facts: { fileAccess: "single", dependency: "independent", reviewRequirement: "self" },
          access: { [builder]: [0], [lead]: [0], [reviewer]: [0] },
        },
      ],
    });
    await expect(
      call("replay_begin", { version: soloStudy.version.id, hash: soloStudy.version.hash, set: soloStudy.set.id }),
    ).rejects.toThrow("independent_review_required");

    // Also verify `rsi-pipeline` Step 4 catches `independent_review_required` cleanly and records revision feedback!
    reg().curator.pipeline.advancePipeline(true);
    const soloDraftAfter = reg().curator.research.getDraft(soloStudy.studyKey);
    expect(soloDraftAfter?.replayFailure?.code).toBe("independent_review_required");
    expect(soloDraftAfter?.replayFailure?.reason).toContain("independent_review_required");
    // Stop the auto-scheduled revision job so it doesn't interfere with later steps in this test
    for (const j of reg().runtime.activeJobs()) reg().runtime.stop(j.id);

    // 1b) Also verify `sample.team.constraints.requireIndependentReview === true` rejects `solo/self` in `keelbay_replay_begin`!
    const soloConstraintStudy = await buildReviewedTeamCandidate({
      tag: "solo-constraint-only",
      contracts: soloContracts,
      replayCases: [
        {
          partition: "source",
          family: "p03-solo-c-src",
          task: "Audit single file where sample constraints require independent review",
          files: [{ ref: "cledger.txt", text: "solo-c-0" }],
          facts: { fileAccess: "single" },
          constraints: { requireIndependentReview: true },
          access: { [builder]: [0], [lead]: [0], [reviewer]: [0] },
        },
        {
          partition: "protection",
          family: "p03-solo-c-prot",
          task: "Single file self control",
          files: [{ ref: "cquick.txt", text: "solo-c-1" }],
          facts: { fileAccess: "single", reviewRequirement: "self" },
          access: { [builder]: [0], [lead]: [0], [reviewer]: [0] },
        },
      ],
    });
    await expect(
      call("replay_begin", { version: soloConstraintStudy.version.id, hash: soloConstraintStudy.version.hash, set: soloConstraintStudy.set.id }),
    ).rejects.toThrow("independent_review_required");

    // 2) Single-fact `{ fileAccess: "partitioned" } -> parallel` MUST be rejected with `serial_dependency_required`
    //    on `{ fileAccess: "partitioned", dependency: "serial", reviewRequirement: "independent" }` in BOTH `keelbay_team_preview` AND `keelbay_replay_begin`!
    const parallelContracts = [
      makeContract({
        when: { fileAccess: "partitioned" },
        mode: "parallel",
        review: "independent",
        primary: builder,
        originals: { [builder]: [0], [lead]: [1], [reviewer]: [0, 1] },
      }),
    ];
    const adoptedParallel = await adoptTeamPolicy({ topic: "p03-parallel-broad", contracts: parallelContracts });
    await expect(
      call("team_preview", {
        version: adoptedParallel.id,
        objective: "Partitioned task with serial dependency",
        facts: { fileAccess: "partitioned", dependency: "serial", reviewRequirement: "independent" },
        autoDispatch: false,
        inputs: twoInputs,
      }),
    ).rejects.toThrow("serial_dependency_required");

    const parallelStudy = await buildReviewedTeamCandidate({
      tag: "parallel-serial",
      contracts: parallelContracts,
      replayCases: [
        {
          partition: "source",
          family: "p03-par-src",
          task: "Compute stage 1 shard then dependent stage 2 shard",
          files: [{ ref: "s0.csv", text: "a=1" }, { ref: "s1.csv", text: "b=2" }],
          facts: { fileAccess: "partitioned", dependency: "serial", reviewRequirement: "independent" },
          access: { [builder]: [0], [lead]: [1], [reviewer]: [0, 1] },
        },
        {
          partition: "protection",
          family: "p03-par-prot",
          task: "Compute independent partitioned shards",
          files: [{ ref: "p0.csv", text: "x=1" }, { ref: "p1.csv", text: "y=2" }],
          facts: { fileAccess: "partitioned", dependency: "independent", reviewRequirement: "independent" },
          access: { [builder]: [0], [lead]: [1], [reviewer]: [0, 1] },
        },
      ],
    });
    await expect(
      call("replay_begin", { version: parallelStudy.version.id, hash: parallelStudy.version.hash, set: parallelStudy.set.id }),
    ).rejects.toThrow("serial_dependency_required");

    // 3) Multi-dimensional policy over `(fileAccess, dependency, reviewRequirement)` covering ALL 6 combinations
    //    compiles & passes BOTH `keelbay_team_preview` AND `keelbay_replay_begin` cleanly!
    const sixCombos = [
      {
        facts: { fileAccess: "single", dependency: "independent", reviewRequirement: "self" },
        mode: "solo" as const,
        review: "self" as const,
        inputs: oneInput,
        files: [{ ref: "c1.txt", text: "single-self" }],
        access: { [builder]: [0], [lead]: [0], [reviewer]: [0] },
        originals: undefined,
      },
      {
        facts: { fileAccess: "single", dependency: "independent", reviewRequirement: "independent" },
        mode: "compare" as const,
        review: "independent" as const,
        inputs: oneInput,
        files: [{ ref: "c2.txt", text: "single-indep" }],
        access: { [builder]: [0], [lead]: [0], [reviewer]: [0] },
        originals: { [builder]: [0], [lead]: [0], [reviewer]: [0] },
      },
      {
        facts: { fileAccess: "shared", dependency: "independent", reviewRequirement: "self" },
        mode: "solo" as const,
        review: "self" as const,
        inputs: twoInputs,
        files: [{ ref: "c3a.txt", text: "shared-self-a" }, { ref: "c3b.txt", text: "shared-self-b" }],
        access: { [builder]: [0, 1], [lead]: [0, 1], [reviewer]: [0, 1] },
        originals: undefined,
      },
      {
        facts: { fileAccess: "shared", dependency: "independent", reviewRequirement: "independent" },
        mode: "compare" as const,
        review: "independent" as const,
        inputs: twoInputs,
        files: [{ ref: "c4a.txt", text: "shared-indep-a" }, { ref: "c4b.txt", text: "shared-indep-b" }],
        access: { [builder]: [0, 1], [lead]: [0, 1], [reviewer]: [0, 1] },
        originals: { [builder]: [0, 1], [lead]: [0, 1], [reviewer]: [0, 1] },
      },
      {
        facts: { fileAccess: "partitioned", dependency: "independent", reviewRequirement: "independent" },
        mode: "parallel" as const,
        review: "independent" as const,
        inputs: twoInputs,
        files: [{ ref: "c5a.txt", text: "part-par-a" }, { ref: "c5b.txt", text: "part-par-b" }],
        access: { [builder]: [0], [lead]: [1], [reviewer]: [0, 1] },
        originals: { [builder]: [0], [lead]: [1], [reviewer]: [0, 1] },
      },
      {
        facts: { fileAccess: "partitioned", dependency: "serial", reviewRequirement: "independent" },
        mode: "serial" as const,
        review: "independent" as const,
        inputs: twoInputs,
        files: [{ ref: "c6a.txt", text: "part-ser-a" }, { ref: "c6b.txt", text: "part-ser-b" }],
        access: { [builder]: [0], [lead]: [1], [reviewer]: [0, 1] },
        originals: { [builder]: [0], [lead]: [1], [reviewer]: [0, 1] },
      },
    ];
    const sixContracts = sixCombos.map((c) =>
      makeContract({
        when: c.facts,
        mode: c.mode,
        review: c.review,
        primary: builder,
        ...(c.originals ? { originals: c.originals } : {}),
      }),
    );

    // Adopt the 6-combination policy via real `team_propose` + planning evaluation covering all 6 contracts, then verify `keelbay_team_preview` for ALL 6!
    const { grantId: gSix } = await grantMessage("Adopt 6-combo multi-dimensional team policy", reviewer);
    const sixProp = await call("team_propose", {
      scope: { kind: "room", id: roomId },
      topic: "p03-six-combo-policy",
      grants: [gSix],
      policy: { members: [builder, lead], contracts: sixContracts },
    });
    const sixEvalGrants: string[] = [];
    for (const [idx, c] of sixCombos.entries()) {
      sixEvalGrants.push(
        (
          await grantMessage(
            JSON.stringify({
              objective: `Six-combo eval case ${idx}`,
              facts: c.facts,
              protected: idx === 0,
              members: [builder, lead],
              expectedPlan: { mode: c.mode, review: c.review, primary: builder },
            }),
            reviewer,
          )
        ).grantId,
      );
    }
    await call("team_evaluate", { version: sixProp.id, hash: sixProp.hash, grants: sixEvalGrants });
    for (let i = 0; i < 8; i++) {
      rt.modules.lastForeground = 0;
      await rt.modules.tick();
    }
    const sixOv = (await call("learning_overview")).versions.find((v: any) => v.id === sixProp.id)!;
    await call("asset_decide", {
      assetId: sixOv.assetId, expectedRevision: sixOv.revision, version: sixOv.id, hash: sixOv.hash,
      action: "adopt", reason: "All 6 combinations qualified",
    });

    for (const [idx, c] of sixCombos.entries()) {
      const pv = await call("team_preview", {
        version: sixProp.id,
        objective: `Live preview combo ${idx}`,
        facts: c.facts,
        autoDispatch: false,
        inputs: c.inputs,
      });
      expect(pv.mode).toBe(c.mode);
      expect(pv.contract.review).toBe(c.review);
    }

    // Also verify ALL 6 combinations pass `keelbay_replay_begin` cleanly (including cold-start baseline arm with serial sample)!
    const sixStudy = await buildReviewedTeamCandidate({
      tag: "six-combos",
      contracts: sixContracts,
      replayCases: sixCombos.map((c, idx) => ({
        partition: idx === 0 ? "source" : idx < 3 ? "unseen" : "protection",
        family: `p03-six-fam-${idx}`,
        task: `Multi-dimensional replay case ${idx} (${c.mode})`,
        files: c.files,
        facts: c.facts,
        access: c.access,
      })),
    });
    const ticket = await call("replay_begin", {
      version: sixStudy.version.id,
      hash: sixStudy.version.hash,
      set: sixStudy.set.id,
    });
    expect(ticket.id).toBe(sixStudy.version.id);
    expect(ticket.set).toBe(sixStudy.set.id);
  }, 60_000);
});
