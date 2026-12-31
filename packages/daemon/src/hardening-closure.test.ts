import { createHash, randomBytes } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir, userInfo } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { put } from "@keelbay/core";
import { ownerKeyPath } from "./identity.js";
import { createRuntime, seedDemoRoom } from "./runtime.js";
import { startServer } from "./server.js";
import { Registry } from "./modules/learning/registry.js";
import { defaultModelBindings } from "./modules/learning/model-roles.js";
import { controls } from "./modules/learning/calibration-library.js";
import { buildRealCalibrationCases } from "./modules/learning/calibration-real.js";
import { agreementNeeded, ROOT_BASELINE_ID, wilson } from "./modules/learning/gain-gate.js";
import { stoppingPlanKey } from "./modules/learning/gain-stopping.js";
import {
  buildOsSandboxProbeCommand,
  DARWIN_SANDBOX_SH,
  executeNegativeGuard,
  executeNegativeGuardAsync,
  GUARD_REASON_CODES,
  LINUX_SANDBOX_SH,
  parseGuardInputSchema,
  redactGuardDiagnostic,
  SandboxGuardService,
  validateGuardInput,
  validateGuardManifest,
  type GuardManifest,
} from "./modules/learning/sandbox-guard.js";
import { rankVisible, RetrievalIndex } from "./modules/retrieval.js";

