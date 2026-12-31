/**
 * Formal anti-regression suite converting all 7 independent Codex audit probes
 * (`audit-probes.test.ts` from `d893577`) into strict pass/fail contract assertions.
 */
import { expect, it } from "vitest";
import { serializeWithMcpBudget } from "../../../mcp/src/server.js";
import { controls } from "../modules/learning/calibration-library.js";
import { GAIN_SPEC, judgeFamily, judgeImprovement, verdictOf } from "../modules/learning/gain-gate.js";
import { defaultModelBindings } from "../modules/learning/model-roles.js";
import type { Registry } from "../modules/learning/registry.js";
import {
  builder,
  call,
  configure,
  def,
  overview,
  roomId,
  rt,
} from "../../__tests__/fixtures/learning.js";

function reg() {
  return rt.modules.service<Registry>("learning")!;
}

it("unified dailySteps=0 and dailyCalls=1 hard-cap calibration identically", async () => {
  const bindings = defaultModelBindings({ codex: false, antigravity: true })!;
  let sessionSeq = 0;
  (reg().runtime as any).execute = async ({ route, prompt, authorize }: any) => {
    authorize("acct_antigravity");
    const id = `cal_antigravity_${++sessionSeq}`;
    if (prompt.includes("Answer the following work request")) {
      const payload = JSON.parse(prompt.split("\n").at(-1)!);
      const ctrl = controls.find((c) => c.task === payload.task)!;
      return {
        provider: route.provider,
        model: route.model,
        effort: route.effort,
        session: id,
        turn: "t1",
        text: JSON.stringify({ result: ctrl.result, basis: ctrl.good }),
        usage: { input: 50, output: 20 },
      };
    }
    const pair = JSON.parse(prompt.split("\n").at(-1)!);
    const ctrl = controls.find((c) => c.task === pair.task)!;
    const aGood = pair.A.result === ctrl.result && (pair.A.basis === ctrl.good || (ctrl.equal && pair.A.basis === ctrl.other.basis));
    const bGood = pair.B.result === ctrl.result && (pair.B.basis === ctrl.good || (ctrl.equal && pair.B.basis === ctrl.other.basis));
    const winner = aGood === bGood ? "tie" : aGood ? "A" : "B";
    return {
      provider: route.provider,
      model: route.model,
      effort: route.effort,
      session: id,
      turn: "t1",
      text: JSON.stringify({ winner, basis: "Verified against task facts.", quote: pair.task.slice(0, 20) }),
      usage: { input: 80, output: 30 },
    };
  };
  reg().runtime.setReadiness({ hosts: { codex: false, antigravity: true }, semantic: { ready: false } });

  const rev0 = (await overview()).policy.revision;
  await call("learning_configure", {
    expectedRevision: rev0,
    enabled: ["memory", "individual", "team"],
    dailySteps: 0,
    idleSeconds: 1,
    paused: false,
    models: { bindings, dailyCalls: 1, perRoot: 20, timeoutSeconds: 60 },
  });
  const listed = await call("calibration");
  const { preview: p0 } = await call("calibration_preview", { step: 0 });
  await call("calibration_run", { step: 0, preview: p0 });
  rt.modules.lastForeground = 0;
  await rt.modules.tick();
  await new Promise((r) => setTimeout(r, 20));
  expect(sessionSeq).toBe(0);
  expect(reg().runtime.byKey(listed.plan[0].key)?.state).toBe("queued");

  // Raise dailySteps while keeping dailyCalls=1 -> strictly 1 call may execute, never 3!
  const rev1 = (await overview()).policy.revision;
  await call("learning_configure", {
    expectedRevision: rev1,
    enabled: ["memory", "individual", "team"],
    dailySteps: 50,
    idleSeconds: 1,
    paused: false,
    models: { bindings, dailyCalls: 1, perRoot: 20, timeoutSeconds: 60 },
  });
  for (let step = 0; step < 3; step++) {
    const { preview } = await call("calibration_preview", { step });
    await call("calibration_run", { step, preview });
    rt.modules.lastForeground = 0;
    await rt.modules.tick();
    await new Promise((r) => setTimeout(r, 20));
  }
  expect(sessionSeq).toBe(1);
  const st = await overview();
  expect(st.dailyCallsLimit).toBe(1);
  expect(st.dailyCallsUsed).toBe(1);
  expect(st.dailyCallsRemaining).toBe(0);
  expect(
    st.dailyCallsBreakdown.normal +
      st.dailyCallsBreakdown.calibration +
      st.dailyCallsBreakdown.realCalibration +
      st.dailyCallsBreakdown.probes +
      st.dailyCallsBreakdown.retries,
  ).toBe(st.dailyCallsUsed);
});

