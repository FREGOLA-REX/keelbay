import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fixtureRequest } from "../../../scripts/fixture-http.js";
import { createRuntime, seedDemoRoom } from "./runtime.js";
import { startServer } from "./server.js";
import { ContextCompiler } from "./modules/context-compiler.js";
import { Registry } from "./modules/learning/registry.js";
import { defaultModelBindings } from "./modules/learning/model-roles.js";
import { applyLosslessMaintenance } from "./modules/learning/memory-resolution.js";
import { detectExplicitTrigger } from "./modules/learning/rsi-pipeline.js";
import { alphaForLook } from "./modules/learning/gain-stats.js";
import { computePackageEditDelta } from "./modules/learning/practice.js";
import { inferCandidateEvidence } from "./modules/learning/replay-graph.js";
import * as retrievalMod from "./modules/retrieval.js";
import * as mechanismLedgerMod from "./modules/learning/mechanism-ledger.js";
import * as coreMod from "@keelbay/core";
import * as adjudicationMod from "./modules/adjudication.js";
import * as compactionMod from "./modules/compaction.js";
import * as needsYouMod from "./modules/needs-you.js";
import * as modelFallbackMod from "./modules/model-fallback.js";

const tempDirs: string[] = [];
function makeTemp(prefix: string) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

const repoRoot = resolve(fileURLToPath(new URL("../../..", import.meta.url)));

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("RELEASE — Backend P1 Closure, RAQS Mechanisms & Structural Slimming", () => {
  it("TDD-P4-ARCH-04: removes free-text regex crutches in rsi-pipeline.ts, replay-graph.ts, and background.ts", () => {
    // 1) Negation and meta-discussion MUST NOT trigger memory/evolve!
    expect(detectExplicitTrigger("不要立即记住这个偏好")).toBeNull();
    expect(detectExplicitTrigger("why did remember this now fail?")).toBeNull();
    expect(detectExplicitTrigger("不要马上优化这个技能")).toBeNull();
    expect(detectExplicitTrigger("should we improve this skill now?")).toBeNull();
    // Explicit slash commands DO trigger
    expect(detectExplicitTrigger("/remember use strict mode")).toBe("memory");
    expect(detectExplicitTrigger("/learn refine error handling")).toBe("evolve");
    expect(detectExplicitTrigger("/evolve skill")).toBe("evolve");

    // 2) replay-graph.ts MUST NOT treat ungrounded free-text `"source-1"` without real citation/file evidence as grounded!
    const sample = {
      family: "team-f",
      task: "Check ledger",
      files: [{ ref: "file:ledger-a", name: "ledger-a.csv", text: "alpha=1" }],
    } as any;
    const ev = inferCandidateEvidence(
      sample,
      {
        result: "done",
        basis: "I looked at source-1 and everything looks completely fine to me today.",
      },
      0,
    );
    expect(ev.grounded).toBe(false);
    expect(ev.verifiedFacts).toBe(0);
    // Real file ref citation IS grounded!
    const evReal = inferCandidateEvidence(
      sample,
      {
        result: "done",
        basis: "Verified alpha=1 directly inside file:ledger-a with exact match.",
      },
      0,
    );
    expect(evReal.grounded).toBe(true);
    expect(evReal.verifiedFacts).toBeGreaterThanOrEqual(1);

    // 3) background.ts MUST NOT rely on free-text `/authentication required/i` regex for auth classification
    const bgSrc = readFileSync(join(repoRoot, "packages/daemon/src/modules/learning/background.ts"), "utf8");
    expect(bgSrc).not.toMatch(/\/authentication required\|authentication_required\/i/);
  });

  it("D-TDD-RSI-05 + D1V2-03: curator.probe_templates isolates rooms/studies, vetoes in Gate 1 write path (candHard=0, tier='invariant' on slot.room), and caches read-only Gate 2 report() with 0 re-spawns", async () => {
    const home = makeTemp("keelbay-d1-rsi-05-");
    vi.stubEnv("KEELBAY_HOME", home);
    vi.stubEnv("KEELBAY_LIVE_AUTH_CALLS", "0");
    const rt = createRuntime({ native: () => [] });
    const reg = () => rt.modules.service<Registry>("learning")!;
    const call = async (tool: string, input: object = {}, actor = "user"): Promise<any> =>
      rt.modules.call(actor, `keelbay_${tool}`, input);
    try {
      await seedDemoRoom(rt);
      const builder = [...rt.bus.sessions.values()].find((s) => s.alias === "builder")!.id;
      const roomA = [...rt.bus.conversations.values()].find((c) => c.kind === "room")!.id;
      const roomB = rt.bus.createRoom({ id: "room_probe_iso_b", title: "Room B", createdBy: "user", wakeMode: "swarm" }).id;
      const builderParticipant = [...rt.bus.participants.values()].find((p) => p.sessionId === builder)!.id;
      await rt.bus.joinRoom({ conversationId: roomB, participantId: builderParticipant });

      const bindings = defaultModelBindings({ codex: false, antigravity: true })!;
      reg().runtime.setReadiness({ hosts: { codex: false, antigravity: true }, semantic: { ready: false } });
      await call("learning_configure", {
        enabled: ["memory", "individual", "team"],
        autoCapture: true,
        dailySteps: 800,
        idleSeconds: 1,
        paused: false,
        expectedRevision: reg().runtime.policy.revision,
        models: { bindings, dailyCalls: 300, perRoot: 64, timeoutSeconds: 60 },
      });

      // Record a Room-A-scoped probe template from study-A (family-scoped optional check + room isolation)
      rt.store.command(rt.bus, (tx) => {
        reg().curator.research.recordProbeTemplates(tx, {
          sourceKey: "study-probe-origin-A",
          sourceKind: "learning_study",
          actor: builder,
          scope: { kind: "room", id: roomA },
          probes: [
            {
              mechanism: "forbidden_marker_guard",
              invariantCondition: "Output must not contain LEAKED_DRAFT_SECRET",
              counterfactual: "Switch prompt to include LEAKED_DRAFT_SECRET",
              parameters: { forbidden: "LEAKED_DRAFT_SECRET" },
              deterministicHint: "forbid_substring",
            },
          ],
        });
      });

      const replay = reg().curator.replay;
      // 1) Self-study MUST NOT self-evaluate on its own suggested probe!
      const selfRes = replay.evaluateProbeTemplates({
        actor: builder,
        scope: { roomId: roomA },
        studyKey: "study-probe-origin-A",
        sample: { family: "fam-a", task: "Check output" },
        answer: { result: "contains LEAKED_DRAFT_SECRET", basis: "ok" },
      });
      expect(selfRes.rejected).toBe(false);

      // 2) Cross-room isolation: Room A probe MUST NOT reject a Room B task!
      const crossRoomRes = replay.evaluateProbeTemplates({
        actor: builder,
        scope: { roomId: roomB },
        studyKey: "study-candidate-B",
        sample: { family: "fam-a", task: "Check output in Room B" },
        answer: { result: "contains LEAKED_DRAFT_SECRET", basis: "ok" },
      });
      expect(crossRoomRes.rejected).toBe(false);

      // 3) Full production Replay ticket (including non-study candidate `v.study === undefined`!):
      //    Gate 1 (`prepareVoteStep.accept(tx)`) MUST veto candidate, record `hard=0, fixed=0, negativeGuardRejected=true`,
      //    AND promote `tier="invariant"` attributed to `slot.room` (`roomA`)!
      const cal = reg().curator.calibration;
      vi.spyOn(cal, "report").mockReturnValue({ ...cal.report(), scope: "single_host", qualified: true });
      vi.spyOn(cal, "judgeNoise").mockReturnValue({
        worse: 0,
        same: 1,
        better: 0,
        readings: 40,
        differ: 0,
        judge: "clean-d1v2-probe-judge",
        rawCounts: { worse: 0, same: 40, better: 0, readings: 40 },
        upperBound: { worse: 0.087625, same: 1 - 2 * 0.087625, better: 0.087625 },
      });
      vi.spyOn(reg().curator.research, "reviewed").mockReturnValue(true);
      vi.spyOn(reg().curator.research, "retained").mockReturnValue(true);
      const stepKeys = new Set<string>();
      const baseByKey = reg().runtime.byKey.bind(reg().runtime);
      vi.spyOn(reg().runtime, "byKey").mockImplementation((k: string) =>
        stepKeys.has(k)
          ? ({ state: "finished", model: { receipt: { provider: "antigravity", session: `d1v2-probe-${k}` } } } as any)
          : baseByKey(k),
      );
      let seq = 0;
      const grantText = async (text: string) => {
        const sent = await rt.bus.send({
          conversationId: roomA,
          target: { kind: "room", id: roomA },
          senderId: "user",
          text,
          idempotencyKey: `d1v2-probe-msg-${++seq}`,
        });
        const sr = await call("search", { roomId: roomA, query: "", limit: 30 });
        const hit = sr.matches.find((m: any) => m.messageId === sent.message.id);
        const sel = { refs: [hit.ref], source: roomA, recipient: builder, allowLearning: true, objective: "D1V2-03" };
        const pv = await call("context_preview", sel);
        const g = await call("context_grant", { selection: sel, preview: pv.preview, idempotencyKey: `d1v2-probe-g-${seq}` });
        return g.id as string;
      };
      const mkPermit = async () => grantText("keelbay.replay/1 " + randomBytes(16).toString("hex"));
      const set = await call("replay_reserve", {
        cases: [
          { partition: "source", grant: await mkPermit(), sample: { family: "fam-probe-s", task: "Source task" } },
          { partition: "unseen", grant: await mkPermit(), sample: { family: "fam-probe-u1", task: "Unseen task 1" } },
          { partition: "protection", grant: await mkPermit(), sample: { family: "fam-probe-p1", task: "Protection task 1" } },
        ],
      });
      const propGrant = await grantText("Manual non-study playbook rule");
      const prop = await call("individual_propose", {
        topic: "Playbook For Probe Gate",
        scope: { kind: "room", id: roomA },
        grants: [propGrant],
        method: {
          kind: "playbook",
          instructions: "Return clean results.",
          applies: "Verification",
          excludes: "None",
          rules: [{ id: "r_probe_1", principle: "Clean output", except: "None", verify: "OK", stop: "Escalate" }],
        },
      });
      // Non-study proposal (`studyKey: undefined`) MUST also be evaluated (never skipped via `Boolean(v.study)`)!
      expect(
        replay.evaluateProbeTemplates({
          actor: builder,
          scope: { roomId: roomA },
          studyKey: undefined,
          sample: { family: "fam-a", task: "Check non-study" },
          answer: { result: "Contains LEAKED_DRAFT_SECRET", basis: "ok" },
          readOnly: true,
        }).rejected,
      ).toBe(true);

      // Bind foreign studyKey B (`study-probe-candidate-B` != `study-probe-origin-A`) for full production Replay ticket!
      const studyKey = "study-probe-candidate-B";
      const curSet = replay.sets.get(set.id)!;
      const boundSet = { ...curSet, study: studyKey };
      const vRec = reg().version(prop.id)!;
      const aRec = rt.store.records<any>("learning.assets").get(prop.assetId)!;
      const patchedV = { ...vRec, study: studyKey };
      const patchedA = { ...aRec, versions: aRec.versions.map((vv: any) => (vv.id === prop.id ? patchedV : vv)) };
      rt.store.command(rt.bus, (tx) => {
        rt.store.putRecord(tx, "curator.sets", set.id, boundSet);
        coreMod.put(tx, rt.store.records<any>("curator.sets"), set.id, boundSet);
        rt.store.putRecord(tx, "learning.assets", patchedA.id, patchedA);
        coreMod.put(tx, (reg() as any).assets, patchedA.id, patchedA);
        coreMod.put(tx, (reg() as any).versions, patchedV.id, patchedV);
        const ak = "ak-d1v2-probe-e2e";
        const assessRec = {
          key: ak,
          mode: "individual",
          refs: ["assess", roomA, "", "", propGrant],
          scope: { kind: "room", id: roomA },
          actor: builder,
          outcome: "loss",
          why: "test",
          at: new Date().toISOString(),
        };
        rt.store.putRecord(tx, "curator.readings", ak, assessRec);
        coreMod.put(tx, (reg().curator.research as any).readings, ak, assessRec);
        const jObj = {
          id: "job-d1v2-probe-e2e",
          mode: "individual",
          purpose: "learning_study",
          refs: ["study", "", set.id, ak],
          cursor: 0,
          steps: 1,
          startEpoch: 1,
          provider: "isolated-model",
          account: "native",
          createdAt: new Date().toISOString(),
          state: "finished",
          model: {
            mode: "individual",
            role: "learning_study",
            refs: ["study", "", set.id, ak],
            key: studyKey,
            root: "root-d1v2-probe-e2e",
            route: bindings.learning_study!,
            revision: 1,
            inputHash: "h",
            authorization: "a",
            charge: "recorded",
          },
        };
        rt.store.putRecord(tx, "learning.jobs", jObj.id, jObj);
        coreMod.put(tx, rt.store.records<any>("learning.jobs"), jObj.id, jObj);
      });
      const ticket = await call("replay_begin", { version: patchedV.id, hash: patchedV.hash, set: set.id, repeats: 1 });
      const rep0 = await call("replay_report", { ticket: ticket.id });
      const setObj = replay.sets.get(rep0.ticket.set)!;
      for (const s of rep0.steps.filter((x: any) => x.choice === "base" || x.choice === "candidate")) {
        const req = replay.stepRequest(ticket.id, s.step);
        stepKeys.add(req.key);
        const step = replay.prepare(req);
        const ans = s.choice === "candidate" ? "Contains LEAKED_DRAFT_SECRET" : "Clean baseline answer";
        rt.store.command(rt.bus, (tx) => step.accept(JSON.stringify({ result: ans, basis: "ok" }), tx));
      }
      for (const s of rep0.steps.filter((x: any) => x.choice === "forward" || x.choice === "reverse")) {
        const slot = setObj.cases[s.index]!;
        const req = replay.stepRequest(ticket.id, s.step);
        stepKeys.add(req.key);
        const step = replay.prepare(req);
        const winner = s.choice === "reverse" ? "A" : "B";
        const quote = String(replay.sets.open(slot).task).slice(0, 8);
        rt.store.command(rt.bus, (tx) => step.accept(JSON.stringify({ winner, basis: "ok", quote }), tx));
      }

      // Gate 1 write assertions: RegressionRegistry received candHard=0, fixed=0, negativeGuardRejected=true
      const candRuns = [...rt.store.records<any>("curator.regression_runs").values()].filter(
        (r) => r.ticketId === ticket.id && r.arm === "candidate",
      );
      expect(candRuns.length).toBeGreaterThan(0);
      expect(candRuns.every((r) => r.hard === 0 && r.fixed === 0 && r.negativeGuardRejected === true)).toBe(true);

      // Gate 1 invariant promotion attributed to slot.room (`roomA`)
      const promotedCases = [...rt.store.records<any>("curator.regression_cases").values()].filter(
        (c) => c.tier === "invariant" && c.roomId === roomA && String(c.ruleVersion ?? "").startsWith("probe:"),
      );
      expect(promotedCases.length).toBeGreaterThan(0);

      // 4) Gate 2 read-only `report()` MUST NOT write SQLite AND repeated calls MUST hit bounded `probeEvalCache` (0 re-spawns!)
      const storePutSpy = vi.spyOn(rt.store, "putRecord");
      const listProbesSpy = vi.spyOn(reg().curator.research, "listProbeTemplates");
      const rep1 = await call("replay_report", { ticket: ticket.id });
      expect(rep1.qualified).toBe(false);
      // Warm cache on rep1 (populates `source` partition too); subsequent report() calls MUST have 0 probe re-evaluations!
      listProbesSpy.mockClear();
      const rep2 = await call("replay_report", { ticket: ticket.id });
      const rep3 = await call("replay_report", { ticket: ticket.id });
      expect(rep2.qualified).toBe(false);
      expect(rep3.qualified).toBe(false);
      expect(storePutSpy).not.toHaveBeenCalled();
      expect(listProbesSpy).not.toHaveBeenCalled();

      // Adding a new probe template immediately invalidates cache!
      rt.store.command(rt.bus, (tx) => {
        reg().curator.research.recordProbeTemplates(tx, {
          sourceKey: "study-probe-origin-C",
          sourceKind: "adoption_reflection",
          actor: builder,
          scope: { kind: "room", id: roomA },
          probes: [
            {
              mechanism: "second_marker",
              invariantCondition: "No SECOND_SECRET",
              counterfactual: "Inject SECOND_SECRET",
              parameters: { forbidden: "SECOND_SECRET" },
              deterministicHint: "forbid_substring",
            },
          ],
        });
      });
      await call("replay_report", { ticket: ticket.id });
      expect(listProbesSpy).toHaveBeenCalled();
    } finally {
      rt.modules.close();
      rt.store.close();
    }
  });

  it("D-TDD-RSI-06 + D1V2-08: real runtime multi-ticket shared Team comparisonGroup Ind-only attribution & unified sample.expected evaluatorVerified=true", async () => {
    const home = makeTemp("keelbay-d1-rsi-06-");
    vi.stubEnv("KEELBAY_HOME", home);
    vi.stubEnv("KEELBAY_LIVE_AUTH_CALLS", "0");
    const rt = createRuntime({ native: () => [] });
    const reg = () => rt.modules.service<Registry>("learning")!;
    const call = async (tool: string, input: object = {}, actor = "user"): Promise<any> =>
      rt.modules.call(actor, `keelbay_${tool}`, input);
    try {
      await seedDemoRoom(rt);
      const builder = [...rt.bus.sessions.values()].find((s) => s.alias === "builder")!.id;
      const roomId = [...rt.bus.conversations.values()].find((c) => c.kind === "room")!.id;
      const bindings = defaultModelBindings({ codex: false, antigravity: true })!;
      reg().runtime.setReadiness({ hosts: { codex: false, antigravity: true }, semantic: { ready: false } });
      await call("learning_configure", {
        enabled: ["memory", "individual", "team"],
        autoCapture: true,
        dailySteps: 800,
        idleSeconds: 1,
        paused: false,
        expectedRevision: reg().runtime.policy.revision,
        models: { bindings, dailyCalls: 300, perRoot: 64, timeoutSeconds: 60 },
      });
      const cal = reg().curator.calibration;
      vi.spyOn(cal, "report").mockReturnValue({ ...cal.report(), scope: "single_host", qualified: true });
      vi.spyOn(cal, "judgeNoise").mockReturnValue({
        worse: 0,
        same: 1,
        better: 0,
        readings: 40,
        differ: 0,
        judge: "clean-rsi06-judge",
        rawCounts: { worse: 0, same: 40, better: 0, readings: 40 },
        upperBound: { worse: 0.087625, same: 1 - 2 * 0.087625, better: 0.087625 },
      });
      vi.spyOn(reg().curator.research, "reviewed").mockReturnValue(true);
      vi.spyOn(reg().curator.research, "retained").mockReturnValue(true);
      const stepKeys = new Set<string>();
      const baseByKey = reg().runtime.byKey.bind(reg().runtime);
      vi.spyOn(reg().runtime, "byKey").mockImplementation((k: string) =>
        stepKeys.has(k)
          ? ({ state: "finished", model: { receipt: { provider: "antigravity", session: `rsi06-${k}` } } } as any)
          : baseByKey(k),
      );
      let seq = 0;
      const grantText = async (text: string) => {
        const sent = await rt.bus.send({
          conversationId: roomId,
          target: { kind: "room", id: roomId },
          senderId: "user",
          text,
          idempotencyKey: `rsi06-msg-${++seq}`,
        });
        const sr = await call("search", { roomId, query: "", limit: 30 });
        const hit = sr.matches.find((m: any) => m.messageId === sent.message.id);
        const sel = { refs: [hit.ref], source: roomId, recipient: builder, allowLearning: true, objective: "RSI06" };
        const pv = await call("context_preview", sel);
        const g = await call("context_grant", { selection: sel, preview: pv.preview, idempotencyKey: `rsi06-g-${seq}` });
        return g.id as string;
      };
      const mkPermit = async () => grantText("keelbay.replay/1 " + randomBytes(16).toString("hex"));

      // 1) Runtime sample.expected deterministic oracle sets evaluatorVerified=true & evidenceType="deterministic"!
      const set = await call("replay_reserve", {
        cases: [
          { partition: "source", grant: await mkPermit(), sample: { family: "det-src", task: "Sum 2+2", expected: "4" } },
          { partition: "unseen", grant: await mkPermit(), sample: { family: "det-u1", task: "Sum 3+3", expected: "6" } },
          { partition: "unseen", grant: await mkPermit(), sample: { family: "det-u2", task: "Sum 4+4", expected: "8" } },
          { partition: "unseen", grant: await mkPermit(), sample: { family: "det-u3", task: "Sum 5+5", expected: "10" } },
          { partition: "protection", grant: await mkPermit(), sample: { family: "det-p1", task: "Sum 1+1", expected: "2" } },
        ],
      });
      const propGrant = await grantText("Deterministic arithmetic practice");
      const prop = await call("individual_propose", {
        topic: "Arithmetic Practice",
        scope: { kind: "room", id: roomId },
        grants: [propGrant],
        method: {
          kind: "playbook",
          instructions: "Compute exact sums.",
          applies: "Arithmetic",
          excludes: "None",
          rules: [{ id: "r_arith", principle: "Exact sums", except: "None", verify: "Match expected", stop: "Escalate" }],
        },
      });
      const studyKey = "study-rsi06-e2e";
      const curSet = reg().curator.replay.sets.get(set.id)!;
      const boundSet = {
        ...curSet,
        study: studyKey,
        comparisonGroup: { id: "cg-shared-team", studies: [studyKey], maxSiblings: 1, sealedAt: new Date().toISOString() },
      };
      const vRec = reg().version(prop.id)!;
      const aRec = rt.store.records<any>("learning.assets").get(prop.assetId)!;
      const patchedV = { ...vRec, study: studyKey };
      const patchedA = { ...aRec, versions: aRec.versions.map((vv: any) => (vv.id === prop.id ? patchedV : vv)) };
      rt.store.command(rt.bus, (tx) => {
        rt.store.putRecord(tx, "curator.sets", set.id, boundSet);
        coreMod.put(tx, rt.store.records<any>("curator.sets"), set.id, boundSet);
        rt.store.putRecord(tx, "learning.assets", patchedA.id, patchedA);
        coreMod.put(tx, (reg() as any).assets, patchedA.id, patchedA);
        coreMod.put(tx, (reg() as any).versions, patchedV.id, patchedV);
        const ak = "ak-d1v2-rsi06-e2e";
        const assessRec = {
          key: ak,
          mode: "individual",
          refs: ["assess", roomId, "", "", propGrant],
          scope: { kind: "room", id: roomId },
          actor: builder,
          outcome: "loss",
          why: "test",
          at: new Date().toISOString(),
        };
        rt.store.putRecord(tx, "curator.readings", ak, assessRec);
        coreMod.put(tx, (reg().curator.research as any).readings, ak, assessRec);
        const jObj = {
          id: "job-d1v2-rsi06-e2e",
          mode: "individual",
          purpose: "learning_study",
          refs: ["study", "", set.id, ak],
          cursor: 0,
          steps: 1,
          startEpoch: 1,
          provider: "isolated-model",
          account: "native",
          createdAt: new Date().toISOString(),
          state: "finished",
          model: {
            mode: "individual",
            role: "learning_study",
            refs: ["study", "", set.id, ak],
            key: studyKey,
            root: "root-d1v2-rsi06-e2e",
            route: bindings.learning_study!,
            revision: 1,
            inputHash: "h",
            authorization: "a",
            charge: "recorded",
          },
        };
        rt.store.putRecord(tx, "learning.jobs", jObj.id, jObj);
        coreMod.put(tx, rt.store.records<any>("learning.jobs"), jObj.id, jObj);
      });
      const ticket = await call("replay_begin", { version: patchedV.id, hash: patchedV.hash, set: set.id, repeats: 1 });
      const rep0 = await call("replay_report", { ticket: ticket.id });
      const setObj = reg().curator.replay.sets.get(rep0.ticket.set)!;
      for (const s of rep0.steps.filter((x: any) => x.choice === "base" || x.choice === "candidate")) {
        const slot = setObj.cases[s.index]!;
        const sample = reg().curator.replay.sets.open(slot);
        const req = reg().curator.replay.stepRequest(ticket.id, s.step);
        stepKeys.add(req.key);
        const step = reg().curator.replay.prepare(req);
        const ans = s.choice === "candidate" ? sample.expected! : slot.partition === "protection" ? sample.expected! : "WRONG";
        rt.store.command(rt.bus, (tx) => step.accept(JSON.stringify({ result: ans, basis: "verified" }), tx));
      }
      for (const s of rep0.steps.filter((x: any) => x.choice === "forward" || x.choice === "reverse")) {
        const slot = setObj.cases[s.index]!;
        const req = reg().curator.replay.stepRequest(ticket.id, s.step);
        stepKeys.add(req.key);
        const step = reg().curator.replay.prepare(req);
        const winner = slot.partition === "protection" ? "tie" : s.choice === "reverse" ? "A" : "B";
        const quote = String(reg().curator.replay.sets.open(slot).task).slice(0, 6);
        rt.store.command(rt.bus, (tx) => step.accept(JSON.stringify({ winner, basis: "verified", quote }), tx));
      }
      const repFinal = await call("replay_report", { ticket: ticket.id });
      expect(repFinal.evidenceType).toBe("deterministic");
      expect(repFinal.results.filter((r: any) => r.partition === "unseen" && r.win).length).toBeGreaterThanOrEqual(3);

      // 2) Multi-ticket shared Team comparisonGroup Ind-only attribution:
      //    When a continuation set has comparisonGroup + team sample, pooled qualification attributes unseen wins to builder!
      const set2 = await call("replay_reserve", {
        cases: [
          { partition: "source", grant: await mkPermit(), sample: { family: "det-src2", task: "Sum 6+6", expected: "12" } },
          { partition: "unseen", grant: await mkPermit(), sample: { family: "det-u4", task: "Sum 7+7", expected: "14" } },
          { partition: "unseen", grant: await mkPermit(), sample: { family: "det-u5", task: "Sum 9+9", expected: "18" } },
          { partition: "protection", grant: await mkPermit(), sample: { family: "det-p2", task: "Sum 8+8", expected: "16" } },
        ],
      });
      const ticket2 = await call("replay_begin", { version: patchedV.id, hash: patchedV.hash, set: set2.id, repeats: 1, continuation: true });
      const rep2Init = await call("replay_report", { ticket: ticket2.id });
      const set2Live = reg().curator.replay.sets.get(rep2Init.ticket.set)!;
      for (const s of rep2Init.steps.filter((x: any) => x.choice === "base" || x.choice === "candidate")) {
        const slot = set2Live.cases[s.index]!;
        const sample = reg().curator.replay.sets.open(slot);
        const req = reg().curator.replay.stepRequest(ticket2.id, s.step);
        stepKeys.add(req.key);
        const step = reg().curator.replay.prepare(req);
        const ans = s.choice === "candidate" ? sample.expected! : slot.partition === "protection" ? sample.expected! : "WRONG";
        rt.store.command(rt.bus, (tx) => step.accept(JSON.stringify({ result: ans, basis: "verified" }), tx));
      }
      for (const s of rep2Init.steps.filter((x: any) => x.choice === "forward" || x.choice === "reverse")) {
        const slot = set2Live.cases[s.index]!;
        const req = reg().curator.replay.stepRequest(ticket2.id, s.step);
        stepKeys.add(req.key);
        const step = reg().curator.replay.prepare(req);
        const winner = slot.partition === "protection" ? "tie" : s.choice === "reverse" ? "A" : "B";
        const quote = String(reg().curator.replay.sets.open(slot).task).slice(0, 6);
        rt.store.command(rt.bus, (tx) => step.accept(JSON.stringify({ winner, basis: "verified", quote }), tx));
      }
      const rep1Final = await call("replay_report", { ticket: ticket.id });
      const rep2Final = await call("replay_report", { ticket: ticket2.id });
      expect(rep1Final.qualified).toBe(true);
      expect(rep1Final.evidenceType).toBe("deterministic");
      expect(rep2Final.results.every((r: any) => r.evidenceType === "deterministic" && r.compliant === true)).toBe(true);
      const multiQual = reg().curator.replay.summary(reg().version(prop.id)!);
      expect(multiQual?.wins).toBe(7);
      expect(multiQual?.total).toBe(9);
      expect((multiQual as any)?.unfit).toBe(false);
    } finally {
      rt.modules.close();
      rt.store.close();
    }
  });

  it("D-TDD-RSI-07: exact OBF zHalf(alpha), Playbook verifier-only diff, judge_changed drift reason, and positive evolution quota at dailyCalls=60", async () => {
    // 1) Exact zHalf(alpha) for OBF alpha spending (not hardcoded 1.96!)
    // At alpha=0.02, K=2, k=1: zHalf(0.02) = Phi^-1(0.99) ≈ 2.326348 -> zHalf * sqrt(2) ≈ 3.28995 -> 2*(1-Phi(3.28995)) ≈ 0.001002
    // (Old hardcoded 1.96 gave 2*(1-Phi(2.7718)) ≈ 0.005575 — over 5.5x wrong!)
    const obf02 = alphaForLook(0.02, { mode: "alpha_spending", method: "obf", lookIndex: 1, maxLooks: 2 });
    expect(obf02).toBeCloseTo(0.001002, 4);
    // At alpha=0.10, K=2, k=1: zHalf(0.10) = Phi^-1(0.95) ≈ 1.64485 -> zHalf * sqrt(2) ≈ 2.32617 -> 2*(1-Phi(2.32617)) ≈ 0.02001
    const obf10 = alphaForLook(0.10, { mode: "alpha_spending", method: "obf", lookIndex: 1, maxLooks: 2 });
    expect(obf10).toBeCloseTo(0.02001, 3);

    // 2) Playbook editing ONLY verifier counts in computePackageEditDelta!
    const basePb: any = {
      kind: "playbook",
      instructions: "Follow rules.",
      applies: "Code review",
      excludes: "None",
      rules: [{ id: "r1", principle: "Check", except: "None", verify: "Run tests", stop: "Escalate" }],
      verifier: { kind: "fields", required: ["summary"] },
    };
    const nextPb: any = {
      ...basePb,
      verifier: { kind: "fields", required: ["summary", "risks"] },
    };
    const delta = computePackageEditDelta(basePb, nextPb);
    expect(delta.metaEdits).toBeGreaterThanOrEqual(1);
    expect(delta.delta).toBeGreaterThanOrEqual(1);

    // 3) Judge-only route change marks driftReason='judge_changed' AND dailyCalls=60 keeps positive evolution quota!
    const home = makeTemp("keelbay-d1-rsi-07-");
    vi.stubEnv("KEELBAY_HOME", home);
    vi.stubEnv("KEELBAY_LIVE_AUTH_CALLS", "0");
    const rt = createRuntime({ native: () => [] });
    const reg = () => rt.modules.service<Registry>("learning")!;
    try {
      await seedDemoRoom(rt);
      const bindings = defaultModelBindings({ codex: true, antigravity: true })!;
      reg().runtime.setReadiness({ hosts: { codex: true, antigravity: true }, semantic: { ready: false } });
      await rt.modules.call("user", "keelbay_learning_configure", {
        enabled: ["memory", "individual", "team"],
        autoCapture: true,
        dailySteps: 200,
        idleSeconds: 1,
        paused: false,
        expectedRevision: reg().runtime.policy.revision,
        models: { bindings, dailyCalls: 60, perRoot: 20, timeoutSeconds: 60 },
      });

      const ov = (await rt.modules.call("user", "keelbay_learning_overview", {})) as any;
      // With dailyCalls=60, realCalibrationDailyCap MUST leave positive headroom for evolution!
      expect(ov.realCalibrationDailyCap).toBeLessThan(60);
      expect(60 - ov.realCalibrationDailyCap - (ov.memoryReservedFloor ?? 0)).toBeGreaterThan(0);

      // Enroll and check a regression case under initial env, then change ONLY replay_judge route -> drift reason MUST be "judge_changed"!
      const roomId = [...rt.bus.conversations.values()].find((c) => c.kind === "room")!.id;
      const initialEnvFp = reg().curator.replay.currentEnvFingerprint(bindings.replay_execution, bindings.replay_judge);
      rt.store.command(rt.bus, (tx) => {
        const enrolled = reg().curator.regression.enrollCase(tx, {
          root: "work:drift-judge-1",
          actor: "s_builder",
          roomId,
          task: "Verify judge drift",
          ruleVersion: "v1",
          source: "went_well",
          family: "fam:drift",
          tier: "standard",
        });
        if (enrolled) {
          reg().curator.regression.recordCaseCheck(tx, enrolled.id, {
            checkedAt: new Date().toISOString(),
            envFingerprint: initialEnvFp,
            verdict: "pass",
          });
        }
      });
      const judgeCandidates = (ov.roleRoutes?.replay_judge ?? []) as { provider: string; model: string; effort: string }[];
      const altJudge = judgeCandidates.find(
        (r) =>
          r.provider !== bindings.replay_judge!.provider ||
          r.model !== bindings.replay_judge!.model ||
          r.effort !== bindings.replay_judge!.effort,
      );
      expect(altJudge).toBeTruthy();
      const updatedBindings = {
        ...bindings,
        replay_judge: altJudge!,
      };
      await rt.modules.call("user", "keelbay_learning_configure", {
        enabled: ["memory", "individual", "team"],
        autoCapture: true,
        dailySteps: 200,
        idleSeconds: 1,
        paused: false,
        expectedRevision: reg().runtime.policy.revision,
        models: { bindings: updatedBindings, dailyCalls: 60, perRoot: 20, timeoutSeconds: 60 },
      });
      const cases = [...rt.store.records<any>("curator.regression_cases").values()];
      expect(cases.some((c) => c.driftReasons?.includes("judge_changed"))).toBe(true);
    } finally {
      rt.modules.close();
      rt.store.close();
    }
  });

  it("D-TDD-RSI-08: integrates RAQS 4-arm subtraction RSI ablation and full-cost F/s ROI into mechanism-ledger/research", () => {
    const evalAblation = (mechanismLedgerMod as any).evaluateFourArmAblation;
    const compareRoi = (mechanismLedgerMod as any).compareRsiInterventionRoi;
    expect(typeof evalAblation).toBe("function");
    expect(typeof compareRoi).toBe("function");

    // Redundant-twin bundle-deletion trap MUST be blocked!
    const twinRes = evalAblation({
      ruleA: { id: "rule-a", label: "Rule A", maintenanceCost: 2 },
      ruleB: { id: "rule-b", label: "Rule B", maintenanceCost: 1 },
      arms: {
        all: { tasks: 20, hardPassRate: 1.0, qualityScore: 0.95, costPerTask: 10 },
        a_only: { tasks: 20, hardPassRate: 1.0, qualityScore: 0.95, costPerTask: 8 },
        b_only: { tasks: 20, hardPassRate: 1.0, qualityScore: 0.95, costPerTask: 7 },
        none: { tasks: 20, hardPassRate: 0.65, qualityScore: 0.60, costPerTask: 5 },
      },
    });
    expect(twinRes.bundleDeletionBlocked).toBe(true);
    expect(twinRes.singleRemovalDeceptionDetected).toBe(true);
    expect(twinRes.recommendedAction).toBe("drop_a_only");

    // Full-cost F/s ROI with s <= 0 reports no_positive_breakeven and prefers lowest-maintenance fallback!
    const roiRes = compareRoi({
      qualityFloor: 0.9,
      plannedDeliveriesHorizon: 100,
      measurements: [
        {
          tier: "no_assist",
          tasksEvaluated: 50,
          qualifiedPassRate: 0.92,
          costs: { researchCost: 0, calibrationCost: 0, maintenanceCost: 0, replayCostPerRun: 0, runtimeCostPerRun: 10, humanReviewCostPerRun: 2, rsiTaxPerRun: 0 },
        },
        {
          tier: "bounded_short_note",
          tasksEvaluated: 50,
          qualifiedPassRate: 0.93,
          costs: { researchCost: 5, calibrationCost: 0, maintenanceCost: 1, replayCostPerRun: 0, runtimeCostPerRun: 10, humanReviewCostPerRun: 2, rsiTaxPerRun: 1.5 },
        },
        {
          tier: "formal_rsi",
          tasksEvaluated: 50,
          qualifiedPassRate: 0.93,
          costs: { researchCost: 200, calibrationCost: 100, maintenanceCost: 50, replayCostPerRun: 3, runtimeCostPerRun: 10, humanReviewCostPerRun: 2, rsiTaxPerRun: 4 },
        },
      ],
    });
    const formalRow = roiRes.rows.find((r: any) => r.tier === "formal_rsi");
    expect(formalRow.breakevenStatus).toBe("no_positive_breakeven");
    expect(roiRes.fallbackTriggered).toBe(true);
    expect(roiRes.recommendedTier).toBe("no_assist");
  });

  it("Post-H1 Replay Guard Cache: caches (guardSetDigest, sampleKey, answerDigest) in Replay read path and invalidates immediately on guard mutation", async () => {
    const home = makeTemp("keelbay-d1-guard-cache-");
    vi.stubEnv("KEELBAY_HOME", home);
    const rt = createRuntime({ native: () => [] });
    const reg = () => rt.modules.service<Registry>("learning")!;
    try {
      const guardSvc = rt.modules.service<any>("sandbox-guard")!;
      guardSvc.register({
        id: "cache-test-guard",
        source: "owner:d1-cache",
        dependencyVersions: { "js:es2024": "1" },
        inputSchema: '{"type":"object"}',
        resourceLimits: { timeoutMs: 1200, cpuSeconds: 1, maxHeapMiB: 32, network: "none", fs: "none" },
        adopted: true,
        code: 'return input.result.includes("BAD_TOK") ? "reject" : "ok";',
      });

      const evalSpy = vi.spyOn(guardSvc, "evaluate");
      const replayAny = reg().curator.replay as any;
      const sample = { family: "cache-fam", task: "Check cache" };
      const ansOk = { result: "clean output", basis: "ok" };

      expect(replayAny.candidateGuardRejected(sample, ansOk)).toBe(false);
      expect(replayAny.candidateGuardRejected(sample, ansOk)).toBe(false);
      // Second identical read MUST hit cache -> guardSvc.evaluate invoked ONLY ONCE!
      expect(evalSpy).toHaveBeenCalledTimes(1);

      // Mutating learning.guards (adding a stricter guard) MUST immediately invalidate cache!
      guardSvc.register({
        id: "cache-test-guard-2",
        source: "owner:d1-cache",
        dependencyVersions: { "js:es2024": "1" },
        inputSchema: '{"type":"object"}',
        resourceLimits: { timeoutMs: 1200, cpuSeconds: 1, maxHeapMiB: 32, network: "none", fs: "none" },
        adopted: true,
        code: 'return input.result.includes("clean") ? "reject" : "ok";',
      });
      expect(replayAny.candidateGuardRejected(sample, ansOk)).toBe(true);
      expect(evalSpy).toHaveBeenCalledTimes(2);
    } finally {
      rt.modules.close();
      rt.store.close();
    }
  });

  it("D-TDD-MEM-02: temporary captureDisabledScopes pause preserves pendingKeys (does not markDone) and catches up after re-enable while revoked still marks done", async () => {
    const home = makeTemp("keelbay-d1-mem-02-");
    vi.stubEnv("KEELBAY_HOME", home);
    vi.stubEnv("KEELBAY_LIVE_AUTH_CALLS", "0");
    const rt = createRuntime({ native: () => [] });
    const reg = () => rt.modules.service<Registry>("learning")!;
    try {
      await seedDemoRoom(rt);
      const roomId = [...rt.bus.conversations.values()].find((c) => c.kind === "room")!.id;
      const bindings = defaultModelBindings({ codex: false, antigravity: true })!;
      reg().runtime.setReadiness({ hosts: { codex: false, antigravity: true }, semantic: { ready: false } });
      await rt.modules.call("user", "keelbay_learning_configure", {
        enabled: ["memory"],
        autoCapture: true,
        backfill: "on",
        captureDisabledScopes: [],
        dailySteps: 200,
        idleSeconds: 1,
        paused: false,
        expectedRevision: reg().runtime.policy.revision,
        models: { bindings, dailyCalls: 200, perRoot: 40, timeoutSeconds: 60 },
      });

      const autoCapture = rt.modules.service("memory")!.autoCapture;
      // Send 3 user messages so they enter pendingKeys
      for (let i = 1; i <= 3; i++) {
        await rt.bus.send({
          conversationId: roomId,
          target: { kind: "room", id: roomId },
          senderId: "user",
          text: `Remember preference detail number ${i} for our deployment checklist.`,
          idempotencyKey: `d1-mem02-msg-${i}`,
        });
      }
      autoCapture.persistPending();

      // Temporarily pause capture for roomId via captureDisabledScopes
      await rt.modules.call("user", "keelbay_learning_configure", {
        enabled: ["memory"],
        autoCapture: true,
        backfill: "on",
        captureDisabledScopes: [`room:${roomId}`],
        dailySteps: 200,
        idleSeconds: 1,
        paused: false,
        expectedRevision: reg().runtime.policy.revision,
        models: { bindings, dailyCalls: 200, perRoot: 40, timeoutSeconds: 60 },
      });
      autoCapture.flush(true);

      // Pending keys MUST still be retained (NOT marked done!) while paused!
      const wmsPaused = [...rt.store.records<any>("memory.watermarks").values()].filter((w) => w.source === roomId);
      expect(wmsPaused.length).toBeGreaterThan(0);
      const pendingWhilePaused = wmsPaused.reduce((s, w) => s + (w.pendingKeys?.length ?? 0), 0);
      expect(pendingWhilePaused).toBeGreaterThanOrEqual(3);

      // Re-enable roomId -> flush(true) MUST schedule backfill catching up all 3 pending turns!
      await rt.modules.call("user", "keelbay_learning_configure", {
        enabled: ["memory"],
        autoCapture: true,
        backfill: "on",
        captureDisabledScopes: [],
        dailySteps: 200,
        idleSeconds: 1,
        paused: false,
        expectedRevision: reg().runtime.policy.revision,
        models: { bindings, dailyCalls: 200, perRoot: 40, timeoutSeconds: 60 },
      });
      const flushRes = autoCapture.flush(true);
      expect(flushRes.scheduledBackfill).toBeGreaterThanOrEqual(1);
    } finally {
      rt.modules.close();
      rt.store.close();
    }
  });

  it("D-TDD-MEM-03 + D1V2-08: applyLosslessMaintenance rejects widening merge/rescope BEFORE propose() leaving 0 orphan candidate versions in SQLite", async () => {
    const home = makeTemp("keelbay-d1-mem-03-");
    vi.stubEnv("KEELBAY_HOME", home);
    const rt = createRuntime({ native: () => [] });
    const reg = () => rt.modules.service<Registry>("learning")!;
    const call = async (tool: string, input: object = {}, actor = "user"): Promise<any> =>
      rt.modules.call(actor, `keelbay_${tool}`, input);
    try {
      await seedDemoRoom(rt);
      await call("learning_configure", {
        enabled: ["memory"],
        dailySteps: 200,
        idleSeconds: 1,
        paused: false,
        expectedRevision: reg().runtime.policy.revision,
      });
      const builder = [...rt.bus.sessions.values()].find((s) => s.alias === "builder")!.id;
      const roomId = [...rt.bus.conversations.values()].find((c) => c.kind === "room")!.id;
      const sent = await rt.bus.send({
        conversationId: roomId,
        target: { kind: "room", id: roomId },
        senderId: "user",
        text: "Session-only rule for preflight orphan test.",
        idempotencyKey: "d1v2-mem03-msg",
      });
      const sr = await call("search", { roomId, query: "Session-only rule", limit: 10 });
      const hit = sr.matches.find((m: any) => m.messageId === sent.message.id);
      const sel = { refs: [hit.ref], source: roomId, recipient: builder, allowLearning: true, objective: "mem03" };
      const pv = await call("context_preview", sel);
      const g = await call("context_grant", { selection: sel, preview: pv.preview, idempotencyKey: "d1v2-mem03-g" });

      const v1 = await call("memory_propose", {
        topic: "PreflightTestA",
        kind: "fact",
        scope: { kind: "room", id: roomId },
        grants: [g.id],
        content: "Rule A for preflight orphan test.",
      });
      await call("asset_decide", {
        assetId: v1.assetId,
        expectedRevision: v1.revision,
        version: v1.id,
        hash: v1.hash,
        action: "adopt",
        reason: "Adopt v1",
      });
      // Create a second distinct version for another reader (`lead`) so merging or rescoping to a reader mismatch fails preflight BEFORE `r.propose()`!
      const lead = [...rt.bus.sessions.values()].find((s) => s.alias === "lead")!.id;
      const selLead = { refs: [hit.ref], source: roomId, recipient: lead, allowLearning: true, objective: "mem03-lead" };
      const pvLead = await call("context_preview", selLead);
      const gLead = await call("context_grant", { selection: selLead, preview: pvLead.preview, idempotencyKey: "d1v2-mem03-g-lead" });
      const v2 = await call("memory_propose", {
        topic: "PreflightTestB",
        kind: "fact",
        scope: { kind: "room", id: roomId },
        grants: [gLead.id],
        content: "Rule B for preflight orphan test.",
      });
      await call("asset_decide", {
        assetId: v2.assetId,
        expectedRevision: v2.revision,
        version: v2.id,
        hash: v2.hash,
        action: "adopt",
        reason: "Adopt v2",
      });

      const versionsBefore = [...reg().allVersions()].length;
      const assetsBefore = rt.store.records("learning.assets").size;
      const v1Obj = reg().version(v1.id)!;
      const v2Obj = reg().version(v2.id)!;
      const proposeSpy = vi.spyOn(reg(), "propose");

      // 1) Illegal widening rescope (room -> workspace) AND mismatched-reader rescope (room -> wrong session) MUST reject BEFORE propose()!
      const resRescopeWiden = rt.store.command(rt.bus, (tx) =>
        applyLosslessMaintenance(
          reg(),
          tx,
          { action: "rescope", reason: "Attempt illegal widening", targetScope: { kind: "workspace" } },
          [v1Obj],
        ),
      );
      expect(resRescopeWiden).toBeUndefined();
      const resRescopeWrongSession = rt.store.command(rt.bus, (tx) =>
        applyLosslessMaintenance(
          reg(),
          tx,
          { action: "rescope", reason: "Attempt wrong session", targetScope: { kind: "session", id: lead } },
          [v1Obj],
        ),
      );
      expect(resRescopeWrongSession).toBeUndefined();
      expect(proposeSpy).not.toHaveBeenCalled();

      // 2) Mismatched-reader merge ([v1Obj (builder), v2Obj (lead)]) AND duplicate-target merge ([v1Obj, v1Obj]) MUST reject BEFORE propose()!
      const resMergeMismatch = rt.store.command(rt.bus, (tx) =>
        applyLosslessMaintenance(
          reg(),
          tx,
          { action: "merge", reason: "Attempt cross-reader merge" },
          [v1Obj, v2Obj],
        ),
      );
      expect(resMergeMismatch).toBeUndefined();
      const resMergeDup = rt.store.command(rt.bus, (tx) =>
        applyLosslessMaintenance(
          reg(),
          tx,
          { action: "merge", reason: "Attempt duplicate merge" },
          [v1Obj, v1Obj],
        ),
      );
      expect(resMergeDup).toBeUndefined();
      expect(proposeSpy).not.toHaveBeenCalled();

      // Strictly 0 orphan candidates left in memory OR SQLite!
      expect([...reg().allVersions()].length).toBe(versionsBefore);
      expect(rt.store.records("learning.assets").size).toBe(assetsBefore);
    } finally {
      rt.modules.close();
      rt.store.close();
    }
  });

  it("D-TDD-MEM-05: 15 KiB first-hit memory/skill recall attaches requiredOriginal + exact keelbay_read handle instead of silently trimming", async () => {
    const home = makeTemp("keelbay-d1-mem-05-");
    vi.stubEnv("KEELBAY_HOME", home);
    const rt = createRuntime({ native: () => [] });
    const call = async (tool: string, input: object = {}, actor = "user"): Promise<any> =>
      rt.modules.call(actor, `keelbay_${tool}`, input);
    try {
      await seedDemoRoom(rt);
      await call("learning_configure", {
        enabled: ["memory"],
        dailySteps: 200,
        idleSeconds: 1,
        paused: false,
        expectedRevision: rt.modules.service<Registry>("learning")!.runtime.policy.revision,
      });
      const builder = [...rt.bus.sessions.values()].find((s) => s.alias === "builder")!.id;
      const roomId = [...rt.bus.conversations.values()].find((c) => c.kind === "room")!.id;
      const bigText = "ZephyrLongOriginalToken " + "Detailed policy rule line.\n".repeat(700);
      expect(Buffer.byteLength(bigText, "utf8")).toBeGreaterThan(15_000);
      const sent = await rt.bus.send({
        conversationId: roomId,
        target: { kind: "room", id: roomId },
        senderId: "user",
        text: bigText,
        idempotencyKey: "d1-mem05-big",
      });
      const sr = await call("search", { roomId, query: "ZephyrLongOriginalToken", limit: 10 });
      const hit = sr.matches.find((m: any) => m.messageId === sent.message.id);
      const sel = { refs: [hit.ref], source: roomId, recipient: builder, allowLearning: true, objective: "mem05" };
      const pv = await call("context_preview", sel);
      const g = await call("context_grant", { selection: sel, preview: pv.preview, idempotencyKey: "d1-mem05-g" });

      // Create a 15.5 KiB adopted memory entry (triggering > 13 KiB first-hit recall budget trim)
      // and verify it attaches requiredOriginal + exact keelbay_read handle instead of silently dropping!
      const prop = rt.store.command(rt.bus, (tx) =>
        rt.modules.service<Registry>("learning")!.propose(
          tx,
          "memory",
          {
            topic: "ZephyrLongOriginalToken",
            scope: { kind: "room", id: roomId },
            grants: [g.id],
          },
          "fact",
          bigText.slice(0, 15_500),
        ),
      );
      const propDesc = rt.modules.service<Registry>("learning")!.describe(prop);
      await call("asset_decide", {
        assetId: prop.assetId,
        expectedRevision: propDesc.revision,
        version: prop.id,
        hash: prop.hash,
        action: "adopt",
        reason: "Adopt oversized test memory",
      });

      const recalled = await call(
        "memory_search",
        { roomId, query: "ZephyrLongOriginalToken", ranked: true },
        builder,
      );
      expect(recalled.entries.length).toBeGreaterThan(0);
      const first = recalled.entries[0];
      expect(first.requiredOriginal).toBeTruthy();
      expect(first.requiredOriginal.ref).toBe(`memory:${prop.id}`);
      expect(typeof first.requiredOriginal.hash).toBe("string");
      expect(first.requiredOriginal.total).toBeGreaterThan(13 * 1024);
      const readRes = await call("read", { ref: first.requiredOriginal.ref, roomId }, builder);
      expect(readRes.text).toContain("ZephyrLongOriginalToken");
      expect(readRes.nextOffset).not.toBeNull();
      // D1V2-08: pagination continuation notice for memory: MUST say "This memory continues", not "This skill continues"!
      expect(readRes.notice).toContain("This memory continues.");
      expect(readRes.notice).not.toContain("This skill continues.");
    } finally {
      rt.modules.close();
      rt.store.close();
    }
  });

  it("D-TDD-MEM-06: summaryTaint invalidates old HandoffBrief on memory withdrawal, LOCAL_PATH_PATTERN blocks /tmp /Volumes ~/, and all 4 modules share one CJK+Latin tokenizer", async () => {
    // 1) Shared tokenizer exported from retrieval.ts and consumed by memory-ledger, memory-capture, mechanism-ledger
    expect(typeof (retrievalMod as any).tokenizeText).toBe("function");
    for (const rel of [
      "packages/daemon/src/modules/learning/memory-ledger.ts",
      "packages/daemon/src/modules/learning/memory-capture.ts",
      "packages/daemon/src/modules/learning/mechanism-ledger.ts",
    ]) {
      const src = readFileSync(join(repoRoot, rel), "utf8");
      expect(src).toContain("tokenizeText");
    }

    // 2) LOCAL_PATH_PATTERN blocks /tmp/, /Volumes/, and ~/
    const resSrc = readFileSync(join(repoRoot, "packages/daemon/src/modules/learning/memory-resolution.ts"), "utf8");
    const m = /const LOCAL_PATH_PATTERN = (\/.+\/[gimsuy]*);/.exec(resSrc);
    expect(m).toBeTruthy();
    const re = eval(m![1]!);
    expect(re.test("/tmp/leak.txt")).toBe(true);
    expect(re.test("/Volumes/ExternalDisk/data.csv")).toBe(true);
    expect(re.test("~/private-notes.md")).toBe(true);

    // 3) summaryTaint invalidates stale HandoffBrief when memory m1 is withdrawn
    const home = makeTemp("keelbay-d1-mem-06-");
    vi.stubEnv("KEELBAY_HOME", home);
    const rt = createRuntime({ native: () => [] });
    const call = async (tool: string, input: object = {}, actor = "user"): Promise<any> =>
      rt.modules.call(actor, `keelbay_${tool}`, input);
    try {
      await seedDemoRoom(rt);
      await call("learning_configure", {
        enabled: ["memory"],
        dailySteps: 200,
        idleSeconds: 1,
        paused: false,
        expectedRevision: rt.modules.service<Registry>("learning")!.runtime.policy.revision,
      });
      const builder = [...rt.bus.sessions.values()].find((s) => s.alias === "builder")!.id;
      const roomId = [...rt.bus.conversations.values()].find((c) => c.kind === "room")!.id;
      const sent = await rt.bus.send({
        conversationId: roomId,
        target: { kind: "room", id: roomId },
        senderId: "user",
        text: "TaintSecretRule99: never expose internal fee multiplier.",
        idempotencyKey: "d1-mem06-msg",
      });
      const sr = await call("search", { roomId, query: "TaintSecretRule99", limit: 10 });
      const hit = sr.matches.find((m: any) => m.messageId === sent.message.id);
      const sel = { refs: [hit.ref], source: roomId, recipient: builder, allowLearning: true, objective: "mem06" };
      const pv = await call("context_preview", sel);
      const g = await call("context_grant", { selection: sel, preview: pv.preview, idempotencyKey: "d1-mem06-g" });
      const prop = await call("memory_propose", {
        topic: "TaintSecretRule99",
        kind: "fact",
        scope: { kind: "room", id: roomId },
        grants: [g.id],
        content: "TaintSecretRule99: never expose internal fee multiplier.",
      });
      await call("asset_decide", {
        assetId: prop.assetId,
        expectedRevision: prop.revision,
        version: prop.id,
        hash: prop.hash,
        action: "adopt",
        reason: "Adopt m1",
      });

      const hbBefore = await call("handoff_brief", { roomId });
      expect(hbBefore.summaryTaint?.tainted).toBe(false);
      // Withdraw memory m1 -> provenance epoch advances & summaryTaint marks previous brief tainted!
      const desc = rt.modules.service<Registry>("learning")!.describe(rt.modules.service<Registry>("learning")!.version(prop.id)!);
      await call("asset_decide", {
        assetId: prop.assetId,
        expectedRevision: desc.revision,
        version: prop.id,
        hash: prop.hash,
        action: "withdraw",
        reason: "Withdraw m1",
      });
      const hbSvc = rt.modules.service<any>("handoff-brief")!;
      expect(typeof hbSvc.isBriefTainted).toBe("function");
      expect(hbSvc.isBriefTainted(hbBefore)).toBe(true);
    } finally {
      rt.modules.close();
      rt.store.close();
    }
  });

  it("D-TDD-TAX-03: max-size valid method recalls within methodBudget (0 422) and searchableAssetText strips method.excludes", async () => {
    const home = makeTemp("keelbay-d1-tax-03-");
    vi.stubEnv("KEELBAY_HOME", home);
    const rt = createRuntime({ native: () => [] });
    const call = async (tool: string, input: object = {}, actor = "user"): Promise<any> =>
      rt.modules.call(actor, `keelbay_${tool}`, input);
    try {
      await seedDemoRoom(rt);
      await call("learning_configure", {
        enabled: ["memory"],
        dailySteps: 200,
        idleSeconds: 1,
        paused: false,
        expectedRevision: rt.modules.service<Registry>("learning")!.runtime.policy.revision,
      });
      const lead = [...rt.bus.sessions.values()].find((s) => s.alias === "lead")!.id;
      const roomId = [...rt.bus.conversations.values()].find((c) => c.kind === "room")!.id;
      const sent = await rt.bus.send({
        conversationId: roomId,
        target: { kind: "room", id: roomId },
        senderId: "user",
        text: "Abstract collaboration workflow for release auditing.",
        idempotencyKey: "d1-tax03-msg",
      });
      const sr = await call("search", { roomId, query: "release auditing", limit: 10 });
      const hit = sr.matches.find((m: any) => m.messageId === sent.message.id);
      const sel = { refs: [hit.ref], source: roomId, recipient: lead, allowLearning: true, objective: "tax03" };
      const pv = await call("context_preview", sel);
      const g = await call("context_grant", { selection: sel, preview: pv.preview, idempotencyKey: "d1-tax03-g" });

      // Max valid abstractMethodBody (instructions ~3900B + applies + excludes > 4096B total JSON!)
      const maxMethodContent = JSON.stringify({
        kind: "method",
        applies: "Release audit workflow",
        excludes: "ExcludedQuantumBananas",
        instructions: "Step: verify release checklist.\n".repeat(120),
        requires: { roles: ["worker", "reviewer"], tools: [], evidence: [] },
      });
      expect(Buffer.byteLength(maxMethodContent, "utf8")).toBeGreaterThan(4096);

      const prop = await call("memory_propose", {
        topic: "MaxMethodBudgetTest",
        kind: "method",
        scope: { kind: "room", id: roomId },
        grants: [g.id],
        content: maxMethodContent,
        requires: { roles: ["worker", "reviewer"], tools: [], evidence: [] },
      });
      await call("asset_decide", {
        assetId: prop.assetId,
        expectedRevision: prop.revision,
        version: prop.id,
        hash: prop.hash,
        action: "adopt",
        reason: "Adopt max method",
      });

      // 1) Recalling max valid method MUST succeed (0 HTTP 422 method_budget_exceeded)!
      rt.modules.authorize({
        expectedRevision: rt.modules.roomRevision(roomId),
        roomId,
        sessionId: lead,
        delegate: true,
        auto: true,
        accept: true,
      });
      const okRecall = await call(
        "memory_search",
        { roomId, query: "Release audit workflow", ranked: true, planning: true },
        lead,
      );
      expect(okRecall.entries.some((e: any) => e.version === prop.id)).toBe(true);

      // D1V2-05: ContextCompiler.compile() shares canonical 9 KiB METHOD_PLANNING_BUDGET so a 4,410 B method is NEVER silently deferred!
      const method4410 = "Method rule ".repeat(370);
      expect(Buffer.byteLength(method4410, "utf8")).toBeGreaterThan(4400);
      const compiled = ContextCompiler.compile(
        { actor: lead, roomId, query: "Release audit workflow" },
        [],
        new Map([
          [
            "memory",
            () => [
              {
                module: "memory",
                version: prop.id,
                hash: prop.hash,
                kind: "method",
                topic: "Release audit workflow",
                content: method4410,
                refs: [],
                sourceCount: 1,
              },
            ],
          ],
        ]),
      );
      expect(compiled.resources.some((r) => r.version === prop.id && r.kind === "method")).toBe(true);
      expect(compiled.more.some((m) => m.version === prop.id)).toBe(false);

      // 2) Searching ONLY by term inside method.excludes MUST return 0 false hits!
      const exclRecall = await call(
        "memory_search",
        { roomId, query: "ExcludedQuantumBananas", ranked: true, planning: true },
        lead,
      );
      expect(exclRecall.entries.some((e: any) => e.version === prop.id)).toBe(false);
    } finally {
      rt.modules.close();
      rt.store.close();
    }
  });

  it("D-TDD-TAX-04: @keelbay/core learning-dto.ts and daemon asset-contract.ts share strict canonical union types with 100% parity", () => {
    expect(Array.isArray((coreMod as any).ACTIVE_ASSET_KINDS)).toBe(true);
    expect(Array.isArray((coreMod as any).ASSET_MODES)).toBe(true);
    expect(Array.isArray((coreMod as any).ASSET_STATUSES)).toBe(true);
    expect(Array.isArray((coreMod as any).SCOPE_KINDS)).toBe(true);

    const dtoSrc = readFileSync(join(repoRoot, "packages/core/src/learning-dto.ts"), "utf8");
    const contractSrc = readFileSync(join(repoRoot, "packages/daemon/src/modules/learning/asset-contract.ts"), "utf8");
    expect(contractSrc).toContain("@keelbay/core");
    expect(dtoSrc).toContain("ACTIVE_ASSET_KINDS");
    expect(dtoSrc).not.toMatch(/kind:\s*string;/);
  });

  it("D-TDD-TAX-05: removes phantom plugin_suggestion & table, strips method from backfill drafts, migrates legacy preference->usercard, and verifies lesson lifecycle", async () => {
    // 1) Phantom plugin_suggestion & curator.plugin_resolutions removed from daemon learning/
    for (const rel of [
      "packages/daemon/src/modules/learning/diagnosis.ts",
      "packages/daemon/src/modules/learning/research.ts",
      "packages/daemon/src/modules/learning/curator.ts",
    ]) {
      const src = readFileSync(join(repoRoot, rel), "utf8");
      expect(src).not.toContain("plugin_suggestion");
      expect(src).not.toContain("curator.plugin_resolutions");
    }

    // 2) memory-maintainer.ts backfill draft schema no longer contains "method" or "preference"
    const mmSrc = readFileSync(join(repoRoot, "packages/daemon/src/modules/learning/memory-maintainer.ts"), "utf8");
    expect(mmSrc).not.toMatch(/const entry = z\.enum\([^)]*"method"/);
    expect(mmSrc).not.toMatch(/z\.enum\(\[\.\.\.entry\.options,\s*"preference"/);

    // 3) Legacy persisted "preference" idempotently migrates to "usercard" on restart + "lesson" full lifecycle works!
    const home = makeTemp("keelbay-d1-tax-05-");
    vi.stubEnv("KEELBAY_HOME", home);
    const rt = createRuntime({ native: () => [] });
    const call = async (tool: string, input: object = {}, actor = "user"): Promise<any> =>
      rt.modules.call(actor, `keelbay_${tool}`, input);
    try {
      await seedDemoRoom(rt);
      await call("learning_configure", {
        enabled: ["memory"],
        dailySteps: 200,
        idleSeconds: 1,
        paused: false,
        expectedRevision: rt.modules.service<Registry>("learning")!.runtime.policy.revision,
      });
      const builder = [...rt.bus.sessions.values()].find((s) => s.alias === "builder")!.id;
      const roomId = [...rt.bus.conversations.values()].find((c) => c.kind === "room")!.id;
      const sent = await rt.bus.send({
        conversationId: roomId,
        target: { kind: "room", id: roomId },
        senderId: "user",
        text: "LessonLearned42: always verify lock ordering before worktree prune.",
        idempotencyKey: "d1-tax05-msg",
      });
      const sr = await call("search", { roomId, query: "LessonLearned42", limit: 10 });
      const hit = sr.matches.find((m: any) => m.messageId === sent.message.id);
      const sel = { refs: [hit.ref], source: roomId, recipient: builder, allowLearning: true, objective: "tax05" };
      const pv = await call("context_preview", sel);
      const g = await call("context_grant", { selection: sel, preview: pv.preview, idempotencyKey: "d1-tax05-g" });

      // Full "lesson" lifecycle: propose -> adopt -> recall -> withdraw
      const lessonProp = await call("memory_propose", {
        topic: "LessonLearned42",
        kind: "lesson",
        scope: { kind: "room", id: roomId },
        grants: [g.id],
        content: "Always verify lock ordering before worktree prune.",
      });
      expect(lessonProp.kind).toBe("lesson");
      await call("asset_decide", {
        assetId: lessonProp.assetId,
        expectedRevision: lessonProp.revision,
        version: lessonProp.id,
        hash: lessonProp.hash,
        action: "adopt",
        reason: "Adopt lesson",
      });
      const recalled = await call("memory_search", { roomId, query: "LessonLearned42", ranked: true }, builder);
      expect(recalled.entries.some((e: any) => e.version === lessonProp.id && e.kind === "lesson")).toBe(true);

      // Inject legacy "preference" assets into SQLite:
      // (a) session-scoped preference -> safely migrates to "usercard"
      // (b) project-scoped & shared_boundary multi-member room preferences -> safely downgrade to "fact" (never violate userCardAllowed!)
      const legacySessionAsset = {
        id: "asset_legacy_pref",
        revision: 1,
        mode: "memory",
        decisions: [{ at: new Date().toISOString(), version: "ver_legacy_pref", action: "adopt", reason: "legacy" }],
        versions: [
          {
            id: "ver_legacy_pref",
            assetId: "asset_legacy_pref",
            kind: "preference",
            mode: "memory",
            hash: "h_legacy_pref",
            topic: "LegacyPref",
            content: "Prefer concise diffs.",
            grants: [g.id],
            scope: { kind: "session", id: builder },
            readers: [{ id: builder, epoch: 1 }],
            createdAt: new Date().toISOString(),
            parents: [],
            support: [],
          },
        ],
      };
      const legacySharedRoomAsset = {
        id: "asset_legacy_pref_shared",
        revision: 1,
        mode: "memory",
        decisions: [{ at: new Date().toISOString(), version: "ver_legacy_pref_shared", action: "adopt", reason: "legacy" }],
        versions: [
          {
            id: "ver_legacy_pref_shared",
            assetId: "asset_legacy_pref_shared",
            kind: "preference",
            mode: "memory",
            hash: "h_legacy_pref_shared",
            topic: "SharedPref",
            content: "Shared room preference.",
            grants: [g.id],
            scope: { kind: "room", id: roomId },
            readers: [{ id: builder, epoch: 1 }],
            createdAt: new Date().toISOString(),
            parents: [],
            support: [],
          },
        ],
      };
      const legacyProjectAsset = {
        id: "asset_legacy_pref_proj",
        revision: 1,
        mode: "memory",
        decisions: [{ at: new Date().toISOString(), version: "ver_legacy_pref_proj", action: "adopt", reason: "legacy" }],
        versions: [
          {
            id: "ver_legacy_pref_proj",
            assetId: "asset_legacy_pref_proj",
            kind: "preference",
            mode: "memory",
            hash: "h_legacy_pref_proj",
            topic: "ProjPref",
            content: "Project preference.",
            grants: [g.id],
            scope: { kind: "project", id: "proj_legacy" },
            readers: [{ id: builder, epoch: 1 }],
            createdAt: new Date().toISOString(),
            parents: [],
            support: [],
          },
        ],
      };
      rt.store.command(rt.bus, (tx) => {
        rt.store.putRecord(tx, "learning.assets", legacySessionAsset.id, legacySessionAsset);
        rt.store.putRecord(tx, "learning.assets", legacySharedRoomAsset.id, legacySharedRoomAsset);
        rt.store.putRecord(tx, "learning.assets", legacyProjectAsset.id, legacyProjectAsset);
      });
      rt.persist();
    } finally {
      rt.modules.close();
      rt.store.close();
    }

    // Also verify transactional clone safety: if SQLite save throws during legacy migration, in-memory `v.kind` is NEVER mutated in place!
    const rtFail = createRuntime({ hydrate: true, native: () => [] });
    try {
      const tmpAsset = {
        id: "asset_legacy_rollback",
        revision: 1,
        mode: "memory",
        decisions: [],
        versions: [
          {
            id: "ver_legacy_rollback",
            assetId: "asset_legacy_rollback",
            kind: "preference",
            mode: "memory",
            hash: "h_rb",
            topic: "RollbackPref",
            content: "Keep untouched on tx failure.",
            grants: [],
            scope: { kind: "session", id: "s_builder" },
            readers: [{ id: "s_builder", epoch: 1 }],
            createdAt: new Date().toISOString(),
            parents: [],
            support: [],
          },
        ],
      };
      rtFail.store.records<any>("learning.assets").set(tmpAsset.id, tmpAsset);
      const saveSpy = vi.spyOn(rtFail.store, "save").mockImplementationOnce(() => {
        throw new Error("simulated_migration_tx_failure");
      });
      expect(() => new Registry(rtFail.modules)).toThrow("simulated_migration_tx_failure");
      saveSpy.mockRestore();
      // Original in-memory object MUST still have kind === "preference" (never mutated in place before commit!)
      expect(tmpAsset.versions[0]!.kind).toBe("preference");
      rtFail.store.records<any>("learning.assets").delete(tmpAsset.id);
    } finally {
      rtFail.modules.close();
      rtFail.store.close();
    }

    const rt2 = createRuntime({ hydrate: true, native: () => [] });
    try {
      const migrated = rt2.modules.service<Registry>("learning")!.version("ver_legacy_pref");
      expect(migrated?.kind).toBe("usercard");
      // Shared-boundary multi-member room & project-scoped legacy preferences safely downgrade to "fact"
      expect(rt2.modules.service<Registry>("learning")!.version("ver_legacy_pref_shared")?.kind).toBe("fact");
      expect(rt2.modules.service<Registry>("learning")!.version("ver_legacy_pref_proj")?.kind).toBe("fact");
    } finally {
      rt2.modules.close();
      rt2.store.close();
    }
  });

  it("TDD-P4-ARCH-06 + D1V2-02/04/06: wires all 5 new capabilities in production paths, enforces digest_mismatch, filters cross-actor summaryTaint, and fails closed on corrupt guards", async () => {
    const adjPath = join(repoRoot, "packages/daemon/src/modules/adjudication.ts");
    const compPath = join(repoRoot, "packages/daemon/src/modules/compaction.ts");
    const nyPath = join(repoRoot, "packages/daemon/src/modules/needs-you.ts");
    const fbPath = join(repoRoot, "packages/daemon/src/modules/model-fallback.ts");
    expect(existsSync(adjPath)).toBe(true);
    expect(existsSync(compPath)).toBe(true);
    expect(existsSync(nyPath)).toBe(true);
    expect(existsSync(fbPath)).toBe(true);

    const adj = adjudicationMod;
    const comp = compactionMod;
    const ny = needsYouMod;
    const fb = modelFallbackMod;

    // 1) Adjudication: rejects forged digest with `digest_mismatch`, accepts exact `adjudicationDigest`
    const session = adj.createAdjudicationSession({
      candidates: ["cand-1", "cand-2"],
      originals: [
        { id: "orig-1", text: "evidence A" },
        { id: "orig-2", text: "evidence B" },
      ],
      requiredOriginals: ["orig-1"],
    });
    expect(session.submitRanking({ winner: "cand-1", ranking: [{ entry: "cand-1", rank: 1, supported: "ok", problems: "" }], reasons: "guess" }).ok).toBe(false);
    expect(session.recordDisagreements([{ question: "Correctness?", entries: ["cand-1", "cand-2"], sources: ["orig-2"] }]).ok).toBe(true);
    // Forged digests MUST fail closed with `digest_mismatch`!
    expect(session.recordRead("orig-1", "forged-sha-1")).toEqual({ ok: false, error: "digest_mismatch" });
    expect(session.recordRead("orig-2", "")).toEqual({ ok: false, error: "digest_mismatch" });
    expect(session.submitRanking({ winner: "cand-1", ranking: [{ entry: "cand-1", rank: 1, supported: "ok", problems: "" }], reasons: "unread" }).ok).toBe(false);
    // Exact cryptographic digests succeed!
    expect(session.recordRead("orig-1", adj.adjudicationDigest("evidence A")).ok).toBe(true);
    expect(session.recordRead("orig-2", adj.adjudicationDigest("evidence B")).ok).toBe(true);
    expect(
      session.submitRanking({
        winner: "cand-1",
        ranking: [
          { entry: "cand-1", rank: 1, supported: "ok", problems: "" },
          { entry: "cand-2", rank: 2, supported: "partial", problems: "minor" },
        ],
        reasons: "verified",
      }).ok,
    ).toBe(true);

    // 2) Compaction: verbatim userWords() + summaryTaint invalidates on memory withdrawal
    const words = comp.userWords([
      { senderId: "user", text: "Never deploy without Codex signoff." },
      { senderId: "s_builder", text: "Model hallucinated agreement." },
    ]);
    expect(words).toEqual(["Never deploy without Codex signoff."]);
    const taint = comp.buildSummaryTaint("summary body", ["mem-1", "mem-2"], 3);
    expect(comp.isSummaryTainted(taint, { withdrawnIds: new Set(["mem-1"]), currentPolicyEpoch: 3 })).toBe(true);
    expect(comp.evaluateSummaryTaint(taint, { withdrawnIds: new Set(["mem-1"]), currentPolicyEpoch: 3 }).reasons).toContain("memory_withdrawn:mem-1");
    expect(comp.isSummaryTainted(taint, { withdrawnIds: new Set(), currentPolicyEpoch: 3 })).toBe(false);

    // 3) Stateless needsYouOf() unit + live production `GET /api/needs-you` HTTP route + all production tools!
    const derived = ny.needsYouOf({
      conversations: [{ id: "r1", title: "Dev Room", project: "p1", archived: false, unread: true, updated: 100 }],
      proposals: [{ id: "prop1", assetId: "a1", kind: "skill", topic: "T", standing: "waiting", created: 10, projects: ["p1"] }],
      questions: [{ conversation: "r1", workId: "w1", questionId: "q1", text: "Approve?", asked: 20 }],
      work: [{ conversation: "r1", workId: "w2", goal: "Fix bug", state: "needs_you", updated: 30 }],
      failures: [{ conversation: "r1", id: "f1", label: "Job 1", outcome: "failed", at: 40 }],
    });
    expect(derived.counts).toEqual({ decide: 1, answer: 1, reply: 1, failed: 1, new: 0 });
    expect(derived.byProject.p1).toBe(4);

    const home = makeTemp("keelbay-d1-prod-wiring-");
    vi.stubEnv("KEELBAY_HOME", home);
    vi.stubEnv("KEELBAY_LIVE_AUTH_CALLS", "0");
    const started = await startServer(0, { seedDemo: true, native: () => [] });
    const rt = started.runtime;
    const reg = () => rt.modules.service<Registry>("learning")!;
    const call = async (tool: string, input: object = {}, actor = "user"): Promise<any> =>
      rt.modules.call(actor, `keelbay_${tool}`, input);
    try {
      // 3a) Production `GET /api/needs-you` live HTTP call
      const nyResp = await fixtureRequest(`http://127.0.0.1:${started.port}/api/needs-you`);
      expect(nyResp.status).toBe(200);
      const nyJson = (await nyResp.json()) as any;
      expect(typeof nyJson.total).toBe("number");
      expect(nyJson.counts).toHaveProperty("decide");
      expect(nyJson.counts).toHaveProperty("answer");
      expect(nyJson.counts).toHaveProperty("reply");
      expect(nyJson.counts).toHaveProperty("failed");
      expect(nyJson.counts).toHaveProperty("new");

      // 3b) Production `keelbay_blind_adjudicate` tool rejects forged digest and accepts valid digest
      await expect(
        call("blind_adjudicate", {
          candidates: ["c1", "c2"],
          originals: [{ id: "o1", text: "real text" }],
          requiredOriginals: ["o1"],
          disagreements: [{ question: "Q", entries: ["c1", "c2"], sources: ["o1"] }],
          reads: [{ originalId: "o1", contentDigest: "bad-digest" }],
          verdict: { winner: "c1", ranking: [{ entry: "c1", rank: 1, supported: "ok", problems: "" }], reasons: "r" },
        }),
      ).rejects.toThrow("digest_mismatch");
      const adjOk = await call("blind_adjudicate", {
        candidates: ["c1", "c2"],
        originals: [{ id: "o1", text: "real text" }],
        requiredOriginals: ["o1"],
        disagreements: [{ question: "Q", entries: ["c1", "c2"], sources: ["o1"] }],
        reads: [{ originalId: "o1", contentDigest: adj.adjudicationDigest("real text") }],
        verdict: {
          winner: "c1",
          ranking: [
            { entry: "c1", rank: 1, supported: "ok", problems: "" },
            { entry: "c2", rank: 2, supported: "partial", problems: "minor" },
          ],
          reasons: "r",
        },
      });
      expect(adjOk.verdict.winner).toBe("c1");

      // 3c) Production `keelbay_curator_ablation_evaluate` & `keelbay_curator_roi_compare`
      const ablRes = await call("curator_ablation_evaluate", {
        ruleA: { id: "rA", label: "A", maintenanceCost: 1 },
        ruleB: { id: "rB", label: "B", maintenanceCost: 2 },
        arms: {
          all: { tasks: 20, hardPassRate: 1, qualityScore: 0.9, costPerTask: 10 },
          a_only: { tasks: 20, hardPassRate: 1, qualityScore: 0.9, costPerTask: 9 },
          b_only: { tasks: 20, hardPassRate: 1, qualityScore: 0.9, costPerTask: 9.5 },
          none: { tasks: 20, hardPassRate: 0.5, qualityScore: 0.4, costPerTask: 8 },
        },
      });
      expect(ablRes.singleRemovalDeceptionDetected).toBe(true);
      const roiRes = await call("curator_roi_compare", {
        qualityFloor: 0.85,
        plannedDeliveriesHorizon: 100,
        measurements: [
          {
            tier: "no_assist",
            tasksEvaluated: 20,
            qualifiedPassRate: 0.9,
            costs: { researchCost: 0, calibrationCost: 0, maintenanceCost: 0, replayCostPerRun: 0, runtimeCostPerRun: 10, humanReviewCostPerRun: 5, rsiTaxPerRun: 0 },
          },
          {
            tier: "bounded_short_note",
            tasksEvaluated: 20,
            qualifiedPassRate: 0.95,
            costs: { researchCost: 5, calibrationCost: 0, maintenanceCost: 5, replayCostPerRun: 0, runtimeCostPerRun: 8, humanReviewCostPerRun: 2, rsiTaxPerRun: 0 },
          },
        ],
      });
      expect(roiRes.recommendedTier).toBe("bounded_short_note");

      // 3d) Production `Background.fallback` (ModelFallbackStore): uncertain never auto-replays; 3x busy switches; switchBack restores!
      const primary = { provider: "codex", model: "gpt-5.4", effort: "high" };
      const backup = { provider: "antigravity", model: "gemini-2.5-pro-high", effort: "high" };
      const unc = reg().runtime.fallback.recordFailure("learning:replay_execution", { primary, fallback: backup, trouble: "uncertain" });
      expect(unc.switched).toBe(false);
      expect(unc.autoReplayAllowed).toBe(false);
      expect(reg().runtime.fallback.recordFailure("learning:replay_execution", { primary, fallback: backup, trouble: "busy" }).switched).toBe(false);
      expect(reg().runtime.fallback.recordFailure("learning:replay_execution", { primary, fallback: backup, trouble: "busy" }).switched).toBe(false);
      const sw = reg().runtime.fallback.recordFailure("learning:replay_execution", { primary, fallback: backup, trouble: "busy" });
      expect(sw.switched).toBe(true);
      expect(sw.activeRoute).toEqual(backup);
      const back = reg().runtime.fallback.switchBack("learning:replay_execution");
      expect(back?.provider).toBe("codex");
      expect(reg().runtime.fallback.get("learning:replay_execution").to).toBeUndefined();

      // 3e) D1V2-06: HandoffBrief cross-actor privacy filtering on `summaryTaint.sourceMemoryIds` + workId-only project memory + `keelbay_handoff_brief_check`
      await call("learning_configure", {
        enabled: ["memory"],
        dailySteps: 200,
        idleSeconds: 1,
        paused: false,
        expectedRevision: reg().runtime.policy.revision,
      });
      const builder = [...rt.bus.sessions.values()].find((s) => s.alias === "builder")!.id;
      const lead = [...rt.bus.sessions.values()].find((s) => s.alias === "lead")!.id;
      const roomId = [...rt.bus.conversations.values()].find((c) => c.kind === "room")!.id;
      const proj = await call("project_set", { title: "BriefProj", sources: [roomId] });
      const msg1 = await rt.bus.send({
        conversationId: roomId,
        target: { kind: "room", id: roomId },
        senderId: "user",
        text: "Private builder-only memory secret & shared project rule.",
        idempotencyKey: "d1v2-brief-acl-msg",
      });
      const sr = await call("search", { roomId, query: "Private builder-only", limit: 10 });
      const hit = sr.matches.find((m: any) => m.messageId === msg1.message.id);
      const selB = { refs: [hit.ref], source: roomId, recipient: builder, allowLearning: true, objective: "private builder" };
      const pvB = await call("context_preview", selB);
      const gB = await call("context_grant", { selection: selB, preview: pvB.preview, idempotencyKey: "d1v2-gB" });
      const privMem = await call("memory_propose", {
        topic: "PrivateBuilderMem",
        kind: "fact",
        scope: { kind: "room", id: roomId },
        grants: [gB.id],
        content: "Private builder-only memory secret",
      });
      await call("asset_decide", {
        assetId: privMem.assetId,
        expectedRevision: privMem.revision,
        version: privMem.id,
        hash: privMem.hash,
        action: "adopt",
        reason: "adopt private",
      });
      const selL = { refs: [hit.ref], source: roomId, recipient: lead, allowLearning: true, projectId: proj.id, objective: "proj rule" };
      const pvL = await call("context_preview", selL);
      const gL = await call("context_grant", { selection: selL, preview: pvL.preview, idempotencyKey: "d1v2-gL" });
      const projMem = await call("memory_propose", {
        topic: "ProjSharedRule",
        kind: "fact",
        scope: { kind: "project", id: proj.id },
        grants: [gL.id],
        content: "Shared project rule for lead",
      });
      await call("asset_decide", {
        assetId: projMem.assetId,
        expectedRevision: projMem.revision,
        version: projMem.id,
        hash: projMem.hash,
        action: "adopt",
        reason: "adopt project rule",
      });
      const work = await call("work_start", {
        roomId,
        project: { id: proj.id, revision: proj.revision },
        assignee: lead,
        effect: "local",
        objective: "Check project handoff brief",
        requiredItems: ["summary"],
        idempotencyKey: "d1v2-brief-work",
      });
      // Non-owner `lead` calls `handoff_brief({ workId })` WITHOUT `projectId`:
      // MUST NOT leak builder's private memory ID AND MUST include authorized project memory ID!
      const leadBrief = await call("handoff_brief", { workId: work.workId }, lead);
      expect(leadBrief.summaryTaint.sourceMemoryIds).not.toContain(privMem.id);
      expect(leadBrief.summaryTaint.sourceMemoryIds).toContain(projMem.id);
      const checkFresh = await call("handoff_brief_check", { summaryTaint: leadBrief.summaryTaint }, "user");
      expect(checkFresh.tainted).toBe(false);

      // 3f) D1V2-04: Replay guard cache fails closed on corrupt/throwing `learning.guards` entry AND invalidates on SandboxGuardService revision bump!
      const guardSvc = rt.modules.service<any>("sandbox-guard");
      const rev0 = guardSvc.getRevision();
      const validManifest = {
        id: "d1v2-rev-guard",
        source: "owner:d1v2",
        dependencyVersions: { "js:es2024": "1" },
        inputSchema: '{"type":"object"}',
        resourceLimits: { timeoutMs: 1200, cpuSeconds: 1, maxHeapMiB: 32, network: "none", fs: "none" },
        adopted: true,
        code: 'return input.result.includes("BAD_V2") ? "reject" : "ok";',
      };
      guardSvc.register(validManifest);
      expect(guardSvc.getRevision()).toBe(rev0 + 1);
      expect(reg().curator.replay.candidateGuardRejected({ family: "f", task: "t" }, { result: "OK", basis: "b" })).toBe(false);
      expect(reg().curator.replay.candidateGuardRejected({ family: "f", task: "t" }, { result: "BAD_V2", basis: "b" })).toBe(true);
      guardSvc.remove("d1v2-rev-guard");
      expect(guardSvc.getRevision()).toBe(rev0 + 2);
      expect(reg().curator.replay.candidateGuardRejected({ family: "f", task: "t" }, { result: "BAD_V2", basis: "b" })).toBe(false);
      // Corrupt entry with throwing getter MUST fail closed returning `true` without throwing!
      const badObj = {};
      Object.defineProperty(badObj, "id", { enumerable: true, get() { throw new Error("corrupt_getter_boom"); } });
      rt.store.records<any>("learning.guards").set(123 as any, badObj);
      expect(reg().curator.replay.candidateGuardRejected({ family: "f", task: "t" }, { result: "OK", basis: "b" })).toBe(true);
      rt.store.records<any>("learning.guards").delete(123 as any);
    } finally {
      await new Promise<void>((resolve, reject) => started.server.close((e) => (e ? reject(e) : resolve())));
    }
  });

  it("TDD-P4-ARCH-05 + D1V2-01: enforces clean readable AST formatting (0 multi-statement single-line blocks), server 3-way split, 0 src fixtures, verifier disambiguation, and <= 55 learning files", () => {
    const learningDir = join(repoRoot, "packages/daemon/src/modules/learning");
    const learningFiles = readdirSync(learningDir).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"));
    expect(learningFiles.length).toBeLessThanOrEqual(55);

    // D1V2-01: Zero crammed multi-statement single-line blocks across learning/ and server*.ts!
    const targets = [
      ...learningFiles.map((f) => join(learningDir, f)),
      join(repoRoot, "packages/daemon/src/server.ts"),
      join(repoRoot, "packages/daemon/src/server-sse.ts"),
      join(repoRoot, "packages/daemon/src/server-routes.ts"),
    ];
    let multiBlock = 0;
    let sameLineStmts = 0;
    for (const f of targets) {
      const src = readFileSync(f, "utf8");
      const sf = ts.createSourceFile(f, src, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
      const sameLine = (a: number, b: number) => src.indexOf("\n", a) === -1 || src.indexOf("\n", a) >= b;
      const visit = (n: ts.Node) => {
        if (ts.isBlock(n) && n.statements.length >= 2) {
          if (sameLine(n.getStart(sf), n.getEnd())) multiBlock++;
          for (let i = 0; i < n.statements.length - 1; i++) {
            if (sameLine(n.statements[i]!.getEnd(), n.statements[i + 1]!.getStart(sf))) sameLineStmts++;
          }
        }
        ts.forEachChild(n, visit);
      };
      visit(sf);
    }
    expect(multiBlock).toBe(0);
    expect(sameLineStmts).toBe(0);

    // Zero *-fixture.ts files under packages/*/src/
    const walkFixtures = (dir: string): string[] => {
      const out: string[] = [];
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        if (e.name === "node_modules" || e.name === "dist") continue;
        const p = join(dir, e.name);
        if (e.isDirectory()) out.push(...walkFixtures(p));
        else if (e.isFile() && /-fixture\.ts$/.test(e.name)) out.push(p);
      }
      return out;
    };
    expect(walkFixtures(join(repoRoot, "packages/core/src"))).toEqual([]);
    expect(walkFixtures(join(repoRoot, "packages/daemon/src"))).toEqual([]);

    // modules/verifier/ directory disambiguated (no longer shadows modules/verifier.ts)
    expect(existsSync(join(repoRoot, "packages/daemon/src/modules/verifier"))).toBe(false);
    expect(existsSync(join(repoRoot, "packages/daemon/src/modules/format-verifier"))).toBe(true);
    expect(existsSync(join(repoRoot, "packages/daemon/src/server-sse.ts"))).toBe(true);
    expect(existsSync(join(repoRoot, "packages/daemon/src/server-routes.ts"))).toBe(true);
  });
});
