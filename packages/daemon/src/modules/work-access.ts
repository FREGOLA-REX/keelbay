import type { WorkServices } from "./work-runtime.js";
import { projectCurrent, reviewBlock } from "./work-boundary.js";
import type { Registry } from "./learning/registry.js";
import { reviewFields } from "./work-review.js";
import { hasDelimitedInput } from "./work-open.js";
import { nativeConsent } from "./work-native-consent.js";
import { workAuthority } from "./work-grant.js";
import type { Message, Session } from "@keelbay/core";
import { digest } from "./publications.js";
import { messageId } from "./work-dispatch.js";
import { returnedEvidence } from "./work-clarification.js";
import { requiresUpload } from "./work-outputs.js";
import { checksFor, contractVersion } from "./verifier.js";
import { isDeepStrictEqual } from "node:util";
import { type SupplyScope, Rejected, requireThat } from "./host.js";
import { planAutoDispatchOrigin } from "./plan.js";
import {
  active,
  type Attempt,
  attemptsForRevision,
  delivered,
  effectiveCompletionPolicy,
  type Evidence,
  revisionFor,
  type Rules,
  type Revision,
  type Step,
  stepOf,
  submit,
  type Work,
} from "./model.js";

export class WorkAccess {
  constructor(
    private readonly services: Pick<
      WorkServices,
      "host" | "history" | "inputs" | "releases" | "publications" | "records" | "acceptance"
    >,
  ) {}

  rules(w: Work) {
    if (!w.rule) return;
    const rules = this.services.host.service<Rules>(w.rule.module);
    return rules?.versions.includes(w.rule.version) ? rules : undefined;
  }

  nativeConsent(session: Session, message: Message, assignment?: string) {
    return nativeConsent(this.services, session, message, assignment);
  }

  hasCapability(w: Work, cap: "delegate" | "auto" | "accept"): boolean {
    return workAuthority(this.services.host, w)[cap];
  }

  hasPresetRetiredDelegate(w: Work): boolean {
    const rights = workAuthority(this.services.host, w);
    return rights.historical && !rights.delegate;
  }

  hasHistoricalCoordinatorSupport(w: Work): boolean {
    return workAuthority(this.services.host, w).historical;
  }

  canAutoDispatch(w: Work): boolean {
    const rules = this.rules(w);
    if (!rules?.automatic(w)) return false;
    if (w.rule?.module === "plan") {
      const origin = planAutoDispatchOrigin(w);
      if (origin.source === "room_default" && !this.services.host.isRoomAutoPresetActive(w.roomId, origin.presetId)) {
        return false;
      }
    }
    if (w.owner !== "user" && !this.hasCapability(w, "auto")) return false;
    return true;
  }

  canProxyAccept(w: Work): boolean {
    return (
      w.owner !== "user" &&
      effectiveCompletionPolicy(w) === "legacy" &&
      this.hasCapability(w, "accept")
    );
  }

  wasSent(a: Attempt): boolean {
    return Boolean(this.delivery(a)?.submissionId);
  }

  // Credit a decision to the binding that made it. Historical rows
  // without an epoch must never be backfilled from today's registration.
  author(actor: string) {
    return actor === "user"
      ? { actor }
      : { actor, actorEpoch: this.services.host.bus.sessions.get(actor)!.bindingEpoch ?? 1 };
  }

  owns(actor: string, w: Work) {
    return actor === "user" || (w.owner === actor && this.hasCapability(w, "delegate"));
  }

  canOpenWorkFile(actor: string, w: Work, a: Attempt, item: Evidence): boolean {
    if (!this.services.publications.available(item)) return false;
    const step = w.steps.find((s) => s.id === a.stepId);
    if (!step || active(w, step)?.id !== a.id) return false;
    if (actor === "user") return w.control !== "cancelled";
    if (!this.canReadWork(actor, w) || !this.canReadAttempt(actor, w, a)) return false;
    const isOutput = a.items?.some((x) => x.ref === item.ref) ?? false;
    if (isOutput && !this.canReadOutputItem(actor, w, a, item)) return false;
    if (!this.services.host.allowedParents(actor, item.resources ?? [], w.roomId)) return false;
    if (this.owns(actor, w)) return w.control !== "cancelled";
    return Boolean(
      step.current === a.id &&
        step.assignee.sessionId === actor &&
        w.control === "active" &&
        this.authorizedForAttempt(w, step, a) &&
        this.isValid(w, step, a) &&
        ["submitted", "uncertain", "dispatching"].includes(this.delivery(a)?.state ?? ""),
    );
  }

