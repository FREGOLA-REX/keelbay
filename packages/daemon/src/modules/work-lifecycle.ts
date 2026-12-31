import type { WorkServices } from "./work-runtime.js";
import { requireBoundary, reviewBlock } from "./work-boundary.js";
import { hashOf } from "./publications.js";
import { returnRef } from "./work-dispatch.js";
import { answerDispatchedForCurrentSteps, answerRef, currentQuestion, waitingForUser } from "./work-clarification.js";
import {
  deliveryNotificationKey,
  deriveCurrentRevisionDelivery,
  type DerivedDelivery,
  type WorkNotificationRecord,
} from "./work-delivery.js";
import { contractVersion, recordChecks } from "./verifier.js";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { isTraceLimit, put, type UnitOfWork, type Delivery } from "@keelbay/core";
import { requireThat } from "./host.js";
import { active, type Attempt, effectiveCompletionPolicy, type Step, type Work } from "./model.js";
import { MAX_ATTEMPTS, now } from "./work-runtime.js";
import type { WorkAccess } from "./work-access.js";

export class WorkLifecycle {
  constructor(
    private readonly services: Pick<
      WorkServices,
      "host" | "history" | "inputs" | "releases" | "publications" | "records" | "questions" | "deliveries" | "dispatch" | "acceptance" | "notifications"
    >,
    private readonly access: WorkAccess,
  ) {}

  private deriveDelivery(w: Work): DerivedDelivery {
    const steps = w.steps.map((step) => {
      const releases = this.services.releases.inspect(w, step);
      const attempt = active(w, step);
      const status = this.access.stepState(w, step, releases);
      const delivery = attempt ? this.access.delivery(attempt) : undefined;
      const reason = status === "held" ? delivery?.reason : undefined;
      return {
        step,
        attempt,
        status,
        limit: isTraceLimit(reason) ? reason : undefined,
        verification: this.access.verification(w, step),
        delivery,
      };
    });
    const waiting = !!waitingForUser(w, this.services.host);
    return deriveCurrentRevisionDelivery(w, {
      steps,
      rules: this.access.rules(w),
      waitingForUser: waiting,
      canClarify: waiting ? this.access.canClarify(w, steps) : false,
      effectiveAccepted:
        steps.length > 0 && steps.every((s) => s.status === "delivered") && !!this.services.acceptance.adopted(w),
      reviewBlocked: Boolean(reviewBlock(this.services.host, w, this.access.rules(w))),
      needsRelease: (s) => this.access.needsRelease(w, s),
    });
  }

  isDelivered(w: Work): boolean {
    return this.deriveDelivery(w).state === "delivered";
  }

  private needsDeliveryNotification(w: Work): boolean {
    if (effectiveCompletionPolicy(w) !== "delivery") return false;
    const derived = this.deriveDelivery(w);
    if (derived.state !== "delivered" || !derived.deliveryId) return false;
    const key = deliveryNotificationKey("user", derived.deliveryId, "work_delivered");
    return !this.services.notifications.has(key);
  }

  begin(w: Work, s: Step, automatic: boolean, release?: { actor: string; digest?: string; reason?: string }) {
    requireThat(
      !s.current && !s.retained && !s.recheck && !this.services.acceptance.sealed(w) && w.control === "active",
      "attempt_conflict",
    );
    requireBoundary(this.services.host, w, this.access.rules(w));
    requireThat(w.attempts.length < MAX_ATTEMPTS, "attempt_budget_exhausted", 429);
    requireThat(this.access.authorized(w, s, automatic), "purpose_denied", 403);
    this.access.requireAssignable(w, s);
    const inputs = this.access.ready(w, s);
    requireThat(inputs, "missing_input", 422);
    if (this.access.needsRelease(w, s)) {
      requireThat(
        !automatic && release?.actor === "user" && release.reason && release.digest === this.access.releaseKey(w, s, inputs),
        "owner_release_required",
        403,
      );
      requireThat(!this.services.host.bus.roomState.get(w.roomId)?.paused, "room_paused");
      this.services.inputs.requireApprovalReads(w, inputs);
    }
    const attempt: Attempt = {
      id: randomUUID(),
      stepId: s.id,
      stepRevision: s.revision,
      revision: w.revision,
      createdAt: now(),
      assignee: s.assignee,
      agentPin: this.services.host.agentPin(s.assignee.sessionId),
      automatic,
      contractVersion: contractVersion(s, this.access.rules(w), w),
      inputs,
    };
    if (s.approveResult) {
      attempt.approveResult = true;
      delete s.approveResult;
    }
    if (this.access.needsRelease(w, s))
      attempt.clearance = { actor: "user", at: now(), digest: release!.digest!, reason: release!.reason! };
    s.current = attempt.id;
    w.attempts.push(attempt);
    return attempt.id;
  }

