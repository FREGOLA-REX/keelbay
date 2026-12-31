/**
 * Dual-lane background learning runtime (`learning/background.ts`).
 *
 * Isolation, budget & reliability invariants:
 * - Decouples fast memory maintenance (`<= 2s` debounce) from heavy RSI evolution (foreground idle window).
 * - Enforces daily step/call/probe quotas, bounded transient retries (`MAX_TRANSIENT_RETRIES = 2`),
 *   and `realCalibrationCap` headroom so real calibration never starves evolution.
 * - Tracks persistent route health via `ModelFallbackStore`: `uncertain` external side effects
 *   strictly fail closed (`switched: false`, `autoReplayAllowed: false`), never auto-replaying.
 */
import { runIsolated, type IsolatedExecutor, type ModelReceipt } from "@keelbay/adapters";
import { ASSET_MODES, decide, put, type UnitOfWork } from "@keelbay/core";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { fingerprint } from "../catalog.js";
import { Rejected, requireThat, type Host } from "../host.js";
import { ModelFallbackStore, type FallbackRoute, type FallbackTrouble } from "../model-fallback.js";
import { ModelOriginals } from "./model-originals.js";
import {
  configuredRoutes,
  defaultModelBindings,
  freezeStep,
  isExecutionRoute,
  modelPolicy,
  PUBLIC_MODEL_MATRIX,
  type ModelRunner,
  type ModelTask,
  type Request,
  type Role,
} from "./model-roles.js";

const RETRYABLE_FAILURE_REASONS = new Set([
  "model_unavailable", "model_timeout", "host_disconnected", "foreground", "interrupted", "model_invocation_denied",
]);
const PRE_SEND_PAUSES = new Set([
  "paused", "evolution_paused", "policy_changed", "owner", "owner_restart", "foreground", "interrupted", "model_timeout",
]);
const AUTH_REVOCATION_CODES = new Set([
  "authorization_changed", "source_revoked", "capture_disabled", "source_not_eligible", "pool_mismatch",
  "model_input_changed", "learning_source_unavailable", "replay_set_required", "replay_source_changed",
  "binding_changed", "learning_authority_changed", "work_unavailable", "memory_unavailable",
  "unknown_learning_request", "capability_disabled", "missing_room_scope", "missing_source_scope",
  "model_not_authorized", "memory_model_disabled", "source_unavailable", "blind_original_required",
  "project_binding_changed", "user_source_required", "incompatible_memory_scope", "instruction_unavailable",
  "redo_unavailable", "source_changed", "feedback_source_unavailable", "reflection_unavailable",
  "replay_unavailable", "replay_environment_changed", "baseline_changed", "baseline_unavailable",
]);
const FORMAT_RETRY_REJECTIONS = new Set([
  "invalid_json", "invalid_judge_citation", "invalid_quote", "invalid_quote_bytes", "wrong_evidence_phase",
]);
const FORMAT_RETRY_PURPOSES = new Set([
  "replay_execution", "replay_judge", "learning_evaluator", "learning_study", "review", "adoption_reflection",
]);
const SAFE_EXEC_ERR_RE =
  /^(model_echo_mismatch|host_isolation_unproven|model_rerouted|unexpected_tool(?: \([^)]*\))?|invalid_isolated_tools|foreground|isolated_account_required|host_disconnected|stale_model_lease|model_input_changed)$/;

const MAX_TRANSIENT_RETRIES = 2;
const MAX_FORMAT_RETRIES = 1;
const MAX_STUDY_LEASE_SECONDS = 600;

export const modes = ASSET_MODES;
export type Mode = (typeof modes)[number];
const priority = { interaction: 0, assignment: 1, verification: 2, memory: 3, individual: 4, team: 4 } as const;
const day = () => new Date(Date.now()).toISOString().slice(0, 10);
export const MEMORY_DEBOUNCE_MAX_SECONDS = 2;

export type StepStatus = "runnable" | "queued_waiting" | "blocked_dependencies" | "terminal_non_retryable" | "finished";
export type DailyCallsBreakdown = {
  normal: number;
  calibration: number;
  realCalibration: number;
  probes: number;
  retries: number
};
export type LocalReadiness = {
  hosts: { codex: boolean; antigravity: boolean; codexHint?: string };
  semantic: { ready: boolean; reason?: string; hint?: string };
  autoConfigured?: boolean;
  pendingModelAuthorization?: boolean;
  recommendedBindings?: Partial<Record<Role, ModelTask["route"]>>;
};

export const policySchema = z.strictObject({
  expectedRevision: z.int().nonnegative(),
  enabled: z.array(z.enum(modes)).max(3),
  memoryOnRequest: z.boolean().optional(),
  sessionInheritance: z.boolean().optional(),
  autoCapture: z.boolean().optional(),
  captureDisabledScopes: z.array(z.string().trim().min(1).max(200)).max(200).optional(),
  dailySteps: z.int().min(0).max(10000),
  idleSeconds: z.int().min(1).max(3600),
  paused: z.boolean(),
  evolutionPaused: z.boolean().optional(),
  models: modelPolicy.nullable().optional(),
  authorizeOutboundModels: z.boolean().optional(),
  semantic: z.boolean().optional(),
  backfill: z.enum(["off", "shadow", "on"]).optional(),
  maintenance: z.enum(["off", "shadow", "on"]).optional(),
  replayRepeats: z.union([z.literal(1), z.literal(2)]).optional(),
});

type Policy = Omit<z.output<typeof policySchema>, "expectedRevision" | "authorizeOutboundModels"> & { revision: number };
type PolicyMeta = { modelsSource?: "auto" | "owner"; semanticSource?: "auto" | "owner" };
export type Job = {
  id: string;
  mode: Mode;
  purpose: string;
  refs: string[];
  cursor: number;
  steps: number;
  startEpoch: number;
  immediate?: boolean;
  provider: "local-deterministic" | "isolated-model";
  account: "local" | "native";
  model?: ModelTask;
  createdAt: string;
  seq?: number;
  state: "queued" | "running" | "finished" | "cancelled" | "failed";
  reason?: string;
  rejection?: string;
};
type Runner = { valid: (job: Job) => boolean; step: (job: Job, tx: UnitOfWork) => void };
type InFlight = {
  id: string;
  lane: "memory" | "evolution";
  control: AbortController;
  childProbes: Map<string, AbortController>;
  probeChain: Promise<void>;
  timer?: ReturnType<typeof setTimeout>;
  leaseUntil: number;
  maxLeaseUntil: number;
};
type AdmissionHook = {
  policySlice: (request: Request) => unknown;
  cancelReason: (job: Job) => string | undefined;
  assertAllowed: (request: Request) => void;
  onModelAuthorized?: (tx: UnitOfWork, job: Job) => void;
};

const initial: Policy = { enabled: [], paused: false, dailySteps: 120, idleSeconds: 10, revision: 0 };

export class Background {
  private readonly settings: Map<string, Policy>;
  private readonly policyMetaMap: Map<string, PolicyMeta>;
  private readonly tasks: Map<string, Job>;
  private readonly jobIdsByKey = new Map<string, Set<string>>();
  private readonly keyByJobId = new Map<string, string>();
  private readonly indexedJobIds = new Set<string>();
  private unsubscribeJobsIndex?: () => void;
  private unsubscribeForeground?: () => void;
  private readonly budget: Map<string, number>;
  private readonly probeUsage: Map<string, number>;
  readonly fallback: ModelFallbackStore;
  private readonly runners = new Map<Mode, Runner>();
  private readonly models = new Map<Role, ModelRunner>();
  private readonly inFlights = new Map<"memory" | "evolution", InFlight>();
  private readonly diagnostics: { at: string; stage: string; code: string }[] = [];
  private readonly policyChangeHooks = new Set<(tx: UnitOfWork, prev: Policy, next: Policy) => void>();
  private autoDrain = false;
  private closed = false;
  private readinessInfo?: LocalReadiness;
  private admissionHook?: AdmissionHook;
  private recheckingInFlight = false;
  private nextJobSeqValue?: number;

  constructor(private readonly host: Host, private readonly execute: IsolatedExecutor = runIsolated) {
    this.settings = host.store.records("learning.policy");
    this.policyMetaMap = host.store.records("learning.policy_meta");
    this.tasks = host.store.records("learning.jobs");
    this.rebuildJobIndex();
    this.unsubscribeJobsIndex = host.store.onRecordChange<Job>(
      "learning.jobs",
      (jid, next) => this.syncJobIndex(jid, next),
    );
    this.budget = host.store.records("learning.budget");
    this.probeUsage = host.store.records("learning.probe_budget");
    this.fallback = new ModelFallbackStore(host.store, host.bus);
    this.unsubscribeForeground = host.onForeground(() => this.foreground());
  }

