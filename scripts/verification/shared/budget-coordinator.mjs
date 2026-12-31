/**
 * Shared global atomic budget coordinator for Keelbay 1.0 verification harnesses.
 *
 * Enforces:
 * - Default live model authorization = 0 (reopening with `authorizedLiveCalls: 0` ALWAYS hard-blocks
 *   without clobbering disk state; first-writer dry-check (`0`) does not permanently lock out later authorized workers).
 * - Explicit `--live` CLI flag + positive tier authorization gate (`assertLiveGate`).
 * - Unique reservation ID builder covering `(suite, taskId, arm, repeat, seat, attempt, send)`.
 * - Atomic lock acquisition with unique `nonce` + atomic stale-lock `renameSync` reclamation (zero TOCTOU unlink race).
 * - Strict finite non-negative validation (rejects `NaN`, `Infinity`, negative values).
 * - 4-way concurrency limit (`maxConcurrency = 4`) and duplicate in-flight `reservationId` rejection.
 * - Tighter effective caps (`Math.min(diskCap, instanceCap)`) across openers for Tier 1 and Tier 2.
 * - Unreserved `settle()` rejection, conservative estimate retention on missing/`unknown` usage,
 *   orphan reservation reclamation, and idempotent duplicate `settle()`.
 */
import { createHash, randomUUID } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export const TIER1_HARD_CAPS = Object.freeze({
  inputTokens: 36_000_000,
  outputTokens: 10_000_000,
  cachedTokens: 92_000_000,
  wallClockMs: 7 * 60 * 60 * 1000, // 7.0h
  calls: 4_000,
});

export const TIER2_HARD_CAPS = Object.freeze({
  inputTokens: 59_000_000,
  outputTokens: 16_500_000,
  cachedTokens: 155_000_000,
  wallClockMs: 10.5 * 60 * 60 * 1000, // 10.5h
  calls: 6_000,
});

export const PER_CALL_DEFAULTS = Object.freeze({
  inputTokens: 250_000,
  outputTokens: 64_000,
  cachedTokens: 1_500_000,
  durationMs: 600_000,
});

export const DEFAULT_MAX_CONCURRENCY = 4;
const STALE_LOCK_MS = 60_000;

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function assertNonNegFinite(value, field) {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new BudgetExceededError("invalid_budget_number", `${field}=${String(value)}`);
  }
  return value;
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

export function buildReservationId({ suite, taskId, arm = "default", repeat = 1, seat = "seat0", attempt = 1, send = 1 }) {
  for (const [k, v] of Object.entries({ suite, taskId, arm, repeat, seat, attempt, send })) {
    if (v === undefined || v === null || String(v).trim() === "") {
      throw new BudgetExceededError("invalid_reservation_id", `missing ${k}`);
    }
  }
  return `${suite}:${taskId}:${arm}:r${repeat}:${seat}:a${attempt}:s${send}`;
}

/**
 * Enforce explicit Tier 2 approval & Tier 1 gate binding before executing Report B (`--phase=eval-b`).
 * - Rejects `--phase=eval-b` under `--tier=1`.
 * - Requires `env.KEELBAY_TIER2_APPROVED === "1"`.
 * - Requires `--tier1-report=<path>` (or `env.KEELBAY_TIER1_REPORT`) pointing to a real report JSON
 *   whose `gatePassed === true` (and `mode === "live"` if `mode` is present).
 */