  // Suspend downstream attempts while their upstream result is unsettled.
  // Retain only witnessed local bindings. A pure sequencing dependency or
  // an external release cannot be justified by equal bytes.
  // Note (W11-DEFECT-03 verified intentional per publications.test.ts:1248):
  // `s.recheck` is intentionally preserved as an explicit owner `confirm_recheck`
  // gate (`work-tools.ts:290-292`) that never reinstates stale outputs and forces a
  // fresh attempt bound strictly to current upstream inputs once confirmed.
  suspend(w: Work, s: Step) {
    // A still-pending authorization must not move to revised inputs.
    delete s.approveResult;
    const a = active(w, s);
    const rules = this.access.rules(w);
    const links = rules?.inputs(w, s) ?? [];
    if (
      a &&
      a.contractVersion &&
      s.effect === "local" &&
      a.review?.verdict !== "reject" &&
      links.length &&
      rules?.dependencies(w, s).every((d) => links.some((l) => l.stepId === d))
    )
      s.retained = a.id;
    s.current = undefined;
  }

  private reconcile(w: Work): boolean {
    const rules = this.access.rules(w);
    // W11-DEFECT-06: Never reconcile or mutate sealed / non-active works.
    if (!rules || w.control !== "active" || this.services.acceptance.sealed(w)) return false;
    let anyChanged = false;
    // Topological order is not required of a submitted plan.
    for (let left = w.steps.length; left > 0; left--) {
      let progress = false;
      for (const s of w.steps) {
        if (!s.retained) continue;
        const next = this.access.ready(w, s);
        if (!next) continue;
        const a = w.attempts.find((a) => a.id === s.retained)!;
        const before = a.inputs;
        const sameSource =
          this.services.host.current(w.roomId, a.assignee) &&
          isDeepStrictEqual(a.assignee, s.assignee) &&
          (!a.automatic ||
            this.access.canAutoDispatch(w) ||
            !!a.items ||
            this.access.wasSent(a));
        const sameRefs =
          (!a.changeRequests?.length && !rules.exactInputRefs?.(s)) || before.every((i, k) => i.ref === next[k]?.ref);
        const sameContent =
          before.length === next.length &&
          before.every((i, k) => i.name === next[k]!.name && hashOf(i) === hashOf(next[k]!) && i.kind === next[k]!.kind);
        const sameContext = before.every(
          (i, k) =>
            i.ref === next[k]?.ref ||
            (i.manifest && i.effectiveContextHash && i.effectiveContextHash === next[k]?.effectiveContextHash),
        );
        const sameContract = a.contractVersion === contractVersion(s, rules, w);
        const state =
          !sameSource || !sameRefs || !sameContent ? "stale" : sameContext && sameContract ? "valid" : "needs_recheck";
        const reason = !sameSource
          ? "identity_changed"
          : !sameRefs
            ? "reference_changed"
            : !sameContent
              ? "content_changed"
              : !sameContext
                ? "context_changed"
                : !sameContract
                  ? "contract_changed"
                  : "equivalent_version";
        (w.reuse ??= []).push({
          at: now(),
          attemptId: a.id,
          revision: w.revision,
          stepRevision: s.revision,
          previous: before.map((i) => i.ref),
          current: next.map((i) => i.ref),
          state,
          reason,
        });
        delete s.retained;
        if (state === "valid") s.current = a.id;
        if (state === "needs_recheck") s.recheck = a.id;
        progress = true;
        anyChanged = true;
      }
      if (!progress) return anyChanged;
    }
    return anyChanged;
  }

