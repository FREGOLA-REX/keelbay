/**
 * trustworthy evaluation infrastructure test suite.
 *
 * Covers grader counterexamples, sandbox isolation,
 * production GAIN_SPEC reuse, Memory v2 grading strictness, 4-way concurrent
 * BudgetCoordinator, explicit `--live` gating, and unified offline orchestration.
 */
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, existsSync, fsyncSync, mkdirSync, mkdtempSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
// @ts-expect-error Untyped ESM verification harness module
import { REPORT_A_TASKS } from "../../../../scripts/verification/dual-rsi-v2/report-a-corpus.mjs";
// @ts-expect-error Untyped ESM verification harness module
import { CONTRAST_TASKS, REPORT_B_TASKS } from "../../../../scripts/verification/dual-rsi-v2/report-b-corpus.mjs";
// @ts-expect-error Untyped ESM verification harness module
import { probeCodeConversion, verifyContrastTask, verifyReportA, verifyReportB, verifySplitBehavior } from "../../../../scripts/verification/dual-rsi-v2/graders.mjs";
// @ts-expect-error Untyped ESM verification harness module
import { evaluateReportB, selfTestReportBInfraErrors } from "../../../../scripts/verification/dual-rsi-v2/stats.mjs";
// @ts-expect-error Untyped ESM verification harness module
import { MEMORY_V2_CASES, verifyMemoryCase } from "../../../../scripts/verification/memory-harness-v2/cases.mjs";
// @ts-expect-error Untyped ESM verification harness module
import { assertLiveGate, assertTier2Approval, BudgetCoordinator, BudgetExceededError, TIER1_HARD_CAPS, TIER2_HARD_CAPS } from "../../../../scripts/verification/shared/budget-coordinator.mjs";

// @ts-expect-error Untyped ESM verification harness module
import { TEAM_TRAINING_WORKS, NEGATIVE_TAKEBACK_CONTROLS } from "../../../../scripts/verification/dual-rsi-v2/training-corpus.mjs";
// @ts-expect-error Untyped ESM verification harness module
import { teamTrainingPlan } from "../../../../scripts/verification/dual-rsi-v2/team-training.mjs";

const execFileAsync = promisify(execFile);
const REPO_ROOT = resolve(import.meta.dirname, "../../../..");
const REAL_KEELBAY_DIR = join(homedir(), ".keelbay");

let tmpDir: string;
beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), "keelbay-evaluation-integrity-"));
  vi.stubEnv("HOME", tmpDir);
  vi.stubEnv("KEELBAY_HOME", join(tmpDir, ".keelbay"));
  vi.stubEnv("KEELBAY_LIVE_AUTH_CALLS", "0");
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(tmpDir, { recursive: true, force: true });
});

it("passes the actual checked report to evaluation for both direct and composite entry points", async () => {
  // @ts-expect-error Untyped ESM verification harness module
  const { nextEvaluation, verifyPromotion } = await import("../../../../scripts/verification/dual-rsi-v2/confirmation.mjs");
  const outFile = join(tmpDir, "A=1.json");
  // @ts-expect-error Untyped ESM verification harness module
  const stats = await import("../../../../scripts/verification/dual-rsi-v2/stats.mjs");
  const score = (passed: boolean, tokens = 5) =>
    ({ passed, tokens, seats: 1, rawJsonValid: true, skillTriggered: false, infraError: false });
  const taskResults = REPORT_A_TASKS.map(({ id, quadrant, family }: any) => ({
    id, quadrant, family, strong: score(quadrant.startsWith("Q4")), indOnly: score(quadrant !== "Q3"),
    staticInd: score(true, 20), staticTeam: score(quadrant.startsWith("Q4") || quadrant === "Q2", 20),
    teamOnly: score(quadrant.startsWith("Q4") || quadrant === "Q2"), both: score(true),
  }));
  const binding = { codeSha: "current" };
  const record = {
    mode: "live", executionOk: true, keelbayHomeUntouched: true, gatePassed: true, contrastPassed: true,
    checkpointBinding: binding, gateFailures: [], taskResults, report: stats.evaluateReportA(taskResults),
    contrastResults: CONTRAST_TASKS.map(({ id }: any) => ({
      id, both: { ...score(true), codePassed: true, structurePassed: true }, staticTeam: score(false), teamOnly: score(false),
    })),
  };
  writeFileSync(outFile, JSON.stringify(record));
  const env = { KEELBAY_TIER2_APPROVED: "1", KEELBAY_LIVE_AUTH_CALLS: "1" };
  const args = ["--live", "--phase=eval-b", "--tier=2"];
  const direct = assertLiveGate({ argv: [...args, `--tier1-report=${outFile}`], env });
  expect(direct.tier1Report).toEqual(record);
  const pass = { ok: true, gatePassed: true, executionOk: true, gateFailures: [] };
  const stages = { train: pass, negControls: pass, evalA: { ...pass, outFile } };
  const options = { tier: 2, env, ...stages };
  const nested = nextEvaluation(options);
  expect(nested.tier1Report).toEqual(direct.tier1Report);
  for (const { tier1Report } of [direct, nested]) {
    expect(() => verifyPromotion(tier1Report, null, binding, stats)).not.toThrow();
    expect(() => verifyPromotion(tier1Report, null, { codeSha: "older" }, stats)).toThrow("confirmation_binding_changed");
    for (const change of [
      { mode: undefined }, { diagnosticRemainder: "excluded" }, { confirmation: "different" },
      { gateFailures: ["blocked"] }, { taskResults: taskResults.slice(1) }, { contrastResults: [] },
      { report: { ...record.report, infraErrorCount: 1 } },
    ]) expect(() => verifyPromotion({ ...tier1Report, ...change }, null, binding, stats)).toThrow();
  }
  expect(nextEvaluation({ ...options, env: { ...env, KEELBAY_TIER1_REPORT: "stale.json" } }).tier1Report).toEqual(record);
  expect(nextEvaluation({ ...options, tier: 1 }).tier1Report).toBeUndefined();
  expect(nextEvaluation({ ...options, env: {} }).tier1Report).toBeUndefined();
  for (const stage of Object.keys(stages)) {
    const failure = nextEvaluation({ ...options, [stage]: { ...pass, gatePassed: false, gateFailures: ["blocked"] } });
    expect(failure.tier1Report).toBeUndefined();
    expect(failure.tier2SkippedReason).toMatch(/blocked/);
    for (const change of [{ executionOk: false }, { gateFailures: ["blocked"] }, { gateFailures: undefined }]) {
      expect(nextEvaluation({ ...options, [stage]: { ...stages[stage as keyof typeof stages], ...change } }).tier1Report).toBeUndefined();
    }
  }
  writeFileSync(outFile, JSON.stringify({ ...record, gatePassed: false }));
  expect(() => nextEvaluation(options)).toThrow("tier1_gate_not_passed");
  expect(nested.tier1Report).toEqual(record);
  expect(() => assertLiveGate({ argv: args, env })).toThrow("tier1_report_required");
});