export function assertTier2Approval({ argv = process.argv.slice(2), env = process.env, phase, tier } = {}) {
  const phaseArg = phase ?? argv.find((a) => a.startsWith("--phase="))?.slice("--phase=".length);
  const tierArg = argv.find((a) => a.startsWith("--tier="))?.slice("--tier=".length);
  const resolvedTier = Number(tier ?? tierArg ?? env.KEELBAY_LIVE_TIER ?? 1);
  const tier2ApprovedEnv = env.KEELBAY_TIER2_APPROVED === "1";
  const tier1ReportPath =
    argv.find((a) => a.startsWith("--tier1-report="))?.slice("--tier1-report=".length) ??
    env.KEELBAY_TIER1_REPORT ??
    null;

  if (phaseArg === "eval-b") {
    if (resolvedTier !== 2) {
      throw new BudgetExceededError(
        "tier2_required_for_eval_b",
        `--phase=eval-b requires --tier=2 (refused under tier=${String(resolvedTier)})`,
      );
    }
    if (!tier2ApprovedEnv) {
      throw new BudgetExceededError(
        "tier2_approval_required",
        "KEELBAY_TIER2_APPROVED=1 is required before running live --phase=eval-b",
      );
    }
    if (!tier1ReportPath || !existsSync(tier1ReportPath)) {
      throw new BudgetExceededError(
        "tier1_report_required",
        `--tier1-report=<path> pointing to a passed Tier 1 report is required (got: ${String(tier1ReportPath)})`,
      );
    }
    let tier1;
    try {
      tier1 = JSON.parse(readFileSync(tier1ReportPath, "utf8"));
    } catch (err) {
      throw new BudgetExceededError("tier1_report_invalid_json", String(err?.message ?? err));
    }
    if (tier1?.mode && tier1.mode !== "live") {
      throw new BudgetExceededError("tier1_report_not_live", `mode=${String(tier1.mode)}`);
    }
    if (tier1?.gatePassed !== true) {
      throw new BudgetExceededError(
        "tier1_gate_not_passed",
        `Tier 1 report ${tier1ReportPath} has gatePassed=${String(tier1?.gatePassed)} (failures=${JSON.stringify(tier1?.gateFailures ?? [])})`,
      );
    }
    return {
      tier: 2,
      tier2Approved: true,
      tier1ReportPath,
      tier1GatePassed: true,
      tier1Report: tier1,
    };
  }

  return {
    tier: resolvedTier,
    tier2Approved: resolvedTier === 2 && tier2ApprovedEnv,
    tier1ReportPath,
    tier1GatePassed: null,
  };
}

/**
 * Enforce explicit `--live` CLI gate + explicit positive `KEELBAY_LIVE_AUTH_CALLS` + tier caps + Tier 2 approval binding.
 * Never allows live execution without explicit `--live` even if env var is set.
 */
export function assertLiveGate({ argv = process.argv.slice(2), env = process.env, tier = 1, phase } = {}) {
  const args = new Set(argv);
  if (!args.has("--live")) {
    throw new BudgetExceededError("live_flag_required", "Explicit --live flag is required for external model calls");
  }
  const authorizedLiveCalls = Number(env.KEELBAY_LIVE_AUTH_CALLS ?? "0");
  if (!Number.isFinite(authorizedLiveCalls) || authorizedLiveCalls <= 0) {
    throw new BudgetExceededError("live_model_unauthorized", "KEELBAY_LIVE_AUTH_CALLS must be > 0");
  }
  const tierArg = argv.find((a) => a.startsWith("--tier="))?.split("=")[1];
  const resolvedTier = Number(tierArg ?? env.KEELBAY_LIVE_TIER ?? tier);
  if (resolvedTier !== 1 && resolvedTier !== 2) {
    throw new BudgetExceededError("invalid_live_tier", `tier=${String(resolvedTier)}`);
  }
  const resolvedPhase = phase ?? argv.find((a) => a.startsWith("--phase="))?.slice("--phase=".length);
  const tier2 = assertTier2Approval({ argv, env, phase: resolvedPhase, tier: resolvedTier });
  const hardCaps = resolvedTier === 2 ? TIER2_HARD_CAPS : TIER1_HARD_CAPS;
  const ledgerArg = argv.find((a) => a.startsWith("--ledger="))?.split("=")[1];
  const ledgerPath = ledgerArg ?? env.KEELBAY_BUDGET_LEDGER;
  return {
    authorizedLiveCalls,
    tier: resolvedTier,
    hardCaps,
    ledgerPath,
    tier2Approved: tier2.tier2Approved,
    tier1ReportPath: tier2.tier1ReportPath,
    ...(tier2.tier1Report && { tier1Report: tier2.tier1Report }),
  };
}

export class BudgetExceededError extends Error {
  constructor(code, detail) {
    super(detail ? `${code}: ${detail}` : code);
    this.name = "BudgetExceededError";
    this.code = code;
  }
}

// A send ID identifies a single bill. A logical call survives retries, restarts
// and worker changes. Never persist prompts or credentials in the ledger.
function chargeKey(id) {
  return id.replace(/:a[^:]+:s[^:]+$/, "");
}

export class BudgetCoordinator {
  static live(opts) {
    return new BudgetCoordinator({ ...opts, strictReservations: true });
  }

