import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, expect, it } from "vitest";
// @ts-expect-error Untyped ESM verification harness module
import { assertLiveGate, BudgetCoordinator, buildReservationId, TIER2_HARD_CAPS } from "../../../../scripts/verification/shared/budget-coordinator.mjs";

const execFileAsync = promisify(execFile);
const COORD_PATH = resolve(import.meta.dirname, "../../../../scripts/verification/shared/budget-coordinator.mjs");

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "keelbay-budget-test-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

it("hard-blocks reopening an authorized ledger with authorizedLiveCalls=0", () => {
  const ledgerPath = join(dir, "ledger.json");
  const open = new BudgetCoordinator({ ledgerPath, authorizedLiveCalls: 10 });
  open.reserve("r1", { inputTokens: 100, outputTokens: 20, cachedTokens: 50 });
  open.settle("r1", { inputTokens: 100, outputTokens: 20, cachedTokens: 50, durationMs: 500 });

  const locked = new BudgetCoordinator({ ledgerPath, authorizedLiveCalls: 0 });
  expect(() => locked.reserve("r2", { inputTokens: 10, outputTokens: 5, cachedTokens: 0 })).toThrow(
    "live_model_unauthorized",
  );
  expect(locked.snapshot().authorizedLiveCalls).toBe(0);
  // Reopening with 0 MUST NOT clobber the concurrent authorized ledger on disk.
  expect(JSON.parse(readFileSync(ledgerPath, "utf8")).authorizedLiveCalls).toBe(10);
  expect(() => open.reserve("r2", { inputTokens: 10, outputTokens: 5, cachedTokens: 0 })).not.toThrow();
});

it("reclaims 0-byte or corrupted lock files once mtime exceeds staleLockMs", () => {
  const ledgerPath = join(dir, "corrupt-lock.json");
  const coord = new BudgetCoordinator({ ledgerPath, authorizedLiveCalls: 3, staleLockMs: 40 });
  const lockPath = `${ledgerPath}.lock`;
  writeFileSync(lockPath, "");
  const old = new Date(Date.now() - 5_000);
  utimesSync(lockPath, old, old);
  expect(() => coord.reserve("after-zero", { inputTokens: 10, outputTokens: 5, cachedTokens: 0 })).not.toThrow();
  writeFileSync(lockPath, "{not-valid-json");
  utimesSync(lockPath, old, old);
  expect(() => coord.settle("after-zero", { inputTokens: 10, outputTokens: 5, cachedTokens: 0, durationMs: 10 })).not.toThrow();
});

it("rejects NaN, Infinity, and negative budget numbers", () => {
  const ledgerPath = join(dir, "nan.json");
  expect(() => new BudgetCoordinator({ ledgerPath, authorizedLiveCalls: Number.NaN })).toThrow("invalid_budget_number");
  expect(() => new BudgetCoordinator({ ledgerPath, authorizedLiveCalls: -1 })).toThrow("invalid_budget_number");
  const coord = new BudgetCoordinator({ ledgerPath, authorizedLiveCalls: 5 });
  expect(() => coord.reserve("r-nan", { inputTokens: Number.NaN })).toThrow("invalid_budget_number");
  expect(() => coord.reserve("r-neg", { outputTokens: -10 })).toThrow("invalid_budget_number");
  expect(() => coord.reserve("r-inf", { cachedTokens: Number.POSITIVE_INFINITY })).toThrow("invalid_budget_number");
});

it("enforces perCallCaps.durationMs on reserve and post-settlement per-call caps", () => {
  const ledgerPath = join(dir, "percall.json");
  const coord = new BudgetCoordinator({
    ledgerPath,
    authorizedLiveCalls: 10,
    perCallCaps: { inputTokens: 1000, outputTokens: 500, cachedTokens: 2000, durationMs: 5000 },
  });
  expect(() => coord.reserve("r-slow", { inputTokens: 10, outputTokens: 10, cachedTokens: 0, durationMs: 6000 })).toThrow(
    "per_call_duration_cap",
  );
  coord.reserve("r-over", { inputTokens: 100, outputTokens: 50, cachedTokens: 100, durationMs: 1000 });
  expect(() =>
    coord.settle("r-over", { inputTokens: 1500, outputTokens: 50, cachedTokens: 100, durationMs: 1000 }),
  ).toThrow("per_call_input_cap_exceeded");
  expect(coord.snapshot().tripped?.reason).toBe("per_call_input_cap_exceeded");
});