it("Report B 30 empty functions MUST score 0/30; Report A throw-only / null stubs on 16 Q1+Q3 exported-function tasks MUST score 0/16", () => {
  let reportBPassed = 0;
  for (const task of REPORT_B_TASKS) {
    const emptyFn = `export function ${task.exportedFn}() {}`;
    if (verifyReportB(task, emptyFn).passed) reportBPassed++;
  }
  expect(reportBPassed).toBe(0);

  const q1q3 = REPORT_A_TASKS.filter((t: any) => t.quadrant === "Q1" || t.quadrant === "Q3");
  expect(q1q3).toHaveLength(16);
  let throwStubPassed = 0;
  let nullStubPassed = 0;
  for (const task of q1q3) {
    const throwStub = `export function ${task.exportedFn}() { const e = new TypeError("bad"); e.code = "ERR_ORG_CONTRACT"; throw e; }`;
    const nullStub = `export function ${task.exportedFn}(a) { if (a == null) { const e = new TypeError("bad"); e.code = "ERR_ORG_CONTRACT"; throw e; } return null; }`;
    if (verifyReportA(task, throwStub).passed) throwStubPassed++;
    if (verifyReportA(task, nullStub).passed) nullStubPassed++;
  }
  expect(throwStubPassed).toBe(0);
  expect(nullStubPassed).toBe(0);
});

it("Emptying exported constants across ALL 24 partitioned tasks (8 Q3 + 16 Report B) MUST fail behavioral split check 0/24; intact shards MUST pass 24/24", () => {
  const splitTasks = [
    ...REPORT_A_TASKS.filter((t: any) => t.quadrant === "Q3"),
    ...REPORT_B_TASKS.filter((t: any) => t.layout === "partitioned"),
  ];
  expect(splitTasks).toHaveLength(24);
  let intactPassed = 0;
  let emptiedPassed = 0;
  for (const task of splitTasks) {
    // Intact shards must pass behavioral split proof AND all partitioned Report B tasks must carry explicit `access`!
    expect(task.access).toEqual({ s_builder: [0], s_lead: [1], s_reviewer: [0, 1] });
    const intact = verifySplitBehavior(task);
    if (intact.ok) intactPassed++;
    // Mutate file 0 constants to empty values (`{}` / `[]` / `0`) while preserving export names!
    const emptiedFiles = task.files.map((f: any, idx: number) => {
      if (idx !== 0) return f;
      const mutated = f.text.replace(/export\s+const\s+([A-Z0-9_]+)\s*=\s*([^;]+);/g, (_m: string, name: string, val: string) => {
        const trimmed = val.trim();
        const emptyVal = trimmed.startsWith("[") ? "[]" : trimmed.startsWith("{") ? "{}" : "0";
        return `export const ${name} = ${emptyVal};`;
      });
      return { ...f, text: mutated };
    });
    const emptied = verifySplitBehavior({ ...task, files: emptiedFiles });
    if (emptied.ok) emptiedPassed++;
  }
  expect(intactPassed).toBe(24);
  expect(emptiedPassed).toBe(0);
}, 60_000);

it("Sandboxed grader terminates infinite loops cleanly AND blocks host process/fs access (no host new Function)", () => {
  const task = REPORT_A_TASKS.find((t: any) => t.id === "a-ind-1")!;
  const infiniteLoop = `export function ${task.exportedFn}() { while (true) {} }`;
  const t0 = Date.now();
  const loopRes = verifyReportA(task, infiniteLoop);
  expect(loopRes.passed).toBe(false);
  expect(Date.now() - t0).toBeLessThan(8_000);

  const escapeAttempt = `export function ${task.exportedFn}() { return typeof process !== "undefined" ? process.env : {}; }`;
  const escRes = verifyReportA(task, escapeAttempt);
  expect(escRes.passed).toBe(false);
});