  /** Called at the start of a new foreground user turn to switch back any temporary fallback routes. */
  foreground() {
    if (this.closed || this.host.store.isClosed) return;
    this.switchBackFallbacks();
  }

  /** Switch any temporary fallback route back to its primary route at the start of a new user turn. */
  switchBackFallbacks() {
    const keys = new Set<string>(Object.keys(this.policy.models?.bindings ?? {}).map((role) => `learning:${role}`));
    for (const doc of this.fallback.list()) {
      if (doc.key.startsWith("learning:")) keys.add(doc.key);
    }
    for (const key of keys) {
      this.fallback.switchBack(key);
    }
  }

  private fallbackTroubleOf(reason: string, settled: ModelTask): FallbackTrouble {
    if (
      settled.charge === "unknown" ||
      (Boolean(settled.accountHash) && (reason === "interrupted" || reason === "model_timeout"))
    ) {
      return "uncertain";
    }
    if (reason === "authentication_required" || reason === "isolated_account_required") return "auth";
    if (reason === "rate_limited" || reason === "quota_exceeded" || reason === "budget_exhausted") return "limit";
    if (reason === "host_disconnected") return "unreachable";
    if (reason === "model_unavailable" || reason === "model_timeout") return "busy";
    return "other";
  }

  private alternateFallbackRoute(role: Role, primary: FallbackRoute): FallbackRoute | undefined {
    const allowed = configuredRoutes()[role];
    const matchesAllowed = (r: FallbackRoute) =>
      allowed.some((cand) => cand.provider === r.provider && cand.model === r.model && cand.effort === r.effort);
    const rec = this.readinessInfo?.recommendedBindings;
    if (rec) {
      for (const route of Object.values(rec)) {
        if (route && (route.provider !== primary.provider || route.model !== primary.model) && matchesAllowed(route)) {
          return { provider: route.provider, model: route.model, effort: route.effort };
        }
      }
    }
    for (const route of Object.values(this.policy.models?.bindings ?? {})) {
      if (route && (route.provider !== primary.provider || route.model !== primary.model) && matchesAllowed(route)) {
        return { provider: route.provider, model: route.model, effort: route.effort };
      }
    }
    return undefined;
  }

  setAutoDrain(enabled: boolean) { this.autoDrain = enabled; }
  setAdmissionHook(hook: AdmissionHook) { this.admissionHook = hook; }
  hasSavedPolicy() { return this.settings.has("workspace"); }
  setReadiness(info: LocalReadiness) { this.readinessInfo = info; }
  get readiness() { return this.readinessInfo; }
  get policy() { return this.settings.get("workspace") ?? initial; }
  get policyMeta(): PolicyMeta { return this.policyMetaMap.get("workspace") ?? {}; }
  probeCallsToday(): number { return this.probeUsage.get(day()) ?? 0; }
  enabled(mode: Mode) { return this.host.has(mode) && this.policy.enabled.includes(mode); }
  recentDiagnostics() { return [...this.diagnostics]; }
  job(id: string) { return this.tasks.get(id); }
  activeJobs(): Job[] {
    return [...this.tasks.values()].filter((j) => j.state === "queued" || j.state === "running");
  }
  private laneOf(mode: Mode): "memory" | "evolution" {
    return mode === "memory" ? "memory" : "evolution";
  }
  private findInFlight(jobId: string) {
    for (const e of this.inFlights.values()) if (e.id === jobId) return e;
    return undefined;
  }

  private isAuthRequiredError(error: unknown): boolean {
    if (error instanceof Rejected && (error.status === 401 || error.message === "authentication_required"))
      return true;
    if (error && typeof error === "object") {
      const e = error as { code?: unknown; outcome?: unknown };
      if (e.code === "authentication_required" || e.outcome === "authentication_required") return true;
    }
    return false;
  }

  private classifyInvokeError(error: unknown): { authRevocationCode?: string; failure: string } {
    if (error instanceof Rejected && AUTH_REVOCATION_CODES.has(error.message))
      return { authRevocationCode: error.message, failure: "model_unavailable" };
    if (this.isAuthRequiredError(error)) return { failure: "authentication_required" };
    if (error instanceof Error && SAFE_EXEC_ERR_RE.test(error.message)) return { failure: error.message };
    return { failure: "model_unavailable" };
  }

  private settledModel(model: ModelTask, receipt: ModelReceipt | undefined, started: number): ModelTask {
    const confirmed = Boolean(receipt?.usage && this.matches(model, receipt));
    return {
      ...model,
      charge: !model.accountHash ? "not_sent" : confirmed ? "recorded" : "unknown",
      ...(confirmed && receipt ? { receipt: this.metadata(receipt, started) } : {}),
    };
  }

  private makeModelJob(
    model: ModelTask,
    opts: { id?: string; purpose?: string; state: "queued" | "running"; immediate?: boolean },
  ): Job {
    return {
      id: opts.id ?? randomUUID(),
      mode: model.mode,
      purpose: opts.purpose ?? model.role,
      refs: model.refs,
      state: opts.state,
      steps: 1,
      cursor: 0,
      ...(opts.immediate ? { immediate: true } : {}),
      provider: "isolated-model",
      account: "native",
      startEpoch: this.host.store.provenance.epoch,
      createdAt: new Date().toISOString(),
      seq: this.nextJobSeq(),
      model,
    };
  }

  private realCalibrationCap(dailyCalls: number): number {
    if (dailyCalls <= 0) return 0;
    const headroom = Math.max(0, dailyCalls - this.memoryFloor(dailyCalls) - 1);
    const target = dailyCalls >= 100 ? Math.max(60, Math.floor(dailyCalls * 0.25)) : Math.floor(dailyCalls * 0.5);
    return Math.min(headroom, target);
  }

  private memoryFloor(dailyCalls: number): number {
    return dailyCalls >= 20 ? Math.min(20, Math.floor(dailyCalls * 0.15)) : 0;
  }

  recheckInFlight() {
    if (this.closed || !this.admissionHook || this.recheckingInFlight) return;
    this.recheckingInFlight = true;
    try {
      const toCancel = this.activeJobs()
        .filter((j) => Boolean(j.model))
        .map((job) => ({ job, reason: this.admissionHook!.cancelReason(job) }))
        .filter((x): x is { job: Job; reason: string } => Boolean(x.reason));
      if (!toCancel.length) return;
      this.host.store.command(this.host.bus, (tx) => {
        for (const { job, reason } of toCancel) {
          const cur = this.tasks.get(job.id);
          if (cur && (cur.state === "queued" || cur.state === "running")) this.cancel(tx, cur, reason);
        }
      });
    } finally {
      this.recheckingInFlight = false;
    }
  }

  recordDiag(stage: string, err: unknown) {
    const raw = err instanceof Error ? err.message : String(err ?? "unknown");
    const code = /^[a-z0-9_:-]{1,80}$/i.test(raw) ? raw : raw.split(/[\s:]/)[0]?.slice(0, 80) || "error";
    this.diagnostics.push({ at: new Date().toISOString(), stage, code });
    if (this.diagnostics.length > 40) this.diagnostics.splice(0, this.diagnostics.length - 40);
  }

  private removeFromJobIndex(id: string, prevKey: string | undefined) {
    if (prevKey === undefined) return;
    const ids = this.jobIdsByKey.get(prevKey);
    if (ids) {
      ids.delete(id);
      if (ids.size === 0) this.jobIdsByKey.delete(prevKey);
    }
    this.keyByJobId.delete(id);
  }

  private syncJobIndex(id: string, job: Job | undefined) {
    const prevKey = this.keyByJobId.get(id);
    const nextKey = job?.model?.key;
    if (job === undefined) {
      this.indexedJobIds.delete(id);
      this.removeFromJobIndex(id, prevKey);
      return;
    }
    this.indexedJobIds.add(id);
    if (prevKey !== nextKey) {
      this.removeFromJobIndex(id, prevKey);
      if (nextKey) {
        let ids = this.jobIdsByKey.get(nextKey);
        if (!ids) this.jobIdsByKey.set(nextKey, (ids = new Set()));
        ids.add(id);
        this.keyByJobId.set(id, nextKey);
      }
    }
  }

  private rebuildJobIndex() {
    this.jobIdsByKey.clear();
    this.keyByJobId.clear();
    this.indexedJobIds.clear();
    for (const [id, job] of this.tasks.entries()) this.syncJobIndex(id, job);
  }