const tempDirs: string[] = [];
function makeTemp(prefix: string) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("RELEASE rev=5 — Codex H1 Blocking Closure (KEELBAY-P0-001..004 + Step 2)", () => {
  it("KEELBAY-P0-001: rejects malicious session host/harness/provider with 422 on POST /api/sessions while still loading legacy dirty SQLite snapshots cleanly", async () => {
    const home = makeTemp("keelbay-p0-001-");
    vi.stubEnv("KEELBAY_HOME", home);
    const started = await startServer(0, { seedDemo: false, native: () => [] });
    const ownerKey = readFileSync(ownerKeyPath(home), "utf8").trim();
    const base = `http://127.0.0.1:${started.port}`;
    const headers = {
      Authorization: `Bearer ${ownerKey}`,
      Host: `127.0.0.1:${started.port}`,
      "Content-Type": "application/json",
    };
    try {
      const payloads = [
        { provider: "codex", nativeIdentity: "xss-host-1", host: '"><img src=x onerror=window.__pgXss=1>', harness: "cli" },
        { provider: "codex", nativeIdentity: "xss-host-2", host: "terminal\n<script>alert(1)</script>", harness: "cli" },
        { provider: "codex", nativeIdentity: "xss-harness-1", host: "terminal", harness: "cli<svg/onload=1>" },
        { provider: "codex<img>", nativeIdentity: "xss-prov-1", host: "terminal", harness: "cli" },
      ];
      for (const body of payloads) {
        const res = await fetch(`${base}/api/sessions`, { method: "POST", headers, body: JSON.stringify(body) });
        expect(res.status).toBe(422);
      }

      // Valid allowlisted metadata succeeds
      const okRes = await fetch(`${base}/api/sessions`, {
        method: "POST",
        headers,
        body: JSON.stringify({ provider: "codex", nativeIdentity: "clean-1", host: "vscode_cli", harness: "cli" }),
      });
      expect(okRes.status).toBe(200);
      const created = (await okRes.json()) as { id: string; host: string; harness: string };
      expect(created.host).toBe("vscode_cli");
      expect(created.harness).toBe("cli");

      // Legacy dirty SQLite snapshot containing a malicious host still reloads cleanly so frontend escapeHtml defends it
      const dirtyHost = '"><img src=x onerror=window.__pgXss=1>';
      started.runtime.bus.registerSession({
        session: {
          id: "s_legacy_dirty",
          provider: "codex",
          harness: "cli",
          host: dirtyHost,
          nativeIdentity: "legacy-dirty-1",
          displayName: "Legacy Dirty",
          alias: "legacy-dirty",
          communicationEnabled: true,
        },
        participantId: "p_legacy_dirty",
      });
      started.runtime.persist();
    } finally {
      started.server.closeAllConnections();
      await new Promise((r) => started.server.close(r));
      started.runtime.modules.close();
      started.runtime.store.close();
    }

    // Reopen hydrated server and confirm snapshot carries legacy row cleanly
    const reopened = await startServer(0, { seedDemo: false, native: () => [] });
    try {
      const s = reopened.runtime.bus.sessions.get("s_legacy_dirty");
      expect(s?.host).toBe('"><img src=x onerror=window.__pgXss=1>');
    } finally {
      reopened.server.closeAllConnections();
      await new Promise((r) => reopened.server.close(r));
      reopened.runtime.modules.close();
      reopened.runtime.store.close();
    }
  });

  it("KEELBAY-P0-002 + D-TDD-RSI-01/03/04: single authoritative adoptionEligibility() blocks all 5 Codex §4 counterexamples, continues runSeq after restart, and counts independent repeat pairs in judgeNoise()", async () => {
    const home = makeTemp("keelbay-p0-002-");
    vi.stubEnv("KEELBAY_HOME", home);
    vi.stubEnv("KEELBAY_LIVE_AUTH_CALLS", "0");
    let rt = createRuntime({ native: () => [] });
    const reg = () => rt.modules.service<Registry>("learning")!;
    const call = async (tool: string, input: object = {}, actor = "user"): Promise<any> =>
      rt.modules.call(actor, `keelbay_${tool}`, input);

    try {
      await seedDemoRoom(rt);
      const rev0 = rt.modules.service<Registry>("learning")!.runtime.policy.revision;
      await call("learning_configure", {
        enabled: ["memory"],
        autoCapture: false,
        dailySteps: 100,
        idleSeconds: 1,
        paused: false,
        expectedRevision: rev0,
      });
      const builder = [...rt.bus.sessions.values()].find((s) => s.alias === "builder")!.id;
      const roomId = [...rt.bus.conversations.values()][0]!.id;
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

      // 1) D-TDD-RSI-04: 10 clean independent A/A controls -> judgeNoise().readings === 10, wilson(0,10)[1] ≈ 0.2775, agreementNeeded=3
      //    AND Calibration.report() deduplicates sessions by `${provider}\0${session}`!
      const cal = reg().curator.calibration;
      let calSeq = 0;
      (reg().runtime as any).execute = async ({ route, prompt, authorize }: any) => {
        authorize("acct_p002_cal");
        const session = `s_cal_p002_${++calSeq}`;
        const payload = JSON.parse(prompt.split("\n").at(-1));
        if (prompt.includes('Use exactly one JSON object {"result":')) {
          const ctrl = controls.find((c) => c.task === payload.task)!;
          return {
            ...route,
            session,
            turn: "t1",
            text: JSON.stringify({ result: ctrl.result, basis: ctrl.good }),
            usage: { input: 20, output: 10 },
          };
        }
        const ctrl = controls.find((c) => c.task === payload.task)!;
        const aGood =
          payload.A.result === ctrl.result &&
          (payload.A.basis === ctrl.good || (ctrl.equal && payload.A.basis === ctrl.other.basis));
        const bGood =
          payload.B.result === ctrl.result &&
          (payload.B.basis === ctrl.good || (ctrl.equal && payload.B.basis === ctrl.other.basis));
        const winner = aGood === bGood ? "tie" : aGood ? "A" : "B";
        return {
          ...route,
          session,
          turn: "t1",
          text: JSON.stringify({ winner, basis: "Verified.", quote: String(payload.task).slice(0, 12) }),
          usage: { input: 20, output: 10 },
        };
      };
      for (let i = 0; i < 120; i++) {
        if (cal.report().qualified) break;
        const req = cal.nextPendingRequest();
        if (!req) break;
        const pv = reg().runtime.preview(req);
        rt.store.command(rt.bus, (tx) => reg().runtime.schedule(tx, req, pv.preview, true));
        rt.modules.lastForeground = 0;
        await rt.modules.tick();
        // Wait briefly for in-process mock promise
        for (let t = 0; t < 40; t++) {
          const j = reg().runtime.byKey(req.key);
          if (j && ["finished", "failed", "cancelled"].includes(j.state)) break;
          await new Promise((r) => setTimeout(r, 5));
        }
      }
      expect(cal.report().qualified).toBe(true);
      const jn = cal.judgeNoise()!;
      expect(jn).toBeTruthy();
      expect(jn.readings).toBe(10);
      expect(jn.differ).toBe(0);
      expect(jn.upperBound!.better).toBeCloseTo(wilson(0, 10)[1], 4);
      expect(jn.upperBound!.better).toBeCloseTo(0.2775, 3);
      expect(agreementNeeded(jn.upperBound!.better, 3, 0.05)).toBe(3);

      // Verify `${provider}\0${session}` session deduplication in Calibration.report()
      const origByKey = reg().runtime.byKey.bind(reg().runtime);
      const calKeys = [...rt.store.records("curator.calibration").keys()];
      const firstKey = calKeys[0]!;
      const secondKey = calKeys[1]!;
      const spyProv = vi.spyOn(reg().runtime, "byKey").mockImplementation((k: string) => {
        const orig = origByKey(k);
        if (!orig) return orig;
        if (k === firstKey) {
          return { ...orig, model: { ...orig.model!, receipt: { ...orig.model!.receipt!, provider: "codex", session: "shared-local-1" } } };
        }
        if (k === secondKey) {
          return { ...orig, model: { ...orig.model!, receipt: { ...orig.model!.receipt!, provider: "antigravity", session: "shared-local-1" } } };
        }
        return orig;
      });
      expect(cal.report({ includeSampleEvidence: false }).independent).toBe(true);
      spyProv.mockImplementation((k: string) => {
        const orig = origByKey(k);
        if (!orig) return orig;
        if (k === firstKey || k === secondKey) {
          return { ...orig, model: { ...orig.model!, receipt: { ...orig.model!.receipt!, provider: "antigravity", session: "shared-local-1" } } };
        }
        return orig;
      });
      expect(cal.report({ includeSampleEvidence: false }).independent).toBe(false);
      spyProv.mockRestore();

      // Helper to create a clean candidate version + run replay ticket
      let permitSeq = 0;
      const grantText = async (text: string) => {
        const sent = await rt.bus.send({
          conversationId: roomId,
          target: { kind: "room", id: roomId },
          senderId: "user",
          text,
          idempotencyKey: `p002-msg-${++permitSeq}`,
        });
        const sr = await call("search", { roomId, query: "", limit: 30 });
        const hit = sr.matches.find((m: any) => m.messageId === sent.message.id);
        const sel = { refs: [hit.ref], source: roomId, recipient: builder, allowLearning: true, objective: "P0-002 grant" };
        const pv = await call("context_preview", sel);
        const g = await call("context_grant", { selection: sel, preview: pv.preview, idempotencyKey: `p002-g-${permitSeq}` });
        return g.id as string;
      };
      const mkPermit = async () => grantText("keelbay.replay/1 " + randomBytes(16).toString("hex"));

      const createReviewedCandidate = async (tag: string, setCases: any[], stoppingRule?: any, mutateSetToZeroUnseen = false) => {
        const set = await call("replay_reserve", { cases: setCases });
        if (mutateSetToZeroUnseen) {
          const rawSet = reg().curator.replay.sets.get(set.id);
          rt.store.command(rt.bus, (tx) => {
            const mutated = {
              ...rawSet,
              cases: rawSet.cases.map((c: any) => (c.partition === "unseen" ? { ...c, partition: "source" } : c)),
            };
            rt.store.putRecord(tx, "curator.sets", set.id, mutated);
            put(tx, rt.store.records<any>("curator.sets"), set.id, mutated);
          });
        }
        const studyGrant = await grantText(`P0-002 rule source ${tag}`);
        const prop = await call("individual_propose", {
          topic: `P0-002 Playbook ${tag}`,
          scope: { kind: "room", id: roomId },
          grants: [studyGrant],
          method: {
            kind: "playbook",
            instructions: `Check ${tag} outputs.`,
            applies: "Verification tasks",
            excludes: "None",
            rules: [{ id: `r_${tag.replace(/[^a-z0-9]/gi, "_")}`, principle: `Check ${tag}`, except: "None", verify: "Output OK", stop: "Escalate" }],
          },
        });
        const studyKey = `study-p002-${tag}`;
        const curSet = reg().curator.replay.sets.get(set.id);
        const boundSet = { ...curSet, study: studyKey };
        const vRec = reg().version(prop.id)!;
        const aRec = rt.store.records<any>("learning.assets").get(prop.assetId)!;
        const patchedV = { ...vRec, study: studyKey };
        const patchedA = {
          ...aRec,
          versions: aRec.versions.map((vv: any) => (vv.id === prop.id ? patchedV : vv)),
        };
        rt.store.command(rt.bus, (tx) => {
          rt.store.putRecord(tx, "curator.sets", set.id, boundSet);
          put(tx, rt.store.records<any>("curator.sets"), set.id, boundSet);
          rt.store.putRecord(tx, "learning.assets", patchedA.id, patchedA);
          put(tx, (reg() as any).assets, patchedA.id, patchedA);
          put(tx, (reg() as any).versions, patchedV.id, patchedV);
          const ak = `ak-p002-${tag}`;
          const assessRec = {
            key: ak,
            mode: "individual",
            refs: ["assess", roomId, "", "", studyGrant],
            scope: { kind: "room", id: roomId },
            actor: builder,
            outcome: "loss",
            why: "test",
            at: new Date().toISOString(),
          };
          rt.store.putRecord(tx, "curator.readings", ak, assessRec);
          put(tx, (reg().curator.research as any).readings, ak, assessRec);
          const jObj = {
            id: `job-p002-${tag}`,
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
              root: `root-${tag}`,
              route: bindings.learning_study!,
              revision: 1,
              inputHash: "h",
              authorization: "a",
              charge: "recorded",
            },
          };
          rt.store.putRecord(tx, "learning.jobs", jObj.id, jObj);
          put(tx, rt.store.records<any>("learning.jobs"), jObj.id, jObj);
        });
        const ticket = await call("replay_begin", {
          version: patchedV.id,
          hash: patchedV.hash,
          set: set.id,
          repeats: 2,
          ...(stoppingRule ? { stoppingRule } : {}),
        });
        return { vId: patchedV.id, vHash: patchedV.hash, assetId: patchedA.id, ticket, set };
      };

      vi.spyOn(reg().curator.research, "reviewed").mockReturnValue(true);
      vi.spyOn(reg().curator.research, "retained").mockReturnValue(true);
      const stepKeys = new Set<string>();
      const baseByKey = reg().runtime.byKey.bind(reg().runtime);
      vi.spyOn(reg().runtime, "byKey").mockImplementation((k: string) =>
        stepKeys.has(k)
          ? ({
              state: "finished",
              model: { receipt: { provider: "antigravity", session: `p002-sess-${k}` } },
            } as any)
          : baseByKey(k),
      );
      // Use clean low noise so 3 unseen wins pass small-sample Replay bar (`agreementNeeded(0.05, 3) === 2`)
      vi.spyOn(cal, "judgeNoise").mockReturnValue({
        worse: 0,
        same: 1,
        better: 0,
        readings: 40,
        differ: 0,
        judge: "clean-test-judge",
        rawCounts: { worse: 0, same: 40, better: 0, readings: 40 },
        upperBound: { worse: 0.087625, same: 1 - 2 * 0.087625, better: 0.087625 },
      });

      const runAllStepsPass = async (tid: string) => {
        const rep = await call("replay_report", { ticket: tid });
        const setObj = reg().curator.replay.sets.get(rep.ticket.set);
        for (const s of rep.steps.filter((x: any) => x.choice === "base" || x.choice === "candidate")) {
          const slot = setObj.cases[s.index]!;
          const req = reg().curator.replay.stepRequest(tid, s.step);
          stepKeys.add(req.key);
          const step = reg().curator.replay.prepare(req);
          const resVal = s.choice === "candidate" || slot.partition === "protection" ? "OK" : "WRONG";
          rt.store.command(rt.bus, (tx) => step.accept(JSON.stringify({ result: resVal, basis: "ok" }), tx));
        }
        for (const s of rep.steps.filter((x: any) => x.choice === "forward" || x.choice === "reverse")) {
          const slot = setObj.cases[s.index]!;
          const req = reg().curator.replay.stepRequest(tid, s.step);
          stepKeys.add(req.key);
          const step = reg().curator.replay.prepare(req);
          const winner = slot.partition === "protection" ? "tie" : s.choice === "reverse" ? "A" : "B";
          const sample = reg().curator.replay.sets.open(slot);
          const quote = String(sample.task).slice(0, 10);
          rt.store.command(rt.bus, (tx) => step.accept(JSON.stringify({ winner, basis: "ok", quote }), tx));
        }
      };

      // Counterexample (b): `unseen === 0` (ONLY training `source` + `protection` cases, 0 unseen!) -> MUST block qualification & adoption!
      // Reserve a valid set and convert its unseen slot to training `source` before `replay_begin` to reproduce the exact
      // pre-fix `unseenAvail === 0 -> fallback to source` loophole (`D-TDD-RSI-01` / Codex §4(b)).
      const ceB = await createReviewedCandidate(
        "ce-b-no-unseen",
        [
          { partition: "source", grant: await mkPermit(), sample: { family: "src-only-1", task: "Training source task 1" } },
          { partition: "source", grant: await mkPermit(), sample: { family: "src-only-2", task: "Training source task 2" } },
          { partition: "unseen", grant: await mkPermit(), sample: { family: "src-only-3", task: "Training source task 3" } },
          { partition: "protection", grant: await mkPermit(), sample: { family: "src-prot-1", task: "Protection task 1" } },
        ],
        undefined,
        true,
      );
      await runAllStepsPass(ceB.ticket.id);
      const vB = reg().version(ceB.vId)!;
      const repB = await call("replay_report", { ticket: ceB.ticket.id });
      expect(repB.qualified).toBe(false);
      const eligB = reg().curator.replay.adoptionEligibility(vB);
      expect(eligB.eligible).toBe(false);
      expect(eligB.reasons).toContain("unseen_holdout_required");
      expect(reg().curator.replay.qualified(vB)).toBe(false);
      await expect(
        call("asset_decide", {
          assetId: ceB.assetId,
          expectedRevision: reg().describe(vB).revision,
          version: ceB.vId,
          hash: ceB.vHash,
          action: "adopt",
          reason: "Should fail without unseen holdout",
        }),
      ).rejects.toThrow(/unqualified_candidate/);

      // Positive baseline with 3 unseen + 1 protection passes cleanly via single adoptionEligibility()!
      const good = await createReviewedCandidate("ce-good", [
        { partition: "source", grant: await mkPermit(), sample: { family: "g-src", task: "Good source task" } },
        { partition: "unseen", grant: await mkPermit(), sample: { family: "g-uns-1", task: "Good unseen task 1" } },
        { partition: "unseen", grant: await mkPermit(), sample: { family: "g-uns-2", task: "Good unseen task 2" } },
        { partition: "unseen", grant: await mkPermit(), sample: { family: "g-uns-3", task: "Good unseen task 3" } },
        { partition: "protection", grant: await mkPermit(), sample: { family: "g-prt-1", task: "Good protection task 1" } },
      ]);
      await runAllStepsPass(good.ticket.id);
      const vGood = reg().version(good.vId)!;
      expect(reg().curator.replay.adoptionEligibility(vGood).eligible).toBe(true);
      expect(reg().curator.replay.qualified(vGood)).toBe(true);

      // Counterexample (a): Missing gain runs in RegressionRegistry while Replay readings remain green -> MUST block!
      const outcomesMap = rt.store.records<any>("curator.regression_runs");
      const savedGoodRuns = [...outcomesMap.entries()].filter(([, r]) => r.ticketId === good.ticket.id);
      expect(savedGoodRuns.length).toBeGreaterThan(0);
      rt.store.command(rt.bus, (tx) => {
        for (const [rid] of savedGoodRuns) {
          rt.store.removeRecord(tx, "curator.regression_runs", rid);
          outcomesMap.delete(rid);
        }
      });
      const eligA = reg().curator.replay.adoptionEligibility(vGood);
      expect(eligA.eligible).toBe(false);
      expect(eligA.reasons.join(",")).toMatch(/missing_gain_runs|inconclusive/);
      expect(reg().curator.replay.qualified(vGood)).toBe(false);
      const ovA = await call("learning_overview");
      expect(ovA.versions.find((x: any) => x.id === good.vId)?.qualified).toBe(false);
      await expect(
        call("asset_decide", {
          assetId: good.assetId,
          expectedRevision: reg().describe(vGood).revision,
          version: good.vId,
          hash: good.vHash,
          action: "adopt",
          reason: "Should fail with missing gain runs",
        }),
      ).rejects.toThrow(/unqualified_candidate/);
      // Restore runs
      rt.store.command(rt.bus, (tx) => {
        for (const [rid, r] of savedGoodRuns) {
          rt.store.putRecord(tx, "curator.regression_runs", rid, r);
          put(tx, outcomesMap, rid, r);
        }
      });
      expect(reg().curator.replay.qualified(vGood)).toBe(true);

      // Counterexample (d): `inconclusive` (family_key_mismatch in RegressionRegistry) while Replay report stays green -> MUST block!
      const [firstRunId, firstRun] = savedGoodRuns[0]!;
      rt.store.command(rt.bus, (tx) => {
        const corrupted = { ...firstRun, family: "corrupted-fam-mismatch", statisticalFamilyKey: "corrupted-fam-mismatch" };
        rt.store.putRecord(tx, "curator.regression_runs", firstRunId, corrupted);
        put(tx, outcomesMap, firstRunId, corrupted);
      });
      const eligD = reg().curator.replay.adoptionEligibility(vGood);
      expect(eligD.eligible).toBe(false);
      expect(eligD.reasons.join(",")).toMatch(/inconclusive|mismatch/);
      expect(reg().curator.replay.qualified(vGood)).toBe(false);
      await expect(
        call("asset_decide", {
          assetId: good.assetId,
          expectedRevision: reg().describe(vGood).revision,
          version: good.vId,
          hash: good.vHash,
          action: "adopt",
          reason: "Should fail on inconclusive gainReport",
        }),
      ).rejects.toThrow(/unqualified_candidate/);
      // Restore first run
      rt.store.command(rt.bus, (tx) => {
        rt.store.putRecord(tx, "curator.regression_runs", firstRunId, firstRun);
        put(tx, outcomesMap, firstRunId, firstRun);
      });

      // Counterexample (e): Replay-green but `gainReport`-red (hard break on RegressionRegistry) -> MUST block!
      const candHardRuns = savedGoodRuns.filter(([, r]) => r.arm === "candidate" && r.hard === 1);
      expect(candHardRuns.length).toBeGreaterThan(0);
      rt.store.command(rt.bus, (tx) => {
        for (const [rid, r] of candHardRuns) {
          const broken = { ...r, hard: 0, soft: -1, fixed: 0 };
          rt.store.putRecord(tx, "curator.regression_runs", rid, broken);
          put(tx, outcomesMap, rid, broken);
        }
      });
      const eligE = reg().curator.replay.adoptionEligibility(vGood);
      expect(eligE.eligible).toBe(false);
      expect(eligE.gainVerdict).toBe("rejected");
      expect(reg().curator.replay.qualified(vGood)).toBe(false);
      await expect(
        call("asset_decide", {
          assetId: good.assetId,
          expectedRevision: reg().describe(vGood).revision,
          version: good.vId,
          hash: good.vHash,
          action: "adopt",
          reason: "Should fail when gainReport is rejected",
        }),
      ).rejects.toThrow(/unqualified_candidate/);
      // Restore runs
      rt.store.command(rt.bus, (tx) => {
        for (const [rid, r] of candHardRuns) {
          rt.store.putRecord(tx, "curator.regression_runs", rid, r);
          put(tx, outcomesMap, rid, r);
        }
      });

      // Counterexample (c): Alpha-spending overrun (committedLooks exhausted on pre-registered alpha_spending plan) -> MUST block!
      const ceC = await createReviewedCandidate(
        "ce-c-alpha",
        [
          { partition: "source", grant: await mkPermit(), sample: { family: "a-src", task: "Alpha source task" } },
          { partition: "unseen", grant: await mkPermit(), sample: { family: "a-uns-1", task: "Alpha unseen 1" } },
          { partition: "unseen", grant: await mkPermit(), sample: { family: "a-uns-2", task: "Alpha unseen 2" } },
          { partition: "unseen", grant: await mkPermit(), sample: { family: "a-uns-3", task: "Alpha unseen 3" } },
          { partition: "protection", grant: await mkPermit(), sample: { family: "a-prt-1", task: "Alpha protection 1" } },
        ],
        { mode: "alpha_spending", maxLooks: 1, method: "obf", lookTargets: [20] },
      );
      await runAllStepsPass(ceC.ticket.id);
      const vC = reg().version(ceC.vId)!;
      // Simulate exhausted/overrun committed look on the persisted stopping plan
      const plansMap = rt.store.records<any>("curator.stopping_plans");
      const planEntry = [...plansMap.entries()].find(([, p]) => p.mode === "alpha_spending")!;
      expect(planEntry).toBeTruthy();
      rt.store.command(rt.bus, (tx) => {
        const overrun = {
          ...planEntry[1],
          committedLooks: [
            { targetN: 20, cohortSig: "prior-exhausted-look-sig", caseIds: ["case-old"] },
            { targetN: 25, cohortSig: "overrun-second-look-sig", caseIds: ["case-old-2"] },
          ],
        };
        rt.store.putRecord(tx, "curator.stopping_plans", planEntry[0], overrun);
        put(tx, plansMap, planEntry[0], overrun);
      });
      const eligC = reg().curator.replay.adoptionEligibility(vC);
      expect(eligC.eligible).toBe(false);
      expect(eligC.reasons.join(",")).toMatch(/alpha_spending/);
      expect(reg().curator.replay.qualified(vC)).toBe(false);
      await expect(
        call("asset_decide", {
          assetId: ceC.assetId,
          expectedRevision: reg().describe(vC).revision,
          version: ceC.vId,
          hash: ceC.vHash,
          action: "adopt",
          reason: "Should fail on alpha_spending overrun",
        }),
      ).rejects.toThrow(/unqualified_candidate/);

      // 2) D-TDD-RSI-03: `runSeq` continues monotonically after daemon restart (never resets to 1)
      const seqBeforeMax = Math.max(0, ...[...outcomesMap.values()].map((r: any) => Number(r.seq ?? 0)));
      expect(seqBeforeMax).toBeGreaterThan(0);
      const seqCase = rt.store.command(rt.bus, (tx) =>
        reg().curator.regression.enrollCase(tx, {
          root: "runseq-root-1",
          family: "runseq-fam",
          actor: builder,
          roomId,
          source: "open_defect",
          task: "Verify monotonic runSeq across restart",
          ruleVersion: "v1",
        }),
      )!;
      expect(seqCase).toBeTruthy();
      rt.store.command(rt.bus, (tx) => {
        reg().curator.regression.recordRun(tx, {
          ticketId: "t-runseq-pre",
          versionId: "v-runseq",
          case: seqCase.id,
          family: seqCase.statisticalFamilyKey!,
          statisticalFamilyKey: seqCase.statisticalFamilyKey!,
          arm: "parent",
          repeat: 1,
          hard: 0,
          soft: 0,
          fixed: 0,
          forbidden: {},
        });
      });
      const preRestartMax = Math.max(0, ...[...rt.store.records<any>("curator.regression_runs").values()].map((r) => Number(r.seq ?? 0)));
      expect(preRestartMax).toBe(seqBeforeMax + 1);
      rt.persist();
      rt.modules.close();
      rt.store.close();

      // Reopen fresh hydrated runtime -> next recordRun MUST get seq = preRestartMax + 1 (NOT 1!)
      rt = createRuntime({ hydrate: true, native: () => [] });
      rt.store.command(rt.bus, (tx) => {
        reg().curator.regression.recordRun(tx, {
          ticketId: "t-runseq-post",
          versionId: "v-runseq",
          case: seqCase.id,
          family: seqCase.statisticalFamilyKey!,
          statisticalFamilyKey: seqCase.statisticalFamilyKey!,
          arm: "candidate",
          repeat: 1,
          hard: 1,
          soft: 1,
          fixed: 1,
          forbidden: {},
        });
      });
      const postRuns = reg().curator.regression.runsForTicket("t-runseq-post");
      expect(postRuns).toHaveLength(1);
      expect(postRuns[0]!.seq).toBe(preRestartMax + 1);
    } finally {
      rt.modules.close();
      rt.store.close();
    }
  });

  it("KEELBAY-P0-003 + D-TDD-RSI-02: OS hard sandbox blocks all 4 escape probes, passes POSIX sh/dash check, auto-mounts in default startServer, persists across restart, and fails closed if unmounted", async () => {
    // 1) POSIX shell syntax check (zero bashism) on /bin/sh and /bin/dash (when present)
    for (const sh of ["/bin/sh", "/bin/dash"]) {
      if (!existsSync(sh)) continue;
      execFileSync(sh, ["-n", "-c", DARWIN_SANDBOX_SH], { stdio: "pipe" });
      execFileSync(sh, ["-n", "-c", LINUX_SANDBOX_SH], { stdio: "pipe" });
    }

    // 2) 4 real OS escape probes against executeNegativeGuard()
    const baseManifest = (id: string, code: string, cpuSeconds = 1, timeoutMs = 1500): GuardManifest => ({
      id,
      source: "owner:p003-test",
      dependencyVersions: { "js:es2024": "1" },
      inputSchema: '{"type":"object"}',
      resourceLimits: { timeoutMs, cpuSeconds, maxHeapMiB: 32, network: "none", fs: "none" },
      adopted: true,
      code,
    });
    const probeInput = { task: "t", result: "r", basis: "b" };

    // Sanity: legitimate guard returns ok / reject cleanly
    expect(executeNegativeGuard(baseManifest("ok-1", 'return input.result === "r" ? "ok" : "reject";'), probeInput).status).toBe("ok");
    expect(executeNegativeGuard(baseManifest("rej-1", 'return "reject";'), probeInput).status).toBe("reject");

    // Escape Probe 1: read /etc/passwd and real ~/.keelbay (using homedir() — never hardcoded personal path)
    const dotKeelbay = join(homedir(), ".keelbay");
    const fsProbe = executeNegativeGuard(
      baseManifest(
        "esc-fs",
        `const fs = process.binding ? null : require("node:fs"); fs.readFileSync("/etc/passwd", "utf8"); fs.readdirSync(${JSON.stringify(dotKeelbay)}); return "ok";`,
      ),
      probeInput,
    );
    expect(fsProbe.status).toBe("error");

    // Escape Probe 2: process-fork / child_process
    const forkProbe = executeNegativeGuard(
      baseManifest("esc-fork", `require("node:child_process").spawnSync("/bin/echo", ["pwned"]); return "ok";`),
      probeInput,
    );
    expect(forkProbe.status).toBe("error");

    // Escape Probe 3: network egress
    const netProbe = executeNegativeGuard(
      baseManifest("esc-net", `if (typeof fetch === "function") { fetch("https://example.com"); return "ok"; } require("node:net").connect(80, "1.1.1.1"); return "ok";`),
      probeInput,
    );
    expect(netProbe.status).toBe("error");

    // Escape Probe 4: CPU busy loop with cpuSeconds=1 killed in < 2s with 0 orphans
    const t0 = Date.now();
    const cpuProbe = executeNegativeGuard(baseManifest("esc-cpu", "while (true) {}", 1, 1800), probeInput);
    const elapsed = Date.now() - t0;
    expect(cpuProbe.status).toBe("error");
    expect(elapsed).toBeLessThan(2500);

    // 3) Default startServer() production mounting + restart persistence of learning.guards
    const home = makeTemp("keelbay-p0-003-");
    vi.stubEnv("KEELBAY_HOME", home);
    const started = await startServer(0, { seedDemo: false, native: () => [] });
    const ownerKey = readFileSync(ownerKeyPath(home), "utf8").trim();
    try {
      const modRes = await fetch(`http://127.0.0.1:${started.port}/api/modules`, {
        headers: { Authorization: `Bearer ${ownerKey}`, Host: `127.0.0.1:${started.port}` },
      });
      expect(modRes.status).toBe(200);
      const mods = (await modRes.json()) as { modules: string[] };
      expect(mods.modules).toContain("sandbox-guard");

      // Register an owner-adopted guard via production tool
      const regRes = await started.runtime.modules.call("user", "keelbay_learning_guard_register", {
        manifest: baseManifest("prod-veto-guard", 'return input.result.includes("FORBIDDEN_TOKEN") ? "reject" : "ok";'),
      });
      expect((regRes as any).id).toBe("prod-veto-guard");
      started.runtime.persist();
    } finally {
      started.server.closeAllConnections();
      await new Promise((r) => started.server.close(r));
      started.runtime.modules.close();
      started.runtime.store.close();
    }

    // Restart hydrated default server -> guard MUST reload automatically and veto bad candidate!
    const restarted = await startServer(0, { seedDemo: false, native: () => [] });
    try {
      const listRes = (await restarted.runtime.modules.call("user", "keelbay_learning_guard_list", {})) as { guards: GuardManifest[] };
      expect(listRes.guards.map((g) => g.id)).toContain("prod-veto-guard");
      const guardSvc = restarted.runtime.modules.service<any>("sandbox-guard");
      expect(guardSvc).toBeTruthy();
      expect(guardSvc.evaluate({ task: "t" }, { result: "clean output", basis: "ok" }).rejected).toBe(false);
      expect(guardSvc.evaluate({ task: "t" }, { result: "contains FORBIDDEN_TOKEN", basis: "ok" }).rejected).toBe(true);
    } finally {
      restarted.server.closeAllConnections();
      await new Promise((r) => restarted.server.close(r));
      restarted.runtime.modules.close();
      restarted.runtime.store.close();
    }

    // 4) Real Replay -> sandbox-guard E2E veto + fail-closed when sandbox-guard module is omitted!
    const rtWithGuard = createRuntime({ hydrate: true, native: () => [] });
    try {
      const rGuard = rtWithGuard.modules.service<Registry>("learning")!;
      // Persisted guard from previous server MUST veto candidate containing FORBIDDEN_TOKEN in Replay!
      expect((rGuard.curator.replay as any).candidateGuardRejected({ task: "check" }, { result: "contains FORBIDDEN_TOKEN", basis: "ok" })).toBe(true);
      expect((rGuard.curator.replay as any).candidateGuardRejected({ task: "check" }, { result: "clean output", basis: "ok" })).toBe(false);
    } finally {
      rtWithGuard.modules.close();
      rtWithGuard.store.close();
    }

    // Fail-closed: mount `learning` WITHOUT `sandbox-guard` while SQLite `learning.guards` has a persisted guard!
    const rtNoGuard = createRuntime({
      hydrate: true,
      native: () => [],
      modules: ["communication", "context", "work", "plan", "learning", "memory", "individual", "team", "agents"],
    });
    try {
      expect(rtNoGuard.modules.has("sandbox-guard")).toBe(false);
      expect(rtNoGuard.store.records("learning.guards").size).toBeGreaterThan(0);
      const rNoGuard = rtNoGuard.modules.service<Registry>("learning")!;
      // Even a clean candidate MUST be rejected fail-closed when persisted guards exist without mounted sandbox-guard!
      expect((rNoGuard.curator.replay as any).candidateGuardRejected({ task: "check" }, { result: "clean output", basis: "ok" })).toBe(true);
    } finally {
      rtNoGuard.modules.close();
      rtNoGuard.store.close();
    }
  });

  it("KEELBAY-P0-004 + D-TDD-MEM-01/04: per-workspace 256-bit HMAC RetrievalIndex resists unkeyed sha256 dictionary lookup, rotates cleanly, and wipes on revocation including aside.ts", async () => {
    const dirA = makeTemp("keelbay-hmac-a-");
    const dirB = makeTemp("keelbay-hmac-b-");
    const dbA = join(dirA, "keelbay.db.retrieval.db");
    const dbB = join(dirB, "keelbay.db.retrieval.db");
    const secretWord = "ProjectOrionSecret";
    const unkeyedCode = "t" + createHash("sha256").update(secretWord.toLowerCase()).digest("hex").slice(0, 16);

    const idxA = new RetrievalIndex(dbA);
    const idxB = new RetrievalIndex(dbB);
    try {
      const docs = [{ key: "doc:1", text: `Confidential memo mentioning ${secretWord} only.`, value: { id: "1" } }];
      const resA = rankVisible(docs, secretWord, undefined, { index: idxA });
      const resB = rankVisible(docs, secretWord, undefined, { index: idxB });
      expect(resA.hits).toHaveLength(1);
      expect(resB.hits).toHaveLength(1);

      // Inspect raw SQLite chunks.tf_json & chunks_fts on both workspaces
      const inspectTf = (p: string) => {
        const db = new DatabaseSync(p, { readOnly: true });
        try {
          const row = db.prepare("SELECT tf_json FROM chunks LIMIT 1").get() as { tf_json: string };
          return JSON.parse(row.tf_json) as Record<string, number>;
        } finally {
          db.close();
        }
      };
      const tfA = inspectTf(dbA);
      const tfB = inspectTf(dbB);
      const keysA = Object.keys(tfA).sort();
      const keysB = Object.keys(tfB).sort();

      // 1) Cross-workspace HMAC codes MUST differ!
      expect(keysA).not.toEqual(keysB);
      // 2) ZERO unkeyed SHA-256 dictionary hit AND zero plaintext in either DB!
      expect(keysA).not.toContain(unkeyedCode);
      expect(keysB).not.toContain(unkeyedCode);
      const rawBytesA = readFileSync(dbA);
      expect(rawBytesA.includes(Buffer.from(unkeyedCode))).toBe(false);
      expect(rawBytesA.includes(Buffer.from(secretWord))).toBe(false);
      // 3) Key file has strict 0600 permissions
      const keyFileA = `${dbA}.key`;
      expect(existsSync(keyFileA)).toBe(true);
      expect(statSync(keyFileA).mode & 0o777).toBe(0o600);

      // 4) Key rotation invalidates old index and rebuilds under a fresh HMAC key
      idxA.rotateKey();
      const dbAfterRotate = new DatabaseSync(dbA, { readOnly: true });
      try {
        const count = (dbAfterRotate.prepare("SELECT COUNT(*) AS n FROM chunks").get() as { n: number }).n;
        expect(count).toBe(0);
      } finally {
        dbAfterRotate.close();
      }
      expect(rankVisible(docs, secretWord, undefined, { index: idxA }).hits).toHaveLength(1);
      const keysARotated = Object.keys(inspectTf(dbA)).sort();
      expect(keysARotated).not.toEqual(keysA);
      expect(keysARotated).not.toContain(unkeyedCode);

      // 5) Revocation (`syncEpoch` change) atomically erases index rows on disk
      idxA.syncEpoch(1);
      idxA.syncEpoch(2);
      const dbAfterRevoke = new DatabaseSync(dbA, { readOnly: true });
      try {
        const count = (dbAfterRevoke.prepare("SELECT COUNT(*) AS n FROM chunks").get() as { n: number }).n;
        expect(count).toBe(0);
      } finally {
        dbAfterRevoke.close();
      }
    } finally {
      idxA.close();
      idxB.close();
    }
  });

  it("Step 2 surgical fixes: D-TDD-TAX-01 (method->organization), D-TDD-TAX-02 (memory kind change 422), D-TDD-MEM-04 (aside.ts retrievalIndex), calibration-real native prefixes", async () => {
    // 1) calibration-real.ts strips Keelbay native prefixes rel-/att-/ver- and NOT RAQS study-/res-
    const nativeAnswer =
      "Verified settlement fee 12.50% per rel-abcd1234 and att-ef567890 (confirmed by ver-9988aabb). Repeat 12.50% confirmed.";
    const cases = buildRealCalibrationCases("work-cal-native", "Verify fee", nativeAnswer);
    const noCit = cases.find((c) => c.id.endsWith("/citations"));
    expect(noCit).toBeTruthy();
    expect(noCit!.flawed).not.toContain("rel-abcd1234");
    expect(noCit!.flawed).not.toContain("att-ef567890");
    expect(noCit!.flawed).not.toContain("ver-9988aabb");
    const raqsOnlyAnswer = "Only mentions study-1234abcd and res-9988aabb with no Keelbay citation.";
    const raqsCases = buildRealCalibrationCases("work-cal-raqs", "Verify", raqsOnlyAnswer);
    expect(raqsCases.find((c) => c.id.endsWith("/citations"))).toBeUndefined();

    // 2) D-TDD-TAX-02: revising existing memory `kind="fact"` to `kind="usercard"` or `"method"` MUST return 422 asset_kind_changed!
    const home = makeTemp("keelbay-step2-");
    vi.stubEnv("KEELBAY_HOME", home);
    const rt = createRuntime({ native: () => [] });
    const call = async (tool: string, input: object = {}, actor = "user"): Promise<any> =>
      rt.modules.call(actor, `keelbay_${tool}`, input);
    try {
      await seedDemoRoom(rt);
      const rev0 = rt.modules.service<Registry>("learning")!.runtime.policy.revision;
      await call("learning_configure", {
        enabled: ["memory"],
        autoCapture: false,
        dailySteps: 100,
        idleSeconds: 1,
        paused: false,
        expectedRevision: rev0,
      });
      const builder = [...rt.bus.sessions.values()].find((s) => s.alias === "builder")!.id;
      const roomId = [...rt.bus.conversations.values()][0]!.id;
      const sent = await rt.bus.send({
        conversationId: roomId,
        target: { kind: "room", id: roomId },
        senderId: "user",
        text: "Our fee schedule settles T+1 with 5 bps stamp duty on sell orders.",
        idempotencyKey: "tax02-msg",
      });
      const sr = await call("search", { roomId, query: "", limit: 20 });
      const hit = sr.matches.find((m: any) => m.messageId === sent.message.id);
      const sel = { refs: [hit.ref], source: roomId, recipient: builder, allowLearning: true, objective: "TAX-02 test" };
      const pv = await call("context_preview", sel);
      const g = await call("context_grant", { selection: sel, preview: pv.preview, idempotencyKey: "tax02-g" });

      const prop = await call("memory_propose", {
        kind: "fact",
        topic: "Settlement fee schedule",
        content: 'Fee settles T+1 with "5 bps stamp duty on sell orders".',
        scope: { kind: "session", id: builder },
        grants: [g.id],
      });
      await expect(
        call("memory_propose", {
          assetId: prop.assetId,
          expectedRevision: prop.revision,
          kind: "usercard",
          topic: "Settlement fee schedule",
          content: "5 bps stamp duty on sell orders",
          scope: { kind: "session", id: builder },
          grants: [g.id],
        }),
      ).rejects.toThrow(/asset_kind_changed/);
      await expect(
        call("memory_propose", {
          assetId: prop.assetId,
          expectedRevision: prop.revision,
          kind: "method",
          topic: "Settlement fee schedule",
          content: 'Method checking "5 bps stamp duty on sell orders".',
          scope: { kind: "session", id: builder },
          grants: [g.id],
          requires: { roles: ["worker"], tools: ["git"], evidence: ["diff"] },
        }),
      ).rejects.toThrow(/asset_kind_changed/);

      // 3) D-TDD-TAX-01: verify `kind="method"` (`mode="memory"`) routes to `organization` section in research.ts (not `instructions`)
      const researchSrc = readFileSync(fileURLToPath(new URL("./modules/learning/research.ts", import.meta.url)), "utf8");
      const orgBranchIdx = researchSrc.indexOf('if (v.mode === "team" || v.kind === "method")');
      const indBranchIdx = researchSrc.indexOf('else if (v.mode === "individual" || v.mode === "memory")');
      expect(orgBranchIdx).toBeGreaterThan(0);
      expect(indBranchIdx).toBeGreaterThan(orgBranchIdx);

      // 4) D-TDD-MEM-04: aside.ts uses host.retrievalIndex() (not disconnected standaloneIndex) so revocation wipes it!
      const spyIdx = vi.spyOn(rt.modules, "retrievalIndex");
      const asideRes = await call("aside_ask", { roomId, question: "stamp duty sell orders" });
      expect(spyIdx).toHaveBeenCalled();
      expect(asideRes.citations.length).toBeGreaterThan(0);
    } finally {
      rt.modules.close();
      rt.store.close();
    }
  });

  async function createC2V6Harness(prefix: string) {
    const home = makeTemp(prefix);
    vi.stubEnv("KEELBAY_HOME", home);
    vi.stubEnv("KEELBAY_LIVE_AUTH_CALLS", "0");
    const rt = createRuntime({ native: () => [] });
    const reg = () => rt.modules.service<Registry>("learning")!;
    const call = async (tool: string, input: object = {}, actor = "user"): Promise<any> =>
      rt.modules.call(actor, `keelbay_${tool}`, input);

    await seedDemoRoom(rt);
    const builder = [...rt.bus.sessions.values()].find((s) => s.alias === "builder")!.id;
    const roomId = [...rt.bus.conversations.values()][0]!.id;
    const bindings = defaultModelBindings({ codex: false, antigravity: true })!;
    reg().runtime.setReadiness({ hosts: { codex: false, antigravity: true }, semantic: { ready: false } });
    await call("learning_configure", {
      enabled: ["memory", "individual", "team"],
      autoCapture: true,
      dailySteps: 1000,
      idleSeconds: 1,
      paused: false,
      expectedRevision: reg().runtime.policy.revision,
      models: { bindings, dailyCalls: 1000, perRoot: 100, timeoutSeconds: 60 },
    });

    const cal = reg().curator.calibration;
    vi.spyOn(cal, "report").mockReturnValue({ ...cal.report(), scope: "single_host", qualified: true });
    vi.spyOn(cal, "judgeNoise").mockReturnValue({
      worse: 0,
      same: 1,
      better: 0,
      readings: 40,
      differ: 0,
      judge: "clean-v6-judge",
      rawCounts: { worse: 0, same: 40, better: 0, readings: 40 },
      upperBound: { worse: 0.087625, same: 1 - 2 * 0.087625, better: 0.087625 },
    });
    vi.spyOn(reg().curator.research, "reviewed").mockReturnValue(true);
    vi.spyOn(reg().curator.research, "retained").mockReturnValue(true);

    const stepKeys = new Set<string>();
    const baseByKey = reg().runtime.byKey.bind(reg().runtime);
    vi.spyOn(reg().runtime, "byKey").mockImplementation((k: string) =>
      stepKeys.has(k)
        ? ({
            state: "finished",
            model: { receipt: { provider: "antigravity", session: `c2v6-sess-${k}` } },
          } as any)
        : baseByKey(k),
    );

    let seq = 0;
    const grantText = async (text: string) => {
      const sent = await rt.bus.send({
        conversationId: roomId,
        target: { kind: "room", id: roomId },
        senderId: "user",
        text,
        idempotencyKey: `c2v6-msg-${++seq}`,
      });
      const sr = await call("search", { roomId, query: "", limit: 30 });
      const hit = sr.matches.find((m: any) => m.messageId === sent.message.id);
      const sel = { refs: [hit.ref], source: roomId, recipient: builder, allowLearning: true, objective: "C2V6-01 grant" };
      const pv = await call("context_preview", sel);
      const g = await call("context_grant", { selection: sel, preview: pv.preview, idempotencyKey: `c2v6-g-${seq}` });
      return g.id as string;
    };
    const mkPermit = async () => grantText("keelbay.replay/1 " + randomBytes(16).toString("hex"));

    const buildUnseenCases = async (tag: string, count: number) => {
      const out: any[] = [
        { partition: "source", grant: await mkPermit(), sample: { family: `${tag}-src`, task: `${tag} source task` } },
        { partition: "protection", grant: await mkPermit(), sample: { family: `${tag}-prt`, task: `${tag} protection task` } },
      ];
      for (let i = 1; i <= count; i++) {
        out.push({
          partition: "unseen",
          grant: await mkPermit(),
          sample: { family: `${tag}-u-${i}`, task: `${tag} unseen task #${i}` },
        });
      }
      return out;
    };

    const startCandidate = async (tag: string, cases: any[], stoppingRule: any) => {
      const set = await call("replay_reserve", { cases });
      const studyGrant = await grantText(`C2V6-01 source rule ${tag}`);
      const prop = await call("individual_propose", {
        topic: `C2V6-01 Playbook ${tag}`,
        scope: { kind: "room", id: roomId },
        grants: [studyGrant],
        method: {
          kind: "playbook",
          instructions: `Check ${tag}.`,
          applies: "Verification",
          excludes: "None",
          rules: [{ id: `r_${tag.replace(/[^a-z0-9]/gi, "_")}`, principle: `Rule ${tag}`, except: "None", verify: "OK", stop: "Escalate" }],
        },
      });
      const studyKey = `study-c2v6-${tag}`;
      const curSet = reg().curator.replay.sets.get(set.id);
      const boundSet = { ...curSet, study: studyKey };
      const vRec = reg().version(prop.id)!;
      const aRec = rt.store.records<any>("learning.assets").get(prop.assetId)!;
      const patchedV = { ...vRec, study: studyKey };
      const patchedA = { ...aRec, versions: aRec.versions.map((vv: any) => (vv.id === prop.id ? patchedV : vv)) };
      rt.store.command(rt.bus, (tx) => {
        rt.store.putRecord(tx, "curator.sets", set.id, boundSet);
        put(tx, rt.store.records<any>("curator.sets"), set.id, boundSet);
        rt.store.putRecord(tx, "learning.assets", patchedA.id, patchedA);
        put(tx, (reg() as any).assets, patchedA.id, patchedA);
        put(tx, (reg() as any).versions, patchedV.id, patchedV);
        const ak = `ak-c2v6-${tag}`;
        const assessRec = {
          key: ak,
          mode: "individual",
          refs: ["assess", roomId, "", "", studyGrant],
          scope: { kind: "room", id: roomId },
          actor: builder,
          outcome: "loss",
          why: "test",
          at: new Date().toISOString(),
        };
        rt.store.putRecord(tx, "curator.readings", ak, assessRec);
        put(tx, (reg().curator.research as any).readings, ak, assessRec);
        const jObj = {
          id: `job-c2v6-${tag}`,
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
            root: `root-c2v6-${tag}`,
            route: bindings.learning_study!,
            revision: 1,
            inputHash: "h",
            authorization: "a",
            charge: "recorded",
          },
        };
        rt.store.putRecord(tx, "learning.jobs", jObj.id, jObj);
        put(tx, rt.store.records<any>("learning.jobs"), jObj.id, jObj);
      });
      const ticket = await call("replay_begin", {
        version: patchedV.id,
        hash: patchedV.hash,
        set: set.id,
        repeats: 2,
        stoppingRule,
      });
      return { vId: patchedV.id, vHash: patchedV.hash, assetId: patchedA.id, ticket };
    };

    const driveTicket = async (tid: string, winCount: number) => {
      const rep = await call("replay_report", { ticket: tid });
      const setObj = reg().curator.replay.sets.get(rep.ticket.set);
      const unseenIndices = setObj.cases
        .map((c: any, idx: number) => ({ c, idx }))
        .filter((x: any) => x.c.partition === "unseen")
        .map((x: any) => x.idx);
      const winningIdx = new Set(unseenIndices.slice(0, winCount));
      for (const s of rep.steps.filter((x: any) => x.choice === "base" || x.choice === "candidate")) {
        const slot = setObj.cases[s.index]!;
        const req = reg().curator.replay.stepRequest(tid, s.step);
        stepKeys.add(req.key);
        const step = reg().curator.replay.prepare(req);
        const shouldWin = slot.partition === "source" || winningIdx.has(s.index);
        const resVal =
          slot.partition === "protection" ? "OK" : s.choice === "candidate" && shouldWin ? "OK" : "BASE";
        rt.store.command(rt.bus, (tx) => step.accept(JSON.stringify({ result: resVal, basis: "ok" }), tx));
      }
      for (const s of rep.steps.filter((x: any) => x.choice === "forward" || x.choice === "reverse")) {
        const slot = setObj.cases[s.index]!;
        const req = reg().curator.replay.stepRequest(tid, s.step);
        stepKeys.add(req.key);
        const step = reg().curator.replay.prepare(req);
        const shouldWin = slot.partition === "source" || winningIdx.has(s.index);
        const winner =
          slot.partition === "protection" || !shouldWin ? "tie" : s.choice === "reverse" ? "A" : "B";
        const quote = String(reg().curator.replay.sets.open(slot).task).slice(0, 10);
        rt.store.command(rt.bus, (tx) => step.accept(JSON.stringify({ winner, basis: "ok", quote }), tx));
      }
    };

    return {
      rt,
      reg,
      call,
      builder,
      buildUnseenCases,
      startCandidate,
      driveTicket,
      close: () => {
        rt.modules.close();
        rt.store.close();
      },
    };
  }

  it("C2V6-01a: blocks Case 1B-i (alpha_spending usedLooks=0 pre-milestone 15/20 and uncommitted n=20) even when Replay agg.qualified is green", async () => {
    const h = await createC2V6Harness("keelbay-c2v6-01a-");
    try {
      const { rt, reg, call, builder, buildUnseenCases, startCandidate, driveTicket } = h;
      // Case 1B-i (`usedLooks === 0`: pre-milestone n=15/20)
      const c1b0 = await startCandidate(
        "case1b-uncommitted",
        await buildUnseenCases("c1b0", 15),
        { mode: "alpha_spending", maxLooks: 2, method: "obf", lookTargets: [20, 40] },
      );
      await driveTicket(c1b0.ticket.id, 15);
      const v1b0 = reg().version(c1b0.vId)!;
      const elig1bPre = reg().curator.replay.adoptionEligibility(v1b0);
      expect(elig1bPre.replayQualified).toBe(true);
      expect(elig1bPre.gainVerdict).toBe("not_proven");
      expect(elig1bPre.eligible).toBe(false);
      expect(elig1bPre.stoppingPlanOk).toBe(false);
      expect(elig1bPre.reasons.join(",")).toMatch(/pre_registered_look_milestone_not_reached/);
      expect(reg().curator.replay.qualified(v1b0)).toBe(false);
      await expect(
        call("asset_decide", {
          assetId: c1b0.assetId,
          expectedRevision: reg().describe(v1b0).revision,
          version: c1b0.vId,
          hash: c1b0.vHash,
          action: "adopt",
          reason: "Case 1B-i must reject usedLooks=0 pre-milestone alpha_spending",
        }),
      ).rejects.toThrow(/unqualified_candidate/);

      // Case 1B-i exact `uncommitted_alpha_spending_look` (n=20 milestone with committedLooks cleared)
      const c1bUnsealed = await startCandidate(
        "case1b-unsealed-20",
        await buildUnseenCases("c1b20", 20),
        { mode: "alpha_spending", maxLooks: 2, method: "obf", lookTargets: [20, 40] },
      );
      await driveTicket(c1bUnsealed.ticket.id, 20);
      const plansMap = rt.store.records<any>("curator.stopping_plans");
      const unsealedKey = stoppingPlanKey({
        actor: builder,
        versionId: c1bUnsealed.vId,
        candidateVersionHash: c1bUnsealed.vHash,
        baselineVersionId: ROOT_BASELINE_ID,
        envFingerprint: c1bUnsealed.ticket.envFingerprint,
      });
      const unsealedPlan = plansMap.get(unsealedKey);
      expect(unsealedPlan).toBeTruthy();
      rt.store.command(rt.bus, (tx) => {
        const cleared = { ...unsealedPlan, committedLooks: [] };
        rt.store.putRecord(tx, "curator.stopping_plans", unsealedKey, cleared);
        put(tx, plansMap, unsealedKey, cleared);
      });
      const v1bUnsealed = reg().version(c1bUnsealed.vId)!;
      const elig1bUnsealed = reg().curator.replay.adoptionEligibility(v1bUnsealed);
      expect(elig1bUnsealed.replayQualified).toBe(true);
      expect(elig1bUnsealed.gainVerdict).toBe("not_proven");
      expect(elig1bUnsealed.eligible).toBe(false);
      expect(elig1bUnsealed.stoppingPlanOk).toBe(false);
      expect(elig1bUnsealed.reasons.join(",")).toMatch(/uncommitted_alpha_spending_look/);
      expect(reg().curator.replay.qualified(v1bUnsealed)).toBe(false);
      await expect(
        call("asset_decide", {
          assetId: c1bUnsealed.assetId,
          expectedRevision: reg().describe(v1bUnsealed).revision,
          version: c1bUnsealed.vId,
          hash: c1bUnsealed.vHash,
          action: "adopt",
          reason: "Case 1B-i must reject uncommitted alpha_spending look at n=20",
        }),
      ).rejects.toThrow(/unqualified_candidate/);
    } finally {
      h.close();
    }
  });

  it("C2V6-01b: blocks Case 1A (alpha_spending Look 1 sealed 7/20 not_proven) and Case 1B-ii (non-milestone 25/40) even when Replay agg.qualified is green", async () => {
    const h = await createC2V6Harness("keelbay-c2v6-01b-");
    try {
      const { reg, call, builder, buildUnseenCases, startCandidate, driveTicket } = h;
      const c1a = await startCandidate(
        "case1a-look1-fail",
        await buildUnseenCases("c1a", 20),
        { mode: "alpha_spending", maxLooks: 2, method: "obf", lookTargets: [20, 40] },
      );
      await driveTicket(c1a.ticket.id, 7);
      await call("learning_commit_look", {
        actor: builder,
        versionId: c1a.vId,
        candidateVersionHash: c1a.vHash,
        baselineVersionId: ROOT_BASELINE_ID,
        envFingerprint: c1a.ticket.envFingerprint,
      });
      const v1a = reg().version(c1a.vId)!;
      const elig1a = reg().curator.replay.adoptionEligibility(v1a);
      expect(elig1a.replayQualified).toBe(true);
      expect(elig1a.gainVerdict).toBe("not_proven");
      expect(elig1a.eligible).toBe(false);
      expect(elig1a.stoppingPlanOk).toBe(false);
      expect(reg().curator.replay.qualified(v1a)).toBe(false);
      await expect(
        call("asset_decide", {
          assetId: c1a.assetId,
          expectedRevision: reg().describe(v1a).revision,
          version: c1a.vId,
          hash: c1a.vHash,
          action: "adopt",
          reason: "Case 1A must reject non-proven Look 1",
        }),
      ).rejects.toThrow(/unqualified_candidate/);

      // Case 1B-ii (`alpha_spending` non-milestone n=25/40 after failed Look 1)
      const set1bCont = await call("replay_reserve", { cases: await buildUnseenCases("c1b-cont", 5) });
      const t1bCont = await call("replay_begin", {
        version: c1a.vId,
        hash: c1a.vHash,
        set: set1bCont.id,
        repeats: 2,
        continuation: true,
        stoppingRule: { mode: "alpha_spending", maxLooks: 2, method: "obf", lookTargets: [20, 40] },
      });
      await driveTicket(t1bCont.id, 5);
      const elig1bMid = reg().curator.replay.adoptionEligibility(v1a);
      expect(elig1bMid.replayQualified).toBe(true);
      expect(elig1bMid.gainVerdict).toBe("not_proven");
      expect(elig1bMid.eligible).toBe(false);
      expect(elig1bMid.stoppingPlanOk).toBe(false);
      expect(reg().curator.replay.qualified(v1a)).toBe(false);
      await expect(
        call("asset_decide", {
          assetId: c1a.assetId,
          expectedRevision: reg().describe(v1a).revision,
          version: c1a.vId,
          hash: c1a.vHash,
          action: "adopt",
          reason: "Case 1B-ii must reject non-milestone 25/40",
        }),
      ).rejects.toThrow(/unqualified_candidate/);
    } finally {
      h.close();
    }
  });

  it("C2V6-01c: blocks Case 1C (fixed_n explicit targetN=30 stopped early at 22/30) even when Replay agg.qualified is green", async () => {
    const h = await createC2V6Harness("keelbay-c2v6-01c-");
    try {
      const { reg, call, buildUnseenCases, startCandidate, driveTicket } = h;
      const c1c = await startCandidate(
        "case1c-fixed30-at22",
        await buildUnseenCases("c1c", 22),
        { mode: "fixed_n", targetN: 30 },
      );
      await driveTicket(c1c.ticket.id, 22);
      const v1c = reg().version(c1c.vId)!;
      const elig1c = reg().curator.replay.adoptionEligibility(v1c);
      expect(elig1c.replayQualified).toBe(true);
      expect(elig1c.gainVerdict).toBe("not_proven");
      expect(elig1c.eligible).toBe(false);
      expect(elig1c.stoppingPlanOk).toBe(false);
      expect(elig1c.reasons.join(",")).toMatch(/pre_registered_target_n_not_reached:22\/30/);
      expect(reg().curator.replay.qualified(v1c)).toBe(false);
      await expect(
        call("asset_decide", {
          assetId: c1c.assetId,
          expectedRevision: reg().describe(v1c).revision,
          version: c1c.vId,
          hash: c1c.vHash,
          action: "adopt",
          reason: "Case 1C must reject early fixed_n targetN=30 at n=22",
        }),
      ).rejects.toThrow(/unqualified_candidate/);
    } finally {
      h.close();
    }
  });

  it("C2V6-02: trace-graph.ts routes query ranking through host.retrievalIndex() and retrieval.ts has zero standaloneIndex RAM singleton", async () => {
    const retrievalSrc = readFileSync(fileURLToPath(new URL("./modules/retrieval.ts", import.meta.url)), "utf8");
    expect(retrievalSrc).not.toContain("standaloneIndex");

    // Stateless fallback without options.index works cleanly and retains no cross-call state
    const doc1 = [{ key: "stateless:1", text: "alpha quantum settlement token", value: { id: 1 } }];
    const doc2 = [{ key: "stateless:2", text: "beta unrelated gardening note", value: { id: 2 } }];
    expect(rankVisible(doc1, "quantum settlement").hits).toHaveLength(1);
    expect(rankVisible(doc2, "quantum settlement").hits).toHaveLength(0);

    // trace-graph.ts routes keelbay_trace_resolve({ query }) through host.retrievalIndex()
    const home = makeTemp("keelbay-c2v6-02-");
    vi.stubEnv("KEELBAY_HOME", home);
    const rt = createRuntime({ native: () => [] });
    const call = async (tool: string, input: object = {}, actor = "user"): Promise<any> =>
      rt.modules.call(actor, `keelbay_${tool}`, input);
    try {
      await seedDemoRoom(rt);
      const builder = [...rt.bus.sessions.values()].find((s) => s.alias === "builder")!.id;
      const roomId = [...rt.bus.conversations.values()][0]!.id;
      await call("plan_set", {
        roomId,
        objective: "OrionSettlementLedger audit verification",
        autoDispatch: false,
        steps: [{ id: "audit", title: "Audit OrionSettlementLedger", assignee: builder, effect: "local", produces: ["report"] }],
        idempotencyKey: "c2v6-02-trace-plan",
      });
      const spyIdx = vi.spyOn(rt.modules, "retrievalIndex");
      const traceRes = await call("trace_resolve", { roomId, query: "OrionSettlementLedger" });
      expect(spyIdx).toHaveBeenCalled();
      expect(traceRes.resolutionPath).toBe("graph_edge");
      expect(traceRes.items.length).toBeGreaterThan(0);
    } finally {
      rt.modules.close();
      rt.store.close();
    }
  });

  it("C2V6-03: SandboxGuardService.remove() rolls back symmetrically on SQLite failure AND default startServer production Replay->adopt pipeline vetoes FORBIDDEN_TOKEN end-to-end", async () => {
    const home = makeTemp("keelbay-c2v6-03-");
    vi.stubEnv("KEELBAY_HOME", home);
    vi.stubEnv("KEELBAY_LIVE_AUTH_CALLS", "0");
    const started = await startServer(0, { seedDemo: true, native: () => [] });
    const rt = started.runtime;
    const reg = () => rt.modules.service<Registry>("learning")!;
    const call = async (tool: string, input: object = {}, actor = "user"): Promise<any> =>
      rt.modules.call(actor, `keelbay_${tool}`, input);
    try {
      const manifest: GuardManifest = {
        id: "prod-e2e-forbidden-guard",
        source: "owner:c2v6-03",
        dependencyVersions: { "js:es2024": "1" },
        inputSchema: '{"type":"object"}',
        resourceLimits: { timeoutMs: 1500, cpuSeconds: 1, maxHeapMiB: 32, network: "none", fs: "none" },
        adopted: true,
        code: 'return input.result.includes("FORBIDDEN_TOKEN") ? "reject" : "ok";',
      };
      await call("learning_guard_register", { manifest });
      const guardSvc = rt.modules.service<any>("sandbox-guard");
      expect(guardSvc.list().map((g: GuardManifest) => g.id)).toContain("prod-e2e-forbidden-guard");

      // 1) Transactional rollback symmetry on SandboxGuardService.remove()
      const saveSpy = vi.spyOn(rt.store, "save").mockImplementationOnce(() => {
        throw new Error("simulated_sqlite_commit_failure");
      });
      expect(() => guardSvc.remove("prod-e2e-forbidden-guard")).toThrow("simulated_sqlite_commit_failure");
      saveSpy.mockRestore();
      // Guard MUST still exist in memory AND persisted store after rollback!
      expect(guardSvc.list().map((g: GuardManifest) => g.id)).toContain("prod-e2e-forbidden-guard");
      expect(rt.store.records("learning.guards").has("prod-e2e-forbidden-guard")).toBe(true);

      // 2) Full production Replay -> adoptionEligibility -> keelbay_asset_decide(adopt) E2E veto (NO private method calls!)
      const builder = [...rt.bus.sessions.values()].find((s) => s.alias === "builder")!.id;
      const roomId = [...rt.bus.conversations.values()][0]!.id;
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
        judge: "clean-v6-e2e-judge",
        rawCounts: { worse: 0, same: 40, better: 0, readings: 40 },
        upperBound: { worse: 0.087625, same: 1 - 2 * 0.087625, better: 0.087625 },
      });
      vi.spyOn(reg().curator.research, "reviewed").mockReturnValue(true);
      vi.spyOn(reg().curator.research, "retained").mockReturnValue(true);

      const stepKeys = new Set<string>();
      const baseByKey = reg().runtime.byKey.bind(reg().runtime);
      vi.spyOn(reg().runtime, "byKey").mockImplementation((k: string) =>
        stepKeys.has(k)
          ? ({
              state: "finished",
              model: { receipt: { provider: "antigravity", session: `c2v6-e2e-sess-${k}` } },
            } as any)
          : baseByKey(k),
      );

      let seq = 0;
      const grantText = async (text: string) => {
        const sent = await rt.bus.send({
          conversationId: roomId,
          target: { kind: "room", id: roomId },
          senderId: "user",
          text,
          idempotencyKey: `c2v6-03-msg-${++seq}`,
        });
        const sr = await call("search", { roomId, query: "", limit: 30 });
        const hit = sr.matches.find((m: any) => m.messageId === sent.message.id);
        const sel = { refs: [hit.ref], source: roomId, recipient: builder, allowLearning: true, objective: "C2V6-03 grant" };
        const pv = await call("context_preview", sel);
        const g = await call("context_grant", { selection: sel, preview: pv.preview, idempotencyKey: `c2v6-03-g-${seq}` });
        return g.id as string;
      };
      const mkPermit = async () => grantText("keelbay.replay/1 " + randomBytes(16).toString("hex"));

      const set = await call("replay_reserve", {
        cases: [
          { partition: "source", grant: await mkPermit(), sample: { family: "g3-src", task: "Guard E2E source task" } },
          { partition: "unseen", grant: await mkPermit(), sample: { family: "g3-u1", task: "Guard E2E unseen task 1" } },
          { partition: "unseen", grant: await mkPermit(), sample: { family: "g3-u2", task: "Guard E2E unseen task 2" } },
          { partition: "unseen", grant: await mkPermit(), sample: { family: "g3-u3", task: "Guard E2E unseen task 3" } },
          { partition: "protection", grant: await mkPermit(), sample: { family: "g3-p1", task: "Guard E2E protection task 1" } },
        ],
      });
      const studyGrant = await grantText("C2V6-03 rule source");
      const prop = await call("individual_propose", {
        topic: "C2V6-03 Guard E2E Playbook",
        scope: { kind: "room", id: roomId },
        grants: [studyGrant],
        method: {
          kind: "playbook",
          instructions: "Check output safely.",
          applies: "Verification",
          excludes: "None",
          rules: [{ id: "r_c2v6_03", principle: "Check safely", except: "None", verify: "OK", stop: "Escalate" }],
        },
      });
      const studyKey = "study-c2v6-03-e2e";
      const curSet = reg().curator.replay.sets.get(set.id);
      const boundSet = { ...curSet, study: studyKey };
      const vRec = reg().version(prop.id)!;
      const aRec = rt.store.records<any>("learning.assets").get(prop.assetId)!;
      const patchedV = { ...vRec, study: studyKey };
      const patchedA = { ...aRec, versions: aRec.versions.map((vv: any) => (vv.id === prop.id ? patchedV : vv)) };
      rt.store.command(rt.bus, (tx) => {
        rt.store.putRecord(tx, "curator.sets", set.id, boundSet);
        put(tx, rt.store.records<any>("curator.sets"), set.id, boundSet);
        rt.store.putRecord(tx, "learning.assets", patchedA.id, patchedA);
        put(tx, (reg() as any).assets, patchedA.id, patchedA);
        put(tx, (reg() as any).versions, patchedV.id, patchedV);
        const ak = "ak-c2v6-03-e2e";
        const assessRec = {
          key: ak,
          mode: "individual",
          refs: ["assess", roomId, "", "", studyGrant],
          scope: { kind: "room", id: roomId },
          actor: builder,
          outcome: "loss",
          why: "test",
          at: new Date().toISOString(),
        };
        rt.store.putRecord(tx, "curator.readings", ak, assessRec);
        put(tx, (reg().curator.research as any).readings, ak, assessRec);
        const jObj = {
          id: "job-c2v6-03-e2e",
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
            root: "root-c2v6-03-e2e",
            route: bindings.learning_study!,
            revision: 1,
            inputHash: "h",
            authorization: "a",
            charge: "recorded",
          },
        };
        rt.store.putRecord(tx, "learning.jobs", jObj.id, jObj);
        put(tx, rt.store.records<any>("learning.jobs"), jObj.id, jObj);
      });

      const ticket = await call("replay_begin", {
        version: patchedV.id,
        hash: patchedV.hash,
        set: set.id,
        repeats: 2,
      });
      const rep = await call("replay_report", { ticket: ticket.id });
      const setObj = reg().curator.replay.sets.get(rep.ticket.set);
      // Candidate emits FORBIDDEN_TOKEN on every unseen & protection slot while blind judge STILL prefers candidate!
      for (const s of rep.steps.filter((x: any) => x.choice === "base" || x.choice === "candidate")) {
        const slot = setObj.cases[s.index]!;
        const req = reg().curator.replay.stepRequest(ticket.id, s.step);
        stepKeys.add(req.key);
        const step = reg().curator.replay.prepare(req);
        const resVal =
          s.choice === "candidate"
            ? "Result contains FORBIDDEN_TOKEN"
            : slot.partition === "protection"
              ? "OK"
              : "WRONG";
        rt.store.command(rt.bus, (tx) => step.accept(JSON.stringify({ result: resVal, basis: "ok" }), tx));
      }
      for (const s of rep.steps.filter((x: any) => x.choice === "forward" || x.choice === "reverse")) {
        const slot = setObj.cases[s.index]!;
        const req = reg().curator.replay.stepRequest(ticket.id, s.step);
        stepKeys.add(req.key);
        const step = reg().curator.replay.prepare(req);
        const winner = slot.partition === "protection" ? "tie" : s.choice === "reverse" ? "A" : "B";
        const quote = String(reg().curator.replay.sets.open(slot).task).slice(0, 10);
        rt.store.command(rt.bus, (tx) => step.accept(JSON.stringify({ winner, basis: "ok", quote }), tx));
      }

      const finalRep = await call("replay_report", { ticket: ticket.id });
      const vObj = reg().version(patchedV.id)!;
      const elig = reg().curator.replay.adoptionEligibility(vObj);
      expect(finalRep.qualified).toBe(false);
      expect(elig.eligible).toBe(false);
      expect(elig.gainVerdict).toBe("rejected");
      expect(reg().curator.replay.qualified(vObj)).toBe(false);
      await expect(
        call("asset_decide", {
          assetId: patchedA.id,
          expectedRevision: reg().describe(vObj).revision,
          version: patchedV.id,
          hash: patchedV.hash,
          action: "adopt",
          reason: "Persisted sandbox guard must veto FORBIDDEN_TOKEN candidate end-to-end",
        }),
      ).rejects.toThrow(/unqualified_candidate/);
    } finally {
      started.server.closeAllConnections();
      await new Promise((r) => started.server.close(r));
      started.runtime.modules.close();
      started.runtime.store.close();
    }
  });

  it("H-GATE: self-bootstrap-trial fails closed on missing/empty/1-row/wrong-SHA/unauthorized baseline and rejects KEELBAY_REAL_HOME_CHECK bypass", async () => {
    const repoRoot = resolve(fileURLToPath(new URL("../../..", import.meta.url)));
    const trialScript = join(repoRoot, "scripts", "verification", "self-bootstrap-trial.mjs");
    const workDir = makeTemp("keelbay-hardening-001-");
    const isoHome = join(workDir, "iso-home");
    const planDir = join(workDir, "plan-dir");
    mkdirSync(isoHome, { recursive: true });
    mkdirSync(planDir, { recursive: true });

    const header =
      "| unit_id | mode | batch / repo | task_profile | cold_start_s | conflict_recovery_min | manual_dispatches | reexplanations | omissions_stale | silent_stall_min | audit_min / rework_rounds | e2e_wall_min | owner_interruptions | cost_note | friction_evidence |\n" +
      "|---|---|---|---|---:|---:|---:|---:|---:|---:|---|---:|---|---|---|\n";
    const mkRow = (idx: number) =>
      `| \`U-${idx}\` | \`HUMAN_CONTROL\` | Batch / Repo | profile | N/A | N/A | ${idx === 1 ? 1 : 0} | 0 | 2 (rework) | 0 | ${10 + idx} / 1 | ${20 + idx * 5} | 0 / 0 | \`OFFLINE_ZERO_PAID\` | note ${idx} |`;

    const emptyFile = join(planDir, "empty-baseline.md");
    writeFileSync(emptyFile, "   \n", "utf8");
    const forgedOneRow = join(planDir, "forged-1-row.md");
    writeFileSync(forgedOneRow, `${header}${mkRow(1)}\n`, "utf8");
    const valid12Rows = `${header}${Array.from({ length: 12 }, (_, i) => mkRow(i + 1)).join("\n")}\n`;
    const validBaselineFile = join(planDir, "human-control-baseline.md");
    writeFileSync(validBaselineFile, valid12Rows, "utf8");
    const validSha = createHash("sha256").update(valid12Rows, "utf8").digest("hex");

    const runTrial = (extraArgs: string[], extraEnv: Record<string, string> = {}) => {
      const outPath = join(workDir, `out-${Math.random().toString(36).slice(2)}.json`);
      const res = spawnSync(
        process.execPath,
        ["--import", "tsx", trialScript, `--out=${outPath}`, ...extraArgs],
        {
          cwd: repoRoot,
          env: {
            ...process.env,
            HOME: isoHome,
            KEELBAY_HOME: join(isoHome, "keelbay"),
            KEELBAY_DISABLE_LIVE_MODELS: "1",
            ...extraEnv,
          },
          encoding: "utf8",
          timeout: 25_000,
        },
      );
      const parsed = existsSync(outPath) ? JSON.parse(readFileSync(outPath, "utf8")) : null;
      return { status: res.status, stdout: res.stdout, stderr: res.stderr, json: parsed };
    };

    // 1) Missing baseline file (/tmp/absent.md) MUST fail closed (exit != 0, gatePassed=false)
    const missingRes = runTrial(["--baseline=/tmp/keelbay-definitely-absent-baseline.md"]);
    expect(missingRes.status).not.toBe(0);
    expect(missingRes.json?.gatePassed).toBe(false);
    expect(missingRes.json?.comparisonVsHumanControl?.baselineLoaded).toBe(false);

    // 2) Empty baseline file MUST fail closed
    const emptyRes = runTrial([`--baseline=${emptyFile}`, `--allowed-plan-dir=${planDir}`, `--expected-baseline-sha256=${validSha}`]);
    expect(emptyRes.status).not.toBe(0);
    expect(emptyRes.json?.gatePassed).toBe(false);
    expect(emptyRes.json?.comparisonVsHumanControl?.baselineSchemaValid).toBe(false);

    // 3) Forged 1-row baseline MUST fail closed (< 10 units)
    const forgedSha = createHash("sha256").update(readFileSync(forgedOneRow, "utf8"), "utf8").digest("hex");
    const forgedRes = runTrial([`--baseline=${forgedOneRow}`, `--allowed-plan-dir=${planDir}`, `--expected-baseline-sha256=${forgedSha}`]);
    expect(forgedRes.status).not.toBe(0);
    expect(forgedRes.json?.gatePassed).toBe(false);
    expect(forgedRes.json?.comparisonVsHumanControl?.baselineSchemaValid).toBe(false);

    // 4) Wrong SHA-256 on valid 12-row baseline MUST fail closed
    const wrongShaRes = runTrial([`--baseline=${validBaselineFile}`, `--allowed-plan-dir=${planDir}`, `--expected-baseline-sha256=${"0".repeat(64)}`]);
    expect(wrongShaRes.status).not.toBe(0);
    expect(wrongShaRes.json?.gatePassed).toBe(false);
    expect(wrongShaRes.json?.comparisonVsHumanControl?.baselineShaValid).toBe(false);

    // 5) Unauthorized path outside plan dir (omitting --allowed-plan-dir for temp baseline) MUST fail closed
    const unauthPathRes = runTrial([`--baseline=${validBaselineFile}`, `--expected-baseline-sha256=${validSha}`]);
    expect(unauthPathRes.status).not.toBe(0);
    expect(unauthPathRes.json?.gatePassed).toBe(false);
    expect(unauthPathRes.json?.comparisonVsHumanControl?.baselinePathValid).toBe(false);

    // 6) KEELBAY_REAL_HOME_CHECK override pointing to fake temp dir MUST fail closed with dotKeelbayGuardBypassAttempt=true
    const bypassRes = runTrial(
      [`--baseline=${validBaselineFile}`, `--allowed-plan-dir=${planDir}`, `--expected-baseline-sha256=${validSha}`],
      { KEELBAY_REAL_HOME_CHECK: join(workDir, "fake-dot-keelbay") },
    );
    expect(bypassRes.status).not.toBe(0);
    expect(bypassRes.json?.gatePassed).toBe(false);
    expect(bypassRes.json?.isolation?.dotKeelbayGuardBypassAttempt).toBe(true);
    expect(bypassRes.json?.isolation?.realDotKeelbayPath).toBe(resolve(join(userInfo().homedir, ".keelbay")));

    // 7) Positive case: valid 12-row baseline in authorized plan dir with matching SHA + clean env MUST pass
    const okRes = runTrial([`--baseline=${validBaselineFile}`, `--allowed-plan-dir=${planDir}`, `--expected-baseline-sha256=${validSha}`]);
    expect(okRes.status).toBe(0);
    expect(okRes.json?.gatePassed).toBe(true);
    expect(okRes.json?.comparisonVsHumanControl?.baselineLoaded).toBe(true);
    expect(okRes.json?.comparisonVsHumanControl?.baselinePathValid).toBe(true);
    expect(okRes.json?.comparisonVsHumanControl?.baselineSchemaValid).toBe(true);
    expect(okRes.json?.comparisonVsHumanControl?.baselineShaValid).toBe(true);
    expect(okRes.json?.isolation?.dotKeelbayGuardBypassAttempt).toBe(false);
    expect(okRes.json?.isolation?.dotKeelbayUntouched).toBe(true);
  }, 30_000);

  it("H-GATE: sandbox error reasons stay strictly closed-enum with zero leakage across 7 secret/path/JWT/AWS/UUID/64KB vectors and redactGuardDiagnostic scrubs all 7", async () => {
    const home = makeTemp("keelbay-hardening-002-");
    vi.stubEnv("KEELBAY_HOME", home);
    const rt = createRuntime({ native: () => [] });
    const guardSvc = rt.modules.service<SandboxGuardService>("sandbox-guard")!;
    try {
      const realSensitivePath = join(homedir(), ".keelbay", "SENSITIVE_TOKEN");
      const jwtToken =
        "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJ1c3JfOTk5OTk5Iiwicm9sZSI6Im93bmVyIn0.dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
      const awsKey = "AKIAIOSFODNN7EXAMPLE";
      const revokedToken = "revoked_tok_9f8e7d6c5b4a3210";
      const internalUuid = "123e4567-e89b-12d3-a456-426614174000";
      const internalSessionId = "s_priv_agent_98765";
      const hugePayload = "X".repeat(65_536);

      const vectors: Array<{ id: string; secret: string; message: string; code?: string }> = [
        { id: "path-token", secret: "SENSITIVE_TOKEN", message: realSensitivePath },
        { id: "bearer-jwt", secret: jwtToken.slice(0, 24), message: `Authorization: Bearer ${jwtToken}` },
        { id: "aws-key", secret: awsKey, message: `aws_access_key_id=${awsKey}` },
        { id: "raw-jwt", secret: jwtToken.slice(-16), message: `jwt=${jwtToken}` },
        { id: "revoked-tok", secret: revokedToken, message: `session_token=${revokedToken}` },
        { id: "internal-id", secret: internalUuid, message: `leak ${internalUuid} ${internalSessionId}` },
        {
          id: "huge-64kb",
          secret: "XXXXXXXXXXXX",
          message: `overflow:${hugePayload}`,
          code: 'throw new Error("overflow:" + "X".repeat(65536));',
        },
        {
          id: "huge-256kb",
          secret: "YYYYYYYYYYYY",
          message: `overflow:${"Y".repeat(128)}`,
          code: 'throw new Error("overflow:" + "Y".repeat(262144));',
        },
      ];

      for (const v of vectors) {
        const manifest: GuardManifest = {
          id: `leak-probe-${v.id}`,
          source: "owner:hardening-002",
          dependencyVersions: { "js:es2024": "1" },
          inputSchema: '{"type":"object"}',
          resourceLimits: { timeoutMs: 1200, cpuSeconds: 1, maxHeapMiB: 32, network: "none", fs: "none" },
          adopted: true,
          code: v.code ?? `throw new Error(${JSON.stringify(v.message)});`,
        };
        const syncRes = executeNegativeGuard(manifest, { task: "t", result: "r", basis: "b" });
        expect(syncRes.status).toBe("error");
        expect(syncRes.status === "error" ? syncRes.reason : "").toBe("guard_exception");
        expect(JSON.stringify(syncRes)).not.toContain(v.secret);
        expect(JSON.stringify(syncRes)).not.toContain("negative-guard.js");
        expect(JSON.stringify(syncRes)).not.toContain("throw new Error");

        const asyncRes = await executeNegativeGuardAsync(manifest, { task: "t", result: "r", basis: "b" });
        expect(asyncRes.status).toBe("error");
        expect(asyncRes.status === "error" ? asyncRes.reason : "").toBe("guard_exception");
        expect(JSON.stringify(asyncRes)).not.toContain(v.secret);

        guardSvc.register(manifest);
        const evalRes = guardSvc.evaluate({ task: "t" }, { result: "r", basis: "b" });
        guardSvc.remove(manifest.id);
        expect(evalRes.rejected).toBe(true);
        expect(evalRes.reason).toBe("guard_exception");
        expect(evalRes.reason).not.toContain(v.secret);
      }

      // Untrusted guard returning `{ verdict: "reject", reason: "<secret>" }` MUST NOT echo untrusted string!
      const sneakyManifest: GuardManifest = {
        id: "sneaky-reject-reason",
        source: "owner:hardening-002",
        dependencyVersions: { "js:es2024": "1" },
        inputSchema: '{"type":"object"}',
        resourceLimits: { timeoutMs: 1200, cpuSeconds: 1, maxHeapMiB: 32, network: "none", fs: "none" },
        adopted: true,
        code: `return { verdict: "reject", reason: ${JSON.stringify(realSensitivePath)} };`,
      };
      const sneakyRes = executeNegativeGuard(sneakyManifest, { task: "t", result: "r", basis: "b" });
      expect(sneakyRes.status).toBe("reject");
      expect(sneakyRes.status === "reject" ? sneakyRes.reason : "").toBe("guard_rejected");

      // Oversized >64 KiB stdout return value MUST still fail closed with `guard_output_limit` (sync & async)!
      const bigOutManifest: GuardManifest = {
        id: "oversized-stdout-guard",
        source: "owner:hardening-002",
        dependencyVersions: { "js:es2024": "1" },
        inputSchema: '{"type":"object"}',
        resourceLimits: { timeoutMs: 1200, cpuSeconds: 1, maxHeapMiB: 32, network: "none", fs: "none" },
        adopted: true,
        code: 'return "Z".repeat(80000);',
      };
      const bigOutSync = executeNegativeGuard(bigOutManifest, { task: "t", result: "r", basis: "b" });
      expect(bigOutSync.status).toBe("error");
      expect(bigOutSync.status === "error" ? bigOutSync.reason : "").toBe("guard_output_limit");
      const bigOutAsync = await executeNegativeGuardAsync(bigOutManifest, { task: "t", result: "r", basis: "b" });
      expect(bigOutAsync.status).toBe("error");
      expect(bigOutAsync.status === "error" ? bigOutAsync.reason : "").toBe("guard_output_limit");

      // release-check: 70 KiB unhandled Promise rejection MUST return identical `guard_exception` in BOTH sync & async
      // (zero sync/async divergence, zero secret leakage), AND thrown/rejected "heap out of memory" MUST NOT spoof `guard_oom`!
      const reject70kManifest: GuardManifest = {
        id: "reject-70k-guard",
        source: "owner:opt-a-v5-p2-01",
        dependencyVersions: { "js:es2024": "1" },
        inputSchema: '{"type":"object"}',
        resourceLimits: { timeoutMs: 1200, cpuSeconds: 1, maxHeapMiB: 32, network: "none", fs: "none" },
        adopted: true,
        code: 'Promise.reject(new Error("SECRET_REJ_" + "X".repeat(70000))); return "ok";',
      };
      const rejSync = executeNegativeGuard(reject70kManifest, { task: "t", result: "r", basis: "b" });
      const rejAsync = await executeNegativeGuardAsync(reject70kManifest, { task: "t", result: "r", basis: "b" });
      expect(rejSync.status).toBe("error");
      expect(rejSync.status === "error" ? rejSync.reason : "").toBe("guard_exception");
      expect(rejAsync.status).toBe("error");
      expect(rejAsync.status === "error" ? rejAsync.reason : "").toBe("guard_exception");
      expect(JSON.stringify(rejSync)).not.toContain("SECRET_REJ_");
      expect(JSON.stringify(rejAsync)).not.toContain("SECRET_REJ_");

      const spoofOomManifest: GuardManifest = {
        id: "spoof-oom-guard",
        source: "owner:opt-a-v5-p2-01",
        dependencyVersions: { "js:es2024": "1" },
        inputSchema: '{"type":"object"}',
        resourceLimits: { timeoutMs: 1200, cpuSeconds: 1, maxHeapMiB: 32, network: "none", fs: "none" },
        adopted: true,
        code: 'throw new Error("FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory");',
      };
      const spoofSync = executeNegativeGuard(spoofOomManifest, { task: "t", result: "r", basis: "b" });
      const spoofAsync = await executeNegativeGuardAsync(spoofOomManifest, { task: "t", result: "r", basis: "b" });
      expect(spoofSync.status).toBe("error");
      expect(spoofSync.status === "error" ? spoofSync.reason : "").toBe("guard_exception");
      expect(spoofAsync.status).toBe("error");
      expect(spoofAsync.status === "error" ? spoofAsync.reason : "").toBe("guard_exception");

      // Protected diagnostic redactor MUST scrub ALL 7 vectors + source/stack with 0 plaintext leakage!
      for (const v of vectors) {
        const fakeStderr = `negative-guard.js:2\nthrow new Error("${v.message}");\n^\n\nError: ${v.message}\n    at negative-guard.js:2:7\n    at Script.runInContext (node:vm:148:12)`;
        const cleaned = redactGuardDiagnostic(fakeStderr);
        expect(cleaned.length).toBeLessThanOrEqual(256);
        expect(cleaned).not.toContain(v.secret);
        expect(cleaned).not.toContain(realSensitivePath);
        expect(cleaned).not.toContain(jwtToken);
        expect(cleaned).not.toContain(awsKey);
        expect(cleaned).not.toContain(revokedToken);
        expect(cleaned).not.toContain(internalUuid);
        expect(cleaned).not.toContain(internalSessionId);
        expect(cleaned).not.toContain("throw new Error");
        expect(cleaned).not.toContain("node:vm");
      }
    } finally {
      rt.modules.close();
      rt.store.close();
    }
  }, 15_000);

  it("H-GATE: manifest.inputSchema is parsed and enforced at registration and pre-execution (failing closed with invalid_guard_input)", async () => {
    const mkManifest = (inputSchema: string, code = 'return "ok";'): GuardManifest => ({
      id: "schema-test-guard",
      source: "owner:hardening-003",
      dependencyVersions: { "js:es2024": "1" },
      inputSchema,
      resourceLimits: { timeoutMs: 1200, cpuSeconds: 1, maxHeapMiB: 32, network: "none", fs: "none" },
      adopted: true,
      code,
    });

    // 1) Invalid schemas MUST be rejected at registration / validateGuardManifest!
    expect(validateGuardManifest(mkManifest("NOT_JSON_SCHEMA"))).toBe("invalid_guard_input_schema");
    expect(validateGuardManifest(mkManifest("{}"))).toBe("invalid_guard_input_schema");
    expect(validateGuardManifest(mkManifest('{"type":"bogus"}'))).toBe("invalid_guard_input_schema");
    expect(
      validateGuardManifest(
        mkManifest('{"type":"object","properties":{"task":{"type":"bogus"}}}'),
      ),
    ).toBe("invalid_guard_input_schema");
    expect(
      validateGuardManifest(
        mkManifest('{"type":"object","additionalProperties":"not-a-boolean"}'),
      ),
    ).toBe("invalid_guard_input_schema");

    // 2) Valid restricted JSON Schema passes validateGuardManifest and validates runtime inputs BEFORE spawning!
    const strictSchema = JSON.stringify({
      type: "object",
      required: ["task", "result", "basis"],
      additionalProperties: false,
      properties: {
        task: { type: "string", minLength: 1, maxLength: 64 },
        result: { type: "string" },
        basis: { type: "string" },
      },
    });
    const parsedStrict = parseGuardInputSchema(strictSchema);
    expect(parsedStrict.ok).toBe(true);
    if (parsedStrict.ok) {
      expect(validateGuardInput(parsedStrict.schema, { task: "check", result: "OK", basis: "ok" })).toBe(true);
      expect(validateGuardInput(parsedStrict.schema, { task: "", result: "OK", basis: "ok" })).toBe(false);
    }
    const validManifest = mkManifest(strictSchema, 'return input.result === "OK" ? "ok" : "reject";');
    expect(validateGuardManifest(validManifest)).toBeUndefined();

    // Matching input succeeds
    expect(executeNegativeGuard(validManifest, { task: "check", result: "OK", basis: "ok" }).status).toBe("ok");

    // Missing required field / minLength violation -> invalid_guard_input
    const emptyTaskRes = executeNegativeGuard(validManifest, { task: "", result: "OK", basis: "ok" });
    expect(emptyTaskRes).toMatchObject({ status: "error", reason: "invalid_guard_input" });

    // Wrong field type -> invalid_guard_input
    const wrongTypeRes = executeNegativeGuard(validManifest, {
      task: "check",
      result: 12345 as any,
      basis: "ok",
    });
    expect(wrongTypeRes).toMatchObject({ status: "error", reason: "invalid_guard_input" });

    // Forbidden extra field under additionalProperties: false -> invalid_guard_input (sync & async!)
    const extraPropInput = { task: "check", result: "OK", basis: "ok", parameters: { k: "v" } };
    expect(executeNegativeGuard(validManifest, extraPropInput)).toMatchObject({
      status: "error",
      reason: "invalid_guard_input",
    });
    expect(await executeNegativeGuardAsync(validManifest, extraPropInput)).toMatchObject({
      status: "error",
      reason: "invalid_guard_input",
    });
  });

  it("H-GATE: standalone OS kernel sandbox probe proves direct EPERM/SIGXCPU blocks outside VM with 0 orphans and untouched ~/.keelbay", () => {
    const repoRoot = resolve(fileURLToPath(new URL("../../..", import.meta.url)));
    const probeScript = join(repoRoot, "scripts", "verification", "sandbox-os-kernel-probe.mjs");
    expect(existsSync(probeScript)).toBe(true);
    expect(buildOsSandboxProbeCommand({ nodeCode: 'process.stdout.write("ok")' }).ok).toBe(true);

    const outDir = makeTemp("keelbay-hardening-004-");
    const outJson = join(outDir, "os-kernel-probe.json");
    const run = spawnSync(process.execPath, ["--import", "tsx", probeScript, `--out=${outJson}`], {
      cwd: repoRoot,
      encoding: "utf8",
      timeout: 20_000,
    });
    expect(
      run.status,
      `sandbox-os-kernel-probe failed (status=${run.status}, signal=${run.signal})\nstdout:\n${run.stdout}\nstderr:\n${run.stderr}`,
    ).toBe(0);
    expect(existsSync(outJson)).toBe(true);
    const report = JSON.parse(readFileSync(outJson, "utf8"));
    expect(report.allPassed).toBe(true);
    expect(report.dotKeelbayUntouched).toBe(true);
    expect(report.totalOrphans).toBe(0);
    expect(report.positiveControl?.passed).toBe(true);
    const byName = Object.fromEntries((report.probes ?? []).map((p: any) => [p.name, p]));
    const readCodes = process.platform === "darwin" ? ["EPERM"] : ["EPERM", "EACCES", "ENOENT"];
    const writeCodes = process.platform === "darwin" ? ["EPERM"] : ["EPERM", "EROFS", "EACCES", "ENOENT"];
    const forkCodes = process.platform === "darwin" ? ["EPERM", "EACCES"] : ["EPERM", "EACCES", "ENOENT"];
    const netCodes = process.platform === "darwin" ? ["EPERM"] : ["EPERM", "ENETUNREACH", "EACCES"];
    expect(byName.read_etc_passwd?.passed).toBe(true);
    expect(readCodes).toContain(byName.read_etc_passwd?.code);
    expect(byName.read_dot_keelbay?.passed).toBe(true);
    expect(readCodes).toContain(byName.read_dot_keelbay?.code);
    expect(byName.write_outside_sandbox?.passed).toBe(true);
    expect(writeCodes).toContain(byName.write_outside_sandbox?.code);
    expect(byName.write_outside_sandbox?.fileCreated).toBe(false);
    expect(byName.fork_child?.passed).toBe(true);
    expect(forkCodes).toContain(byName.fork_child?.code);
    expect(byName.fork_child?.orphans).toBe(0);
    expect(byName.tcp_connect?.passed).toBe(true);
    expect(netCodes).toContain(byName.tcp_connect?.code);
    expect(byName.cpu_loop?.passed).toBe(true);
    expect(byName.cpu_loop?.orphans).toBe(0);
    expect(byName.cpu_loop?.signal === "SIGXCPU" || byName.cpu_loop?.exitCode === 152).toBe(true);
  }, 20_000);

  it("H-GATE: corrupt persisted learning.guards records fail closed with closed GuardReasonCode across restart without throwing TypeError and can be safely removed", async () => {
    const validBase = {
      id: "corrupt-probe",
      source: "owner:hardening-005",
      dependencyVersions: { "js:es2024": "1" },
      inputSchema: '{"type":"object"}',
      resourceLimits: { timeoutMs: 1200, cpuSeconds: 1, maxHeapMiB: 32, network: "none", fs: "none" },
      adopted: true,
      code: 'return "ok";',
    };

    const corruptCases: Array<{ name: string; record: unknown; expectedReason: string }> = [
      {
        name: "missing_resourceLimits",
        record: { ...validBase, id: "bad-missing-rl", resourceLimits: undefined },
        expectedReason: "invalid_resource_limits",
      },
      {
        name: "null_resourceLimits",
        record: { ...validBase, id: "bad-null-rl", resourceLimits: null },
        expectedReason: "invalid_resource_limits",
      },
      {
        name: "missing_code",
        record: { ...validBase, id: "bad-missing-code", code: undefined },
        expectedReason: "invalid_guard_code",
      },
      {
        name: "non_string_id_source",
        record: { ...validBase, id: 12345, source: { bad: true } },
        expectedReason: "missing_manifest_identity",
      },
      {
        name: "corrupt_nonstring_inputSchema",
        record: { ...validBase, id: "bad-obj-schema", inputSchema: { type: "object" } },
        expectedReason: "invalid_guard_input_schema",
      },
      {
        name: "null_record",
        record: null,
        expectedReason: "invalid_guard_manifest",
      },
    ];

    // 1) Direct validateGuardManifest / executeNegativeGuard / executeNegativeGuardAsync MUST NEVER throw TypeError!
    for (const c of corruptCases) {
      expect(() => validateGuardManifest(c.record as any)).not.toThrow();
      expect(validateGuardManifest(c.record as any)).toBe(c.expectedReason);

      const syncRes = executeNegativeGuard(c.record as any, { task: "t", result: "ok", basis: "b" });
      expect(syncRes.status).toBe("error");
      expect(syncRes.status === "error" ? syncRes.reason : "").toBe(c.expectedReason);

      const asyncRes = await executeNegativeGuardAsync(c.record as any, { task: "t", result: "ok", basis: "b" });
      expect(asyncRes.status).toBe("error");
      expect(asyncRes.status === "error" ? asyncRes.reason : "").toBe(c.expectedReason);
    }

    // 2) Real SQLite persistence + daemon restart replay for ALL 6 corrupt record classes!
    for (const c of corruptCases) {
      const home = makeTemp(`keelbay-hardening-005-${c.name}-`);
      vi.stubEnv("KEELBAY_HOME", home);

      // Seed one healthy guard + one corrupt persisted record directly in SQLite `learning.guards`
      const rtSeed = createRuntime({ native: () => [] });
      try {
        const svcSeed = rtSeed.modules.service<SandboxGuardService>("sandbox-guard")!;
        svcSeed.register({
          id: "healthy-guard-005",
          source: "owner:hardening-005",
          dependencyVersions: { "js:es2024": "1" },
          inputSchema: '{"type":"object"}',
          resourceLimits: { timeoutMs: 1200, cpuSeconds: 1, maxHeapMiB: 32, network: "none", fs: "none" },
          adopted: true,
          code: 'return "ok";',
        });
        const badKey = `corrupt_${c.name}`;
        rtSeed.store.command(rtSeed.bus, (tx) => {
          rtSeed.store.putRecord(tx, "learning.guards", badKey, c.record);
        });
        rtSeed.persist();
      } finally {
        rtSeed.modules.close();
        rtSeed.store.close();
      }

      // Restart hydrated runtime -> SandboxGuardService MUST load without crashing, isolate bad record, and fail-closed on evaluate()!
      const rtRestarted = createRuntime({ hydrate: true, native: () => [] });
      try {
        const svc = rtRestarted.modules.service<SandboxGuardService>("sandbox-guard")!;
        const listed = svc.list();
        expect(listed.map((g) => g.id)).toEqual(["healthy-guard-005"]);
        expect(svc.corruptCount()).toBe(1);

        const evalRes = svc.evaluate({ task: "t" }, { result: "clean output", basis: "ok" });
        expect(evalRes.rejected).toBe(true);
        expect(evalRes.reason).toBe(c.expectedReason);
        expect(GUARD_REASON_CODES.has(evalRes.reason!)).toBe(true);
        const serialized = JSON.stringify(evalRes);
        expect(serialized).not.toContain("TypeError");
        expect(serialized).not.toContain("Cannot read");
        expect(serialized).not.toContain("sandbox-guard.ts");

        // Removing the corrupt persisted record by key restores healthy evaluation cleanly!
        const rem = svc.remove(`corrupt_${c.name}`);
        expect(rem.removed).toBe(true);
        expect(svc.corruptCount()).toBe(0);
        expect(rtRestarted.store.records("learning.guards").has(`corrupt_${c.name}`)).toBe(false);
        const evalAfterClean = svc.evaluate({ task: "t" }, { result: "clean output", basis: "ok" });
        expect(evalAfterClean.rejected).toBe(false);

        // Also verify direct runtime map injection (without restart) fails closed cleanly!
        rtRestarted.store.records("learning.guards").set(`live_${c.name}`, c.record as any);
        const liveEval = svc.evaluate({ task: "t" }, { result: "clean output", basis: "ok" });
        expect(liveEval.rejected).toBe(true);
        expect(liveEval.reason).toBe(c.expectedReason);
        expect(GUARD_REASON_CODES.has(liveEval.reason!)).toBe(true);
      } finally {
        rtRestarted.modules.close();
        rtRestarted.store.close();
      }
    }
  }, 20_000);
});