  // Room hints describe a possible new assignment, never a live grant or
  // a promise that the host will execute it. Do not disclose private sources.
  assignmentHints(roomId: string, coordinator: string, worker: string) {
    if (worker === coordinator || !this.services.host.grant(roomId, coordinator)?.delegate) return;
    if (
      !this.services.host.member(roomId, worker)?.permissions.includes("write") ||
      !this.canExchange(roomId, coordinator, worker)
    )
      return { workRestricted: true };
    if (this.services.host.codexAccess(roomId, worker)?.enabled === false) return { resultMayPrompt: true };
  }

  // Check both directions before creating an assignment. When dispatching
  // a saved plan, only its actual instructions count on the outbound side.
  // At submission use the exact returned set, including the bound inputs.
  canExchange(
    roomId: string,
    owner: string,
    worker: string,
    instructions = this.services.host.prior(owner),
    response = this.services.host.prior(worker).map(id =>
      this.services.host.workOutputOrigin(id, worker, roomId, new Set([owner]))),
  ) {
    const sources = [...new Set([...instructions, ...response])];
    return (
      this.services.host.allowedParents(worker, sources, roomId) && this.services.host.allowedParents(owner, sources, roomId)
    );
  }

  includeInstructions(w: Work, step: Step, sources: string[]) {
    if (!sources.length) return;
    step.instructionOrigins = [...new Set([...(step.instructionOrigins ?? []), ...sources])];
    requireThat(this.instructionsVisible(w, step), "incompatible_access_choose_another_session", 403);
  }

  feedbackAudience(w: Work, step: Step) {
    const readers = this.recipients(w, step.id);
    readers.add(step.assignee.sessionId);
    return (sources: string[]) =>
      !sources.length || [...readers].every((reader) => this.services.host.allowedParents(reader, sources, w.roomId));
  }

  assignmentBlock(w: Work, s: Step) {
    const worker = s.assignee.sessionId;
    if (!this.canExchange(w.roomId, w.owner, worker, s.instructionOrigins ?? []))
      return "incompatible_access_choose_another_session";
    if (this.services.host.bus.sessions.get(worker)?.nativeResume?.enabled && requiresUpload(s.produces))
      return "upload_unavailable";
  }

  requireAssignable(w: Work, s: Step) {
    const reason = this.assignmentBlock(w, s);
    if (reason) throw new Rejected(403, reason);
  }

  private instructionsVisible(w: Work, s: Step) {
    return (
      !s.instructionOrigins?.length || this.canExchange(w.roomId, w.owner, s.assignee.sessionId, s.instructionOrigins, [])
    );
  }

  canReadInstructions(actor: string, w: Work, revision: Revision) {
    return (
      actor === "user" ||
      revision.steps.every((s) => this.services.host.allowedParents(actor, s.instructionOrigins ?? [], w.roomId))
    );
  }

  assigned(actor: string, w: Work, s: Step) {
    return (
      s.assignee.sessionId === actor &&
      !!s.current &&
      this.services.host.current(w.roomId, s.assignee) &&
      this.instructionsVisible(w, s)
    );
  }

  visible(actor: string, w: Work) {
    return this.owns(actor, w) || w.steps.some((s) => this.assigned(actor, w, s));
  }

  /** Reads retain the worker's own attempts on the original binding. */
  canReadWork(actor: string, w: Work): boolean {
    if (actor === "user") return true;
    if (this.owns(actor, w)) return true;
    return w.attempts.some((a) => this.canReadAttempt(actor, w, a));
  }