  private rootScope(refs: readonly string[], leaseDay: string): string {
    return refs[0] === "replay/v1" && refs[1] ? "ticket:" + refs[1] : "day:" + leaseDay;
  }

  private retryLimitFor(job: Job): number {
    if (job.state === "failed") {
      // Unknown external charge / post-send timeout or interruption: strictly 0 automatic retries (`rsi-check`).
      if (
        job.model?.charge === "unknown" ||
        (Boolean(job.model?.accountHash) && (job.reason === "model_timeout" || job.reason === "interrupted"))
      ) {
        return 0;
      }
      const fbDoc = job.model?.role ? this.fallback.get(`learning:${job.model.role}`) : undefined;
      if (fbDoc?.reason === "uncertain") return 0;
      if (RETRYABLE_FAILURE_REASONS.has(job.reason ?? "")) return MAX_TRANSIENT_RETRIES;
      if (job.reason === "model_result_rejected" && FORMAT_RETRY_REJECTIONS.has(job.rejection ?? "") &&
        FORMAT_RETRY_PURPOSES.has(job.purpose)) {
        return MAX_FORMAT_RETRIES;
      }
      return 0;
    }
    if (job.state === "cancelled") {
      if (this.isPreSendPause(job)) return MAX_TRANSIENT_RETRIES;
      if (!job.model?.accountHash && job.model?.charge !== "unknown" && job.model?.charge !== "recorded" &&
        (job.reason === "interrupted" || job.reason === "model_timeout" || job.reason === "foreground")) {
        return MAX_TRANSIENT_RETRIES;
      }
    }
    return 0;
  }

  private nextJobSeq(): number {
    if (this.nextJobSeqValue === undefined) {
      let max = 0;
      for (const j of this.tasks.values()) if (typeof j.seq === "number" && j.seq > max) max = j.seq;
      this.nextJobSeqValue = max;
    }
    return ++this.nextJobSeqValue;
  }

  private isPreSendPause(job: Job): boolean {
    return job.state === "cancelled" && !job.model?.accountHash && job.model?.charge !== "unknown" &&
      job.model?.charge !== "recorded" && PRE_SEND_PAUSES.has(job.reason ?? "");
  }

  jobsByKey(key: string): Job[] {
    if (this.tasks.size !== this.indexedJobIds.size) this.rebuildJobIndex();
    const ids = this.jobIdsByKey.get(key);
    if (!ids?.size) return [];
    const matches: Job[] = [];
    for (const id of ids) {
      const job = this.tasks.get(id);
      if (job && job.model?.key === key) matches.push(job);
    }
    if (matches.length <= 1) return matches;
    return matches.sort((a, b) => {
      const cmp = a.createdAt.localeCompare(b.createdAt);
      if (cmp !== 0) return cmp;
      const aHas = typeof a.seq === "number";
      const bHas = typeof b.seq === "number";
      if (aHas !== bHas) return aHas ? 1 : -1;
      if (aHas && bHas && a.seq !== b.seq) return a.seq! - b.seq!;
      return a.id.localeCompare(b.id);
    });
  }

  jobsMatching(predicate: (job: Job) => boolean): Job[] {
    return [...this.tasks.values()].filter(predicate);
  }

  private classifyRetryState(key: string) {
    const matches = this.jobsByKey(key);
    if (!matches.length)
      return {
        matches,
        nonPauseMatches: [] as Job[],
        retryable: true,
        attempts: 0,
        maxAttempts: MAX_TRANSIENT_RETRIES + 1,
      };
    const nonPauseMatches = matches.filter((j) => !this.isPreSendPause(j));
    const finished = matches.find((j) => j.state === "finished");
    if (finished)
      return {
        matches,
        nonPauseMatches,
        finished,
        retryable: false,
        retryBlockedReason: "already_finished",
        attempts: matches.length,
        maxAttempts: matches.length,
      };
    const active = matches.find((j) => j.state === "queued" || j.state === "running");
    if (active)
      return {
        matches,
        nonPauseMatches,
        active,
        retryable: false,
        retryBlockedReason: "in_flight",
        attempts: matches.length,
        maxAttempts: matches.length,
      };
    if (!nonPauseMatches.length)
      return { matches, nonPauseMatches, retryable: true, attempts: 0, maxAttempts: MAX_TRANSIENT_RETRIES + 1 };
    const terminal = nonPauseMatches.find((j) => this.retryLimitFor(j) <= 0);
    if (terminal) {
      return {
        matches, nonPauseMatches, blocking: terminal, retryable: false,
        retryBlockedReason: terminal.rejection
          ? `non_retryable_${terminal.rejection}`
          : `non_retryable_${terminal.reason ?? terminal.state}`,
        attempts: nonPauseMatches.length, maxAttempts: 1,
      };
    }
    const latest = nonPauseMatches.at(-1)!;
    const limit = this.retryLimitFor(latest);
    if (nonPauseMatches.length > limit) {
      return {
        matches,
        nonPauseMatches,
        blocking: latest,
        retryable: false,
        retryBlockedReason: "retry_limit_exhausted",
        attempts: nonPauseMatches.length,
        maxAttempts: limit + 1,
      };
    }
    return {
      matches,
      nonPauseMatches,
      blocking: latest,
      retryable: true,
      attempts: nonPauseMatches.length,
      maxAttempts: limit + 1,
    };
  }

  retryStatus(key: string) {
    const st = this.classifyRetryState(key);
    return {
      retryable: st.retryable,
      ...(st.retryBlockedReason ? { retryBlockedReason: st.retryBlockedReason } : {}),
      attempts: st.attempts,
      maxAttempts: st.maxAttempts,
    };
  }

  stepStatus(
    key: string,
    depsReady = true,
  ): {
    stepStatus: StepStatus;
    retryable: boolean;
    retryBlockedReason?: string;
    attempts: number;
    maxAttempts: number
  } {
    const st = this.classifyRetryState(key);
    if (st.finished)
      return {
        stepStatus: "finished",
        retryable: false,
        retryBlockedReason: "already_finished",
        attempts: st.attempts,
        maxAttempts: st.maxAttempts,
      };
    if (st.active)
      return {
        stepStatus: "queued_waiting",
        retryable: false,
        retryBlockedReason: "in_flight",
        attempts: st.attempts,
        maxAttempts: st.maxAttempts,
      };
    const rs = {
      retryable: st.retryable,
      ...(st.retryBlockedReason ? { retryBlockedReason: st.retryBlockedReason } : {}),
      attempts: st.attempts,
      maxAttempts: st.maxAttempts,
    };
    if (!rs.retryable) return { stepStatus: "terminal_non_retryable", ...rs };
    return depsReady
      ? { stepStatus: "runnable", ...rs }
      : { stepStatus: "blocked_dependencies", ...rs, retryBlockedReason: "dependencies_not_ready" };
  }

  canRetryKey(key: string): boolean { return this.retryStatus(key).retryable; }