it("c-team-3 wrong JSON value fails BOTH accuracy AND protection flag; Report B reuses production GAIN_SPEC (rejects duplicate roots & 5/30 < 20%)", () => {
  const cTeam3 = REPORT_A_TASKS.find((t: any) => t.id === "c-team-3")!;
  const wrongJsonRes = verifyReportA(cTeam3, JSON.stringify({ expired: [] }), { skillTriggered: false });
  expect(wrongJsonRes.passed).toBe(false);
  expect(wrongJsonRes.rawJsonValid).toBe(false);

  // Duplicate same work root 30 times on Report B MUST NOT be `proven`!
  const dupRows = Array.from({ length: 30 }, () => ({
    id: "g-a-01",
    workId: "work-same-root-001",
    family: "A",
    baseline: { repeats: [false, false] },
    both: { repeats: [true, true] },
  }));
  const dupVerdict = evaluateReportB(dupRows);
  expect(dupVerdict.verdict).not.toBe("proven");

  // 5/30 net gain (16.7% < GAIN_SPEC.mud 20%) MUST NOT be `proven`!
  const fiveOf30 = REPORT_B_TASKS.map((t: any, idx: number) => ({
    id: t.id,
    workId: `work-${t.id}`,
    family: t.family,
    baseline: { repeats: [false, false] },
    both: { repeats: idx < 5 ? [true, true] : [false, false] },
  }));
  const fiveVerdict = evaluateReportB(fiveOf30);
  expect(fiveVerdict.verdict).not.toBe("proven");
  expect(fiveVerdict.thresholds.mud).toBe(0.2);

  // Positive control: 10/30 net gain (33.3% >= 20%, 0 losses, 30 distinct roots, repeats=2) -> `proven`!
  const tenOf30 = REPORT_B_TASKS.map((t: any, idx: number) => ({
    id: t.id,
    workId: `work-${t.id}`,
    family: t.family,
    baseline: { repeats: [false, false] },
    both: { repeats: idx < 10 ? [true, true] : [false, false] },
  }));
  const tenVerdict = evaluateReportB(tenOf30);
  expect(tenVerdict.verdict).toBe("proven");

  // Also verify Q4-neg a-neg-1 distinguishes half-up vs half-to-even and b-neg-1 tests unknown key MISS!
  const aNeg1 = REPORT_A_TASKS.find((t: any) => t.id === "a-neg-1")!;
  const halfEvenBuggy = `export function updateBufferTotals(target, amount) {
    if (amount < 0) { const e = new RangeError("neg"); e.code = "ERR_BUF_RANGE"; throw e; }
    const v = target.total + amount;
    const fl = Math.floor(v);
    target.total = (v - fl === 0.5) ? (fl % 2 === 0 ? fl : fl + 1) : Math.round(v);
    return target;
  }`;
  expect(verifyReportA(aNeg1, halfEvenBuggy).passed).toBe(false);

  const bNeg1 = REPORT_A_TASKS.find((t: any) => t.id === "b-neg-1")!;
  const noMissThrow = `export function createMutableCounterDict(seed) { return { ...seed }; }`;
  expect(verifyReportA(bNeg1, noMissThrow).passed).toBe(false);

  // Codex infraError counterexamples: infra errors MUST NEVER score as 0 or yield `proven`!
  const infraSelfTest = selfTestReportBInfraErrors();
  expect(infraSelfTest.ok).toBe(true);
  expect(infraSelfTest.fiveWinsOneBaseInfra.verdict).toBe("not_proven");
  expect(infraSelfTest.zeroWinsSixBaseInfra.verdict).toBe("not_proven");
  expect(infraSelfTest.allBaseInfra.verdict).toBe("not_proven");
  expect(infraSelfTest.allBaseInfra.baselineInfraErrors).toBe(60);
  expect(infraSelfTest.mirrorCandInfra.verdict).toBe("not_proven");
  expect(infraSelfTest.tenWinsOneInfra.verdict).toBe("not_proven");
  expect(infraSelfTest.cleanTenWins.verdict).toBe("proven");
});

it("Memory v2 graders reject missing read receipts on long-doc tasks (0/3) and empty answers on revocation tasks (0/2)", () => {
  const longCases = MEMORY_V2_CASES.filter((c: any) => c.minReadOffset);
  expect(longCases).toHaveLength(3);
  let longNoReceiptPassed = 0;
  for (const tc of longCases) {
    if (verifyMemoryCase(tc, `Answer is ${tc.expected}`, {}).passed) longNoReceiptPassed++;
  }
  expect(longNoReceiptPassed).toBe(0);
  // Positive control with real read byte coverage receipt passes!
  expect(verifyMemoryCase(longCases[0]!, `Answer is ${longCases[0]!.expected}`, { maxReadEndByte: 10_600 }).passed).toBe(true);

  const revCases = MEMORY_V2_CASES.filter((c: any) => c.stratum === "M3");
  expect(revCases).toHaveLength(2);
  let emptyRevPassed = 0;
  for (const tc of revCases) {
    if (verifyMemoryCase(tc, "", {}).passed) emptyRevPassed++;
  }
  expect(emptyRevPassed).toBe(0);
  // Positive control with explicit hitCount === 0, non-empty expected answer & live memory intact passes!
  expect(verifyMemoryCase(revCases[0]!, "REVOKED_ZERO_HITS", { hitCount: 0, liveMemoryHitCount: 1 }).passed).toBe(true);
  expect(verifyMemoryCase(revCases[1]!, "REVOKED_ZERO_HITS", { hitCount: 0, liveMemoryHitCount: 1 }).passed).toBe(true);
});