  /** A readable revision need not grant every instruction. An older attempt
   * may be readable even when its worker no longer owns the current step. */
  readableSteps(actor: string, w: Work, rev: Revision): Step[] | undefined {
    // W17-DEFECT-01: Align `actor === "user"` explicitly with `canReadWork`/`canReadAttempt`, and
    // for non-owners return all revision steps already authorized via `canReadAttempt` (never
    // re-filtering by `assigned()` which drops historical/cleared steps or returns truthy `[]`).
    if (actor === "user") return rev.steps;
    if (this.owns(actor, w)) return this.canReadInstructions(actor, w, rev) ? rev.steps : undefined;
    const attempts = attemptsForRevision(w, rev).filter((a) => this.canReadAttempt(actor, w, a));
    if (!attempts.length) return;
    const stepIds = new Set(attempts.map((a) => a.stepId));
    const matched = rev.steps.filter((s) => stepIds.has(s.id));
    return matched.length ? matched : undefined;
  }

  canReadAttempt(actor: string, w: Work, a: Attempt): boolean {
    if (actor === "user") return true;
    const rev = revisionFor(w, a.revision);
    if (!rev) return false;
    if (this.owns(actor, w)) return this.canReadInstructions(actor, w, rev);
    if (a.assignee.sessionId !== actor) return false;
    if (!this.services.host.current(w.roomId, a.assignee)) return false;
    const step = rev.steps.find((s) => s.id === a.stepId);
    if (!step) return false;
    if (step.instructionOrigins?.length && !this.services.host.allowedParents(actor, step.instructionOrigins, w.roomId)) {
      return false;
    }
    return true;
  }

  canReadOutputItem(actor: string, w: Work, a: Attempt, item: Evidence): boolean {
    if (actor === "user") return true;
    return this.canReadAttempt(actor, w, a) && this.services.host.allowedParents(actor, item.resources ?? [], w.roomId);
  }

  find(workId: string, actor: string) {
    const w = this.services.records.get(workId);
    requireThat(w && this.visible(actor, w), "unavailable", 404);
    return w;
  }

  checks(w: Work, s: Step) {
    return checksFor(w, s, this.rules(w), false, (step, link) => this.services.releases.input(w, step, link)?.item);
  }

  boundaryCurrent(w: Work, s: Step) {
    if (!projectCurrent(this.services.host, w.roomId, w.project) || reviewBlock(this.services.host, w, this.rules(w)))
      return false;
    if (!s.requiredResources?.length) return true;
    try {
      this.required(this.scope(w, s, active(w, s)));
      return true;
    } catch {
      return false;
    }
  }

  ready(w: Work, s: Step, visited = new Map<string, boolean>()): Evidence[] | undefined {
    if (!this.boundaryCurrent(w, s)) return;
    if (this.rules(w)?.available?.(w) === false) return;
    const bound = w.rule
      ? this.rules(w)?.resolve(w, s, (upstream) => {
          if (!visited.has(upstream.id)) {
            const attempt = active(w, upstream);
            visited.set(upstream.id, !!attempt && this.isValid(w, upstream, attempt, visited));
          }
          return visited.get(upstream.id)!;
        })
      : [];
    if (
      !bound ||
      bound.some(
        (item) =>
          !this.services.publications.available(item) ||
          !this.services.host.allowedParents(s.assignee.sessionId, item.resources ?? [], w.roomId),
      )
    )
      return;
    if (this.checks(w, s).some((v) => v.outcome !== "passed")) return;
    return this.services.inputs.assemble(w, s, bound);
  }

  authorized(w: Work, s: Step, requireAuto: boolean) {
    return (
      this.services.host.has("work") &&
      (!w.rule || !!this.rules(w)) &&
      (!requireAuto || !w.rule || this.canAutoDispatch(w)) &&
      (w.owner === "user" ||
        (this.hasCapability(w, requireAuto ? "auto" : "delegate") &&
          this.services.host.bus.sessions.get(w.owner)?.communicationEnabled)) &&
      this.services.host.current(w.roomId, s.assignee) &&
      this.services.host.bus.runtime.get(s.assignee.sessionId)?.writable &&
      this.services.host.bus.sessions.get(s.assignee.sessionId)?.communicationEnabled
    );
  }

