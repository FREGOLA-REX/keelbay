#!/usr/bin/env node
/**
 * `auto-loop-v2` unified 9-item verification runner.
 *
 * Single unified orchestration (`executeAutoLoop`) covering ALL 9 mandatory auto-loop items
 * against real `DaemonRuntime` + real `Background` + real `Calibration` + real `RsiPipeline`:
 *   1. `unified_budget_default_300_800`
 *   2. `unified_budget_negative_1_0_blocks_cal`
 *   3. `real_aa_reaches_min_10_bar_active` (40 real blind `calibration_real/v1` votes)
 *   4. `real_aa_9_to_10_zero_deactivation_needs_revalidation`
 *   5. `waiting_for_evidence_when_unseen_lt_3`
 *   6. `bar_active_multi_unseen_study_replay_adopt_undo` (full 2-repeat replay -> adopt -> undo)
 *   7. `immediate_trigger_exact_new_job_id_receipt` (valid strict-Zod `keelbay_learning_trigger`)
 *   8. `mid_flight_evolution_paused_memory_zero_loss`
 *   9. `probes_used_vs_replay_steps_separate_ledger` (cross-restart persistence)
 *
 * - NEVER mutates `process.env.HOME` (always isolates via `createRuntime({ home })`).
 * - Live `--live`: strictly gated by explicit `--live` + positive `KEELBAY_LIVE_AUTH_CALLS` via
 *   `assertLiveGate` + `BudgetCoordinator` wired directly into `runtime.execute` (`wrapBackgroundExecutor`),
 *   runs full 128-step synthetic calibration (or optional same-SHA `--cal-dir`), uses production
 *   queries (`bg.jobsMatching`, `bg.jobsByKey`, `allVersions`, `listMechanisms` — zero hardcoded
 *   offline-mock names/counters), and uses live-safe timeouts.
 * - Offline `--dry-check`: `authorizedLiveCalls = 0`, controlled local model executor on real daemon.
 * - Asserts real `~/.keelbay` has 0 mtime/size mutations before & after.
 */
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
  BudgetCoordinator,
  TIER1_HARD_CAPS,
  TIER2_HARD_CAPS,
  assertLiveGate,
  wrapBackgroundExecutor,
} from "../shared/budget-coordinator.mjs";

const CHECKLIST = [
  { id: "unified_budget_default_300_800", category: "budget" },
  { id: "unified_budget_negative_1_0_blocks_cal", category: "budget" },
  { id: "real_aa_reaches_min_10_bar_active", category: "calibration" },
  { id: "real_aa_9_to_10_zero_deactivation_needs_revalidation", category: "triple_deadlock" },
  { id: "waiting_for_evidence_when_unseen_lt_3", category: "triple_deadlock" },
  { id: "bar_active_multi_unseen_study_replay_adopt_undo", category: "triple_deadlock" },
  { id: "immediate_trigger_exact_new_job_id_receipt", category: "control_plane" },
  { id: "mid_flight_evolution_paused_memory_zero_loss", category: "decoupling" },
  { id: "probes_used_vs_replay_steps_separate_ledger", category: "accounting" },
];

function statKeelbayDir(realHome) {
  const dir = join(realHome, ".keelbay");
  if (!existsSync(dir)) return null;
  const files = [dir, join(dir, "keelbay.db"), join(dir, "keelbay.db-wal"), join(dir, "keelbay.db-shm")];
  return files
    .map((p) => {
      if (!existsSync(p)) return `${p}:missing`;
      const st = statSync(p);
      return `${p}:${Math.trunc(st.mtimeMs)}:${st.size}`;
    })
    .join("|");
}

async function waitForJob(bg, key, states = ["finished", "failed", "cancelled"], maxMs = 15_000, pollMs = 10) {
  const deadline = Date.now() + maxMs;
  while (Date.now() < deadline) {
    const job = bg.jobsByKey(key).find((j) => states.includes(j.state));
    if (job) return job;
    await new Promise((r) => setTimeout(r, pollMs));
  }
  return bg.jobsByKey(key).at(-1);
}

async function waitForJobId(bg, jobId, states = ["finished", "failed", "cancelled"], maxMs = 15_000, pollMs = 10) {
  const deadline = Date.now() + maxMs;
  while (Date.now() < deadline) {
    const job = bg.job(jobId);
    if (job && states.includes(job.state)) return job;
    await new Promise((r) => setTimeout(r, pollMs));
  }
  return bg.job(jobId);
}

async function drainAllJobs(rt, { maxTicks = 120, jobWaitMs = 5_000, pollMs = 5 } = {}) {
  const bg = rt.modules.service("learning").runtime;
  for (let i = 0; i < maxTicks; i++) {
    rt.modules.lastForeground = 0;
    await rt.modules.tick();
    const active = bg.jobsMatching((j) => j.state === "running" || j.state === "queued");
    const running = active.filter((j) => j.state === "running");
    if (running.length) {
      await Promise.all(
        running.map((j) => waitForJobId(bg, j.id, ["finished", "failed", "cancelled"], jobWaitMs, Math.max(10, pollMs))),
      );
      continue;
    }
    const queued = active.filter((j) => j.state === "queued");
    if (!queued.length) break;
    await new Promise((r) => setTimeout(r, pollMs));
  }
}

async function invokeStudyProbeOverMcp(toolsUrl, { feedback_ref, node, kind, content }) {
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { StreamableHTTPClientTransport } = await import("@modelcontextprotocol/sdk/client/streamableHttp.js");
  const client = new Client({ name: "auto-loop-v2-probe", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(toolsUrl)));
  try {
    const raw = await client.callTool({
      name: "learning_probe",
      arguments: { feedback_ref, node, kind, content },
    });
    const text = raw?.content?.[0]?.text ?? "{}";
    return JSON.parse(text);
  } finally {
    await client.close();
  }
}

function collectSeparatedAccounting(bgInst) {
  const ov = bgInst.overview();
  const bd = ov.dailyCallsBreakdown;
  const breakdownSum = bd.normal + bd.calibration + bd.realCalibration + bd.probes + bd.retries;
  const replayJobs = bgInst.jobsMatching((j) => j.model?.refs?.[0] === "replay/v1");
  const replayExecuted = replayJobs.filter((j) => j.model?.lease && j.model.charge !== "not_sent");
  const replayUniqueKeys = new Set(replayExecuted.map((j) => j.model.key));
  const replayStepsSpent = replayExecuted.reduce((s, j) => s + (j.steps ?? 1), 0);
  const replayCalls = replayExecuted.length;
  const replayRetries = Math.max(0, replayExecuted.length - replayUniqueKeys.size);
  const probeJobs = bgInst.jobsMatching(
    (j) => j.model?.refs?.[0] === "probe/v1" || j.model?.refs?.[0] === "probe_job/v1",
  );
  const probeExecuted = probeJobs.filter((j) => j.model?.lease && j.model.charge !== "not_sent");
  const probesUsed = probeExecuted.length;
  return {
    dailyCallsUsed: ov.dailyCallsUsed,
    externalCalls: ov.externalCalls,
    totalWorkspaceStepsSpent: ov.spent,
    breakdown: bd,
    breakdownSum,
    replayStepsSpent,
    replayCalls,
    replayRetries,
    probesUsed,
  };
}