it("reclaims stale dead-PID lock files and orphan reservations safely", () => {
  const ledgerPath = join(dir, "stale.json");
  const coord = new BudgetCoordinator({
    ledgerPath,
    authorizedLiveCalls: 5,
    staleReservationMs: 20,
    staleLockMs: 50,
  });
  // Write a fake lock from a dead PID (999999) and ensure reserve() reclaims it cleanly.
  writeFileSync(`${ledgerPath}.lock`, JSON.stringify({ pid: 999999, createdAt: Date.now() - 120_000 }) + "\n");
  coord.reserve("orphan-1", { inputTokens: 50, outputTokens: 10, cachedTokens: 0 });
  const raw = JSON.parse(readFileSync(ledgerPath, "utf8"));
  raw.reserved["orphan-1"].at = new Date(Date.now() - 5000).toISOString();
  writeFileSync(ledgerPath, JSON.stringify(raw, null, 2) + "\n");

  const snap = coord.snapshot();
  expect(snap.reserved.calls).toBe(0);
  expect(snap.spent.calls).toBe(1);
  expect(snap.spent.inputTokens).toBe(50);
  expect(snap.settlementCount).toBe(1);
});

it("treats duplicate settle() calls idempotently without double-charging", () => {
  const ledgerPath = join(dir, "idem.json");
  const coord = new BudgetCoordinator({ ledgerPath, authorizedLiveCalls: 5 });
  coord.reserve("r-dup", { inputTokens: 200, outputTokens: 50, cachedTokens: 100 });
  const first = coord.settle("r-dup", { inputTokens: 180, outputTokens: 40, cachedTokens: 80, durationMs: 300 });
  const second = coord.settle("r-dup", { inputTokens: 180, outputTokens: 40, cachedTokens: 80, durationMs: 300 });
  expect(first.duplicate).toBe(false);
  expect(second.duplicate).toBe(true);
  expect(coord.snapshot().spent.calls).toBe(1);
  expect(coord.snapshot().spent.inputTokens).toBe(180);
  expect(coord.snapshot().settlementCount).toBe(1);
});

it("rejects duplicate in-flight reservationId, unreserved settle, enforces tighter caps & maxConcurrency=4, and supports 4-way concurrent worker processes", async () => {
  const ledgerPath = join(dir, "concurrent-4way.json");
  // First-writer dry-check (0) MUST NOT permanently brick a later authorized opener!
  const dry = new BudgetCoordinator({ ledgerPath, authorizedLiveCalls: 0 });
  expect(() => dry.reserve("dry-1", { inputTokens: 1, outputTokens: 1, cachedTokens: 1 })).toThrow("live_model_unauthorized");

  const coord = new BudgetCoordinator({ ledgerPath, authorizedLiveCalls: 50, maxConcurrency: 4, tier: 2 });
  expect(coord.snapshot().hardCaps.inputTokens).toBe(TIER2_HARD_CAPS.inputTokens);
  expect(() => coord.settle("never-reserved", { inputTokens: 1, outputTokens: 1, cachedTokens: 1 })).toThrow("reservation_not_found");

  // Tighter hardCaps on a second opener MUST take effect via min(disk, instance)!
  const tighter = new BudgetCoordinator({ ledgerPath, authorizedLiveCalls: 50, hardCaps: { inputTokens: 500 } });
  expect(() => tighter.reserve("over-tight", { inputTokens: 600, outputTokens: 10, cachedTokens: 0 })).toThrow("reserve_input_cap_exceeded");

  // Unique 7-part reservation key + live gate check
  const key = buildReservationId({ suite: "dual", taskId: "a-ind-1", arm: "both", repeat: 1, seat: "s_builder", attempt: 1, send: 1 });
  expect(key).toBe("dual:a-ind-1:both:r1:s_builder:a1:s1");
  expect(() => assertLiveGate({ argv: [], env: { KEELBAY_LIVE_AUTH_CALLS: "10" } })).toThrow("live_flag_required");
  expect(() => assertLiveGate({ argv: ["--live"], env: { KEELBAY_LIVE_AUTH_CALLS: "0" } })).toThrow("live_model_unauthorized");
  expect(assertLiveGate({ argv: ["--live", "--tier=2"], env: { KEELBAY_LIVE_AUTH_CALLS: "10" } }).tier).toBe(2);

  // Spawn 4 parallel child processes reserving & settling 4 unique calls each (16 total, including abnormal unknown settlement)!
  const workerScript = `
    import { BudgetCoordinator } from ${JSON.stringify(COORD_PATH)};
    const workerId = Number(process.argv[1]);
    const ledgerPath = process.argv[2];
    const c = new BudgetCoordinator({ ledgerPath, authorizedLiveCalls: 50, maxConcurrency: 4 });
    for (let i = 0; i < 4; i++) {
      const id = "w" + workerId + ":call" + i;
      c.reserve(id, { inputTokens: 100, outputTokens: 25, cachedTokens: 50 });
      if (i === 3) {
        c.settle(id, { unknown: true, durationMs: 20 });
      } else {
        c.settle(id, { inputTokens: 80, outputTokens: 20, cachedTokens: 40, durationMs: 15 });
      }
    }
  `;
  await Promise.all(
    [0, 1, 2, 3].map((wid) =>
      execFileAsync(process.execPath, ["--input-type=module", "-e", workerScript, String(wid), ledgerPath], { timeout: 15_000 }),
    ),
  );
  const finalSnap = coord.snapshot();
  expect(finalSnap.reserved.calls).toBe(0);
  expect(finalSnap.spent.calls).toBe(16);
  // 12 normal calls * 80 + 4 abnormal unknown calls * 100 (retained estimate!) = 1360 input tokens!
  expect(finalSnap.spent.inputTokens).toBe(12 * 80 + 4 * 100);
  expect(finalSnap.spent.outputTokens).toBe(12 * 20 + 4 * 25);
  expect(finalSnap.spent.cachedTokens).toBe(12 * 40 + 4 * 50);
  expect(finalSnap.settlementCount).toBe(16);
}, 20_000);