  constructor(opts) {
    if (!opts?.ledgerPath || typeof opts.ledgerPath !== "string") {
      throw new BudgetExceededError("invalid_budget_config", "ledgerPath required");
    }
    this.strictReservations = opts.strictReservations === true;
    this.ledgerPath = opts.ledgerPath;
    this.lockPath = `${this.ledgerPath}.lock`;
    this.authorizedLiveCalls = assertNonNegFinite(opts.authorizedLiveCalls ?? 0, "authorizedLiveCalls");
    this.tier = opts.tier === 2 ? 2 : 1;
    const baseCaps = this.tier === 2 ? TIER2_HARD_CAPS : TIER1_HARD_CAPS;
    const rawHard = { ...baseCaps, ...(opts.hardCaps ?? {}) };
    const rawPerCall = { ...PER_CALL_DEFAULTS, ...(opts.perCallCaps ?? {}) };
    this.hardCaps = {
      inputTokens: assertNonNegFinite(rawHard.inputTokens, "hardCaps.inputTokens"),
      outputTokens: assertNonNegFinite(rawHard.outputTokens, "hardCaps.outputTokens"),
      cachedTokens: assertNonNegFinite(rawHard.cachedTokens, "hardCaps.cachedTokens"),
      wallClockMs: assertNonNegFinite(rawHard.wallClockMs, "hardCaps.wallClockMs"),
      calls: assertNonNegFinite(rawHard.calls, "hardCaps.calls"),
    };
    this.perCallCaps = {
      inputTokens: assertNonNegFinite(rawPerCall.inputTokens, "perCallCaps.inputTokens"),
      outputTokens: assertNonNegFinite(rawPerCall.outputTokens, "perCallCaps.outputTokens"),
      cachedTokens: assertNonNegFinite(rawPerCall.cachedTokens, "perCallCaps.cachedTokens"),
      durationMs: assertNonNegFinite(rawPerCall.durationMs, "perCallCaps.durationMs"),
    };
    this.maxConcurrency = assertNonNegFinite(opts.maxConcurrency ?? DEFAULT_MAX_CONCURRENCY, "maxConcurrency");
    if (this.maxConcurrency < 1) {
      throw new BudgetExceededError("invalid_budget_number", "maxConcurrency must be >= 1");
    }
    this.startedAt = assertNonNegFinite(opts.startedAt ?? Date.now(), "startedAt");
    this.staleLockMs = assertNonNegFinite(opts.staleLockMs ?? STALE_LOCK_MS, "staleLockMs");
    this.staleReservationMs = assertNonNegFinite(
      opts.staleReservationMs ?? Math.max(this.perCallCaps.durationMs * 2, 1_000),
      "staleReservationMs",
    );
    mkdirSync(dirname(this.ledgerPath), { recursive: true });
    // Initialize strictly inside the lock so concurrent constructors never clobber an existing ledger.
    this._withLock(() => {
      if (!existsSync(this.ledgerPath)) {
        this._writeState(this._emptyState());
      } else {
        const existing = this._readState();
        // If a dry/unauthorized opener (`0`) created the ledger first, an authorized opener may record its allowance
        // without lowering any already-authorized positive cap.
        if (
          (existing.authorizedLiveCalls ?? 0) === 0 &&
          existing.settlements.length === 0 &&
          Object.keys(existing.reserved ?? {}).length === 0 &&
          this.authorizedLiveCalls > 0
        ) {
          existing.authorizedLiveCalls = this.authorizedLiveCalls;
          existing.hardCaps = this.hardCaps;
          existing.perCallCaps = this.perCallCaps;
          existing.maxConcurrency = this.maxConcurrency;
          this._writeState(existing);
        }
      }
    });
  }

  _emptyState() {
    return {
      version: 3,
      startedAt: this.startedAt,
      authorizedLiveCalls: this.authorizedLiveCalls,
      hardCaps: this.hardCaps,
      perCallCaps: this.perCallCaps,
      maxConcurrency: this.maxConcurrency,
      tripped: null,
      spent: { inputTokens: 0, outputTokens: 0, cachedTokens: 0, calls: 0, elapsedMs: 0 },
      reserved: {},
      settlements: [],
    };
  }

  _effectiveHardCaps(state) {
    const s = state.hardCaps ?? this.hardCaps;
    return {
      inputTokens: Math.min(s.inputTokens, this.hardCaps.inputTokens),
      outputTokens: Math.min(s.outputTokens, this.hardCaps.outputTokens),
      cachedTokens: Math.min(s.cachedTokens, this.hardCaps.cachedTokens),
      wallClockMs: Math.min(s.wallClockMs, this.hardCaps.wallClockMs),
      calls: Math.min(s.calls, this.hardCaps.calls),
    };
  }