  // W11-DEFECT-04 + CHIEF-V14-MICRO-01: Single helper scanning `[step.current, step.retained, step.recheck]`
  // for confirmed prior-epoch `headless_resume` attempts across active & paused works.
  private disconnectedAttemptIds(w: Work): string[] {
    const out: string[] = [];
    const seen = new Set<string>();
    for (const step of w.steps) {
      for (const aid of [step.current, step.retained, step.recheck]) {
        if (!aid || seen.has(aid)) continue;
        seen.add(aid);
        const a = w.attempts.find((x) => x.id === aid);
        if (a && this.disconnected(a)) out.push(aid);
      }
    }
    return out;
  }

  private markDisconnected(w: Work): boolean {
    const lost = this.disconnectedAttemptIds(w);
    if (!lost.length) return false;
    const lostSet = new Set(lost);
    const ts = now();
    for (const a of w.attempts) {
      if (lostSet.has(a.id)) a.turnEnded = { at: ts, outcome: "connection_lost" };
    }
    return true;
  }

  /** A rule only selects eligible steps. One synchronous writer owns manual and automatic attempts. */
  advance(w: Work, tx?: UnitOfWork): boolean {
    if (waitingForUser(w, this.services.host)) return false;
    // W11-DEFECT-04: Also detect disconnected prior-epoch attempts when resuming or advancing an active work.
    if (w.control === "active" && !this.services.acceptance.sealed(w)) {
      this.markDisconnected(w);
    }
    const settled: Attempt[] = [];
    // W11-DEFECT-05: Run settlement and reconcile() to a bounded fixpoint so any
    // `s.retained` attempt reinstated with a settleable `pendingResult` settles immediately.
    for (let pass = 0; pass <= w.steps.length; pass += 1) {
      let progress = false;
      for (const step of w.steps) {
        const a = active(w, step);
        if (!a?.pendingResult || !this.canSettle(w, step, a)) continue;
        a.items = a.pendingResult.items;
        a.submittedAt = a.pendingResult.at;
        delete a.pendingResult;
        settled.push(a);
        progress = true;
      }
      if (this.reconcile(w)) progress = true;
      if (!progress) break;
    }
    recordChecks(w, this.access.rules(w), (step, link) => this.services.releases.input(w, step, link)?.item);
    const derived = this.deriveDelivery(w);
    if (derived.state === "delivered" && derived.deliveryId) {
      for (const a of settled) delete a.notifyOwner;
      for (const s of w.steps) {
        const a = active(w, s);
        if (a?.notifyOwner) delete a.notifyOwner;
      }
      const key = deliveryNotificationKey("user", derived.deliveryId, "work_delivered");
      if (tx && !this.services.notifications.has(key)) {
        const createdAt = now();
        const rec: WorkNotificationRecord = {
          key,
          recipient: "user",
          workId: w.workId,
          roomId: w.roomId,
          revision: w.revision,
          deliveryId: derived.deliveryId,
          eventType: "work_delivered",
          createdAt,
        };
        this.services.host.store.putRecord(tx, "work.notifications", key, rec);
        put(tx, this.services.notifications, key, rec);
        this.services.host.bus.moduleChanged("work_notifications", key, w.roomId);
        w.log.push({ actor: "system", action: "deliver", at: createdAt, revision: w.revision, reason: derived.deliveryId });
        return true;
      }
      return false;
    }
    // A repair can reinstate the last completed downstream result, or
    // leave a consumer waiting for recheck. Decide after reconciliation,
    // using the new attempt as the durable cause of the return.
    if (settled.length && w.owner !== "user" && this.shouldReturn(w, settled, derived)) settled.at(-1)!.notifyOwner = true;
    if (
      this.services.acceptance.sealed(w) ||
      w.control !== "active" ||
      !this.access.canAutoDispatch(w) ||
      this.services.host.bus.roomState.get(w.roomId)?.paused
    )
      return false;
    for (const s of w.steps) {
      if (w.attempts.length < MAX_ATTEMPTS && this.access.automaticReady(w, s)) this.begin(w, s, true);
    }
    return false;
  }