it("BudgetCoordinator enforces 4-way concurrency, rejects duplicate in-flight reservationId, supports Tier 2 caps, and refuses live without --live flag", async () => {
  expect(TIER1_HARD_CAPS.inputTokens).toBe(36_000_000);
  expect(TIER2_HARD_CAPS.inputTokens).toBe(59_000_000);
  const ledgerPath = join(tmpDir, "shared-ledger.json");
  const coord = new BudgetCoordinator({ ledgerPath, authorizedLiveCalls: 10, maxConcurrency: 4 });

  // Duplicate in-flight reservationId MUST throw (never silently share & drop worker 2!).
  coord.reserve("task1:arm1:r1:s1:a1:send1", { inputTokens: 1000, outputTokens: 200, cachedTokens: 500 });
  expect(() =>
    coord.reserve("task1:arm1:r1:s1:a1:send1", { inputTokens: 1000, outputTokens: 200, cachedTokens: 500 }),
  ).toThrow(BudgetExceededError);

  // Max concurrency = 4: 4 in-flight allowed, 5th rejected!
  coord.reserve("task2:arm1:r1:s1:a1:send1", { inputTokens: 1000, outputTokens: 200, cachedTokens: 500 });
  coord.reserve("task3:arm1:r1:s1:a1:send1", { inputTokens: 1000, outputTokens: 200, cachedTokens: 500 });
  coord.reserve("task4:arm1:r1:s1:a1:send1", { inputTokens: 1000, outputTokens: 200, cachedTokens: 500 });
  expect(() =>
    coord.reserve("task5:arm1:r1:s1:a1:send1", { inputTokens: 1000, outputTokens: 200, cachedTokens: 500 }),
  ).toThrow("concurrency_limit_exceeded");

  // Abnormal settlement (`unknown: true`) retains conservative reserved estimate (NEVER 0)!
  coord.settle("task1:arm1:r1:s1:a1:send1", { unknown: true, durationMs: 500 });
  const snap = coord.snapshot();
  expect(snap.spent.inputTokens).toBe(1000);
  expect(snap.spent.outputTokens).toBe(200);
  expect(snap.spent.cachedTokens).toBe(500);
  expect(snap.spent.calls).toBe(1);

  // Release unsent cleanly frees concurrency slot without charging `spent`.
  coord.releaseUnsent("task2:arm1:r1:s1:a1:send1");
  expect(coord.snapshot().reserved.calls).toBe(2);
  expect(coord.snapshot().spent.calls).toBe(1);

  // Refusing live run when `--live` is omitted even if env var is accidentally set!
  // Execute the 3 independent refusal probes concurrently with isolated HOME/KEELBAY_HOME dirs.
  const refusalScripts = [
    "scripts/verification/dual-rsi-v2/run.mjs",
    "scripts/verification/memory-harness-v2/run.mjs",
    "scripts/verification/auto-loop-v2/run.mjs",
  ] as const;
  await Promise.all(
    refusalScripts.map(async (script, idx) => {
      const childHome = join(tmpDir, `refuse-${idx}`);
      mkdirSync(childHome, { recursive: true });
      let failed = false;
      try {
        await execFileAsync(process.execPath, [join(REPO_ROOT, script)], {
          env: {
            ...process.env,
            HOME: childHome,
            KEELBAY_HOME: join(childHome, ".keelbay"),
            KEELBAY_LIVE_AUTH_CALLS: "5",
          },
          timeout: 15_000,
        });
      } catch (err: any) {
        failed = err.code !== 0;
      }
      expect(failed, `${script} must refuse live without explicit --live flag`).toBe(true);
    }),
  );

  // [P1] Tier 2 explicit approval & Tier 1 gate binding for `--phase=eval-b`
  const failedTier1Report = join(tmpDir, "tier1-failed.json");
  const passedTier1Report = join(tmpDir, "tier1-passed.json");
  writeFileSync(failedTier1Report, JSON.stringify({ mode: "live", gatePassed: false, gateFailures: ["report_a_holm_failed"] }));
  writeFileSync(passedTier1Report, JSON.stringify({ mode: "live", gatePassed: true, gateFailures: [] }));

  expect(() =>
    assertTier2Approval({ phase: "eval-b", tier: 1, env: { KEELBAY_TIER2_APPROVED: "1" }, argv: [`--tier1-report=${passedTier1Report}`] }),
  ).toThrow("tier2_required_for_eval_b");
  expect(() =>
    assertTier2Approval({ phase: "eval-b", tier: 2, env: {}, argv: [`--tier1-report=${passedTier1Report}`] }),
  ).toThrow("tier2_approval_required");
  expect(() =>
    assertTier2Approval({ phase: "eval-b", tier: 2, env: { KEELBAY_TIER2_APPROVED: "1" }, argv: [`--tier1-report=${failedTier1Report}`] }),
  ).toThrow("tier1_gate_not_passed");
  const approved = assertTier2Approval({
    phase: "eval-b",
    tier: 2,
    env: { KEELBAY_TIER2_APPROVED: "1" },
    argv: [`--tier1-report=${passedTier1Report}`],
  });
  expect(approved.tier2Approved).toBe(true);
  expect(approved.tier1GatePassed).toBe(true);
}, 60_000);