  _effectivePerCallCaps(state) {
    const s = state.perCallCaps ?? this.perCallCaps;
    return {
      inputTokens: Math.min(s.inputTokens, this.perCallCaps.inputTokens),
      outputTokens: Math.min(s.outputTokens, this.perCallCaps.outputTokens),
      cachedTokens: Math.min(s.cachedTokens, this.perCallCaps.cachedTokens),
      durationMs: Math.min(s.durationMs, this.perCallCaps.durationMs),
    };
  }

  _effectiveAuth(state) {
    if (this.authorizedLiveCalls <= 0) return 0;
    const disk = state.authorizedLiveCalls ?? 0;
    return disk > 0 ? Math.min(disk, this.authorizedLiveCalls) : this.authorizedLiveCalls;
  }

  _effectiveConcurrency(state) {
    const disk = state.maxConcurrency ?? DEFAULT_MAX_CONCURRENCY;
    return Math.min(disk, this.maxConcurrency);
  }

  _tryReclaimStaleLock() {
    let stale = false;
    try {
      const raw = readFileSync(this.lockPath, "utf8");
      const meta = JSON.parse(raw);
      const ageMs = Date.now() - Number(meta.createdAt ?? 0);
      const dead = meta.pid !== undefined && !isPidAlive(meta.pid);
      if (dead || ageMs > this.staleLockMs) stale = true;
    } catch {
      // 0-byte or corrupted lock file: reclaim once its mtime exceeds staleLockMs.
      try {
        const ageMs = Date.now() - statSync(this.lockPath).mtimeMs;
        if (ageMs > this.staleLockMs) stale = true;
      } catch {}
    }
    if (!stale) return false;
    // Atomic rename before unlink prevents two concurrent reclaimers from deleting a 3rd worker's fresh lock!
    const reclaimPath = `${this.lockPath}.reclaim.${process.pid}.${randomUUID()}`;
    try {
      renameSync(this.lockPath, reclaimPath);
      try { unlinkSync(reclaimPath); } catch {}
      return true;
    } catch {
      return false;
    }
  }

  _withLock(fn) {
    const deadline = Date.now() + 15_000;
    const nonce = randomUUID();
    let fd = null;
    while (fd === null) {
      try {
        fd = openSync(this.lockPath, "wx");
        writeFileSync(fd, JSON.stringify({ pid: process.pid, nonce, createdAt: Date.now() }) + "\n", "utf8");
      } catch (err) {
        if (fd !== null) {
          try { closeSync(fd); } catch {}
          fd = null;
        }
        if (err && err.code === "EEXIST") {
          if (this._tryReclaimStaleLock()) continue;
          if (Date.now() > deadline) throw new BudgetExceededError("budget_lock_timeout");
          sleepSync(10);
          continue;
        }
        throw err;
      }
    }
    try {
      return fn();
    } finally {
      try { closeSync(fd); } catch {}
      // Only unlink the lock file if WE still own it (`nonce` matches).
      try {
        const cur = JSON.parse(readFileSync(this.lockPath, "utf8"));
        if (cur?.nonce === nonce) unlinkSync(this.lockPath);
      } catch {}
    }
  }

  _readState() {
    const raw = readFileSync(this.ledgerPath, "utf8");
    return JSON.parse(raw);
  }

  _writeState(state) {
    const tmp = `${this.ledgerPath}.tmp.${process.pid}.${Date.now()}.${randomUUID()}`;
    writeFileSync(tmp, JSON.stringify(state, null, 2) + "\n", "utf8");
    renameSync(tmp, this.ledgerPath);
  }

