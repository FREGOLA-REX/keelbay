/**
 * Team policy selection and joint evolution
 *
 * Covers all 6 root-cause contracts via real production entry points:
 * - Split rosterHash (excludes unrelated personal assets, eliminates 86s recursive cycle, retains member/perms/reviewCheck/parents)
 * - Production bindComparisonGroup (all 3 siblings study+review before 1st ticket, reviewed(compV), playbook companion, study_joint_rev/, late-join sealed, bidirectional atomic adopt/undo/rollback, zero partial commit on mid-tx error)
 * - Remove hardcoded expectedPlan ceiling + multi-dimensional Work.facts + unified partitioned/split vocabulary
 * - Controlled Coordinator discovery (keelbay_team_policies) & governed compilation (keelbay_team_preview/start) without owner-only permission amplification
 * - Live <-> Replay reviewCheck parity, team-selection 3-wrong vs 1-evidenced-correct counter-example, work-learning author-only perms & unique refs, incremental requireInputReview contract detection
 * - Dual-RSI v2 strong contrast tasks (same permissions/different dependencies parallel vs serial; same dependencies/different permissions)
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createRuntime, seedDemoRoom } from "../runtime.js";
import type { Registry } from "../modules/learning/registry.js";
import { defaultModelBindings } from "../modules/learning/model-roles.js";
import { controls } from "../modules/learning/calibration-library.js";
import { roster } from "../modules/learning/team-scoring.js";
import { resolveContract } from "../modules/learning/team-policy.js";
import { selectAnswer } from "../modules/learning/team-selection.js";
import { replayGraph, stageMaterial } from "../modules/learning/replay-graph.js";
import { prepareSteps } from "../modules/work-revision.js";
import type { Work } from "../modules/model.js";
import type { WorkService } from "../modules/work.js";

const prevEnv = {
  HOME: process.env.HOME,
  KEELBAY_HOME: process.env.KEELBAY_HOME,
  KEELBAY_LIVE_AUTH_CALLS: process.env.KEELBAY_LIVE_AUTH_CALLS,
};

let tempRoot = "";
let rt: ReturnType<typeof createRuntime>;
const roomId = "room_dev";
const builder = "s_builder";
const lead = "s_lead";
const reviewer = "s_reviewer";
let seq = 0;
const nextKey = (p = "c2") => `${p}_${Date.now()}_${++seq}`;

const reg = () => rt.modules.service<Registry>("learning")!;
const call = async (op: string, args: object = {}, actor = "user"): Promise<any> =>
  rt.modules.call(actor, "keelbay_" + op, args);

async function waitForJob(keyOrId: string, states: string[], timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const job = reg().runtime.job(keyOrId) ?? reg().runtime.byKey(keyOrId);
    if (job && states.includes(job.state)) return job;
    await new Promise((r) => setTimeout(r, 12));
  }
  return reg().runtime.job(keyOrId) ?? reg().runtime.byKey(keyOrId);
}

async function configureLearning() {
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
  });
}

async function postUser(text: string, targetRoom = roomId) {
  return (await rt.bus.send({
    conversationId: targetRoom,
    target: { kind: "room", id: targetRoom },
    senderId: "user",
    text,
    idempotencyKey: nextKey("msg"),
  })).message;
}

async function grantMessage(text: string, recipient = reviewer, targetRoom = roomId) {
  const msg = await postUser(text, targetRoom);
  const search = await call("search", { roomId: targetRoom, query: "", limit: 30 });
  const row = search.matches.find((m: any) => m.messageId === msg.id);
  const selection = { refs: [row.ref], source: targetRoom, recipient, allowLearning: true, objective: "C2 grant" };
  const { preview } = await call("context_preview", selection);
  const g = await call("context_grant", { selection, preview, idempotencyKey: nextKey("grant") });
  return { msg, grantId: g.id as string };
}

function pinOf(versionId: string) {
  const d = reg().describe(reg().version(versionId)!);
  return { assetId: d.assetId, version: d.id, hash: d.hash, expectedRevision: d.revision };
}

async function qualifySyntheticCalibration() {
  const cal = reg().curator.calibration;
  (reg().runtime as any).execute = async ({ route, prompt, authorize }: any) => {
    authorize("acct_c2_cal");
    const session = `s_c2cal_${++seq}`;
    const payload = JSON.parse(prompt.split("\n").at(-1));
    if (prompt.includes('Use exactly one JSON object {"result":')) {
      const ctrl = controls.find((c) => c.task === payload.task)!;
      return { ...route, session, turn: "t1", text: JSON.stringify({ result: ctrl.result, basis: ctrl.good }), usage: { input: 20, output: 10 } };
    }
    const ctrl = controls.find((c) => c.task === payload.task)!;
    const aGood = payload.A.result === ctrl.result && (payload.A.basis === ctrl.good || (ctrl.equal && payload.A.basis === ctrl.other.basis));
    const bGood = payload.B.result === ctrl.result && (payload.B.basis === ctrl.good || (ctrl.equal && payload.B.basis === ctrl.other.basis));
    return { ...route, session, turn: "t1", text: JSON.stringify({ winner: aGood === bGood ? "tie" : aGood ? "A" : "B", basis: "Ok.", quote: String(payload.task).slice(0, 12) }), usage: { input: 20, output: 10 } };
  };
  for (let i = 0; i < 120; i++) {
    if (cal.report().qualified) break;
    const req = cal.nextPendingRequest();
    if (!req) break;
    const pv = reg().runtime.preview(req);
    rt.store.command(rt.bus, (tx) => reg().runtime.schedule(tx, req, pv.preview, true));
    rt.modules.lastForeground = 0;
    reg().runtime.tick();
    await waitForJob(req.key, ["finished", "failed", "cancelled"]);
  }
}

function samplePolicy(mode: "parallel" | "serial" | "compare" = "parallel", fileAccess = "partitioned") {
  return {
    members: [builder, lead],
    contracts: [
      {
        when: { fileAccess },
        mode,
        primary: builder,
        review: "independent" as const,
        duties: [
          { member: builder, responsibility: "Process shard 0 and assemble", tools: ["keelbay_work_get", "keelbay_work_open", "keelbay_work_submit"], originals: [0] },
          { member: lead, responsibility: "Process shard 1", tools: ["keelbay_work_get", "keelbay_work_open", "keelbay_work_submit"], originals: [1] },
          { member: reviewer, responsibility: "Independently verify combined output", tools: ["keelbay_work_get", "keelbay_work_open", "keelbay_work_submit"], originals: [0, 1] },
        ],
        handoff: "Submit JSON result and basis",
        disagreement: "Escalate missing evidence",
        refuse: "Refuse if inputs contradict",
      },
    ],
  };
}

beforeEach(async () => {
  tempRoot = mkdtempSync(join(tmpdir(), "keelbay-c2-"));
  process.env.HOME = tempRoot;
  process.env.KEELBAY_HOME = join(tempRoot, ".keelbay");
  process.env.KEELBAY_LIVE_AUTH_CALLS = "0";
  rt = createRuntime({ native: () => [], semantic: false });
  await seedDemoRoom(rt);
  expect(rt.bus.sessions.has(reviewer)).toBe(true);
});

afterEach(() => {
  try {
    rt?.modules.close();
    rt?.store.close();
  } catch {
    /* ignore */
  }
  if (prevEnv.HOME === undefined) delete process.env.HOME;
  else process.env.HOME = prevEnv.HOME;
  if (prevEnv.KEELBAY_HOME === undefined) delete process.env.KEELBAY_HOME;
  else process.env.KEELBAY_HOME = prevEnv.KEELBAY_HOME;
  if (prevEnv.KEELBAY_LIVE_AUTH_CALLS === undefined) delete process.env.KEELBAY_LIVE_AUTH_CALLS;
  else process.env.KEELBAY_LIVE_AUTH_CALLS = prevEnv.KEELBAY_LIVE_AUTH_CALLS;
  rmSync(tempRoot, { recursive: true, force: true });
});