  private shouldReturn(w: Work, settled: Attempt[], derived: DerivedDelivery) {
    if (derived.state === "delivered") return false;
    if (effectiveCompletionPolicy(w) === "owner_acceptance" && derived.allStepsDelivered) return false;
    const rules = this.access.rules(w);
    if (!rules || !this.access.canAutoDispatch(w) || derived.allStepsDelivered)
      return true;
    const affected = rules.dependents(w, new Set(settled.map((a) => a.stepId)));
    return w.steps.some((s) => {
      if (!affected.has(s.id)) return false;
      const status = this.access.stepState(w, s);
      if (status === "awaiting_review" || status === "needs_recheck" || status === "awaiting_submission") return true;
      if (status !== "verification_blocked") return false;
      return this.access.verification(w, s).some((v) => !v.needsAttestation && v.outcome !== "passed");
    });
  }

  save(tx: UnitOfWork, w: Work) {
    const previous = this.services.records.get(w.workId);
    this.services.host.store.putRecord(tx, "work", w.workId, w);
    this.services.history.track(w, previous, tx);
    put(tx, this.services.records, w.workId, w);
    this.services.questions.track(w, tx);
    this.services.deliveries.track(w, tx, Boolean(this.services.acceptance.sealed(w)));
    this.services.host.bus.moduleChanged("work", w.workId, w.roomId);
  }

  private canSettle(w: Work, step: Step, a: Attempt) {
    const d = this.access.delivery(a);
    return !!(
      w.control === "active" &&
      !this.services.acceptance.sealed(w) &&
      !this.services.host.bus.roomState.get(w.roomId)?.paused &&
      a.pendingResult &&
      d &&
      d.state === "submitted" &&
      d.id === a.pendingResult.deliveryId &&
      d.submissionId === a.pendingResult.submissionId &&
      d.recipientSessionId === a.assignee.sessionId &&
      (d.bindingEpoch ?? 1) === a.assignee.epoch &&
      this.access.authorizedForAttempt(w, step, a) &&
      this.access.isValid(w, step, a)
    );
  }

  // The committed attempt itself is the outbox intent. The communication module alone tracks transport.
  pending(w: Work, a: Attempt, forAdmit = false) {
    const s = w.steps.find((s) => s.current === a.id);
    const transport = this.access.delivery(a)?.state;
    if (transport === "uncertain") return false;
    if (!forAdmit && (transport === "submitted" || transport === "dispatching")) return false;
    const alreadySubmitted = forAdmit && (transport === "submitted" || transport === "dispatching");
    return (
      !!s &&
      !a.items &&
      !a.pendingResult &&
      w.control === "active" &&
      !this.services.acceptance.sealed(w) &&
      (alreadySubmitted ? this.access.authorizedForAttempt(w, s, a) : this.access.authorized(w, s, a.automatic)) &&
      !this.access.assignmentBlock(w, s) &&
      this.access.isValid(w, s, a) &&
      !this.services.host.bus.roomState.get(w.roomId)?.paused
    );
  }

  // Re-open the immutable source after leaving T2 and before invoking the
  // provider. A queued worker cannot start with a missing or corrupted file.
  preflight(ref: string) {
    if (ref.startsWith("receipt_")) return true;
    for (const work of this.services.records.values()) {
      const attempt = work.attempts.find((a) => a.id === ref);
      if (!attempt) continue;
      try {
        this.services.publications.verifyInputs(attempt.inputs);
        return true;
      } catch (err) {
        console.error("[keelbay] work preflight failed", ref, err instanceof Error ? err.message : String(err));
        return false;
      }
    }
    return false;
  }