  _reclaimOrphans(state, now = Date.now()) {
    let changed = false;
    for (const [resId, rec] of Object.entries(state.reserved)) {
      const createdAt = Date.parse(rec.at ?? "");
      if (Number.isFinite(createdAt) && now - createdAt > this.staleReservationMs) {
        delete state.reserved[resId];
        const orphanSettlement = {
          id: resId,
          operation: rec.operation ?? chargeKey(resId),
          inputTokens: assertNonNegFinite(rec.inputTokens, "orphan.inputTokens"),
          outputTokens: assertNonNegFinite(rec.outputTokens, "orphan.outputTokens"),
          cachedTokens: assertNonNegFinite(rec.cachedTokens, "orphan.cachedTokens"),
          durationMs: Math.max(0, now - createdAt),
          unknown: true,
          orphanReclaimed: true,
          at: new Date(now).toISOString(),
        };
        state.spent.inputTokens += orphanSettlement.inputTokens;
        state.spent.outputTokens += orphanSettlement.outputTokens;
        state.spent.cachedTokens += orphanSettlement.cachedTokens;
        state.spent.calls += 1;
        state.settlements.push(orphanSettlement);
        changed = true;
      }
    }
    return changed;
  }

  _reservedTotals(state) {
    let inputTokens = 0;
    let outputTokens = 0;
    let cachedTokens = 0;
    let calls = 0;
    for (const r of Object.values(state.reserved)) {
      inputTokens += r.inputTokens;
      outputTokens += r.outputTokens;
      cachedTokens += r.cachedTokens;
      calls += 1;
    }
    return { inputTokens, outputTokens, cachedTokens, calls };
  }

  _checkTrips(state, now = Date.now()) {
    const hardCaps = this._effectiveHardCaps(state);
    const effectiveAuth = this._effectiveAuth(state);
    const wall = Math.max(state.spent.elapsedMs, now - state.startedAt);
    if (state.tripped) return state.tripped;
    if (state.spent.inputTokens > hardCaps.inputTokens) return { reason: "input_cap_exceeded", at: new Date(now).toISOString() };
    if (state.spent.outputTokens > hardCaps.outputTokens) return { reason: "output_cap_exceeded", at: new Date(now).toISOString() };
    if (state.spent.cachedTokens > hardCaps.cachedTokens) return { reason: "cached_cap_exceeded", at: new Date(now).toISOString() };
    if (state.spent.calls > hardCaps.calls) return { reason: "call_cap_exceeded", at: new Date(now).toISOString() };
    if (effectiveAuth > 0 && state.spent.calls > effectiveAuth) return { reason: "call_authorization_exceeded", at: new Date(now).toISOString() };
    if (wall > hardCaps.wallClockMs) return { reason: "wall_clock_cap_exceeded", at: new Date(now).toISOString() };
    return null;
  }