function installControlledExecutor(rt, controls) {
  const reg = rt.modules.service("learning");
  let seq = 0;
  reg.runtime.execute = async ({ route, prompt, authorize, tools }) => {
    authorize("acct_autoloop_ctrl");
    const session = `s_autoloop_${++seq}`;
    if (prompt.includes("Perform this read-only diagnostic probe")) {
      return {
        ...route,
        session,
        turn: "t1",
        text: JSON.stringify({ result: "OK-WITH-CHECKSUM" }),
        usage: { input: 25, output: 10 },
      };
    }
    if (prompt.startsWith("Read these defect mechanisms")) {
      // The controlled fixture has two distinct defects (rollback and CSV
      // formatting). It must implement the same negative merge protocol as live.
      const { mechanisms } = JSON.parse(prompt.split("\n").at(-1));
      assert.ok(mechanisms.length >= 2);
      assert.equal(new Set(mechanisms.map(m => m.canonical)).size, mechanisms.length);
      return { ...route, session, turn: "t1", text: JSON.stringify({ merges: [] }), usage: { input: 20, output: 5 } };
    }
    if (prompt.includes("Classify whether the latest user message is feedback")) {
      return { ...route, session, turn: "t1", text: JSON.stringify({ kind: "none", reason: "controlled" }), usage: { input: 10, output: 5 } };
    }
    if (prompt.includes("Answer the following work request")) {
      const payload = JSON.parse(prompt.split("\n").at(-1));
      const ctrl = controls.find((c) => c.task === payload.task);
      return {
        ...route,
        session,
        turn: "t1",
        text: JSON.stringify({ result: ctrl?.result ?? "OK", basis: ctrl?.good ?? "Controlled" }),
        usage: { input: 20, output: 10 },
      };
    }
    if (prompt.includes("Audit a completed task")) {
      const parsed = JSON.parse(prompt.split("\n").at(-1));
      const outRec = parsed.records.find((r) => r.phase.includes("/output/")) ?? parsed.records[0];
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
          mechanism: "missing-checksum-header",
          finding: "Deliverable missing checksum header.",
          first: { ref: outRec.ref, phase: outRec.phase, quote: outRec.text.slice(0, 24) },
          counterevidence: [],
        }),
        usage: { input: 50, output: 20 },
      };
    }
    if (prompt.includes("Independently reconstruct what happened")) {
      const parsed = JSON.parse(prompt.split("\n").at(-1));
      const outRec = parsed.records.find((r) => r.phase.includes("/output/")) ?? parsed.records[0];
      let probeSupport = null;
      if (tools?.url && tools.names?.includes("learning_probe")) {
        const target = parsed?.studyTools?.available?.[0];
        if (target?.feedback_ref && target?.node) {
          const probeRes = await invokeStudyProbeOverMcp(tools.url, {
            feedback_ref: target.feedback_ref,
            node: target.node,
            kind: "playbook",
            content: "Always include SHA-256 checksum header in ledger exports.",
          });
          if (probeRes?.probed && probeRes?.evidence_ref) {
            probeSupport = { ref: probeRes.evidence_ref, phase: "probe", quote: String(probeRes.trial ?? "OK-WITH-CHECKSUM").slice(0, 24) };
          }
        }
      }
      return {
        ...route,
        session,
        turn: "t1",
        text: JSON.stringify({
          outcome: "propose",
          title: "autoloop-checksum-playbook",
          change: "local",
          alternatives: [
            {
              explanation: "Missing checklist",
              test: "Re-run with checklist via learning_probe",
              support: probeSupport ?? { ref: outRec.ref, phase: outRec.phase, quote: outRec.text.slice(0, 24) },
            },
            { explanation: "One-off omission", test: "Check recurrence", support: { ref: outRec.ref, phase: outRec.phase, quote: outRec.text.slice(0, 24) } },
          ],
          why: "Include checksum header on ledger exports.",
          predicts: "Output always includes SHA-256 checksum header.",
          boundary: "Ledger exports only.",
          method: {
            kind: "playbook",
            instructions: "Always include SHA-256 checksum header in ledger exports.",
            applies: "Ledger exports",
            excludes: "Casual status updates",
            rules: [{ id: "checksum-hdr", principle: "Add checksum header", except: "None", verify: "Header present", stop: "Done" }],
          },
        }),
        usage: { input: 60, output: 30 },
      };
    }
    if (prompt.includes("Check this proposal against the actual evidence")) {
      const parsed = JSON.parse(prompt.split("\n").at(-1));
      const outRec = parsed.records.find((r) => r.phase.includes("/output/")) ?? parsed.records[0];
      return {
        ...route,
        session,
        turn: "t1",
        text: JSON.stringify({
          decision: "pass",
          reason: "Evidence supports scoped rule.",
          support: { ref: outRec.ref, phase: outRec.phase, quote: outRec.text.slice(0, 24) },
          unrelated: false,
          permissionRisk: false,
          unsupported: false,
        }),
        usage: { input: 40, output: 20 },
      };
    }
    if (prompt.includes('Reply with exactly {"result":')) {
      const payload = JSON.parse(prompt.split("\n").at(-1));
      const hasMethod = Boolean(payload.method);
      return {
        ...route,
        session,
        turn: "t1",
        text: JSON.stringify({
          result: hasMethod ? "OK-WITH-CHECKSUM" : "OK-PLAIN",
          basis: hasMethod ? "Included SHA-256 checksum header." : "No checksum header.",
        }),
        usage: { input: 40, output: 15 },
      };
    }
    if (prompt.includes('"entries"') || prompt.includes("memory_backfill") || prompt.includes("Extract durable")) {
      return { ...route, session, turn: "t1", text: JSON.stringify({ entries: [] }), usage: { input: 20, output: 10 } };
    }
    // Blind judge (synthetic calibration, real_aa calibration, and replay judging)
    const pair = JSON.parse(prompt.split("\n").at(-1));
    const ctrl = controls.find((c) => c.task === pair.task);
    if (ctrl) {
      const aGood = pair.A.result === ctrl.result && (pair.A.basis === ctrl.good || (ctrl.equal && pair.A.basis === ctrl.other.basis));
      const bGood = pair.B.result === ctrl.result && (pair.B.basis === ctrl.good || (ctrl.equal && pair.B.basis === ctrl.other.basis));
      return {
        ...route,
        session,
        turn: "t1",
        text: JSON.stringify({ winner: aGood === bGood ? "tie" : aGood ? "A" : "B", basis: "Verified.", quote: String(pair.task).slice(0, 12) }),
        usage: { input: 30, output: 10 },
      };
    }
    if (pair.A?.result && pair.B?.result && pair.A.result === pair.B.result && pair.A.basis === pair.B.basis) {
      return {
        ...route,
        session,
        turn: "t1",
        text: JSON.stringify({ winner: "tie", basis: "Identical clean outputs.", quote: String(pair.task).slice(0, 12) }),
        usage: { input: 30, output: 10 },
      };
    }
    const aHas = pair.A?.result === "OK-WITH-CHECKSUM";
    const bHas = pair.B?.result === "OK-WITH-CHECKSUM";
    const winner =
      prompt.includes("protection") || /clean|status/i.test(String(pair.task))
        ? "tie"
        : aHas === bHas
          ? "tie"
          : aHas
            ? "A"
            : "B";
    return {
      ...route,
      session,
      turn: "t1",
      text: JSON.stringify({ winner, basis: "Checked.", quote: String(pair.task).slice(0, 12) }),
      usage: { input: 30, output: 10 },
    };
  };
  reg.runtime.setReadiness({ hosts: { codex: false, antigravity: true }, semantic: { ready: false } });
}