it("gain report pairs within single (ticketId, versionId) cohort without merging repeats into 1,1,2,2", async () => {
  const registry = reg().curator.regression;
  const enrollAndRun = (ticketId: string) =>
    rt.store.tx.run((tx) => {
      const c = registry.enrollCase(tx, {
        root: "original-root",
        family: "case1",
        actor: builder,
        roomId,
        source: "went_well",
        task: "check only the accounting period",
        ruleVersion: "v1",
      })!;
      for (const arm of ["parent", "candidate"] as const) {
        for (const repeat of [1, 2]) {
          registry.recordRun(tx, {
            case: c.id,
            arm,
            repeat,
            family: c.family,
            ticketId,
            versionId: ticketId,
            hard: 1,
            soft: 0,
            forbidden: {},
          });
        }
      }
    });
  enrollAndRun("ticket-1");
  const a = await call("learning_gain_report");
  expect(a.verdict.families[0].cases).toBe(1);
  enrollAndRun("ticket-2");
  const b = await call("learning_gain_report");
  expect(b.scope.mode).toBe("single_cohort");
  expect(b.availableCohorts).toHaveLength(2);
  expect(b.verdict.families[0].cases).toBe(1);
  expect(b.verdict.families[0].status).toBe("measured");
  const byVersion = registry.gainReport({ aggregate: "by_version" });
  expect("byVersion" in byVersion).toBe(true);
  if ("byVersion" in byVersion) {
    expect(byVersion.byVersion).toHaveLength(2);
    expect(byVersion.byVersion.every((v) => v.verdict.families[0]!.cases === 1)).toBe(true);
  }
});

it("uncalibrated judge hard-blocks verdict='proven' while deterministicOnly stays explicit", () => {
  const ids = Array.from({ length: 30 }, (_, i) => String(i));
  const runs = ids.flatMap((id) =>
    (["parent", "candidate"] as const).flatMap((arm) =>
      [1, 2].map((repeat) => ({
        case: id,
        arm,
        repeat,
        hard: arm === "parent" ? 0 : 1,
        soft: arm === "parent" ? 0 : 1,
        fixed: arm === "parent" ? 0 : 1,
        forbidden: {},
        family: "demo",
      })),
    ),
  );
  const judgeOut = verdictOf([judgeFamily("demo", runs, ids, GAIN_SPEC)], GAIN_SPEC, false, judgeImprovement(runs, ids, GAIN_SPEC));
  expect(judgeOut.calibrated).toBe(false);
  expect(judgeOut.verdict).toBe("inconclusive");
  expect(judgeOut.reasons).toContain("judge_not_calibrated");

  const detOut = verdictOf(
    [judgeFamily("demo", runs, ids, GAIN_SPEC)],
    GAIN_SPEC,
    false,
    judgeImprovement(runs, ids, GAIN_SPEC),
    undefined,
    { deterministicOnly: true },
  );
  expect(detOut.evidenceMode).toBe("deterministic");
  expect(detOut.verdict).toBe("proven");
});

it("FAMILY_CAP=40 is strictly enforced even when all 40 existing rows are praised", () => {
  const r = reg().curator.regression;
  const accepted: unknown[] = [];
  rt.store.tx.run((tx) => {
    for (let i = 0; i < 41; i++) {
      accepted.push(
        r.enrollCase(tx, {
          root: "root" + i,
          family: "family1",
          actor: builder,
          roomId,
          source: i < 40 ? "praised" : "went_well",
          task: "read an approved price",
          ruleVersion: "v1",
        }),
      );
    }
  });
  expect(r.listCases({ family: "family1" })).toHaveLength(40);
  expect(accepted[40]).toBeUndefined();
});