  /** Atomically reserve budget BEFORE issuing any live model call. */
  reserve(reservationId, estimate = {}) {
    if (!reservationId || typeof reservationId !== "string") {
      throw new BudgetExceededError("invalid_reservation_id");
    }
    const est = {
      inputTokens: assertNonNegFinite(estimate.inputTokens ?? 25_000, "estimate.inputTokens"),
      outputTokens: assertNonNegFinite(estimate.outputTokens ?? 6_000, "estimate.outputTokens"),
      cachedTokens: assertNonNegFinite(estimate.cachedTokens ?? 60_000, "estimate.cachedTokens"),
      durationMs: assertNonNegFinite(estimate.durationMs ?? 0, "estimate.durationMs"),
    };
    return this._withLock(() => {
      const state = this._readState();
      const effectiveAuth = this._effectiveAuth(state);
      if (effectiveAuth <= 0) {
        throw new BudgetExceededError("live_model_unauthorized", "authorizedLiveCalls === 0");
      }
      if (this._reclaimOrphans(state)) {
        const orphanTrip = this._checkTrips(state);
        if (orphanTrip && !state.tripped) state.tripped = orphanTrip;
        this._writeState(state);
      }
      const trip = this._checkTrips(state);
      if (trip) {
        state.tripped = trip;
        this._writeState(state);
        throw new BudgetExceededError("budget_tripped", trip.reason);
      }
      const hardCaps = this._effectiveHardCaps(state);
      const perCallCaps = this._effectivePerCallCaps(state);
      const maxConc = this._effectiveConcurrency(state);

      if (est.inputTokens > perCallCaps.inputTokens) throw new BudgetExceededError("per_call_input_cap");
      if (est.outputTokens > perCallCaps.outputTokens) throw new BudgetExceededError("per_call_output_cap");
      if (est.cachedTokens > perCallCaps.cachedTokens) throw new BudgetExceededError("per_call_cached_cap");
      if (est.durationMs > perCallCaps.durationMs) throw new BudgetExceededError("per_call_duration_cap");

      if (state.reserved[reservationId]) {
        throw new BudgetExceededError("reservation_already_in_flight", reservationId);
      }
      if (state.settlements.some((s) => s.id === reservationId)) {
        throw new BudgetExceededError("reservation_already_settled", reservationId);
      }
      const operation = estimate.operation ?? chargeKey(reservationId);
      const unresolved = state.settlements.filter(row => row.unknown);
      if (unresolved.some(row => (row.operation ?? chargeKey(row.id)) === operation)) {
        throw new BudgetExceededError("unresolved_charge", reservationId);
      }
      // A one-shot trial must never buy a paid or in-flight seat twice,
      // even after a crash between settlement and writing the checkpoint.
      if (estimate.once) {
        const same = row => (row.operation ?? chargeKey(row.id)) === operation;
        if (state.settlements.some(same) || Object.entries(state.reserved).some(([id, row]) => same({ id, ...row })))
          throw new BudgetExceededError("operation_already_started", operation);
      }
      const res = this._reservedTotals(state);
      if (this.strictReservations) {
        // A live model can outgrow its estimate. Reserve the full envelope of
        // each outstanding send and a separate margin for every unknown bill.
        // Reported spend and original reservations remain immutable.
        for (const key of ["inputTokens", "outputTokens", "cachedTokens"]) {
          res[key] = (res.calls + unresolved.length) * perCallCaps[key];
          est[key] = perCallCaps[key];
        }
        if (Date.now() - state.startedAt + perCallCaps.durationMs > hardCaps.wallClockMs)
          throw new BudgetExceededError("insufficient_time_for_live_call");
      }
      if (res.calls + 1 > maxConc) {
        throw new BudgetExceededError("concurrency_limit_exceeded", `inFlight=${res.calls} max=${maxConc}`);
      }
      if (state.spent.calls + res.calls + 1 > Math.min(hardCaps.calls, effectiveAuth)) {
        throw new BudgetExceededError("call_authorization_exhausted");
      }
      if (state.spent.inputTokens + res.inputTokens + est.inputTokens > hardCaps.inputTokens) {
        throw new BudgetExceededError("reserve_input_cap_exceeded");
      }
      if (state.spent.outputTokens + res.outputTokens + est.outputTokens > hardCaps.outputTokens) {
        throw new BudgetExceededError("reserve_output_cap_exceeded");
      }
      if (state.spent.cachedTokens + res.cachedTokens + est.cachedTokens > hardCaps.cachedTokens) {
        throw new BudgetExceededError("reserve_cached_cap_exceeded");
      }
      const rec = { ...est, operation, pid: process.pid, at: new Date().toISOString() };
      state.reserved[reservationId] = rec;
      this._writeState(state);
      return rec;
    });
  }

  /**
   * Async slot-waiting reservation wrapper for bounded concurrent worker pools.
   * Waits cleanly with backoff ONLY on `concurrency_limit_exceeded`; all hard-cap,
   * authorization, duplicate-ID, and tripped errors propagate immediately.
   */
  async reserveAsync(reservationId, estimate = {}, { maxWaitMs = 600_000, pollMs = 150 } = {}) {
    const deadline = Date.now() + Math.max(0, maxWaitMs);
    while (true) {
      try {
        return this.reserve(reservationId, estimate);
      } catch (err) {
        if (err instanceof BudgetExceededError && err.code === "concurrency_limit_exceeded" && Date.now() < deadline) {
          const jitter = Math.floor(Math.random() * 40);
          await new Promise((r) => setTimeout(r, pollMs + jitter));
          continue;
        }
        throw err;
      }
    }
  }

  _perCallTrip(state, rec) {
    const cap = this._effectivePerCallCaps(state);
    if (rec.inputTokens > cap.inputTokens) return "per_call_input_cap_exceeded";
    if (rec.outputTokens > cap.outputTokens) return "per_call_output_cap_exceeded";
    if (rec.cachedTokens > cap.cachedTokens) return "per_call_cached_cap_exceeded";
    if (rec.durationMs > cap.durationMs) return "per_call_duration_cap_exceeded";
    return null;
  }

