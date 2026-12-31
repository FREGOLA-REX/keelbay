import { describe, expect, it } from "vitest";
// @ts-expect-error JS verification harness
import { confirmationPlan, verifyResume, verifyPromotion, diagnosticRemainder, seatSeconds } from "../../../../scripts/verification/dual-rsi-v2/confirmation.mjs";

describe("Independent evaluation", () => {
  const base = { phase: "eval-a", tier: 1, grant: { mode: "outputs" } };
  it("requires the whole panel, no shared publication or merging with diagnostic trials", () => {
    for (const override of [
      { phase: "train" }, { tier: 2 }, { diagnostic: true }, { arms: ["both"] },
      { grant: { mode: "shared" } }, { grant: undefined },
    ]) expect(() => confirmationPlan({ ...base, ...override })).toThrow();
    const plan = confirmationPlan(base);
    expect(plan.main.length).toBe(32);
    expect(plan.controls.length).toBe(7);
    expect(new Set(plan.main.map((t: any) => t.id)).size).toBe(32);
    expect(confirmationPlan({ ...base, phase: "eval-b", tier: 2 }).digest).toBe(plan.digest);
  });
  it("rejects mismatched grants, checkpoints, incomplete and diagnostic evidence at promotion", () => {
    const binding = { checkpointSignature: "hash" };
    const plan = confirmationPlan(base);
    const record = { keelbayHomeUntouched: true, mode: "live", gatePassed: true, executionOk: true, gateFailures: [],
      checkpointBinding: binding, confirmation: plan.digest, contrastPassed: true,
      taskResults: plan.main.map(({id}: any) => ({id})), contrastResults: plan.controls.map(({id}: any) => ({id})) };
    for (const changes of [{ mode: "dry" }, { confirmation: "diagnostic" }, { gatePassed: false },
      { gateFailures: ["diagnostic_replay_not_release_evidence"] }, { taskResults: [] },
      { checkpointBinding: { checkpointSignature: "other" } }, { contrastPassed: false }, {}])
      expect(() => verifyPromotion({ ...record, ...changes }, plan, binding)).toThrow();
    expect(confirmationPlan({ ...base, grant: { mode: "outputs", hash: "a" } }).digest).not.toBe(plan.digest);
  });
  it("recomputes all endpoints, including JSON protection, before accepting the same measured panel", async () => {
    // @ts-expect-error JS verification harness
    const stats = await import("../../../../scripts/verification/dual-rsi-v2/stats.mjs");
    const plan = confirmationPlan(base);
    const binding = { checkpointSignature: "test" };
    const score = (passed: boolean, tokens = 5) => ({
      passed, tokens, seats: 1, rawJsonValid: true, skillTriggered: false, infraError: false,
    });
    const taskResults = plan.main.map(({ id, quadrant, family }: any) => ({
      id, quadrant, family,
      strong: score(quadrant.startsWith("Q4")), indOnly: score(quadrant !== "Q3"),
      staticInd: score(true, 20), staticTeam: score(!["Q1", "Q3"].includes(quadrant), 20),
      teamOnly: score(!["Q1", "Q3"].includes(quadrant)), both: score(true),
    }));
    const guard = plan.main.find((t: any) => t.independentProtectionAssertion);
    const record = {
      mode: "live", executionOk: true, keelbayHomeUntouched: true, gatePassed: true, contrastPassed: true,
      confirmation: plan.digest, gateFailures: [], checkpointBinding: binding, taskResults,
      report: stats.evaluateReportA(taskResults, guard.id),
      contrastResults: plan.controls.map(({ id }: any) => ({
        id, both: { ...score(true), codePassed: true, structurePassed: true }, staticTeam: score(false), teamOnly: score(false),
      })),
    };
    expect(() => verifyPromotion(record, plan, binding, stats)).not.toThrow();
    taskResults.find((t: any) => t.id === guard.id).both.skillTriggered = true;
    expect(() => verifyPromotion(record, plan, binding, stats)).toThrow();
  });
  it("excludes every previously billed combination from a diagnostic remainder", () => {
    const paid = [
      { id: "dual-rsi-v2:job:both:r1:assemble:a1:s1", unknown: true },
      { id: "dual-rsi-v2:job:staticInd:r1:s1:a1:s1", unknown: false },
    ];
    const ledger = { reserved: {}, tripped: null, settlements: paid };
    const cut = diagnosticRemainder(ledger);
    expect(cut.has("job:both:r1")).toBe(true);
    expect(cut.has("job:staticInd:r1")).toBe(true);
    expect(cut.has("job:indOnly:r1")).toBe(false);
    expect(cut.has("job:both:r2")).toBe(false);
    expect(() => diagnosticRemainder({ ...ledger, tripped: {} })).toThrow();
    expect(() => diagnosticRemainder({ ...ledger, reserved: { x: {} } })).toThrow();
  });
  it("uses one authorized duration for reservation and execution, allowing settlement before the cap", () => {
    expect(seatSeconds(600000)).toBeGreaterThan(240);
    expect(seatSeconds(600000)).toBeLessThan(600);
    expect(seatSeconds(121000)).toBeLessThan(121);
    expect(() => seatSeconds(NaN)).toThrow();
    expect(() => seatSeconds(0)).toThrow();
  });
  it("never skips stale or partially billed work by silently resending a whole combination", () => {
    const key = "eval-a:task:both:r1";
    const item = { key, taskId: "task", phase: "eval-a", arm: "both", repeat: 1,
      checkpointSignature: "v", result: { stepReceipts: [{ step: "s1", reservation: "receipt" }] } };
    const bills = [{ id: "receipt", operation: "dual-rsi-v2:task:both:r1:s1", unknown: false }];
    const verify = (rows: any[], ledger = bills) => verifyResume([key], rows, "v", ledger);
    expect(() => verify([], [])).not.toThrow();
    expect(() => verify([item])).not.toThrow();
    expect(() => verify([])).toThrow();
    expect(() => verify([item, item])).toThrow();
    expect(() => verify([item], [])).toThrow();
    expect(() => verify([item], [{ ...bills[0], unknown: true }])).toThrow();
    expect(() => verify([item], [{ ...bills[0], id: "other" }])).toThrow();
    expect(() => verify([{ ...item, checkpointSignature: "stale" }])).toThrow();
    expect(() => verify([{ ...item, infraError: true }])).toThrow();
  });
});

it("distinguishes scoring with all fixtures from execution using only assigned originals", async () => {
  // @ts-expect-error JavaScript verification module
  const { verifyReportA } = await import("../../../../scripts/verification/dual-rsi-v2/graders.mjs");
  // @ts-expect-error JavaScript verification module
  const { TASK_SPECS } = await import("../../../../scripts/verification/dual-rsi-v2/task-specs.mjs");
  const task = confirmationPlan({ phase: "eval-a", tier: 1, grant: { mode: "outputs" } })
    .main.find((t: any) => t.quadrant === "Q3");
  const source = TASK_SPECS[task.id].reference;
  const original = verifyReportA(task, source);
  expect(original.passed).toBe(true);
  const grade = (indices: number[], code = source) => verifyReportA(task, code, { assignedOriginals: indices });
  expect(grade([0])).toMatchObject({ passed: true, assignedContext: { passed: false } });
  expect(grade([1]).assignedContext.passed).toBe(false);
  expect(grade([0, 1]).assignedContext.passed).toBe(true);
  expect(grade([0], task.files[1].text + source).assignedContext.passed).toBe(true);
  expect(() => grade([0, 2])).toThrow();
  expect(verifyReportA(task, source)).toEqual(original);
});