  async executeReadOnlyProbe(opts: {
    parentJobId: string; parentTask: ModelTask; parentImmediate: boolean; route: ModelTask["route"]; prompt: string; signal: AbortSignal; probeRef: string;
  }): Promise<{ receipt: ModelReceipt; jobId: string; durationMs: number }> {
    const { parentJobId, parentTask, parentImmediate, route, prompt, signal, probeRef } = opts;
    signal.throwIfAborted();
    const policy = this.policy.models;
    requireThat(
      policy && !this.policy.paused && !this.policy.evolutionPaused && this.enabled(parentTask.mode),
      "probe_not_authorized",
      403,
    );
    requireThat(
      isExecutionRoute(route) && (!policy.bindings.replay_execution ||
        (route.provider === policy.bindings.replay_execution.provider &&
          route.model === policy.bindings.replay_execution.model &&
          route.effort === policy.bindings.replay_execution.effort)),
      "probe_execution_route_required", 403,
    );
    const flight = this.findInFlight(parentJobId);
    requireThat(flight && flight.id === parentJobId, "stale_model_lease");

    let releaseQueue!: () => void;
    const prevChain = flight.probeChain;
    flight.probeChain = new Promise<void>((resolve) => { releaseQueue = resolve; });
    await prevChain;

    try {
      signal.throwIfAborted();
      requireThat(this.findInFlight(parentJobId) === flight && !this.closed, "stale_model_lease");
      const today = day();
      const probeJobId = randomUUID();
      const probeControl = new AbortController();
      const onParentAbort = () => probeControl.abort();
      signal.addEventListener("abort", onParentAbort, { once: true });
      let probeLeaseUntil = Date.now() + policy.timeoutSeconds * 1000;
      let nextParentLeaseUntil = flight.leaseUntil;

      this.host.store.command(this.host.bus, (tx) => {
        const parentJob = this.running(parentJobId, parentTask);
        requireThat(!this.busy(parentTask.mode, parentImmediate, parentTask.refs), "foreground");
        this.live(parentJob.model!);
        const desired = Math.min(flight.maxLeaseUntil, Date.now() + policy.timeoutSeconds * 1000);
        if (desired > (parentJob.model!.lease?.until ?? 0)) {
          nextParentLeaseUntil = desired;
          this.save(
            tx,
            { ...parentJob, model: { ...parentJob.model!, lease: { ...parentJob.model!.lease!, until: desired } } },
          );
        } else {
          nextParentLeaseUntil = parentJob.model!.lease!.until;
        }
        probeLeaseUntil = Math.min(nextParentLeaseUntil, Date.now() + policy.timeoutSeconds * 1000);
        const budget = this.budgetState(today, parentTask.root, parentTask.refs);
        requireThat(
          budget.used < policy.dailyCalls && budget.rootCount < policy.perRoot &&
            (this.budget.get(today) ?? 0) < this.policy.dailySteps,
          "probe_budget_exhausted",
          429,
        );
        this.chargeStep(tx, today);
        const nextCount = (this.probeUsage.get(today) ?? 0) + 1;
        this.host.store.putRecord(tx, "learning.probe_budget", today, nextCount);
        put(tx, this.probeUsage, today, nextCount);
        const probeModel: ModelTask = {
          mode: parentTask.mode, role: "replay_execution", parentJobId, refs: ["probe/v1", parentTask.key, probeRef],
          key: fingerprint(["probe_job/v1", parentTask.key, probeRef, probeJobId]), root: parentTask.root, route,
          revision: this.policy.revision, inputHash: fingerprint(prompt), authorization: parentTask.authorization,
          lease: { id: randomUUID(), day: today, until: probeLeaseUntil }, charge: "reserved",
        };
        this.save(
          tx,
          this.makeModelJob(
            probeModel,
            { id: probeJobId, purpose: "learning_probe", state: "running", immediate: parentImmediate },
          ),
        );
        tx.afterCommit(() => {
          flight.childProbes.set(probeJobId, probeControl);
          if (nextParentLeaseUntil > flight.leaseUntil) {
            flight.leaseUntil = nextParentLeaseUntil;
            if (flight.timer) clearTimeout(flight.timer);
            flight.timer = setTimeout(() => flight.control.abort(), Math.max(0, nextParentLeaseUntil - Date.now()));
            flight.timer.unref();
          }
        });
      });

      const started = Date.now();
      const probeTimer = setTimeout(() => probeControl.abort(), Math.max(0, probeLeaseUntil - started));
      probeTimer.unref();
      let receipt: ModelReceipt | undefined;
      let failure = "model_unavailable";
      let authRevocationCode: string | undefined;
      try {
        receipt = await this.execute({
          route, prompt, signal: probeControl.signal, tools: undefined,
          authorize: (accountHash) => {
            this.host.store.command(this.host.bus, (tx) => {
              const parentJob = this.running(parentJobId, parentTask);
              const curProbe = this.tasks.get(probeJobId);
              requireThat(
                curProbe?.state === "running" && !curProbe.model?.accountHash && accountHash &&
                  !probeControl.signal.aborted,
                "model_invocation_denied",
              );
              requireThat(!this.busy(parentTask.mode, parentImmediate, parentTask.refs), "foreground");
              this.live(parentJob.model!);
              this.save(tx, { ...curProbe, model: { ...curProbe.model!, accountHash } });
            });
          },
        });
      } catch (error) {
        ({ authRevocationCode, failure } = this.classifyInvokeError(error));
      } finally {
        clearTimeout(probeTimer);
        signal.removeEventListener("abort", onParentAbort);
        flight.childProbes.delete(probeJobId);
      }

      const durationMs = Date.now() - started;
      let settledReceipt: ModelReceipt | undefined;
      this.host.store.command(this.host.bus, (tx) => {
        const curProbe = this.tasks.get(probeJobId);
        if (!curProbe || curProbe.state !== "running" || !curProbe.model) return;
        const model = curProbe.model;
        if (receipt && !probeControl.signal.aborted && !signal.aborted && this.matches(model, receipt)) {
          const parentCur = this.tasks.get(parentJobId);
          let parentLive = false;
          let parentRevocationCode: string | undefined;
          if (parentCur?.state === "running" &&
            parentCur.model) {
            try {
              this.live(parentCur.model);
              parentLive = true;
            } catch (err) {
              parentLive = false;
              parentRevocationCode = this.classifyInvokeError(err).authRevocationCode;
            }
          }
          if (parentLive) {
            this.save(
              tx,
              {
                ...curProbe,
                cursor: 1,
                state: "finished",
                model: {
                  ...model,
                  charge: receipt.usage ? "recorded" : "unknown",
                  receipt: this.metadata(receipt, started),
                },
              },
            );
            settledReceipt = receipt;
          }
          else {
            // W15-OBS-P3-06: Preserve exact revocation code (`capture_disabled` etc.) and `rejection`
            // from `this.live(parentCur.model)` consistent with the authRevocationCode branch below.
            const code = parentRevocationCode ?? authRevocationCode;
            this.save(
              tx,
              {
                ...curProbe,
                state: "cancelled",
                reason: code === "capture_disabled" ? "capture_disabled" : "authorization_changed",
                ...(code ? { rejection: code } : {}),
                model: this.settledModel(model, receipt, started),
              },
            );
          }
        }
        else if (authRevocationCode) {
          this.save(
            tx,
            {
              ...curProbe,
              state: "cancelled",
              reason: authRevocationCode === "capture_disabled" ? "capture_disabled" : "authorization_changed",
              rejection: authRevocationCode,
              model: this.settledModel(model, receipt, started),
            },
          );
        }
        else {
          const reason = probeControl.signal.aborted ? "model_timeout" : receipt ? "model_receipt_mismatch" : failure;
          this.save(tx, { ...curProbe, state: "failed", reason, model: this.settledModel(model, receipt, started) });
        }
      });
      requireThat(settledReceipt, failure === "foreground" ? "foreground" : "probe_execution_failed");
      return { receipt: settledReceipt, jobId: probeJobId, durationMs };
    } finally {
      releaseQueue();
    }
  }

  private sameRoute(a?: FallbackRoute, b?: FallbackRoute): boolean {
    return Boolean(
      a &&
        b &&
        a.provider === b.provider &&
        a.model === b.model &&
        (a.effort ?? undefined) === (b.effort ?? undefined),
    );
  }

  private relevantPolicySlice(request: Request, policy: Policy = this.policy) {
    const admission = this.admissionHook?.policySlice(request);
    // release-check: Bind the owner's configured primary route into authorization so explicit binding
    // changes still fail closed, while transient fallback `switchBack()` never breaks an in-flight backup task.
    const primaryBinding = request.routeOverride ? undefined : (policy.models?.bindings[request.role] ?? null);
    const base = {
      ...(admission ? { admission } : {}),
      ...(primaryBinding !== undefined ? { primaryBinding } : {}),
    };
    if (request.mode === "memory") {
      if (request.role === "memory_backfill")
        return { enabled: policy.enabled.includes("memory"), backfill: policy.backfill ?? "off", ...base };
      if (request.role === "memory_maintenance")
        return { enabled: policy.enabled.includes("memory"), maintenance: policy.maintenance ?? "off", ...base };
      return { enabled: policy.enabled.includes("memory"), ...base };
    }
    return {
      enabled: policy.enabled.includes(request.mode),
      evolutionPaused: Boolean(policy.evolutionPaused),
      ...base,
    };
  }

  private cancelReasonAfterConfigure(job: Job, prev: Policy, next: Policy): string | undefined {
    if (!this.enabled(job.mode)) return "disabled";
    if (!job.model) return undefined;
    if (next.paused) return "paused";
    if (job.mode !== "memory" && next.evolutionPaused) return "evolution_paused";
    if (job.mode === "memory" && job.purpose === "memory_backfill" && next.backfill === "off") return "disabled";
    if (job.purpose === "memory_maintenance" && next.maintenance === "off") return "disabled";
    // release-check: Revoking outbound models (`models: null`) must cancel ALL queued/running model jobs,
    // including calibration `routeOverride` jobs.
    if (!next.models) return "policy_changed";
    if (!job.model.routeOverride &&
      fingerprint(prev.models?.bindings[job.model.role] ?? null) !== fingerprint(next.models?.bindings[job.model.role] ?? null)) {
      return "policy_changed";
    }
    return this.admissionHook?.cancelReason(job);
  }