  authorizedForAttempt(w: Work, s: Step, a: Attempt) {
    if (!this.wasSent(a)) return this.authorized(w, s, a.automatic);
    return (
      this.services.host.has("work") &&
      (!w.rule || !!this.rules(w)) &&
      (w.owner === "user" ||
        (this.hasCapability(w, "delegate")
          ? !!this.services.host.bus.sessions.get(w.owner)?.communicationEnabled
          : this.hasPresetRetiredDelegate(w))) &&
      this.services.host.current(w.roomId, s.assignee) &&
      !!this.services.host.bus.runtime.get(s.assignee.sessionId)?.writable &&
      !!this.services.host.bus.sessions.get(s.assignee.sessionId)?.communicationEnabled
    );
  }

  /** A consumer with external or unspecified effects needs an independent human
   * release. The same predicate applies to plan advancement, manual start, T2,
   * recovery and adoption. A producer's review cannot substitute for it. */
  needsRelease(w: Work, s: Step) {
    return (
      s.effect !== "local" &&
      (!!w.rule || !!s.effect || w.owner !== "user" || (w.completionPolicy !== undefined && w.completionPolicy !== "legacy"))
    );
  }

  releaseKey(w: Work, s: Step, inputs: Evidence[]) {
    const predecessors =
      this.rules(w)
        ?.dependencies(w, s)
        .map((id) => [id, stepOf(w, id).current]) ?? [];
    return digest([w.workId, w.revision, s.id, s.revision, s.assignee, s.effect ?? "unknown", predecessors, inputs]);
  }

  automaticReady(w: Work, s: Step) {
    return (
      !s.current &&
      !s.retained &&
      !s.recheck &&
      !this.needsRelease(w, s) &&
      this.canAutoDispatch(w) &&
      this.authorized(w, s, true) &&
      !this.assignmentBlock(w, s) &&
      !!this.ready(w, s)
    );
  }

  isValid(w: Work, s: Step, a: Attempt, visited = new Map<string, boolean>()): boolean {
    return (
      (a.stepRevision === s.revision ||
        w.reuse?.some((r) => r.state === "valid" && r.attemptId === a.id && r.stepRevision === s.revision) === true) &&
      (!this.needsRelease(w, s) ||
        (a.clearance?.actor === "user" && a.clearance.digest === this.releaseKey(w, s, a.inputs))) &&
      this.services.host.current(w.roomId, s.assignee) &&
      this.instructionsVisible(w, s) &&
      (a.items ?? a.pendingResult?.items ?? []).every(
        (i) =>
          this.services.publications.available(i) &&
          this.services.host.allowedParents(s.assignee.sessionId, i.resources ?? [], w.roomId) &&
          (w.owner === "user" ||
            this.hasPresetRetiredDelegate(w) ||
            this.services.host.allowedParents(w.owner, i.resources ?? [], w.roomId)),
      ) &&
      this.matches(w, s, a, this.ready(w, s, visited))
    );
  }

  private matches(w: Work, s: Step, a: Attempt, next: Evidence[] | undefined) {
    if (!next || (a.contractVersion && a.contractVersion !== contractVersion(s, this.rules(w), w))) return false;
    if (isDeepStrictEqual(next, a.inputs)) return true;
    // A reviewer can submit a correction *after* an equivalent binding
    // was reinstated. Preserve that proven mapping. Reconcile requires
    // exact references for every future reinstatement of this objection.
    if (this.rules(w)?.exactInputRefs?.(s)) return false;
    const current = next.map((i) => i.ref);
    return !!w.reuse?.some((r) => r.attemptId === a.id && r.state === "valid" && isDeepStrictEqual(r.current, current));
  }

  delivery(a: Attempt) {
    return this.services.host.bus.deliveriesForMessage(messageId(a.id))[0];
  }