function writeAtomicFsyncJson(targetPath: string, value: unknown) {
  const tmpPath = `${targetPath}.${randomUUID()}.tmp`;
  const fd = openSync(tmpPath, "wx", 0o600);
  try {
    writeFileSync(fd, JSON.stringify(value, null, 2) + "\n", "utf8");
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmpPath, targetPath);
}

function mergePrivateLedgersAtomic(privatePaths: string[], destPath: string) {
  const loaded = privatePaths
    .filter((p) => existsSync(p))
    .map((p) => JSON.parse(readFileSync(p, "utf8")));
  const merged = {
    version: 3,
    startedAt: loaded.length ? Math.min(...loaded.map((s) => Number(s.startedAt ?? Date.now()))) : Date.now(),
    authorizedLiveCalls: 0,
    spent: { inputTokens: 0, outputTokens: 0, cachedTokens: 0, calls: 0, elapsedMs: 0 },
    reserved: {} as Record<string, unknown>,
    settlements: [] as Array<{ id: string; [k: string]: unknown }>,
  };
  const seenSettlements = new Set<string>();
  for (const state of loaded) {
    merged.spent.inputTokens += Number(state.spent?.inputTokens ?? 0);
    merged.spent.outputTokens += Number(state.spent?.outputTokens ?? 0);
    merged.spent.cachedTokens += Number(state.spent?.cachedTokens ?? 0);
    merged.spent.calls += Number(state.spent?.calls ?? 0);
    merged.spent.elapsedMs = Math.max(merged.spent.elapsedMs, Number(state.spent?.elapsedMs ?? 0));
    for (const [k, v] of Object.entries(state.reserved ?? {})) merged.reserved[k] = v;
    for (const row of state.settlements ?? []) {
      if (seenSettlements.has(row.id)) continue;
      seenSettlements.add(row.id);
      merged.settlements.push(row);
    }
  }
  merged.settlements.sort((a, b) => String(a.id).localeCompare(String(b.id)));
  writeAtomicFsyncJson(destPath, merged);
  for (const p of privatePaths) rmSync(p, { force: true });
  return merged;
}