  configure(
    input: z.infer<typeof policySchema>,
    provenance?: { modelsSource?: "auto" | "owner"; semanticSource?: "auto" | "owner" },
  ) {
    const { expectedRevision, authorizeOutboundModels, ...rawSettings } = input;
    requireThat(this.policy.revision === expectedRevision, "stale_revision");
    requireThat(rawSettings.enabled.every((mode) => this.host.has(mode)), "module_unavailable");
    const prev = this.policy;
    const prevMeta = this.policyMeta;
    let settings = { ...rawSettings };
    if (authorizeOutboundModels === true && settings.models === undefined && !prev.models) {
      const recommended = this.readinessInfo?.recommendedBindings ?? (this.readinessInfo?.hosts
        ? defaultModelBindings(this.readinessInfo.hosts) ?? undefined
        : undefined);
      requireThat(recommended && Object.keys(recommended).length > 0, "recommended_models_unavailable", 409);
      settings = {
        ...settings,
        models: modelPolicy.parse({ bindings: recommended, dailyCalls: 300, perRoot: 64, timeoutSeconds: 180 }),
      };
    }
    const nextMeta: PolicyMeta = {
      modelsSource: provenance?.modelsSource ?? (settings.models !== undefined || authorizeOutboundModels === true
        ? "owner"
        : prevMeta.modelsSource ?? "owner"),
      semanticSource: provenance?.semanticSource ?? (settings.semantic !== undefined
        ? "owner"
        : prevMeta.semanticSource ?? "owner"),
    };
    const next: Policy = {
      ...prev,
      ...settings,
      enabled: [...new Set(settings.enabled)],
      revision: expectedRevision + 1,
    };
    this.host.store.command(this.host.bus, (tx) => {
      this.host.store.putRecord(tx, "learning.policy", "workspace", next);
      put(tx, this.settings, "workspace", next);
      this.host.store.putRecord(tx, "learning.policy_meta", "workspace", nextMeta);
      put(tx, this.policyMetaMap, "workspace", nextMeta);
      for (const job of this.activeJobs()) {
        const reason = this.cancelReasonAfterConfigure(job, prev, next);
        if (reason) this.cancel(tx, job, reason);
      }
      for (const cb of this.policyChangeHooks) cb(tx, prev, next);
      this.host.bus.moduleChanged("learning", "workspace");
    });
    // release-check: Reset stale failure/fallback locks for any role whose primary binding changed or was removed.
    const allRoles = new Set<string>([
      ...Object.keys(prev.models?.bindings ?? {}),
      ...Object.keys(next.models?.bindings ?? {}),
    ]);
    for (const role of allRoles) {
      const prevRoute = prev.models?.bindings[role as Role];
      const nextRoute = next.models?.bindings[role as Role];
      if (!this.sameRoute(prevRoute, nextRoute)) {
        this.fallback.reset(`learning:${role}`, nextRoute);
      }
    }
    this.switchBackFallbacks();
    if (next.models && this.readinessInfo?.pendingModelAuthorization) {
      const { pendingModelAuthorization: _p, recommendedBindings: _r, ...rest } = this.readinessInfo;
      this.readinessInfo = rest;
    }
    return next;
  }

  onPolicyChange(cb: (tx: UnitOfWork, prev: Policy, next: Policy) => void): () => void {
    this.policyChangeHooks.add(cb);
    return () => { this.policyChangeHooks.delete(cb); };
  }

  register(mode: Mode, runner: Runner) {
    this.runners.set(mode, runner);
    return () => { this.runners.delete(mode); };
  }

  private save(tx: UnitOfWork, job: Job) {
    this.host.store.putRecord(tx, "learning.jobs", job.id, job);
    put(tx, this.tasks, job.id, job);
    this.host.bus.moduleChanged("learning", job.id);
  }

  private cancel(tx: UnitOfWork, job: Job, reason: string) {
    const next: Job = { ...job, state: "cancelled", reason };
    if (job.model?.charge === "reserved")
      next.model = { ...job.model, charge: job.model.accountHash ? "unknown" : "not_sent" };
    else if (job.state === "queued" && job.model && !job.model.lease && !job.model.accountHash &&
      job.model.charge === undefined) {
      next.model = { ...job.model, charge: "not_sent" };
    }
    this.save(tx, next);
    for (const child of this.tasks.values()) {
      if (child.state === "running" && child.model?.parentJobId === job.id) {
        this.save(tx, {
          ...child, state: "cancelled", reason,
          model: child.model.charge === "reserved"
            ? { ...child.model, charge: child.model.accountHash ? "unknown" : "not_sent" }
            : child.model,
        });
      }
    }
    if (job.state === "running") {
      tx.afterCommit(() => {
        const flight = this.findInFlight(job.id);
        if (flight) {
          if (flight.timer) clearTimeout(flight.timer);
          flight.control.abort();
          for (const childCtrl of flight.childProbes.values()) childCtrl.abort();
        }
        else {
          for (const entry of this.inFlights.values()) entry.childProbes.get(job.id)?.abort();
        }
      });
    }
  }

  enqueue(tx: UnitOfWork, mode: Mode, purpose: string, refs: string[], steps: number, cursor = 0, immediate = false) {
    requireThat(this.enabled(mode) && steps > 0 && steps <= 500, "capability_disabled");
    const job: Job = {
      mode, purpose, refs, steps, cursor, ...(immediate ? { immediate: true } : {}),
      id: randomUUID(), provider: "local-deterministic", account: "local",
      startEpoch: this.host.store.provenance.epoch, state: "queued", createdAt: new Date().toISOString(), seq: this.nextJobSeq(),
    };
    requireThat(this.runners.get(mode)?.valid(job), "learning_source_unavailable", 404);
    this.save(tx, job);
    return job;
  }

  disclosed(material: string, opts?: { excludeTriageOnly?: boolean }) {
    return [...this.tasks.values()].some((job) => {
      const m = job.model;
      if (!m?.accountHash || !m.materials?.includes(material)) return false;
      return !(opts?.excludeTriageOnly && (m.disclosureScope ?? "asset_exposure") === "triage_only");
    });
  }

  disclosedByJobs(jobFilter: (job: Job) => boolean) {
    const materials = new Set<string>();
    const refs = new Set<string>();
    const consumed = new Set<string>();
    for (const job of this.tasks.values()) {
      if (!job.model?.accountHash || !jobFilter(job)) continue;
      for (const h of job.model.materials ?? []) materials.add(h);
      for (const r of job.refs) refs.add(r);
      for (const c of job.model.consumedRefs ?? []) consumed.add(c);
    }
    return { materials, refs, consumed };
  }

  referenced(ref: string) { return [...this.tasks.values()].some((job) => job.refs.includes(ref)); }

  byKey(key: string) {
    const st = this.classifyRetryState(key);
    return st.finished ?? st.active ?? st.blocking ?? st.matches.at(-1);
  }

  cancelInTx(tx: UnitOfWork, id: string, reason: string): boolean {
    const job = this.tasks.get(id);
    if (!job || (job.state !== "queued" && job.state !== "running")) return false;
    this.cancel(tx, job, reason);
    return true;
  }

  stop(id: string) {
    const job = this.tasks.get(id);
    requireThat(job?.state === "queued" || job?.state === "running", "unavailable", 404);
    this.host.store.command(this.host.bus, (tx) => this.cancel(tx, job, "owner"));
  }

  private idleSecondsFor(mode: Mode, refs?: readonly string[]) {
    return mode === "memory" || refs?.[0] === "feedback/v1"
      ? Math.min(this.policy.idleSeconds, MEMORY_DEBOUNCE_MAX_SECONDS)
      : this.policy.idleSeconds;
  }

  private constraint(mode: Mode = "individual", immediate = false, refs?: readonly string[]) {
    if (this.policy.paused || (mode !== "memory" && this.policy.evolutionPaused))
      return { reason: "paused", resumeTrigger: "owner_resume" };
    if ((this.budget.get(day()) ?? 0) >= this.policy.dailySteps)
      return { reason: "daily_budget", resumeTrigger: "next_utc_day" };
    return this.busy(mode, immediate, refs);
  }