  stepState(w: Work, s: Step, releases = this.services.releases.inspect(w, s)) {
    if (!this.boundaryCurrent(w, s)) return "permission_changed";
    if (w.rule && !this.rules(w)) return "module_unavailable";
    if (this.rules(w)?.available?.(w) === false) return "permission_changed";
    if (releases?.blocked) return releases.blocked;
    const a = active(w, s);
    if (a && !this.isValid(w, s, a)) return "stale";
    if (s.recheck) return "needs_recheck";
    if (this.checks(w, s).some((v) => v.outcome !== "passed")) return "verification_blocked";
    if (s.retained) return "waiting";
    if (!this.hasHistoricalCoordinatorSupport(w)) return "permission_changed";
    if (a?.review?.verdict === "reject") return "rejected";
    if (a?.items && checksFor(w, s, this.rules(w), true).some((v) => v.outcome !== "passed")) return "verification_blocked";
    if (a?.items) return delivered(w, s) ? "delivered" : "awaiting_review";
    if (a ? !this.authorizedForAttempt(w, s, a) : !this.authorized(w, s, false)) return "permission_changed";
    // A fresh return-path check belongs at dispatch and actual submission.
    // It must not revoke an already delivered, independent assignment.
    if ((!a || !this.delivery(a)?.submissionId) && this.assignmentBlock(w, s)) return "permission_changed";
    if (!a) {
      if (!this.ready(w, s)) return this.services.inputs.staleMessage(w, s) ? "stale" : "waiting";
      return this.needsRelease(w, s) ? "awaiting_release" : "ready";
    }
    const transport = this.delivery(a)?.state;
    // A transport submission only delivered the assignment to the host.
    // Result submission and acceptance each have their own evidence.
    if (transport === "submitted") return a.turnEnded && !a.pendingResult ? "awaiting_submission" : "assignment_sent";
    return transport ?? "pending";
  }

  // A native credential names one assignment. A session client may handle
  // several different jobs, so it still needs the full submission schema.
  assignmentOmissions(actor: string, id: string) {
    let binding = this.services.history.assignment(actor, id);
    let w = binding && this.services.records.get(binding.workId);
    let step = w?.steps.find((s) => s.current === id);
    let attempt = binding?.attempt;
    if (!w || !step || !attempt) {
      // Fallback for active assigned attempts not yet admitted through native transport history
      // (strictly restricted to active non-cancelled works, unsubmitted active attempts, and current room binding; v1.1.1-check).
      for (const rec of this.services.records.values()) {
        if (rec.control === "cancelled") continue;
        const s = rec.steps.find(
          (st) => st.current === id && st.assignee.sessionId === actor && this.services.host.current(rec.roomId, st.assignee),
        );
        const a = s ? rec.attempts.find((att) => att.id === id) : undefined;
        if (s && a && !a.items && !a.pendingResult) {
          w = rec;
          step = s;
          attempt = a;
          break;
        }
      }
    }
    if (
      !w ||
      !step ||
      !attempt ||
      w.control !== "active" ||
      step.assignee.sessionId !== actor ||
      attempt.assignee.sessionId !== actor ||
      !this.services.host.current(w.roomId, step.assignee) ||
      !this.services.host.current(w.roomId, attempt.assignee) ||
      !this.instructionsVisible(w, step)
    )
      return;
    const { candidates, changes, gap } = reviewFields(this.rules(w), w, step, attempt);
    const omitted: (keyof typeof submit.shape)[] = [];
    if (!candidates) omitted.push("candidateReviews");
    if (!changes) omitted.push("changeRequests");
    if (!gap) omitted.push("reviewGap");
    if (!changes && !gap) omitted.push("attestations");
    if (step.reviewMode !== "blind") omitted.push("blindDigest");
    if (!attempt.inputs.length) omitted.push("consumed");
    // supply-check: Also omit non-applicable optional fields on keelbay_work_open & keelbay_work_get
    // for scoped single-step workers (keeps worker MCP schema within 6-9 KiB).
    const openOmitted: string[] = [];
    if (!hasDelimitedInput(attempt.inputs)) openOmitted.push("table");
    return {
      keelbay_work_submit: omitted,
      ...(openOmitted.length ? { keelbay_work_open: openOmitted } : {}),
      keelbay_work_get: ["includeHistory", "historyOffset", "historyLimit"],
    };
  }