it("blocks uncertain charges across fresh send IDs and reopens without blocking distinct work", async () => {
  const ledgerPath = join(dir, "charges.json");
  const open = () => new BudgetCoordinator({ ledgerPath, authorizedLiveCalls: 10 });
  const c = open();
  const id = (seat: string, attempt: number) => buildReservationId({
    suite: "live", taskId: "test", arm: "baseline", repeat: 1, seat, attempt, send: attempt,
  });
  c.reserve(id("worker", 1));
  c.settle(id("worker", 1), { unknown: true });
  const trial = { suite: "live", taskId: "test", arm: "baseline", repeat: 1 };
  expect(() => open().assertTrialResolved(trial)).toThrow("unresolved_charge");
  expect(() => open().assertTrialResolved({ ...trial, arm: "other" })).not.toThrow();
  await expect(open().reserveAsync(id("worker", 2))).rejects.toThrow("unresolved_charge");
  open().reserve(id("reviewer", 1));
  expect(open().snapshot().spent.calls).toBe(1);
});

it("does not automatically replay a timed out evaluation even when the executor generates new IDs", async () => {
  // @ts-expect-error Untyped ESM verification harness module
  const { wrapBackgroundExecutor } = await import("../../../../scripts/verification/shared/budget-coordinator.mjs");
  const ledgerPath = join(dir, "timed-out.json");
  let sends = 0;
  function worker() {
    const runtime = { execute: async (request: { authorize: () => void; prompt: string }) => {
      request.authorize();
      sends++;
      throw Error("timeout");
    } };
    const c = new BudgetCoordinator({ ledgerPath, authorizedLiveCalls: 10 });
    wrapBackgroundExecutor({ modules: { service: () => ({ runtime }) } }, c, { suite: "live" });
    return runtime;
  }
  const request = { authorize() {}, prompt: "same private training materials" };
  await expect(worker().execute(request)).rejects.toThrow("timeout");
  await expect(worker().execute(request)).rejects.toThrow("unresolved_charge");
  expect(sends).toBe(1);
  expect(readFileSync(ledgerPath, "utf8")).not.toContain(request.prompt);
});

it("reserves maximum headroom for live sends and each prior unknown without rewriting historical spend", () => {
  const ledgerPath = join(dir, "headroom.json");
  const limits = { ledgerPath, authorizedLiveCalls: 10, hardCaps: { inputTokens: 210 }, perCallCaps: { inputTokens: 100 } };
  const old = new BudgetCoordinator(limits);
  old.reserve("old", { inputTokens: 10 });
  old.settle("old", { unknown: true });
  const worker = BudgetCoordinator.live(limits);
  worker.reserve("new", { inputTokens: 1 });
  expect(worker.snapshot().reserved.inputTokens).toBe(100);
  expect(worker.snapshot().spent.inputTokens).toBe(10);
  expect(() => BudgetCoordinator.live(limits).reserve("other", { inputTokens: 1 })).toThrow("reserve_input_cap_exceeded");
  worker.settle("new", { inputTokens: 42, outputTokens: 5, cachedTokens: 15 });
  expect(worker.snapshot().spent.inputTokens).toBe(52);
  expect(() => worker.reserve("next", { inputTokens: 1 })).toThrow("reserve_input_cap_exceeded");
});