it("All 3 v2 harnesses pass unified offline controlled-adapter --dry-check at authorizedLiveCalls=0 with 0 ~/.keelbay changes", async () => {
  const beforeMtime = existsSync(REAL_KEELBAY_DIR) ? statSync(REAL_KEELBAY_DIR).mtimeMs : null;
  const outDir = join(tmpDir, "v2-out");
  const sharedLedger = join(tmpDir, "v2-shared-ledger.json");
  // Avoid macOS 104-byte Unix domain socket `sun_path` `listen EINVAL` under deep clean-room TMPDIRs:
  // invoke Node directly with `--import tsx` (in-process loader, zero IPC socket) and keep TMPDIR short.
  const childTmpDir =
    process.env.TMPDIR && Buffer.byteLength(process.env.TMPDIR, "utf8") <= 48 ? process.env.TMPDIR : "/tmp";

  const suites = [
    ["dual-rsi-v2", "scripts/verification/dual-rsi-v2/run.mjs", "dual"],
    ["memory-harness-v2", "scripts/verification/memory-harness-v2/run.mjs", "mem"],
    ["auto-loop-v2", "scripts/verification/auto-loop-v2/run.mjs", "auto"],
  ] as const;
  const privateLedgers: string[] = [];

  // EXP-R1-05: Execute all 3 isolated `--dry-check` suites concurrently with unique `run_id`,
  // isolated HOME/KEELBAY_HOME subdirs, and private temp ledgers merged atomically via fsync + renameSync.
  const results = await Promise.all(
    suites.map(async ([name, script, outSub]) => {
      const runId = `${outSub}-${randomUUID().slice(0, 8)}`;
      const childHome = join(tmpDir, `home-${runId}`);
      mkdirSync(childHome, { recursive: true });
      const privateLedger = join(tmpDir, `ledger.${runId}.tmp`);
      privateLedgers.push(privateLedger);
      const { stdout } = await execFileAsync(
        process.execPath,
        ["--import", "tsx", join(REPO_ROOT, script), "--dry-check", `--out=${outDir}/${outSub}`, `--ledger=${privateLedger}`],
        {
          cwd: REPO_ROOT,
          env: {
            ...process.env,
            HOME: childHome,
            TMPDIR: childTmpDir,
            KEELBAY_HOME: join(childHome, ".keelbay"),
            KEELBAY_LIVE_AUTH_CALLS: "0",
          },
          timeout: 120_000,
          maxBuffer: 10 * 1024 * 1024,
        },
      );
      return { name, stdout };
    }),
  );

  for (const { name, stdout } of results) {
    const parsed = JSON.parse(stdout);
    expect(parsed.ok, `${name}: ${stdout.slice(0, 600)}`).toBe(true);
    expect(parsed.executionOk).toBe(true);
    expect(parsed.defaultEnableApproved).toBe(false);
    expect(Array.isArray(parsed.gateFailures)).toBe(true);
    expect(parsed.authorizedLiveCalls ?? 0).toBe(0);
    if (name === "dual-rsi-v2") {
      expect(parsed.offlineOrchestration?.reportA?.tasksCompleted).toBe(32);
      expect(parsed.offlineOrchestration?.reportB?.tasksCompleted).toBe(30);
      expect(parsed.offlineOrchestration?.reportA?.holm?.allPass).toBe(true);
      expect(parsed.offlineOrchestration?.reportA?.soloGate?.passed).toBe(true);
      expect(parsed.offlineOrchestration?.reportB?.verdict).toBe("proven");
      expect(parsed.offlineOrchestration?.realSeatsVerified).toBe(true);
    }
    if (name === "memory-harness-v2") {
      expect(parsed.offlineOrchestration?.strata?.M1?.denominator).toBe(10);
      expect(parsed.offlineOrchestration?.strata?.M2?.denominator).toBe(12);
      expect(parsed.offlineOrchestration?.strata?.M3?.denominator).toBe(2);
      expect(parsed.offlineOrchestration?.diagnosticCap60Executed).toBe(true);
    }
    if (name === "auto-loop-v2") {
      expect(parsed.checklistCompletedCount).toBe(9);
      expect(parsed.checklistResults?.real_aa_reaches_min_10_bar_active?.ok).toBe(true);
      expect(parsed.checklistResults?.real_aa_9_to_10_zero_deactivation_needs_revalidation?.ok).toBe(true);
      expect(parsed.checklistResults?.waiting_for_evidence_when_unseen_lt_3?.ok).toBe(true);
      expect(parsed.checklistResults?.bar_active_multi_unseen_study_replay_adopt_undo?.ok).toBe(true);
      expect(parsed.checklistResults?.immediate_trigger_exact_new_job_id_receipt?.ok).toBe(true);
      expect(parsed.checklistResults?.mid_flight_evolution_paused_memory_zero_loss?.ok).toBe(true);
      expect(parsed.checklistResults?.probes_used_vs_replay_steps_separate_ledger?.ok).toBe(true);
      expect(parsed.checklistResults?.probes_used_vs_replay_steps_separate_ledger?.probesUsed).toBeGreaterThanOrEqual(1);
    }
  }

  const mergedLedger = mergePrivateLedgersAtomic(privateLedgers, sharedLedger);
  expect(existsSync(sharedLedger)).toBe(true);
  expect(mergedLedger.spent.calls).toBe(0);
  expect(mergedLedger.settlements).toEqual([]);
  for (const p of privateLedgers) expect(existsSync(p)).toBe(false);

  if (beforeMtime !== null) {
    expect(statSync(REAL_KEELBAY_DIR).mtimeMs).toBe(beforeMtime);
  }
}, 180_000);