  admit(ref: string, delivery: Delivery, purpose: "send" | "history") {
    for (const w of this.services.records.values()) {
      if (ref.startsWith("receipt_")) {
        if (ref.startsWith("receipt_answer_")) {
          const q = currentQuestion(w, this.services.host);
          if (q?.answer && answerRef(q) === ref)
            return (
              delivery.recipientSessionId === w.owner &&
              (purpose === "history" ? this.access.canClarify(w) : this.access.canResume(w))
            );
          continue;
        }
        const missing = ref.startsWith("receipt_missing_");
        const result = w.attempts.find((a) => returnRef(a, missing) === ref);
        if (result)
          return (
            delivery.recipientSessionId === w.owner &&
            (purpose === "history"
              ? this.access.owns(w.owner, w) &&
                w.control !== "cancelled" &&
                w.steps.some((s) => s.current === result.id && this.access.isValid(w, s, result))
              : this.canNotify(w, result, missing))
          );
        continue;
      }
      const a = w.attempts.find((a) => a.id === ref);
      if (a)
        return (
          a.assignee.sessionId === delivery.recipientSessionId &&
          (delivery.bindingEpoch ?? 1) === a.assignee.epoch &&
          (purpose === "history"
            ? w.control === "active" &&
              w.steps.some(
                (s) => s.current === a.id && this.access.authorizedForAttempt(w, s, a) && this.access.isValid(w, s, a),
              )
            : delivery.state !== "uncertain" && !!this.pending(w, a, true))
        );
    }
    return false;
  }

  canNotify(w: Work, a: Attempt, missing: boolean) {
    if (w.owner === "user" || currentQuestion(w, this.services.host)) return false;
    if (missing) {
      if (!a.turnEnded || a.items || a.pendingResult || this.access.delivery(a)?.state !== "submitted") return false;
    } else {
      if (!a.items || !a.notifyOwner || answerDispatchedForCurrentSteps(w, this.services.host)) return false;
      const derived = this.deriveDelivery(w);
      if (derived.state === "delivered") return false;
      if (effectiveCompletionPolicy(w) === "owner_acceptance" && derived.allStepsDelivered) return false;
    }
    return (
      this.access.hasCapability(w, "delegate") &&
      w.control === "active" &&
      !this.services.acceptance.sealed(w) &&
      (!w.rule || !!this.access.rules(w)) &&
      w.steps.some((s) => s.current === a.id && this.access.isValid(w, s, a)) &&
      !this.services.host.bus.roomState.get(w.roomId)?.paused
    );
  }

  // A native turn ending only closes that invocation. Neither a normal chat
  // answer nor an MCP approval failure can settle the corresponding Work.
  turnEnded(ref: string, submissionId: string, outcome: NonNullable<Attempt["turnEnded"]>["outcome"] = "no_result") {
    for (const existing of this.services.records.values()) {
      const a = existing.attempts.find((a) => a.id === ref);
      if (!a) continue;
      // W11-DEFECT-06: Never mutate non-active (cancelled/paused) or already-sealed works on late subprocess exit.
      if (
        existing.control !== "active" ||
        this.services.acceptance.sealed(existing) ||
        a.items ||
        a.turnEnded ||
        a.pendingResult ||
        this.access.delivery(a)?.submissionId !== submissionId
      )
        return;
      const w = structuredClone(existing);
      const result = w.attempts.find((a) => a.id === ref)!;
      result.turnEnded = { at: now(), outcome };
      const pending = this.services.host.store.command(this.services.host.bus, (tx) => {
        this.save(tx, w);
        return this.services.dispatch.stage(tx, w);
      });
      // A lost wake is harmless. recover() reads the committed intent.
      if (pending.length)
        void this.services.host.bus.flushPending(pending).catch((err) => {
          console.error("[keelbay] work turnEnded flushPending deferred", ref, err instanceof Error ? err.message : String(err));
        });
      return;
    }
  }