it("a cap trip blocks new reservations but does not discard concurrently settled receipts", () => {
  const ledgerPath = join(dir, "parallel-receipts.json");
  const limits = { ledgerPath, authorizedLiveCalls: 8, perCallCaps: { outputTokens: 100 } };
  const owner = BudgetCoordinator.live(limits);
  const parallel = BudgetCoordinator.live(limits);
  for (const id of ["oversize", "concurrent"]) owner.reserve(id, { outputTokens: 60 });
  const actual = { inputTokens: 123, outputTokens: 101, cachedTokens: 3, durationMs: 1000 };
  expect(() => owner.settle("oversize", actual)).toThrow("per_call_output_cap_exceeded");
  const next = parallel.settle("concurrent", { ...actual, outputTokens: 80 });
  expect(next.settlement).toMatchObject({ id: "concurrent", unknown: false, outputTokens: 80 });
  expect(next.tripped.reason).toBe("per_call_output_cap_exceeded");
  expect(() => parallel.reserve("another", { outputTokens: 80 })).toThrow("budget_tripped");
  expect(owner.snapshot().spent.calls).toBe(2);
  expect(owner.snapshot().spent.outputTokens).toBe(181);
  expect(owner.snapshot().reserved.calls).toBe(0);
});

it("requires an exact reviewed per-call trip and an idle ledger, preserving spend and aggregate limits", () => {
  const ledgerPath = join(dir, "reviewed-charge.json");
  const cfg = { ledgerPath, authorizedLiveCalls: 8, perCallCaps: { outputTokens: 100 } };
  const c = new BudgetCoordinator(cfg);
  c.reserve("big", { outputTokens: 50 });
  c.reserve("other", { outputTokens: 50 });
  expect(() => c.settle("big", { inputTokens: 120, outputTokens: 107, cachedTokens: 8 })).toThrow("per_call_output_cap_exceeded");
  const trip = c.snapshot().tripped;
  const review = { trip, reservationId: "big", reason: "Owner verified receipt and retained the caps" };
  expect(() => c.reviewPerCallTrip(review)).toThrow("reservations_pending");
  c.releaseUnsent("other");
  expect(() => c.reviewPerCallTrip({ ...review, reservationId: "wrong" })).toThrow("trip_receipt_mismatch");
  expect(() => c.reviewPerCallTrip({ ...review, trip: { ...trip, at: "other" } })).toThrow("trip_changed");
  const before = JSON.parse(readFileSync(ledgerPath, "utf8"));
  c.reviewPerCallTrip(review);
  const after = JSON.parse(readFileSync(ledgerPath, "utf8"));
  expect(after).toEqual({ ...before, tripped: null, tripReviews: [expect.objectContaining(review)] });
  expect(() => c.reviewPerCallTrip(review)).toThrow("trip_changed");
  expect(() => c.reserve("big", { outputTokens: 1 })).toThrow("reservation_already_settled");
  expect(() => c.reserve("over", { outputTokens: 101 })).toThrow("per_call_output_cap");
  c.reserve("distinct", { outputTokens: 20 });
  c.settle("distinct", { inputTokens: 250, outputTokens: 15, cachedTokens: 0 });
  const manual = c.trip("user_stop");
  expect(() => c.reviewPerCallTrip({ ...review, trip: manual })).toThrow("trip_not_reviewable");
  expect(c.snapshot().spent.calls).toBe(2);
});

it("protects single-run seats across send identifiers, workers and prior payment", () => {
  const dir = mkdtempSync(join(tmpdir(), "once-"));
  try {
    const config = { ledgerPath: join(dir, "ledger.json"), authorizedLiveCalls: 3 };
    const a = BudgetCoordinator.live(config), b = BudgetCoordinator.live(config);
    const first = "dual-rsi-v2:alpha:both:r1:stage:a1:s01";
    const second = "dual-rsi-v2:alpha:both:r1:stage:a2:s02";
    a.reserve(first, { once: true });
    expect(() => b.reserve(second, { once: true })).toThrow("operation_already_started");
    a.settle(first, { inputTokens: 5, outputTokens: 2, cachedTokens: 3, durationMs: 25 });
    expect(() => b.reserve(second, { once: true })).toThrow("operation_already_started");
    expect(b.snapshot().spent.calls).toBe(1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