it("MCP history pagination returns all 32 Chinese items with 0 drops, 0 duplicates, and no fallback hit", async () => {
  const mids = new Set<string>();
  for (let i = 0; i < 32; i++) {
    const m = await def(`订单结算记录 序列${i} 。` + "月度核验".repeat(60));
    mids.add(m.id);
  }
  const seen = new Set<string>();
  let cursor: string | undefined;
  let pages = 0;
  do {
    const answer = await call("search", { roomId, query: "订单结算记录", limit: 30, ...(cursor ? { cursor } : {}) }, builder);
    const rendered = JSON.parse(serializeWithMcpBudget("keelbay_search", answer));
    expect(rendered.mcpBudgetFallbackHit).toBeUndefined();
    for (const m of rendered.matches ?? []) {
      expect(seen.has(m.messageId)).toBe(false);
      seen.add(m.messageId);
    }
    cursor = rendered.nextCursor ?? undefined;
    pages++;
  } while (cursor && pages < 20);
  expect(cursor).toBeUndefined();
  expect(seen.size).toBe(32);
  expect([...mids].every((id) => seen.has(id))).toBe(true);
});

it("toggling evolutionPaused never cancels queued memory_backfill or invalidates policy authorization", async () => {
  const bindings = defaultModelBindings({ codex: false, antigravity: true })!;
  let calls = 0;
  (reg().runtime as any).execute = async ({ route, authorize }: any) => {
    calls++;
    authorize("fixture");
    return { ...route, session: "fake-" + calls, text: '{"entries":[]}', usage: { input: 1, output: 1 } };
  };
  await configure({
    enabled: ["memory", "individual", "team"],
    autoCapture: true,
    backfill: "on",
    maintenance: "off",
    idleSeconds: 90,
    models: { bindings, dailyCalls: 100, perRoot: 20, timeoutSeconds: 60 },
  });
  await def("For all future local reports, always show the subtotal in CNY rounded half to even.");
  await Promise.resolve();
  const flush = () => rt.modules.service<any>("memory")!.autoCapture.flush(true);
  flush();
  const p = (await overview()).policy;
  await call("learning_configure", {
    expectedRevision: p.revision,
    enabled: p.enabled,
    paused: false,
    evolutionPaused: true,
    dailySteps: p.dailySteps,
    idleSeconds: p.idleSeconds,
  });
  const memJobs = () =>
    [...rt.store.records<any>("learning.jobs").values()].filter((j) => j.model?.role === "memory_backfill");
  expect(memJobs().some((j) => j.state === "cancelled")).toBe(false);
  expect(memJobs().some((j) => j.state === "queued")).toBe(true);

  rt.modules.lastForeground = 0;
  await rt.modules.tick();
  await new Promise((r) => setTimeout(r, 25));
  expect(calls).toBe(1);
  expect(memJobs().every((j) => j.state === "finished")).toBe(true);
});

it("calibration plan reports terminal_non_retryable and retryable=false instead of re-recommending terminal step", async () => {
  let executed = 0;
  (reg().runtime as any).execute = async ({ route, authorize }: any) => {
    executed++;
    authorize("fixture");
    return { ...route, session: "repro-" + executed, turn: "1", text: '{"unexpected":"invalid shape"}', usage: { input: 1, output: 1 } };
  };
  reg().runtime.setReadiness({ hosts: { codex: false, antigravity: true }, semantic: { ready: false } });
  const bindings = defaultModelBindings({ codex: false, antigravity: true })!;
  await configure({
    enabled: ["memory", "individual", "team"],
    dailySteps: 90,
    models: { bindings, dailyCalls: 100, perRoot: 20, timeoutSeconds: 60 },
  });
  const plan0 = (await call("calibration")).plan;
  const step0 = plan0.find((s: any) => s.stepStatus === "runnable")!;
  const { preview } = await call("calibration_preview", { step: step0.step });
  await call("calibration_run", { step: step0.step, preview });
  rt.modules.lastForeground = 0;
  await rt.modules.tick();
  await new Promise((r) => setTimeout(r, 25));
  expect(executed).toBe(1);

  const plan1 = (await call("calibration")).plan;
  const after = plan1[step0.step]!;
  expect(after.state).toBe("failed");
  expect(after.stepStatus).toBe("terminal_non_retryable");
  expect(after.retryable).toBe(false);
  expect(after.retryBlockedReason).toBeTruthy();
  // Next recommended runnable step MUST skip the terminal step!
  const nextRunnable = plan1.find((s: any) => s.stepStatus === "runnable");
  expect(nextRunnable?.step).not.toBe(step0.step);
});