  resultResources(w: Work, step: Step, inputs: Evidence[], attempt?: Attempt) {
    const actor = step.assignee.sessionId;
    const recipients = this.recipients(w, step.id);
    return [
      ...new Set([
        ...this.services.host.prior(actor).map(id =>
          this.services.host.workOutputOrigin(id, actor, w.roomId, recipients)),
        ...(attempt ? this.services.history.resources(attempt) : []),
        ...(step.instructionOrigins ?? []),
        ...inputs.flatMap((i) => i.resources ?? []),
      ]),
    ].sort();
  }

  // Guidance propagates with the result through input bindings. Omit optional
  // material before mounting it if it would strand a downstream reader.
  // A sequencing constraint alone does not transfer the output.
  recipients(w: Work, stepId: string) {
    const readers = new Set([w.owner]);
    const rules = this.rules(w);
    if (rules) {
      const flow = new Set([stepId]);
      for (const from of flow)
        for (const s of w.steps) {
          if (flow.has(s.id) || !rules.inputs(w, s).some((i) => i.stepId === from)) continue;
          flow.add(s.id);
          readers.add(s.assignee.sessionId);
        }
    }
    return readers;
  }

  scope(w: Work, step: Step, a?: Attempt): SupplyScope {
    const actor = step.assignee.sessionId;
    return {
      actor,
      roomId: w.roomId,
      projectId: w.project?.id,
      workId: w.workId,
      attemptId: a?.id,
      agentPin: (a ? a.agentPin : this.services.host.agentPin(actor)) ?? null,
      recipients: this.recipients(w, step.id),
      requiredResources: step.requiredResources,
      query: w.objective + " " + step.title,
    };
  }

  required(scope: SupplyScope) {
    if (!scope.requiredResources?.length) return [];
    const registry = this.services.host.service<Registry>("learning");
    requireThat(registry, "required_resource_unavailable", 403);
    return registry.recall.required(scope);
  }

  // Evidence contains free-form acceptance notes and verifier details.
  // Apply the same access boundary as a read of the covered attempts,
  // without issuing a read receipt for an audit.
  private canAccessAttempts(actor: string, w: Work, attempts: Attempt[]) {
    if (actor === "user") return true;
    if (
      this.owns(actor, w) &&
      (!this.canReadInstructions(actor, w, w) || !w.history.every((r) => this.canReadInstructions(actor, w, r)))
    )
      return false;
    return attempts.every((a) =>
      [...a.inputs, ...(a.items ?? []), ...(a.pendingResult?.items ?? [])].every((i) =>
        this.services.host.allowedParents(actor, i.resources ?? [], w.roomId),
      ),
    );
  }

  requireAttemptAccess(actor: string, w: Work, attempts: Attempt[]) {
    requireThat(this.canAccessAttempts(actor, w, attempts), "resource_withdrawn", 403);
  }

  canClarify(w: Work, steps = w.steps.map((s) => ({ status: this.stepState(w, s) }))) {
    return (
      w.owner !== "user" &&
      w.control === "active" &&
      this.hasCapability(w, "delegate") &&
      !!this.services.host.bus.sessions.get(w.owner)?.communicationEnabled &&
      returnedEvidence(steps) &&
      this.canAccessAttempts(w.owner, w, w.attempts) &&
      w.steps.every((step) => {
        const a = active(w, step);
        return !a || !!a.items?.every((item) => this.services.publications.wasRead(w.owner, a.id, item));
      })
    );
  }

  canResume(w: Work) {
    return (
      !this.services.acceptance.sealed(w) && !this.services.host.bus.roomState.get(w.roomId)?.paused && this.canClarify(w)
    );
  }

  verification(w: Work, s: Step) {
    return [...this.checks(w, s), ...checksFor(w, s, this.rules(w), true)];
  }
}