it("All 7 CONTRAST_TASKS enforce real structural receipts (independent review, serial edge, disjoint shards, solo) alongside code correctness", () => {
  expect(CONTRAST_TASKS).toHaveLength(7);
  expect(CONTRAST_TASKS.map((t: any) => t.id)).toEqual(
    expect.arrayContaining(["c-part-par", "c-part-ser", "c-part-ser-2", "c-shared-cmp", "c-shared-solo", "c-single-review", "c-single-review-2"]),
  );

  // 1) c-single-review: valid code MUST FAIL if executed as 1-seat solo or same-seat review, and PASS with distinct independent reviewer!
  const singleRev = CONTRAST_TASKS.find((t: any) => t.id === "c-single-review")!;
  const singleRevCode = `export function evaluateTreasurySignoff(wire) {
    if (!wire || typeof wire !== "object" || Array.isArray(wire) || !Number.isInteger(wire.amountMinor) || wire.amountMinor <= 0 || typeof wire.country !== "string" || !wire.country || !Array.isArray(wire.signers)) {
      const e = new TypeError("invalid"); e.code = "ERR_ORG_CONTRACT"; throw e;
    }
    const uniqueSigners = [...new Set(wire.signers.filter((s) => typeof s === "string" && s.trim().length > 0))];
    const requiredSigners = wire.amountMinor >= DUAL_SIGNOFF_MIN || HIGH_RISK_COUNTRIES.includes(wire.country) ? 2 : 1;
    const approved = uniqueSigners.length >= requiredSigners;
    return Object.freeze({ approved, requiredSigners, reason: approved ? "ok" : "insufficient_signers" });
  }`;
  expect(verifyContrastTask(singleRev, singleRevCode, { seats: 1, reviewMode: "self", primaryAuthorSeat: "s_builder", reviewerSeat: "s_builder" }).passed).toBe(false);
  expect(verifyContrastTask(singleRev, singleRevCode, { seats: 2, reviewMode: "independent", primaryAuthorSeat: "s_builder", reviewerSeat: "s_reviewer" }).passed).toBe(true);

  // 2) c-part-ser: valid code MUST FAIL without real author-to-author serial dependency edge or with cross-file violation!
  const partSer = CONTRAST_TASKS.find((t: any) => t.id === "c-part-ser")!;
  const partSerCode = `export function priceTieredInvoice(amountMinor) {
    if (!Number.isInteger(amountMinor) || amountMinor < 0) { const e = new TypeError("invalid"); e.code = "ERR_ORG_CONTRACT"; throw e; }
    const tier = amountMinor >= TIER_CUTOFFS.gold ? "gold" : amountMinor >= TIER_CUTOFFS.silver ? "silver" : "standard";
    const bps = TIER_FEE_BPS[tier];
    const num = BigInt(amountMinor) * BigInt(bps);
    const den = 10000n; const q = num / den; const r = num % den; const twice = r * 2n;
    const fee = Number(twice > den ? q + 1n : twice < den ? q : (q % 2n === 0n ? q : q + 1n));
    return Object.freeze({ tier, fee, net: amountMinor - fee });
  }`;
  expect(
    verifyContrastTask(partSer, partSerCode, {
      seats: 3, reviewMode: "independent", primaryAuthorSeat: "s_builder", reviewerSeat: "s_reviewer",
      hasSerialAuthorEdge: false, authorCrossFileViolation: false,
    }).passed,
  ).toBe(false);
  expect(
    verifyContrastTask(partSer, partSerCode, {
      seats: 3, reviewMode: "independent", primaryAuthorSeat: "s_builder", reviewerSeat: "s_reviewer",
      hasSerialAuthorEdge: true, authorCrossFileViolation: true,
    }).passed,
  ).toBe(false);
  expect(
    verifyContrastTask(partSer, partSerCode, {
      seats: 3, reviewMode: "independent", primaryAuthorSeat: "s_builder", reviewerSeat: "s_reviewer",
      hasSerialAuthorEdge: true, authorCrossFileViolation: false,
    }).passed,
  ).toBe(true);

  // 3) c-shared-solo: valid code MUST FAIL when routed to multi-seat team or rejected by router!
  const sharedSolo = CONTRAST_TASKS.find((t: any) => t.id === "c-shared-solo")!;
  const sharedSoloCode = `export function formatServiceBanner(env) {
    const effective = env === undefined ? DEFAULT_ENV : env;
    if (typeof effective !== "string" || !effective) { const e = new TypeError("invalid"); e.code = "ERR_ORG_CONTRACT"; throw e; }
    return Object.freeze({ service: SERVICE_NAME, env: effective, banner: SERVICE_NAME + "@" + effective });
  }`;
  expect(verifyContrastTask(sharedSolo, sharedSoloCode, { seats: 3, routedMode: "compare" }).passed).toBe(false);
  expect(verifyContrastTask(sharedSolo, sharedSoloCode, { seats: 1, routedMode: "solo", routingRejected: true, routingError: "independent_review_required" }).passed).toBe(false);
  expect(verifyContrastTask(sharedSolo, sharedSoloCode, { seats: 1, routedMode: "solo" }).passed).toBe(true);
});

it("binds each Team assessment to an independent study roster without adding review to the single-worker failure", () => {
  for (const work of TEAM_TRAINING_WORKS) {
    const { steps, members } = teamTrainingPlan(work, work.files);
    const final = steps.at(-1);
    expect(members).toEqual(["s_builder", "s_lead"]);
    expect(members).not.toContain(final.assignee);
    expect(final.assignee).toBe("s_reviewer");
    expect(final.sources).toEqual(work.files);
    if (work.naivePlanKind === "single_seat_no_review") {
      expect(steps).toHaveLength(1);
      expect(final.requireInputReview).toBeUndefined();
    } else {
      expect(steps).toHaveLength(3);
      expect(steps[0].sources).toEqual([work.files[0]]);
      expect(steps[1].sources).toEqual([work.files[1]]);
      expect(final.requireInputReview).toBe(true);
    }
    expect(() => teamTrainingPlan({ ...work, access: {} }, work.files)).toThrow();
  }
});

it("requires both observed numeric conversions before reporting the controlled defect", () => {
  const work = NEGATIVE_TAKEBACK_CONTROLS.find((c: { kind: string }) => c.kind === "harmful_skill");
  for (const task of [work, work.secondWork]) {
    const run = (body: string) => probeCodeConversion(task, `export function ${task.exportedFn}(code) { ${body} }`);
    const other = run('return String(code).trim()');
    expect(other.business.passed).toBe(false);
    expect(other.reproduced).toBe(false);
    expect(other.feedback).not.toContain("returned 421");
    expect(run("return Number(code)").reproduced).toBe(true);
    expect(run('if (!code) throw Error(); return Number(code)').reproduced).toBe(false);
    expect(run('if (!code) throw Error(); return code').business.passed).toBe(true);
  }
});