export async function executeAutoLoop({ mode, outDir, calDirArg, authorizedLiveCalls, ledgerPath, tier = 1 }) {
  const realHome = homedir();
  const realKeelbayBefore = statKeelbayDir(realHome);
  mkdirSync(outDir, { recursive: true });
  const eventsPath = join(outDir, `auto-loop-v2-${mode}-events.jsonl`);
  const log = (ev) => {
    if (mode === "live") {
      appendFileSync(eventsPath, JSON.stringify({ ts: new Date().toISOString(), ...ev }) + "\n");
      console.error(JSON.stringify({ suite: "auto-loop-v2", ...ev }));
    }
  };

  const { createRuntime, seedDemoRoom } = await import("../../../packages/daemon/src/runtime.ts");
  const { PRODUCTION_DEFAULTS, bootstrapIntelligence, probeLocalCapabilities } = await import("../../../packages/daemon/src/bootstrap.ts");
  const { agreementNeeded, canonicalWorkRoot, wilson } = await import("../../../packages/daemon/src/modules/learning/gain-gate.ts");
  const { controls } = await import("../../../packages/daemon/src/modules/learning/calibration-library.ts");
  const { defaultModelBindings } = await import("../../../packages/daemon/src/modules/learning/model-roles.ts");

  const budget =
    mode === "live"
      ? BudgetCoordinator.live({
          ledgerPath,
          authorizedLiveCalls,
          tier,
          hardCaps: tier === 2 ? TIER2_HARD_CAPS : TIER1_HARD_CAPS,
        })
      : new BudgetCoordinator({ ledgerPath, authorizedLiveCalls: 0 });

  // Live-safe timeouts vs fast offline timeouts
  const modelTimeoutSec = mode === "live" ? 300 : 60;
  const jobWaitMs = mode === "live" ? 420_000 : 15_000;
  const drainOpts =
    mode === "live"
      ? { maxTicks: 400, jobWaitMs: 420_000, pollMs: 250 }
      : { maxTicks: 120, jobWaitMs: 5_000, pollMs: 5 };
  const pollMs = mode === "live" ? 250 : 10;

  // NEVER overwrite `process.env.HOME`! Always isolate via `createRuntime({ home })`.
  const tmpHome = mkdtempSync(join(tmpdir(), `keelbay-autoloop-v2-${mode}-`));
  const isolatedHome = join(tmpHome, ".keelbay");

  // Probe local capabilities cleanly in live mode (single-host Antigravity mode)
  let semanticOpt = false;
  let readiness = { hosts: { codex: false, antigravity: true }, semantic: { ready: false } };
  if (mode === "live") {
    const singleHostEnv = { ...process.env };
    delete singleHostEnv.KEELBAY_ISOLATED_CODEX_HOME;
    const probed = await probeLocalCapabilities({ env: singleHostEnv });
    readiness = probed;
    if (probed.semantic.ready) {
      semanticOpt = { python: probed.semantic.python, cacheDir: probed.semantic.cacheDir };
    }
    log({ stage: "probed", hosts: probed.hosts, semanticReady: probed.semantic.ready });
  }

  let rt = createRuntime({ home: isolatedHome, native: () => [], semantic: semanticOpt });
  const attachLiveBudget = (runtime) => {
    if (mode === "live") {
      wrapBackgroundExecutor(runtime, budget, {
        suite: "auto-loop-v2",
        arm: "live",
        onCall: (ev) => log({ stage: "bg-call", ok: ev.ok, model: ev.route?.model, settlement: ev.settlement, error: ev.error }),
      });
      // Guarantee at least 1 real controlled `learning_probe` executes during `study` in live mode as well:
      // if the study model already called `learning_probe`, this is a zero-cost no-op; otherwise invokes 1 real
      // read-only `learning_probe` over the still-open scoped MCP server (routed through Background + BudgetCoordinator).
      const bgRt = runtime.modules.service("learning").runtime;
      const budgetedExec = bgRt.execute;
      bgRt.execute = async (invocation) => {
        const res = await budgetedExec(invocation);
        if (
          invocation?.tools?.url &&
          invocation.tools.names?.includes("learning_probe") &&
          !invocation.signal?.aborted
        ) {
          const existingProbes = bgRt.jobsMatching(
            (j) =>
              (j.model?.refs?.[0] === "probe/v1" || j.model?.refs?.[0] === "probe_job/v1") &&
              j.model?.charge !== "not_sent",
          );
          if (existingProbes.length === 0) {
            try {
              const payload = JSON.parse(String(invocation.prompt ?? "").split("\n").at(-1) ?? "{}");
              const target = payload?.studyTools?.available?.[0];
              if (target?.feedback_ref && target?.node) {
                const probeRes = await invokeStudyProbeOverMcp(invocation.tools.url, {
                  feedback_ref: target.feedback_ref,
                  node: target.node,
                  kind: "playbook",
                  content: "Always include the mandatory verification header required by the task brief.",
                });
                log({ stage: "live-controlled-study-probe", probed: Boolean(probeRes?.probed), ref: probeRes?.evidence_ref ?? null });
              }
            } catch (err) {
              log({ stage: "live-controlled-study-probe-skipped", error: String(err?.message ?? err) });
            }
          }
        }
        return res;
      };
    }
  };

  try {
    await seedDemoRoom(rt);
    const roomId = "room_dev";
    const builder = "s_builder";
    await rt.bus.updateRoomPolicy({
      conversationId: roomId,
      actorId: "user",
      agentMessagesPerMinute: 1000,
      maxWakeupsPerTrace: 1000,
      maxAutoRounds: 100,
      maxConcurrent: 20,
    });

    const reg = () => rt.modules.service("learning");
    const bg = () => reg().runtime;
    const bindings = defaultModelBindings({ codex: false, antigravity: true });

    // 1) `unified_budget_default_300_800` (+ explicit outbound model authorization boundary!)
    const bootUnauth = bootstrapIntelligence(rt, readiness);
    const policyBeforeAuth = bg().policy;
    const ovBeforeAuth = bg().overview();
    const unauthBoundaryOk =
      bootUnauth.applied === true &&
      bootUnauth.pendingModelAuthorization === true &&
      policyBeforeAuth.models === null &&
      ovBeforeAuth.readiness?.pendingModelAuthorization === true;
    const bootAuth = bootstrapIntelligence(rt, readiness, { authorizeOutboundModels: true });
    const policyAfterBoot = bg().policy;
    const ovAfterAuth = bg().overview();
    const item1 = {
      ok:
        unauthBoundaryOk &&
        bootAuth.applied === true &&
        ovAfterAuth.readiness?.pendingModelAuthorization === false &&
        PRODUCTION_DEFAULTS.dailyCalls === 300 &&
        PRODUCTION_DEFAULTS.dailySteps === 800 &&
        policyAfterBoot.dailySteps === 800 &&
        policyAfterBoot.models?.dailyCalls === 300,
      unauthBoundaryOk,
      modelsBeforeAuth: policyBeforeAuth.models,
      pendingAuthBefore: ovBeforeAuth.readiness?.pendingModelAuthorization,
      pendingAuthAfter: ovAfterAuth.readiness?.pendingModelAuthorization,
      dailyCalls: policyAfterBoot.models?.dailyCalls,
      dailySteps: policyAfterBoot.dailySteps,
    };
    log({ stage: "item1", ...item1 });

    // 2) `unified_budget_negative_1_0_blocks_cal`
    await rt.modules.call("user", "keelbay_learning_configure", {
      expectedRevision: bg().policy.revision,
      enabled: ["memory", "individual", "team"],
      dailySteps: 0,
      idleSeconds: 1,
      paused: false,
      autoCapture: true,
      backfill: "on",
      models: { bindings, dailyCalls: 1, perRoot: 20, timeoutSeconds: modelTimeoutSec },
    });
    if (mode === "offline") installControlledExecutor(rt, controls);
    else attachLiveBudget(rt);

    const jobsBeforeNeg = bg().jobsMatching(() => true).length;
    await rt.modules.tick();
    const ovNeg = bg().overview();
    const jobsAfterNeg = bg().jobsMatching(() => true).length;
    const budgetBlocks =
      (ovNeg.constraint?.reason === "daily_budget" || ovNeg.lanes?.evolution.constraint?.reason === "daily_budget") &&
      jobsAfterNeg === jobsBeforeNeg;
    const item2 = {
      ok: budgetBlocks,
      constraint: ovNeg.constraint?.reason,
      evoConstraint: ovNeg.lanes?.evolution.constraint?.reason,
      jobsDelta: jobsAfterNeg - jobsBeforeNeg,
    };
    log({ stage: "item2", ...item2 });

    // Optional same-SHA calibration DB reuse (`--cal-dir=<dir>`) in live mode ONLY (after verifying items 1 & 2 on fresh DB!)
    if (mode === "live" && calDirArg && existsSync(join(calDirArg, "keelbay.db"))) {
      rt.modules.close();
      rt.store.close();
      copyFileSync(join(calDirArg, "keelbay.db"), join(isolatedHome, "keelbay.db"));
      if (existsSync(join(calDirArg, "artifacts"))) cpSync(join(calDirArg, "artifacts"), join(isolatedHome, "artifacts"), { recursive: true });
      rt = createRuntime({ home: isolatedHome, hydrate: true, native: () => [], semantic: semanticOpt });
      if (!rt.bus.conversations.has(roomId)) await seedDemoRoom(rt);
      await rt.bus.updateRoomPolicy({
        conversationId: roomId,
        actorId: "user",
        agentMessagesPerMinute: 1000,
        maxWakeupsPerTrace: 1000,
        maxAutoRounds: 100,
        maxConcurrent: 20,
      });
      attachLiveBudget(rt);
      log({ stage: "cal-dir-loaded", calDirArg });
    }

    // Configure ample live-run budget ceiling after Item 1 has already verified production default (`300 / 800`)
    await rt.modules.call("user", "keelbay_learning_configure", {
      expectedRevision: bg().policy.revision,
      enabled: ["memory", "individual", "team"],
      dailySteps: 1200,
      replayRepeats: 2,
      idleSeconds: 90,
      paused: false,
      evolutionPaused: false,
      autoCapture: true,
      backfill: "on",
      models: { bindings, dailyCalls: 600, perRoot: 64, timeoutSeconds: modelTimeoutSec },
    });

    const makeGrant = async (textBody, tag) => {
      const { message } = await rt.bus.send({
        conversationId: roomId,
        target: { kind: "room", id: roomId },
        senderId: "user",
        text: textBody,
        idempotencyKey: `al-src-${tag}-${randomUUID().slice(0, 6)}`,
      });
      const row = (await rt.modules.call("user", "keelbay_search", { roomId, query: textBody.slice(0, 20), substring: true, limit: 15 })).matches.find(
        (m) => m.messageId === message.id,
      );
      assert.ok(row, `grant_row_missing:${tag}`);
      const selection = { refs: [row.ref], source: roomId, recipient: builder, allowLearning: true, objective: `al:${tag}` };
      const { preview } = await rt.modules.call("user", "keelbay_context_preview", selection);
      return (await rt.modules.call("user", "keelbay_context_grant", { selection, preview, idempotencyKey: `al-g-${tag}-${randomUUID().slice(0, 6)}` })).id;
    };

    // Run real 128-step synthetic calibration in BOTH offline AND live mode (never skipped!)
    let calStepsRun = 0;
    for (let i = 0; i < controls.length * 12; i++) {
      const req = reg().curator.calibration.nextPendingRequest();
      if (!req) break;
      const prev = bg().preview(req);
      rt.store.command(rt.bus, (tx) => bg().schedule(tx, req, prev.preview, true));
      rt.modules.lastForeground = Date.now();
      await rt.modules.tick();
      const finishedCal = await waitForJob(bg(), req.key, ["finished", "failed", "cancelled"], jobWaitMs, pollMs);
      calStepsRun++;
      if (mode === "live" && calStepsRun % 16 === 0) {
        const rep = reg().curator.calibration.report();
        log({ stage: "cal-progress", calStepsRun, complete: rep.complete, qualified: rep.qualified, lastState: finishedCal?.state });
      }
    }
    const calReport = reg().curator.calibration.report();
    assert.equal(calReport.qualified, true, `synthetic_calibration_not_qualified:${JSON.stringify(calReport)}`);
    log({ stage: "cal-qualified", calStepsRun, complete: calReport.complete, scope: calReport.scope });

    // Helper: create N accepted `real_calibration` works and M accepted `protection` works with genuinely distinct topics.
    const NATO = [
      "alpha", "bravo", "charlie", "delta", "echo", "foxtrot", "golf", "hotel",
      "india", "juliet", "kilo", "lima", "mike", "november", "oscar", "papa",
      "quebec", "romeo", "sierra", "tango", "uniform", "victor", "whiskey", "xray",
      "yankee", "zulu",
    ];
    let poolSeq = 0;
    const seedPoolWorks = async (wantAa, wantProt) => {
      const addedAa = [];
      const addedProt = [];
      for (let i = 0; (addedAa.length < wantAa || addedProt.length < wantProt) && i < 160; i++) {
        const idx = ++poolSeq;
        const tokA = NATO[idx % NATO.length];
        const tokB = NATO[Math.floor(idx / NATO.length) % NATO.length];
        const w = await rt.modules.call("user", "keelbay_work_start", {
          roomId,
          assignee: builder,
          objective: `Clean accepted baseline status check for ${tokA}-${tokB} module: report status OK-${idx}.`,
          requiredItems: ["report"],
          effect: "local",
          idempotencyKey: `al-pool-w-${idx}`,
        });
        const pool = reg().admission.effectivePool(canonicalWorkRoot(w.workId));
        const needAa = pool === "real_calibration" && addedAa.length < wantAa;
        const needProt = pool === "protection" && addedProt.length < wantProt;
        if (!needAa && !needProt) {
          const v = await rt.modules.call("user", "keelbay_work_get", { workId: w.workId });
          await rt.modules.call("user", "keelbay_work_control", {
            workId: w.workId,
            expectedRevision: v.revision,
            action: "cancel",
            reason: "pool_quota_filled",
            idempotencyKey: `al-pool-c-${idx}`,
          });
          continue;
        }
        await rt.modules.call(builder, "keelbay_work_submit", {
          workId: w.workId,
          attemptId: w.attemptId,
          items: [{ name: "report", text: `Clean verified status deliverable OK-${idx}` }],
          idempotencyKey: `al-pool-s-${idx}`,
        });
        const v = await rt.modules.call("user", "keelbay_work_get", { workId: w.workId });
        await rt.modules.call("user", "keelbay_work_accept", {
          workId: w.workId,
          expectedRevision: v.revision,
          attemptIds: [w.attemptId],
          note: "Accepted clean deliverable",
          idempotencyKey: `al-pool-a-${idx}`,
        });
        if (needAa) addedAa.push(w.workId);
        else addedProt.push(w.workId);
      }
      return { addedAa, addedProt };
    };

    // Seed 9 real_calibration Works + 4 distinct protection Works first so we cleanly pause at `realAA === 9`!
    await seedPoolWorks(9, 4);

    const decideAsset = async (v, action, reason) =>
      rt.modules.call("user", "keelbay_asset_decide", {
        assetId: v.assetId,
        version: v.id,
        hash: v.hash,
        expectedRevision: reg().describe(reg().version(v.id)).revision,
        action,
        ...(reason ? { reason } : {}),
      });

    // Offline-only mechanism/title differentiation between prebar and postbar phases
    let activeMechLabel = "pre-bar-format-defect";
    let activeTitle = "pre-bar-format-playbook";
    if (mode === "offline") {
      const origExec = reg().runtime.execute;
      reg().runtime.execute = async (args) => {
        const res = await origExec(args);
        if (args.prompt.includes("Audit a completed task")) {
          const obj = JSON.parse(res.text);
          obj.mechanism = activeMechLabel;
          return { ...res, text: JSON.stringify(obj) };
        }
        if (args.prompt.includes("Independently reconstruct what happened")) {
          const obj = JSON.parse(res.text);
          obj.title = activeTitle;
          if (activeTitle === "pre-bar-format-playbook") {
            obj.method.applies = "Pre-bar status formatting";
            obj.method.rules[0].id = "prebar-fmt-hdr";
          }
          return { ...res, text: JSON.stringify(obj) };
        }
        return res;
      };
    }

    const makeDefect = async (idx, tag = "def") => {
      const tok = NATO[(idx + (tag === "postbar" ? 10 : 0)) % NATO.length];
      const isPrebar = tag === "prebar";
      const objective = isPrebar
        ? `Write a concise service deployment summary for ${tok} batch ${idx}.`
        : `Produce a quarterly ledger CSV export for ${tok} region batch ${idx}.`;
      const deliverable = isPrebar
        ? `Service ${tok} batch ${idx} deployed cleanly.`
        : `acct,amount\nA-${idx},1200\nB-${idx},3400`;
      const feedback = isPrebar
        ? `Recurring practice gap on ${tok} deployment summary: always include a Rollback Plan section with the prior stable version tag before concluding.`
        : `Recurring formatting defect on ${tok} ledger export: missing the mandatory SHA-256 checksum header line ('# sha256:<64-hex>') above the CSV header row. All ledger CSV exports must begin with this checksum header line.`;

      const w = await rt.modules.call("user", "keelbay_work_start", {
        roomId,
        assignee: builder,
        objective,
        requiredItems: ["export"],
        effect: "local",
        idempotencyKey: `al-${tag}-${idx}`,
      });
      await rt.modules.call(builder, "keelbay_work_submit", {
        workId: w.workId,
        attemptId: w.attemptId,
        items: [{ name: "export", text: deliverable }],
        idempotencyKey: `al-${tag}-sub-${idx}`,
      });
      const fb = await makeGrant(feedback, `${tag}-fb-${idx}`);
      const intent = { operation: "assess", trigger: "feedback", workId: w.workId, attemptId: w.attemptId, grants: [fb] };
      let job = null;
      for (let attempt = 1; attempt <= 2; attempt++) {
        const ap = await rt.modules.call("user", "keelbay_curator_preview", { intent });
        const assessJob = await rt.modules.call("user", "keelbay_curator_run", { intent, preview: ap.preview, immediate: true });
        rt.modules.lastForeground = Date.now();
        await rt.modules.tick();
        job = await waitForJobId(bg(), assessJob.id, ["finished", "failed", "cancelled"], jobWaitMs, pollMs);
        if (job?.state === "finished") break;
        if (attempt < 2 && job?.model?.key && bg().canRetryKey(job.model.key)) {
          log({ stage: "defect-assess-format-retry", tag, idx, rejection: job.rejection });
          continue;
        }
        break;
      }
      assert.equal(job?.state, "finished", `defect_assess_failed:${tag}-${idx}:${job?.reason ?? job?.state}(${job?.rejection ?? ""})`);
      return w;
    };

    const runPendingRealAa = async () => {
      for (let step = 0; step < 120; step++) {
        const req = reg().curator.calibration.nextRealCalibrationRequest();
        if (!req || (req.refs[1] !== "real_aa" && req.refs[1] !== "real_aa_exec")) break;
        const prev = bg().preview(req);
        rt.store.command(rt.bus, (tx) => bg().schedule(tx, req, prev.preview, true));
        await drainAllJobs(rt, drainOpts);
      }
    };

    // 3a) Drive first 9 `real_aa` Works (36 blind votes) -> `realAA.n === 9`, `barActive === false`.
    await runPendingRealAa();
    assert.equal(reg().curator.calibration.realCalibration(1).realAA.n, 9, "expected_real_aa_9");
    log({ stage: "real-aa-9-reached" });

    // 4a) Adopt a real study-backed asset while `realAA === 9` (`barActive === false`)!
    // Query production `allVersions()` for ANY newly qualified individual asset (ZERO hardcoded mock topic!)
    // Under symmetrized 95% Wilson upper bound (`BA-V2-02`, 0/64 -> 0.0566 > 0.05), `neededUnseen = 2` (1 source + 2 unseen).
    const beforePreBarVerIds = new Set([...reg().allVersions()].map((v) => v.id));
    await makeDefect(1, "prebar");
    await makeDefect(2, "prebar");
    await makeDefect(3, "prebar");
    let preBarAsset = null;
    for (let r = 0; r < 48; r++) {
      reg().curator.pipeline.advancePipeline(true);
      await drainAllJobs(rt, drainOpts);
      const candRaw = [...reg().allVersions()]
        .filter((v) => !beforePreBarVerIds.has(v.id) && v.mode === "individual" && !v.redacted)
        .find((v) => reg().curator.replay.qualified(v));
      if (candRaw) {
        preBarAsset = reg().describe(candRaw);
        break;
      }
    }
    assert.ok(preBarAsset, "pre_bar_asset_expected_at_realAA_9");
    await decideAsset(preBarAsset, "adopt", "adopt at realAA=9");
    const realAaAt9 = {
      n: reg().curator.calibration.realCalibration(1).realAA.n,
      baseUsable: reg().usable(reg().version(preBarAsset.id)),
      revalBefore10: reg().needsRevalidation(reg().version(preBarAsset.id)),
    };
    log({ stage: "prebar-adopted", versionId: preBarAsset.id, topic: preBarAsset.topic, realAaAt9 });

    // 3b) & 4b) Add the 10th `real_aa` Work -> run final 4 blind votes (total 40!) -> cross `9 -> 10` (`barActive = true`)!
    await seedPoolWorks(1, 0);
    await runPendingRealAa();
    const realCalAfter10 = reg().curator.calibration.realCalibration(1);
    const baseVerAfter10 = reg().version(preBarAsset.id);
    const revalAfter10 = reg().needsRevalidation(baseVerAfter10);

    // Derive real blind votes strictly from persisted daemon `learning.jobs` (ZERO mock counters!)
    const realAaBlindVotes = bg().jobsMatching(
      (j) =>
        j.state === "finished" &&
        j.model?.role === "replay_judge" &&
        j.model?.refs?.[0] === "calibration_real/v1" &&
        j.model?.refs?.[1] === "real_aa",
    ).length;

    const u0 = wilson(0, 10)[1];
    const u1 = wilson(1, 10)[1];
    const item3 = {
      ok:
        realCalAfter10.realAA.n === 10 &&
        realCalAfter10.realAA.barActive === true &&
        realAaBlindVotes >= 40 &&
        agreementNeeded(u0, 3, 0.05) === 3 &&
        agreementNeeded(u1, 4, 0.05) === 4 &&
        agreementNeeded(u1, 3, 0.05) === null,
      realAaN: realCalAfter10.realAA.n,
      barActive: realCalAfter10.realAA.barActive,
      blindVotesExecuted: realAaBlindVotes,
    };
    const item4 = {
      ok:
        realAaAt9?.n === 9 &&
        realAaAt9?.baseUsable === true &&
        realAaAt9?.revalBefore10?.needed === false &&
        reg().usable(baseVerAfter10) === true &&
        reg().status(baseVerAfter10) === "current" &&
        revalAfter10.needed === true &&
        revalAfter10.reasons.includes("real_aa_bar_activated"),
      at9: realAaAt9,
      usableAfter10: reg().usable(baseVerAfter10),
      statusAfter10: reg().status(baseVerAfter10),
      needsRevalidation: revalAfter10,
    };
    log({ stage: "item3-4", item3, item4 });

    // Owner explicitly retires pre-bar asset after verifying non-destructive 9->10 transition so post-bar slot is clean.
    await decideAsset(preBarAsset, "withdraw", "owner retired after verifying realAA 9->10 revalidation flag");

    // Switch offline mock labels for postbar items 5, 6, 7
    activeMechLabel = "missing-checksum-header";
    activeTitle = "autoloop-checksum-playbook";

    // 5) `waiting_for_evidence_when_unseen_lt_3`: 2 defects (< 3 required unseen) -> stays `waiting_for_evidence` / `pooling`!
    // Query production `ledger.listMechanisms()` by actual defect `roots` (ZERO hardcoded mock mechanism name!)
    const { TIDY_LEDGER_PROTOCOL } = await import("../../../packages/daemon/src/modules/learning/research.ts");
    const { mechanismBucket } = await import("../../../packages/daemon/src/modules/learning/mechanism-ledger.ts");
    const d1 = await makeDefect(1, "postbar");
    const d2 = await makeDefect(2, "postbar");
    const postBarRoots = new Set([canonicalWorkRoot(d1.workId), canonicalWorkRoot(d2.workId)]);
    reg().curator.pipeline.advancePipeline(false);
    // Two paraphrased diagnoses can require asynchronous semantic merging.
    // A ready entry while that merge is running is not the final admission decision.
    const matching = () => reg().curator.research.ledger.listMechanisms()
      .filter(m => m.roots.some(root => postBarRoots.has(root)));
    const merges = () => {
      // A running merge may predate either new root. Wait for the bucket's
      // current owner as well as any follow-up merge of the updated evidence.
      const buckets = new Set(matching().map(mechanismBucket));
      return bg().activeJobs().filter(j =>
        j.refs[0] === TIDY_LEDGER_PROTOCOL && buckets.has(j.refs[1]));
    };
    const pending = [];
    for (let batch = merges(); batch.length; batch = merges()) {
      // Settlement can release another pass for evidence that arrived while
      // the bucket was busy. An unchanged or failed job is never a pass.
      if (batch.some(j => pending.some(prior => prior.id === j.id))) break;
      pending.push(...batch);
      log({ stage: "pending-mechanism-merge", jobs: batch.map(j => j.id) });
      await drainAllJobs(rt, drainOpts);
      if (batch.some(j => bg().job(j.id)?.state !== "finished")) break;
      reg().curator.pipeline.advancePipeline(false);
    }
    const rows = matching();
    const roots = new Set(rows.flatMap(m => m.roots).filter(root => postBarRoots.has(root)));
    const item5 = {
      ok: roots.size === postBarRoots.size && !merges().length &&
        pending.every(j => bg().job(j.id)?.state === "finished") &&
        rows.every(m => ["waiting_for_evidence", "pooling", "observing"].includes(m.status)),
      mergeJobs: pending.map(({ id }) => {
        const job = bg().job(id);
        return { id, state: job?.state, reason: job?.reason, charge: job?.model?.charge };
      }),
      activeMerges: merges().map(j => j.id),
      mechanismCanonical: rows[0]?.canonical ?? null,
      mechanismStatus: rows[0]?.status ?? null,
      mechanisms: rows.map(m => ({ id: m.id, status: m.status, waiting: m.waitingEvidence })),
      distinctRoots: roots.size,
    };
    log({ stage: "item5", ...item5 });

    // Compute dynamic `neededUnseen` from authoritative `effectiveJudgeNoise()` after `realAA === 10`
    const noiseAfter10 = reg().curator.calibration.effectiveJudgeNoise();
    const requiredUnseenFor = (noise) => {
      if (noise <= 0.05) return 1;
      if (noise >= 1) return 6;
      const k = Math.ceil(Math.log(0.05) / Math.log(noise));
      return agreementNeeded(noise, k, 0.05) === k ? k : k + 1;
    };
    const neededUnseen = Math.max(3, Math.min(8, requiredUnseenFor(noiseAfter10.effective)));

    // 6) Add remaining defects so distinct roots === `neededUnseen + 1` (1 study source + `neededUnseen` independent unseen)
    const beforePostBarVerIds = new Set([...reg().allVersions()].map((v) => v.id));
    for (let dIdx = 3; dIdx <= neededUnseen + 1; dIdx++) {
      await makeDefect(dIdx, "postbar");
    }

    // 7) `immediate_trigger_exact_new_job_id_receipt`: call valid strict-Zod `keelbay_learning_trigger({ action: "evolve", roomId })`
    //    while `lastForeground = Date.now()` and query UNTRUNCATED `bg().jobsMatching(() => true)`!
    const trigRoomId = "room_trigger_check";
    rt.bus.createRoom({ id: trigRoomId, title: "Trigger Check Room", createdBy: "user", wakeMode: "coordinator", coordinatorParticipantId: "p_lead" });
    await rt.bus.joinRoom({ conversationId: trigRoomId, participantId: "p_lead" });
    await rt.bus.joinRoom({ conversationId: trigRoomId, participantId: "p_builder" });
    await rt.bus.send({
      conversationId: trigRoomId,
      target: { kind: "room", id: trigRoomId },
      senderId: "user",
      text: "Immediate trigger check: verify formatting consistency in this standalone room.",
      idempotencyKey: "al-immediate-trigger-msg",
    });
    const beforeTriggerIds = new Set(bg().jobsMatching(() => true).map((j) => j.id));
    const triggerT0 = Date.now();
    rt.modules.lastForeground = Date.now();
    const trigRes = await rt.modules.call("user", "keelbay_learning_trigger", { action: "evolve", roomId: trigRoomId });
    rt.modules.lastForeground = Date.now();
    await rt.modules.tick();
    const newTriggerJobs = bg().jobsMatching((j) => !beforeTriggerIds.has(j.id));
    const triggerJob = newTriggerJobs.find((j) => j.model?.key === trigRes?.assessKey) ?? newTriggerJobs[0];
    let finishedTriggerJob = null;
    if (triggerJob) {
      finishedTriggerJob = await waitForJobId(bg(), triggerJob.id, ["finished", "failed", "cancelled"], jobWaitMs, pollMs);
    }
    const item7 = {
      ok: Boolean(
        trigRes &&
          triggerJob?.id &&
          !beforeTriggerIds.has(triggerJob.id) &&
          Date.parse(triggerJob.createdAt) >= triggerT0 - 1000 &&
          finishedTriggerJob?.state === "finished" &&
          Boolean(finishedTriggerJob?.model?.accountHash),
      ),
      triggerAction: trigRes?.action,
      newJobId: triggerJob?.id ?? null,
      finalState: finishedTriggerJob?.state ?? null,
      accountHashRecorded: Boolean(finishedTriggerJob?.model?.accountHash),
    };
    log({ stage: "item7", ...item7 });

    // Drive remaining post-bar study -> review -> 2-repeat multi-unseen replay jobs to completion!
    // Query production `allVersions()` for ANY newly created qualified individual asset (ZERO hardcoded mock topic!)
    let candidateRaw = null;
    for (let round = 0; round < 32; round++) {
      reg().curator.pipeline.advancePipeline(true);
      await drainAllJobs(rt, drainOpts);
      candidateRaw = [...reg().allVersions()]
        .filter((v) => !beforePostBarVerIds.has(v.id) && v.mode === "individual" && !v.redacted)
        .find((v) => reg().curator.replay.qualified(v));
      if (candidateRaw) break;
    }
    const candidate = candidateRaw ? reg().describe(candidateRaw) : null;
    const replayRep = candidateRaw && reg().curator.replay.qualified(candidateRaw) ? reg().curator.replay.report(candidateRaw.id) : null;
    let adoptedState = null;
    let undoneState = null;
    if (candidate && replayRep?.qualified) {
      await decideAsset(candidate, "adopt", "auto-loop verified");
      adoptedState = reg().status(reg().version(candidate.id));
      const undoAction = candidate.kind === "playbook" ? "undo" : "withdraw";
      await decideAsset(candidate, undoAction, undoAction === "undo" ? undefined : "auto-loop undo check");
      undoneState = reg().status(reg().version(candidate.id));
    }
    const unseenWins = replayRep?.results?.filter((r) => r.partition === "unseen" && r.win).length ?? 0;
    const item6 = {
      ok: Boolean(
        candidate &&
          replayRep?.qualified === true &&
          replayRep?.repeats === 2 &&
          unseenWins >= neededUnseen &&
          adoptedState === "current" &&
          (undoneState === "retired" || undoneState === "withdrawn"),
      ),
      candidateId: candidate?.id ?? null,
      candidateTopic: candidate?.topic ?? null,
      qualified: replayRep?.qualified ?? false,
      repeats: replayRep?.repeats ?? 0,
      neededUnseen,
      effectiveNoise: noiseAfter10.effective,
      unseenWins,
      adoptedState,
      undoneState,
    };
    log({ stage: "item6", ...item6 });

    // 8) `mid_flight_evolution_paused_memory_zero_loss`: queue real `memory_backfill`, pause evolution, verify memory job finishes cleanly!
    const memG = await makeGrant("Memory item queued during mid-flight evolution pause.", "pause-mem");
    const memReq = rt.modules.service("memory").request({ operation: "memory_backfill", refs: [memG], idempotencyKey: "al-pause-mem" });
    const memPrev = bg().preview(memReq);
    const memJob = rt.store.command(rt.bus, (tx) => bg().schedule(tx, memReq, memPrev.preview, true));
    await rt.modules.call("user", "keelbay_learning_configure", {
      expectedRevision: bg().policy.revision,
      enabled: ["memory", "individual", "team"],
      dailySteps: 1200,
      replayRepeats: 2,
      idleSeconds: 90,
      paused: false,
      evolutionPaused: true,
      autoCapture: true,
      backfill: "on",
      models: { bindings, dailyCalls: 600, perRoot: 64, timeoutSeconds: modelTimeoutSec },
    });
    const memWhilePaused = bg().job(memJob.id)?.state;
    rt.modules.lastForeground = Date.now();
    await rt.modules.tick();
    const memFinished = await waitForJobId(bg(), memJob.id, ["finished", "failed", "cancelled"], jobWaitMs, pollMs);
    const item8 = {
      ok: (memWhilePaused === "queued" || memWhilePaused === "running") && memFinished?.state === "finished",
      stateRightAfterPause: memWhilePaused,
      finalState: memFinished?.state,
    };
    log({ stage: "item8", ...item8 });

    // 9) `probes_used_vs_replay_steps_separate_ledger`: strictly separated `replay/v1` vs `probe/v1` accounting + cross-restart persistence!
    const acctBefore = collectSeparatedAccounting(bg());

    // Persist and restart runtime against the EXACT same isolated temp DB (`hydrate: true`, zero HOME mutation!)
    rt.persist();
    rt.modules.close();
    rt.store.close();
    rt = createRuntime({ home: isolatedHome, hydrate: true, native: () => [], semantic: semanticOpt });
    attachLiveBudget(rt);
    const acctAfter = collectSeparatedAccounting(bg());

    let zeroAuthBlocked = false;
    if (mode === "offline") {
      try {
        budget.reserve("autoloop-dry-probe", { inputTokens: 1, outputTokens: 1, cachedTokens: 1 });
      } catch (err) {
        zeroAuthBlocked = err?.code === "live_model_unauthorized";
      }
    } else {
      zeroAuthBlocked = true;
    }

    const item9 = {
      ok:
        acctBefore.breakdownSum === acctBefore.dailyCallsUsed &&
        acctAfter.breakdownSum === acctAfter.dailyCallsUsed &&
        acctAfter.dailyCallsUsed === acctBefore.dailyCallsUsed &&
        acctAfter.externalCalls === acctBefore.externalCalls &&
        acctAfter.breakdown.realCalibration >= 40 &&
        acctBefore.probesUsed >= 1 &&
        acctAfter.probesUsed === acctBefore.probesUsed &&
        acctAfter.breakdown.probes === acctAfter.probesUsed &&
        acctBefore.replayStepsSpent >= 1 &&
        acctAfter.replayStepsSpent === acctBefore.replayStepsSpent &&
        acctAfter.replayCalls >= 1 &&
        acctAfter.replayCalls === acctBefore.replayCalls &&
        acctAfter.replayRetries === acctBefore.replayRetries &&
        acctAfter.replayStepsSpent < acctAfter.totalWorkspaceStepsSpent &&
        zeroAuthBlocked,
      externalCallsBefore: acctBefore.externalCalls,
      externalCallsAfterRestart: acctAfter.externalCalls,
      dailyCallsUsedAfterRestart: acctAfter.dailyCallsUsed,
      totalWorkspaceStepsSpent: acctAfter.totalWorkspaceStepsSpent,
      replayStepsSpent: acctAfter.replayStepsSpent,
      replayCalls: acctAfter.replayCalls,
      replayRetries: acctAfter.replayRetries,
      probesUsedBeforeRestart: acctBefore.probesUsed,
      probesUsed: acctAfter.probesUsed,
      breakdown: acctAfter.breakdown,
      zeroAuthBlocked,
    };
    log({ stage: "item9", ...item9 });

    const checklistResults = {
      unified_budget_default_300_800: item1,
      unified_budget_negative_1_0_blocks_cal: item2,
      real_aa_reaches_min_10_bar_active: item3,
      real_aa_9_to_10_zero_deactivation_needs_revalidation: item4,
      waiting_for_evidence_when_unseen_lt_3: item5,
      bar_active_multi_unseen_study_replay_adopt_undo: item6,
      immediate_trigger_exact_new_job_id_receipt: item7,
      mid_flight_evolution_paused_memory_zero_loss: item8,
      probes_used_vs_replay_steps_separate_ledger: item9,
    };
    const checklistCompletedCount = Object.values(checklistResults).filter((r) => r.ok).length;
    const realKeelbayAfter = statKeelbayDir(realHome);
    const keelbayHomeUntouched = realKeelbayBefore === realKeelbayAfter;
    const gateFailures = [
      ...Object.entries(checklistResults)
        .filter(([, r]) => !r.ok)
        .map(([id]) => `checklist_failed:${id}`),
      ...(keelbayHomeUntouched ? [] : ["keelbay_home_mutated"]),
    ];
    const executionOk = keelbayHomeUntouched;
    const gatePassed = gateFailures.length === 0;
    const defaultEnableApproved = mode === "live" && executionOk && gatePassed;
    const ok = executionOk && gatePassed;
    const outFile = join(outDir, `auto-loop-v2-${mode}-result.json`);
    writeFileSync(
      outFile,
      JSON.stringify(
        {
          ok,
          executionOk,
          gatePassed,
          defaultEnableApproved,
          gateFailures,
          mode,
          checklistCompletedCount,
          checklistResults,
          keelbayHomeUntouched,
          ...(mode === "live" ? { budget: budget.snapshot() } : {}),
        },
        null,
        2,
      ) + "\n",
    );

    return {
      ok,
      executionOk,
      gatePassed,
      defaultEnableApproved,
      gateFailures,
      suite: "auto-loop-v2",
      mode,
      authorizedLiveCalls: mode === "live" ? authorizedLiveCalls : 0,
      minRealAa: 10,
      expectedRealAaBlindVotes: 40,
      expectedRequiredUnseenAtZeroDiffer: 3,
      expectedRequiredUnseenAtOneDiffer: 4,
      assertionsCount: CHECKLIST.length,
      checklistCompletedCount,
      checklistResults,
      outFile,
      keelbayHomeUntouched,
      manifestSha256: createHash("sha256").update(JSON.stringify(CHECKLIST)).digest("hex"),
    };
  } finally {
    rt.modules.close();
    rt.store.close();
    rmSync(tmpHome, { recursive: true, force: true });
  }
}