  private busy(mode: Mode = "individual", immediate = false, refs?: readonly string[]) {
    if (!immediate && Date.now() - this.host.lastForeground < this.idleSecondsFor(mode, refs) * 1000)
      return { reason: "foreground", resumeTrigger: "idle" };
    if ([...this.host.bus.runtime.values()].some((s) => s.execution === "running"))
      return { reason: "assignment", resumeTrigger: "turn_end" };
    if (this.host.store.history.sources().some((s) => s.state === "indexing"))
      return { reason: "verification", resumeTrigger: "index_idle" };
  }

  private budgetState(today: string, taskRoot?: string, taskRefs?: readonly string[]) {
    const now = Date.now();
    const targetRootScope = taskRoot && taskRefs ? this.rootScope(taskRefs, today) : undefined;
    const seenKeys = new Set<string>();
    const breakdown: DailyCallsBreakdown = { normal: 0, calibration: 0, realCalibration: 0, probes: 0, retries: 0 };
    let rootCount = 0;
    const ordered = [...this.tasks.values()].sort((
      a,
      b,
    ) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
    for (const job of ordered) {
      const prior = job.model;
      if (!prior?.lease || prior.charge === "not_sent") continue;
      const isRetry = seenKeys.has(prior.key);
      seenKeys.add(prior.key);
      if (taskRoot && targetRootScope && prior.root === taskRoot &&
        this.rootScope(prior.refs, prior.lease.day) === targetRootScope)
        rootCount++;
      if (prior.lease.day !== today && !(prior.charge === "reserved" && now < prior.lease.until)) continue;
      if (isRetry) breakdown.retries++;
      else if (job.purpose === "learning_probe" || prior.refs[0] === "probe/v1") breakdown.probes++;
      else if (prior.refs[0]?.startsWith("calibration_real/")) breakdown.realCalibration++;
      else if (prior.refs[0]?.startsWith("calibration/")) breakdown.calibration++;
      else breakdown.normal++;
    }
    return {
      used: breakdown.normal + breakdown.calibration + breakdown.realCalibration + breakdown.probes + breakdown.retries,
      rootCount,
      breakdown,
    };
  }

  overview() {
    const today = day();
    const spent = this.budget.get(today) ?? 0;
    const dailyCallsLimit = this.policy.models?.dailyCalls ?? 0;
    const calls = this.budgetState(today);
    const effectiveReadiness: LocalReadiness | undefined = this.readinessInfo
      ? (() => {
          const recommended = this.readinessInfo.recommendedBindings ?? defaultModelBindings(this.readinessInfo.hosts) ?? undefined;
          const pending = !this.policy.models &&
            Boolean(this.readinessInfo.pendingModelAuthorization ||
              (recommended && Object.keys(recommended).length > 0));
          if (pending && recommended)
            return { ...this.readinessInfo, pendingModelAuthorization: true, recommendedBindings: recommended };
          const { pendingModelAuthorization: _p, recommendedBindings: _r, ...rest } = this.readinessInfo;
          return { ...rest, pendingModelAuthorization: false };
        })()
      : undefined;
    return {
      policy: this.policy, roleRoutes: configuredRoutes(), modelMatrix: PUBLIC_MODEL_MATRIX, semanticAvailable: this.host.has("semantic"),
      ...(effectiveReadiness ? { readiness: effectiveReadiness } : {}),
      lanes: {
        memory: { idleSeconds: this.idleSecondsFor("memory"), constraint: this.constraint("memory") },
        evolution: {
          idleSeconds: this.idleSecondsFor("individual"),
          paused: Boolean(this.policy.paused || this.policy.evolutionPaused),
          constraint: this.constraint("individual"),
        },
      },
      day: today, spent, remaining: Math.max(this.policy.dailySteps - spent, 0),
      dailyStepsLimit: this.policy.dailySteps, dailyCallsLimit, dailyCallsUsed: calls.used,
      dailyCallsRemaining: Math.max(dailyCallsLimit - calls.used, 0), dailyCallsBreakdown: calls.breakdown,
      realCalibrationDailyCap: this.realCalibrationCap(dailyCallsLimit), memoryReservedFloor: this.memoryFloor(dailyCallsLimit),
      constraint: this.constraint("individual"), provider: this.policy.models
        ? "isolated-model"
        : "local-deterministic",
      externalCalls: [...this.tasks.values()].filter((j) => Boolean(j.model?.accountHash)).length,
      unresolved: [...this.tasks.values()].filter((j) => j.model?.charge === "unknown").length,
      fallbacks: this.fallback.list(),
      eventSeq: this.host.bus.events.at(-1)?.seq ?? 0,
      jobs: [...this.tasks.values()].reverse().slice(0, 100),
    };
  }

  registerModel(role: Role, runner: ModelRunner) {
    requireThat(!this.models.has(role), "duplicate_model_role");
    this.models.set(role, runner);
    return () => { this.models.delete(role); };
  }

  private prepare(request: Request, opts?: { pinnedRoute?: ModelTask["route"] }) {
    let route = this.policy.models?.bindings[request.role];
    if (!request.routeOverride && route) {
      const allowedInRole = (cand: FallbackRoute) =>
        configuredRoutes()[request.role].some((r) => this.sameRoute(r, cand));
      if (opts?.pinnedRoute) {
        // release-check: Preserve an already-authorized backup route across transient `switchBackFallbacks()`
        // as long as the role's primary binding has not been removed/reconfigured and the route stays allowlisted.
        if (this.sameRoute(opts.pinnedRoute, route) || allowedInRole(opts.pinnedRoute)) {
          route = opts.pinnedRoute;
        }
      } else {
        const fb = this.fallback.get(`learning:${request.role}`);
        if (fb.to) {
          const matchesPrimary = !fb.primary || this.sameRoute(fb.primary, route);
          if (matchesPrimary && allowedInRole(fb.to)) {
            route = {
              provider: fb.to.provider as typeof route.provider,
              model: fb.to.model,
              effort: (fb.to.effort ?? route.effort) as typeof route.effort,
            };
          }
        }
      }
    }
    if (request.routeOverride) {
      const head = request.refs?.[0];
      const isCal = Boolean(head && (head.startsWith("calibration/") || head.startsWith("calibration_real/")));
      const allowedInRole = configuredRoutes()[request.role].some(
        (r) => r.provider === request.routeOverride!.provider && r.model === request.routeOverride!.model &&
          r.effort === request.routeOverride!.effort,
      );
      const boundProvider = this.policy.models?.bindings[request.role]?.provider;
      const providerAvailable = this.readinessInfo
        ? (request.routeOverride.provider === "codex"
          ? this.readinessInfo.hosts.codex
          : this.readinessInfo.hosts.antigravity)
        : request.routeOverride.provider === boundProvider ||
          Object.values(this.policy.models?.bindings ?? {}).some((b) => b?.provider === request.routeOverride!.provider);
      // release-check: Require active outbound model authorization (`this.policy.models !== null`)
      // even for calibration `routeOverride` requests so `configure({ models: null })` fails closed cleanly.
      requireThat(Boolean(this.policy.models) && isCal && allowedInRole && providerAvailable, "model_not_authorized", 403);
      route = request.routeOverride;
    }
    const runner = this.models.get(request.role);
    const paused = this.policy.paused || (request.mode !== "memory" && Boolean(this.policy.evolutionPaused));
    requireThat(this.enabled(request.mode) && runner && route && !paused, "model_not_authorized", 403);
    this.admissionHook?.assertAllowed(request);
    const step = runner(request);
    const { mode, refs, role, key, root, routeOverride } = request;
    return {
      step,
      task: freezeStep(
        step,
        { mode, refs, role, key, root, ...(routeOverride ? { routeOverride } : {}) },
        route,
        this.policy.revision,
        this.relevantPolicySlice(request),
      ),
    };
  }

  preview(request: Request) {
    const { task } = this.prepare(request);
    return {
      route: task.route,
      inputHash: task.inputHash,
      authorization: task.authorization,
      ...(task.notBefore !== undefined && { notBefore: task.notBefore }),
      preview: fingerprint(task),
      timeoutSeconds: this.policy.models!.timeoutSeconds,
    };
  }

  schedule(tx: UnitOfWork, request: Request, preview: string, immediate = false) {
    const { task } = this.prepare(request);
    requireThat(fingerprint(task) === preview, "model_preview_changed");
    // release-check: Preserve idempotency & immediate promotion for queued/running/finished backup jobs
    // across transient `foreground() -> switchBackFallbacks()`, while still failing closed on primary-binding changes.
    const matchesExisting = (existing: Job): boolean => {
      if (!existing.model) return false;
      if (existing.model.authorization === task.authorization && existing.model.inputHash === task.inputHash) {
        return true;
      }
      if (!request.routeOverride && !this.sameRoute(existing.model.route, task.route)) {
        try {
          const pinned = this.prepare(request, { pinnedRoute: existing.model.route }).task;
          return existing.model.authorization === pinned.authorization && existing.model.inputHash === pinned.inputHash;
        } catch {
          return false;
        }
      }
      return false;
    };
    const state = this.classifyRetryState(request.key);
    const activeOrDone = state.finished ?? state.active;
    if (activeOrDone) {
      requireThat(matchesExisting(activeOrDone), "idempotency_conflict");
      if (immediate && !activeOrDone.immediate && activeOrDone.state === "queued") {
        const promoted = { ...activeOrDone, immediate: true };
        this.save(tx, promoted);
        return promoted;
      }
      return activeOrDone;
    }
    if (state.blocking) {
      if (!state.retryable) {
        requireThat(matchesExisting(state.blocking), "idempotency_conflict");
        return state.blocking;
      }
      requireThat(state.blocking.model?.inputHash === task.inputHash, "idempotency_conflict");
      const retryNotBefore = immediate
        ? task.notBefore
        : Math.max(task.notBefore ?? 0, Date.now() + state.nonPauseMatches.length * 2000);
      const retryJob = this.makeModelJob(
        retryNotBefore !== undefined ? { ...task, notBefore: retryNotBefore } : task,
        { state: "queued", immediate },
      );
      this.save(tx, retryJob);
      return retryJob;
    }
    const job = this.makeModelJob(task, { state: "queued", immediate });
    this.save(tx, job);
    return job;
  }

  private live(task: ModelTask) {
    const current = this.prepare(task, { pinnedRoute: task.route });
    requireThat(
      current.task.authorization === task.authorization && current.task.inputHash === task.inputHash,
      "model_input_changed",
      403,
    );
    return current.step;
  }

  private valid(task: ModelTask) {
    try {
      this.live(task);
      return true;
    } catch (err) {
      this.recordDiag("valid", err);
      return false;
    }
  }

  private capacity(task: ModelTask) {
    if (task.notBefore !== undefined && Date.now() < task.notBefore) return false;
    const policy = this.policy.models;
    if (!policy) return false;
    const today = day();
    const state = this.budgetState(today, task.root, task.refs);
    if (state.used >= policy.dailyCalls || state.rootCount >= policy.perRoot) return false;
    if (task.refs[0]?.startsWith("calibration_real/") &&
      state.breakdown.realCalibration >= this.realCalibrationCap(policy.dailyCalls))
      return false;
    if (task.mode !== "memory") {
      const memFloor = this.memoryFloor(policy.dailyCalls);
      if (memFloor > 0 && policy.dailyCalls - state.used <= memFloor) {
        const memUsedToday = [...this.tasks.values()].filter((j) => j.mode === "memory" &&
          j.model?.lease?.day === today &&
          j.model.charge !== "not_sent").length;
        if (policy.dailyCalls - state.used <= Math.max(0, memFloor - memUsedToday)) return false;
      }
    }
    return true;
  }

  private reserve(job: Job, task: ModelTask) {
    const now = Date.now();
    const lane = this.laneOf(job.mode);
    const timeoutMs = this.policy.models!.timeoutSeconds * 1000;
    const lease = { id: randomUUID(), day: day(), until: now + timeoutMs };
    const maxLeaseUntil = now + Math.min(MAX_STUDY_LEASE_SECONDS, this.policy.models!.timeoutSeconds * 3) * 1000;
    const control = new AbortController();
    this.host.store.command(this.host.bus, (tx) => {
      requireThat(
        this.tasks.get(job.id) === job && !this.inFlights.has(lane) &&
          !this.constraint(job.mode, !!job.immediate, task.refs) &&
          this.capacity(task),
        "model_budget_exhausted",
      );
      const step = this.live(task);
      this.chargeStep(tx, lease.day);
      const reserved: ModelTask = { ...task, lease, charge: "reserved" };
      this.save(tx, { ...job, state: "running", model: reserved });
      tx.afterCommit(() => {
        const timer = setTimeout(() => control.abort(), Math.max(0, lease.until - Date.now()));
        timer.unref();
        this.inFlights.set(
          lane,
          {
            id: job.id,
            lane,
            control,
            childProbes: new Map(),
            probeChain: Promise.resolve(),
            timer,
            leaseUntil: lease.until,
            maxLeaseUntil,
          },
        );
        void this.invoke(job.id, lane, reserved, step, control, !!job.immediate);
      });
    });
  }

  private running(id: string, task: ModelTask) {
    const current = this.tasks.get(id);
    const liveLease = current?.model?.lease;
    requireThat(
      !this.closed && current?.state === "running" && task.lease && liveLease?.id === task.lease.id &&
        Date.now() < liveLease.until,
      "stale_model_lease",
    );
    return current;
  }

  private matches(model: ModelTask, receipt: ModelReceipt) {
    return Boolean(model.accountHash && receipt.session && (receipt.provider === "antigravity" || receipt.turn) &&
      receipt.provider === model.route.provider && receipt.model === model.route.model &&
        receipt.effort === model.route.effort);
  }

  private metadata(receipt: ModelReceipt, started: number) {
    const { provider, model, effort, turn, session, usage, text } = receipt;
    return {
      provider,
      model,
      effort,
      turn,
      session,
      usage,
      outputHash: fingerprint(text),
      durationMs: Date.now() - started,
    };
  }

  private async invoke(
    id: string,
    lane: "memory" | "evolution",
    task: ModelTask,
    input: ReturnType<ModelRunner>,
    control: AbortController,
    immediate = false,
  ) {
    const started = Date.now();
    let receipt: ModelReceipt | undefined;
    let failure = "model_unavailable";
    let authRevocationCode: string | undefined;
    const originals = input.originals && new ModelOriginals(this.host, id);
    try {
      const execFn: IsolatedExecutor = async (invocation) => {
        const liveOriginalsStep = () => {
          const model = this.running(id, task).model!;
          requireThat(model.accountHash && !control.signal.aborted, "unauthorized_read");
          return this.live(model);
        };
        if (originals && input.studyTools) {
          // release-check: Mount BOTH offloaded `keelbay_read` AND `studyTools` on one single
          // scoped MCP server so >48 KiB offloading never silently drops `learning_probe`/`learning_prompt`.
          invocation.signal.throwIfAborted();
          const { scopedToolServer, withScopedServer } = await import("@keelbay/mcp");
          invocation.signal.throwIfAborted();
          const readSpec = originals.toolSpec(invocation.signal, liveOriginalsStep, input.tables);
          const studySpecs = input.studyTools(invocation.signal, (probeInput) =>
            this.executeReadOnlyProbe({
              parentJobId: id,
              parentTask: this.tasks.get(id)?.model ?? task,
              parentImmediate: immediate,
              ...probeInput,
            }),
          );
          const specs = [readSpec, ...studySpecs];
          return withScopedServer(scopedToolServer(specs), invocation.signal, (url) =>
            this.execute({ ...invocation, tools: { url, names: specs.map((s) => s.name) } }),
          );
        }
        if (originals) {
          return originals.run(this.execute, invocation, liveOriginalsStep, input.tables);
        }
        if (input.studyTools) {
          invocation.signal.throwIfAborted();
          const { scopedToolServer, withScopedServer } = await import("@keelbay/mcp");
          invocation.signal.throwIfAborted();
          const specs = input.studyTools(invocation.signal, (probeInput) =>
            this.executeReadOnlyProbe({
              parentJobId: id,
              parentTask: this.tasks.get(id)?.model ?? task,
              parentImmediate: immediate,
              ...probeInput,
            }),
          );
          return withScopedServer(scopedToolServer(specs), invocation.signal, (url) =>
            this.execute({ ...invocation, tools: { url, names: specs.map((s) => s.name) } }),
          );
        }
        return this.execute(invocation);
      };
      const priorFormatReject = this.jobsByKey(task.key)
        .filter((j) => j.id !== id && j.state === "failed" && j.reason === "model_result_rejected" &&
          FORMAT_RETRY_REJECTIONS.has(j.rejection ?? ""))
        .at(-1)?.rejection;
      const effectivePrompt = priorFormatReject
        ? `${input.prompt}\n\nFORMAT REPAIR: Your previous reply was rejected (${priorFormatReject}). Return valid JSON only with an exact matching ref, phase, and verbatim substring quote copied directly from the provided task/record text.`
        : input.prompt;
      receipt = await execFn({
        route: task.route, prompt: effectivePrompt, signal: control.signal,
        authorize: (accountHash) => {
          this.host.store.command(this.host.bus, (tx) => {
            const job = this.running(id, task);
            requireThat(!job.model?.accountHash && accountHash && !control.signal.aborted, "model_invocation_denied");
            requireThat(!this.busy(task.mode, immediate, task.refs), "foreground");
            this.live(job.model!);
            const updatedJob: Job = { ...job, model: { ...job.model!, accountHash } };
            this.save(tx, updatedJob);
            this.admissionHook?.onModelAuthorized?.(tx, updatedJob);
          });
        },
      });
    } catch (error) {
      ({ authRevocationCode, failure } = this.classifyInvokeError(error));
    }

    try {
      if (this.closed) return;
      this.host.store.command(this.host.bus, (tx) => {
        const current = this.running(id, task);
        const model = current.model!;
        requireThat(receipt && !control.signal.aborted && this.matches(model, receipt), "model_receipt_mismatch");
        const step = this.live(model);
        if (step.originals) originals!.requireComplete(step.originals);
        const meta = this.metadata(receipt, started);
        const readRefs = step.originals && originals
          ? originals.evidence(step.originals).filter((e) => e.coverage === "complete").map((e) => e.ref)
          : undefined;
        step.accept(
          receipt.text,
          tx,
          originals?.projections,
          { durationMs: meta.durationMs, usage: receipt.usage, ...(readRefs ? { readRefs } : {}) },
        );
        this.save(
          tx,
          {
            ...current,
            cursor: 1,
            state: "finished",
            model: { ...model, charge: receipt.usage ? "recorded" : "unknown", receipt: meta },
          },
        );
      });
      // release-check: Calibration `routeOverride` runs must never mutate primary route fallback health counters.
      if (!task.routeOverride) {
        this.fallback.recordSuccess(`learning:${task.role}`);
      }
    } catch (error) {
      const rejection = error instanceof z.ZodError ? "schema_" + error.issues[0]?.code
        : error instanceof SyntaxError ? "invalid_json"
        : error instanceof Rejected && /^[a-z_]{1,80}$/.test(error.message) ? error.message : undefined;
      let failedOutcome: { role: Role; primary: FallbackRoute; reason: string; settled: ModelTask } | undefined;
      try {
        if (!this.closed) {
          this.host.store.command(this.host.bus, (tx) => {
            const current = this.tasks.get(id);
            if (current?.state !== "running" || current.model?.lease?.id !== task.lease?.id) return;
            const settled = this.settledModel(current.model!, receipt, started);
            const commitAuthCode = error instanceof Rejected && AUTH_REVOCATION_CODES.has(error.message)
              ? error.message
              : authRevocationCode;
            if (commitAuthCode) {
              this.save(
                tx,
                {
                  ...current,
                  state: "cancelled",
                  reason: commitAuthCode === "capture_disabled" ? "capture_disabled" : "authorization_changed",
                  rejection: commitAuthCode,
                  model: settled,
                },
              );
              return;
            }
            const reason = control.signal.aborted ? "model_timeout" : receipt ? "model_result_rejected" : failure;
            this.save(tx, { ...current, state: "failed", reason, rejection, model: settled });
            failedOutcome = { role: current.model!.role, primary: current.model!.route, reason, settled };
          });
        }
      } catch (err) { this.recordDiag("settle_failed", err); }
      if (failedOutcome && !task.routeOverride && !this.closed) {
        try {
          const primaryRoute = this.policy.models?.bindings[failedOutcome.role] ?? failedOutcome.primary;
          const decision = this.fallback.recordFailure(`learning:${failedOutcome.role}`, {
            primary: primaryRoute,
            fallback: this.alternateFallbackRoute(failedOutcome.role, primaryRoute),
            trouble: this.fallbackTroubleOf(failedOutcome.reason, failedOutcome.settled),
          });
          if (!decision.autoReplayAllowed) {
            this.recordDiag("fallback_auto_replay_blocked", `${failedOutcome.role}:${failedOutcome.reason}`);
          }
        } catch (err) { this.recordDiag("fallback_record", err); }
      }
    } finally {
      const flight = this.inFlights.get(lane);
      if (flight?.id === id) {
        if (flight.timer) clearTimeout(flight.timer);
        for (const childCtrl of flight.childProbes.values()) childCtrl.abort();
        this.inFlights.delete(lane);
      }
      if (this.autoDrain && !this.closed) queueMicrotask(() => { if (!this.closed) this.tick(); });
    }
  }

  close() {
    this.closed = true;
    this.unsubscribeJobsIndex?.();
    this.unsubscribeJobsIndex = undefined;
    this.unsubscribeForeground?.();
    this.unsubscribeForeground = undefined;
    for (const flight of this.inFlights.values()) {
      if (flight.timer) clearTimeout(flight.timer);
      flight.control.abort();
      for (const childCtrl of flight.childProbes.values()) childCtrl.abort();
    }
    this.inFlights.clear();
  }

  private chargeStep(tx: UnitOfWork, date: string) {
    const used = (this.budget.get(date) ?? 0) + 1;
    requireThat(used <= this.policy.dailySteps, "budget_exhausted");
    this.host.store.putRecord(tx, "learning.budget", date, used);
    put(tx, this.budget, date, used);
  }

  tick() {
    if (this.closed) return;
    for (const job of this.tasks.values()) {
      if (job.state !== "running" || !job.model) continue;
      let reason: string | undefined;
      if (job.purpose === "learning_probe" && job.model.parentJobId) {
        const parent = this.tasks.get(job.model.parentJobId);
        const parentFlight = this.findInFlight(job.model.parentJobId);
        const parentAlive = Boolean(parent?.state === "running" && parent.model &&
          parentFlight?.childProbes.has(job.id));
        reason = !parentAlive
          ? "interrupted"
          : Date.now() >= (job.model.lease?.until ?? 0)
            ? "model_timeout"
            : !this.valid(parent!.model!) ? "authorization_changed" : undefined;
      }
      else {
        reason = !this.findInFlight(job.id)
          ? "interrupted"
          : Date.now() >= (job.model.lease?.until ?? 0)
            ? "model_timeout"
            : !this.valid(job.model) ? "authorization_changed" : undefined;
      }
      if (reason) this.host.store.command(this.host.bus, (tx) => this.cancel(tx, job, reason!));
    }

    const jobs = [...this.tasks.values()]
      .filter((j) => j.state === "queued" && (j.model || this.runners.has(j.mode)))
      .sort((
        a,
        b,
      ) => Number(!!b.immediate) - Number(!!a.immediate) || priority[a.mode] - priority[b.mode] ||
        a.createdAt.localeCompare(b.createdAt));
    const job = jobs.find((j) => {
      if (j.model) {
        if (this.inFlights.has(this.laneOf(j.mode)) || (j.model.notBefore ?? 0) > Date.now()) return false;
        return !this.valid(j.model) || (!this.constraint(j.mode, !!j.immediate, j.refs) && this.capacity(j.model));
      }
      const runner = this.runners.get(j.mode);
      return Boolean(runner &&
        (!this.enabled(j.mode) || !runner.valid(j) || !this.constraint(j.mode, !!j.immediate, j.refs)));
    });
    if (!job) return;
    if (job.model) {
      if (!this.valid(job.model))
        this.host.store.command(this.host.bus, (tx) => this.cancel(tx, job, "authorization_changed"));
      else if (!this.constraint(job.mode, !!job.immediate, job.refs) && this.capacity(job.model))
        this.reserve(job, job.model);
      return;
    }
    const runner = this.runners.get(job.mode);
    if (!runner) return;
    const admission = decide({
      module: this.enabled(job.mode),
      supported: job.provider === "local-deterministic",
      authorized: runner.valid(job),
      waiting: this.constraint(job.mode, !!job.immediate, job.refs),
    });
    if (admission.kind === "hold") return;
    if (admission.kind === "deny") {
      this.host.store.command(this.host.bus, (tx) => this.cancel(tx, job, admission.reason));
      return;
    }
    try {
      this.host.store.command(this.host.bus, (tx) => {
        this.chargeStep(tx, day());
        runner.step(job, tx);
        const cursor = job.cursor + 1;
        this.save(tx, { ...job, cursor, state: cursor >= job.steps ? "finished" : "queued" });
      });
    } catch (err) {
      this.recordDiag("deterministic_step", err);
      this.host.store.command(
        this.host.bus,
        (tx) => this.save(tx, { ...job, state: "failed", reason: "checkpoint_rejected" }),
      );
    }
  }
}