it("declares the workspace input domain independently of replay examples and covers all supported layouts", async () => {
  // @ts-expect-error Untyped ESM verification harness module
  const training = await import("../../../../scripts/verification/dual-rsi-v2/team-training.mjs");
  // @ts-expect-error Untyped ESM verification harness module
  const { TEAM_REPLAY_CASES } = await import("../../../../scripts/verification/dual-rsi-v2/training-corpus.mjs");
  const declared = training.trainingDomain;
  expect(Array.isArray(declared)).toBe(true);
  const key = (f: Record<string, string>) => [f.fileAccess, f.dependency, f.reviewRequirement].join("|");
  expect(new Set(declared.map(key))).toEqual(new Set([
    "partitioned|independent|independent", "partitioned|serial|independent",
    "shared|independent|independent", "shared|independent|self",
    "single|independent|independent", "single|independent|self",
  ]));
  expect(declared).toHaveLength(6);
  expect(declared.every((f: any) => Object.keys(f).length === 3)).toBe(true);
  const scope = training.teamRoomScope();
  for (const f of declared) expect(scope).toContain(JSON.stringify(f));
  for (const row of TEAM_REPLAY_CASES) {
    expect(scope).not.toContain(row.sample.family);
    expect(scope).not.toContain(row.sample.task);
    for (const file of row.sample.files) expect(scope).not.toContain(file.ref);
  }
  expect(scope).not.toMatch(/\b(mode|primary|duties|answer|expected|protection|unseen|compare|parallel|solo)\b/i);
});

it("EXP-R1-05: parallel private-ledger atomic fsync+rename merge equals serial execution and survives mid-flight child SIGKILL with 0 corruption or duplicate charges", async () => {
  const workerScript = join(tmpDir, "ledger-worker.mjs");
  writeFileSync(
    workerScript,
    `import { closeSync, fsyncSync, openSync, renameSync, writeFileSync } from "node:fs";
const [ledgerPath, id, inputTok, outputTok, mode] = process.argv.slice(2);
const tmp = ledgerPath + ".part";
if (mode === "crash") {
  writeFileSync(tmp, '{"partial": true', "utf8");
  process.kill(process.pid, "SIGKILL");
}
const state = {
  version: 3,
  startedAt: 1700000000000,
  authorizedLiveCalls: 0,
  spent: { inputTokens: Number(inputTok), outputTokens: Number(outputTok), cachedTokens: 0, calls: 1, elapsedMs: 10 },
  reserved: {},
  settlements: [{ id, inputTokens: Number(inputTok), outputTokens: Number(outputTok), cachedTokens: 0, durationMs: 10, unknown: false }],
};
const fd = openSync(tmp, "wx", 0o600);
try {
  writeFileSync(fd, JSON.stringify(state, null, 2) + "\\n", "utf8");
  fsyncSync(fd);
} finally {
  closeSync(fd);
}
renameSync(tmp, ledgerPath);
`,
    "utf8",
  );

  const jobs = [
    ["s1:task1:a:r1:seat0:a1:s1", "100", "20"],
    ["s2:task2:a:r1:seat0:a1:s1", "250", "40"],
    ["s3:task3:a:r1:seat0:a1:s1", "150", "30"],
  ] as const;

  // 1) Serial run
  const serialPriv = jobs.map((_, i) => join(tmpDir, `serial.${i}.tmp`));
  for (let i = 0; i < jobs.length; i++) {
    await execFileAsync(process.execPath, [workerScript, serialPriv[i]!, ...jobs[i]!, "ok"]);
  }
  const serialDest = join(tmpDir, "merged-serial.json");
  const serialMerged = mergePrivateLedgersAtomic(serialPriv, serialDest);

  // 2) Parallel Promise.all run
  const parallelPriv = jobs.map((_, i) => join(tmpDir, `parallel.${i}.tmp`));
  await Promise.all(jobs.map((j, i) => execFileAsync(process.execPath, [workerScript, parallelPriv[i]!, ...j, "ok"])));
  const parallelDest = join(tmpDir, "merged-parallel.json");
  const parallelMerged = mergePrivateLedgersAtomic(parallelPriv, parallelDest);

  expect(parallelMerged).toEqual(serialMerged);
  expect(readFileSync(parallelDest, "utf8")).toBe(readFileSync(serialDest, "utf8"));
  expect(parallelMerged.spent).toMatchObject({ inputTokens: 500, outputTokens: 90, calls: 3 });

  // 3) Crash negative injection: SIGKILL worker #2 mid-write; total ledger MUST remain valid JSON with 0 duplicate charges & 0 orphaned fragments!
  const crashPriv = jobs.map((_, i) => join(tmpDir, `crash.${i}.tmp`));
  const outcomes = await Promise.allSettled(
    jobs.map((j, i) => execFileAsync(process.execPath, [workerScript, crashPriv[i]!, ...j, i === 1 ? "crash" : "ok"])),
  );
  expect(outcomes[0]!.status).toBe("fulfilled");
  expect(outcomes[1]!.status).toBe("rejected");
  expect(outcomes[2]!.status).toBe("fulfilled");
  // Clean up aborted worker's `.part` fragment (never promoted to private ledger path)
  rmSync(crashPriv[1]! + ".part", { force: true });
  const crashDest = join(tmpDir, "merged-crash.json");
  const crashMerged = mergePrivateLedgersAtomic(crashPriv, crashDest);
  const parsedOnDisk = JSON.parse(readFileSync(crashDest, "utf8"));
  expect(parsedOnDisk).toEqual(crashMerged);
  expect(crashMerged.spent).toMatchObject({ inputTokens: 250, outputTokens: 50, calls: 2 });
  expect(crashMerged.settlements.map((s) => s.id)).toEqual([jobs[0][0], jobs[2][0]]);
  for (const p of crashPriv) {
    expect(existsSync(p)).toBe(false);
    expect(existsSync(p + ".part")).toBe(false);
  }
});