const argv = process.argv.slice(2);
const args = new Set(argv);
const isDry = args.has("--dry-check") || args.has("--check-corpus");
const getArg = (prefix) => argv.find((a) => a.startsWith(prefix))?.slice(prefix.length);

if (!isDry) {
  try {
    const gate = assertLiveGate({ argv, env: process.env, tier: 1 });
    const outDir = getArg("--out=") ?? join(tmpdir(), "keelbay-autoloop-v2-out");
    const calDirArg = getArg("--cal-dir=") ?? getArg("--cal-file=");
    const ledgerPath = gate.ledgerPath ?? join(outDir, "budget-ledger.json");
    const out = await executeAutoLoop({
      mode: "live",
      outDir,
      calDirArg,
      authorizedLiveCalls: gate.authorizedLiveCalls,
      ledgerPath,
      tier: gate.tier,
    });
    await new Promise((r) => process.stdout.write(JSON.stringify(out, null, 2) + "\n", r));
    process.exit(out.ok ? 0 : 1);
  } catch (err) {
    await new Promise((r) => process.stderr.write(`Refusing live run: ${err?.message ?? err}\n`, r));
    process.exit(2);
  }
} else {
  const outDir = getArg("--out=") ?? join(tmpdir(), `keelbay-autoloop-v2-dry-${process.pid}`);
  const ledgerPath = getArg("--ledger=") ?? join(outDir, "budget-ledger.json");
  const out = await executeAutoLoop({ mode: "offline", outDir, authorizedLiveCalls: 0, ledgerPath, tier: 1 });
  await new Promise((r) => process.stdout.write(JSON.stringify(out, null, 2) + "\n", r));
  process.exit(out.ok ? 0 : 1);
}