  // Explicit operator action only. No automatic restart or cap change.
  reviewPerCallTrip({ trip, reservationId, reason }) {
    return this._withLock(() => {
      const state = this._readState();
      const current = state.tripped;
      if (!current || current.at !== trip?.at || current.reason !== trip?.reason ||
          current.reservationId !== trip?.reservationId) throw new BudgetExceededError("trip_changed");
      if (!current.reason.startsWith("per_call_") || !reason?.trim() || this._effectiveAuth(state) <= 0)
        throw new BudgetExceededError("trip_not_reviewable");
      if (Object.keys(state.reserved).length) throw new BudgetExceededError("reservations_pending");
      const rec = state.settlements.find(row => row.id === reservationId);
      if (!rec || rec.unknown || (current.reservationId ? current.reservationId !== reservationId : current.at !== rec.at) ||
          this._perCallTrip(state, rec) !== current.reason) throw new BudgetExceededError("trip_receipt_mismatch");
      const remainingTrip = this._checkTrips({ ...state, tripped: null });
      if (remainingTrip) throw new BudgetExceededError("budget_tripped", remainingTrip.reason);
      const review = { trip: current, reservationId, reason, at: new Date().toISOString() };
      (state.tripReviews ??= []).push(review);
      state.tripped = null;
      this._writeState(state);
      return review;
    });
  }

  /** Atomically settle actual usage (idempotent per `reservationId`), release reservation, and trip breaker on caps. */
  settle(reservationId, actual = {}) {
    if (!reservationId || typeof reservationId !== "string") {
      throw new BudgetExceededError("invalid_reservation_id");
    }
    return this._withLock(() => {
      const state = this._readState();
      const prior = state.settlements.find((s) => s.id === reservationId);
      if (prior) {
        return { spent: state.spent, tripped: state.tripped, duplicate: true, settlement: prior };
      }
      const reserved = state.reserved[reservationId];
      if (!reserved) {
        throw new BudgetExceededError("reservation_not_found", reservationId);
      }
      delete state.reserved[reservationId];
      const isUnknown = Boolean(actual.unknown);
      // Missing usage or unknown settlement NEVER defaults to 0: retains conservative reserved estimate!
      const rec = {
        id: reservationId,
        operation: reserved.operation ?? chargeKey(reservationId),
        inputTokens: assertNonNegFinite(
          isUnknown || actual.inputTokens === undefined ? reserved.inputTokens : actual.inputTokens,
          "actual.inputTokens",
        ),
        outputTokens: assertNonNegFinite(
          isUnknown || actual.outputTokens === undefined ? reserved.outputTokens : actual.outputTokens,
          "actual.outputTokens",
        ),
        cachedTokens: assertNonNegFinite(
          isUnknown || actual.cachedTokens === undefined ? reserved.cachedTokens : actual.cachedTokens,
          "actual.cachedTokens",
        ),
        durationMs: assertNonNegFinite(actual.durationMs ?? 0, "actual.durationMs"),
        unknown: isUnknown,
        at: new Date().toISOString(),
      };
      state.spent.inputTokens += rec.inputTokens;
      state.spent.outputTokens += rec.outputTokens;
      state.spent.cachedTokens += rec.cachedTokens;
      state.spent.calls += 1;
      state.spent.elapsedMs = Math.max(state.spent.elapsedMs, Date.now() - state.startedAt);
      state.settlements.push(rec);

      const perCallTrip = this._perCallTrip(state, rec);
      // The first trip prevents any new send. Another worker may still have
      // a matching receipt for a call that was already authorized and sent.
      const alreadyTripped = Boolean(state.tripped);
      const trip = perCallTrip ? { reason: perCallTrip, at: rec.at, reservationId } : this._checkTrips(state);
      if (trip && !state.tripped) state.tripped = trip;
      this._writeState(state);
      if (perCallTrip || (!alreadyTripped && trip)) {
        throw new BudgetExceededError("budget_tripped_after_settlement", perCallTrip ?? trip.reason);
      }
      return { spent: state.spent, tripped: state.tripped, duplicate: false, settlement: rec };
    });
  }

  releaseUnsent(reservationId) {
    return this._withLock(() => {
      const state = this._readState();
      if (state.reserved[reservationId]) {
        delete state.reserved[reservationId];
        this._writeState(state);
        return true;
      }
      return false;
    });
  }

  trip(reason) {
    return this._withLock(() => {
      const state = this._readState();
      if (!state.tripped) {
        state.tripped = { reason: String(reason || "manual_trip"), at: new Date().toISOString() };
        this._writeState(state);
      }
      return state.tripped;
    });
  }