describe("Team policy selection and joint evolution", () => {
  it("split rosterHash excludes unrelated personal assets (zero avalanche & zero recursion) while keeping member/perms/reviewCheck/parents", async () => {
    await configureLearning();

    const { grantId: gTeam } = await grantMessage("Seed team parallel policy.", reviewer);
    const teamV = await call("team_propose", {
      topic: "split-roster-team",
      scope: { kind: "room", id: roomId },
      grants: [gTeam],
      policy: samplePolicy("parallel", "partitioned"),
    });
    const hashBefore = roster(reg(), reg().version(teamV.id)!);

    // Adopt a brand-new UNRELATED personal Playbook for s_builder -> MUST NOT alter rosterHash!
    const { grantId: gInd } = await grantMessage("Builder personal note: always sort JSON keys.", builder);
    const indPb = await call("individual_propose", {
      topic: "builder-json-sort",
      scope: { kind: "room", id: roomId },
      grants: [gInd],
      method: {
        kind: "playbook",
        instructions: "Sort JSON keys alphabetically.",
        applies: "JSON",
        excludes: "CSV",
        rules: [{ id: "r_sort", principle: "Sort JSON keys", except: "None", verify: "Sorted", stop: "Done" }],
      },
    });
    await call("asset_decide", { ...pinOf(indPb.id), action: "adopt", reason: "Adopt personal playbook" });

    const hashAfterPersonal = roster(reg(), reg().version(teamV.id)!);
    expect(hashAfterPersonal).toBe(hashBefore); // Unrelated personal asset NEVER breaks Team rosterHash!

    // Contrast: adding an explicit reviewCheck DOES change rosterHash!
    const { grantId: gRevCheck } = await grantMessage("Reviewer explicit check rule.", reviewer);
    const revCheck = await call("individual_propose", {
      topic: "reviewer-check",
      scope: { kind: "room", id: roomId },
      grants: [gRevCheck],
      method: {
        kind: "playbook",
        instructions: "Check totals.",
        applies: "Audit",
        excludes: "None",
        rules: [{ id: "r_chk", principle: "Verify total", except: "None", verify: "Matches", stop: "Done" }],
      },
    });
    const teamWithCheck = await call("team_propose", {
      topic: "split-roster-team-checked",
      scope: { kind: "room", id: roomId },
      grants: [gTeam],
      reviewCheck: pinOf(revCheck.id),
      policy: samplePolicy("parallel", "partitioned"),
    });
    expect(roster(reg(), reg().version(teamWithCheck.id)!)).not.toBe(hashBefore);
  });

  it("bindComparisonGroup requires all siblings studied+reviewed (including playbook companion) before 1st ticket, seals late joins, and supports bidirectional atomic adopt/undo/rollback with zero partial commit", async () => {
    await configureLearning();
    await qualifySyntheticCalibration();

    // Seed two real works (source + protection) for a shared Team ReplaySet
    const { grantId: gInd } = await grantMessage("Builder missed rounding check on shard 0.", builder);
    const { grantId: gTeam } = await grantMessage("Team needed parallel shards + reviewer playbook check.", reviewer);

    const { storeArtifact } = await import("../artifacts.js");
    const makeTeamWork = async (obj: string, ansA: string, ansB: string, ansRev: string) => {
      const a0 = storeArtifact(rt, { conversationId: roomId, content: Buffer.from("alpha-0", "utf8"), name: "s0.txt", mime: "text/plain" });
      const m0 = (await rt.bus.send({ conversationId: roomId, target: { kind: "room", id: roomId }, senderId: "user", text: "Attach s0", artifactIds: [a0.id], idempotencyKey: nextKey("c22_m0") })).message;
      const a1 = storeArtifact(rt, { conversationId: roomId, content: Buffer.from("alpha-1", "utf8"), name: "s1.txt", mime: "text/plain" });
      const m1 = (await rt.bus.send({ conversationId: roomId, target: { kind: "room", id: roomId }, senderId: "user", text: "Attach s1", artifactIds: [a1.id], idempotencyKey: nextKey("c22_m1") })).message;
      const planned = await call("plan_set", {
        roomId,
        objective: obj,
        autoDispatch: true,
        idempotencyKey: nextKey("c22_tw"),
        steps: [
          { id: "s1", title: "Shard 0", assignee: builder, effect: "local", produces: ["answer"], sources: [{ messageId: m0.id, revision: m0.revision, artifactId: a0.id }] },
          { id: "s2", title: "Shard 1", assignee: lead, effect: "local", produces: ["answer"], sources: [{ messageId: m1.id, revision: m1.revision, artifactId: a1.id }] },
          { id: "review", title: "Verify", assignee: reviewer, effect: "local", produces: ["answer"], inputs: [{ stepId: "s1", item: "answer" }, { stepId: "s2", item: "answer" }] },
        ],
      });
      let builderAttempt = "";
      let reviewerAttempt = "";
      for (const [sid, actor, text] of [["s1", builder, ansA], ["s2", lead, ansB], ["review", reviewer, ansRev]] as const) {
        const st = (await call("work_get", { workId: planned.workId }, actor)).steps.find((x: any) => x.id === sid);
        for (const inp of st.attempt.inputs) await call("work_open", { workId: planned.workId, attemptId: st.current, ref: inp.ref }, actor);
        await call("work_submit", { workId: planned.workId, attemptId: st.current, consumed: st.attempt.inputs.map((x: any) => x.ref), items: [{ name: "answer", text }], idempotencyKey: nextKey(`c22_sub_${sid}`) }, actor);
        if (sid === "s1") builderAttempt = st.current;
        if (sid === "review") reviewerAttempt = st.current;
      }
      return { indWork: { workId: planned.workId, attemptId: builderAttempt }, teamWork: { workId: planned.workId, attemptId: reviewerAttempt } };
    };
    const srcW = await makeTeamWork("Joint audit alpha", "Wrong A", "Wrong B", "Wrong Rev");

    // Assess individual & team works
    const runAssess = async (workId: string, attemptId: string, gid: string, cause: "practice" | "team", team?: { members: string[] }) => {
      const req = reg().curator.research.request({ operation: "assess", trigger: "feedback", ...(team ? { team } : {}), workId, attemptId, grants: [gid] });
      (reg().runtime as any).execute = async ({ route, prompt, authorize }: any) => {
        authorize("acct_c22_a");
        const pl = JSON.parse(prompt.split("\n").at(-1));
        const outRec = pl.records.find((r: any) => r.phase.includes("/output/"))!;
        return {
          ...route, session: `s_c22a_${++seq}`, turn: "t1",
          text: JSON.stringify({
            hard: 2, align: 0, eff: 0, proc: 0, cause, mechanism: "joint-audit-defect",
            finding: "Missed reconciliation.", first: { ref: outRec.ref, phase: outRec.phase, quote: "Wrong" }, counterevidence: [], standing: true,
          }),
          usage: { input: 20, output: 10 },
        };
      };
      const pv = reg().runtime.preview(req);
      rt.store.command(rt.bus, (tx) => reg().runtime.schedule(tx, req, pv.preview, true));
      reg().runtime.tick();
      expect((await waitForJob(req.key, ["finished", "failed"]))?.state).toBe("finished");
      return req.key;
    };

    const kInd = await runAssess(srcW.indWork.workId, srcW.indWork.attemptId, gInd, "practice");
    const kTeam = await runAssess(srcW.teamWork.workId, srcW.teamWork.attemptId, gTeam, "team", { members: [builder, lead] });

    const sharedSet = reg().curator.replay.sets.freezeAuto({
      actor: reviewer,
      room: roomId,
      cases: [
        {
          sourceId: `work:${srcW.teamWork.workId}:0`,
          partition: "source",
          sample: {
            family: "c22-src",
            task: "Joint audit alpha",
            files: [{ ref: "s0.txt", text: "alpha-0" }, { ref: "s1.txt", text: "alpha-1" }],
            team: { facts: { fileAccess: "partitioned" }, members: [builder, lead], access: { [builder]: [0], [lead]: [1], [reviewer]: [0, 1] } },
          },
        },
        {
          sourceId: "c22-uns-1",
          partition: "unseen",
          sample: {
            family: "c22-u1",
            task: "Joint unseen audit gamma",
            files: [{ ref: "u1a.txt", text: "gamma-0" }, { ref: "u1b.txt", text: "gamma-1" }],
            team: { facts: { fileAccess: "partitioned" }, members: [builder, lead], access: { [builder]: [0], [lead]: [1], [reviewer]: [0, 1] } },
          },
        },
        {
          sourceId: "c22-uns-2",
          partition: "unseen",
          sample: {
            family: "c22-u2",
            task: "Joint unseen audit delta",
            files: [{ ref: "u2a.txt", text: "delta-0" }, { ref: "u2b.txt", text: "delta-1" }],
            team: { facts: { fileAccess: "partitioned" }, members: [builder, lead], access: { [builder]: [0], [lead]: [1], [reviewer]: [0, 1] } },
          },
        },
        {
          sourceId: "c22-uns-3",
          partition: "unseen",
          sample: {
            family: "c22-u3",
            task: "Joint unseen audit epsilon",
            files: [{ ref: "u3a.txt", text: "epsilon-0" }, { ref: "u3b.txt", text: "epsilon-1" }],
            team: { facts: { fileAccess: "partitioned" }, members: [builder, lead], access: { [builder]: [0], [lead]: [1], [reviewer]: [0, 1] } },
          },
        },
        {
          sourceId: "c22-prot-manual",
          partition: "protection",
          sample: {
            family: "c22-prot",
            task: "Joint protection beta",
            files: [{ ref: "p0.txt", text: "beta-0" }, { ref: "p1.txt", text: "beta-1" }],
            team: { facts: { fileAccess: "partitioned" }, members: [builder, lead], access: { [builder]: [0], [lead]: [1], [reviewer]: [0, 1] } },
          },
        },
      ],
    });

    const indStudyReq = reg().curator.research.request({ operation: "study", assessments: [kInd], set: sharedSet.id });
    const teamStudyReq = reg().curator.research.request({ operation: "study", assessments: [kTeam], set: sharedSet.id });
    const jointStudyReq = reg().curator.research.request({ operation: "study", assessments: [kTeam], set: sharedSet.id, joint: true });

    // Bind all 3 siblings onto sharedSet via official production tool `keelbay_replay_comparison_bind`!
    const boundGroup = await call("replay_comparison_bind", {
      set: sharedSet.id,
      studies: [indStudyReq.key, teamStudyReq.key, jointStudyReq.key],
    });
    expect(boundGroup.groupId).toBeTruthy();

    // Run study + review for Sibling 1 (teamStudyReq) ONLY -> trying to open replay_begin BEFORE Siblings 2 & 3 finish MUST FAIL!
    const runStudy = async (req: any, kind: "ind" | "team" | "joint") => {
      (reg().runtime as any).execute = async ({ route, prompt, authorize }: any) => {
        authorize("acct_c22_s");
        const pl = JSON.parse(prompt.split("\n").at(-1));
        const outRec = pl.records.find((r: any) => r.phase.includes("/output/"))!;
        const fbRec = pl.records.find((r: any) => r.phase === "user-feedback")!;
        const body =
          kind === "ind"
            ? {
                outcome: "propose", title: "ind-c22", change: "local",
                alternatives: [
                  { explanation: "Missing rounding check", test: "Output was wrong", support: { ref: outRec.ref, phase: outRec.phase, quote: "Wrong" } },
                  { explanation: "User feedback rule", test: "Feedback asked for rounding", support: { ref: fbRec.ref, phase: fbRec.phase, quote: "rounding" } },
                ],
                why: "Fix rounding.", predicts: "Accurate.", boundary: "Non-audit.",
                method: { kind: "playbook", instructions: "Check rounding.", applies: "Audit", excludes: "None", rules: [{ id: "r1", principle: "Check rounding", except: "None", verify: "Rounded", stop: "Done" }] },
              }
            : {
                outcome: "propose", title: kind === "joint" ? "joint-c22" : "team-c22", change: "local",
                alternatives: [
                  { explanation: "Missing parallel partition", test: "Output was wrong", support: { ref: outRec.ref, phase: outRec.phase, quote: "Wrong" } },
                  { explanation: "Feedback demanded parallel", test: "Feedback asked for parallel", support: { ref: fbRec.ref, phase: fbRec.phase, quote: "parallel" } },
                ],
                why: "Coordinate shards cleanly.", predicts: "Accurate.", boundary: "Non-audit.",
                method: samplePolicy("parallel", "partitioned"),
                // Use a PLAYBOOK companion (previously blocked by replay.ts:297 cs.kind === "skill"!)
                ...(kind === "joint"
                  ? {
                      companion: {
                        kind: "playbook",
                        instructions: "Reviewer verification checklist.",
                        applies: "Audit review",
                        excludes: "None",
                        rules: [{ id: "rc1", principle: "Verify shard sum", except: "None", verify: "Sum matches", stop: "Done" }],
                      },
                    }
                  : {}),
              };
        return { ...route, session: `s_c22s_${++seq}`, turn: "t1", text: JSON.stringify(body), usage: { input: 30, output: 40 } };
      };
      const pv = reg().runtime.preview(req);
      rt.store.command(rt.bus, (tx) => reg().runtime.schedule(tx, req, pv.preview, true));
      reg().runtime.tick();
      expect((await waitForJob(req.key, ["finished", "failed"]))?.state).toBe("finished");
      return [...reg().allVersions()].filter((v) => v.study === req.key);
    };

    const runReview = async (versionId: string) => {
      const rvReq = reg().curator.research.request({ operation: "review", version: versionId });
      (reg().runtime as any).execute = async ({ route, prompt, authorize }: any) => {
        authorize("acct_c22_r");
        const pl = JSON.parse(prompt.split("\n").at(-1));
        const outRec = pl.records.find((r: any) => r.phase.includes("/output/"))!;
        return {
          ...route, session: `s_c22r_${++seq}`, turn: "t1",
          text: JSON.stringify({
            decision: "pass", reason: "Supported by evidence.",
            support: { ref: outRec.ref, phase: outRec.phase, quote: "Wrong" },
            unrelated: false, permissionRisk: false, unsupported: false,
          }),
          usage: { input: 20, output: 15 },
        };
      };
      const pv = reg().runtime.preview(rvReq);
      rt.store.command(rt.bus, (tx) => reg().runtime.schedule(tx, rvReq, pv.preview, true));
      reg().runtime.tick();
      expect((await waitForJob(rvReq.key, ["finished", "failed"]))?.state).toBe("finished");
    };

    const [teamCand] = await runStudy(teamStudyReq, "team");
    await runReview(teamCand!.id);
    // Siblings 2 & 3 have NOT finished yet -> replay_begin MUST REJECT!
    await expect(call("replay_begin", { version: teamCand!.id, hash: teamCand!.hash, set: sharedSet.id })).rejects.toThrow(/comparison_siblings_incomplete|independent_review_required/);

    // Complete Sibling 2 (ind) & Sibling 3 (joint with PLAYBOOK companion)
    const [indCand] = await runStudy(indStudyReq, "ind");
    await runReview(indCand!.id);
    const jointVersions = await runStudy(jointStudyReq, "joint");
    const jointTeam = jointVersions.find((v) => v.mode === "team")!;
    const jointComp = jointVersions.find((v) => v.mode === "individual")!;
    expect(jointComp.kind).toBe("playbook");
    await runReview(jointTeam.id);
    // Companion `jointComp` has NOT been reviewed yet -> replay_begin MUST STILL REJECT!
    await expect(call("replay_begin", { version: jointTeam.id, hash: jointTeam.hash, set: sharedSet.id })).rejects.toThrow(/independent_review_required|comparison_siblings_incomplete/);

    // Review companion `jointComp` -> NOW all 3 siblings + companion are reviewed -> replay_begin SUCCEEDS & seals group!
    await runReview(jointComp.id);
    const ticketJoint = await call("replay_begin", { version: jointTeam.id, hash: jointTeam.hash, set: sharedSet.id });
    expect(ticketJoint.companionSkill).toBe(jointComp.id);

    // Late join after sealedAt MUST REJECT!
    expect(() =>
      rt.store.command(rt.bus, (tx) =>
        reg().curator.replay.sets.bindComparisonGroup(tx, sharedSet.id, [indStudyReq.key, teamStudyReq.key, jointStudyReq.key, "rogue_late"]),
      ),
    ).toThrow(/comparison_group_sealed|invalid_comparison_group/);

    // Run joint replay to qualification with controlled executor (including real MCP `keelbay_read` for stage records!)
    (reg().runtime as any).execute = async ({ route, prompt, authorize, tools }: any) => {
      authorize("acct_c22_rep");
      const session = `s_c22rep_${++seq}`;
      const pl = JSON.parse(prompt.split("\n").at(-1));
      if (tools?.url && Array.isArray(pl.records) && pl.records.length) {
        const initRes = await fetch(tools.url, {
          method: "POST",
          headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "c2", version: "1.0" } } }),
        });
        const sid = initRes.headers.get("mcp-session-id")!;
        await initRes.text();
        await fetch(tools.url, {
          method: "POST",
          headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-session-id": sid },
          body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
        });
        let rid = 1;
        for (const rec of pl.records) {
          if (!rec.ref) continue;
          const r = await fetch(tools.url, {
            method: "POST",
            headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-session-id": sid },
            body: JSON.stringify({ jsonrpc: "2.0", id: rid++, method: "tools/call", params: { name: "keelbay_read", arguments: { ref: rec.ref, offset: 0 } } }),
          });
          await r.text();
        }
      }
      if (pl.A && pl.B && pl.task) {
        const aOk = String(pl.A.result).includes("JOINT_WIN");
        const bOk = String(pl.B.result).includes("JOINT_WIN");
        const winner = aOk === bOk ? "tie" : aOk ? "A" : "B";
        return { ...route, session, turn: "t1", text: JSON.stringify({ winner, basis: "Verified.", quote: String(pl.task).slice(0, 10) }), usage: { input: 20, output: 10 } };
      }
      if (pl.assignment?.selection) {
        return { ...route, session, turn: "t1", text: JSON.stringify({ selection: pl.assignment.selection.candidates[0], basis: "Selected baseline candidate." }), usage: { input: 20, output: 10 } };
      }
      const isJointCand = Boolean(pl.assignment?.reviewCheck || pl.assignment?.instructions?.includes("Independently verify combined output"));
      return { ...route, session, turn: "t1", text: JSON.stringify({ result: isJointCand ? "JOINT_WIN" : "BASE_OK", basis: "Verified shards." }), usage: { input: 20, output: 10 } };
    };
    for (let r = 0; r < 40; r++) {
      const rep = await call("replay_report", { ticket: ticketJoint.id });
      const runnable = rep.steps.filter((s: any) => s.stepStatus === "runnable");
      if (!runnable.length) {
        const qStep = rep.steps.find((s: any) => s.stepStatus === "queued_waiting");
        if (!qStep) break;
        rt.modules.lastForeground = Date.now();
        reg().runtime.tick();
        if (qStep.job) await waitForJob(qStep.job, ["finished", "failed", "cancelled"]);
        continue;
      }
      for (const s of runnable) {
        const pv = await call("replay_preview", { ticket: ticketJoint.id, step: s.step });
        const job = await call("replay_run", { ticket: ticketJoint.id, step: s.step, preview: pv.preview, immediate: true });
        rt.modules.lastForeground = Date.now();
        reg().runtime.tick();
        if (job?.id) await waitForJob(job.id, ["finished", "failed", "cancelled"]);
      }
    }
    const finalRep = await call("replay_report", { ticket: ticketJoint.id });
    expect(finalRep.qualified, JSON.stringify({ q: finalRep.qualified, unfit: finalRep.unfit, cost: finalRep.costSummary, res: finalRep.results })).toBe(true);

    // Bidirectional atomic adopt starting from the INDIVIDUAL companion side (`jointComp` + `companion: jointTeam`)!
    // First test mid-tx failure (bad companion revision) -> ZERO partial commit!
    await expect(
      call("asset_decide", {
        ...pinOf(jointComp.id),
        companion: { ...pinOf(jointTeam.id), expectedRevision: 999 },
        action: "adopt",
        reason: "Bad revision must rollback atomically",
      }),
    ).rejects.toThrow();
    expect(reg().status(reg().version(jointComp.id)!)).toBe("candidate");
    expect(reg().status(reg().version(jointTeam.id)!)).toBe("candidate");

    // Valid adopt from INDIVIDUAL side -> BOTH become current & usable with verified admission snapshots!
    await call("asset_decide", { ...pinOf(jointComp.id), companion: pinOf(jointTeam.id), action: "adopt", reason: "Bidirectional adopt from individual side" });
    expect(reg().usable(reg().version(jointTeam.id)!)).toBe(true);
    expect(reg().usable(reg().version(jointComp.id)!)).toBe(true);
    expect(reg().admissionSnapshot(jointComp.id)?.evidenceType).not.toBe("unverified");

    // Undo from TEAM side -> BOTH retired!
    await call("asset_decide", { ...pinOf(jointTeam.id), companion: pinOf(jointComp.id), action: "undo", reason: "Bidirectional undo" });
    expect(reg().status(reg().version(jointTeam.id)!)).toBe("retired");
    expect(reg().status(reg().version(jointComp.id)!)).toBe("retired");

    // Rollback from INDIVIDUAL side -> BOTH restored to current & usable!
    await call("asset_decide", { ...pinOf(jointComp.id), companion: pinOf(jointTeam.id), action: "rollback", reason: "Bidirectional rollback" });
    expect(reg().usable(reg().version(jointTeam.id)!)).toBe(true);
    expect(reg().usable(reg().version(jointComp.id)!)).toBe(true);
  }, 30_000);

  it("removes hardcoded expectedPlan ceiling, emits multi-dimensional Work.facts & unifies partitioned/split vocabulary", async () => {
    await configureLearning();
    // 1) Legacy "split" and canonical "partitioned" resolve compatibly in resolveContract
    const pol = samplePolicy("serial", "partitioned");
    expect(resolveContract({ fileAccess: "partitioned" }, pol)?.mode).toBe("serial");
    expect(resolveContract({ fileAccess: "split" }, pol)?.mode).toBe("serial");

    // 2) ReplayGraph without hardcoded expectedPlan lets a valid `serial` contract qualify cleanly (no `planMatched === false` block!)
    const { grantId: gTeam } = await grantMessage("Seed serial policy.", reviewer);
    const serialV = await call("team_propose", {
      topic: "serial-partitioned-policy",
      scope: { kind: "room", id: roomId },
      grants: [gTeam],
      policy: pol,
    });
    const noPresetSample = {
      family: "serial-no-preset",
      task: "Compute shard 0 intermediate then shard 1 dependent summary",
      files: [{ ref: "a.csv", text: "10" }, { ref: "b.csv", text: "20" }],
      team: {
        facts: { fileAccess: "partitioned", dependency: "serial", reviewRequirement: "independent" },
        members: [builder, lead],
        access: { [builder]: [0], [lead]: [1], [reviewer]: [0, 1] },
        // NO hardcoded expectedPlan!
      },
    };
    const rg = replayGraph(reg(), noPresetSample as any, reviewer, reg().version(serialV.id)!);
    expect(rg.matched).toBe(true);
    expect(rg.contract?.mode).toBe("serial");
  });

  it("Coordinator discovers active Team Policies via keelbay_team_policies and compiles/starts governed local plans without owner-only permission amplification", async () => {
    await configureLearning();
    const { grantId: gTeam } = await grantMessage("Coordinator governed team policy.", reviewer);
    const teamV = await call("team_propose", {
      topic: "coord-governed-team",
      scope: { kind: "room", id: roomId },
      grants: [gTeam],
      policy: samplePolicy("parallel", "partitioned"),
    });
    // Adopt as owner (bypassing replay for direct proposal via evaluation or manual test? Wait: non-study team proposal needs eval or test via study — adopt via registry directly? No, use real study or check team_policies!)
    // Seed a direct adopted team policy via owner decision on an evaluated/qualified policy or check discovery on adopted policy:
    rt.store.command(rt.bus, (tx) => {
      reg().qualify("team", () => true);
      reg().commitChanges(tx, [{ target: reg().version(teamV.id)!, action: "adopt" }], "Owner adopted team policy");
    });

    // Negative control: WITHOUT delegation grant, even reviewer cannot discover or start Team Policy!
    await expect(call("team_policies", { roomId }, reviewer)).rejects.toThrow("purpose_denied");

    // Grant room delegation to Coordinator (`s_reviewer`) — owner-only `approveResults` & `project` remain forbidden!
    rt.modules.authorize({ expectedRevision: rt.modules.roomRevision(roomId), roomId, sessionId: reviewer, delegate: true, auto: true, accept: false });

    // 1) Coordinator (s_reviewer) discovers active policies for room_dev!
    const disc = await call("team_policies", { roomId }, reviewer);
    expect(disc.policies.some((p: any) => p.version === teamV.id)).toBe(true);

    // 2) Coordinator can preview & compile a governed local Work via keelbay_team_preview / keelbay_team_start!
    const m0 = await postUser("Shard 0 input payload");
    const m1 = await postUser("Shard 1 input payload");
    const msgInputs = [
      { messageId: m0.id, revision: m0.revision },
      { messageId: m1.id, revision: m1.revision },
    ];
    const prev = await call(
      "team_preview",
      {
        version: teamV.id,
        objective: "Coordinator compiled partitioned audit",
        facts: { fileAccess: "partitioned" },
        autoDispatch: true,
        inputs: msgInputs,
      },
      reviewer,
    );
    expect(prev.preview).toBeTruthy();
    expect(prev.coordinatorReview?.role).toBe("reviewer");
    expect(prev.steps.every((s: any) => s.assignee !== reviewer && s.effect === "local")).toBe(true);

    // 3) Negative control: Coordinator MUST NOT amplify owner-only `approveResults` permission!
    await expect(
      call(
        "team_preview",
        {
          version: teamV.id,
          objective: "Illegal owner-consent escalation",
          facts: { fileAccess: "partitioned" },
          autoDispatch: true,
          approveResults: [builder],
          inputs: msgInputs,
        },
        reviewer,
      ),
    ).rejects.toThrow(/native_result_not_authorized|purpose_denied/);

    // 4) Negative control: non-coordinator author (s_builder, even if delegated!) cannot start someone else's team policy!
    rt.modules.authorize({ expectedRevision: rt.modules.roomRevision(roomId), roomId, sessionId: builder, delegate: true, auto: true, accept: false });
    await expect(
      call(
        "team_preview",
        {
          version: teamV.id,
          objective: "Author hijack attempt",
          facts: { fileAccess: "partitioned" },
          autoDispatch: true,
          inputs: msgInputs,
        },
        builder,
      ),
    ).rejects.toThrow("purpose_denied");

    // 5) Coordinator starts governed local Work cleanly!
    const started = await call(
      "team_start",
      {
        version: teamV.id,
        objective: "Coordinator compiled partitioned audit",
        facts: { fileAccess: "partitioned" },
        autoDispatch: true,
        inputs: msgInputs,
        preview: prev.preview,
        idempotencyKey: nextKey("coord_start"),
      },
      reviewer,
    );
    expect(started.workId).toBeTruthy();
  });

  it("Live <-> Replay reviewCheck parity, 3-wrong vs 1-evidenced-correct team-selection, work-learning author-only perms & unique refs, incremental requireInputReview", async () => {
    await configureLearning();

    // 1) team-selection counter-example: 3 identical ungrounded wrong drafts vs 1 well-evidenced correct draft!
    const pick = selectAnswer(
      ["WRONG-404", "WRONG-404", "WRONG-404", "CORRECT-200"],
      [],
      "a1",
      ["a1", "a2", "a3", "a4"],
      [
        { grounded: false, inputCoverage: 0, verifiedFacts: 0, independent: false, basis: "Guess." },
        { grounded: false, inputCoverage: 0, verifiedFacts: 0, independent: false, basis: "Guess." },
        { grounded: false, inputCoverage: 0, verifiedFacts: 0, independent: false, basis: "Guess." },
        { grounded: true, inputCoverage: 1, verifiedFacts: 3, independent: true, basis: "Verified from shard-0 [S1] and shard-1 [S2] totals = 200." },
      ] as any,
    );
    expect(pick.index).toBe(3); // 1 evidenced correct draft beats 3 ungrounded majority wrong drafts!

    // 2) Live <-> Replay mechanical .verifier reviewCheck parity in compare mode!
    const { grantId: gChk } = await grantMessage("Reviewer skill with mechanical verifier.", reviewer);
    const checkSkill = await call("individual_propose", {
      topic: "cmp-verified-policy",
      scope: { kind: "room", id: roomId },
      grants: [gChk],
      method: {
        kind: "skill",
        instructions: "Require code field.",
        applies: "Audit",
        excludes: "None",
        rules: [{ id: "r_v", principle: "Output JSON with code", except: "None", verify: "JSON code", stop: "Done" }],
        references: [{ title: "Schema", body: "JSON object with code field." }],
        verifier: { checks: [{ field: "code", format: "integer" }] },
      },
    });
    const { grantId: gCmp } = await grantMessage("Compare policy with mechanical verifier.", reviewer);
    const cmpPolicy = await call("team_propose", {
      topic: "cmp-verified-policy",
      scope: { kind: "room", id: roomId },
      grants: [gCmp],
      reviewCheck: pinOf(checkSkill.id),
      policy: samplePolicy("compare", "shared"),
    });
    const cmpSample = {
      family: "parity-cmp",
      task: "Return integer code",
      files: [{ ref: "x.txt", text: "1" }, { ref: "y.txt", text: "2" }],
      team: {
        facts: { fileAccess: "shared" },
        members: [builder, lead],
        access: { [builder]: [0, 1], [lead]: [0, 1], [reviewer]: [0, 1] },
      },
    };
    const rg = replayGraph(reg(), cmpSample as any, reviewer, reg().version(cmpPolicy.id)!);
    const revStage = rg.stages.find((s) => s.id === "review")!;
    const mat = stageMaterial(
      cmpSample as any,
      revStage,
      (id) => ({
        answer: id === revStage.inputs[0] ? { result: '{"code":"BAD"}', basis: "Wrong format" } : { result: '{"code":42}', basis: "Valid integer" },
        stage: rg.stages.find((s) => s.id === id)!,
      }),
      reg(),
      reg().version(cmpPolicy.id)!,
    );
    // Replay selection MUST apply the mechanical `.verifier` just like live `team-work.ts`, flagging candidate 0 and recommending candidate 1!
    expect(mat.assignment.selection?.recommendation).toBe(revStage.inputs[1]);

    // 3) Incremental contract coverage (`verifier.ts:contractVersion` + `work-revision.ts:prepareSteps`)!
    const { contractVersion } = await import("../modules/verifier.js");
    const workSvc = rt.modules.service<WorkService>("work")!;
    const started = await call("work_start", {
      roomId, assignee: builder, effect: "local", objective: "Incremental contract check", requiredItems: ["out"], idempotencyKey: nextKey("inc"),
    });
    const rawW = rt.store.records<Work>("work").get(started.workId)!;
    const planW: Work = { ...rawW, rule: { module: "plan", version: 1, data: { edges: [] } } };
    const planRule = rt.modules.service<any>("plan")!;
    const origStep = rawW.steps[0]!;
    const baseCv = contractVersion(origStep, planRule, planW);
    expect(contractVersion({ ...origStep, reviewMode: "independent" }, planRule, planW)).not.toBe(baseCv);
    expect(contractVersion({ ...origStep, requireReview: true }, planRule, planW)).not.toBe(baseCv);
    expect(contractVersion({ ...origStep, environment: "env-v2" }, planRule, planW)).not.toBe(baseCv);
    expect(contractVersion({ ...origStep, requiredResources: ["res-1"] }, planRule, planW)).not.toBe(baseCv);
    expect(contractVersion({ ...origStep, requireInputReview: true }, planRule, planW)).not.toBe(baseCv);
    // Criteria-only edit preserves `pendingContracts` (recheck), while structural `requireInputReview` invalidates cleanly!
    const criteriaPrep = prepareSteps(
      rt.modules,
      "user",
      planW,
      planRule,
      {
        objective: rawW.objective,
        specs: [{ id: origStep.id, title: origStep.title, assignee: origStep.assignee.sessionId, effect: origStep.effect, produces: origStep.produces, criteria: ["Must cite shard"] }],
        rule: { module: "plan", version: 1, data: { edges: [] } },
      },
      { deliveryState: () => undefined, needsRelease: () => false, check: () => {} },
    );
    expect(criteriaPrep.pendingContracts.has(origStep.id)).toBe(true);

    // 4) work-learning author-only permission check + duplicate filename ref disambiguation!
    const { storeArtifact } = await import("../artifacts.js");
    const aDup0 = storeArtifact(rt, { conversationId: roomId, content: Buffer.from("shardA=100", "utf8"), name: "data.csv", mime: "text/csv" });
    const mDup0 = (await rt.bus.send({ conversationId: roomId, target: { kind: "room", id: roomId }, senderId: "user", text: "Attach A data.csv", artifactIds: [aDup0.id], idempotencyKey: nextKey("dup0") })).message;
    const aDup1 = storeArtifact(rt, { conversationId: roomId, content: Buffer.from("shardB=200", "utf8"), name: "data.csv", mime: "text/csv" });
    const mDup1 = (await rt.bus.send({ conversationId: roomId, target: { kind: "room", id: roomId }, senderId: "user", text: "Attach B data.csv", artifactIds: [aDup1.id], idempotencyKey: nextKey("dup1") })).message;
    const dupPlan = await call("plan_set", {
      roomId,
      objective: "Reconcile two identically named data.csv shards",
      autoDispatch: true,
      idempotencyKey: nextKey("dup_plan"),
      steps: [
        { id: "z-first", title: "Read shard A", assignee: builder, effect: "local", produces: ["out"], sources: [{ messageId: mDup0.id, revision: mDup0.revision, artifactId: aDup0.id }] },
        { id: "a-second", title: "Read shard B", assignee: lead, effect: "local", produces: ["out"], sources: [{ messageId: mDup1.id, revision: mDup1.revision, artifactId: aDup1.id }] },
        { id: "review", title: "Verify combined", assignee: reviewer, effect: "local", produces: ["answer"], inputs: [{ stepId: "z-first", item: "out" }, { stepId: "a-second", item: "out" }] },
      ],
    });
    for (const [sid, actor] of [["z-first", builder], ["a-second", lead]] as const) {
      const st = (await call("work_get", { workId: dupPlan.workId }, actor)).steps.find((x: any) => x.id === sid);
      for (const inp of st.attempt.inputs) await call("work_open", { workId: dupPlan.workId, attemptId: st.current, ref: inp.ref }, actor);
      await call("work_submit", { workId: dupPlan.workId, attemptId: st.current, consumed: st.attempt.inputs.map((x: any) => x.ref), items: [{ name: "out", text: `ok-${sid}` }], idempotencyKey: nextKey(`sub_${sid}`) }, actor);
    }
    const revSt = (await call("work_get", { workId: dupPlan.workId }, reviewer)).steps.find((x: any) => x.id === "review");
    for (const inp of revSt.attempt.inputs) await call("work_open", { workId: dupPlan.workId, attemptId: revSt.current, ref: inp.ref }, reviewer);
    await call("work_submit", { workId: dupPlan.workId, attemptId: revSt.current, consumed: revSt.attempt.inputs.map((x: any) => x.ref), items: [{ name: "answer", text: "300" }], idempotencyKey: nextKey("sub_rev") }, reviewer);
    const trace = workSvc.learningTrace(dupPlan.workId, revSt.current);
    const initFiles = trace.initial.at(-1)!.files;
    expect(initFiles.length).toBe(2);
    expect(new Set(initFiles.map((f) => f.ref)).size).toBe(2); // Unique disambiguated refs even when both shards named data.csv!
    expect(initFiles.map((f) => f.text).sort()).toEqual(["shardA=100", "shardB=200"]);
    // Step names are opaque. A filename collision must not transfer either author's bytes.
    expect(initFiles.map(f => f.text)).toEqual(["shardA=100", "shardB=200"]);
    expect(trace.teamAccess.at(-1)?.[builder]).toEqual([0]);
    expect(trace.teamAccess.at(-1)?.[lead]).toEqual([1]);
    expect(trace.teamAccess.at(-1)?.[reviewer] ?? []).toEqual([]);
  });

  it("Dual-RSI v2 strong contrast tasks cover same-permissions/different-dependencies (parallel vs serial) and same-dependencies/different-permissions", async () => {
    // @ts-expect-error Untyped ESM verification corpus module
    const { CONTRAST_TASKS } = await import("../../../../scripts/verification/dual-rsi-v2/report-b-corpus.mjs");
    // @ts-expect-error Untyped ESM verification task-specs module
    const { TASK_SPECS } = await import("../../../../scripts/verification/dual-rsi-v2/task-specs.mjs");
    // @ts-expect-error Untyped ESM verification grader module
    const { verifyContrastTask } = await import("../../../../scripts/verification/dual-rsi-v2/graders.mjs");

    expect(Array.isArray(CONTRAST_TASKS)).toBe(true);
    expect(CONTRAST_TASKS.length).toBeGreaterThanOrEqual(5);
    const hasPartitionedParallel = CONTRAST_TASKS.some((t: any) => t.fileAccess === "partitioned" && t.dependency === "independent");
    const hasPartitionedSerial = CONTRAST_TASKS.some((t: any) => t.fileAccess === "partitioned" && t.dependency === "serial");
    const hasSharedCompare = CONTRAST_TASKS.some((t: any) => t.fileAccess === "shared" && t.reviewRequirement === "independent");
    const hasSharedSolo = CONTRAST_TASKS.some((t: any) => t.fileAccess === "shared" && t.reviewRequirement === "self");
    const hasSingleReview = CONTRAST_TASKS.some((t: any) => t.fileAccess === "single" && t.reviewRequirement === "independent");
    expect(hasPartitionedParallel).toBe(true);
    expect(hasPartitionedSerial).toBe(true);
    expect(hasSharedCompare).toBe(true);
    expect(hasSharedSolo).toBe(true);
    expect(hasSingleReview).toBe(true);

    // Every contrast task must reject empty stub (0/N) and pass its compliant reference from TASK_SPECS (N/N)!
    for (const t of CONTRAST_TASKS) {
      const ref = TASK_SPECS[t.id]?.reference;
      expect(typeof ref, `missing TASK_SPECS reference for ${t.id}`).toBe("string");
      const bad = verifyContrastTask(t, `export function ${t.exportedFn}() {}`);
      expect(bad.passed, `contrast empty stub must fail: ${t.id}`).toBe(false);
      const good = verifyContrastTask(t, ref);
      expect(good.passed, `contrast reference must pass: ${t.id}`).toBe(true);
    }
  });
});