  // A replacement writer cannot inherit a live MCP turn. Only confirmed
  // assignments qualify, and a result awaiting transport proof wins first.
  private disconnected(a: Attempt) {
    if (a.items || a.turnEnded || a.pendingResult) return false;
    const d = this.access.delivery(a);
    if (d?.state !== "submitted" || d.channel !== "headless_resume" || !d.submissionId) return false;
    const { store } = this.services.host;
    const prior = store.submissions.history(d.id).find((s) => s.id === d.submissionId);
    return prior?.state === "confirmed" && prior.writer !== store.writerEpoch;
  }

  async recover() {
    const { bus, store } = this.services.host;
    // W12-DEFECT-01: Snapshot only `workId`s outside the async loop and re-read live `Work`
    // records both per iteration and inside `store.command` so an `await bus.flushPending()`
    // yield can never overwrite a concurrent user `pause`/`cancel`/`accept` with a stale copy.
    const workIds = [...this.services.records.keys()];
    for (const workId of workIds) {
      if (store.isClosed) return;
      const old = this.services.records.get(workId);
      if (!old || this.services.acceptance.sealed(old) || old.control === "cancelled") continue;
      try {
        // W11-DEFECT-04 + CHIEF-V14-MICRO-01: Detect disconnected prior-epoch attempts across
        // `[step.current, step.retained, step.recheck]` for BOTH active AND paused works.
        const lost = this.disconnectedAttemptIds(old);
        if (old.control !== "active") {
          if (lost.length) {
            store.command(bus, (tx) => {
              const live = this.services.records.get(workId);
              if (!live || this.services.acceptance.sealed(live) || live.control === "cancelled" || live.control === "active") return;
              const liveLost = this.disconnectedAttemptIds(live);
              if (!liveLost.length) return;
              const w = structuredClone(live);
              for (const a of w.attempts) if (liveLost.includes(a.id)) a.turnEnded = { at: now(), outcome: "connection_lost" };
              this.save(tx, w);
            });
          }
          continue;
        }
        const advance =
          old.steps.some((s) => this.access.automaticReady(old, s)) &&
          old.attempts.length < MAX_ATTEMPTS &&
          this.access.canAutoDispatch(old) &&
          !bus.roomState.get(old.roomId)?.paused;
        const results = old.steps.some((s) => {
          const a = active(old, s);
          return !!a?.pendingResult && this.canSettle(old, s, a);
        });
        // W11-DEFECT-07: Include reconcilable `s.retained` steps in recovery trigger & persist any `reconcile()` mutation.
        const reconcilable = old.steps.some((s) => Boolean(s.retained && this.access.ready(old, s)));
        const needsNotif = this.needsDeliveryNotification(old);
        const ids = this.services.dispatch.ids(old);
        const pending =
          lost.length ||
          results ||
          advance ||
          reconcilable ||
          needsNotif ||
          this.services.dispatch.needsStage(old) ||
          ids.some((id) => !bus.getMessage(id))
            ? store.command(bus, (tx) => {
                const live = this.services.records.get(workId);
                if (!live || this.services.acceptance.sealed(live) || live.control !== "active") return [];
                const liveLost = this.disconnectedAttemptIds(live);
                const liveResults = live.steps.some((s) => {
                  const a = active(live, s);
                  return !!a?.pendingResult && this.canSettle(live, s, a);
                });
                const w = structuredClone(live);
                for (const a of w.attempts) if (liveLost.includes(a.id)) a.turnEnded = { at: now(), outcome: "connection_lost" };
                const notified = this.advance(w, tx);
                if (liveLost.length || liveResults || notified || !isDeepStrictEqual(w, live)) this.save(tx, w);
                return this.services.dispatch.stage(tx, w);
              })
            : ids;
        await bus.flushPending(pending);
      } catch (err) {
        console.error("[keelbay] work recover failed", workId, err instanceof Error ? err.message : String(err));
      }
      // Reopening the workspace gives the remaining work to its new writer.
      if (store.isClosed) return;
    }
  }
}