  // Before reconstructing a multi-seat trial, stop on an unresolved
  // downstream bill as well. Individual reserves still check atomically.
  assertTrialResolved({ suite, taskId, arm, repeat }) {
    const prefix = `${suite}:${taskId}:${arm}:r${repeat}:`;
    return this._withLock(() => {
      const row = this._readState().settlements.find(r => r.unknown && r.id.startsWith(prefix));
      if (row) throw new BudgetExceededError("unresolved_charge", row.id);
    });
  }

  snapshot() {
    return this._withLock(() => {
      const state = this._readState();
      if (this._reclaimOrphans(state)) {
        const orphanTrip = this._checkTrips(state);
        if (orphanTrip && !state.tripped) state.tripped = orphanTrip;
        this._writeState(state);
      }
      return {
        authorizedLiveCalls: this._effectiveAuth(state),
        hardCaps: this._effectiveHardCaps(state),
        perCallCaps: this._effectivePerCallCaps(state),
        maxConcurrency: this._effectiveConcurrency(state),
        spent: state.spent,
        reserved: this._reservedTotals(state),
        tripped: state.tripped,
        settlementCount: state.settlements.length,
      };
    });
  }
}

/**
 * Build a safe `BudgetCoordinator.settle()` payload from a model receipt.
 * Whenever `usage` is missing or lacks finite token counts, returns `{ unknown: true, durationMs }`
 * so missing usage is NEVER silently settled as 0 tokens!
 */
export function buildUsageSettlement(usage, durationMs) {
  const dur = Math.max(0, Number.isFinite(durationMs) ? durationMs : 0);
  const hasInput = typeof usage?.input === "number" && Number.isFinite(usage.input) && usage.input >= 0;
  const hasOutput = typeof usage?.output === "number" && Number.isFinite(usage.output) && usage.output >= 0;
  if (!usage || (!hasInput && !hasOutput)) {
    return { unknown: true, durationMs: dur };
  }
  return {
    inputTokens: hasInput ? usage.input : 0,
    outputTokens: hasOutput ? usage.output : 0,
    cachedTokens:
      typeof usage.cached === "number" && Number.isFinite(usage.cached) && usage.cached >= 0 ? usage.cached : 0,
    durationMs: dur,
  };
}

/**
 * Wrap `rt.modules.service("learning").runtime.execute` with atomic `BudgetCoordinator`
 * reservation (`reserveAsync`) and settlement (`buildUsageSettlement` / `{ unknown: true }` on
 * post-authorize error, `releaseUnsent` on pre-authorize failure).
 */
export function wrapBackgroundExecutor(
  rt,
  budget,
  {
    suite,
    arm = "background",
    estimate = { inputTokens: 25_000, outputTokens: 6_000, cachedTokens: 60_000, durationMs: 240_000 },
    onCall,
  } = {},
) {
  if (!budget) return;
  const bg = rt.modules.service("learning").runtime;
  const origExecute = bg.execute;
  let seq = 0;
  bg.execute = async (invocation) => {
    const callNo = ++seq;
    const seat = String(invocation?.route?.model ?? "bg").replace(/[^a-zA-Z0-9_.-]/g, "_");
    const resId = buildReservationId({
      suite: suite ?? "keelbay-bg",
      taskId: `bg-${callNo}-${randomUUID().slice(0, 6)}`,
      arm,
      repeat: 1,
      seat,
      attempt: 1,
      send: callNo,
    });
    const operation = createHash("sha256")
      .update(JSON.stringify([suite, arm, invocation.route, invocation.prompt]))
      .digest("hex");
    await budget.reserveAsync(resId, { ...estimate, operation });
    const t0 = Date.now();
    let authorized = false;
    let settled = false;
    const origAuth = invocation.authorize;
    const wrappedInvocation = {
      ...invocation,
      authorize: (...args) => {
        authorized = true;
        return origAuth?.(...args);
      },
    };
    try {
      const res = await origExecute(wrappedInvocation);
      const settlement = buildUsageSettlement(res?.usage, Date.now() - t0);
      // settle records even an over-cap receipt before signalling the stop.
      settled = true;
      budget.settle(resId, settlement);
      onCall?.({ ok: true, resId, route: invocation?.route, settlement, usage: res?.usage ?? null });
      return res;
    } catch (err) {
      if (!settled) {
        if (authorized) {
          budget.settle(resId, { unknown: true, durationMs: Date.now() - t0 });
        } else {
          budget.releaseUnsent(resId);
        }
      }
      onCall?.({ ok: false, resId, route: invocation?.route, authorized, error: err?.message ?? String(err) });
      throw err;
    }
  };
}
